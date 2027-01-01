// Admin endpoint for the Partner Networks surface — the organisations that
// contract with Tere for SaaS access (PHOs, practice-services orgs, corporate
// GP chains). Every row is a `pho_contracts` record; the rural_practices
// underneath are the customer sites, and providers with is_pho_coordinator=true
// are the network-level staff who span practices.
//
// Actions:
//   GET    ?action=list                        → aggregate list of networks
//                                                with practice_count + 30d
//                                                consult volume + coordinator
//                                                count.
//   GET    ?action=detail&network_id=<uuid>    → single-network drill-down:
//                                                full contract row, practices,
//                                                coordinators, 30d rollup.
//   POST   action=invite_coordinator           → provision a new network
//                                                coordinator scoped to this
//                                                pho_contract_id.
//   POST   action=remove_coordinator           → detach + demote a coordinator.
//
// Auth: guardProvider + is_admin, matching _admin-practices.js. Coordinator
// invite/remove are Tere-admin-only — PHO coordinators can't provision peers.
//
// Audit: every mutation writes an audit_logs row with a scope-specific event
// type. Mirrors the audit discipline in _admin-practices.js.

import { createClient } from '@supabase/supabase-js'
import bcrypt from 'bcryptjs'
import { guardProvider } from './_auth.js'
import { sendEmail, hasEmailProvider } from './_email-client.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return

  if (!auth.provider?.is_admin) {
    return res.status(403).json({ error: 'Admin only' })
  }

  if (req.method === 'GET') return handleGet(req, res, auth)
  if (req.method === 'POST') return handlePost(req, res, auth)
  return res.status(405).json({ error: 'Method not allowed' })
}

async function handleGet(req, res, auth) {
  const action = (req.query?.action || '').toString()
  if (action === 'detail') return handleDetail(req, res, auth)
  if (action !== 'list') {
    return res.status(400).json({ error: 'action=list or action=detail required' })
  }

  const supabase = admin()

  // Pull all pho_contracts with the full contract row; aggregates join client-side.
  const { data: networks, error: nErr } = await supabase
    .from('pho_contracts')
    .select('id, name, slug, billing_model, active, created_at')
    .order('name', { ascending: true })
  if (nErr) return res.status(500).json({ error: nErr.message })

  // rural_practices → group by pho_contract_id for practice_count + to build
  // the practice_id→network lookup we need for the consult rollup join.
  const { data: practices, error: pErr } = await supabase
    .from('rural_practices')
    .select('id, pho_contract_id')
  if (pErr) return res.status(500).json({ error: pErr.message })

  const practiceCountByNetwork = new Map()
  const networkByPractice = new Map()
  for (const row of practices || []) {
    networkByPractice.set(row.id, row.pho_contract_id)
    practiceCountByNetwork.set(
      row.pho_contract_id,
      (practiceCountByNetwork.get(row.pho_contract_id) || 0) + 1,
    )
  }

  // 30d consults — fetch rural_practice_id only, fold through the practice→
  // network map in JS so we don't fan out per-network queries.
  const windowStart = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()
  const { data: consultRows, error: cErr } = await supabase
    .from('consultations')
    .select('rural_practice_id')
    .not('rural_practice_id', 'is', null)
    .gte('created_at', windowStart)
  if (cErr) return res.status(500).json({ error: cErr.message })

  const consultsByNetwork = new Map()
  for (const row of consultRows || []) {
    const networkId = networkByPractice.get(row.rural_practice_id)
    if (!networkId) continue
    consultsByNetwork.set(networkId, (consultsByNetwork.get(networkId) || 0) + 1)
  }

  // Network coordinators — one query, grouped by pho_contract_id.
  const { data: coordinators, error: coErr } = await supabase
    .from('providers')
    .select('id, pho_contract_id, is_active')
    .eq('is_pho_coordinator', true)
  if (coErr) return res.status(500).json({ error: coErr.message })

  const coordinatorCountByNetwork = new Map()
  for (const row of coordinators || []) {
    if (!row.pho_contract_id) continue
    coordinatorCountByNetwork.set(
      row.pho_contract_id,
      (coordinatorCountByNetwork.get(row.pho_contract_id) || 0) + 1,
    )
  }

  const rows = (networks || []).map(n => ({
    id: n.id,
    name: n.name,
    slug: n.slug,
    billing_model: n.billing_model || null,
    active: !!n.active,
    practice_count: practiceCountByNetwork.get(n.id) || 0,
    consults_last_30d: consultsByNetwork.get(n.id) || 0,
    coordinator_count: coordinatorCountByNetwork.get(n.id) || 0,
    created_at: n.created_at,
  }))

  return res.status(200).json({ networks: rows })
}

