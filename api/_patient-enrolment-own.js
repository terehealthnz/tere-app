// GET /api/patient-enrolment-own — patient's own GP enrolment summary.
//
// Phase 3 of the GP-PMS build. Powers /patient/gp (MyGP.jsx). Auth is
// patient-token-only (handler.js adds this route to PATIENT_TOKEN_READ_ROUTES
// and validates the x-patient-token header before this endpoint runs).
//
// Scoped to req.patientAuth.patient_id — no cross-patient data leak possible.

import { createClient } from '@supabase/supabase-js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' })
  if (!req.patientAuth?.patient_id) {
    return res.status(401).json({ error: 'Patient session required.' })
  }

  const supabase = admin()
  const patientId = req.patientAuth.patient_id

  // The patient_enrolments schema (Phase 1, migration 2026-11-28) enforces a
  // partial unique index on (patient_id) WHERE enrolment_status='active', so
  // at most one active row exists per patient at any time.
  const { data: enrol, error } = await supabase
    .from('patient_enrolments')
    .select(`
      id, enrolment_date, enrolment_status, concession_type,
      last_cert_date, next_review_date,
      pho_contract:pho_contracts(id, name, slug),
      nominated_provider:providers!patient_enrolments_nominated_provider_id_fkey(
        id, first_name, last_name, credential, email, photo_url
      )
    `)
    .eq('patient_id', patientId)
    .eq('enrolment_status', 'active')
    .maybeSingle()

  if (error) {
    console.error('[patient-enrolment-own] lookup failed:', error)
    return res.status(500).json({ error: 'Server error' })
  }

  // No active enrolment → return null, NOT 404. The UI uses this signal to
  // render the "not enrolled" CTA state (which is a conversion surface, not
  // an error).
  return res.status(200).json({ enrolment: enrol || null })
}
