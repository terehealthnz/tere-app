-- Foundational schema for GP-PMS enrolment layer.
--
-- Context: Tere is evolving from acute telehealth into a full GP practice
-- management system. NZ GP PMS hinges on capitation, and capitation hinges
-- on knowing who is enrolled where, under what concession, with which
-- nominated GP, under which PHO contract. This table is the join key for:
--   - Capitation claiming (quarterly PHO submissions)
--   - Recall campaigns (filter patients by enrolment + concession)
--   - Repeat Rx workflow (only enrolled patients can request without re-consult)
--   - PHO quarterly Health Target reporting (numerator/denominator)
--   - GP2GP transfer (receive on enrol, send on transfer-out)
--
-- Four audit sub-agents (patient portal, provider UI, data model, admin UI)
-- independently converged on this table as the highest-leverage single
-- migration for the GP-PMS transition.
--
-- Design decisions (flag inline so Patrick can override at review time):
--   1. `pho_contract_id` is nullable — accommodates private-pay enrolees
--      (no PHO), which Tere may take on for international / self-funded
--      patients. If every enrolee MUST be on a PHO, change to NOT NULL.
--   2. `nominated_provider_id` is nullable — lets admin enrol a patient
--      before assigning them to a specific Tere clinician. Review date
--      prompt reminds admin to assign within N weeks.
--   3. Unique active enrolment per patient — enforced via partial unique
--      index. A patient can only have one "active" row at a time (one GP
--      at a time). Historical rows preserved (transferred_out / inactive).
--   4. Concession enum covers the 8 standard NZ codes. If you need
--      additional codes (e.g. HMA, PBS, specific-PHO subsidies), add to
--      the CHECK constraint.

BEGIN;

CREATE TABLE IF NOT EXISTS patient_enrolments (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id                  UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  pho_contract_id             UUID REFERENCES pho_contracts(id) ON DELETE SET NULL,
  nominated_provider_id       UUID REFERENCES providers(id) ON DELETE SET NULL,

  enrolment_date              DATE NOT NULL DEFAULT CURRENT_DATE,
  enrolment_status            TEXT NOT NULL DEFAULT 'active',

  concession_type             TEXT,
  last_cert_date              DATE,
  next_review_date            DATE,

  transferred_from_practice   TEXT,
  transferred_to_practice     TEXT,

  notes                       TEXT,

  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by                  UUID REFERENCES providers(id),
  updated_by                  UUID REFERENCES providers(id),

  CONSTRAINT patient_enrolments_status_check
    CHECK (enrolment_status IN ('active','pending','transferred_out','deceased','inactive')),

  CONSTRAINT patient_enrolments_concession_check
    CHECK (concession_type IS NULL OR concession_type IN (
      'none','csc','huhc','csc_huhc',
      'under_14_free','under_6_free','youth_18_free','quintile5_vlca'
    ))
);

-- One active enrolment per patient (one nominated-GP at a time). Historical
-- rows (transferred_out, inactive, deceased) are preserved and don't collide.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_enrolment_per_patient
  ON patient_enrolments(patient_id)
  WHERE enrolment_status = 'active';

-- Hot-path indexes for the admin list filters.
CREATE INDEX IF NOT EXISTS idx_patient_enrolments_patient
  ON patient_enrolments(patient_id);
CREATE INDEX IF NOT EXISTS idx_patient_enrolments_pho_active
  ON patient_enrolments(pho_contract_id) WHERE enrolment_status = 'active';
CREATE INDEX IF NOT EXISTS idx_patient_enrolments_provider_active
  ON patient_enrolments(nominated_provider_id) WHERE enrolment_status = 'active';
CREATE INDEX IF NOT EXISTS idx_patient_enrolments_next_review
  ON patient_enrolments(next_review_date)
  WHERE enrolment_status = 'active' AND next_review_date IS NOT NULL;

-- updated_at auto-stamp on PATCH.
CREATE OR REPLACE FUNCTION patient_enrolments_touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS patient_enrolments_updated_at_tr ON patient_enrolments;
CREATE TRIGGER patient_enrolments_updated_at_tr
  BEFORE UPDATE ON patient_enrolments
  FOR EACH ROW EXECUTE FUNCTION patient_enrolments_touch_updated_at();

COMMENT ON TABLE patient_enrolments IS
  'GP-PMS enrolment relationship. One active row per patient; historical rows preserved. Join key for capitation claims, recall campaigns, repeat Rx workflow, PHO quarterly reporting, GP2GP transfer.';
COMMENT ON COLUMN patient_enrolments.pho_contract_id IS
  'PHO contract covering this enrolment. NULL = private-pay enrolee (self-funded, no PHO capitation).';
COMMENT ON COLUMN patient_enrolments.nominated_provider_id IS
  'Patient has nominated this Tere clinician as their GP. NULL = enrolled with Tere as practice but not yet assigned to a specific clinician.';
COMMENT ON COLUMN patient_enrolments.concession_type IS
  'NZ GP billing concession. csc = Community Services Card. huhc = High User Health Card. csc_huhc = both. under_14_free / under_6_free = age-based free consults. youth_18_free = HNZ youth scheme. quintile5_vlca = Very Low Cost Access scheme.';
COMMENT ON COLUMN patient_enrolments.last_cert_date IS
  'Date of last annual roll certification to the PHO. Capitation requires quarterly rolls and annual re-certification.';

COMMIT;
