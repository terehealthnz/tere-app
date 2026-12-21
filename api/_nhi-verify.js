// POST /api/nhi-verify
//
// Clinician explicitly confirms an HNZ NHI candidate matches the patient
// in front of them. Noel Babu (IN-3589 Round 3, 2026-12-20): HNZ's position
// is that a demographic $match returns candidates to check against the
// patient, not a confirmed identity. The clinician must eyeball at least
// name + DOB + gender + primary residential address before the NHI is
// treated as attached.
//
// Body: { patient_id, consultation_id?, acknowledged_fields: ['name','dob','gender','address'] }
//
// Behaviour:
//   1. Loads the candidate (patients.nhi_candidate + nhi_candidate_data).
//   2. Promotes: patients.nhi = candidate, nhi_verified_at = now(),
//      nhi_verified_by = provider.id, nhi_verification_source = 'manual',
//      gender_nhi = candidate_data.gender,
//      nhi_verified_snapshot = the 4 fields at this moment.
//   3. Clears candidate columns so the yellow card goes away on re-fetch.
//   4. Writes an audit_logs row with before/after. append-only.
//
// Returns the updated patient row so the chart can re-render without a
// second round-trip.

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const auth = await guardProvider(req, res)
  if (!auth) return

  const { patient_id, consultation_id, acknowledged_fields, action, reason, mismatched_fields_accepted } = req.body || {}
  if (!patient_id) return res.status(400).json({ error: 'patient_id required' })

  const supabase = admin()

  const { data: patient, error: fetchErr } = await supabase
    .from('patients')
    .select('id, nhi, nhi_candidate, nhi_candidate_data, nhi_verified_at, first_name, last_name, date_of_birth')
    .eq('id', patient_id)
    .maybeSingle()
  if (fetchErr) { console.error('[nhi-verify] fetch failed:', fetchErr); return res.status(500).json({ error: 'Server error' }) }
  if (!patient) return res.status(404).json({ error: 'Patient not found' })

  if (!patient.nhi_candidate || !patient.nhi_candidate_data) {
    return res.status(400).json({ error: 'no_candidate', message: 'No NHI candidate to reject or verify. Re-run the HNZ lookup first.' })
  }

  // IN-3589 Round 3: clinician rejected the candidate because the 4-field
  // compare obviously didn't match the patient in front of them. Clear the
  // candidate off the patient row + audit-log the rejection. Nothing is
  // promoted to patients.nhi, so downstream flows stay NHI-less.
  const now = new Date().toISOString()
  if (action === 'reject') {
    const rejectedNhi = patient.nhi_candidate
    const rejectedData = patient.nhi_candidate_data
    const { error: rejErr } = await supabase
      .from('patients')
      .update({
        nhi_candidate:            null,
        nhi_candidate_data:       null,
        // IMPORTANT: keep nhi_candidate_fetched_at set so nhi-refresh
        // treats the row as "we asked HNZ, clinician rejected the result,
        // don't re-populate with the same wrong candidate on next chart
        // refresh". The sentinel (fetched_at non-null + candidate null)
        // is the "rejected" state. A force=1 refresh bypasses it.
        nhi_candidate_fetched_at: now,
        updated_at:               now,
      })
      .eq('id', patient_id)
    if (rejErr) { console.error('[nhi-verify] reject update failed:', rejErr); return res.status(500).json({ error: 'Server error' }) }
    await supabase.from('audit_logs').insert({
      event_type:      'nhi_candidate_rejected',
      provider_id:     auth.providerId,
      consultation_id: consultation_id || null,
      patient_ref:     rejectedNhi,
      metadata: {
        patient_id,
        rejected_nhi: rejectedNhi,
        rejected_candidate_snapshot: rejectedData,
        reason: reason || 'fields_do_not_match',
      },
    }).then(({ error }) => { if (error) console.warn('[nhi-verify] reject audit insert failed:', error.message) })
    return res.status(200).json({ ok: true, action: 'rejected', patient_id })
  }

  // Default action is 'verify' — require the 4-field acknowledgement.
  const required = ['name', 'dob', 'gender', 'address']
  const ack = Array.isArray(acknowledged_fields) ? acknowledged_fields : []
  const missing = required.filter(f => !ack.includes(f))
  if (missing.length) {
    return res.status(400).json({
      error: 'incomplete_verification',
      message: `Clinician must confirm all 4 fields before verify: ${missing.join(', ')} outstanding`,
    })
  }

  const candidateData = patient.nhi_candidate_data || {}

  const mismatchAccepted = Array.isArray(mismatched_fields_accepted) ? mismatched_fields_accepted : []
  const snapshot = {
    name:    candidateData.name || null,
    dob:     candidateData.dob || null,
    gender:  candidateData.gender || null,
    address: candidateData.address_parts || candidateData.address || null,
    verified_at: now,
    verified_by: auth.providerId,
    acknowledged_fields: ack,
    // IN-3589 Round 3 (Noel Babu 2026-12-20): clinician may legitimately
    // verify despite HNZ drift (patient moved, married, HNZ record
    // out of date). Capture which fields the clinician accepted as
    // different so the audit trail shows "clinician verified despite
    // address mismatch" — makes any after-the-fact review trivial.
    mismatched_fields_accepted: mismatchAccepted,
  }

  const { data: updated, error: updateErr } = await supabase
    .from('patients')
    .update({
      nhi:                         patient.nhi_candidate,
      nhi_verified_at:             now,
      nhi_verified_by:             auth.providerId,
      nhi_verification_source:     'manual',
      nhi_verified_snapshot:       snapshot,
      gender_nhi:                  candidateData.gender || null,
      // Clear the candidate — the card goes away on re-render. nhi_refresh
      // continues to pull snapshots against patients.nhi from here on.
      nhi_candidate:               null,
      nhi_candidate_data:          null,
      nhi_candidate_fetched_at:    null,
      updated_at:                  now,
    })
    .eq('id', patient_id)
    .select('id, nhi, nhi_verified_at, nhi_verified_by, nhi_verification_source, gender_nhi, nhi_verified_snapshot')
    .single()
  if (updateErr) {
    console.error('[nhi-verify] update failed:', updateErr)
    // Unique collision on patients.nhi (idx_patients_nhi_unique): another
    // patient row in the DB already has this NHI. Common in sandbox after
    // repeated seeds, and real in prod if a patient has two chart records
    // that need merging. Surface a specific, actionable error to the UI +
    // the id of the existing holder so an admin can merge if needed.
    if (updateErr.code === '23505' || /duplicate key|already exists/i.test(updateErr.message || '')) {
      const { data: existing } = await supabase
        .from('patients')
        .select('id, first_name, last_name, date_of_birth, nhi_verified_at')
        .eq('nhi', patient.nhi_candidate)
        .maybeSingle()
      return res.status(409).json({
        error: 'duplicate_nhi',
        message: `Another patient record already holds NHI ${patient.nhi_candidate}. Admin can merge the two records; this chart cannot attach the NHI until the duplicate is resolved.`,
        duplicate_patient: existing || null,
      })
    }
    return res.status(500).json({ error: 'Server error', detail: updateErr.message || null })
  }

  // Promote the verified NHI onto the current consultation too, so every
  // downstream endpoint that stamps consult.patient_nhi onto outbound
  // artefacts (prescriptions, GP letters, ACC, record-forward) picks up
  // the verified value immediately without waiting for a page refresh.
  if (consultation_id) {
    const { error: cErr } = await supabase
      .from('consultations')
      .update({ patient_nhi: patient.nhi_candidate })
      .eq('id', consultation_id)
      .is('patient_nhi', null)  // only stamp if not already set — don't clobber
    if (cErr) console.warn('[nhi-verify] consult stamp failed:', cErr.message)
  }

  // Append-only audit event. audit_logs has delete/update triggers so an
  // attacker with service_role can't rewrite the trail later. Schema shape
  // matches api/_audit.js: event_type + provider_id + consultation_id +
  // patient_ref (NHI) + metadata (JSONB). The 4-field compare snapshot
  // lands in metadata.before + metadata.after.
  await supabase.from('audit_logs').insert({
    event_type:      'nhi_verified',
    provider_id:     auth.providerId,
    consultation_id: consultation_id || null,
    patient_ref:     updated.nhi,
    metadata: {
      patient_id,
      before: { nhi: patient.nhi, nhi_verified_at: patient.nhi_verified_at },
      after:  { nhi: updated.nhi, nhi_verified_at: updated.nhi_verified_at, source: 'manual', snapshot },
      acknowledged_fields: ack,
    },
  }).then(({ error }) => {
    if (error) console.warn('[nhi-verify] audit insert failed:', error.message)
  })

  return res.status(200).json({ ok: true, patient: updated })
}
