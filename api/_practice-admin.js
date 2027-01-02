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
    'provider_activity', 'provider_week_appointments',
    'practice_week_appointments',
  ])
  if (!VALID_ACTIONS.has(action)) {
    return res.status(400).json({ error: 'action must be summary, consults, providers, triage_queue, scheduled_appointments, provider_activity, provider_week_appointments, or practice_week_appointments' })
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
    provider_activity:      'practice_admin_provider_activity_view',
    provider_week_appointments: 'practice_admin_provider_week_view',
    practice_week_appointments: 'practice_admin_practice_week_view',
  }
  // provider_activity carries an extra target_provider_id; we stamp that
  // into metadata so any MOU / HIPC query can tell who looked at whom.
  const extraAuditMetadata = {}
  if (action === 'provider_activity') {
    const targetId = (req.query?.provider_id || '').toString()
    if (targetId) extraAuditMetadata.target_provider_id = targetId
  }
  // Fire-and-forget. Previously awaited, adding ~100-200ms to every page
  // load (noticeable on /practice-admin/queue + /appointments per Patrick
  // 2027-01-02). The access is already authenticated + gated above, so we
  // don't need the audit insert to complete before serving the response —
  // the insert reaches the DB on its own tick and surfaces on the nightly
  // audit-gap cron if it ever fails.
  supabase.from('audit_logs').insert({
    event_type: AUDIT_EVENT_TYPE_BY_ACTION[action] || 'practice_admin_view',
    provider_id: p.id,
    resource_type: 'rural_practice',
    resource_id: practiceId,
    metadata: { action, practice_id: practiceId, ...extraAuditMetadata },
  }).then(() => {}, () => {})

  if (action === 'summary')                return handleSummary(req, res, supabase, practiceId)
  if (action === 'consults')               return handleConsults(req, res, supabase, practiceId)
  if (action === 'providers')              return handleProviders(req, res, supabase, practiceId)
  if (action === 'triage_queue')           return handleTriageQueue(req, res, supabase, practiceId)
  if (action === 'scheduled_appointments') return handleScheduledAppointments(req, res, supabase, practiceId)
  if (action === 'provider_activity')      return handleProviderActivity(req, res, supabase, practiceId, p)
  if (action === 'provider_week_appointments') return handleProviderWeekAppointments(req, res, supabase, practiceId)
  if (action === 'practice_week_appointments') return handlePracticeWeekAppointments(req, res, supabase, practiceId)
}

// Whole-practice week appointments view. Returns every appointments_gp row
// for every GP attached to this practice, within the given week, joined to
// the shadow consultations row so the caller has patient initials + age
// + consult_id (for Cancel) in one round-trip.
//
// Query: week_start=YYYY-MM-DD
//
// Authz: outer practice-manager gate. No per-provider cross-check needed —
// we're already scoped to practiceId on both joins.
//
// PHI contract: the same initials + age only rule as every other practice-
// admin action. patient_first_name / patient_last_name / patient_dob are
// loaded via the join only to be collapsed to (initials, age) before return.
async function handlePracticeWeekAppointments(req, res, supabase, practiceId) {
  const weekStart = (req.query?.week_start || '').toString().trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
    return res.status(400).json({ error: 'week_start must be YYYY-MM-DD' })
  }
  const startIso = `${weekStart}T00:00:00+12:00`
  const endMs    = Date.parse(startIso) + 7 * 24 * 3600 * 1000
  if (!Number.isFinite(Date.parse(startIso)) || !Number.isFinite(endMs)) {
    return res.status(400).json({ error: 'invalid week_start' })
  }
  const endIso = new Date(endMs).toISOString()

  // Get all GPs at this practice for the provider_id filter. Also used to
  // project assigned_provider_name on each appointment row.
  const { data: providerRows, error: pErr } = await supabase
    .from('providers')
    .select('id, first_name, last_name')
    .eq('rural_practice_id', practiceId)
    .eq('is_active', true)
    .eq('is_provider', true)
  if (pErr) return res.status(500).json({ error: pErr.message })
  const providerIds = (providerRows || []).map(p => p.id)
  if (providerIds.length === 0) {
    return res.status(200).json({ appointments: [] })
  }
  const providerNameById = new Map()
  for (const p of providerRows) {
    providerNameById.set(p.id, `Dr ${[p.first_name, p.last_name].filter(Boolean).join(' ').trim() || '(unnamed)'}`)
  }

  const { data: rows, error } = await supabase
    .from('appointments_gp')
    .select('id, provider_id, slot_start, slot_end, booking_status, consultation_id, consultations(id, patient_first_name, patient_last_name, patient_dob, status)')
    .in('provider_id', providerIds)
    .gte('slot_start', startIso)
    .lt('slot_start', endIso)
    .not('booking_status', 'in', '(cancelled,no_show)')
    .order('slot_start', { ascending: true })

  if (error) return res.status(500).json({ error: error.message })

  // PHI hand-off. initials + age only.
  const out = (rows || []).map(r => {
    const c = r.consultations || {}
    return {
      appointment_id:      r.id,
      consultation_id:     c.id || r.consultation_id || null,
      provider_id:         r.provider_id,
      provider_name:       providerNameById.get(r.provider_id) || null,
      slot_start:          r.slot_start,
      slot_end:            r.slot_end,
      booking_status:      r.booking_status,
      consult_status:      c.status || null,
      patient_initials:    initialsFor(c.patient_first_name, c.patient_last_name),
      patient_age:         ageFromDob(c.patient_dob),
    }
  })

  return res.status(200).json({ appointments: out })
}

