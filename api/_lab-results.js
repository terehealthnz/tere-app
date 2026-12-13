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

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'GET only' })
  }
  const { patient_id } = req.query || {}
  if (!patient_id) {
    return res.status(400).json({ error: 'patient_id query param required' })
  }

  // Patient self-read path (Phase 3 GP-PMS). handler.js validates the
  // x-patient-token header and sets req.patientAuth before this runs;
  // scope strictly to the token's own patient_id.
  if (req.patientAuth) {
    if (String(req.patientAuth.patient_id) !== String(patient_id)) {
      return res.status(403).json({ error: 'Patient session can only read own lab results.' })
    }
  }

  const supabase = admin()
  // Pull both auto-filed (filed_to_patient_id) and ambiguous-match
  // (matched_patient_id) rows. A provider on the chart sees everything
  // the HL7 inbound layer associated with this patient; the needs_review
  // queue is a separate surface, not the flowsheet gate.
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
