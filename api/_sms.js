// SMS with pluggable provider — AWS SNS (default), Telnyx, or Twilio.
// WhatsApp (via Telnyx) is an optional template-only preferred path for
// on-call alerts where carrier SMS reliability has bitten us (Rachel on
// 2degrees NZ, Justin on T-Mobile US — both silently dropping a fraction
// of transactional SMS).
//
// Provider selection: SMS_PROVIDER env var (sns | telnyx | twilio). Falls
// back to the next configured provider if the primary is unconfigured.
// SNS is the preferred default because Tere already carries an AWS BAA
// for Bedrock — SMS content occasionally includes PHI (patient first name
// + provider + condition), so keeping the delivery under the same signed
// BAA is the tidiest compliance story.
//
// WhatsApp dispatch rules (only when caller passes whatsappTo + whatsappTemplate):
//   - WHATSAPP_ENABLED must be 'true'
//   - Caller is responsible for the per-provider opt-in gate (read
//     providers.whatsapp_enabled + providers.whatsapp_phone and only pass
//     whatsappTo when the provider has explicitly opted in)
//   - Template name must match an APPROVED Meta template for this WABA
//   - On success → return; on failure → fall through to SMS chain
// Body stays identical to the template content so SMS fallback reads the
// same on the provider's phone.
//
// Env vars:
//   SNS:    AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION (already
//           set for Bedrock — the same IAM key needs `sns:Publish`)
//           SNS_SENDER_ID (optional; alphanumeric NZ sender ID)
//   Telnyx: TELNYX_SMS_API_KEY (or TELNYX_API_KEY), TELNYX_SMS_FROM_NUMBER
//           (or TELNYX_MESSAGING_PROFILE_ID for high-volume routing)
//   Twilio: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER
//   WA:     TELNYX_API_KEY, TELNYX_WHATSAPP_FROM_NUMBER (e.g. +15559745732),
//           TELNYX_WHATSAPP_BUSINESS_ACCOUNT_ID (WABA ID),
//           TELNYX_WHATSAPP_MESSAGING_PROFILE_ID (optional, for shared senders),
//           WHATSAPP_ENABLED ('true' to arm), WHATSAPP_OPTED_IN_NUMBERS
//           (comma-separated E.164 list)
//
// If nothing is configured, the endpoint returns { ok:true, skipped:true }
// so callers (initiate-call, async workflow) don't have to guard around it.

const DEFAULT_PROVIDER = 'sns'

function normaliseNZNumber(to) {
  const raw = String(to || '').trim()
  if (!raw) return null
  let digits = raw.replace(/\D/g, '')
  if (!digits) return null

  // Common typo: user typed "+64" AND kept the local "0" prefix from
  // "029 xxx xxxx" — producing "+640..." which SNS accepts but silently
  // drops (no phone owns that number). Collapse "640X" → "64X" as long as
  // X is a mobile prefix (2-9) rather than another zero.
  if (digits.startsWith('640') && digits[3] && digits[3] !== '0') {
    digits = '64' + digits.slice(3)
  }

  // User typed a leading + — trust the digits post-collapse.
  // E.164 allows up to 15 digits; SNS handles the rest. Some MVNOs use
  // non-standard subscriber lengths that still deliver, so we don't
  // hard-validate NZ mobile shape.
  if (raw.startsWith('+')) {
    if (digits.length < 7 || digits.length > 15) return null
    return '+' + digits
  }

  // Local NZ format "021 xxx xxxx" — strip leading 0, prepend +64.
  if (digits.startsWith('0')) return '+64' + digits.slice(1)

  // Bare digits starting with 64 (country code without +).
  if (digits.startsWith('64')) return '+' + digits

  // Fallback: plausible-length bare international digits.
  if (digits.length >= 7 && digits.length <= 15) return '+' + digits
  return null
}

async function sendSNS({ to, body }) {
  const region = process.env.AWS_REGION || 'ap-southeast-2'
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
    return { ok: false, skipped: true, reason: 'AWS credentials not configured' }
  }
  try {
    const { SNSClient, PublishCommand } = await import('@aws-sdk/client-sns')
    const client = new SNSClient({ region })
    const attributes = {
      // Transactional gets us higher-priority routing and no marketing throttling.
      'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' },
    }
    if (process.env.SNS_SENDER_ID) {
      attributes['AWS.SNS.SMS.SenderID'] = { DataType: 'String', StringValue: process.env.SNS_SENDER_ID }
    }
    const out = await client.send(new PublishCommand({
      PhoneNumber: to,
      Message: body,
      MessageAttributes: attributes,
    }))
    return { ok: true, id: out.MessageId, provider: 'sns' }
  } catch (e) {
    return { ok: false, error: e.message || 'SNS publish failed', provider: 'sns' }
  }
}

