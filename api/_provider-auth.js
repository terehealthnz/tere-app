import { createClient } from '@supabase/supabase-js'
import bcrypt from 'bcryptjs'
import { verifyTotp } from './_totp.js'
import { raiseSecurityAlert } from './_security-alert.js'
import { getClientIp } from './_client-ip.js'
import { startSession } from './_provider-session.js'
import { writeAuditEvent } from './_audit-write.js'
import { writeSessionCookie, writeTrustCookie, readCookie, TRUST_COOKIE_NAME } from './_cookie.js'
import { resolveTrustedDevice, issueTrustedDevice } from './_trusted-device.js'

// Lockout policy: after MAX_FAILS consecutive failures, lock the
// account for LOCKOUT_MS. State is persisted in the
// provider_login_attempts table (see supabase/2026-08-09_provider_login_attempts.sql)
// so it survives Vercel serverless cold starts and applies across
// all instances rather than being per-lambda in-memory.
const MAX_FAILS = 6
const LOCKOUT_MS = 15 * 60 * 1000

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

// Read the current lockout state for a provider. Returns { failed, lockedUntilMs }
// where lockedUntilMs is a millisecond epoch or null.
async function readLockout(supabase, providerId) {
  const { data } = await supabase
    .from('provider_login_attempts')
    .select('failed_count, locked_until')
    .eq('provider_id', providerId)
    .maybeSingle()
  if (!data) return { failed: 0, lockedUntilMs: null }
  return {
    failed: data.failed_count || 0,
    lockedUntilMs: data.locked_until ? new Date(data.locked_until).getTime() : null,
  }
}

// Record one failed attempt. Uses the atomic Postgres RPC introduced in
// supabase/2026-08-23_pentest_p2_security_fixes.sql — the prior code
// read failed_count then upserted, which was race-vulnerable:
// N concurrent bad-PIN attempts all read 0, all wrote 1, lockout never
// triggered. The RPC does an atomic increment via ON CONFLICT DO UPDATE
// and returns the resulting lockout state in a single round-trip.
async function recordFailure(supabase, providerId) {
  const { data, error } = await supabase.rpc('provider_login_record_failure', {
    p_provider_id: providerId,
    p_max_fails:   MAX_FAILS,
    p_lockout_ms:  LOCKOUT_MS,
  })
  if (error) {
    // If the RPC is missing (migration not applied) fall back to the
    // old best-effort read-then-upsert so auth doesn't hard-break.
    console.error('[provider-auth] recordFailure RPC failed, falling back:', error.message)
    const cur = await readLockout(supabase, providerId)
    const nextCount = cur.failed + 1
    const shouldLock = nextCount >= MAX_FAILS
    const patch = shouldLock
      ? { provider_id: providerId, failed_count: 0, locked_until: new Date(Date.now() + LOCKOUT_MS).toISOString(), updated_at: new Date().toISOString() }
      : { provider_id: providerId, failed_count: nextCount,             locked_until: null,                                             updated_at: new Date().toISOString() }
    await supabase.from('provider_login_attempts').upsert(patch, { onConflict: 'provider_id' })
    return { shouldLock, remaining: Math.max(0, MAX_FAILS - nextCount) }
  }
  const row = Array.isArray(data) ? data[0] : data
  return {
    shouldLock: !!row?.should_lock,
    remaining:  row?.remaining ?? 0,
  }
}

// Wipe attempts on successful login.
async function clearAttempts(supabase, providerId) {
  await supabase.from('provider_login_attempts').delete().eq('provider_id', providerId)
}

