-- Stack all three customer-side roles on Patrick's existing providers row
-- so he can walk through each layout in sequence for the demo video.
--
-- Patrick is already:
--   is_admin           = TRUE   (Tere admin — /admin works today)
--   is_provider        = TRUE   (Tere Health Acute Care GP — /provider works today)
--   is_practice_manager = ?     (we're adding this)
--   rural_practice_id  = NULL   (we're attaching him to Havelock)
--   is_external_practice_gp = ? (we're adding this so /provider queue scopes)
--
-- Attaches to Havelock Medical Centre (Kimi Hauora Wairau PHO) as the test
-- practice since no SouthLink practices exist in prod yet. Swap the slug
-- below if you want a different target.
--
-- Effect: after running this, Patrick can visit:
--   /admin            → Tere admin surface (unchanged, is_admin path)
--   /practice-admin   → Epic-style practice admin surface (NEW, needs manual nav)
--   /provider         → Tere Health provider queue, scoped to Havelock's consults
--
-- Login priority in Login.jsx defaultDest:
--   is_practice_manager && !is_admin && !is_provider → /practice-admin
--   otherwise admin wins → /admin
-- So Patrick will keep landing on /admin by default (admin priority).
-- He navigates to /practice-admin and /provider manually to see each view.
--
-- To REVERT after the video (restore Tere-pool provider status, drop
-- practice attachment):
--   UPDATE providers SET
--     is_practice_manager = FALSE,
--     rural_practice_id   = NULL,
--     is_external_practice_gp = FALSE
--   WHERE LOWER(email) = 'patrickherling@gmail.com';

BEGIN;

DO $$
DECLARE
  v_patrick_id  uuid;
  v_practice_id uuid;
  v_practice_name text;
BEGIN
  -- Resolve Patrick's provider_id by email (case-insensitive).
  SELECT id INTO v_patrick_id
    FROM providers
    WHERE LOWER(email) = 'patrickherling@gmail.com'
    LIMIT 1;

  IF v_patrick_id IS NULL THEN
    RAISE EXCEPTION 'No providers row for patrickherling@gmail.com — fix email match first';
  END IF;

  -- Pick Havelock as the target practice. Change slug below if needed.
  SELECT id, name INTO v_practice_id, v_practice_name
    FROM rural_practices
    WHERE slug = 'havelock'
    LIMIT 1;

  IF v_practice_id IS NULL THEN
    -- Fallback: first active practice under Kimi Hauora Wairau.
    SELECT rp.id, rp.name INTO v_practice_id, v_practice_name
      FROM rural_practices rp
      JOIN pho_contracts pc ON pc.id = rp.pho_contract_id
      WHERE pc.slug = 'kimi-hauora-wairau' AND rp.active = TRUE
      ORDER BY rp.name ASC
      LIMIT 1;
  END IF;

  IF v_practice_id IS NULL THEN
    RAISE EXCEPTION 'No rural_practices row found — create one first via /clinician/admin/practices';
  END IF;

  -- Stack the customer-side flags onto Patrick's row. is_provider + is_admin
  -- stay TRUE (he was those already); add practice manager + external GP.
  UPDATE providers SET
    is_practice_manager      = TRUE,
    rural_practice_id        = v_practice_id,
    is_external_practice_gp  = TRUE
  WHERE id = v_patrick_id;

  RAISE NOTICE 'Patrick (%) now stacked: admin + Tere provider + practice manager + practice GP for % (%)', v_patrick_id, v_practice_name, v_practice_id;

  -- Audit log entry — both events the UI would have fired.
  INSERT INTO audit_logs (event_type, provider_id, resource_type, resource_id, metadata)
  VALUES
    ('practice_manager_self_assigned', v_patrick_id, 'provider', v_patrick_id::text,
     jsonb_build_object('practice_id', v_practice_id, 'practice_name', v_practice_name, 'reason', 'demo video — manual SQL')),
    ('practice_provider_self_assigned', v_patrick_id, 'provider', v_patrick_id::text,
     jsonb_build_object('practice_id', v_practice_id, 'practice_name', v_practice_name, 'reason', 'demo video — manual SQL'));
END $$;

COMMIT;
