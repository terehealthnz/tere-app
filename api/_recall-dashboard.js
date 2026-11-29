// /api/recall-dashboard — provider-facing one-roundtrip aggregator for the
// Recall Dashboard screen at /clinician/recalls.
//
// Returns { responded, ltc_due, campaign_summary } so RecallDashboard.jsx
// paints all three sections without three separate fetches on page load.
//
// Query params:
//   scope=own | all
//     - 'own'  → Section B (ltc_due) scoped to patients whose active
//                patient_enrolments.nominated_provider_id = caller.
//                Default for every non-admin provider; matches the
//                "I own my panel" mental model.
//     - 'all'  → unscoped; admins/billing-admins may select this for the
//                full-practice view. Non-admins asking for 'all' get the
//                'own' scope silently (least-privilege, no 403 noise).
//
// Audit behaviour:
//   One aggregate audit_logs row per dashboard load with
//     event_type='recall_dashboard.viewed'
//     metadata={ scope, section_counts }
//   Per-patient rows deliberately NOT written here — this is a bulk read
//   surface and per-patient audit would drown the signal in noise. The
//   subsequent "Open chart" click fires the normal patient-view audit from
//   ClinicianPatient, which is where the PHI access actually lands.
//
// Auth: guardProvider + MFA gate run in handler.js before we're called.
// Phase 4 (2026-11-28). Sibling endpoints under construction:
//   api/_recall-campaigns.js (campaigns CRUD + fire pipeline)
//   api/_ltc-care-plans.js   (per-patient LTC plan CRUD)
//
// Mutations against recall_runs / ltc_care_plans do NOT live here — this
// endpoint is read-only. The row-level actions (Mark as booked / Opted
// out / Record review / Send recall) go through the sibling endpoints.

import { createClient } from '@supabase/supabase-js'
import { writeAuditEvent } from './_audit-write.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

const SECTION_A_LIMIT = 100
const SECTION_B_LIMIT = 100
const SECTION_B_WINDOW_DAYS = 14
const SECTION_C_WINDOW_DAYS = 90

// Section A — population-recall responses awaiting triage.
// status='responded' (patient replied yes/call-me) OR 'booked' with no
// linked consultation yet (edge: a booking row got created but the
// provider still needs to act). opted_out / complete / failed excluded.
async function loadSectionA(supabase) {
  const { data, error } = await supabase
    .from('recall_runs')
    .select(`
      id,
      campaign_id,
      patient_id,
      status,
      contact_method,
      responded_at,
      sent_at,
      booked_consultation_id
    `)
    .in('status', ['responded', 'booked'])
    .is('booked_consultation_id', null)
    .order('responded_at', { ascending: false, nullsFirst: false })
    .limit(SECTION_A_LIMIT)
  if (error) throw error
  if (!data?.length) return []

  const patientIds  = Array.from(new Set(data.map(r => r.patient_id).filter(Boolean)))
  const campaignIds = Array.from(new Set(data.map(r => r.campaign_id).filter(Boolean)))
  const [pts, cps] = await Promise.all([
    patientIds.length
      ? supabase.from('patients').select('id, first_name, last_name, nhi, phone, email').in('id', patientIds)
      : Promise.resolve({ data: [] }),
    campaignIds.length
      ? supabase.from('recall_campaigns').select('id, name, campaign_type').in('id', campaignIds)
      : Promise.resolve({ data: [] }),
  ])
  const ptMap = new Map((pts.data || []).map(r => [r.id, r]))
  const cpMap = new Map((cps.data || []).map(r => [r.id, r]))
  return data.map(r => ({
    id: r.id,
    campaign_id: r.campaign_id,
    campaign_name: cpMap.get(r.campaign_id)?.name || 'Recall campaign',
    campaign_type: cpMap.get(r.campaign_id)?.campaign_type || null,
    patient_id: r.patient_id,
    patient: ptMap.get(r.patient_id) || null,
    status: r.status,
    contact_method: r.contact_method,
    responded_at: r.responded_at,
    sent_at: r.sent_at,
  }))
}

