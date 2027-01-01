-- Prevent cross-PHO slug collisions on rural_practices.
--
-- Background: /api/_practice-receptionist.js resolves a practice by
-- .eq('slug', slug) without further scoping. If two practices at different
-- PHOs share the same slug (e.g. both use "medical-centre"), the resolver
-- returns an ambiguous set — whichever row wins, the receptionist intake is
-- tied to the WRONG practice. A real receptionist would never see the error
-- because both rows would be "valid-looking", just belonging to a different
-- PHO contract. Patient consult gets misrouted + misbilled.
--
-- Caught by 2027-01-02 ARC/practices audit DR-OVR2.
--
-- Fix: compound unique index on (pho_contract_id, slug). This allows the
-- same slug to appear across different PHOs (which is legitimate — two PHOs
-- may each have a practice called "rural-clinic") while guaranteeing one PHO
-- can only have one practice at a given slug.
--
-- If existing seed data already violates the constraint, the CREATE UNIQUE
-- INDEX will fail. Check with:
--   SELECT pho_contract_id, slug, COUNT(*) FROM rural_practices
--    GROUP BY 1, 2 HAVING COUNT(*) > 1;
-- and resolve duplicates first.
--
-- Idempotent — safe to re-run.

BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS idx_rural_practices_pho_slug_unique
  ON rural_practices (pho_contract_id, slug);

COMMIT;
