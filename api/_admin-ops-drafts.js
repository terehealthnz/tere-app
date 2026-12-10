// Admin-only endpoint for the ops-agent draft queue.
//
//   GET /api/admin-ops-drafts                 → list pending + recent reviewed
//     ?status=pending|approved|rejected|stale (default: pending)
//     ?since=ISO                              (default: 7 days ago)
//     ?limit=N                                (default 200, max 1000)
//
//   PATCH /api/admin-ops-drafts?id=<uuid>
//     body: { status: 'approved'|'edited'|'rejected'|'stale',
//             final_subject?, final_body?, reviewer_note? }
//
// Hard rules:
//   - PATCH never triggers an outbound email or SMS. Tier 1 is clipboard /
//     copy-paste-into-Messages-reply workflow. A future endpoint will handle
//     actual send once accuracy is calibrated.
//   - Every PATCH is audit-logged with the reviewer id.
//   - Rejecting a draft marks the source ticket back to 'needs_review' in the
//     patient_support_requests side so a human knows to pick it up.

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
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (!auth.provider?.is_admin) return res.status(403).json({ error: 'Admin only' })

  if (req.method === 'GET') return handleList(req, res, auth)
  if (req.method === 'PATCH') return handlePatch(req, res, auth)
  return res.status(405).json({ error: 'Method not allowed' })
}

async function handleList(req, res, auth) {
  const q = req.query || {}
  const status = typeof q.status === 'string' && q.status ? q.status : 'pending'
  const since = typeof q.since === 'string' && q.since ? q.since : new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString()
  let limit = parseInt(q.limit || '200', 10)
  if (!Number.isFinite(limit) || limit <= 0) limit = 200
  if (limit > 1000) limit = 1000

  const supabase = admin()

  const { data: drafts, error } = await supabase
    .from('ops_agent_drafts')
    .select('id, created_at, source_ticket_id, source_type, sop_match, confidence, draft_subject, draft_body, context_snapshot, status, reviewed_by, reviewed_at, reviewer_note, final_subject, final_body')
    .eq('status', status)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) return res.status(500).json({ error: error.message })

  // Pull the source ticket bodies for the returned drafts so the admin UI can
  // show request + draft side-by-side without a second round-trip.
  const ids = (drafts || []).map(d => d.source_ticket_id)
  let ticketsById = {}
  if (ids.length) {
    const { data: ts } = await supabase
      .from('patient_support_requests')
      .select('id, created_at, category, message, patient_name, patient_email, patient_phone, consultation_id, source, status')
      .in('id', ids)
    for (const t of ts || []) ticketsById[t.id] = t
  }

  // Aggregate counts for the dashboard tiles.
  const { data: aggRows } = await supabase
    .from('ops_agent_drafts')
    .select('status, sop_match')
    .gte('created_at', since)

  const counts = { by_status: {}, by_sop: {} }
  for (const r of aggRows || []) {
    counts.by_status[r.status] = (counts.by_status[r.status] || 0) + 1
    if (r.sop_match) counts.by_sop[r.sop_match] = (counts.by_sop[r.sop_match] || 0) + 1
  }

  return res.status(200).json({ drafts: drafts || [], tickets_by_id: ticketsById, counts, since, limit })
}

async function handlePatch(req, res, auth) {
  const id = req.query?.id
  if (!id) return res.status(400).json({ error: 'id query param required' })

  let body = {}
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}) } catch {}
  const { status, final_subject, final_body, reviewer_note } = body

  const allowed = ['approved', 'edited', 'rejected', 'stale']
  if (!allowed.includes(status)) return res.status(400).json({ error: `status must be one of ${allowed.join(', ')}` })

  const supabase = admin()

  // Load current draft to verify it exists and is pending.
  const { data: current, error: loadErr } = await supabase
    .from('ops_agent_drafts')
    .select('id, status, source_ticket_id')
    .eq('id', id)
    .maybeSingle()
  if (loadErr || !current) return res.status(404).json({ error: 'Draft not found' })
  if (current.status !== 'pending') return res.status(409).json({ error: `Draft already ${current.status}` })

  const patch = {
    status,
    reviewed_by: auth.provider.id,
    reviewed_at: new Date().toISOString(),
  }
  if (typeof reviewer_note === 'string' && reviewer_note.trim()) patch.reviewer_note = reviewer_note.trim().slice(0, 500)
  if (status === 'edited' || status === 'approved') {
    if (typeof final_subject === 'string') patch.final_subject = final_subject.slice(0, 500)
    if (typeof final_body === 'string')    patch.final_body    = final_body.slice(0, 20000)
  }

  const { error: upErr } = await supabase
    .from('ops_agent_drafts')
    .update(patch)
    .eq('id', id)
  if (upErr) return res.status(500).json({ error: upErr.message })

  // Audit log.
  try {
    await supabase.from('audit_logs').insert({
      event_type: 'ops_agent_draft_reviewed',
      provider_id: auth.provider.id,
      metadata: { draft_id: id, source_ticket_id: current.source_ticket_id, action: status },
    })
  } catch { /* best-effort */ }

  // Rejected drafts: nudge the source ticket back to 'needs_review' so a human
  // knows to pick it up directly rather than relying on the automated draft.
  if (status === 'rejected') {
    try {
      await supabase
        .from('patient_support_requests')
        .update({ status: 'needs_review' })
        .eq('id', current.source_ticket_id)
    } catch { /* best-effort */ }
  }

  return res.status(200).json({ ok: true, id, status })
}
