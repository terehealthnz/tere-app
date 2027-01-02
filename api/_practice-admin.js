// Practice-manager admin surface — scoped, PHI-redacted read-only dashboard
// for a rural_practice's non-clinical coordinator (e.g. SouthLink GP clinic's
// practice manager at Omaka Medical Centre).
//
// Migration: supabase/2027-01-02_practice_manager_role.sql added
//   providers.is_practice_manager BOOLEAN NOT NULL DEFAULT FALSE
//
// Access gate (defence-in-depth at every action):
//   1. Must have a valid provider session (guardProvider in _auth.js).
//   2. auth.provider.is_practice_manager === true
//   3. auth.provider.rural_practice_id is not null
// Otherwise 403. Tere-employed admins do NOT see this surface via this
// endpoint — their /admin/practices fleet view is served by
// _admin-practices.js. A practice manager is intentionally scoped to ONE
// rural_practice and sees nothing outside it.
//
// PHI gate (critical — this is the reason the endpoint exists as a
// separate surface rather than reusing the admin fleet endpoint):
//   - `consults`, `triage_queue`, and `scheduled_appointments` actions
//     NEVER return patient_first_name, patient_last_name, patient_dob,
//     patient_nhi, patient_phone, patient_email, or chief_complaint.
//     Only patient_initials (derived) + patient_age (derived from DOB)
//     so the manager can tell 47 consults apart in a list without seeing
//     who they are. This matches the MOU transparency requirement (they
//     see utilisation; they do not see clinical record).
//   - `providers` action only returns non-PHI identity fields (first_name,
//     last_name, role flags, last_seen_at). No email, no admin flags,
//     no personal phone, no credential numbers.
//   - `summary` action returns only aggregate counters + the last
//     invoice header — no consult-level detail leaks here.
//
// Audit: every action writes an audit_logs row event_type='practice_admin_view'
// so any MOU/HIPC query can reconstruct exactly which manager viewed which
// practice's view at which time.
//
// Non-scope (other parallel commits, do NOT add here):
//   - Mutations / settings edits — this is read-only. Config lives in
//     _admin-practices.js behind is_admin.
//   - Provider-level detail drill-downs.
//   - Other practices — single-practice scoping is a load-bearing
//     privacy boundary.

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

// Compute integer age from a YYYY-MM-DD DOB string, using UTC today. Returns
// null if the DOB is unparseable so the UI can fall back to '—' rather than
// showing NaN.
function ageFromDob(dobStr) {
  if (!dobStr) return null
  const m = String(dobStr).match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return null
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) return null
  const today = new Date()
  let age = today.getUTCFullYear() - y
  const thisMo = today.getUTCMonth() + 1
  const thisD  = today.getUTCDate()
  if (thisMo < mo || (thisMo === mo && thisD < d)) age -= 1
  if (age < 0 || age > 130) return null
  return age
}

// Patient initials from first + last name. Never expose anything longer
// than 2 characters. If names are empty, fall back to '?'.
function initialsFor(firstName, lastName) {
  const f = String(firstName || '').trim()
  const l = String(lastName  || '').trim()
  const fi = f ? f[0].toUpperCase() : ''
  const li = l ? l[0].toUpperCase() : ''
  const joined = `${fi}${li}`
  return joined || '?'
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' })

  const auth = await guardProvider(req, res)
  if (!auth) return

  // Gate — both flags required. Tere admins do NOT get routed here;
  // they have /api/admin-practices. Mixing roles would blur the scope
  // boundary and lead to accidental cross-practice exposure.
  const p = auth.provider || {}
  if (p.is_practice_manager !== true || !p.rural_practice_id) {
    return res.status(403).json({ error: 'Practice-manager access only' })
  }

  const action = (req.query?.action || '').toString()
  const VALID_ACTIONS = new Set([
    'summary', 'consults', 'providers',
    'triage_queue', 'scheduled_appointments',
  ])
  if (!VALID_ACTIONS.has(action)) {
    return res.status(400).json({ error: 'action must be summary, consults, providers, triage_queue, or scheduled_appointments' })
  }

  const supabase = admin()
  const practiceId = p.rural_practice_id

  // Best-effort audit log. The endpoint still answers even if the audit
  // insert fails (e.g. transient DB blip), because the access itself is
  // already authenticated + gated above — we don't want to hide practice
  // utilisation behind an audit-logger outage. The missing row would
  // surface on the nightly audit-gap cron.
  //
  // Per-action event_type so MOU / HIPC queries can see what a manager
  // looked at, not just that they were active on the surface.
  const AUDIT_EVENT_TYPE_BY_ACTION = {
    summary:                'practice_admin_view',
    consults:               'practice_admin_view',
    providers:              'practice_admin_view',
    triage_queue:           'practice_admin_triage_queue_view',
    scheduled_appointments: 'practice_admin_appointments_view',
  }
  try {
    await supabase.from('audit_logs').insert({
      event_type: AUDIT_EVENT_TYPE_BY_ACTION[action] || 'practice_admin_view',
      provider_id: p.id,
      resource_type: 'rural_practice',
      resource_id: practiceId,
      metadata: { action, practice_id: practiceId },
    })
  } catch { /* swallow — see note above */ }

  if (action === 'summary')                return handleSummary(req, res, supabase, practiceId)
  if (action === 'consults')               return handleConsults(req, res, supabase, practiceId)
  if (action === 'providers')              return handleProviders(req, res, supabase, practiceId)
  if (action === 'triage_queue')           return handleTriageQueue(req, res, supabase, practiceId)
  if (action === 'scheduled_appointments') return handleScheduledAppointments(req, res, supabase, practiceId)
}

