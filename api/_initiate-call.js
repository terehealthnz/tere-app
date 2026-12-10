import { AccessToken, SipClient, RoomServiceClient, AgentDispatchClient } from 'livekit-server-sdk'
import { createClient } from '@supabase/supabase-js'
import Stripe from 'stripe'
import { sendEmail , hasEmailProvider} from './_email-client.js'

// Normalise a phone number to E.164. Respects an explicit '+' prefix (the
// caller already supplied a country code — trust them, including AU +61 and
// US +1). Otherwise assume NZ. This bug bit us 2026-08-19 when Justin's
// US number +15419548763 was force-prepended with +64 → +6415419548763
// (nonsense number). Telnyx silently failed, no ring.
function toE164(phone) {
  const raw = String(phone || '').trim()
  if (!raw) return ''
  // Explicit country code already there — strip formatting, keep the '+'.
  if (raw.startsWith('+')) return '+' + raw.slice(1).replace(/\D/g, '')
  const digits = raw.replace(/\D/g, '')
  // NZ mobile/landline conventions
  if (digits.startsWith('640')) return `+64${digits.slice(3)}`
  if (digits.startsWith('64'))  return `+${digits}`
  if (digits.startsWith('0'))   return `+64${digits.slice(1)}`
  // Ambiguous bare digits with no '+' and no leading 0 — default NZ.
  return `+64${digits}`
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end()

  const { consultationId, providerId, providerName, forcePhone, sipOnly } = req.body
  if (!consultationId) return res.status(400).json({ error: 'consultationId required' })

  const supabase = createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
  )

  const { data: consult, error: fetchErr } = await supabase
    .from('consultations')
    .select('*')
    .eq('id', consultationId)
    .single()

  if (fetchErr || !consult) return res.status(404).json({ error: 'Consultation not found' })

  // sipOnly path — auto-fallback fired by the provider's ProviderConsult
  // when the LiveKit room's had no remote participant after ~15s. Just
  // dials the patient's phone into the existing room. Skips all the
  // consultation_type / status / email / SMS bookkeeping that the primary
  // Video/Phone button click already handled. Practice consults short-
  // circuit (no outbound side effects). Dedups against a live sip-patient-*
  // participant already in the room so a provider retry can't double-ring
  // the patient. See ProviderConsult.jsx call-mount effect for the client.
  if (sipOnly) {
    if (consult.is_practice) {
      return res.status(200).json({ ok: true, simulated: true, reason: 'practice_mode' })
    }
    const lkUrl        = process.env.LIVEKIT_URL
    const lkApiKey     = process.env.LIVEKIT_API_KEY
    const lkApiSecret  = process.env.LIVEKIT_API_SECRET
    const sipTrunkId   = process.env.LIVEKIT_SIP_TRUNK_ID
    const fromNumber   = process.env.TELNYX_VOICE_FROM_NUMBER
    if (!consult.patient_phone) return res.status(400).json({ ok: false, error: 'No phone number on record' })
    if (!lkUrl || !lkApiKey || !lkApiSecret || !sipTrunkId) {
      return res.status(500).json({ ok: false, error: 'LiveKit SIP not configured' })
    }
    const roomName = `tere-${consultationId.slice(0, 8)}`
    const httpUrl  = lkUrl.replace(/^wss?:\/\//, 'https://')
    // Dedup guard (A): if a sip-patient-* participant is already alive in
    // the room, skip the dial. LiveKit itself is the source of truth here
    // so a previously-ended call won't block a fresh retry.
    try {
      const roomService = new RoomServiceClient(httpUrl, lkApiKey, lkApiSecret)
      const participants = await roomService.listParticipants(roomName)
      const alreadySip = (participants || []).some(p => (p.identity || '').startsWith('sip-patient-'))
      if (alreadySip) {
        return res.status(200).json({ ok: true, skipped: true, reason: 'sip_participant_already_in_room' })
      }
    } catch (e) {
      // Room may not exist yet if provider hasn't joined — treat as "no
      // existing SIP participant" and proceed with the dial. Any other
      // listParticipants error is logged but doesn't block the fallback.
      console.error('[initiate-call sipOnly] listParticipants failed (proceeding with dial):', e.message)
    }
    try {
      const sip = new SipClient(httpUrl, lkApiKey, lkApiSecret)
      const participant = await sip.createSipParticipant(
        sipTrunkId,
        toE164(consult.patient_phone),
        roomName,
        {
          fromNumber,
          participantIdentity: `sip-patient-${consultationId.slice(0, 8)}`,
          participantName: consult.patient_first_name || 'Patient',
          krispEnabled: true,
          waitUntilAnswered: false,
        }
      )
      await supabase
        .from('consultations')
        .update({
          voice_call_id:      participant.sipCallId || participant.participantId,
          twilio_call_status: 'answered',
          call_started_at:    new Date().toISOString(),
        })
        .eq('id', consultationId)
      return res.status(200).json({ ok: true, sipCallId: participant.sipCallId, participantId: participant.participantId })
    } catch (e) {
      console.error('[initiate-call sipOnly] SIP dial failed:', e.message)
      return res.status(500).json({ ok: false, error: 'SIP dial failed' })
    }
  }

  // Sandbox safety gate — an outbound-to-patient endpoint on a practice
  // consult must never send email, SMS or place a SIP call. Sandbox seed
  // phones/emails can collide with real people (2026-09-20 incident: seed
  // phone +64211234501 dialled a real NZ mobile). We still update ring
  // bookkeeping fields so the sandbox UX matches live (the provider still
  // sees ring state on the queue), we just skip every external side effect.
  if (consult.is_practice) {
    const startedAt = new Date().toISOString()
    const attemptNum = (consult.join_attempts || 0) + 1
    const history = Array.isArray(consult.join_attempt_history) ? consult.join_attempt_history : []
    history.push({ at: startedAt, attempt: attemptNum, kind: 'ring_start', simulated: true })
    await supabase
      .from('consultations')
      .update({
        status: 'in_progress',
        started_at: startedAt,
        ring_started_at: startedAt,
        join_attempts: attemptNum,
        join_attempt_history: history,
        cooldown_until: null,
        ...(providerId ? { provider_id: providerId } : {}),
        ...(providerName ? { provider_display_name: providerName } : {}),
      })
      .eq('id', consultationId)
    // Return a well-formed token so the provider UI still connects to the
    // LiveKit room for their side of the practice call — the "patient" just
    // never dials in.
    const lkUrl = process.env.LIVEKIT_URL
    const lkApiKey = process.env.LIVEKIT_API_KEY
    const lkApiSecret = process.env.LIVEKIT_API_SECRET
    let token = null
    if (lkUrl && lkApiKey && lkApiSecret) {
      const at = new AccessToken(lkApiKey, lkApiSecret, {
        identity: `provider-${providerId || 'sim'}`,
        name: providerName || 'Provider',
      })
      at.addGrant({ roomJoin: true, room: `tere-${consultationId.slice(0, 8)}`, canPublish: true, canSubscribe: true })
      token = await at.toJwt()
    }
    // Dispatch the scribe agent into the practice room too, so providers can
    // self-test the AI scribe end-to-end without a real patient. Agent will
    // subscribe to the provider's mic alone (no patient participant exists in
    // practice mode) and write the transcript to this consult's row at
    // shutdown. Same dispatch call as the live-call path below; isolated to
    // the practice branch's return so a mis-config doesn't block the token
    // return. Idempotent per room.
    try {
      if (lkUrl && lkApiKey && lkApiSecret) {
        const { data: flag } = await supabase
          .from('feature_flags')
          .select('*')
          .eq('key', 'scribe_agent_enabled')
          .maybeSingle()
        const allow = flag && (flag.enabled || (Array.isArray(flag.provider_allowlist) && flag.provider_allowlist.includes(providerId)))
        if (allow) {
          const httpUrl = lkUrl.replace(/^wss?:\/\//, 'https://')
          const agentDispatch = new AgentDispatchClient(httpUrl, lkApiKey, lkApiSecret)
          const roomName = `tere-${consultationId.slice(0, 8)}`
          const result = await agentDispatch.createDispatch(roomName, 'tere-scribe', {
            metadata: JSON.stringify({ consultId: consultationId, practice: true }),
          })
          console.log('[initiate-call] scribe agent dispatched (practice)', { consultId: consultationId, dispatchId: result?.id })
        }
      }
    } catch (e) {
      console.error('[initiate-call] practice scribe dispatch failed:', e?.message || e)
    }
    return res.status(200).json({
      ok: true,
      simulated: true,
      reason: 'practice_mode',
      token,
      serverUrl: lkUrl,
      phoneBridge: { ok: false, simulated: true, error: 'Practice mode — outbound call suppressed' },
    })
  }

  const startedAt = new Date().toISOString()
  const attemptNum = (consult.join_attempts || 0) + 1
  const history = Array.isArray(consult.join_attempt_history) ? consult.join_attempt_history : []
  history.push({ at: startedAt, attempt: attemptNum, kind: 'ring_start' })

  // Overflow claim (2026-12-09 SouthLink). If this consult is practice-scoped
  // (rural_practice_id set) and the claiming provider is NOT scoped to that
  // practice, it's a Tere pool pickup after the practice queue timed out.
  // Stamp overflow_taken_at + overflow_taken_by_provider_id + flip
  // billing_mode to 'practice_overflow' so the monthly platform_invoices
  // ledger invoices the practice at Tere rates instead of including it in
  // the SaaS fee. Only fires once per consult (we only overwrite when
  // overflow_taken_at IS NULL to be safe on retries).
  let overflowPatch = {}
  try {
    if (
      providerId &&
      consult.rural_practice_id &&
      !consult.overflow_taken_at
    ) {
      const { data: provRow } = await supabase
        .from('providers')
        .select('rural_practice_id')
        .eq('id', providerId)
        .maybeSingle()
      const providerPracticeId = provRow?.rural_practice_id || null
      if (providerPracticeId !== consult.rural_practice_id) {
        overflowPatch = {
          overflow_taken_at: startedAt,
          overflow_taken_by_provider_id: providerId,
          billing_mode: 'practice_overflow',
        }
      }
    }
  } catch (e) {
    // Non-fatal. Provider lookup failure must not block the call. The
    // monthly invoice cron can reconcile missed overflow claims by
    // checking rural_practice_id + attending provider at close-out.
    console.error('[initiate-call] overflow claim lookup failed:', e?.message || e)
  }

  const { error: updateErr } = await supabase
    .from('consultations')
    .update({
      status: 'in_progress',
      started_at: startedAt,
      // Ring bookkeeping — the 90s ring window is enforced client-side; these
      // fields exist for audit + the queue-side cooldown countdown.
      ring_started_at: startedAt,
      join_attempts: attemptNum,
      join_attempt_history: history,
      cooldown_until: null,
      // Provider's Video / Phone button choice at call start is authoritative
      // over whatever the intake set — this is what both sides key off to
      // decide audio-only vs video (isPhone check in PatientCall + ProviderConsult).
      consultation_type: forcePhone ? 'phone' : 'video',
      ...(providerId ? { provider_id: providerId } : {}),
      ...(providerName ? { provider_display_name: providerName } : {}),
      ...overflowPatch,
    })
    .eq('id', consultationId)

  if (updateErr) { console.error('[initiate-call] updateErr failed:', updateErr); return res.status(500).json({ error: 'Server error' }) }

  // Payment is captured at note completion (not at call start) to allow method flexibility

  // Email patient — your doctor is ready
  const canEmail = hasEmailProvider()
  const appUrl = process.env.VITE_APP_URL || 'https://terehealth.co.nz'
  const firstName = consult.patient_first_name || 'there'
  // Patient-facing wording: always "your provider" — keeps copy neutral so it
  // works for nurses/PAs and doesn't tie the message to one clinician's name.
  const providerLabel = 'Your provider'
  const consultType = consult.consultation_type || 'video'
  // Include consultation id in the URL so patients opening the email in a
  // different browser/device (empty sessionStorage) can still join their call.
  const callJoinUrl = `${appUrl}/call?consultation=${consultationId}`

  // Ring-start email disabled for both Video and Phone paths. The waiting
  // room page polls consult status and shows "Your provider is ready"
  // when it flips to in_progress, which is enough for a patient watching
  // the tab. Anyone with the tab backgrounded gets caught by the 15s
  // SIP fallback on Video (or the immediate SIP dial on Phone). The
  // "we tried to reach you" email fires on provider-clicked Failed /
  // Return-to-queue via /api/ring-timeout instead — one email per real
  // failed attempt, no ring-start spam. Kept the branch so re-enabling
  // is a one-line flip if needed.
  if (false && canEmail && consult.patient_email && attemptNum === 1 && !forcePhone) {
    const subject = `${providerLabel} is ready for your ${consultType === 'phone' ? 'phone call' : 'video consultation'}`
    const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family:'Helvetica Neue',Arial,sans-serif;color:#1A2A33;max-width:580px;margin:0 auto;background:#fff">
  <div style="background:#0D2B45;padding:20px 28px">
    <div style="font-family:Georgia,serif;font-style:italic;color:#D4EEF0;font-size:20px">Tere Health</div>
  </div>
  <div style="padding:24px 28px">
    <p style="font-size:15px;margin:0 0 16px">Kia ora ${firstName},</p>
    <p style="font-size:16px;font-weight:700;color:#0B6E76;margin:0 0 16px">
      ${providerLabel} is ready for your consultation.
    </p>
    <p style="font-size:15px;line-height:1.7;color:#374151;margin:0 0 24px">
      Click the button below to join your consultation. If you have trouble connecting, we may also try calling your phone.
    </p>
    <div style="text-align:center;margin:28px 0">
      <a href="${callJoinUrl}" style="display:inline-block;background:#0B6E76;color:white;text-decoration:none;padding:14px 32px;border-radius:99px;font-size:16px;font-weight:700">
        Join consultation →
      </a>
    </div>
    <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:8px;padding:12px 16px;font-size:13px;color:#065F46;margin-top:24px">
      ✓ Your card hold is active. You'll be charged only for the method used, once your consultation is complete.
    </div>
    <div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:8px;padding:12px 16px;font-size:13px;color:#991B1B;margin-top:12px">
      ⚠️ <strong>In an emergency, call 111.</strong>
    </div>
  </div>
  <div style="background:#F8FAFC;padding:16px 28px;border-top:1px solid #E2E8F0;font-size:11px;color:#9CA3AF">
    Tere Health · terehealth.co.nz
  </div>
</body></html>`

    const text = `Kia ora ${firstName},\n\n${providerLabel} is ready for your consultation.\n\nJoin here: ${callJoinUrl}${consultType === 'phone' ? '\n\nIf you have trouble connecting, we may also try calling your phone.' : ''}\n\nIn an emergency, call 111.\n\nTere Health`

    sendEmail({
      from: 'Tere Health <hello@terehealth.co.nz>',
      replyTo: 'terehealthnz@gmail.com',
      to: [consult.patient_email],
      subject,
      html,
      text,
    }).catch(e => console.error('[initiate-call] email failed:', e.message))
  }

  // SMS kept ON for Video ring-start (cheap $0.03 insurance for
  // backgrounded/closed tabs — lets the patient tap into the browser from
  // lockscreen for a video call instead of only getting the SIP audio
  // fallback at 15s). Skipped on Phone (forcePhone) — the phone itself is
  // ringing them. Retry framing at attempt 2 gives the patient explicit
  // "second attempt — 90s to answer" pressure.
  if (consult.patient_phone && !forcePhone) {
    const callUrl = `${appUrl}/call?consultation=${consultationId}`
    // Attempt 2 gets urgency framing: if they miss this one, they're marked
    // no-show and the payment hold is released.
    const isRetry = attemptNum >= 2
    let smsBody
    if (isRetry) {
      smsBody = `Second attempt: ${providerLabel} is trying to reach you now. Please join within 90 seconds or your appointment will be released (no charge). ${callUrl}`
    } else {
      smsBody = consultType === 'phone'
        ? `${providerLabel} is ready for your phone consultation. Join: ${callUrl}`
        : `${providerLabel} is ready for your video consultation. Join: ${callUrl}`
    }
    fetch(`${appUrl}/api/sms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-tere-api-key': process.env.TERE_API_KEY || '' },
      body: JSON.stringify({ to: consult.patient_phone, message: smsBody, type: isRetry ? 'call_retry' : 'call_ready' }),
    }).catch(e => console.error('[initiate-call] sms failed:', e.message))
  }

  // Push notifications intentionally not sent here — they only reach patients
  // who added Tere to their home screen as a PWA, which is a tiny minority.
  // SMS + email above cover all real patients regardless of install state.

  // Generate LiveKit token for provider. All three env vars are required
  // in prod — a missing one used to silently return token=null which the
  // client mishandled as "no video widget renders". Now fail loud so
  // ProviderConsult surfaces a real error instead of a blank screen.
  const lkApiKey = process.env.LIVEKIT_API_KEY
  const lkApiSecret = process.env.LIVEKIT_API_SECRET
  const lkUrl = process.env.LIVEKIT_URL
  if (!lkApiKey || !lkApiSecret || !lkUrl) {
    const missing = [
      !lkApiKey    && 'LIVEKIT_API_KEY',
      !lkApiSecret && 'LIVEKIT_API_SECRET',
      !lkUrl       && 'LIVEKIT_URL',
    ].filter(Boolean).join(', ')
    console.error('[initiate-call] LiveKit env vars missing:', missing)
    return res.status(500).json({ error: `Video service misconfigured — missing ${missing}. Check Vercel env vars.` })
  }

  const at = new AccessToken(lkApiKey, lkApiSecret, {
    identity: `provider-${consultationId.slice(0, 8)}`,
    ttl: 7200,
  })
  at.addGrant({
    roomJoin: true,
    room: `tere-${consultationId.slice(0, 8)}`,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  })
  const token = await at.toJwt()

  // Server-side scribe: dispatch tere-scribe agent into the room. Idempotent
  // per room, so the sipOnly auto-fallback branch (which exits earlier) is
  // already covered by the dispatch that fired on the primary initiate-call.
  try {
    const { data: flag } = await supabase
      .from('feature_flags')
      .select('*')
      .eq('key', 'scribe_agent_enabled')
      .maybeSingle()
    const allow = flag && (flag.enabled || (Array.isArray(flag.provider_allowlist) && flag.provider_allowlist.includes(providerId)))
    if (allow) {
      const httpUrl = lkUrl.replace(/^wss?:\/\//, 'https://')
      const agentDispatch = new AgentDispatchClient(httpUrl, lkApiKey, lkApiSecret)
      const roomName = `tere-${consultationId.slice(0, 8)}`
      const result = await agentDispatch.createDispatch(roomName, 'tere-scribe', {
        metadata: JSON.stringify({ consultId: consultationId }),
      })
      console.log('[initiate-call] scribe agent dispatched', { consultId: consultationId, dispatchId: result?.id })
    }
  } catch (e) {
    console.error('[initiate-call] agent dispatch failed:', e)
  }

  // forcePhone path — patient wasn't online per the heartbeat check, so dial
  // their phone via LiveKit's SIP client (Telnyx trunk) and add them to the
  // same LiveKit room the provider is about to join. Falls back gracefully:
  // if any of the SIP env vars aren't set, we still return the LiveKit token
  // so the provider surface renders, but with a warning the caller can show.
  let phoneBridge = null
  if (forcePhone) {
    const sipTrunkId = process.env.LIVEKIT_SIP_TRUNK_ID
    const fromNumber = process.env.TELNYX_VOICE_FROM_NUMBER
    if (!consult.patient_phone) {
      phoneBridge = { ok: false, error: 'No phone number on record for this patient' }
    } else if (!lkApiKey || !lkApiSecret || !sipTrunkId) {
      phoneBridge = { ok: false, error: 'LiveKit SIP not configured (LIVEKIT_SIP_TRUNK_ID missing)' }
    } else {
      try {
        const httpUrl = lkUrl.replace(/^wss?:\/\//, 'https://')
        const sip = new SipClient(httpUrl, lkApiKey, lkApiSecret)
        const participant = await sip.createSipParticipant(
          sipTrunkId,
          toE164(consult.patient_phone),
          `tere-${consultationId.slice(0, 8)}`,
          {
            fromNumber,
            // Distinct identity from the browser patient (which uses
            // `patient-${consultationId.slice(0,8)}`). LiveKit's default
            // dup-identity policy kicks the older participant, which was
            // knocking the patient off their video feed the moment SIP
            // auto-fallback fired. `sip-patient-*` keeps both channels
            // independently alive.
            participantIdentity: `sip-patient-${consultationId.slice(0, 8)}`,
            participantName: consult.patient_first_name || 'Patient',
            krispEnabled: true,
            waitUntilAnswered: false,
          }
        )
        await supabase
          .from('consultations')
          .update({
            voice_call_id:      participant.sipCallId || participant.participantId,
            twilio_call_status: 'answered',
            call_started_at:    new Date().toISOString(),
          })
          .eq('id', consultationId)
        phoneBridge = { ok: true, sipCallId: participant.sipCallId, participantId: participant.participantId }
      } catch (e) {
        console.error('[initiate-call] SIP dial failed:', e.message)
        phoneBridge = { ok: false, error: 'SIP dial failed' }
      }
    }
  }

  return res.status(200).json({ ok: true, token, serverUrl: lkUrl, phoneBridge })
}
