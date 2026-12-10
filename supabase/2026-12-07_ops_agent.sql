-- 2026-12-07 — Clinical-ops AI agent tier 1 (classify + draft).
--
-- Two tables:
--   ops_agent_drafts  — per-message classification + draft reply awaiting human approval.
--   ops_agent_runs    — per-cron-tick execution log, similar to triage_agent_runs.
--
-- Scope reminder: tier 1 is DRAFT MODE ONLY. Nothing in these tables grants
-- the agent write access to anything else. Admin UI shows drafts, human
-- hits approve, draft text is copied to clipboard or sent via the existing
-- Messages reply path. No autonomous send.
--
-- Future tier 2/3 will extend ops_agent_drafts with an executed_at + tool_used
-- column and ops_agent_runs with autonomous-action counters.

BEGIN;

CREATE TABLE IF NOT EXISTS ops_agent_drafts (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Source ticket. Currently only patient_support_requests.id; later we can
  -- extend to admin_messages, inbound SES, etc. by adding a source_type col.
  source_ticket_id    UUID        NOT NULL,
  source_type         TEXT        NOT NULL DEFAULT 'patient_support'
                        CHECK (source_type IN ('patient_support', 'admin_message', 'inbound_email')),

  -- The SOP the classifier matched. NULL means no match → human-only.
  -- Values mirror the IDs in docs/clinical-ops-sop.md (SOP-01 through SOP-11,
  -- plus 'HUMAN-ONLY' for anything that does not fit).
  sop_match           TEXT        NULL,
  confidence          NUMERIC(3,2) NULL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),

  -- The draft reply the LLM produced. Empty string if HUMAN-ONLY.
  draft_subject       TEXT        NULL,
  draft_body          TEXT        NOT NULL DEFAULT '',

  -- Supporting metadata: which audit_logs rows / consult IDs the agent read,
  -- so the reviewer can click through to the context.
  context_snapshot    JSONB       NOT NULL DEFAULT '{}'::JSONB,

  -- Review state machine:
  --   pending   — waiting for admin
  --   approved  — admin approved + sent (or copied to clipboard)
  --   edited    — admin edited then approved
  --   rejected  — admin rejected (either wrong SOP or wrong draft)
  --   stale     — ticket already handled by a human, draft irrelevant
  status              TEXT        NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'approved', 'edited', 'rejected', 'stale')),

  -- Who closed it out + when + optional note.
  reviewed_by         UUID        NULL REFERENCES providers(id),
  reviewed_at         TIMESTAMPTZ NULL,
  reviewer_note       TEXT        NULL,

  -- If the admin edited the draft before approving, keep the final version.
  final_subject       TEXT        NULL,
  final_body          TEXT        NULL,

  -- Bedrock accounting.
  bedrock_model       TEXT        NULL,
  tokens_in           INTEGER     NULL,
  tokens_out          INTEGER     NULL,

  -- Hard guard: one draft per source ticket. Rerun clears the prior pending
  -- row (admin UI) before inserting.
  UNIQUE (source_ticket_id, source_type)
);

CREATE INDEX IF NOT EXISTS idx_ops_agent_drafts_pending
  ON ops_agent_drafts (created_at DESC)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_ops_agent_drafts_sop
  ON ops_agent_drafts (sop_match, created_at DESC)
  WHERE sop_match IS NOT NULL;

-- Per-tick execution log. Lets us see how often the cron fires, how many
-- new tickets it processed, Bedrock failures, timing. Shape parallels
-- triage_agent_runs for consistency.
CREATE TABLE IF NOT EXISTS ops_agent_runs (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  ran_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  mode                TEXT        NOT NULL CHECK (mode IN ('shadow', 'draft', 'live', 'off')),

  tickets_scanned     INTEGER     NOT NULL DEFAULT 0,
  drafts_created      INTEGER     NOT NULL DEFAULT 0,
  classified_as       JSONB       NOT NULL DEFAULT '{}'::JSONB,  -- { "SOP-02": 3, "HUMAN-ONLY": 1 }

  duration_ms         INTEGER     NULL,
  error               TEXT        NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_agent_runs_ran_at
  ON ops_agent_runs (ran_at DESC);

-- RLS: admin-only read on both tables. Writes happen via service role from
-- the cron handler (bypasses RLS).
ALTER TABLE ops_agent_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ops_agent_runs   ENABLE ROW LEVEL SECURITY;

CREATE POLICY ops_agent_drafts_admin_select ON ops_agent_drafts
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = (current_setting('request.jwt.claims', true)::JSONB->>'sub')::UUID
        AND providers.is_admin = true
    )
  );

CREATE POLICY ops_agent_runs_admin_select ON ops_agent_runs
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM providers
      WHERE providers.id = (current_setting('request.jwt.claims', true)::JSONB->>'sub')::UUID
        AND providers.is_admin = true
    )
  );

COMMIT;

-- Verify:
--   SELECT COUNT(*) FROM ops_agent_drafts;   -- 0
--   SELECT COUNT(*) FROM ops_agent_runs;     -- 0
--   \d ops_agent_drafts
