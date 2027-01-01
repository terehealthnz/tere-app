// GET/POST/PATCH /api/providers — provider-side reads and admin updates on
// the providers table. Runs with service_role, requires an authenticated
// provider (guardProvider). Login flow uses the separate /api/provider-auth
// endpoint — this one is for staff-facing management.
//
// GET   /api/providers                        → active providers, ordered by first_name
// GET   /api/providers?filter=active-full     → wider column projection
// GET   /api/providers?id=<uuid>&columns=…    → single row, optional column projection
// POST  /api/providers                        → admin-only create new provider + hash PIN
// PATCH /api/providers?id=<uuid>              → admin-only update, column allowlist

import { createClient } from '@supabase/supabase-js'
import bcrypt from 'bcryptjs'
import { randomBytes } from 'node:crypto'
import { sendEmail , hasEmailProvider} from './_email-client.js'
import { guardProvider } from './_auth.js'

// Auto-notification recipient for new-provider onboarding.
// RHCNZ (Rural Health Care NZ) needs each Tere provider's MCNZ number on
// file to accept referrals. Holly is their Applications Consultant —
// confirmed 2026-08-17 (see docs/regulatory/rhcnz/README.md). Move to env
// var if the recipient changes.
const RHCNZ_ONBOARDING_NOTIFICATION_EMAIL = 'Holly.Johnson@rhcnz.com'

// HTML-escape user-supplied strings before templating into an email body.
// Provider fields come from admin form input — an admin who typo'd or
// deliberately pasted markup could otherwise punch through into Holly's
// inbox as HTML.
function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// Fire-and-forget email to Holly with a new provider's identity + MCNZ
// number so RHCNZ can keep their referrer registry current. Best-effort:
// failures logged but never break the provider create/update flow.
async function notifyRhcnzOfProvider(provider, { changeType = 'new' } = {}) {
  const canEmail = hasEmailProvider()
  if (!canEmail) return
  if (!provider?.is_provider) return   // admin-only rows don't need to be shared
  try {
    const nameRaw = [provider.first_name, provider.last_name, provider.credential].filter(Boolean).join(' ')
    const mcnzRaw = provider.mcnz_registration_number || '(pending — will follow up)'
    const cpnRaw  = provider.cpn || '(not yet issued)'
    const name = escapeHtml(nameRaw)
    const mcnz = escapeHtml(mcnzRaw)
    const cpn  = escapeHtml(cpnRaw)
    const verb = changeType === 'new' ? 'has been onboarded at' : 'MCNZ number updated for'
    await sendEmail({
      from:    'Tere Health <hello@terehealth.co.nz>',
      replyTo: 'terehealthnz@gmail.com',
      to:      RHCNZ_ONBOARDING_NOTIFICATION_EMAIL,
      subject: `Tere Health provider ${changeType === 'new' ? 'onboarded' : 'updated'} — ${nameRaw} (MCNZ ${mcnzRaw})`,
      html: `<p>Kia ora Holly,</p>
             <p>This is an automated notification — the following provider ${verb} <strong>Tere Health Limited</strong> and will be referring to RHCNZ:</p>
             <table style="border-collapse:collapse;margin:1rem 0">
               <tr><td style="padding:4px 12px 4px 0;color:#6B7280">Name</td><td style="font-weight:600">${name}</td></tr>
               <tr><td style="padding:4px 12px 4px 0;color:#6B7280">MCNZ number</td><td style="font-weight:600">${mcnz}</td></tr>
               <tr><td style="padding:4px 12px 4px 0;color:#6B7280">HPI-CPN</td><td>${cpn}</td></tr>
               <tr><td style="padding:4px 12px 4px 0;color:#6B7280">Tere HPI-O</td><td>G11238-E</td></tr>
             </table>
             <p>No action required unless you need anything further from us.</p>
             <p style="color:#6B7280;font-size:12px">Ngā mihi<br>Tere Health · terehealth.co.nz</p>`,
    })
  } catch (e) {
    console.error('[providers] RHCNZ notification failed:', e.message)
  }
}

