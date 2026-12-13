// Admin > Immunisations - practice-wide view of every patient with
// an overdue vaccination against the NZ National Immunisation Schedule.
//
// Sortable (by overdue age + patient name), filterable by age bracket and
// vaccine code, with a "Send reminders now" button that triggers the
// cron on-demand (admin can require CRON_SECRET-protected admin trigger).
// Backend: /api/immunisations (overdue_fleet) + /api/cron-immunisation-reminders.
//
// Shell pattern mirrors AdminPractices.jsx - inlined nav because the
// Admin shell is not exported from AdminSubPage.jsx.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'
import { AGE_BRACKETS, VACCINE_NAMES } from '../../lib/immunisation-schedule'

const NAVY  = '#0D2B45'
const TEAL  = '#0B6E76'
const RED   = '#991B1B'
const AMBER = '#B45309'
const GREEN = '#065F46'
const GREY  = '#64748B'
const FF    = 'Plus Jakarta Sans, sans-serif'

function ageMonths(dob) {
  if (!dob) return null
  const d = new Date(dob)
  if (!Number.isFinite(d.getTime())) return null
  const now = new Date()
  return (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth())
}

function fmtDate(v) {
  if (!v) return '-'
  try { return new Date(v).toLocaleDateString('en-NZ', { day:'2-digit', month:'short', year:'numeric' }) }
  catch { return String(v) }
}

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
    { label: 'Admin panel',   onClick: () => go('/admin') },
    { label: 'Queue',         onClick: () => go('/provider') },
    { label: 'Dashboard',     onClick: () => go('/clinician/dashboard') },
    { label: 'Practices',     onClick: () => go('/clinician/admin/practices') },
    { label: 'Immunisations', onClick: () => go('/clinician/admin/immunisations') },
    { label: 'Sign out',      onClick: signOut, danger: true },
  ]
  return (
    <div ref={menuRef} style={{ position:'relative' }}>
      <button onClick={() => setOpen(o => !o)} aria-label="Open navigation menu" aria-expanded={open}
        style={{ background:'rgba(255,255,255,.1)', border:'none', color:'rgba(255,255,255,.9)', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.9rem', display:'flex', alignItems:'center', gap:'.4rem', fontWeight:500 }}>
        <span aria-hidden="true" style={{ fontSize:'1rem', lineHeight:1 }}>=</span>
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
    <div style={{ minHeight:'100dvh', background:'#F0F2F5', fontFamily:FF }}>
      <nav style={{ background:NAVY, padding:'.875rem 1.5rem', paddingTop:'calc(.875rem + env(safe-area-inset-top, 0px))', display:'flex', alignItems:'center', justifyContent:'space-between', position:'sticky', top:0, zIndex:10 }}>
        <div style={{ display:'flex', alignItems:'center', gap:'1.5rem' }}>
          <span onClick={() => navigate('/admin')} style={{ fontFamily:'Cormorant Garamond, serif', fontStyle:'italic', color:'#D4EEF0', fontSize:'1.3rem', cursor:'pointer', userSelect:'none' }} role="link" aria-label="Tere Health, back to admin">Tere</span>
          <span style={{ color:'rgba(255,255,255,.4)', fontSize:'.8125rem' }}>Admin - {title}</span>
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

export default function AdminImmunisations() {
  const navigate = useNavigate()
  const [rows, setRows] = useState([])
  const [patientCount, setPatientCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [toast, setToast] = useState(null)
  const [sending, setSending] = useState(false)

  const [ageFilter, setAgeFilter] = useState('all')
  const [vaccineFilter, setVaccineFilter] = useState('all')
  const [sortKey, setSortKey] = useState('oldest_overdue')

  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/admin/immunisations')
    }
  }, [navigate])

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const res = await apiFetch('/api/immunisations?action=overdue_fleet&limit=500')
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      const j = await res.json()
      setRows(j.rows || [])
      setPatientCount(j.patient_count || 0)
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  function showToast(kind, text, ms = 2500) {
    setToast({ kind, text })
    setTimeout(() => setToast(null), ms)
  }

  async function sendRemindersNow() {
    if (sending) return
    if (!confirm('Trigger the immunisation reminders cron now?\n\nThis will send SMS to every eligible patient who has not been reminded in the last 30 days. Dry run? Cancel to abort.')) return
    setSending(true)
    try {
      const res = await apiFetch('/api/cron-immunisation-reminders?manual=1', { method: 'POST' })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`)
      showToast('ok', `Cron ran: ${j.stats?.sms_sent || 0} SMS sent, ${j.stats?.skipped_rate_limited || 0} rate-limited.`, 6000)
      load()
    } catch (e) {
      showToast('err', e.message || String(e), 5000)
    } finally {
      setSending(false)
    }
  }

  // Available vaccine codes from the rows (for the filter dropdown).
  const availableVaccines = useMemo(() => {
    const set = new Map()
    for (const row of rows) {
      for (const v of row.overdue) set.set(v.vaccine_code, v.vaccine_name || VACCINE_NAMES[v.vaccine_code] || v.vaccine_code)
    }
    return Array.from(set.entries()).map(([code, name]) => ({ code, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [rows])

  const filtered = useMemo(() => {
    const ageSpec = AGE_BRACKETS.find(b => b.value === ageFilter)
    let out = rows
    if (ageFilter !== 'all' && ageSpec) {
      out = out.filter(r => {
        const m = ageMonths(r.patient?.dob)
        return m != null && m >= ageSpec.minMonths && m < ageSpec.maxMonths
      })
    }
    if (vaccineFilter !== 'all') {
      out = out
        .map(r => ({ ...r, overdue: r.overdue.filter(v => v.vaccine_code === vaccineFilter) }))
        .filter(r => r.overdue.length > 0)
    }
    if (sortKey === 'name') {
      out = [...out].sort((a, b) => `${a.patient?.last_name || ''}`.localeCompare(`${b.patient?.last_name || ''}`))
    } else {
      out = [...out].sort((a, b) => {
        const am = Math.min(...a.overdue.map(x => new Date(x.due_at).getTime()))
        const bm = Math.min(...b.overdue.map(x => new Date(x.due_at).getTime()))
        return am - bm
      })
    }
    return out
  }, [rows, ageFilter, vaccineFilter, sortKey])

  return (
    <Shell
      title="Immunisations"
      subtitle="Every enrolled patient with an overdue dose against the NZ National Immunisation Schedule 2024. Send reminders fires the daily cron on demand (same rate-limit: one SMS per patient per vaccine per 30 days)."
    >
      {/* Top bar */}
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'1rem', gap:'1rem', flexWrap:'wrap' }}>
        <div style={{ display:'flex', alignItems:'center', gap:'.75rem' }}>
          <h1 style={{ color:TEAL, margin:0, fontSize:'1.5rem' }}>Overdue immunisations</h1>
          <span style={{ color:GREY, fontSize:'.875rem' }}>
            {loading ? 'loading.' : `${filtered.length} patients - scanned ${patientCount} enrolled`}
          </span>
        </div>
        <div style={{ display:'flex', gap:'.5rem', alignItems:'center', flexWrap:'wrap' }}>
          <select value={ageFilter} onChange={e => setAgeFilter(e.target.value)}
            style={{ padding:'.5rem .75rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.875rem' }}>
            {AGE_BRACKETS.map(b => <option key={b.value} value={b.value}>{b.label}</option>)}
          </select>
          <select value={vaccineFilter} onChange={e => setVaccineFilter(e.target.value)}
            style={{ padding:'.5rem .75rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.875rem', maxWidth:260 }}>
            <option value="all">All vaccines</option>
            {availableVaccines.map(v => <option key={v.code} value={v.code}>{v.name}</option>)}
          </select>
          <select value={sortKey} onChange={e => setSortKey(e.target.value)}
            style={{ padding:'.5rem .75rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.875rem' }}>
            <option value="oldest_overdue">Oldest overdue first</option>
            <option value="name">By patient surname</option>
          </select>
          <button onClick={load} disabled={loading}
            style={{ background: loading ? '#CBD5E1' : 'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: loading ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            {loading ? 'Loading.' : 'Refresh'}
          </button>
          <button onClick={sendRemindersNow} disabled={sending || loading}
            style={{ background: sending ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:700, cursor: sending ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            {sending ? 'Sending.' : 'Send reminders now'}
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

      <div style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:8, overflow:'hidden' }}>
        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
          <thead>
            <tr style={{ background:'#D9E7EA', color:TEAL, textAlign:'left' }}>
              <th style={{ padding:'.6rem .75rem', fontWeight:700 }}>Patient</th>
              <th style={{ padding:'.6rem .75rem', fontWeight:700 }}>DOB</th>
              <th style={{ padding:'.6rem .75rem', fontWeight:700 }}>Contact</th>
              <th style={{ padding:'.6rem .75rem', fontWeight:700 }}>Overdue</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={4} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>Loading overdue list.</td></tr>
            )}
            {!loading && filtered.length === 0 && (
              <tr><td colSpan={4} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>
                No overdue immunisations match this filter.
              </td></tr>
            )}
            {!loading && filtered.map(row => {
              const p = row.patient || {}
              return (
                <tr key={p.id}
                  style={{ borderTop:'1px solid #E2E8F0', cursor:'pointer' }}
                  onClick={() => navigate(`/clinician/patient/${p.id}`)}
                  onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
                  onMouseLeave={e => e.currentTarget.style.background = 'white'}>
                  <td style={{ padding:'.5rem .75rem' }}>
                    <div style={{ fontWeight:700, color:NAVY }}>{p.first_name || '-'} {p.last_name || ''}</div>
                    <div style={{ fontSize:'.7rem', color:GREY, fontFamily:'ui-monospace, Menlo, monospace' }}>{p.id}</div>
                  </td>
                  <td style={{ padding:'.5rem .75rem' }}>{fmtDate(p.dob)}</td>
                  <td style={{ padding:'.5rem .75rem', fontSize:'.75rem', color:GREY }}>
                    {p.phone || '-'}
                    {p.email ? <div>{p.email}</div> : null}
                  </td>
                  <td style={{ padding:'.5rem .75rem' }}>
                    <div style={{ display:'flex', flexDirection:'column', gap:4 }}>
                      {row.overdue.map(v => (
                        <span key={v.vaccine_code} style={{ background:'#FEE2E2', color:RED, padding:'2px 10px', borderRadius:99, fontSize:'.6875rem', fontWeight:700, display:'inline-block', width:'fit-content' }}>
                          {v.vaccine_name} ({v.age_description})
                        </span>
                      ))}
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </Shell>
  )
}
