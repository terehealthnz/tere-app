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

// "Updated 2s ago" style short relative-time formatter for the triage-queue
// header. Ticks on its own — the parent re-renders via a state nudge.
function fmtShortAgo(iso) {
  if (!iso) return '—'
  const then = new Date(iso).getTime()
  if (!Number.isFinite(then)) return '—'
  const s = Math.max(0, Math.round((Date.now() - then) / 1000))
  if (s < 5)   return 'just now'
  if (s < 60)  return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60)  return `${m}m ago`
  const h = Math.floor(m / 60)
  return `${h}h ago`
}

// Relative scheduled-time formatter for the upcoming-appointments table.
// "in 2h", "tomorrow 10:30 AM NZT", "Fri 3 Jan 10:30 AM NZT", etc.
// Returns "—" if the input is unparseable; returns "now" if within ±1min.
function fmtScheduledRelative(iso) {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return '—'
  const nowMs = Date.now()
  const diffMs = t - nowMs
  const absMin = Math.abs(diffMs) / 60_000

  // Shared time string (NZT) for later branches.
  let timeStr = '—'
  try {
    timeStr = new Date(iso).toLocaleTimeString('en-NZ', {
      hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Pacific/Auckland',
    }) + ' NZT'
  } catch {}

  if (absMin < 1) return 'now'
  if (diffMs < 0) {
    // In the past — shouldn't really happen for upcoming appointments,
    // but be tolerant (could be a just-passed slot that the cron hasn't
    // cleaned up). Label it plainly.
    if (absMin < 60)   return `${Math.round(absMin)}m ago`
    if (absMin < 24*60) return `${Math.round(absMin / 60)}h ago`
    return timeStr
  }
  if (absMin < 60) return `in ${Math.round(absMin)}m`
  if (absMin < 24 * 60) return `in ${Math.round(absMin / 60)}h`

  // Day-of-week + date if same week; "tomorrow" label for the next
  // calendar day specifically. Calendar-day compare done in NZT.
  try {
    const nzNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'Pacific/Auckland' }))
    const nzThen = new Date(new Date(iso).toLocaleString('en-US', { timeZone: 'Pacific/Auckland' }))
    const dayDiff = Math.floor((new Date(nzThen.getFullYear(), nzThen.getMonth(), nzThen.getDate()) - new Date(nzNow.getFullYear(), nzNow.getMonth(), nzNow.getDate())) / (24 * 60 * 60_000))
    if (dayDiff === 1) return `tomorrow ${timeStr}`
    const dateStr = new Date(iso).toLocaleDateString('en-NZ', {
      weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Pacific/Auckland',
    })
    return `${dateStr} ${timeStr}`
  } catch {
    return timeStr
  }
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
function SectionRail({ sections, active, onJump, onSupport }) {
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
      {typeof onSupport === 'function' && (
        <div style={{ marginTop: '1rem', paddingTop: '.75rem', borderTop: `1px solid ${BORDER}` }}>
          <div style={{ fontSize: '.625rem', color: '#9CA3AF', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', padding: '0 .5rem .5rem' }}>
            Help
          </div>
          <button type="button" onClick={onSupport}
            style={{
              width: '100%', textAlign: 'left',
              background: 'transparent', border: 'none',
              borderLeft: `3px solid transparent`,
              padding: '.4rem .625rem',
              fontFamily: FF, fontSize: '.8125rem',
              fontWeight: 500, color: '#475569',
              cursor: 'pointer',
            }}>
            Contact Tere support
          </button>
        </div>
      )}
    </nav>
  )
}

// StoryboardField — two-line stacked label/value, tight, mono-option for IDs.
// Mirrors the Epic treatment used on AdminPatients.
// Top-nav tab button. Mirrors the look of Tere Health Acute Care's Admin nav:
// pill-style buttons on the dark navy bar, active one gets a lighter fill.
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
  { id: 'overview',     label: 'Overview' },
  { id: 'activity',     label: 'Activity' },
  { id: 'triage',       label: 'Triage queue' },
  { id: 'appointments', label: 'Appointments' },
  { id: 'consults',     label: 'Recent consults' },
  { id: 'team',         label: 'Team' },
  { id: 'billing',      label: 'Billing' },
]

