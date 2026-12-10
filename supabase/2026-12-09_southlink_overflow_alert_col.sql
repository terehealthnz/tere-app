-- SouthLink overflow cascade cron. Idempotence column.
--
-- Companion to 2026-12-09_southlink_extensions.sql. The overflow cascade cron
-- (/api/cron-overflow-cascade, every 2 min) scans practice-scoped consults
-- whose overflow_eligible_at window has elapsed without a Tere pool pickup,
-- and pages the Tere on-call rota. Without a per-consult "already alerted"
-- marker the cron would re-page every 2 minutes for the same stuck consult
-- until it's claimed. overflow_alert_sent_at is the atomic dedup target
-- (same pattern as consultations.on_call_sms_sent_at used by the primary
-- waiting-room notifier in _notify-on-call.js).
--
-- Distinct from on_call_sms_sent_at:
--   - on_call_sms_sent_at fires when the patient reaches the waiting room
--     on a non-practice consult (acute direct intake). It's the "patient
--     is live, dial the on-call" marker.
--   - overflow_alert_sent_at fires when a practice-scoped consult has been
--     ignored past the practice queue timeout. Same on-call rota but a
--     different trigger condition, so the dedup state must be independent
--     or one path's SMS claim would suppress the other.

BEGIN;

ALTER TABLE consultations
  ADD COLUMN IF NOT EXISTS overflow_alert_sent_at TIMESTAMPTZ;

COMMENT ON COLUMN consultations.overflow_alert_sent_at IS
  'Set by /api/cron-overflow-cascade when the Tere on-call rota has been paged for this practice-scoped consult after its overflow_eligible_at window expired. NULL means not yet paged. Atomic claim (UPDATE ... WHERE overflow_alert_sent_at IS NULL) prevents the 2-min cron from re-paging the same stuck consult.';

CREATE INDEX IF NOT EXISTS idx_consultations_overflow_alert_pending
  ON consultations(overflow_eligible_at)
  WHERE overflow_alert_sent_at IS NULL
    AND overflow_taken_at IS NULL
    AND rural_practice_id IS NOT NULL;

COMMIT;