// Section B — LTC reviews due within the next SECTION_B_WINDOW_DAYS
// (including already overdue). Grouped by urgency on the client; we
// return a single ordered list.
//
// scope='own': filter to patients whose active patient_enrolments row
// points at the caller. This is a two-step filter (not a server-side
// join through a FK) because patient_enrolments has one 'active' row
// per patient — simpler to resolve patient_ids first then IN-clause.
async function loadSectionB(supabase, { providerId, scope }) {
  const today = new Date()
  const horizon = new Date(today.getTime() + SECTION_B_WINDOW_DAYS * 86400000)
  const horizonStr = horizon.toISOString().slice(0, 10)

  let scopedPatientIds = null  // null = no filter (all); array = allowlist
  if (scope === 'own' && providerId) {
    const { data: enrolments, error: enrErr } = await supabase
      .from('patient_enrolments')
      .select('patient_id')
      .eq('nominated_provider_id', providerId)
      .eq('enrolment_status', 'active')
    if (enrErr) throw enrErr
    scopedPatientIds = Array.from(new Set((enrolments || []).map(e => e.patient_id).filter(Boolean)))
    // No enrolled patients → empty result, don't bother with the plans query
    if (scopedPatientIds.length === 0) return []
  }

  let q = supabase
    .from('ltc_care_plans')
    .select(`
      id,
      patient_id,
      condition_code,
      condition_label,
      next_review_date,
      last_review_date,
      review_cadence_months,
      diagnosis_date,
      status
    `)
    .eq('status', 'active')
    .not('next_review_date', 'is', null)
    .lte('next_review_date', horizonStr)
    .order('next_review_date', { ascending: true })
    .limit(SECTION_B_LIMIT)
  if (scopedPatientIds) q = q.in('patient_id', scopedPatientIds)

  const { data, error } = await q
  if (error) throw error
  if (!data?.length) return []

  const patientIds = Array.from(new Set(data.map(r => r.patient_id).filter(Boolean)))
  const { data: pts } = patientIds.length
    ? await supabase.from('patients').select('id, first_name, last_name, nhi, phone, email').in('id', patientIds)
    : { data: [] }
  const ptMap = new Map((pts || []).map(r => [r.id, r]))
  return data.map(r => ({
    id: r.id,
    patient_id: r.patient_id,
    patient: ptMap.get(r.patient_id) || null,
    condition_code: r.condition_code,
    condition_label: r.condition_label || r.condition_code,
    next_review_date: r.next_review_date,
    last_review_date: r.last_review_date,
    review_cadence_months: r.review_cadence_months,
    diagnosis_date: r.diagnosis_date,
  }))
}

// Section C — active + recently-completed recall campaigns for a
// quick "how are my population campaigns doing?" scoreboard.
async function loadSectionC(supabase) {
  const sinceStr = new Date(Date.now() - SECTION_C_WINDOW_DAYS * 86400000).toISOString()
  const { data, error } = await supabase
    .from('recall_campaigns')
    .select('id, name, description, campaign_type, status, fired_at, scheduled_fire_at, completed_at, stats_sent, stats_responded, stats_booked, updated_at, created_at')
    .in('status', ['firing', 'completed'])
    .or(`fired_at.gte.${sinceStr},updated_at.gte.${sinceStr}`)
    .order('fired_at', { ascending: false, nullsFirst: false })
    .limit(50)
  if (error) throw error
  return (data || []).map(c => {
    const sent = c.stats_sent || 0
    const responded = c.stats_responded || 0
    const booked = c.stats_booked || 0
    const response_rate = sent > 0 ? Math.round((responded / sent) * 1000) / 10 : null
    return {
      id: c.id,
      name: c.name,
      description: c.description,
      campaign_type: c.campaign_type,
      status: c.status,
      fired_at: c.fired_at,
      completed_at: c.completed_at,
      last_activity_at: c.updated_at || c.fired_at || c.created_at,
      stats_sent: sent,
      stats_responded: responded,
      stats_booked: booked,
      response_rate,  // percent, one decimal, or null if nothing sent
    }
  })
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET')
    return res.status(405).json({ error: 'GET only' })
  }
  const auth = req.auth
  if (!auth?.provider) return res.status(401).json({ error: 'Auth required' })

  const provider = auth.provider
  const isAdmin = !!(provider.is_admin || provider.is_billing_admin)
  const requestedScope = String(req.query?.scope || '').toLowerCase()
  // Non-admin providers always resolve to 'own' — matches the mental model
  // "I own my panel". Admins may opt into 'all' for the full-practice view.
  const scope = (requestedScope === 'all' && isAdmin) ? 'all' : 'own'

  const supabase = admin()

  try {
    const [responded, ltc_due, campaign_summary] = await Promise.all([
      loadSectionA(supabase),
      loadSectionB(supabase, { providerId: provider.id, scope }),
      loadSectionC(supabase),
    ])

    // One aggregate audit row per load — see header comment for why.
    // Fire-and-forget; writeAuditEvent already swallows internal errors.
    writeAuditEvent(req, auth, {
      event_type: 'recall_dashboard.viewed',
      resource_type: 'recall_dashboard',
      metadata: {
        scope,
        section_counts: {
          responded: responded.length,
          ltc_due: ltc_due.length,
          campaign_summary: campaign_summary.length,
        },
      },
    })

    return res.status(200).json({
      scope,
      is_admin: isAdmin,
      responded,
      ltc_due,
      campaign_summary,
    })
  } catch (e) {
    console.error('[recall-dashboard] load failed:', e?.message || e)
    return res.status(500).json({ error: 'Server error' })
  }
}
