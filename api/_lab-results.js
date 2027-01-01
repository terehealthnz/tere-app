// GET /api/lab-results?patient_id=<uuid> — flatten inbound HL7 ORU
// parsed_summary.obx observations into Flowsheet-ready rows. No dedicated
// lab_results table today; results live in inbound_hl7_messages.parsed_summary
// (populated by _hl7-inbound.js on receive). Synthesising on read keeps the
// shape change contained to this endpoint; materialise later if load matters.
//
// Response: { results: [{ id, collected_at, test_name, result_value,
// result_unit, abnormal_flag, source_message_id }] }
//
// Rows emitted per message: one per OBX whose valueType is numeric (NM) or
// coded/string result (ST, SN, CE). PDF (ED), free text (FT, TX), and admin
// identifiers are filtered — Flowsheet grid is for discrete values only.

import { createClient } from '@supabase/supabase-js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

const DISCRETE_VALUE_TYPES = new Set(['NM', 'ST', 'SN', 'CE'])

function extractLabel(identifier) {
  if (!identifier) return ''
  const parts = String(identifier).split('^')
  return (parts[1] || parts[0] || '').trim()
}

function flattenMessageToResults(msg) {
  const summary = msg?.parsed_summary || {}
  const obxList = Array.isArray(summary.obx) ? summary.obx : []
  const collectedAt = summary?.order?.generatedDate
    || msg.msh_7_datetime
    || msg.received_at
  return obxList
    .filter(o => o && DISCRETE_VALUE_TYPES.has(String(o.valueType || '').toUpperCase()))
    .filter(o => o.value != null && String(o.value).trim() !== '')
    .map((o, idx) => ({
      id: `${msg.id}:${o.idx || idx}:${o.subId || ''}`,
      source_message_id: msg.id,
      collected_at: collectedAt,
      test_name: extractLabel(o.identifier),
      result_value: o.value,
      result_unit: o.units || null,
      reference_range: o.refRange || null,
      abnormal_flag: o.abnormal || null,
    }))
    .filter(r => r.test_name)
}

// Strict UUID v4/v5/any-version hex+dash shape. Defeats Supabase .or() filter
// injection (pen-test 2027-01-01 DR-01): without this, a caller could submit
// patient_id=<uuid>,status.is.null to expand the OR predicate and read rows
// belonging to other patients.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'GET only' })
  }
  const { patient_id } = req.query || {}
  if (!patient_id) {
    return res.status(400).json({ error: 'patient_id query param required' })
  }
  if (!UUID_RE.test(String(patient_id))) {
    return res.status(400).json({ error: 'patient_id must be a UUID' })
  }

  // Patient self-read path (Phase 3 GP-PMS). handler.js validates the
  // x-patient-token header and sets req.patientAuth before this runs;
  // scope strictly to the token's own patient_id.
  if (req.patientAuth) {
    if (String(req.patientAuth.patient_id) !== String(patient_id)) {
      return res.status(403).json({ error: 'Patient session can only read own lab results.' })
    }
  } else {
    // Provider-auth path. The router enforces AUTH_REQUIRED_ROUTES so
    // req.auth?.provider is present, but we do NOT currently verify that
    // the caller has a legitimate care relationship with this patient.
    // Pen-test 2027-01-01 DR-01: without this, any authed provider can
    // read any patient's lab results. Gate: caller must be admin, OR must
    // have touched this patient via a consultation (assigned / created /
    // provider_id), OR be a supervisor. Same rule as scribe-upload-url.
    const actor = req.auth?.provider
    if (!actor?.id) return res.status(401).json({ error: 'Provider session required' })
    if (!actor.is_admin && !actor.is_supervisor) {
      const supabaseScope = admin()
      const { data: consults } = await supabaseScope
        .from('consultations')
        .select('id')
        .eq('patient_id', patient_id)
        .or(`assigned_provider_id.eq.${actor.id},provider_id.eq.${actor.id},created_by.eq.${actor.id}`)
        .limit(1)
      if (!consults || consults.length === 0) {
        return res.status(403).json({ error: 'No care relationship with this patient' })
      }
    }
  }

  const supabase = admin()
  // Pull both auto-filed (filed_to_patient_id) and ambiguous-match
  // (matched_patient_id) rows. A provider on the chart sees everything
  // the HL7 inbound layer associated with this patient; the needs_review
  // queue is a separate surface, not the flowsheet gate.
  //
  // patient_id is now UUID-regex-validated above, so interpolation into the
  // .or() filter string is safe (no commas, no operator keywords).
  const { data: messages, error } = await supabase
    .from('inbound_hl7_messages')
    .select('id, msh_7_datetime, received_at, parsed_summary, status, filed_to_patient_id, matched_patient_id, superseded_by_id, msh_9_message_type')
    .or(`filed_to_patient_id.eq.${patient_id},matched_patient_id.eq.${patient_id}`)
    .is('superseded_by_id', null)
    .not('status', 'in', '(rejected,error)')
    .order('received_at', { ascending: false })
    .limit(500)

  if (error) {
    return res.status(500).json({ error: error.message })
  }

  // Keep ORU (observation results) and REF (referrals carrying results).
  // Everything else (ADT, SIU, etc) has no lab payload worth surfacing.
  const relevant = (messages || []).filter(m => {
    const type = String(m.msh_9_message_type || '').toUpperCase()
    return type.startsWith('ORU') || type.startsWith('REF')
  })

  const results = []
  for (const m of relevant) {
    results.push(...flattenMessageToResults(m))
  }

  return res.status(200).json({ results })
}