// Fire-and-forget welcome email to a newly-created provider containing
// their initial PIN + login instructions. The PIN also comes back in the
// POST response so admin can share it manually if the email bounces or
// the provider hasn't given us their address yet. Best-effort — logs on
// failure but never breaks the create call.
export async function sendProviderWelcomeEmail(provider, initialPin) {
  const canEmail = hasEmailProvider()
  if (!canEmail) return
  if (!provider?.email) return  // no address on file — admin will share PIN out-of-band
  if (!initialPin) return       // shouldn't happen — insert path always sets one
  try {
    const firstName = escapeHtml(provider.first_name || 'there')
    const email     = escapeHtml(provider.email)
    const pin       = escapeHtml(initialPin)
    const loginUrl  = 'https://terehealth.co.nz/clinician'
    await sendEmail({
      from:    'Tere Health <hello@terehealth.co.nz>',
      replyTo: 'terehealthnz@gmail.com',
      to:      provider.email,
      subject: 'Welcome to Tere Health — your provider account is ready',
      html: `
        <div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;color:#111827;line-height:1.55">
          <p style="font-size:1.05rem">Kia ora ${firstName},</p>
          <p>Your provider account has been created on <strong>Tere Health</strong>. You can sign in now and finish setting up your profile — the app will walk you through what's needed.</p>

          <div style="background:#F0F9FA;border:1px solid #C7EAEC;border-radius:10px;padding:1rem 1.25rem;margin:1.25rem 0">
            <div style="font-weight:700;color:#0B6E76;margin-bottom:.5rem">First-time login</div>
            <table style="border-collapse:collapse">
              <tr><td style="padding:4px 12px 4px 0;color:#4B5563">Sign-in page</td><td><a href="${loginUrl}" style="color:#0B6E76">${loginUrl}</a></td></tr>
              <tr><td style="padding:4px 12px 4px 0;color:#4B5563">Temporary password</td><td style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:700;font-size:1.1rem;letter-spacing:.05em">${pin}</td></tr>
            </table>
            <div style="margin-top:.75rem;font-size:.85rem;color:#B45309"><strong>You'll be asked to set your own password on first login</strong> — pick something only you know.</div>
          </div>

          <p style="font-weight:700;margin-bottom:.4rem">What to do first</p>
          <ol style="margin-top:0;padding-left:1.25rem">
            <li>Open the sign-in page and find <strong>your name</strong> in the list — tap your tile.</li>
            <li>Enter the temporary password above.</li>
            <li>Set your own password when prompted.</li>
            <li>Complete your profile — MCNZ number, HPI-CPN, ACC provider number (if you're ACC-registered), specialty, prescribing signature, and any other details we still need.</li>
            <li>Turn on two-factor authentication (TOTP) from your profile — it's a two-minute setup and required for prescribing.</li>
          </ol>

          <p style="margin-top:1.25rem">If anything doesn't work or you weren't expecting this email, reply to this message and it'll come straight to us.</p>

          <p style="color:#6B7280;font-size:.8rem;margin-top:1.75rem;border-top:1px solid #E5E7EB;padding-top:1rem">
            Tere Health Limited · MCNZ-registered NZ telehealth · HPI-O G11238-E<br>
            <a href="https://terehealth.co.nz" style="color:#0B6E76">terehealth.co.nz</a>
          </p>
        </div>
      `,
    })
  } catch (e) {
    console.error('[providers] provider welcome email failed:', e.message)
  }
}

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

// Columns admin can PATCH on a provider row. Deliberately excluded: id, email
// (identity — change via a dedicated flow), pin_hash / password columns
// (change via /api/change-password), created_at.
const UPDATE_ALLOWLIST = new Set([
  // email is admin-only editable — deliberately excluded from SELF_UPDATE_ALLOWLIST
  // so a provider can't reassign their own account identity, but admin can fix
  // typos or fill in missing email addresses on rows created before email was
  // captured.
  'email',
  'first_name', 'last_name', 'credential', 'specialty', 'color',
  'is_active', 'is_admin', 'is_provider', 'is_supervisor', 'is_billing_admin',
  // Cosmetic-only: the legal signing title (e.g. "Chief Business Officer")
  // rendered on the countersignature block. Any admin can countersign a
  // contractor agreement (except their own) — no separate flag gate.
  'signer_title',
  'can_prescribe', 'can_refer', 'can_acc',
  'prescriber_number', 'cpn', 'hpi_number', 'acc_provider_number',
  'signature_url',
  'base_rate',
  'bank_account', 'ird_number', 'tax_code', 'contract_type', 'contract_signed_at',
  'gst_registered', 'gst_number',
  // MCNZ RMO supervision (see supabase-mcnz-supervision-migration.sql)
  'provider_type', 'supervisor_id', 'supervision_start_date', 'supervision_scope',
  // Supervision plan identifiers (see supabase-supervision-plan-fields-migration.sql)
  'mcnz_registration_number', 'scope_of_practice', 'pgy_level', 'supervision_plan_url',
  // MFA (TOTP) — admin can clear both fields to recover a provider who
  // lost their authenticator. Provider self-service uses /api/provider-mfa.
  'mfa_enabled', 'mfa_secret_encoded',
  // Onboarding gate — admin sets a future date. Nulled to open access
  // immediately. See supabase/2026-08-21_provider_patient_access_gate.sql
  'patient_access_from',
  // Server-forced sandbox lock (task 2026-09-08_provider_practice_only.sql).
  // Admin toggles to permanently lock a provider into practice/sandbox mode.
  'practice_only',
  // Nursing Council of New Zealand fields (task #412, migration 2026-09-03).
  'nursing_council_number', 'ncnz_apc_expiry', 'ncnz_scope',
  // Provider competency-to-roster (task #435, migration 2026-09-03_provider_competency.sql)
  'competency_status', 'competency_notes', 'competency_assessed_at', 'competency_assessed_by',
  'probation_started_at', 'probation_min_supervised_consults', 'probation_supervised_completed',
  'scope_of_clinical_practice',
  // On-call SMS ping opt-in + destination number (2026-09-30).
  'mobile_phone', 'sms_on_call',
  // Admin-assigned overnight ARC shift flag (2026-11-28). Separate from
  // sms_on_call so daytime self-opt-in can't leak into 3am pager.
  'sms_on_call_overnight',
  // Per-provider WhatsApp opt-in (2026-12-29). whatsapp_phone optional —
  // some providers register WhatsApp on a different number than their SMS
  // mobile (Rachel: US WA, NZ SMS; Justin: Oregon WA, T-Mobile SMS).
  'whatsapp_enabled', 'whatsapp_phone',
  // Consult-bucket routing allowlist (2026-12-01). NULL = see all queue
  // buckets. Non-empty array = provider only sees consults whose derived
  // bucket matches. See api/_consult-bucket.js for bucket values.
  'allowed_consult_buckets',
  // SouthLink / PHO practice scoping (2026-12-09 schema). Admin sets this
  // to attach a provider to a single rural practice — their queue filters
  // to that practice's consults only. NULL = Tere-employed provider, sees
  // full pool (minus overflow routing rules). See api/_get-queue.js:54-61
  // for the enforcement.
  'rural_practice_id',
  'is_external_practice_gp',
  // Practice-manager role (2027-01-02 migration). Non-clinical; unlocks
  // read-only /practice-admin view scoped to their rural_practice_id.
  // MUST be paired with rural_practice_id or the UI has nothing to show.
  'is_practice_manager',
])

