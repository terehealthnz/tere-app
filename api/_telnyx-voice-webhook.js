// _telnyx-voice-webhook.js — inbound voice IVR for practice-scoped triage.
//
// POST /api/telnyx-voice-webhook
//
// Patient dials a Telnyx DID that's mapped to a rural_practice via
// rural_practices.telnyx_voice_did. This webhook receives every Call Control
// event for the call and drives an IVR state machine:
//
//   1. Greet + record-consent announcement
//   2. Capture DOB via DTMF (8 digits, DDMMYYYY)
//   3. Record caller's full name (6 seconds)
//   4. Record chief complaint (30 seconds)
//   5. Thank-you + hangup
//   6. Create practice-scoped consultation, fire resume-link SMS
//
// State is persisted in phone_ivr_sessions keyed by call_control_id because
// Telnyx delivers each event via a fresh HTTPS POST and serverless has no
// in-process memory between invocations.
//
// Webhook security is Ed25519 signature verification (same pattern as
// _telnyx-inbound-fax.js). No shared auth required — the DID + practice
// mapping on rural_practices is the authorisation.
//
// Configure in Telnyx Portal:
//   Voice API → Applications → create Call Control App
//     Webhook URL:     https://terehealth.co.nz/api/telnyx-voice-webhook
//     Webhook API ver: 2
//     Assign the pilot DID to this application
//   Assign the DID to the rural_practice via:
//     UPDATE rural_practices SET telnyx_voice_did='+643568xxxx' WHERE slug='<pilot>';
//   Enable the flag:
//     UPDATE feature_flags SET enabled=true WHERE key='phone_ivr_enabled';
//
// Env vars required (reused from inbound-fax integration):
//   TELNYX_API_KEY           — bearer for Telnyx REST API
//   TELNYX_PUBLIC_KEY        — Ed25519 pubkey from the Call Control App
//   VITE_SUPABASE_URL        — service-role Supabase client
//   SUPABASE_SERVICE_ROLE_KEY

import { createClient } from '@supabase/supabase-js'
import { createPublicKey, verify as verifyEd25519 } from 'node:crypto'
import { isFlagEnabled } from './_flags-server.js'
import { createPracticeScopedConsult } from './_phone-intake-consult.js'
// sendSms removed 2027-01-02: phone IVR is callback-only now, no link SMS.

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

// ── Signature verification ──────────────────────────────────────────────────
// Lifted verbatim from _telnyx-inbound-fax.js. Ed25519 over `${ts}|${rawBody}`,
// 5-min skew window.

function verifyTelnyxSignature({ signatureB64, timestamp, rawBody, publicKeyPem }) {
  if (!signatureB64 || !timestamp || !publicKeyPem) return false
  const skew = Math.abs(Date.now() / 1000 - Number(timestamp))
  if (!Number.isFinite(skew) || skew > 300) return false
  try {
    const signature = Buffer.from(signatureB64, 'base64')
    const message   = Buffer.from(`${timestamp}|${rawBody}`, 'utf8')
    const key       = createPublicKey({ key: publicKeyPem, format: 'pem' })
    return verifyEd25519(null, message, key, signature)
  } catch {
    return false
  }
}

function normalisePublicKey(raw) {
  if (!raw) return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('-----BEGIN')) return trimmed
  const derPrefix = Buffer.from('302a300506032b6570032100', 'hex')
  const keyBytes  = Buffer.from(trimmed, 'base64')
  if (keyBytes.length !== 32) return null
  const spki    = Buffer.concat([derPrefix, keyBytes]).toString('base64')
  const wrapped = spki.match(/.{1,64}/g).join('\n')
  return `-----BEGIN PUBLIC KEY-----\n${wrapped}\n-----END PUBLIC KEY-----\n`
}

// ── Telnyx Call Control command dispatch ────────────────────────────────────
// Thin wrapper over the REST API. Returns { ok, status } so the caller can
// log but we never throw on network failure — a failed command typically
// just means the caller hung up between our 200-return and this call, and
// Telnyx itself will fire call.hangup shortly after.

const TELNYX_BASE = 'https://api.telnyx.com/v2'
// NZ-plausible TTS. Polly's Olivia (Neural, en-AU) reads like a measured
// Australasian nurse — the closest acceptable voice given Polly has no
// en-NZ offering. Fallback to `female` lets Telnyx pick a default if the
// specific voice ID is rejected.
const TTS_VOICE    = 'Polly.Olivia-Neural'
const TTS_LANGUAGE = 'en-AU'

