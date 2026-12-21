-- IN-3589 Round 3 (Noel Babu 2026-12-20) evidence capture.
--
-- Idempotent: re-use existing patient rows if they exist (name + dob
-- uniqueness via patients_identity_idx), otherwise create them. Always
-- reset the patient's NHI state so the Verify NHI card renders on the
-- chart: nhi NULL, candidate NULL, nhi_verified_at NULL.
--
-- Then insert 3 fresh sandbox consults linked to those patient rows.
-- The chart's own nhi-refresh fires at open, runs server-side $match
-- against HNZ with the stored demographics, and stashes a candidate for
-- the clinician to verify with one click.
--
-- Returns a 3-row result set with the consult IDs + chart URLs.

-- 1. Ensure the 3 persona patient rows exist, with clean NHI state.
--    Reset NHI fields to NULL regardless so the Verify card can render.
WITH personas (first_name, last_name, dob, phone, email, sex) AS (
  VALUES
    ('Noah'::text,       'Owen'::text,     '1949-10-30'::date, '+6421234567'::text, 'round3+noah@sandbox.tere.co.nz'::text,       'male'::text),
    ('Jamie',            'Maraka',         '1977-08-25'::date, '+6421234568',       'round3+jamie@sandbox.tere.co.nz',            'female'),
    ('Compliance',       'Thebook',        '2003-07-03'::date, '+6421234569',       'round3+compliance@sandbox.tere.co.nz',       'female')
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
  RETURNING id, first_name, last_name, date_of_birth
),
reset AS (
  -- For the 3 personas, clear NHI + candidate + verified state so the
  -- chart will show the Verify card on next open.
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
   WHERE (lower(first_name), lower(last_name), date_of_birth) IN (
     ('noah',       'owen',     '1949-10-30'::date),
     ('jamie',      'maraka',   '1977-08-25'::date),
     ('compliance', 'thebook',  '2003-07-03'::date)
   )
   RETURNING id, first_name, last_name, date_of_birth
),
all_personas AS (
  SELECT id AS patient_id, first_name, last_name, date_of_birth AS dob FROM reset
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
    ap.patient_id,
    TRUE,
    'waiting',
    'video',
    NULL,
    ap.first_name,
    ap.last_name,
    ap.dob,
    '12 Test Street, Picton 7220',
    CASE ap.first_name WHEN 'Noah' THEN '+6421234567' WHEN 'Jamie' THEN '+6421234568' ELSE '+6421234569' END,
    'round3+' || lower(ap.first_name) || '@sandbox.tere.co.nz',
    CASE ap.first_name WHEN 'Noah' THEN 'male' ELSE 'female' END,
    'IN-3589 Round 3 — provider verify flow capture (' || ap.first_name || ' ' || ap.last_name || ')',
    now(), now()
  FROM all_personas ap
  RETURNING id AS consult_id, patient_first_name
)
SELECT
  LOWER(CASE patient_first_name
    WHEN 'Noah' THEN 'noah'
    WHEN 'Jamie' THEN 'jamie'
    WHEN 'Compliance' THEN 'compliance'
  END) AS key,
  patient_first_name AS persona,
  consult_id::text AS consult_id,
  '/clinician/patient/' || consult_id AS chart_url
FROM new_consults
ORDER BY CASE patient_first_name
  WHEN 'Noah' THEN 1
  WHEN 'Jamie' THEN 2
  WHEN 'Compliance' THEN 3
END;
