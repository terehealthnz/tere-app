// Patient medication list + one-click repeat requests. Phase 2 of the
// Tere→full-GP-PMS build. Replaces the free-text /repeat-rx friction with
// a structured card list of real active prescriptions. /repeat-rx stays
// as a walk-up fallback for patients with no Tere history on file.
//
// Auth: magic-link email token → /api/patient-portal verify → session +
// patient.id. The same token is used to fetch /api/patient-medications
// and to POST /api/patient-repeat-rx (see api/ for the server contract).

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import AccessibilityToggle, { useAccessibilityBoot } from '../../components/patient/AccessibilityToggle'
import DobPicker from '../../components/DobPicker'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const FF = 'Plus Jakarta Sans, sans-serif'
const REPEAT_FEE_CENTS = 2500

// ── Fetch helpers (plain fetch — this is a patient-token flow) ──────────────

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

async function fetchMedications(patientId, token) {
  const r = await fetch(`/api/patient-medications?patientId=${encodeURIComponent(patientId)}`, {
    headers: token ? { 'x-patient-token': token } : {},
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
  return Array.isArray(data) ? data : (data.medications || [])
}

async function submitRepeatRx(payload) {
  const r = await fetch('/api/patient-repeat-rx', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
  return data
}

// ── Style tokens — match PatientPortal.jsx ──────────────────────────────────

const pageStyle = { minHeight: '100vh', background: '#F7F5F0', fontFamily: FF, padding: '2rem 1rem' }
const cardStyle = { background: 'white', borderRadius: 14, padding: '1.5rem', maxWidth: 720, margin: '0 auto', boxShadow: '0 4px 14px rgba(13,43,69,.08)' }
const btnPrimary = { background: TEAL, color: 'white', border: 'none', padding: '.625rem 1.25rem', borderRadius: 8, fontFamily: FF, fontSize: '.9375rem', fontWeight: 700, cursor: 'pointer' }
const btnSecondary = { background: 'white', color: NAVY, border: '1.5px solid #E2E8F0', padding: '.5rem 1rem', borderRadius: 8, fontFamily: FF, fontSize: '.875rem', fontWeight: 700, cursor: 'pointer' }
const inputStyle = { padding: '.625rem .75rem', border: '1.5px solid #E2E8F0', borderRadius: 8, fontFamily: FF, fontSize: '.9375rem', width: '100%', boxSizing: 'border-box' }
const labelStyle = { display: 'block', fontSize: '.75rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase', marginBottom: 6, letterSpacing: '.05em' }
const errBox = { fontSize: '.8125rem', color: '#991B1B', background: '#FEE2E2', border: '1px solid #FCA5A5', padding: '.5rem .75rem', borderRadius: 6 }

// ── Small UI helpers ────────────────────────────────────────────────────────

function SignInRequest({ email, setEmail, dob, setDob, error, onSubmit }) {
  return (
    <>
      <h1 style={{ color: NAVY, fontSize: '1.5rem', margin: 0 }}>Your medications</h1>
      <p style={{ color: '#374151', fontSize: '.9375rem', lineHeight: 1.6, margin: '1rem 0' }}>
        Sign in to see the medications a Tere Health clinician has prescribed, and request a repeat with one click. We'll send you a one-time sign-in link that works for 30 minutes.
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

function MedCard({ med, selectable, selected, onToggleSelect, onRequest, dim }) {
  const outer = {
    border: selected ? `2px solid ${TEAL}` : '1.5px solid #E2E8F0',
    background: dim ? '#F8FAFC' : 'white',
    borderRadius: 12, padding: '1rem 1.125rem', marginBottom: '.75rem', opacity: dim ? 0.8 : 1,
  }
  return (
    <div style={outer}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '.75rem' }}>
        {selectable && !dim && (
          <input type="checkbox" checked={!!selected} onChange={onToggleSelect}
            aria-label={`Select ${med.drug} for repeat request`}
            style={{ marginTop: 6, width: 18, height: 18, accentColor: TEAL, cursor: 'pointer' }} />
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ color: NAVY, fontWeight: 700, fontSize: '1.0625rem', lineHeight: 1.3 }}>{med.drug || 'Unnamed medication'}</div>
          {(med.dose || med.frequency || med.route) && (
            <div style={{ color: '#374151', fontSize: '.875rem', marginTop: 4, lineHeight: 1.45 }}>
              {[med.dose, med.frequency, med.route].filter(Boolean).join(' · ')}
            </div>
          )}
          {med.indication && <div style={{ color: '#6B7280', fontSize: '.8125rem', marginTop: 6, fontStyle: 'italic' }}>For: {med.indication}</div>}
          {med.prescribed_by && <div style={{ color: '#6B7280', fontSize: '.75rem', marginTop: 4 }}>Prescribed by {med.prescribed_by}</div>}
          {dim && med.discontinued_date && (
            <div style={{ color: '#9CA3AF', fontSize: '.75rem', marginTop: 4 }}>
              Stopped {med.discontinued_date}{med.discontinued_reason ? ` · ${med.discontinued_reason}` : ''}
            </div>
          )}
        </div>
        {!dim && onRequest && (
          <button onClick={onRequest} aria-label={`Request repeat of ${med.drug}`}
            style={{ ...btnPrimary, padding: '.5rem .875rem', fontSize: '.8125rem', whiteSpace: 'nowrap' }}>
            Request repeat
          </button>
        )}
      </div>
    </div>
  )
}

// Pharmacy picker — subset of AITriage's token-match search over
// /pharmacies.json. Lazy-loaded on modal open.
function PharmacyPicker({ value, onSelect }) {
  const [index, setIndex] = useState(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const r = await fetch(`/pharmacies.json?v=${Date.now()}`)
        const list = r.ok ? await r.json() : []
        if (!cancelled) setIndex(Array.isArray(list) ? list : [])
      } catch { if (!cancelled) setIndex([]) }
    })()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    const q = query.trim().toLowerCase()
    if (q.length < 2 || !index) { setResults([]); return }
    const tokens = q.split(/\s+/).filter(t => t.length >= 2)
    const nameHits = [], otherHits = []
    for (const p of index) {
      const name = (p.premises_name || '').toLowerCase()
      const haystack = `${name} ${(p.address || '').toLowerCase()} ${(p.town || '').toLowerCase()} ${(p.region || '').toLowerCase()}`
      if (!tokens.every(t => haystack.includes(t))) continue
      if (tokens.every(t => name.includes(t))) nameHits.push(p); else otherHits.push(p)
      if (nameHits.length + otherHits.length >= 40) break
    }
    setResults([...nameHits, ...otherHits].slice(0, 6))
  }, [query, index])

  if (value) {
    return (
      <div style={{ padding: '.625rem .75rem', background: '#F0FDF4', border: '1.5px solid #86EFAC', borderRadius: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '.5rem' }}>
        <div style={{ fontSize: '.875rem', color: NAVY }}><strong>{value.premises_name}</strong>{value.town ? `, ${value.town}` : ''}</div>
        <button type="button" onClick={() => onSelect(null)} style={{ ...btnSecondary, padding: '.25rem .625rem', fontSize: '.75rem' }}>Change</button>
      </div>
    )
  }
  return (
    <>
      <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search e.g. Havelock Pharmacy, or Blenheim" style={inputStyle} aria-label="Search for your pharmacy" />
      {results.length > 0 && (
        <div style={{ marginTop: '.5rem', border: '1px solid #E2E8F0', borderRadius: 8, maxHeight: 220, overflowY: 'auto' }}>
          {results.map(p => (
            <button key={p.id} type="button" onClick={() => { onSelect(p); setQuery(''); setResults([]) }}
              style={{ display: 'block', width: '100%', textAlign: 'left', padding: '.5rem .75rem', background: 'white', border: 'none', borderBottom: '1px solid #F1F5F9', cursor: 'pointer', fontFamily: FF }}>
              <div style={{ color: NAVY, fontSize: '.875rem', fontWeight: 600 }}>{p.premises_name}</div>
              <div style={{ color: '#6B7280', fontSize: '.75rem' }}>{[p.address, p.town].filter(Boolean).join(' · ')}</div>
            </button>
          ))}
        </div>
      )}
      {index === null && <div style={{ fontSize: '.75rem', color: '#9CA3AF', marginTop: 4 }}>Loading pharmacies…</div>}
    </>
  )
}

