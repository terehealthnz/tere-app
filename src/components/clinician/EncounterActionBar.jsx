// EncounterActionBar — four-button provider action row for a consultation.
//
//   [ Video ]  [ Phone ]  [ No Answer ]  [ Complete Encounter ]
//
// Rendered on the queue-detail patient page, the in-call ProviderConsult
// screen, and anywhere else a provider needs to act on a consult. Replaces
// the previous "auto-push to notes when the LiveKit call ends" behaviour —
// now the transition to the notes screen only happens when the provider
// explicitly clicks Complete Encounter.
//
// Video vs Phone is an explicit provider choice (2026-09-28): the earlier
// single "Call" button lied — it read "phone" but started video. Providers
// know from the waiting-room state whether the patient can do video, so
// making them pick is faster than the hidden 15s fallback and clearer for
// rural-older patients where phone is the norm. onCall receives the chosen
// channel ('livekit' | 'phone') and the parent wires forcePhone accordingly.

import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { encounterAction } from '../../lib/supabase'
import AccConfirmModal from './AccConfirmModal'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const RED  = '#DC2626'

// Decide whether the Complete Encounter click needs to gate on the ACC
// confirmation popup. Fires every time the consult is still flagged ACC
// AND provider hasn't explicitly converted it themselves — including after
// a prior answer. Patrick 2026-10-16: previously we skipped if
// acc_provider_confirmed_at / _declined_at was already stamped (one-shot
// gate), but that left providers with no way to change their mind at close
// if they'd mis-answered the earlier popup. Chart-level toggle buttons
// handle the explicit undo path; this re-fire catches the "I want to
// reconsider at close" case. Provider-converted (acc_converted_by_provider)
// consults still skip the popup because the convert flow is an explicit
// affirmation of ACC — no need to re-ask.
function needsAccConfirmation(consult) {
  if (!consult) return false
  const flaggedAcc = consult.is_acc === true || consult.acc_eligible === 'yes'
  if (!flaggedAcc) return false
  if (consult.acc_converted_by_provider) return false
  return true
}

