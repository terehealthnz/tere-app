-- Pen-test P0-02 follow-through: drop the plaintext consultation_tokens.token
-- column. Shipping code (api/_consultation-token.js) stopped writing this
-- column and stopped reading from it on 2027-01-01. This migration completes
-- the job that the comment in 2026-08-26_hash_bearer_tokens.sql always
-- intended ("The plaintext column will be dropped in a follow-up migration
-- once the 24 h TTL of every currently-active token has passed").
--
-- Why P0: a DB snapshot / backup / service-role-key leak gave the attacker
-- every live 30-day anon patient link in clear. With this migration, the
-- worst a DB compromise can surrender is the SHA-256 hash — useless for
-- access unless the attacker can brute-force a 256-bit random token (they
-- can't).
--
-- Safety: the plaintext column is NOT referenced by any live code after
-- this commit. The matching index (idx_tokens_token from big-migration.sql)
-- is dropped alongside.
--
-- Rollback: impossible — plaintext is discarded. Intentional.
--
-- Idempotent — safe to re-run.

BEGIN;

-- Defensive: confirm every row with a non-null plaintext token also has a
-- non-null hash. If this SELECT returns >0, STOP and re-run the backfill
-- from 2026-08-26_hash_bearer_tokens.sql before proceeding.
DO $$
DECLARE
  unhashed_count INT;
BEGIN
  SELECT COUNT(*) INTO unhashed_count
  FROM consultation_tokens
  WHERE token IS NOT NULL
    AND token_hash IS NULL;

  IF unhashed_count > 0 THEN
    RAISE EXCEPTION 'Abort: % consultation_tokens rows have plaintext but no hash. Re-run the backfill before dropping the column.', unhashed_count;
  END IF;
END$$;

-- NULL the plaintext column first (scrub the bytes before the column goes
-- away, so PITR snapshots taken between this statement and the DROP don't
-- retain the cleartext).
UPDATE consultation_tokens SET token = NULL WHERE token IS NOT NULL;

-- Drop the index that covered the plaintext column.
DROP INDEX IF EXISTS idx_tokens_token;

-- Drop the column itself.
ALTER TABLE consultation_tokens DROP COLUMN IF EXISTS token;

COMMIT;
