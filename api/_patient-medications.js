// /api/patient-medications — structured current-medications per patient.
// See _patient-allergens.js for the shared shape.
//
// Auth model:
//   - Default: provider session (guardProvider) — read + write
//   - Patient self-read: x-patient-token header (patient_portal_tokens
//     row that's been verified) grants a READ-ONLY view of the patient's
//     OWN medications. The patientId query param must match the token's
//     patient_id — otherwise 403. This powers the /patient/medications
//     page (MyMedications.jsx) for the repeat-Rx flow.

import { createClient } from '@supabase/supabase-js'
import { createHash } from 'crypto'
import { guardProvider } from './_auth.js'
import { resolveDataMode } from './_provider-access-gate.js'
import { writeAuditEvent } from './_audit-write.js'

const ALLOWLIST = new Set([
  'drug', 'dose', 'frequency', 'route', 'indication',
  'started_date', 'prescribed_by', 'is_active',
  'discontinued_date', 'discontinued_reason', 'notes',
])

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

function project(raw) {
  const patch = {}
  for (const [k, v] of Object.entries(raw || {})) if (ALLOWLIST.has(k)) patch[k] = v
  return patch
}

function sha256hex(s) { return createHash('sha256').update(s, 'utf8').digest('hex') }

// Validate an x-patient-token header against patient_portal_tokens.
// Returns the token row (incl patient_id) if valid + session-active.
// Mirrors the authorised() helper in _patient-portal.js.
async function resolvePatientToken(supabase, req) {
  const raw = req.headers?.['x-patient-token'] || req.headers?.['X-Patient-Token']
  if (!raw) return null
  const { data: row } = await supabase
    .from('patient_portal_tokens')
    .select('id, patient_id, patient_nhi, used_at, expires_at')
    .eq('token_hash', sha256hex(String(raw)))
    .maybeSingle()
  if (!row) return null
  if (!row.used_at) return null  // token not yet burned via /verify
  if (new Date(row.expires_at) < new Date()) return null
  return row
}

export default async function handler(req, res) {
  const supabase = admin()

  // Patient self-read path — GET only, scoped to own patient_id.
  if (req.method === 'GET') {
    const patientToken = await resolvePatientToken(supabase, req)
    if (patientToken) {
      const { patientId } = req.query || {}
      if (!patientId) return res.status(400).json({ error: 'patientId query param required' })
      if (String(patientToken.patient_id) !== String(patientId)) {
        return res.status(403).json({ error: 'Patient session can only read own medications.' })
      }
      // is_practice filter — patient self-read excludes practice-mode rows.
      const { data, error } = await supabase
        .from('patient_medications').select('*').eq('patient_id', patientId).eq('is_practice', false)
        .order('is_active', { ascending: false }).order('created_at', { ascending: false })
      if (error) { console.error('[patient-medications] patient read failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ medications: data || [] })
    }
  }

  // Provider path (default + all write methods).
  const auth = await guardProvider(req, res)
  if (!auth) return
  // Practice-mode scope for child PHI reads/writes.
  const { practice } = resolveDataMode(auth.provider, req)

  if (req.method === 'GET') {
    const { patientId } = req.query || {}
    if (!patientId) return res.status(400).json({ error: 'patientId query param required' })
    const { data, error } = await supabase
      .from('patient_medications').select('*').eq('patient_id', patientId).eq('is_practice', practice)
      .order('is_active', { ascending: false }).order('created_at', { ascending: false })
    if (error) { console.error('[patient-medications] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    return res.status(200).json({ medications: data || [] })
  }

  if (req.method === 'POST') {
    const body = req.body || {}
    if (!body.patientId || !body.drug) return res.status(400).json({ error: 'patientId + drug required' })
    const row = { patient_id: body.patientId, ...project(body),
                  is_practice: practice,
                  created_by: auth.provider?.id || null,
                  created_by_name: auth.provider?.display_name || auth.email || null }
    const { data, error } = await supabase.from('patient_medications').insert(row).select().single()
    if (error) { console.error('[patient-medications] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    writeAuditEvent(req, auth, {
      event_type: 'patient.medication.added',
      resource_type: 'patient_medication', resource_id: data?.id,
      metadata: { patient_id: body.patientId, drug: body.drug, practice },
    })
    return res.status(200).json({ medication: data })
  }

  if (req.method === 'PATCH') {
    const { id } = req.query || {}
    if (!id) return res.status(400).json({ error: 'id query param required' })
    const patch = project(req.body || {})
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'No allowed columns in patch' })
    patch.updated_at = new Date().toISOString()
    const { data, error } = await supabase.from('patient_medications').update(patch).eq('id', id).eq('is_practice', practice).select().single()
    if (error) { console.error('[patient-medications] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    writeAuditEvent(req, auth, {
      event_type: 'patient.medication.updated',
      resource_type: 'patient_medication', resource_id: id,
      metadata: { patient_id: data?.patient_id, fields: Object.keys(patch), practice },
    })
    return res.status(200).json({ medication: data })
  }

  if (req.method === 'DELETE') {
    const { id } = req.query || {}
    if (!id) return res.status(400).json({ error: 'id query param required' })
    const { error } = await supabase.from('patient_medications').delete().eq('id', id).eq('is_practice', practice)
    if (error) { console.error('[patient-medications] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    writeAuditEvent(req, auth, {
      event_type: 'patient.medication.deleted',
      resource_type: 'patient_medication', resource_id: id,
      metadata: { practice },
    })
    return res.status(200).json({ ok: true })
  }

  return res.status(405).json({ error: 'Method not allowed' })
}
