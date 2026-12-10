-- SouthLink Health PHO integration — schema extensions.
--
-- Context (2026-12-08): SouthLink Health PHO (27 GP practices) is piloting a
-- different engagement model from Kimi Hauora Wairau (the existing Nov 2026 PHO
-- contract, which uses per-consult billing + Tere-supplied Triple O workforce).
--
-- SouthLink's model:
--   1. SouthLink's OWN GPs use Tere as a SaaS platform ($1k/mo flat per
--      practice, includes 600 consults; $2.50/consult overage above 600).
--   2. Tere GPs act as an OVERFLOW backstop: if a patient waits longer than
--      rural_practices.overflow_timeout_minutes in the practice-scoped queue,
--      the consult opens to the full Tere provider pool and Tere invoices the
--      practice at Tere's standard per-consult rates ($65 NZ / $25 ACC /
--      $100 international).
--
-- This migration extends the existing GP-PMS schema (pho_contracts +
-- rural_practices + providers + consultations) rather than creating parallel
-- tables, so both the Kimi (per-consult) and SouthLink (SaaS + overflow)
-- models coexist on the same code paths with billing_model as the discriminator.
--
-- Also adds platform_invoices: monthly billing ledger per practice for the
-- SaaS fee + overage + overflow line items.
--
-- Design decisions flagged inline so Patrick can override at review:
--   1. billing_model is per PHO contract, not per practice. If a PHO has
--      mixed practices on different models, add billing_model to
--      rural_practices and fall through.
--   2. overflow_timeout_minutes defaults to 30. Configurable per practice.
--   3. is_external_practice_gp distinguishes SouthLink-employed GPs from
--      Tere-employed providers. Credentialling still runs through the
--      existing compliance wizard; the flag just governs which rural_practice
--      their queue is scoped to.
--   4. tenant_billing_suppressed on providers kills Payment.jsx for patient-
--      facing flows when a SouthLink GP is the attending provider — SouthLink
--      bills the patient in their own system.

BEGIN;

-- ── Extend pho_contracts: billing model + SaaS fee structure ──────────────
-- Existing columns: id, name, slug, invoicing_email, per_consult_fee,
-- active, notes, created_at, capitation_rate_per_quarter, capitation_enabled
-- (from 2026-11-29_capitation_claims.sql).

ALTER TABLE pho_contracts
  ADD COLUMN IF NOT EXISTS billing_model TEXT NOT NULL DEFAULT 'per_consult';

DO $$ BEGIN
  ALTER TABLE pho_contracts DROP CONSTRAINT IF EXISTS pho_contracts_billing_model_check;
  ALTER TABLE pho_contracts ADD CONSTRAINT pho_contracts_billing_model_check
    CHECK (billing_model IN ('per_consult', 'practice_platform_saas', 'hybrid'));
END $$;

ALTER TABLE pho_contracts
  ADD COLUMN IF NOT EXISTS platform_fee_cents INTEGER;

ALTER TABLE pho_contracts
  ADD COLUMN IF NOT EXISTS included_consults_per_month INTEGER;

ALTER TABLE pho_contracts
  ADD COLUMN IF NOT EXISTS overage_cents_per_consult INTEGER;

COMMENT ON COLUMN pho_contracts.billing_model IS
  'per_consult = Tere invoices PHO per completed consult at per_consult_fee (existing Kimi Hauora model). practice_platform_saas = flat monthly fee per practice + overage above included (SouthLink model). hybrid = both (platform fee for scheduled, per-consult for overflow).';
COMMENT ON COLUMN pho_contracts.platform_fee_cents IS
  'Monthly platform SaaS fee charged per practice when billing_model includes SaaS. NULL if per_consult only. Stored in cents (NZD) to match Stripe/Windcave conventions.';
COMMENT ON COLUMN pho_contracts.included_consults_per_month IS
  'Consult count included in the monthly platform fee before overage kicks in. NULL if per_consult only. Typical 600 (30/day × 20 working days).';
COMMENT ON COLUMN pho_contracts.overage_cents_per_consult IS
  'Per-consult charge above the included allowance. NULL if per_consult only or no overage allowed. Typical 250 ($2.50).';

-- ── Extend rural_practices: billing + overflow + MO per-practice endpoint ─

ALTER TABLE rural_practices
  ADD COLUMN IF NOT EXISTS billing_email TEXT;

ALTER TABLE rural_practices
  ADD COLUMN IF NOT EXISTS billing_contact_name TEXT;

ALTER TABLE rural_practices
  ADD COLUMN IF NOT EXISTS overflow_timeout_minutes INTEGER NOT NULL DEFAULT 30;

ALTER TABLE rural_practices
  ADD COLUMN IF NOT EXISTS mo_endpoint_url TEXT;

ALTER TABLE rural_practices
  ADD COLUMN IF NOT EXISTS mo_endpoint_identifier TEXT;

ALTER TABLE rural_practices
  ADD COLUMN IF NOT EXISTS hpi_fac_id TEXT;

ALTER TABLE rural_practices
  ADD COLUMN IF NOT EXISTS nzbn TEXT;