// Subset of UPDATE_ALLOWLIST that a provider can edit on their OWN row via
// the /clinician/profile self-service page. Deliberately excluded: role +
// capability flags (is_admin/is_provider/is_supervisor/is_billing_admin/
// is_active/can_prescribe/can_refer/can_acc), color, base_rate, contract
// fields, supervisor_id/scope, MFA — those are clinical-governance or
// admin decisions, not self-declarable. IRD/bank/tax_code included so a
// provider can self-serve payroll info without exposing it to admin
// unnecessarily. First/last name allowed so a new provider can fix typos.
const SELF_UPDATE_ALLOWLIST = new Set([
  'first_name', 'last_name', 'credential', 'specialty',
  'prescriber_number', 'mcnz_registration_number', 'cpn', 'hpi_number', 'acc_provider_number',
  'nursing_council_number', 'ncnz_apc_expiry', 'ncnz_scope',
  'scope_of_practice', 'pgy_level',
  'signature_url',
  'bank_account', 'ird_number', 'tax_code',
  'gst_registered', 'gst_number',
  // On-call SMS ping opt-in + destination number.
  'mobile_phone', 'sms_on_call',
  // Per-provider WhatsApp preference (2026-12-29). Provider self-service so
  // Rachel/Justin can add their own WA number without admin involvement.
  'whatsapp_enabled', 'whatsapp_phone',
])

