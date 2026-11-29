// Patient-facing results view — Phase 3 of the Tere→full-GP-PMS build.
// Providers already see labs + imaging in the chart via ClinicianPatient;
// this page closes the patient-side gap that every ManageMyHealth /
// Konnect / Health365 patient in NZ expects.
//
// Auth: magic-link email token → /api/patient-portal verify sets a
// session in sessionStorage under 'tere_patient_session'. We read it
// here and send the token as x-patient-token on both GETs — same
// pattern as MyMedications.jsx (shipped 2026-11-27).
//
// Reads (patient-scoped, server validates token→patient_id):
//   GET /api/lab-orders?patient_id=X          → { orders: [...] }
//   GET /api/radiology-reports?patient_id=X   → { reports: [...] }

import React, { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import AccessibilityToggle, { useAccessibilityBoot } from '../../components/patient/AccessibilityToggle'
import DobPicker from '../../components/DobPicker'

const NAVY = '#0D2B45', TEAL = '#0B6E76', FF = 'Plus Jakarta Sans, sans-serif'

// ── Fetch helpers ───────────────────────────────────────────────────────────

async function postPortal(action, body = {}) {
  const r = await fetch('/api/patient-portal', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...body }),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
  return data
}

// Patient-scoped GETs. 401 → token expired; caller redirects to portal.
async function tokenGet(url, token) {
  const r = await fetch(url, { headers: token ? { 'x-patient-token': token } : {} })
  if (r.status === 401) { const err = new Error('session_expired'); err.code = 401; throw err }
  if (r.status === 404) return null  // "no records" — caller treats as empty, not error
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
  return data
}

async function fetchLabs(patientId, token) {
  const d = await tokenGet(`/api/lab-orders?patient_id=${encodeURIComponent(patientId)}`, token)
  return d ? (d.orders || d.lab_orders || []) : []
}
async function fetchImaging(patientId, token) {
  const d = await tokenGet(`/api/radiology-reports?patient_id=${encodeURIComponent(patientId)}`, token)
  return d ? (d.reports || []) : []
}

// ── Style tokens — mirror MyMedications.jsx ─────────────────────────────────

const S = {
  page: { minHeight: '100vh', background: '#F7F5F0', fontFamily: FF, padding: '2rem 1rem' },
  card: { background: 'white', borderRadius: 14, padding: '1.5rem', maxWidth: 760, margin: '0 auto', boxShadow: '0 4px 14px rgba(13,43,69,.08)' },
  btn: { background: TEAL, color: 'white', border: 'none', padding: '.625rem 1.25rem', borderRadius: 8, fontFamily: FF, fontSize: '.9375rem', fontWeight: 700, cursor: 'pointer' },
  btn2: { background: 'white', color: NAVY, border: '1.5px solid #E2E8F0', padding: '.5rem 1rem', borderRadius: 8, fontFamily: FF, fontSize: '.875rem', fontWeight: 700, cursor: 'pointer' },
  inp: { padding: '.625rem .75rem', border: '1.5px solid #E2E8F0', borderRadius: 8, fontFamily: FF, fontSize: '.9375rem', width: '100%', boxSizing: 'border-box' },
  lbl: { display: 'block', fontSize: '.75rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase', marginBottom: 6, letterSpacing: '.05em' },
  err: { fontSize: '.8125rem', color: '#991B1B', background: '#FEE2E2', border: '1px solid #FCA5A5', padding: '.5rem .75rem', borderRadius: 6 },
  rowBox: { border: '1.5px solid #E2E8F0', borderRadius: 12, marginBottom: '.75rem', background: 'white', overflow: 'hidden' },
  rowBtn: { width: '100%', background: 'none', border: 'none', textAlign: 'left', padding: '1rem 1.125rem', cursor: 'pointer', fontFamily: FF, display: 'block' },
  rowPanel: { padding: '0 1.125rem 1.125rem', borderTop: '1px solid #F1F5F9' },
  banner: (fg, bg, bd) => ({ background: bg, border: `1px solid ${bd}`, color: fg, padding: '.5rem .75rem', borderRadius: 8, fontSize: '.8125rem', margin: '.75rem 0' }),
  dateHead: { color: '#6B7280', fontSize: '.75rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.08em', margin: '0 0 .5rem' },
  emptyBox: { background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 10, padding: '1.25rem', textAlign: 'center', color: '#374151', fontSize: '.9375rem' },
}

