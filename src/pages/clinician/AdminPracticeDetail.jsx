// Admin → Practices → Detail — single-practice drill-down.
// Backend: /api/admin-practices?action=detail&practice_id=<uuid>.
// Siblings: AdminPractices.jsx (fleet list) + the mutation actions
// assign_provider / unassign_provider on the same endpoint.
//
// What's shown: 12-week volume bars (total + overflow portion), p50/p90/p95
// response time, 30-day status breakdown, 24-hour distribution, assigned
// providers table with assign/remove actions.
//
// Shell mirrors AdminPractices.jsx: SubPageNavMenu + Shell + providerLogout
// + colour constants. Inlined (not shared) because AdminSubPage's Shell is
// not exported. Charts are pure CSS — no chart.js / recharts dependency.

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const RED  = '#992E2E'
const AMBER = '#B45309'
const GREEN = '#065F46'
const GREY = '#64748B'
const FF   = 'Plus Jakarta Sans, sans-serif'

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
    { label: '← Practices',       onClick: () => go('/clinician/admin/practices') },
    { label: '← Admin panel',     onClick: () => go('/admin') },
    { label: '← Queue',           onClick: () => go('/provider') },
    { label: '← Dashboard',       onClick: () => go('/clinician/dashboard') },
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

function formatSeconds(s) {
  if (s == null) return '—'
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  if (m < 60) return rem ? `${m}m ${rem}s` : `${m}m`
  const h = Math.floor(m / 60)
  const mm = m % 60
  return mm ? `${h}h ${mm}m` : `${h}h`
}

function relativeTime(iso) {
  if (!iso) return '—'
  const ms = Date.now() - new Date(iso).getTime()
  if (Number.isNaN(ms)) return '—'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return 'just now'
  const min = Math.round(sec / 60)
  if (min < 60) return `${min} min ago`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.round(hr / 24)
  if (day < 14) return `${day}d ago`
  return new Date(iso).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })
}

function shortDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  return d.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })
}

