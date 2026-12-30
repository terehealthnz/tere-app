-- Patient-notified tracking on radiology results (defensive clinical-safety).
--
-- Context: missed-result notification is a common HDC complaint pattern.
-- A radiology result arrives, provider reviews it, but nobody records
-- that the patient was notified. Admin/provider cannot then prove to
-- HDC, ACC, or peer review that closed-loop communication happened.
--
-- Scope: radiology_reports only in this migration. Lab results today are
-- synthesised on read from inbound_hl7_messages.parsed_summary (no
-- lab_results table exists). When a dedicated lab_results table is
-- materialised, mirror this pattern there.
--
-- Method enum enforced via CHECK constraint, kept extensible (text) so
-- new methods can be added without a type migration.

ALTER TABLE radiology_reports
  ADD COLUMN IF NOT EXISTS patient_notified_at       timestamptz,
  ADD COLUMN IF NOT EXISTS patient_notified_by       uuid REFERENCES providers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS patient_notified_method   text CHECK (patient_notified_method IN ('phone','sms','email','in_person','portal','other')),
  ADD COLUMN IF NOT EXISTS patient_notification_notes text;

-- Partial index so "unnotified reviewed results" is a cheap scan for an
-- admin worklist. Most rows eventually get notified, so this stays small.
CREATE INDEX IF NOT EXISTS radiology_reports_unnotified_idx
  ON radiology_reports (reviewed_at) WHERE patient_notified_at IS NULL AND reviewed_at IS NOT NULL;

COMMENT ON COLUMN radiology_reports.patient_notified_at IS
  'Timestamp when the patient was notified of this result. NULL = not yet notified. Closed-loop communication evidence for HDC/ACC/peer-review.';
