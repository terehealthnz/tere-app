-- Second pg_net trigger for the notify-on-call pipeline.
--
-- Context: Tania Hook 2026-12-31 incident. Patient landed in the queue with
-- status='waiting' but in_waiting_room=false. The existing trigger
-- (2026-11-01_notify_on_call_trigger.sql) only fires on in_waiting_room
-- transitioning false→true, so it never ran. The 2-min sweep cron only
-- picked up payment_status='captured' rows (fixed in a sibling commit).
-- Primary path /api/patient-consult requires the browser to PATCH
-- in_waiting_room=true from WaitingRoom.jsx, which didn't happen.
--
-- This trigger adds a second firing condition: any transition INTO
-- status='waiting' with payment_status in ('authorised','captured').
-- Same safety guards (practice mode skip, missing config no-op), same
-- target endpoint (/api/notify-on-call-trigger). The notifyOnCallProviders
-- atomic claim on on_call_sms_sent_at dedupes if both triggers fire for
-- the same row.
--
-- Idempotent — safe to re-run.

BEGIN;

CREATE OR REPLACE FUNCTION notify_on_call_status_waiting()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_url    TEXT;
  v_secret TEXT;
BEGIN
  -- Only fire on transitions INTO status='waiting'. Skip updates where
  -- the row was already waiting (eg patient re-enters queue after
  -- no-show cooldown — the primary path handles that with its own
  -- claim reset).
  IF NEW.status IS DISTINCT FROM 'waiting' THEN
    RETURN NEW;
  END IF;
  IF OLD.status IS NOT DISTINCT FROM 'waiting' THEN
    RETURN NEW;
  END IF;

  -- Skip practice / sandbox rows.
  IF COALESCE(NEW.is_practice, FALSE) IS TRUE THEN
    RETURN NEW;
  END IF;

  -- Only fire for paid patients (card auth'd or captured). Stops the
  -- trigger from pinging providers for draft / unpaid rows that drift
  -- into waiting through some other path.
  IF NEW.payment_status NOT IN ('authorised', 'captured') THEN
    RETURN NEW;
  END IF;

  -- Pull config.
  v_url    := current_setting('app.notify_url', TRUE);
  v_secret := current_setting('app.notify_secret', TRUE);
  IF v_url IS NULL OR v_secret IS NULL OR v_url = '' OR v_secret = '' THEN
    RAISE NOTICE 'notify_on_call_status_waiting: app.notify_url or app.notify_secret not set; relying on sweep cron';
    RETURN NEW;
  END IF;

  -- Fire-and-forget HTTP post. Wrapped so a pg_net install problem
  -- never rolls back the status UPDATE (which would be worse than
  -- a missed SMS).
  BEGIN
    PERFORM net.http_post(
      url     := v_url,
      body    := jsonb_build_object('consultationId', NEW.id),
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_secret
      ),
      timeout_milliseconds := 5000
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'notify_on_call_status_waiting: pg_net call failed: %', SQLERRM;
  END;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_on_call_status_waiting ON consultations;

CREATE TRIGGER trg_notify_on_call_status_waiting
AFTER UPDATE OF status ON consultations
FOR EACH ROW
EXECUTE FUNCTION notify_on_call_status_waiting();

COMMENT ON FUNCTION notify_on_call_status_waiting IS
  'Fires on status→waiting transition for paid consults. Second layer of the on-call SMS pipeline alongside the in_waiting_room trigger. Dedup handled by the atomic claim on consultations.on_call_sms_sent_at in notifyOnCallProviders.';

COMMIT;
