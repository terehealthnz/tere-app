// Admin → Partner Networks → Detail. Single pho_contracts drill-down.
// Backend: /api/partner-networks?action=detail&network_id=<uuid>.
// Siblings: AdminPartnerNetworks.jsx (fleet list) + the mutation actions
// invite_coordinator / remove_coordinator on the same endpoint.
//
// Sections: header (name + status + billing model + notes), 30d rollup
// (4 stat cards), practices table (click-through to existing
// AdminPracticeDetail), coordinators table (invite + remove modal).
//
// Shell mirrors AdminPracticeDetail.jsx.

import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'

const NAVY  = '#0D2B45'
const TEAL  = '#0B6E76'
const RED   = '#992E2E'
const GREEN = '#065F46'
const GREY  = '#64748B'
const FF    = 'Plus Jakarta Sans, sans-serif'

function billingModelLabel(model) {
  if (!model) return '—'
  const map = {
    per_consult:            'Per consult',
    practice_platform_saas: 'Practice Platform SaaS',
    hybrid:                 'Hybrid',
    capitation:             'Capitation',
  }
  return map[model] || model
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
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })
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
    { label: '← Partner Networks', onClick: () => go('/clinician/admin/partner-networks') },
    { label: '← Admin panel',      onClick: () => go('/admin') },
    { label: '← Queue',            onClick: () => go('/provider') },
    { label: '← Dashboard',        onClick: () => go('/clinician/dashboard') },
    { label: 'Sign out',           onClick: signOut, danger: true },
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