// Week-view appointments for one GP at this practice. Returns every
// appointments_gp row for (provider_id, week_start..+7d) so the Schedule
// modal can render booked slots in the calendar grid. Strictly no PHI —
// returns slot times + booking_status only.
//
// Query: provider_id=<uuid>&week_start=YYYY-MM-DD
//
// Authz: outer gate already proved caller is a practice manager at
// `practiceId`. This handler adds the cross-practice guard: the target
// provider's rural_practice_id must match the actor's practiceId, so a
// practice manager at clinic A cannot probe clinic B's schedule.
async function handleProviderWeekAppointments(req, res, supabase, practiceId) {
  const providerId = (req.query?.provider_id || '').toString().trim()
  const weekStart  = (req.query?.week_start  || '').toString().trim()
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(providerId)) {
    return res.status(400).json({ error: 'provider_id must be a UUID' })
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
    return res.status(400).json({ error: 'week_start must be YYYY-MM-DD' })
  }

  const { data: target, error: tErr } = await supabase
    .from('providers')
    .select('id, rural_practice_id')
    .eq('id', providerId)
    .maybeSingle()
  if (tErr) return res.status(500).json({ error: tErr.message })
  if (!target || target.rural_practice_id !== practiceId) {
    return res.status(403).json({ error: 'Provider is not attached to your practice' })
  }

  // Week window: weekStart is NZ-local Monday at 00:00, inclusive. +7d is the
  // exclusive end. Compose as +12:00 — DST drift of up to 1h at the boundary
  // is acceptable because we over-fetch (next-day overlap is harmless).
  const startIso = `${weekStart}T00:00:00+12:00`
  const endMs    = Date.parse(startIso) + 7 * 24 * 3600 * 1000
  if (!Number.isFinite(Date.parse(startIso)) || !Number.isFinite(endMs)) {
    return res.status(400).json({ error: 'invalid week_start' })
  }
  const endIso = new Date(endMs).toISOString()

  const { data: rows, error } = await supabase
    .from('appointments_gp')
    .select('id, slot_start, slot_end, booking_status')
    .eq('provider_id', providerId)
    .gte('slot_start', startIso)
    .lt('slot_start', endIso)
    .not('booking_status', 'in', '(cancelled,no_show)')
    .order('slot_start', { ascending: true })

  if (error) return res.status(500).json({ error: error.message })

  return res.status(200).json({ appointments: rows || [] })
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
      id: practiceId,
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
    .select('id, created_at, status, provider_id, consult_type, intake_source, patient_first_name, patient_last_name, patient_dob')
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
  //
  // provider_id is exposed so the reassign modal on /practice-admin/queue can
  // target a specific consult — not PHI (it's an internal UUID). intake_source
  // is a non-PHI enum ('receptionist' / 'phone' / 'practice_admin_manual' / etc).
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
      intake_source:           r.intake_source || null,
      provider_id:             r.provider_id   || null,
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

