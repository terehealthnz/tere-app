-- Revert the status→waiting pg_net trigger added earlier today.
--
-- Why: the trigger fires on every status→waiting transition for paid
-- consults — including the normal Windcave FPRN happy path where the
-- server promotes status='draft' → 'waiting' as soon as the card is
-- authorised, which happens WHILE the patient is still on the vitals
-- page. Paging providers at that point regresses the Ian Hansen
-- 2026-10-25 incident ("SMS says new patient, provider opens
-- dashboard, patient is still filling forms"). The warning sits
-- in-source at api/_windcave-fprn.js lines 145-149.
--
-- The Tania Hook bypass case (patient status='waiting' but
-- in_waiting_room=false because WaitingRoom PATCH never fired) is now
-- covered by the broadened sweep cron (api/_cron-notify-on-call-sweep.js
-- as of commit 1767d15), which catches payment_status='authorised'
-- within 2 minutes. 2-min delay for the bypass edge case is a better
-- trade-off than seconds-fresh premature paging on every happy-path
-- payment auth.
--
-- The original in_waiting_room transition trigger
-- (2026-11-01_notify_on_call_trigger.sql) remains in place — it fires
-- correctly on the real "patient reached WaitingRoom" signal.
--
-- Idempotent — safe to re-run.

BEGIN;

DROP TRIGGER IF EXISTS trg_notify_on_call_status_waiting ON consultations;
DROP FUNCTION IF EXISTS notify_on_call_status_waiting();

COMMIT;