// Repeat request modal: focus-trapped, Esc-closes, preserves typed notes on
// network error. All selected meds go on ONE consultation ($25 once).
function RepeatModal({ meds, patient, onClose, onSubmitted }) {
  const [rows, setRows] = useState(() => meds.map(m => ({
    patient_medication_id: m.id, drug: m.drug || '', dose: m.dose || '',
    directions: m.frequency || '', quantity: '', repeats: 2,
  })))
  const [pharmacy, setPharmacy] = useState(null)
  const [notes, setNotes] = useState('')
  const [phone, setPhone] = useState(patient?.phone || '')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const dialogRef = useRef(null)
  const firstFocusable = useRef(null)

  useEffect(() => {
    const prev = document.activeElement
    firstFocusable.current?.focus()
    function onKey(e) {
      if (e.key === 'Escape' && !submitting) { e.preventDefault(); onClose() }
      if (e.key !== 'Tab' || !dialogRef.current) return
      const f = dialogRef.current.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
      if (f.length === 0) return
      const first = f[0], last = f[f.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey)
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = ''
      try { prev?.focus?.() } catch {}
    }
  }, [onClose, submitting])

  const updateRow = (idx, patch) => setRows(rs => rs.map((r, i) => i === idx ? { ...r, ...patch } : r))

  async function submit() {
    setError('')
    if (!rows.every(r => r.drug.trim() && r.dose.trim())) { setError('Each medication needs a drug name and dose.'); return }
    if (!phone.trim()) { setError('Please give us a phone number — the clinician may need to call about this repeat.'); return }
    setSubmitting(true)
    try {
      const data = await submitRepeatRx({
        patient_id: patient.id,
        nhi: patient.nhi || null,
        dob: patient.dob || null,
        patient_phone: phone.trim(),
        patient_email: patient.email || null,
        patient_notes: notes.trim() || null,
        requested_medications: rows.map(r => ({
          patient_medication_id: r.patient_medication_id,
          drug: r.drug.trim(), dose: r.dose.trim(),
          directions: r.directions.trim() || null,
          quantity: r.quantity.trim() || null,
          repeats: Number.isFinite(+r.repeats) ? +r.repeats : 2,
          pharmacy_id: pharmacy?.id || null,
        })),
      })
      onSubmitted(data)
    } catch (e) {
      // Important: leave typed notes + rows intact so the patient can retry.
      setError(e.message || 'Could not submit your request. Please try again.')
      setSubmitting(false)
    }
  }

  const backdrop = { position: 'fixed', inset: 0, background: 'rgba(13,43,69,.55)', zIndex: 1000, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '2rem 1rem', overflowY: 'auto' }
  const dialog = { background: 'white', borderRadius: 14, maxWidth: 560, width: '100%', padding: '1.5rem', boxShadow: '0 20px 40px rgba(0,0,0,.2)' }

  return (
    <div style={backdrop} role="dialog" aria-modal="true" aria-labelledby="repeat-modal-title"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !submitting) onClose() }}>
      <div style={dialog} ref={dialogRef}>
        <h2 id="repeat-modal-title" style={{ color: NAVY, fontSize: '1.25rem', margin: 0 }}>
          Request {rows.length === 1 ? 'a repeat' : `${rows.length} repeats`}
        </h2>
        <p style={{ color: '#6B7280', fontSize: '.8125rem', marginTop: '.375rem', marginBottom: '1.25rem' }}>
          Reviewed by your Tere clinician within 2 hours during clinic hours (8am–8pm).
        </p>

        {rows.map((row, i) => (
          <div key={row.patient_medication_id || i} style={{ border: '1px solid #E2E8F0', borderRadius: 10, padding: '.875rem', marginBottom: '.75rem' }}>
            <div style={{ color: TEAL, fontSize: '.6875rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.08em', marginBottom: 6 }}>
              Medication {rows.length > 1 ? `${i + 1} of ${rows.length}` : ''}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.5rem' }}>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={labelStyle} htmlFor={`drug-${i}`}>Drug</label>
                <input id={`drug-${i}`} ref={i === 0 ? firstFocusable : null} value={row.drug} onChange={e => updateRow(i, { drug: e.target.value })} style={inputStyle} />
              </div>
              <div>
                <label style={labelStyle} htmlFor={`dose-${i}`}>Dose</label>
                <input id={`dose-${i}`} value={row.dose} onChange={e => updateRow(i, { dose: e.target.value })} style={inputStyle} placeholder="e.g. 500mg" />
              </div>
              <div>
                <label style={labelStyle} htmlFor={`dir-${i}`}>Directions</label>
                <input id={`dir-${i}`} value={row.directions} onChange={e => updateRow(i, { directions: e.target.value })} style={inputStyle} placeholder="e.g. one tablet twice daily" />
              </div>
              <div>
                <label style={labelStyle} htmlFor={`qty-${i}`}>Quantity (optional)</label>
                <input id={`qty-${i}`} value={row.quantity} onChange={e => updateRow(i, { quantity: e.target.value })} style={inputStyle} placeholder="e.g. 30" />
              </div>
              <div>
                <label style={labelStyle} htmlFor={`rep-${i}`}>Repeats</label>
                <input id={`rep-${i}`} type="number" min="0" max="5" value={row.repeats} onChange={e => updateRow(i, { repeats: e.target.value })} style={inputStyle} />
              </div>
            </div>
          </div>
        ))}

        <div style={{ marginBottom: '.75rem' }}>
          <label style={labelStyle}>Pharmacy</label>
          <PharmacyPicker value={pharmacy} onSelect={setPharmacy} />
        </div>
        <div style={{ marginBottom: '.75rem' }}>
          <label style={labelStyle} htmlFor="patient-phone">Phone (for clinician follow-up)</label>
          <input id="patient-phone" value={phone} onChange={e => setPhone(e.target.value)} type="tel" style={inputStyle} placeholder="021 123 4567" />
        </div>
        <div style={{ marginBottom: '.75rem' }}>
          <label style={labelStyle} htmlFor="patient-notes">Why a repeat? (optional)</label>
          <textarea id="patient-notes" rows={2} value={notes} onChange={e => setNotes(e.target.value)} style={{ ...inputStyle, resize: 'vertical' }} placeholder="e.g. Running low, prescription expiring next week" />
        </div>

        <div style={{ background: '#F0FDF4', borderRadius: 8, padding: '.75rem .875rem', fontSize: '.8125rem', color: '#166534', margin: '1rem 0 1.25rem' }}>
          <strong>${(REPEAT_FEE_CENTS / 100).toFixed(0)}</strong> — reviewed by your Tere clinician within 2 hours during clinic hours (8am–8pm).
          {rows.length > 1 && <div style={{ marginTop: 4, color: '#047857' }}>All {rows.length} medications are reviewed in one consultation for a single $25 fee.</div>}
        </div>

        {error && <div role="alert" style={{ ...errBox, marginBottom: '.75rem' }}>{error}</div>}

        <div style={{ display: 'flex', gap: '.625rem', justifyContent: 'flex-end' }}>
          <button type="button" onClick={onClose} disabled={submitting} style={btnSecondary}>Cancel</button>
          <button type="button" onClick={submit} disabled={submitting} style={{ ...btnPrimary, opacity: submitting ? 0.7 : 1 }}>
            {submitting ? 'Submitting…' : `Submit & pay $${(REPEAT_FEE_CENTS / 100).toFixed(0)}`}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Main page ───────────────────────────────────────────────────────────────