// Build a Map<provider_id, "Dr Firstname Lastname"> for the set of provider
// ids referenced across the rows passed in. Used by the triage_queue and
// scheduled_appointments projections. Projection is first + last name only —
// no email / phone / credential leak.
async function fetchAssignedProviderNames(supabase, providerIds) {
  const unique = [...new Set((providerIds || []).filter(Boolean))]
  if (unique.length === 0) return new Map()
  const { data, error } = await supabase
    .from('providers')
    .select('id, first_name, last_name')
    .in('id', unique)
  if (error || !data) return new Map()
  const m = new Map()
  for (const p of data) {
    const name = `${p.first_name || ''} ${p.last_name || ''}`.trim()
    m.set(p.id, name ? `Dr ${name}` : null)
  }
  return m
}

async function handleSummary(req, res, supabase, practiceId) {
  // Load practice header (name + slug + overflow config). Only the fields
  // the UI actually renders are selected — no billing_email / MO endpoint
  // / HPI-FAC ID leak on this surface.
  const { data: practice, error: pErr } = await supabase
    .from('rural_practices')
    .select('id, name, slug, overflow_timeout_minutes')
    .eq('id', practiceId)
    .maybeSingle()

  if (pErr) return res.status(500).json({ error: pErr.message })
  if (!practice) return res.status(404).json({ error: 'Practice not found' })

  const windowStart = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()

  // 30-day counters. Only fetch the columns we actually aggregate so we
  // never pull PHI into memory. is_practice=false excludes sandbox rows
  // (practice-mode training consults) from the number a real MOU client
  // would see.
  const { data: rows, error: cErr } = await supabase
    .from('consultations')
    .select('status, created_at, completed_at, overflow_taken_at, started_at')
    .eq('rural_practice_id', practiceId)
    .eq('is_practice', false)
    .gte('created_at', windowStart)

  if (cErr) return res.status(500).json({ error: cErr.message })

  let total = 0, completed = 0, overflowed = 0, abandoned = 0
  let respSum = 0, respCount = 0

  for (const r of rows || []) {
    total += 1
    if (r.status === 'completed') completed += 1
    if (r.overflow_taken_at) overflowed += 1
    if (r.status === 'abandoned') abandoned += 1

    // Response time = created_at → started_at (stamped by /api/initiate-call
    // when the provider picks up) when available, else fall back to
    // completed_at so older rows without the start timestamp still contribute.
    // Skip rows where neither exists.
    const start = r.created_at ? new Date(r.created_at).getTime() : null
    const respAtRaw = r.started_at || r.completed_at
    const respAt = respAtRaw ? new Date(respAtRaw).getTime() : null
    if (start && respAt && respAt >= start) {
      const mins = (respAt - start) / 60_000
      // Cap at 24h so one stuck-overnight row doesn't distort the mean.
      if (mins <= 24 * 60) {
        respSum += mins
        respCount += 1
      }
    }
  }

  const avgResponseMinutes = respCount > 0
    ? Math.round((respSum / respCount) * 10) / 10
    : null

  // Last platform invoice header. We intentionally pick the most recent
  // row regardless of status so the manager sees "Dec 1-31 · $470 · draft"
  // even before the invoice is sent / paid.
  const { data: invRow } = await supabase
    .from('platform_invoices')
    .select('billing_period_start, billing_period_end, total_cents, status')
    .eq('rural_practice_id', practiceId)
    .order('billing_period_start', { ascending: false })
    .limit(1)
    .maybeSingle()

  return res.status(200).json({
    practice: {
      name: practice.name,
      slug: practice.slug,
      overflow_timeout_minutes: practice.overflow_timeout_minutes,
    },
    last_30d: {
      total,
      completed,
      overflowed,
      abandoned,
      avg_response_minutes: avgResponseMinutes,
    },
    last_invoice: invRow ? {
      period_start: invRow.billing_period_start,
      period_end:   invRow.billing_period_end,
      total_cents:  invRow.total_cents,
      status:       invRow.status,
    } : null,
  })
}

