-- Household / family grouping for GP PMS.
--
-- Context: Medtech and Indici group patients into households by shared
-- address, phone, or guardianship. Enables:
--   * Siblings' recent-consult context at the chart
--   * Bulk recall campaigns ("the Smith family, all overdue flu jabs")
--   * Parent/guardian consent linkage on child records
--   * Shared risk-factor flagging (household TB contact, shared GP)
--   * Household billing views
--
-- Design decisions (flag inline, override at review):
--   1. `patients.household_id` is a denormalised lookup for hot-path reads
--      (chart view, queue card). The join truth remains in
--      household_members — if the two ever diverge, household_members wins.
--      Server writes update both in a single transaction.
--   2. Guardianship flagged at the membership level (is_guardian boolean)
--      not as a separate consent object. Full child-consent workflow is a
--      separate pass; this schema just carries the flag.
--   3. Relationship enum is closed via CHECK — matches Medtech's common
--      relation codes plus 'other' for anything we haven't anticipated.
--   4. Soft-delete not modelled; delete requires removing all members
--      first (handled in the endpoint, not here). Hard delete is fine
--      because the audit_logs row persists the event.
--
-- Idempotent — safe to re-run.

BEGIN;

CREATE TABLE IF NOT EXISTS households (
  id                           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                         TEXT NOT NULL,
  primary_address              TEXT,
  primary_phone                TEXT,
  primary_contact_patient_id   UUID REFERENCES patients(id) ON DELETE SET NULL,
  notes                        TEXT,
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS household_members (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id          UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  patient_id            UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  relationship          TEXT NOT NULL DEFAULT 'other',
  is_primary_contact    BOOLEAN NOT NULL DEFAULT FALSE,
  is_guardian           BOOLEAN NOT NULL DEFAULT FALSE,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT household_members_relationship_check
    CHECK (relationship IN (
      'self','spouse','partner','child','parent',
      'guardian','sibling','grandparent','grandchild','other'
    )),

  CONSTRAINT household_members_unique_patient_per_household
    UNIQUE (household_id, patient_id)
);

-- Denormalised reverse lookup on patients for hot-path reads (chart card).
-- NULL is the common state for pre-household patients; backfill is lazy.
ALTER TABLE patients
  ADD COLUMN IF NOT EXISTS household_id UUID REFERENCES households(id) ON DELETE SET NULL;

-- Hot-path indexes.
CREATE INDEX IF NOT EXISTS idx_household_members_household
  ON household_members(household_id);
CREATE INDEX IF NOT EXISTS idx_household_members_patient
  ON household_members(patient_id);
CREATE INDEX IF NOT EXISTS idx_patients_household_id
  ON patients(household_id) WHERE household_id IS NOT NULL;

-- Auto-touch updated_at on households (match the convention used by
-- 2026-11-28_patient_enrolments and other recent GP-PMS migrations).
CREATE OR REPLACE FUNCTION households_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS households_set_updated_at ON households;
CREATE TRIGGER households_set_updated_at
  BEFORE UPDATE ON households
  FOR EACH ROW EXECUTE FUNCTION households_set_updated_at();

COMMENT ON TABLE households IS
  'Family/household grouping for GP PMS. Links patients sharing address + guardianship for bulk recall, sibling context, and parent/guardian linkage. See 2026-12-12_households.sql.';
COMMENT ON TABLE household_members IS
  'Many-to-many join between households and patients, carrying relationship + guardian flag. Full child-consent flow is a separate pass; is_guardian is the hook.';
COMMENT ON COLUMN patients.household_id IS
  'Denormalised lookup to the patient''s household. Join-of-truth is household_members; server updates both in a single transaction.';

COMMIT;
