// Admin-only read of triage_agent_runs. No writes from this endpoint.
//
// Filters:
//   ?anomaly_only=true   → only rows where anomaly_detected = true
//   ?runbook=foo         → only rows where runbook_match = 'foo'
//   ?since=ISO           → only rows where ran_at >= since (default: 7 days ago)
//   ?limit=N             → cap at N (default 200, max 1000)
//
// Returns { runs: [...], counts: { total, anomalies, by_runbook: {...} } }
// so the UI can render both a table and a summary without a second call.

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
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' })

  const q = req.query || {}
  const anomalyOnly = q.anomaly_only === 'true' || q.anomaly_only === '1'
  const runbook = typeof q.runbook === 'string' && q.runbook.trim() ? q.runbook.trim() : null
  const since = typeof q.since === 'string' && q.since ? q.since : new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString()
  let limit = parseInt(q.limit || '200', 10)
  if (!Number.isFinite(limit) || limit <= 0) limit = 200
  if (limit > 1000) limit = 1000

  const supabase = admin()

  let query = supabase
    .from('triage_agent_runs')
    .select('id, ran_at, mode, anomaly_detected, runbook_match, confidence, report, signals, would_notify, notified_channel, notified_at, duration_ms, error')
    .gte('ran_at', since)
    .order('ran_at', { ascending: false })
    .limit(limit)

  if (anomalyOnly) query = query.eq('anomaly_detected', true)
  if (runbook) query = query.eq('runbook_match', runbook)

  const { data: runs, error } = await query
  if (error) return res.status(500).json({ error: error.message })

  // Lightweight aggregate across the same window (not just the returned page).
  const { data: aggRows } = await supabase
    .from('triage_agent_runs')
    .select('anomaly_detected, runbook_match')
    .gte('ran_at', since)

  const counts = { total: aggRows?.length || 0, anomalies: 0, by_runbook: {} }
  for (const r of aggRows || []) {
    if (r.anomaly_detected) counts.anomalies += 1
    if (r.runbook_match) counts.by_runbook[r.runbook_match] = (counts.by_runbook[r.runbook_match] || 0) + 1
  }

  return res.status(200).json({ runs: runs || [], counts, since, limit })
}