async function sendTelnyx({ to, body }) {
  const apiKey = process.env.TELNYX_SMS_API_KEY || process.env.TELNYX_API_KEY
  const from = process.env.TELNYX_SMS_FROM_NUMBER || process.env.TELNYX_FROM_NUMBER
  const profileId = process.env.TELNYX_MESSAGING_PROFILE_ID
  if (!apiKey || (!from && !profileId)) {
    return { ok: false, skipped: true, reason: 'Telnyx not configured' }
  }
  const payload = { to, text: body }
  if (profileId) payload.messaging_profile_id = profileId
  else payload.from = from
  const r = await fetch('https://api.telnyx.com/v2/messages', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) return { ok: false, error: data?.errors?.[0]?.detail || data?.error || `Telnyx ${r.status}`, provider: 'telnyx' }
  return { ok: true, id: data?.data?.id, provider: 'telnyx' }
}

// Telnyx WhatsApp — template-only path for business-initiated messages
// (Meta policy: no freeform messages outside a 24h customer-service window,
// so provider alerts MUST go via an approved template).
//
// Verified payload shape (tested 2026-12-29):
//   - URL: POST /v2/messages/whatsapp  (NOT /v2/messages)
//   - Both `messaging_profile_id` AND `from` required when sending from the
//     Cloud API shared sender (+15559745732 is Telnyx-owned infrastructure
//     shared across customers, not a number on the Tere account).
//   - Template wrapped inside `whatsapp_message` object, not top level.
//   - Params are positional {{1}}, {{2}}, … pushed via components[].parameters[].
async function sendWhatsAppTemplate({ to, template }) {
  const apiKey = process.env.TELNYX_API_KEY || process.env.TELNYX_SMS_API_KEY
  const from = process.env.TELNYX_WHATSAPP_FROM_NUMBER
  const profileId = process.env.TELNYX_WHATSAPP_MESSAGING_PROFILE_ID
  const enabled = (process.env.WHATSAPP_ENABLED || '').toLowerCase() === 'true'
  if (!enabled) return { ok: false, skipped: true, reason: 'WhatsApp disabled' }
  if (!apiKey || !from || !profileId) {
    return { ok: false, skipped: true, reason: 'WhatsApp not configured' }
  }
  if (!template?.name) {
    return { ok: false, skipped: true, reason: 'template name missing' }
  }
  const payload = {
    messaging_profile_id: profileId,
    from,
    to,
    whatsapp_message: {
      type: 'template',
      template: {
        name: template.name,
        language: { policy: 'deterministic', code: template.language || 'en' },
        components: template.components || [],
      },
    },
  }
  try {
    const r = await fetch('https://api.telnyx.com/v2/messages/whatsapp', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) {
      return { ok: false, error: data?.errors?.[0]?.detail || data?.error || `Telnyx WA ${r.status}`, provider: 'whatsapp' }
    }
    return { ok: true, id: data?.data?.id, provider: 'whatsapp' }
  } catch (e) {
    return { ok: false, error: e.message || 'WhatsApp send failed', provider: 'whatsapp' }
  }
}

async function sendTwilio({ to, body }) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID
  const authToken  = process.env.TWILIO_AUTH_TOKEN
  const from       = process.env.TWILIO_FROM_NUMBER
  if (!accountSid || !authToken || !from) {
    return { ok: false, skipped: true, reason: 'Twilio not configured' }
  }
  const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64')
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: 'POST',
    headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: to, From: from, Body: body }).toString(),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) return { ok: false, error: data?.message || `Twilio ${r.status}`, provider: 'twilio' }
  return { ok: true, id: data?.sid, provider: 'twilio' }
}

// Essentiality allowlist — SMS to NZ costs ~$0.11/msg, so we only send
// where the message is genuinely time-critical for care delivery. Every
// callsite in the codebase still passes through this endpoint; anything
// whose `type` isn't in the list below is silently skipped (still returns
// 200 so callers don't need to guard). Add types back here when a new
// SMS use-case is worth the cost.
const ESSENTIAL_TYPES = new Set([
  'call_ready',   // provider is ready — patient needs to join the consult
  'call_retry',   // second ring — still needs to join
  'call_failed',  // provider hit "Failed Call" — patient's tab may be closed, tell them to come back
  'in_person',    // provider recommended in-person visit — clinical follow-up
  'security_alert', // critical-severity security alert (break-in signal)
  'test',         // internal smoke tests
])