async function handleConsults(req, res, supabase, practiceId) {
  let limit = Number(req.query?.limit || 50)
  if (!Number.isFinite(limit) || limit < 1) limit = 50
  if (limit > 200) limit = 200

  // PHI-CARRYING FIELDS WE MUST LOAD BUT NEVER RETURN:
  //   patient_first_name, patient_last_name — used only to derive initials
  //   patient_dob                           — used only to derive age
  // After the mapping below these values are thrown away and never sent
  // back to the client. The Supabase column projection is still the
  // narrowest we can use — we do NOT load chief_complaint, patient_nhi,
  // patient_phone, patient_email, or note bodies.
  const { data: rows, error } = await supabase
    .from('consultations')
    .select('id, created_at, status, completed_at, overflow_taken_at, consult_type, patient_first_name, patient_last_name, patient_dob')
    .eq('rural_practice_id', practiceId)
    .eq('is_practice', false)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) return res.status(500).json({ error: error.message })

  // Project to the redacted shape. This mapping is the only hand-off
  // point from PHI-shape → client-shape. If you add a column to the
  // select above, you must decide here whether it is (a) aggregated
  // into a non-PHI primitive (initials, age) or (b) dropped entirely.
  // Direct pass-through of a name/DOB/NHI/phone/email/free-text field
  // is a BREACH.
  const out = (rows || []).map(r => ({
    id:                r.id,
    created_at:        r.created_at,
    status:            r.status,
    completed_at:      r.completed_at,
    overflow_taken_at: r.overflow_taken_at,
    consult_type:      r.consult_type,
    patient_initials:  initialsFor(r.patient_first_name, r.patient_last_name),
    patient_age:       ageFromDob(r.patient_dob),
  }))

  return res.status(200).json({ consults: out })
}

// Triage queue — acute consults at this practice RIGHT NOW. Used by the
// practice-manager dashboard to surface "who is waiting / in progress" with
// the same PHI redaction as handleConsults (initials + age only).
//
// Scope:
//   rural_practice_id = practiceId               (hard-scoped to this practice)
//   is_practice       = false                    (exclude sandbox/training)
//   status IN ('waiting', 'in_progress')         (what staff care about now)
//   consult_type != 'scheduled_gp'               (appointments live in their own queue)
//   overflow_taken_at IS NULL                    (excluded once the row has left
//                                                 the practice queue for the Tere pool)
// Order: created_at ASC (oldest waiting first).
async function handleTriageQueue(req, res, supabase, practiceId) {
  // Narrow projection. PHI-carrying fields load only to derive initials + age.
  // chief_complaint / patient_nhi / patient_phone / patient_email are NOT loaded.
  const { data: rows, error } = await supabase
    .from('consultations')
    .select('id, created_at, status, provider_id, consult_type, patient_first_name, patient_last_name, patient_dob')
    .eq('rural_practice_id', practiceId)
    .eq('is_practice', false)
    .in('status', ['waiting', 'in_progress'])
    .neq('consult_type', 'scheduled_gp')
    .is('overflow_taken_at', null)
    .order('created_at', { ascending: true })

  if (error) return res.status(500).json({ error: error.message })

  const nowMs = Date.now()
  const providerNames = await fetchAssignedProviderNames(supabase, (rows || []).map(r => r.provider_id))

  // PHI hand-off point. Like handleConsults, this is the ONLY place PHI-shape
  // columns are translated to client-shape. A name/DOB/NHI/phone/email/free-text
  // pass-through here is a BREACH.
  const queue = (rows || []).map(r => {
    const start = r.created_at ? new Date(r.created_at).getTime() : null
    const waitMinutes = (start && Number.isFinite(start))
      ? Math.max(0, Math.ceil((nowMs - start) / 60_000))
      : null
    return {
      id:                      r.id,
      created_at:              r.created_at,
      status:                  r.status,
      consult_type:            r.consult_type || 'acute',
      patient_initials:        initialsFor(r.patient_first_name, r.patient_last_name),
      patient_age:             ageFromDob(r.patient_dob),
      assigned_provider_name:  r.provider_id ? (providerNames.get(r.provider_id) || null) : null,
      wait_minutes:            waitMinutes,
    }
  })

  return res.status(200).json({ queue })
}

