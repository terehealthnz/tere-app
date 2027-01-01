// Admin fleet-management endpoint for rural_practices across all PHOs.
//
// Actions:
//   GET    ?action=list            → aggregate list of practices with 30d
//                                    consult counts + last platform_invoice.
//   POST   action=update           → patch editable fields on rural_practices.
//                                    body: { practice_id, patch: {...} }
//   POST   action=create           → insert new rural_practices row.
//                                    body: { pho_contract_id, name, slug, ... }
//   POST   action=rotate_access_code → generate new 10-char alphanumeric
//                                    booking_access_code, save, return once.
//                                    body: { practice_id }
//
// Auth: guardProvider + is_admin, matching the pattern used by
// _admin-triage-runs.js + _admin-ops-drafts.js + _admin-gp-config.js.
//
// Audit: every mutation writes an audit_logs row (append-only, enforced by
// trigger — see supabase/2026-08-04_audit_logs_schema_reconcile.sql).

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

// Fields that admin can patch on rural_practices via the update action.
// booking_access_code is intentionally NOT here — use rotate_access_code
// so the plaintext value is never round-tripped from the client.
const UPDATABLE_FIELDS = new Set([
  'billing_email',
  'billing_contact_name',
  'overflow_timeout_minutes',
  'mo_endpoint_url',
  'mo_endpoint_identifier',
  'nzbn',
  'hpi_fac_id',
  'active',
  'gp_email',
  'phone',
  'address',
  'name',
])

// Fields accepted at create time. pho_contract_id + name + slug are required;
// the rest are optional and fall back to column defaults.
const CREATE_FIELDS = new Set([
  'pho_contract_id',
  'name',
  'slug',
  'billing_email',
  'billing_contact_name',
  'overflow_timeout_minutes',
  'mo_endpoint_url',
  'mo_endpoint_identifier',
  'nzbn',
  'hpi_fac_id',
  'gp_email',
  'phone',
  'address',
  'active',
])

function makeAccessCode() {
  // 10-char alphanumeric, excludes ambiguous 0/O/1/l/I so a human can read
  // it off a label without confusion. 59^10 keyspace is plenty for an
  // internal practice-staff code.
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'
  let out = ''
  for (let i = 0; i < 10; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)]
  }
  return out
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (!auth.provider?.is_admin) return res.status(403).json({ error: 'Admin only' })

  if (req.method === 'GET') return handleGet(req, res, auth)
  if (req.method === 'POST') return handlePost(req, res, auth)
  return res.status(405).json({ error: 'Method not allowed' })
}