export default async function handler(req, res) {
  const { providerId: bodyProviderId, email, pin, mfaCode, trustDevice } = req.body || {}
  if (!pin) return res.status(400).json({ error: 'Missing fields' })
  if (!bodyProviderId && !email) return res.status(400).json({ error: 'Email required' })
  // Shadow-declare so we can reassign to the DB-resolved id after lookup.
  let providerId = bodyProviderId

  const supabase = admin()

  // ── Load provider (by email OR legacy providerId) ──────────────
  // Email path is preferred going forward — the avatar picker that
  // exposed the full provider directory to unauth visitors was removed
  // (Blacklock WEB-0923-0701117607). providerId path retained during
  // the client rollout window; will be removed once every deployed
  // client uses the email form.
  //
  // Uniform "Invalid credentials" response for missing / inactive
  // providers so an attacker can't enumerate email addresses via
  // response-shape or timing differences (we still hash the PIN either
  // way for constant-time behaviour).
  let provider = null
  if (providerId) {
    const { data } = await supabase
      .from('providers')
      .select('*')
      .eq('id', providerId)
      .eq('is_active', true)
      .single()
    provider = data
  } else {
    const cleanEmail = String(email).trim().toLowerCase()
    const { data } = await supabase
      .from('providers')
      .select('*')
      .ilike('email', cleanEmail)
      .eq('is_active', true)
      .maybeSingle()
    provider = data
  }

  // Constant-time dummy hash comparison — even if the account doesn't
  // exist we spend the ~100ms bcrypt cost so timing can't be used to
  // distinguish "unknown email" from "wrong PIN".
  if (!provider) {
    await bcrypt.compare(String(pin), '$2a$10$CwTycUXWue0Thq9StjUM0uJ8b7v2X9wYCz/Nh4M6PjJn5cKzKjLwm')
    return res.status(401).json({ error: 'Invalid credentials' })
  }

  // Reassign so every downstream reference works whether the caller
  // supplied an email or the legacy providerId.
  providerId = provider.id

  // ── Lockout check (DB-backed, survives cold starts) ────────────
  const lockout = await readLockout(supabase, providerId)
  if (lockout.lockedUntilMs && Date.now() < lockout.lockedUntilMs) {
    const remainingMin = Math.ceil((lockout.lockedUntilMs - Date.now()) / 60000)
    return res.status(401).json({ error: `Account locked. Try again in ${remainingMin} minute(s).` })
  }

  const hash = provider.pin_hash
  if (!hash) return res.status(401).json({ error: 'Account not configured. Contact admin.' })

  // ── PIN check ──────────────────────────────────────────────────
  const valid = await bcrypt.compare(String(pin), hash)

  if (!valid) {
    const { shouldLock, remaining } = await recordFailure(supabase, providerId)
    const msg = shouldLock
      ? 'Account locked for 15 minutes after too many failed attempts.'
      : `Invalid credentials. ${remaining} attempt(s) remaining.`
    return res.status(401).json({ error: msg })
  }

  // ── MFA check (if enabled on the provider) ─────────────────────
  //
  // Client posts { providerId, pin, mfaCode, trustDevice } in a single
  // request. If a valid tere_trust cookie is present for this provider
  // (set previously when they ticked "Trust this device for 30 days"),
  // the TOTP step is skipped — PIN + device trust is MFA-equivalent for
  // the login gate. JIT elevation on sensitive surfaces (ACC bundle,
  // break-glass, after-hours admin) has its own fresh-MFA gate and is
  // NOT bypassed by device trust.
  let trustedDeviceSkip = false
  let bypassTrustedDeviceId = null
  if (provider.mfa_enabled && provider.mfa_secret_encoded) {
    const trustToken = readCookie(req, TRUST_COOKIE_NAME)
    if (trustToken) {
      bypassTrustedDeviceId = await resolveTrustedDevice(providerId, trustToken)
      trustedDeviceSkip = !!bypassTrustedDeviceId
    }
    if (!trustedDeviceSkip) {
      if (!mfaCode) {
        // PIN was correct — don't count the missing MFA code as a failure.
        // Signal to the client that a TOTP is required next.
        return res.status(401).json({ error: 'MFA code required', needsMfa: true })
      }
      if (!verifyTotp(provider.mfa_secret_encoded, mfaCode)) {
        // Wrong MFA code counts as a full failure — same rate limit path.
        await recordFailure(supabase, providerId)
        return res.status(401).json({ error: 'Invalid MFA code', needsMfa: true })
      }
    }
  }

  // ── Success — reset the attempt counter ────────────────────────
  //
  // Snapshot the failure state BEFORE clearing so we can raise an alert
  // if this is a success-after-failed-streak (credential-stuffing signal).
  const preLoginFailures = lockout.failed
  await clearAttempts(supabase, providerId)

  // ── Real-time security signals ────────────────────────────────
  // We fire raiseSecurityAlert() with req.auth synthesised so it can
  // attach the provider to the event row. Fire-and-forget — never blocks
  // the login response.
  const authForAlert = { provider }
  const reqForAlert = { headers: req.headers, socket: req.socket, connection: req.connection, auth: authForAlert }
  const currentIp = getClientIp(reqForAlert)

  // Signal 1: successful login AFTER a run of failed attempts on this
  // account — critical because it can indicate credential stuffing that
  // just landed.
  if (preLoginFailures >= 3) {
    raiseSecurityAlert(reqForAlert, {
      eventType: 'login_after_failed_streak',
      severity:  'alert',
      critical:  true,
      summary:   `Provider ${provider.first_name || ''} ${provider.last_name || ''}`.trim() +
                 ` logged in successfully after ${preLoginFailures} recent failed attempts`,
      metadata:  { failed_count_before_success: preLoginFailures, provider_id: providerId },
    }).catch(() => {})
  }

  // Signal 2: successful login from an IP we haven't seen for this
  // provider in the last 90 days. Warn severity for regular providers,
  // alert (critical) for admin accounts.
  try {
    if (currentIp) {
      const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString()
      const { data: prevSeen } = await supabase
        .from('audit_logs')
        .select('id')
        .eq('provider_id', providerId)
        .eq('ip', currentIp)
        .gte('created_at', cutoff)
        .limit(1)
      const isNewIp = !prevSeen || prevSeen.length === 0
      if (isNewIp) {
        const isAdminAccount = provider.is_admin || provider.is_billing_admin || provider.is_supervisor
        raiseSecurityAlert(reqForAlert, {
          eventType: isAdminAccount ? 'admin_login_new_ip' : 'provider_login_new_ip',
          severity:  'alert',
          critical:  isAdminAccount,
          summary:   `${isAdminAccount ? 'ADMIN' : 'Provider'} ${provider.first_name || ''} ${provider.last_name || ''}`.trim() +
                     ` logged in from a new IP (${currentIp}) — no matching audit-log activity in last 90 days`,
          metadata:  { provider_id: providerId, new_ip: currentIp, is_admin: !!isAdminAccount },
        }).catch(() => {})
      }
    }
  } catch (e) {
    console.error('[provider-auth] new-IP check failed:', e.message)
  }

  // ── Session tracking + audit trail ───────────────────────────
  //
  // Open a provider_sessions row and fire a provider.login.success
  // audit event. Both are best-effort — a session-insert failure
  // must not block the login response. On success we mint an
  // HttpOnly cookie holding a random 32-byte token; the DB stores
  // only its SHA-256 hash. Cookie is the sole authentication factor
  // going forward — clients still receive sessionId in the response
  // body so the 48h rollout tolerates old tabs that read sessionStorage
  // for logout (task #562 removes the fallback).
  const mfaUsed = !!(provider.mfa_enabled && provider.mfa_secret_encoded)
  const { sessionId, token } = await startSession(req, providerId, { mfaUsed })
  if (token) writeSessionCookie(res, token)

  // Issue a trusted-device cookie ONLY when the user explicitly ticked
  // "Trust this device" AND they just completed a fresh TOTP (not a
  // trust-cookie bypass). Trust-cookie bypasses never extend the trust
  // window — the only way to get or renew trust is by passing a real TOTP.
  let trustDeviceIssued = false
  if (provider.mfa_enabled && provider.mfa_secret_encoded && trustDevice === true && !trustedDeviceSkip) {
    const trustToken = await issueTrustedDevice(req, providerId)
    if (trustToken) {
      writeTrustCookie(res, trustToken)
      trustDeviceIssued = true
    }
  }

  writeAuditEvent(req, { provider }, {
    event_type:  'provider.login.success',
    resource_type: 'provider_session',
    resource_id:   sessionId,
    metadata: {
      mfa_used:               mfaUsed,
      mfa_bypassed_by_trust:  trustedDeviceSkip,
      trusted_device_id:      bypassTrustedDeviceId,
      trust_device_issued:    trustDeviceIssued,
      new_ip_alerted:         false,
    },
  }).catch(() => {})

  const { pin: _pin, pin_hash: _hash, mfa_secret_encoded: _sec, ...safe } = provider

  // SouthLink / PHO: attach the practice name when the provider is scoped
  // to one. The provider shell renders a "Working for <Practice>" banner
  // so a SouthLink GP can see which fleet they're signed into without an
  // extra round-trip on every page. rural_practices is small + cached —
  // one lookup per login is negligible.
  if (safe.rural_practice_id) {
    try {
      const { data: rp } = await supabase
        .from('rural_practices')
        .select('name')
        .eq('id', safe.rural_practice_id)
        .maybeSingle()
      if (rp?.name) safe.rural_practice_name = rp.name
    } catch {}
  }

  res.json({ provider: safe, sessionId, mfaBypassedByTrust: trustedDeviceSkip, trustDeviceIssued })
}