async function telnyxCommand(callControlId, action, body) {
  const key = process.env.TELNYX_API_KEY
  if (!key) {
    console.error('[telnyx-voice-webhook] TELNYX_API_KEY missing — cannot issue', action)
    return { ok: false, status: 0 }
  }
  try {
    const r = await fetch(`${TELNYX_BASE}/calls/${encodeURIComponent(callControlId)}/actions/${action}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${key}`,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify(body || {}),
    })
    if (!r.ok) {
      const txt = await r.text().catch(() => '')
      console.warn(`[telnyx-voice-webhook] ${action} failed:`, r.status, txt.slice(0, 200))
    }
    return { ok: r.ok, status: r.status }
  } catch (e) {
    console.error(`[telnyx-voice-webhook] ${action} threw:`, e?.message || e)
    return { ok: false, status: 0 }
  }
}

function speak(callControlId, text) {
  return telnyxCommand(callControlId, 'speak', {
    payload: text,
    voice: TTS_VOICE,
    language: TTS_LANGUAGE,
  })
}

function gatherDtmf(callControlId, promptText, {
  minDigits = 8, maxDigits = 8, timeoutMs = 20000, terminatingDigit = null,
} = {}) {
  return telnyxCommand(callControlId, 'gather_using_speak', {
    payload: promptText,
    voice: TTS_VOICE,
    language: TTS_LANGUAGE,
    minimum_digits: minDigits,
    maximum_digits: maxDigits,
    timeout_millis: timeoutMs,
    inter_digit_timeout_millis: 8000,
    ...(terminatingDigit ? { terminating_digit: terminatingDigit } : {}),
  })
}

function startRecording(callControlId, { maxSeconds = 6 } = {}) {
  return telnyxCommand(callControlId, 'record_start', {
    format: 'mp3',
    channels: 'single',
    max_length: maxSeconds,
    play_beep: true,
  })
}

function hangup(callControlId) {
  return telnyxCommand(callControlId, 'hangup', {})
}

// ── IVR copy ────────────────────────────────────────────────────────────────
// Short, calm, no response-time promises. Record-consent announcement is
// up-front per HIPC Rule 3 collection notice. House style: no em-dashes,
// no "within X minutes" claims.

// Prompts. greeting() takes the practice name so the caller hears the
// practice they actually rang (e.g. "Omaka Medical Centre triage line"),
// not the platform operator's name. Everything else is static.
const COPY = {
  greeting: (practiceName) => (
    `Kia ora, this is the ${practiceName || 'practice'} triage line. ` +
    'For your safety, this call will be recorded and attached to your health record. ' +
    'In an emergency, hang up and dial one one one. ' +
    'I will ask you three quick questions and then a doctor will call you back on this number at the earliest available time.'
  ),
  dobPrompt: (
    'Please enter your date of birth on the phone keypad. ' +
    'Day, then month, then year. ' +
    'For example, if you were born on the twenty ninth of October nineteen ninety two, enter two nine, one zero, nine two. ' +
    'Press hash when you are done.'
  ),
  dobInvalid: (
    'I could not understand your date of birth. ' +
    'A doctor will still call you back on this number. Goodbye.'
  ),
  namePrompt: (
    'Please say your full name after the tone. You have six seconds.'
  ),
  complaintPrompt: (
    'Please briefly describe why you are calling today. You have thirty seconds.'
  ),
  thanks: (
    'Thank you. A doctor will call you back on this number at the earliest available time. ' +
    'Please keep your phone with you. Goodbye.'
  ),
  practiceClosed: (
    'Sorry, this number is not currently active for Tere triage. ' +
    'Please contact your practice during business hours. Goodbye.'
  ),
}

// ── DTMF date-of-birth parser ───────────────────────────────────────────────
// Accepts DDMMYYYY (8 digits) or DDMMYY (6 digits, 2-digit year). The prompt
// shows the shorter form ("29/10/92") because it's the NZ conversational
// norm; many callers will key in 6 digits even if we ask for 8. Sliding
// century window: yy 00-30 → 20xx, yy 31-99 → 19xx (a 30-year lookahead from
// today so newborns aren't misclassified as a century old, while keeping
// typical adult patients in the 20th century).
// Returns { iso, raw } on success, null on failure.

