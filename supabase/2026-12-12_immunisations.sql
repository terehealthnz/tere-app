-- GP PMS — local Immunisation Register + Schedule Reminders.
--
-- Context (2026-12-12): Medtech / Indici track every patient vaccination
-- against the NZ National Immunisation Schedule and generate recall SMS /
-- email for overdue doses. Tere's GP PMS build so far (Phases 1-5) owns
-- enrolment, patient portal, recall campaigns, LTC care plans, and
-- capitation claims. Immunisation is the last gap before we can credibly
-- say "replace Medtech for an enrolled population."
--
-- Scope of this migration:
--   1. immunisations — append-only log of every dose administered (or
--      imported from the GP record forward, NIR, or patient-reported).
--      Dose number is explicit so a provider can see "MMR dose 2 given
--      at 15 months" without recomputing from count(*).
--   2. immunisation_reminders — one row per (patient, vaccine) that was
--      due, so we can rate-limit recall sends and surface overdue status
--      on the patient chart without recomputing the schedule every time.
--
-- NIR integration with HNZ is separately pending (same track as NHI /
-- HPI / MWS). This schema is deliberately local-first so the engine
-- works today, and NIR becomes an additional `source` + a two-way sync
-- when the interface arrives — no schema change needed.
--
-- audit_logs is used for writes (shared table, append-only, see
-- 2026-08-04_audit_logs_schema_reconcile.sql).

BEGIN;

-- ── immunisations ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS immunisations (
  id                           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id                   UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  vaccine_code                 TEXT NOT NULL,
  vaccine_name                 TEXT NOT NULL,
  dose_number                  INTEGER,
  administered_at              TIMESTAMPTZ NOT NULL,
  administered_by_provider_id  UUID REFERENCES providers(id) ON DELETE SET NULL,
  site                         TEXT,
  batch_number                 TEXT,
  expiry_date                  DATE,
  route                        TEXT,
  consent_recorded             BOOLEAN NOT NULL DEFAULT false,
  adverse_event                BOOLEAN NOT NULL DEFAULT false,
  source                       TEXT NOT NULL DEFAULT 'tere',
  notes                        TEXT,
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- source = provenance. tere = administered inside Tere's flow. nir = pulled
-- from HNZ National Immunisation Register (future). gp_history = imported
-- from the previous PMS at enrolment. patient_reported = patient told us
-- in triage; lower trust, cannot be reported to NIR.
DO $$ BEGIN
  ALTER TABLE immunisations DROP CONSTRAINT IF EXISTS immunisations_source_check;
  ALTER TABLE immunisations ADD CONSTRAINT immunisations_source_check
    CHECK (source IN ('tere','nir','gp_history','patient_reported'));
END $$;

ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS vaccine_code TEXT;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS vaccine_name TEXT;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS dose_number INTEGER;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS administered_at TIMESTAMPTZ;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS administered_by_provider_id UUID;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS site TEXT;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS batch_number TEXT;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS expiry_date DATE;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS route TEXT;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS consent_recorded BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS adverse_event BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'tere';
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE immunisations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS immunisations_patient_admin_idx
  ON immunisations (patient_id, administered_at DESC);
CREATE INDEX IF NOT EXISTS immunisations_vaccine_code_idx
  ON immunisations (vaccine_code);
CREATE INDEX IF NOT EXISTS immunisations_patient_vaccine_dose_idx
  ON immunisations (patient_id, vaccine_code, dose_number);

-- ── immunisation_reminders ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS immunisation_reminders (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id         UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  vaccine_code       TEXT NOT NULL,
  due_at             TIMESTAMPTZ NOT NULL,
  reminder_sent_at   TIMESTAMPTZ,
  reminder_channel   TEXT,
  status             TEXT NOT NULL DEFAULT 'pending',
  send_error         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$ BEGIN
  ALTER TABLE immunisation_reminders DROP CONSTRAINT IF EXISTS immunisation_reminders_status_check;
  ALTER TABLE immunisation_reminders ADD CONSTRAINT immunisation_reminders_status_check
    CHECK (status IN ('pending','sent','acknowledged','declined','given'));
END $$;

ALTER TABLE immunisation_reminders ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ;
ALTER TABLE immunisation_reminders ADD COLUMN IF NOT EXISTS reminder_channel TEXT;
ALTER TABLE immunisation_reminders ADD COLUMN IF NOT EXISTS send_error TEXT;

-- Partial index on pending rows — the cron scans this constantly.
CREATE INDEX IF NOT EXISTS immunisation_reminders_due_pending_idx
  ON immunisation_reminders (due_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS immunisation_reminders_patient_idx
  ON immunisation_reminders (patient_id, vaccine_code);
CREATE INDEX IF NOT EXISTS immunisation_reminders_sent_at_idx
  ON immunisation_reminders (patient_id, reminder_sent_at DESC)
  WHERE reminder_sent_at IS NOT NULL;

COMMIT;
