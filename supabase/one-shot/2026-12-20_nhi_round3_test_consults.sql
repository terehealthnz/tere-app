-- IN-3589 Round 3 (Noel Babu 2026-12-20) evidence capture.
--
-- Seeds 3 fresh sandbox consults for the HNZ test personas used in the
-- NHI compliance pack (Match-1 Noah Owen, Validate-1 Jamie Maraka,
-- Match-3 Compliance Thebook). Each consult:
--   - patient_first_name / patient_last_name / patient_dob / patient_address
--     populated with the HNZ test persona values
--   - patient_nhi NULL (critical — the Verify NHI card only renders when
--     no NHI is stamped; the chart's own nhi-refresh then fires the
--     server-side demographic $match using patient_first_name + dob +
--     address and stashes a candidate for the clinician to verify)
--   - patient_id linked to a fresh patients row with nhi NULL AND
--     nhi_verified_at NULL
--   - is_practice = TRUE (sandbox-flagged — no outbound, no billing)
--   - status = 'waiting' + consultation_type = 'video' to match the shape
--     used by api/_admin-nhi-sandbox-seed.js (known-working insert)
--
-- Returns a 3-row result set with the consult IDs + env-var line, so the
-- IDs are visible in the Supabase SQL editor Results pane (DO-block
-- RAISE NOTICE output is swallowed by the editor UI).

WITH new_patients AS (
  INSERT INTO patients (id, first_name, last_name, date_of_birth, phone, email, is_practice, created_at, updated_at)
  VALUES
    (gen_random_uuid(), 'Noah',       'Owen',     '1949-10-30', '+6421234567', 'round3+noah@sandbox.tere.co.nz',       TRUE, now(), now()),
    (gen_random_uuid(), 'Jamie',      'Maraka',   '1977-08-25', '+6421234568', 'round3+jamie@sandbox.tere.co.nz',      TRUE, now(), now()),
    (gen_random_uuid(), 'Compliance', 'Thebook',  '2003-07-03', '+6421234569', 'round3+compliance@sandbox.tere.co.nz', TRUE, now(), now())
  RETURNING id, first_name, last_name, date_of_birth, phone, email
),
new_consults AS (
  INSERT INTO consultations (
    id, patient_id, is_practice, status, consultation_type, provider_id,
    patient_first_name, patient_last_name, patient_dob, patient_address,
    patient_phone, patient_email, patient_sex,
    chief_complaint, created_at, updated_at
  )
  SELECT
    gen_random_uuid(),
    p.id,
    TRUE,
    'waiting',
    'video',
    NULL,
    p.first_name,
    p.last_name,
    p.date_of_birth,
    '12 Test Street, Picton 7220',
    p.phone,
    p.email,
    CASE p.first_name WHEN 'Noah' THEN 'male' ELSE 'female' END,
    'IN-3589 Round 3 — provider verify flow capture (' || p.first_name || ' ' || p.last_name || ')',
    now(), now()
  FROM new_patients p
  RETURNING id AS consult_id, patient_id, patient_first_name
)
SELECT
  LOWER(
    CASE patient_first_name
      WHEN 'Noah' THEN 'noah'
      WHEN 'Jamie' THEN 'jamie'
      WHEN 'Compliance' THEN 'compliance'
    END
  ) AS key,
  patient_first_name AS persona,
  consult_id,
  '/clinician/patient/' || consult_id AS chart_url
FROM new_consults
ORDER BY CASE patient_first_name
  WHEN 'Noah' THEN 1
  WHEN 'Jamie' THEN 2
  WHEN 'Compliance' THEN 3
END;
