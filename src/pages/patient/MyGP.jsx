// Patient-facing "My GP" view. Phase 3 of the Tere → full-GP-PMS build.
// Shows the patient their enrolment: nominated Tere GP, PHO, concession,
// enrolment date, next annual review. If not enrolled, surfaces an inviting
// CTA to enrol (conversion surface for new-GP patients).
//
// Auth: magic-link email token → /api/patient-portal verify → session +
// patient.id, then sessionStorage handoff from /patient/portal. Mirrors
// MyMedications.jsx (same x-patient-token header pattern, same phase SM).

import React, { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import AccessibilityToggle, { useAccessibilityBoot } from '../../components/patient/AccessibilityToggle'
import DobPicker from '../../components/DobPicker'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const FF = 'Plus Jakarta Sans, sans-serif'

// ── Fetch helpers ───────────────────────────────────────────────────────────

async function postPortal(action, body = {}) {
  const r = await fetch('/api/patient-portal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...body }),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
  return data
}

async function fetchEnrolment(token) {
  const r = await fetch('/api/patient-enrolment-own', {
    headers: token ? { 'x-patient-token': token } : {},
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) {
    const err = new Error(data.error || `HTTP ${r.status}`)
    err.status = r.status
    throw err
  }
  return data.enrolment || null
}

// Phase 4: patient's own active LTC care plans. Silent-fail (returns []) so a
// transient error never breaks the headline enrolment card.
async function fetchCarePlans(token, patientId) {
  if (!token || !patientId) return []
  try {
    const r = await fetch(`/api/ltc-care-plans?patient_id=${encodeURIComponent(patientId)}`, {
      headers: { 'x-patient-token': token },
    })
    if (!r.ok) return []
    const data = await r.json().catch(() => ({}))
    return Array.isArray(data.care_plans) ? data.care_plans : []
  } catch { return [] }
}

// ── Concession label mapping ────────────────────────────────────────────────

// Minimal condition map for the patient-side "your reviews" section. Mirror
// of the provider-side CONDITIONS table (LtcCarePlanCard.jsx) but only the
// emoji + label are needed here — patient sees server-rendered condition_label.
const PATIENT_CONDITION_EMOJI = {
  diabetes_t2: '💉', diabetes_t1: '💉', hypertension: '🩺', cvd: '❤️',
  copd: '🫁', asthma: '🫁', ckd: '🧪', warfarin: '🩸',
  mental_health: '🧠', gout: '🦶', heart_failure: '❤️',
  atrial_fib: '❤️', chronic_pain: '💢', other: '📋',
}

const CONCESSION_LABELS = {
  none: 'Standard patient',
  csc: 'Community Services Card holder (subsidised consults)',
  huhc: 'High User Health Card holder',
  csc_huhc: 'Community Services Card + High User Health Card',
  under_14_free: 'Under 14 — free consults',
  under_6_free: 'Under 6 — free consults',
  youth_18_free: 'Youth 14–18 — free consults',
  quintile5_vlca: 'Very Low Cost Access (quintile 5) — subsidised',
}
const concessionLabel = (c) => CONCESSION_LABELS[c] || 'Standard patient'

const nzDate = (iso) => {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleDateString('en-NZ', {
      timeZone: 'Pacific/Auckland', day: '2-digit', month: 'long', year: 'numeric',
    })
  } catch { return String(iso) }
}

// ── Style tokens — match PatientPortal.jsx + MyMedications.jsx ──────────────

const pageStyle = { minHeight: '100vh', background: '#F7F5F0', fontFamily: FF, padding: '2rem 1rem' }
const cardStyle = { background: 'white', borderRadius: 14, padding: '1.5rem', maxWidth: 720, margin: '0 auto', boxShadow: '0 4px 14px rgba(13,43,69,.08)' }
const btnPrimary = { background: TEAL, color: 'white', border: 'none', padding: '.625rem 1.25rem', borderRadius: 8, fontFamily: FF, fontSize: '.9375rem', fontWeight: 700, cursor: 'pointer' }
const inputStyle = { padding: '.625rem .75rem', border: '1.5px solid #E2E8F0', borderRadius: 8, fontFamily: FF, fontSize: '.9375rem', width: '100%', boxSizing: 'border-box' }
const labelStyle = { display: 'block', fontSize: '.75rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase', marginBottom: 6, letterSpacing: '.05em' }
const errBox = { fontSize: '.8125rem', color: '#991B1B', background: '#FEE2E2', border: '1px solid #FCA5A5', padding: '.5rem .75rem', borderRadius: 6 }
const sectionCard = { background: 'white', border: '1.5px solid #E2E8F0', borderRadius: 12, padding: '1.25rem', marginBottom: '1rem' }
const sectionTitle = { color: NAVY, fontSize: '1rem', margin: '0 0 .75rem', fontWeight: 700 }

// ── Provider avatar — degrades to coloured initial circle ───────────────────

function ProviderAvatar({ provider, size = 72 }) {
  const [broken, setBroken] = useState(false)
  const initials = `${(provider?.first_name || '?')[0] || ''}${(provider?.last_name || '')[0] || ''}`.toUpperCase() || '?'
  const circle = {
    width: size, height: size, borderRadius: '50%',
    background: TEAL, color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontSize: size * 0.4, fontWeight: 700, flexShrink: 0,
  }
  if (!provider?.photo_url || broken) return <div style={circle} aria-hidden="true">{initials}</div>
  return (
    <img src={provider.photo_url} alt={`${provider.first_name} ${provider.last_name}`}
      onError={() => setBroken(true)}
      style={{ width: size, height: size, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />
  )
}

// ── Sign-in request form ────────────────────────────────────────────────────

function SignInRequest({ email, setEmail, dob, setDob, error, onSubmit }) {
  return (
    <>
      <h1 style={{ color: NAVY, fontSize: '1.5rem', margin: 0 }}>Your Tere Health GP</h1>
      <p style={{ color: '#374151', fontSize: '.9375rem', lineHeight: 1.6, margin: '1rem 0' }}>
        Sign in to see your nominated Tere GP, PHO enrolment, and upcoming review. We'll send you a one-time sign-in link that works for 30 minutes.
      </p>
      <form onSubmit={onSubmit}>
        <label style={labelStyle}>Email</label>
        <input type="email" required value={email} onChange={e => setEmail(e.target.value)} style={inputStyle} placeholder="you@example.com" />
        <div style={{ marginTop: '1rem' }}>
          <label style={labelStyle}>Date of birth</label>
          <DobPicker value={dob} onChange={setDob} />
        </div>
        {error && <div role="alert" style={{ ...errBox, marginTop: '.75rem' }}>{error}</div>}
        <div style={{ marginTop: '1.25rem' }}><button type="submit" style={btnPrimary}>Send my sign-in link</button></div>
      </form>
    </>
  )
}

// ── Enrolled view ──────────────────────────────────────────────────────────

// Patient-side care-plan reviews preview. Mounts above Quick actions.
// Hides itself entirely if there are no active plans (empty state is handled
// by just not rendering — portal stays clean for patients without LTCs).
function CarePlanReviewsSection({ token, patientId }) {
  const [plans, setPlans] = useState(null)   // null = loading, [] = none, [...] = plans

  useEffect(() => {
    let cancelled = false
    if (!token || !patientId) { setPlans([]); return }
    ;(async () => {
      const rows = await fetchCarePlans(token, patientId)
      if (!cancelled) setPlans(rows)
    })()
    return () => { cancelled = true }
  }, [token, patientId])

  // Empty state → don't render the section at all (per spec: keep portal clean)
  if (!plans || plans.length === 0) return null

  const today = new Date(); today.setHours(0,0,0,0)
  function reviewPill(next) {
    if (!next) return null
    const n = new Date(next); n.setHours(0,0,0,0)
    const days = Math.round((n.getTime() - today.getTime()) / 86400000)
    if (days < 0) return { label: 'Overdue', bg: '#FEE2E2', fg: '#991B1B' }
    if (days <= 14) return { label: 'Due', bg: '#FEF3C7', fg: '#92400E' }
    return null
  }

  const sectionCardLocal = { background: 'white', border: '1.5px solid #E2E8F0', borderRadius: 12, padding: '1.25rem', marginBottom: '1rem' }
  const titleLocal = { color: NAVY, fontSize: '1rem', margin: '0 0 .75rem', fontWeight: 700 }
  const pillBaseLocal = { fontSize: '.6875rem', fontWeight: 700, padding: '2px 10px', borderRadius: 99, whiteSpace: 'nowrap' }

  return (
    <div style={sectionCardLocal}>
      <h2 style={titleLocal}>Your long-term condition reviews</h2>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
        {plans.map(p => {
          const pill = reviewPill(p.next_review_date)
          const emoji = PATIENT_CONDITION_EMOJI[p.condition_code] || '📋'
          const label = p.condition_label || p.condition_code
          return (
            <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: '.625rem', padding: '.625rem .75rem', background: '#F8FAFC', borderRadius: 10, border: '1px solid #E2E8F0', fontSize: '.875rem' }}>
              <span style={{ fontSize: '1.125rem' }} aria-hidden="true">{emoji}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 700, color: NAVY }}>{label}</div>
                <div style={{ fontSize: '.75rem', color: '#6B7280' }}>Next review: {nzDate(p.next_review_date)}</div>
              </div>
              {pill && <span style={{ ...pillBaseLocal, background: pill.bg, color: pill.fg }}>{pill.label}</span>}
            </div>
          )
        })}
      </div>
      <p style={{ fontSize: '.75rem', color: '#6B7280', marginTop: '.75rem', marginBottom: 0 }}>
        We'll be in touch when a review is due. You can also book early from the panel below.
      </p>
    </div>
  )
}

