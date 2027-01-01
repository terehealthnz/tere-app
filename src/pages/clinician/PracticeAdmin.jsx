// Practice-manager scoped dashboard.
//
// Route: /practice-admin  (wired in src/App.jsx).
// Audience: a SouthLink practice coordinator (e.g. Omaka Medical Centre's
// manager) who needs to see THEIR practice's Tere utilisation without
// waiting for a Tere admin to pull the numbers for them — and without
// seeing other practices, patient names, or DOBs.
//
// Backend: /api/practice-admin — gated by
//   auth.provider.is_practice_manager === true
//   auth.provider.rural_practice_id != null
// with per-action audit-log rows. See api/_practice-admin.js for the
// PHI-redaction contract: initials + age only, no names / DOB / NHI /
// phone / email / chief_complaint / notes.
//
// Epic-style layout:
//   - Sticky top storyboard banner: practice name + status + 30d KPI row
//   - Left nav rail with section anchors (scrollspy-free, click-to-jump)
//   - Dense stacked sections: Overview / Activity / Recent consults /
//     Team / Billing. Each section uses Epic-density rules (small caps
//     headers, coloured left borders, monospace IDs, compact tables).

import React, { useState, useEffect, useMemo, useRef } from 'react'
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

function nzd(cents) {
  if (cents == null) return '—'
  const dollars = Number(cents) / 100
  return new Intl.NumberFormat('en-NZ', { style: 'currency', currency: 'NZD' }).format(dollars)
}

function fmtDate(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Pacific/Auckland' })
  } catch { return '—' }
}

function fmtQueuedAt(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString('en-NZ', {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      hour12: true, timeZone: 'Pacific/Auckland',
    })
  } catch { return '—' }
}

