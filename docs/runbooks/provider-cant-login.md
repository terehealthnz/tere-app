# Runbook — Provider cannot log in

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P1 if a single provider on-shift; P0 if all providers locked out (auth system down).
**Audience:** First-line on-call / clinical ops.
**Owner:** Founder until first tech hire lands.

---

## Symptom

A specific clinician / admin reports they cannot log in to the provider app. Variants:

- "My PIN is not working" (bounces at email + PIN screen).
- "I never get the MFA code / it says invalid" (bounces at MFA step).
- "I log in and get kicked straight back out" (session cookie issue).
- "Admin surface says 403 Forbidden" (Cloudflare Zero Trust or role issue).

High-frequency ticket. Clinical ops should be able to resolve 80% of these from the Admin surface without engineer involvement.

## Who sees it first

Provider themselves, via text / Slack / phone. Patient-facing impact if the only provider on-shift cannot log in.

## First 5 minutes

1. **Get the exact email the provider is using to log in.** Not "the email they have on file" — the email they are literally typing. Case-sensitive.

2. **Confirm the provider record is active and the right role.**
   ```sql
   SELECT id, email, first_name, last_name,
          is_active, is_admin, is_provider, is_billing_admin,
          requires_supervision, mfa_enrolled_at, pin_hash IS NOT NULL AS has_pin,
          last_login_at, locked_until
   FROM providers
   WHERE lower(email) = lower('<email>');
   ```
   - `is_active=false` → provider was deactivated. Cause #1.
   - `locked_until > NOW()` → brute-force lockout. Cause #2.
   - `has_pin=false` → never set a PIN. Needs reset.
   - `mfa_enrolled_at=NULL` and the login flow is demanding MFA → flow regression. Cause #5.

3. **Check for recent failed login attempts.**
   ```sql
   SELECT created_at, metadata->>'email' AS email, metadata->>'reason' AS reason
   FROM audit_logs
   WHERE event_type = 'provider_login_failed'
     AND metadata->>'email' = '<email>'
     AND created_at > NOW() - INTERVAL '1 hour'
   ORDER BY created_at DESC LIMIT 10;
   ```

4. **If it's Admin specifically (not clinician), check Cloudflare Zero Trust.** Cloudflare dashboard → Zero Trust → Access → Logs. The provider's IP or email should appear in Allow. If Deny, cause #4.

## Common root causes (ranked by prior frequency)

### 1. Provider was deactivated (left the clinic, contract paused)

**Symptom detail:** `is_active=false`. Provider thought they still had access.

**Fix:** verify with the founder or Justin whether they SHOULD have access. If yes:
```sql
UPDATE providers SET is_active = true WHERE id = '<provider_id>';
```
Audit the change manually in the Admin → Audit panel to make sure it was deliberate.

### 2. Brute-force lockout triggered (task #293)

**Symptom detail:** `locked_until > NOW()`. They tried the wrong PIN too many times.

**Fix:**
```sql
UPDATE providers SET locked_until = NULL WHERE id = '<provider_id>';
```
Then verbally confirm their PIN with them. If they forgot it, do a PIN reset (step 3).

### 3. PIN forgotten

**Symptom detail:** `has_pin=true` but every attempt is "invalid PIN". Provider confirms they do not remember it.

**Fix:** use the provider password reset flow shipped as task #175. In Admin → Providers → edit the provider → "Send password reset" button. They get a one-time magic link email, set a new PIN, log in. If email is not arriving, check [`docs/runbooks/_email-not-delivering.md`](./_email-not-delivering.md) (TODO stub).

**Do not** overwrite the PIN hash manually in SQL. The reset flow handles hashing + MFA re-prompt correctly.

### 4. Cloudflare Zero Trust blocking (admin surface only)

**Symptom detail:** provider sees Cloudflare Access login first, cannot get past it. Clinician surface works fine for them but /admin specifically is blocked.

**Fix:** Cloudflare dashboard → Zero Trust → Access → Applications → /admin → Policies. Verify the provider's email is in the allowed list. If using the One-Time PIN provider (task #510), check the PIN email arrived (same as #3 above).

### 5. MFA / TOTP device changed (phone replaced)

**Symptom detail:** PIN works, MFA step fails. Provider got a new phone and did not transfer their 2FA app.

**Fix:** reset their TOTP enrolment:
```sql
UPDATE providers
SET mfa_secret = NULL, mfa_enrolled_at = NULL
WHERE id = '<provider_id>';
```
Next login they will be prompted to re-enroll. Do this only after voice/video confirming identity with the provider — do not reset MFA from a Slack / text message alone, that is a social engineering attack vector.

### 6. Session cookie rejected (cross-browser / Safari ITP)

**Symptom detail:** provider says "I log in and it just kicks me back out." Usually Safari with cross-site cookie restrictions, or browser cleared cookies, or they are on an old deploy that still uses the x-provider-id header.

**Fix:** ask them to hard-refresh (Cmd+Shift+R) and retry. If still broken in Safari, ask them to try Chrome. Also verify no recent change to the cookie flow (session cookie migration was tasks #556-#562).

### 7. `requires_supervision=true` with no supervisor active

**Symptom detail:** very specific — provider is marked `requires_supervision=true` and the supervisor (currently Dr Rachel Thomas) is not active or unavailable. Some gated actions will refuse (task #547).

**Fix:** this does not block login per se, but can look like it. Verify Rachel's record is active.

## Escalation

Page the founder if:

- ALL providers are locked out, not just one (auth system outage).
- Password reset emails are not arriving for anyone (SES issue, cross-reference with `_email-not-delivering.md`).
- You need to reset MFA for a provider you cannot visually confirm the identity of.
- The provider record was deleted (not just deactivated) — recovery requires PITR.

## Prevention / monitoring

- Nightly alert: any provider with `locked_until > NOW()` for longer than 2 hours (something is wrong with the auto-unlock).
- Weekly reminder to providers: screenshot your 2FA app's QR / seed when enrolling, store in their own password manager.
- Admin UI improvement (task TBC): "Reset MFA" button on the provider edit modal, with identity-confirmation checkbox.
