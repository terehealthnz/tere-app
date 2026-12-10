# Runbook — On-call SMS not firing for a new consult

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P0 (patient-safety — missed consult)
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

A new consult lands (acute or ARC overnight) and no SMS pager fires to the on-call doctor. The consult sits in the queue unanswered, or a patient waits past the expected pickup time.

This is the worst class of operational failure Tere has: we have had one prior incident (Alexandra Rankin, 2026-11-02, 5.5 hour miss) that triggered the three-layer belt-and-braces fix. Treat any recurrence as P0 and escalate immediately.

## Who sees it first

- Patient, after ~15-20 minutes of no clinician response.
- Oncall-sweep cron (runs every 2 minutes), which writes a row to `oncall_sweep_log` when it finds an unpaged consult.
- Founder's phone, which should always get a backup page (if it did not, this runbook applies).

## First 5 minutes

1. **Identify the consult.** From the patient complaint or `oncall_sweep_log`:
   ```sql
   SELECT id, patient_first_name, patient_last_name, status, created_at,
          consultation_type, is_practice, provider_id, oncall_notified_at
   FROM consultations
   WHERE status IN ('waiting', 'in_progress')
     AND is_practice = false
   ORDER BY created_at DESC LIMIT 10;
   ```

2. **Verify SMS was attempted.** Check the audit log for the SNS publish attempt:
   ```sql
   SELECT created_at, action, metadata
   FROM audit_logs
   WHERE action IN ('oncall_sms_sent', 'oncall_sms_failed', 'oncall_sms_queued')
     AND created_at > NOW() - INTERVAL '30 minutes'
   ORDER BY created_at DESC;
   ```

3. **Check the three fire paths.** The 2026-11-02 fix layered three mechanisms:
   - `await notify(...)` in `/api/_initiate-call.js` (primary).
   - `pg_net` trigger on consultations insert (safety net).
   - 2-minute sweep cron (`oncall_sweep` pg_cron job) that catches anything the first two missed.

   Query cron health:
   ```sql
   SELECT jobname, active, last_run, last_run_status
   FROM cron.job WHERE jobname LIKE 'oncall_sweep%';
   ```
   `active=true`, `last_run_status='succeeded'`, `last_run` within last 3 minutes.

4. **If the SMS was never queued at all**, jump to cause #1. If the SMS queued but did not arrive at the clinician's phone, cause #2 or #3.

## Common root causes (ranked by prior frequency)

### 1. pg_cron job disabled or paused

**Symptom detail:** `oncall_sweep` cron shows `active=false` or `last_run` is more than 10 minutes old. This was the root cause of the 2026-10-01 waiting-room ghost (task #599) — pg_cron job 3 was killed by an earlier Supabase ops action and nobody noticed.

**Fix:**
```sql
UPDATE cron.job SET active = true WHERE jobname = 'oncall_sweep';
-- Or re-create if missing, see migration:
-- supabase/migrations/2026-11-02_oncall_sweep_cron.sql
```

**Verify:** wait 2 minutes, confirm `last_run` advances and `last_run_status='succeeded'`.

**Prior incident:** 2026-10-01 waiting-room ghost (task #599, [[feedback-prod-db-owns-truth]] memory). 2026-11-02 belt-and-braces fix (task #710, commits 59f3318, bb36387, 9cf0902).

### 2. AWS SNS SMS quota exhausted or spend cap hit

**Symptom detail:** audit log shows `oncall_sms_failed` with error "spending limit exceeded" or "monthly quota". Patrick raised the cap to $50-100/mo in task #161 but a bad week of activity could still blow it.

**Fix:** AWS console → SNS → Text messaging → Preferences → raise monthly spend limit. Also check AWS SNS → Delivery status logs for the specific failure.

**Verify:** re-trigger the sweep cron manually:
```sql
SELECT cron.schedule_in_db('oncall_sweep_oneshot', 'now', 'SELECT public.run_oncall_sweep();', ...);
```
Confirm SMS arrives on test phone.

### 3. On-call provider phone number is wrong / changed

**Symptom detail:** audit log shows `oncall_sms_sent`, SNS says delivered, but the physical phone shows nothing. Provider recently changed number.

**Fix:**
```sql
SELECT id, first_name, last_name, mobile_number, is_oncall_eligible
FROM providers WHERE is_oncall_eligible = true;
```
Update the number via the Admin → Providers edit modal (do NOT edit the DB directly — the admin flow runs validation).

**Prior gotcha:** NZ formats 027 and 022 work fine with SNS once they are in `+64` form. The admin UI normalises.

### 4. Vercel cold start killed the fire-and-forget notify

**Symptom detail:** audit log for the consult shows `patient_consult_created` but no `oncall_sms_queued`. Vercel function timed out before the SMS fired.

**Fix:** this was supposed to be eliminated by the 2026-11-02 belt-and-braces (await-notify + pg_net trigger). If it is happening again, the pg_net trigger was dropped or the await is not actually awaited.

```sql
-- Verify the trigger exists:
SELECT tgname, tgenabled FROM pg_trigger WHERE tgname LIKE '%oncall%notify%';
```

If missing, re-run migration `supabase/migrations/2026-11-02_oncall_pgnet_trigger.sql`. Page the founder — this is a re-regression of a P0 and needs investigation.

### 5. Telnyx wake-up call failed (ARC overnight only)

**Symptom detail:** ARC overnight consult, SMS arrived but the Telnyx phone call never rang. Task #711 shipped this specifically for ARC.

**Fix:** Telnyx dashboard → Calls → check recent attempts for the on-call number. If the number is wrong or deactivated, update in Admin → Providers.

## Escalation

**Always page the founder for this runbook.** Even if you fix it quickly, a missed-page is a patient-safety event per `docs/incident-response-plan.md`. Do not sit on it.

Specifically:

- Immediately if the consult is unanswered and over 15 minutes old.
- Within 1 hour if resolved quickly but a prior incident occurred.
- Also open an incident report in `docs/incidents/` the same day.

## Prevention / monitoring

- 3-minute alert on `oncall_sweep` cron `last_run_status != 'succeeded'`.
- Daily canary: fire a test SMS to a dedicated test phone at 06:00 and 18:00 NZT.
- Monthly review of `is_oncall_eligible=true` provider numbers against what they confirm on Slack.
- [[project-tere-oncall-sms-belt-and-braces]] memory documents the three-layer design.