function EnrolledView({ enrolment, token, patientId }) {
  const prov = enrolment.nominated_provider || {}
  const pho = enrolment.pho_contract || {}
  const providerFull = [prov.first_name, prov.last_name].filter(Boolean).join(' ') || 'Your Tere GP'

  const heroCard = {
    background: 'linear-gradient(135deg, #0B6E76 0%, #0D7D86 100%)',
    color: 'white', borderRadius: 14, padding: '1.5rem', marginBottom: '1rem',
    display: 'flex', alignItems: 'center', gap: '1rem',
  }
  const quickAction = {
    display: 'flex', alignItems: 'center', gap: '.75rem', width: '100%',
    background: 'white', border: '1.5px solid #E2E8F0', borderRadius: 10,
    padding: '.875rem 1rem', textAlign: 'left', cursor: 'pointer',
    fontFamily: FF, fontSize: '.9375rem', color: NAVY, fontWeight: 600,
    marginBottom: '.5rem', textDecoration: 'none',
  }
  const detailRow = {
    display: 'grid', gridTemplateColumns: '140px 1fr', gap: 8,
    padding: '.5rem 0', borderBottom: '1px solid #F1F5F9', fontSize: '.875rem',
  }
  const detailLabel = { color: '#6B7280', fontWeight: 600 }
  const detailValue = { color: NAVY }

  return (
    <>
      <div style={heroCard}>
        <ProviderAvatar provider={prov} size={72} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: '.75rem', opacity: 0.85, textTransform: 'uppercase', letterSpacing: '.08em', fontWeight: 700 }}>Your Tere Health GP</div>
          <div style={{ fontSize: '1.375rem', fontWeight: 700, marginTop: 4, lineHeight: 1.2 }}>
            {providerFull}{prov.credential ? <span style={{ fontWeight: 400, fontSize: '1rem', opacity: 0.9 }}>, {prov.credential}</span> : null}
          </div>
          <div style={{ fontSize: '.8125rem', opacity: 0.9, marginTop: 6 }}>Nominated since {nzDate(enrolment.enrolment_date)}</div>
        </div>
      </div>

      <div style={sectionCard}>
        <h2 style={sectionTitle}>Enrolment details</h2>
        <div style={detailRow}><span style={detailLabel}>PHO</span><span style={detailValue}>{pho.name || '—'}</span></div>
        <div style={detailRow}><span style={detailLabel}>Concession</span><span style={detailValue}>{concessionLabel(enrolment.concession_type)}</span></div>
        <div style={detailRow}><span style={detailLabel}>Enrolled on</span><span style={detailValue}>{nzDate(enrolment.enrolment_date)}</span></div>
        {enrolment.last_cert_date && (
          <div style={detailRow}><span style={detailLabel}>Last re-certified</span><span style={detailValue}>{nzDate(enrolment.last_cert_date)}</span></div>
        )}
        <div style={{ ...detailRow, borderBottom: 'none' }}><span style={detailLabel}>Next review</span><span style={detailValue}>{nzDate(enrolment.next_review_date)}</span></div>
        {enrolment.enrolment_status && enrolment.enrolment_status !== 'active' && (
          <div style={{ marginTop: '.75rem', fontSize: '.8125rem', color: '#92400E', background: '#FEF3C7', border: '1px solid #FCD34D', borderRadius: 6, padding: '.5rem .75rem' }}>
            Enrolment status: <strong>{enrolment.enrolment_status}</strong>. Please contact us if this looks wrong.
          </div>
        )}
      </div>

      <CarePlanReviewsSection token={token} patientId={patientId} />

      <div style={sectionCard}>
        <h2 style={sectionTitle}>Quick actions</h2>
        <a href="/book" style={quickAction}><span style={{ fontSize: '1.25rem' }} aria-hidden="true">📅</span><span>Book an appointment</span></a>
        <a href="/patient/medications" style={quickAction}><span style={{ fontSize: '1.25rem' }} aria-hidden="true">💊</span><span>Request repeat prescription</span></a>
        <a href="/patient/results" style={quickAction}><span style={{ fontSize: '1.25rem' }} aria-hidden="true">🧪</span><span>View my results</span></a>
        <a href="/async-message" style={{ ...quickAction, marginBottom: 0 }}><span style={{ fontSize: '1.25rem' }} aria-hidden="true">📧</span><span>Message your GP</span></a>
      </div>
    </>
  )
}

