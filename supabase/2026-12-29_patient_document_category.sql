-- Category column on patient_documents so uploads attach to the right
-- part of the chart (imaging vs ACC form vs lab report vs ID photo
-- vs GP letter vs other) instead of a single generic bin.
--
-- Context: admin uploaded an "Left Thigh Ultrasound Result" to the
-- generic Documents card because that was the only upload surface.
-- That belongs under Imaging on the chart. New UI puts the upload
-- button inside each relevant section and pre-sets the category.
--
-- Allowlist enforced at DB with CHECK, mirrored in UI + API. Nullable
-- for backwards compat with existing rows (they render in a catch-all
-- until manually recategorised).

ALTER TABLE patient_documents
  ADD COLUMN IF NOT EXISTS category text
  CHECK (category IS NULL OR category IN ('imaging','acc_form','lab_report','id_photo','gp_letter','other'));

CREATE INDEX IF NOT EXISTS patient_documents_category_idx
  ON patient_documents (patient_id, category) WHERE category IS NOT NULL;

COMMENT ON COLUMN patient_documents.category IS
  'Which section of the patient chart this document belongs under. NULL = legacy uncategorised, renders in catch-all Documents card.';