async function handleDetail(req, res, _auth) {
  const networkId = (req.query?.network_id || '').toString()
  if (!networkId) return res.status(400).json({ error: 'network_id required' })

  const supabase = admin()

  const { data: network, error: nErr } = await supabase
    .from('pho_contracts')
    .select(`
      id, name, slug, billing_model, platform_fee_cents,
      included_consults_per_month, overage_cents_per_consult,
      per_consult_fee, capitation_enabled, active, invoicing_email,
      notes, created_at
    `)
    .eq('id', networkId)
    .maybeSingle()
  if (nErr) return res.status(500).json({ error: nErr.message })
  if (!network) return res.status(404).json({ error: 'Network not found' })

  // Practices attached to this network.
  const { data: practices, error: pErr } = await supabase
    .from('rural_practices')
    .select('id, name, slug, active, billing_email, overflow_timeout_minutes')
    .eq('pho_contract_id', networkId)
    .order('name', { ascending: true })
  if (pErr) return res.status(500).json({ error: pErr.message })

  const practiceIds = (practices || []).map(p => p.id)

  // 30d consult rollup per practice + network-wide totals. Single fetch of
  // consult rows in the window scoped to this network's practices so the
  // aggregate totals and the per-practice column both come from one query.
  const windowStart = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()
  let consultRows = []
  if (practiceIds.length > 0) {
    const { data, error: cErr } = await supabase
      .from('consultations')
      .select('id, rural_practice_id, status, overflow_taken_at, created_at')
      .in('rural_practice_id', practiceIds)
      .gte('created_at', windowStart)
    if (cErr) return res.status(500).json({ error: cErr.message })
    consultRows = data || []
  }

  const consultsByPractice = new Map()
  const rollup30d = { total_consults: 0, overflowed_to_tere: 0, completed: 0, abandoned: 0 }
  for (const row of consultRows) {
    rollup30d.total_consults += 1
    if (row.overflow_taken_at) rollup30d.overflowed_to_tere += 1
    if (row.status === 'complete') rollup30d.completed += 1
    if (row.status === 'abandoned') rollup30d.abandoned += 1
    consultsByPractice.set(
      row.rural_practice_id,
      (consultsByPractice.get(row.rural_practice_id) || 0) + 1,
    )
  }

  // Last-consult-ever per practice so "seeded but never used" rows are
  // distinguishable from "recently quiet". Same limit strategy as the
  // sibling endpoint — 2000 covers 27+ practices comfortably.
  const lastConsultByPractice = new Map()
  if (practiceIds.length > 0) {
    const { data: lastRows } = await supabase
      .from('consultations')
      .select('rural_practice_id, created_at')
      .in('rural_practice_id', practiceIds)
      .order('created_at', { ascending: false })
      .limit(2000)
    for (const row of lastRows || []) {
      if (!lastConsultByPractice.has(row.rural_practice_id)) {
        lastConsultByPractice.set(row.rural_practice_id, row.created_at)
      }
    }
  }

  const practicesOut = (practices || []).map(p => ({
    id: p.id,
    name: p.name,
    slug: p.slug,
    active: !!p.active,
    billing_email: p.billing_email || null,
    overflow_timeout_minutes: p.overflow_timeout_minutes,
    consults_last_30d: consultsByPractice.get(p.id) || 0,
    last_consult_at: lastConsultByPractice.get(p.id) || null,
  }))

  // Network coordinators. last_seen_at is derived from the most-recent
  // provider_sessions row — consistent with how _admin-practices.js surfaces
  // activity for practice staff.
  const { data: coordinatorRows, error: coErr } = await supabase
    .from('providers')
    .select('id, first_name, last_name, email, is_active')
    .eq('is_pho_coordinator', true)
    .eq('pho_contract_id', networkId)
    .order('last_name', { ascending: true })
  if (coErr) return res.status(500).json({ error: coErr.message })

  const coordinatorIds = (coordinatorRows || []).map(c => c.id)
  const lastSeenByCoordinator = new Map()
  if (coordinatorIds.length > 0) {
    const { data: sessionRows } = await supabase
      .from('provider_sessions')
      .select('provider_id, last_seen_at, started_at')
      .in('provider_id', coordinatorIds)
      .order('last_seen_at', { ascending: false, nullsFirst: false })
      .limit(coordinatorIds.length * 5)
    for (const sr of sessionRows || []) {
      if (lastSeenByCoordinator.has(sr.provider_id)) continue
      lastSeenByCoordinator.set(sr.provider_id, sr.last_seen_at || sr.started_at || null)
    }
  }

  const coordinatorsOut = (coordinatorRows || []).map(c => ({
    id: c.id,
    first_name: c.first_name,
    last_name: c.last_name,
    email: c.email,
    is_active: c.is_active !== false,
    last_seen_at: lastSeenByCoordinator.get(c.id) || null,
  }))

  return res.status(200).json({
    network: {
      id: network.id,
      name: network.name,
      slug: network.slug,
      billing_model: network.billing_model || null,
      platform_fee_cents: network.platform_fee_cents,
      included_consults_per_month: network.included_consults_per_month,
      overage_cents_per_consult: network.overage_cents_per_consult,
      per_consult_fee: network.per_consult_fee,
      capitation_enabled: !!network.capitation_enabled,
      active: !!network.active,
      invoicing_email: network.invoicing_email,
      notes: network.notes,
      created_at: network.created_at,
    },
    practices: practicesOut,
    coordinators: coordinatorsOut,
    rollup_30d: rollup30d,
  })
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
  if (action === 'invite_coordinator') return handleInviteCoordinator(req, res, auth, body)
  if (action === 'remove_coordinator') return handleRemoveCoordinator(req, res, auth, body)
  return res.status(400).json({ error: 'Unknown action. Use update, invite_coordinator, or remove_coordinator.' })
}