// Per-provider activity drill-down — workload visibility for a practice
// manager on ONE specific GP at THEIR practice over the last 30 days.
//
// Authz surface:
//   - Outer handler already enforced is_practice_manager + rural_practice_id.
//   - This action additionally enforces that the target provider's
//     rural_practice_id matches the actor's rural_practice_id. A practice
//     manager at Clinic A cannot query a GP at Clinic B even if they know
//     the target's UUID. 403 on mismatch or on targets with no practice link.
//
// PHI contract: same as handleConsults — patient_first_name, patient_last_name,
// patient_dob are loaded only to derive initials + age; chief_complaint,
// patient_nhi, patient_phone, patient_email and note bodies are NOT loaded.
async function handleProviderActivity(req, res, supabase, practiceId, actor) {
  const targetId = (req.query?.provider_id || '').toString().trim()
  if (!targetId) {
    return res.status(400).json({ error: 'provider_id is required' })
  }
  // Basic UUID-shape sanity so we don't round-trip garbage to Supabase.
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(targetId)) {
    return res.status(400).json({ error: 'provider_id must be a UUID' })
  }

  // Fetch target provider. Narrow projection — never return email / admin
  // flags / credential numbers on this surface. rural_practice_id is
  // fetched ONLY to gate the cross-practice boundary below; it is NOT
  // echoed back to the client.
  const { data: targetRow, error: tErr } = await supabase
    .from('providers')
    .select('id, first_name, last_name, is_practice_manager, is_provider, rural_practice_id, is_active')
    .eq('id', targetId)
    .maybeSingle()

  if (tErr)     return res.status(500).json({ error: tErr.message })
  if (!targetRow) return res.status(404).json({ error: 'Provider not found' })

  // Cross-practice guard — load-bearing. The outer handler proved actor is
  // a manager at `practiceId`; this check proves the target lives in the
  // SAME practice. Mismatch or missing link → 403. Deliberately same 403
  // body as a permissions failure so a practice manager can't probe for
  // provider UUIDs at other practices.
  if (!targetRow.rural_practice_id || targetRow.rural_practice_id !== practiceId) {
    return res.status(403).json({ error: 'Provider is not attached to your practice' })
  }

  // Derive role label using the same rule the UI uses (practice_admin is
  // the practice-manager flag; practice_provider is the is_provider flag).
  // If a row has both flags set we surface practice_admin because the
  // "view activity" drill-down is primarily a clinical-workload surface
  // and we want the role to read unambiguously in the modal header.
  let role = 'staff'
  if (targetRow.is_practice_manager) role = 'practice_admin'
  else if (targetRow.is_provider)    role = 'practice_provider'

  // last_seen_at lives on provider_sessions (one row per login), not on
  // providers. Pull the most recent session for this GP so the drill-down
  // header can show "last active X min ago".
  let lastSeenAt = null
  {
    const { data: sess } = await supabase
      .from('provider_sessions')
      .select('last_seen_at, started_at')
      .eq('provider_id', targetId)
      .order('last_seen_at', { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle()
    lastSeenAt = sess?.last_seen_at || sess?.started_at || null
  }

  const windowStart = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()

  // PHI-CARRYING FIELDS we MUST load but never return: patient_first_name,
  // patient_last_name (→ initials), patient_dob (→ age). chief_complaint,
  // patient_nhi, patient_phone, patient_email, note bodies are NOT loaded.
  //
  // Scope:
  //   rural_practice_id = practiceId      (practice-scoped)
  //   provider_id       = targetId        (the GP who picked up — stamped
  //                                        by /api/initiate-call)
  //   is_practice       = false           (exclude sandbox/training)
  //   created_at >= 30d ago
  const { data: rows, error } = await supabase
    .from('consultations')
    .select('id, created_at, status, started_at, completed_at, consult_type, patient_first_name, patient_last_name, patient_dob')
    .eq('rural_practice_id', practiceId)
    .eq('provider_id', targetId)
    .eq('is_practice', false)
    .gte('created_at', windowStart)
    .order('created_at', { ascending: false })

  if (error) return res.status(500).json({ error: error.message })

  // Aggregate in memory. We compute response_seconds (created_at → started_at)
  // and duration_minutes (started_at → completed_at) per row, skipping rows
  // missing either anchor so a stuck consult doesn't distort the stats.
  let total = 0, completed = 0, abandoned = 0
  let respSumSec = 0, respCount = 0
  const respSeconds = []           // for median
  let durSum = 0, durCount = 0

  for (const r of rows || []) {
    total += 1
    if (r.status === 'completed') completed += 1
    if (r.status === 'abandoned') abandoned += 1

    const createdMs = r.created_at ? Date.parse(r.created_at)   : null
    const startedMs = r.started_at ? Date.parse(r.started_at)   : null
    const completedMs = r.completed_at ? Date.parse(r.completed_at) : null

    if (Number.isFinite(createdMs) && Number.isFinite(startedMs) && startedMs >= createdMs) {
      const sec = (startedMs - createdMs) / 1000
      // Cap at 24h — a stuck-overnight row would otherwise skew the mean.
      if (sec <= 24 * 3600) {
        respSumSec += sec
        respCount  += 1
        respSeconds.push(sec)
      }
    }
    if (Number.isFinite(startedMs) && Number.isFinite(completedMs) && completedMs >= startedMs) {
      const min = (completedMs - startedMs) / 60_000
      if (min <= 24 * 60) {
        durSum   += min
        durCount += 1
      }
    }
  }

  // Median response seconds — sort the accumulated samples and pick the
  // middle (average of two middles for an even count). null if no samples.
  let medianResponseSeconds = null
  if (respSeconds.length > 0) {
    const sorted = respSeconds.slice().sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    medianResponseSeconds = sorted.length % 2 === 0
      ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
      : Math.round(sorted[mid])
  }

  const avgResponseSeconds = respCount > 0 ? Math.round(respSumSec / respCount) : null
  const avgConsultMinutes  = durCount  > 0 ? Math.round(durSum / durCount)       : null

  // Recent consults — PHI hand-off. initials + age only; never raw patient
  // names / DOBs / NHIs / phones / emails / chief complaints.
  const recent = (rows || []).slice(0, 50).map(r => {
    const createdMs = r.created_at   ? Date.parse(r.created_at)   : null
    const startedMs = r.started_at   ? Date.parse(r.started_at)   : null
    const completedMs = r.completed_at ? Date.parse(r.completed_at) : null
    const responseSeconds = (Number.isFinite(createdMs) && Number.isFinite(startedMs) && startedMs >= createdMs)
      ? Math.round((startedMs - createdMs) / 1000)
      : null
    const durationMinutes = (Number.isFinite(startedMs) && Number.isFinite(completedMs) && completedMs >= startedMs)
      ? Math.round((completedMs - startedMs) / 60_000)
      : null
    return {
      id:               r.id,
      patient_initials: initialsFor(r.patient_first_name, r.patient_last_name),
      patient_age:      ageFromDob(r.patient_dob),
      created_at:       r.created_at,
      completed_at:     r.completed_at,
      status:           r.status,
      consult_type:     r.consult_type,
      response_seconds: responseSeconds,
      duration_minutes: durationMinutes,
    }
  })

  return res.status(200).json({
    provider: {
      id:           targetRow.id,
      first_name:   targetRow.first_name,
      last_name:    targetRow.last_name,
      role,
      last_seen_at: lastSeenAt,
    },
    stats_30d: {
      total_consults:           total,
      completed,
      abandoned,
      avg_response_seconds:     avgResponseSeconds,
      median_response_seconds:  medianResponseSeconds,
      avg_consult_minutes:      avgConsultMinutes,
    },
    recent_consults: recent,
  })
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
    .select('id, first_name, last_name, is_practice_manager, is_provider, must_change_password')
    .eq('rural_practice_id', practiceId)
    .eq('is_active', true)
    .order('last_name', { ascending: true })
    .order('first_name', { ascending: true })

  if (error) return res.status(500).json({ error: error.message })

  // last_seen_at lives on provider_sessions, not providers. Batch-pull the
  // latest session per provider so the UI can render "last active X min ago"
  // in one round-trip. Mirrors the pattern in _admin-practices.js.
  const providerIds = (rows || []).map(r => r.id)
  const lastSeenByProvider = new Map()
  if (providerIds.length > 0) {
    const { data: sessionRows } = await supabase
      .from('provider_sessions')
      .select('provider_id, last_seen_at, started_at')
      .in('provider_id', providerIds)
      .order('last_seen_at', { ascending: false, nullsFirst: false })
      .limit(providerIds.length * 5)
    for (const sr of sessionRows || []) {
      if (lastSeenByProvider.has(sr.provider_id)) continue
      lastSeenByProvider.set(sr.provider_id, sr.last_seen_at || sr.started_at || null)
    }
  }

  const providers = (rows || []).map(r => ({
    ...r,
    last_seen_at: lastSeenByProvider.get(r.id) || null,
  }))

  return res.status(200).json({ providers })
}
