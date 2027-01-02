// Practice-manager full-page triage queue.
//
// Route: /practice-admin/queue
// Audience: practice coordinator (e.g. Jennifer at Omaka) who needs a
// focused, auto-refreshing view of "who is waiting right now" when the
// dashboard's inline section isn't enough room.
//
// Data contract identical to /practice-admin (PHI-redacted: initials + age
// only). Adds sort / filter / search controls client-side, 5s auto-refresh,
// a reassign-GP modal, and top-of-page live metrics.
//
// Authz: same gate as PracticeAdmin.jsx — is_practice_manager + a
// rural_practice_id. The /api/practice-admin endpoint enforces server-side;
// a 403 flips the gate-denied view.

import React, { useState, useEffect, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'

const NAVY   = '#0D2B45'
const TEAL   = '#0B6E76'
const GREEN  = '#065F46'
const AMBER  = '#B45309'
const RED    = '#992E2E'
const GREY   = '#64748B'
const BORDER = '#E2E8F0'
const SOFT   = '#F8FAFC'
const MONO   = 'ui-monospace, SFMono-Regular, Menlo, monospace'
const FF     = 'Plus Jakarta Sans, sans-serif'

const AUTO_REFRESH_MS = 5000

// Intake-source → display label + colour pill. Null/unknown renders as 'web'.
const INTAKE_LABEL = {
  receptionist:           'Reception',
  phone:                  'Phone IVR',
  practice_admin_manual:  'Scheduled',
  web:                    'Web',
}
function intakeDisplay(src) {
  if (!src) return 'Web'
  return INTAKE_LABEL[src] || src.replace(/_/g, ' ')
}

function fmtWait(mins) {
  if (mins == null) return '—'
  if (mins < 1) return '<1m'
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return `${h}h ${m}m`
}

function fmtTime(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString('en-NZ', {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      hour12: true, timeZone: 'Pacific/Auckland',
    })
  } catch { return '—' }
}

function statusPillStyle(status) {
  const s = String(status || '').toLowerCase()
  if (s === 'in_progress') return { bg: '#FED7AA', color: '#9A3412' }
  if (s === 'ready')       return { bg: '#BBF7D0', color: '#166534' }
  return { bg: '#DBEAFE', color: '#1E3A8A' }  // waiting
}

// sessionStorage cache — hydrates practice + providers instantly on repeat
// navigation so the shell paints without waiting on the summary + providers
// round-trips. Queue is ALWAYS fresh-fetched (that's the whole point of the
// page). Cache survives tab lifetime; cleared on sign-out (not wired here,
// providerLogout should be the one to clear it).
function cachedPractice() {
  try { return JSON.parse(sessionStorage.getItem('practiceAdminCache.practice') || 'null') } catch { return null }
}
function cachedProviders() {
  try { return JSON.parse(sessionStorage.getItem('practiceAdminCache.providers') || 'null') || [] } catch { return [] }
}
function cachePractice(p)   { try { sessionStorage.setItem('practiceAdminCache.practice',   JSON.stringify(p || null)) } catch {} }
function cacheProviders(ps) { try { sessionStorage.setItem('practiceAdminCache.providers', JSON.stringify(ps || []))   } catch {} }

// Top-nav tab — same look as PracticeAdmin.jsx so all three practice surfaces
// share one nav pattern.
function TopNavTab({ label, active, onClick }) {
  return (
    <button onClick={onClick} disabled={active}
      style={{
        background: active ? 'rgba(255,255,255,.22)' : 'transparent',
        color: active ? 'white' : 'rgba(255,255,255,.75)',
        border: '1px solid rgba(255,255,255,.18)',
        borderRadius: 4, padding: '.4rem .8rem',
        fontFamily: FF, fontSize: '.8125rem', fontWeight: active ? 700 : 500,
        cursor: active ? 'default' : 'pointer',
        whiteSpace: 'nowrap',
      }}>
      {label}
    </button>
  )
}