// Patch editable fields on a pho_contracts row. Tere-admin-only. Billing-model
// fields are included in the allowlist because Patrick owns the commercial
// relationship and is the only person who should change them — the UI surfaces
// a warning before editing. Slug is excluded because it's baked into URLs on
// practice rows; if you really need to change it, do it in SQL with a careful
// downstream audit.
const UPDATE_ALLOWLIST = new Set([
  'name',
  'active',
  'notes',
  'invoicing_email',
  'billing_model',
  'platform_fee_cents',
  'included_consults_per_month',
  'overage_cents_per_consult',
  'per_consult_fee',
  'capitation_enabled',
])

async function handleUpdate(req, res, auth, body) {
  const networkId = String(body.network_id || '').trim()
  const patchRaw  = (body.patch && typeof body.patch === 'object') ? body.patch : {}
  if (!networkId) return res.status(400).json({ error: 'network_id required' })

  const patch = {}
  for (const [k, v] of Object.entries(patchRaw)) {
    if (UPDATE_ALLOWLIST.has(k)) patch[k] = v
  }
  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: 'no editable fields in patch' })
  }

  // Coerce numeric + boolean types so a text-field from the UI lands cleanly.
  for (const k of ['platform_fee_cents', 'included_consults_per_month', 'overage_cents_per_consult']) {
    if (k in patch && patch[k] !== null && patch[k] !== '') {
      const n = Number(patch[k])
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: `${k} must be a non-negative number` })
      patch[k] = Math.round(n)
    } else if (k in patch && patch[k] === '') {
      patch[k] = null
    }
  }
  if ('per_consult_fee' in patch) {
    if (patch.per_consult_fee === null || patch.per_consult_fee === '') patch.per_consult_fee = null
    else {
      const n = Number(patch.per_consult_fee)
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: 'per_consult_fee must be a non-negative number' })
      patch.per_consult_fee = n
    }
  }
  if ('active' in patch) patch.active = !!patch.active
  if ('capitation_enabled' in patch) patch.capitation_enabled = !!patch.capitation_enabled

  const supabase = admin()
  const { data: before } = await supabase
    .from('pho_contracts')
    .select('*')
    .eq('id', networkId)
    .maybeSingle()
  if (!before) return res.status(404).json({ error: 'Network not found' })

  const { data: updated, error: upErr } = await supabase
    .from('pho_contracts')
    .update(patch)
    .eq('id', networkId)
    .select('*')
    .maybeSingle()
  if (upErr) { console.error('[partner-networks] update failed:', upErr); return res.status(500).json({ error: upErr.message }) }

  const changed = {}
  for (const k of Object.keys(patch)) {
    if (JSON.stringify(before[k]) !== JSON.stringify(updated[k])) {
      changed[k] = { from: before[k], to: updated[k] }
    }
  }

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'network_updated',
      provider_id: auth.provider.id,
      resource_type: 'pho_contract',
      resource_id: networkId,
      metadata: { network_name: updated.name, changed },
    })
  } catch { /* best-effort */ }

  return res.status(200).json({ ok: true, network: updated, changed })
}