export default function PracticeAdmin() {
  const navigate = useNavigate()
  const [loading, setLoading]     = useState(true)
  const [gateError, setGateError] = useState(null)   // 403 or missing flags
  const [error, setError]         = useState(null)
  const [summary, setSummary]     = useState(null)
  const [consults, setConsults]   = useState([])
  const [team, setTeam]           = useState([])
  const [triage, setTriage]       = useState([])
  const [triageLoadedAt, setTriageLoadedAt] = useState(null)
  const [appointments, setAppointments] = useState([])
  const [inviteRole, setInviteRole] = useState(null) // null | 'practice_admin' | 'practice_provider'
  const [toast, setToast] = useState(null)
  const [reloadTick, setReloadTick] = useState(0)
  // Row-action state for the Team table. `removeTarget` is the provider row
  // pending confirm-remove; `resendTarget` is the provider row pending the
  // rotate-PIN confirm. `resendResult` carries the fresh PIN once the server
  // returns, rendered in a copy-to-clipboard box (same UX as invite result).
  // `rowBusyId` disables both buttons on whichever row is mid-flight so the
  // user can't fire remove + resend back-to-back on the same provider.
  const [removeTarget, setRemoveTarget] = useState(null)
  const [resendTarget, setResendTarget] = useState(null)
  const [resendResult, setResendResult] = useState(null)
  const [rowBusyId, setRowBusyId]       = useState(null)
  // Per-GP activity drill-down. `activityTarget` is the provider row whose
  // modal is open (set from the Team table's "View activity" button).
  const [activityTarget, setActivityTarget] = useState(null)
  // Schedule-appointment modal + per-row cancel confirm + support form modal.
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [cancelApptTarget, setCancelApptTarget] = useState(null)
  const [cancelApptBusy, setCancelApptBusy] = useState(false)
  const [supportOpen, setSupportOpen] = useState(false)
  const [active, setActive] = useState('overview')
  const [loadedAt, setLoadedAt] = useState(null)
  // Ticker that forces "Updated Ns ago" to re-render every second without
  // re-fetching. Flipped by a 1s interval while the tab is visible.
  const [, setNowTick] = useState(0)

  const handleSignOut = () => { providerLogout(); navigate('/clinician') }

  function showToast(text, ms = 3000) {
    setToast(text)
    setTimeout(() => setToast(null), ms)
  }

  // Signed-in provider_id — used to hide the self-remove button on the
  // caller's own row as defence-in-depth. Server also 409s on self-unassign;
  // this just keeps the footgun off the screen.
  const signedInProviderId = (() => {
    try { return typeof window !== 'undefined' ? sessionStorage.getItem('providerId') : null }
    catch { return null }
  })()

  // POST to /api/admin-practices with { action: 'unassign_provider', ... }.
  // The server enforces tiered authz + self-unassign guard; this client-side
  // confirm + row hiding is only a UX nicety.
  async function confirmRemove() {
    if (!removeTarget) return
    if (!practice?.id) return
    // Defence-in-depth: if the confirm target somehow became the caller
    // (shouldn't, since we hide the button), bail before firing.
    if (signedInProviderId && removeTarget.id === signedInProviderId) {
      setRemoveTarget(null)
      showToast('You cannot remove yourself from a practice.')
      return
    }
    setRowBusyId(removeTarget.id)
    try {
      const res = await apiFetch('/api/admin-practices', {
        method: 'POST',
        body: JSON.stringify({
          action:      'unassign_provider',
          practice_id: practice.id,
          provider_id: removeTarget.id,
        }),
      })
      if (res.ok) {
        const name = `${removeTarget.first_name || ''} ${removeTarget.last_name || ''}`.trim() || 'Provider'
        setRemoveTarget(null)
        showToast(`${name} removed from ${practiceName}.`)
        setReloadTick(t => t + 1)
        return
      }
      let msg = `HTTP ${res.status}`
      try { const body = await res.json(); if (body?.error) msg = body.error } catch {}
      if (res.status === 409) {
        showToast(msg)
      } else if (res.status === 403) {
        showToast('Not authorised.')
      } else {
        showToast(`Could not remove: ${msg}`)
      }
      setRemoveTarget(null)
    } catch {
      showToast('Network error. Try again.')
      setRemoveTarget(null)
    } finally {
      setRowBusyId(null)
    }
  }

  // POST to /api/admin-practices with { action: 'resend_practice_staff_invite', ... }.
  // On success the server returns a fresh temp PIN which we render in a
  // copy-to-clipboard box — same UX as the invite success screen.
  async function confirmResend() {
    if (!resendTarget) return
    setRowBusyId(resendTarget.id)
    try {
      const res = await apiFetch('/api/admin-practices', {
        method: 'POST',
        body: JSON.stringify({
          action:      'resend_practice_staff_invite',
          provider_id: resendTarget.id,
        }),
      })
      if (res.ok) {
        const body = await res.json().catch(() => ({}))
        setResendResult({
          provider: resendTarget,
          initial_pin: body.initial_pin,
        })
        setResendTarget(null)
        setReloadTick(t => t + 1)
        return
      }
      let msg = `HTTP ${res.status}`
      try { const body = await res.json(); if (body?.error) msg = body.error } catch {}
      if (res.status === 403)      showToast('Not authorised.')
      else if (res.status === 409) showToast(msg)
      else                         showToast(`Could not resend: ${msg}`)
      setResendTarget(null)
    } catch {
      showToast('Network error. Try again.')
      setResendTarget(null)
    } finally {
      setRowBusyId(null)
    }
  }

  async function confirmCancelAppointment() {
    if (!cancelApptTarget || !practice.id) return
    setCancelApptBusy(true)
    try {
      const res = await apiFetch('/api/admin-practices', {
        method: 'POST',
        body: JSON.stringify({
          action: 'cancel_scheduled_appointment',
          practice_id: practice.id,
          consultation_id: cancelApptTarget.id,
        }),
      })
      if (res.ok) {
        setCancelApptTarget(null)
        showToast('Appointment cancelled')
        setReloadTick(t => t + 1)
      } else {
        const body = await res.json().catch(() => ({}))
        showToast(body?.error || `Could not cancel (HTTP ${res.status})`, 5000)
      }
    } catch {
      showToast('Network error — try again')
    } finally {
      setCancelApptBusy(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    async function boot() {
      setLoading(true); setError(null); setGateError(null)
      try {
        // All five actions fan out in parallel. Any 403 on any action
        // flips the gate error because the gate is the same across all
        // endpoints (same is_practice_manager + rural_practice_id check).
        // We don't need a separate /me probe — the first real call tells
        // us if the session fits the role.
        const [sRes, cRes, pRes, tRes, aRes] = await Promise.all([
          apiFetch('/api/practice-admin?action=summary'),
          apiFetch('/api/practice-admin?action=consults&limit=50'),
          apiFetch('/api/practice-admin?action=providers'),
          apiFetch('/api/practice-admin?action=triage_queue'),
          apiFetch('/api/practice-admin?action=scheduled_appointments'),
        ])

        const all = [sRes, cRes, pRes, tRes, aRes]
        if (all.some(r => r.status === 403)) {
          if (!cancelled) setGateError('Access denied — this view is for practice managers only.')
          return
        }
        if (all.some(r => !r.ok)) {
          const bad = all.find(r => !r.ok)
          let msg = 'Could not load practice data.'
          try { const body = await bad.json(); if (body?.error) msg = body.error } catch {}
          if (!cancelled) setError(msg)
          return
        }
        const [sJson, cJson, pJson, tJson, aJson] = await Promise.all(all.map(r => r.json()))
        if (cancelled) return
        setSummary(sJson)
        setConsults(Array.isArray(cJson?.consults)      ? cJson.consults      : [])
        setTeam(Array.isArray(pJson?.providers)         ? pJson.providers     : [])
        setTriage(Array.isArray(tJson?.queue)           ? tJson.queue         : [])
        setTriageLoadedAt(new Date())
        setAppointments(Array.isArray(aJson?.appointments) ? aJson.appointments : [])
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

  // Triage-queue auto-refresh. Operationally this is the "who is waiting
  // now" surface — staleness is the main failure mode, so we re-fetch
  // every 15s while the tab is visible. Paused when the tab is hidden to
  // avoid burning server budget + audit rows when nobody is looking.
  useEffect(() => {
    if (gateError) return
    if (!summary) return  // wait for initial boot to finish
    let stopped = false

    async function refreshTriage() {
      try {
        const res = await apiFetch('/api/practice-admin?action=triage_queue')
        if (stopped) return
        if (!res.ok) return  // silent on transient failure; next tick retries
        const body = await res.json()
        if (stopped) return
        setTriage(Array.isArray(body?.queue) ? body.queue : [])
        setTriageLoadedAt(new Date())
      } catch { /* silent; next tick */ }
    }

    let intervalId = null
    function start() {
      if (intervalId != null) return
      intervalId = setInterval(refreshTriage, 15_000)
    }
    function stop() {
      if (intervalId != null) { clearInterval(intervalId); intervalId = null }
    }
    function onVisibility() {
      if (document.visibilityState === 'visible') {
        refreshTriage()  // immediate catch-up on tab re-focus
        start()
      } else {
        stop()
      }
    }

    if (document.visibilityState === 'visible') start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => { stopped = true; stop(); document.removeEventListener('visibilitychange', onVisibility) }
  }, [gateError, summary])

  // 1-second ticker so "Updated Ns ago" and wait-time colour thresholds
  // re-render without forcing a fetch. Paused when the tab is hidden.
  useEffect(() => {
    if (gateError) return
    let id = null
    function start() { if (id == null) id = setInterval(() => setNowTick(t => (t + 1) % 1_000_000), 1000) }
    function stop()  { if (id != null) { clearInterval(id); id = null } }
    function onVis() { document.visibilityState === 'visible' ? start() : stop() }
    if (document.visibilityState === 'visible') start()
    document.addEventListener('visibilitychange', onVis)
    return () => { stop(); document.removeEventListener('visibilitychange', onVis) }
  }, [gateError])

  // Click-to-jump helper for SectionRail.
  function jumpTo(id) {
    // Two nav items are promoted to full pages: Triage queue and Appointments.
    // Clicking them navigates; everything else is still a scroll anchor on this
    // same page. Keeps the simple items fast while giving the high-traffic
    // surfaces their own routes.
    if (id === 'triage')       { navigate('/practice-admin/queue'); return }
    if (id === 'appointments') { navigate('/practice-admin/appointments'); return }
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

      {removeTarget && (
        <ConfirmDialog
          tone="danger"
          title="Remove from practice?"
          body={
            <>
              Remove <strong>{`${removeTarget.first_name || ''} ${removeTarget.last_name || ''}`.trim() || 'this provider'}</strong> from <strong>{practiceName}</strong>?
              {' '}They'll lose access immediately. You cannot remove yourself.
            </>
          }
          confirmLabel={rowBusyId === removeTarget.id ? 'Removing…' : 'Remove'}
          busy={rowBusyId === removeTarget.id}
          onCancel={() => setRemoveTarget(null)}
          onConfirm={confirmRemove}
        />
      )}

      {resendTarget && (
        <ConfirmDialog
          tone="warn"
          title="Resend invite?"
          body={
            <>
              Resending the invite rotates <strong>{`${resendTarget.first_name || ''} ${resendTarget.last_name || ''}`.trim() || 'this provider'}</strong>'s temp PIN and sends a fresh welcome email. The previous PIN stops working. Continue?
            </>
          }
          confirmLabel={rowBusyId === resendTarget.id ? 'Resending…' : 'Resend invite'}
          busy={rowBusyId === resendTarget.id}
          onCancel={() => setResendTarget(null)}
          onConfirm={confirmResend}
        />
      )}

      {resendResult && (
        <ResendResultDialog
          provider={resendResult.provider}
          initialPin={resendResult.initial_pin}
          onClose={() => setResendResult(null)}
        />
      )}

      {activityTarget && (
        <ProviderActivityModal
          target={activityTarget}
          practiceName={practiceName}
          onClose={() => setActivityTarget(null)}
        />
      )}

      {scheduleOpen && practiceIdForInvite && (
        <ScheduleAppointmentModal
          practiceId={practiceIdForInvite}
          practiceName={practiceName}
          providers={team}
          onClose={() => setScheduleOpen(false)}
          onCreated={() => {
            setScheduleOpen(false)
            showToast('Appointment scheduled — SMS sent to patient')
            setReloadTick(t => t + 1)
          }}
        />
      )}

      {cancelApptTarget && (
        <ConfirmDialog
          tone="danger"
          title="Cancel this appointment?"
          body={
            <>
              Cancel the scheduled appointment for <strong>{cancelApptTarget.patient_initials || 'this patient'}</strong>
              {cancelApptTarget.scheduled_at ? <> on <strong>{fmtScheduledRelative(cancelApptTarget.scheduled_at)}</strong></> : null}?
              {' '}The patient will not be notified by Tere — please let them know yourself.
            </>
          }
          confirmLabel={cancelApptBusy ? 'Cancelling…' : 'Cancel appointment'}
          busy={cancelApptBusy}
          onCancel={() => setCancelApptTarget(null)}
          onConfirm={confirmCancelAppointment}
        />
      )}

      {supportOpen && practiceIdForInvite && (
        <SupportTicketModal
          practiceId={practiceIdForInvite}
          practiceName={practiceName}
          onClose={() => setSupportOpen(false)}
          onSent={() => {
            setSupportOpen(false)
            showToast('Support ticket sent — we will reply by email')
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
        <div style={{ display: 'flex', alignItems: 'center', gap: '.375rem' }}>
          <TopNavTab label="Dashboard"    active onClick={() => {}} />
          <TopNavTab label="Triage queue" onClick={() => navigate('/practice-admin/queue')} />
          <TopNavTab label="Appointments" onClick={() => navigate('/practice-admin/appointments')} />
          <button onClick={handleSignOut}
            style={{ marginLeft: '.5rem', background: 'rgba(255,255,255,.12)', color: 'rgba(255,255,255,.95)', border: 'none', borderRadius: 4, padding: '.4rem .8rem', fontFamily: FF, fontSize: '.8125rem', cursor: 'pointer' }}>
            Sign out
          </button>
        </div>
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

              <StoryboardField label="Waiting now"  value={triage.length} tone={triage.length === 0 ? undefined : (triage.some(r => Number(r.wait_minutes) > 30) ? 'bad' : triage.some(r => Number(r.wait_minutes) > 15) ? 'warn' : undefined)} />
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
                sections={SECTIONS.map(s => {
                  if (s.id === 'consults')     return { ...s, count: consults.length }
                  if (s.id === 'team')         return { ...s, count: team.length }
                  if (s.id === 'triage')       return { ...s, count: triage.length }
                  if (s.id === 'appointments') return { ...s, count: appointments.length }
                  return s
                })}
                active={active}
                onJump={jumpTo}
                onSupport={() => setSupportOpen(true)}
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

                {/* TRIAGE QUEUE */}
                <Section
                  id="triage"
                  title={`Triage queue${triage.length ? ` · ${triage.length}` : ''}`}
                  accent={AMBER}
                  right={
                    <div style={{ fontSize: '.625rem', color: GREY, fontFamily: MONO }}>
                      Updated {fmtShortAgo(triageLoadedAt)}
                      <span style={{ color: '#CBD5E1', margin: '0 .4rem' }}>·</span>
                      <span style={{ color: '#9CA3AF', fontFamily: FF, textTransform: 'uppercase', letterSpacing: '.04em', fontWeight: 700 }}>auto · 15s</span>
                    </div>
                  }
                >
                  {triage.length === 0 ? (
                    <div style={{ padding: '.75rem 0', fontSize: '.8125rem', color: GREY, fontStyle: 'italic' }}>
                      No patients currently waiting.
                    </div>
                  ) : (
                    <DenseTable
                      columns={[
                        { key: 'wait',     label: 'Wait',     width: '6rem' },
                        { key: 'patient',  label: 'Patient',  width: '5rem', mono: true },
                        { key: 'age',      label: 'Age',      width: '3rem' },
                        { key: 'type',     label: 'Type',     width: '7rem' },
                        { key: 'assigned', label: 'Assigned' },
                        { key: 'status',   label: 'Status',   width: '8rem' },
                      ]}
                      rows={triage.map(r => {
                        const waitMins = Number(r.wait_minutes)
                        // Operational colour-coding: amber after 15m,
                        // red after 30m. Staff can scan the column and
                        // jump on the oldest waiters first.
                        const waitColor = !Number.isFinite(waitMins)
                          ? GREY
                          : waitMins > 30 ? RED
                          : waitMins > 15 ? AMBER
                          : NAVY
                        const waitLabel = Number.isFinite(waitMins)
                          ? (waitMins >= 60
                              ? `${Math.floor(waitMins / 60)}h ${String(waitMins % 60).padStart(2, '0')}m`
                              : `${waitMins}m`)
                          : '—'
                        const sp = statusPillStyle(r.status)
                        return {
                          key: r.id,
                          cells: {
                            wait:     <span style={{ fontFamily: MONO, color: waitColor, fontWeight: 800 }}>{waitLabel}</span>,
                            patient:  <span style={{ fontFamily: MONO, letterSpacing: '.06em', color: NAVY, fontWeight: 700 }}>{r.patient_initials || '—'}</span>,
                            age:      r.patient_age != null ? r.patient_age : '—',
                            type:     <span style={{ color: GREY }}>{(r.consult_type || 'acute').replace(/_/g, ' ')}</span>,
                            assigned: r.assigned_provider_name
                              ? <span style={{ color: NAVY, fontWeight: 600 }}>{r.assigned_provider_name}</span>
                              : <span style={{ color: '#9CA3AF', fontStyle: 'italic' }}>unassigned</span>,
                            status:   (
                              <span style={{ background: sp.bg, color: sp.color, padding: '1px 7px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, letterSpacing: '.05em', textTransform: 'uppercase', fontFamily: FF }}>
                                {(r.status || '—').replace(/_/g, ' ')}
                              </span>
                            ),
                          },
                        }
                      })}
                    />
                  )}
                </Section>

                {/* SCHEDULED APPOINTMENTS */}
                <Section
                  id="appointments"
                  title={`Scheduled appointments${appointments.length ? ` · ${appointments.length}` : ''}`}
                  accent={TEAL}
                  right={
                    <button onClick={() => setScheduleOpen(true)}
                      style={{ background: TEAL, color: 'white', border: `1px solid ${TEAL}`, borderRadius: 3, padding: '.25rem .625rem', fontWeight: 700, cursor: 'pointer', fontFamily: FF, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.03em' }}>
                      + Schedule appointment
                    </button>
                  }
                >
                  {appointments.length === 0 ? (
                    <div style={{ padding: '.75rem 0', fontSize: '.8125rem', color: GREY, fontStyle: 'italic' }}>
                      No appointments scheduled in the next 14 days.
                    </div>
                  ) : (
                    <DenseTable
                      columns={[
                        { key: 'time',     label: 'Time',     width: '14rem' },
                        { key: 'patient',  label: 'Patient',  width: '5rem', mono: true },
                        { key: 'age',      label: 'Age',      width: '3rem' },
                        { key: 'provider', label: 'Provider' },
                        { key: 'status',   label: 'Status',   width: '8rem' },
                        { key: 'actions',  label: '',         width: '5rem' },
                      ]}
                      rows={appointments.map(a => {
                        const sp = statusPillStyle(a.booking_status || a.status)
                        const pillLabel = (a.booking_status || a.status || 'scheduled').replace(/_/g, ' ')
                        const cancellable = !['cancelled', 'completed', 'complete', 'abandoned'].includes(String(a.status || '').toLowerCase())
                          && !['cancelled', 'completed', 'no_show'].includes(String(a.booking_status || '').toLowerCase())
                        return {
                          key: a.id,
                          cells: {
                            time:     <span style={{ fontFamily: MONO, color: NAVY, fontWeight: 600 }}>{fmtScheduledRelative(a.scheduled_at)}</span>,
                            patient:  <span style={{ fontFamily: MONO, letterSpacing: '.06em', color: NAVY, fontWeight: 700 }}>{a.patient_initials || '—'}</span>,
                            age:      a.patient_age != null ? a.patient_age : '—',
                            provider: a.assigned_provider_name
                              ? <span style={{ color: NAVY, fontWeight: 600 }}>{a.assigned_provider_name}</span>
                              : <span style={{ color: '#9CA3AF', fontStyle: 'italic' }}>unassigned</span>,
                            status:   (
                              <span style={{ background: sp.bg, color: sp.color, padding: '1px 7px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, letterSpacing: '.05em', textTransform: 'uppercase', fontFamily: FF }}>
                                {pillLabel}
                              </span>
                            ),
                            actions:  cancellable ? (
                              <button onClick={() => setCancelApptTarget(a)}
                                style={{ background: 'white', color: RED, border: `1px solid ${BORDER}`, borderRadius: 3, padding: '1px 6px', fontFamily: FF, fontSize: '.625rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em', cursor: 'pointer' }}>
                                Cancel
                              </button>
                            ) : '',
                          },
                        }
                      })}
                    />
                  )}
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
                  {/* Self-action guard banner — the "you cannot remove yourself"
                      rule applies equally to the invite flow (the server also
                      blocks inviting yourself by email on unique constraint). */}
                  <div style={{ background: '#FEF3C7', border: '1px solid #FDE68A', borderRadius: 4, padding: '.4rem .625rem', fontSize: '.7rem', color: '#92400E', marginBottom: '.5rem' }}>
                    You cannot remove or invite yourself. Ask another admin to change your own access.
                  </div>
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
                        { key: 'actions',    label: 'Actions',     width: '19rem' },
                      ]}
                      rows={team.map((p, i) => {
                        const name = `${p.first_name || ''} ${p.last_name || ''}`.trim() || '—'
                        const isAdminRow    = p.is_practice_manager === true
                        const isProviderRow = p.is_provider === true && !isAdminRow
                        // Hide row actions on the signed-in caller's own row.
                        // Server 409s on self-unassign too — this is defence-
                        // in-depth to keep the footgun off the screen.
                        const isSelf        = signedInProviderId && p.id && p.id === signedInProviderId
                        const busy          = rowBusyId === p.id
                        // Always offer Resend (it's idempotent — rotates the
                        // PIN either way). Only hint at "never signed in" on
                        // providers whose must_change_password is still TRUE.
                        const neverSignedIn = p.must_change_password === true
                        return {
                          key: p.id || i,
                          cells: {
                            name:       <span style={{ fontWeight: 700, color: NAVY }}>{name}</span>,
                            role:       <span style={{ color: GREY }}>{roleLabel(p)}</span>,
                            flag:       isAdminRow
                              ? <span style={{ background: '#DBEAFE', color: '#1D4ED8', padding: '1px 6px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.04em' }}>Practice admin</span>
                              : isProviderRow
                                ? <span style={{ background: '#D1FAE5', color: GREEN,     padding: '1px 6px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.04em' }}>Practice GP</span>
                                : <span style={{ color: '#9CA3AF', fontSize: '.6875rem' }}>—</span>,
                            lastActive: <span style={{ fontFamily: MONO, color: GREY, fontSize: '.6875rem' }}>{fmtLastSeen(p.last_seen_at)}</span>,
                            actions: isSelf
                              ? <span style={{ color: '#9CA3AF', fontSize: '.6875rem', fontStyle: 'italic' }}>You</span>
                              : (
                                <div style={{ display: 'flex', gap: '.25rem', flexWrap: 'wrap' }}>
                                  <button
                                    type="button"
                                    disabled={busy || !p.id}
                                    onClick={() => setActivityTarget(p)}
                                    title={`See ${name}'s last 30 days of consults at ${practiceName}.`}
                                    style={{
                                      background: 'white', color: NAVY, border: `1px solid ${BORDER}`,
                                      borderRadius: 3, padding: '.15rem .45rem',
                                      fontFamily: FF, fontSize: '.625rem', fontWeight: 700,
                                      textTransform: 'uppercase', letterSpacing: '.04em',
                                      cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.6 : 1,
                                    }}
                                  >
                                    View activity
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy || !p.id}
                                    onClick={() => setResendTarget(p)}
                                    title={neverSignedIn ? 'This user has never signed in — rotate their temp PIN and re-send the welcome email.' : 'Rotate their temp PIN and re-send the welcome email.'}
                                    style={{
                                      background: 'white', color: GREY, border: `1px solid ${BORDER}`,
                                      borderRadius: 3, padding: '.15rem .45rem',
                                      fontFamily: FF, fontSize: '.625rem', fontWeight: 700,
                                      textTransform: 'uppercase', letterSpacing: '.04em',
                                      cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.6 : 1,
                                    }}
                                  >
                                    Resend invite
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy || !p.id}
                                    onClick={() => setRemoveTarget(p)}
                                    title={`Remove ${name} from ${practiceName}.`}
                                    style={{
                                      background: 'white', color: RED, border: `1px solid ${RED}`,
                                      borderRadius: 3, padding: '.15rem .45rem',
                                      fontFamily: FF, fontSize: '.625rem', fontWeight: 700,
                                      textTransform: 'uppercase', letterSpacing: '.04em',
                                      cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.6 : 1,
                                    }}
                                  >
                                    Remove
                                  </button>
                                </div>
                              ),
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

// ConfirmDialog
// -----------------------------------------------------------------------------
// Minimal two-button modal used for Remove + Resend confirms on the Team table.
// `tone='danger'` flips the confirm button red. The backdrop click + Escape key
// both cancel unless the action is in flight (busy=true), matching the invite
// modal's guard.
function ConfirmDialog({ title, body, confirmLabel, tone = 'warn', busy, onCancel, onConfirm }) {
  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape' && !busy) onCancel() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onCancel, busy])

  const confirmBg = tone === 'danger' ? RED : TEAL

  return (
    <div onClick={busy ? undefined : onCancel}
      style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.4)', zIndex: 9100, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '3rem 1rem', overflowY: 'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: 'white', borderRadius: 12, boxShadow: '0 24px 48px rgba(0,0,0,.2)', width: '100%', maxWidth: 420, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY }}>
        <h2 style={{ margin: '0 0 .625rem 0', fontSize: '1.05rem', color: tone === 'danger' ? RED : TEAL }}>{title}</h2>
        <div style={{ fontSize: '.8125rem', color: NAVY, lineHeight: 1.5, marginBottom: '1rem' }}>
          {body}
        </div>
        <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end' }}>
          <button type="button" onClick={onCancel} disabled={busy}
            style={{ background: 'white', color: NAVY, border: `1px solid ${BORDER}`, padding: '.45rem .9rem', borderRadius: 6, fontWeight: 600, cursor: busy ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
            Cancel
          </button>
          <button type="button" onClick={onConfirm} disabled={busy}
            style={{ background: confirmBg, color: 'white', border: 'none', padding: '.45rem .9rem', borderRadius: 6, fontWeight: 700, cursor: busy ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem', opacity: busy ? 0.75 : 1 }}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

// ResendResultDialog
// -----------------------------------------------------------------------------
// Success screen after a successful resend_practice_staff_invite. Mirrors the
// invite modal's result pane: shows the fresh temp PIN in a copy-to-clipboard
// box and names the provider it applies to. Backdrop click does NOT dismiss —
// the user should actively click Done so they register the previous-PIN-dead
// warning.
function ResendResultDialog({ provider, initialPin, onClose }) {
  const [copied, setCopied] = useState(false)
  const name = `${provider?.first_name || ''} ${provider?.last_name || ''}`.trim() || 'this provider'

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  async function copyPin() {
    if (!initialPin) return
    try {
      await navigator.clipboard.writeText(initialPin)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {}
  }

  return (
    <div
      style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.4)', zIndex: 9100, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '3rem 1rem', overflowY: 'auto' }}>
      <div
        style={{ background: 'white', borderRadius: 12, boxShadow: '0 24px 48px rgba(0,0,0,.2)', width: '100%', maxWidth: 460, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY }}>
        <h2 style={{ margin: '0 0 .5rem 0', fontSize: '1.125rem', color: TEAL }}>Invite resent to {name}</h2>
        <div style={{ background: '#F0FDF4', border: '1px solid #86EFAC', borderRadius: 8, padding: '.6rem .75rem', marginBottom: '.75rem' }}>
          <div style={{ color: GREEN, fontSize: '.75rem', lineHeight: 1.4 }}>
            Emailed also. Previous PIN no longer works.
          </div>
        </div>

        {initialPin && (
          <div style={{ background: '#FEFCE8', border: '1px solid #FDE68A', borderRadius: 8, padding: '.75rem .875rem', marginBottom: '1rem' }}>
            <div style={{ fontSize: '.6875rem', color: GREY, textTransform: 'uppercase', letterSpacing: '.02em', fontWeight: 700, marginBottom: '.4rem' }}>
              New temporary password (one-shot backup)
            </div>
            <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
              <code style={{ background: 'white', padding: '.4rem .625rem', borderRadius: 6, fontSize: '1rem', fontWeight: 700, letterSpacing: '.15em', color: NAVY, fontFamily: MONO }}>
                {initialPin}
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
          <button type="button" onClick={onClose}
            style={{ background: TEAL, color: 'white', border: 'none', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}

// ProviderActivityModal
// -----------------------------------------------------------------------------
// Per-GP drill-down opened from the Team table's "View activity" button. Shows
// the target provider's last 30 days of consults at THIS practice: 4 stat
// cards (total/completed/avg response/avg consult length), a median-response
// highlight row (amber > 15 min, red > 30 min), and a dense recent-consults
// table in PHI-redacted shape (initials + age only — the server contract).
//
// The server-side `provider_activity` action at /api/practice-admin enforces:
//   - actor is a practice manager (from outer guard)
//   - target provider's rural_practice_id === actor's rural_practice_id
// Mismatch → 403 with "Provider is not attached to your practice". We render
// that verbatim so the user understands the row they clicked is stale
// (e.g. GP was just removed in a parallel tab).
function ProviderActivityModal({ target, practiceName, onClose }) {
  const [loading, setLoading] = useState(true)
  const [error, setError]     = useState(null)
  const [data, setData]       = useState(null)

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true); setError(null)
      try {
        const res = await apiFetch(`/api/practice-admin?action=provider_activity&provider_id=${encodeURIComponent(target.id)}`)
        if (cancelled) return
        if (res.status === 403) {
          setError('You can only view activity for GPs attached to your practice.')
          return
        }
        if (res.status === 404) {
          setError('Provider not found.')
          return
        }
        if (!res.ok) {
          let msg = `HTTP ${res.status}`
          try { const body = await res.json(); if (body?.error) msg = body.error } catch {}
          setError(msg)
          return
        }
        const body = await res.json()
        if (!cancelled) setData(body)
      } catch {
        if (!cancelled) setError('Connection error. Please try again.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [target.id])

  const provider = data?.provider || {}
  const stats    = data?.stats_30d || {}
  const recent   = Array.isArray(data?.recent_consults) ? data.recent_consults : []
  const fallbackName = `${target.first_name || ''} ${target.last_name || ''}`.trim() || 'Provider'
  const displayName  = (provider.first_name || provider.last_name)
    ? `Dr ${(provider.first_name || '').trim()} ${(provider.last_name || '').trim()}`.trim()
    : fallbackName

  // Reuse the triage queue's colour thresholds on response time: amber > 15m,
  // red > 30m. Applied to median (the more robust stat vs avg).
  const medianSec = Number.isFinite(stats.median_response_seconds) ? stats.median_response_seconds : null
  const medianMin = medianSec != null ? medianSec / 60 : null
  const medianTone = medianMin == null ? undefined
    : medianMin > 30 ? 'bad'
    : medianMin > 15 ? 'warn'
    : 'good'
  const medianColor = medianTone === 'bad' ? RED : medianTone === 'warn' ? AMBER : medianTone === 'good' ? GREEN : NAVY
  const medianBg    = medianTone === 'bad' ? '#FEE2E2' : medianTone === 'warn' ? '#FEF3C7' : medianTone === 'good' ? '#D1FAE5' : '#F1F5F9'

  function fmtSeconds(sec) {
    if (sec == null || !Number.isFinite(sec)) return '—'
    const m = Math.floor(sec / 60)
    const s = Math.round(sec % 60)
    if (m === 0) return `${s}s`
    return `${m}m ${String(s).padStart(2, '0')}s`
  }

  const rolePillLabel =
    provider.role === 'practice_admin'    ? 'Practice admin' :
    provider.role === 'practice_provider' ? 'Practice GP' :
    'Staff'
  const rolePillBg =
    provider.role === 'practice_admin'    ? '#DBEAFE' :
    provider.role === 'practice_provider' ? '#D1FAE5' :
    '#F1F5F9'
  const rolePillFg =
    provider.role === 'practice_admin'    ? '#1D4ED8' :
    provider.role === 'practice_provider' ? GREEN :
    GREY

  return (
    <div onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.4)', zIndex: 9200, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '2.5rem 1rem', overflowY: 'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: 'white', borderRadius: 10, boxShadow: '0 24px 48px rgba(0,0,0,.2)', width: '100%', maxWidth: 880, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY }}>

        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', marginBottom: '.75rem' }}>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '1.125rem', color: NAVY, fontWeight: 800, lineHeight: 1.2 }}>
              {displayName}
              <span style={{ color: GREY, fontWeight: 500, fontSize: '.875rem', marginLeft: '.5rem' }}>— last 30 days</span>
            </h2>
            <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center', marginTop: '.375rem', flexWrap: 'wrap' }}>
              <span style={{ background: rolePillBg, color: rolePillFg, padding: '1px 7px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.04em' }}>
                {rolePillLabel}
              </span>
              <span style={{ fontSize: '.6875rem', color: GREY }}>
                Last active <span style={{ fontFamily: MONO }}>{fmtLastSeen(provider.last_seen_at)}</span>
              </span>
              <span style={{ fontSize: '.6875rem', color: GREY }}>·</span>
              <span style={{ fontSize: '.6875rem', color: GREY, fontStyle: 'italic' }}>
                at {practiceName}
              </span>
            </div>
          </div>
          <button onClick={onClose} aria-label="Close"
            style={{ background: 'none', border: 'none', fontSize: '1.5rem', cursor: 'pointer', color: GREY, lineHeight: 1, padding: 0, flexShrink: 0 }}>
            ×
          </button>
        </div>

        <div style={{ fontSize: '.625rem', color: GREY, fontStyle: 'italic', marginBottom: '.625rem' }}>
          Patient identifiers are redacted. You'll see initials and age only.
        </div>

        {loading && (
          <div style={{ padding: '2rem', textAlign: 'center', color: GREY, fontSize: '.875rem' }}>
            Loading activity…
          </div>
        )}

        {!loading && error && (
          <div style={{ background: '#FEE2E2', color: RED, border: '1px solid #FCA5A5', padding: '.5rem .75rem', borderRadius: 6, fontSize: '.8125rem', marginBottom: '.75rem' }}>
            {error}
          </div>
        )}

        {!loading && !error && data && (
          <>
            {/* 4 stat cards */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 0, border: `1px solid ${BORDER}`, borderRadius: 4, overflow: 'hidden', marginBottom: '.625rem' }}>
              <OverviewStat label="Total consults" value={stats.total_consults ?? 0} sub="last 30 days" />
              <OverviewStat label="Completed"      value={stats.completed ?? 0}
                sub={stats.total_consults > 0 ? `${Math.round(((stats.completed || 0) / stats.total_consults) * 100)}% of total` : null}
                tone="good" />
              <OverviewStat label="Avg response"   value={fmtSeconds(stats.avg_response_seconds)} sub="queued → seen" />
              <OverviewStat label="Avg consult"    value={stats.avg_consult_minutes != null ? `${stats.avg_consult_minutes}m` : '—'} sub="seen → completed" />
            </div>

            {/* Median response highlight row — reuses the triage-queue
                wait-time thresholds: amber > 15m, red > 30m. */}
            <div style={{
              background: medianBg,
              border: `1px solid ${medianColor}33`,
              borderLeft: `3px solid ${medianColor}`,
              borderRadius: 4,
              padding: '.5rem .75rem',
              marginBottom: '.75rem',
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '.75rem', flexWrap: 'wrap',
            }}>
              <div>
                <div style={{ fontSize: '.625rem', color: medianColor, fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.05em' }}>
                  Median response time
                </div>
                <div style={{ fontSize: '.75rem', color: medianColor, fontWeight: 700, marginTop: 1 }}>
                  {medianTone === 'bad'  && 'Above 30-minute target — review on-call coverage.'}
                  {medianTone === 'warn' && 'Above 15 minutes — monitor coverage.'}
                  {medianTone === 'good' && 'Within target.'}
                  {medianTone == null    && 'No response-time samples in the last 30 days.'}
                </div>
              </div>
              <div style={{ fontFamily: MONO, fontSize: '1.125rem', color: medianColor, fontWeight: 800 }}>
                {medianSec != null ? fmtSeconds(medianSec) : '—'}
              </div>
            </div>

            {/* Recent consults table */}
            <div style={{ fontSize: '.6875rem', color: GREY, fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: '.375rem' }}>
              Recent consults {recent.length > 0 ? `· ${recent.length}` : ''}
            </div>
            {recent.length === 0 ? (
              <div style={{ padding: '.75rem 0', fontSize: '.8125rem', color: GREY, fontStyle: 'italic' }}>
                No consults in the last 30 days.
              </div>
            ) : (
              <DenseTable
                columns={[
                  { key: 'time',     label: 'Time',     width: '10rem' },
                  { key: 'patient',  label: 'Patient',  width: '5rem', mono: true },
                  { key: 'age',      label: 'Age',      width: '3rem' },
                  { key: 'type',     label: 'Type',     width: '7rem' },
                  { key: 'resp',     label: 'Response', width: '5rem' },
                  { key: 'dur',      label: 'Duration', width: '5rem' },
                  { key: 'status',   label: 'Status',   width: '8rem' },
                ]}
                rows={recent.map(r => {
                  const sp = statusPillStyle(r.status)
                  return {
                    key: r.id,
                    cells: {
                      time:     <span style={{ fontFamily: MONO, color: NAVY }}>{fmtQueuedAt(r.created_at)}</span>,
                      patient:  <span style={{ fontFamily: MONO, letterSpacing: '.06em', color: NAVY, fontWeight: 700 }}>{r.patient_initials || '—'}</span>,
                      age:      r.patient_age != null ? r.patient_age : '—',
                      type:     <span style={{ color: GREY }}>{(r.consult_type || '—').replace(/_/g, ' ')}</span>,
                      resp:     <span style={{ fontFamily: MONO, color: NAVY }}>{fmtSeconds(r.response_seconds)}</span>,
                      dur:      <span style={{ fontFamily: MONO, color: NAVY }}>{r.duration_minutes != null ? `${r.duration_minutes}m` : '—'}</span>,
                      status:   (
                        <span style={{ background: sp.bg, color: sp.color, padding: '1px 7px', borderRadius: 2, fontSize: '.625rem', fontWeight: 800, letterSpacing: '.05em', textTransform: 'uppercase', fontFamily: FF }}>
                          {(r.status || '—').replace(/_/g, ' ')}
                        </span>
                      ),
                    },
                  }
                })}
              />
            )}
          </>
        )}

        <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end', marginTop: '1rem' }}>
          <button type="button" onClick={onClose}
            style={{ background: TEAL, color: 'white', border: 'none', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
            Close
          </button>
        </div>
      </div>
    </div>
  )
}

// ScheduleAppointmentModal
// -----------------------------------------------------------------------------
// Receptionist-style manual booking for a practice-scoped scheduled_gp consult.
// No pre-built slot list — the practice admin types the slot because their real
// schedule still lives in Medtech. Picks a GP from the practice's own team (we
// filter team to providers the practice admin can legitimately schedule).
// Submit flow:
//   1. POST /api/admin-practices create_scheduled_appointment
//   2. On 201, close + toast + reload so the row appears in the dashboard
//   3. On 409 (double-book), show the server's message inline so they pick a
//      different time without losing the form
function ScheduleAppointmentModal({ practiceId, practiceName, providers, onClose, onCreated }) {
  // Filter to active practice GPs (is_provider). Practice admins can't take
  // consults so showing them in the picker would guarantee a bad book.
  const practiceProviders = (providers || []).filter(p => p.is_provider)

  const [providerId, setProviderId] = useState(practiceProviders[0]?.id || '')
  // Week anchor: Monday of the visible week in NZ-local YYYY-MM-DD. Clicking
  // « / » arrows shifts by 7 days. Default = Monday of the current week.
  const [weekStart, setWeekStart] = useState(() => mondayOfCurrentNzWeek())
  // Slot-grid granularity, user-controlled per-session. 15 is the standard
  // GP consult length; offer 10/20/30 so a practice that books longer (or
  // shorter acute) can match their Medtech layout.
  const [granularity, setGranularity] = useState(15)
  // Business hours. Fixed 08:00-18:00 for now — can lift to practice config
  // later if SouthLink practices request.
  const HOUR_START = 8
  const HOUR_END   = 18
  // Selected slot: { dateIso: 'YYYY-MM-DD', time: 'HH:mm' } or null.
  const [selected, setSelected] = useState(null)
  // Map of ISO slot_start → booked-status for the current (provider, week).
  // Populated by the useEffect below.
  const [bookedSlots, setBookedSlots] = useState(new Map())
  const [loadingGrid, setLoadingGrid] = useState(false)

  const [duration, setDuration] = useState(15)
  const [first, setFirst] = useState('')
  const [last, setLast]   = useState('')
  const [dob, setDob]     = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [err, setErr]       = useState(null)

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  // Fetch booked slots every time the (provider, week) pair changes.
  useEffect(() => {
    if (!providerId || !weekStart) { setBookedSlots(new Map()); return }
    let cancelled = false
    setLoadingGrid(true)
    ;(async () => {
      try {
        const res = await apiFetch(`/api/practice-admin?action=provider_week_appointments&provider_id=${providerId}&week_start=${weekStart}`)
        if (cancelled) return
        if (!res.ok) { setBookedSlots(new Map()); return }
        const body = await res.json()
        const m = new Map()
        for (const a of body?.appointments || []) {
          // Mark every slot between slot_start and slot_end as booked (in case
          // a 30-min appointment overlaps two 15-min cells in the grid).
          const start = new Date(a.slot_start).getTime()
          const end   = new Date(a.slot_end   || a.slot_start).getTime()
          for (let t = start; t < end; t += granularity * 60_000) {
            m.set(new Date(t).toISOString(), a.booking_status || 'confirmed')
          }
        }
        if (!cancelled) setBookedSlots(m)
      } finally {
        if (!cancelled) setLoadingGrid(false)
      }
    })()
    return () => { cancelled = true }
  }, [providerId, weekStart, granularity])

  const canSubmit = providerId && selected && first.trim() && last.trim() && dob && phone.trim() && reason.trim() && !saving

  async function submit(e) {
    e?.preventDefault?.()
    if (!canSubmit) return
    setSaving(true); setErr(null)
    try {
      // Compose NZ-local ISO (+12:00). See write-up in the other submit path
      // for the DST caveat — server just stores the instant, so drift on the
      // DST boundary day is at most 1h and practices rarely schedule across it.
      const slotIsoLocal = `${selected.dateIso}T${selected.time}:00+12:00`
      const body = {
        action: 'create_scheduled_appointment',
        practice_id: practiceId,
        provider_id: providerId,
        slot_start: slotIsoLocal,
        duration_minutes: Number(duration) || 15,
        patient_first_name: first.trim(),
        patient_last_name:  last.trim(),
        patient_dob:        dob,
        patient_phone:      phone.trim(),
        patient_email:      email.trim() || undefined,
        reason:             reason.trim(),
      }
      const res = await apiFetch('/api/admin-practices', { method: 'POST', body: JSON.stringify(body) })
      if (res.status === 201 || res.ok) {
        onCreated()
        return
      }
      const respBody = await res.json().catch(() => ({}))
      setErr(respBody.error || `HTTP ${res.status}`)
    } catch (e2) {
      setErr(e2.message || 'Network error')
    } finally {
      setSaving(false)
    }
  }

  // Grid geometry — recomputed when granularity or business hours change.
  const grid = useMemo(() => {
    const days = []
    const [y, m, d] = weekStart.split('-').map(Number)
    for (let i = 0; i < 7; i++) {
      const dt = new Date(Date.UTC(y, m - 1, d + i))
      const iso = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
      days.push({
        dateIso: iso,
        label: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][i],
        dayNum: dt.getUTCDate(),
        month: ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][dt.getUTCMonth()],
      })
    }
    const times = []
    for (let h = HOUR_START; h < HOUR_END; h++) {
      for (let min = 0; min < 60; min += granularity) {
        times.push(`${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`)
      }
    }
    return { days, times }
  }, [weekStart, granularity])

  function shiftWeek(deltaDays) {
    const [y, m, d] = weekStart.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d + deltaDays))
    setWeekStart(`${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`)
    setSelected(null)
  }

  // Compare a slot to "now in NZ" so past cells render greyed out. We compare
  // instants: build the slot's UTC ms from +12:00 assumption, compare to Date.now().
  const nowMs = Date.now()
  function slotIsPast(dateIso, time) {
    return Date.parse(`${dateIso}T${time}:00+12:00`) < nowMs
  }
  function slotKey(dateIso, time) {
    return new Date(`${dateIso}T${time}:00+12:00`).toISOString()
  }

  return (
    <div onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.4)', zIndex: 9000, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '2rem 1rem', overflowY: 'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: 'white', borderRadius: 12, boxShadow: '0 24px 48px rgba(0,0,0,.2)', width: '100%', maxWidth: 960, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '.75rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.125rem', color: TEAL }}>Schedule appointment — {practiceName}</h2>
          <button onClick={onClose} aria-label="Close"
            style={{ background: 'none', border: 'none', fontSize: '1.25rem', cursor: 'pointer', color: GREY, lineHeight: 1 }}>×</button>
        </div>

        {practiceProviders.length === 0 ? (
          <div style={{ background: '#FEF3C7', border: '1px solid #FDE68A', borderRadius: 6, padding: '.75rem', fontSize: '.8125rem', color: '#92400E' }}>
            You have no practice GPs yet. Invite one from the Team section before scheduling.
          </div>
        ) : (
          <form onSubmit={submit}>
            <div style={{ color: GREY, fontSize: '.75rem', marginBottom: '.75rem' }}>
              Pick a GP and click a free slot. The patient gets an SMS with a join link. This only creates the Tere-side record — your Medtech calendar is not updated.
            </div>

            {/* Controls row: GP picker, week nav, granularity */}
            <div style={{ display: 'grid', gridTemplateColumns: '1.8fr 1.2fr 1fr', gap: '.5rem', marginBottom: '.5rem', alignItems: 'end' }}>
              <label>
                <div style={labelStyle}>GP</div>
                <select value={providerId} onChange={e => { setProviderId(e.target.value); setSelected(null) }} required style={inputStyle}>
                  {practiceProviders.map(p => (
                    <option key={p.id} value={p.id}>
                      Dr {[p.first_name, p.last_name].filter(Boolean).join(' ').trim() || '(unnamed)'}
                    </option>
                  ))}
                </select>
              </label>
              <div>
                <div style={labelStyle}>Week</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '.25rem' }}>
                  <button type="button" onClick={() => shiftWeek(-7)}
                    style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 4, padding: '.4rem .5rem', cursor: 'pointer', fontFamily: FF, color: NAVY }}>‹</button>
                  <div style={{ flex: 1, textAlign: 'center', fontSize: '.8125rem', fontWeight: 600, color: NAVY, fontFamily: MONO }}>
                    {grid.days[0].month} {grid.days[0].dayNum}–{grid.days[6].dayNum}
                  </div>
                  <button type="button" onClick={() => shiftWeek(7)}
                    style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 4, padding: '.4rem .5rem', cursor: 'pointer', fontFamily: FF, color: NAVY }}>›</button>
                </div>
              </div>
              <label>
                <div style={labelStyle}>Slot size</div>
                <select value={granularity} onChange={e => { setGranularity(Number(e.target.value)); setSelected(null) }} style={inputStyle}>
                  <option value={10}>10 min</option>
                  <option value={15}>15 min</option>
                  <option value={20}>20 min</option>
                  <option value={30}>30 min</option>
                </select>
              </label>
            </div>

            {/* Week grid. Header row + scrollable time body. */}
            <div style={{ border: `1px solid ${BORDER}`, borderRadius: 6, overflow: 'hidden', marginBottom: '.75rem' }}>
              {/* Header row — sticky inside the scroll wrapper */}
              <div style={{ display: 'grid', gridTemplateColumns: '48px repeat(7, 1fr)', background: SOFT, borderBottom: `1px solid ${BORDER}`, fontSize: '.6875rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em', color: GREY }}>
                <div style={{ padding: '.4rem', textAlign: 'center' }}></div>
                {grid.days.map(d => (
                  <div key={d.dateIso} style={{ padding: '.4rem', textAlign: 'center', borderLeft: `1px solid ${BORDER}` }}>
                    <div>{d.label}</div>
                    <div style={{ color: NAVY, fontSize: '.75rem', fontFamily: MONO, marginTop: 1 }}>{d.dayNum}</div>
                  </div>
                ))}
              </div>
              {/* Body — scrollable */}
              <div style={{ maxHeight: '48vh', overflowY: 'auto' }}>
                {loadingGrid && (
                  <div style={{ padding: '.75rem', fontSize: '.75rem', color: GREY, textAlign: 'center' }}>Loading…</div>
                )}
                {grid.times.map((t, rowIx) => (
                  <div key={t} style={{ display: 'grid', gridTemplateColumns: '48px repeat(7, 1fr)', borderBottom: rowIx === grid.times.length - 1 ? 'none' : `1px solid ${BORDER}`, minHeight: 24 }}>
                    <div style={{ padding: '2px 4px', fontSize: '.625rem', color: GREY, fontFamily: MONO, textAlign: 'right', lineHeight: '20px' }}>{t.endsWith(':00') ? t : ''}</div>
                    {grid.days.map(d => {
                      const key = slotKey(d.dateIso, t)
                      const isPast = slotIsPast(d.dateIso, t)
                      const isBooked = bookedSlots.has(key)
                      const isSelected = selected && selected.dateIso === d.dateIso && selected.time === t
                      let bg = 'white', color = NAVY, cursor = 'pointer', label = ''
                      if (isPast)    { bg = '#F8FAFC'; color = '#CBD5E1'; cursor = 'not-allowed' }
                      if (isBooked)  { bg = '#FEE2E2'; color = '#991B1B'; cursor = 'not-allowed'; label = 'BKD' }
                      if (isSelected){ bg = TEAL;      color = 'white';    cursor = 'pointer';    label = '✓' }
                      return (
                        <button key={d.dateIso + t} type="button"
                          disabled={isPast || isBooked}
                          onClick={() => setSelected({ dateIso: d.dateIso, time: t })}
                          style={{
                            background: bg, color, cursor,
                            border: 'none',
                            borderLeft: `1px solid ${BORDER}`,
                            padding: 0, margin: 0,
                            fontSize: '.625rem', fontWeight: 700,
                            fontFamily: FF,
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                          }}
                          title={isBooked ? 'Already booked' : isPast ? 'Past' : `${d.label} ${d.dayNum} ${t}`}>
                          {label}
                        </button>
                      )
                    })}
                  </div>
                ))}
              </div>
            </div>

            {/* Selected slot + legend */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '.75rem', fontSize: '.75rem' }}>
              <div style={{ color: NAVY, fontWeight: 600 }}>
                {selected
                  ? <>Selected: <span style={{ fontFamily: MONO, color: TEAL }}>{selected.dateIso} {selected.time} NZT</span></>
                  : <span style={{ color: GREY }}>No slot selected</span>}
              </div>
              <div style={{ display: 'flex', gap: '.75rem', color: GREY, fontSize: '.6875rem' }}>
                <span><span style={{ display: 'inline-block', width: 10, height: 10, background: 'white', border: `1px solid ${BORDER}`, marginRight: 4, verticalAlign: 'middle' }}/>free</span>
                <span><span style={{ display: 'inline-block', width: 10, height: 10, background: '#FEE2E2', marginRight: 4, verticalAlign: 'middle' }}/>booked</span>
                <span><span style={{ display: 'inline-block', width: 10, height: 10, background: TEAL, marginRight: 4, verticalAlign: 'middle' }}/>selected</span>
              </div>
            </div>

            {/* Duration + patient details */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '.5rem', marginBottom: '.5rem' }}>
              <label>
                <div style={labelStyle}>Duration</div>
                <select value={duration} onChange={e => setDuration(Number(e.target.value))} style={inputStyle}>
                  <option value={10}>10 min</option>
                  <option value={15}>15 min</option>
                  <option value={20}>20 min</option>
                  <option value={30}>30 min</option>
                  <option value={45}>45 min</option>
                  <option value={60}>60 min</option>
                </select>
              </label>
              <label>
                <div style={labelStyle}>Patient first name</div>
                <input value={first} onChange={e => setFirst(e.target.value)} required style={inputStyle} />
              </label>
              <label>
                <div style={labelStyle}>Patient last name</div>
                <input value={last} onChange={e => setLast(e.target.value)} required style={inputStyle} />
              </label>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '.5rem', marginBottom: '.5rem' }}>
              <label>
                <div style={labelStyle}>DOB</div>
                <input type="date" value={dob} onChange={e => setDob(e.target.value)} required style={inputStyle} />
              </label>
              <label>
                <div style={labelStyle}>Mobile (NZ)</div>
                <input value={phone} onChange={e => setPhone(e.target.value)} placeholder="027…" required style={inputStyle} />
              </label>
              <label>
                <div style={labelStyle}>Email (optional)</div>
                <input type="email" value={email} onChange={e => setEmail(e.target.value)} style={inputStyle} />
              </label>
            </div>

            <label style={{ display: 'block', marginBottom: '.75rem' }}>
              <div style={labelStyle}>Reason for visit</div>
              <input value={reason} onChange={e => setReason(e.target.value)} required maxLength={500} placeholder="Repeat script, follow-up, etc." style={inputStyle} />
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
                {saving ? 'Scheduling…' : 'Schedule + SMS patient'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

// mondayOfCurrentNzWeek — YYYY-MM-DD of the Monday of the visible NZ week.
// Used by ScheduleAppointmentModal to anchor the grid.
function mondayOfCurrentNzWeek() {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' })
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map(p => [p.type, p.value]))
  const weekdayMap = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }
  const offset = weekdayMap[parts.weekday] ?? 0
  const y = Number(parts.year), m = Number(parts.month), d = Number(parts.day)
  const mondayDt = new Date(Date.UTC(y, m - 1, d - offset))
  return `${mondayDt.getUTCFullYear()}-${String(mondayDt.getUTCMonth() + 1).padStart(2, '0')}-${String(mondayDt.getUTCDate()).padStart(2, '0')}`
}

// SupportTicketModal
// -----------------------------------------------------------------------------
// Ticket form for the practice team to reach Tere. POSTs to the same admin-
// practices endpoint behind tiered authz; server fires an email to
// hello@terehealth.co.nz AND drops a row into provider_notifications so the
// Tere admin Messages inbox catches it if the email is delayed.
function SupportTicketModal({ practiceId, practiceName, onClose, onSent }) {
  const [subject, setSubject] = useState('')
  const [message, setMessage] = useState('')
  const [saving, setSaving]   = useState(false)
  const [err, setErr]         = useState(null)

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  const canSubmit = subject.trim().length >= 5 && message.trim().length >= 20 && !saving

  async function submit(e) {
    e?.preventDefault?.()
    if (!canSubmit) return
    setSaving(true); setErr(null)
    try {
      const res = await apiFetch('/api/admin-practices', {
        method: 'POST',
        body: JSON.stringify({
          action: 'submit_support_ticket',
          practice_id: practiceId,
          subject: subject.trim(),
          message: message.trim(),
        }),
      })
      if (res.ok) { onSent(); return }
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
        style={{ background: 'white', borderRadius: 12, boxShadow: '0 24px 48px rgba(0,0,0,.2)', width: '100%', maxWidth: 480, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '.75rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.125rem', color: TEAL }}>Contact Tere support</h2>
          <button onClick={onClose} aria-label="Close"
            style={{ background: 'none', border: 'none', fontSize: '1.25rem', cursor: 'pointer', color: GREY, lineHeight: 1 }}>×</button>
        </div>

        <form onSubmit={submit}>
          <div style={{ color: GREY, fontSize: '.75rem', marginBottom: '.75rem' }}>
            Sends your message to hello@terehealth.co.nz. We'll reply by email. For urgent clinical issues, please also call — this form is for non-urgent support.
          </div>

          <label style={{ display: 'block', marginBottom: '.5rem' }}>
            <div style={labelStyle}>Subject</div>
            <input value={subject} onChange={e => setSubject(e.target.value)} required minLength={5} maxLength={120} placeholder={`e.g. Patient can't join video call`} style={inputStyle} />
          </label>

          <label style={{ display: 'block', marginBottom: '.75rem' }}>
            <div style={labelStyle}>Message</div>
            <textarea value={message} onChange={e => setMessage(e.target.value)} required minLength={20} maxLength={5000} rows={6}
              placeholder={`What happened, when, and what you've already tried. Include patient initials + consult ID if relevant (please avoid full names here).`}
              style={{ ...inputStyle, resize: 'vertical', fontFamily: FF }} />
            <div style={{ fontSize: '.6875rem', color: GREY, marginTop: 2 }}>
              {message.trim().length} / 5000 characters
            </div>
          </label>

          {err && (
            <div style={{ background: '#FEE2E2', color: RED, border: '1px solid #FCA5A5', padding: '.5rem .75rem', borderRadius: 6, fontSize: '.8125rem', marginBottom: '.75rem' }}>
              {err}
            </div>
          )}

          <div style={{ fontSize: '.6875rem', color: GREY, marginBottom: '.75rem', fontStyle: 'italic' }}>
            From: {practiceName}
          </div>

          <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end' }}>
            <button type="button" onClick={onClose}
              style={{ background: 'white', color: NAVY, border: `1px solid ${BORDER}`, padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
              Cancel
            </button>
            <button type="submit" disabled={!canSubmit}
              style={{ background: canSubmit ? TEAL : '#CBD5E1', color: 'white', border: 'none', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: saving ? 'wait' : (canSubmit ? 'pointer' : 'default'), fontFamily: FF, fontSize: '.8125rem' }}>
              {saving ? 'Sending…' : 'Send'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

const labelStyle = { fontSize: '.75rem', fontWeight: 600, color: GREY, textTransform: 'uppercase', marginBottom: '.25rem', letterSpacing: '.02em' }
const inputStyle = { width: '100%', padding: '.5rem .625rem', fontSize: '.875rem', border: `1px solid ${BORDER}`, borderRadius: 6, fontFamily: FF, boxSizing: 'border-box', color: NAVY }