// Scheduled appointments — upcoming scheduled GP telehealth appointments at
// this practice over the next 14 days. Mirrors the discriminator used by
// /api/consultations?filter=appointments: consult_type='scheduled_gp'. The
// scheduled-time anchor lives on appointments_gp.slot_start (joined via
// consultations.appointment_id); see supabase/2026-10-24_gp_scheduled_booking.sql.
//
// Scope:
//   rural_practice_id = practiceId
//   is_practice       = false
//   consult_type      = 'scheduled_gp'
//   slot_start within [now, now + 14 days)
//   status            ∉ cancelled / abandoned / completed
// Order: slot_start ASC.
async function handleScheduledAppointments(req, res, supabase, practiceId) {
  const nowIso    = new Date().toISOString()
  const horizonIso = new Date(Date.now() + 14 * 24 * 60 * 60_000).toISOString()

  // PHI-CARRYING FIELDS loaded only to derive initials + age (see handleConsults
  // for the wider comment on the hand-off contract).
  const { data: rows, error } = await supabase
    .from('consultations')
    .select('id, status, provider_id, consult_type, patient_first_name, patient_last_name, patient_dob, appointments_gp:appointment_id(slot_start, slot_end, booking_status)')
    .eq('rural_practice_id', practiceId)
    .eq('is_practice', false)
    .eq('consult_type', 'scheduled_gp')
    .not('status', 'in', '(cancelled,abandoned,completed)')
    .order('created_at', { ascending: true })

  if (error) return res.status(500).json({ error: error.message })

  // Filter to rows whose slot_start lies within the next 14 days. Done in
  // memory because Supabase PostgREST doesn't support filtering on embedded
  // joined-table columns in a single round-trip.
  const candidates = (rows || []).filter(r => {
    const slot = r.appointments_gp?.slot_start
    if (!slot) return false
    const t = Date.parse(slot)
    return Number.isFinite(t) && t >= Date.parse(nowIso) && t < Date.parse(horizonIso)
  })

  const providerNames = await fetchAssignedProviderNames(supabase, candidates.map(r => r.provider_id))

  // PHI hand-off. initials + age only; booking_status is a non-PHI enum,
  // slot_start is the clinic-visible time anchor.
  const appointments = candidates.map(r => ({
    id:                      r.id,
    scheduled_at:            r.appointments_gp?.slot_start || null,
    consult_type:            'appointment',
    status:                  r.status || 'scheduled',
    booking_status:          r.appointments_gp?.booking_status || null,
    patient_initials:        initialsFor(r.patient_first_name, r.patient_last_name),
    patient_age:             ageFromDob(r.patient_dob),
    assigned_provider_name:  r.provider_id ? (providerNames.get(r.provider_id) || null) : null,
  }))

  // Sort by scheduled_at ascending now that we know the actual slot times.
  appointments.sort((a, b) => Date.parse(a.scheduled_at) - Date.parse(b.scheduled_at))

  return res.status(200).json({ appointments })
}

async function handleProviders(req, res, supabase, practiceId) {
  // Team view — who is active at this practice. Scope is hard-wired to
  // the session's rural_practice_id so a practice manager cannot fish
  // across practices. Projection is the minimum the UI needs to render
  // "Dr Smith · Provider · last active 5 min ago" — no email / admin
  // flags / credential numbers / supervisor links.
  //
  // `id` is exposed so the Remove + Resend-invite row actions on the
  // PracticeAdmin surface can target a specific provider; it's already
  // the primary key, not PHI. `must_change_password` is exposed so the
  // UI can surface "Resend invite" on providers who never completed
  // their first-login password reset — boolean flag, not credential.
  const { data: rows, error } = await supabase
    .from('providers')
    .select('id, first_name, last_name, is_practice_manager, is_provider, last_seen_at, must_change_password')
    .eq('rural_practice_id', practiceId)
    .eq('is_active', true)
    .order('last_name', { ascending: true })
    .order('first_name', { ascending: true })

  if (error) return res.status(500).json({ error: error.message })

  return res.status(200).json({ providers: rows || [] })
}
