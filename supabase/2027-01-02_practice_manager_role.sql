-- Practice-manager role — scoped admin tier for rural practice staff.
--
-- Today: only Tere-employed admins can see the admin surface. A SouthLink
-- practice manager (e.g. Omaka Medical Centre's practice coordinator) has
-- no way to see their practice's usage without a Tere admin pulling the
-- numbers for them. That breaks the MOU transparency requirement:
-- practices paying for our service need to see their own utilisation
-- without waiting for us.
--
-- Model: add is_practice_manager flag on providers. When set AND
-- rural_practice_id is populated, the /practice-admin surface unlocks —
-- a read-only dashboard scoped to THEIR practice only. They never see
-- other practices, never see full PHI (name + DOB redacted to initials
-- + age), just the stats and operational view their MOU entitles them to.
--
-- Stacks with existing flags:
--   - is_practice_manager + rural_practice_id   → practice-scoped admin
--   - is_practice_manager + !rural_practice_id  → invalid (blocked in UI)
--   - is_admin overrides everything (Tere admins see everything)
--
-- Idempotent — safe to re-run.

BEGIN;

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS is_practice_manager BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN providers.is_practice_manager IS
  'When true AND rural_practice_id is set, this provider can access the /practice-admin surface to see their own practice''s stats + consult activity. Read-only, PHI-redacted. Does NOT grant clinical access (that still needs is_provider). Does NOT grant access to other practices. Tere-employed admins (is_admin=true) already see everything regardless of this flag.';

-- Partial index: we'll query "list all managers of practice X" from the
-- AdminPractices drill-down. Narrow index keeps it cheap.
CREATE INDEX IF NOT EXISTS idx_providers_practice_manager
  ON providers (rural_practice_id)
  WHERE is_practice_manager = TRUE;

COMMIT;