function fmtMinutes(mins) {
  if (mins == null || !Number.isFinite(mins)) return '—'
  const totalSec = Math.round(mins * 60)
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${m}m ${String(s).padStart(2, '0')}s`
}

function fmtLastSeen(iso) {
  if (!iso) return 'never'
  const now = Date.now()
  const then = new Date(iso).getTime()
  if (!Number.isFinite(then)) return '—'
  const diff = Math.max(0, now - then)
  const min  = Math.floor(diff / 60_000)
  if (min < 1)   return 'just now'
  if (min < 60)  return `${min} min ago`
  const hr = Math.floor(min / 60)
  if (hr < 24)   return `${hr} hr ago`
  const day = Math.floor(hr / 24)
  if (day < 14)  return `${day} day${day === 1 ? '' : 's'} ago`
  return fmtDate(iso)
}

function statusPillStyle(status) {
  const map = {
    completed:   { bg: '#D1FAE5', color: GREEN },
    abandoned:   { bg: '#FEE2E2', color: RED   },
    in_progress: { bg: '#DBEAFE', color: '#1D4ED8' },
    waiting:     { bg: '#FEF3C7', color: AMBER },
    draft:       { bg: '#F1F5F9', color: GREY  },
    cancelled:   { bg: '#F1F5F9', color: GREY  },
    paid:        { bg: '#D1FAE5', color: GREEN },
    sent:        { bg: '#DBEAFE', color: '#1D4ED8' },
    overdue:     { bg: '#FEE2E2', color: RED   },
  }
  return map[status] || { bg: '#F1F5F9', color: GREY }
}

function roleLabel(p) {
  // A provider can have both flags — show the clinically-relevant label
  // first so the manager's team view identifies the acting clinician
  // correctly. A pure-manager (no is_provider) is labelled 'Practice manager'.
  if (p.is_provider && p.is_practice_manager) return 'Provider · Practice manager'
  if (p.is_provider) return 'Provider'
  if (p.is_practice_manager) return 'Practice manager'
  return 'Staff'
}

// Epic-style section navigator. Narrow left rail with section anchors.
// Click-to-jump via scrollIntoView on the target section id. No scrollspy
// (keeps it dead-simple; the rail is short enough that the active state
// is easy to track visually via the user's last click).
function SectionRail({ sections, active, onJump }) {
  return (
    <nav aria-label="Practice sections"
      style={{
        position: 'sticky', top: 0, alignSelf: 'flex-start',
        width: 172, minWidth: 172, flexShrink: 0,
        padding: '.75rem .25rem .75rem 0',
      }}>
      <div style={{ fontSize: '.625rem', color: '#9CA3AF', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', padding: '0 .5rem .5rem' }}>
        Practice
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

// StoryboardField — two-line stacked label/value, tight, mono-option for IDs.
// Mirrors the Epic treatment used on AdminPatients.
function StoryboardField({ label, value, mono, tone }) {
  const colorMap = { good: GREEN, warn: AMBER, bad: RED }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: '0 1 auto' }}>
      <div style={{ fontSize: '.625rem', color: '#9CA3AF', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', lineHeight: 1 }}>{label}</div>
      <div style={{ fontSize: '.875rem', color: tone ? colorMap[tone] : NAVY, fontWeight: 700, marginTop: 3, fontFamily: mono ? MONO : FF, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 220 }}>
        {value}
      </div>
    </div>
  )
}

// Section wrapper. Coloured left border + small-caps header, tight padding.
function Section({ id, title, right, accent = NAVY, children, innerRef }) {
  return (
    <section id={id} ref={innerRef}
      style={{
        background: 'white',
        border: `1px solid ${BORDER}`,
        borderLeft: `3px solid ${accent}`,
        borderRadius: 4,
        padding: '.75rem 1rem',
        marginBottom: '.625rem',
        scrollMarginTop: 80,
      }}>
      <header style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '.5rem', marginBottom: '.5rem' }}>
        <h2 style={{ fontSize: '.6875rem', fontWeight: 800, color: accent, margin: 0, letterSpacing: '.08em', textTransform: 'uppercase' }}>
          {title}
        </h2>
        {right}
      </header>
      {children}
    </section>
  )
}

// Epic-style thin alert banner. Left coloured border, tiny icon mark, no rounded corners beyond 4.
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

// Tiny inline bar for the Activity section — CSS gradient only, no libs.
function MiniBar({ total, completed, overflowed, abandoned }) {
  const max = Math.max(1, total)
  const cPct = Math.round((completed   / max) * 100)
  const oPct = Math.round((overflowed  / max) * 100)
  const aPct = Math.round((abandoned   / max) * 100)
  return (
    <div style={{ display: 'flex', height: 8, borderRadius: 2, overflow: 'hidden', background: '#F1F5F9', border: `1px solid ${BORDER}` }}>
      <div style={{ width: `${cPct}%`, background: '#059669' }}   title={`Completed ${completed}`} />
      <div style={{ width: `${oPct}%`, background: '#D97706' }}   title={`Overflowed ${overflowed}`} />
      <div style={{ width: `${aPct}%`, background: '#DC2626' }}   title={`Abandoned ${abandoned}`} />
    </div>
  )
}

const SECTIONS = [
  { id: 'overview', label: 'Overview' },
  { id: 'activity', label: 'Activity' },
  { id: 'consults', label: 'Recent consults' },
  { id: 'team',     label: 'Team' },
  { id: 'billing',  label: 'Billing' },
]

export default function PracticeAdmin() {
  const navigate = useNavigate()
  const [loading, setLoading]     = useState(true)
  const [gateError, setGateError] = useState(null)   // 403 or missing flags
  const [error, setError]         = useState(null)
  const [summary, setSummary]     = useState(null)
  const [consults, setConsults]   = useState([])
  const [team, setTeam]           = useState([])
  const [inviteRole, setInviteRole] = useState(null) // null | 'practice_admin' | 'practice_provider'
  const [toast, setToast] = useState(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [active, setActive] = useState('overview')
  const [loadedAt, setLoadedAt] = useState(null)

  const handleSignOut = () => { providerLogout(); navigate('/clinician') }

  function showToast(text, ms = 3000) {
    setToast(text)
    setTimeout(() => setToast(null), ms)
  }

  useEffect(() => {
    let cancelled = false
    async function boot() {
      setLoading(true); setError(null); setGateError(null)
      try {
        // All three actions fan out in parallel. Any 403 on any action
        // flips the gate error because the gate is the same across all
        // three endpoints (same is_practice_manager + rural_practice_id
        // check). We don't need a separate /me probe — the first real
        // call tells us if the session fits the role.
        const [sRes, cRes, pRes] = await Promise.all([
          apiFetch('/api/practice-admin?action=summary'),
          apiFetch('/api/practice-admin?action=consults&limit=50'),
          apiFetch('/api/practice-admin?action=providers'),
        ])

        if (sRes.status === 403 || cRes.status === 403 || pRes.status === 403) {
          if (!cancelled) setGateError('Access denied — this view is for practice managers only.')
          return
        }
        if (!sRes.ok || !cRes.ok || !pRes.ok) {
          const bad = [sRes, cRes, pRes].find(r => !r.ok)
          let msg = 'Could not load practice data.'
          try { const body = await bad.json(); if (body?.error) msg = body.error } catch {}
          if (!cancelled) setError(msg)
          return
        }
        const [sJson, cJson, pJson] = await Promise.all([sRes.json(), cRes.json(), pRes.json()])
        if (cancelled) return
        setSummary(sJson)
        setConsults(Array.isArray(cJson?.consults)   ? cJson.consults   : [])
        setTeam(Array.isArray(pJson?.providers)      ? pJson.providers  : [])
        setLoadedAt(new Date())
      } catch (e) {
        if (!cancelled) setError('Connection error. Please try again.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    boot()
    return () => { cancelled = true }
  }, [reloadTick])

  // Click-to-jump helper for SectionRail.
  function jumpTo(id) {
    setActive(id)
    const el = document.getElementById(id)
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  // Gate-denied view: bounce to sign out only. Deliberately not a noisy
  // "you're not authorised, contact admin" page — an admin who also has
  // is_practice_manager=false would see this and think something is broken.
  if (gateError) {
    return (
      <div style={{ minHeight: '100dvh', background: '#F0F2F5', fontFamily: FF, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
        <div style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 10, padding: '1.75rem', maxWidth: 420, width: '100%', textAlign: 'center' }}>
          <div style={{ fontSize: '1.05rem', fontWeight: 700, color: NAVY, marginBottom: '.5rem' }}>Access denied</div>
          <div style={{ fontSize: '.875rem', color: GREY, marginBottom: '1.25rem', lineHeight: 1.5 }}>
            {gateError}
          </div>
          <button onClick={handleSignOut}
            style={{ background: NAVY, color: 'white', border: 'none', borderRadius: 8, padding: '.625rem 1.25rem', fontFamily: FF, fontWeight: 600, fontSize: '.875rem', cursor: 'pointer' }}>
            Sign out
          </button>
        </div>
      </div>
    )
  }

  const practice  = summary?.practice || {}
  const practiceName = practice.name || 'Your practice'
  const l30 = summary?.last_30d || {}
  const inv = summary?.last_invoice || null

  const overflowPct = (l30.total > 0 && Number.isFinite(l30.overflowed))
    ? ((l30.overflowed / l30.total) * 100)
    : null

  const abandonedPct = (l30.total > 0 && Number.isFinite(l30.abandoned))
    ? ((l30.abandoned / l30.total) * 100)
    : null

  // Anomaly detection for Activity banner.
  const anomalies = useMemo(() => {
    const list = []
    if (Number.isFinite(l30.overflowed) && l30.overflowed >= 5) {
      list.push({ tone: 'warn', icon: '!', title: 'Overflow', body: `${l30.overflowed} consults overflowed to the Tere pool in the last 30 days${overflowPct != null ? ` (${overflowPct.toFixed(0)}% of total)` : ''} — consider reviewing capacity or triage coverage.` })
    }
    if (Number.isFinite(l30.abandoned) && l30.abandoned >= 3) {
      list.push({ tone: 'bad', icon: 'x', title: 'Abandoned', body: `${l30.abandoned} consults abandoned${abandonedPct != null ? ` (${abandonedPct.toFixed(0)}%)` : ''} — patients started and dropped off before being seen.` })
    }
    if (Number.isFinite(l30.avg_response_minutes) && l30.avg_response_minutes > 30) {
      list.push({ tone: 'warn', icon: '!', title: 'Response time', body: `Average response ${fmtMinutes(l30.avg_response_minutes)} — above the 30-minute target.` })
    }
    return list
  }, [l30.overflowed, l30.abandoned, l30.avg_response_minutes, overflowPct, abandonedPct])

  const practiceIdForInvite = practice.id || null

  return (
    <div style={{ minHeight: '100dvh', background: '#F0F2F5', fontFamily: FF, color: NAVY }}>
      {toast && (
        <div style={{ position: 'fixed', top: 16, right: 16, zIndex: 9999, background: '#D1FAE5', color: GREEN, padding: '.5rem 1rem', borderRadius: 6, fontSize: '.8125rem', fontWeight: 700 }}>
          {toast}
        </div>
      )}
      {inviteRole && practiceIdForInvite && (
        <PracticeAdminInviteModal
          practiceId={practiceIdForInvite}
          practiceName={practiceName}
          role={inviteRole}
          onClose={() => setInviteRole(null)}
          onInvited={(email) => {
            setInviteRole(null)
            showToast(`Invite sent to ${email}`)
            setReloadTick(t => t + 1)
          }}
        />
      )}

      <nav style={{
        background: NAVY,
        padding: '.75rem 1.25rem',
        paddingTop: 'calc(.75rem + env(safe-area-inset-top, 0px))',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        position: 'sticky', top: 0, zIndex: 10,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', minWidth: 0 }}>
          <span style={{ fontFamily: 'Cormorant Garamond, serif', fontStyle: 'italic', color: '#D4EEF0', fontSize: '1.2rem', userSelect: 'none' }}>Tere</span>
          <span style={{ color: 'rgba(255,255,255,.4)', fontSize: '.75rem', letterSpacing: '.05em', textTransform: 'uppercase', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Practice · Manager view
          </span>
        </div>
        <button onClick={handleSignOut}
          style={{ background: 'rgba(255,255,255,.12)', color: 'rgba(255,255,255,.95)', border: 'none', borderRadius: 4, padding: '.4rem .8rem', fontFamily: FF, fontSize: '.8125rem', cursor: 'pointer' }}>
          Sign out
        </button>
      </nav>

      <div style={{ maxWidth: 1180, margin: '0 auto', padding: '.75rem 1rem 3rem' }}>

        {loading && !summary && (
          <div style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 6, padding: '2rem', textAlign: 'center', color: GREY, fontSize: '.875rem' }}>
            Loading…
          </div>
        )}

        {!loading && error && (
          <AlertBanner tone="bad" icon="x" title="Error">{error}</AlertBanner>
        )}

        {summary && (
          <>
            {/* Storyboard banner. Sticky directly under the top nav. */}
            <div style={{
              position: 'sticky', top: 48, zIndex: 5,
              background: 'white', border: `1px solid ${BORDER}`, borderLeft: `4px solid ${NAVY}`,
              borderRadius: 4, padding: '.625rem .875rem', marginBottom: '.625rem',
              display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap',
              boxShadow: '0 1px 2px rgba(13,43,69,.04)',
            }}>
              <div style={{ flex: '0 1 auto', minWidth: 200, maxWidth: 340 }}>
                <div style={{ fontSize: '1rem', fontWeight: 800, color: NAVY, lineHeight: 1.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {practiceName.toUpperCase()}
                </div>
                <div style={{ fontSize: '.6875rem', color: GREY, marginTop: 2, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ background: practice.active === false ? '#FEE2E2' : '#D1FAE5', color: practice.active === false ? RED : GREEN, padding: '1px 6px', borderRadius: 2, fontWeight: 800, fontSize: '.625rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>
                    {practice.active === false ? 'Inactive' : 'Active'}
                  </span>
                  {practice.slug && <span style={{ fontFamily: MONO, color: GREY }}>{practice.slug}</span>}
                </div>
              </div>

              <div style={{ width: 1, height: 36, background: BORDER }} />

              <StoryboardField label="Total 30d"    value={l30.total ?? '—'} />
              <StoryboardField label="Completed"    value={l30.completed ?? '—'} tone="good" />
              <StoryboardField label="Overflow"     value={l30.overflowed != null ? `${l30.overflowed}${overflowPct != null ? ` (${overflowPct.toFixed(0)}%)` : ''}` : '—'} tone={Number(l30.overflowed) >= 5 ? 'warn' : undefined} />
              <StoryboardField label="Abandoned"    value={l30.abandoned ?? '—'} tone={Number(l30.abandoned) >= 3 ? 'bad' : undefined} />
              <StoryboardField label="Avg response" value={fmtMinutes(l30.avg_response_minutes)} />

              <div style={{ flex: 1 }} />
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
                <div style={{ fontSize: '.625rem', color: '#9CA3AF', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em' }}>Last updated</div>
                <div style={{ fontSize: '.75rem', color: NAVY, fontFamily: MONO }}>
                  {loadedAt ? loadedAt.toLocaleTimeString('en-NZ', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Pacific/Auckland' }) : '—'}
                </div>
                <button onClick={() => setReloadTick(t => t + 1)} disabled={loading}
                  style={{ background: 'none', border: 'none', color: TEAL, fontSize: '.6875rem', fontWeight: 700, cursor: loading ? 'wait' : 'pointer', fontFamily: FF, padding: 0, marginTop: 1 }}>
                  {loading ? 'Refreshing…' : 'Refresh'}
                </button>
              </div>
            </div>

            <div style={{ fontSize: '.6875rem', color: GREY, marginBottom: '.5rem', fontStyle: 'italic' }}>
              Patient identifiers are redacted. You'll see initials and age only.
            </div>

            <div style={{ display: 'flex', gap: '.75rem', alignItems: 'flex-start' }}>
              <SectionRail
                sections={SECTIONS.map(s => s.id === 'consults' ? { ...s, count: consults.length } : s.id === 'team' ? { ...s, count: team.length } : s)}
                active={active}
                onJump={jumpTo}
              />

              <div style={{ flex: 1, minWidth: 0 }}>

                {/* OVERVIEW */}
                <Section id="overview" title="Overview">
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 0, border: `1px solid ${BORDER}`, borderRadius: 4, overflow: 'hidden' }}>
                    <OverviewStat label="Total consults"     value={l30.total ?? '—'}      sub="last 30 days" />
                    <OverviewStat label="Completed"          value={l30.completed ?? '—'}  sub={l30.total > 0 ? `${Math.round(((l30.completed || 0) / l30.total) * 100)}% of total` : null} tone="good" />
                    <OverviewStat label="Overflowed"         value={l30.overflowed ?? '—'} sub={overflowPct != null ? `${overflowPct.toFixed(1)}% of total` : null} tone={Number(l30.overflowed) >= 5 ? 'warn' : undefined} />
                    <OverviewStat label="Abandoned"          value={l30.abandoned ?? '—'}  sub={abandonedPct != null ? `${abandonedPct.toFixed(1)}% of total` : null} tone={Number(l30.abandoned) >= 3 ? 'bad' : undefined} />
                    <OverviewStat label="Avg response"       value={fmtMinutes(l30.avg_response_minutes)} sub="queued → seen" />
                  </div>

                  {l30.total > 0 && (
                    <div style={{ marginTop: '.625rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: '.6875rem', color: GREY, marginBottom: 3, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.03em' }}>
                        <span>Outcome mix</span>
                        <span style={{ fontFamily: MONO, color: NAVY }}>{l30.total} total</span>
                      </div>
                      <MiniBar total={l30.total} completed={l30.completed || 0} overflowed={l30.overflowed || 0} abandoned={l30.abandoned || 0} />
                      <div style={{ display: 'flex', gap: '.75rem', marginTop: 4, fontSize: '.625rem', color: GREY, flexWrap: 'wrap' }}>
                        <LegendDot color="#059669" label={`Completed ${l30.completed || 0}`} />
                        <LegendDot color="#D97706" label={`Overflowed ${l30.overflowed || 0}`} />
                        <LegendDot color="#DC2626" label={`Abandoned ${l30.abandoned || 0}`} />
                      </div>
                    </div>
                  )}
                </Section>

                {/* ACTIVITY */}
                <Section id="activity" title="Activity" accent={AMBER}>
                  {anomalies.length === 0 ? (
                    <AlertBanner tone="good" icon="v" title="All clear">
                      No anomalies in the last 30 days. Overflow and response time are within target.
                    </AlertBanner>
                  ) : (
                    anomalies.map((a, i) => (
                      <AlertBanner key={i} tone={a.tone} icon={a.icon} title={a.title}>{a.body}</AlertBanner>
                    ))
                  )}
                  <div style={{ fontSize: '.6875rem', color: GREY, marginTop: '.25rem' }}>
                    Anomalies compare rolling-30d totals against target thresholds. Thresholds:
                    overflow ≥ 5, abandoned ≥ 3, avg response &gt; 30 minutes.
                  </div>
                </Section>

                {/* RECENT CONSULTS */}
                <Section id="consults" title={`Recent consults${consults.length ? ` · ${consults.length}` : ''}`}>
                  {consults.length === 0 ? (
                    <div style={{ padding: '.75rem 0', fontSize: '.8125rem', color: GREY, fontStyle: 'italic' }}>
                      No consults yet.
                    </div>
                  ) : (
                    <DenseTable
                      columns={[
                        { key: 'queued',   label: 'Queued',   width: '11rem' },
                        { key: 'patient',  label: 'Patient',  width: '5rem', mono: true },
                        { key: 'age',      label: 'Age',      width: '3rem' },
                        { key: 'type',     label: 'Type' },
                        { key: 'status',   label: 'Status',   width: '8rem' },
                        { key: 'resp',     label: 'Response', width: '6rem' },
                      ]}
                      rows={consults.map(c => {
                        const start = c.created_at ? new Date(c.created_at).getTime() : null
                        const endRaw = c.completed_at || c.overflow_taken_at
                        const end   = endRaw ? new Date(endRaw).getTime() : null
                        const respMins = (start && end && end >= start) ? (end - start) / 60_000 : null
                        const sp = statusPillStyle(c.status)
                        return {
                          key: c.id,
                          cells: {
                            queued:  <span style={{ fontFamily: MONO, color: NAVY }}>{fmtQueuedAt(c.created_at)}</span>,
                            patient: <span style={{ fontFamily: MONO, letterSpacing: '.06em', color: NAVY, fontWeight: 700 }}>{c.patient_initials || '—'}</span>,
                            age:     c.patient_age != null ? c.patient_age : '—',
                            type:    <span style={{ color: GREY }}>{c.consult_type || '—'}</span>,
                            status:  (
                              <span style={{ background: sp.bg, color: sp.color, padding: '1px 7px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, letterSpacing: '.05em', textTransform: 'uppercase', fontFamily: FF }}>
                                {(c.status || '—').replace(/_/g, ' ')}
                              </span>
                            ),
                            resp:    <span style={{ fontFamily: MONO, color: NAVY }}>{fmtMinutes(respMins)}</span>,
                          },
                        }
                      })}
                    />
                  )}
                </Section>

                {/* TEAM */}
                <Section
                  id="team"
                  title={`Team${team.length ? ` · ${team.length}` : ''}`}
                  right={
                    <div style={{ display: 'flex', gap: '.375rem', flexWrap: 'wrap' }}>
                      <button onClick={() => setInviteRole('practice_admin')}
                        style={{ background: 'white', color: TEAL, border: `1px solid ${TEAL}`, borderRadius: 3, padding: '.25rem .625rem', fontWeight: 700, cursor: 'pointer', fontFamily: FF, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.03em' }}>
                        + Invite practice admin
                      </button>
                      <button onClick={() => setInviteRole('practice_provider')}
                        style={{ background: TEAL, color: 'white', border: `1px solid ${TEAL}`, borderRadius: 3, padding: '.25rem .625rem', fontWeight: 700, cursor: 'pointer', fontFamily: FF, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.03em' }}>
                        + Invite practice GP
                      </button>
                    </div>
                  }
                >
                  {team.length === 0 ? (
                    <div style={{ padding: '.75rem 0', fontSize: '.8125rem', color: GREY, fontStyle: 'italic' }}>
                      No team members on file.
                    </div>
                  ) : (
                    <DenseTable
                      columns={[
                        { key: 'name',       label: 'Name' },
                        { key: 'role',       label: 'Role',       width: '14rem' },
                        { key: 'flag',       label: '',           width: '9rem' },
                        { key: 'lastActive', label: 'Last active', width: '8rem' },
                      ]}
                      rows={team.map((p, i) => {
                        const name = `${p.first_name || ''} ${p.last_name || ''}`.trim() || '—'
                        const isAdminRow    = p.is_practice_manager === true
                        const isProviderRow = p.is_provider === true && !isAdminRow
                        return {
                          key: i,
                          cells: {
                            name:       <span style={{ fontWeight: 700, color: NAVY }}>{name}</span>,
                            role:       <span style={{ color: GREY }}>{roleLabel(p)}</span>,
                            flag:       isAdminRow
                              ? <span style={{ background: '#DBEAFE', color: '#1D4ED8', padding: '1px 6px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.04em' }}>Practice admin</span>
                              : isProviderRow
                                ? <span style={{ background: '#D1FAE5', color: GREEN,     padding: '1px 6px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.04em' }}>Practice GP</span>
                                : <span style={{ color: '#9CA3AF', fontSize: '.6875rem' }}>—</span>,
                            lastActive: <span style={{ fontFamily: MONO, color: GREY, fontSize: '.6875rem' }}>{fmtLastSeen(p.last_seen_at)}</span>,
                          },
                        }
                      })}
                    />
                  )}
                </Section>

                {/* BILLING */}
                <Section id="billing" title="Billing" accent={TEAL}>
                  {inv ? (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 0, border: `1px solid ${BORDER}`, borderRadius: 4, overflow: 'hidden' }}>
                      <OverviewStat label="Period start" value={fmtDate(inv.period_start)} mono />
                      <OverviewStat label="Period end"   value={fmtDate(inv.period_end)}   mono />
                      <OverviewStat label="Total"        value={nzd(inv.total_cents)} />
                      <OverviewStat label="Status"       value={
                        <span style={{
                          ...(() => { const s = statusPillStyle(inv.status); return { background: s.bg, color: s.color } })(),
                          padding: '1px 7px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, letterSpacing: '.05em', textTransform: 'uppercase', fontFamily: FF,
                        }}>
                          {inv.status || '—'}
                        </span>
                      } />
                    </div>
                  ) : (
                    <div style={{ padding: '.75rem 0', fontSize: '.8125rem', color: GREY, fontStyle: 'italic' }}>
                      No invoices yet.
                    </div>
                  )}
                </Section>

              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// OverviewStat — a single cell inside the grid-style stat row. Edge-borders
// painted by the parent border so cells look quilted (no double borders).
function OverviewStat({ label, value, sub, tone, mono }) {
  const toneColor = tone === 'good' ? GREEN : tone === 'warn' ? AMBER : tone === 'bad' ? RED : NAVY
  return (
    <div style={{ padding: '.5rem .75rem', borderRight: `1px solid ${BORDER}`, borderBottom: `1px solid ${BORDER}`, background: 'white' }}>
      <div style={{ fontSize: '.625rem', color: GREY, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em' }}>{label}</div>
      <div style={{ fontSize: '1.125rem', color: toneColor, fontWeight: 800, lineHeight: 1.1, marginTop: 2, fontFamily: mono ? MONO : FF }}>{value}</div>
      {sub && <div style={{ fontSize: '.625rem', color: GREY, marginTop: 1 }}>{sub}</div>}
    </div>
  )
}

function LegendDot({ color, label }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <span style={{ width: 8, height: 8, borderRadius: 1, background: color, display: 'inline-block' }} />
      <span style={{ color: '#475569', fontWeight: 600 }}>{label}</span>
    </span>
  )
}

// DenseTable — Epic-style compact table with alternating row hover, tight
// padding (.375rem), and a zebra-free look (borders do the row separation).
// Columns are configured with an optional fixed width + mono flag.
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
              style={{ borderBottom: `1px solid ${BORDER}` }}
              onMouseEnter={e => e.currentTarget.style.background = SOFT}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
              {columns.map(c => (
                <td key={c.key} style={{ padding: '.375rem .5rem', color: NAVY, verticalAlign: 'middle', whiteSpace: c.key === 'type' ? 'normal' : 'nowrap' }}>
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

// PracticeAdminInviteModal
// -----------------------------------------------------------------------------
// Self-service invite modal for a practice manager. Posts to the same shared
// admin-practices endpoint used by AdminPracticeDetail; the server's authz
// check is responsible for rejecting (403) if the session isn't actually
// scoped to this practice. No client-side gate beyond the existing
// PracticeAdmin session gate — the server is authoritative.
function PracticeAdminInviteModal({ practiceId, practiceName, role, onClose, onInvited }) {
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName]   = useState('')
  const [email, setEmail]         = useState('')
  const [saving, setSaving]       = useState(false)
  const [err, setErr]             = useState(null)
  const [result, setResult]       = useState(null)
  const [copied, setCopied]       = useState(false)

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  const roleText = role === 'practice_admin' ? 'practice admin' : 'practice GP'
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
        setResult({ email: email.trim(), initial_pin: body.initial_pin })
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
      style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.4)', zIndex: 9000, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '3rem 1rem', overflowY: 'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: 'white', borderRadius: 12, boxShadow: '0 24px 48px rgba(0,0,0,.2)', width: '100%', maxWidth: 460, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '.75rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.125rem', color: TEAL }}>
            Invite {roleText} to {practiceName}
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
              <label>
                <div style={{ fontSize: '.75rem', fontWeight: 600, color: GREY, textTransform: 'uppercase', marginBottom: '.25rem', letterSpacing: '.02em' }}>First name</div>
                <input value={firstName} onChange={e => setFirstName(e.target.value)} required
                  style={{ width: '100%', padding: '.5rem .625rem', fontSize: '.875rem', border: `1px solid ${BORDER}`, borderRadius: 6, fontFamily: FF, boxSizing: 'border-box', color: NAVY }} />
              </label>
              <label>
                <div style={{ fontSize: '.75rem', fontWeight: 600, color: GREY, textTransform: 'uppercase', marginBottom: '.25rem', letterSpacing: '.02em' }}>Last name</div>
                <input value={lastName} onChange={e => setLastName(e.target.value)} required
                  style={{ width: '100%', padding: '.5rem .625rem', fontSize: '.875rem', border: `1px solid ${BORDER}`, borderRadius: 6, fontFamily: FF, boxSizing: 'border-box', color: NAVY }} />
              </label>
            </div>

            <label style={{ display: 'block', marginBottom: '.75rem' }}>
              <div style={{ fontSize: '.75rem', fontWeight: 600, color: GREY, textTransform: 'uppercase', marginBottom: '.25rem', letterSpacing: '.02em' }}>Email</div>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)} required
                style={{ width: '100%', padding: '.5rem .625rem', fontSize: '.875rem', border: `1px solid ${BORDER}`, borderRadius: 6, fontFamily: FF, boxSizing: 'border-box', color: NAVY }} />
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
                    style={{ background: 'white', color: NAVY, border: `1px solid ${BORDER}`, padding: '.35rem .65rem', borderRadius: 6, fontWeight: 600, cursor: 'pointer', fontFamily: FF, fontSize: '.75rem' }}>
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