export default function AdminPracticeDetail() {
  const navigate = useNavigate()
  const { id: practiceId } = useParams()

  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [toast, setToast] = useState(null)
  const [unassignedProviders, setUnassignedProviders] = useState([])
  const [assignOpen, setAssignOpen] = useState(false)
  const [inviteAdminOpen, setInviteAdminOpen] = useState(false)
  const [inviteProviderOpen, setInviteProviderOpen] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)

  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate(`/clinician?redirect=/clinician/admin/practices/${practiceId}`)
    }
  }, [navigate, practiceId])

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const res = await apiFetch(`/api/admin-practices?action=detail&practice_id=${encodeURIComponent(practiceId)}`)
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      const j = await res.json()
      setData(j)
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [practiceId])

  useEffect(() => { load() }, [load])

  // Lazy-load unassigned providers the first time the admin opens the
  // Assign modal — keeps the detail page's initial render from fanning
  // out a second request for admins who won't use it. Uses the existing
  // admin-manage filter (full rows, all providers) and filters down to
  // rural_practice_id IS NULL client-side.
  const loadUnassigned = useCallback(async () => {
    try {
      const res = await apiFetch('/api/providers?filter=admin-manage')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const j = await res.json()
      const rows = Array.isArray(j.providers) ? j.providers : []
      const unassigned = rows
        .filter(p => !p.rural_practice_id && p.is_active !== false)
        .sort((a, b) => {
          const an = `${a.last_name || ''} ${a.first_name || ''}`.trim().toLowerCase()
          const bn = `${b.last_name || ''} ${b.first_name || ''}`.trim().toLowerCase()
          return an.localeCompare(bn)
        })
      setUnassignedProviders(unassigned)
    } catch (e) {
      showToast('err', `Couldn't load provider list: ${e.message}`, 4000)
    }
  }, [])

  function showToast(kind, text, ms = 2500) {
    setToast({ kind, text })
    setTimeout(() => setToast(null), ms)
  }

  async function handleAssign(providerId, isPracticeManager) {
    const res = await apiFetch('/api/admin-practices', {
      method: 'POST',
      body: JSON.stringify({
        action: 'assign_provider',
        practice_id: practiceId,
        provider_id: providerId,
        is_practice_manager: !!isPracticeManager,
      }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    return res.json()
  }

  async function handleUnassign(providerId) {
    const res = await apiFetch('/api/admin-practices', {
      method: 'POST',
      body: JSON.stringify({
        action: 'unassign_provider',
        practice_id: practiceId,
        provider_id: providerId,
      }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    return res.json()
  }

  const weeklyMax = useMemo(() => {
    if (!data?.weekly?.length) return 1
    return Math.max(1, ...data.weekly.map(w => w.total || 0))
  }, [data])

  const hourMax = useMemo(() => {
    if (!data?.by_hour_of_day?.length) return 1
    return Math.max(1, ...data.by_hour_of_day.map(h => h.count || 0))
  }, [data])

  if (loading && !data) {
    return (
      <Shell title="Practice detail">
        <div style={{ color:GREY, padding:'2rem', textAlign:'center' }}>Loading practice…</div>
      </Shell>
    )
  }

  if (error && !data) {
    return (
      <Shell title="Practice detail">
        <BackLink navigate={navigate} />
        <div style={{ background:'#FEE2E2', border:'1px solid #FCA5A5', color:RED, padding:'.75rem 1rem', borderRadius:8, marginTop:'1rem', fontSize:'.875rem' }}>
          {error}
        </div>
      </Shell>
    )
  }

  if (!data) return null

  const { practice, weekly, response_time_seconds, by_status_last_30d, by_hour_of_day, providers } = data

  // Split the providers list into the two operational roles.
  //
  // - Practice administrators: non-clinical staff at the customer practice.
  //   They see redacted activity for their practice only.
  // - Practice GPs: the customer's own doctors handling acute triage + GP
  //   telehealth through the Tere platform.
  //
  // Tere Health Acute Care workforce (is_provider + no rural_practice_id)
  // never appears here — those are managed in Admin → Providers.
  const practiceAdmins = providers.filter(p => p.is_practice_manager === true)
  const practiceGPs    = providers.filter(p => p.is_practice_manager === false && p.is_provider === true)

  return (
    <Shell title={`Practice · ${practice.name}`}>
      {toast && (
        <div style={{ position:'fixed', top:16, right:16, zIndex:9999, background: toast.kind === 'ok' ? '#D1FAE5' : '#FEE2E2', color: toast.kind === 'ok' ? GREEN : RED, padding:'.5rem 1rem', borderRadius:8, fontSize:'.875rem', fontWeight:600 }}>
          {toast.text}
        </div>
      )}

      <BackLink navigate={navigate} />

      {/* Header */}
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', gap:'1rem', flexWrap:'wrap', marginBottom:'.75rem' }}>
        <div>
          <h1 style={{ color:TEAL, margin:0, fontSize:'1.6rem' }}>
            {practice.name}{' '}
            <span style={{ background: practice.active ? '#D1FAE5' : '#F1F5F9', color: practice.active ? GREEN : GREY, padding:'2px 8px', borderRadius:999, fontSize:'.6875rem', fontWeight:700, verticalAlign:'middle', marginLeft:'.5rem' }}>
              {practice.active ? 'Active' : 'Inactive'}
            </span>
          </h1>
          <div style={{ fontSize:'.8125rem', color:GREY, marginTop:'.25rem' }}>
            Slug <code style={{ fontFamily:'ui-monospace, Menlo, monospace' }}>{practice.slug}</code>
            {practice.pho_name && <> · PHO <strong style={{ color:NAVY, fontWeight:600 }}>{practice.pho_name}</strong></>}
            {practice.telnyx_voice_did && <> · DID <code style={{ fontFamily:'ui-monospace, Menlo, monospace' }}>{practice.telnyx_voice_did}</code></>}
          </div>
        </div>
        <div style={{ display:'flex', gap:'.5rem', alignItems:'center', flexWrap:'wrap' }}>
          <button onClick={() => navigate(`/clinician/admin/practices?edit=${practice.id}`)}
            style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
            Edit practice
          </button>
          {practice.slug && (
            <a href={`/practice/${practice.slug}/send-patient`} target="_blank" rel="noreferrer"
              style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem', textDecoration:'none' }}>
              View public intake slug ↗
            </a>
          )}
          <button onClick={load} disabled={loading}
            style={{ background: loading ? '#CBD5E1' : 'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: loading ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Activity — 12-week bars */}
      <Section title="Activity (last 12 weeks)" subtitle="Total consults per week. Amber portion is consults that fell through to the Tere pool after the practice overflow timeout elapsed.">
        <div style={{ display:'flex', alignItems:'flex-end', gap:'.5rem', padding:'1rem 0', borderTop:'1px solid #E2E8F0', minHeight:180 }}>
          {weekly.map(w => {
            const totalPct = Math.round((w.total / weeklyMax) * 100) || 0
            const overflowPct = w.total > 0 ? Math.round((w.overflowed / w.total) * totalPct) : 0
            return (
              <div key={w.week_start} style={{ flex:1, display:'flex', flexDirection:'column', alignItems:'center', gap:'.25rem', minWidth:24 }}>
                <div style={{ fontSize:'.6875rem', color:GREY, fontWeight:600 }}>{w.total || ''}</div>
                <div style={{ width:'100%', height:120, background:'#F1F5F9', borderRadius:4, display:'flex', flexDirection:'column', justifyContent:'flex-end', overflow:'hidden' }}>
                  <div style={{ background:AMBER, height:`${overflowPct}%`, width:'100%' }} title={`${w.overflowed} overflowed`} />
                  <div style={{ background:TEAL, height:`${Math.max(0, totalPct - overflowPct)}%`, width:'100%' }} title={`${w.total - w.overflowed} handled at practice`} />
                </div>
                <div style={{ fontSize:'.625rem', color:GREY, whiteSpace:'nowrap' }}>{shortDate(w.week_start)}</div>
              </div>
            )
          })}
        </div>
        <LegendRow items={[
          { color: TEAL, label: 'Handled at practice' },
          { color: AMBER, label: 'Overflowed to Tere pool' },
        ]} />
      </Section>

      {/* Response time */}
      <Section title="Response time" subtitle="Seconds from patient submit to first provider pickup. Completed consults in the last 30 days only.">
        <div style={{ display:'flex', gap:'1.5rem', flexWrap:'wrap', padding:'.75rem 0' }}>
          <Stat label="P50 (median)"  value={formatSeconds(response_time_seconds.p50)} />
          <Stat label="P90"           value={formatSeconds(response_time_seconds.p90)} />
          <Stat label="P95"           value={formatSeconds(response_time_seconds.p95)} />
          <Stat label="Samples"       value={String(response_time_seconds.samples)} subtle />
        </div>
      </Section>

      {/* 30d status breakdown */}
      <Section title="Status breakdown (last 30d)">
        <div style={{ display:'flex', gap:'1rem', flexWrap:'wrap', padding:'.5rem 0' }}>
          {Object.entries(by_status_last_30d).map(([status, count]) => (
            <div key={status} style={{ background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, padding:'.5rem .75rem', minWidth:110 }}>
              <div style={{ fontSize:'.6875rem', color:GREY, textTransform:'uppercase', fontWeight:600, letterSpacing:'.02em' }}>{status.replace('_', ' ')}</div>
              <div style={{ fontSize:'1.25rem', color:NAVY, fontWeight:700 }}>{count}</div>
            </div>
          ))}
        </div>
      </Section>

      {/* 24h distribution */}
      <Section title="Consults by hour of day (last 30d)" subtitle="Helps identify when the practice overflows the soonest — the hours that need more cover.">
        <div style={{ display:'flex', alignItems:'flex-end', gap:2, padding:'1rem 0', minHeight:120 }}>
          {by_hour_of_day.map(h => {
            const pct = Math.round((h.count / hourMax) * 100)
            return (
              <div key={h.hour} style={{ flex:1, display:'flex', flexDirection:'column', alignItems:'center', gap:'.25rem' }}>
                <div style={{ width:'100%', height:80, display:'flex', alignItems:'flex-end' }}>
                  <div style={{ width:'100%', height:`${pct}%`, background: h.count > 0 ? TEAL : '#E2E8F0', borderRadius:2 }} title={`${h.hour}:00 — ${h.count}`} />
                </div>
                <div style={{ fontSize:'.6rem', color:GREY, fontWeight: h.hour % 3 === 0 ? 600 : 400 }}>
                  {h.hour % 3 === 0 ? String(h.hour).padStart(2, '0') : ''}
                </div>
              </div>
            )
          })}
        </div>
      </Section>

      {/* Section A — Practice administrators */}
      <Section title="Practice administrators" subtitle="Practice administrators can see activity for this practice — patient names and DOBs are redacted.">
        <div style={{ overflowX:'auto' }}>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
            <thead>
              <tr style={{ background:'#F8FAFC', color:TEAL, textAlign:'left' }}>
                <th style={th}>Name</th>
                <th style={th}>Email</th>
                <th style={th}>Last seen</th>
                <th style={{ ...th, width:90 }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {practiceAdmins.length === 0 && (
                <tr><td colSpan={4} style={{ padding:'1rem', textAlign:'center', color:GREY }}>
                  No practice administrators yet.
                </td></tr>
              )}
              {practiceAdmins.map(p => (
                <tr key={p.id} style={{ borderTop:'1px solid #E2E8F0' }}>
                  <td style={td}><strong>{p.name}</strong></td>
                  <td style={{ ...td, color:GREY }}>{p.email || '—'}</td>
                  <td style={{ ...td, color:GREY }}>{relativeTime(p.last_seen_at)}</td>
                  <td style={td}>
                    <button onClick={async () => {
                      if (!confirm(`Remove ${p.name} from ${practice.name}?`)) return
                      try {
                        await handleUnassign(p.id)
                        showToast('ok', 'Practice admin removed.')
                        load()
                      } catch (e) {
                        showToast('err', e.message, 4000)
                      }
                    }}
                      style={{ background:'white', color:RED, border:'1px solid #FCA5A5', padding:'.25rem .5rem', borderRadius:6, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.75rem' }}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
              <tr>
                <td colSpan={4} style={{ padding:'.75rem', borderTop:'1px solid #E2E8F0', textAlign:'right' }}>
                  <button onClick={() => setInviteAdminOpen(true)}
                    style={{ background:TEAL, color:'white', border:'none', padding:'.4rem .9rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
                    + Invite practice admin
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </Section>

      {/* Section B — Practice GPs */}
      <Section title="Practice GPs" subtitle="Practice GPs handle their own practice's acute triage and telehealth visits through the Tere platform.">
        <div style={{ overflowX:'auto' }}>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
            <thead>
              <tr style={{ background:'#F8FAFC', color:TEAL, textAlign:'left' }}>
                <th style={th}>Name</th>
                <th style={th}>Email</th>
                <th style={th}>Last seen</th>
                <th style={{ ...th, width:90 }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {practiceGPs.length === 0 && (
                <tr><td colSpan={4} style={{ padding:'1rem', textAlign:'center', color:GREY }}>
                  No practice GPs yet.
                </td></tr>
              )}
              {practiceGPs.map(p => (
                <tr key={p.id} style={{ borderTop:'1px solid #E2E8F0' }}>
                  <td style={td}><strong>{p.name}</strong></td>
                  <td style={{ ...td, color:GREY }}>{p.email || '—'}</td>
                  <td style={{ ...td, color:GREY }}>{relativeTime(p.last_seen_at)}</td>
                  <td style={td}>
                    <button onClick={async () => {
                      if (!confirm(`Remove ${p.name} from ${practice.name}?`)) return
                      try {
                        await handleUnassign(p.id)
                        showToast('ok', 'Practice GP removed.')
                        load()
                      } catch (e) {
                        showToast('err', e.message, 4000)
                      }
                    }}
                      style={{ background:'white', color:RED, border:'1px solid #FCA5A5', padding:'.25rem .5rem', borderRadius:6, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.75rem' }}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
              <tr>
                <td colSpan={4} style={{ padding:'.75rem', borderTop:'1px solid #E2E8F0', textAlign:'right' }}>
                  <button onClick={() => setInviteProviderOpen(true)}
                    style={{ background:TEAL, color:'white', border:'none', padding:'.4rem .9rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
                    + Invite practice GP
                  </button>
                </td>
              </tr>
              <tr>
                <td colSpan={4} style={{ padding:'.5rem .75rem', borderTop:'1px solid #E2E8F0', fontSize:'.75rem', color:GREY }}>
                  <button onClick={() => setAdvancedOpen(o => !o)}
                    style={{ background:'none', border:'none', color:TEAL, padding:0, cursor:'pointer', fontFamily:FF, fontSize:'.75rem', fontWeight:600 }}>
                    {advancedOpen ? '▾ Advanced' : '▸ Advanced'}
                  </button>
                  {advancedOpen && (
                    <div style={{ marginTop:'.5rem', display:'flex', alignItems:'center', gap:'.75rem', flexWrap:'wrap' }}>
                      <span>Assign an existing Tere GP to backstop this practice</span>
                      <button onClick={() => { setAssignOpen(true); loadUnassigned() }}
                        style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.35rem .75rem', borderRadius:6, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.75rem' }}>
                        + Assign provider
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </Section>

      {assignOpen && (
        <AssignModal
          practiceName={practice.name}
          providers={unassignedProviders}
          onClose={() => setAssignOpen(false)}
          onAssign={async (providerId) => {
            try {
              await handleAssign(providerId, false)
              showToast('ok', 'Provider assigned.')
              setAssignOpen(false)
              load()
            } catch (e) {
              showToast('err', e.message, 4000)
            }
          }}
        />
      )}

      {inviteAdminOpen && (
        <InvitePracticeStaffModal
          practiceId={practice.id}
          practiceName={practice.name}
          role="practice_admin"
          onClose={() => setInviteAdminOpen(false)}
          onInvited={(email) => {
            setInviteAdminOpen(false)
            showToast('ok', `Invite sent to ${email}`, 3500)
            load()
          }}
        />
      )}

      {inviteProviderOpen && (
        <InvitePracticeStaffModal
          practiceId={practice.id}
          practiceName={practice.name}
          role="practice_provider"
          onClose={() => setInviteProviderOpen(false)}
          onInvited={(email) => {
            setInviteProviderOpen(false)
            showToast('ok', `Invite sent to ${email}`, 3500)
            load()
          }}
        />
      )}
    </Shell>
  )
}

function BackLink({ navigate }) {
  return (
    <button onClick={() => navigate('/clinician/admin/practices')}
      style={{ background:'none', border:'none', color:TEAL, padding:0, cursor:'pointer', fontFamily:FF, fontSize:'.875rem', fontWeight:600, marginBottom:'1rem' }}>
      ← Back to Practices
    </button>
  )
}

function Section({ title, subtitle, children }) {
  return (
    <div style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:10, padding:'1rem 1.25rem', marginBottom:'1rem' }}>
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'baseline', gap:'1rem', flexWrap:'wrap' }}>
        <h2 style={{ margin:0, fontSize:'.9375rem', color:TEAL, fontWeight:700 }}>{title}</h2>
      </div>
      {subtitle && <div style={{ fontSize:'.75rem', color:GREY, marginTop:'.25rem' }}>{subtitle}</div>}
      {children}
    </div>
  )
}

function Stat({ label, value, subtle }) {
  return (
    <div style={{ minWidth:120 }}>
      <div style={{ fontSize:'.6875rem', color:GREY, textTransform:'uppercase', fontWeight:600, letterSpacing:'.02em' }}>{label}</div>
      <div style={{ fontSize: subtle ? '1.125rem' : '1.5rem', color: subtle ? GREY : NAVY, fontWeight:700, lineHeight:1.1 }}>{value}</div>
    </div>
  )
}

function LegendRow({ items }) {
  return (
    <div style={{ display:'flex', gap:'1rem', fontSize:'.75rem', color:GREY, paddingTop:'.5rem' }}>
      {items.map((it, i) => (
        <div key={i} style={{ display:'flex', alignItems:'center', gap:'.4rem' }}>
          <span style={{ display:'inline-block', width:12, height:12, background:it.color, borderRadius:3 }} />
          {it.label}
        </div>
      ))}
    </div>
  )
}

function AssignModal({ practiceName, providers, onClose, onAssign }) {
  const [selected, setSelected] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  async function submit() {
    if (!selected) return
    setSaving(true)
    try {
      await onAssign(selected)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div onClick={onClose}
      style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.4)', zIndex:9000, display:'flex', alignItems:'flex-start', justifyContent:'center', padding:'3rem 1rem', overflowY:'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background:'white', borderRadius:12, boxShadow:'0 24px 48px rgba(0,0,0,.2)', width:'100%', maxWidth:460, padding:'1.25rem 1.5rem', fontFamily:FF, color:NAVY }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'.75rem' }}>
          <h2 style={{ margin:0, fontSize:'1.125rem', color:TEAL }}>Assign Tere GP to {practiceName}</h2>
          <button onClick={onClose} aria-label="Close"
            style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:GREY, lineHeight:1 }}>
            ×
          </button>
        </div>
        <div style={{ color:GREY, fontSize:'.75rem', marginBottom:'.75rem' }}>
          Backstops this practice with an existing Tere Health Acute Care GP. Only providers with no existing practice attachment are listed. Re-assignment: remove them from their current practice first.
        </div>

        <div style={{ marginBottom:'.75rem' }}>
          <label style={{ display:'block', fontSize:'.75rem', fontWeight:600, color:GREY, textTransform:'uppercase', marginBottom:'.25rem', letterSpacing:'.02em' }}>
            Provider
          </label>
          <select value={selected} onChange={e => setSelected(e.target.value)}
            style={{ width:'100%', padding:'.5rem .625rem', fontSize:'.875rem', border:'1px solid #CBD5E1', borderRadius:6, fontFamily:FF, boxSizing:'border-box', color:NAVY, background:'white' }}>
            <option value="">Select provider…</option>
            {providers.map(p => {
              const label = [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || p.id
              return (
                <option key={p.id} value={p.id}>
                  {label}{p.email ? ` — ${p.email}` : ''}
                </option>
              )
            })}
          </select>
          {providers.length === 0 && (
            <div style={{ fontSize:'.75rem', color:GREY, marginTop:'.4rem' }}>
              No unassigned providers. (Seeing stale data? Close and reopen this modal.)
            </div>
          )}
        </div>

        <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end' }}>
          <button type="button" onClick={onClose}
            style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
            Cancel
          </button>
          <button type="button" onClick={submit} disabled={saving || !selected}
            style={{ background: (saving || !selected) ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: saving ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
            {saving ? 'Assigning…' : 'Assign'}
          </button>
        </div>
      </div>
    </div>
  )
}

// InvitePracticeStaffModal
// -----------------------------------------------------------------------------
// Creates a NEW customer-side staff row at this practice — either a non-clinical
// practice administrator (`role='practice_admin'`) or a practice GP
// (`role='practice_provider'`). Posts to the shared admin-practices endpoint;
// the server handles welcome-email + audit-log + row creation.
//
// Success contract: server returns 201 `{ ok, provider, initial_pin, note }`.
// We surface `initial_pin` in a prominent copy box as a one-shot fallback in
// case the welcome email bounces, then call `onInvited(email)` on Done.
function InvitePracticeStaffModal({ practiceId, practiceName, role, onClose, onInvited }) {
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName]   = useState('')
  const [email, setEmail]         = useState('')
  const [saving, setSaving]       = useState(false)
  const [err, setErr]             = useState(null)
  const [result, setResult]       = useState(null)   // { email, initial_pin, note }
  const [copied, setCopied]       = useState(false)

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  const roleLabel = role === 'practice_admin' ? 'practice admin' : 'practice GP'
  const canSubmit = firstName.trim() && lastName.trim() && email.trim() && !saving

  async function submit(e) {
    e?.preventDefault?.()
    if (!canSubmit) return
    setSaving(true); setErr(null)
    try {
      const res = await apiFetch('/api/admin-practices', {
        method: 'POST',
        body: JSON.stringify({
          action: 'invite_practice_staff',
          practice_id: practiceId,
          first_name: firstName.trim(),
          last_name:  lastName.trim(),
          email:      email.trim(),
          role,
        }),
      })
      if (res.status === 201 || res.ok) {
        const body = await res.json().catch(() => ({}))
        setResult({ email: email.trim(), initial_pin: body.initial_pin, note: body.note })
        return
      }
      if (res.status === 409) {
        setErr('An account with this email already exists.')
        return
      }
      if (res.status === 403) {
        setErr("You don't have permission to invite staff to this practice.")
        return
      }
      const body = await res.json().catch(() => ({}))
      setErr(body.error || `HTTP ${res.status}`)
    } catch (e2) {
      setErr(e2.message || 'Network error')
    } finally {
      setSaving(false)
    }
  }

  async function copyPin() {
    if (!result?.initial_pin) return
    try {
      await navigator.clipboard.writeText(result.initial_pin)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {}
  }

  return (
    <div onClick={result ? undefined : onClose}
      style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.4)', zIndex:9000, display:'flex', alignItems:'flex-start', justifyContent:'center', padding:'3rem 1rem', overflowY:'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background:'white', borderRadius:12, boxShadow:'0 24px 48px rgba(0,0,0,.2)', width:'100%', maxWidth:460, padding:'1.25rem 1.5rem', fontFamily:FF, color:NAVY }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'.75rem' }}>
          <h2 style={{ margin:0, fontSize:'1.125rem', color:TEAL }}>
            Invite {roleLabel} to {practiceName}
          </h2>
          {!result && (
            <button onClick={onClose} aria-label="Close"
              style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:GREY, lineHeight:1 }}>
              ×
            </button>
          )}
        </div>

        {!result ? (
          <form onSubmit={submit}>
            <div style={{ color:GREY, fontSize:'.75rem', marginBottom:'.75rem' }}>
              We'll email them a welcome link. They'll be prompted to reset their password on first login.
            </div>

            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.5rem', marginBottom:'.5rem' }}>
              <label style={{ display:'block' }}>
                <div style={{ fontSize:'.75rem', fontWeight:600, color:GREY, textTransform:'uppercase', marginBottom:'.25rem', letterSpacing:'.02em' }}>First name</div>
                <input value={firstName} onChange={e => setFirstName(e.target.value)} required
                  style={{ width:'100%', padding:'.5rem .625rem', fontSize:'.875rem', border:'1px solid #CBD5E1', borderRadius:6, fontFamily:FF, boxSizing:'border-box', color:NAVY }} />
              </label>
              <label style={{ display:'block' }}>
                <div style={{ fontSize:'.75rem', fontWeight:600, color:GREY, textTransform:'uppercase', marginBottom:'.25rem', letterSpacing:'.02em' }}>Last name</div>
                <input value={lastName} onChange={e => setLastName(e.target.value)} required
                  style={{ width:'100%', padding:'.5rem .625rem', fontSize:'.875rem', border:'1px solid #CBD5E1', borderRadius:6, fontFamily:FF, boxSizing:'border-box', color:NAVY }} />
              </label>
            </div>

            <label style={{ display:'block', marginBottom:'.75rem' }}>
              <div style={{ fontSize:'.75rem', fontWeight:600, color:GREY, textTransform:'uppercase', marginBottom:'.25rem', letterSpacing:'.02em' }}>Email</div>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)} required
                style={{ width:'100%', padding:'.5rem .625rem', fontSize:'.875rem', border:'1px solid #CBD5E1', borderRadius:6, fontFamily:FF, boxSizing:'border-box', color:NAVY }} />
            </label>

            {err && (
              <div style={{ background:'#FEE2E2', color:RED, border:'1px solid #FCA5A5', padding:'.5rem .75rem', borderRadius:6, fontSize:'.8125rem', marginBottom:'.75rem' }}>
                {err}
              </div>
            )}

            <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end' }}>
              <button type="button" onClick={onClose}
                style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
                Cancel
              </button>
              <button type="submit" disabled={!canSubmit}
                style={{ background: canSubmit ? TEAL : '#CBD5E1', color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: saving ? 'wait' : (canSubmit ? 'pointer' : 'default'), fontFamily:FF, fontSize:'.8125rem' }}>
                {saving ? 'Sending…' : 'Send invite'}
              </button>
            </div>
          </form>
        ) : (
          <div>
            <div style={{ background:'#F0FDF4', border:'1px solid #86EFAC', borderRadius:8, padding:'.75rem .875rem', marginBottom:'.75rem' }}>
              <div style={{ color:GREEN, fontWeight:700, fontSize:'.875rem', marginBottom:'.25rem' }}>
                ✓ Invite sent to {result.email}
              </div>
              <div style={{ color:GREEN, fontSize:'.75rem', lineHeight:1.4 }}>
                We've also emailed them. They'll be prompted to reset on first login.
              </div>
            </div>

            {result.initial_pin && (
              <div style={{ background:'#FEFCE8', border:'1px solid #FDE68A', borderRadius:8, padding:'.75rem .875rem', marginBottom:'1rem' }}>
                <div style={{ fontSize:'.6875rem', color:GREY, textTransform:'uppercase', letterSpacing:'.02em', fontWeight:700, marginBottom:'.4rem' }}>
                  Initial password (one-shot backup)
                </div>
                <div style={{ display:'flex', gap:'.5rem', alignItems:'center', flexWrap:'wrap' }}>
                  <code style={{ background:'white', padding:'.4rem .625rem', borderRadius:6, fontSize:'1rem', fontWeight:700, letterSpacing:'.15em', color:NAVY, fontFamily:'ui-monospace, Menlo, monospace' }}>
                    {result.initial_pin}
                  </code>
                  <button type="button" onClick={copyPin}
                    style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.35rem .65rem', borderRadius:6, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.75rem' }}>
                    {copied ? '✓ Copied' : 'Copy'}
                  </button>
                </div>
                <div style={{ fontSize:'.6875rem', color:GREY, marginTop:'.4rem' }}>
                  Share securely only if the welcome email bounces. This password won't be shown again.
                </div>
              </div>
            )}

            <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end' }}>
              <button type="button" onClick={() => onInvited(result.email)}
                style={{ background:TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

const th = { padding:'.5rem .75rem', fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.02em' }
const td = { padding:'.5rem .75rem', verticalAlign:'middle' }
