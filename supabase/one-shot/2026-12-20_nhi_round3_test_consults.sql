-- IN-3589 Round 3 (Noel Babu 2026-12-20) evidence capture.
--
-- Seeds 3 fresh sandbox consults for the HNZ test personas we already use
-- in the NHI compliance pack (Match-1 Noah Owen, Validate-1 Jamie Maraka,
-- Match-3 Compliance Thebook). Each consult has:
--   - patient_first_name / patient_last_name / patient_dob / patient_address
--     populated with the HNZ test persona values
--   - patient_nhi NULL (critical — we want the provider to see the
--     Verify NHI card, which only renders when no NHI is stamped)
--   - patient_id linked to a fresh patients row with nhi NULL AND
--     nhi_verified_at NULL (so the Verify card has something to compare
--     after the server-side $match populates the candidate)
--   - is_practice = TRUE (keeps the row sandbox-flagged so no outbound
--     fires, no billing, no provider notifications)
--   - status = 'in_progress' (lets a clinician open the chart directly)
--
-- Run once. Returns the three consult IDs so Patrick can paste them into
-- the Playwright script (or the script can look them up by name).
--
-- Safe to re-run — the script generates a new session_id each time so
-- there's no conflict. Prior runs' rows just stay around as sandbox
-- artefacts.

BEGIN;

DO $$
DECLARE
  p_noah_id      uuid := gen_random_uuid();
  p_jamie_id     uuid := gen_random_uuid();
  p_compliance_id uuid := gen_random_uuid();
  c_noah_id      uuid := gen_random_uuid();
  c_jamie_id     uuid := gen_random_uuid();
  c_compliance_id uuid := gen_random_uuid();
  nowts          timestamptz := now();
BEGIN

  -- Patients
  INSERT INTO patients (id, first_name, last_name, date_of_birth, phone, email, is_practice, created_at, updated_at)
  VALUES
    (p_noah_id,       'Noah',       'Owen',     '1949-10-30', '+6421234567', 'round3+noah@sandbox.tere.co.nz',       TRUE, nowts, nowts),
    (p_jamie_id,      'Jamie',      'Maraka',   '1977-08-25', '+6421234568', 'round3+jamie@sandbox.tere.co.nz',      TRUE, nowts, nowts),
    (p_compliance_id, 'Compliance', 'Thebook',  '2003-07-03', '+6421234569', 'round3+compliance@sandbox.tere.co.nz', TRUE, nowts, nowts);

  -- Consults (no patient_nhi → chart will trigger server-initiated
  -- $match on open and render the Verify card).
  INSERT INTO consultations (
    id, patient_id, is_practice, status,
    patient_first_name, patient_last_name, patient_dob, patient_address,
    patient_phone, patient_email, patient_sex,
    chief_complaint, session_id, created_at, updated_at
  ) VALUES
    (c_noah_id, p_noah_id, TRUE, 'in_progress',
      'Noah', 'Owen', '1949-10-30', '12 Test Street, Picton 7220',
      '+6421234567', 'round3+noah@sandbox.tere.co.nz', 'male',
      'IN-3589 Round 3 — provider verify flow capture (Noah Owen Match-1)',
      'round3-' || c_noah_id::text, nowts, nowts),
    (c_jamie_id, p_jamie_id, TRUE, 'in_progress',
      'Jamie', 'Maraka', '1977-08-25', '12 Test Street, Picton 7220',
      '+6421234568', 'round3+jamie@sandbox.tere.co.nz', 'female',
      'IN-3589 Round 3 — provider verify flow capture (Jamie Maraka Validate-1)',
      'round3-' || c_jamie_id::text, nowts, nowts),
    (c_compliance_id, p_compliance_id, TRUE, 'in_progress',
      'Compliance', 'Thebook', '2003-07-03', '12 Test Street, Picton 7220',
      '+6421234569', 'round3+compliance@sandbox.tere.co.nz', 'female',
      'IN-3589 Round 3 — provider verify flow capture (Compliance Thebook Match-3)',
      'round3-' || c_compliance_id::text, nowts, nowts);

  -- Print the three consult IDs so Patrick can hand them to the Playwright
  -- script. RAISE NOTICE prints to the Supabase SQL editor output pane.
  RAISE NOTICE 'IN-3589 Round 3 sandbox consults created:';
  RAISE NOTICE '  Noah Owen        /clinician/patient/%', c_noah_id;
  RAISE NOTICE '  Jamie Maraka     /clinician/patient/%', c_jamie_id;
  RAISE NOTICE '  Compliance Thebook /clinician/patient/%', c_compliance_id;

END $$;

COMMIT;
