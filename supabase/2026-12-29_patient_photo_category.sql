-- Extend patient_documents.category CHECK to include 'patient_photo' so
-- photos the patient uploads from their phone (HEIC / JPEG / PNG) land in
-- a dedicated card on the admin chart instead of the catch-all Documents
-- bin. Context: Kent Winstanley uploaded IMG_8673.HEIC via SMS attachment
-- and it showed under "Other documents" with a file:/// URL — not useful.
--
-- Drop + recreate the CHECK because Postgres doesn't let us ALTER a CHECK
-- in place. We also surface image-like uploads (mime starts with image/)
-- under the same UI card whether tagged or not, so no backfill required.

ALTER TABLE patient_documents
  DROP CONSTRAINT IF EXISTS patient_documents_category_check;

ALTER TABLE patient_documents
  ADD CONSTRAINT patient_documents_category_check
  CHECK (category IS NULL OR category IN (
    'imaging', 'acc_form', 'lab_report', 'id_photo', 'gp_letter',
    'patient_photo', 'other'
  ));

COMMENT ON COLUMN patient_documents.category IS
  'Chart-section tag. patient_photo = phone-camera upload (HEIC/JPEG/PNG). NULL legacy rows render in catch-all Other or Photos depending on mime_type.';
