// Admin fleet-management endpoint for rural_practices across all PHOs.
//
// Actions:
//   GET    ?action=list            → aggregate list of practices with 30d
//                                    consult counts + last platform_invoice.
//   GET    ?action=detail&practice_id=<uuid>
//                                  → single-practice drill-down: 12w weekly
//                                    volume, p50/p90/p95 response time, 30d
//                                    status breakdown, hour-of-day histogram,
//                                    assigned providers.
//   POST   action=update           → patch editable fields on rural_practices.
//                                    body: { practice_id, patch: {...} }
//   POST   action=create           → insert new rural_practices row.
//                                    body: { pho_contract_id, name, slug, ... }
//   POST   action=rotate_access_code → generate new 10-char alphanumeric
//                                    booking_access_code, save, return once.
//                                    body: { practice_id }
//   POST   action=assign_provider   → attach a provider to a practice.
//                                    body: { practice_id, provider_id,
//                                           is_practice_manager? }
//   POST   action=unassign_provider → clear a provider's practice attachment.
//                                    body: { practice_id, provider_id }
//                                    Tiered authz (Tere admin / PHO coord in
//                                    scope / practice manager of that
//                                    practice). Self-unassign is blocked 409.
//   POST   action=resend_practice_staff_invite → rotate temp PIN + re-send
//                                    welcome email for a stuck practice-staff
//                                    provider. Body: { provider_id }. Tiered
//                                    authz (same rules as invite).
//   GET    ?action=list_practice_staff → fleet-wide roster of every provider
//                                    attached to a rural_practice (practice
//                                    admins + practice GPs). Joins rural_practices
//                                    + pho_contracts for grouping. Tere admin only.
//   POST   action=update_practice_staff → patch editable identity fields on a
//                                    practice-staff provider (first_name,
//                                    last_name, email, is_active only — strict
//                                    allowlist, never role flags). Tere admin
//                                    only. Body: { provider_id, patch }.
//
// Auth: guardProvider + is_admin, matching the pattern used by
// _admin-triage-runs.js + _admin-ops-drafts.js + _admin-gp-config.js.
//
// Audit: every mutation writes an audit_logs row (append-only, enforced by
// trigger — see supabase/2026-08-04_audit_logs_schema_reconcile.sql).

import { createClient } from '@supabase/supabase-js'
import bcrypt from 'bcryptjs'
import { guardProvider } from './_auth.js'
import { sendEmail, hasEmailProvider } from './_email-client.js'
import { sendSms } from './_sms.js'
import { mintAndAttachToken } from './_patient-token.js'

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

  // Per-action authz below. Most actions here are Tere-admin-only (fleet
  // list/create/update, access-code rotation, pulling any practice's detail).
  // invite_practice_staff is tiered — PHO coordinators + practice managers
  // can onboard staff for practices they already own — so its handler asserts
  // its own scope. Keep the global gate OFF and let each handler enforce.
  if (req.method === 'GET') return handleGet(req, res, auth)
  if (req.method === 'POST') return handlePost(req, res, auth)
  return res.status(405).json({ error: 'Method not allowed' })
}

// Shared Tere-admin guard — used by every action that operates on the full
// practice fleet or another PHO's data. Returns true if allowed, false if
// handler should stop (response already sent).
function requireTereAdmin(res, auth) {
  if (!auth.provider?.is_admin) {
    res.status(403).json({ error: 'Admin only' })
    return false
  }
  return true
}

async function handleGet(req, res, auth) {
  if (!requireTereAdmin(res, auth)) return
  const action = (req.query?.action || '').toString()
  if (action === 'detail') return handleDetail(req, res, auth)
  if (action === 'list_practice_staff') return handleListPracticeStaff(req, res, auth)
  if (action !== 'list') return res.status(400).json({ error: 'action=list, detail, or list_practice_staff required' })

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

  // Tere-admin-only mutations (operate across the whole fleet, touch billing
  // config, or assign providers from the global Tere pool).
  if (action === 'update') {
    if (!requireTereAdmin(res, auth)) return
    return handleUpdate(req, res, auth, body)
  }
  if (action === 'create') {
    if (!requireTereAdmin(res, auth)) return
    return handleCreate(req, res, auth, body)
  }
  if (action === 'rotate_access_code') {
    if (!requireTereAdmin(res, auth)) return
    return handleRotateCode(req, res, auth, body)
  }
  if (action === 'assign_provider') {
    if (!requireTereAdmin(res, auth)) return
    return handleAssignProvider(req, res, auth, body)
  }
  if (action === 'delete_practice') {
    if (!requireTereAdmin(res, auth)) return
    return handleDeletePractice(req, res, auth, body)
  }
  // Identity edits on practice-staff providers. Tere-admin-only, narrow
  // allowlist — NEVER accepts role flags or rural_practice_id through this path.
  if (action === 'update_practice_staff') {
    if (!requireTereAdmin(res, auth)) return
    return handleUpdatePracticeStaff(req, res, auth, body)
  }

  // Tiered: Tere admin OR PHO coordinator OR practice manager — scope checks
  // live inside the handler since they depend on the target practice's PHO.
  if (action === 'invite_practice_staff')         return handleInvitePracticeStaff(req, res, auth, body)
  if (action === 'unassign_provider')             return handleUnassignProvider(req, res, auth, body)
  if (action === 'resend_practice_staff_invite')  return handleResendPracticeStaffInvite(req, res, auth, body)
  if (action === 'create_scheduled_appointment')  return handleCreateScheduledAppointment(req, res, auth, body)
  if (action === 'cancel_scheduled_appointment')  return handleCancelScheduledAppointment(req, res, auth, body)
  if (action === 'submit_support_ticket')         return handleSubmitSupportTicket(req, res, auth, body)
  if (action === 'reassign_triage_consult')       return handleReassignTriageConsult(req, res, auth, body)

  return res.status(400).json({ error: 'Unknown action.' })
}

// Hard delete a rural_practices row. Blocks with a 409 if any dependent rows
// exist (consultations, attached providers, platform_invoices) — those have
// long-retention / audit implications, so deactivate is the right move for
// practices with history. Deletion is only intended for placeholder rows
// created during onboarding that never saw real traffic.
async function handleDeletePractice(req, res, auth, body) {
  const practiceId = String(body.practice_id || '').trim()
  if (!practiceId) return res.status(400).json({ error: 'practice_id required' })

  const supabase = admin()

  const { data: practice, error: pErr } = await supabase
    .from('rural_practices')
    .select('id, name, slug, active')
    .eq('id', practiceId)
    .maybeSingle()
  if (pErr) return res.status(500).json({ error: pErr.message })
  if (!practice) return res.status(404).json({ error: 'Practice not found' })

  // Pre-flight dependency counts.
  const [consultCount, providerCount, invoiceCount] = await Promise.all([
    supabase.from('consultations').select('id', { count: 'exact', head: true }).eq('rural_practice_id', practiceId),
    supabase.from('providers').select('id', { count: 'exact', head: true }).eq('rural_practice_id', practiceId),
    supabase.from('platform_invoices').select('id', { count: 'exact', head: true }).eq('rural_practice_id', practiceId),
  ])

  const counts = {
    consultations: consultCount.count || 0,
    providers: providerCount.count || 0,
    invoices: invoiceCount.count || 0,
  }
  const total = counts.consultations + counts.providers + counts.invoices
  if (total > 0) {
    return res.status(409).json({
      error: 'Practice has dependent rows. Deactivate instead of delete.',
      counts,
      suggestion: 'Flip Status to inactive on the Edit practice form — preserves audit + history.',
    })
  }

  const { error: delErr } = await supabase
    .from('rural_practices')
    .delete()
    .eq('id', practiceId)
  if (delErr) { console.error('[admin-practices] delete failed:', delErr); return res.status(500).json({ error: delErr.message }) }

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'practice_deleted',
      provider_id: auth.provider.id,
      resource_type: 'rural_practice',
      resource_id: practiceId,
      metadata: { name: practice.name, slug: practice.slug, was_active: practice.active },
    })
  } catch { /* best-effort */ }

  return res.status(200).json({ ok: true, deleted_practice_id: practiceId, name: practice.name })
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

