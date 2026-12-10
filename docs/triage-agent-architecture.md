# Tere Health — Triage Agent Architecture

**Version:** 1.0
**Date:** 2026-12-07
**Status:** Scaffolded, not yet deployed. Shadow mode by default when enabled.
**Audience:** Founder (to review before enabling), first tech hire (to operate).

---

## Why

Tere has a bus factor of one on operational response. The 2026-11-02 Alexandra Rankin incident (5.5 hours before anyone noticed an unpaged consult) is the canonical example: the thing that broke was detectable from DB signals within 2 minutes, but no one was actively looking. The triage agent's job is to be that always-on pair of eyes without the cost of a 24/7 human.

The agent is explicitly NOT an SRE or an auto-fixer. It is a read-only observer that matches patterns against a human-written runbook catalog and composes a short structured report. Any actual fix is applied by a human.

## Three tiers (we are at tier 1)

- **Tier 1 (this build):** Read-only diagnostic. Watches signals, matches to runbooks, writes a row to `triage_agent_runs`. In shadow mode (default) does nothing else. In live mode posts to Slack / email.
- **Tier 2 (future):** Draft-mode fixer. Can propose a fix (SQL UPDATE, flag toggle) as a Slack message with an approve button. Nothing executes without a human click.
- **Tier 3 (never for PHI):** Autonomous fixer. Executes pre-approved safe fixes. Explicitly out of scope for anything touching patient data, money, or patient-facing comms.

## Components

```
┌────────────────────────┐
│  Vercel cron           │   every 3 minutes
│  /api/cron-triage-agent│
└───────────┬────────────┘
            │
            ▼
┌────────────────────────┐
│ _cron-triage-agent.js  │   back-pressure check, mode gate
└───────────┬────────────┘
            │
            ▼
┌────────────────────────┐    collectSignals()
│ _triage-signals.js     │  ──────────────────▶  Supabase (read-only SELECTs)
└───────────┬────────────┘
            │
            ▼
       hasAnomaly()?       ──── no ──▶  write run row (anomaly_detected=false) → return
            │
          yes
            ▼
┌────────────────────────┐
│ _triage-prompt.js      │   builds system+user prompt, loads matched runbook.md
└───────────┬────────────┘
            │
            ▼
┌────────────────────────┐
│  _ai.js (Bedrock BAA)  │   Claude Sonnet, max 1200 tokens out, 25s timeout
└───────────┬────────────┘
            │
            ▼
       parseTriageReply()
            │
            ▼
┌────────────────────────┐    mode = shadow → write row + stop
│  write triage_agent_run│    mode = live → write row + post to Slack / email
└────────────────────────┘
```

## Hard guardrails

1. The agent cannot write to any table except `triage_agent_runs` and (via `recordRun`) nothing else. The handler literally does not import any write helpers for other tables.
2. The agent cannot send email or SMS to patients or providers directly. The only notification channels are the ops Slack webhook and a founder-pager email. Both are opt-in via env vars.
3. The agent cannot deploy code, change feature flags, or modify env vars.
4. On Bedrock error, timeout, or unparseable output: logs error, returns 200, no notification. An LLM that failed to think clearly is not a basis for paging a human.
5. PHI minimum: signals are counts, rates, and status strings. Patient names, NHIs, and clinical content never enter the agent's prompt.

## Signals monitored (initial set)

| Signal | Threshold | Runbook |
|---|---|---|
| `oncall_sweep_last_run_age_s` | > 300 | oncall-sms-not-firing |
| `oncall_sweep_last_run_status` | != 'succeeded' | oncall-sms-not-firing |
| `oncall_unpaged_consult_count` | > 0 | oncall-sms-not-firing |
| `payment_draft_stuck_count` | > 2 | payment-not-completing |
| `nhi_5xx_rate_30m` | > 0.10 | hnz-fhir-api-errors |
| `vitals_empty_rate_1h` | > 0.30 | vitals-save-failing |
| `scribe_empty_rate_1h` | > 0.30 | ai-scribe-not-working |
| `auth_failed_burst_5m` | > 20 | provider-cant-login |

