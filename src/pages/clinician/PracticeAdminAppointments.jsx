// Practice-manager full-page scheduled-appointments calendar.
//
// Route: /practice-admin/appointments
// Audience: practice coordinator (Jennifer) who needs a whole-practice week
// view of every GP's scheduled telehealth appointments, with click-to-cancel
// and a "+ Schedule appointment" button that reuses the modal already shipped
// on PracticeAdmin.jsx.
//
// Data contract: PHI-redacted. initials + age only; GP name is non-PHI (it's
// a staff identifier, not a patient identifier). /api/practice-admin
// action=practice_week_appointments returns every appointments_gp row for
// every practice-scoped GP in one call, joined to the shadow consultations
// row for initials + age + consult_id + status.
//
// Authz: same gate as PracticeAdmin.jsx — is_practice_manager +
// rural_practice_id. A 403 flips the gate-denied view. Cancel action POSTs
// to /api/admin-practices cancel_scheduled_appointment which re-verifies
// the consult's rural_practice_id server-side.

import React, { useState, useEffect, useMemo, useCallback } from 'react'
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

// Palette for auto-assigning each GP a distinct colour. Cycles through 8
// accent colours so up to 8 GPs render distinctly before repetition.
const GP_PALETTE = [
  { bg: '#CFFAFE', border: '#0891B2', text: '#0E7490' },
  { bg: '#FDE68A', border: '#B45309', text: '#92400E' },
  { bg: '#BBF7D0', border: '#166534', text: '#14532D' },
  { bg: '#FBCFE8', border: '#9D174D', text: '#831843' },
  { bg: '#DDD6FE', border: '#6D28D9', text: '#5B21B6' },
  { bg: '#FED7AA', border: '#9A3412', text: '#7C2D12' },
  { bg: '#BAE6FD', border: '#0369A1', text: '#075985' },
  { bg: '#E9D5FF', border: '#7C3AED', text: '#6D28D9' },
]
function paletteFor(ix) { return GP_PALETTE[ix % GP_PALETTE.length] }

function mondayOfCurrentNzWeek() {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' })
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map(p => [p.type, p.value]))
  const weekdayMap = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }
  const offset = weekdayMap[parts.weekday] ?? 0
  const y = Number(parts.year), m = Number(parts.month), d = Number(parts.day)
  const mondayDt = new Date(Date.UTC(y, m - 1, d - offset))
  return `${mondayDt.getUTCFullYear()}-${String(mondayDt.getUTCMonth() + 1).padStart(2, '0')}-${String(mondayDt.getUTCDate()).padStart(2, '0')}`
}

function fmtTimeNZ(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString('en-NZ', {
      hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Pacific/Auckland',
    })
  } catch { return '—' }
}

function fmtDateNZ(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString('en-NZ', {
      weekday: 'short', day: 'numeric', month: 'short',
      hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Pacific/Auckland',
    })
  } catch { return '—' }
}

// sessionStorage cache — mirrors PracticeAdminQueue so both pages share the
// same shell-painted-instantly UX on navigation between them.
function cachedPractice() {
  try { return JSON.parse(sessionStorage.getItem('practiceAdminCache.practice') || 'null') } catch { return null }
}
function cachedProviders() {
  try { return JSON.parse(sessionStorage.getItem('practiceAdminCache.providers') || 'null') || [] } catch { return [] }
}
function cachePractice(p)   { try { sessionStorage.setItem('practiceAdminCache.practice',   JSON.stringify(p || null)) } catch {} }
function cacheProviders(ps) { try { sessionStorage.setItem('practiceAdminCache.providers', JSON.stringify(ps || []))   } catch {} }

// Top-nav tab — same look as PracticeAdmin.jsx + PracticeAdminQueue.jsx so
// all three practice surfaces share one nav pattern.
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

