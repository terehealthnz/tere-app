-- Provider shift rates (task follow-up to ARC overnight product).
--
-- Replaces the hardcoded ARC_OVERNIGHT_RATE constant in api/_payroll.js with
-- a flexible per-provider, per-window rate table. Each row is a time window
-- (days-of-week × start/end NZT) with a rate. Payroll resolves each consult
-- to the first matching window (ordered by priority DESC) and uses that
-- rate. If no window matches, falls back to providers.base_rate.
--
-- Supports future growth:
--   - Different contractors at different overnight rates ($50 vs $65)
--   - Evening vs deep-night premiums
--   - Weekend rates
--   - ARC-only vs public rates via employer_type
--   - Rate change schedules via effective_from / effective_until
--   - Holiday overrides via priority (higher priority row wins)

BEGIN;

CREATE TABLE IF NOT EXISTS provider_shift_rates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  provider_id     uuid NOT NULL REFERENCES providers(id) ON DELETE CASCADE,

  label           text NOT NULL,                  -- "ARC overnight", "Weekend evening", etc.
  days_of_week    smallint[] NOT NULL,            -- JS getDay() in NZT: 0=Sun..6=Sat
  start_time_nzt  time NOT NULL,                  -- '20:00'
  end_time_nzt    time NOT NULL,                  -- '08:00' (wraps if end < start)
  rate_nzd        numeric(8,2) NOT NULL CHECK (rate_nzd >= 0 AND rate_nzd <= 500),

  -- NULL = applies to all employers.
  -- 'aged_care' = only when consult.employer_id maps to employers.org_type='aged_care'.
  -- Future: 'work_intake', 'pho', etc.
  employer_type   text,

  priority        int NOT NULL DEFAULT 100,       -- higher wins; lets a holiday row stack on top
  active          boolean NOT NULL DEFAULT true,

  effective_from  date,
  effective_until date,

  notes           text,

  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by_provider_id uuid REFERENCES providers(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS provider_shift_rates_provider_active_idx
  ON provider_shift_rates (provider_id, active, priority DESC)
  WHERE active = true;

COMMENT ON COLUMN provider_shift_rates.days_of_week IS
  'JS getDay() in NZT (0=Sun..6=Sat). Must contain the consult day for the row to match.';
COMMENT ON COLUMN provider_shift_rates.end_time_nzt IS
  'Half-open window [start, end) in NZT. If end < start (e.g. 20:00..08:00), the window wraps across midnight and matches a consult on either the current-day evening or the next-day early-morning portion.';
COMMENT ON COLUMN provider_shift_rates.employer_type IS
  'NULL = applies to any consult. Non-null matches employers.org_type exactly. Lets you pay ARC rates for aged_care only without affecting rest-of-week daytime work.';
COMMENT ON COLUMN provider_shift_rates.priority IS
  'Higher priority wins when multiple rows match. Default 100. Use >100 for holiday or ad-hoc overrides, <100 for broad defaults.';

-- Seed Patrick's ARC overnight window at the current rate ($65). Replaces
-- the hardcoded ARC_OVERNIGHT_RATE in api/_payroll.js. Idempotent: skips
-- if a row already exists.
INSERT INTO provider_shift_rates
  (provider_id, label, days_of_week, start_time_nzt, end_time_nzt, rate_nzd, employer_type, priority, notes)
SELECT
  id,
  'ARC overnight',
  ARRAY[0,1,2,3,4,5,6]::smallint[],
  '20:00'::time,
  '08:00'::time,
  65.00,
  'aged_care',
  100,
  'Seeded from legacy ARC_OVERNIGHT_RATE constant (api/_payroll.js). Covers 8pm-8am NZT, 7 days, aged-care facilities only (Enliven/Kōwhainui, etc.).'
FROM providers
WHERE id = (
  SELECT id FROM providers
  WHERE lower(email) = 'patrick@terehealth.co.nz'
     OR lower(email) = 'patrickherling@gmail.com'
  LIMIT 1
)
AND NOT EXISTS (
  SELECT 1 FROM provider_shift_rates sr
  WHERE sr.provider_id = providers.id
    AND sr.employer_type = 'aged_care'
    AND sr.start_time_nzt = '20:00'::time
    AND sr.end_time_nzt   = '08:00'::time
);

COMMIT;