Add new signals by extending both `_triage-signals.js` (query + return value) and `_triage-prompt.js RUNBOOK_CATALOG` (watched signal list). Thresholds also live in `_cron-triage-agent.js hasAnomaly()`.

## Enablement sequence

1. **Run the migration.** `supabase/2026-12-07_triage_agent_runs.sql` in prod.
2. **Deploy.** Normal PR → merge → Vercel.
3. **Add cron entry to `vercel.json`:** `{ "path": "/api/cron-triage-agent", "schedule": "*/3 * * * *" }`.
4. **Add handler route.** Register `cron-triage-agent` in `api/handler.js` ROUTES map so Vercel's rewrite can reach it.
5. **Shadow mode runs for 30 days.** No `TRIAGE_AGENT_LIVE` env var, no `TRIAGE_SLACK_WEBHOOK_URL`. Agent just writes rows.
6. **Review the shadow log weekly.** Compare what the agent would have said with what actually happened in incidents. Tune thresholds.
7. **Go live when the false-positive rate is below 1 per week.** Set `TRIAGE_AGENT_LIVE=true` and `TRIAGE_SLACK_WEBHOOK_URL=<url>` in Vercel. First week, keep Patrick on the Slack channel.

## Observability

- Every run writes to `triage_agent_runs` whether or not it fires. Query:
  ```sql
  -- Last 100 runs, what the agent saw
  SELECT ran_at, mode, anomaly_detected, runbook_match, confidence,
         report->>'recommendation' AS rec, would_notify
  FROM triage_agent_runs
  ORDER BY ran_at DESC
  LIMIT 100;

  -- How often each runbook has matched this week
  SELECT runbook_match, COUNT(*)
  FROM triage_agent_runs
  WHERE ran_at > NOW() - INTERVAL '7 days'
    AND runbook_match IS NOT NULL
  GROUP BY runbook_match
  ORDER BY 2 DESC;

  -- Bot cost (once we add token counts)
  SELECT DATE(ran_at), SUM(tokens_in + tokens_out) AS total_tokens
  FROM triage_agent_runs
  WHERE ran_at > NOW() - INTERVAL '30 days'
  GROUP BY 1 ORDER BY 1 DESC;
  ```

## Rollback

If the agent misbehaves in live mode:

- **Instant mute:** unset `TRIAGE_AGENT_LIVE` in Vercel. Agent reverts to shadow immediately on next cron tick.
- **Full stop:** remove the cron entry from `vercel.json` and redeploy.
- **Audit trail stays:** `triage_agent_runs` rows are retained; `incident-response-plan.md` applies to any live-mode notification that caused clinical confusion.

## Cost estimate

At 3-minute cadence, ~480 runs per day. In steady state ~95% are anomaly-free and return before invoking Bedrock. The other ~5% (~25/day) invoke Claude Sonnet with roughly 2000 tokens in, 800 tokens out.

- Input: 25 × 2000 = 50k tokens/day
- Output: 25 × 800 = 20k tokens/day
- Sonnet 4.5 via Bedrock APAC: ~$3/M input, ~$15/M output
- Daily: ~$0.15 input + ~$0.30 output = **~$0.45/day → ~$14/month**

Well under $50/month even at 10× the anomaly rate.

## Related documents

- `docs/runbooks/README.md` — the runbook catalog the agent reasons against.
- `docs/runbooks/_triage-agent.md` — runbook for the agent itself (when it fails).
- `docs/incident-response-plan.md` — procedural what/when for human response.
- `docs/rollback-runbook.md` — how to undo a deploy if the agent itself is broken.
- `supabase/2026-12-07_triage_agent_runs.sql` — table migration.
