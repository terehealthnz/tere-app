// Route: immunisations
//
// GP PMS — local Immunisation Register. Read + record vaccinations for a
// patient, and compute what's due or overdue against the NZ National
// Immunisation Schedule.
//
// Actions:
//   GET  ?action=list_by_patient&patient_id=X
//     All immunisations for a patient (ordered by administered_at desc).
//   GET  ?action=overdue&patient_id=X
//     Due + overdue vaccines for this patient, derived from dob + schedule.
//     Also returns the raw administered list so the UI can one-shot render.
//   GET  ?action=overdue_fleet&limit=N
//     Admin fleet view — all patients across the enrolled population with
//     at least one overdue vaccine. Paginated via limit (default 200).
//   POST { action:'record', immunisation: {...} }
//     Log a single administration. Writes audit_logs.
//   POST { action:'bulk_record', immunisations: [...] }
//     History import — e.g. from a GP record forward. Up to 200 per call.
//
// Auth: guardProvider — all actions require an authenticated clinician
// session. Mirrors _admin-practices.js + _recall-campaigns.js patterns.
//
// Schema reference: supabase/2026-12-12_immunisations.sql

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'
import { computeDueVaccines, VACCINE_NAMES } from '../src/lib/immunisation-schedule.js'

const ADMIN = () => createClient(
  process.env.VITE_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { autoRefreshToken: false, persistSession: false } },
)

// Fields accepted on record / bulk_record. patient_id, vaccine_code,
// vaccine_name, administered_at are required; the rest are optional with
// column defaults. source default to 'tere' server-side; never trust
// client-supplied provenance on patient-reported imports.
const RECORD_REQUIRED = ['patient_id', 'vaccine_code', 'vaccine_name', 'administered_at']
const RECORD_OPTIONAL = [
  'dose_number', 'administered_by_provider_id', 'site', 'batch_number',
  'expiry_date', 'route', 'consent_recorded', 'adverse_event', 'source', 'notes',
]
const ALLOWED_SOURCES = new Set(['tere', 'nir', 'gp_history', 'patient_reported'])
const BULK_HARD_MAX = 200

