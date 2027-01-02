// POST /api/practice-receptionist
//
// Receptionist intake endpoint for the SouthLink / external-practice SaaS
// flow. A practice front-desk staffer loads /practice/[slug]/send-patient,
// types in the shared booking_access_code once per session, and then adds
// patients into the practice-scoped queue without a per-receptionist login.
//
// Two actions on POST:
//   action='create_consult' → create a consultation row scoped to the
//     practice. funding_source='practice_platform_saas',
//     billing_mode='practice_platform_saas', overflow_eligible_at =
//     NOW() + rural_practices.overflow_timeout_minutes. Patient receives
//     an SMS with a link to join triage.
//   action='list_recent' → list today's consults this practice sent in
//     (status + name + reason + waiting-since), capped at 50 rows.
//
// Gates (defence in depth):
//   1. Feature flag southlink_practice_platform_enabled must be ON — 403 if off.
//   2. practice_slug must map to an active rural_practice row.
//   3. access_code must match rural_practices.booking_access_code exactly.
//   4. Per-practice rate limit on create_consult: 50 creates per rolling hour.
//
// Security notes:
//   - The access_code is a shared secret; we accept it in the body (not URL)
//     so it doesn't land in Vercel request logs that index by query string.
//   - Rate-limiting is DB-counted against consultations for this practice in
//     the past hour. No separate rate_limits table lookup required — the
//     consultations row is the source of truth. If an attacker brute-forces
//     the access code we bounce on 401; this limit catches the authenticated
//     burst case (eg misbehaving script).
//   - We never leak which specific rural_practice a bad slug belongs to.
//     404 for both "slug not found" and "slug inactive".

import { createClient } from '@supabase/supabase-js'
import { isFlagEnabled } from './_flags-server.js'
import { mintAndAttachToken } from './_patient-token.js'
import { sendSms } from './_sms.js'

const SLUG_RE  = /^[a-z0-9][a-z0-9-]{1,63}$/
// NZ mobile: 02x xxx xxxx (8-10 digits after the 02 prefix). Accept common
// formatting (spaces, hyphens) and normalise before validating. Full E.164
// normalisation happens inside _sms.js before send.
const NZ_MOBILE_RE = /^(?:\+?64|0)(?:21|22|27)\d{6,8}$/
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000
const RATE_LIMIT_MAX       = 50

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

function stripDigits(s) {
  return String(s || '').replace(/[\s\-()]/g, '')
}

// Resolve + authorise the (slug, access_code) pair. Returns the rural_practice
// row on success, or an { error, status } object on failure. Uniform error
// shape so an attacker can't distinguish "bad slug" from "bad code".
async function resolvePractice(supabase, slugRaw, accessCodeRaw) {
  const slug = String(slugRaw || '').trim().toLowerCase()
  const accessCode = String(accessCodeRaw || '').trim()
  if (!SLUG_RE.test(slug) || !accessCode) {
    return { error: 'Invalid practice credentials', status: 401 }
  }
  const { data, error } = await supabase
    .from('rural_practices')
    .select('id, name, slug, booking_access_code, overflow_timeout_minutes, active')
    .eq('slug', slug)
    .maybeSingle()
  if (error) {
    console.error('[practice-receptionist] practice lookup failed:', error)
    return { error: 'Server error', status: 500 }
  }
  // Timing-safe equality on the access code. booking_access_code may be NULL
  // on practices that haven't been onboarded for receptionist intake yet —
  // treat as "no match" rather than "no code required".
  if (!data || !data.active || !data.booking_access_code) {
    return { error: 'Invalid practice credentials', status: 401 }
  }
  const expected = String(data.booking_access_code)
  if (expected.length !== accessCode.length) {
    return { error: 'Invalid practice credentials', status: 401 }
  }
  let mismatch = 0
  for (let i = 0; i < expected.length; i++) {
    mismatch |= expected.charCodeAt(i) ^ accessCode.charCodeAt(i)
  }
  if (mismatch !== 0) {
    return { error: 'Invalid practice credentials', status: 401 }
  }
  return { practice: data }
}