function parseDobDigits(raw) {
  if (!raw || typeof raw !== 'string') return null
  const digits = raw.replace(/\D/g, '')
  if (digits.length !== 6 && digits.length !== 8) return null
  const dd = Number(digits.slice(0, 2))
  const mm = Number(digits.slice(2, 4))
  let yyyy
  if (digits.length === 8) {
    yyyy = Number(digits.slice(4, 8))
  } else {
    const yy = Number(digits.slice(4, 6))
    // Newborns born this year get yy 25 → 2025; a 95-year-old gets yy 30 → 1930.
    // Cut-off at 30 gives a 5-year forward margin against keying errors.
    yyyy = yy <= 30 ? 2000 + yy : 1900 + yy
  }
  if (!(yyyy >= 1900 && yyyy <= new Date().getUTCFullYear())) return null
  if (!(mm >= 1 && mm <= 12)) return null
  if (!(dd >= 1 && dd <= 31)) return null
  const iso = `${yyyy.toString().padStart(4, '0')}-${mm.toString().padStart(2, '0')}-${dd.toString().padStart(2, '0')}`
  // Round-trip validate so Feb 30 gets rejected.
  const parsed = new Date(iso + 'T00:00:00Z')
  if (parsed.getUTCFullYear() !== yyyy || parsed.getUTCMonth() + 1 !== mm || parsed.getUTCDate() !== dd) {
    return null
  }
  return { iso, raw: digits }
}

// ── NZ phone normaliser for caller ID ───────────────────────────────────────
// Telnyx caller ID arrives in E.164 (e.g. +64220172413). If an unknown
// non-E.164 shape ever slips through we return it unchanged — downstream
// sendSms() runs the real normalisation.

function normaliseCallerId(raw) {
  if (!raw) return null
  const s = String(raw).trim()
  if (!s) return null
  return s
}

// ── Session helpers ─────────────────────────────────────────────────────────

async function loadOrCreateSession(supabase, { callControlId, dialedDid, callerPhone, practice }) {
  const { data: existing } = await supabase
    .from('phone_ivr_sessions')
    .select('*')
    .eq('call_control_id', callControlId)
    .maybeSingle()
  if (existing) return existing

  const { data: inserted, error } = await supabase
    .from('phone_ivr_sessions')
    .insert({
      call_control_id:   callControlId,
      rural_practice_id: practice.id,
      dialed_did:        dialedDid,
      caller_phone:      callerPhone,
      step:              'initiated',
    })
    .select('*')
    .single()
  if (error) {
    console.error('[telnyx-voice-webhook] session insert failed:', error.message)
    return null
  }
  return inserted
}

async function updateSession(supabase, callControlId, patch) {
  const { error } = await supabase
    .from('phone_ivr_sessions')
    .update(patch)
    .eq('call_control_id', callControlId)
  if (error) {
    console.error('[telnyx-voice-webhook] session update failed:', error.message)
  }
}

async function lookupPracticeByDid(supabase, did) {
  if (!did) return null
  const { data, error } = await supabase
    .from('rural_practices')
    .select('id, name, slug, telnyx_voice_did, overflow_timeout_minutes, active')
    .eq('telnyx_voice_did', did)
    .maybeSingle()
  if (error) {
    console.error('[telnyx-voice-webhook] practice lookup failed:', error.message)
    return null
  }
  return data && data.active ? data : null
}

// ── Consult creation (called when complaint recording completes OR as salvage on hangup) ─

