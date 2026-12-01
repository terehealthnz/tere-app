// /api/provider-shift-rates — admin CRUD for provider shift-rate windows.
//
// See supabase/2026-12-01_provider_shift_rates.sql for the schema. Each
// row defines a time window (days-of-week × start/end NZT) with a rate
// the provider earns for a consult falling in that window. Admin-only
// mutations; providers can read their own rows.
//
// GET  ?provider_id=UUID          — list rows for one provider
// GET                             — list all rows (admin)
// POST { provider_id, label, days_of_week, start_time_nzt, end_time_nzt,
//        rate_nzd, employer_type?, priority?, effective_from?,
//        effective_until?, notes? }
// PATCH { id, ...fields }          — update a row
// DELETE { id }                    — delete a row (hard delete; set active=false
//                                    via PATCH if you want to preserve history)

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

function assertAdmin(provider) {
  if (!provider?.is_admin) return { statusCode: 403, message: 'Admin role required' }
  return null
}

const MAX_RATE = 500

// Light validation shared by POST + PATCH payloads.
function validateRow(row, { allowPartial = false } = {}) {
  const errors = []
  if (!allowPartial || row.label != null) {
    if (!row.label || String(row.label).trim().length === 0) errors.push('label required')
  }
  if (!allowPartial || row.days_of_week != null) {
    if (!Array.isArray(row.days_of_week) || row.days_of_week.length === 0) {
      errors.push('days_of_week required (array of 0..6)')
    } else if (row.days_of_week.some(d => !Number.isInteger(d) || d < 0 || d > 6)) {
      errors.push('days_of_week entries must be integers 0..6')
    }
  }
  if (!allowPartial || row.start_time_nzt != null) {
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(String(row.start_time_nzt))) errors.push('start_time_nzt must be HH:MM')
  }
  if (!allowPartial || row.end_time_nzt != null) {
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(String(row.end_time_nzt))) errors.push('end_time_nzt must be HH:MM')
  }
  if (!allowPartial || row.rate_nzd != null) {
    const n = Number(row.rate_nzd)
    if (!Number.isFinite(n) || n < 0 || n > MAX_RATE) errors.push(`rate_nzd must be 0..${MAX_RATE}`)
  }
  if (row.employer_type != null && String(row.employer_type).trim().length === 0) {
    errors.push('employer_type cannot be empty string (use null instead)')
  }
  if (row.priority != null && (!Number.isInteger(row.priority) || row.priority < 0 || row.priority > 1000)) {
    errors.push('priority must be an integer 0..1000')
  }
  return errors
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  const { provider } = auth
  const supabase = admin()

  try {
    if (req.method === 'GET') {
      const requested = req.query?.provider_id
      // Non-admin providers may only see their own rows.
      if (!provider.is_admin) {
        if (!requested || String(requested) !== String(provider.id)) {
          return res.status(403).json({ error: 'Admin role required' })
        }
      }
      let q = supabase.from('provider_shift_rates').select('*').order('priority', { ascending: false }).order('created_at', { ascending: false })
      if (requested) q = q.eq('provider_id', requested)
      const { data, error } = await q
      if (error) return res.status(500).json({ error: error.message })
      return res.status(200).json({ rows: data || [] })
    }

    if (req.method === 'POST') {
      const err = assertAdmin(provider)
      if (err) return res.status(err.statusCode).json({ error: err.message })
      const body = req.body || {}
      const problems = validateRow(body)
      if (!body.provider_id) problems.push('provider_id required')
      if (problems.length) return res.status(400).json({ error: problems.join('; ') })
      const { data, error } = await supabase
        .from('provider_shift_rates')
        .insert({
          provider_id:     body.provider_id,
          label:           String(body.label).trim(),
          days_of_week:    body.days_of_week,
          start_time_nzt:  body.start_time_nzt,
          end_time_nzt:    body.end_time_nzt,
          rate_nzd:        Number(body.rate_nzd),
          employer_type:   body.employer_type || null,
          priority:        Number.isInteger(body.priority) ? body.priority : 100,
          active:          body.active !== false,
          effective_from:  body.effective_from || null,
          effective_until: body.effective_until || null,
          notes:           body.notes || null,
          created_by_provider_id: provider.id,
        })
        .select().single()
      if (error) return res.status(500).json({ error: error.message })
      return res.status(200).json({ row: data })
    }

    if (req.method === 'PATCH') {
      const err = assertAdmin(provider)
      if (err) return res.status(err.statusCode).json({ error: err.message })
      const body = req.body || {}
      if (!body.id) return res.status(400).json({ error: 'id required' })
      const problems = validateRow(body, { allowPartial: true })
      if (problems.length) return res.status(400).json({ error: problems.join('; ') })
      const updates = {}
      for (const k of ['label', 'days_of_week', 'start_time_nzt', 'end_time_nzt', 'employer_type', 'notes', 'effective_from', 'effective_until']) {
        if (k in body) updates[k] = body[k]
      }
      if ('rate_nzd' in body) updates.rate_nzd = Number(body.rate_nzd)
      if ('priority' in body) updates.priority = Number(body.priority)
      if ('active'   in body) updates.active   = !!body.active
      updates.updated_at = new Date().toISOString()
      const { data, error } = await supabase
        .from('provider_shift_rates')
        .update(updates).eq('id', body.id).select().single()
      if (error) return res.status(500).json({ error: error.message })
      return res.status(200).json({ row: data })
    }

    if (req.method === 'DELETE') {
      const err = assertAdmin(provider)
      if (err) return res.status(err.statusCode).json({ error: err.message })
      const id = req.body?.id || req.query?.id
      if (!id) return res.status(400).json({ error: 'id required' })
      const { error } = await supabase.from('provider_shift_rates').delete().eq('id', id)
      if (error) return res.status(500).json({ error: error.message })
      return res.status(200).json({ ok: true })
    }

    return res.status(405).json({ error: 'Method not allowed' })
  } catch (e) {
    console.error('[provider-shift-rates] error:', e)
    return res.status(500).json({ error: 'Server error' })
  }
}