// Direct-call helper — bypass the HTTP handler for internal callers like
// _security-alert.js that need to send SMS from server-side code. Returns
// the same shape as the pluggable providers. Skips silently if no provider
// is configured (rather than throwing) so callers don't crash on dev envs.
//
// Optional per-recipient WhatsApp routing:
//   whatsappTo        — E.164 the provider registered for WhatsApp (may
//                       differ from their SMS mobile; some providers use
//                       a separate WhatsApp number)
//   whatsappTemplate  — { name, language?, namespace?, components? }
//                       Must match an APPROVED Meta template for this WABA.
// Caller is responsible for reading providers.whatsapp_enabled and only
// passing whatsappTo when the provider has opted in.
export async function sendSms({ to, body, whatsappTo, whatsappTemplate }) {
  // Try WhatsApp first if opted in. Fall through to SMS on any failure.
  if (whatsappTo && whatsappTemplate) {
    const waNumber = normaliseNZNumber(whatsappTo)
    if (waNumber) {
      const waResult = await sendWhatsAppTemplate({ to: waNumber, template: whatsappTemplate })
      if (waResult.ok) return waResult
      // non-ok (skipped or error) → fall through to SMS so the provider
      // still gets paged even if WhatsApp is misconfigured or the template
      // got rejected in Meta's queue.
    }
  }
  const normalised = normaliseNZNumber(to)
  if (!normalised) return { ok: false, skipped: true, reason: 'invalid phone' }
  const provider = process.env.SMS_PROVIDER || DEFAULT_PROVIDER
  const providers = { sns: sendSNS, telnyx: sendTelnyx, twilio: sendTwilio }
  const primary = providers[provider] || sendSNS
  const primaryResult = await primary({ to: normalised, body })
  if (primaryResult.ok) return primaryResult
  // Fallback chain — if primary is unconfigured, try the others in order.
  if (primaryResult.skipped) {
    for (const [name, fn] of Object.entries(providers)) {
      if (name === provider) continue
      const r = await fn({ to: normalised, body })
      if (r.ok) return r
    }
  }
  return primaryResult
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end()

  const { to, message, type, consultationId } = req.body || {}
  if (!to || !message) return res.status(400).json({ error: 'Missing to or message' })

  const normalised = normaliseNZNumber(to)
  if (!normalised) return res.status(400).json({ error: 'Invalid phone number' })

  // Sandbox suppression — if the caller passes a consultationId and that
  // consult is in practice mode, we simulate the send. Callers that don't
  // pass a consultationId (admin ops, cron reminders) are unaffected.
  if (consultationId) {
    const { createClient } = await import('@supabase/supabase-js')
    const { isPracticeConsult } = await import('./_practice-guard.js')
    const sb = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
    if (await isPracticeConsult(sb, consultationId)) {
      return res.status(200).json({ ok: true, simulated: true, reason: 'practice_mode' })
    }
  }

  if (type && !ESSENTIAL_TYPES.has(type)) {
    console.log(JSON.stringify({ ts: new Date().toISOString(), type: 'sms_skipped_non_essential', sms_type: type, to: normalised.slice(-4) }))
    return res.status(200).json({ ok: true, skipped: true, reason: 'non-essential SMS type' })
  }

  const body = `[Tere Health] ${message}`

  // Provider selection — env override, then availability check. Order the
  // fallback chain so we always try the next configured provider if the
  // requested one is missing credentials.
  const SENDERS = { sns: sendSNS, telnyx: sendTelnyx, twilio: sendTwilio }
  const requested = (process.env.SMS_PROVIDER || DEFAULT_PROVIDER).toLowerCase()
  const order = [requested, ...Object.keys(SENDERS).filter(k => k !== requested)]

  try {
    let result = { skipped: true }
    for (const name of order) {
      const fn = SENDERS[name]
      if (!fn) continue
      const attempt = await fn({ to: normalised, body })
      if (!attempt.skipped) { result = attempt; break }
    }
    if (result.skipped) {
      console.log(JSON.stringify({ ts: new Date().toISOString(), type: 'sms_skipped', to: normalised.slice(-4), sms_type: type }))
      return res.status(200).json({ ok: true, skipped: true, reason: 'No SMS provider configured' })
    }
    if (!result.ok) { console.error('[sms] provider send failed:', result.provider, result.error); return res.status(502).json({ error: 'SMS send failed', provider: result.provider }) }
    return res.status(200).json({ ok: true, id: result.id, provider: result.provider })
  } catch (e) {
    console.error('[sms]', e)
    return res.status(500).json({ error: 'Server error' })
  }
}
