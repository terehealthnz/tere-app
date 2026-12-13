-- Recall campaign template LIBRARY.
--
-- Context: Phase 4 (2026-11-28_recalls_and_ltc_care_plans.sql) shipped the
-- recall ENGINE (recall_campaigns + recall_runs) that fires outbound SMS/email
-- against a target_criteria JSON predicate. This migration adds the CURATED
-- TEMPLATE LIBRARY — the standard NZ general-practice recalls (CVD risk,
-- diabetes HbA1c, cervical, bowel, breast, flu, childhood imms, LTC reviews,
-- driver medicals) that practices clone to spin up a new campaign.
--
-- Separation of concerns:
--   recall_templates — the clinical "what" + "to whom" + "with what message"
--                      (this file). Admin-curated, slow-moving.
--   recall_campaigns — a specific firing instance of a template, scoped to
--                      a PHO contract + date window (existing table, Phase 4).
--
-- The template owns eligibility_rules (an age/sex/diagnosis predicate the
-- /api/recall-templates preview_eligible_patients action evaluates against
-- the live patients table) and the SMS/email body copy. A campaign that
-- references a template can override either at campaign-create time, so a
-- clinician can tweak messaging for a seasonal sub-cohort without forking
-- the template.
--
-- NOTE on field mapping to live tables (TODO flagged — not verified against
-- live prod schema, matcher endpoints will skip-and-warn until fields exist):
--   - "driver_licence_flag" — assumed to live on patients. If absent, the
--     preview endpoint returns 0 matches for driver-medical templates.
--   - pregnancy status — assumed to live on patients (`is_pregnant` or a
--     `conditions` field). Mirror of flu-high-risk logic via ltc_care_plans
--     where possible; otherwise falls back to notes-only.
--   - sex — lives on consultations.patient_sex (verified in _recall-campaigns.js).
--     Template `sex` of 'F' / 'M' / 'any' drives the matcher the same way.

BEGIN;

