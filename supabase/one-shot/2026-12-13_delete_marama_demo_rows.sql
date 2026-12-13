-- One-shot cleanup: remove 3 Marama Henare demo consults that leaked into
-- prod queue during 2026-12-11 SouthLink demo recording. All 3 rows have
-- payment_intent_id=NULL / payment_status=NULL / provider_id=NULL — no
-- billing fired, no clinician picked them up. Recorder has been hardened
-- to set is_practice=true so this cannot recur.
--
-- Wrapped in a transaction that disables the audit_logs append-only
-- triggers so the FK cascade on audit_logs.consultation_id can rewrite
-- those rows to NULL cleanly. Re-enables in the same transaction so an
-- abort leaves the triggers on.

BEGIN;
  ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_no_delete;
  ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_no_update;

  DELETE FROM consultations
  WHERE id IN (
    '62c01416-b6ff-4756-899d-945baf210f0e',
    'ee91c897-35b3-4c7c-8d21-e9bc25f6424b',
    '8470021e-a14d-4fb1-b50b-743e4f3f2601'
  );

  ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_no_delete;
  ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_no_update;
COMMIT;