async function handleGet(req, res, auth) {
  const action = (req.query?.action || '').toString()
  if (action !== 'list') return res.status(400).json({ error: 'action=list required' })

  const supabase = admin()

  // Pull rural_practices + PHO contract fields in one go (foreign-table select).
  const { data: practices, error: pErr } = await supabase
    .from('rural_practices')
    .select(`
      id, name, slug, active, billing_email, billing_contact_name,
      overflow_timeout_minutes, mo_endpoint_url, mo_endpoint_identifier,
      nzbn, hpi_fac_id, gp_email, phone, address, created_at,
      pho_contract_id,
      pho_contracts:pho_contract_id ( id, name, slug, billing_model )
    `)
    .order('name', { ascending: true })

  if (pErr) return res.status(500).json({ error: pErr.message })

  const windowStart = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()

  // Aggregate consults in the 30-day window grouped by rural_practice_id.
  // We fetch minimal columns and roll up in JS to avoid an RPC.
  const { data: consultRows, error: cErr } = await supabase
    .from('consultations')
    .select('rural_practice_id, overflow_taken_at')
    .not('rural_practice_id', 'is', null)
    .gte('created_at', windowStart)

  if (cErr) return res.status(500).json({ error: cErr.message })

  const consultTotals = new Map()
  const overflowTotals = new Map()
  for (const row of consultRows || []) {
    const key = row.rural_practice_id
    consultTotals.set(key, (consultTotals.get(key) || 0) + 1)
    if (row.overflow_taken_at) {
      overflowTotals.set(key, (overflowTotals.get(key) || 0) + 1)
    }
  }

  // Last-consult-ever per practice. Separate from the 30-day rollup so we
  // can surface "seeded but never used" rows in the admin UI — a practice
  // with 0 consults_last_30d AND null last_consult_at is a silent setup
  // failure (receptionist never onboarded, billing_email missing, etc).
  // Pen-test 2027-01-02 audit DR-ADM1. Pull (rural_practice_id, created_at)
  // desc with a generous limit so the 27 seeded + future practices all land
  // their most-recent row in the first page. Iterate once and keep first-seen.
  const { data: lastConsultRows } = await supabase
    .from('consultations')
    .select('rural_practice_id, created_at')
    .not('rural_practice_id', 'is', null)
    .eq('is_practice', false)
    .order('created_at', { ascending: false })
    .limit(2000)

  const lastConsultByPractice = new Map()
  for (const row of lastConsultRows || []) {
    if (!lastConsultByPractice.has(row.rural_practice_id)) {
      lastConsultByPractice.set(row.rural_practice_id, row.created_at)
    }
  }

  // Last platform invoice per practice (highest billing_period_start).
  const { data: invoiceRows, error: iErr } = await supabase
    .from('platform_invoices')
    .select('rural_practice_id, total_cents, status, billing_period_start')
    .order('billing_period_start', { ascending: false })

  if (iErr) return res.status(500).json({ error: iErr.message })

  const lastInvoiceByPractice = new Map()
  for (const row of invoiceRows || []) {
    if (!lastInvoiceByPractice.has(row.rural_practice_id)) {
      lastInvoiceByPractice.set(row.rural_practice_id, row)
    }
  }

  const rows = (practices || []).map(p => {
    const pho = p.pho_contracts || {}
    const inv = lastInvoiceByPractice.get(p.id) || null
    return {
      practice_id: p.id,
      name: p.name,
      slug: p.slug,
      pho_contract_id: p.pho_contract_id,
      pho_name: pho.name || null,
      pho_slug: pho.slug || null,
      pho_billing_model: pho.billing_model || null,
      active: p.active,
      overflow_timeout_minutes: p.overflow_timeout_minutes,
      billing_email: p.billing_email,
      billing_contact_name: p.billing_contact_name,
      mo_endpoint_url: p.mo_endpoint_url,
      mo_endpoint_identifier: p.mo_endpoint_identifier,
      nzbn: p.nzbn,
      hpi_fac_id: p.hpi_fac_id,
      gp_email: p.gp_email,
      phone: p.phone,
      address: p.address,
      consults_last_30d: consultTotals.get(p.id) || 0,
      overflow_consults_last_30d: overflowTotals.get(p.id) || 0,
      last_consult_at: lastConsultByPractice.get(p.id) || null,
      days_since_last_consult: lastConsultByPractice.get(p.id)
        ? Math.floor((Date.now() - new Date(lastConsultByPractice.get(p.id)).getTime()) / (24*60*60*1000))
        : null,
      last_invoice_total_cents: inv ? inv.total_cents : null,
      last_invoice_status: inv ? inv.status : null,
      last_invoice_period_start: inv ? inv.billing_period_start : null,
    }
  })

  // Also return the list of PHO contracts so the create modal can offer a picker.
  const { data: phoList } = await supabase
    .from('pho_contracts')
    .select('id, name, slug, billing_model, active')
    .eq('active', true)
    .order('name', { ascending: true })

  return res.status(200).json({ practices: rows, pho_contracts: phoList || [] })
}

async function handlePost(req, res, auth) {
  let body = {}
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {})
  } catch {
    return res.status(400).json({ error: 'Invalid JSON body' })
  }

  const action = (body.action || req.query?.action || '').toString()
  if (action === 'update') return handleUpdate(req, res, auth, body)
  if (action === 'create') return handleCreate(req, res, auth, body)
  if (action === 'rotate_access_code') return handleRotateCode(req, res, auth, body)
  return res.status(400).json({ error: 'Unknown action. Use update, create, or rotate_access_code.' })
}

async function handleUpdate(req, res, auth, body) {
  const practiceId = body.practice_id
  const patchIn = body.patch
  if (!practiceId || typeof practiceId !== 'string') {
    return res.status(400).json({ error: 'practice_id required' })
  }
  if (!patchIn || typeof patchIn !== 'object') {
    return res.status(400).json({ error: 'patch object required' })
  }

  const patch = {}
  for (const key of Object.keys(patchIn)) {
    if (!UPDATABLE_FIELDS.has(key)) continue
    patch[key] = patchIn[key]
  }

  // Validate overflow_timeout_minutes is 0-240 inclusive.
  if ('overflow_timeout_minutes' in patch) {
    const n = Number(patch.overflow_timeout_minutes)
    if (!Number.isFinite(n) || n < 0 || n > 240 || !Number.isInteger(n)) {
      return res.status(400).json({ error: 'overflow_timeout_minutes must be an integer 0-240' })
    }
    patch.overflow_timeout_minutes = n
  }

  // Validate active is a boolean if present.
  if ('active' in patch && typeof patch.active !== 'boolean') {
    return res.status(400).json({ error: 'active must be boolean' })
  }

  // Trim string fields and coerce empty strings to null so nullable columns
  // actually clear rather than being stored as ''.
  for (const key of Object.keys(patch)) {
    if (typeof patch[key] === 'string') {
      const trimmed = patch[key].trim()
      patch[key] = trimmed === '' ? null : trimmed
    }
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: 'No updatable fields in patch' })
  }

  const supabase = admin()

  // Load before so we can audit-diff.
  const { data: before, error: loadErr } = await supabase
    .from('rural_practices')
    .select('id, name, slug, billing_email, billing_contact_name, overflow_timeout_minutes, mo_endpoint_url, mo_endpoint_identifier, nzbn, hpi_fac_id, active, gp_email, phone, address')
    .eq('id', practiceId)
    .maybeSingle()

  if (loadErr) return res.status(500).json({ error: loadErr.message })
  if (!before) return res.status(404).json({ error: 'Practice not found' })

  const { error: upErr } = await supabase
    .from('rural_practices')
    .update(patch)
    .eq('id', practiceId)

  if (upErr) return res.status(500).json({ error: upErr.message })

  // Compute diff for audit metadata. Only logs the keys that actually changed.
  const diff = {}
  for (const key of Object.keys(patch)) {
    if (before[key] !== patch[key]) diff[key] = { from: before[key] ?? null, to: patch[key] ?? null }
  }

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'rural_practice_updated',
      provider_id: auth.provider.id,
      resource_type: 'rural_practice',
      resource_id: practiceId,
      metadata: { practice_name: before.name, diff },
    })
  } catch { /* best-effort */ }

  return res.status(200).json({ ok: true, practice_id: practiceId, fields_changed: Object.keys(diff) })
}