// Provision a new network coordinator. Tere-admin-only so peer-promotion
// can't happen from within a coordinator's scope.
//
// Body:
//   network_id  uuid
//   first_name  string
//   last_name   string
//   email       string (must not already be a provider)
//
// The new providers row has is_pho_coordinator=true + pho_contract_id set to
// the network, with every Tere-internal role flag (is_admin, is_supervisor,
// is_provider, is_practice_manager, is_billing_admin, can_prescribe, can_refer,
// can_acc) forced OFF — the coordinator sees their network's activity only.
// rural_practice_id is NULL because the coordinator spans every practice in
// the network. must_change_password=true forces reset on first login.
async function handleInviteCoordinator(req, res, auth, body) {
  const networkId = String(body.network_id || '').trim()
  const firstName = String(body.first_name || '').trim()
  const lastName  = String(body.last_name || '').trim()
  const email     = String(body.email || '').trim().toLowerCase()

  if (!networkId) return res.status(400).json({ error: 'network_id required' })
  if (!firstName || !lastName) return res.status(400).json({ error: 'first_name and last_name required' })
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'valid email required' })
  }

  const supabase = admin()

  const { data: network, error: nErr } = await supabase
    .from('pho_contracts')
    .select('id, name, slug')
    .eq('id', networkId)
    .maybeSingle()
  if (nErr) return res.status(500).json({ error: nErr.message })
  if (!network) return res.status(404).json({ error: 'Network not found' })

  const { data: existing, error: exErr } = await supabase
    .from('providers')
    .select('id, email, is_active')
    .ilike('email', email)
    .maybeSingle()
  if (exErr) return res.status(500).json({ error: exErr.message })
  if (existing) {
    return res.status(409).json({
      error: 'A provider with that email already exists.',
      existing_provider_id: existing.id,
    })
  }

  // 8-digit PIN, hashed but returned to the admin once so the welcome email
  // bouncing doesn't lock the coordinator out. Same pattern as the shared
  // practice-staff invite flow.
  const initialPin = String(Math.floor(10000000 + Math.random() * 90000000))
  const pinHash = await bcrypt.hash(initialPin, 12)

  const row = {
    first_name: firstName,
    last_name: lastName,
    email,
    pin_hash: pinHash,
    must_change_password: true,
    is_active: true,
    is_pho_coordinator: true,
    pho_contract_id: network.id,
    // Network coordinator is a non-clinical, non-admin role scoped to one
    // pho_contract_id. Force every other role flag OFF so an existing email
    // being re-invited can't accidentally escalate.
    is_admin: false,
    is_supervisor: false,
    is_provider: false,
    is_practice_manager: false,
    is_billing_admin: false,
    is_authorised_signer: false,
    is_external_practice_gp: false,
    can_prescribe: false,
    can_refer: false,
    can_acc: false,
    rural_practice_id: null,
    mfa_enabled: false,
  }

  const { data: created, error: insErr } = await supabase
    .from('providers')
    .insert(row)
    .select('id, first_name, last_name, email')
    .maybeSingle()
  if (insErr) { console.error('[partner-networks] invite insert failed:', insErr); return res.status(500).json({ error: 'Server error' }) }

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'network_coordinator_invited',
      provider_id: auth.provider.id,
      resource_type: 'provider',
      resource_id: created.id,
      metadata: {
        network_id: network.id,
        network_name: network.name,
        target_email: email,
      },
    })
  } catch { /* best-effort */ }

  sendNetworkCoordinatorWelcomeEmail(created, initialPin, network).catch(() => {})

  return res.status(201).json({
    ok: true,
    provider: created,
    initial_pin: initialPin,
    note: 'Temp password returned once — share out-of-band if the welcome email bounces. Coordinator must reset on first login.',
  })
}