function sanitiseRow(raw, fallbackProviderId) {
  const row = {}
  for (const k of RECORD_REQUIRED) {
    if (raw[k] === undefined || raw[k] === null || raw[k] === '') return { error: `Missing ${k}` }
    row[k] = raw[k]
  }
  for (const k of RECORD_OPTIONAL) {
    if (raw[k] !== undefined) row[k] = raw[k]
  }
  if (!row.administered_by_provider_id && fallbackProviderId) {
    row.administered_by_provider_id = fallbackProviderId
  }
  if (row.source && !ALLOWED_SOURCES.has(String(row.source))) {
    return { error: `Invalid source "${row.source}"` }
  }
  if (!row.source) row.source = 'tere'
  // Normalise administered_at to ISO; reject nonsense dates early.
  const admMs = new Date(row.administered_at).getTime()
  if (!Number.isFinite(admMs)) return { error: 'administered_at is not a valid timestamp' }
  row.administered_at = new Date(admMs).toISOString()
  return { row }
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return  // guardProvider already wrote the 401/403

  const supabase = ADMIN()
  const method = req.method
  const action = req.query.action || (req.body && req.body.action)

  try {
    // ── GET list_by_patient ───────────────────────────────────────────
    if (method === 'GET' && action === 'list_by_patient') {
      const patientId = req.query.patient_id
      if (!patientId) return res.status(400).json({ error: 'patient_id required' })
      const { data, error } = await supabase
        .from('immunisations')
        .select('id, patient_id, vaccine_code, vaccine_name, dose_number, administered_at, administered_by_provider_id, site, batch_number, expiry_date, route, consent_recorded, adverse_event, source, notes, created_at')
        .eq('patient_id', patientId)
        .order('administered_at', { ascending: false })
      if (error) return res.status(500).json({ error: error.message })
      return res.status(200).json({ immunisations: data || [] })
    }

    // ── GET overdue (per patient) ─────────────────────────────────────
    if (method === 'GET' && action === 'overdue') {
      const patientId = req.query.patient_id
      if (!patientId) return res.status(400).json({ error: 'patient_id required' })

      const [{ data: patient, error: pErr }, { data: imms, error: iErr }] = await Promise.all([
        supabase.from('patients').select('id, first_name, last_name, dob').eq('id', patientId).maybeSingle(),
        supabase.from('immunisations').select('vaccine_code, dose_number, administered_at').eq('patient_id', patientId),
      ])
      if (pErr) return res.status(500).json({ error: pErr.message })
      if (iErr) return res.status(500).json({ error: iErr.message })
      if (!patient) return res.status(404).json({ error: 'Patient not found' })
      if (!patient.dob) return res.status(200).json({ patient, administered: imms || [], due: [], note: 'Patient has no DOB on file — cannot compute schedule.' })

      const due = computeDueVaccines(patient.dob, imms || [])
      return res.status(200).json({ patient, administered: imms || [], due })
    }

    // ── GET overdue_fleet (admin) ─────────────────────────────────────
    // Admin-only. Returns a flat list of (patient, overdue vaccines)
    // across the enrolled population. Keep the response small — only
    // overdue (not merely due); admin triggers the cron if they want
    // reminders fired.
    if (method === 'GET' && action === 'overdue_fleet') {
      if (!auth.provider?.is_admin) return res.status(403).json({ error: 'Admin only' })
      const hardLimit = Math.min(Math.max(1, Number(req.query.limit) || 200), 1000)

      // Fetch active enrolled patients with a DOB. We join to
      // patient_enrolments when the table exists (Phase 1 of GP PMS);
      // fall back to all patients with DOB if not.
      let patients = []
      try {
        const { data } = await supabase
          .from('patient_enrolments')
          .select('patient_id, patients!inner(id, first_name, last_name, dob, phone, email)')
          .is('end_date', null)
          .limit(hardLimit)
        if (data) patients = data.map(r => r.patients).filter(p => p && p.dob)
      } catch { /* fall through */ }
      if (!patients.length) {
        const { data } = await supabase
          .from('patients')
          .select('id, first_name, last_name, dob, phone, email')
          .not('dob', 'is', null)
          .limit(hardLimit)
        patients = data || []
      }

      // One query for all immunisations across these patients; group in JS.
      const ids = patients.map(p => p.id)
      let immsByPatient = new Map()
      if (ids.length) {
        const { data: imms } = await supabase
          .from('immunisations')
          .select('patient_id, vaccine_code, dose_number, administered_at')
          .in('patient_id', ids)
        for (const row of imms || []) {
          if (!immsByPatient.has(row.patient_id)) immsByPatient.set(row.patient_id, [])
          immsByPatient.get(row.patient_id).push(row)
        }
      }

      const rows = []
      for (const p of patients) {
        const due = computeDueVaccines(p.dob, immsByPatient.get(p.id) || [])
        const overdue = due.filter(d => d.status === 'overdue')
        if (overdue.length) rows.push({ patient: p, overdue })
      }

      // Oldest overdue first — most urgent to the top.
      rows.sort((a, b) => {
        const am = Math.min(...a.overdue.map(x => new Date(x.due_at).getTime()))
        const bm = Math.min(...b.overdue.map(x => new Date(x.due_at).getTime()))
        return am - bm
      })

      return res.status(200).json({ rows, patient_count: patients.length, overdue_count: rows.length })
    }

    // ── POST record (single) ──────────────────────────────────────────
    if (method === 'POST' && action === 'record') {
      const raw = (req.body && req.body.immunisation) || null
      if (!raw || typeof raw !== 'object') return res.status(400).json({ error: 'immunisation payload required' })

      const { row, error: sErr } = sanitiseRow(raw, auth.provider?.id)
      if (sErr) return res.status(400).json({ error: sErr })

      const { data: inserted, error: insErr } = await supabase
        .from('immunisations')
        .insert(row)
        .select('id, patient_id, vaccine_code, vaccine_name, dose_number, administered_at, source')
        .single()
      if (insErr) return res.status(500).json({ error: insErr.message })

      // Resolve any matching pending reminder so the dashboard updates.
      try {
        await supabase
          .from('immunisation_reminders')
          .update({ status: 'given' })
          .eq('patient_id', row.patient_id)
          .eq('vaccine_code', row.vaccine_code)
          .eq('status', 'pending')
      } catch { /* best-effort */ }

      try {
        await supabase.from('audit_logs').insert({
          event_type: 'immunisation_recorded',
          provider_id: auth.provider.id,
          resource_type: 'immunisation',
          resource_id: inserted.id,
          metadata: {
            patient_id: inserted.patient_id,
            vaccine_code: inserted.vaccine_code,
            dose_number: inserted.dose_number,
            source: inserted.source,
          },
        })
      } catch { /* best-effort */ }

      return res.status(200).json({ ok: true, immunisation: inserted })
    }

    // ── POST bulk_record (history import) ─────────────────────────────
    if (method === 'POST' && action === 'bulk_record') {
      const list = (req.body && req.body.immunisations) || null
      if (!Array.isArray(list) || !list.length) return res.status(400).json({ error: 'immunisations array required' })
      if (list.length > BULK_HARD_MAX) return res.status(400).json({ error: `Max ${BULK_HARD_MAX} rows per call` })

      const rows = []
      for (let i = 0; i < list.length; i += 1) {
        const { row, error: sErr } = sanitiseRow(list[i], auth.provider?.id)
        if (sErr) return res.status(400).json({ error: `Row ${i}: ${sErr}` })
        // Bulk imports are presumed historical unless explicit — stamp
        // source if the caller left it blank (sanitiseRow already defaulted
        // to 'tere'; override to gp_history for bulk import).
        if (!list[i].source) row.source = 'gp_history'
        rows.push(row)
      }

      const { data: inserted, error: insErr } = await supabase
        .from('immunisations')
        .insert(rows)
        .select('id, patient_id, vaccine_code')
      if (insErr) return res.status(500).json({ error: insErr.message })

      try {
        await supabase.from('audit_logs').insert({
          event_type: 'immunisation_bulk_imported',
          provider_id: auth.provider.id,
          resource_type: 'immunisation',
          resource_id: null,
          metadata: { rows: inserted?.length || 0, patient_ids: Array.from(new Set((inserted || []).map(r => r.patient_id))) },
        })
      } catch { /* best-effort */ }

      return res.status(200).json({ ok: true, inserted: inserted?.length || 0 })
    }

    return res.status(400).json({ error: `Unknown action "${action}" for method ${method}` })
  } catch (e) {
    console.error('[immunisations] handler error:', e)
    return res.status(500).json({ error: 'Server error' })
  }
}

// Re-export VACCINE_NAMES for test imports; no runtime effect in the handler.
export { VACCINE_NAMES }