async function createConsultForSession(supabase, session, { reviewNeeded = true } = {}) {
  if (session.consultation_id) return session.consultation_id

  const { data: practice } = await supabase
    .from('rural_practices')
    .select('id, name, slug, overflow_timeout_minutes')
    .eq('id', session.rural_practice_id)
    .maybeSingle()
  if (!practice) {
    console.error('[telnyx-voice-webhook] practice vanished during consult create:', session.rural_practice_id)
    return null
  }

  // DOB — valid if the DTMF parse succeeded; otherwise leave NULL (receptionist
  // / provider will fill from the name recording + system NHI lookup on review).
  const dobParsed = parseDobDigits(session.dob_digits || '')
  const dobIso = dobParsed?.iso || null

  // Caller-phone → patients lookup. If the incoming number matches exactly
  // one patients.phone row, we auto-fill the consult fields from that row
  // and clear the review-needed flag — the provider picks the consult up
  // with real name/DOB already populated, no admin queue needed. Ambiguous
  // (multi-match) or zero-match falls back to the placeholder '(phone
  // intake)' and leaves the review flag ON so the provider knows to listen
  // to the recordings and update inline.
  //
  // Phone normalisation: Telnyx caller IDs arrive as +64211234567. Patient
  // phones in the DB may be stored as '0211234567', '021 123 4567',
  // '+64211234567', etc. Match on the last 8 digits (strips country code
  // + leading 0) with an ILIKE '%<suffix>' — good enough for NZ mobiles
  // and landlines. Skip if fewer than 7 digits (withheld / weird input).
  let matchedPatient = null
  if (session.caller_phone) {
    const digits = String(session.caller_phone).replace(/\D/g, '')
    const suffix = digits.slice(-8)
    if (suffix.length >= 7) {
      const { data: candidates } = await supabase
        .from('patients')
        .select('id, first_name, last_name, dob, nhi, email, phone')
        .ilike('phone', `%${suffix}`)
        .limit(2)
      if (candidates && candidates.length === 1) {
        matchedPatient = candidates[0]
      }
    }
  }

  const firstName = matchedPatient?.first_name || '(phone intake)'
  const lastName  = matchedPatient?.last_name  || ''
  const finalDob  = matchedPatient?.dob || dobIso
  // Clear review flag when we have a confident match AND a DOB (either from
  // the matched patient or the DTMF DOB the caller confirmed). If we match
  // a patient but neither we nor they gave a DOB, still review — the
  // provider needs to confirm identity before prescribing.
  const shouldReview = !matchedPatient || !finalDob ? reviewNeeded : false

  // Phone-IVR callback model: the patient is NOT going to click a link or
  // join a video call. They'll wait for a doctor to phone them back on the
  // caller_phone. The consult sits in the queue with intake_source='phone';
  // when a provider picks it up, they listen to the name + complaint
  // recordings, dial the patient back via the existing outbound Telnyx
  // call path, verify identity (NHI / name / DOB) on the voice call, and
  // deliver the consult by phone. No SMS link, no smartphone required —
  // critical for rural / elderly patients.
  let consultationId = null
  try {
    const result = await createPracticeScopedConsult({
      supabase,
      practice,
      firstName,
      lastName,
      dob:        finalDob,
      phone:      session.caller_phone || null,
      reason:     'Phone IVR callback — listen to recordings, verify identity on call-back',
      intakeSource: 'phone',
      extra: {
        telnyx_call_control_id:              session.call_control_id,
        phone_intake_review_needed:          shouldReview,
        phone_intake_recording_name_url:     session.name_recording_url || null,
        phone_intake_recording_complaint_url: session.complaint_recording_url || null,
        phone_intake_dob_raw:                session.dob_digits || null,
        patient_nhi:                         matchedPatient?.nhi || null,
        patient_email:                       matchedPatient?.email || null,
      },
    })
    consultationId = result.consultation.id
  } catch (e) {
    // Unique-violation on telnyx_call_control_id = raced with a sibling event.
    // Load the existing row rather than fail the IVR.
    if (String(e?.cause?.code) === '23505') {
      const { data: existing } = await supabase
        .from('consultations')
        .select('id')
        .eq('telnyx_call_control_id', session.call_control_id)
        .maybeSingle()
      if (existing) {
        consultationId = existing.id
      }
    } else {
      console.error('[telnyx-voice-webhook] consult create failed:', e.message)
      return null
    }
  }

  if (consultationId) {
    await updateSession(supabase, session.call_control_id, { consultation_id: consultationId })
  }

  // No SMS. Patient was told on the call "a doctor will call you back at
  // the earliest available time". Provider dials out from the chart via
  // the existing outbound-call path (FloatingCallWidget / Call button on
  // ClinicianPatient) when they claim the consult.

  return consultationId
}

// ── Event handlers ──────────────────────────────────────────────────────────

