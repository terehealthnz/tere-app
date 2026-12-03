// POST /api/encounter-action?id=<consult-uuid>
//   Body: { action: 'call' | 'no_answer' | 'complete_encounter' }
//
// Single endpoint for the three EncounterActionBar buttons. Provider-authed.
// Each action performs a small, well-defined state transition on the consult
// and writes an audit log entry so an auditor can reconstruct exactly what
// happened, when, and by whom.
//
// action='call'
//   - Increments call_attempts
//   - Updates last_attempt_at
//   - Returns { deliveryChannel: 'livekit' | 'phone', reason } based on how
//     recent last_seen_at is (<30s → livekit, else phone). Client uses this
//     to decide whether to render the LiveKit call surface or trigger the
//     phone bridge.
//
// action='no_answer'
//   - Increments no_answer_count + call_attempts
//   - Updates last_attempt_at
//   - On the THIRD no-answer: dismisses the consult (status='no_show'),
//     sets no_show_at, and sends a friendly "start fresh when you're ready"
//     SMS to the patient. Response includes { dismissed: true, smsSent: bool }
//     so the client can update the queue view + show a toast.
//
// action='complete_encounter'
//   - Sets encounter_completed_at = now()
//   - Client navigates to the notes screen; encounter is considered closed.

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'
import { resolveDataMode } from './_provider-access-gate.js'
import { recordCallAttempt } from './_call-attempts-lib.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

