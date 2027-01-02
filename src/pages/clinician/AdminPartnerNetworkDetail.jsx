// Admin → Partner Networks → Detail. Single pho_contracts drill-down.
// Backend: /api/partner-networks?action=detail&network_id=<uuid>.
// Siblings: AdminPartnerNetworks.jsx (fleet list) + the mutation actions
// invite_coordinator / remove_coordinator on the same endpoint.
//
// Epic-style layout:
//   - Sticky top storyboard banner: network name + status + billing model
//     + 30d rollup chips
//   - Left nav rail with section anchors: Overview / Practices /
//     Coordinators / Billing model
//   - Dense, small-caps sections with coloured left borders, monospace
//     identifiers, alternating-hover tables, and inline alert banners
//     for anomalies (overflow + abandoned spikes).

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'

const NAVY   = '#0D2B45'
const TEAL   = '#0B6E76'
const RED    = '#992E2E'
const AMBER  = '#B45309'
const GREEN  = '#065F46'
const GREY   = '#64748B'
const BORDER = '#E2E8F0'
const SOFT   = '#F8FAFC'
const MONO   = 'ui-monospace, SFMono-Regular, Menlo, monospace'
const FF     = 'Plus Jakarta Sans, sans-serif'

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

function nzd(cents) {
  if (cents == null) return '—'
  return new Intl.NumberFormat('en-NZ', { style: 'currency', currency: 'NZD' }).format(Number(cents) / 100)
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
    { label: 'Partner Networks', onClick: () => go('/clinician/admin/partner-networks') },
    { label: 'Admin panel',      onClick: () => go('/admin') },
    { label: 'Queue',            onClick: () => go('/provider') },
    { label: 'Dashboard',        onClick: () => go('/clinician/dashboard') },
    { label: 'Sign out',         onClick: signOut, danger: true },
  ]

  return (
    <div ref={menuRef} style={{ position: 'relative' }}>
      <button onClick={() => setOpen(o => !o)} aria-label="Open navigation menu" aria-expanded={open}
        style={{ background: 'rgba(255,255,255,.1)', border: 'none', color: 'rgba(255,255,255,.9)', padding: '.4rem .8rem', borderRadius: 4, cursor: 'pointer', fontSize: '.8125rem', display: 'flex', alignItems: 'center', gap: '.4rem', fontWeight: 500, fontFamily: FF }}>
        <span aria-hidden="true" style={{ fontSize: '.9rem', lineHeight: 1 }}>☰</span>
        <span>Menu</span>
      </button>
      {open && (
        <div style={{ position: 'absolute', top: 'calc(100% + 6px)', right: 0, minWidth: 200, background: 'white', borderRadius: 4, boxShadow: '0 8px 24px rgba(0,0,0,.18)', border: `1px solid ${BORDER}`, overflow: 'hidden', zIndex: 1000 }}>
          {items.map((it, i) => (
            <button key={i} onClick={it.onClick}
              style={{ width: '100%', textAlign: 'left', background: 'none', border: 'none', padding: '.5rem .875rem', cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem', color: it.danger ? '#B91C1C' : NAVY, fontWeight: 500, borderTop: i === 0 ? 'none' : `1px solid ${SOFT}` }}
              onMouseEnter={e => e.currentTarget.style.background = SOFT}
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
    <div style={{ minHeight: '100dvh', background: '#F0F2F5', fontFamily: FF, color: NAVY }}>
      <nav style={{ background: NAVY, padding: '.75rem 1.25rem', paddingTop: 'calc(.75rem + env(safe-area-inset-top, 0px))', display: 'flex', alignItems: 'center', justifyContent: 'space-between', position: 'sticky', top: 0, zIndex: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <span onClick={() => navigate('/admin')} style={{ fontFamily: 'Cormorant Garamond, serif', fontStyle: 'italic', color: '#D4EEF0', fontSize: '1.2rem', cursor: 'pointer', userSelect: 'none' }} role="link" aria-label="Tere Health, back to admin">Tere</span>
          <span style={{ color: 'rgba(255,255,255,.4)', fontSize: '.75rem', letterSpacing: '.05em', textTransform: 'uppercase' }}>Admin · {title}</span>
        </div>
        <SubPageNavMenu navigate={navigate} />
      </nav>
      <div style={{ maxWidth: 1280, margin: '0 auto', padding: '.75rem 1rem 3rem' }}>
        {children}
      </div>
    </div>
  )
}

// Epic-style left nav rail with click-to-jump anchors.
function SectionRail({ sections, active, onJump }) {
  return (
    <nav aria-label="Network sections"
      style={{
        position: 'sticky', top: 56, alignSelf: 'flex-start',
        width: 172, minWidth: 172, flexShrink: 0,
        padding: '.75rem .25rem .75rem 0',
      }}>
      <div style={{ fontSize: '.625rem', color: '#9CA3AF', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', padding: '0 .5rem .5rem' }}>
        Network
      </div>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
        {sections.map(s => {
          const on = active === s.id
          return (
            <li key={s.id}>
              <button type="button" onClick={() => onJump(s.id)}
                style={{
                  width: '100%', textAlign: 'left',
                  background: on ? 'white' : 'transparent',
                  border: 'none',
                  borderLeft: `3px solid ${on ? NAVY : 'transparent'}`,
                  padding: '.4rem .625rem',
                  fontFamily: FF, fontSize: '.8125rem',
                  fontWeight: on ? 700 : 500,
                  color: on ? NAVY : '#475569',
                  cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6,
                }}>
                <span>{s.label}</span>
                {typeof s.count === 'number' && s.count > 0 && (
                  <span style={{ background: on ? NAVY : '#E2E8F0', color: on ? 'white' : '#6B7280', fontSize: '.625rem', padding: '1px 6px', borderRadius: 99, fontWeight: 700 }}>
                    {s.count}
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

function StoryboardField({ label, value, mono, tone }) {
  const colorMap = { good: GREEN, warn: AMBER, bad: RED }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: '0 1 auto' }}>
      <div style={{ fontSize: '.625rem', color: '#9CA3AF', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', lineHeight: 1 }}>{label}</div>
      <div style={{ fontSize: '.875rem', color: tone ? colorMap[tone] : NAVY, fontWeight: 700, marginTop: 3, fontFamily: mono ? MONO : FF, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 240 }}>
        {value}
      </div>
    </div>
  )
}

function Section({ id, title, right, subtitle, accent = NAVY, children }) {
  return (
    <section id={id}
      style={{
        background: 'white',
        border: `1px solid ${BORDER}`,
        borderLeft: `3px solid ${accent}`,
        borderRadius: 4,
        padding: '.75rem 1rem',
        marginBottom: '.625rem',
        scrollMarginTop: 72,
      }}>
      <header style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '.5rem', marginBottom: '.5rem' }}>
        <div>
          <h2 style={{ fontSize: '.6875rem', fontWeight: 800, color: accent, margin: 0, letterSpacing: '.08em', textTransform: 'uppercase' }}>
            {title}
          </h2>
          {subtitle && <div style={{ fontSize: '.6875rem', color: GREY, marginTop: 2 }}>{subtitle}</div>}
        </div>
        {right}
      </header>
      {children}
    </section>
  )
}

function AlertBanner({ tone = 'info', icon, title, children }) {
  const conf = {
    info: { bg: '#EFF6FF', fg: '#1D4ED8', border: '#1D4ED8' },
    good: { bg: '#F0FDF4', fg: GREEN,     border: '#059669' },
    warn: { bg: '#FFFBEB', fg: AMBER,     border: '#D97706' },
    bad:  { bg: '#FEF2F2', fg: '#991B1B', border: '#DC2626' },
  }[tone]
  return (
    <div style={{
      background: conf.bg, border: `1px solid ${conf.border}33`,
      borderLeft: `3px solid ${conf.border}`, borderRadius: 4,
      padding: '.5rem .75rem', marginBottom: '.5rem',
      display: 'flex', alignItems: 'center', gap: '.5rem',
    }}>
      <div style={{ color: conf.border, fontFamily: MONO, fontWeight: 700, fontSize: '.75rem', lineHeight: 1 }}>
        {icon || '•'}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        {title && (
          <div style={{ fontSize: '.625rem', fontWeight: 800, color: conf.fg, textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: 1 }}>
            {title}
          </div>
        )}
        <div style={{ fontSize: '.75rem', color: conf.fg, fontWeight: 600, lineHeight: 1.35 }}>{children}</div>
      </div>
    </div>
  )
}

function StatusPill({ active, labelOn = 'Active', labelOff = 'Inactive' }) {
  return (
    <span style={{
      background: active ? '#D1FAE5' : '#F1F5F9',
      color: active ? GREEN : GREY,
      padding: '1px 7px', borderRadius: 2,
      fontSize: '.625rem', fontWeight: 800,
      textTransform: 'uppercase', letterSpacing: '.05em',
      fontFamily: FF,
    }}>
      {active ? labelOn : labelOff}
    </span>
  )
}

const SECTIONS = [
  { id: 'overview',     label: 'Overview' },
  { id: 'practices',    label: 'Practices' },
  { id: 'coordinators', label: 'Coordinators' },
  { id: 'billing',      label: 'Billing model' },
]

export default function AdminPartnerNetworkDetail() {
  const navigate = useNavigate()
  const { id: networkId } = useParams()

  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [toast, setToast] = useState(null)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [activating, setActivating] = useState(false)

  async function toggleActive() {
    if (!network) return
    const next = !network.active
    if (!confirm(`${next ? 'Activate' : 'Deactivate'} ${network.name}?\n\n${next ? 'Monthly invoicing + practice queue-scoping will begin firing for this network.' : 'Monthly invoicing + queue-scoping will pause. Existing consults untouched.'}`)) return
    setActivating(true)
    try {
      const res = await apiFetch('/api/partner-networks', {
        method: 'POST',
        body: JSON.stringify({ action: 'update', network_id: network.id, patch: { active: next } }),
      })
      if (!res.ok) {
        const b = await res.json().catch(() => ({}))
        throw new Error(b.error || `HTTP ${res.status}`)
      }
      await load()
    } catch (e) {
      alert(`Failed: ${e.message}`)
    } finally {
      setActivating(false)
    }
  }
  const [active, setActive] = useState('overview')
  const [loadedAt, setLoadedAt] = useState(null)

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
      setLoadedAt(new Date())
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

  function jumpTo(id) {
    setActive(id)
    const el = document.getElementById(id)
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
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

  const network      = data?.network || {}
  const practices    = data?.practices || []
  const coordinators = data?.coordinators || []
  const rollup30     = data?.rollup_30d || {}

  const total      = Number.isFinite(rollup30.total_consults)      ? rollup30.total_consults      : null
  const completed  = Number.isFinite(rollup30.completed)           ? rollup30.completed           : null
  const overflowed = Number.isFinite(rollup30.overflowed_to_tere)  ? rollup30.overflowed_to_tere  : null
  const abandoned  = Number.isFinite(rollup30.abandoned)           ? rollup30.abandoned           : null

  const overflowPct  = (total && overflowed != null) ? (overflowed / total) * 100 : null
  const abandonedPct = (total && abandoned  != null) ? (abandoned  / total) * 100 : null

  const anomalies = useMemo(() => {
    const list = []
    if (overflowed != null && overflowed >= 5) {
      list.push({ tone: 'warn', icon: '!', title: 'Overflow',  body: `${overflowed} consults overflowed to the Tere pool${overflowPct != null ? ` (${overflowPct.toFixed(0)}% of total)` : ''} — review practice capacity across the network.` })
    }
    if (abandoned != null && abandoned >= 3) {
      list.push({ tone: 'bad',  icon: 'x', title: 'Abandoned', body: `${abandoned} consults abandoned${abandonedPct != null ? ` (${abandonedPct.toFixed(0)}%)` : ''} — patients dropped off before being seen.` })
    }
    return list
  }, [overflowed, abandoned, overflowPct, abandonedPct])

  if (loading && !data) {
    return (
      <Shell title="Network detail">
        <div style={{ color: GREY, padding: '2rem', textAlign: 'center' }}>Loading network…</div>
      </Shell>
    )
  }

  if (error && !data) {
    return (
      <Shell title="Network detail">
        <BackLink navigate={navigate} />
        <AlertBanner tone="bad" icon="x" title="Error">{error}</AlertBanner>
      </Shell>
    )
  }

  if (!data) return null

  return (
    <Shell title={`Network · ${network.name || '—'}`}>
      {toast && (
        <div style={{ position: 'fixed', top: 16, right: 16, zIndex: 9999, background: toast.kind === 'ok' ? '#D1FAE5' : '#FEE2E2', color: toast.kind === 'ok' ? GREEN : RED, padding: '.5rem 1rem', borderRadius: 6, fontSize: '.8125rem', fontWeight: 700 }}>
          {toast.text}
        </div>
      )}

      <BackLink navigate={navigate} />

      {/* Storyboard banner */}
      <div style={{
        position: 'sticky', top: 56, zIndex: 5,
        background: 'white', border: `1px solid ${BORDER}`, borderLeft: `4px solid ${NAVY}`,
        borderRadius: 4, padding: '.625rem .875rem', marginBottom: '.625rem',
        display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap',
        boxShadow: '0 1px 2px rgba(13,43,69,.04)',
      }}>
        <div style={{ flex: '0 1 auto', minWidth: 200, maxWidth: 360 }}>
          <div style={{ fontSize: '1rem', fontWeight: 800, color: NAVY, lineHeight: 1.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {(network.name || '—').toUpperCase()}
          </div>
          <div style={{ fontSize: '.6875rem', color: GREY, marginTop: 2, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <StatusPill active={!!network.active} />
            {network.slug && <span style={{ fontFamily: MONO, color: GREY }}>{network.slug}</span>}
            {network.created_at && <span style={{ fontFamily: MONO, color: GREY }}>· since {shortDate(network.created_at)}</span>}
          </div>
        </div>

        <div style={{ width: 1, height: 36, background: BORDER }} />

        <StoryboardField label="Billing"   value={billingModelLabel(network.billing_model)} />
        <StoryboardField label="Practices" value={practices.length} />
        <StoryboardField label="Coords"    value={coordinators.length} />

        <div style={{ width: 1, height: 36, background: BORDER }} />

        <StoryboardField label="Total 30d"  value={total ?? '—'} />
        <StoryboardField label="Completed"  value={completed ?? '—'} tone="good" />
        <StoryboardField label="Overflow"   value={overflowed != null ? `${overflowed}${overflowPct != null ? ` (${overflowPct.toFixed(0)}%)` : ''}` : '—'} tone={overflowed >= 5 ? 'warn' : undefined} />
        <StoryboardField label="Abandoned"  value={abandoned ?? '—'}  tone={abandoned  >= 3 ? 'bad' : undefined} />

        <div style={{ flex: 1 }} />
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
          <div style={{ fontSize: '.625rem', color: '#9CA3AF', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em' }}>Last updated</div>
          <div style={{ fontSize: '.75rem', color: NAVY, fontFamily: MONO }}>
            {loadedAt ? loadedAt.toLocaleTimeString('en-NZ', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Pacific/Auckland' }) : '—'}
          </div>
          <button onClick={load} disabled={loading}
            style={{ background: 'none', border: 'none', color: TEAL, fontSize: '.6875rem', fontWeight: 700, cursor: loading ? 'wait' : 'pointer', fontFamily: FF, padding: 0, marginTop: 1 }}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
            <button onClick={toggleActive} disabled={activating}
              style={{ background: network.active ? 'white' : TEAL, color: network.active ? TEAL : 'white', border: `1px solid ${TEAL}`, padding: '.3rem .75rem', borderRadius: 6, fontSize: '.75rem', fontWeight: 700, cursor: activating ? 'wait' : 'pointer', fontFamily: FF }}>
              {activating ? '…' : (network.active ? 'Deactivate' : 'Activate')}
            </button>
            <button onClick={() => setEditOpen(true)}
              style={{ background: 'white', color: NAVY, border: '1px solid #CBD5E1', padding: '.3rem .75rem', borderRadius: 6, fontSize: '.75rem', fontWeight: 700, cursor: 'pointer', fontFamily: FF }}>
              Edit details
            </button>
          </div>
        </div>
      </div>

      {network.notes && (
        <AlertBanner tone="info" icon="i" title="Network note">{network.notes}</AlertBanner>
      )}

      <div style={{ display: 'flex', gap: '.75rem', alignItems: 'flex-start' }}>
        <SectionRail
          sections={SECTIONS.map(s => s.id === 'practices' ? { ...s, count: practices.length } : s.id === 'coordinators' ? { ...s, count: coordinators.length } : s)}
          active={active}
          onJump={jumpTo}
        />

        <div style={{ flex: 1, minWidth: 0 }}>

          {/* OVERVIEW */}
          <Section id="overview" title="Overview">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 0, border: `1px solid ${BORDER}`, borderRadius: 4, overflow: 'hidden' }}>
              <OverviewStat label="Total consults"  value={total ?? '—'}      sub="last 30 days" />
              <OverviewStat label="Completed"       value={completed ?? '—'}  sub={total ? `${Math.round(((completed || 0) / total) * 100)}% of total` : null} tone="good" />
              <OverviewStat label="Overflowed"      value={overflowed ?? '—'} sub={overflowPct != null ? `${overflowPct.toFixed(1)}%` : null} tone={overflowed >= 5 ? 'warn' : undefined} />
              <OverviewStat label="Abandoned"       value={abandoned ?? '—'}  sub={abandonedPct != null ? `${abandonedPct.toFixed(1)}%` : null} tone={abandoned  >= 3 ? 'bad' : undefined} />
            </div>

            {anomalies.length > 0 && (
              <div style={{ marginTop: '.5rem' }}>
                {anomalies.map((a, i) => (
                  <AlertBanner key={i} tone={a.tone} icon={a.icon} title={a.title}>{a.body}</AlertBanner>
                ))}
              </div>
            )}
          </Section>

          {/* PRACTICES */}
          <Section
            id="practices"
            title={`Practices · ${practices.length}`}
            subtitle="Click any row to drill into the practice detail page."
            right={
              <button onClick={() => navigate(`/clinician/admin/practices?create=1&pho_contract_id=${encodeURIComponent(network.id)}`)}
                style={{ background: TEAL, color: 'white', border: 'none', padding: '.25rem .625rem', borderRadius: 3, fontWeight: 700, cursor: 'pointer', fontFamily: FF, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.03em' }}>
                + Add practice
              </button>
            }>
            {practices.length === 0 ? (
              <div style={{ padding: '.75rem 0', fontSize: '.8125rem', color: GREY, fontStyle: 'italic' }}>
                No practices attached to this network yet.
              </div>
            ) : (
              <DenseTable
                columns={[
                  { key: 'name',   label: 'Name' },
                  { key: 'slug',   label: 'Slug',         width: '10rem', mono: true },
                  { key: 'status', label: 'Status',       width: '6rem' },
                  { key: 'c30',    label: 'Consults 30d', width: '7rem' },
                  { key: 'last',   label: 'Last consult', width: '9rem' },
                ]}
                rows={practices.map(p => ({
                  key: p.id,
                  onClick: () => navigate(`/clinician/admin/practices/${p.id}`),
                  faded: !p.active,
                  cells: {
                    name:   <span style={{ fontWeight: 700, color: NAVY }}>{p.name}</span>,
                    slug:   <span style={{ fontFamily: MONO, color: GREY, fontSize: '.6875rem' }}>{p.slug}</span>,
                    status: <StatusPill active={!!p.active} />,
                    c30:    <span style={{ fontFamily: MONO, color: NAVY, fontWeight: 700 }}>{p.consults_last_30d ?? 0}</span>,
                    last:   <span style={{ fontFamily: MONO, color: GREY, fontSize: '.6875rem' }}>{p.last_consult_at ? relativeTime(p.last_consult_at) : '—'}</span>,
                  },
                }))}
              />
            )}
          </Section>

          {/* COORDINATORS */}
          <Section
            id="coordinators"
            title={`Coordinators · ${coordinators.length}`}
            subtitle="Network coordinators see activity across every practice in this network. Non-clinical role — no admin, supervisor, or Tere-pool queue access."
            right={
              <button onClick={() => setInviteOpen(true)}
                style={{ background: TEAL, color: 'white', border: 'none', padding: '.25rem .625rem', borderRadius: 3, fontWeight: 700, cursor: 'pointer', fontFamily: FF, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.03em' }}>
                + Invite coordinator
              </button>
            }>
            {coordinators.length === 0 ? (
              <div style={{ padding: '.75rem 0', fontSize: '.8125rem', color: GREY, fontStyle: 'italic' }}>
                No network coordinators yet.
              </div>
            ) : (
              <DenseTable
                columns={[
                  { key: 'name',     label: 'Name' },
                  { key: 'email',    label: 'Email' },
                  { key: 'lastSeen', label: 'Last seen', width: '8rem' },
                  { key: 'actions',  label: '',          width: '5rem' },
                ]}
                rows={coordinators.map(c => ({
                  key: c.id,
                  cells: {
                    name:     <span style={{ fontWeight: 700, color: NAVY }}>{[c.first_name, c.last_name].filter(Boolean).join(' ') || '(unnamed)'}</span>,
                    email:    <span style={{ fontFamily: MONO, color: GREY, fontSize: '.6875rem' }}>{c.email || '—'}</span>,
                    lastSeen: <span style={{ fontFamily: MONO, color: GREY, fontSize: '.6875rem' }}>{relativeTime(c.last_seen_at)}</span>,
                    actions:  (
                      <button onClick={async (e) => {
                        e.stopPropagation()
                        const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || c.email
                        if (!confirm(`Remove ${name} as coordinator for ${network.name}?`)) return
                        try {
                          await handleRemoveCoordinator(c.id)
                          showToast('ok', 'Coordinator removed.')
                          load()
                        } catch (e2) {
                          showToast('err', e2.message, 4000)
                        }
                      }}
                        style={{ background: 'white', color: RED, border: `1px solid #FCA5A5`, padding: '1px 6px', borderRadius: 2, fontWeight: 700, cursor: 'pointer', fontFamily: FF, fontSize: '.625rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>
                        Remove
                      </button>
                    ),
                  },
                }))}
              />
            )}
          </Section>

          {/* BILLING MODEL */}
          <Section id="billing" title="Billing model" accent={TEAL}
            subtitle="The commercial shape of this network's contract with Tere. Used by the monthly invoicing cron."
            right={
              <button onClick={() => setEditOpen(true)}
                style={{ background: TEAL, color: 'white', border: 'none', padding: '.3rem .75rem', borderRadius: 6, fontSize: '.75rem', fontWeight: 700, cursor: 'pointer', fontFamily: FF }}>
                Edit billing model
              </button>
            }>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 0, border: `1px solid ${BORDER}`, borderRadius: 4, overflow: 'hidden' }}>
              <OverviewStat label="Model" value={billingModelLabel(network.billing_model)} />
              <OverviewStat label="Platform fee" value={nzd(network.platform_fee_cents)} sub="per month" />
              <OverviewStat label="Included consults" value={network.included_consults_per_month ?? '—'} sub="per month" />
              <OverviewStat label="Overage" value={nzd(network.overage_cents_per_consult)} sub="per consult over cap" />
            </div>
            <div style={{ fontSize: '.6875rem', color: GREY, marginTop: '.5rem', lineHeight: 1.4 }}>
              Changes here update the contract row used by the monthly invoicing cron. Audited.
            </div>
          </Section>

        </div>
      </div>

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

      {editOpen && (
        <EditNetworkModal
          network={network}
          onClose={() => setEditOpen(false)}
          onSaved={() => {
            setEditOpen(false)
            showToast('ok', 'Network updated.', 3000)
            load()
          }}
        />
      )}
    </Shell>
  )
}

function EditNetworkModal({ network, onClose, onSaved }) {
  const [form, setForm] = useState({
    name: network.name || '',
    active: !!network.active,
    notes: network.notes || '',
    invoicing_email: network.invoicing_email || '',
    billing_model: network.billing_model || 'practice_platform_saas',
    platform_fee_cents: network.platform_fee_cents ?? '',
    included_consults_per_month: network.included_consults_per_month ?? '',
    overage_cents_per_consult: network.overage_cents_per_consult ?? '',
    per_consult_fee: network.per_consult_fee ?? '',
    capitation_enabled: !!network.capitation_enabled,
  })
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState(null)

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  async function submit(e) {
    e?.preventDefault?.()
    setSaving(true); setErr(null)
    try {
      const patch = { ...form }
      const res = await apiFetch('/api/partner-networks', {
        method: 'POST',
        body: JSON.stringify({ action: 'update', network_id: network.id, patch }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`)
      onSaved()
    } catch (e2) {
      setErr(e2.message)
    } finally {
      setSaving(false)
    }
  }

  const inputStyle = { width: '100%', padding: '.4rem .5rem', fontSize: '.8125rem', border: '1px solid #CBD5E1', borderRadius: 6, fontFamily: FF, boxSizing: 'border-box', color: NAVY, background: 'white' }
  const labelStyle = { display: 'block', fontSize: '.6875rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.02em', marginBottom: '.2rem' }

  return (
    <div onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.5)', zIndex: 9000, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '3rem 1rem', overflowY: 'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: 'white', borderRadius: 12, width: '100%', maxWidth: 580, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY, boxShadow: '0 24px 48px rgba(0,0,0,.2)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '.75rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.125rem', color: TEAL }}>Edit network — {network.name}</h2>
          <button onClick={onClose} style={{ background: 'none', border: 'none', fontSize: '1.25rem', cursor: 'pointer', color: '#6B7280', lineHeight: 1 }}>×</button>
        </div>
        <form onSubmit={submit}>
          <div style={{ marginBottom: '.75rem' }}>
            <div style={labelStyle}>Name</div>
            <input value={form.name} onChange={e => set('name', e.target.value)} style={inputStyle} required />
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: '.5rem', marginBottom: '.75rem', fontSize: '.8125rem' }}>
            <input type="checkbox" checked={form.active} onChange={e => set('active', e.target.checked)} />
            <strong>Active</strong>
            <span style={{ color: '#6B7280', fontSize: '.75rem' }}>
              — monthly invoicing + practice queue-scoping fire when ON
            </span>
          </label>
          <div style={{ marginBottom: '.75rem' }}>
            <div style={labelStyle}>Notes</div>
            <textarea value={form.notes} onChange={e => set('notes', e.target.value)} rows={3} style={{ ...inputStyle, resize: 'vertical', fontFamily: FF }} />
          </div>
          <div style={{ marginBottom: '.75rem' }}>
            <div style={labelStyle}>Invoicing email</div>
            <input type="email" value={form.invoicing_email} onChange={e => set('invoicing_email', e.target.value)} style={inputStyle} placeholder="accounts@example.com" />
          </div>

          <div style={{ marginTop: '1rem', marginBottom: '.5rem', fontSize: '.75rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.05em' }}>
            Billing model
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.75rem' }}>
            <div>
              <div style={labelStyle}>Model</div>
              <select value={form.billing_model} onChange={e => set('billing_model', e.target.value)} style={inputStyle}>
                <option value="practice_platform_saas">Practice Platform SaaS</option>
                <option value="per_consult">Per-consult</option>
                <option value="capitation">Capitation</option>
                <option value="custom">Custom</option>
              </select>
            </div>
            <div>
              <div style={labelStyle}>Platform fee (cents/mo)</div>
              <input type="number" min="0" value={form.platform_fee_cents} onChange={e => set('platform_fee_cents', e.target.value)} style={inputStyle} placeholder="100000 = $1,000" />
            </div>
            <div>
              <div style={labelStyle}>Included consults / month</div>
              <input type="number" min="0" value={form.included_consults_per_month} onChange={e => set('included_consults_per_month', e.target.value)} style={inputStyle} placeholder="600" />
            </div>
            <div>
              <div style={labelStyle}>Overage (cents / consult)</div>
              <input type="number" min="0" value={form.overage_cents_per_consult} onChange={e => set('overage_cents_per_consult', e.target.value)} style={inputStyle} placeholder="250 = $2.50" />
            </div>
            <div>
              <div style={labelStyle}>Per-consult fee (NZD, optional)</div>
              <input type="number" min="0" step="0.01" value={form.per_consult_fee} onChange={e => set('per_consult_fee', e.target.value)} style={inputStyle} placeholder="only used for per_consult model" />
            </div>
            <label style={{ display: 'flex', alignItems: 'flex-end', gap: '.5rem', fontSize: '.8125rem', paddingBottom: '.4rem' }}>
              <input type="checkbox" checked={form.capitation_enabled} onChange={e => set('capitation_enabled', e.target.checked)} />
              Capitation enabled
            </label>
          </div>

          {err && <div style={{ background: '#FEE2E2', border: '1px solid #FCA5A5', color: '#991B1B', padding: '.5rem .75rem', borderRadius: 6, marginTop: '.75rem', fontSize: '.8125rem' }}>{err}</div>}

          <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end', marginTop: '1rem' }}>
            <button type="button" onClick={onClose} style={{ background: 'white', color: NAVY, border: '1px solid #CBD5E1', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>Cancel</button>
            <button type="submit" disabled={saving} style={{ background: saving ? '#CBD5E1' : TEAL, color: 'white', border: 'none', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 700, cursor: saving ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
              {saving ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

function BackLink({ navigate }) {
  return (
    <button onClick={() => navigate('/clinician/admin/partner-networks')}
      style={{ background: 'none', border: 'none', color: TEAL, padding: 0, cursor: 'pointer', fontFamily: FF, fontSize: '.75rem', fontWeight: 700, marginBottom: '.5rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>
      ← Partner Networks
    </button>
  )
}

function OverviewStat({ label, value, sub, tone, mono }) {
  const toneColor = tone === 'good' ? GREEN : tone === 'warn' ? AMBER : tone === 'bad' ? RED : NAVY
  return (
    <div style={{ padding: '.5rem .75rem', borderRight: `1px solid ${BORDER}`, borderBottom: `1px solid ${BORDER}`, background: 'white' }}>
      <div style={{ fontSize: '.625rem', color: GREY, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em' }}>{label}</div>
      <div style={{ fontSize: '1.05rem', color: toneColor, fontWeight: 800, lineHeight: 1.1, marginTop: 2, fontFamily: mono ? MONO : FF }}>{value}</div>
      {sub && <div style={{ fontSize: '.625rem', color: GREY, marginTop: 1 }}>{sub}</div>}
    </div>
  )
}

function DenseTable({ columns, rows }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.75rem', fontFamily: FF }}>
        <thead>
          <tr style={{ background: SOFT }}>
            {columns.map(c => (
              <th key={c.key}
                style={{
                  textAlign: 'left',
                  padding: '.375rem .5rem',
                  color: GREY,
                  fontWeight: 700,
                  fontSize: '.625rem',
                  letterSpacing: '.06em',
                  textTransform: 'uppercase',
                  borderBottom: `1px solid ${BORDER}`,
                  width: c.width || 'auto',
                }}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.key}
              onClick={r.onClick}
              style={{
                borderBottom: `1px solid ${BORDER}`,
                cursor: r.onClick ? 'pointer' : 'default',
                opacity: r.faded ? .6 : 1,
              }}
              onMouseEnter={e => e.currentTarget.style.background = SOFT}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
              {columns.map(c => (
                <td key={c.key} style={{ padding: '.375rem .5rem', color: NAVY, verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                  {r.cells[c.key]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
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
      style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.4)', zIndex: 9000, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '3rem 1rem', overflowY: 'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: 'white', borderRadius: 12, boxShadow: '0 24px 48px rgba(0,0,0,.2)', width: '100%', maxWidth: 460, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '.75rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.125rem', color: TEAL }}>
            Invite coordinator to {networkName}
          </h2>
          {!result && (
            <button onClick={onClose} aria-label="Close"
              style={{ background: 'none', border: 'none', fontSize: '1.25rem', cursor: 'pointer', color: GREY, lineHeight: 1 }}>
              ×
            </button>
          )}
        </div>

        {!result ? (
          <form onSubmit={submit}>
            <div style={{ color: GREY, fontSize: '.75rem', marginBottom: '.75rem' }}>
              We'll email them a welcome link. They'll be prompted to reset their password on first login.
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.5rem', marginBottom: '.5rem' }}>
              <label style={{ display: 'block' }}>
                <div style={{ fontSize: '.75rem', fontWeight: 600, color: GREY, textTransform: 'uppercase', marginBottom: '.25rem', letterSpacing: '.02em' }}>First name</div>
                <input value={firstName} onChange={e => setFirstName(e.target.value)} required
                  style={{ width: '100%', padding: '.5rem .625rem', fontSize: '.875rem', border: '1px solid #CBD5E1', borderRadius: 6, fontFamily: FF, boxSizing: 'border-box', color: NAVY }} />
              </label>
              <label style={{ display: 'block' }}>
                <div style={{ fontSize: '.75rem', fontWeight: 600, color: GREY, textTransform: 'uppercase', marginBottom: '.25rem', letterSpacing: '.02em' }}>Last name</div>
                <input value={lastName} onChange={e => setLastName(e.target.value)} required
                  style={{ width: '100%', padding: '.5rem .625rem', fontSize: '.875rem', border: '1px solid #CBD5E1', borderRadius: 6, fontFamily: FF, boxSizing: 'border-box', color: NAVY }} />
              </label>
            </div>

            <label style={{ display: 'block', marginBottom: '.75rem' }}>
              <div style={{ fontSize: '.75rem', fontWeight: 600, color: GREY, textTransform: 'uppercase', marginBottom: '.25rem', letterSpacing: '.02em' }}>Email</div>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)} required
                style={{ width: '100%', padding: '.5rem .625rem', fontSize: '.875rem', border: '1px solid #CBD5E1', borderRadius: 6, fontFamily: FF, boxSizing: 'border-box', color: NAVY }} />
            </label>

            {err && (
              <div style={{ background: '#FEE2E2', color: RED, border: '1px solid #FCA5A5', padding: '.5rem .75rem', borderRadius: 6, fontSize: '.8125rem', marginBottom: '.75rem' }}>
                {err}
              </div>
            )}

            <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end' }}>
              <button type="button" onClick={onClose}
                style={{ background: 'white', color: NAVY, border: '1px solid #CBD5E1', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
                Cancel
              </button>
              <button type="submit" disabled={!canSubmit}
                style={{ background: canSubmit ? TEAL : '#CBD5E1', color: 'white', border: 'none', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: saving ? 'wait' : (canSubmit ? 'pointer' : 'default'), fontFamily: FF, fontSize: '.8125rem' }}>
                {saving ? 'Sending…' : 'Send invite'}
              </button>
            </div>
          </form>
        ) : (
          <div>
            <div style={{ background: '#F0FDF4', border: '1px solid #86EFAC', borderRadius: 8, padding: '.75rem .875rem', marginBottom: '.75rem' }}>
              <div style={{ color: GREEN, fontWeight: 700, fontSize: '.875rem', marginBottom: '.25rem' }}>
                Invite sent to {result.email}
              </div>
              <div style={{ color: GREEN, fontSize: '.75rem', lineHeight: 1.4 }}>
                We've also emailed them. They'll be prompted to reset on first login.
              </div>
            </div>

            {result.initial_pin && (
              <div style={{ background: '#FEFCE8', border: '1px solid #FDE68A', borderRadius: 8, padding: '.75rem .875rem', marginBottom: '1rem' }}>
                <div style={{ fontSize: '.6875rem', color: GREY, textTransform: 'uppercase', letterSpacing: '.02em', fontWeight: 700, marginBottom: '.4rem' }}>
                  Initial password (one-shot backup)
                </div>
                <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                  <code style={{ background: 'white', padding: '.4rem .625rem', borderRadius: 6, fontSize: '1rem', fontWeight: 700, letterSpacing: '.15em', color: NAVY, fontFamily: MONO }}>
                    {result.initial_pin}
                  </code>
                  <button type="button" onClick={copyPin}
                    style={{ background: 'white', color: NAVY, border: '1px solid #CBD5E1', padding: '.35rem .65rem', borderRadius: 6, fontWeight: 600, cursor: 'pointer', fontFamily: FF, fontSize: '.75rem' }}>
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <div style={{ fontSize: '.6875rem', color: GREY, marginTop: '.4rem' }}>
                  Share securely only if the welcome email bounces. This password won't be shown again.
                </div>
              </div>
            )}

            <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => onInvited(result.email)}
                style={{ background: TEAL, color: 'white', border: 'none', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
