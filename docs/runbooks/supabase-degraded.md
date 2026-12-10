# Runbook — Supabase degraded or down

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P0 (every clinical and billing flow depends on Supabase)
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

Any of:

- Patient triage / provider login returns 500 across the board.
- Vercel function logs show `fetch failed` or timeouts against `*.supabase.co`.
- Supabase status page shows an incident for ap-southeast-2 (or whichever region prod is in).
- Queries that normally take 50 ms are returning in 3-10 seconds.
- Realtime subscriptions (chat, waiting-room updates) stop firing.

## Who sees it first

Everyone. If prod is genuinely down you will get patient complaints, provider complaints, triage-agent alerts, and the on-call sweep alert all in the same minute.

## First 5 minutes

1. **Confirm it is Supabase, not us.**
   ```bash
   curl -sS https://status.supabase.com/api/v2/status.json | jq .status.indicator
   # expected: "none"; anything else is an incident
   ```
   Also check the Supabase dashboard → Project → Settings → General → Status (shows connection pool, CPU, disk).

2. **Scope of impact.** Which flows are affected?
   - Reads failing + writes failing → total outage.
   - Reads OK + writes failing → database in read-only recovery mode (follow Supabase guidance).
   - Realtime failing but REST OK → separate subsystem; chat / waiting-room will be stale but the clinical path works.
   - Specific table failing, others OK → RLS policy or trigger regression on that table (not Supabase's problem).

3. **Flip the patient-facing banner.** If total outage > 2 minutes, light the static "platform down" banner (business-continuity fallback, memory flag [[clinical-safety-16]] + task #437). Does not fix the issue but tells patients to call the fallback number.

4. **Pause non-essential crons.** If reads are slow, every cron is making it worse. Pause the heavy ones:
   ```sql
   -- Via Supabase SQL editor (if reachable):
   UPDATE cron.job SET active = false
   WHERE jobname IN ('oncall_sweep', 'break_glass_revoke', 'compliance_expiry', 'results_reconciliation');
   -- leave the sweep off ONLY long enough to get past the storm, then re-enable
   ```

## Common root causes (ranked by prior frequency)

### 1. Supabase regional outage (their problem)

**Symptom detail:** status.supabase.com shows incident, timing matches the start of our symptoms.

**Fix:** nothing code-side. Light the fallback banner. Watch the incident page for ETA. Communicate with Justin + Rachel via out-of-band channel (Signal, phone) so we are not relying on our own chat.

**Prior incident:** none major to date on ap-southeast-2 since migration.

### 2. Compute instance maxed out (our problem)

**Symptom detail:** Supabase status page is green but our project's CPU graph in the dashboard is pegged at 100%. Usually means a runaway query, a missing index, or a cron that lit up more rows than expected.

**Fix:**
- Dashboard → Database → Query performance → find the top CPU-consuming query in the last hour.
- Common culprits: a sweep query missing an index on `created_at`, or a seq scan on `consultations` after a large bulk insert.
- Add the index or kill the query:
  ```sql
  SELECT pid, now() - pg_stat_activity.query_start AS duration, query
  FROM pg_stat_activity
  WHERE state = 'active'
  ORDER BY duration DESC LIMIT 20;
  -- To kill:
  SELECT pg_cancel_backend(<pid>);
  ```
- If storage is pegged (not CPU): check `storage` bucket usage; a runaway upload (video, large PDF) can fill the plan.

### 3. Connection pool exhausted

**Symptom detail:** Vercel functions see `too many connections` errors. Dashboard → Database → Connection pool shows near-max.

**Fix:**
- Short term: increase the pool size (Supabase → Database → Connection Pooling → pool_size).
- Root cause: a Vercel function is leaking connections (not closing a client, or spinning up a new client per request instead of reusing). Recent Vercel deploys that introduced a new `createClient()` call pattern are the usual culprit.
- Grep: `grep -rn "createClient" api/ | wc -l` — should be a stable number per handler, not growing.

### 4. pg_cron job silently dropped

**Symptom detail:** specific scheduled task not running (eg. on-call sweep, break-glass revoke). This is the [[feedback-prod-db-owns-truth]] class of problem: the writer is a Postgres object outside the repo.

**Fix:** see the oncall-sms-not-firing runbook — root cause of the 2026-10-01 waiting-room ghost.

### 5. RLS policy or trigger regression on one table

**Symptom detail:** writes to one specific table fail with "new row violates row-level security policy" or "permission denied". Rest of the app is fine.

**Fix:**
- Find the policy:
  ```sql
  SELECT polname, polcmd, polqual::text FROM pg_policy WHERE polrelid = '<table>'::regclass;
  ```
- Confirm the policy change was intentional (check recent migrations) or whether a hand-run SQL in the SQL editor dropped the right one.
- Revert via the companion migration in `supabase/migrations/`.

### 6. audit_logs append-only trigger blocking something

**Symptom detail:** DELETE or UPDATE on a table with a FK to audit_logs.consultation_id fails with P0001. Memory flag [[feedback-tere-audit-logs-triggers]].

**Fix:** wrap the DELETE in a transaction that disables + re-enables the trigger:
```sql
BEGIN;
ALTER TABLE audit_logs DISABLE TRIGGER USER;
DELETE FROM consultations WHERE ...;
ALTER TABLE audit_logs ENABLE TRIGGER USER;
COMMIT;
```

## Escalation

**Always page the founder for this runbook.** Supabase outages are the single biggest blast-radius event Tere faces; they rarely resolve themselves instantly and the founder needs to be in the loop for:

- Patient-facing comms decisions (how long we stay with the banner up).
- Whether to invoke the immutable backup restore drill (if data corruption is suspected).
- Whether to notify HNZ / ACC / PHO partners of a service disruption that might affect their flows.

## Prevention / monitoring

- 2-minute canary: `/api/healthz` hits a trivial SELECT on `providers`; alert if > 1s or error.
- Weekly: scan Supabase query performance panel for seq scans and add indexes.
- Monthly: quota check on storage, connection pool, and compute. Upgrade plan before hitting the ceiling.
- Quarterly: restore drill from the immutable S3 backup (task #509 pattern; memory flag [[project-tere-immutable-backup]]).