export default function PracticeAdminAppointments() {
  const navigate = useNavigate()
  const cachedP  = useMemo(() => cachedPractice(), [])
  const cachedPR = useMemo(() => cachedProviders(), [])
  const [loading, setLoading]     = useState(true)
  const [gateError, setGateError] = useState(null)
  const [error, setError]         = useState(null)
  const [practice, setPractice]   = useState(cachedP)
  const [providers, setProviders] = useState(cachedPR.filter(p => p.is_provider))
  const [weekStart, setWeekStart] = useState(() => mondayOfCurrentNzWeek())
  const [appts, setAppts]         = useState([])
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [detailTarget, setDetailTarget] = useState(null)   // appointment row
  const [cancelBusy, setCancelBusy]     = useState(false)
  const [toast, setToast]         = useState(null)
  const [reloadTick, setReloadTick] = useState(0)

  const handleSignOut = () => { providerLogout(); navigate('/clinician') }

  function showToast(text, ms = 3000) {
    setToast(text)
    setTimeout(() => setToast(null), ms)
  }

  // Map provider_id → palette index so each GP's appointments share a colour
  // across the whole week. Stable per-session.
  const providerColorIx = useMemo(() => {
    const m = new Map()
    providers.forEach((p, i) => m.set(p.id, i))
    return m
  }, [providers])

  // Initial boot. Summary + providers fetched once; appts re-fetched every
  // time the week changes.
  useEffect(() => {
    let cancelled = false
    async function boot() {
      setLoading(true); setError(null); setGateError(null)
      try {
        const [sRes, pRes] = await Promise.all([
          apiFetch('/api/practice-admin?action=summary'),
          apiFetch('/api/practice-admin?action=providers'),
        ])
        if (sRes.status === 403 || pRes.status === 403) {
          if (!cancelled) setGateError('Access denied — this view is for practice managers only.')
          return
        }
        if (!sRes.ok || !pRes.ok) {
          if (!cancelled) setError('Could not load practice data.')
          return
        }
        const [s, p] = await Promise.all([sRes.json(), pRes.json()])
        if (cancelled) return
        const freshPractice  = s?.practice || null
        const freshProviders = Array.isArray(p?.providers) ? p.providers : []
        setPractice(freshPractice)
        setProviders(freshProviders.filter(pp => pp.is_provider))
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

  // Week appointments — reloaded every time the week changes or the user
  // bumps reloadTick (after a Cancel / after a Schedule).
  useEffect(() => {
    let cancelled = false
    async function loadWeek() {
      try {
        const res = await apiFetch(`/api/practice-admin?action=practice_week_appointments&week_start=${weekStart}`)
        if (cancelled) return
        if (!res.ok) { setAppts([]); return }
        const body = await res.json()
        if (!cancelled) setAppts(Array.isArray(body?.appointments) ? body.appointments : [])
      } catch { /* swallow */ }
    }
    loadWeek()
    return () => { cancelled = true }
  }, [weekStart, reloadTick])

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
    return { days }
  }, [weekStart])

  // Bucket appointments by NZ-local day. For each appt: parse slot_start,
  // format to NZ date yyyy-mm-dd, bucket under that key. This means a
  // 1:30am Monday NZT slot that stored as Sunday UTC still shows under Mon.
  const apptsByDay = useMemo(() => {
    const byDay = new Map()
    for (const d of grid.days) byDay.set(d.dateIso, [])
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit' })
    for (const a of appts) {
      const key = fmt.format(new Date(a.slot_start))
      if (byDay.has(key)) byDay.get(key).push(a)
    }
    // Sort each day by slot_start ascending.
    for (const arr of byDay.values()) arr.sort((x, y) => Date.parse(x.slot_start) - Date.parse(y.slot_start))
    return byDay
  }, [grid.days, appts])

  function shiftWeek(delta) {
    const [y, m, d] = weekStart.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d + delta))
    setWeekStart(`${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`)
  }

  const cancelAppointment = useCallback(async () => {
    if (!detailTarget || !practice?.id) return
    setCancelBusy(true)
    try {
      const res = await apiFetch('/api/admin-practices', {
        method: 'POST',
        body: JSON.stringify({
          action: 'cancel_scheduled_appointment',
          practice_id: practice.id,
          consultation_id: detailTarget.consultation_id,
        }),
      })
      if (res.ok) {
        setDetailTarget(null)
        showToast('Appointment cancelled')
        setReloadTick(t => t + 1)
      } else {
        const body = await res.json().catch(() => ({}))
        showToast(body?.error || `Could not cancel (HTTP ${res.status})`, 5000)
      }
    } catch {
      showToast('Network error — try again')
    } finally {
      setCancelBusy(false)
    }
  }, [detailTarget, practice])

  if (gateError) {
    return (
      <div style={{ minHeight: '100dvh', background: '#F0F2F5', fontFamily: FF, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
        <div style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 10, padding: '1.75rem', maxWidth: 420, width: '100%', textAlign: 'center' }}>
          <div style={{ fontSize: '1.05rem', fontWeight: 700, color: NAVY, marginBottom: '.5rem' }}>Access denied</div>
          <div style={{ fontSize: '.875rem', color: GREY, marginBottom: '1.25rem', lineHeight: 1.5 }}>{gateError}</div>
          <button onClick={handleSignOut}
            style={{ background: TEAL, color: 'white', border: 'none', borderRadius: 6, padding: '.5rem 1.25rem', fontFamily: FF, fontWeight: 600, cursor: 'pointer' }}>Sign out</button>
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

      {scheduleOpen && practice?.id && (
        <SimpleScheduleModal
          practiceId={practice.id}
          practiceName={practice.name}
          providers={providers}
          onClose={() => setScheduleOpen(false)}
          onCreated={() => { setScheduleOpen(false); showToast('Appointment scheduled — SMS sent'); setReloadTick(t => t + 1) }}
        />
      )}

      {detailTarget && (
        <AppointmentDetailModal
          target={detailTarget}
          busy={cancelBusy}
          onClose={() => setDetailTarget(null)}
          onCancel={cancelAppointment}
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
          <span style={{ fontFamily: 'Cormorant Garamond, serif', fontStyle: 'italic', color: '#D4EEF0', fontSize: '1.2rem' }}>Tere</span>
          <span style={{ color: 'rgba(255,255,255,.4)', fontSize: '.75rem', letterSpacing: '.05em', textTransform: 'uppercase', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Appointments · {practice?.name || 'practice'}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '.375rem' }}>
          <TopNavTab label="Dashboard"    onClick={() => navigate('/practice-admin')} />
          <TopNavTab label="Triage queue" onClick={() => navigate('/practice-admin/queue')} />
          <TopNavTab label="Appointments" active onClick={() => {}} />
          <button onClick={handleSignOut}
            style={{ marginLeft: '.5rem', background: 'rgba(255,255,255,.12)', color: 'rgba(255,255,255,.95)', border: 'none', borderRadius: 4, padding: '.4rem .8rem', fontFamily: FF, fontSize: '.8125rem', cursor: 'pointer' }}>
            Sign out
          </button>
        </div>
      </nav>

      <div style={{ maxWidth: 1400, margin: '0 auto', padding: '1rem 1.25rem 3rem' }}>
        {loading && !practice && (
          <div style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 6, padding: '2rem', textAlign: 'center', color: GREY }}>
            Loading…
          </div>
        )}

        {error && !loading && (
          <div style={{ background: '#FEE2E2', color: RED, border: '1px solid #FCA5A5', padding: '.75rem', borderRadius: 6, fontSize: '.8125rem', marginBottom: '1rem' }}>
            {error}
          </div>
        )}

        {practice && (
          <>
            {/* Controls: week nav + schedule button + GP legend */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '.75rem', flexWrap: 'wrap', marginBottom: '.75rem', padding: '.625rem .75rem', background: 'white', border: `1px solid ${BORDER}`, borderRadius: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '.25rem' }}>
                <button type="button" onClick={() => shiftWeek(-7)}
                  style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 4, padding: '.4rem .625rem', cursor: 'pointer', fontFamily: FF, color: NAVY, fontWeight: 600 }}>‹ Prev</button>
                <button type="button" onClick={() => setWeekStart(mondayOfCurrentNzWeek())}
                  style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 4, padding: '.4rem .625rem', cursor: 'pointer', fontFamily: FF, color: NAVY, fontWeight: 600, fontSize: '.75rem' }}>Today</button>
                <button type="button" onClick={() => shiftWeek(7)}
                  style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 4, padding: '.4rem .625rem', cursor: 'pointer', fontFamily: FF, color: NAVY, fontWeight: 600 }}>Next ›</button>
              </div>
              <div style={{ fontFamily: MONO, color: NAVY, fontSize: '.875rem', fontWeight: 700 }}>
                {grid.days[0].month} {grid.days[0].dayNum} – {grid.days[6].month} {grid.days[6].dayNum}
              </div>

              <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '.5rem' }}>
                <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', fontSize: '.6875rem', color: GREY }}>
                  {providers.slice(0, 8).map((p, ix) => {
                    const c = paletteFor(ix)
                    return (
                      <span key={p.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <span style={{ display: 'inline-block', width: 10, height: 10, background: c.bg, borderLeft: `3px solid ${c.border}`, verticalAlign: 'middle' }}/>
                        <span style={{ color: NAVY, fontWeight: 600 }}>Dr {[p.first_name, p.last_name].filter(Boolean).join(' ').trim() || '?'}</span>
                      </span>
                    )
                  })}
                </div>
                <button type="button" onClick={() => setScheduleOpen(true)}
                  style={{ background: TEAL, color: 'white', border: 'none', borderRadius: 4, padding: '.4rem .75rem', cursor: 'pointer', fontFamily: FF, fontWeight: 700, fontSize: '.75rem', textTransform: 'uppercase', letterSpacing: '.03em' }}>
                  + Schedule appointment
                </button>
              </div>
            </div>

            {/* Week column layout — 7 columns, each column is a list of
                appointments for that day sorted by time. Empty days show a
                dotted placeholder. Each card colour-coded by GP. */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 6, background: 'white', border: `1px solid ${BORDER}`, borderRadius: 4, padding: 6 }}>
              {grid.days.map(d => {
                const rows = apptsByDay.get(d.dateIso) || []
                const isToday = d.dateIso === todayNzIso()
                return (
                  <div key={d.dateIso} style={{ background: isToday ? '#ECFDF5' : SOFT, borderRadius: 3, padding: 6, minHeight: 280, display: 'flex', flexDirection: 'column' }}>
                    <div style={{ fontSize: '.625rem', color: GREY, textTransform: 'uppercase', letterSpacing: '.04em', fontWeight: 700, marginBottom: 4, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>{d.label}</span>
                      <span style={{ background: isToday ? GREEN : '#CBD5E1', color: 'white', padding: '1px 5px', borderRadius: 2, fontSize: '.625rem' }}>{d.dayNum}</span>
                    </div>
                    {rows.length === 0 ? (
                      <div style={{ color: '#CBD5E1', fontStyle: 'italic', fontSize: '.6875rem', padding: '.5rem 0', textAlign: 'center' }}>—</div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        {rows.map(a => {
                          const c = paletteFor(providerColorIx.get(a.provider_id) ?? 0)
                          const gpInitials = (a.provider_name || '').replace(/^Dr\s+/, '').split(/\s+/).map(s => s[0] || '').join('').slice(0, 3).toUpperCase()
                          return (
                            <button key={a.appointment_id}
                              onClick={() => setDetailTarget(a)}
                              style={{
                                background: c.bg,
                                borderLeft: `3px solid ${c.border}`,
                                border: 'none', borderLeftWidth: 3, borderLeftStyle: 'solid', borderLeftColor: c.border,
                                borderRadius: 2,
                                padding: '4px 6px',
                                cursor: 'pointer',
                                textAlign: 'left',
                                fontFamily: FF,
                                color: c.text,
                              }}
                              title={`${a.provider_name} · ${fmtDateNZ(a.slot_start)}`}>
                              <div style={{ fontSize: '.6875rem', fontWeight: 700, color: NAVY, fontFamily: MONO }}>{fmtTimeNZ(a.slot_start)}</div>
                              <div style={{ fontSize: '.625rem', color: c.text, fontWeight: 700 }}>
                                {gpInitials || '?'} · <span style={{ fontFamily: MONO, letterSpacing: '.04em' }}>{a.patient_initials || '??'}</span>
                                {a.patient_age != null ? <span style={{ color: GREY }}> ({a.patient_age})</span> : null}
                              </div>
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>

            <div style={{ fontSize: '.6875rem', color: GREY, marginTop: '.5rem', fontStyle: 'italic' }}>
              Patient identifiers are redacted. You'll see initials and age only. Click an appointment to see details or cancel.
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function todayNzIso() {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit' })
  return fmt.format(new Date())
}

// AppointmentDetailModal — minimal read-only detail with a Cancel button.
function AppointmentDetailModal({ target, busy, onClose, onCancel }) {
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape' && !busy) onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose, busy])

  const isActive = !['cancelled', 'completed', 'complete', 'abandoned'].includes(String(target.consult_status || '').toLowerCase())
    && !['cancelled', 'completed', 'no_show'].includes(String(target.booking_status || '').toLowerCase())

  return (
    <div onClick={busy ? undefined : onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.4)', zIndex: 9000, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '3rem 1rem', overflowY: 'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: 'white', borderRadius: 12, boxShadow: '0 24px 48px rgba(0,0,0,.2)', width: '100%', maxWidth: 440, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY }}>
        <h2 style={{ margin: '0 0 .75rem 0', fontSize: '1.05rem', color: TEAL }}>
          Appointment · <span style={{ fontFamily: MONO, letterSpacing: '.06em' }}>{target.patient_initials || '??'}</span>
        </h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '.5rem .875rem', fontSize: '.8125rem', marginBottom: '1rem' }}>
          <Field label="When" value={fmtDateNZ(target.slot_start)} />
          <Field label="GP" value={target.provider_name || '—'} />
          <Field label="Age" value={target.patient_age != null ? target.patient_age : '—'} />
          <Field label="Status" value={(target.booking_status || target.consult_status || '—').replace(/_/g, ' ')} />
        </div>

        <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end' }}>
          <button type="button" onClick={onClose} disabled={busy}
            style={{ background: 'white', color: NAVY, border: `1px solid ${BORDER}`, padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: busy ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
            Close
          </button>
          {isActive && (
            confirming ? (
              <button type="button" onClick={onCancel} disabled={busy}
                style={{ background: RED, color: 'white', border: 'none', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 700, cursor: busy ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
                {busy ? 'Cancelling…' : 'Confirm cancel'}
              </button>
            ) : (
              <button type="button" onClick={() => setConfirming(true)} disabled={busy}
                style={{ background: 'white', color: RED, border: `1px solid ${RED}`, padding: '.5rem 1rem', borderRadius: 8, fontWeight: 700, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
                Cancel appointment
              </button>
            )
          )}
        </div>
      </div>
    </div>
  )
}

function Field({ label, value }) {
  return (
    <>
      <div style={{ color: GREY, fontWeight: 600, textTransform: 'uppercase', fontSize: '.6875rem', letterSpacing: '.03em' }}>{label}</div>
      <div style={{ color: NAVY, fontWeight: 500 }}>{value}</div>
    </>
  )
}

// SimpleScheduleModal — reuses the same create_scheduled_appointment action.
// Deliberately NOT the full week-grid picker from PracticeAdmin.jsx —
// duplicating that big component here is ~300 lines and Jennifer's already
// on a week view. This compact form lets her book when she's staring at the
// calendar and sees a gap; for richer slot discovery she returns to the
// dashboard's button which opens the grid modal.
function SimpleScheduleModal({ practiceId, practiceName, providers, onClose, onCreated }) {
  const [providerId, setProviderId] = useState(providers[0]?.id || '')
  const [date, setDate] = useState(() => todayNzIso())
  const [time, setTime] = useState('09:00')
  const [duration, setDuration] = useState(15)
  const [first, setFirst] = useState('')
  const [last, setLast]   = useState('')
  const [dob, setDob]     = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState(null)

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  const canSubmit = providerId && date && time && first.trim() && last.trim() && dob && phone.trim() && reason.trim() && !saving

  async function submit(e) {
    e?.preventDefault?.()
    if (!canSubmit) return
    setSaving(true); setErr(null)
    try {
      const res = await apiFetch('/api/admin-practices', {
        method: 'POST',
        body: JSON.stringify({
          action: 'create_scheduled_appointment',
          practice_id: practiceId,
          provider_id: providerId,
          slot_start: `${date}T${time}:00+12:00`,
          duration_minutes: Number(duration) || 15,
          patient_first_name: first.trim(),
          patient_last_name:  last.trim(),
          patient_dob: dob,
          patient_phone: phone.trim(),
          patient_email: email.trim() || undefined,
          reason: reason.trim(),
        }),
      })
      if (res.ok || res.status === 201) { onCreated(); return }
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
        style={{ background: 'white', borderRadius: 12, boxShadow: '0 24px 48px rgba(0,0,0,.2)', width: '100%', maxWidth: 520, padding: '1.25rem 1.5rem', fontFamily: FF, color: NAVY }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '.75rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.125rem', color: TEAL }}>Schedule appointment — {practiceName}</h2>
          <button onClick={onClose} aria-label="Close"
            style={{ background: 'none', border: 'none', fontSize: '1.25rem', cursor: 'pointer', color: GREY, lineHeight: 1 }}>×</button>
        </div>

        {providers.length === 0 ? (
          <div style={{ background: '#FEF3C7', border: '1px solid #FDE68A', borderRadius: 6, padding: '.75rem', fontSize: '.8125rem', color: '#92400E' }}>
            You have no practice GPs yet. Invite one from the Team section first.
          </div>
        ) : (
          <form onSubmit={submit}>
            <label style={{ display: 'block', marginBottom: '.5rem' }}>
              <div style={lbl}>GP</div>
              <select value={providerId} onChange={e => setProviderId(e.target.value)} required style={inp}>
                {providers.map(p => (
                  <option key={p.id} value={p.id}>Dr {[p.first_name, p.last_name].filter(Boolean).join(' ').trim() || '(unnamed)'}</option>
                ))}
              </select>
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '.5rem', marginBottom: '.5rem' }}>
              <label><div style={lbl}>Date</div><input type="date" value={date} onChange={e => setDate(e.target.value)} required style={inp} /></label>
              <label><div style={lbl}>Time (NZ)</div><input type="time" value={time} onChange={e => setTime(e.target.value)} required style={inp} /></label>
              <label><div style={lbl}>Duration</div>
                <select value={duration} onChange={e => setDuration(Number(e.target.value))} style={inp}>
                  <option value={10}>10 min</option>
                  <option value={15}>15 min</option>
                  <option value={20}>20 min</option>
                  <option value={30}>30 min</option>
                  <option value={45}>45 min</option>
                  <option value={60}>60 min</option>
                </select>
              </label>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.5rem', marginBottom: '.5rem' }}>
              <label><div style={lbl}>Patient first name</div><input value={first} onChange={e => setFirst(e.target.value)} required style={inp} /></label>
              <label><div style={lbl}>Patient last name</div><input value={last} onChange={e => setLast(e.target.value)} required style={inp} /></label>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.5rem', marginBottom: '.5rem' }}>
              <label><div style={lbl}>DOB</div><input type="date" value={dob} onChange={e => setDob(e.target.value)} required style={inp} /></label>
              <label><div style={lbl}>Mobile (NZ)</div><input value={phone} onChange={e => setPhone(e.target.value)} placeholder="027…" required style={inp} /></label>
            </div>
            <label style={{ display: 'block', marginBottom: '.5rem' }}>
              <div style={lbl}>Email (optional)</div>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)} style={inp} />
            </label>
            <label style={{ display: 'block', marginBottom: '.75rem' }}>
              <div style={lbl}>Reason for visit</div>
              <input value={reason} onChange={e => setReason(e.target.value)} required maxLength={500} placeholder="Repeat script, follow-up, etc." style={inp} />
            </label>

            {err && (
              <div style={{ background: '#FEE2E2', color: RED, border: '1px solid #FCA5A5', padding: '.5rem .75rem', borderRadius: 6, fontSize: '.8125rem', marginBottom: '.75rem' }}>
                {err}
              </div>
            )}

            <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end' }}>
              <button type="button" onClick={onClose}
                style={{ background: 'white', color: NAVY, border: `1px solid ${BORDER}`, padding: '.5rem 1rem', borderRadius: 8, fontWeight: 600, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>Cancel</button>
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

const lbl = { fontSize: '.6875rem', fontWeight: 700, color: GREY, textTransform: 'uppercase', marginBottom: '.25rem', letterSpacing: '.03em' }
const inp = { width: '100%', padding: '.5rem .625rem', fontSize: '.875rem', border: `1px solid ${BORDER}`, borderRadius: 6, fontFamily: FF, boxSizing: 'border-box', color: NAVY }
