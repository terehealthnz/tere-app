// GET /api/call-attempts?consultation_id=<uuid>
//   List all call attempts for a consult, newest first. Provider-authed.
//   Used by the CallAttemptsSection on ClinicianPatient to render the
//   per-consult contact-attempt timeline.
//
// See supabase/2026-12-03_consult_call_attempts.sql for the schema.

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
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' })
  const auth = await guardProvider(req, res)
  if (!auth) return

  const consultationId = req.query?.consultation_id
  if (!consultationId) return res.status(400).json({ error: 'consultation_id required' })

  const supabase = admin()
  const { data, error } = await supabase
    .from('consult_call_attempts')
    .select('id, consultation_id, provider_id, provider_display_name, attempted_at, channel, outcome, outcome_at, duration_sec, reason')
    .eq('consultation_id', consultationId)
    .order('attempted_at', { ascending: false })
    .limit(100)

  if (error) {
    console.error('[call-attempts] list failed:', error.message)
    return res.status(500).json({ error: 'Server error' })
  }

  return res.status(200).json({ attempts: data || [] })
}