COMMENT ON COLUMN rural_practices.billing_email IS
  'Where monthly platform_invoices PDFs are sent. Distinct from gp_email (which is the GP letter destination) because practice accounts receivable is a different inbox.';
COMMENT ON COLUMN rural_practices.overflow_timeout_minutes IS
  'How long a practice-scoped consult waits in the practice queue before opening to the Tere provider pool. Default 30 min. Set to 0 to always-share (no practice-first), or very large to disable overflow entirely.';
COMMENT ON COLUMN rural_practices.mo_endpoint_url IS
  'Per-practice Medical-Objects HL7 endpoint for writing consult notes back to their PMS (e.g. their Medtech site). NULL = no PMS write-back configured, falls through to gp_email.';
COMMENT ON COLUMN rural_practices.mo_endpoint_identifier IS
  'MSH-6 identifier (HPI-O or MO CN) to use when sending HL7 to this practice. Required when mo_endpoint_url is set.';
COMMENT ON COLUMN rural_practices.hpi_fac_id IS
  'HNZ HPI-Facility ID (F-prefix). Used in HL7 PID segment + ACC claim payloads routed via this practice.';

-- ── Extend providers: external-practice-GP flag + scope + billing suppress ─

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS rural_practice_id UUID REFERENCES rural_practices(id) ON DELETE SET NULL;

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS is_external_practice_gp BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS tenant_billing_suppressed BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_providers_rural_practice
  ON providers(rural_practice_id)
  WHERE rural_practice_id IS NOT NULL;

COMMENT ON COLUMN providers.rural_practice_id IS
  'When set, this provider is scoped to a single rural_practice and only sees queue consults where consultations.rural_practice_id matches. Typically set for is_external_practice_gp=true (SouthLink GPs). Tere-employed providers leave this NULL.';
COMMENT ON COLUMN providers.is_external_practice_gp IS
  'TRUE when this provider is employed by the practice (eg SouthLink GP using Tere as a SaaS platform), not by Tere. Governs onboarding path + queue scope + tenant_billing_suppressed default.';
COMMENT ON COLUMN providers.tenant_billing_suppressed IS
  'TRUE suppresses Payment.jsx for consults attended by this provider — the practice bills the patient in their own system. Typically TRUE for is_external_practice_gp=TRUE. Must only be used with a corresponding funding_source that signals the alternative billing path.';

-- ── Extend consultations: overflow lifecycle + billing mode discriminator ─

ALTER TABLE consultations
  ADD COLUMN IF NOT EXISTS overflow_eligible_at TIMESTAMPTZ;

ALTER TABLE consultations
  ADD COLUMN IF NOT EXISTS overflow_taken_at TIMESTAMPTZ;

ALTER TABLE consultations
  ADD COLUMN IF NOT EXISTS overflow_taken_by_provider_id UUID REFERENCES providers(id) ON DELETE SET NULL;

ALTER TABLE consultations
  ADD COLUMN IF NOT EXISTS billing_mode TEXT;

DO $$ BEGIN
  ALTER TABLE consultations DROP CONSTRAINT IF EXISTS consultations_billing_mode_check;
  ALTER TABLE consultations ADD CONSTRAINT consultations_billing_mode_check
    CHECK (billing_mode IS NULL OR billing_mode IN (
      'patient_direct',
      'practice_platform_saas',
      'practice_overflow',
      'employer_paid',
      'pho_capitated',
      'acc'
    ));
END $$;

-- Hot-path indexes for the queue filter + cron.
CREATE INDEX IF NOT EXISTS idx_consultations_overflow_eligible
  ON consultations(overflow_eligible_at)
  WHERE overflow_eligible_at IS NOT NULL AND overflow_taken_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_consultations_billing_mode
  ON consultations(billing_mode)
  WHERE billing_mode IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_consultations_practice_queue
  ON consultations(rural_practice_id, status)
  WHERE rural_practice_id IS NOT NULL AND status NOT IN ('completed', 'cancelled', 'abandoned');

COMMENT ON COLUMN consultations.overflow_eligible_at IS
  'When this consult becomes visible to the full Tere provider pool (in addition to the scoped practice queue). Set at consult creation to created_at + rural_practices.overflow_timeout_minutes when rural_practice_id is set. NULL for non-practice consults (acute direct intake, scheduled, etc) — those follow their own routing rules.';
COMMENT ON COLUMN consultations.overflow_taken_at IS
  'When a Tere pool provider claimed a consult that had timed out of the practice queue. Pair with overflow_taken_by_provider_id. Non-null signals the consult was billed as practice_overflow, not practice_platform_saas.';
COMMENT ON COLUMN consultations.billing_mode IS
  'Discriminator for billing routing. practice_platform_saas = included in the practice SaaS fee (no separate charge). practice_overflow = Tere invoices the practice at Tere rates because the practice queue timed out. patient_direct = patient paid via Windcave (existing default). employer_paid / pho_capitated / acc preserve existing flows.';