async function handleCallInitiated(supabase, event) {
  const callControlId = event.payload.call_control_id
  const dialedDid     = event.payload.to
  const callerPhone   = normaliseCallerId(event.payload.from)

  // Flag gate — if phone IVR isn't enabled yet, politely refuse. Can't play
  // audio before answer so we just hang up without greeting; the caller gets
  // a normal disconnect tone.
  const enabled = await isFlagEnabled('phone_ivr_enabled', { default: false })
  if (!enabled) {
    console.log('[telnyx-voice-webhook] call rejected: phone_ivr_enabled=false')
    await telnyxCommand(callControlId, 'reject', { cause: 'CALL_REJECTED' })
    return
  }

  const practice = await lookupPracticeByDid(supabase, dialedDid)
  if (!practice) {
    console.log('[telnyx-voice-webhook] call rejected: no practice for DID', dialedDid)
    await telnyxCommand(callControlId, 'reject', { cause: 'CALL_REJECTED' })
    return
  }

  await loadOrCreateSession(supabase, { callControlId, dialedDid, callerPhone, practice })
  await telnyxCommand(callControlId, 'answer', {})
}

async function handleCallAnswered(supabase, event) {
  const callControlId = event.payload.call_control_id
  // Join rural_practices so the greeting can name the practice the caller
  // rang (e.g. "Omaka Medical Centre triage line") instead of the platform.
  const { data: session } = await supabase
    .from('phone_ivr_sessions')
    .select('*, rural_practices:rural_practice_id ( name )')
    .eq('call_control_id', callControlId)
    .maybeSingle()
  if (!session) return

  if (session.step !== 'initiated') return  // idempotent: already past this step
  await updateSession(supabase, callControlId, { step: 'greeting' })
  const practiceName = session.rural_practices?.name || 'practice'
  await speak(callControlId, COPY.greeting(practiceName))
}

async function handleSpeakEnded(supabase, event) {
  const callControlId = event.payload.call_control_id
  const { data: session } = await supabase
    .from('phone_ivr_sessions')
    .select('*')
    .eq('call_control_id', callControlId)
    .maybeSingle()
  if (!session) return

  switch (session.step) {
    case 'greeting':
      await updateSession(supabase, callControlId, { step: 'awaiting_dob' })
      await gatherDtmf(callControlId, COPY.dobPrompt, {
        minDigits: 6,          // accept DDMMYY (2-digit year, NZ conversational norm)
        maxDigits: 8,          // or DDMMYYYY
        terminatingDigit: '#', // caller presses # after 6 digits to submit early
        timeoutMs: 20000,
      })
      break

    case 'speaking_name_prompt':
      await updateSession(supabase, callControlId, { step: 'recording_name' })
      await startRecording(callControlId, { maxSeconds: 6 })
      break

    case 'speaking_complaint_prompt':
      await updateSession(supabase, callControlId, { step: 'recording_complaint' })
      await startRecording(callControlId, { maxSeconds: 30 })
      break

    case 'thanking':
      await updateSession(supabase, callControlId, { step: 'done' })
      await hangup(callControlId)
      break

    default:
      // Ignore stray speak.ended events (shouldn't happen but harmless).
      break
  }
}

async function handleGatherEnded(supabase, event) {
  const callControlId = event.payload.call_control_id
  const { data: session } = await supabase
    .from('phone_ivr_sessions')
    .select('*')
    .eq('call_control_id', callControlId)
    .maybeSingle()
  if (!session) return

  if (session.step !== 'awaiting_dob') return  // idempotent

  const rawDigits = event.payload.digits || ''
  const parsed = parseDobDigits(rawDigits)

  if (!parsed) {
    // Go straight to 'thanking' so the speak.ended for COPY.dobInvalid routes
    // to hangup. Keep dob_digits for audit — the review tab shows the raw
    // digits so the receptionist can see "they entered 12345 — bad input".
    await updateSession(supabase, callControlId, {
      step: 'thanking',
      dob_digits: rawDigits || null,
    })
    await speak(callControlId, COPY.dobInvalid)
    return
  }

  await updateSession(supabase, callControlId, {
    step: 'speaking_name_prompt',
    dob_digits: parsed.raw,
  })
  await speak(callControlId, COPY.namePrompt)
}

