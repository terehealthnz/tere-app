-- Scope team chat per practice.
--
-- Until now team_messages was a single Tere-internal channel shared by every
-- active provider/admin. With customer-side practices onboarding (SouthLink
-- GPs + practice admins whose providers.rural_practice_id is set), those
-- users must NOT see Tere-internal banter and Tere staff must not see
-- practice-internal chat — but each practice still needs its own Slack-lite
-- channel for its own staff.
--
-- Model: single nullable rural_practice_id column on team_messages.
--   NULL  = Tere-internal channel (Justin, Rachel, Tere clinicians, admins).
--   UUID  = messages visible only to providers attached to that rural_practices
--           row (its practice admins + practice GPs).
--
-- team_reads needs a composite key so one user can have different last-read
-- timestamps for Tere-internal vs their practice channel.
--
-- Idempotent: safe to re-run.

BEGIN;

-- Scope messages to a single rural_practice when the sender is attached to one.
-- NULL = Tere-internal channel (Justin + Rachel + Tere clinicians + admins).
ALTER TABLE team_messages
  ADD COLUMN IF NOT EXISTS rural_practice_id UUID REFERENCES rural_practices(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS team_messages_practice_recent_idx
  ON team_messages (rural_practice_id, created_at DESC)
  WHERE deleted_at IS NULL;

-- team_reads needs a composite key so one user can have different last-read
-- timestamps for Tere-internal vs their practice channel. NULL scope = Tere.
ALTER TABLE team_reads
  ADD COLUMN IF NOT EXISTS rural_practice_id UUID REFERENCES rural_practices(id) ON DELETE CASCADE;

-- Swap PK to composite. COALESCE NULL→zero UUID so the unique index handles NULL.
ALTER TABLE team_reads DROP CONSTRAINT IF EXISTS team_reads_pkey;
CREATE UNIQUE INDEX IF NOT EXISTS team_reads_provider_scope_idx
  ON team_reads (provider_id, COALESCE(rural_practice_id, '00000000-0000-0000-0000-000000000000'::uuid));

COMMENT ON COLUMN team_messages.rural_practice_id IS
  'Chat channel scope. NULL = Tere-internal (Justin, Rachel, Tere clinicians, admins). UUID = messages visible only to providers attached to that rural_practices row (its practice admins + practice GPs).';

COMMIT;