function startOfTodayNZ() {
  // Day boundary for "today's consults this practice sent in". NZ-local
  // calendar day — a receptionist opening the page on Tue 9am NZT should
  // see rows from midnight NZT that morning, not from UTC midnight.
  const fmt = new Intl.DateTimeFormat('en-NZ', {
    timeZone: 'Pacific/Auckland',
    year: 'numeric', month: '2-digit', day: '2-digit',
  })
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map(p => [p.type, p.value]))
  // Pacific/Auckland is UTC+12 (or +13 in daylight saving). Simplest robust
  // approach: construct the ISO date string for the NZ-local day and append
  // noon UTC minus 12h = 00:00 NZT. We just use the ISO string with Z and
  // accept up to 1h slop at DST boundaries — this is only a display filter.
  return new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00+12:00`).toISOString()
}

async function handleCreate(req, res, supabase, practice) {
  const body = req.body || {}
  const patientNameRaw = String(body.patient_name || '').trim()
  const patientDob     = String(body.patient_dob  || '').slice(0, 10)
  const patientPhoneRaw = String(body.patient_phone || '').trim()
  const reason         = String(body.reason_for_call || '').trim()
  const urgency        = String(body.urgency || 'routine').toLowerCase()

  if (!patientNameRaw) return res.status(400).json({ error: 'patient_name is required' })
  if (!/^\d{4}-\d{2}-\d{2}$/.test(patientDob)) return res.status(400).json({ error: 'patient_dob must be YYYY-MM-DD' })
  if (!reason || reason.length < 2) return res.status(400).json({ error: 'reason_for_call is required' })
  if (!['routine', 'same-day', 'urgent'].includes(urgency)) {
    return res.status(400).json({ error: 'urgency must be routine, same-day, or urgent' })
  }
  const phoneCompact = stripDigits(patientPhoneRaw)
  if (!NZ_MOBILE_RE.test(phoneCompact)) {
    return res.status(400).json({ error: 'patient_phone must be a NZ mobile (027 / 022 / 021)' })
  }

  // Rate limit — per-practice rolling hour on consultations with
  // billing_mode='practice_platform_saas'. A misbehaving script or a
  // leaked access code can't fire more than 50 creates an hour.
  const since = new Date(Date.now() - RATE_LIMIT_WINDOW_MS).toISOString()
  const { count: recentCount, error: rateErr } = await supabase
    .from('consultations')
    .select('id', { count: 'exact', head: true })
    .eq('rural_practice_id', practice.id)
    .eq('billing_mode', 'practice_platform_saas')
    .gte('created_at', since)
  if (rateErr) {
    console.error('[practice-receptionist] rate-limit count failed:', rateErr)
  } else if ((recentCount || 0) >= RATE_LIMIT_MAX) {
    return res.status(429).json({
      error: 'Too many consults added recently from this practice. Please wait and try again.',
      code: 'PRACTICE_RATE_LIMITED',
    })
  }

  // Split name into first/last for the consultation columns. Practices often
  // type "Mary Jane Williams" — we take the first word as first_name and the
  // rest as last_name. The receptionist's intent is just to identify the
  // patient; the provider can correct on the chart if needed.
  const parts = patientNameRaw.split(/\s+/)
  const firstName = parts[0] || ''
  const lastName  = parts.slice(1).join(' ') || ''

  const overflowMinutes = Number.isFinite(practice.overflow_timeout_minutes)
    ? practice.overflow_timeout_minutes
    : 30
  const nowMs = Date.now()
  const overflowEligibleAt = new Date(nowMs + overflowMinutes * 60 * 1000).toISOString()

  const insertPayload = {
    patient_first_name: firstName,
    patient_last_name:  lastName,
    patient_dob:        patientDob,
    patient_phone:      phoneCompact,
    chief_complaint:    reason,
    // Scope + billing flags set by this intake.
    rural_practice_id:  practice.id,
    funding_source:     'practice_platform_saas',
    billing_mode:       'practice_platform_saas',
    overflow_eligible_at: overflowEligibleAt,
    booking_type:       'acute',
    // status='waiting' puts the row in the practice-scoped queue immediately.
    // No payment gate — the practice SaaS fee covers it. Patient still lands
    // in the WaitingRoom via the triage link but doesn't pay.
    status:             'waiting',
    patient_language:   'en',
    // Seed so _cron-platform-invoices.js has a number if this consult flips
    // to billing_mode='practice_overflow' (Tere pool pickup after the
    // practice queue timed out). NZ standard rate; convert-to-ACC at
    // close-out re-stamps to 2500 if applicable.
    fee_tier:           'standard',
    payment_amount:     6500,
  }

  const { data: inserted, error: insErr } = await supabase
    .from('consultations')
    .insert(insertPayload)
    .select('id, patient_first_name, patient_last_name, patient_phone, created_at, overflow_eligible_at')
    .single()
  if (insErr) {
    console.error('[practice-receptionist] consult insert failed:', insErr)
    return res.status(500).json({ error: 'Server error' })
  }

  // Mint patient access token so the patient-side triage page can resume.
  const token = await mintAndAttachToken(supabase, inserted.id)
  const joinUrl = token
    ? `https://terehealth.co.nz/t/${token}`
    : `https://terehealth.co.nz/triage?consultation=${inserted.id}`

  // Structural wording only, no response-time promise. Tere house style —
  // "shortly" and "will be with you" never "within X minutes".
  const smsBody = `Kia ora ${firstName || 'there'}, ${practice.name} has added you to a Tere Health video queue. Tap to join: ${joinUrl} A doctor will be with you shortly. In an emergency call 111.`

  let smsResult = null
  try {
    smsResult = await sendSms({ to: phoneCompact, body: smsBody })
    if (!smsResult?.ok) {
      console.warn('[practice-receptionist] sms send not ok', { consult: inserted.id, result: smsResult })
    }
  } catch (e) {
    console.error('[practice-receptionist] sms send threw:', e?.message || e)
  }

  return res.status(200).json({
    ok: true,
    consultation: {
      id: inserted.id,
      patient_first_name: inserted.patient_first_name,
      patient_last_name:  inserted.patient_last_name,
      patient_phone:      inserted.patient_phone,
      created_at:         inserted.created_at,
      overflow_eligible_at: inserted.overflow_eligible_at,
    },
    sms: smsResult ? { ok: !!smsResult.ok, skipped: !!smsResult.skipped } : { ok: false, skipped: true },
  })
}

