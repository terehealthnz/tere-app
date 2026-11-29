-- Structured medication payload on repeat_rx consultations.
--
-- Context: consultation_type='repeat_rx' already exists; payment_amount is
-- server-derived to $25 at creation in api/_create-consultation.js. The
-- old patient flow (src/pages/patient/RepeatPrescription.jsx) takes
-- free-text drug/dose entry, which means patients re-type what they're
-- on (error-prone) and providers can't pre-fill the PrescribeModal.
--
-- Phase 2 of the GP-PMS build adds a structured med-list picker on the
-- patient portal: patient selects FROM their existing patient_medications
-- entries, each item shipped as a JSONB payload here. Provider side
-- auto-opens PrescribeModal pre-filled from this array.
--
-- Schema design:
--   Array of {patient_medication_id?, drug, dose, directions,
--             quantity?, repeats?, pharmacy_id?, pharmacy_name?,
--             patient_notes?}
--   Nullable patient_medication_id handles the admin-raised-on-behalf
--   case where there's no prior Tere Rx but patient has a GP-provided med.

ALTER TABLE consultations
  ADD COLUMN IF NOT EXISTS requested_medications jsonb;

COMMENT ON COLUMN consultations.requested_medications IS
  'For consultation_type=repeat_rx: structured array of requested medications. Each entry: {patient_medication_id, drug, dose, directions, quantity, repeats, pharmacy_id, pharmacy_name, patient_notes}. patient_medication_id FK is soft (no DB constraint) so admin-raised requests with no prior Tere med still work. Provider UI pre-fills PrescribeModal from this payload for <30s approval UX.';

-- Index for finding all unactioned repeat_rx consults — supports the
-- provider dashboard "Repeat Rx inbox" widget filter.
CREATE INDEX IF NOT EXISTS idx_consultations_repeat_rx_waiting
  ON consultations(created_at DESC)
  WHERE consultation_type = 'repeat_rx' AND status IN ('waiting', 'draft');