const nzDate = (iso) => { if (!iso) return ''; try { return new Date(iso).toLocaleDateString('en-NZ', { timeZone: 'Pacific/Auckland', day: '2-digit', month: 'short', year: 'numeric' }) } catch { return String(iso) } }
const nzDateTime = (iso) => { if (!iso) return ''; try { return new Date(iso).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) } catch { return String(iso) } }
const truncate = (s, n = 120) => { const str = String(s || ''); return str.length > n ? str.slice(0, n) + '…' : str }

// ── Status pills ────────────────────────────────────────────────────────────

const PILLS = {
  pending:  { bg: '#F1F5F9', fg: '#334155', bd: '#CBD5E1' },
  resulted: { bg: '#DBEAFE', fg: '#1E40AF', bd: '#93C5FD' },
  reviewed: { bg: '#DCFCE7', fg: '#166534', bd: '#86EFAC' },
  flagged:  { bg: '#FEE2E2', fg: '#991B1B', bd: '#FCA5A5' },
  archived: { bg: '#F8FAFC', fg: '#6B7280', bd: '#E2E8F0' },
}
const Pill = ({ tone, children }) => {
  const p = PILLS[tone] || PILLS.pending
  return <span style={{ display: 'inline-block', padding: '.1875rem .5rem', borderRadius: 999, background: p.bg, color: p.fg, border: `1px solid ${p.bd}`, fontSize: '.6875rem', fontWeight: 700, letterSpacing: '.03em', textTransform: 'uppercase', whiteSpace: 'nowrap' }}>{children}</span>
}

// server lab `status` ∈ {draft,sent,resulted,cancelled}; `reviewed_at` means a
// provider has eyeballed the ORU. "flagged" layers on top if any value is abnormal.
function labStatus(o) {
  if (o.status === 'cancelled') return { label: 'Cancelled', tone: 'archived' }
  const flagged = !!(o.has_abnormal || o.is_flagged || (Array.isArray(o.result_values) && o.result_values.some(v => ['H', 'L', 'HH', 'LL', 'A'].includes(v?.flag))))
  if (flagged) return { label: 'Flagged', tone: 'flagged' }
  if (o.reviewed_at) return { label: 'Reviewed by GP', tone: 'reviewed' }
  if (o.status === 'resulted' || o.resulted_at) return { label: 'Resulted', tone: 'resulted' }
  return { label: 'Pending', tone: 'pending' }
}
function imagingStatus(r) {
  if (r.status === 'archived') return { label: 'Archived', tone: 'archived' }
  if (r.status === 'reviewed' || r.reviewed_at) return { label: 'Reviewed by GP', tone: 'reviewed' }
  if (r.status === 'matched' || r.reported_at) return { label: 'Reported', tone: 'resulted' }
  return { label: 'Pending', tone: 'pending' }
}

// Per-test flag icon from HL7-style flag codes. Normal → no icon (reduces clutter).
function valueFlag(flag) {
  if (flag === 'HH' || flag === 'LL' || flag === 'A') return { icon: '!', label: 'Critical — call your GP', fg: '#991B1B', bg: '#FEE2E2' }
  if (flag === 'H') return { icon: '↑', label: 'High',  fg: '#9A3412', bg: '#FFEDD5' }
  if (flag === 'L') return { icon: '↓', label: 'Low',   fg: '#1E40AF', bg: '#DBEAFE' }
  return null
}

// ── Shared expand-card shell (used by both lab + imaging rows) ──────────────

function ExpandCard({ id, prefix, title, subtitle, pill, preview, open, onToggle, children }) {
  const headerId = `${prefix}-${id}-h`, panelId = `${prefix}-${id}-p`
  return (
    <div style={S.rowBox}>
      <button id={headerId} onClick={onToggle} aria-expanded={open} aria-controls={panelId} style={S.rowBtn}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '.75rem', justifyContent: 'space-between' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ color: NAVY, fontWeight: 700, fontSize: '1rem', lineHeight: 1.35 }}>{title}</div>
            <div style={{ color: '#6B7280', fontSize: '.75rem', marginTop: 4 }}>{subtitle}</div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
            {pill}
            <span style={{ color: '#9CA3AF', fontSize: '.75rem' }} aria-hidden="true">{open ? '▾' : '▸'}</span>
          </div>
        </div>
        {!open && preview && <div style={{ color: '#374151', fontSize: '.8125rem', marginTop: '.5rem', lineHeight: 1.5 }}>{preview}</div>}
      </button>
      {open && <div id={panelId} role="region" aria-labelledby={headerId} style={S.rowPanel}>{children}</div>}
    </div>
  )
}