async function handleListRecent(req, res, supabase, practice) {
  const since = startOfTodayNZ()
  const { data, error } = await supabase
    .from('consultations')
    .select('id, status, patient_first_name, patient_last_name, chief_complaint, created_at, overflow_eligible_at, overflow_taken_at')
    .eq('rural_practice_id', practice.id)
    .eq('billing_mode', 'practice_platform_saas')
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(50)
  if (error) {
    console.error('[practice-receptionist] list_recent failed:', error)
    return res.status(500).json({ error: 'Server error' })
  }
  return res.status(200).json({
    ok: true,
    practice: { id: practice.id, slug: practice.slug, name: practice.name },
    consultations: data || [],
  })
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  // Feature-flag gate. Off by default per the 2026-12-09 migration — SouthLink
  // MoU hasn't been signed yet. Fail-closed on unknown key.
  const enabled = await isFlagEnabled('southlink_practice_platform_enabled', { default: false })
  if (!enabled) {
    return res.status(403).json({
      error: 'This practice intake flow is not yet enabled.',
      code: 'FLAG_DISABLED',
    })
  }

  const body = req.body || {}
  const action = String(body.action || '').trim()
  if (!action) return res.status(400).json({ error: 'action is required' })

  const supabase = admin()
  const resolved = await resolvePractice(supabase, body.practice_slug, body.access_code)
  if (resolved.error) {
    return res.status(resolved.status).json({ error: resolved.error })
  }
  const practice = resolved.practice

  if (action === 'create_consult') {
    return handleCreate(req, res, supabase, practice)
  }
  if (action === 'list_recent') {
    return handleListRecent(req, res, supabase, practice)
  }
  return res.status(400).json({ error: 'Unknown action' })
}
