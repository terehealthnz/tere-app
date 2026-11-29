-- GP PMS Phase 4 — Recall campaigns + LTC care plans.
--
-- Context: Phase 1 shipped the enrolment schema (f7eb8c7). Phase 2 shipped
-- patient-initiated repeat Rx (8f5631d). Phase 3 shipped patient portal
-- self-service (ecfc531). Phase 4 is what differentiates a GP PMS from
-- acute telehealth: **proactively calling in patients who need care**.
--
-- Two load-bearing primitives:
--
-- 1. recall_campaigns — population-level recalls (e.g. "every female
--    25-69 with no cervical screen in 3 years", "every type-2 diabetic
--    with HbA1c > 6 months old"). Admin creates, approves, fires; each
--    patient match generates a recall_runs row.
--
--    This is the engine of population health management. Capitation
--    revenue depends on cardiac/diabetes/cervical/flu recall completion
--    rates reported quarterly to the PHO.
--
-- 2. ltc_care_plans — per-patient per-condition structured care plan
--    (diabetes_t2, cvd, copd, asthma, warfarin, etc). Drives the recall
--    cadence for that patient AND gives the provider a one-click view
--    of goals, targets, and last review status when the patient dials
--    in. This is what Medtech's "Classifications + care plans" give
--    today; Tere has a free-text "conditions" field but no structured
--    review loop.
--
-- One shared contract_id reference from ltc_care_plans → pho_contracts
-- deferred for now (care plans are provider-owned clinical artifacts,
-- not capitation records). Capitation attribution runs via the parent
-- patient_enrolments row.

BEGIN;

-- ── Recall campaigns ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS recall_campaigns (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Identity
  name                text        NOT NULL,                       -- "Flu vaccine autumn 2027"
  description         text,
  campaign_type       text        NOT NULL
                                  CHECK (campaign_type IN (
                                    'immunisation', 'screening', 'chronic_review',
                                    'medication_review', 'follow_up', 'other'
                                  )),
  -- Patient match predicate. JSONB kept loose so the admin UI can
  -- evolve without schema churn; server-side matcher reads a known
  -- shape:
  --   { "age_min": 25, "age_max": 69, "sex": "F",
  --     "concession_in": ["csc","huhc"],
  --     "no_consult_since_days": 1095,
  --     "condition_codes": ["diabetes_t2"],
  --     "nhi_whitelist": ["ABC1234"]  }
  target_criteria     jsonb       NOT NULL DEFAULT '{}'::jsonb,

  -- Outbound
  contact_method      text        NOT NULL DEFAULT 'sms'
                                  CHECK (contact_method IN ('sms','email','call','letter')),
  message_template    text,       -- placeholders: {first_name} {booking_link}
  pho_contract_id     uuid        REFERENCES pho_contracts(id) ON DELETE SET NULL,

  -- Lifecycle — admin approves BEFORE the firing cron runs. Belt-and-braces
  -- against accidental mass-send; see feedback-tere-no-response-time-promises-cold-outreach.md
  -- for why we gate population sends behind explicit approval.
  status              text        NOT NULL DEFAULT 'draft'
                                  CHECK (status IN ('draft','approved','firing','paused','completed','archived')),
  scheduled_fire_at   timestamptz,
  fired_at            timestamptz,
  completed_at        timestamptz,

  -- Rollup counters (denormalised; cron keeps them in sync)
  stats_sent          int         NOT NULL DEFAULT 0,
  stats_responded     int         NOT NULL DEFAULT 0,
  stats_booked        int         NOT NULL DEFAULT 0,

  -- Audit
  created_by          uuid        REFERENCES providers(id) ON DELETE SET NULL,
  approved_by         uuid        REFERENCES providers(id) ON DELETE SET NULL,
  approved_at         timestamptz,

  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_recall_campaigns_status
  ON recall_campaigns(status) WHERE status IN ('draft','approved','firing');
CREATE INDEX IF NOT EXISTS idx_recall_campaigns_scheduled
  ON recall_campaigns(scheduled_fire_at) WHERE status = 'approved';


-- ── Recall runs — one per patient per campaign fire ────────────────────────
CREATE TABLE IF NOT EXISTS recall_runs (
  id                        uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id               uuid        NOT NULL REFERENCES recall_campaigns(id) ON DELETE CASCADE,
  patient_id                uuid        NOT NULL REFERENCES patients(id) ON DELETE CASCADE,

  -- Outbound
  contact_method            text        NOT NULL
                                        CHECK (contact_method IN ('sms','email','call','letter')),
  rendered_message          text,
  sent_at                   timestamptz,
  send_error                text,

  -- Response tracking. "complete" = patient booked or responded "already done".
  -- "opted_out" respects their preference and excludes them from future fires
  -- of the same campaign_type.
  status                    text        NOT NULL DEFAULT 'pending'
                                        CHECK (status IN (
                                          'pending','sent','delivered','responded',
                                          'booked','opted_out','failed','complete'
                                        )),
  responded_at              timestamptz,
  booked_consultation_id    uuid        REFERENCES consultations(id) ON DELETE SET NULL,
  booked_appointment_gp_id  uuid,       -- FK deferred (appointments_gp table)
  opted_out_at              timestamptz,

  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),

  -- No same campaign twice per patient. Separate campaigns to the same
  -- patient (e.g. flu AND cervical screening) each get their own row.
  UNIQUE (campaign_id, patient_id)
);

CREATE INDEX IF NOT EXISTS idx_recall_runs_campaign_status
  ON recall_runs(campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_recall_runs_patient
  ON recall_runs(patient_id);
CREATE INDEX IF NOT EXISTS idx_recall_runs_pending_send
  ON recall_runs(created_at) WHERE status = 'pending';


-- ── LTC care plans — per patient per condition ─────────────────────────────
CREATE TABLE IF NOT EXISTS ltc_care_plans (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id              uuid        NOT NULL REFERENCES patients(id) ON DELETE CASCADE,

  -- Condition classification. Loose text (not an enum) so clinicians can
  -- flag rare conditions without a migration, but the UI exposes a picker
  -- limited to the NZ Health "Top 10 LTCs" set:
  --   diabetes_t2, diabetes_t1, hypertension, cvd, copd, asthma,
  --   ckd, warfarin, mental_health, gout, heart_failure, atrial_fib,
  --   chronic_pain, other
  condition_code          text        NOT NULL,
  condition_label         text,       -- human-readable snapshot at creation

  -- Core review cadence
  diagnosis_date          date,
  review_cadence_months   int         NOT NULL DEFAULT 3,
  next_review_date        date,
  last_review_date        date,
  last_reviewed_by        uuid        REFERENCES providers(id) ON DELETE SET NULL,

  -- Plan content — JSONB keeps UI flexible; the structured shape the
  -- provider UI renders is:
  --   { "goals":        ["HbA1c < 53", "BP < 130/80"],
  --     "targets":      { "hba1c_mmol": 53, "sbp": 130, "dbp": 80, "ldl": 2.0 },
  --     "medications_core": [ { "drug": "metformin", "dose": "1g BD" } ],
  --     "lifestyle_notes": "Smoker — nicotine replacement offered.",
  --     "red_flags":    [ "unexplained weight loss > 5%" ],
  --     "patient_agreed":    true,
  --     "patient_agreed_at": "2026-11-01" }
  plan_json               jsonb       NOT NULL DEFAULT '{}'::jsonb,

  -- Lifecycle
  status                  text        NOT NULL DEFAULT 'active'
                                      CHECK (status IN ('active','paused','closed')),
  closed_reason           text,       -- 'resolved' | 'transferred_out' | 'deceased' | free text

  -- Audit
  created_by              uuid        REFERENCES providers(id) ON DELETE SET NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- One active care plan per patient per condition. Historical rows retained
-- (status='closed') so we have the full longitudinal view.
CREATE UNIQUE INDEX IF NOT EXISTS idx_ltc_plans_one_active_per_condition
  ON ltc_care_plans(patient_id, condition_code)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_ltc_plans_patient_active
  ON ltc_care_plans(patient_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_ltc_plans_overdue_review
  ON ltc_care_plans(next_review_date)
  WHERE status = 'active' AND next_review_date IS NOT NULL;


-- ── updated_at auto-stamps ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION recalls_ltc_touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS recall_campaigns_updated_at_tr ON recall_campaigns;
CREATE TRIGGER recall_campaigns_updated_at_tr
  BEFORE UPDATE ON recall_campaigns
  FOR EACH ROW EXECUTE FUNCTION recalls_ltc_touch_updated_at();

DROP TRIGGER IF EXISTS recall_runs_updated_at_tr ON recall_runs;
CREATE TRIGGER recall_runs_updated_at_tr
  BEFORE UPDATE ON recall_runs
  FOR EACH ROW EXECUTE FUNCTION recalls_ltc_touch_updated_at();

DROP TRIGGER IF EXISTS ltc_care_plans_updated_at_tr ON ltc_care_plans;
CREATE TRIGGER ltc_care_plans_updated_at_tr
  BEFORE UPDATE ON ltc_care_plans
  FOR EACH ROW EXECUTE FUNCTION recalls_ltc_touch_updated_at();


COMMENT ON TABLE recall_campaigns IS
  'Population-level recall campaigns. Admin creates + approves; the fire cron matches patients against target_criteria and generates recall_runs rows. Capitation reporting depends on completion rates.';
COMMENT ON TABLE recall_runs IS
  'Per-patient instance of a recall campaign. One row per (campaign, patient). Tracks outbound contact + inbound response + eventual booking.';
COMMENT ON TABLE ltc_care_plans IS
  'Per-patient per-condition long-term-conditions care plan. Drives review cadence + gives provider a one-click view of goals/targets/last-review at consult time.';

COMMIT;