export default function PracticeAdminQueue() {
  const navigate = useNavigate()
  // Queue always starts loading. Practice + providers hydrate from sessionStorage
  // so the shell (header, metrics skeleton, nav) paints on tick 0 without
  // waiting on the 3-call Promise.all. Background refresh keeps them current.
  const cachedP = useMemo(() => cachedPractice(), [])
  const cachedPR = useMemo(() => cachedProviders(), [])
  const [loading, setLoading]       = useState(true)
  const [gateError, setGateError]   = useState(null)
  const [error, setError]           = useState(null)
  const [practice, setPractice]     = useState(cachedP)
  const [queue, setQueue]           = useState([])
  const [providers, setProviders]   = useState(cachedPR)
  const [loadedAt, setLoadedAt]     = useState(null)

  const [sortKey, setSortKey]       = useState('wait_desc')  // wait_desc | wait_asc | age_desc | source
  const [filterStatus, setFilterStatus] = useState('all')    // all | waiting | in_progress
  const [filterSource, setFilterSource] = useState('all')    // all | receptionist | phone | practice_admin_manual | web
  const [search, setSearch]         = useState('')

  const [reassignTarget, setReassignTarget] = useState(null)  // queue row
  const [toast, setToast] = useState(null)
  const [reloadTick, setReloadTick] = useState(0)

  const handleSignOut = () => { providerLogout(); navigate('/clinician') }

  function showToast(text, ms = 3000) {
    setToast(text)
    setTimeout(() => setToast(null), ms)
  }

  // Initial fetch + provider list (for the reassign modal).
  useEffect(() => {
    let cancelled = false
    async function boot() {
      setLoading(true); setError(null); setGateError(null)
      try {
        const [sRes, qRes, pRes] = await Promise.all([
          apiFetch('/api/practice-admin?action=summary'),
          apiFetch('/api/practice-admin?action=triage_queue'),
          apiFetch('/api/practice-admin?action=providers'),
        ])
        if (sRes.status === 403 || qRes.status === 403 || pRes.status === 403) {
          if (!cancelled) setGateError('Access denied — this view is for practice managers only.')
          return
        }
        if (!sRes.ok || !qRes.ok || !pRes.ok) {
          if (!cancelled) setError('Could not load queue.')
          return
        }
        const [s, q, p] = await Promise.all([sRes.json(), qRes.json(), pRes.json()])
        if (cancelled) return
        const freshPractice  = s?.practice || null
        const freshProviders = Array.isArray(p?.providers) ? p.providers : []
        setPractice(freshPractice)
        setQueue(Array.isArray(q?.queue) ? q.queue : [])
        setProviders(freshProviders)
        setLoadedAt(new Date())
        // Refresh sessionStorage so the NEXT navigation paints from cache.
        cachePractice(freshPractice)
        cacheProviders(freshProviders)
      } catch {
        if (!cancelled) setError('Connection error. Please try again.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    boot()
    return () => { cancelled = true }
  }, [reloadTick])

  // 5s auto-refresh of the queue only (provider list + practice name don't
  // move often, no need to re-fetch them every tick). Paused when the tab is
  // hidden or the gate is denied.
  useEffect(() => {
    if (gateError || loading) return
    let stopped = false
    async function tick() {
      try {
        const res = await apiFetch('/api/practice-admin?action=triage_queue')
        if (stopped) return
        if (!res.ok) return
        const body = await res.json()
        if (stopped) return
        setQueue(Array.isArray(body?.queue) ? body.queue : [])
        setLoadedAt(new Date())
      } catch { /* silent; next tick */ }
    }
    let id = null
    function start() {
      if (id) return
      id = setInterval(tick, AUTO_REFRESH_MS)
    }
    function stop() {
      if (!id) return
      clearInterval(id)
      id = null
    }
    function onVis() {
      if (document.visibilityState === 'visible') start()
      else stop()
    }
    onVis()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      stopped = true
      stop()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [gateError, loading])

  // Client-side sort + filter + search pipeline. queue is the raw upstream;
  // visible is what actually renders. Done in memo so re-renders from
  // unrelated state (e.g. toast) don't recompute.
  const visible = useMemo(() => {
    let rows = queue.slice()
    if (filterStatus !== 'all') rows = rows.filter(r => r.status === filterStatus)
    if (filterSource !== 'all') {
      if (filterSource === 'web') rows = rows.filter(r => !r.intake_source)
      else rows = rows.filter(r => r.intake_source === filterSource)
    }
    const q = search.trim().toUpperCase()
    if (q) rows = rows.filter(r => (r.patient_initials || '').toUpperCase().includes(q))
    rows.sort((a, b) => {
      if (sortKey === 'wait_desc') return (b.wait_minutes || 0) - (a.wait_minutes || 0)
      if (sortKey === 'wait_asc')  return (a.wait_minutes || 0) - (b.wait_minutes || 0)
      if (sortKey === 'age_desc')  return (b.patient_age || 0) - (a.patient_age || 0)
      if (sortKey === 'source')    return String(a.intake_source || 'z').localeCompare(String(b.intake_source || 'z'))
      return 0
    })
    return rows
  }, [queue, sortKey, filterStatus, filterSource, search])

  // Live metrics — computed off the unfiltered queue so the top numbers show
  // the true state, independent of what the user has filtered to look at.
  const metrics = useMemo(() => {
    const total  = queue.length
    const longest = queue.reduce((m, r) => Math.max(m, r.wait_minutes || 0), 0)
    const avg = total > 0 ? Math.round(queue.reduce((s, r) => s + (r.wait_minutes || 0), 0) / total) : null
    const unassigned = queue.filter(r => !r.provider_id).length
    return { total, longest, avg, unassigned }
  }, [queue])

  if (gateError) {
    return (
      <div style={{ minHeight: '100dvh', background: '#F0F2F5', fontFamily: FF, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
        <div style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 10, padding: '1.75rem', maxWidth: 420, width: '100%', textAlign: 'center' }}>
          <div style={{ fontSize: '1.05rem', fontWeight: 700, color: NAVY, marginBottom: '.5rem' }}>Access denied</div>
          <div style={{ fontSize: '.875rem', color: GREY, marginBottom: '1.25rem', lineHeight: 1.5 }}>{gateError}</div>
          <button onClick={handleSignOut}
            style={{ background: TEAL, color: 'white', border: 'none', borderRadius: 6, padding: '.5rem 1.25rem', fontFamily: FF, fontWeight: 600, cursor: 'pointer' }}>
            Sign out
          </button>
        </div>
      </div>
    )
  }

  return (
    <div style={{ minHeight: '100dvh', background: '#F0F2F5', fontFamily: FF, color: NAVY }}>
      {toast && (
        <div style={{ position: 'fixed', top: 16, right: 16, zIndex: 9999, background: '#D1FAE5', color: GREEN, padding: '.5rem 1rem', borderRadius: 6, fontSize: '.8125rem', fontWeight: 700 }}>
          {toast}
        </div>
      )}

      {reassignTarget && (
        <ReassignModal
          target={reassignTarget}
          practiceId={practice?.id}
          providers={providers.filter(p => p.is_provider && p.id !== reassignTarget.provider_id)}
          onClose={() => setReassignTarget(null)}
          onDone={() => { setReassignTarget(null); showToast('Reassigned'); setReloadTick(t => t + 1) }}
        />
      )}

      {/* Top nav — sticky, minimal */}
      <nav style={{
        background: NAVY,
        padding: '.75rem 1.25rem',
        paddingTop: 'calc(.75rem + env(safe-area-inset-top, 0px))',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        position: 'sticky', top: 0, zIndex: 10,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', minWidth: 0 }}>
          <span style={{ fontFamily: 'Cormorant Garamond, serif', fontStyle: 'italic', color: '#D4EEF0', fontSize: '1.2rem' }}>Tere</span>
          <span style={{ color: 'rgba(255,255,255,.4)', fontSize: '.75rem', letterSpacing: '.05em', textTransform: 'uppercase', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Triage queue · {practice?.name || 'practice'}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '.375rem' }}>
          <TopNavTab label="Dashboard"    onClick={() => navigate('/practice-admin')} />
          <TopNavTab label="Triage queue" active onClick={() => {}} />
          <TopNavTab label="Appointments" onClick={() => navigate('/practice-admin/appointments')} />
          <button onClick={handleSignOut}
            style={{ marginLeft: '.5rem', background: 'rgba(255,255,255,.12)', color: 'rgba(255,255,255,.95)', border: 'none', borderRadius: 4, padding: '.4rem .8rem', fontFamily: FF, fontSize: '.8125rem', cursor: 'pointer' }}>
            Sign out
          </button>
        </div>
      </nav>

      <div style={{ maxWidth: 1180, margin: '0 auto', padding: '1rem 1.25rem 3rem' }}>
        {loading && !queue.length && (
          <div style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 6, padding: '2rem', textAlign: 'center', color: GREY }}>
            Loading queue…
          </div>
        )}

        {error && !loading && (
          <div style={{ background: '#FEE2E2', color: RED, border: '1px solid #FCA5A5', padding: '.75rem', borderRadius: 6, fontSize: '.8125rem', marginBottom: '1rem' }}>
            {error}
          </div>
        )}

        {practice && (
          <>
            {/* Live metrics bar — sticky under the top nav so "In queue"
                stays visible while scrolling the row list. Z above the table
                header but below modal overlays. */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 0, border: `1px solid ${BORDER}`, borderRadius: 4, overflow: 'hidden', background: 'white', marginBottom: '.75rem', position: 'sticky', top: 56, zIndex: 5, boxShadow: '0 2px 4px rgba(13,43,69,.04)' }}>
              <MetricCell label="In queue"       value={metrics.total} />
              <MetricCell label="Longest wait"   value={fmtWait(metrics.longest)} tone={metrics.longest >= 60 ? 'warn' : metrics.longest >= 30 ? 'warn' : undefined} />
              <MetricCell label="Avg wait"       value={fmtWait(metrics.avg)} />
              <MetricCell label="Unassigned"     value={metrics.unassigned} tone={metrics.unassigned > 0 ? 'warn' : undefined} />
            </div>

            {/* Controls row */}
            <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '.5rem', padding: '.5rem .625rem', background: 'white', border: `1px solid ${BORDER}`, borderRadius: 4, fontSize: '.75rem' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '.375rem' }}>
                <span style={{ color: GREY, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.03em', fontSize: '.6875rem' }}>Sort</span>
                <select value={sortKey} onChange={e => setSortKey(e.target.value)} style={selectStyle}>
                  <option value="wait_desc">Longest wait</option>
                  <option value="wait_asc">Shortest wait</option>
                  <option value="age_desc">Age (oldest first)</option>
                  <option value="source">Intake source</option>
                </select>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '.375rem' }}>
                <span style={{ color: GREY, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.03em', fontSize: '.6875rem' }}>Status</span>
                <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} style={selectStyle}>
                  <option value="all">All</option>
                  <option value="waiting">Waiting</option>
                  <option value="in_progress">In progress</option>
                </select>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '.375rem' }}>
                <span style={{ color: GREY, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.03em', fontSize: '.6875rem' }}>Source</span>
                <select value={filterSource} onChange={e => setFilterSource(e.target.value)} style={selectStyle}>
                  <option value="all">All</option>
                  <option value="receptionist">Reception</option>
                  <option value="phone">Phone IVR</option>
                  <option value="practice_admin_manual">Scheduled</option>
                  <option value="web">Web</option>
                </select>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '.375rem', flex: 1, minWidth: 160 }}>
                <span style={{ color: GREY, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.03em', fontSize: '.6875rem' }}>Search initials</span>
                <input value={search} onChange={e => setSearch(e.target.value)} placeholder="JS"
                  style={{ ...selectStyle, minWidth: 80, flex: 1 }} />
              </label>
              <div style={{ color: GREY, fontSize: '.6875rem', marginLeft: 'auto' }}>
                {loadedAt ? `Updated ${Math.max(0, Math.round((Date.now() - loadedAt.getTime()) / 1000))}s ago` : ''} · auto 5s
              </div>
            </div>

            {/* Queue table */}
            <div style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 4, overflow: 'hidden' }}>
              {visible.length === 0 ? (
                <div style={{ padding: '1.5rem', textAlign: 'center', color: GREY, fontStyle: 'italic', fontSize: '.875rem' }}>
                  {queue.length === 0 ? 'No patients currently waiting.' : 'No rows match your filters.'}
                </div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.8125rem' }}>
                    <thead style={{ background: SOFT, borderBottom: `1px solid ${BORDER}` }}>
                      <tr style={{ textAlign: 'left', fontSize: '.6875rem', color: GREY, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em' }}>
                        <th style={th}>Patient</th>
                        <th style={th}>Age</th>
                        <th style={th}>Waited</th>
                        <th style={th}>Source</th>
                        <th style={th}>Assigned GP</th>
                        <th style={th}>Status</th>
                        <th style={th}>Since</th>
                        <th style={th}></th>
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map(r => {
                        const sp = statusPillStyle(r.status)
                        return (
                          <tr key={r.id} style={{ borderBottom: `1px solid ${BORDER}` }}>
                            <td style={{ ...td, fontFamily: MONO, letterSpacing: '.06em', fontWeight: 700, color: NAVY }}>{r.patient_initials || '—'}</td>
                            <td style={td}>{r.patient_age != null ? r.patient_age : '—'}</td>
                            <td style={{ ...td, fontFamily: MONO, fontWeight: 600, color: (r.wait_minutes || 0) >= 60 ? RED : (r.wait_minutes || 0) >= 30 ? AMBER : NAVY }}>{fmtWait(r.wait_minutes)}</td>
                            <td style={td}>
                              <span style={{ background: '#F1F5F9', color: NAVY, padding: '1px 7px', borderRadius: 2, fontSize: '.625rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.04em' }}>
                                {intakeDisplay(r.intake_source)}
                              </span>
                            </td>
                            <td style={td}>
                              {r.assigned_provider_name
                                ? <span style={{ fontWeight: 600 }}>{r.assigned_provider_name}</span>
                                : <span style={{ color: AMBER, fontStyle: 'italic', fontWeight: 600 }}>Unassigned</span>}
                            </td>
                            <td style={td}>
                              <span style={{ background: sp.bg, color: sp.color, padding: '1px 7px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.04em' }}>
                                {(r.status || '').replace(/_/g, ' ')}
                              </span>
                            </td>
                            <td style={{ ...td, fontFamily: MONO, color: GREY, fontSize: '.75rem' }}>{fmtTime(r.created_at)}</td>
                            <td style={td}>
                              <button onClick={() => setReassignTarget(r)}
                                style={{ background: 'white', color: TEAL, border: `1px solid ${TEAL}`, borderRadius: 3, padding: '2px 8px', fontSize: '.6875rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em', cursor: 'pointer', fontFamily: FF }}>
                                Reassign
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div style={{ fontSize: '.6875rem', color: GREY, marginTop: '.5rem', fontStyle: 'italic' }}>
              Patient identifiers are redacted. You'll see initials and age only. Clinical action (open chart, start call, write notes) happens in the GP's app at /clinician.
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function MetricCell({ label, value, tone }) {
  const colorMap = { warn: AMBER, bad: RED, good: GREEN }
  return (
    <div style={{ padding: '.625rem .75rem', borderRight: `1px solid ${BORDER}`, borderBottom: `1px solid ${BORDER}` }}>
      <div style={{ fontSize: '.625rem', color: '#9CA3AF', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '.04em' }}>{label}</div>
      <div style={{ fontSize: '1.25rem', fontWeight: 800, color: tone ? (colorMap[tone] || NAVY) : NAVY, fontFamily: MONO, marginTop: 2 }}>{value}</div>
    </div>
  )
}

// ReassignModal — pick a different GP (or clear the assignment to return the
// consult to the pool). POSTs to /api/admin-practices reassign_triage_consult.
function ReassignModal({ target, practiceId, providers, onClose, onDone }) {
  const [newId, setNewId] = useState('')  // '' means "unassign"
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState(null)

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  async function submit(e) {
    e?.preventDefault?.()
    if (saving) return
    setSaving(true); setErr(null)
    try {
      const res = await apiFetch('/api/admin-practices', {
        method: 'POST',
        body: JSON.stringify({
          action: 'reassign_triage_consult',
          practice_id: practiceId,
          consultation_id: target.id,
          new_provider_id: newId || null,
        }),
      })
      if (res.ok) { onDone(); return }
      const body = await res.json().catch(() => ({}))
      setErr(body.error || `HTTP ${res.status}`)
    } catch (e2) {
      setErr(e2.message || 'Network error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.4)', zIndex: 9000, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '3rem 1rem', overflowY: 'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: 'white', borderRadius: 12, boxShadow: '0 24px 48px rgba(0,0,0,.2)', width: '100%', maxWidth: 440, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY }}>
        <h2 style={{ margin: '0 0 .75rem 0', fontSize: '1.05rem', color: TEAL }}>
          Reassign <span style={{ fontFamily: MONO, letterSpacing: '.06em' }}>{target.patient_initials || '??'}</span>
        </h2>
        <div style={{ fontSize: '.75rem', color: GREY, marginBottom: '.75rem' }}>
          Currently assigned to: <strong style={{ color: NAVY }}>{target.assigned_provider_name || 'Unassigned'}</strong>
        </div>

        <form onSubmit={submit}>
          <label style={{ display: 'block', marginBottom: '.75rem' }}>
            <div style={{ fontSize: '.6875rem', fontWeight: 700, color: GREY, textTransform: 'uppercase', marginBottom: '.25rem', letterSpacing: '.03em' }}>Reassign to</div>
            <select value={newId} onChange={e => setNewId(e.target.value)} style={{ width: '100%', padding: '.5rem .625rem', fontSize: '.875rem', border: `1px solid ${BORDER}`, borderRadius: 6, fontFamily: FF, boxSizing: 'border-box', color: NAVY }}>
              <option value="">— Unassign (return to pool) —</option>
              {providers.map(p => (
                <option key={p.id} value={p.id}>
                  Dr {[p.first_name, p.last_name].filter(Boolean).join(' ').trim() || '(unnamed)'}
                </option>
              ))}
            </select>
          </label>

          {err && (
            <div style={{ background: '#FEE2E2', color: RED, border: '1px solid #FCA5A5', padding: '.5rem .75rem', borderRadius: 6, fontSize: '.8125rem', marginBottom: '.75rem' }}>
              {err}
            </div>
          )}

          <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end' }}>
            <button type="button" onClick={onClose}
              style={{ background: 'white', color: NAVY, border: `1px solid ${BORDER}`, padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
              Cancel
            </button>
            <button type="submit" disabled={saving}
              style={{ background: TEAL, color: 'white', border: 'none', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: saving ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
              {saving ? 'Saving…' : 'Reassign'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

const th = { padding: '.5rem .625rem', fontWeight: 700 }
const td = { padding: '.5rem .625rem', verticalAlign: 'middle' }
const selectStyle = { padding: '.3rem .5rem', fontSize: '.75rem', border: `1px solid ${BORDER}`, borderRadius: 4, fontFamily: FF, color: NAVY, background: 'white' }