CREATE TABLE IF NOT EXISTS recall_templates (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Identity. `slug` is the stable key clinicians / campaigns reference;
  -- `name` is the human-readable label shown in the admin table.
  slug                    text        NOT NULL UNIQUE,
  name                    text        NOT NULL,
  category                text        NOT NULL
                                      CHECK (category IN (
                                        'screening','immunisation',
                                        'chronic_disease','assessment','medical'
                                      )),

  -- Eligibility predicate. Shape:
  --   { "min_age_years": 35,
  --     "max_age_years": 74,
  --     "sex": "F" | "M" | "any",
  --     "required_diagnoses": ["diabetes_t2"],
  --     "exclusion_diagnoses": ["ckd_stage_5"],
  --     "notes": "First cervical screen from age 25; 5y HPV primary thereafter." }
  -- The server matcher reads this shape; absent keys mean "no constraint".
  eligibility_rules       jsonb       NOT NULL DEFAULT '{}'::jsonb,

  -- Cadence. interval_months is the standard "every N months" recall.
  -- Child immunisation templates use the one-shot pattern (interval_months
  -- NULL + eligibility_rules covering the correct age-band at target).
  interval_months         int,

  -- Messaging. SMS stays under 140 chars for carrier reliability.
  -- Placeholders: {first_name}, {booking_link}, {practice_name}.
  message_sms             text        NOT NULL,
  message_email_subject   text,
  message_email_body      text,

  -- What the clinician/nurse should book the patient in for. Rendered as
  -- the staff-facing action label on the recall dashboard.
  action_required         text        NOT NULL,

  -- PHO Health Target reporting hook. Links a template to the quarterly
  -- QI metric it contributes to (e.g. "pho_qi_cvdra" for CVD risk 35-74).
  -- Nullable: not every recall is a PHO-reported indicator.
  pho_qi_metric_name      text,

  is_active               boolean     NOT NULL DEFAULT true,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_recall_templates_category
  ON recall_templates(category);
CREATE INDEX IF NOT EXISTS idx_recall_templates_active
  ON recall_templates(is_active);

-- updated_at auto-stamp.
CREATE OR REPLACE FUNCTION recall_templates_touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS recall_templates_updated_at_tr ON recall_templates;
CREATE TRIGGER recall_templates_updated_at_tr
  BEFORE UPDATE ON recall_templates
  FOR EACH ROW EXECUTE FUNCTION recall_templates_touch_updated_at();

COMMENT ON TABLE recall_templates IS
  'Curated clinical recall template library (NZ primary care). Admin-managed; recall_campaigns clone from here to fire a specific instance.';


-- ── Seed: 15 standard NZ GP-practice recalls ──────────────────────────────
-- Each row is clinically grounded against published NZ guidance (NZ Primary
-- Care Handbook / Ministry of Health / BPAC / HealthPathways). Messaging is
-- NZ-English, warm but clear, plain-language reading level (~Yr 8).

INSERT INTO recall_templates
  (slug, name, category, eligibility_rules, interval_months,
   message_sms, message_email_subject, message_email_body, action_required,
   pho_qi_metric_name)
VALUES

-- 1. Cardiovascular Risk Assessment 35-74
('cvd-risk-assessment-35-74',
 'Cardiovascular (CVD) risk assessment',
 'assessment',
 '{"min_age_years":35,"max_age_years":74,"sex":"any","notes":"Per NZ Primary Care Handbook. Men + wāhine Māori/Pacific from 30. Women general population from 40. Age band 35-74 kept inclusive; practice may refine locally."}'::jsonb,
 60,
 'Kia ora {first_name}, you are due for a free heart-health check at {practice_name}. Book here: {booking_link}',
 'Time for your free heart-health check',
 'Kia ora {first_name},

You are due for a cardiovascular (heart) risk assessment at {practice_name}. It takes about 15 minutes with our practice nurse, is fully funded, and gives you your personal 5-year heart risk score plus a plan for keeping it low.

Please book a time here: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Book a 15-min nurse appointment for CVDRA (BP, lipids, HbA1c, smoking, family history)',
 'pho_qi_cvdra'),

-- 2. Diabetes HbA1c 6-monthly
('diabetes-hba1c-review',
 'Diabetes HbA1c 6-monthly review',
 'chronic_disease',
 '{"sex":"any","required_diagnoses":["diabetes_t2","diabetes_t1"],"notes":"6-monthly HbA1c + full annual review every 12m (separate template)."}'::jsonb,
 6,
 'Kia ora {first_name}, your 6-monthly diabetes blood test (HbA1c) is due. Book here: {booking_link}',
 'Your 6-monthly diabetes check is due',
 'Kia ora {first_name},

Your 6-monthly diabetes review is due at {practice_name}. This includes an HbA1c blood test and a short appointment with the nurse to review your targets, medicines, and anything that has changed.

Please book a time here: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Order HbA1c lab + book 15-min nurse diabetes review',
 'pho_qi_diabetes'),

-- 3. Cervical Screening (NCSP, HPV primary)
('cervical-screening-25-69',
 'Cervical screening (HPV primary)',
 'screening',
 '{"min_age_years":25,"max_age_years":69,"sex":"F","notes":"NCSP HPV primary screen. 5-yearly if normal + low risk; 3-yearly if recent abnormal/follow-up. Self-swab available. Age band 25 start reflects NCSP 2023 update."}'::jsonb,
 36,
 'Kia ora {first_name}, your cervical screen is due. Free, quick, self-swab option. Book here: {booking_link}',
 'Your cervical screen is due',
 'Kia ora {first_name},

Your cervical screening test is due. The HPV test is the new primary screen in Aotearoa — it is free for most people, and there is a self-swab option you can do yourself in a private room if you prefer.

Please book a time at {practice_name}: {booking_link}

If you have had a recent abnormal result and are on 3-yearly follow-up, please book as soon as you can.

Ngā mihi,
The team at {practice_name}',
 'Book 15-min nurse appointment for HPV primary screen (offer self-swab)',
 'pho_qi_cervical'),

-- 4. Bowel Screening (NBSP, FIT)
('bowel-screening-60-74',
 'Bowel screening (FIT test)',
 'screening',
 '{"min_age_years":60,"max_age_years":74,"sex":"any","notes":"National Bowel Screening Programme. Age band 60-74 (Māori/Pacific invited from 50 in several DHBs — practice may clone + widen locally). 2-yearly FIT home-test kit."}'::jsonb,
 24,
 'Kia ora {first_name}, your free bowel screening kit (FIT) is due. We can post one to you. Reply YES or book: {booking_link}',
 'Your free bowel screening kit is due',
 'Kia ora {first_name},

Your free bowel screening kit is due. The FIT (faecal immunochemical test) is a simple at-home test — you collect a tiny sample and post it back in the prepaid envelope. Early detection saves lives.

You can either reply to this email to have a kit posted to you, or book a quick call with our nurse: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Order + post FIT kit; log dispatch + chase non-return at 6 weeks',
 'pho_qi_bowel'),

-- 5. Breast Screening (BreastScreen Aotearoa)
('breast-screening-45-69',
 'Breast screening (mammogram)',
 'screening',
 '{"min_age_years":45,"max_age_years":69,"sex":"F","notes":"BreastScreen Aotearoa free 2-yearly mammogram. We refer / prompt patients to self-refer to 0800 270 200 or book online."}'::jsonb,
 24,
 'Kia ora {first_name}, your free 2-yearly mammogram is due. Ring BreastScreen on 0800 270 200 or book here: {booking_link}',
 'Your free mammogram is due',
 'Kia ora {first_name},

Your 2-yearly free mammogram with BreastScreen Aotearoa is due. The appointment is 20 minutes, and BreastScreen can come to you via the mobile unit if one is in your area.

You can book directly on 0800 270 200, online at breastscreen.nz, or through us: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Confirm with patient they have booked BreastScreen; refer if self-book declined',
 'pho_qi_breast'),

-- 6. Flu Vaccination — 65+
('flu-vaccination-annual-65-plus',
 'Flu vaccination — 65 and over',
 'immunisation',
 '{"min_age_years":65,"sex":"any","notes":"Free annual flu vaccination for 65+. Season opens ~1 April each year."}'::jsonb,
 12,
 'Kia ora {first_name}, your free flu jab is now available at {practice_name}. Walk-in or book: {booking_link}',
 'Your free flu vaccination is available',
 'Kia ora {first_name},

The 2027 flu vaccine is now available at {practice_name} and is free for you. The appointment takes 10 minutes with the nurse — you can walk in during flu clinic hours, or book: {booking_link}

Getting your flu jab early in the season (April/May) gives you best protection before winter.

Ngā mihi,
The team at {practice_name}',
 'Book 10-min nurse flu clinic slot (walk-in also fine)',
 'pho_qi_flu_65plus'),

-- 7. Flu Vaccination — Pregnancy
('flu-vaccination-annual-pregnancy',
 'Flu vaccination — pregnancy',
 'immunisation',
 '{"sex":"F","required_diagnoses":["pregnancy"],"notes":"Free annual flu vaccine for pregnant patients at any gestation. TODO: pregnancy flag source — ltc_care_plans.condition_code=pregnancy or patients.is_pregnant (not yet verified)."}'::jsonb,
 12,
 'Kia ora {first_name}, flu jab is free + recommended in pregnancy at any stage. Book here: {booking_link}',
 'Your flu vaccine in pregnancy — free and safe',
 'Kia ora {first_name},

The flu vaccine is free, safe at any stage of pregnancy, and gives your baby protection in their first months after birth. We really encourage you to book in as early in the season as you can.

Book here: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Book 10-min nurse flu clinic slot; confirm current gestation + record vaccine date',
 'pho_qi_flu_pregnancy'),

-- 8. Flu Vaccination — High-risk chronic conditions
('flu-vaccination-annual-high-risk',
 'Flu vaccination — chronic condition',
 'immunisation',
 '{"sex":"any","required_diagnoses":["diabetes_t2","diabetes_t1","copd","asthma","cvd","heart_failure","ckd"],"notes":"Free annual flu vaccine for people with eligible chronic conditions (HNZ funded list). Matches ltc_care_plans.condition_code."}'::jsonb,
 12,
 'Kia ora {first_name}, your free annual flu jab is due (recommended with your condition). Book: {booking_link}',
 'Your free annual flu vaccination',
 'Kia ora {first_name},

Because of your long-term health condition, the flu vaccine is free for you each year and is strongly recommended — people with conditions like diabetes, asthma, COPD, heart disease or kidney disease have a higher chance of serious illness from flu.

Book your free vaccine here: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Book 10-min nurse flu clinic slot; verify funded eligibility against LTC register',
 'pho_qi_flu_high_risk'),

-- 9. Childhood immunisation — 6 weeks
('childhood-imms-6-week',
 'Childhood immunisation — 6 weeks',
 'immunisation',
 '{"min_age_years":0,"max_age_years":1,"sex":"any","notes":"One-shot recall when baby reaches 6 weeks. National Immunisation Schedule event 1 (INFANRIX-hexa + Rotarix + Prevenar 13). Age-band gating done by the matcher reading date_of_birth + target 6-week window; practice fires weekly."}'::jsonb,
 NULL,
 'Kia ora, {first_name} is due their 6-week immunisations. 20 min with the nurse. Book: {booking_link}',
 'Pēpi {first_name}''s 6-week immunisations are due',
 'Kia ora,

Pēpi {first_name} is now due their 6-week immunisations. These are the first on the National Immunisation Schedule and protect against whooping cough, tetanus, polio, rotavirus and other serious childhood illnesses.

It is a 20-minute appointment with our nurse, free, and you are welcome to feed/comfort straight after.

Please book: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Book 20-min nurse immunisation slot (INFANRIX-hexa + Rotarix + Prevenar 13)',
 'pho_qi_childhood_imms'),

-- 10. Childhood immunisation — 3 months
('childhood-imms-3-month',
 'Childhood immunisation — 3 months',
 'immunisation',
 '{"min_age_years":0,"max_age_years":1,"sex":"any","notes":"One-shot recall at 3 months. Schedule event 2 (INFANRIX-hexa + Rotarix). Fires weekly off date_of_birth + target 3-month window."}'::jsonb,
 NULL,
 'Kia ora, {first_name} is due their 3-month immunisations. 20 min with the nurse. Book: {booking_link}',
 'Pēpi {first_name}''s 3-month immunisations are due',
 'Kia ora,

Pēpi {first_name} is due their 3-month immunisations — the second event on the National Immunisation Schedule.

Please book a 20-minute nurse appointment: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Book 20-min nurse immunisation slot (INFANRIX-hexa + Rotarix)',
 'pho_qi_childhood_imms'),

-- 11. Childhood immunisation — 5 months
('childhood-imms-5-month',
 'Childhood immunisation — 5 months',
 'immunisation',
 '{"min_age_years":0,"max_age_years":1,"sex":"any","notes":"One-shot recall at 5 months. Schedule event 3 (INFANRIX-hexa + Prevenar 13). Fires weekly off date_of_birth + target 5-month window."}'::jsonb,
 NULL,
 'Kia ora, {first_name} is due their 5-month immunisations. 20 min with the nurse. Book: {booking_link}',
 'Pēpi {first_name}''s 5-month immunisations are due',
 'Kia ora,

Pēpi {first_name} is due their 5-month immunisations — the third event on the National Immunisation Schedule.

Please book a 20-minute nurse appointment: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Book 20-min nurse immunisation slot (INFANRIX-hexa + Prevenar 13)',
 'pho_qi_childhood_imms'),

-- 12. Childhood immunisation — 12 months
('childhood-imms-12-month',
 'Childhood immunisation — 12 months',
 'immunisation',
 '{"min_age_years":0,"max_age_years":2,"sex":"any","notes":"One-shot recall at 12 months. Schedule event 4 (MMR 1 + Prevenar 13 + Hib). Fires weekly off date_of_birth + target 12-month window."}'::jsonb,
 NULL,
 'Kia ora, {first_name} is due their 12-month immunisations incl. MMR. 20 min. Book: {booking_link}',
 'Pēpi {first_name}''s 12-month immunisations are due',
 'Kia ora,

Pēpi {first_name} is due their 12-month immunisations — including the first dose of MMR which protects against measles. With measles outbreaks happening, it is really important to get this one on time.

Please book a 20-minute nurse appointment: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Book 20-min nurse immunisation slot (MMR 1 + Prevenar 13 + Hib)',
 'pho_qi_childhood_imms'),

-- 13. COPD annual review
('copd-annual-review',
 'COPD annual review',
 'chronic_disease',
 '{"sex":"any","required_diagnoses":["copd"],"notes":"Annual structured review per LTC care plan: spirometry (where available), COPD assessment test (CAT), inhaler technique, exacerbation count, pulmonary rehab referral, smoking status, flu/pneumococcal status."}'::jsonb,
 12,
 'Kia ora {first_name}, your annual COPD review is due with our nurse. Free, 30 min. Book: {booking_link}',
 'Your annual COPD check is due',
 'Kia ora {first_name},

Your annual COPD review is due at {practice_name}. This is a 30-minute appointment with the nurse and covers:

- A quick breathing test
- How your inhalers are working for you
- Any flare-ups you have had this year
- Flu + pneumococcal vaccine status
- A short written plan for what to do if your breathing gets worse

The appointment is free.

Book here: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Book 30-min nurse COPD review (spirometry + CAT + inhaler check + action plan)',
 'pho_qi_copd_review'),

-- 14. Asthma annual review
('asthma-annual-review',
 'Asthma annual review',
 'chronic_disease',
 '{"sex":"any","required_diagnoses":["asthma"],"notes":"Annual structured review per LTC care plan: asthma control test (ACT), inhaler technique, exacerbation count, written action plan, smoking status."}'::jsonb,
 12,
 'Kia ora {first_name}, your annual asthma review + action plan is due. 20 min with the nurse. Book: {booking_link}',
 'Your annual asthma check is due',
 'Kia ora {first_name},

Your annual asthma review is due at {practice_name}. This is a 20-minute appointment with the nurse to check:

- How your asthma has been this year
- Your inhaler technique
- Update or create your written asthma action plan

The appointment is free.

Book here: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Book 20-min nurse asthma review (ACT + inhaler technique + written action plan)',
 'pho_qi_asthma_review'),

-- 15. Driver medical 75+
('driver-medical-75-plus',
 'Driver medical — 75 and over',
 'medical',
 '{"min_age_years":75,"sex":"any","notes":"NZTA driver medical certificate. Required at 75, 80, then every 2 years. TODO: patients.driver_licence_flag (or equivalent) not verified — matcher currently relies on age band only; practice should manually exclude non-drivers."}'::jsonb,
 24,
 'Kia ora {first_name}, your NZTA driver medical is due. 30 min appointment, licence fee applies. Book: {booking_link}',
 'Your NZTA driver medical is due',
 'Kia ora {first_name},

NZTA requires a driver medical certificate at age 75, 80, and every 2 years from then on. Yours is due.

The appointment is 30 minutes with a GP and includes a vision check, basic cognitive screen, and a review of any health conditions that may affect your driving. Please bring your glasses (if you wear them) and a list of your current medicines.

A fee applies (not funded by ACC or PHO); we can confirm the current cost when you book.

Book here: {booking_link}

Ngā mihi,
The team at {practice_name}',
 'Book 30-min GP driver-medical appointment; collect fee; issue DL9 certificate',
 NULL);

COMMIT;
