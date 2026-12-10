import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { useFeatureFlagWithLoading } from '../../lib/featureFlags'
import DobPicker from '../../components/DobPicker'

// /practice/:slug/send-patient — receptionist intake for the SouthLink /
// external-practice SaaS flow.
//
// UX shape:
//   1. Access-code gate on entry. Code is persisted to sessionStorage so the
//      receptionist doesn't retype it every time they close the tab, but is
//      NEVER written to localStorage (closes browser = re-auth next morning).
//   2. Form fields: patient name, DOB (DobPicker), NZ mobile, reason, urgency.
//      On submit → POST action=create_consult. Success renders a green card
//      with the SMS confirmation and a "Send another" button.
//   3. Below the form, a live list of today's consults this practice sent in,
//      polled every 30 seconds so the receptionist can see status changes
//      (waiting → in_progress → completed) without a page refresh.
//   4. Feature-flag gated. If southlink_practice_platform_enabled is off, we
//      show a disabled card. The server also fails closed (403) so the flag
//      is the authoritative gate — this check is UX, not security.

const NAVY       = '#0D2B45'
const TEAL       = '#0B6E76'
const TEAL_LIGHT = '#D4EEF0'
const ORANGE     = '#F97316'
const FF         = 'Plus Jakarta Sans, sans-serif'
const SERIF      = 'Cormorant Garamond, Georgia, serif'

const SESSION_CODE_KEY  = 'practice_receptionist_access_code'
const SESSION_SLUG_KEY  = 'practice_receptionist_slug'
const POLL_INTERVAL_MS  = 30 * 1000

// Mirror the server-side validation so the receptionist sees mistakes before
// the round-trip. Keep the regex intentionally loose — the server is
// authoritative, this is just for faster feedback.
const NZ_MOBILE_RE = /^(?:\+?64|0)(?:21|22|27)\d{6,8}$/
function stripDigits(s) { return String(s || '').replace(/[\s\-()]/g, '') }