// Columns any authenticated provider may read on any provider row via
// ?id=<uuid>. Everything else (bank_account, ird_number, tax_code, hpi_number,
// mfa_secret_encoded, prescriber_number, etc.) requires self OR admin.
// Powers the directory / supervisor-name / signature-preview lookups.
const PUBLIC_PROVIDER_COLUMNS = new Set([
  'id', 'first_name', 'last_name', 'credential', 'specialty', 'color',
  'email', 'is_active', 'is_provider', 'is_admin', 'is_supervisor',
  'provider_type', 'supervisor_id', 'supervision_plan_url',
  'signature_url', 'mfa_enabled',
])

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return

  const supabase = admin()

  if (req.method === 'GET') {
    const { id, filter, columns } = req.query || {}

    if (id) {
      // Ownership gate — closes Blacklock WEB-0923-0605579961 (IDOR).
      // Rules:
      //   - self OR admin → any columns (including bank_account, ird, mfa)
      //   - anyone else → only PUBLIC_PROVIDER_COLUMNS (name, credential,
      //     supervisor pointer, signature URL, MFA-on flag). Enough for
      //     directory + supervisor-name lookups; nothing that reveals PII
      //     or auth material.
      const selfId = auth.provider?.id
      const isAdmin = !!auth.provider?.is_admin
      const isSelf = String(id) === String(selfId)

      // Restrict to plain identifiers — blocks PostgREST embedded-resource
      // syntax like `patients(bank_account)` that could pull data from
      // foreign-key-related tables even under a strict allowlist.
      const requested = columns
        ? String(columns).split(',').map(c => c.trim()).filter(c => /^[a-z_][a-z0-9_]*$/i.test(c))
        : null

      if (!isSelf && !isAdmin) {
        // Cross-provider read — must explicitly request columns AND all must
        // be public. No `*` for other providers, ever.
        if (!requested || requested.length === 0) {
          return res.status(403).json({ error: 'Not authorised to view full provider record.' })
        }
        const disallowed = requested.filter(c => !PUBLIC_PROVIDER_COLUMNS.has(c))
        if (disallowed.length) {
          return res.status(403).json({ error: `Not authorised to read column(s): ${disallowed.join(', ')}` })
        }
      }

      const cols = requested && requested.length ? requested.join(', ') : '*'
      const { data, error } = await supabase.from('providers').select(cols).eq('id', id).maybeSingle()
      if (error) { console.error('[providers] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      if (!data)  return res.status(404).json({ error: 'Provider not found' })
      return res.status(200).json({ provider: data })
    }

    if (filter === 'active-full') {
      const { data, error } = await supabase
        .from('providers')
        .select('id, first_name, last_name, credential, specialty, color, is_active, is_provider, is_admin, is_supervisor, is_billing_admin, can_prescribe, can_refer, can_acc, prescriber_number, cpn')
        .eq('is_active', true)
        .order('first_name')
      if (error) { console.error('[providers] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ providers: data || [] })
    }

    // Admin manage view — full row for every provider (active + inactive,
    // including admin-only rows). Powers the Admin > Providers panel where
    // the edit modal reads every editable column. Admin-scoped only.
    if (filter === 'admin-manage') {
      if (!auth.provider?.is_admin) {
        return res.status(403).json({ error: 'Admin role required' })
      }
      const { data, error } = await supabase
        .from('providers')
        .select('*')
        .order('first_name')
      if (error) { console.error('[providers] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ providers: data || [] })
    }

    // Default: modest projection, only active + is_provider rows.
    const { data, error } = await supabase
      .from('providers')
      .select('id, first_name, last_name, credential, specialty, color, is_active, is_admin, is_provider, provider_type, supervisor_id, supervision_plan_url')
      .order('first_name')
    if (error) { console.error('[providers] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    return res.status(200).json({ providers: data || [] })
  }

  if (req.method === 'POST') {
    // Rotate an existing provider's PIN + re-send the welcome email. Admin-only.
    // Body: { id: '<uuid>' }. Returns the new plain PIN in the response for
    // out-of-band handoff if the email bounces. Sets must_change_password=true
    // so the provider is forced to change the PIN on their next login (matches
    // the original create-provider flow).
    if (req.query?.action === 'resend_welcome') {
      if (!auth.provider?.is_admin) {
        return res.status(403).json({ error: 'Admin role required' })
      }
      const id = String(req.body?.id || req.query?.id || '')
      if (!id) return res.status(400).json({ error: 'id required' })
      const { data: target, error: fetchErr } = await supabase
        .from('providers')
        .select('id, first_name, last_name, email')
        .eq('id', id)
        .maybeSingle()
      if (fetchErr) { console.error('[providers] fetchErr failed:', fetchErr); return res.status(500).json({ error: 'Server error' }) }
      if (!target)  return res.status(404).json({ error: 'Provider not found' })
      if (!target.email) return res.status(400).json({ error: 'Provider has no email address on file' })
      // crypto.randomInt gives uniform distribution across the range and
      // uses OS entropy (not Math.random which is predictable). bcrypt
      // cost 12 matches _provider-reset-complete.js — was 10 here which
      // is ~4x cheaper for offline attacks against a leaked hash.
      const crypto = await import('crypto')
      const newPin = String(crypto.randomInt(100000, 1000000))
      const pin_hash = await bcrypt.hash(newPin, 12)
      const { error: updErr } = await supabase
        .from('providers')
        .update({ pin_hash, must_change_password: true })
        .eq('id', id)
      if (updErr) { console.error('[providers] updErr failed:', updErr); return res.status(500).json({ error: 'Server error' }) }
      sendProviderWelcomeEmail(target, newPin)  // fire-and-forget
      return res.status(200).json({
        ok: true,
        email: target.email,
        newPin,
        note: 'Password rotated + welcome email re-sent. Provider must change password on next login.',
      })
    }
    // Server-mediated signature upload — replaces the previous client-side
    // anon supabase.storage.from('signatures').upload(...). Admin can upload
    // for any provider; a non-admin provider can only upload their own
    // signature via the /clinician/profile self-service page.
    // Body: { png_base64: '<raw base64, no data URL prefix>', provider_id? }.
    if (req.query?.action === 'upload_signature') {
      const targetId = String(req.body?.provider_id || req.query?.provider_id || auth.provider?.id || '')
      const isSelf = targetId && targetId === auth.provider?.id
      if (!auth.provider?.is_admin && !isSelf) {
        return res.status(403).json({ error: 'Admin role required to upload for another provider' })
      }
      const b64 = String(req.body?.png_base64 || '')
      if (!b64) return res.status(400).json({ error: 'png_base64 required' })
      // Reject caller-supplied data URL prefixes — server owns the mime type.
      if (b64.startsWith('data:')) {
        return res.status(400).json({ error: 'Send raw base64, not a data URL' })
      }
      let buf
      try { buf = Buffer.from(b64, 'base64') } catch { return res.status(400).json({ error: 'Invalid base64' }) }
      if (buf.length === 0)         return res.status(400).json({ error: 'Empty payload' })
      if (buf.length > 512 * 1024)  return res.status(400).json({ error: `Signature too large (${buf.length} bytes, max 524288)` })
      // Verify PNG magic bytes so we can't be tricked into uploading arbitrary
      // content (e.g. JS files) under an .png filename.
      const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
      if (!buf.subarray(0, 8).equals(PNG_MAGIC)) {
        return res.status(400).json({ error: 'Payload is not a valid PNG' })
      }
      // Cryptographic random for storage key. Pen-test #310-A6: previously
      // Math.random().toString(36).slice(2, 8) — a 6-char base36 suffix
      // (~2^31 space) that combined with a guessable Date.now() lets an
      // attacker enumerate other providers' signature PNGs from the
      // public bucket.
      const path = `sig-${Date.now()}-${randomBytes(8).toString('hex')}.png`
      const { error: upErr } = await supabase.storage.from('signatures').upload(path, buf, {
        contentType: 'image/png', cacheControl: '3600', upsert: false,
      })
      if (upErr) { console.error('[providers] Upload failed:', upErr); return res.status(500).json({ error: 'Upload failed' }) }
      const { data: { publicUrl } } = supabase.storage.from('signatures').getPublicUrl(path)
      // Persist the new URL on the providers row. Without this, the storage
      // file exists but prescriptions/contracts still use the old (or NULL)
      // signature_url and the UI appears to have "lost" the save.
      const { data: prev, error: prevErr } = await supabase
        .from('providers').select('signature_url').eq('id', targetId).maybeSingle()
      if (prevErr) { console.error('[providers] prev signature read failed:', prevErr) }
      const { error: updErr } = await supabase
        .from('providers').update({ signature_url: publicUrl }).eq('id', targetId)
      if (updErr) {
        console.error('[providers] signature_url write failed:', updErr)
        // Try not to leave the orphan file behind if the DB write failed.
        await supabase.storage.from('signatures').remove([path]).catch(() => {})
        return res.status(500).json({ error: 'Failed to save signature' })
      }
      // Fire-and-forget cleanup of the previous signature file in storage so
      // the bucket doesn't accumulate every version a provider has ever drawn.
      if (prev?.signature_url) {
        const marker = '/signatures/'
        const idx = prev.signature_url.indexOf(marker)
        if (idx >= 0) {
          const oldPath = prev.signature_url.slice(idx + marker.length)
          supabase.storage.from('signatures').remove([oldPath]).catch(e => {
            console.warn('[providers] prev signature cleanup failed:', e?.message || e)
          })
        }
      }
      // Return both keys so legacy callers reading `url` keep working and
      // the current client reading `signature_url` sees the new URL.
      return res.status(200).json({ signature_url: publicUrl, url: publicUrl })
    }

    if (!auth.provider?.is_admin) {
      return res.status(403).json({ error: 'Admin role required to create providers' })
    }
    const raw = req.body || {}

    // Required identity fields
    const first_name = String(raw.first_name || '').trim()
    const last_name  = String(raw.last_name  || '').trim()
    const email      = String(raw.email      || '').trim().toLowerCase()
    if (!first_name || !last_name || !email) {
      return res.status(400).json({ error: 'first_name, last_name, email are required' })
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'email format invalid' })
    }

    // Email uniqueness — check case-insensitively
    const { data: dupe } = await supabase
      .from('providers').select('id').ilike('email', email).maybeSingle()
    if (dupe) return res.status(409).json({ error: `A provider with email ${email} already exists` })

    // PIN — 4-8 digits. Auto-generate a 6-digit PIN if not supplied.
    const rawPin = raw.pin != null ? String(raw.pin) : ''
    const pin = rawPin.trim()
    let finalPin = pin
    if (!finalPin) {
      // crypto.randomInt for cryptographically-strong PIN generation
      // (Math.random is predictable and defeats the lockout defence).
      const crypto = await import('crypto')
      finalPin = String(crypto.randomInt(100000, 1000000))
    }
    if (!/^\d{4,8}$/.test(finalPin)) {
      return res.status(400).json({ error: 'PIN must be 4–8 digits' })
    }
    // bcrypt cost 12 matches _provider-reset-complete.js. Cost 10 was
    // ~4x faster to crack offline against a leaked hash.
    const pin_hash = await bcrypt.hash(finalPin, 12)

    // Build row using column allowlist. is_provider defaults true; is_active true.
    const CREATE_ALLOWLIST = new Set([
      'first_name', 'last_name', 'email', 'credential', 'specialty', 'color',
      'is_active', 'is_admin', 'is_provider', 'is_supervisor', 'is_billing_admin',
      'is_authorised_signer', 'signer_title',
      'can_prescribe', 'can_refer', 'can_acc',
      'prescriber_number', 'cpn', 'hpi_number', 'acc_provider_number',
      'provider_type', 'supervisor_id', 'supervision_start_date', 'supervision_scope',
      'mcnz_registration_number', 'scope_of_practice', 'pgy_level', 'supervision_plan_url',
      'availability_message',
      'patient_access_from',
      'signature_url',
      'base_rate',
      'bank_account', 'ird_number', 'tax_code', 'contract_type', 'contract_signed_at',
  'gst_registered', 'gst_number',
    ])
    const row = { first_name, last_name, email, pin_hash, must_change_password: true }
    for (const [k, v] of Object.entries(raw)) {
      if (CREATE_ALLOWLIST.has(k) && !['first_name', 'last_name', 'email'].includes(k)) {
        row[k] = v
      }
    }
    // Numeric range validation (Blacklock WEB-0923-0706338251). Same
    // guardrails as the PATCH path so a fresh provider can't be created
    // with a negative rate either.
    if ('base_rate' in row && row.base_rate !== null && row.base_rate !== '') {
      const n = Number(row.base_rate)
      if (!Number.isFinite(n) || n < 0 || n > 500) {
        return res.status(400).json({ error: 'base_rate must be a number between 0 and 500', field: 'base_rate', validation: 'out_of_range' })
      }
      row.base_rate = n
    }
    if (row.is_active === undefined)   row.is_active = true
    if (row.is_provider === undefined) row.is_provider = true

    const { data: created, error } = await supabase
      .from('providers')
      .insert(row)
      .select('id, first_name, last_name, email, credential, specialty, color, is_active, is_admin, is_provider, is_supervisor, can_prescribe, can_refer, can_acc, prescriber_number, cpn, mcnz_registration_number')
      .maybeSingle()
    if (error) { console.error('[providers] error failed:', error); return res.status(500).json({ error: 'Server error' }) }

    // Notify RHCNZ (Holly) of the new provider so their referrer registry
    // stays in sync. Best-effort — doesn't affect the response.
    notifyRhcnzOfProvider(created, { changeType: 'new' })
    // Email the new provider their sign-in details + PIN. Best-effort — the
    // PIN also comes back in the response below so admin can share it
    // manually if the email fails or the provider has no address yet.
    sendProviderWelcomeEmail(created, finalPin)

    // Return the plain PIN so admin can share it with the new provider on first
    // login. The provider will be forced to change it on next login
    // (must_change_password=true). PIN is never returned again after this call.
    return res.status(201).json({
      provider: created,
      initialPin: finalPin,
      note: 'Temporary password. Share securely with the new provider. They will be prompted to set their own on first login.',
    })
  }

  if (req.method === 'PATCH') {
    const { id } = req.query || {}
    if (!id) return res.status(400).json({ error: 'id query param required' })

    // Self-edit path: a provider may PATCH their OWN row with a narrower
    // allowlist that excludes role/capability/is_active/color/base_rate/
    // supervision/MFA fields — those are governance decisions, not
    // self-declarable. Admins on any row still use the full allowlist.
    const isSelf = auth.provider?.id === id
    if (!auth.provider?.is_admin && !isSelf) {
      return res.status(403).json({ error: 'Admin role required to update other providers' })
    }
    const allowlist = auth.provider?.is_admin ? UPDATE_ALLOWLIST : SELF_UPDATE_ALLOWLIST

    const raw = req.body || {}
    const patch = {}
    for (const [k, v] of Object.entries(raw)) {
      if (allowlist.has(k)) patch[k] = v
    }
    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'No allowed columns in patch' })
    }

    // Privilege-escalation guard: nobody may clear their OWN practice_only
    // (or is_admin) flag. Only another admin can. Prevents a locked-down
    // demo/marketing account (e.g. McLovin A) from freeing itself even if
    // it holds admin privileges — the practice lock has to be lifted by a
    // different admin, deliberately.
    if (isSelf && 'practice_only' in patch) {
      return res.status(403).json({ error: 'Cannot modify your own practice_only flag — another admin must do it' })
    }

    // Identifier validation (task #386) — HPI-CPN accepts 6-char legacy
    // (2 digits + 4 letters, no check digit) OR 7-char modern (6 chars +
    // Mod-11 check digit). Both live in HNZ's registry. Catches typos
    // before they enter provider records + prevents propagation to HL7 /
    // prescriptions.
    if (patch.hpi_number) {
      const { validateHpiCpn } = await import('./_nz-identifiers.js')
      const v = validateHpiCpn(patch.hpi_number)
      if (!v.valid) return res.status(400).json({ error: v.reason, field: 'hpi_number', validation: 'failed' })
      patch.hpi_number = String(patch.hpi_number).trim().toUpperCase()
    }

    // Consult-bucket allowlist validation. Empty array or NULL clears the
    // restriction (see-everything default). Any non-empty array must contain
    // only known bucket values — reject typos early so a provider doesn't
    // silently end up with an unmatchable allowlist (empty queue forever).
    if ('allowed_consult_buckets' in patch) {
      const raw = patch.allowed_consult_buckets
      if (raw == null) {
        patch.allowed_consult_buckets = null
      } else if (!Array.isArray(raw)) {
        return res.status(400).json({ error: 'allowed_consult_buckets must be an array or null', field: 'allowed_consult_buckets', validation: 'not_array' })
      } else if (raw.length === 0) {
        patch.allowed_consult_buckets = null
      } else {
        const { isKnownBucket } = await import('./_consult-bucket.js')
        const bad = raw.filter(b => !isKnownBucket(b))
        if (bad.length) {
          return res.status(400).json({ error: `Unknown bucket(s): ${bad.join(', ')}`, field: 'allowed_consult_buckets', validation: 'unknown_bucket' })
        }
        patch.allowed_consult_buckets = [...new Set(raw)]
      }
    }

    // Numeric range validation (Blacklock WEB-0923-0706338251).
    // Negative fees / counters were silently accepted, showing "$-111.00/consult"
    // in the admin UI. Constrain to sensible ranges before write.
    const NUMERIC_BOUNDS = {
      base_rate:                        { min: 0, max: 500,  integer: false, label: 'base_rate (NZD per consult)' },
      pgy_level:                        { min: 1, max: 20,   integer: true,  label: 'pgy_level' },
      probation_min_supervised_consults:{ min: 0, max: 500,  integer: true,  label: 'probation_min_supervised_consults' },
      probation_supervised_completed:   { min: 0, max: 5000, integer: true,  label: 'probation_supervised_completed' },
    }
    for (const [field, bounds] of Object.entries(NUMERIC_BOUNDS)) {
      if (!(field in patch)) continue
      if (patch[field] === null || patch[field] === '') { patch[field] = null; continue }
      const n = Number(patch[field])
      if (!Number.isFinite(n)) {
        return res.status(400).json({ error: `${bounds.label} must be a number`, field, validation: 'not_a_number' })
      }
      if (bounds.integer && !Number.isInteger(n)) {
        return res.status(400).json({ error: `${bounds.label} must be a whole number`, field, validation: 'not_integer' })
      }
      if (n < bounds.min || n > bounds.max) {
        return res.status(400).json({ error: `${bounds.label} must be between ${bounds.min} and ${bounds.max}`, field, validation: 'out_of_range' })
      }
      patch[field] = n
    }

    // BCTI consent stamping — the gst_registered tick in MyProfile IS the
    // written agreement under GST Act s24(2) that Tere may issue Buyer-Created
    // Tax Invoices on the contractor's behalf. When gst_registered flips to
    // true, stamp the consent timestamp + version + caller IP. When it flips
    // to false, clear the stamp so a later re-tick re-captures.
    const BCTI_CONSENT_VERSION = 'v1-2026-11-10'
    if ('gst_registered' in patch) {
      const { data: beforeGst } = await supabase
        .from('providers').select('gst_registered').eq('id', id).maybeSingle()
      const wasRegistered = !!beforeGst?.gst_registered
      const nowRegistered = !!patch.gst_registered
      if (nowRegistered && !wasRegistered) {
        patch.gst_bcti_consent_at      = new Date().toISOString()
        patch.gst_bcti_consent_version = BCTI_CONSENT_VERSION
        patch.gst_bcti_consent_ip      = (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '').toString().split(',')[0].trim() || null
      } else if (!nowRegistered && wasRegistered) {
        patch.gst_bcti_consent_at      = null
        patch.gst_bcti_consent_version = null
        patch.gst_bcti_consent_ip      = null
      }
    }

    patch.updated_at = new Date().toISOString()

    // Snapshot the pre-update MCNZ number so we can tell if this PATCH is
    // adding it for the first time (or changing it), which is the trigger for
    // re-notifying RHCNZ.
    let previousMcnz = null
    // Also snapshot the pre-update role flags so we can raise a real-time
    // security alert on any escalation (task #359).
    let previousRoles = null
    if ('mcnz_registration_number' in patch || 'is_admin' in patch || 'is_billing_admin' in patch || 'is_supervisor' in patch) {
      const { data: before } = await supabase
        .from('providers').select('mcnz_registration_number, is_admin, is_billing_admin, is_supervisor').eq('id', id).maybeSingle()
      previousMcnz  = before?.mcnz_registration_number || null
      previousRoles = before ? { is_admin: !!before.is_admin, is_billing_admin: !!before.is_billing_admin, is_supervisor: !!before.is_supervisor } : null
    }

    const { data, error } = await supabase
      .from('providers')
      .update(patch)
      .eq('id', id)
      .select()
      .maybeSingle()
    if (error) { console.error('[providers] error failed:', error); return res.status(500).json({ error: 'Server error' }) }

    // Notify RHCNZ (Holly) if the MCNZ number was just filled in or updated —
    // this is the field they actually need for their referrer registry.
    if ('mcnz_registration_number' in patch && (patch.mcnz_registration_number || null) !== previousMcnz && data?.is_provider) {
      notifyRhcnzOfProvider(data, { changeType: 'update' })
    }

    // Real-time alert on role escalation (task #359). Only fire on the
    // false → true transition; role removal is not itself a security signal.
    if (previousRoles && data) {
      const escalated = []
      if (!previousRoles.is_admin         && data.is_admin)         escalated.push('is_admin')
      if (!previousRoles.is_billing_admin && data.is_billing_admin) escalated.push('is_billing_admin')
      if (!previousRoles.is_supervisor    && data.is_supervisor)    escalated.push('is_supervisor')
      if (escalated.length) {
        import('./_security-alert.js').then(({ raiseSecurityAlert }) => {
          raiseSecurityAlert(req, {
            eventType: 'role_escalation',
            severity:  'alert',
            critical:  escalated.includes('is_admin'),
            summary:   `Provider ${data.first_name || ''} ${data.last_name || ''}`.trim() + ` granted role(s): ${escalated.join(', ')}`,
            metadata:  { provider_id: data.id, added_roles: escalated, actor_provider_id: auth.provider?.id, actor_email: auth.provider?.email },
          }).catch(() => {})
        }).catch(() => {})
      }
    }

    return res.status(200).json({ provider: data })
  }

  if (req.method === 'DELETE') {
    if (!auth.provider?.is_admin) {
      return res.status(403).json({ error: 'Admin role required to delete providers' })
    }
    const { id, force } = req.query || {}
    if (!id) return res.status(400).json({ error: 'id query param required' })

    // Prevent self-delete.
    if (auth.provider?.id === id) {
      return res.status(400).json({ error: 'You cannot delete your own admin account' })
    }

    // FK safety — if the provider has been referenced anywhere in the
    // consultation record system, refuse hard delete and recommend deactivate.
    // Admin can pass ?force=1 to override IF they've already unlinked references.
    if (!force || force !== '1') {
      const { count: consultCount } = await supabase
        .from('consultations')
        .select('id', { count: 'exact', head: true })
        .eq('provider_id', id)
      if (consultCount && consultCount > 0) {
        return res.status(409).json({
          error: `Provider is referenced by ${consultCount} consultation(s). Deactivate instead — hard delete would break historical clinical records. Pass ?force=1 only if you have unlinked all references.`,
          consultationCount: consultCount,
        })
      }
    }

    // Fetch signature_url first so we can clean up the storage file after
    // the row delete succeeds.
    const { data: existing } = await supabase
      .from('providers').select('signature_url').eq('id', id).maybeSingle()

    const { data: deleted, error } = await supabase
      .from('providers')
      .delete()
      .eq('id', id)
      .select('id, first_name, last_name, email')
      .maybeSingle()
    if (error) { console.error('[providers] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    if (!deleted) return res.status(404).json({ error: 'Provider not found' })

    // Fire-and-forget signature cleanup. The URL is of the form
    //   https://<project>.supabase.co/storage/v1/object/public/signatures/<filename>
    // We strip everything up to (and including) the bucket name to get the path
    // relative to the bucket, then remove it. Failure here doesn't roll back
    // the row delete — the file is orphaned but harmless.
    let signatureCleanup = 'skipped (no signature)'
    if (existing?.signature_url) {
      const marker = '/signatures/'
      const idx = existing.signature_url.indexOf(marker)
      if (idx >= 0) {
        const path = existing.signature_url.slice(idx + marker.length)
        const { error: rmErr } = await supabase.storage.from('signatures').remove([path])
        if (rmErr) console.error('[providers] signature remove failed:', rmErr)
        signatureCleanup = rmErr ? 'failed' : `deleted (${path})`
      } else {
        signatureCleanup = 'skipped (unrecognised URL shape)'
      }
    }

    return res.status(200).json({ deleted, signatureCleanup })
  }

  return res.status(405).json({ error: 'Method not allowed' })
}