async function handleDetail(req, res, auth) {
  const practiceId = (req.query?.practice_id || '').toString()
  if (!practiceId) return res.status(400).json({ error: 'practice_id required' })

  const supabase = admin()

  // Practice row — same shape the drill-down needs. Foreign-select the PHO
  // contract in one go so the detail page can show PHO name in the header.
  const { data: practiceRow, error: pErr } = await supabase
    .from('rural_practices')
    .select(`
      id, name, slug, active, billing_email, billing_contact_name,
      overflow_timeout_minutes, mo_endpoint_url, mo_endpoint_identifier,
      nzbn, hpi_fac_id, gp_email, phone, address, telnyx_voice_did,
      pho_contract_id,
      pho_contracts:pho_contract_id ( id, name, slug, billing_model )
    `)
    .eq('id', practiceId)
    .maybeSingle()

  if (pErr) return res.status(500).json({ error: pErr.message })
  if (!practiceRow) return res.status(404).json({ error: 'Practice not found' })

  // 12 weeks of patient consults (is_practice=false — excludes practice-test
  // rows and staff-mode rows so we don't double-count). Pull raw columns and
  // aggregate in JS for weekly buckets + response-time percentiles + hour-of-day.
  const now = Date.now()
  const twelveWeeksMs = 12 * 7 * 24 * 60 * 60_000
  const windowStart12w = new Date(now - twelveWeeksMs).toISOString()
  const windowStart30d = new Date(now - 30 * 24 * 60 * 60_000).toISOString()

  // started_at is stamped by _initiate-call.js when status flips to
  // in_progress (practice-provider pickup); overflow_taken_at is stamped
  // when the cascade picks a consult up. Response time prefers the earlier
  // of the two so the percentile isn't biased by whichever path serves.
  const { data: consultRows, error: cErr } = await supabase
    .from('consultations')
    .select('id, created_at, status, overflow_taken_at, started_at, completed_at')
    .eq('rural_practice_id', practiceId)
    .eq('is_practice', false)
    .gte('created_at', windowStart12w)
    .order('created_at', { ascending: true })
    .limit(10000)

  if (cErr) return res.status(500).json({ error: cErr.message })

  // Weekly buckets keyed by ISO Monday of the week containing created_at.
  // Populate 12 empty weeks up-front so the chart doesn't skip gaps.
  const weeklyMap = new Map()
  for (let i = 11; i >= 0; i -= 1) {
    const d = new Date(now - i * 7 * 24 * 60 * 60_000)
    const key = weekStart(d)
    weeklyMap.set(key, { week_start: key, total: 0, overflowed: 0, completed: 0, abandoned: 0 })
  }

  const hourCounts = Array.from({ length: 24 }, (_, h) => ({ hour: h, count: 0 }))
  const statusCounts30d = { waiting: 0, in_progress: 0, complete: 0, abandoned: 0, cancelled: 0 }
  const responseSeconds = []

  for (const row of consultRows || []) {
    const createdAt = row.created_at ? new Date(row.created_at) : null
    if (!createdAt) continue

    const wk = weekStart(createdAt)
    const bucket = weeklyMap.get(wk)
    if (bucket) {
      bucket.total += 1
      if (row.overflow_taken_at) bucket.overflowed += 1
      if (row.status === 'complete') bucket.completed += 1
      if (row.status === 'abandoned') bucket.abandoned += 1
    }

    // 30d-only buckets for the other panels.
    if (createdAt.getTime() >= now - 30 * 24 * 60 * 60_000) {
      if (row.status in statusCounts30d) statusCounts30d[row.status] += 1
      const h = createdAt.getHours()
      if (h >= 0 && h < 24) hourCounts[h].count += 1

      // Response time = seconds from created_at to first non-waiting touch.
      // Prefer started_at (stamped when status flips to in_progress); fall
      // back to overflow_taken_at when the overflow pool picked it up first.
      // Only count completed consults so the percentile isn't dragged by
      // abandoned rows that never got picked up at all.
      if (row.status === 'complete') {
        const firstTouch = pickEarliest(row.started_at, row.overflow_taken_at)
        if (firstTouch) {
          const seconds = Math.max(0, Math.round((new Date(firstTouch).getTime() - createdAt.getTime()) / 1000))
          responseSeconds.push(seconds)
        }
      }
    }
  }

  const weekly = Array.from(weeklyMap.values())
  const respPct = percentiles(responseSeconds, [50, 90, 95])

  // Assigned providers — both clinical + practice-manager roles. Sorted so
  // practice managers surface first, then by name. last_seen_at is pulled
  // from the most-recent provider_sessions row (providers table itself has
  // no last_seen_at column).
  const { data: providerRows, error: prErr } = await supabase
    .from('providers')
    .select('id, first_name, last_name, email, is_practice_manager, is_provider, is_external_practice_gp')
    .eq('rural_practice_id', practiceId)
    .order('is_practice_manager', { ascending: false })
    .order('last_name', { ascending: true })

  if (prErr) return res.status(500).json({ error: prErr.message })

  // Batch-pull the latest session per provider (if any) so we can surface
  // "last seen" per row. Smaller than N+1 queries.
  const providerIds = (providerRows || []).map(p => p.id)
  const lastSeenByProvider = new Map()
  if (providerIds.length > 0) {
    const { data: sessionRows } = await supabase
      .from('provider_sessions')
      .select('provider_id, last_seen_at, started_at')
      .in('provider_id', providerIds)
      .order('last_seen_at', { ascending: false, nullsFirst: false })
      .limit(providerIds.length * 5)

    for (const sr of sessionRows || []) {
      if (lastSeenByProvider.has(sr.provider_id)) continue
      lastSeenByProvider.set(sr.provider_id, sr.last_seen_at || sr.started_at || null)
    }
  }

  const pho = practiceRow.pho_contracts || {}

  return res.status(200).json({
    practice: {
      id: practiceRow.id,
      name: practiceRow.name,
      slug: practiceRow.slug,
      active: practiceRow.active,
      pho_contract_id: practiceRow.pho_contract_id,
      pho_name: pho.name || null,
      pho_slug: pho.slug || null,
      pho_billing_model: pho.billing_model || null,
      billing_email: practiceRow.billing_email,
      billing_contact_name: practiceRow.billing_contact_name,
      overflow_timeout_minutes: practiceRow.overflow_timeout_minutes,
      telnyx_voice_did: practiceRow.telnyx_voice_did || null,
      mo_endpoint_url: practiceRow.mo_endpoint_url,
      mo_endpoint_identifier: practiceRow.mo_endpoint_identifier,
      nzbn: practiceRow.nzbn,
      hpi_fac_id: practiceRow.hpi_fac_id,
      gp_email: practiceRow.gp_email,
      phone: practiceRow.phone,
      address: practiceRow.address,
    },
    weekly,
    response_time_seconds: {
      p50: respPct[50],
      p90: respPct[90],
      p95: respPct[95],
      samples: responseSeconds.length,
    },
    by_status_last_30d: statusCounts30d,
    by_hour_of_day: hourCounts,
    providers: (providerRows || []).map(p => ({
      id: p.id,
      name: [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || '(unnamed)',
      email: p.email,
      is_practice_manager: !!p.is_practice_manager,
      is_provider: !!p.is_provider,
      is_external_practice_gp: !!p.is_external_practice_gp,
      last_seen_at: lastSeenByProvider.get(p.id) || null,
    })),
  })
}

function weekStart(date) {
  // ISO week start = Monday. Clone, zero time, roll back to Monday.
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const dow = d.getDay()  // 0=Sun..6=Sat
  const offset = dow === 0 ? 6 : dow - 1
  d.setDate(d.getDate() - offset)
  return d.toISOString().slice(0, 10)
}

function pickEarliest(a, b) {
  if (!a) return b || null
  if (!b) return a
  return new Date(a).getTime() <= new Date(b).getTime() ? a : b
}

function percentiles(values, pcts) {
  const out = {}
  if (!values.length) {
    for (const p of pcts) out[p] = null
    return out
  }
  const sorted = [...values].sort((x, y) => x - y)
  for (const p of pcts) {
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
    out[p] = sorted[idx]
  }
  return out
}

async function handleAssignProvider(req, res, auth, body) {
  const practiceId = body.practice_id
  const providerId = body.provider_id
  const isPracticeManager = !!body.is_practice_manager

  if (!practiceId || typeof practiceId !== 'string') {
    return res.status(400).json({ error: 'practice_id required' })
  }
  if (!providerId || typeof providerId !== 'string') {
    return res.status(400).json({ error: 'provider_id required' })
  }

  const supabase = admin()

  // Confirm practice exists before we touch the provider row — keeps the
  // error message specific instead of surfacing an FK violation.
  const { data: practice, error: pErr } = await supabase
    .from('rural_practices')
    .select('id, name')
    .eq('id', practiceId)
    .maybeSingle()
  if (pErr) return res.status(500).json({ error: pErr.message })
  if (!practice) return res.status(404).json({ error: 'Practice not found' })

  const { data: provider, error: prErr } = await supabase
    .from('providers')
    .select('id, first_name, last_name, email, rural_practice_id')
    .eq('id', providerId)
    .maybeSingle()
  if (prErr) return res.status(500).json({ error: prErr.message })
  if (!provider) return res.status(404).json({ error: 'Provider not found' })

  // is_external_practice_gp=true: an assigned provider is operating as this
  // practice's own GP via the overflow/shift contract, not as a Tere-pool
  // provider. Toggled off by unassign_provider.
  const patch = {
    rural_practice_id: practiceId,
    is_practice_manager: isPracticeManager,
    is_external_practice_gp: true,
  }

  const { error: upErr } = await supabase
    .from('providers')
    .update(patch)
    .eq('id', providerId)
  if (upErr) return res.status(500).json({ error: upErr.message })

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'practice_assigned',
      provider_id: auth.provider.id,
      resource_type: 'provider',
      resource_id: providerId,
      metadata: {
        practice_id: practiceId,
        practice_name: practice.name,
        target_provider_email: provider.email,
        is_practice_manager: isPracticeManager,
      },
    })
  } catch { /* best-effort */ }

  return res.status(200).json({ ok: true, practice_id: practiceId, provider_id: providerId })
}

