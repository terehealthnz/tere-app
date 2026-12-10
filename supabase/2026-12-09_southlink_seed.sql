-- SouthLink Health PHO seed.
--
-- Inserts the pho_contracts row for SouthLink Health with the SaaS billing
-- config agreed with Patrick (2026-12-08):
--   • $1,000/month flat per practice (platform_fee_cents = 100000)
--   • 600 consults/month included (30/day × 20 working days)
--   • $2.50/consult overage above 600 (overage_cents_per_consult = 250)
--   • Overflow (Tere clinician picks up after practice timeout) billed
--     per-consult at Tere's standard patient-facing rates — handled by the
--     billing_mode='practice_overflow' path, not via these columns.
--
-- Practices are NOT seeded here. SouthLink has 27 practices; adding them
-- as placeholders would create cleanup work. Patrick + the admin add them
-- via /clinician/admin/practices once real names + billing emails confirmed.
--
-- MoU is NOT yet signed (2026-12-09). Row inserted with active=false so
-- the contract is visible in admin but no invoicing/queue logic fires until
-- the feature flag southlink_practice_platform_enabled is turned on AND
-- this row is flipped to active=true.
--
-- Flip to active:
--   UPDATE pho_contracts SET active = true WHERE slug = 'southlink-health';

BEGIN;

INSERT INTO pho_contracts (
  name,
  slug,
  invoicing_email,
  billing_model,
  platform_fee_cents,
  included_consults_per_month,
  overage_cents_per_consult,
  per_consult_fee,
  capitation_enabled,
  active,
  notes
) VALUES (
  'SouthLink Health',
  'southlink-health',
  NULL,
  'practice_platform_saas',
  100000,
  600,
  250,
  NULL,
  FALSE,
  FALSE,
  'SouthLink Health PHO (27 GP practices, Otago + Southland). Pilot MoU in negotiation as of 2026-12-09. SaaS model: $1k/mo/practice + $2.50/consult above 600. SouthLink GPs use Tere as platform; Tere GPs backstop overflow at standard rates. Row intentionally active=FALSE until MoU signed and first practice onboarded to UAT.'
)
ON CONFLICT (slug) DO NOTHING;

COMMIT;