// ── Lab row content ────────────────────────────────────────────────────────

function LabCard({ order, open, onToggle }) {
  const st = labStatus(order)
  const title = Array.isArray(order.tests) && order.tests.length
    ? order.tests.slice(0, 3).join(', ') + (order.tests.length > 3 ? ` +${order.tests.length - 3} more` : '')
    : (order.tests_freetext || 'Lab test')
  const subtitle = `Ordered ${nzDate(order.sent_at || order.created_at)}${(order.ordered_by || order.provider_name) ? ` · by ${order.ordered_by || order.provider_name}` : ''}`
  const resultValues = Array.isArray(order.result_values) ? order.result_values : null

  return (
    <ExpandCard id={order.id} prefix="l" title={title} subtitle={subtitle}
      pill={<Pill tone={st.tone}>{st.label}</Pill>}
      preview={order.result_summary ? truncate(order.result_summary) : null}
      open={open} onToggle={onToggle}>
      {order.reviewed_at && (
        <div style={S.banner('#166534', '#F0FDF4', '#86EFAC')}>
          ✓ Reviewed by {order.reviewed_by_name || 'your Tere GP'} on {nzDate(order.reviewed_at)}
        </div>
      )}
      {st.tone === 'flagged' && (
        <div style={S.banner('#991B1B', '#FEE2E2', '#FCA5A5')}>
          One or more values are outside the normal range. If marked critical, please call your GP.
        </div>
      )}
      {order.result_summary && (
        <div style={{ marginTop: '.75rem' }}>
          <div style={S.lbl}>Summary</div>
          <div style={{ color: '#111827', fontSize: '.875rem', lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{order.result_summary}</div>
        </div>
      )}
      {resultValues && resultValues.length > 0 && (
        <div style={{ marginTop: '1rem' }}>
          <div style={S.lbl}>Individual results</div>
          <div style={{ border: '1px solid #F1F5F9', borderRadius: 8 }}>
            {resultValues.map((v, i) => {
              const f = valueFlag(v.flag)
              return (
                <div key={`${v.name}-${i}`} style={{ display: 'grid', gridTemplateColumns: '1.3fr 1fr auto', gap: 8, padding: '.375rem .5rem', borderBottom: '1px solid #F1F5F9', alignItems: 'center', fontSize: '.8125rem' }}>
                  <span style={{ color: NAVY }}>{v.name}</span>
                  <span style={{ color: '#374151' }}>
                    <strong>{v.value}</strong>{v.unit ? ` ${v.unit}` : ''}
                    {v.ref_range && <span style={{ color: '#6B7280', marginLeft: 6, fontSize: '.6875rem' }}>(ref {v.ref_range})</span>}
                  </span>
                  {f
                    ? <span aria-label={f.label} title={f.label} style={{ padding: '.0625rem .375rem', borderRadius: 4, background: f.bg, color: f.fg, fontWeight: 700, fontSize: '.75rem' }}>{f.icon} {f.label}</span>
                    : <span style={{ color: '#9CA3AF', fontSize: '.6875rem' }}>normal</span>}
                </div>
              )
            })}
          </div>
        </div>
      )}
      <div style={{ marginTop: '1rem', display: 'flex', flexWrap: 'wrap', gap: '.5rem', fontSize: '.75rem', color: '#6B7280' }}>
        {order.resulted_at && <span>Resulted {nzDateTime(order.resulted_at)}</span>}
        {order.billing_type && <span>· Billing: {order.billing_type}</span>}
      </div>
      {(order.linked_hl7_message_id || order.pdf_url) && (
        <div style={{ marginTop: '1rem' }}>
          {order.pdf_url
            ? <a href={order.pdf_url} target="_blank" rel="noopener noreferrer" style={{ ...S.btn2, display: 'inline-block', textDecoration: 'none' }}>Download the lab PDF</a>
            : <span style={{ fontSize: '.75rem', color: '#6B7280' }}>Full report filed in your record. Ask your Tere GP if you need a copy.</span>}
        </div>
      )}
    </ExpandCard>
  )
}

// ── Imaging row content ─────────────────────────────────────────────────────

function ImagingCard({ report, open, onToggle }) {
  const st = imagingStatus(report)
  // Column names match radiology_reports schema (supabase/2026-07-25_imaging_records.sql):
  // study_type, body_part, clinical_impression, sender_name, received_at.
  const title = [report.study_type, report.body_part].filter(Boolean).join(' · ') || 'Imaging report'
  const subtitle = `Received ${nzDate(report.received_at)}${report.sender_name ? ` · ${report.sender_name}` : ''}`
  const pdfUrl = report.linked_pdf_url || report.pdf_url

  return (
    <ExpandCard id={report.id} prefix="r" title={title} subtitle={subtitle}
      pill={<Pill tone={st.tone}>{st.label}</Pill>}
      preview={report.clinical_impression ? truncate(report.clinical_impression) : null}
      open={open} onToggle={onToggle}>
      {report.reviewed_at && (
        <div style={S.banner('#166534', '#F0FDF4', '#86EFAC')}>
          ✓ Reviewed by your Tere GP on {nzDate(report.reviewed_at)}
        </div>
      )}
      {report.clinical_impression ? (
        <div style={{ marginTop: '.75rem' }}>
          <div style={S.lbl}>Impression</div>
          <div style={{ color: '#111827', fontSize: '.875rem', lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{report.clinical_impression}</div>
        </div>
      ) : (
        <div style={{ marginTop: '.75rem', color: '#6B7280', fontSize: '.8125rem' }}>
          The report has been filed to your record. Ask your Tere GP for a full written summary if you'd like one.
        </div>
      )}
      {pdfUrl && (
        <div style={{ marginTop: '1rem' }}>
          <a href={pdfUrl} target="_blank" rel="noopener noreferrer" style={{ ...S.btn2, display: 'inline-block', textDecoration: 'none' }}>View report PDF</a>
        </div>
      )}
    </ExpandCard>
  )
}

// ── Grouping by date (day-granularity, most recent first) ───────────────────

function groupByDate(items, dateKey) {
  const buckets = new Map()
  for (const it of items) {
    const raw = it[dateKey] || it.resulted_at || it.reported_at || it.sent_at || it.received_at || it.created_at
    const d = raw ? new Date(raw) : null
    const key = d && !isNaN(d) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : 'unknown'
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(it)
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([key, rows]) => ({ key, label: key === 'unknown' ? 'Undated' : nzDate(`${key}T00:00:00+13:00`), rows }))
}

// ── Main page ───────────────────────────────────────────────────────────────

export default function MyResults() {
  useAccessibilityBoot()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const tokenFromUrl = params.get('token')

  // sessionStorage handoff from /patient/portal — same key MyMedications uses.
  const handoff = (() => {
    try {
      const raw = sessionStorage.getItem('tere_patient_session')
      if (!raw) return null
      const s = JSON.parse(raw)
      if (!s?.token || !s?.patient?.id) return null
      if (s.expires_at && new Date(s.expires_at) < new Date()) return null
      return s
    } catch { return null }
  })()

  const [phase, setPhase] = useState(tokenFromUrl ? 'verifying' : (handoff ? 'signed_in' : 'request'))
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [session, setSession] = useState(handoff || null)
  const [email, setEmail] = useState('')
  const [dob, setDob] = useState('')
  const [tab, setTab] = useState('labs')  // 'labs' | 'imaging'
  const [labs, setLabs] = useState([])
  const [imaging, setImaging] = useState([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(null)
  const [expanded, setExpanded] = useState(() => new Set())

  async function loadAll(patientId, token) {
    if (!patientId) { setLoadError('We couldn\'t identify your record. Please contact support@terehealth.co.nz.'); return }
    setLoading(true); setLoadError(null)
    try {
      const [l, i] = await Promise.all([fetchLabs(patientId, token), fetchImaging(patientId, token)])
      setLabs(l); setImaging(i)
    } catch (e) {
      if (e.code === 401) {
        try { sessionStorage.removeItem('tere_patient_session') } catch {}
        navigate('/patient/portal?expired=1')
        return
      }
      setLoadError('Could not load your results. Please try again or contact support@terehealth.co.nz.')
    }
    setLoading(false)
  }

  // Verify magic-link token on mount.
  useEffect(() => {
    if (!tokenFromUrl) return
    let cancelled = false
    ;(async () => {
      try {
        const data = await postPortal('verify', { token: tokenFromUrl })
        if (cancelled) return
        setSession(data); setPhase('signed_in')
        params.delete('token'); setParams(params, { replace: true })
        await loadAll(data.patient?.id, data.token)
      } catch (e) {
        if (cancelled) return
        setError(e.message); setPhase('error')
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenFromUrl])

  // Handoff path (no ?token=, sessionStorage had a live session).
  useEffect(() => {
    if (tokenFromUrl) return
    if (phase !== 'signed_in' || !session?.patient?.id) return
    loadAll(session.patient.id, session.token)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function requestLink(e) {
    e?.preventDefault?.()
    setError(null)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) { setError('Please enter your date of birth so we can confirm it\'s you.'); return }
    try {
      const data = await postPortal('request', { email: email.trim(), dob })
      setMessage(data.message); setPhase('sent')
    } catch (e) { setError(e.message) }
  }

  const toggleExpanded = (id) => setExpanded(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })

  const onTabKey = (e) => {
    if (e.key === 'ArrowRight') setTab('imaging')
    else if (e.key === 'ArrowLeft') setTab('labs')
  }

  const labsGrouped = useMemo(() => groupByDate(labs, 'sent_at'), [labs])
  const imagingGrouped = useMemo(() => groupByDate(imaging, 'reported_at'), [imaging])

  const tabBtn = (key, label, count) => (
    <button role="tab" id={`tab-${key}`} aria-selected={tab === key} aria-controls={`panel-${key}`}
      tabIndex={tab === key ? 0 : -1} onClick={() => setTab(key)}
      style={{
        background: 'none', border: 'none', fontFamily: FF, fontSize: '.9375rem', fontWeight: 700,
        padding: '.625rem 1rem', cursor: 'pointer',
        color: tab === key ? TEAL : '#6B7280',
        borderBottom: tab === key ? `2px solid ${TEAL}` : '2px solid transparent',
        marginBottom: -2,
      }}>{label}{count > 0 ? ` (${count})` : ''}</button>
  )

  return (
    <div style={S.page}>
      <div style={S.card}>
        <div style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
          <div>
            <div style={{ fontFamily: 'Georgia, serif', fontStyle: 'italic', color: TEAL, fontSize: '1.5rem' }}>Tere Health</div>
            <div style={{ fontSize: '.75rem', color: '#6B7280', letterSpacing: '.1em', textTransform: 'uppercase' }}>My results</div>
          </div>
          <AccessibilityToggle />
        </div>

        {phase === 'request' && (
          <>
            <h1 style={{ color: NAVY, fontSize: '1.5rem', margin: 0 }}>Your test and imaging results</h1>
            <p style={{ color: '#374151', fontSize: '.9375rem', lineHeight: 1.6, margin: '1rem 0' }}>
              Sign in to see the lab and imaging results on file with Tere Health. We'll send you a one-time sign-in link that works for 30 minutes.
            </p>
            <form onSubmit={requestLink}>
              <label style={S.lbl} htmlFor="results-email">Email</label>
              <input id="results-email" type="email" required value={email} onChange={e => setEmail(e.target.value)} style={S.inp} placeholder="you@example.com" />
              <div style={{ marginTop: '1rem' }}>
                <label style={S.lbl}>Date of birth</label>
                <DobPicker value={dob} onChange={setDob} />
              </div>
              {error && <div role="alert" style={{ ...S.err, marginTop: '.75rem' }}>{error}</div>}
              <div style={{ marginTop: '1.25rem' }}><button type="submit" style={S.btn}>Send my sign-in link</button></div>
            </form>
          </>
        )}

        {phase === 'sent' && (
          <>
            <h1 style={{ color: NAVY, fontSize: '1.25rem', margin: 0 }}>Check your email</h1>
            <p style={{ color: '#374151', fontSize: '.9375rem', lineHeight: 1.6, margin: '1rem 0' }}>
              {message || 'If that email matches a patient record, you will receive a link within a few minutes.'}
            </p>
            <p style={{ fontSize: '.8125rem', color: '#6B7280' }}>
              Didn't get an email? Check spam, and make sure the address matches the one you gave us. Otherwise contact <a href="mailto:support@terehealth.co.nz">support@terehealth.co.nz</a>.
            </p>
          </>
        )}

        {phase === 'verifying' && (
          <>
            <h1 style={{ color: NAVY, fontSize: '1.25rem', margin: 0 }}>Signing you in…</h1>
            <p style={{ color: '#6B7280', fontSize: '.9375rem', margin: '1rem 0' }}>Verifying your link.</p>
          </>
        )}

        {phase === 'error' && (
          <>
            <h1 style={{ color: '#DC2626', fontSize: '1.25rem', margin: 0 }}>Couldn't sign you in</h1>
            <p style={{ color: '#374151', fontSize: '.9375rem', lineHeight: 1.6, margin: '1rem 0' }}>{error}</p>
            <button onClick={() => { setError(null); setPhase('request') }} style={S.btn}>Request a new link</button>
          </>
        )}

        {phase === 'signed_in' && session && (
          <>
            <h1 style={{ color: NAVY, fontSize: '1.375rem', margin: 0 }}>Kia ora {session.patient?.first_name || ''}</h1>
            <p style={{ color: '#374151', fontSize: '.9375rem', lineHeight: 1.6, margin: '.5rem 0 1.25rem' }}>
              Your test and imaging results.
            </p>

            <div role="tablist" aria-label="Result types" onKeyDown={onTabKey}
              style={{ display: 'flex', gap: '.25rem', borderBottom: '2px solid #F1F5F9', marginBottom: '1.25rem' }}>
              {tabBtn('labs', 'Lab results', labs.length)}
              {tabBtn('imaging', 'Imaging', imaging.length)}
            </div>

            {loading && <p style={{ color: '#9CA3AF' }}>Loading your results…</p>}

            {loadError && (
              <div role="alert" style={{ padding: '.875rem 1rem', background: '#FEE2E2', border: '1px solid #FCA5A5', color: '#991B1B', borderRadius: 8, fontSize: '.875rem', marginBottom: '1rem' }}>
                {loadError}
                <div style={{ marginTop: '.5rem' }}>
                  <button onClick={() => loadAll(session.patient?.id, session.token)} style={{ ...S.btn2, padding: '.375rem .75rem', fontSize: '.8125rem' }}>Try again</button>
                </div>
              </div>
            )}

            {!loading && !loadError && tab === 'labs' && (
              <div role="tabpanel" id="panel-labs" aria-labelledby="tab-labs">
                {labs.length === 0 ? (
                  <div style={S.emptyBox}>No lab tests on record yet.</div>
                ) : (
                  labsGrouped.map(g => (
                    <section key={g.key} style={{ marginBottom: '1.25rem' }}>
                      <h2 style={S.dateHead}>{g.label}</h2>
                      {g.rows.map(o => (
                        <LabCard key={o.id} order={o} open={expanded.has(`l-${o.id}`)} onToggle={() => toggleExpanded(`l-${o.id}`)} />
                      ))}
                    </section>
                  ))
                )}
              </div>
            )}

            {!loading && !loadError && tab === 'imaging' && (
              <div role="tabpanel" id="panel-imaging" aria-labelledby="tab-imaging">
                {imaging.length === 0 ? (
                  <div style={S.emptyBox}>No imaging reports on record yet.</div>
                ) : (
                  imagingGrouped.map(g => (
                    <section key={g.key} style={{ marginBottom: '1.25rem' }}>
                      <h2 style={S.dateHead}>{g.label}</h2>
                      {g.rows.map(r => (
                        <ImagingCard key={r.id} report={r} open={expanded.has(`r-${r.id}`)} onToggle={() => toggleExpanded(`r-${r.id}`)} />
                      ))}
                    </section>
                  ))
                )}
              </div>
            )}

            <div style={{ marginTop: '2rem', paddingTop: '1.25rem', borderTop: '1px solid #F1F5F9', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '.5rem' }}>
              <a href="/patient/portal" style={{ color: TEAL, fontSize: '.875rem', fontWeight: 700, textDecoration: 'none' }}>← Back to patient portal</a>
              <a href="/patient/medications" style={{ color: '#6B7280', fontSize: '.8125rem', textDecoration: 'none' }}>My medications</a>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
