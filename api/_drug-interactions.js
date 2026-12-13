// /api/drug-interactions — admin CRUD surface for the drug_interactions
// table that backs the PrescribeModal safety banner.
//
// This endpoint is the admin viewer (AdminDrugInteractions.jsx). The
// per-prescription check runs through /api/drug-interaction-check so the
// prescribing path can return in one round trip without loading the
// entire table client-side.
//
// Auth model: guardProvider + inline is_admin check. The interactions
// table is non-PHI (a reference catalogue) but mutating it changes a
// clinical-safety surface, so writes are admin-only.
//
// Actions:
//   GET  ?action=list                        → list all interactions
//   POST { action: 'create', ...row }        → insert
//   POST { action: 'update', id, ...row }    → patch
//   POST { action: 'delete', id }            → remove

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

const VALID_SEVERITY = new Set(['contraindicated', 'major', 'moderate', 'minor'])

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

function isAdmin(provider) {
  return Boolean(provider?.is_admin)
}

// Normalise a drug name for storage + comparison: lowercase, trim, collapse
// internal whitespace. Mirrors the check endpoint so a row inserted via the
// admin viewer matches a name typed in PrescribeModal regardless of case.
function normName(v) {
  return String(v || '').toLowerCase().trim().replace(/\s+/g, ' ')
}

function projectInteraction(body) {
  const row = {}
  if (body.drug_a !== undefined)      row.drug_a      = normName(body.drug_a)
  if (body.drug_b !== undefined)      row.drug_b      = normName(body.drug_b)
  if (body.severity !== undefined)    row.severity    = String(body.severity || '').toLowerCase().trim()
  if (body.description !== undefined) row.description = String(body.description || '').trim()
  if (body.management !== undefined)  row.management  = String(body.management || '').trim()
  if (body.source !== undefined)      row.source      = String(body.source || '').trim()
  return row
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (!isAdmin(auth.provider)) {
    return res.status(403).json({ error: 'admin only' })
  }
  const supabase = admin()

  try {
    if (req.method === 'GET') {
      const action = req.query?.action || 'list'
      if (action !== 'list') return res.status(400).json({ error: `unknown GET action "${action}"` })
      const { data, error } = await supabase
        .from('drug_interactions')
        .select('id, drug_a, drug_b, severity, description, management, source, created_at')
        .order('severity', { ascending: true })
        .order('drug_a',   { ascending: true })
      if (error) {
        console.error('[drug-interactions] list failed:', error.message)
        return res.status(500).json({ error: 'Server error' })
      }
      return res.status(200).json({ interactions: data || [] })
    }

    if (req.method === 'POST') {
      const body = req.body || {}
      const action = body.action

      if (action === 'create') {
        const row = projectInteraction(body)
        if (!row.drug_a || !row.drug_b) {
          return res.status(400).json({ error: 'drug_a + drug_b required' })
        }
        if (!VALID_SEVERITY.has(row.severity)) {
          return res.status(400).json({ error: `severity must be one of ${[...VALID_SEVERITY].join(', ')}` })
        }
        if (!row.description) {
          return res.status(400).json({ error: 'description required' })
        }
        if (!row.source) row.source = 'manual'
        if (!row.management) row.management = ''
        const { data, error } = await supabase
          .from('drug_interactions')
          .insert(row).select().single()
        if (error) {
          console.error('[drug-interactions] create failed:', error.message)
          return res.status(500).json({ error: 'Server error' })
        }
        return res.status(200).json({ interaction: data })
      }

      if (action === 'update') {
        const { id } = body
        if (!id) return res.status(400).json({ error: 'id required' })
        const patch = projectInteraction(body)
        if (patch.severity !== undefined && !VALID_SEVERITY.has(patch.severity)) {
          return res.status(400).json({ error: `severity must be one of ${[...VALID_SEVERITY].join(', ')}` })
        }
        if (Object.keys(patch).length === 0) {
          return res.status(400).json({ error: 'no fields to update' })
        }
        const { data, error } = await supabase
          .from('drug_interactions')
          .update(patch).eq('id', id).select().single()
        if (error) {
          console.error('[drug-interactions] update failed:', error.message)
          return res.status(500).json({ error: 'Server error' })
        }
        return res.status(200).json({ interaction: data })
      }

      if (action === 'delete') {
        const { id } = body
        if (!id) return res.status(400).json({ error: 'id required' })
        const { error } = await supabase
          .from('drug_interactions')
          .delete().eq('id', id)
        if (error) {
          console.error('[drug-interactions] delete failed:', error.message)
          return res.status(500).json({ error: 'Server error' })
        }
        return res.status(200).json({ ok: true })
      }

      return res.status(400).json({ error: `unknown POST action "${action}"` })
    }

    return res.status(405).json({ error: 'Method not allowed' })
  } catch (e) {
    console.error('[drug-interactions] handler error:', e)
    return res.status(500).json({ error: 'Server error' })
  }
}
