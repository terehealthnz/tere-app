-- Add fee_tier column to consultations.
--
-- Background: fee_tier was referenced in api/_create-consultation.js (line 225,
-- payload.fee_tier = 'resident' for aged_care facilities), api/_arc-monthly-
-- report.js (SELECT + pricing fallback), api/_cron-platform-invoices.js
-- (SELECT), and the task list (task #581 'employee' fee_tier for WorkIntake).
-- But the column itself was never added to the schema. Supabase silently
-- drops unknown columns on INSERT, so writes appeared to succeed; the read
-- path fails hard with "column consultations.fee_tier does not exist".
--
-- Caught 2027-01-02: ARC monthly report cron emailed a failure for the
-- Sandbox Rest Home (practice) facility. Would have failed for every real
-- ARC facility the same way once they hit month-end.
--
-- Known values produced by the code today:
--   'resident'   — aged_care facility consult (per-consult public rate billing)
--   'employee'   — WorkIntake employer-paid consult (task #581)
--   'pho_rural'  — enrolled PHO consult (per 2026-12-01 bucket-routing migration comment)
-- Future values left open (text, not enum) so new routing flows don't need
-- a schema migration each time. If the set ever needs tightening, add a
-- CHECK constraint then — premature for now.
--
-- All existing rows get NULL. The _arc-monthly-report.js resolveAmountCents()
-- function handles NULL fee_tier via its is_acc fallback, so legacy data
-- still prices correctly.
--
-- Index: partial on NOT NULL fee_tier. Most consults are NULL (pre-feature),
-- so indexing only the populated rows keeps the index small while still
-- letting filters like "WHERE fee_tier = 'resident'" be fast.
--
-- Idempotent — safe to re-run.

BEGIN;

ALTER TABLE consultations
  ADD COLUMN IF NOT EXISTS fee_tier TEXT;

CREATE INDEX IF NOT EXISTS idx_consultations_fee_tier
  ON consultations (fee_tier)
  WHERE fee_tier IS NOT NULL;

COMMENT ON COLUMN consultations.fee_tier IS
  'Pricing routing tier. Known values: resident (ARC aged_care), '
  'employee (WorkIntake employer-paid), pho_rural (enrolled PHO). '
  'NULL for legacy pre-2027 rows and for the default NZ public flow.';

COMMIT;