// Resolve the caller's authz tier against a target practice. Mirrors the rule
// used by invite_practice_staff so Jennifer (practice admin at Omaka) can
// manage her own practice's team without needing Tere-admin. Returns one of
// 'tere_admin' | 'pho_coordinator' | 'practice_manager' | null.
function resolveAuthzTier(actor, practice) {
  if (!actor || !practice) return null
  if (actor.is_admin) return 'tere_admin'
  if (
    actor.is_pho_coordinator &&
    actor.pho_contract_id &&
    actor.pho_contract_id === practice.pho_contract_id
  ) return 'pho_coordinator'
  if (
    actor.is_practice_manager &&
    actor.rural_practice_id &&
    actor.rural_practice_id === practice.id
  ) return 'practice_manager'
  return null
}

async function handleUnassignProvider(req, res, auth, body) {
  const practiceId = body.practice_id
  const providerId = body.provider_id

  if (!practiceId || typeof practiceId !== 'string') {
    return res.status(400).json({ error: 'practice_id required' })
  }
  if (!providerId || typeof providerId !== 'string') {
    return res.status(400).json({ error: 'provider_id required' })
  }

  const supabase = admin()

  // Load the target practice first so tiered authz + audit both have the
  // practice's pho_contract_id. 404 before the authz decision so an
  // unauthenticated caller doesn't get a different-shaped error than a
  // mistyped practice_id from an authorised caller.
  const { data: practice, error: prcErr } = await supabase
    .from('rural_practices')
    .select('id, name, pho_contract_id')
    .eq('id', practiceId)
    .maybeSingle()
  if (prcErr) return res.status(500).json({ error: prcErr.message })
  if (!practice) return res.status(404).json({ error: 'Practice not found' })

  const actor = auth.provider
  const authzTier = resolveAuthzTier(actor, practice)
  if (!authzTier) {
    return res.status(403).json({ error: 'Not authorised to manage staff at this practice' })
  }

  // Defence-in-depth: block a practice manager (or anyone else) from
  // unassigning themselves. Removing your own rural_practice_id flips
  // is_practice_manager=false and drops the gate on /clinician/practice-admin,
  // which would lock Jennifer out of the surface that just handled the
  // request. Tere admin is also blocked — the guard is universal because
  // self-unassign is never the right fix (use a different admin).
  if (actor.id === providerId) {
    return res.status(409).json({
      error: 'You cannot remove yourself from a practice. Ask another admin to do it.',
      code: 'SELF_UNASSIGN_BLOCKED',
    })
  }

  const { data: provider, error: prErr } = await supabase
    .from('providers')
    .select('id, first_name, last_name, email, rural_practice_id, is_practice_manager')
    .eq('id', providerId)
    .maybeSingle()
  if (prErr) return res.status(500).json({ error: prErr.message })
  if (!provider) return res.status(404).json({ error: 'Provider not found' })

  const { error: upErr } = await supabase
    .from('providers')
    .update({
      rural_practice_id: null,
      is_practice_manager: false,
      is_external_practice_gp: false,
    })
    .eq('id', providerId)
  if (upErr) return res.status(500).json({ error: upErr.message })

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'practice_unassigned',
      provider_id: actor.id,
      resource_type: 'provider',
      resource_id: providerId,
      metadata: {
        practice_id: practiceId,
        practice_name: practice.name,
        pho_contract_id: practice.pho_contract_id,
        authz_tier: authzTier,
        target_provider_email: provider.email,
        target_was_practice_manager: !!provider.is_practice_manager,
        was_assigned_to: provider.rural_practice_id,
      },
    })
  } catch { /* best-effort */ }

  return res.status(200).json({ ok: true, practice_id: practiceId, provider_id: providerId })
}

// ─── resend_practice_staff_invite ───────────────────────────────────────
//
// Rotates the temp PIN for a stuck practice-staff provider + re-sends the
// welcome email. Intended for Jennifer's workflow: invited GP never received
// (or lost) the welcome email, hasn't signed in yet, needs a fresh PIN.
//
// The server always rotates — even if the provider has already signed in —
// because rotate-on-request is the simpler mental model than "only rotate
// if must_change_password=true", and the audit row records who did it. The
// previous PIN stops working the moment we write the new hash.
//
// Authz matches invite_practice_staff: Tere admin / PHO coord in scope /
// practice manager of the target provider's practice.
async function handleResendPracticeStaffInvite(req, res, auth, body) {
  const providerId = String(body.provider_id || '').trim()
  if (!providerId) return res.status(400).json({ error: 'provider_id required' })

  const supabase = admin()

  // Look up the target provider + their practice in one hop so the authz
  // decision can see the practice's pho_contract_id.
  const { data: provider, error: prErr } = await supabase
    .from('providers')
    .select(`
      id, first_name, last_name, email, is_active,
      is_practice_manager, is_provider, is_external_practice_gp,
      rural_practice_id,
      rural_practices:rural_practice_id ( id, name, slug, pho_contract_id )
    `)
    .eq('id', providerId)
    .maybeSingle()
  if (prErr) return res.status(500).json({ error: prErr.message })
  if (!provider) return res.status(404).json({ error: 'Provider not found' })

  const practice = provider.rural_practices || null
  if (!practice) {
    return res.status(409).json({
      error: 'Provider is not attached to a practice — cannot resend practice-staff invite.',
    })
  }

  const actor = auth.provider
  const authzTier = resolveAuthzTier(actor, practice)
  if (!authzTier) {
    return res.status(403).json({ error: 'Not authorised to resend invites for this practice' })
  }

  // Guard: don't let this endpoint be used to rotate PINs on Tere-admin /
  // supervisor / billing accounts — it's scoped to practice-staff flows,
  // matched on rural_practice_id + the no-Tere-role flags set at invite time.
  // If a Tere-admin got accidentally attached to a practice, require a Tere
  // admin's hand rather than letting PHO/practice manager rotate their PIN.
  if (provider.is_admin || provider.is_supervisor || provider.is_billing_admin || provider.is_authorised_signer) {
    if (authzTier !== 'tere_admin') {
      return res.status(403).json({ error: 'This account is not a practice-staff account. A Tere admin must rotate its PIN.' })
    }
  }

  // Fresh 8-digit temp PIN, bcrypt-hashed, must_change_password forced back on.
  // Same shape as invite so the first-login reset UX doesn't need to branch.
  const initialPin = String(Math.floor(10000000 + Math.random() * 90000000))
  const pinHash = await bcrypt.hash(initialPin, 12)

  const { error: upErr } = await supabase
    .from('providers')
    .update({
      pin_hash: pinHash,
      must_change_password: true,
    })
    .eq('id', providerId)
  if (upErr) { console.error('[admin-practices] resend invite pin rotate failed:', upErr); return res.status(500).json({ error: 'Server error' }) }

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'practice_staff_invite_resent',
      provider_id: actor.id,
      resource_type: 'provider',
      resource_id: providerId,
      metadata: {
        target_provider_id: providerId,
        target_email: provider.email,
        practice_id: practice.id,
        practice_name: practice.name,
        pho_contract_id: practice.pho_contract_id,
        authz_tier: authzTier,
      },
    })
  } catch { /* best-effort */ }

  // Reuse the invite welcome email verbatim — same copy, same subject, just
  // fired with the new PIN. The previous PIN is now dead because pin_hash
  // has been overwritten above, which is the note we surface back.
  const roleForEmail = provider.is_practice_manager ? 'practice_admin' : 'practice_provider'
  sendPracticeStaffWelcomeEmail(provider, initialPin, practice, roleForEmail).catch(() => {})

  return res.status(200).json({
    ok: true,
    provider_id: providerId,
    initial_pin: initialPin,
    note: 'Temp PIN rotated. Welcome email resent. Previous PIN no longer valid.',
  })
}

