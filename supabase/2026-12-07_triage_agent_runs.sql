-- 2026-12-07 — Triage agent runs log.
--
-- Every invocation of /api/cron-triage-agent writes a row here with the
-- signals it saw, the runbook it matched, the LLM's triage report, and
-- whether (in a future tier) it notified anyone. Shadow-mode first:
-- during the initial weeks the bot writes rows here and nothing else, so
-- Patrick can diff "what the bot said" vs "what actually happened" before
-- any notifications go live.
--
-- Keep the row payload lean. PHI minimum: the bot sees aggregated metrics
-- and anonymised symptom fingerprints, not patient names / NHIs.

BEGIN;

CREATE TABLE IF NOT EXISTS triage_agent_runs (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  ran_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Execution mode at the time of the run. 'shadow' writes a row only.
  -- 'live' additionally posts to the configured channel (Slack webhook,
  -- SES email, or SNS SMS depending on severity). 'off' means the bot
  -- was disabled and this row was written by a manual test invocation.
  mode              TEXT        NOT NULL CHECK (mode IN ('shadow', 'live', 'off')),

  -- Summary of what the bot saw. Each key is a signal source
  -- (eg. 'nhi_5xx_rate_30m', 'oncall_sweep_last_run_age_s'), value is
  -- the numeric or string snapshot. Compact so the admin UI can render
  -- it as a flat table without recursion.
  signals           JSONB       NOT NULL DEFAULT '{}'::JSONB,

  -- Did any signal exceed its threshold?
  anomaly_detected  BOOLEAN     NOT NULL DEFAULT false,

  -- When anomaly_detected = true, which runbook (if any) matched.
  -- Matches the filename under docs/runbooks/, without the .md.
  -- NULL means no runbook matched; a human should write one.
  runbook_match     TEXT        NULL,

  -- Bot's confidence in the match (0 to 1). < 0.6 → always escalate.
  confidence        NUMERIC(3,2) NULL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),

  -- The LLM-generated structured triage report. Shape:
  --   {
  --     "suggested_cause": "...",
  --     "read_only_checks_run": [{"name":"...","result":"..."}],
  --     "recommendation": "notify|wait|escalate",
  --     "next_action_text": "human-readable summary",
  --     "runbook_section": "## 1. pg_cron job disabled or paused"
  --   }
  report            JSONB       NULL,

  -- Would the bot have paged a human (tier 2+ gating)? We log this even in
  -- shadow mode so we can calibrate: is the bot's would-have-paged rate
  -- close to the actual-did-page rate?
  would_notify      BOOLEAN     NOT NULL DEFAULT false,

  -- When mode='live' and would_notify=true, where did we send it.
  notified_channel  TEXT        NULL,  -- 'slack' | 'sms' | 'email' | null
  notified_at       TIMESTAMPTZ NULL,

  -- Bedrock cost estimate for this run. Tracked so we can see if the bot
  -- is burning money on unproductive calls.
  tokens_in         INTEGER     NULL,
  tokens_out        INTEGER     NULL,
  bedrock_model     TEXT        NULL,

  -- Duration from invocation to decision. Alerts on runs > 20s so we
  -- know Bedrock is slow and the cron is piling up.
  duration_ms       INTEGER     NULL,

  -- Free-text error from the cron handler itself (not from the LLM).
  error             TEXT        NULL
);

-- Index for the admin UI timeline view + for "what fired overnight".
CREATE INDEX IF NOT EXISTS idx_triage_agent_runs_ran_at
  ON triage_agent_runs (ran_at DESC);

-- Index for filtering to just the anomalies (most runs are quiet).
CREATE INDEX IF NOT EXISTS idx_triage_agent_runs_anomaly
  ON triage_agent_runs (ran_at DESC)
  WHERE anomaly_detected = true;

-- Index for runbook-specific queries ("how often did payment runbook fire this month").
CREATE INDEX IF NOT EXISTS idx_triage_agent_runs_runbook
  ON triage_agent_runs (runbook_match, ran_at DESC)
  WHERE runbook_match IS NOT NULL;

-- RLS: admin-only read. No INSERT from anywhere except the cron handler
-- (which uses the service role key and bypasses RLS).
ALTER TABLE triage_agent_runs ENABLE ROW LEVEL SECURITY;

CREATE POLICY triage_agent_runs_admin_select ON triage_agent_runs
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = (current_setting('request.jwt.claims', true)::JSONB->>'sub')::UUID
        AND providers.is_admin = true
    )
  );

COMMIT;

-- Verify after commit:
--   SELECT COUNT(*) FROM triage_agent_runs;  -- 0, no runs yet
--   \d triage_agent_runs                      -- schema sanity check
--
-- First manual test:
--   curl -sS "https://terehealth.co.nz/api/cron-triage-agent?secret=$CRON_SECRET" | jq
--   SELECT ran_at, mode, anomaly_detected, runbook_match FROM triage_agent_runs ORDER BY ran_at DESC LIMIT 5;
