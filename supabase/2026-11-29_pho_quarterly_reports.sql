-- GP PMS Phase 5 — PHO quarterly reporting snapshots.
--
-- Context: Every quarter, NZ PHOs require a data drop from contracted
-- practices (enrolment roll + concession mix + demographic breakdown +
-- recall campaign completion + LTC review completion). This feeds HNZ's
-- Health Target reporting and underwrites capitation.
--
-- The payload is computed on-the-fly by /api/pho-quarterly-reports
-- (preview action). "Generate + Save" freezes the aggregates into an
-- immutable JSONB snapshot so when the PHO disputes a number 3 weeks
-- later Tere can reproduce exactly what was submitted.
--
-- GUARDRAIL: snapshots store AGGREGATE COUNTS ONLY — no individual
-- patient NHIs / names / DOBs ever enter the payload. If per-enrollee
-- audit is needed, capitation_claim_lines already holds that trail.

BEGIN;

CREATE TABLE IF NOT EXISTS pho_quarterly_reports (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  pho_contract_id     UUID        NOT NULL REFERENCES pho_contracts(id) ON DELETE RESTRICT,

  -- Period — inclusive start, exclusive end (same convention as
  -- capitation_claims; aggregations use enrolment_date <= period_end
  -- or similar half-open semantics).
  period_start        DATE        NOT NULL,
  period_end          DATE        NOT NULL,
  period_label        TEXT,                        -- human-readable "FY28 Q1"

  payload             JSONB       NOT NULL,       -- full aggregate snapshot (no PHI)

  generated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  generated_by        UUID        REFERENCES providers(id) ON DELETE SET NULL,
  generated_by_name   TEXT,                        -- snapshot of provider name at generation time

  CONSTRAINT pho_quarterly_reports_period_valid
    CHECK (period_end > period_start)
);

CREATE INDEX IF NOT EXISTS idx_pho_quarterly_reports_contract
  ON pho_quarterly_reports(pho_contract_id, period_start DESC);

COMMENT ON TABLE pho_quarterly_reports IS
  'Immutable quarterly report snapshots for PHO submission. Payload stores aggregate counts only — no PHI. One row per (contract, period, generation event); regenerating leaves prior rows intact for audit.';
COMMENT ON COLUMN pho_quarterly_reports.payload IS
  'Full JSONB aggregate (enrolment_roll, recall_campaigns, ltc_reviews, demographics). Shape matches the /api/pho-quarterly-reports preview response. No individual patient identifiers may appear here.';

COMMIT;
