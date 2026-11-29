// Shared verifier for the magic-link patient portal session token.
//
// Phase 3 of the GP-PMS build. The patient portal (/patient/portal) issues
// a token via /api/patient-portal?action=verify. The raw token is handed
// to the client, the SHA-256 hash is stored in patient_portal_tokens with
// an expires_at and (post-verify) used_at. All subsequent patient portal
// requests send the raw token in the x-patient-token header.
//
// handler.js calls verifyPatientPortalToken() BEFORE guardProvider on the
// PATIENT_TOKEN_READ_ROUTES whitelist; a valid session short-circuits the
// provider-auth path (which would otherwise 403 on MFA_REQUIRED), and the
// resolved {patient_id, token_id} is stashed on req.patientAuth so the
// downstream endpoint can scope its query to that patient only.

import { createClient } from '@supabase/supabase-js'
import { createHash } from 'crypto'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

function sha256hex(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

export async function verifyPatientPortalToken(req) {
  const raw = req.headers?.['x-patient-token'] || req.headers?.['X-Patient-Token']
  if (!raw) return null
  const supabase = admin()
  const { data: row, error } = await supabase
    .from('patient_portal_tokens')
    .select('id, patient_id, patient_nhi, used_at, expires_at')
    .eq('token_hash', sha256hex(String(raw)))
    .maybeSingle()
  if (error || !row) return null
  // Token must have been exchanged via /verify (used_at set) and not expired.
  if (!row.used_at) return null
  if (new Date(row.expires_at) < new Date()) return null
  return { patient_id: row.patient_id, patient_nhi: row.patient_nhi, token_id: row.id }
}