export default function AdminPartnerNetworkDetail() {
  const navigate = useNavigate()
  const { id: networkId } = useParams()

  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [toast, setToast] = useState(null)
  const [inviteOpen, setInviteOpen] = useState(false)

  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate(`/clinician?redirect=/clinician/admin/partner-networks/${networkId}`)
    }
  }, [navigate, networkId])

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const res = await apiFetch(`/api/partner-networks?action=detail&network_id=${encodeURIComponent(networkId)}`)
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
  }, [networkId])

  useEffect(() => { load() }, [load])

  function showToast(kind, text, ms = 2500) {
    setToast({ kind, text })
    setTimeout(() => setToast(null), ms)
  }

  async function handleRemoveCoordinator(providerId) {
    const res = await apiFetch('/api/partner-networks', {
      method: 'POST',
      body: JSON.stringify({ action: 'remove_coordinator', provider_id: providerId }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    return res.json()
  }

  if (loading && !data) {
    return (
      <Shell title="Network detail">
        <div style={{ color:GREY, padding:'2rem', textAlign:'center' }}>Loading network…</div>
      </Shell>
    )
  }

  if (error && !data) {
    return (
      <Shell title="Network detail">
        <BackLink navigate={navigate} />
        <div style={{ background:'#FEE2E2', border:'1px solid #FCA5A5', color:RED, padding:'.75rem 1rem', borderRadius:8, marginTop:'1rem', fontSize:'.875rem' }}>
          {error}
        </div>
      </Shell>
    )
  }

  if (!data) return null

  const { network, practices, coordinators, rollup_30d } = data

  return (
    <Shell title={`Network · ${network.name}`}>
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
            {network.name}{' '}
            <span style={{ background: network.active ? '#D1FAE5' : '#F1F5F9', color: network.active ? GREEN : GREY, padding:'2px 8px', borderRadius:999, fontSize:'.6875rem', fontWeight:700, verticalAlign:'middle', marginLeft:'.5rem' }}>
              {network.active ? 'Active' : 'Inactive'}
            </span>
          </h1>
          <div style={{ fontSize:'.8125rem', color:GREY, marginTop:'.25rem' }}>
            Slug <code style={{ fontFamily:'ui-monospace, Menlo, monospace' }}>{network.slug}</code>
            {' · '}Billing <strong style={{ color:NAVY, fontWeight:600 }}>{billingModelLabel(network.billing_model)}</strong>
            {network.created_at && <> · Created {shortDate(network.created_at)}</>}
          </div>
          {network.notes && (
            <div style={{ marginTop:'.5rem', color:NAVY, background:'#F8FAFC', border:'1px solid #E2E8F0', padding:'.5rem .75rem', borderRadius:6, fontSize:'.8125rem', maxWidth:720, whiteSpace:'pre-wrap' }}>
              {network.notes}
            </div>
          )}
        </div>
        <div style={{ display:'flex', gap:'.5rem', alignItems:'center', flexWrap:'wrap' }}>
          <button onClick={load} disabled={loading}
            style={{ background: loading ? '#CBD5E1' : 'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: loading ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* 30d rollup */}
      <Section title="Activity (last 30 days)">
        <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(160px, 1fr))', gap:'.75rem', padding:'.5rem 0' }}>
          <StatCard label="Total consults"      value={rollup_30d.total_consults} />
          <StatCard label="Completed"           value={rollup_30d.completed} tone="good" />
          <StatCard label="Overflowed to Tere"  value={rollup_30d.overflowed_to_tere} tone="warn" />
          <StatCard label="Abandoned"           value={rollup_30d.abandoned} tone="bad" />
        </div>
      </Section>

      {/* Practices */}
      <Section title="Practices" subtitle="Practices attached to this network. Click any row to drill into its full detail page.">
        <div style={{ overflowX:'auto' }}>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
            <thead>
              <tr style={{ background:'#F8FAFC', color:TEAL, textAlign:'left' }}>
                <th style={th}>Name</th>
                <th style={th}>Slug</th>
                <th style={th}>Status</th>
                <th style={th}>Consults (30d)</th>
                <th style={th}>Last consult</th>
              </tr>
            </thead>
            <tbody>
              {practices.length === 0 && (
                <tr><td colSpan={5} style={{ padding:'1rem', textAlign:'center', color:GREY }}>
                  No practices attached to this network yet.
                </td></tr>
              )}
              {practices.map(p => (
                <tr key={p.id} onClick={() => navigate(`/clinician/admin/practices/${p.id}`)}
                  style={{ borderTop:'1px solid #E2E8F0', cursor:'pointer', background: p.active ? 'white' : '#FAFAFA' }}
                  onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
                  onMouseLeave={e => e.currentTarget.style.background = p.active ? 'white' : '#FAFAFA'}>
                  <td style={td}><strong>{p.name}</strong></td>
                  <td style={{ ...td, fontFamily:'ui-monospace, Menlo, monospace', color:GREY, fontSize:'.75rem' }}>{p.slug}</td>
                  <td style={td}>
                    <span style={{ background: p.active ? '#D1FAE5' : '#F1F5F9', color: p.active ? GREEN : GREY, padding:'2px 8px', borderRadius:999, fontSize:'.6875rem', fontWeight:600 }}>
                      {p.active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td style={td}>{p.consults_last_30d}</td>
                  <td style={{ ...td, color:GREY }}>{p.last_consult_at ? relativeTime(p.last_consult_at) : '—'}</td>
                </tr>
              ))}
              <tr>
                <td colSpan={5} style={{ padding:'.75rem', borderTop:'1px solid #E2E8F0', textAlign:'right' }}>
                  {/* Add practice stays on AdminPractices where the Create
                      Practice modal already lives; pho_contract_id pre-fill
                      is a query hint the existing modal can consume. */}
                  <button onClick={() => navigate(`/clinician/admin/practices?create=1&pho_contract_id=${encodeURIComponent(network.id)}`)}
                    style={{ background:TEAL, color:'white', border:'none', padding:'.4rem .9rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
                    + Add practice
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </Section>

      {/* Network coordinators */}
      <Section title="Network coordinators" subtitle="Coordinators see activity across every practice in this network. Non-clinical role — no admin, supervisor, or Tere-pool queue access.">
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
              {coordinators.length === 0 && (
                <tr><td colSpan={4} style={{ padding:'1rem', textAlign:'center', color:GREY }}>
                  No network coordinators yet.
                </td></tr>
              )}
              {coordinators.map(c => (
                <tr key={c.id} style={{ borderTop:'1px solid #E2E8F0' }}>
                  <td style={td}><strong>{[c.first_name, c.last_name].filter(Boolean).join(' ') || '(unnamed)'}</strong></td>
                  <td style={{ ...td, color:GREY }}>{c.email || '—'}</td>
                  <td style={{ ...td, color:GREY }}>{relativeTime(c.last_seen_at)}</td>
                  <td style={td}>
                    <button onClick={async () => {
                      const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || c.email
                      if (!confirm(`Remove ${name} as coordinator for ${network.name}?`)) return
                      try {
                        await handleRemoveCoordinator(c.id)
                        showToast('ok', 'Coordinator removed.')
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
                  <button onClick={() => setInviteOpen(true)}
                    style={{ background:TEAL, color:'white', border:'none', padding:'.4rem .9rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
                    + Invite network coordinator
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </Section>

      {inviteOpen && (
        <InviteCoordinatorModal
          networkId={network.id}
          networkName={network.name}
          onClose={() => setInviteOpen(false)}
          onInvited={(email) => {
            setInviteOpen(false)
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
    <button onClick={() => navigate('/clinician/admin/partner-networks')}
      style={{ background:'none', border:'none', color:TEAL, padding:0, cursor:'pointer', fontFamily:FF, fontSize:'.875rem', fontWeight:600, marginBottom:'1rem' }}>
      ← Back to Partner Networks
    </button>
  )
}

function Section({ title, subtitle, children }) {
  return (
    <div style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:10, padding:'1rem 1.25rem', marginBottom:'1rem' }}>
      <h2 style={{ margin:0, fontSize:'.9375rem', color:TEAL, fontWeight:700 }}>{title}</h2>
      {subtitle && <div style={{ fontSize:'.75rem', color:GREY, marginTop:'.25rem' }}>{subtitle}</div>}
      {children}
    </div>
  )
}

function StatCard({ label, value, tone }) {
  const toneColor = tone === 'good' ? GREEN
    : tone === 'warn' ? '#B45309'
    : tone === 'bad'  ? RED
    : NAVY
  return (
    <div style={{ background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, padding:'.5rem .75rem' }}>
      <div style={{ fontSize:'.6875rem', color:GREY, textTransform:'uppercase', fontWeight:600, letterSpacing:'.02em' }}>{label}</div>
      <div style={{ fontSize:'1.5rem', color:toneColor, fontWeight:700, lineHeight:1.1 }}>{value}</div>
    </div>
  )
}

// UX lifted from InvitePracticeStaffModal in AdminPracticeDetail.jsx: first/
// last/email inputs, POST to /api/partner-networks with action=invite_coordinator,
// then on 201 show the one-shot initial_pin with copy-to-clipboard so the
// admin can back-channel it if the welcome email bounces.
function InviteCoordinatorModal({ networkId, networkName, onClose, onInvited }) {
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName]   = useState('')
  const [email, setEmail]         = useState('')
  const [saving, setSaving]       = useState(false)
  const [err, setErr]             = useState(null)
  const [result, setResult]       = useState(null)  // { email, initial_pin, note }
  const [copied, setCopied]       = useState(false)

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  const canSubmit = firstName.trim() && lastName.trim() && email.trim() && !saving

  async function submit(e) {
    e?.preventDefault?.()
    if (!canSubmit) return
    setSaving(true); setErr(null)
    try {
      const res = await apiFetch('/api/partner-networks', {
        method: 'POST',
        body: JSON.stringify({
          action: 'invite_coordinator',
          network_id: networkId,
          first_name: firstName.trim(),
          last_name: lastName.trim(),
          email: email.trim(),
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
        setErr("You don't have permission to invite coordinators.")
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
            Invite coordinator to {networkName}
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
