-- NHI verification (IN-3589 Round 3, Noel Babu 2026-12-20).
--
-- Noel's position: a demographic $match against HNZ returns candidates for
-- a person to check against the patient, not a confirmed identity. Until a
-- human clinician eyeballs the HNZ-returned name, DOB, gender and primary
-- residential address against the patient and explicitly confirms, the NHI
-- is a candidate, not an attached identifier.
--
-- Shape:
--   patients.nhi                      — the VERIFIED NHI (what every
--                                       downstream outbound artefact uses).
--                                       Only written on clinician verify or
--                                       on patient self-entry at triage.
--   patients.nhi_candidate            — HNZ's best-match NHI from the
--                                       demographic lookup. Server-only
--                                       until a clinician verifies.
--   patients.nhi_candidate_data       — snapshot of HNZ-returned
--                                       { name, dob, gender, address } for
--                                       the 4-field compare card.
--   patients.nhi_candidate_fetched_at — when the candidate was pulled; the
--                                       UI shows it as "fetched Xh ago"
--                                       and the refresh button bumps it.
--   patients.nhi_verified_at          — gate for every downstream NHI-write
--                                       endpoint. NULL == unverified.
--   patients.nhi_verified_by          — provider who ticked the Verify box.
--   patients.nhi_verification_source  — 'manual' (clinician verified card)
--                                       OR 'patient_self_entry' (patient
--                                       typed the NHI themselves at triage,
--                                       grandfathered for existing records).
--   patients.nhi_verified_snapshot    — the 4 fields at the moment of
--                                       verification, so if HNZ later
--                                       changes the record we can show the
--                                       drift.
--   patients.gender_nhi               — HNZ-returned gender, separate from
--                                       patients.sex which is patient-
--                                       reported at triage. Noel item #2 +
--                                       #7: "gender vs sex must be kept
--                                       as separate fields".
--   patients.preferred_name           — Noel item #10: how the clinician
--                                       knows a patient has other names.
--                                       Nullable; defaults to showing the
--                                       legal name.

BEGIN;

ALTER TABLE patients
  ADD COLUMN IF NOT EXISTS nhi_candidate            text,
  ADD COLUMN IF NOT EXISTS nhi_candidate_data       jsonb,
  ADD COLUMN IF NOT EXISTS nhi_candidate_fetched_at timestamptz,
  ADD COLUMN IF NOT EXISTS nhi_verified_at          timestamptz,
  ADD COLUMN IF NOT EXISTS nhi_verified_by          uuid REFERENCES providers(id),
  ADD COLUMN IF NOT EXISTS nhi_verification_source  text,
  ADD COLUMN IF NOT EXISTS nhi_verified_snapshot    jsonb,
  ADD COLUMN IF NOT EXISTS gender_nhi               text,
  ADD COLUMN IF NOT EXISTS preferred_name           text;

-- Constrain the source enum. Drop first so re-runs don't collide.
ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_nhi_verification_source_check;
ALTER TABLE patients
  ADD CONSTRAINT patients_nhi_verification_source_check
  CHECK (nhi_verification_source IS NULL OR nhi_verification_source IN ('manual', 'patient_self_entry'));

-- Backfill: any patient with an NHI set BEFORE this migration ran was either
-- patient-self-entered at triage or admin-entered in the same spirit. We
-- grandfather them as 'patient_self_entry' so existing outbound artefacts
-- keep flowing. From this point forward the only ways to populate
-- patients.nhi are (a) patient types it themselves at triage, (b) clinician
-- verifies a candidate via the Verify NHI card.
UPDATE patients
   SET nhi_verified_at         = COALESCE(nhi_verified_at, updated_at, created_at, now()),
       nhi_verification_source = COALESCE(nhi_verification_source, 'patient_self_entry')
 WHERE nhi IS NOT NULL
   AND nhi_verified_at IS NULL;

CREATE INDEX IF NOT EXISTS patients_nhi_verified_at_idx ON patients (nhi_verified_at);
CREATE INDEX IF NOT EXISTS patients_nhi_candidate_idx ON patients (nhi_candidate) WHERE nhi_candidate IS NOT NULL;

-- Also widen consultations.patient_nhi_data to carry a 'gender' and
-- 'address' line in the HNZ snapshot so the chart can render the 4-field
-- compare without a second fetch. No DDL change — the column is jsonb —
-- but the shape change is documented here so a future reader knows.

COMMIT;
