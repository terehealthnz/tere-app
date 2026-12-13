-- PHO Quality Improvement (QI) metric snapshots.
--
-- Context: NZ PHOs measure practices on the PHO Performance Programme
-- (CVD risk assessment, HbA1c testing, cervical + bowel screening, child
-- immunisation, smoking status + brief intervention). This table is the
-- nightly aggregate roll-up computed by /api/cron-pho-qi-rollup.js. Each
-- row is one metric, one snapshot_date, scoped to either a
-- pho_contract_id OR a rural_practice_id OR both NULL for a whole-of-Tere
-- aggregate. AdminPhoQi.jsx reads from here for KPI cards + trends.
--
-- No PHI stored here — denominator + numerator + percentage only.
--
-- Scope rules:
--   pho_contract_id NULL + rural_practice_id NULL  → Tere-wide aggregate
--   pho_contract_id SET  + rural_practice_id NULL  → per-PHO rollup
--   pho_contract_id NULL + rural_practice_id SET   → per-practice rollup
--   both SET                                       → practice inside a PHO
--
-- Unique constraint prevents the cron double-inserting if it runs twice
-- on the same day. Partial index with COALESCE needed because PostgreSQL
-- treats NULLs as distinct in UNIQUE constraints by default.

BEGIN;

CREATE TABLE IF NOT EXISTS pho_qi_snapshots (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_date      DATE NOT NULL DEFAULT CURRENT_DATE,
  pho_contract_id    UUID REFERENCES pho_contracts(id) ON DELETE CASCADE,
  rural_practice_id  UUID REFERENCES rural_practices(id) ON DELETE CASCADE,
  metric_name        TEXT NOT NULL,
  denominator        INT  NOT NULL DEFAULT 0,
  numerator          INT  NOT NULL DEFAULT 0,
  percentage         NUMERIC(5,2) NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT pho_qi_snapshots_counts_chk
    CHECK (denominator >= 0 AND numerator >= 0 AND numerator <= denominator),
  CONSTRAINT pho_qi_snapshots_pct_chk
    CHECK (percentage >= 0 AND percentage <= 100)
);

-- Dedup guard. COALESCE pushes NULL into a sentinel UUID so UNIQUE actually
-- fires on the three scope combinations (per-practice, per-PHO, Tere-wide).
CREATE UNIQUE INDEX IF NOT EXISTS pho_qi_snapshots_scope_metric_date_uidx
  ON pho_qi_snapshots (
    snapshot_date,
    COALESCE(pho_contract_id,   '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(rural_practice_id, '00000000-0000-0000-0000-000000000000'::uuid),
    metric_name
  );

-- Hot-path indexes. AdminPhoQi.jsx hits (snapshot_date DESC) for "latest"
-- and (pho_contract_id, metric_name) for history chart selects.
CREATE INDEX IF NOT EXISTS pho_qi_snapshots_date_desc_idx
  ON pho_qi_snapshots (snapshot_date DESC);
CREATE INDEX IF NOT EXISTS pho_qi_snapshots_pho_metric_idx
  ON pho_qi_snapshots (pho_contract_id, metric_name, snapshot_date DESC);
CREATE INDEX IF NOT EXISTS pho_qi_snapshots_practice_metric_idx
  ON pho_qi_snapshots (rural_practice_id, metric_name, snapshot_date DESC);

COMMENT ON TABLE pho_qi_snapshots IS
  'Nightly roll-up of PHO Performance Programme QI metrics. Aggregate-only, zero PHI. Written by /api/cron-pho-qi-rollup.js, read by /api/pho-qi + AdminPhoQi.jsx.';
COMMENT ON COLUMN pho_qi_snapshots.metric_name IS
  'One of: cvd_risk_assessed_35_74, hba1c_tested_diabetes, cervical_screen_coverage_25_69, bowel_screen_coverage_60_74, child_imms_8m_full, smoking_status_recorded, brief_intervention_smokers. See _cron-pho-qi-rollup.js header for definitions.';
COMMENT ON COLUMN pho_qi_snapshots.percentage IS
  'Pre-computed numerator/denominator * 100, clamped 0-100. Stored so the UI never divides by zero.';

COMMIT;
