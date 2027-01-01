-- Seed a practice manager test account for Jennifer Ruffell (SouthLink PHO).
--
-- This gives Patrick a real account to prove out the /practice-admin surface
-- end-to-end: login → /practice-admin dashboard → scoped stats → audit log
-- row per view. Jennifer is not a clinician — is_provider + is_admin stay
-- false, so she has NO access to the clinical queue, PHI, or the Tere admin
-- panel. She only sees her own practice's usage.
--
-- Defaults:
--   - must_change_password = TRUE  → she lands on /clinician/change-password
--     first, OR uses /clinician/forgot-password to get an email reset link.
--   - pin_hash is a throwaway bcrypt (never usable — reset will replace it).
--   - mfa_enabled = FALSE          → /clinician/mfa-required forces her to
--     enrol TOTP before reaching /practice-admin.
--   - is_active = TRUE             → account can sign in.
--
-- Uses a SELECT-then-UPDATE/INSERT branch instead of ON CONFLICT because
-- providers.email has no UNIQUE constraint (admin policy — duplicate emails
-- are disallowed at the app layer via _providers.js, not the DB).
--
-- Practice attachment:
--   The DO block below attaches her to the first SouthLink rural_practice it
--   finds (by joining rural_practices → pho_contracts WHERE slug =
--   'southlink-health'). If NO SouthLink practice exists yet, it creates a
--   placeholder 'Omaka Medical Centre' row so there's something to attach
--   to for the test. Patrick can later move her to a different practice via
--   the AdminPracticeDetail UI (assign_provider / unassign_provider) once
--   the real SouthLink practices are seeded.
--
-- Idempotent — safe to re-run (ON CONFLICT on email).

BEGIN;

DO $$
DECLARE
  v_pho_id      uuid;
  v_practice_id uuid;
BEGIN
  -- 1. Find (or lazily create) the SouthLink Health pho_contracts row.
  SELECT id INTO v_pho_id FROM pho_contracts WHERE slug = 'southlink-health' LIMIT 1;
  IF v_pho_id IS NULL THEN
    RAISE EXCEPTION 'pho_contracts row with slug=southlink-health not found. Run 2026-12-09_southlink_seed.sql first.';
  END IF;

  -- 2. Find (or lazily create) a SouthLink rural_practices row to attach
  --    Jennifer to. We prefer an existing Omaka row so repeat runs attach
  --    to the same practice; otherwise we pick the first SouthLink practice
  --    alphabetically. If no SouthLink practice exists at all, we seed a
  --    placeholder Omaka row so the test account has somewhere to live.
  SELECT id INTO v_practice_id
    FROM rural_practices
    WHERE pho_contract_id = v_pho_id AND slug = 'omaka-medical-centre'
    LIMIT 1;

  IF v_practice_id IS NULL THEN
    SELECT id INTO v_practice_id
      FROM rural_practices
      WHERE pho_contract_id = v_pho_id
      ORDER BY name ASC
      LIMIT 1;
  END IF;

  IF v_practice_id IS NULL THEN
    INSERT INTO rural_practices (pho_contract_id, name, slug, active)
    VALUES (v_pho_id, 'Omaka Medical Centre', 'omaka-medical-centre', FALSE)
    RETURNING id INTO v_practice_id;
    RAISE NOTICE 'Created placeholder rural_practice: Omaka Medical Centre (%). active=FALSE until Patrick fills billing_email + confirms.', v_practice_id;
  END IF;

  -- 3. Insert or update Jennifer's provider row.
  --    Throwaway pin_hash — must_change_password=TRUE forces a reset or
  --    /forgot-password flow before she can reach /practice-admin.
  DECLARE
    v_existing_id uuid;
  BEGIN
    SELECT id INTO v_existing_id
      FROM providers
      WHERE LOWER(email) = LOWER('jennifer.ruffell@southlink.co.nz')
      LIMIT 1;

    IF v_existing_id IS NULL THEN
      INSERT INTO providers (
        email,
        first_name,
        last_name,
        pin_hash,
        must_change_password,
        is_active,
        is_provider,
        is_admin,
        is_supervisor,
        is_billing_admin,
        is_practice_manager,
        rural_practice_id,
        mfa_enabled
      ) VALUES (
        'jennifer.ruffell@southlink.co.nz',
        'Jennifer',
        'Ruffell',
        '$2b$12$TSuAW7H8J3BfyToarS4xEeDqfJ.YwUSizcIoSS02qGzfZjqg03/jS',
        TRUE,
        TRUE,
        FALSE,
        FALSE,
        FALSE,
        FALSE,
        TRUE,
        v_practice_id,
        FALSE
      );
      RAISE NOTICE 'Inserted Jennifer Ruffell as practice manager for rural_practice_id=%', v_practice_id;
    ELSE
      -- Row already exists — update role + practice attachment only. Don't
      -- clobber pin_hash, must_change_password, mfa_enabled if she's already
      -- set them up.
      UPDATE providers SET
        first_name          = 'Jennifer',
        last_name           = 'Ruffell',
        is_active           = TRUE,
        is_practice_manager = TRUE,
        rural_practice_id   = v_practice_id
      WHERE id = v_existing_id;
      RAISE NOTICE 'Updated existing Jennifer Ruffell (id=%) → practice manager for rural_practice_id=%', v_existing_id, v_practice_id;
    END IF;
  END;
END $$;

COMMIT;

-- Next steps for Patrick:
--   1. Share the login URL: https://terehealth.co.nz/clinician
--   2. Tell Jennifer to use "Forgot password?" on that screen —
--      /api/provider-reset-request will email her a 30-min reset link.
--   3. She sets her own password → /clinician/mfa-required forces TOTP
--      enrolment → she lands on /practice-admin.
--   4. If the attached practice is NOT the right one, drill into
--      /clinician/admin/practices/<id> and use "Assign provider" / "Remove"
--      to move her without re-seeding.
