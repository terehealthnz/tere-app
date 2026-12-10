# Runbook — Outbound email not delivering

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P1 (patient prescriptions, GP letters, ACC receipts, provider notifications all ride on email)
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

An email that Tere should have sent did not arrive. Variants:

- Patient did not receive their prescription PDF after a consult completed.
- GP continuity letter did not land at the GP inbox.
- Provider did not get a notification about a new consult assignment.
- Pharmacy did not receive the Rx PDF.
- Admin "password reset" email never arrived for a locked-out provider.
- Bulk outreach (ARC batch, patient reminder) silently stopped mid-send.

## Who sees it first

Patient or provider reports missing email. Or cron sweep (if wired) detects a growing queue of unsent rows in `email_queue` / `outbound_emails` / similar.

## First 5 minutes

1. **Confirm which email it was.** From the support ticket, find the recipient address + approximate time + what kind of email (prescription / GP letter / provider notify / password reset).

2. **Check `audit_logs` for the send attempt.**
   ```sql
   SELECT created_at, event_type, metadata->>'to' AS to_email,
          metadata->>'subject' AS subject,
          metadata->>'provider' AS mail_provider,
          metadata->>'ses_message_id' AS ses_id,
          metadata->>'error' AS error
   FROM audit_logs
   WHERE event_type LIKE 'email_%'
     AND created_at > NOW() - INTERVAL '2 hours'
     AND metadata->>'to' = '<recipient-email>'
   ORDER BY created_at DESC;
   ```

3. **Determine the provider.** `metadata->>'provider'` will be either `ses` (AWS SES Sydney, BAA-covered) or `resend` (legacy fallback). Current default is SES since task #319.

4. **If SES, check the SES console.** AWS console → SES → ap-southeast-2 → Reputation / Sending statistics. Look for:
   - Bounce rate > 5% → something is wrong with your recipient list.
   - Complaint rate > 0.1% → immediate danger of SES reputation damage.
   - "Sending paused" banner → AWS has throttled you.

5. **Check SES suppression list.** Console → SES → Suppression list. If the recipient is suppressed (hard bounce), emails to that address will be silently dropped. Common for test accounts or typo'd addresses.

## Common root causes (ranked by prior frequency)

### 1. Recipient on SES suppression list

**Symptom detail:** audit log shows `email_sent` with `ses_message_id` populated, but SES delivery event logs show "Suppressed". Recipient previously bounced, address is now blacklisted at account level.

**Fix:**
- Confirm with the recipient their current email + whether it was retyped correctly.
- SES console → Suppression list → find the address → remove.
- Resend the email via the Admin UI "resend" button on the affected record.
- Open a ticket to log why they were suppressed (for the postmortem).

### 2. SES in sandbox mode OR region misconfigured

**Symptom detail:** emails only arrive to verified addresses; anything else silently fails. Unlikely at this point (task #319 cutover moved us out of sandbox for SMS; verify same for SES in ap-southeast-2).

**Fix:** verify SES production access. If still sandboxed, file support request with AWS.

### 3. DKIM / DMARC drift (receiving mailbox rejecting)

**Symptom detail:** Gmail / Outlook recipients report email is in spam or not arriving at all. Non-Gmail recipients (bigger NZ workplaces, iCloud) may bounce outright.

**Fix:**
- Dig MX, DKIM, SPF records:
  ```bash
  dig TXT terehealth.co.nz | grep -E "spf|dkim"
  dig TXT _dmarc.terehealth.co.nz
  ```
- Confirm SES sending identity is still verified in the SES console.
- If SPF / DKIM broken: Cloudflare DNS → re-add the records per the SES Identity verification instructions.

### 4. Vercel function `/api/send-*` crashed silently

**Symptom detail:** audit log has NO `email_sent` or `email_failed` event for the expected send. Means the function returned without writing to audit_logs or crashed before the write.

**Fix:** check Vercel function logs for `/api/generate-prescription-pdf`, `/api/send-gp-letter`, `/api/sendEmail`, etc. around the time of the consult close. Look for stack traces.

Common fix: an upstream helper (PDF generator, template renderer) threw and the email send was skipped. Patch the upstream + add a try/catch around the email call so failures land in audit_logs.

### 5. Resend fallback never got rotated off

**Symptom detail:** audit log shows `provider=resend` on recent sends. The Resend-SES cutover (task #319) was supposed to be complete by 2026-08-29 but a specific endpoint was missed.

**Fix:** grep the codebase for direct `resend.emails.send` calls — all of them should route through `api/_email-client.js sendEmail()` which handles provider selection.
```bash
grep -rn "resend" api/ src/ | grep -v "node_modules\|\.test\.\|// " | head
```
Fix the stragglers. Resend account is still active as a fallback but new sends should go via SES.

### 6. AWS IAM policy for SES revoked

**Symptom detail:** all SES sends failing with `AccessDenied`. Someone rotated the AWS access key or scoped it down.

**Fix:** verify the `TERE_SES_USER` IAM user still has `AmazonSESFullAccess` (or the scoped policy from task #319). Rotate key if needed, update Vercel env vars `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`.

### 7. Rate limit at SES account level

**Symptom detail:** bulk send (ARC batch, reminder campaign) stopped mid-way. SES console shows "Daily sending quota exceeded" or "max send rate exceeded".

**Fix:** request a quota increase. In the meantime, throttle the batch sender (sleep between sends).

## Escalation

Page the founder if:

- SES is paused by AWS (reputation-triggered suspension). This is a business-wide event that affects every email channel.
- Prescription PDFs are not landing at pharmacies for > 1 hour (clinical safety impact — patient cannot collect meds).
- Password reset emails are not landing and multiple providers are locked out (auth-system-down event).
- SES suppression list grew by > 10 addresses in a day (indicates a quality problem with our recipient list or template).

## Prevention / monitoring

- 10-minute alert: SES console reputation metrics (bounce > 3%, complaint > 0.05%).
- Daily cron check: count `email_failed` rows in last 24h; alert if > 5% of attempted sends.
- Weekly: scan SES suppression list adds and investigate if clustered around one template.
- Quarterly: full DKIM + SPF + DMARC recheck (part of the ISO 27001 pathway, task #321).