// ─── invite_practice_staff ──────────────────────────────────────────────
//
// Shared onboarding path for the customer side of the platform. Creates a
// providers row with flags that scope the account to a single rural_practice
// and NEVER to the Tere Health Acute Care clinician pool.
//
// Body:
//   practice_id   uuid (required)
//   first_name    string (required)
//   last_name     string (required)
//   email         string (required, unique across providers)
//   role          'practice_admin' | 'practice_provider' (required)
//
// Authz (layered, first match wins):
//   1. Tere admin (is_admin=true)                                → any practice
//   2. PHO coordinator whose pho_contract_id == practice.pho_contract_id
//   3. Practice admin (is_practice_manager=true) whose rural_practice_id
//      == target practice_id
async function handleInvitePracticeStaff(req, res, auth, body) {
  const practiceId = String(body.practice_id || '').trim()
  const firstName  = String(body.first_name || '').trim()
  const lastName   = String(body.last_name || '').trim()
  const email      = String(body.email || '').trim().toLowerCase()
  const role       = String(body.role || '').trim()

  if (!practiceId)                  return res.status(400).json({ error: 'practice_id required' })
  if (!firstName || !lastName)      return res.status(400).json({ error: 'first_name and last_name required' })
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'valid email required' })
  }
  if (role !== 'practice_admin' && role !== 'practice_provider') {
    return res.status(400).json({ error: "role must be 'practice_admin' or 'practice_provider'" })
  }

  const supabase = admin()

  const { data: practice, error: pErr } = await supabase
    .from('rural_practices')
    .select('id, name, slug, pho_contract_id')
    .eq('id', practiceId)
    .maybeSingle()
  if (pErr) return res.status(500).json({ error: pErr.message })
  if (!practice) return res.status(404).json({ error: 'Practice not found' })

  const actor = auth.provider
  let authzTier = null
  if (actor.is_admin) {
    authzTier = 'tere_admin'
  } else if (actor.is_pho_coordinator && actor.pho_contract_id && actor.pho_contract_id === practice.pho_contract_id) {
    authzTier = 'pho_coordinator'
  } else if (actor.is_practice_manager && actor.rural_practice_id && actor.rural_practice_id === practice.id) {
    authzTier = 'practice_manager'
  }
  if (!authzTier) {
    return res.status(403).json({ error: 'Not authorised to invite staff to this practice' })
  }

  const { data: existing, error: exErr } = await supabase
    .from('providers')
    .select('id, email, is_active, rural_practice_id')
    .ilike('email', email)
    .maybeSingle()
  if (exErr) return res.status(500).json({ error: exErr.message })
  if (existing) {
    return res.status(409).json({
      error: 'A provider with that email already exists.',
      existing_provider_id: existing.id,
    })
  }

  // Temp PIN — 8 digits, readable over the phone. Never usable directly
  // (must_change_password=TRUE forces reset), but bcrypt-hashed because login
  // still validates the match before allowing the "must change" redirect.
  const initialPin = String(Math.floor(10000000 + Math.random() * 90000000))
  const pinHash = await bcrypt.hash(initialPin, 12)

  const row = {
    first_name: firstName,
    last_name:  lastName,
    email,
    pin_hash: pinHash,
    must_change_password: true,
    is_active:  true,
    // Hard delineation: practice staff are NEVER in the Tere Health Acute
    // Care workforce — no Tere-admin, supervisor, or signer role.
    is_admin: false,
    is_supervisor: false,
    is_billing_admin: false,
    is_authorised_signer: false,
    is_provider: role === 'practice_provider',
    is_practice_manager: role === 'practice_admin',
    is_external_practice_gp: role === 'practice_provider',
    rural_practice_id: practice.id,
    // Practice providers do clinical work (prescribe / refer at their scope).
    // Practice admins do not.
    can_prescribe: role === 'practice_provider',
    can_refer:     role === 'practice_provider',
    can_acc:       role === 'practice_provider',
    mfa_enabled: false,
  }

  const { data: created, error: insErr } = await supabase
    .from('providers')
    .insert(row)
    .select('id, first_name, last_name, email, is_practice_manager, is_provider, is_external_practice_gp, rural_practice_id')
    .maybeSingle()
  if (insErr) { console.error('[admin-practices] invite insert failed:', insErr); return res.status(500).json({ error: 'Server error' }) }

  try {
    await supabase.from('audit_logs').insert({
      event_type: role === 'practice_admin' ? 'practice_admin_invited' : 'practice_provider_invited',
      provider_id: actor.id,
      resource_type: 'provider',
      resource_id: created.id,
      metadata: {
        practice_id: practice.id,
        practice_name: practice.name,
        pho_contract_id: practice.pho_contract_id,
        authz_tier: authzTier,
        target_email: email,
      },
    })
  } catch { /* best-effort */ }

  sendPracticeStaffWelcomeEmail(created, initialPin, practice, role).catch(() => {})

  return res.status(201).json({
    ok: true,
    provider: created,
    initial_pin: initialPin,
    note: 'Temp password returned once — share out-of-band if the welcome email bounces. Invitee must reset on first login.',
  })
}

