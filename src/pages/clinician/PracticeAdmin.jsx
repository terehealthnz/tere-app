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
// Deliberately simpler than AdminPractices.jsx: no SubPageNavMenu (they
// only have this one page — menu'd navigation to other admin surfaces
// would be misleading). Just a header, three data sections, sign-out.

import React, { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'

const NAVY  = '#0D2B45'
const TEAL  = '#0B6E76'
const GREEN = '#065F46'
const AMBER = '#B45309'
const RED   = '#992E2E'
const GREY  = '#64748B'
const BORDER = '#E2E8F0'
const FF    = 'Plus Jakarta Sans, sans-serif'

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
    }) + ' NZT'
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
    completed: { bg: '#D1FAE5', color: GREEN },
    abandoned: { bg: '#FEE2E2', color: RED   },
    in_progress: { bg: '#DBEAFE', color: '#1D4ED8' },
    waiting:   { bg: '#FEF3C7', color: AMBER },
    draft:     { bg: '#F1F5F9', color: GREY  },
    cancelled: { bg: '#F1F5F9', color: GREY  },
    paid:      { bg: '#D1FAE5', color: GREEN },
    sent:      { bg: '#DBEAFE', color: '#1D4ED8' },
    overdue:   { bg: '#FEE2E2', color: RED   },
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

function Section({ title, right, children }) {
  return (
    <section style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 10, padding: '1.25rem 1.25rem 1rem', marginBottom: '1rem' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '.75rem', marginBottom: '.75rem' }}>
        <h2 style={{ fontSize: '.95rem', fontWeight: 700, color: NAVY, margin: 0, letterSpacing: '.02em', textTransform: 'uppercase' }}>{title}</h2>
        {right}
      </div>
      {children}
    </section>
  )
}

function StatRow({ label, value, hint }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', padding: '.5rem 0', borderBottom: `1px dashed ${BORDER}` }}>
      <div style={{ fontSize: '.875rem', color: GREY }}>{label}</div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '.5rem' }}>
        <span style={{ fontSize: '1.05rem', fontWeight: 700, color: NAVY }}>{value}</span>
        {hint ? <span style={{ fontSize: '.75rem', color: GREY }}>{hint}</span> : null}
      </div>
    </div>
  )
}

