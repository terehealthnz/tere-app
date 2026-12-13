-- Appointment Slot Grid — Phase 1.
--
-- The existing scheduling surface in Tere is split between:
--   * acute queue (consultations.booking_type='acute') — first-come-first-served
--   * PHO rural scheduled consults (provider_rural_shifts + consultations
--     with booking_type='scheduled' + scheduled_for) — one row per booked
--     appointment, availability derived from the shift
--
-- Neither of those is a traditional GP-PMS slot book. Enrolled-population
-- practices (full GP replacement for Medtech) need:
--
--   * explicit SLOT rows (an "empty 10:00 appointment" exists as a row,
--     not just a derived window from a shift), so staff can see empty
--     + booked + blocked slots at a glance
--   * BOOKINGS that are a separate row, so cancellations leave the slot
--     available again without touching the consultation
--   * MULTIPLE bookings per slot allowed when capacity > 1 (e.g. nurse
--     clinic slots that take 2 patients in the same 15 min window)
--   * per-slot TYPE (standard / long / telehealth / acute / admin) so
--     reception can book into the right slot length without a shift
--     rebuild
--
-- Table layout:
--
--   appointment_slots      — the slot-book rows (provider × time × type)
--   appointment_bookings   — who's actually booked, with cancellation
--                            preserved for audit
--
-- Both tables are server-mediated (RLS off-by-default, service role only),
-- matching the pattern established by employers, payroll_periods, and
-- provider_rural_shifts.
--
-- No double-booking guard: a Postgres trigger on appointment_bookings
-- increments booked_count and refuses INSERT when it would exceed
-- capacity. The booked_count field is maintained by the trigger, never
-- by application code, so the race-condition window between read + write
-- is eliminated.

-- ── Slots ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS appointment_slots (
  id                 UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  provider_id        UUID NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  start_at           TIMESTAMPTZ NOT NULL,
  end_at             TIMESTAMPTZ NOT NULL,
  duration_minutes   INTEGER NOT NULL DEFAULT 15,
  slot_type          TEXT NOT NULL DEFAULT 'standard'
                     CHECK (slot_type IN ('standard','long','telehealth','acute','admin')),
  capacity           INTEGER NOT NULL DEFAULT 1,
  booked_count       INTEGER NOT NULL DEFAULT 0,
  pho_contract_id    UUID REFERENCES pho_contracts(id) ON DELETE SET NULL,
  rural_practice_id  UUID REFERENCES rural_practices(id) ON DELETE SET NULL,
  cancelled_at       TIMESTAMPTZ,
  cancelled_reason   TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_at > start_at),
  CHECK (capacity >= 1),
  CHECK (booked_count >= 0),
  CHECK (booked_count <= capacity)
);

CREATE INDEX IF NOT EXISTS idx_appt_slots_provider_start
  ON appointment_slots(provider_id, start_at);
CREATE INDEX IF NOT EXISTS idx_appt_slots_practice_start
  ON appointment_slots(rural_practice_id, start_at)
  WHERE rural_practice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_appt_slots_pho_start
  ON appointment_slots(pho_contract_id, start_at)
  WHERE pho_contract_id IS NOT NULL;

COMMENT ON COLUMN appointment_slots.slot_type IS
  'standard=routine GP visit, long=double-slot/complex, telehealth=video-only, acute=same-day squeeze-in, admin=non-clinical block (paperwork, meetings).';
COMMENT ON COLUMN appointment_slots.capacity IS
  'How many bookings this slot can hold. Default 1. Group-visit / nurse-clinic slots may set capacity>1. Double-booking trigger enforces booked_count<=capacity.';
COMMENT ON COLUMN appointment_slots.booked_count IS
  'Maintained by appointment_bookings trigger; do not update from application code.';
COMMENT ON COLUMN appointment_slots.cancelled_at IS
  'Soft cancel for audit — slot stays visible in the grid as cancelled. Hard delete only when a provider is removed from the platform.';

-- Keep updated_at fresh on any UPDATE.
CREATE OR REPLACE FUNCTION appointment_slots_touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS appointment_slots_updated_at ON appointment_slots;
CREATE TRIGGER appointment_slots_updated_at
  BEFORE UPDATE ON appointment_slots
  FOR EACH ROW EXECUTE FUNCTION appointment_slots_touch_updated_at();

