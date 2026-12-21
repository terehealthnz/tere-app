-- IN-3589 Round 3 (Noel Babu 2026-12-20) evidence capture — 4 personas.
--
-- Idempotent: re-use existing patient rows if they exist; always reset
-- the NHI state so the chart renders the Verify card (or the no-match
-- state, depending on persona).
--
-- Personas chosen to span the HNZ test matrix (only those that can be
-- represented in the DB — patients.date_of_birth is NOT NULL, so the
-- Match-2 "no DOB" HNZ 422 scenario can't be set up chart-side):
--   Noah Owen       — Match-1   (unique certain demographic match)
--   Compliance Thebook — Match-3 (9-result bundle, disambiguates by addr)
--   Jamie Maraka    — Validate-1 (certain demographic match)
--   Jaime Jones     — Validate-3 (no certain match) — no candidate state
--
-- Match-Err-1, Match-Err-2 and Match-2 block before any provider chart
-- state exists — covered in triage-side evidence instead.
--
-- Returns a 4-row result set with consult IDs.

WITH personas (first_name, last_name, dob, phone, email, sex) AS (
  VALUES
    ('Noah'::text,       'Owen'::text,      '1949-10-30'::date, '+6421234567'::text, 'round3+noah@sandbox.tere.co.nz'::text,       'male'::text),
    ('Compliance',       'Thebook',         '2003-07-03'::date, '+6421234569',       'round3+compliance@sandbox.tere.co.nz',       'female'),
    ('Jamie',            'Maraka',          '1977-08-25'::date, '+6421234568',       'round3+jamie@sandbox.tere.co.nz',            'female'),
    ('Jaime',            'Jones',           '1979-06-10'::date, '+6421234572',       'round3+jaime@sandbox.tere.co.nz',            'male')
),
inserted AS (
  INSERT INTO patients (id, first_name, last_name, date_of_birth, phone, email, is_practice, created_at, updated_at)
  SELECT gen_random_uuid(), p.first_name, p.last_name, p.dob, p.phone, p.email, TRUE, now(), now()
  FROM personas p
  WHERE NOT EXISTS (
    SELECT 1 FROM patients q
    WHERE lower(q.first_name) = lower(p.first_name)
      AND lower(q.last_name)  = lower(p.last_name)
      AND q.date_of_birth     = p.dob
  )
  RETURNING id
),
reset AS (
  UPDATE patients
     SET nhi                      = NULL,
         nhi_candidate            = NULL,
         nhi_candidate_data       = NULL,
         nhi_candidate_fetched_at = NULL,
         nhi_verified_at          = NULL,
         nhi_verified_by          = NULL,
         nhi_verification_source  = NULL,
         nhi_verified_snapshot    = NULL,
         gender_nhi               = NULL,
         updated_at               = now()
   WHERE (lower(first_name), lower(last_name)) IN (
     ('noah',       'owen'),
     ('compliance', 'thebook'),
     ('jamie',      'maraka'),
     ('jaime',      'jones')
   )
   RETURNING id, first_name, last_name, date_of_birth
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
    r.id,
    TRUE,
    'waiting',
    'video',
    NULL,
    r.first_name,
    r.last_name,
    r.date_of_birth,
    '12 Test Street, Picton 7220',
    CASE r.first_name
      WHEN 'Noah'       THEN '+6421234567'
      WHEN 'Compliance' THEN '+6421234569'
      WHEN 'Jamie'      THEN '+6421234568'
      WHEN 'Jaime'      THEN '+6421234572'
    END,
    CASE r.first_name
      WHEN 'Noah'       THEN 'round3+noah@sandbox.tere.co.nz'
      WHEN 'Compliance' THEN 'round3+compliance@sandbox.tere.co.nz'
      WHEN 'Jamie'      THEN 'round3+jamie@sandbox.tere.co.nz'
      WHEN 'Jaime'      THEN 'round3+jaime@sandbox.tere.co.nz'
    END,
    CASE r.first_name
      WHEN 'Noah'  THEN 'male'
      WHEN 'Jaime' THEN 'male'
      ELSE 'female'
    END,
    'IN-3589 Round 3 — provider verify flow capture (' || r.first_name || ' ' || r.last_name || ')',
    now(), now()
  FROM reset r
  RETURNING id AS consult_id, patient_first_name, patient_last_name
)
SELECT
  CASE patient_first_name
    WHEN 'Noah'       THEN 'noah'
    WHEN 'Compliance' THEN 'compliance'
    WHEN 'Jamie'      THEN 'jamie'
    WHEN 'Jaime'      THEN 'jaime'
  END AS key,
  patient_first_name || ' ' || patient_last_name AS persona,
  consult_id::text AS consult_id,
  '/clinician/patient/' || consult_id AS chart_url
FROM new_consults
ORDER BY CASE patient_first_name
  WHEN 'Noah'       THEN 1
  WHEN 'Compliance' THEN 2
  WHEN 'Jamie'      THEN 3
  WHEN 'Jaime'      THEN 4
END;