// Practice-staff welcome email — lean copy, no MCNZ / HPI-CPN / prescribing
// steps (those belong to the Tere Health Acute Care clinician onboarding).
// Fire-and-forget; the temp PIN is also returned in the POST response so
// admin can share out-of-band if email delivery fails.
async function sendPracticeStaffWelcomeEmail(provider, initialPin, practice, role) {
  if (!hasEmailProvider()) return
  if (!provider?.email || !initialPin) return
  const roleLabel = role === 'practice_admin' ? 'practice administrator' : 'practice GP'
  const loginUrl = 'https://terehealth.co.nz/login'
  try {
    await sendEmail({
      from:    'Tere Health <hello@terehealth.co.nz>',
      replyTo: 'terehealthnz@gmail.com',
      to:      provider.email,
      subject: `Your ${practice.name} account on Tere is ready`,
      html: `
        <div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;color:#111827;line-height:1.55">
          <p style="font-size:1.05rem">Kia ora ${escHtml(provider.first_name || 'there')},</p>
          <p>You've been set up as a <strong>${roleLabel}</strong> for <strong>${escHtml(practice.name)}</strong> on the Tere platform.</p>
          <div style="background:#F0F9FA;border:1px solid #C7EAEC;border-radius:10px;padding:1rem 1.25rem;margin:1.25rem 0">
            <div style="font-weight:700;color:#0B6E76;margin-bottom:.5rem">First-time login</div>
            <table style="border-collapse:collapse">
              <tr><td style="padding:4px 12px 4px 0;color:#4B5563">Sign-in page</td><td><a href="${loginUrl}" style="color:#0B6E76">${loginUrl}</a></td></tr>
              <tr><td style="padding:4px 12px 4px 0;color:#4B5563">Email</td><td><strong>${escHtml(provider.email)}</strong></td></tr>
              <tr><td style="padding:4px 12px 4px 0;color:#4B5563">Temporary password</td><td style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:700;font-size:1.1rem;letter-spacing:.05em">${escHtml(initialPin)}</td></tr>
            </table>
            <div style="margin-top:.75rem;font-size:.85rem;color:#B45309"><strong>You'll be asked to set your own password on first login</strong>, then enrol an authenticator app. It takes about two minutes.</div>
          </div>
          <p style="margin-top:1.25rem">If anything doesn't work, reply to this message.</p>
          <p style="color:#6B7280;font-size:.8rem;margin-top:1.75rem;border-top:1px solid #E5E7EB;padding-top:1rem">
            Tere Health Limited · <a href="https://terehealth.co.nz" style="color:#0B6E76">terehealth.co.nz</a>
          </p>
        </div>
      `,
    })
  } catch (e) {
    console.error('[admin-practices] practice-staff welcome email failed:', e.message)
  }
}

function escHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

// ─── list_practice_staff ────────────────────────────────────────────────
//
// Fleet-wide roster of every provider attached to a rural_practice. This is
// the missing "all practice admins + practice GPs across every PHO in one
// place" view the Admin UI needs for ops review and compliance audits — avoids
// drilling into each practice individually.
//
// Tere admin only (requireTereAdmin already gated by handleGet).
//
// Shape matches what AdminPracticeStaff.jsx expects: identity + status +
// role + joined practice + PHO name/slug for grouping + last_seen_at (from
// provider_sessions, same batch pattern used by handleDetail).
async function handleListPracticeStaff(req, res, auth) {
  const supabase = admin()

  // Every provider row that's attached to a practice. Scope by
  // rural_practice_id NOT NULL — an unattached provider is a Tere-clinician
  // pool row, not practice staff, and does not belong on this list.
  const { data: providerRows, error: prErr } = await supabase
    .from('providers')
    .select(`
      id, first_name, last_name, email, is_active,
      must_change_password, is_practice_manager, is_external_practice_gp,
      rural_practice_id, created_at,
      rural_practices:rural_practice_id (
        id, name, slug,
        pho_contracts:pho_contract_id ( id, name, slug )
      )
    `)
    .not('rural_practice_id', 'is', null)
    .order('last_name', { ascending: true })

  if (prErr) return res.status(500).json({ error: prErr.message })

  // Batch-pull latest provider_sessions row per provider for last_seen_at.
  // Same N+1-avoidance pattern used in handleDetail above. Cap the fetch at
  // a generous multiple of the staff count so the most-recent row per provider
  // lands in the first page of the descending sort.
  const providerIds = (providerRows || []).map(p => p.id)
  const lastSeenByProvider = new Map()
  if (providerIds.length > 0) {
    const { data: sessionRows } = await supabase
      .from('provider_sessions')
      .select('provider_id, last_seen_at, started_at')
      .in('provider_id', providerIds)
      .order('last_seen_at', { ascending: false, nullsFirst: false })
      .limit(providerIds.length * 5)
    for (const sr of sessionRows || []) {
      if (lastSeenByProvider.has(sr.provider_id)) continue
      lastSeenByProvider.set(sr.provider_id, sr.last_seen_at || sr.started_at || null)
    }
  }

  const staff = (providerRows || []).map(p => {
    const practice = p.rural_practices || {}
    const pho = practice.pho_contracts || {}
    return {
      id: p.id,
      first_name: p.first_name,
      last_name:  p.last_name,
      email:      p.email,
      is_active:  !!p.is_active,
      must_change_password: !!p.must_change_password,
      role: p.is_practice_manager ? 'practice_admin' : 'practice_provider',
      practice_id:   practice.id || p.rural_practice_id,
      practice_name: practice.name || null,
      practice_slug: practice.slug || null,
      pho_id:   pho.id   || null,
      pho_name: pho.name || null,
      pho_slug: pho.slug || null,
      created_at:   p.created_at,
      last_seen_at: lastSeenByProvider.get(p.id) || null,
    }
  })

  // Final sort: practice name ASC, then last_name ASC. Secondary sort
  // handled client-side for grouping; this keeps the default list stable.
  staff.sort((a, b) => {
    const aN = (a.practice_name || '').toLowerCase()
    const bN = (b.practice_name || '').toLowerCase()
    if (aN !== bN) return aN < bN ? -1 : 1
    const aL = (a.last_name || '').toLowerCase()
    const bL = (b.last_name || '').toLowerCase()
    if (aL !== bL) return aL < bL ? -1 : 1
    return 0
  })

  return res.status(200).json({ staff })
}

// ─── update_practice_staff ──────────────────────────────────────────────
//
// Patch editable identity fields on a practice-staff provider row. Opens the
// narrow gap where Tere admin previously couldn't edit a practice admin /
// GP's first name / last name / email / is_active after invite (the only path
// was delete + re-invite).
//
// STRICT allowlist: first_name, last_name, email, is_active ONLY. Never
// accepts role flags (is_practice_manager, is_external_practice_gp, is_admin,
// is_provider, ...) or rural_practice_id or pin_hash — those belong to their
// own dedicated endpoints (assign/unassign/resend-invite) with their own
// authz + audit trails.
//
// Tere-admin-only — no tiered authz. Identity edits are sensitive and this
// action is scoped narrowly enough that Tere admin is the right tier.
//
// Rejects if target provider has NO rural_practice_id — prevents this path
// from becoming a backdoor to edit Tere clinicians / supervisors / billing
// admins who live outside the practice-staff scope.
const PRACTICE_STAFF_UPDATABLE = new Set(['first_name', 'last_name', 'email', 'is_active'])

