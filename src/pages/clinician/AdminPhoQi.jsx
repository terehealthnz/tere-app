// Admin → PHO QI metrics dashboard.
//
// Reads from /api/pho-qi (which pulls pho_qi_snapshots computed nightly by
// /api/cron-pho-qi-rollup.js, migration 2026-12-12_pho_qi.sql). Admin-only.
//
// Layout:
//   - KPI card grid: one card per metric with current % + 30d trend arrow
//   - Metric detail panel: 90-day bar trend (plain CSS, no chart lib) +
//     per-practice breakdown table for multi-practice PHOs.
//   - "Trigger rollup now" button (admin only; backend admin-only too).
//
// No chart lib on this codebase (recharts NOT in package.json), so trends
// render as plain CSS bars sized by percentage. Style mirrors
// AdminPractices.jsx (SubPageNavMenu + Shell + navy/teal bento).

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'

const NAVY   = '#0D2B45'
const TEAL   = '#0B6E76'
const RED    = '#992E2E'
const AMBER  = '#B45309'
const GREEN  = '#065F46'
const GREY   = '#64748B'
const PALE   = '#F0F2F5'
const FF     = 'Plus Jakarta Sans, sans-serif'

function pctColor(pct, target) {
  if (pct == null) return GREY
  if (target == null) return TEAL
  if (pct >= target) return GREEN
  if (pct >= target * 0.8) return AMBER
  return RED
}

function fmtPct(n) {
  if (n == null || Number.isNaN(Number(n))) return '—'
  return `${Number(n).toFixed(1)}%`
}

function trendDelta(current, past) {
  if (current == null || past == null) return null
  const d = Number(current) - Number(past)
  if (!Number.isFinite(d)) return null
  return +d.toFixed(1)
}

function fmtSnapshotDate(iso) {
  if (!iso) return 'never'
  return new Date(iso + 'T00:00:00').toLocaleDateString('en-NZ', {
    day: 'numeric', month: 'short', year: 'numeric',
  })
}