const FRESHNESS_MS = 30 * 1000  // 30s — matches the 15s heartbeat interval on the client

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
  const auth = await guardProvider(req, res)
  if (!auth) return

  // Practice-mode scope for encounter state transitions.
  const { practice } = resolveDataMode(auth.provider, req)

  const { id } = req.query || {}
  if (!id) return res.status(400).json({ error: 'id query param required' })
  const { action } = req.body || {}
  if (!action) return res.status(400).json({ error: 'action required' })

  const supabase = admin()
  const { data: consult, error: getErr } = await supabase
    .from('consultations')
    .select('id, status, call_attempts, no_answer_count, last_seen_at, patient_id, patient_phone, provider_id, is_acc, acc_eligible, acc_provider_confirmed_at, acc_provider_declined_at, acc_converted_by_provider')
    .eq('id', id)
    .eq('is_practice', practice)
    .maybeSingle()
  if (getErr) { console.error('[encounter-action] getErr failed:', getErr); return res.status(500).json({ error: 'Server error' }) }
  if (!consult) return res.status(404).json({ error: 'Consultation not found' })

  // SERVER-SIDE ACC GATE — Patrick 2026-11-24, 2nd lost-money incident.
  // If the consult is flagged ACC (from patient triage) and the provider
  // hasn't explicitly confirmed OR declined, refuse complete_encounter.
  // The client AccConfirmModal is helpful but dismissable in edge cases
  // (window close, nav away, UI race). This is the belt that stops a
  // closed-and-forgotten consult from locking Tere into the $25 ACC
  // co-pay rate when the provider meant to charge $65 non-ACC. The
  // client error message tells the provider exactly how to unblock.
  if (action === 'complete_encounter' && !practice) {
    const flaggedAcc = consult.is_acc === true || consult.acc_eligible === 'yes'
    const alreadyDecided = !!consult.acc_provider_confirmed_at
                        || !!consult.acc_provider_declined_at
                        || !!consult.acc_converted_by_provider
    if (flaggedAcc && !alreadyDecided) {
      return res.status(409).json({
        error: 'ACC decision required before completing this encounter.',
        code: 'ACC_UNDECIDED',
        hint: 'Open the chart, hit the "Not ACC — reclassify" (or confirm ACC) button, answer the popup, then try Complete Encounter again. This gate exists because closed-without-decision consults bill at the $25 ACC co-pay rate even when the visit wasn\'t injury-related.',
      })
    }
  }

  // Ownership check — provider can action their own consult, admins and
  // supervisors can action any (covering shift, escalation). Unclaimed
  // consults (provider_id null) are queue items any provider may pick up
  // by calling — this matches how the queue actually works. Blocks
  // provider A from mutating provider B's consult state (no-show spam,
  // completion tampering).
  const isPrivileged = auth.provider.is_admin || auth.provider.is_supervisor
  const owns = consult.provider_id === auth.provider.id || consult.provider_id == null
  if (!isPrivileged && !owns) {
    return res.status(403).json({ error: 'Not authorised for this consultation.' })
  }

  const now = new Date().toISOString()
  let patch = {}
  let response = { ok: true, action }

  if (action === 'call') {
    patch = {
      call_attempts:   (consult.call_attempts || 0) + 1,
      last_attempt_at: now,
    }
    // Route decision: LiveKit if patient heartbeat is fresh, phone otherwise.
    const lastSeen = consult.last_seen_at ? new Date(consult.last_seen_at).getTime() : 0
    const ageMs = Date.now() - lastSeen
    response.deliveryChannel = ageMs < FRESHNESS_MS ? 'livekit' : 'phone'
    response.reason = ageMs < FRESHNESS_MS
      ? `Patient online (last seen ${Math.round(ageMs / 1000)}s ago)`
      : consult.last_seen_at
        ? `Patient offline (last seen ${Math.round(ageMs / 1000)}s ago); using phone bridge`
        : 'No patient heartbeat recorded; using phone bridge'

  } else if (action === 'no_answer') {
    const newCount = (consult.no_answer_count || 0) + 1
    patch = {
      call_attempts:   (consult.call_attempts || 0) + 1,
      no_answer_count: newCount,
      last_attempt_at: now,
    }
    // Attempts 1 & 2: release the consult back to the queue. Status flips
    // from in_progress → waiting and provider_id clears so the row shows
    // as "In queue" (not "In Progress — locked to X") on every provider's
    // dashboard, and any provider can re-pick it for retry. No cooldown —
    // Patrick's rule: patient stays visible for the 3-attempt window.
    if (newCount < 3) {
      patch.status = 'waiting'
      patch.provider_id = null
      patch.provider_display_name = null
    }
    // Three strikes → dismiss the consult from the active queue and text
    // the patient a friendly invitation to start over. The consult isn't
    // deleted — audit + no-show reporting still needs the row — it's just
    // moved out of the active-queue statuses.
    if (newCount >= 3) {
      patch.status = 'no_show'
      patch.no_show_at = now
      response.dismissed = true

      // Best-effort SMS — a failure here shouldn't block the dismiss.
      if (consult.patient_phone) {
        const appUrl = process.env.VITE_APP_URL || 'https://terehealth.co.nz'
        const smsBody = "Kia ora from Tere Health. We tried to call you a few times but couldn't get through — no problem at all. Whenever you're ready, just start a fresh consultation here: " + appUrl
        try {
          const smsRes = await fetch(`${appUrl}/api/sms`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-tere-api-key': process.env.TERE_API_KEY || '' },
            body: JSON.stringify({ to: consult.patient_phone, message: smsBody, type: 'no_answer_dismiss' }),
          })
          response.smsSent = smsRes.ok
          if (!smsRes.ok) {
            const body = await smsRes.text().catch(() => '')
            console.error('[encounter-action] SMS send returned non-OK:', smsRes.status, body)
          }
        } catch (e) {
          response.smsSent = false
          console.error('[encounter-action] SMS send failed:', e.message)
        }
      } else {
        response.smsSent = false
      }
    }

  } else if (action === 'complete_encounter') {
    patch = { encounter_completed_at: now }

  } else {
    return res.status(400).json({ error: `Unknown action: ${action}` })
  }

  const { data: updated, error: updErr } = await supabase
    .from('consultations')
    .update(patch)
    .eq('id', id)
    .eq('is_practice', practice)
    .select('id, status, call_attempts, no_answer_count, encounter_completed_at, last_attempt_at, no_show_at')
    .maybeSingle()
  if (updErr) { console.error('[encounter-action] updErr failed:', updErr); return res.status(500).json({ error: 'Server error' }) }

  // Audit log — one row per button press. Best-effort; a logging failure
  // does not roll back the state transition.
  try {
    await supabase.from('audit_logs').insert({
      event_type:      `encounter.${action}`,
      provider_id:     auth.provider?.id || null,
      provider_name:   auth.email || null,
      consultation_id: id,
      metadata: { actor_email: auth.email || null, target_type: 'consultation', patch },
    })
  } catch (e) {
    console.error('[encounter-action] audit log write failed:', e.message)
  }

  response.consultation = updated

  // Per-attempt timeline row. Independent of audit_logs (that's security
  // audit; this is clinical defensibility). Written for the two button
  // paths that actually represent "we tried to reach the patient."
  // complete_encounter isn't a contact attempt so we skip it.
  if (action === 'call' || action === 'no_answer') {
    const channel = action === 'call'
      ? (response.deliveryChannel === 'livekit' ? 'video' : 'phone')
      : 'unknown'
    const outcome = action === 'call'
      ? 'attempted'
      : (response.dismissed ? 'dismissed_no_show' : 'no_answer')
    await recordCallAttempt(supabase, {
      consultationId:      id,
      providerId:          auth.provider?.id || null,
      providerDisplayName: auth.provider?.display_name || auth.email || null,
      channel,
      outcome,
      outcomeAt:           action === 'no_answer' ? now : null,
      reason:              action === 'call' ? (response.reason || null) : null,
    })
  }

  return res.status(200).json(response)
}
