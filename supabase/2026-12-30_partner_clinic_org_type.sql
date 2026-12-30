-- Partner-clinic employer type — rest-of-visit telehealth coverage.
-- Supports MOUs like First Health and Wellness where the clinic triages
-- + bills the patient in a single invoice, then invoices Tere's
-- physician coverage through the facility. Patient never sees a Tere
-- Windcave charge (Patrick 2026-12-30 FHW MOU: patients were getting
-- double-billed when a provider's fee picker overrode the create-time
-- $0 to a patient-facing $65 at sign-off).
--
-- Reuses the employer_paid + employer_id plumbing (same rail as
-- B2B employers and aged_care rest homes). Discriminated by
-- org_type='partner_clinic'; bill_mode='facility_monthly' is the
-- behavioural flag the server reads when deciding whether to clamp
-- payment_amount to 0 at close.
--
-- Idempotent — safe to re-run.

BEGIN;

-- 1. Allow 'partner_clinic' as an org_type. Drop + recreate the CHECK
-- because Postgres does not let us ALTER an existing CHECK in place.
ALTER TABLE employers
  DROP CONSTRAINT IF EXISTS employers_org_type_check;

ALTER TABLE employers
  ADD CONSTRAINT employers_org_type_check
  CHECK (org_type IN ('employer', 'aged_care', 'partner_clinic'));

-- 2. bill_mode column — decouples the "always facility-billed" behaviour
-- from the org_type discriminator so we can one day flip an existing
-- employer to facility-monthly billing without changing its type, and
-- so other org_types (eg aged_care overnight partial model) can opt
-- into the clamp if the deal structure changes.
ALTER TABLE employers
  ADD COLUMN IF NOT EXISTS bill_mode text NOT NULL DEFAULT 'patient_direct';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'employers_bill_mode_check'
  ) THEN
    ALTER TABLE employers
      ADD CONSTRAINT employers_bill_mode_check
      CHECK (bill_mode IN ('patient_direct', 'facility_monthly'));
  END IF;
END $$;

COMMENT ON COLUMN employers.org_type IS
  'Discriminator between B2B employer (flat rate), aged residential care (per-consult monthly invoice, day = patient-paid + overnight = facility), and partner_clinic (always facility-paid, monthly invoice).';
COMMENT ON COLUMN employers.bill_mode IS
  'patient_direct = patient settles at point of consult via Windcave (default). facility_monthly = patient is NEVER charged by Tere; facility is invoiced monthly in arrears at agreed rates.';

COMMIT;