// ── Shell + menu ─────────────────────────────────────────────────────────
// Copied from AdminPractices.jsx (hard constraint: do not modify that file).
function SubPageNavMenu({ navigate }) {
  const [open, setOpen] = useState(false)
  const menuRef = useRef(null)

  useEffect(() => {
    if (!open) return
    const onDoc = e => { if (!menuRef.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  const go = (path) => { setOpen(false); navigate(path) }
  const signOut = () => { setOpen(false); providerLogout(); navigate('/clinician') }

  const items = [
    { label: '← Admin panel',     onClick: () => go('/admin') },
    { label: '← Queue',           onClick: () => go('/provider') },
    { label: '← Dashboard',       onClick: () => go('/clinician/dashboard') },
    { label: '🏥 Practices',      onClick: () => go('/clinician/admin/practices') },
    { label: '📊 PHO QI',         onClick: () => go('/clinician/admin/pho-qi') },
    { label: 'Sign out',          onClick: signOut, danger: true },
  ]

  return (
    <div ref={menuRef} style={{ position:'relative' }}>
      <button onClick={() => setOpen(o => !o)} aria-label="Open navigation menu" aria-expanded={open}
        style={{ background:'rgba(255,255,255,.1)', border:'none', color:'rgba(255,255,255,.9)', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.9rem', display:'flex', alignItems:'center', gap:'.4rem', fontWeight:500 }}>
        <span aria-hidden="true" style={{ fontSize:'1rem', lineHeight:1 }}>☰</span>
        <span>Menu</span>
      </button>
      {open && (
        <div style={{ position:'absolute', top:'calc(100% + 8px)', right:0, minWidth:200, background:'white', borderRadius:10, boxShadow:'0 8px 24px rgba(0,0,0,.18)', border:'1px solid #E2E8F0', overflow:'hidden', zIndex:1000 }}>
          {items.map((it, i) => (
            <button key={i} onClick={it.onClick}
              style={{ width:'100%', textAlign:'left', background:'none', border:'none', padding:'.75rem 1rem', cursor:'pointer', fontFamily:FF, fontSize:'.9rem', color: it.danger ? '#B91C1C' : NAVY, fontWeight:500, borderTop: i === 0 ? 'none' : '1px solid #F1F5F9' }}
              onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function Shell({ title, subtitle, children }) {
  const navigate = useNavigate()
  return (
    <div style={{ minHeight:'100dvh', background:PALE, fontFamily:FF }}>
      <nav style={{ background:NAVY, padding:'.875rem 1.5rem', paddingTop:'calc(.875rem + env(safe-area-inset-top, 0px))', display:'flex', alignItems:'center', justifyContent:'space-between', position:'sticky', top:0, zIndex:10 }}>
        <div style={{ display:'flex', alignItems:'center', gap:'1.5rem' }}>
          <span onClick={() => navigate('/admin')} style={{ fontFamily:'Cormorant Garamond, serif', fontStyle:'italic', color:'#D4EEF0', fontSize:'1.3rem', cursor:'pointer', userSelect:'none' }} role="link" aria-label="Tere Health, back to admin">Tere</span>
          <span style={{ color:'rgba(255,255,255,.4)', fontSize:'.8125rem' }}>Admin · {title}</span>
        </div>
        <SubPageNavMenu navigate={navigate} />
      </nav>
      <div style={{ maxWidth:1280, margin:'0 auto', padding:'2rem 1.5rem 3rem' }}>
        {subtitle && <p style={{ fontSize:'.875rem', color:GREY, marginBottom:'1rem' }}>{subtitle}</p>}
        {children}
      </div>
    </div>
  )
}

// ── Main component ──────────────────────────────────────────────────────

export default function AdminPhoQi() {
  const navigate = useNavigate()
  const [loading, setLoading]         = useState(true)
  const [error, setError]             = useState(null)
  const [metrics, setMetrics]         = useState([])
  const [latest, setLatest]           = useState({ tere_wide: {}, per_pho: [], per_practice: [], thirty_day_ago: {}, snapshot_date: null })
  const [selectedMetric, setSelected] = useState(null)
  const [history, setHistory]         = useState({ series: [], loading: false })
  const [byPractice, setByPractice]   = useState({ rows: [], loading: false, snapshot_date: null })
  const [rolling, setRolling]         = useState(false)
  const [toast, setToast]             = useState(null)

  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/admin/pho-qi')
    }
  }, [navigate])

  function showToast(kind, text, ms = 2800) {
    setToast({ kind, text })
    setTimeout(() => setToast(null), ms)
  }

  // Initial load.
  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const [mRes, lRes] = await Promise.all([
        apiFetch('/api/pho-qi?action=list_metrics'),
        apiFetch('/api/pho-qi?action=latest'),
      ])
      if (!mRes.ok) throw new Error((await mRes.json()).error || `metrics ${mRes.status}`)
      if (!lRes.ok) throw new Error((await lRes.json()).error || `latest ${lRes.status}`)
      const mJ = await mRes.json()
      const lJ = await lRes.json()
      setMetrics(mJ.metrics || [])
      setLatest({
        tere_wide:       lJ.tere_wide || {},
        per_pho:         lJ.per_pho || [],
        per_practice:    lJ.per_practice || [],
        thirty_day_ago:  lJ.thirty_day_ago || {},
        snapshot_date:   lJ.snapshot_date || null,
      })
      if (!selectedMetric && (mJ.metrics || []).length > 0) {
        setSelected(mJ.metrics[0].name)
      }
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [selectedMetric])

  useEffect(() => { load() }, [load])

  // Load the detail panel (history + by-practice) when the selected metric changes.
  useEffect(() => {
    if (!selectedMetric) return
    let cancelled = false

    const loadDetail = async () => {
      setHistory({ series: [], loading: true })
      setByPractice({ rows: [], loading: true, snapshot_date: null })
      try {
        const [hRes, pRes] = await Promise.all([
          apiFetch(`/api/pho-qi?action=history&metric_name=${encodeURIComponent(selectedMetric)}&days=90`),
          apiFetch(`/api/pho-qi?action=by_practice&metric_name=${encodeURIComponent(selectedMetric)}`),
        ])
        if (cancelled) return
        const hJ = hRes.ok ? await hRes.json() : { series: [] }
        const pJ = pRes.ok ? await pRes.json() : { rows: [], snapshot_date: null }
        setHistory({ series: hJ.series || [], loading: false })
        setByPractice({ rows: pJ.rows || [], loading: false, snapshot_date: pJ.snapshot_date || null })
      } catch (e) {
        if (cancelled) return
        setHistory({ series: [], loading: false })
        setByPractice({ rows: [], loading: false, snapshot_date: null })
      }
    }

    loadDetail()
    return () => { cancelled = true }
  }, [selectedMetric])

  async function runRollup() {
    setRolling(true)
    try {
      const r = await apiFetch('/api/pho-qi', {
        method: 'POST',
        body: JSON.stringify({ action: 'run_rollup' }),
      })
      if (!r.ok) {
        const body = await r.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${r.status}`)
      }
      const j = await r.json()
      showToast('ok', `Rollup complete: ${j.rows_written} rows written.`)
      await load()
    } catch (e) {
      showToast('err', e.message, 5000)
    } finally {
      setRolling(false)
    }
  }

  const metricByName = useMemo(
    () => new Map(metrics.map(m => [m.name, m])),
    [metrics]
  )

  const selectedMeta = selectedMetric ? metricByName.get(selectedMetric) : null

  return (
    <Shell
      title="PHO QI metrics"
      subtitle="Quality Improvement roll-up for the PHO Performance Programme. Updated nightly from enrolled-patient data. Shown in aggregate only (no PHI)."
    >
      {/* Top bar */}
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'1rem', gap:'1rem', flexWrap:'wrap' }}>
        <div style={{ display:'flex', alignItems:'center', gap:'.75rem' }}>
          <h1 style={{ color:TEAL, margin:0, fontSize:'1.5rem' }}>PHO QI</h1>
          <span style={{ color:GREY, fontSize:'.875rem' }}>
            {loading ? 'loading…' : `Last snapshot: ${fmtSnapshotDate(latest.snapshot_date)}`}
          </span>
        </div>
        <div style={{ display:'flex', gap:'.5rem', alignItems:'center' }}>
          <button onClick={load} disabled={loading}
            style={{ background: loading ? '#CBD5E1' : 'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: loading ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
          <button onClick={runRollup} disabled={rolling}
            style={{ background: rolling ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: rolling ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            {rolling ? 'Rolling up…' : 'Trigger rollup now'}
          </button>
        </div>
      </div>

      {error && (
        <div style={{ background:'#FEE2E2', border:'1px solid #FCA5A5', color:RED, padding:'.75rem 1rem', borderRadius:8, marginBottom:'1rem', fontSize:'.875rem' }}>
          {error}
        </div>
      )}
      {toast && (
        <div style={{ position:'fixed', top:16, right:16, zIndex:9999, background: toast.kind === 'ok' ? '#D1FAE5' : '#FEE2E2', color: toast.kind === 'ok' ? GREEN : RED, padding:'.5rem 1rem', borderRadius:8, fontSize:'.875rem', fontWeight:600 }}>
          {toast.text}
        </div>
      )}

      {/* KPI card grid */}
      <section style={{ marginBottom:'2rem' }}>
        <h2 style={{ color:NAVY, fontSize:'1.0625rem', margin:'0 0 .75rem' }}>Current standing (Tere-wide)</h2>
        <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(260px, 1fr))', gap:'.75rem' }}>
          {metrics.map(m => {
            const row       = latest.tere_wide[m.name]
            const pct       = row?.percentage
            const past      = latest.thirty_day_ago[m.name]
            const delta     = trendDelta(pct, past)
            const isActive  = selectedMetric === m.name
            const color     = pctColor(pct, m.target_pct)
            const arrow     = delta == null ? '' : delta > 0.1 ? '↑' : delta < -0.1 ? '↓' : '→'
            const arrowCol  = delta == null ? GREY : delta > 0.1 ? GREEN : delta < -0.1 ? RED : GREY
            return (
              <button key={m.name} type="button" onClick={() => setSelected(m.name)}
                style={{ textAlign:'left', background:'white', border: isActive ? `2px solid ${TEAL}` : '1px solid #E2E8F0', borderRadius:12, padding:'.875rem 1rem', cursor:'pointer', fontFamily:FF, boxShadow: isActive ? '0 4px 12px rgba(11,110,118,.12)' : 'none', transition:'all .15s' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', gap:'.5rem' }}>
                  <div style={{ fontSize:'.75rem', fontWeight:600, color:GREY, textTransform:'uppercase', letterSpacing:'.03em' }}>
                    {m.label}
                  </div>
                  {m.placeholder && (
                    <span title="Placeholder: data source not yet integrated"
                      style={{ background:'#FEF3C7', color:AMBER, padding:'2px 6px', borderRadius:4, fontSize:'.625rem', fontWeight:700, textTransform:'uppercase' }}>
                      Est
                    </span>
                  )}
                </div>
                <div style={{ display:'flex', alignItems:'baseline', gap:'.5rem', marginTop:'.35rem' }}>
                  <span style={{ fontSize:'1.75rem', fontWeight:700, color }}>
                    {fmtPct(pct)}
                  </span>
                  {delta != null && (
                    <span style={{ fontSize:'.8125rem', fontWeight:600, color:arrowCol }}>
                      {arrow} {Math.abs(delta).toFixed(1)} pp
                    </span>
                  )}
                </div>
                <div style={{ fontSize:'.75rem', color:GREY, marginTop:'.25rem' }}>
                  {row ? `${row.numerator} / ${row.denominator}` : 'no data'}
                  {m.target_pct ? <> · target {m.target_pct}%</> : null}
                </div>
                {/* denominator bar */}
                <div style={{ height:6, background:'#F1F5F9', borderRadius:3, marginTop:'.5rem', overflow:'hidden' }}>
                  <div style={{ height:'100%', width:`${Math.max(0, Math.min(100, pct ?? 0))}%`, background:color, transition:'width .3s' }} />
                </div>
              </button>
            )
          })}
        </div>
      </section>

      {/* Metric detail */}
      {selectedMeta && (
        <section style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:12, padding:'1.25rem 1.5rem' }}>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:'.5rem' }}>
            <div>
              <h2 style={{ margin:0, color:TEAL, fontSize:'1.0625rem' }}>{selectedMeta.label}</h2>
              <div style={{ fontSize:'.8125rem', color:GREY, marginTop:'.25rem', maxWidth:720 }}>{selectedMeta.description}</div>
              {selectedMeta.placeholder && (
                <div style={{ fontSize:'.75rem', color:AMBER, marginTop:'.4rem', fontWeight:600 }}>
                  Placeholder: integration pending, numerator reads zero until the data source lands.
                </div>
              )}
            </div>
          </div>

          {/* 90-day trend */}
          <div style={{ marginTop:'1rem' }}>
            <h3 style={{ margin:'0 0 .5rem', color:NAVY, fontSize:'.875rem' }}>Last 90 days (Tere-wide)</h3>
            <TrendBars
              series={history.series}
              loading={history.loading}
              target={selectedMeta.target_pct}
            />
          </div>

          {/* Per-practice breakdown */}
          <div style={{ marginTop:'1.5rem' }}>
            <h3 style={{ margin:'0 0 .5rem', color:NAVY, fontSize:'.875rem' }}>
              Per practice {byPractice.snapshot_date ? <span style={{ color:GREY, fontSize:'.75rem', fontWeight:400 }}> · snapshot {fmtSnapshotDate(byPractice.snapshot_date)}</span> : null}
            </h3>
            <PracticeBreakdown
              rows={byPractice.rows}
              loading={byPractice.loading}
              target={selectedMeta.target_pct}
            />
          </div>
        </section>
      )}

      {/* Per-PHO summary */}
      {latest.per_pho.length > 0 && (
        <section style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:12, padding:'1.25rem 1.5rem', marginTop:'1.5rem' }}>
          <h2 style={{ color:TEAL, fontSize:'1.0625rem', margin:'0 0 .75rem' }}>Per PHO · latest snapshot</h2>
          <PerPhoTable rows={latest.per_pho} metricByName={metricByName} />
        </section>
      )}
    </Shell>
  )
}

// ── Sub-components ──────────────────────────────────────────────────────

function TrendBars({ series, loading, target }) {
  if (loading) return <div style={{ color:GREY, fontSize:'.875rem', padding:'1rem 0' }}>Loading history…</div>
  if (!series?.length) return <div style={{ color:GREY, fontSize:'.875rem', padding:'1rem 0' }}>No history yet — run a rollup to populate.</div>

  const max = 100
  return (
    <div style={{ display:'flex', alignItems:'flex-end', gap:2, height:120, padding:'.75rem', background:PALE, borderRadius:8, overflowX:'auto' }}>
      {series.map(pt => {
        const h = Math.max(1, Math.round((Number(pt.percentage || 0) / max) * 108))
        const c = pctColor(pt.percentage, target)
        return (
          <div key={pt.snapshot_date} title={`${fmtSnapshotDate(pt.snapshot_date)}: ${fmtPct(pt.percentage)} (${pt.numerator}/${pt.denominator})`}
            style={{ width:10, height:h, background:c, borderRadius:'2px 2px 0 0', flex:'0 0 auto' }} />
        )
      })}
    </div>
  )
}

function PracticeBreakdown({ rows, loading, target }) {
  if (loading) return <div style={{ color:GREY, fontSize:'.875rem', padding:'1rem 0' }}>Loading breakdown…</div>
  if (!rows?.length) return <div style={{ color:GREY, fontSize:'.875rem', padding:'1rem 0' }}>No per-practice data yet.</div>
  return (
    <div style={{ display:'flex', flexDirection:'column', gap:'.4rem' }}>
      {rows.map(r => {
        const c = pctColor(r.percentage, target)
        return (
          <div key={r.rural_practice_id} style={{ display:'grid', gridTemplateColumns:'220px 1fr 100px 90px', alignItems:'center', gap:'.75rem', fontSize:'.8125rem' }}>
            <div style={{ fontWeight:600, color:NAVY, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }} title={r.practice_name}>
              {r.practice_name}
            </div>
            <div style={{ height:10, background:'#F1F5F9', borderRadius:5, overflow:'hidden' }}>
              <div style={{ height:'100%', width:`${Math.max(0, Math.min(100, r.percentage ?? 0))}%`, background:c }} />
            </div>
            <div style={{ color:c, fontWeight:700, textAlign:'right' }}>{fmtPct(r.percentage)}</div>
            <div style={{ color:GREY, textAlign:'right' }}>{r.numerator}/{r.denominator}</div>
          </div>
        )
      })}
    </div>
  )
}

function PerPhoTable({ rows, metricByName }) {
  // Group per PHO → metric → latest row.
  const grouped = useMemo(() => {
    const out = new Map()
    for (const r of rows) {
      if (!out.has(r.pho_contract_id)) {
        out.set(r.pho_contract_id, { pho_name: r.pho_name, metrics: {} })
      }
      out.get(r.pho_contract_id).metrics[r.metric_name] = r
    }
    return Array.from(out.entries()).map(([phoId, v]) => ({ pho_contract_id: phoId, ...v }))
  }, [rows])
  const allMetrics = Array.from(metricByName.keys())
  return (
    <div style={{ overflowX:'auto' }}>
      <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.75rem' }}>
        <thead>
          <tr style={{ background:'#D9E7EA', color:TEAL, textAlign:'left' }}>
            <th style={th}>PHO</th>
            {allMetrics.map(m => (
              <th key={m} style={th} title={metricByName.get(m)?.description || m}>
                {metricByName.get(m)?.label || m}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {grouped.map(g => (
            <tr key={g.pho_contract_id} style={{ borderTop:'1px solid #E2E8F0' }}>
              <td style={{ ...td, fontWeight:600 }}>{g.pho_name}</td>
              {allMetrics.map(m => {
                const r = g.metrics[m]
                const meta = metricByName.get(m)
                const c = pctColor(r?.percentage, meta?.target_pct)
                return (
                  <td key={m} style={td}>
                    {r ? (
                      <div>
                        <div style={{ color:c, fontWeight:700 }}>{fmtPct(r.percentage)}</div>
                        <div style={{ color:GREY, fontSize:'.6875rem' }}>{r.numerator}/{r.denominator}</div>
                      </div>
                    ) : '—'}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const th = { padding:'.5rem .75rem', fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.02em', whiteSpace:'nowrap' }
const td = { padding:'.5rem .75rem', verticalAlign:'top' }