-- ── Bookings ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS appointment_bookings (
  id                   UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  slot_id              UUID NOT NULL REFERENCES appointment_slots(id) ON DELETE CASCADE,
  patient_id           UUID REFERENCES patients(id) ON DELETE SET NULL,
  consultation_id      UUID REFERENCES consultations(id) ON DELETE SET NULL,
  booked_by_patient    BOOLEAN NOT NULL DEFAULT false,
  booked_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  status               TEXT NOT NULL DEFAULT 'booked'
                       CHECK (status IN ('booked','checked_in','in_progress','completed','cancelled','no_show')),
  cancellation_reason  TEXT,
  cancelled_at         TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_appt_bookings_slot    ON appointment_bookings(slot_id);
CREATE INDEX IF NOT EXISTS idx_appt_bookings_patient ON appointment_bookings(patient_id)
  WHERE patient_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_appt_bookings_consult ON appointment_bookings(consultation_id)
  WHERE consultation_id IS NOT NULL;

COMMENT ON TABLE appointment_bookings IS
  'One row per patient booked into an appointment_slots row. Cancelled bookings stay for audit; the trigger on this table keeps appointment_slots.booked_count accurate by only counting status=booked|checked_in|in_progress|completed as active.';

-- ── Double-booking guard trigger ─────────────────────────────────────────
-- The trigger is the authoritative concurrency guard. Application code
-- can skip the read-then-write dance entirely — just INSERT and catch
-- the "slot is full" exception.
--
-- Active statuses (counted toward capacity): booked, checked_in,
-- in_progress, completed. Cancelled + no_show free up the slot.
CREATE OR REPLACE FUNCTION appointment_bookings_capacity_guard()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_capacity    INTEGER;
  v_active      INTEGER;
  v_was_active  BOOLEAN;
  v_now_active  BOOLEAN;
BEGIN
  IF (TG_OP = 'INSERT') THEN
    v_now_active := NEW.status IN ('booked','checked_in','in_progress','completed');
    IF NOT v_now_active THEN
      -- Non-active insert (e.g. backfilling a historical no_show). Allowed.
      RETURN NEW;
    END IF;

    SELECT capacity INTO v_capacity FROM appointment_slots WHERE id = NEW.slot_id FOR UPDATE;
    IF v_capacity IS NULL THEN
      RAISE EXCEPTION 'Slot % does not exist', NEW.slot_id;
    END IF;

    SELECT count(*) INTO v_active FROM appointment_bookings
      WHERE slot_id = NEW.slot_id
        AND status IN ('booked','checked_in','in_progress','completed');

    IF v_active >= v_capacity THEN
      RAISE EXCEPTION 'Slot % is full (% of % booked)', NEW.slot_id, v_active, v_capacity
        USING ERRCODE = '23505';  -- surfaces as unique_violation for consistent 409 handling
    END IF;

    UPDATE appointment_slots SET booked_count = v_active + 1 WHERE id = NEW.slot_id;
    RETURN NEW;
  END IF;

  IF (TG_OP = 'UPDATE') THEN
    v_was_active := OLD.status IN ('booked','checked_in','in_progress','completed');
    v_now_active := NEW.status IN ('booked','checked_in','in_progress','completed');

    IF v_was_active = v_now_active THEN
      RETURN NEW;  -- no transition in active/inactive, nothing to do
    END IF;

    SELECT capacity INTO v_capacity FROM appointment_slots WHERE id = NEW.slot_id FOR UPDATE;
    SELECT count(*) INTO v_active FROM appointment_bookings
      WHERE slot_id = NEW.slot_id
        AND status IN ('booked','checked_in','in_progress','completed')
        AND id <> NEW.id;

    IF v_now_active AND (v_active + 1) > v_capacity THEN
      RAISE EXCEPTION 'Slot % is full', NEW.slot_id USING ERRCODE = '23505';
    END IF;

    UPDATE appointment_slots
       SET booked_count = v_active + (CASE WHEN v_now_active THEN 1 ELSE 0 END)
     WHERE id = NEW.slot_id;
    RETURN NEW;
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS appointment_bookings_capacity_guard_ins ON appointment_bookings;
CREATE TRIGGER appointment_bookings_capacity_guard_ins
  BEFORE INSERT ON appointment_bookings
  FOR EACH ROW EXECUTE FUNCTION appointment_bookings_capacity_guard();

DROP TRIGGER IF EXISTS appointment_bookings_capacity_guard_upd ON appointment_bookings;
CREATE TRIGGER appointment_bookings_capacity_guard_upd
  BEFORE UPDATE OF status, slot_id ON appointment_bookings
  FOR EACH ROW EXECUTE FUNCTION appointment_bookings_capacity_guard();

-- Decrement on delete too (soft deletes are the norm; this is belt-and-braces).
CREATE OR REPLACE FUNCTION appointment_bookings_release_on_delete()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('booked','checked_in','in_progress','completed') THEN
    UPDATE appointment_slots
       SET booked_count = GREATEST(0, booked_count - 1)
     WHERE id = OLD.slot_id;
  END IF;
  RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS appointment_bookings_release_on_delete ON appointment_bookings;
CREATE TRIGGER appointment_bookings_release_on_delete
  AFTER DELETE ON appointment_bookings
  FOR EACH ROW EXECUTE FUNCTION appointment_bookings_release_on_delete();
