// PHO Quality Improvement (QI) metrics — admin read + manual rollup.
//
// Route name: pho-qi
// Auth: guardProvider + is_admin (or is_billing_admin for read-only).
// Backs AdminPhoQi.jsx. Snapshots live in pho_qi_snapshots (migration
// 2026-12-12_pho_qi.sql). The write path is /api/cron-pho-qi-rollup.js,
// which runs nightly; admin "run_rollup" action below calls the same
// compute function directly so the UI can force a refresh without
// exposing CRON_SECRET to the browser.
//
// Actions:
//   GET  ?action=latest                                 → most recent row per metric at every scope
//   GET  ?action=history&metric_name=X&days=90         → time series of one metric (Tere-wide + per-scope filter)
//   GET  ?action=list_metrics                           → catalog + placeholder flags
//   GET  ?action=by_practice&metric_name=X             → per-practice breakdown for latest snapshot
//   POST ?action=run_rollup                             → admin manual trigger (is_admin only)

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'
import { METRIC_CATALOG, runPhoQiRollup } from './_cron-pho-qi-rollup.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

function isAdmin(auth)        { return !!(auth?.provider?.is_admin) }
function isAdminOrBilling(a)  { return !!(a?.provider?.is_admin || a?.provider?.is_billing_admin) }

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return

  if (!isAdminOrBilling(auth)) {
    return res.status(403).json({ error: 'Admin only' })
  }

  const method = req.method
  const action = req.query.action || req.body?.action
  const sb = admin()

  try {
    // ── GET actions ──────────────────────────────────────────────────────

    // List metric catalog (label + description + placeholder flag). No DB read.
    if (method === 'GET' && action === 'list_metrics') {
      const metrics = Object.entries(METRIC_CATALOG).map(([name, meta]) => ({
        name, ...meta,
      }))
      return res.status(200).json({ metrics })
    }

    // Latest snapshot per metric. Returns three parallel maps:
    //   tere_wide:     { metric_name → row }     (pho + practice NULL)
    //   per_pho:       [{ pho_contract_id, pho_name, metric_name, ... }]
    //   per_practice:  [{ rural_practice_id, practice_name, metric_name, ... }]
    // Plus `snapshot_date` of the newest row (so the UI can show "Last updated").
    if (method === 'GET' && action === 'latest') {
      const { data: all, error } = await sb
        .from('pho_qi_snapshots')
        .select('snapshot_date, pho_contract_id, rural_practice_id, metric_name, denominator, numerator, percentage')
        .order('snapshot_date', { ascending: false })
        .limit(5000)
      if (error) throw new Error(error.message)

      // For each (scope, metric) keep ONLY the first (most recent) row.
      const seen = new Set()
      const latest = []
      for (const row of all || []) {
        const key = `${row.pho_contract_id || 'T'}|${row.rural_practice_id || 'T'}|${row.metric_name}`
        if (seen.has(key)) continue
        seen.add(key)
        latest.push(row)
      }

      // Hydrate PHO + practice names for the UI table columns.
      const phoIds      = Array.from(new Set(latest.map(r => r.pho_contract_id).filter(Boolean)))
      const practiceIds = Array.from(new Set(latest.map(r => r.rural_practice_id).filter(Boolean)))
      const [{ data: phoRows }, { data: prRows }] = await Promise.all([
        phoIds.length      ? sb.from('pho_contracts').select('id, name, slug').in('id', phoIds)
                           : Promise.resolve({ data: [] }),
        practiceIds.length ? sb.from('rural_practices').select('id, name, slug, pho_contract_id').in('id', practiceIds)
                           : Promise.resolve({ data: [] }),
      ])
      const phoName = new Map((phoRows || []).map(p => [p.id, p.name]))
      const prName  = new Map((prRows  || []).map(p => [p.id, p.name]))

      const tere_wide    = {}
      const per_pho      = []
      const per_practice = []
      for (const r of latest) {
        if (!r.pho_contract_id && !r.rural_practice_id) {
          tere_wide[r.metric_name] = r
        } else if (r.pho_contract_id && !r.rural_practice_id) {
          per_pho.push({ ...r, pho_name: phoName.get(r.pho_contract_id) || '—' })
        } else if (!r.pho_contract_id && r.rural_practice_id) {
          per_practice.push({ ...r, practice_name: prName.get(r.rural_practice_id) || '—' })
        }
      }

      // Also compute "percentage 30 days ago" per Tere-wide metric for the
      // KPI card trend arrow. Grab anything in the (29d, 31d) window to
      // tolerate a missed cron day.
      const thirtyFrom = new Date(Date.now() - 31 * 86400 * 1000).toISOString().slice(0, 10)
      const thirtyTo   = new Date(Date.now() - 29 * 86400 * 1000).toISOString().slice(0, 10)
      const { data: trendRows } = await sb
        .from('pho_qi_snapshots')
        .select('metric_name, percentage')
        .is('pho_contract_id', null)
        .is('rural_practice_id', null)
        .gte('snapshot_date', thirtyFrom)
        .lte('snapshot_date', thirtyTo)
      const trendMap = {}
      for (const t of trendRows || []) {
        // One row per metric expected, but if multiple fall in the window just overwrite — any is fine.
        trendMap[t.metric_name] = t.percentage
      }

      const snapshotDate = (all && all[0]) ? all[0].snapshot_date : null
      return res.status(200).json({
        snapshot_date: snapshotDate,
        tere_wide, per_pho, per_practice,
        thirty_day_ago: trendMap,
      })
    }

    // Time series of one metric, Tere-wide scope by default (per-scope
    // filterable via pho_contract_id or rural_practice_id query params).
    if (method === 'GET' && action === 'history') {
      const metricName = req.query.metric_name
      if (!metricName) return res.status(400).json({ error: 'metric_name required' })
      const days = Math.min(365, Math.max(7, parseInt(req.query.days || '90', 10) || 90))
      const sinceIso = new Date(Date.now() - days * 86400 * 1000).toISOString().slice(0, 10)

      let q = sb.from('pho_qi_snapshots')
        .select('snapshot_date, percentage, numerator, denominator')
        .eq('metric_name', metricName)
        .gte('snapshot_date', sinceIso)
        .order('snapshot_date', { ascending: true })

      if (req.query.pho_contract_id)   q = q.eq('pho_contract_id', req.query.pho_contract_id)
      else                              q = q.is('pho_contract_id', null)
      if (req.query.rural_practice_id) q = q.eq('rural_practice_id', req.query.rural_practice_id)
      else                              q = q.is('rural_practice_id', null)

      const { data, error } = await q
      if (error) throw new Error(error.message)
      return res.status(200).json({
        metric_name: metricName,
        days,
        series: data || [],
      })
    }

    // Per-practice breakdown for one metric at latest snapshot date.
    if (method === 'GET' && action === 'by_practice') {
      const metricName = req.query.metric_name
      if (!metricName) return res.status(400).json({ error: 'metric_name required' })

      // Most recent snapshot_date that has per-practice rows for this metric.
      const { data: latestRow } = await sb
        .from('pho_qi_snapshots')
        .select('snapshot_date')
        .eq('metric_name', metricName)
        .not('rural_practice_id', 'is', null)
        .order('snapshot_date', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (!latestRow) return res.status(200).json({ snapshot_date: null, rows: [] })

      const { data: rows, error } = await sb
        .from('pho_qi_snapshots')
        .select('rural_practice_id, denominator, numerator, percentage, snapshot_date')
        .eq('metric_name', metricName)
        .eq('snapshot_date', latestRow.snapshot_date)
        .not('rural_practice_id', 'is', null)
      if (error) throw new Error(error.message)

      const practiceIds = (rows || []).map(r => r.rural_practice_id)
      const { data: practices } = practiceIds.length
        ? await sb.from('rural_practices').select('id, name, slug, pho_contract_id').in('id', practiceIds)
        : { data: [] }
      const nameById = new Map((practices || []).map(p => [p.id, p]))
      const out = (rows || []).map(r => ({
        ...r,
        practice_name: nameById.get(r.rural_practice_id)?.name || '—',
        practice_slug: nameById.get(r.rural_practice_id)?.slug || null,
      })).sort((a, b) => b.percentage - a.percentage)

      return res.status(200).json({ snapshot_date: latestRow.snapshot_date, rows: out })
    }

    // ── POST actions ────────────────────────────────────────────────────

    // Admin manual rollup. Internally calls the same compute function the
    // nightly cron uses. is_admin only — billing_admin can read but not
    // trigger writes.
    if (method === 'POST' && action === 'run_rollup') {
      if (!isAdmin(auth)) return res.status(403).json({ error: 'is_admin required to trigger rollup' })
      const result = await runPhoQiRollup({ supabase: sb })
      return res.status(200).json({ ok: true, ...result })
    }

    return res.status(400).json({ error: `Unknown action "${action}" for method ${method}` })
  } catch (e) {
    console.error('[pho-qi] handler error:', e.message)
    return res.status(500).json({ error: e.message || 'Server error' })
  }
}
