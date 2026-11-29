-- GP PMS Phase 5 — Capitation claim ledger + PHO quarterly reporting.
--
-- Context: Phase 1 shipped patient_enrolments (f7eb8c7). The GP-PMS
-- revenue model has two sides:
--   (a) per-consult fees already handled via pho_contracts.per_consult_fee
--       and the scheduled_gp flow (/book → /api/gp-book).
--   (b) capitation — quarterly flat payment per enrolled patient regardless
--       of consult count. Payment depends on the enrolment roll + concession
--       mix at period end + evidence of recall completion.
--
-- This migration adds:
--   • pho_contracts.capitation_rate_per_quarter — NUMERIC, nullable
--     (some PHOs are per-consult only, no capitation). Rate is per enrollee
--     regardless of concession today; the base rate × a multiplier by
--     concession is a future refinement.
--   • capitation_claims — one row per (pho_contract, period) quarterly claim
--   • capitation_claim_lines — per-enrollee snapshot behind each claim so
--     we have the full audit trail if the PHO disputes a count.

BEGIN;

-- ── Extend patient_enrolments with end_date ───────────────────────────────
-- Phase 1 shipped patient_enrolments without an explicit end_date, counting
-- on `enrolment_status != 'active'` to signal departure. For capitation
-- line auditing + PHO quarterly reporting we need a precise leave DATE,
-- not just a status flip timestamp. Backfill from updated_at where status
-- is terminal; future terminal transitions set end_date explicitly in the
-- admin-enrolment endpoint.
ALTER TABLE patient_enrolments
  ADD COLUMN IF NOT EXISTS end_date DATE;

UPDATE patient_enrolments
  SET end_date = updated_at::date
  WHERE enrolment_status IN ('transferred_out','deceased','inactive')
    AND end_date IS NULL;

CREATE INDEX IF NOT EXISTS idx_patient_enrolments_end_date
  ON patient_enrolments(end_date) WHERE end_date IS NOT NULL;

COMMENT ON COLUMN patient_enrolments.end_date IS
  'Explicit date the enrolment ended (patient transferred out / deceased / became inactive). NULL while enrolment_status=''active''. Used for capitation pro-rata + PHO reporting "left during period" aggregations.';


-- ── Extend pho_contracts ──────────────────────────────────────────────────
ALTER TABLE pho_contracts
  ADD COLUMN IF NOT EXISTS capitation_rate_per_quarter NUMERIC(10,2),
  ADD COLUMN IF NOT EXISTS capitation_enabled BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN pho_contracts.capitation_rate_per_quarter IS
  'Quarterly capitation rate per enrolled patient (NZD, GST-exclusive). NULL if PHO is per-consult only. See capitation_claims for the generated quarterly payments.';
COMMENT ON COLUMN pho_contracts.capitation_enabled IS
  'Master switch for capitation generation. Off = no claims generated even if rate is set. Lets us stage a contract before going live with the PHO.';


-- ── Capitation claims — one row per (contract, period) ────────────────────
CREATE TABLE IF NOT EXISTS capitation_claims (
  id                    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  pho_contract_id       UUID        NOT NULL REFERENCES pho_contracts(id) ON DELETE RESTRICT,

  -- Period — inclusive start, exclusive end. We use a date range for a
  -- clean "enrolled at some point during this quarter" semantics via
  -- daterange + && (overlap) when computing lines.
  period_start          DATE        NOT NULL,
  period_end            DATE        NOT NULL,    -- exclusive end (first day of next quarter)
  period_label          TEXT,                    -- human-readable "Q1 2027" etc

  -- Snapshot
  enrolled_count        INTEGER     NOT NULL DEFAULT 0,
  rate_per_quarter      NUMERIC(10,2) NOT NULL,   -- snapshotted from pho_contracts at claim creation
  computed_amount       NUMERIC(10,2) NOT NULL DEFAULT 0,  -- enrolled_count * rate (minus pro-rata adjustments)

  -- Lifecycle
  status                TEXT        NOT NULL DEFAULT 'draft'
                                    CHECK (status IN ('draft','approved','invoiced','paid','cancelled')),
  generated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by           UUID        REFERENCES providers(id) ON DELETE SET NULL,
  approved_at           TIMESTAMPTZ,
  invoiced_at           TIMESTAMPTZ,
  invoice_pdf_url       TEXT,
  invoice_number        TEXT,                    -- Tere's invoice number (e.g. "TERE-CAP-2027Q1")
  paid_at               TIMESTAMPTZ,
  paid_amount           NUMERIC(10,2),           -- actual received may differ from computed if PHO adjusts

  -- Audit
  created_by            UUID        REFERENCES providers(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- One claim per contract per period. A contract regenerating a claim
  -- for the same period must cancel the prior first (status='cancelled').
  CONSTRAINT capitation_claims_period_valid CHECK (period_end > period_start)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_capitation_claims_unique_active_period
  ON capitation_claims(pho_contract_id, period_start, period_end)
  WHERE status <> 'cancelled';

CREATE INDEX IF NOT EXISTS idx_capitation_claims_contract
  ON capitation_claims(pho_contract_id, period_start DESC);
CREATE INDEX IF NOT EXISTS idx_capitation_claims_status
  ON capitation_claims(status) WHERE status IN ('draft','approved','invoiced');


-- ── Per-enrollee snapshot lines ──────────────────────────────────────────
-- One row per patient included in the claim count. Preserves the
-- audit trail even if the live patient_enrolments row changes post-claim
-- (transfer-out, correction, etc).
CREATE TABLE IF NOT EXISTS capitation_claim_lines (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id             UUID        NOT NULL REFERENCES capitation_claims(id) ON DELETE CASCADE,
  patient_id           UUID        NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,

  -- Snapshot at generation time — not FK-followed later
  patient_nhi          TEXT,
  concession_type      TEXT,
  enrolment_start_date DATE,                     -- when this enrolment began
  enrolment_end_date   DATE,                     -- NULL if still active at period end
  days_in_period       INTEGER     NOT NULL,     -- for pro-rata if partial enrolment
  pro_rata_fraction    NUMERIC(6,4) NOT NULL DEFAULT 1,  -- days_in_period / days_in_quarter
  line_amount          NUMERIC(10,2) NOT NULL,

  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_capitation_claim_lines_claim
  ON capitation_claim_lines(claim_id);
CREATE INDEX IF NOT EXISTS idx_capitation_claim_lines_patient
  ON capitation_claim_lines(patient_id);


-- ── updated_at trigger (reuse existing helper if available) ───────────────
CREATE OR REPLACE FUNCTION capitation_claims_touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS capitation_claims_updated_at_tr ON capitation_claims;
CREATE TRIGGER capitation_claims_updated_at_tr
  BEFORE UPDATE ON capitation_claims
  FOR EACH ROW EXECUTE FUNCTION capitation_claims_touch_updated_at();


COMMENT ON TABLE capitation_claims IS
  'Quarterly PHO capitation claim. One row per (contract, period). Status flow: draft → approved → invoiced → paid. Cancellation leaves the row for audit; a replacement draft can then be created.';
COMMENT ON TABLE capitation_claim_lines IS
  'Per-enrollee snapshot behind each capitation_claim. Preserves audit trail of which patients were counted and their concession/pro-rata status, even if the live patient_enrolments row later changes.';


COMMIT;
