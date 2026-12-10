// Admin → Triage runs — visibility into the IT resilience triage agent.
// Backend: /api/admin-triage-runs. Table source: triage_agent_runs.
// See docs/triage-agent-architecture.md.

import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const RED  = '#992E2E'
const AMBER = '#B45309'
const GREY = '#64748B'
const FF   = 'Plus Jakarta Sans, sans-serif'

const SINCE_OPTIONS = [
  { label: 'Last 24 hours', hrs: 24 },
  { label: 'Last 7 days',   hrs: 24 * 7 },
  { label: 'Last 30 days',  hrs: 24 * 30 },
]

export default function AdminTriageRuns() {
  const navigate = useNavigate()
  const [runs, setRuns] = useState([])
  const [counts, setCounts] = useState({ total: 0, anomalies: 0, by_runbook: {} })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  // Filters
  const [sinceHrs, setSinceHrs] = useState(24 * 7)
  const [anomalyOnly, setAnomalyOnly] = useState(false)
  const [runbookFilter, setRunbookFilter] = useState('')
  const [expandedId, setExpandedId] = useState(null)

  // Redirect to login if no clinician session.
  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/admin/triage-runs')
    }
  }, [navigate])

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const since = new Date(Date.now() - sinceHrs * 60 * 60_000).toISOString()
      const params = new URLSearchParams()
      params.set('since', since)
      params.set('limit', '300')
      if (anomalyOnly) params.set('anomaly_only', 'true')
      if (runbookFilter) params.set('runbook', runbookFilter)
      const res = await apiFetch(`/api/admin-triage-runs?${params.toString()}`)
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      const j = await res.json()
      setRuns(j.runs || [])
      setCounts(j.counts || { total: 0, anomalies: 0, by_runbook: {} })
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [sinceHrs, anomalyOnly, runbookFilter])

  useEffect(() => { load() }, [load])

  const runbookList = useMemo(() => {
    return Object.entries(counts.by_runbook)
      .sort((a, b) => b[1] - a[1])
  }, [counts])

  function sinceLabel(hrs) {
    return SINCE_OPTIONS.find(o => o.hrs === hrs)?.label || `${hrs}h`
  }

  const anomalyRate = counts.total > 0 ? (counts.anomalies / counts.total * 100).toFixed(1) : '0.0'

  return (
    <div style={{ fontFamily: FF, padding: '1.5rem', maxWidth: 1400, margin: '0 auto', color: NAVY }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '1.5rem' }}>
        <div>
          <h1 style={{ color: TEAL, margin: 0, fontSize: '1.5rem' }}>Triage agent runs</h1>
          <p style={{ color: GREY, margin: '.25rem 0 0 0', fontSize: '.875rem' }}>
            Shadow-mode log of what the IT resilience triage agent saw. See <code>docs/triage-agent-architecture.md</code> for how to tune.
          </p>
        </div>
        <button onClick={load} disabled={loading}
          style={{ background: loading ? '#CBD5E1' : TEAL, color: 'white', border: 'none', padding: '.5rem 1rem',
                   borderRadius: 8, fontWeight: 600, cursor: loading ? 'wait' : 'pointer', fontFamily: FF }}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>

      {/* Filters */}
      <div style={{ background: '#F5F8F9', border: '1px solid #D9E7EA', borderRadius: 8, padding: '1rem',
                    marginBottom: '1rem', display: 'flex', gap: '1rem', alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ fontSize: '.875rem', display: 'flex', alignItems: 'center', gap: '.5rem' }}>
          Window:
          <select value={sinceHrs} onChange={e => setSinceHrs(Number(e.target.value))}
                  style={{ padding: '.375rem .5rem', border: '1px solid #CBD5E1', borderRadius: 6, fontFamily: FF }}>
            {SINCE_OPTIONS.map(o => <option key={o.hrs} value={o.hrs}>{o.label}</option>)}
          </select>
        </label>
        <label style={{ fontSize: '.875rem', display: 'flex', alignItems: 'center', gap: '.5rem' }}>
          <input type="checkbox" checked={anomalyOnly} onChange={e => setAnomalyOnly(e.target.checked)} />
          Anomalies only
        </label>
        <label style={{ fontSize: '.875rem', display: 'flex', alignItems: 'center', gap: '.5rem' }}>
          Runbook:
          <select value={runbookFilter} onChange={e => setRunbookFilter(e.target.value)}
                  style={{ padding: '.375rem .5rem', border: '1px solid #CBD5E1', borderRadius: 6, fontFamily: FF, minWidth: 180 }}>
            <option value="">(any)</option>
            {runbookList.map(([rb, n]) => <option key={rb} value={rb}>{rb} ({n})</option>)}
          </select>
        </label>
      </div>

      {/* Summary tiles */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                    gap: '.75rem', marginBottom: '1rem' }}>
        <Tile label={`Runs (${sinceLabel(sinceHrs)})`} value={counts.total} />
        <Tile label="Anomalies" value={counts.anomalies} color={counts.anomalies > 0 ? AMBER : TEAL} />
        <Tile label="Anomaly rate" value={`${anomalyRate}%`} />
        <Tile label="Distinct runbooks matched" value={Object.keys(counts.by_runbook).length} />
      </div>

      {/* By-runbook breakdown */}
      {runbookList.length > 0 && (
        <div style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '.75rem 1rem', marginBottom: '1rem' }}>
          <div style={{ fontSize: '.75rem', fontWeight: 600, color: GREY, textTransform: 'uppercase', marginBottom: '.5rem' }}>
            Runbooks matched in window
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '.5rem' }}>
            {runbookList.map(([rb, n]) => (
              <button key={rb} onClick={() => setRunbookFilter(runbookFilter === rb ? '' : rb)}
                style={{ background: runbookFilter === rb ? TEAL : '#D9E7EA',
                         color: runbookFilter === rb ? 'white' : NAVY,
                         border: 'none', padding: '.375rem .75rem', borderRadius: 999,
                         fontSize: '.75rem', fontWeight: 600, cursor: 'pointer', fontFamily: FF }}>
                {rb} · {n}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Error */}
      {error && (
        <div style={{ background: '#FEE2E2', border: '1px solid #FCA5A5', color: RED, padding: '.75rem 1rem',
                      borderRadius: 8, marginBottom: '1rem', fontSize: '.875rem' }}>
          {error}
        </div>
      )}

      {/* Runs table */}
      <div style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.8125rem' }}>
          <thead>
            <tr style={{ background: '#D9E7EA', color: TEAL, textAlign: 'left' }}>
              <th style={th}>When (NZT)</th>
              <th style={th}>Mode</th>
              <th style={th}>Anomaly</th>
              <th style={th}>Runbook</th>
              <th style={th}>Confidence</th>
              <th style={th}>Rec</th>
              <th style={th}>Would notify</th>
              <th style={th}>Duration</th>
              <th style={th}></th>
            </tr>
          </thead>
          <tbody>
            {runs.length === 0 && !loading && (
              <tr><td colSpan={9} style={{ padding: '1.5rem', textAlign: 'center', color: GREY }}>
                No runs in window.
              </td></tr>
            )}
            {runs.map(r => {
              const dt = new Date(r.ran_at)
              const dtStr = dt.toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', hour12: false })
              const isExpanded = expandedId === r.id
              const rec = r.report?.recommendation || '—'
              const recColor = rec === 'escalate' ? RED : rec === 'notify' ? AMBER : GREY
              return (
                <React.Fragment key={r.id}>
                  <tr style={{ borderTop: '1px solid #E2E8F0',
                               background: r.anomaly_detected ? '#FFFBEB' : 'white' }}>
                    <td style={td}>{dtStr}</td>
                    <td style={td}>
                      <span style={{ background: r.mode === 'live' ? TEAL : r.mode === 'shadow' ? '#CBD5E1' : '#F1F5F9',
                                     color: r.mode === 'live' ? 'white' : NAVY,
                                     padding: '2px 8px', borderRadius: 999, fontSize: '.6875rem', fontWeight: 600 }}>
                        {r.mode}
                      </span>
                    </td>
                    <td style={td}>{r.anomaly_detected ? '⚠️ yes' : '—'}</td>
                    <td style={{ ...td, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: '.75rem' }}>
                      {r.runbook_match || '—'}
                    </td>
                    <td style={td}>{r.confidence != null ? r.confidence.toFixed(2) : '—'}</td>
                    <td style={{ ...td, color: recColor, fontWeight: 600 }}>{rec}</td>
                    <td style={td}>{r.would_notify ? '✓' : '—'} {r.notified_channel ? `(${r.notified_channel})` : ''}</td>
                    <td style={{ ...td, color: r.duration_ms > 10000 ? AMBER : GREY }}>
                      {r.duration_ms != null ? `${r.duration_ms} ms` : '—'}
                    </td>
                    <td style={td}>
                      <button onClick={() => setExpandedId(isExpanded ? null : r.id)}
                        style={{ background: 'none', border: '1px solid #CBD5E1', color: TEAL,
                                 padding: '2px 8px', borderRadius: 6, fontSize: '.6875rem',
                                 cursor: 'pointer', fontFamily: FF }}>
                        {isExpanded ? 'Hide' : 'Details'}
                      </button>
                    </td>
                  </tr>
                  {isExpanded && (
                    <tr style={{ background: '#F8FAFC' }}>
                      <td colSpan={9} style={{ padding: '1rem', borderTop: '1px solid #E2E8F0' }}>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                          <div>
                            <div style={{ fontSize: '.6875rem', fontWeight: 600, color: GREY, marginBottom: '.25rem' }}>SIGNALS</div>
                            <pre style={preStyle}>{JSON.stringify(r.signals, null, 2)}</pre>
                          </div>
                          <div>
                            <div style={{ fontSize: '.6875rem', fontWeight: 600, color: GREY, marginBottom: '.25rem' }}>LLM REPORT</div>
                            <pre style={preStyle}>{r.report ? JSON.stringify(r.report, null, 2) : '(no report — either anomaly-free or Bedrock failed)'}</pre>
                            {r.error && (
                              <div style={{ color: RED, fontSize: '.75rem', marginTop: '.5rem' }}>
                                <strong>Error:</strong> {r.error}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              )
            })}
          </tbody>
        </table>
      </div>

      <p style={{ marginTop: '1rem', fontSize: '.75rem', color: GREY }}>
        Shadow mode writes rows only (no Slack / email). Flip <code>TRIAGE_AGENT_LIVE=true</code> in Vercel to notify.
        Alert thresholds live in <code>api/_cron-triage-agent.js hasAnomaly()</code>. Runbook catalog in <code>api/_triage-prompt.js RUNBOOK_CATALOG</code>.
      </p>
    </div>
  )
}

const th = { padding: '.5rem .75rem', fontSize: '.6875rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.02em' }
const td = { padding: '.5rem .75rem', verticalAlign: 'top' }
const preStyle = { margin: 0, padding: '.5rem .75rem', background: 'white', border: '1px solid #E2E8F0',
                   borderRadius: 6, fontSize: '.6875rem', overflowX: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 300 }

function Tile({ label, value, color = TEAL }) {
  return (
    <div style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '.75rem 1rem' }}>
      <div style={{ fontSize: '.6875rem', fontWeight: 600, color: GREY, textTransform: 'uppercase' }}>{label}</div>
      <div style={{ fontSize: '1.5rem', fontWeight: 700, color, marginTop: 2 }}>{value}</div>
    </div>
  )
}