async function handleUpdatePracticeStaff(req, res, auth, body) {
  const providerId = String(body.provider_id || '').trim()
  const patchIn = body.patch
  if (!providerId) return res.status(400).json({ error: 'provider_id required' })
  if (!patchIn || typeof patchIn !== 'object') {
    return res.status(400).json({ error: 'patch object required' })
  }

  // Strict allowlist — silently drops any key not in the set. Role flags /
  // rural_practice_id / pin_hash / is_admin / is_supervisor etc are never
  // passed through to the UPDATE. Defence-in-depth against a malformed or
  // malicious client.
  const patch = {}
  for (const key of Object.keys(patchIn)) {
    if (!PRACTICE_STAFF_UPDATABLE.has(key)) continue
    patch[key] = patchIn[key]
  }

  // Validate is_active is boolean if present.
  if ('is_active' in patch && typeof patch.is_active !== 'boolean') {
    return res.status(400).json({ error: 'is_active must be boolean' })
  }

  // Trim + normalise string fields. Email lowercased to match invite path
  // (providers are stored lowercased; the ilike uniqueness check below
  // expects the same).
  if ('first_name' in patch) {
    if (typeof patch.first_name !== 'string') return res.status(400).json({ error: 'first_name must be string' })
    patch.first_name = patch.first_name.trim()
    if (!patch.first_name) return res.status(400).json({ error: 'first_name cannot be empty' })
  }
  if ('last_name' in patch) {
    if (typeof patch.last_name !== 'string') return res.status(400).json({ error: 'last_name must be string' })
    patch.last_name = patch.last_name.trim()
    if (!patch.last_name) return res.status(400).json({ error: 'last_name cannot be empty' })
  }
  if ('email' in patch) {
    if (typeof patch.email !== 'string') return res.status(400).json({ error: 'email must be string' })
    patch.email = patch.email.trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(patch.email)) {
      return res.status(400).json({ error: 'valid email required' })
    }
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: 'No updatable fields in patch' })
  }

  const supabase = admin()

  // Load current row so we can enforce the practice-staff guard, audit-diff,
  // and return the updated row projection in the response shape.
  const { data: before, error: loadErr } = await supabase
    .from('providers')
    .select(`
      id, first_name, last_name, email, is_active,
      must_change_password, is_practice_manager, is_external_practice_gp,
      rural_practice_id, created_at,
      rural_practices:rural_practice_id (
        id, name, slug,
        pho_contracts:pho_contract_id ( id, name, slug )
      )
    `)
    .eq('id', providerId)
    .maybeSingle()
  if (loadErr) return res.status(500).json({ error: loadErr.message })
  if (!before) return res.status(404).json({ error: 'Provider not found' })

  // Hard gate: this endpoint is for practice staff ONLY. If rural_practice_id
  // is null, the target is a Tere clinician / supervisor / billing admin and
  // must be edited through the dedicated providers endpoint with its own
  // role-aware authz. Closes a backdoor-escalation vector.
  if (!before.rural_practice_id) {
    return res.status(403).json({
      error: 'Target provider is not practice staff. Use the clinician admin path instead.',
    })
  }

  // Email uniqueness (case-insensitive) if it's changing. Separate the
  // "same email, different casing" no-op from a collision with another row.
  if ('email' in patch && patch.email !== (before.email || '').toLowerCase()) {
    const { data: clash, error: clashErr } = await supabase
      .from('providers')
      .select('id')
      .ilike('email', patch.email)
      .neq('id', providerId)
      .maybeSingle()
    if (clashErr) return res.status(500).json({ error: clashErr.message })
    if (clash) {
      return res.status(409).json({ error: 'A provider with that email already exists.' })
    }
  }

  const { error: upErr } = await supabase
    .from('providers')
    .update(patch)
    .eq('id', providerId)
  if (upErr) { console.error('[admin-practices] update_practice_staff failed:', upErr); return res.status(500).json({ error: upErr.message }) }

  // Audit: diff only changed fields, before/after captured so the audit row
  // supports identity-edit reconstruction (compliance ask).
  const diff = {}
  for (const key of Object.keys(patch)) {
    if (before[key] !== patch[key]) {
      diff[key] = { from: before[key] ?? null, to: patch[key] ?? null }
    }
  }
  const changedFields = Object.keys(diff)

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'practice_staff_updated',
      provider_id: auth.provider.id,
      resource_type: 'provider',
      resource_id: providerId,
      metadata: {
        provider_id: providerId,
        changed_fields: changedFields,
        practice_id: before.rural_practice_id,
        before: Object.fromEntries(changedFields.map(k => [k, before[k] ?? null])),
        after:  Object.fromEntries(changedFields.map(k => [k, patch[k]  ?? null])),
      },
    })
  } catch { /* best-effort */ }

  // Response projection: re-assemble the updated row in the same shape the
  // list endpoint emits so the client can drop it in without another fetch.
  const merged = { ...before, ...patch }
  const practice = merged.rural_practices || {}
  const pho = practice.pho_contracts || {}
  const provider = {
    id: merged.id,
    first_name: merged.first_name,
    last_name:  merged.last_name,
    email:      merged.email,
    is_active:  !!merged.is_active,
    must_change_password: !!merged.must_change_password,
    role: merged.is_practice_manager ? 'practice_admin' : 'practice_provider',
    practice_id:   practice.id || merged.rural_practice_id,
    practice_name: practice.name || null,
    practice_slug: practice.slug || null,
    pho_id:   pho.id   || null,
    pho_name: pho.name || null,
    pho_slug: pho.slug || null,
    created_at:   merged.created_at,
    last_seen_at: null,
  }

  return res.status(200).json({ ok: true, provider })
}