function timeSince(iso) {
  if (!iso) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (diffSec < 60) return `${diffSec}s`
  const m = Math.floor(diffSec / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  const rem = m % 60
  return rem ? `${h}h ${rem}m` : `${h}h`
}

function statusLabel(status, overflowTakenAt) {
  if (status === 'completed') return 'Completed'
  if (status === 'cancelled') return 'Cancelled'
  if (status === 'abandoned') return 'Abandoned'
  if (status === 'in_progress') return 'In call'
  if (overflowTakenAt) return 'Picked up by Tere'
  if (status === 'waiting' || status === 'in_waiting_room') return 'Waiting for doctor'
  return status || 'Pending'
}

function statusColor(status) {
  if (status === 'completed') return 'rgba(34,197,94,.9)'
  if (status === 'in_progress') return 'rgba(249,115,22,.9)'
  if (status === 'cancelled' || status === 'abandoned') return 'rgba(156,163,175,.9)'
  return 'rgba(212,238,240,.9)'
}

export default function PracticeReceptionist() {
  const { slug } = useParams()
  const [flagEnabled, flagLoaded] = useFeatureFlagWithLoading('southlink_practice_platform_enabled')

  // Access-code gate state.
  const [accessCode, setAccessCode] = useState('')
  const [codeAuthed, setCodeAuthed] = useState(false)
  const [codeChecking, setCodeChecking] = useState(false)
  const [codeError, setCodeError] = useState('')

  // Form state.
  const [patientName, setPatientName] = useState('')
  const [patientDob, setPatientDob]   = useState('')
  const [patientPhone, setPatientPhone] = useState('')
  const [reason, setReason] = useState('')
  const [urgency, setUrgency] = useState('routine')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [lastResult, setLastResult] = useState(null)

  // Recent list.
  const [recent, setRecent] = useState([])
  const [recentLoading, setRecentLoading] = useState(false)
  const pollRef = useRef(null)

  // Restore a prior session on mount so the receptionist doesn't retype the
  // code every page load. Scoped per-slug — switching to a different practice
  // page forces a fresh code entry.
  useEffect(() => {
    try {
      const storedSlug = sessionStorage.getItem(SESSION_SLUG_KEY)
      const storedCode = sessionStorage.getItem(SESSION_CODE_KEY)
      if (storedSlug === slug && storedCode) {
        setAccessCode(storedCode)
        // Verify silently by making a list_recent call — if it passes, we're in.
        verifyCode(storedCode, { silent: true })
      }
    } catch { /* sessionStorage disabled */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug])

  const verifyCode = useCallback(async (code, { silent = false } = {}) => {
    if (!code) { setCodeError('Enter the practice access code.'); return }
    if (!silent) { setCodeChecking(true); setCodeError('') }
    try {
      const r = await apiFetch('/api/practice-receptionist', {
        method: 'POST',
        body: JSON.stringify({ action: 'list_recent', practice_slug: slug, access_code: code }),
      })
      const body = await r.json().catch(() => ({}))
      if (!r.ok) {
        if (!silent) {
          if (r.status === 403) setCodeError('This flow is not yet enabled for your practice. Please contact Tere Health.')
          else if (r.status === 401) setCodeError('Access code not recognised. Check with your Tere account manager.')
          else setCodeError(body?.error || 'Could not verify access.')
        }
        return
      }
      setCodeAuthed(true)
      setCodeError('')
      setRecent(body.consultations || [])
      try {
        sessionStorage.setItem(SESSION_SLUG_KEY, slug || '')
        sessionStorage.setItem(SESSION_CODE_KEY, code)
      } catch {}
    } catch (e) {
      if (!silent) setCodeError('Network error. Please try again.')
    } finally {
      if (!silent) setCodeChecking(false)
    }
  }, [slug])

  // Poll for recent consults while authed. Pauses when tab is hidden to
  // avoid spending SMS/queue reads on a backgrounded tab.
  const loadRecent = useCallback(async () => {
    if (!codeAuthed || !accessCode) return
    setRecentLoading(true)
    try {
      const r = await apiFetch('/api/practice-receptionist', {
        method: 'POST',
        body: JSON.stringify({ action: 'list_recent', practice_slug: slug, access_code: accessCode }),
      })
      if (r.ok) {
        const body = await r.json()
        setRecent(body.consultations || [])
      } else if (r.status === 401) {
        // Code was revoked / rotated — drop the user back to the gate.
        setCodeAuthed(false)
        try { sessionStorage.removeItem(SESSION_CODE_KEY) } catch {}
      }
    } catch { /* ignore polling errors */ }
    finally { setRecentLoading(false) }
  }, [codeAuthed, accessCode, slug])

  useEffect(() => {
    if (!codeAuthed) return
    if (pollRef.current) clearInterval(pollRef.current)
    pollRef.current = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      loadRecent()
    }, POLL_INTERVAL_MS)
    return () => {
      if (pollRef.current) clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [codeAuthed, loadRecent])

  const phoneCompact = stripDigits(patientPhone)
  const phoneValid   = NZ_MOBILE_RE.test(phoneCompact)
  const formValid = useMemo(() => (
    patientName.trim().length >= 2
    && /^\d{4}-\d{2}-\d{2}$/.test(patientDob)
    && phoneValid
    && reason.trim().length >= 2
    && ['routine', 'same-day', 'urgent'].includes(urgency)
  ), [patientName, patientDob, phoneValid, reason, urgency])

  async function submit(e) {
    if (e?.preventDefault) e.preventDefault()
    if (!formValid || submitting) return
    setSubmitting(true)
    setSubmitError('')
    setLastResult(null)
    try {
      const r = await apiFetch('/api/practice-receptionist', {
        method: 'POST',
        body: JSON.stringify({
          action: 'create_consult',
          practice_slug: slug,
          access_code: accessCode,
          patient_name: patientName.trim(),
          patient_dob:  patientDob,
          patient_phone: phoneCompact,
          reason_for_call: reason.trim(),
          urgency,
        }),
      })
      const body = await r.json().catch(() => ({}))
      if (!r.ok) {
        if (r.status === 401) {
          setCodeAuthed(false)
          setCodeError('Access code no longer valid. Please re-enter.')
          try { sessionStorage.removeItem(SESSION_CODE_KEY) } catch {}
        } else if (r.status === 429) {
          setSubmitError('This practice has added a lot of consults in the last hour. Please wait a few minutes and try again.')
        } else {
          setSubmitError(body?.error || 'Could not send patient to queue.')
        }
        return
      }
      setLastResult({
        phone: phoneCompact,
        name: patientName.trim(),
        smsOk: !!body?.sms?.ok,
      })
      // Clear the form so another patient can be added without stale fields.
      setPatientName('')
      setPatientDob('')
      setPatientPhone('')
      setReason('')
      setUrgency('routine')
      // Refresh the list straight away so the row appears.
      loadRecent()
    } catch (err) {
      setSubmitError('Network error. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  // ───── render ─────

  const input = {
    width: '100%', padding: '.75rem .875rem',
    background: 'rgba(255,255,255,.08)', border: '1.5px solid rgba(255,255,255,.15)',
    borderRadius: 8, color: 'white', fontSize: '.95rem', fontFamily: FF, outline: 'none',
    marginBottom: '.75rem', boxSizing: 'border-box',
  }
  const label = { fontSize: '.75rem', color: 'rgba(212,238,240,.75)', fontWeight: 600, marginBottom: 4, display: 'block', fontFamily: FF }

  const wrap = {
    background: NAVY, minHeight: '100dvh',
    padding: '2rem 1.5rem', fontFamily: FF, color: 'white',
    display: 'flex', flexDirection: 'column', alignItems: 'center',
  }

  // Loading flag state — avoid flashing "disabled" before the flag resolves.
  if (!flagLoaded) {
    return (
      <main style={wrap}>
        <div style={{ color: TEAL_LIGHT, opacity: .7, marginTop: '4rem' }}>Loading…</div>
      </main>
    )
  }

  if (!flagEnabled) {
    return (
      <main style={wrap}>
        <div style={{ maxWidth: 460, width: '100%', marginTop: '3rem', textAlign: 'center' }}>
          <div style={{ fontFamily: SERIF, fontStyle: 'italic', fontSize: '2rem', color: TEAL_LIGHT, marginBottom: 12 }}>Tere Health</div>
          <div style={{ background: 'rgba(255,255,255,.05)', border: '1px solid rgba(255,255,255,.1)', borderRadius: 16, padding: '2rem 1.5rem' }}>
            <div style={{ fontSize: '1.1rem', fontWeight: 700, marginBottom: 10 }}>Not yet enabled</div>
            <div style={{ color: 'rgba(255,255,255,.7)', fontSize: '.9rem', lineHeight: 1.65 }}>
              This flow is not yet enabled for your practice. If you were expecting access, please contact your Tere Health account manager.
            </div>
          </div>
        </div>
      </main>
    )
  }

  // Code-gate screen.
  if (!codeAuthed) {
    return (
      <main style={wrap}>
        <div style={{ maxWidth: 420, width: '100%', marginTop: '3rem' }}>
          <div style={{ fontFamily: SERIF, fontStyle: 'italic', fontSize: '2rem', color: TEAL_LIGHT, textAlign: 'center', marginBottom: 4 }}>Tere Health</div>
          <div style={{ fontSize: '.75rem', color: 'rgba(212,238,240,.7)', letterSpacing: '.1em', textTransform: 'uppercase', textAlign: 'center', marginBottom: '2rem' }}>
            Practice receptionist
          </div>
          <form
            onSubmit={e => { e.preventDefault(); verifyCode(accessCode.trim()) }}
            style={{ background: 'rgba(11,110,118,.15)', border: '1px solid rgba(11,110,118,.4)', borderRadius: 16, padding: '1.75rem 1.5rem' }}
          >
            <div style={{ fontWeight: 700, fontSize: '1.1rem', marginBottom: 4 }}>Enter practice access code</div>
            <div style={{ color: 'rgba(212,238,240,.7)', fontSize: '.8125rem', marginBottom: '1.25rem' }}>
              You only need to enter this once per session.
            </div>
            <label style={label}>Access code</label>
            <input
              style={input}
              type="password"
              autoComplete="current-password"
              value={accessCode}
              onChange={e => setAccessCode(e.target.value)}
              placeholder="Shared code supplied by Tere"
              autoFocus
            />
            {codeError && (
              <div style={{ background: 'rgba(220,38,38,.15)', border: '1px solid rgba(220,38,38,.3)', color: '#FCA5A5', padding: '.6rem .8rem', borderRadius: 8, fontSize: '.8125rem', marginBottom: '.75rem' }}>{codeError}</div>
            )}
            <button
              type="submit"
              disabled={codeChecking || !accessCode.trim()}
              style={{
                width: '100%', background: accessCode.trim() ? ORANGE : 'rgba(255,255,255,.15)',
                color: 'white', border: 'none', padding: '.9rem', borderRadius: 12,
                fontWeight: 700, fontSize: '1rem', cursor: accessCode.trim() ? 'pointer' : 'not-allowed',
                fontFamily: FF, opacity: codeChecking ? .7 : 1,
              }}
            >
              {codeChecking ? 'Checking…' : 'Continue'}
            </button>
          </form>
        </div>
      </main>
    )
  }

  // Authed — form + recent list.
  return (
    <main style={wrap}>
      <div style={{ maxWidth: 560, width: '100%' }}>
        <div style={{ fontFamily: SERIF, fontStyle: 'italic', fontSize: '2rem', color: TEAL_LIGHT, textAlign: 'center', marginBottom: 4 }}>Tere Health</div>
        <div style={{ fontSize: '.75rem', color: 'rgba(212,238,240,.7)', letterSpacing: '.1em', textTransform: 'uppercase', textAlign: 'center', marginBottom: '1.5rem' }}>
          Send a patient to the queue
        </div>

        {lastResult && (
          <div style={{
            background: 'rgba(34,197,94,.15)', border: '1px solid rgba(34,197,94,.4)',
            borderRadius: 12, padding: '1rem 1.1rem', marginBottom: '1.25rem',
          }}>
            <div style={{ fontWeight: 700, color: '#86EFAC', marginBottom: 4 }}>
              {lastResult.name} sent to queue
            </div>
            <div style={{ color: 'rgba(255,255,255,.85)', fontSize: '.875rem' }}>
              {lastResult.smsOk
                ? `SMS sent to ${lastResult.phone}. The patient can tap the link to join triage.`
                : `Queued. SMS delivery could not be confirmed — please phone ${lastResult.phone} if they don't join shortly.`}
            </div>
            <button
              type="button"
              onClick={() => setLastResult(null)}
              style={{ marginTop: 10, background: 'transparent', color: TEAL_LIGHT, border: '1px solid rgba(212,238,240,.35)', padding: '.4rem .9rem', borderRadius: 8, fontFamily: FF, fontSize: '.8125rem', cursor: 'pointer' }}
            >
              Send another
            </button>
          </div>
        )}

        <form
          onSubmit={submit}
          style={{ background: 'rgba(11,110,118,.15)', border: '1px solid rgba(11,110,118,.4)', borderRadius: 16, padding: '1.5rem 1.25rem', marginBottom: '2rem' }}
        >
          <label style={label}>Patient name</label>
          <input
            style={input}
            type="text"
            value={patientName}
            onChange={e => setPatientName(e.target.value)}
            placeholder="First and last name"
            autoComplete="off"
          />

          <label style={label}>Date of birth</label>
          <div style={{ marginBottom: '.75rem' }}>
            <DobPicker value={patientDob} onChange={setPatientDob} />
          </div>

          <label style={label}>Mobile phone (027 / 022 / 021)</label>
          <input
            style={input}
            type="tel"
            value={patientPhone}
            onChange={e => setPatientPhone(e.target.value)}
            placeholder="027 123 4567"
            autoComplete="off"
          />
          {patientPhone && !phoneValid && (
            <div style={{ color: '#FCA5A5', fontSize: '.75rem', marginTop: -4, marginBottom: '.75rem' }}>
              Enter a NZ mobile starting with 027, 022, or 021.
            </div>
          )}

          <label style={label}>Reason for call</label>
          <textarea
            style={{ ...input, minHeight: 90, resize: 'vertical' }}
            value={reason}
            onChange={e => setReason(e.target.value)}
            placeholder="Brief reason the patient is calling in. The doctor will ask more detail."
          />

          <div style={{ ...label, marginTop: '.25rem' }}>Urgency</div>
          <div style={{ display: 'flex', gap: 10, marginBottom: '1rem' }}>
            {[
              { key: 'routine',  label: 'Routine' },
              { key: 'same-day', label: 'Same-day' },
              { key: 'urgent',   label: 'Urgent' },
            ].map(opt => (
              <label
                key={opt.key}
                style={{
                  flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                  padding: '.6rem .5rem', borderRadius: 10, cursor: 'pointer',
                  border: urgency === opt.key ? '1.5px solid rgba(127,196,200,.7)' : '1.5px solid rgba(255,255,255,.15)',
                  background: urgency === opt.key ? 'rgba(11,110,118,.35)' : 'rgba(255,255,255,.05)',
                  color: 'white', fontSize: '.875rem', fontWeight: 600,
                }}
              >
                <input
                  type="radio"
                  name="urgency"
                  checked={urgency === opt.key}
                  onChange={() => setUrgency(opt.key)}
                  style={{ accentColor: TEAL }}
                />
                {opt.label}
              </label>
            ))}
          </div>

          {submitError && (
            <div style={{ background: 'rgba(220,38,38,.15)', border: '1px solid rgba(220,38,38,.3)', color: '#FCA5A5', padding: '.6rem .8rem', borderRadius: 8, fontSize: '.8125rem', marginBottom: '.75rem' }}>{submitError}</div>
          )}

          <button
            type="submit"
            disabled={!formValid || submitting}
            style={{
              width: '100%',
              background: formValid ? ORANGE : 'rgba(255,255,255,.15)',
              color: 'white', border: 'none', padding: '1rem', borderRadius: 12,
              fontWeight: 700, fontSize: '1rem',
              cursor: formValid && !submitting ? 'pointer' : 'not-allowed',
              fontFamily: FF, opacity: submitting ? .7 : 1,
              boxShadow: formValid ? '0 4px 20px rgba(249,115,22,.35)' : 'none',
            }}
          >
            {submitting ? 'Sending…' : 'Send patient to queue'}
          </button>
        </form>

        <div style={{ marginBottom: '1.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 10 }}>
            <div style={{ fontWeight: 700, fontSize: '1rem', color: TEAL_LIGHT }}>Today's queue (this practice)</div>
            <div style={{ fontSize: '.75rem', color: 'rgba(212,238,240,.55)' }}>
              {recentLoading ? 'Refreshing…' : `Auto-refresh every 30s`}
            </div>
          </div>
          {recent.length === 0 ? (
            <div style={{ background: 'rgba(255,255,255,.05)', border: '1px dashed rgba(255,255,255,.1)', borderRadius: 12, padding: '1.25rem', textAlign: 'center', color: 'rgba(255,255,255,.6)', fontSize: '.875rem' }}>
              No consults sent yet today.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {recent.map(c => {
                const full = `${c.patient_first_name || ''} ${c.patient_last_name || ''}`.trim() || 'Unnamed patient'
                return (
                  <div
                    key={c.id}
                    style={{
                      background: 'rgba(255,255,255,.04)', border: '1px solid rgba(255,255,255,.08)',
                      borderRadius: 12, padding: '.9rem 1rem',
                      display: 'flex', flexDirection: 'column', gap: 6,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
                      <div style={{ fontWeight: 700, fontSize: '.95rem' }}>{full}</div>
                      <div style={{ color: statusColor(c.status), fontSize: '.75rem', fontWeight: 700, whiteSpace: 'nowrap' }}>
                        {statusLabel(c.status, c.overflow_taken_at)}
                      </div>
                    </div>
                    {c.chief_complaint && (
                      <div style={{ color: 'rgba(255,255,255,.75)', fontSize: '.8125rem', lineHeight: 1.45 }}>
                        {c.chief_complaint}
                      </div>
                    )}
                    <div style={{ color: 'rgba(212,238,240,.55)', fontSize: '.75rem' }}>
                      Sent {timeSince(c.created_at)} ago
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div style={{ textAlign: 'center', color: 'rgba(255,255,255,.45)', fontSize: '.7rem', marginTop: '1rem' }}>
          Emergency? Call 111 immediately.
        </div>
      </div>
    </main>
  )
}