async function handleRecordingSaved(supabase, event) {
  const callControlId = event.payload.call_control_id
  const { data: session } = await supabase
    .from('phone_ivr_sessions')
    .select('*')
    .eq('call_control_id', callControlId)
    .maybeSingle()
  if (!session) return

  // Telnyx delivers recording URLs in payload.recording_urls.{mp3|wav}. The
  // recording_id is on payload.recording_id. We save both — URL for quick
  // playback, ID for /v2/recordings/{id} fetch if the URL ever expires.
  const urls = event.payload.recording_urls || {}
  const recordingUrl = urls.mp3 || urls.wav || null
  const recordingId  = event.payload.recording_id || null

  if (session.step === 'recording_name') {
    await updateSession(supabase, callControlId, {
      step: 'speaking_complaint_prompt',
      name_recording_id:  recordingId,
      name_recording_url: recordingUrl,
    })
    await speak(callControlId, COPY.complaintPrompt)
    return
  }

  if (session.step === 'recording_complaint') {
    await updateSession(supabase, callControlId, {
      step: 'creating_consult',
      complaint_recording_id:  recordingId,
      complaint_recording_url: recordingUrl,
    })
    // Pull the fresh row (has both recording URLs now) and create the consult.
    const { data: fresh } = await supabase
      .from('phone_ivr_sessions')
      .select('*')
      .eq('call_control_id', callControlId)
      .maybeSingle()
    if (fresh) {
      await createConsultForSession(supabase, fresh, { reviewNeeded: true })
    }
    await updateSession(supabase, callControlId, { step: 'thanking' })
    await speak(callControlId, COPY.thanks)
    return
  }

  // Stray recording.saved — ignore.
}

async function handleHangup(supabase, event) {
  const callControlId = event.payload.call_control_id
  const { data: session } = await supabase
    .from('phone_ivr_sessions')
    .select('*')
    .eq('call_control_id', callControlId)
    .maybeSingle()
  if (!session) return

  // Salvage: if the caller hung up mid-IVR we never got to the create step.
  // Insert a review-needed consult with whatever we captured so the practice
  // still sees the dropped call + can follow up. Caller phone is always
  // available; DOB + name + complaint are best-effort.
  if (!session.consultation_id && session.caller_phone) {
    await createConsultForSession(supabase, session, { reviewNeeded: true })
  }

  await updateSession(supabase, callControlId, {
    finalized_at: new Date().toISOString(),
    hangup_cause: event.payload.hangup_cause || null,
  })
}

// ── HTTP handler ────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  // Telnyx does a live URL check when saving a Call Control app. Mirror the
  // fax webhook's probe behaviour so save succeeds.
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return res.status(200).json({ ok: true, endpoint: 'telnyx-voice-webhook', accepts: 'POST' })
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body)
  const parsed  = typeof req.body === 'string'
    ? (() => { try { return JSON.parse(req.body) } catch { return {} } })()
    : (req.body || {})

  // Probe-without-signature guard (URL-verification only).
  const hasSignature = !!req.headers['telnyx-signature-ed25519']
  if (!hasSignature) {
    return res.status(200).json({ ok: true, probe: true })
  }

  const publicKey = normalisePublicKey(process.env.TELNYX_PUBLIC_KEY)
  const signatureOk = verifyTelnyxSignature({
    signatureB64: req.headers['telnyx-signature-ed25519'],
    timestamp:    req.headers['telnyx-timestamp'],
    rawBody,
    publicKeyPem: publicKey,
  })
  if (!signatureOk) {
    console.warn('[telnyx-voice-webhook] signature verification failed')
    return res.status(401).json({ error: 'Invalid signature' })
  }

  const event = parsed?.data
  if (!event?.event_type || !event?.payload?.call_control_id) {
    return res.status(200).json({ ok: true, ignored: 'malformed' })
  }

  const supabase = admin()

  try {
    switch (event.event_type) {
      case 'call.initiated':
        await handleCallInitiated(supabase, event)
        break
      case 'call.answered':
        await handleCallAnswered(supabase, event)
        break
      case 'call.speak.ended':
        await handleSpeakEnded(supabase, event)
        break
      case 'call.gather.ended':
        await handleGatherEnded(supabase, event)
        break
      case 'call.recording.saved':
        await handleRecordingSaved(supabase, event)
        break
      case 'call.hangup':
        await handleHangup(supabase, event)
        break
      default:
        // Other events (call.playback.started, etc.) don't drive state.
        break
    }
  } catch (e) {
    // We MUST return 200 to Telnyx on signature-valid events or they retry.
    // Log and swallow — the state machine is idempotent so retries would
    // re-run whichever step crashed, but excessive retries are noisier than
    // a swallowed error.
    console.error('[telnyx-voice-webhook] handler threw:', e?.message || e)
  }

  return res.status(200).json({ ok: true, event: event.event_type })
}