export default function MyMedications() {
  useAccessibilityBoot()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const tokenFromUrl = params.get('token')

  // sessionStorage handoff from /patient/portal — the magic-link token is
  // single-use at verify time (api/_patient-portal.js), so we stash the
  // verified session there instead of passing it via URL. Expires with the
  // portal token's TTL; if stale, we fall through to the request flow.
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

  const [meds, setMeds] = useState([])
  const [medsLoading, setMedsLoading] = useState(false)
  const [medsError, setMedsError] = useState(null)

  const [multiSelect, setMultiSelect] = useState(false)
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [modalMeds, setModalMeds] = useState(null)
  const [showPrevious, setShowPrevious] = useState(false)

  // Verify token on mount.
  useEffect(() => {
    if (!tokenFromUrl) return
    let cancelled = false
    ;(async () => {
      try {
        const data = await postPortal('verify', { token: tokenFromUrl })
        if (cancelled) return
        setSession(data); setPhase('signed_in')
        params.delete('token'); setParams(params, { replace: true })
        await loadMedications(data.patient?.id, data.token)
      } catch (e) {
        if (cancelled) return
        setError(e.message); setPhase('error')
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenFromUrl])

  // Handoff path: no ?token= but sessionStorage had a live session.
  useEffect(() => {
    if (tokenFromUrl) return
    if (phase !== 'signed_in' || !session?.patient?.id) return
    loadMedications(session.patient.id, session.token)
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

  async function loadMedications(patientId, token) {
    if (!patientId) { setMedsError('We couldn\'t identify your record. Please contact support@terehealth.co.nz.'); return }
    setMedsLoading(true); setMedsError(null)
    try {
      setMeds(await fetchMedications(patientId, token))
    } catch {
      setMedsError('Could not load your medications. Please try again or contact support@terehealth.co.nz.')
    }
    setMedsLoading(false)
  }

  const { activeMeds, inactiveMeds } = useMemo(() => {
    const active = [], inactive = []
    for (const m of meds) (m.is_active === false ? inactive : active).push(m)
    return { activeMeds: active, inactiveMeds: inactive }
  }, [meds])

  const toggleSelect = (id) => setSelectedIds(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })

  function onSubmitted(data) {
    // Server returns {consultation, windcave_payment_url}. Redirect to
    // hosted payment; fall back to /resume if the URL didn't come back.
    const url = data?.windcave_payment_url
    if (url) { window.location.assign(url); return }
    const cid = data?.consultation?.id
    if (cid) { navigate(`/resume/${cid}`); return }
    setModalMeds(null)
    setMessage('Your request was received. We\'ll email you a payment link.')
  }

  return (
    <div style={pageStyle}>
      <div style={cardStyle}>
        <div style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
          <div>
            <div className="navbar-brand" style={{ fontFamily: 'Georgia, serif', fontStyle: 'italic', color: TEAL, fontSize: '1.5rem', cursor: 'pointer' }}>Tere Health</div>
            <div style={{ fontSize: '.75rem', color: '#6B7280', letterSpacing: '.1em', textTransform: 'uppercase' }}>My medications</div>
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
            <p style={{ color: '#374151', fontSize: '.9375rem', lineHeight: 1.6, margin: '.75rem 0 1.5rem' }}>
              Request a repeat of any active prescription. Your Tere clinician will review and send to your pharmacy.
            </p>

            {medsLoading && <p style={{ color: '#9CA3AF' }}>Loading your medications…</p>}

            {medsError && (
              <div role="alert" style={{ padding: '.875rem 1rem', background: '#FEE2E2', border: '1px solid #FCA5A5', color: '#991B1B', borderRadius: 8, fontSize: '.875rem', marginBottom: '1rem' }}>
                {medsError}
                <div style={{ marginTop: '.5rem' }}>
                  <button onClick={() => loadMedications(session.patient?.id, session.token)} style={{ ...btnSecondary, padding: '.375rem .75rem', fontSize: '.8125rem' }}>Try again</button>
                </div>
              </div>
            )}

            {!medsLoading && !medsError && activeMeds.length === 0 && (
              <div style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 10, padding: '1.25rem', textAlign: 'center' }}>
                <p style={{ color: '#374151', fontSize: '.9375rem', lineHeight: 1.6, margin: '0 0 1rem' }}>
                  No active medications on record. If you need a prescription, please start a new consultation.
                </p>
                <button onClick={() => navigate('/')} style={btnPrimary}>Start a new consultation</button>
              </div>
            )}

            {!medsLoading && !medsError && activeMeds.length > 0 && (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '.75rem' }}>
                  <h2 style={{ color: NAVY, fontSize: '1rem', margin: 0 }}>Active medications</h2>
                  {activeMeds.length > 1 && (
                    <button onClick={() => { setMultiSelect(v => !v); setSelectedIds(new Set()) }}
                      style={{ ...btnSecondary, padding: '.375rem .75rem', fontSize: '.8125rem' }} aria-pressed={multiSelect}>
                      {multiSelect ? 'Cancel multi-select' : 'Request multiple'}
                    </button>
                  )}
                </div>

                {activeMeds.map(m => (
                  <MedCard key={m.id} med={m} selectable={multiSelect} selected={selectedIds.has(m.id)}
                    onToggleSelect={() => toggleSelect(m.id)}
                    onRequest={multiSelect ? null : () => setModalMeds([m])} />
                ))}

                {multiSelect && (
                  <div style={{ position: 'sticky', bottom: 0, background: 'white', borderTop: '1px solid #E2E8F0', padding: '.75rem 0', marginTop: '.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '.5rem' }}>
                    <div style={{ fontSize: '.8125rem', color: '#6B7280' }}>{selectedIds.size} selected — one $25 fee covers all</div>
                    <button disabled={selectedIds.size === 0}
                      onClick={() => setModalMeds(activeMeds.filter(m => selectedIds.has(m.id)))}
                      style={{ ...btnPrimary, opacity: selectedIds.size === 0 ? 0.5 : 1, cursor: selectedIds.size === 0 ? 'default' : 'pointer' }}>
                      Request repeats for selected
                    </button>
                  </div>
                )}
              </>
            )}

            {!medsLoading && inactiveMeds.length > 0 && (
              <section style={{ marginTop: '2rem' }}>
                <button onClick={() => setShowPrevious(v => !v)} aria-expanded={showPrevious}
                  style={{ background: 'none', border: 'none', color: '#6B7280', fontFamily: FF, fontSize: '.875rem', fontWeight: 700, cursor: 'pointer', padding: 0 }}>
                  {showPrevious ? '▾' : '▸'} Previously prescribed ({inactiveMeds.length})
                </button>
                {showPrevious && (
                  <div style={{ marginTop: '.75rem' }}>
                    {inactiveMeds.map(m => <MedCard key={m.id} med={m} dim />)}
                  </div>
                )}
              </section>
            )}

            <div style={{ marginTop: '2rem', paddingTop: '1.25rem', borderTop: '1px solid #F1F5F9', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '.5rem' }}>
              <a href="/patient/portal" style={{ color: TEAL, fontSize: '.875rem', fontWeight: 700, textDecoration: 'none' }}>← Back to patient portal</a>
              <a href="/" style={{ color: '#6B7280', fontSize: '.8125rem', textDecoration: 'none' }}>New consultation</a>
            </div>
          </>
        )}
      </div>

      {modalMeds && session?.patient && (
        <RepeatModal meds={modalMeds} patient={session.patient}
          onClose={() => setModalMeds(null)} onSubmitted={onSubmitted} />
      )}
    </div>
  )
}
