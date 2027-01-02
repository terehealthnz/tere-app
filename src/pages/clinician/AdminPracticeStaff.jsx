// Admin → Practice Staff — fleet roster of every practice admin + practice GP
// attached to any rural_practice, across every PHO. Fills the gap where Tere
// admin used to have to drill into each practice individually to see who's
// on it.
//
// Backend: /api/admin-practices?action=list_practice_staff (Tere admin only).
// Edit modal hits action=update_practice_staff (strict allowlist — first_name,
// last_name, email, is_active only).
//
// Shell mirrors AdminPartnerNetworks.jsx / AdminPractices.jsx for consistency.

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'

const NAVY  = '#0D2B45'
const TEAL  = '#0B6E76'
const RED   = '#992E2E'
const AMBER = '#B45309'
const GREEN = '#065F46'
const GREY  = '#64748B'
const FF    = 'Plus Jakarta Sans, sans-serif'

function roleLabel(role) {
  if (role === 'practice_admin')    return 'Practice admin'
  if (role === 'practice_provider') return 'Practice GP'
  return role || '—'
}

function relativeTime(iso) {
  if (!iso) return '—'
  const then = new Date(iso).getTime()
  if (!Number.isFinite(then)) return '—'
  const diffMs = Date.now() - then
  if (diffMs < 0) return 'just now'
  const minutes = Math.floor(diffMs / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo ago`
  const years = Math.floor(months / 12)
  return `${years}y ago`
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
    { label: '← Admin panel',     onClick: () => go('/admin') },
    { label: '← Queue',           onClick: () => go('/provider') },
    { label: '← Dashboard',       onClick: () => go('/clinician/dashboard') },
    { label: 'Partner Networks',  onClick: () => go('/clinician/admin/partner-networks') },
    { label: 'Practices',         onClick: () => go('/clinician/admin/practices') },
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

function Shell({ title, children }) {
  const navigate = useNavigate()
  return (
    <div style={{ minHeight:'100dvh', background:'#F0F2F5', fontFamily:FF }}>
      <nav style={{ background:NAVY, padding:'.875rem 1.5rem', paddingTop:'calc(.875rem + env(safe-area-inset-top, 0px))', display:'flex', alignItems:'center', justifyContent:'space-between', position:'sticky', top:0, zIndex:10 }}>
        <div style={{ display:'flex', alignItems:'center', gap:'1.5rem' }}>
          <span onClick={() => navigate('/admin')} style={{ fontFamily:'Cormorant Garamond, serif', fontStyle:'italic', color:'#D4EEF0', fontSize:'1.3rem', cursor:'pointer', userSelect:'none' }} role="link" aria-label="Tere Health, back to admin">Tere</span>
          <span style={{ color:'rgba(255,255,255,.4)', fontSize:'.8125rem' }}>Admin · {title}</span>
        </div>
        <SubPageNavMenu navigate={navigate} />
      </nav>
      <div style={{ maxWidth:1280, margin:'0 auto', padding:'2rem 1.5rem 3rem' }}>
        {children}
      </div>
    </div>
  )
}

function rolePill(role) {
  if (role === 'practice_admin') {
    return { bg:'#FEF3C7', color:'#92400E', label:'Practice admin' }
  }
  return { bg:'#D4EEF0', color:TEAL, label:'Practice GP' }
}

function statusPill(s) {
  if (s.must_change_password) return { bg:'#FEF3C7', color:AMBER, label:'Never signed in' }
  if (!s.is_active)           return { bg:'#F1F5F9', color:GREY,  label:'Inactive' }
  return { bg:'#D1FAE5', color:GREEN, label:'Active' }
}

function EditPracticeStaffModal({ staff, onClose, onSaved, onError }) {
  const [firstName, setFirstName] = useState(staff.first_name || '')
  const [lastName,  setLastName]  = useState(staff.last_name  || '')
  const [email,     setEmail]     = useState(staff.email      || '')
  const [isActive,  setIsActive]  = useState(!!staff.is_active)
  const [saving,    setSaving]    = useState(false)
  const [err,       setErr]       = useState(null)

  const disabled = saving || !firstName.trim() || !lastName.trim() || !email.trim()

  async function submit(e) {
    e.preventDefault()
    if (disabled) return
    setSaving(true); setErr(null)
    try {
      const res = await apiFetch('/api/admin-practices', {
        method: 'POST',
        body: JSON.stringify({
          action: 'update_practice_staff',
          provider_id: staff.id,
          patch: {
            first_name: firstName.trim(),
            last_name:  lastName.trim(),
            email:      email.trim().toLowerCase(),
            is_active:  isActive,
          },
        }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        // 409 email collision → surface the specific copy.
        if (res.status === 409) {
          setErr(body.error || 'Email already in use by another provider.')
        } else {
          setErr(body.error || `HTTP ${res.status}`)
        }
        setSaving(false)
        return
      }
      onSaved(body.provider || null)
    } catch (e2) {
      setErr(e2.message || String(e2))
      setSaving(false)
      if (onError) onError(e2)
    }
  }

  return (
    <div role="dialog" aria-modal="true" aria-label="Edit practice staff"
      onClick={onClose}
      style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.45)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:100, fontFamily:FF }}>
      <form onClick={e => e.stopPropagation()} onSubmit={submit}
        style={{ background:'white', borderRadius:12, boxShadow:'0 12px 36px rgba(0,0,0,.25)', width:'100%', maxWidth:440, padding:'1.5rem' }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:'1rem' }}>
          <div>
            <div style={{ fontSize:'1.125rem', fontWeight:700, color:NAVY }}>Edit staff member</div>
            <div style={{ fontSize:'.75rem', color:GREY, marginTop:2 }}>
              {staff.practice_name || '(no practice)'} · {roleLabel(staff.role)}
            </div>
          </div>
          <button type="button" onClick={onClose}
            style={{ background:'none', border:'none', fontSize:'1.25rem', color:GREY, cursor:'pointer', padding:0, lineHeight:1 }}
            aria-label="Close">×</button>
        </div>

        <label style={labelStyle}>First name</label>
        <input type="text" value={firstName} onChange={e => setFirstName(e.target.value)} style={inputStyle} autoFocus />

        <label style={labelStyle}>Last name</label>
        <input type="text" value={lastName} onChange={e => setLastName(e.target.value)} style={inputStyle} />

        <label style={labelStyle}>Email</label>
        <input type="email" value={email} onChange={e => setEmail(e.target.value)} style={{ ...inputStyle, fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.8125rem' }} />

        <label style={{ ...labelStyle, display:'flex', alignItems:'center', gap:'.5rem', marginTop:'1rem' }}>
          <input type="checkbox" checked={isActive} onChange={e => setIsActive(e.target.checked)} />
          <span>Active (can sign in)</span>
        </label>

        {err && (
          <div style={{ background:'#FEE2E2', border:'1px solid #FCA5A5', color:RED, padding:'.5rem .75rem', borderRadius:8, marginTop:'.75rem', fontSize:'.8125rem' }}>
            {err}
          </div>
        )}

        <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'1.25rem' }}>
          <button type="button" onClick={onClose}
            style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            Cancel
          </button>
          <button type="submit" disabled={disabled}
            style={{ background: disabled ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:700, cursor: disabled ? 'not-allowed' : 'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </form>
    </div>
  )
}

export default function AdminPracticeStaff() {
  const navigate = useNavigate()
  const [staff, setStaff] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [toast, setToast] = useState(null)

  const [phoFilter,  setPhoFilter]  = useState('all')
  const [roleFilter, setRoleFilter] = useState('all')
  const [search,     setSearch]     = useState('')
  const [editing,    setEditing]    = useState(null)

  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/admin/practice-staff')
    }
  }, [navigate])

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const res = await apiFetch('/api/admin-practices?action=list_practice_staff')
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      const j = await res.json()
      setStaff(j.staff || [])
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

  // Unique PHO list for the filter dropdown. Derived from staff rows so the
  // admin never sees an empty option; if a PHO has zero staff attached it
  // simply won't appear here, which is the correct UX (no action available).
  const phoOptions = useMemo(() => {
    const seen = new Map()
    for (const s of staff) {
      if (!s.pho_id) continue
      if (!seen.has(s.pho_id)) seen.set(s.pho_id, s.pho_name || s.pho_id)
    }
    return Array.from(seen.entries()).map(([id, name]) => ({ id, name }))
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
  }, [staff])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return staff.filter(s => {
      if (phoFilter !== 'all' && s.pho_id !== phoFilter) return false
      if (roleFilter !== 'all' && s.role !== roleFilter) return false
      if (q) {
        const hay = [s.first_name, s.last_name, s.email].filter(Boolean).join(' ').toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [staff, phoFilter, roleFilter, search])

  // Group filtered rows by practice for the grouped table render.
  const groups = useMemo(() => {
    const byPractice = new Map()
    for (const s of filtered) {
      const key = s.practice_id || '__none__'
      if (!byPractice.has(key)) {
        byPractice.set(key, {
          practice_id:   s.practice_id,
          practice_name: s.practice_name || '(no practice)',
          practice_slug: s.practice_slug || '',
          pho_name:      s.pho_name || null,
          rows: [],
        })
      }
      byPractice.get(key).rows.push(s)
    }
    return Array.from(byPractice.values())
      .sort((a, b) => (a.practice_name || '').localeCompare(b.practice_name || ''))
  }, [filtered])

  const neverSignedIn = useMemo(() => staff.filter(s => s.must_change_password).length, [staff])

  return (
    <Shell title="Practice Staff">
      {/* Storyboard banner — sticky header with KPIs. Matches the AdminPatients
          Epic-style compact density + colour palette. */}
      <div style={{
        position:'sticky', top:'calc(3.5rem + env(safe-area-inset-top, 0px))', zIndex:5,
        background:'white', border:'1px solid #E2E8F0', borderRadius:8, padding:'.875rem 1rem',
        marginBottom:'1rem', display:'flex', alignItems:'center', gap:'1rem', flexWrap:'wrap',
      }}>
        <div style={{ display:'flex', alignItems:'center', gap:'.5rem' }}>
          <h1 style={{ color:TEAL, margin:0, fontSize:'1.25rem' }}>Practice staff</h1>
          <span style={{ background:'#D4EEF0', color:TEAL, padding:'2px 10px', borderRadius:999, fontSize:'.75rem', fontWeight:700 }}>
            {loading ? '…' : `${staff.length}`}
          </span>
        </div>
        <div style={{ color:GREY, fontSize:'.8125rem' }}>
          Every practice admin + practice GP across every partner network. One place, no drill-down.
        </div>
        <div style={{ marginLeft:'auto', display:'flex', gap:'.5rem', alignItems:'center' }}>
          {neverSignedIn > 0 && (
            <span style={{ background:'#FEF3C7', color:AMBER, padding:'4px 10px', borderRadius:999, fontSize:'.75rem', fontWeight:700 }}>
              Never signed in: {neverSignedIn}
            </span>
          )}
          <button onClick={load} disabled={loading}
            style={{ background: loading ? '#CBD5E1' : 'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.4rem .9rem', borderRadius:8, fontWeight:600, cursor: loading ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Filter row */}
      <div style={{ display:'flex', gap:'.5rem', marginBottom:'1rem', flexWrap:'wrap' }}>
        <select value={phoFilter} onChange={e => setPhoFilter(e.target.value)}
          style={{ padding:'.4rem .75rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.8125rem', background:'white' }}
          aria-label="Filter by partner network">
          <option value="all">All partner networks</option>
          {phoOptions.map(p => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        <select value={roleFilter} onChange={e => setRoleFilter(e.target.value)}
          style={{ padding:'.4rem .75rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.8125rem', background:'white' }}
          aria-label="Filter by role">
          <option value="all">All roles</option>
          <option value="practice_admin">Practice admin</option>
          <option value="practice_provider">Practice GP</option>
        </select>
        <input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search name or email"
          style={{ padding:'.4rem .75rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.8125rem', flex:'1 1 240px', minWidth:200 }}
          aria-label="Search staff" />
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

      {/* Grouped-by-practice table. Compact Epic-style density. */}
      <div style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:8, overflow:'hidden' }}>
        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
          <thead>
            <tr style={{ background:'#D9E7EA', color:TEAL, textAlign:'left' }}>
              <th style={th}>Name</th>
              <th style={th}>Email</th>
              <th style={th}>Role</th>
              <th style={th}>Status</th>
              <th style={th}>Last seen</th>
              <th style={{ ...th, textAlign:'right' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={6} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>Loading staff roster…</td></tr>
            )}
            {!loading && groups.length === 0 && (
              <tr><td colSpan={6} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>
                No staff match this filter.
              </td></tr>
            )}
            {!loading && groups.map(g => (
              <React.Fragment key={g.practice_id || '__none__'}>
                <tr style={{ background:'#F8FAFC', borderTop:'1px solid #E2E8F0' }}>
                  <td colSpan={6} style={{ padding:'.5rem .75rem' }}>
                    <div style={{ display:'flex', alignItems:'center', gap:'.5rem' }}>
                      <span style={{ fontWeight:700, color:NAVY }}>{g.practice_name}</span>
                      {g.pho_name && (
                        <span style={{ color:GREY, fontSize:'.75rem' }}>· {g.pho_name}</span>
                      )}
                      <span style={{ marginLeft:'auto', color:GREY, fontSize:'.75rem' }}>
                        {g.rows.length} {g.rows.length === 1 ? 'person' : 'people'}
                      </span>
                    </div>
                  </td>
                </tr>
                {g.rows.map(s => {
                  const rp = rolePill(s.role)
                  const sp = statusPill(s)
                  return (
                    <tr key={s.id} style={{ borderTop:'1px solid #F1F5F9' }}>
                      <td style={td}>
                        <div style={{ fontWeight:600, color:NAVY }}>
                          {[s.first_name, s.last_name].filter(Boolean).join(' ') || '(no name)'}
                        </div>
                      </td>
                      <td style={{ ...td, fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.75rem' }}>
                        {s.email || '—'}
                      </td>
                      <td style={td}>
                        <span style={{ background:rp.bg, color:rp.color, padding:'2px 8px', borderRadius:999, fontSize:'.6875rem', fontWeight:700 }}>
                          {rp.label}
                        </span>
                      </td>
                      <td style={td}>
                        <span style={{ background:sp.bg, color:sp.color, padding:'2px 8px', borderRadius:999, fontSize:'.6875rem', fontWeight:700 }}>
                          {sp.label}
                        </span>
                      </td>
                      <td style={{ ...td, color: s.last_seen_at ? NAVY : GREY }}>
                        {relativeTime(s.last_seen_at)}
                      </td>
                      <td style={{ ...td, textAlign:'right', whiteSpace:'nowrap' }}>
                        <button onClick={() => setEditing(s)}
                          style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.25rem .5rem', borderRadius:6, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.75rem', marginRight:'.25rem' }}>
                          Edit
                        </button>
                        {s.practice_id && (
                          <button onClick={() => navigate(`/clinician/admin/practices/${s.practice_id}`)}
                            style={{ background:'white', color:TEAL, border:'1px solid #CBD5E1', padding:'.25rem .5rem', borderRadius:6, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.75rem' }}>
                            Go to practice →
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {editing && (
        <EditPracticeStaffModal
          staff={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            showToast('ok', 'Staff member updated.')
            setEditing(null)
            load()
          }}
          onError={e => showToast('err', e.message || String(e), 4000)}
        />
      )}
    </Shell>
  )
}

const th = { padding:'.5rem .75rem', fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.02em' }
const td = { padding:'.5rem .75rem', verticalAlign:'middle' }
const labelStyle = { display:'block', fontSize:'.75rem', fontWeight:600, color:NAVY, marginTop:'.75rem', marginBottom:'.25rem' }
const inputStyle = { width:'100%', padding:'.5rem .65rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.875rem', boxSizing:'border-box' }