// ── Not-enrolled view — conversion surface, not clinical ────────────────────

function NotEnrolledView() {
  const hero = {
    background: 'linear-gradient(135deg, #FDF6E3 0%, #FFF9ED 100%)',
    border: '1.5px solid #F3E8C7', borderRadius: 14, padding: '1.5rem', marginBottom: '1rem',
  }
  return (
    <>
      <div style={hero}>
        <div style={{ fontSize: '2.5rem', lineHeight: 1 }} aria-hidden="true">🌿</div>
        <h2 style={{ color: NAVY, fontSize: '1.25rem', margin: '.75rem 0 .5rem', fontWeight: 700 }}>
          You're not currently enrolled with a Tere Health GP.
        </h2>
        <p style={{ color: '#374151', fontSize: '.9375rem', lineHeight: 1.6, margin: 0 }}>
          Being enrolled means a specific Tere doctor becomes your regular GP. You get lower consult fees, access to recall reminders, and continuity of care across visits.
        </p>
      </div>

      <div style={sectionCard}>
        <h2 style={sectionTitle}>What enrolment gives you</h2>
        <ul style={{ margin: '.25rem 0 0', paddingLeft: '1.25rem', color: '#374151', fontSize: '.9375rem', lineHeight: 1.7 }}>
          <li><strong>Lower fees</strong> — subsidised consults (free for under-14s, reduced for CSC/HUHC holders)</li>
          <li><strong>Continuity</strong> — the same doctor reads your history every visit</li>
          <li><strong>Recall reminders</strong> — cervical screening, immunisations, long-term condition reviews</li>
          <li><strong>Priority booking</strong> — your nominated GP's calendar is held for enrolled patients first</li>
        </ul>
      </div>

      <div style={{ textAlign: 'center', margin: '1.5rem 0 .5rem' }}>
        <a href="/book" style={{ ...btnPrimary, display: 'inline-block', textDecoration: 'none', padding: '.875rem 2rem', fontSize: '1rem' }}>
          Book your first consult
        </a>
        <p style={{ color: '#6B7280', fontSize: '.8125rem', marginTop: '.75rem' }}>
          Most patients enrol at their first Tere visit — you can tell the doctor on the call. No separate enrolment step needed right now.
        </p>
      </div>
    </>
  )
}