export default function PracticeAdmin() {
  const navigate = useNavigate()
  const [loading, setLoading]     = useState(true)
  const [gateError, setGateError] = useState(null)   // 403 or missing flags
  const [error, setError]         = useState(null)
  const [summary, setSummary]     = useState(null)
  const [consults, setConsults]   = useState([])
  const [team, setTeam]           = useState([])

  const handleSignOut = () => { providerLogout(); navigate('/clinician') }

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
      } catch (e) {
        if (!cancelled) setError('Connection error. Please try again.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    boot()
    return () => { cancelled = true }
  }, [])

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

  const practiceName = summary?.practice?.name || 'Your practice'
  const l30 = summary?.last_30d || {}
  const inv = summary?.last_invoice || null

  const overflowPct = (l30.total > 0 && Number.isFinite(l30.overflowed))
    ? ((l30.overflowed / l30.total) * 100).toFixed(1)
    : null

  return (
    <div style={{ minHeight: '100dvh', background: '#F0F2F5', fontFamily: FF }}>
      <nav style={{
        background: NAVY,
        padding: '.875rem 1.5rem',
        paddingTop: 'calc(.875rem + env(safe-area-inset-top, 0px))',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        position: 'sticky', top: 0, zIndex: 10,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', minWidth: 0 }}>
          <span style={{ fontFamily: 'Cormorant Garamond, serif', fontStyle: 'italic', color: '#D4EEF0', fontSize: '1.3rem', userSelect: 'none' }}>Tere</span>
          <span style={{ color: 'rgba(255,255,255,.4)', fontSize: '.8125rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {practiceName} · Manager view
          </span>
        </div>
        <button onClick={handleSignOut}
          style={{ background: 'rgba(255,255,255,.12)', color: 'rgba(255,255,255,.95)', border: 'none', borderRadius: 6, padding: '.5rem .9rem', fontFamily: FF, fontSize: '.875rem', cursor: 'pointer' }}>
          Sign out
        </button>
      </nav>

      <div style={{ maxWidth: 960, margin: '0 auto', padding: '1.5rem 1.25rem 3rem' }}>
        <p style={{ fontSize: '.875rem', color: GREY, marginBottom: '1.25rem', lineHeight: 1.5 }}>
          Your practice's activity. Patient names are redacted to protect privacy — you'll see initials and age only.
        </p>

        {loading && (
          <div style={{ background: 'white', border: `1px solid ${BORDER}`, borderRadius: 10, padding: '2rem', textAlign: 'center', color: GREY, fontSize: '.875rem' }}>
            Loading…
          </div>
        )}

        {!loading && error && (
          <div style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 10, padding: '1rem', color: RED, fontSize: '.875rem' }}>
            {error}
          </div>
        )}

        {!loading && !error && (
          <>
            <Section title="Last 30 days">
              <StatRow label="Total consults"       value={l30.total ?? '—'} />
              <StatRow label="Completed"            value={l30.completed ?? '—'} />
              <StatRow label="Overflowed to Tere"   value={l30.overflowed ?? '—'} hint={overflowPct != null ? `(${overflowPct}%)` : null} />
              <StatRow label="Abandoned"            value={l30.abandoned ?? '—'} />
              <StatRow label="Avg response time"    value={fmtMinutes(l30.avg_response_minutes)} />
            </Section>

            <Section title="Last invoice">
              {inv ? (
                <>
                  <StatRow label="Period"
                    value={`${fmtDate(inv.period_start)} – ${fmtDate(inv.period_end)}`} />
                  <StatRow label="Total" value={nzd(inv.total_cents)} />
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', padding: '.5rem 0' }}>
                    <div style={{ fontSize: '.875rem', color: GREY }}>Status</div>
                    <span style={{
                      ...(() => { const s = statusPillStyle(inv.status); return { background: s.bg, color: s.color } })(),
                      padding: '.2rem .625rem', borderRadius: 999, fontSize: '.75rem', fontWeight: 700, letterSpacing: '.03em', textTransform: 'uppercase',
                    }}>
                      {inv.status || '—'}
                    </span>
                  </div>
                </>
              ) : (
                <div style={{ padding: '.5rem 0', fontSize: '.875rem', color: GREY }}>
                  No invoices yet.
                </div>
              )}
            </Section>

            <Section title={`Recent consults${consults.length ? ` (${consults.length})` : ''}`}>
              {consults.length === 0 ? (
                <div style={{ padding: '.5rem 0', fontSize: '.875rem', color: GREY }}>
                  No consults yet.
                </div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.8125rem' }}>
                    <thead>
                      <tr style={{ textAlign: 'left', color: GREY, fontWeight: 600, fontSize: '.6875rem', letterSpacing: '.05em', textTransform: 'uppercase' }}>
                        <th style={{ padding: '.5rem .5rem .5rem 0' }}>Queued</th>
                        <th style={{ padding: '.5rem' }}>Patient</th>
                        <th style={{ padding: '.5rem' }}>Age</th>
                        <th style={{ padding: '.5rem' }}>Type</th>
                        <th style={{ padding: '.5rem' }}>Status</th>
                        <th style={{ padding: '.5rem 0 .5rem .5rem' }}>Response</th>
                      </tr>
                    </thead>
                    <tbody>
                      {consults.map(c => {
                        const start = c.created_at ? new Date(c.created_at).getTime() : null
                        const endRaw = c.completed_at || c.overflow_taken_at
                        const end   = endRaw ? new Date(endRaw).getTime() : null
                        const respMins = (start && end && end >= start) ? (end - start) / 60_000 : null
                        const sp = statusPillStyle(c.status)
                        return (
                          <tr key={c.id} style={{ borderTop: `1px solid ${BORDER}` }}>
                            <td style={{ padding: '.5rem .5rem .5rem 0', color: NAVY, whiteSpace: 'nowrap' }}>{fmtQueuedAt(c.created_at)}</td>
                            <td style={{ padding: '.5rem', color: NAVY, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', letterSpacing: '.06em' }}>
                              {c.patient_initials || '—'}
                            </td>
                            <td style={{ padding: '.5rem', color: NAVY }}>{c.patient_age != null ? c.patient_age : '—'}</td>
                            <td style={{ padding: '.5rem', color: GREY }}>{c.consult_type || '—'}</td>
                            <td style={{ padding: '.5rem' }}>
                              <span style={{ background: sp.bg, color: sp.color, padding: '.15rem .5rem', borderRadius: 999, fontSize: '.6875rem', fontWeight: 700, letterSpacing: '.02em', textTransform: 'uppercase' }}>
                                {(c.status || '—').replace(/_/g, ' ')}
                              </span>
                            </td>
                            <td style={{ padding: '.5rem 0 .5rem .5rem', color: NAVY, whiteSpace: 'nowrap' }}>
                              {fmtMinutes(respMins)}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Section>

            <Section title={`Your team${team.length ? ` (${team.length})` : ''}`}>
              {team.length === 0 ? (
                <div style={{ padding: '.5rem 0', fontSize: '.875rem', color: GREY }}>
                  No team members on file.
                </div>
              ) : (
                <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                  {team.map((p, i) => {
                    const name = `${p.first_name || ''} ${p.last_name || ''}`.trim() || '—'
                    return (
                      <li key={i} style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '.75rem', padding: '.625rem 0', borderTop: i === 0 ? 'none' : `1px solid ${BORDER}` }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: '.9375rem', fontWeight: 600, color: NAVY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {name}
                          </div>
                          <div style={{ fontSize: '.75rem', color: GREY, marginTop: 2 }}>
                            {roleLabel(p)}
                          </div>
                        </div>
                        <div style={{ fontSize: '.75rem', color: GREY, whiteSpace: 'nowrap' }}>
                          last active {fmtLastSeen(p.last_seen_at)}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </Section>
          </>
        )}
      </div>
    </div>
  )
}
