-- Provider consult-bucket routing.
--
-- Adds a per-provider allowlist of consult buckets. The queue endpoint
-- (api/_get-queue.js) derives a bucket for every active consult from the
-- (org_type, NZT hour, fee_tier, employer_paid) tuple and filters the
-- rows it returns to the provider.
--
-- NULL / empty array = provider sees all buckets (default — existing
-- behaviour, Patrick-style).
-- Non-empty array = provider only sees consults whose derived bucket is
-- in the array.
--
-- Bucket values (keep in sync with api/_consult-bucket.js):
--   'aged_care_overnight' — aged_care facility + consult created 20:00-08:00 NZT ($125 flat)
--   'aged_care_day'       — aged_care facility + consult created 08:00-20:00 NZT ($65 / $25 ACC)
--   'pho_rural'           — fee_tier='pho_rural' (enrolled PHO consults)
--   'employer'            — employer_paid=true and employer org_type != 'aged_care'
--   'public'              — anything else (self-pay retail, ACC solo claims)
--
-- Use case: rostering a UK-based locum who should only pick up overnight
-- NZT aged_care consults ($125 flat, facility-paid) and never accidentally
-- claim a public $65 retail consult that rolled over from day queue.

BEGIN;

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS allowed_consult_buckets text[];

COMMENT ON COLUMN providers.allowed_consult_buckets IS
  'NULL = see all queue buckets (default). Non-empty array = see only consults whose derived bucket matches one of these values. See api/_consult-bucket.js for bucket derivation.';

-- Fast lookup for admin UI "who is rostered for bucket X" (future surface).
CREATE INDEX IF NOT EXISTS providers_allowed_consult_buckets_gin_idx
  ON providers USING gin (allowed_consult_buckets)
  WHERE allowed_consult_buckets IS NOT NULL;

COMMIT;