// ─── create_scheduled_appointment ──────────────────────────────────────────
//
// Manual receptionist-style booking for a practice-scoped telehealth GP slot.
// Used on /practice-admin when Jennifer wants to schedule a patient in for
// Dr X at Tue 2pm via Tere video. Skipping a slot-picker entirely — the
// practice manager types the slot directly because their real schedule lives
// in Medtech. We just record the Tere-side appointment + create the shadow
// consultation row so it surfaces in the scheduled-appointments dashboard.
//
// Body:
//   practice_id     uuid (required)
//   provider_id     uuid (required, must be attached to practice_id)
//   slot_start      ISO string (required, must be in the future)
//   duration_minutes integer 5..120 (default 15)
//   patient_first_name string (required)
//   patient_last_name  string (required)
//   patient_dob     YYYY-MM-DD (required)
//   patient_phone   NZ mobile (required for SMS join link)
//   patient_email   string (optional)
//   reason          string (required, 2..500 chars)
//
// Authz: tiered via resolveAuthzTier() — Tere admin / matching PHO coord /
// matching practice manager. Extra check: provider_id must have rural_practice_id
// matching practice_id (so Jennifer can't book into another practice's GP).
// Tere-pool providers (no rural_practice_id) are rejected — overflow should
// not be manually pre-assigned.
//
// Double-booking guard: appointments_gp has a partial unique index on
// (provider_id, slot_start) WHERE booking_status NOT IN ('cancelled','no_show').
// 23505 maps to 409.
//
// Billing: stamps the same SaaS defaults as the acute intake path so the
// monthly invoice math already handles it. payment_amount=6500 ($65 NZ
// standard); convert-to-ACC at close-out re-stamps if needed.
async function handleCreateScheduledAppointment(req, res, auth, body) {
  const practiceId = String(body.practice_id || '').trim()
  const providerId = String(body.provider_id || '').trim()
  const slotStart  = String(body.slot_start || '').trim()
  const durationMinutes = Number.isFinite(Number(body.duration_minutes))
    ? Math.max(5, Math.min(120, Math.round(Number(body.duration_minutes))))
    : 15
  const firstName  = String(body.patient_first_name || '').trim()
  const lastName   = String(body.patient_last_name || '').trim()
  const dob        = String(body.patient_dob || '').slice(0, 10)
  const phoneRaw   = String(body.patient_phone || '').trim()
  const emailRaw   = String(body.patient_email || '').trim().toLowerCase()
  const reason     = String(body.reason || '').trim()

  if (!practiceId) return res.status(400).json({ error: 'practice_id required' })
  if (!providerId) return res.status(400).json({ error: 'provider_id required' })
  if (!firstName || !lastName) return res.status(400).json({ error: 'patient_first_name and patient_last_name required' })
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) return res.status(400).json({ error: 'patient_dob must be YYYY-MM-DD' })
  if (!reason || reason.length < 2) return res.status(400).json({ error: 'reason required' })
  if (reason.length > 500) return res.status(400).json({ error: 'reason too long (max 500 chars)' })

  const phoneCompact = phoneRaw.replace(/[\s\-()]/g, '')
  if (!/^(?:\+?64|0)(?:21|22|27)\d{6,8}$/.test(phoneCompact)) {
    return res.status(400).json({ error: 'patient_phone must be a NZ mobile (027 / 022 / 021)' })
  }
  if (emailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
    return res.status(400).json({ error: 'patient_email invalid' })
  }

  const startMs = Date.parse(slotStart)
  if (!Number.isFinite(startMs)) return res.status(400).json({ error: 'slot_start must be a valid ISO timestamp' })
  if (startMs < Date.now() + 60_000) return res.status(400).json({ error: 'slot_start must be at least a minute in the future' })
  if (startMs > Date.now() + 365 * 24 * 3600_000) return res.status(400).json({ error: 'slot_start must be within the next 12 months' })
  const slotStartIso = new Date(startMs).toISOString()
  const slotEndIso   = new Date(startMs + durationMinutes * 60_000).toISOString()

  const supabase = admin()

  const { data: practice, error: pErr } = await supabase
    .from('rural_practices')
    .select('id, name, pho_contract_id')
    .eq('id', practiceId)
    .maybeSingle()
  if (pErr) return res.status(500).json({ error: pErr.message })
  if (!practice) return res.status(404).json({ error: 'Practice not found' })

  const actor = auth.provider
  const authzTier = resolveAuthzTier(actor, practice)
  if (!authzTier) {
    return res.status(403).json({ error: 'Not authorised to schedule appointments for this practice' })
  }

  // The target provider must be scoped to this practice. A Tere-pool provider
  // (rural_practice_id NULL) cannot be manually pre-assigned to a practice's
  // scheduled slot — overflow routes those through the cron, not manual intake.
  const { data: targetProvider, error: tpErr } = await supabase
    .from('providers')
    .select('id, first_name, last_name, rural_practice_id, is_active')
    .eq('id', providerId)
    .maybeSingle()
  if (tpErr) return res.status(500).json({ error: tpErr.message })
  if (!targetProvider) return res.status(404).json({ error: 'Provider not found' })
  if (!targetProvider.is_active) {
    return res.status(409).json({ error: 'Provider is not active' })
  }
  if (targetProvider.rural_practice_id !== practiceId) {
    return res.status(403).json({ error: 'Provider is not attached to this practice' })
  }

  // Insert the slot directly as 'confirmed' (no patient-booking hold phase;
  // a receptionist is asserting the slot on the patient's behalf). The partial
  // unique index catches same-slot double-books at the DB level.
  const { data: appt, error: apptErr } = await supabase
    .from('appointments_gp')
    .insert({
      provider_id: providerId,
      slot_start: slotStartIso,
      slot_end:   slotEndIso,
      booking_status: 'confirmed',
      patient_email: emailRaw || null,
      created_via: 'practice_admin_manual',
    })
    .select('id, slot_start, slot_end')
    .maybeSingle()
  if (apptErr) {
    if (apptErr.code === '23505') {
      return res.status(409).json({ error: 'This provider already has an appointment at that time' })
    }
    console.error('[create_scheduled_appointment] appt insert failed:', apptErr)
    return res.status(500).json({ error: 'Could not create appointment' })
  }

  // Create the shadow consultation. Mirrors the shape of _phone-intake-consult.js
  // so billing + queue filters stay consistent: SaaS billing_mode, $65 seeded
  // payment_amount so overflow math is correct if the consult later flips,
  // intake_source tags provenance.
  const { data: consult, error: consultErr } = await supabase
    .from('consultations')
    .insert({
      patient_first_name: firstName,
      patient_last_name:  lastName,
      patient_dob:        dob,
      patient_phone:      phoneCompact,
      patient_email:      emailRaw || null,
      chief_complaint:    reason,
      rural_practice_id:  practiceId,
      provider_id:        providerId,
      appointment_id:     appt.id,
      consult_type:       'scheduled_gp',
      funding_source:     'practice_platform_saas',
      billing_mode:       'practice_platform_saas',
      booking_type:       'scheduled',
      status:             'scheduled',
      patient_language:   'en',
      intake_source:      'practice_admin_manual',
      fee_tier:           'standard',
      payment_amount:     6500,
      is_practice:        false,
    })
    .select('id, status')
    .maybeSingle()
  if (consultErr || !consult) {
    // Roll back the appointment row so the slot is releasable.
    await supabase.from('appointments_gp').update({ booking_status: 'cancelled', cancelled_at: new Date().toISOString(), cancelled_reason: 'consult_create_failed' }).eq('id', appt.id)
    console.error('[create_scheduled_appointment] consult insert failed:', consultErr)
    return res.status(500).json({ error: 'Could not create consultation' })
  }

  // Back-link the appointment row so reports can traverse either direction.
  await supabase.from('appointments_gp').update({ consultation_id: consult.id }).eq('id', appt.id)

  // Mint the resume token + compose the patient join link.
  let joinUrl = `https://terehealth.co.nz/triage?consultation=${consult.id}`
  try {
    const token = await mintAndAttachToken(supabase, consult.id)
    if (token) joinUrl = `https://terehealth.co.nz/t/${token}`
  } catch (e) {
    console.error('[create_scheduled_appointment] token mint failed (non-fatal):', e?.message || e)
  }

  // Patient SMS. Structural wording only — no response-time promise per the
  // no-response-time-promises memory. Names the practice + slot in NZ local
  // time so the patient can cross-check their calendar.
  const slotLabel = new Date(slotStartIso).toLocaleString('en-NZ', {
    timeZone: 'Pacific/Auckland', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true,
  })
  const drName = `Dr ${[targetProvider.first_name, targetProvider.last_name].filter(Boolean).join(' ').trim() || 'your GP'}`
  const smsBody = `Kia ora ${firstName}, ${practice.name} has booked you a Tere Health video visit with ${drName} on ${slotLabel}. Tap to join when it's time: ${joinUrl} In an emergency call 111.`
  let smsResult = null
  try {
    smsResult = await sendSms({ to: phoneCompact, body: smsBody })
  } catch (e) {
    console.error('[create_scheduled_appointment] sms send threw:', e?.message || e)
  }

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'scheduled_appointment_created',
      provider_id: actor.id,
      resource_type: 'consultation',
      resource_id: consult.id,
      metadata: {
        practice_id: practiceId,
        practice_name: practice.name,
        appointment_id: appt.id,
        target_provider_id: providerId,
        slot_start: slotStartIso,
        duration_minutes: durationMinutes,
        authz_tier: authzTier,
      },
    })
  } catch { /* best-effort */ }

  return res.status(201).json({
    ok: true,
    appointment: { id: appt.id, slot_start: appt.slot_start, slot_end: appt.slot_end },
    consultation: { id: consult.id, status: consult.status },
    sms: smsResult ? { ok: !!smsResult.ok, skipped: !!smsResult.skipped } : { ok: false, skipped: true },
  })
}

// ─── cancel_scheduled_appointment ──────────────────────────────────────────
//
// Cancels a scheduled appointment + its shadow consultation. Body:
//   practice_id     uuid (required, for authz scoping)
//   consultation_id uuid (required)
//   reason          string (optional, 0..200 chars, stored for audit)
//
// Authz: same tiered rule. Also re-verifies consult.rural_practice_id ===
// practice_id so a practice manager can't cancel another practice's consult
// even with a guessed UUID.
async function handleCancelScheduledAppointment(req, res, auth, body) {
  const practiceId = String(body.practice_id || '').trim()
  const consultId  = String(body.consultation_id || '').trim()
  const reason     = String(body.reason || '').trim().slice(0, 200)
  if (!practiceId || !consultId) {
    return res.status(400).json({ error: 'practice_id and consultation_id required' })
  }

  const supabase = admin()

  const { data: practice, error: pErr } = await supabase
    .from('rural_practices')
    .select('id, name, pho_contract_id')
    .eq('id', practiceId)
    .maybeSingle()
  if (pErr) return res.status(500).json({ error: pErr.message })
  if (!practice) return res.status(404).json({ error: 'Practice not found' })

  const actor = auth.provider
  const authzTier = resolveAuthzTier(actor, practice)
  if (!authzTier) {
    return res.status(403).json({ error: 'Not authorised to cancel appointments for this practice' })
  }

  const { data: consult, error: cErr } = await supabase
    .from('consultations')
    .select('id, rural_practice_id, appointment_id, consult_type, status')
    .eq('id', consultId)
    .maybeSingle()
  if (cErr) return res.status(500).json({ error: cErr.message })
  if (!consult) return res.status(404).json({ error: 'Consultation not found' })
  if (consult.rural_practice_id !== practiceId) {
    return res.status(403).json({ error: 'Consultation is not attached to this practice' })
  }
  if (consult.consult_type !== 'scheduled_gp') {
    return res.status(409).json({ error: 'Only scheduled appointments can be cancelled here' })
  }
  if (['completed', 'complete', 'cancelled', 'abandoned'].includes(consult.status)) {
    return res.status(409).json({ error: `Consultation already ${consult.status}` })
  }

  const nowIso = new Date().toISOString()
  const cancelledReason = reason || `cancelled by ${authzTier}`

  const { error: apptUpdErr } = await supabase
    .from('appointments_gp')
    .update({
      booking_status: 'cancelled',
      cancelled_at: nowIso,
      cancelled_reason: cancelledReason,
    })
    .eq('id', consult.appointment_id)
  if (apptUpdErr) console.error('[cancel_scheduled_appointment] appt update failed:', apptUpdErr)

  const { error: consultUpdErr } = await supabase
    .from('consultations')
    .update({ status: 'cancelled' })
    .eq('id', consultId)
  if (consultUpdErr) {
    console.error('[cancel_scheduled_appointment] consult update failed:', consultUpdErr)
    return res.status(500).json({ error: 'Could not cancel consultation' })
  }

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'scheduled_appointment_cancelled',
      provider_id: actor.id,
      resource_type: 'consultation',
      resource_id: consultId,
      metadata: {
        practice_id: practiceId,
        appointment_id: consult.appointment_id,
        reason: cancelledReason,
        authz_tier: authzTier,
      },
    })
  } catch { /* best-effort */ }

  return res.status(200).json({ ok: true })
}

