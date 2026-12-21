-- IN-3589 Round 3 (Noel Babu 2026-12-20) evidence capture.
--
-- Seeds 3 fresh sandbox consults for the HNZ test personas used in the
-- NHI compliance pack (Match-1 Noah Owen, Validate-1 Jamie Maraka,
-- Match-3 Compliance Thebook). Each consult:
--   - patient_first_name / patient_last_name / patient_dob / patient_address
--     populated with the HNZ test persona values
--   - patient_nhi NULL (critical — the Verify NHI card only renders when
--     no NHI is stamped, and the chart's own nhi-refresh then fires the
--     server-side demographic $match using patient_first_name + dob +
--     address and stashes a candidate for the clinician to verify)
--   - patient_id linked to a fresh patients row with nhi NULL AND
--     nhi_verified_at NULL
--   - is_practice = TRUE (sandbox-flagged — no outbound, no billing)
--   - status = 'waiting' + consultation_type = 'video' to match the shape
--     used by api/_admin-nhi-sandbox-seed.js (known-working insert)
--
-- Prints the three consult IDs at the end so Patrick can paste them into
-- the Playwright script.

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

  INSERT INTO patients (id, first_name, last_name, date_of_birth, phone, email, is_practice, created_at, updated_at)
  VALUES
    (p_noah_id,       'Noah',       'Owen',     '1949-10-30', '+6421234567', 'round3+noah@sandbox.tere.co.nz',       TRUE, nowts, nowts),
    (p_jamie_id,      'Jamie',      'Maraka',   '1977-08-25', '+6421234568', 'round3+jamie@sandbox.tere.co.nz',      TRUE, nowts, nowts),
    (p_compliance_id, 'Compliance', 'Thebook',  '2003-07-03', '+6421234569', 'round3+compliance@sandbox.tere.co.nz', TRUE, nowts, nowts);

  INSERT INTO consultations (
    id, patient_id, is_practice, status, consultation_type, provider_id,
    patient_first_name, patient_last_name, patient_dob, patient_address,
    patient_phone, patient_email, patient_sex,
    chief_complaint, created_at, updated_at
  ) VALUES
    (c_noah_id, p_noah_id, TRUE, 'waiting', 'video', NULL,
      'Noah', 'Owen', '1949-10-30', '12 Test Street, Picton 7220',
      '+6421234567', 'round3+noah@sandbox.tere.co.nz', 'male',
      'IN-3589 Round 3 — provider verify flow capture (Noah Owen Match-1)',
      nowts, nowts),
    (c_jamie_id, p_jamie_id, TRUE, 'waiting', 'video', NULL,
      'Jamie', 'Maraka', '1977-08-25', '12 Test Street, Picton 7220',
      '+6421234568', 'round3+jamie@sandbox.tere.co.nz', 'female',
      'IN-3589 Round 3 — provider verify flow capture (Jamie Maraka Validate-1)',
      nowts, nowts),
    (c_compliance_id, p_compliance_id, TRUE, 'waiting', 'video', NULL,
      'Compliance', 'Thebook', '2003-07-03', '12 Test Street, Picton 7220',
      '+6421234569', 'round3+compliance@sandbox.tere.co.nz', 'female',
      'IN-3589 Round 3 — provider verify flow capture (Compliance Thebook Match-3)',
      nowts, nowts);

  RAISE NOTICE '';
  RAISE NOTICE 'IN-3589 Round 3 sandbox consults created:';
  RAISE NOTICE '  noah=%',       c_noah_id;
  RAISE NOTICE '  jamie=%',      c_jamie_id;
  RAISE NOTICE '  compliance=%', c_compliance_id;
  RAISE NOTICE '';
  RAISE NOTICE 'Paste into capture script env:';
  RAISE NOTICE '  ROUND3_CONSULT_IDS="noah=%,jamie=%,compliance=%"',
    c_noah_id, c_jamie_id, c_compliance_id;

END $$;

COMMIT;