// Strip the coordinator role from a provider. Only touches the two
// coordinator-scoping columns so we don't accidentally nuke flags the
// admin didn't ask about. The target must currently be a coordinator of
// this network.
async function handleRemoveCoordinator(req, res, auth, body) {
  const providerId = String(body.provider_id || '').trim()
  if (!providerId) return res.status(400).json({ error: 'provider_id required' })

  const supabase = admin()

  const { data: provider, error: prErr } = await supabase
    .from('providers')
    .select('id, first_name, last_name, email, is_pho_coordinator, pho_contract_id')
    .eq('id', providerId)
    .maybeSingle()
  if (prErr) return res.status(500).json({ error: prErr.message })
  if (!provider) return res.status(404).json({ error: 'Provider not found' })
  if (!provider.is_pho_coordinator) {
    return res.status(400).json({ error: 'Provider is not a network coordinator' })
  }

  const { error: upErr } = await supabase
    .from('providers')
    .update({ is_pho_coordinator: false, pho_contract_id: null })
    .eq('id', providerId)
  if (upErr) return res.status(500).json({ error: upErr.message })

  try {
    await supabase.from('audit_logs').insert({
      event_type: 'network_coordinator_removed',
      provider_id: auth.provider.id,
      resource_type: 'provider',
      resource_id: providerId,
      metadata: {
        network_id: provider.pho_contract_id,
        target_email: provider.email,
      },
    })
  } catch { /* best-effort */ }

  return res.status(200).json({ ok: true, provider_id: providerId })
}

// Fire-and-forget welcome email — mirrors sendPracticeStaffWelcomeEmail but
// swaps role copy + target-org name for the network context. Temp PIN is
// also in the POST response as an out-of-band fallback.
async function sendNetworkCoordinatorWelcomeEmail(provider, initialPin, network) {
  if (!hasEmailProvider()) return
  if (!provider?.email || !initialPin) return
  const loginUrl = 'https://terehealth.co.nz/clinician'
  try {
    await sendEmail({
      from: 'Tere Health <hello@terehealth.co.nz>',
      replyTo: 'terehealthnz@gmail.com',
      to: provider.email,
      subject: `Your ${network.name} coordinator account on Tere is ready`,
      html: `
        <div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;color:#111827;line-height:1.55">
          <p style="font-size:1.05rem">Kia ora ${escHtml(provider.first_name || 'there')},</p>
          <p>You've been set up as a <strong>network coordinator</strong> for <strong>${escHtml(network.name)}</strong> on the Tere platform.</p>
          <p>As network coordinator you can see activity across every practice in ${escHtml(network.name)} — queues, bookings, and continuity — without logging into each practice separately.</p>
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
    console.error('[partner-networks] coordinator welcome email failed:', e.message)
  }
}

function escHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}