// ── Main page ──────────────────────────────────────────────────────────────

export default function MyGP() {
  useAccessibilityBoot()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const tokenFromUrl = params.get('token')

  // sessionStorage handoff from /patient/portal — single-use-token rationale
  // as MyMedications.jsx (see api/_patient-portal.js:157).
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

  const [enrolment, setEnrolment] = useState(null)
  const [enrolmentLoading, setEnrolmentLoading] = useState(false)
  const [enrolmentError, setEnrolmentError] = useState(null)
  const [enrolmentLoaded, setEnrolmentLoaded] = useState(false)

  useEffect(() => {
    if (!tokenFromUrl) return
    let cancelled = false
    ;(async () => {
      try {
        const data = await postPortal('verify', { token: tokenFromUrl })
        if (cancelled) return
        setSession(data); setPhase('signed_in')
        params.delete('token'); setParams(params, { replace: true })
        await loadEnrolment(data.token)
      } catch (e) {
        if (cancelled) return
        setError(e.message); setPhase('error')
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenFromUrl])

  useEffect(() => {
    if (tokenFromUrl) return
    if (phase !== 'signed_in' || !session?.token) return
    loadEnrolment(session.token)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function requestLink(e) {
    e?.preventDefault?.()
    setError(null)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
      setError('Please enter your date of birth so we can confirm it\'s you.')
      return
    }
    try {
      const data = await postPortal('request', { email: email.trim(), dob })
      setMessage(data.message); setPhase('sent')
    } catch (e) { setError(e.message) }
  }

  async function loadEnrolment(token) {
    setEnrolmentLoading(true); setEnrolmentError(null)
    try {
      const data = await fetchEnrolment(token)
      setEnrolment(data); setEnrolmentLoaded(true)
    } catch (e) {
      if (e.status === 401) {
        // Session expired — clear handoff and bounce to portal.
        try { sessionStorage.removeItem('tere_patient_session') } catch {}
        navigate('/patient/portal?reason=session_expired', { replace: true })
        return
      }
      setEnrolmentError('Could not load your enrolment. Please try again or contact support@terehealth.co.nz.')
    }
    setEnrolmentLoading(false)
  }

  return (
    <div style={pageStyle}>
      <div style={cardStyle}>
        <div style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
          <div>
            <div style={{ fontFamily: 'Georgia, serif', fontStyle: 'italic', color: TEAL, fontSize: '1.5rem' }}>Tere Health</div>
            <div style={{ fontSize: '.75rem', color: '#6B7280', letterSpacing: '.1em', textTransform: 'uppercase' }}>My GP</div>
          </div>
          <AccessibilityToggle />
        </div>

        {phase === 'request' && (
          <SignInRequest email={email} setEmail={setEmail} dob={dob} setDob={setDob} error={error} onSubmit={requestLink} />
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
            <button onClick={() => { setError(null); setPhase('request') }} style={btnPrimary}>Request a new link</button>
          </>
        )}

        {phase === 'signed_in' && session && (
          <>
            <h1 style={{ color: NAVY, fontSize: '1.375rem', margin: 0 }}>Kia ora {session.patient?.first_name || ''}</h1>
            <p style={{ color: '#6B7280', fontSize: '.8125rem', marginBottom: '1.5rem' }}>Your Tere Health GP enrolment at a glance.</p>

            {enrolmentLoading && <p style={{ color: '#9CA3AF', fontSize: '.9375rem' }}>Loading your enrolment…</p>}

            {enrolmentError && (
              <div role="alert" style={{ padding: '.875rem 1rem', background: '#FEE2E2', border: '1px solid #FCA5A5', color: '#991B1B', borderRadius: 8, fontSize: '.875rem', marginBottom: '1rem' }}>
                {enrolmentError}
                <div style={{ marginTop: '.5rem' }}>
                  <button onClick={() => loadEnrolment(session.token)}
                    style={{ background: 'white', color: NAVY, border: '1.5px solid #E2E8F0', padding: '.375rem .75rem', borderRadius: 8, fontFamily: FF, fontSize: '.8125rem', fontWeight: 700, cursor: 'pointer' }}>
                    Try again
                  </button>
                </div>
              </div>
            )}

            {!enrolmentLoading && !enrolmentError && enrolmentLoaded && enrolment && (
              <EnrolledView enrolment={enrolment} token={session?.token} patientId={session?.patient?.id} />
            )}

            {!enrolmentLoading && !enrolmentError && enrolmentLoaded && !enrolment && (
              <NotEnrolledView />
            )}

            <div style={{ marginTop: '2rem', paddingTop: '1.25rem', borderTop: '1px solid #F1F5F9', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '.5rem' }}>
              <a href="/patient/portal" style={{ color: TEAL, fontSize: '.875rem', fontWeight: 700, textDecoration: 'none' }}>← Back to patient portal</a>
              <a href="/" style={{ color: '#6B7280', fontSize: '.8125rem', textDecoration: 'none' }}>New consultation</a>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