-- ── NEW TABLE: platform_invoices ──────────────────────────────────────────
-- Monthly billing ledger per rural_practice. One row per (practice, period).
-- Generated by api/_cron-platform-invoices.js on the 1st of each month for
-- the preceding calendar month.

CREATE TABLE IF NOT EXISTS platform_invoices (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rural_practice_id         UUID NOT NULL REFERENCES rural_practices(id) ON DELETE RESTRICT,
  pho_contract_id           UUID NOT NULL REFERENCES pho_contracts(id) ON DELETE RESTRICT,

  billing_period_start      DATE NOT NULL,
  billing_period_end        DATE NOT NULL,
  billing_period_label      TEXT,

  platform_fee_cents        INTEGER NOT NULL DEFAULT 0,
  consult_count             INTEGER NOT NULL DEFAULT 0,
  included_consults         INTEGER NOT NULL DEFAULT 0,
  overage_consult_count     INTEGER NOT NULL DEFAULT 0,
  overage_cents             INTEGER NOT NULL DEFAULT 0,

  overflow_consult_count    INTEGER NOT NULL DEFAULT 0,
  overflow_cents            INTEGER NOT NULL DEFAULT 0,

  total_cents               INTEGER NOT NULL DEFAULT 0,

  status                    TEXT NOT NULL DEFAULT 'draft',
  invoice_number            TEXT,
  invoice_pdf_url           TEXT,
  sent_to_email             TEXT,
  sent_at                   TIMESTAMPTZ,
  paid_at                   TIMESTAMPTZ,
  paid_amount_cents         INTEGER,

  generated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT platform_invoices_status_check
    CHECK (status IN ('draft', 'sent', 'paid', 'overdue', 'cancelled')),
  CONSTRAINT platform_invoices_period_valid
    CHECK (billing_period_end > billing_period_start)
);

-- One live invoice per practice per period. Cancelling allows a replacement.
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_invoices_unique_active_period
  ON platform_invoices(rural_practice_id, billing_period_start, billing_period_end)
  WHERE status <> 'cancelled';

CREATE INDEX IF NOT EXISTS idx_platform_invoices_practice
  ON platform_invoices(rural_practice_id, billing_period_start DESC);

CREATE INDEX IF NOT EXISTS idx_platform_invoices_status
  ON platform_invoices(status)
  WHERE status IN ('draft', 'sent', 'overdue');

-- Match the server-mediated pattern used by payroll_periods + capitation_claims.
ALTER TABLE platform_invoices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS platform_invoices_deny_public ON platform_invoices;
CREATE POLICY platform_invoices_deny_public ON platform_invoices
  FOR ALL TO anon, authenticated
  USING (false) WITH CHECK (false);

REVOKE ALL ON platform_invoices FROM anon, authenticated;
GRANT ALL ON platform_invoices TO service_role;

-- updated_at trigger (reuse existing helper if available; inline here for idempotence).
CREATE OR REPLACE FUNCTION platform_invoices_touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS platform_invoices_updated_at_tr ON platform_invoices;
CREATE TRIGGER platform_invoices_updated_at_tr
  BEFORE UPDATE ON platform_invoices
  FOR EACH ROW EXECUTE FUNCTION platform_invoices_touch_updated_at();

COMMENT ON TABLE platform_invoices IS
  'Monthly billing ledger per rural_practice for SaaS platform fees + overage + overflow. One row per (practice, period). Status flow: draft → sent → paid. Cancellation leaves the row for audit; a replacement draft can then be created.';

-- ── Extend funders.funding_source CHECK ───────────────────────────────────
-- Existing enum (from 2026-10-24_gp_scheduled_booking.sql):
--   patient_paid, employer_paid, pho_capitated
-- Add: practice_platform_saas, practice_overflow

DO $$ BEGIN
  ALTER TABLE funders DROP CONSTRAINT IF EXISTS funders_funding_source_check;
  ALTER TABLE funders ADD CONSTRAINT funders_funding_source_check
    CHECK (funding_source IN (
      'patient_paid',
      'employer_paid',
      'pho_capitated',
      'practice_platform_saas',
      'practice_overflow'
    ));
EXCEPTION WHEN undefined_table THEN NULL;
END $$;

-- Mirror the same enum broadening on consultations.funding_source.
DO $$ BEGIN
  ALTER TABLE consultations DROP CONSTRAINT IF EXISTS consultations_funding_source_check;
  ALTER TABLE consultations ADD CONSTRAINT consultations_funding_source_check
    CHECK (funding_source IN (
      'patient_paid',
      'employer_paid',
      'pho_capitated',
      'practice_platform_saas',
      'practice_overflow'
    ));
END $$;

-- ── Feature flag for staged rollout ───────────────────────────────────────

INSERT INTO feature_flags (key, enabled, description)
VALUES (
  'southlink_practice_platform_enabled',
  false,
  'Controls the SouthLink / external-practice SaaS flow: /practice/[slug]/send-patient receptionist intake + practice-scoped queue filter + overflow cascade cron + monthly platform invoicing. Off until SouthLink MoU signed + first practice onboarded in UAT.'
)
ON CONFLICT (key) DO NOTHING;

COMMIT;