async function handleCreate(req, res, auth, body) {
  const phoContractId = body.pho_contract_id
  const name = (body.name || '').toString().trim()
  const slug = (body.slug || '').toString().trim()

  if (!phoContractId || typeof phoContractId !== 'string') {
    return res.status(400).json({ error: 'pho_contract_id required' })
  }
  if (!name) return res.status(400).json({ error: 'name required' })
  if (!slug) return res.status(400).json({ error: 'slug required' })
  if (!/^[a-z0-9-]+$/.test(slug)) {
    return res.status(400).json({ error: 'slug must be lowercase alphanumeric + hyphens' })
  }

  const row = { pho_contract_id: phoContractId, name, slug }

  for (const key of Object.keys(body)) {
    if (!CREATE_FIELDS.has(key)) continue
    if (key === 'pho_contract_id' || key === 'name' || key === 'slug') continue
    let v = body[key]
    if (typeof v === 'string') {
      const trimmed = v.trim()
      v = trimmed === '' ? null : trimmed
    }
    row[key] = v
  }

  if ('overflow_timeout_minutes' in row) {
    const n = Number(row.overflow_timeout_minutes)
    if (!Number.isFinite(n) || n < 0 || n > 240 || !Number.isInteger(n)) {
      return res.status(400).json({ error: 'overflow_timeout_minutes must be an integer 0-240' })
    }
    row.overflow_timeout_minutes = n
  }

  if ('active' in row && typeof row.active !== 'boolean') {
    return res.status(400).json({ error: 'active must be boolean' })
  }

  const supabase = admin()

  const { data: inserted, error: insErr } = await supabase
    .from('rural_practices')
    .insert(row)
    .select('id, name, slug, pho_contract_id')
    .single()

  if (insErr) {
    // Unique violation on slug surfaces as a Postgres 23505.
    const msg = insErr.message || 'Insert failed'
    const status = /duplicate|unique/i.test(msg) ? 409 : 500
    return res.status(status).json({ error: msg })
  }

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'rural_practice_created',
      provider_id: auth.provider.id,
      resource_type: 'rural_practice',
      resource_id: inserted.id,
      metadata: { practice_name: inserted.name, slug: inserted.slug, pho_contract_id: inserted.pho_contract_id },
    })
  } catch { /* best-effort */ }

  return res.status(200).json({ ok: true, practice: inserted })
}

async function handleRotateCode(req, res, auth, body) {
  const practiceId = body.practice_id
  if (!practiceId || typeof practiceId !== 'string') {
    return res.status(400).json({ error: 'practice_id required' })
  }

  const supabase = admin()

  const { data: before, error: loadErr } = await supabase
    .from('rural_practices')
    .select('id, name')
    .eq('id', practiceId)
    .maybeSingle()

  if (loadErr) return res.status(500).json({ error: loadErr.message })
  if (!before) return res.status(404).json({ error: 'Practice not found' })

  const code = makeAccessCode()

  const { error: upErr } = await supabase
    .from('rural_practices')
    .update({ booking_access_code: code })
    .eq('id', practiceId)

  if (upErr) return res.status(500).json({ error: upErr.message })

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'rural_practice_access_code_rotated',
      provider_id: auth.provider.id,
      resource_type: 'rural_practice',
      resource_id: practiceId,
      metadata: { practice_name: before.name },
    })
  } catch { /* best-effort */ }

  // Returned once. Never surfaced via the list action.
  return res.status(200).json({ ok: true, practice_id: practiceId, booking_access_code: code })
}