// ─── submit_support_ticket ─────────────────────────────────────────────────
//
// Support form from /practice-admin. Sends an email to the Tere support inbox
// AND inserts a row in provider_notifications so the Tere admin Messages tab
// sees it without relying on inbox monitoring. Subject gets the practice name
// prefixed so tickets sort naturally.
//
// Body:
//   practice_id     uuid (required, for scoping + audit)
//   subject         string (required, 5..120 chars)
//   message         string (required, 20..5000 chars)
async function handleSubmitSupportTicket(req, res, auth, body) {
  const practiceId = String(body.practice_id || '').trim()
  const subject    = String(body.subject || '').trim()
  const message    = String(body.message || '').trim()

  if (!practiceId) return res.status(400).json({ error: 'practice_id required' })
  if (subject.length < 5 || subject.length > 120) {
    return res.status(400).json({ error: 'subject must be 5–120 characters' })
  }
  if (message.length < 20 || message.length > 5000) {
    return res.status(400).json({ error: 'message must be 20–5000 characters' })
  }

  const supabase = admin()

  const { data: practice, error: pErr } = await supabase
    .from('rural_practices')
    .select('id, name, pho_contract_id')
    .eq('id', practiceId)
    .maybeSingle()
  if (pErr) return res.status(500).json({ error: pErr.message })
  if (!practice) return res.status(404).json({ error: 'Practice not found' })

  const actor = auth.provider
  const authzTier = resolveAuthzTier(actor, practice)
  if (!authzTier) {
    return res.status(403).json({ error: 'Not authorised to submit support for this practice' })
  }

  const actorName = [actor.first_name, actor.last_name].filter(Boolean).join(' ').trim() || actor.email || 'Practice user'
  const subjectPrefixed = `[${practice.name}] ${subject}`
  const emailBody = [
    `From: ${actorName} <${actor.email || 'no-email'}>`,
    `Practice: ${practice.name}`,
    `Authz tier: ${authzTier}`,
    `Submitted: ${new Date().toISOString()}`,
    '',
    '---',
    message,
  ].join('\n')

  let emailOk = false
  try {
    if (hasEmailProvider()) {
      await sendEmail({
        to: 'hello@terehealth.co.nz',
        replyTo: actor.email || undefined,
        subject: subjectPrefixed,
        text: emailBody,
      })
      emailOk = true
    }
  } catch (e) {
    console.error('[submit_support_ticket] email failed:', e?.message || e)
  }

  // Broadcast notification so it shows up in the Tere admin Messages tab
  // regardless of whether the email got through. to_provider_id NULL = visible
  // to every admin (same pattern as the overflow cascade alert).
  try {
    await supabase.from('provider_notifications').insert({
      from_name: `${practice.name} — ${actorName}`,
      subject: subjectPrefixed,
      body: message,
      is_pinned: false,
    })
  } catch (e) {
    console.error('[submit_support_ticket] notification insert failed (non-fatal):', e?.message || e)
  }

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'practice_support_ticket_submitted',
      provider_id: actor.id,
      resource_type: 'rural_practice',
      resource_id: practiceId,
      metadata: {
        practice_id: practiceId,
        practice_name: practice.name,
        subject_length: subject.length,
        message_length: message.length,
        authz_tier: authzTier,
        email_sent: emailOk,
      },
    })
  } catch { /* best-effort */ }

  return res.status(200).json({ ok: true, email_sent: emailOk })
}

// ─── reassign_triage_consult ───────────────────────────────────────────────
//
// Reassign an acute/triage consult to a different GP (or clear the assignment
// so it re-enters the pool) from the practice-admin queue page.
//
// Body:
//   practice_id     uuid (required, for authz scoping)
//   consultation_id uuid (required)
//   new_provider_id uuid | null (null = clear the assignment)
//
// Authz: tiered via resolveAuthzTier. Cross-practice guard: the consult's
// rural_practice_id must match practice_id, AND (if new_provider_id is set)
// the target provider must be attached to that same practice. Blocks 409 on
// consults that have already left the waiting state (in_progress / completed /
// abandoned) — at that point the provider shouldn't be swapped out from under.
async function handleReassignTriageConsult(req, res, auth, body) {
  const practiceId = String(body.practice_id || '').trim()
  const consultId  = String(body.consultation_id || '').trim()
  const newProviderId = body.new_provider_id ? String(body.new_provider_id).trim() : null

  if (!practiceId || !consultId) {
    return res.status(400).json({ error: 'practice_id and consultation_id required' })
  }

  const supabase = admin()

  const { data: practice, error: pErr } = await supabase
    .from('rural_practices')
    .select('id, name, pho_contract_id')
    .eq('id', practiceId)
    .maybeSingle()
  if (pErr) return res.status(500).json({ error: pErr.message })
  if (!practice) return res.status(404).json({ error: 'Practice not found' })

  const actor = auth.provider
  const authzTier = resolveAuthzTier(actor, practice)
  if (!authzTier) {
    return res.status(403).json({ error: 'Not authorised to reassign consults at this practice' })
  }

  const { data: consult, error: cErr } = await supabase
    .from('consultations')
    .select('id, rural_practice_id, status, provider_id, consult_type')
    .eq('id', consultId)
    .maybeSingle()
  if (cErr) return res.status(500).json({ error: cErr.message })
  if (!consult) return res.status(404).json({ error: 'Consultation not found' })
  if (consult.rural_practice_id !== practiceId) {
    return res.status(403).json({ error: 'Consultation is not attached to this practice' })
  }
  if (consult.status !== 'waiting') {
    return res.status(409).json({ error: `Cannot reassign a consult in status '${consult.status}' — only 'waiting' consults can be reassigned` })
  }

  if (newProviderId) {
    const { data: target, error: tErr } = await supabase
      .from('providers')
      .select('id, rural_practice_id, is_active, is_provider')
      .eq('id', newProviderId)
      .maybeSingle()
    if (tErr) return res.status(500).json({ error: tErr.message })
    if (!target) return res.status(404).json({ error: 'Target GP not found' })
    if (!target.is_active) return res.status(409).json({ error: 'Target GP is not active' })
    if (!target.is_provider) return res.status(409).json({ error: 'Target is not a GP' })
    if (target.rural_practice_id !== practiceId) {
      return res.status(403).json({ error: 'Target GP is not attached to this practice' })
    }
  }

  const { error: upErr } = await supabase
    .from('consultations')
    .update({ provider_id: newProviderId })
    .eq('id', consultId)
  if (upErr) {
    console.error('[reassign_triage_consult] update failed:', upErr)
    return res.status(500).json({ error: 'Could not reassign consult' })
  }

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'triage_consult_reassigned',
      provider_id: actor.id,
      resource_type: 'consultation',
      resource_id: consultId,
      metadata: {
        practice_id: practiceId,
        from_provider_id: consult.provider_id,
        to_provider_id: newProviderId,
        authz_tier: authzTier,
      },
    })
  } catch { /* best-effort */ }

  return res.status(200).json({ ok: true })
}
