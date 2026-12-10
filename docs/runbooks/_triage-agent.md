# Runbook — Triage agent itself is broken

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P2 (the agent is a safety net; losing it does not block patient flow, but silently losing it is bad)
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

One of:

- `triage_agent_runs` has no new rows for > 10 minutes (cron stopped).
- Rows are landing but all have `error` populated (Bedrock or signal collection failing).
- Live mode is on but alerts are not arriving in Slack when something obviously broke.
- Live mode is on and alerts are arriving but they are wrong, noisy, or spammy.

## Who sees it first

Operator noticing: "Haven't seen the triage bot post in a while" (Slack). Or: Patrick noticing missing rows in the admin UI's Triage tab (once that lands).

## First 5 minutes

1. **Is the cron running at all?**
   ```sql
   SELECT ran_at, mode, anomaly_detected, runbook_match, error, duration_ms
   FROM triage_agent_runs
   ORDER BY ran_at DESC
   LIMIT 10;
   ```
   Expect a new row every ~3 min. If last row is > 10 min old → cron stopped (cause #1).

2. **If rows exist, are they erroring?**
   ```sql
   SELECT ran_at, mode, error
   FROM triage_agent_runs
   WHERE error IS NOT NULL
     AND ran_at > NOW() - INTERVAL '2 hours'
   ORDER BY ran_at DESC
   LIMIT 20;
   ```
   Common errors: `Bedrock timeout`, `signal collection failed`, `Slack webhook 404`.

3. **Is live mode on?**
   Vercel env: `TRIAGE_AGENT_LIVE` should be `true` to post, anything else is shadow.

## Common root causes (ranked)

### 1. Cron removed from `vercel.json`

**Symptom detail:** zero new rows for a long time, Vercel dashboard shows no scheduled runs.

**Fix:** verify `vercel.json` crons array includes:
```json
{ "path": "/api/cron-triage-agent", "schedule": "*/3 * * * *" }
```
If missing (deleted by an unrelated PR), re-add and redeploy.

### 2. Bedrock timeout or quota

**Symptom detail:** `error = 'Bedrock timeout'` on recent rows. Might coincide with AWS ap-southeast-2 incident.

**Fix:** check AWS Bedrock dashboard. If regional outage, wait. If quota, request increase. Agent fails safe (no notification on error) so no immediate human action needed.

### 3. Signal collection SQL failing

**Symptom detail:** `error = 'signal collection failed: ...'`. Means a table referenced in `_triage-signals.js` was renamed or dropped (likely a migration regression).

**Fix:** read the error message, find the broken query in `_triage-signals.js`, fix or comment out that signal. Open a task for the real fix.

### 4. Slack webhook URL invalid or expired

**Symptom detail:** `error = 'Slack webhook 404'` or `401`. The webhook URL was rotated and `TRIAGE_SLACK_WEBHOOK_URL` was not updated.

**Fix:** regenerate the webhook in Slack (Apps → Incoming webhooks), update Vercel env, no redeploy needed (env reads on cold start, cron spins up new containers frequently).

### 5. Agent is noisy / false-positive heavy

**Symptom detail:** Slack is flooded. Rows show runbook matches that do not correspond to real incidents.

**Fix:** flip `TRIAGE_AGENT_LIVE` back to `false` in Vercel (instant mute, no deploy). Review recent runs, tune thresholds in `hasAnomaly()` in `_cron-triage-agent.js`. Re-enable after tuning.

### 6. Agent is silent during a real incident

**Symptom detail:** a known incident happened (payment outage, cron silence) and the agent did not post. Check `triage_agent_runs` rows during the incident window.

**Fix:** either (a) the signal was not elevated past the threshold (lower threshold), (b) the signal was elevated but hasAnomaly() does not check it (add to the gate), or (c) the signal collector query is missing the data (fix the SELECT). All three are prevention improvements, not immediate fixes.

## Escalation

- Shadow-mode failures do not need escalation. The agent's job is to be a safety net; if the safety net is down for a few hours we revert to pre-agent operations (humans watching dashboards).
- Live-mode false-positives that reach a clinician's phone: treat as a confidence-in-agent event. Mute the agent immediately, do a next-day review, do not silently ignore.
- Any evidence the agent wrote to a table other than `triage_agent_runs` — page the founder immediately. That is a scope violation and a security review.

## Prevention

- Weekly: scan the last week of `triage_agent_runs` for `error IS NOT NULL` density. Target < 1%.
- Monthly: scan for signals that never crossed their threshold (unused / miscalibrated).
- When adding a new runbook, add it to `RUNBOOK_CATALOG` in `_triage-prompt.js` at the same time as creating the .md file.