export default function EncounterActionBar({
  consultationId,
  consult,     // optional: full consultation row — used to detect is_practice
  onCall,      // optional: (deliveryChannel: 'livekit' | 'phone', reason: string) => void
  onNoAnswer,  // optional: (res: { dismissed?: boolean, smsSent?: boolean, consultation? }) => void
  onComplete,  // optional: () => void — defaults to navigate('/provider/notes/:id')
  disabled = false,
  compact = false,
  // In post-call overlays the Call button is nonsensical (you can't call
  // from an "ended" state) — hide it so providers only see No Answer +
  // Complete Encounter.
  hideCall = false,
  // IN-3589 Round 3 (Noel Babu 2026-12-20): remind the provider to verify
  // the HNZ NHI candidate against the patient on the call before closing
  // the consult. Soft gate (reminder, not block) — the provider can
  // "Complete anyway" if the patient has already left; the skip + the
  // original candidate state are audit-logged.
  nhiVerificationPending = false,
  onJumpToVerify,           // () => void — scrolls the Verify card into view
}) {
  const navigate = useNavigate()
  const [busy, setBusy] = useState(null)  // 'call_video' | 'call_phone' | 'no_answer' | 'complete' | null
  const [accGateOpen, setAccGateOpen] = useState(false)
  const [nhiReminderOpen, setNhiReminderOpen] = useState(false)
  const isPractice = !!consult?.is_practice

  async function fire(action, cb, channelOverride) {
    if (busy || disabled) return
    setBusy(action)
    try {
      // Practice consults now run the real LiveKit stack so the scribe agent
      // dispatches + transcribes against the provider's mic — otherwise there
      // is no way to verify scribe end-to-end without touching real patient
      // data. The _initiate-call.js practice-video branch tags the room with
      // metadata.practice=true for the agent.
      const isCall = action === 'call_video' || action === 'call_phone'
      const serverAction = isCall ? 'call' : action
      const res = await encounterAction(consultationId, serverAction)
      if (typeof cb === 'function') cb({ ...res, deliveryChannel: channelOverride || res.deliveryChannel })
    } catch (e) {
      console.error(`[encounter-action] ${action} failed:`, e.message)
      alert(`Failed to record ${action.replace('_', ' ')}: ${e.message}`)
    } finally {
      setBusy(null)
    }
  }

  const gap = compact ? 6 : 8
  const pad = compact ? '.5rem .75rem' : '.75rem 1rem'
  const font = compact ? '.8125rem' : '.9375rem'

  return (
    <div style={{ display: 'flex', gap, width: '100%' }}>
      {!hideCall && (
        <>
          <button
            type="button"
            onClick={() => fire('call_video', (res) => {
              if (typeof onCall === 'function') onCall(res.deliveryChannel || 'livekit', res.reason)
              else navigate(`/provider/consult/${consultationId}`)
            }, 'livekit')}
            disabled={busy !== null || disabled}
            style={{
              flex: 1, background: TEAL, color: 'white', border: 'none',
              borderRadius: 10, padding: pad, fontSize: font, fontWeight: 700,
              fontFamily: 'Plus Jakarta Sans, sans-serif',
              cursor: (busy || disabled) ? 'not-allowed' : 'pointer',
              opacity: (busy && busy !== 'call_video') ? .5 : 1,
            }}>
            {busy === 'call_video' ? '…' : (isPractice ? '🎥 Video (practice)' : '🎥 Video')}
          </button>
          {!isPractice && (
            <button
              type="button"
              onClick={() => fire('call_phone', (res) => {
                if (typeof onCall === 'function') onCall('phone', res.reason)
                else navigate(`/provider/consult/${consultationId}`)
              }, 'phone')}
              disabled={busy !== null || disabled}
              style={{
                flex: 1, background: 'white', color: TEAL, border: `1.5px solid ${TEAL}`,
                borderRadius: 10, padding: pad, fontSize: font, fontWeight: 700,
                fontFamily: 'Plus Jakarta Sans, sans-serif',
                cursor: (busy || disabled) ? 'not-allowed' : 'pointer',
                opacity: (busy && busy !== 'call_phone') ? .5 : 1,
              }}>
              {busy === 'call_phone' ? '…' : '📞 Phone'}
            </button>
          )}
        </>
      )}

      <button
        type="button"
        onClick={() => fire('no_answer', (res) => { if (typeof onNoAnswer === 'function') onNoAnswer(res) })}
        disabled={busy !== null || disabled}
        style={{
          flex: 1, background: 'white', color: '#B45309', border: `1.5px solid #F59E0B`,
          borderRadius: 10, padding: pad, fontSize: font, fontWeight: 700,
          fontFamily: 'Plus Jakarta Sans, sans-serif',
          cursor: (busy || disabled) ? 'not-allowed' : 'pointer',
          opacity: (busy && busy !== 'no_answer') ? .5 : 1,
        }}>
        {busy === 'no_answer' ? '…' : 'No Answer'}
      </button>

      <button
        type="button"
        onClick={() => {
          // Reminder-first flow (IN-3589 Round 3): NHI verification still
          // pending → remind the provider while the patient is probably
          // still on the call. Skip in practice/sandbox so training doesn't
          // nag. The reminder is a soft gate — provider can still complete
          // if the patient has already left.
          if (nhiVerificationPending && !isPractice) {
            setNhiReminderOpen(true)
            return
          }
          // ACC confirmation gate: if this consult is still flagged ACC from
          // patient triage and the provider hasn't answered, open the popup
          // first. The actual complete_encounter fires in onDecided below.
          if (needsAccConfirmation(consult) && !isPractice) {
            setAccGateOpen(true)
            return
          }
          fire('complete_encounter', () => {
            if (typeof onComplete === 'function') onComplete()
            else navigate(`/provider/notes/${consultationId}`)
          })
        }}
        disabled={busy !== null || disabled}
        style={{
          flex: 1, background: NAVY, color: 'white', border: 'none',
          borderRadius: 10, padding: pad, fontSize: font, fontWeight: 700,
          fontFamily: 'Plus Jakarta Sans, sans-serif',
          cursor: (busy || disabled) ? 'not-allowed' : 'pointer',
          opacity: (busy && busy !== 'complete_encounter') ? .5 : 1,
        }}>
        {busy === 'complete_encounter' ? '…' : '✓ Complete Encounter'}
      </button>

      {nhiReminderOpen && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(13,43,69,.55)', zIndex: 9999,
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem',
        }}>
          <div style={{
            background: 'white', borderRadius: 16, maxWidth: 480, width: '100%',
            padding: '1.5rem', fontFamily: 'Plus Jakarta Sans, sans-serif',
            boxShadow: '0 20px 50px rgba(0,0,0,.25)',
          }}>
            <div style={{ fontSize: '1.125rem', fontWeight: 800, color: NAVY, marginBottom: '.5rem' }}>
              Verify the NHI before completing
            </div>
            <div style={{ fontSize: '.875rem', color: '#374151', lineHeight: 1.5, marginBottom: '1rem' }}>
              Health NZ requires a clinician to confirm the HNZ candidate matches the patient (name, DOB, gender, primary residential address) before the NHI is attached. If the patient is still on the call, verify now; otherwise you can complete and the NHI will stay unverified on the record.
            </div>
            <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button
                onClick={() => {
                  setNhiReminderOpen(false)
                  if (typeof onJumpToVerify === 'function') onJumpToVerify()
                }}
                style={{
                  background: NAVY, color: 'white', border: 'none',
                  padding: '.55rem 1rem', borderRadius: 8, fontFamily: 'inherit',
                  fontSize: '.875rem', fontWeight: 700, cursor: 'pointer',
                }}>
                Go to Verify card
              </button>
              <button
                onClick={() => {
                  setNhiReminderOpen(false)
                  // Continue the existing complete flow (ACC gate if needed, then fire).
                  if (needsAccConfirmation(consult) && !isPractice) {
                    setAccGateOpen(true)
                    return
                  }
                  fire('complete_encounter', () => {
                    if (typeof onComplete === 'function') onComplete()
                    else navigate(`/provider/notes/${consultationId}`)
                  })
                }}
                style={{
                  background: 'white', color: '#6B7280', border: '1px solid #D1D5DB',
                  padding: '.55rem 1rem', borderRadius: 8, fontFamily: 'inherit',
                  fontSize: '.875rem', fontWeight: 600, cursor: 'pointer',
                }}>
                Complete anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {accGateOpen && (
        <AccConfirmModal
          consultationId={consultationId}
          consult={consult}
          onDecided={() => {
            setAccGateOpen(false)
            // Fire the real completion handler now that the provider has
            // answered. The consult row is already patched server-side with
            // their decision, so needsAccConfirmation() will return false
            // on any subsequent close.
            fire('complete_encounter', () => {
              if (typeof onComplete === 'function') onComplete()
              else navigate(`/provider/notes/${consultationId}`)
            })
          }}
        />
      )}
    </div>
  )
}
