-- 2026-12-12 — Drug interactions + allergen class check.
--
-- Backs the prescribing-safety banner surfaced in PrescribeModal (wired in
-- the integration pass; this migration is self-contained so it can land
-- first and be smoke-tested from AdminDrugInteractions.jsx + the
-- /api/drug-interaction-check endpoint independently).
--
-- Two tables:
--   drug_interactions   — curated pair-wise interaction database.
--   allergen_classes    — maps a drug name to its class + cross-reactive
--                         classes so a patient recorded as "penicillin"
--                         allergic gets flagged on amoxicillin, cefuroxime
--                         (partial cross-react), etc.
--
-- Seed sources: NIH DailyMed + RxNorm RxTerms + MedSafe NZ Data Sheets
-- summary. Scope is intentionally narrow — top ~30 clinically significant
-- pairs that an acute / GP telehealth prescribing surface will hit most
-- often, rather than a full pharmacopeia import. The table is designed so
-- the admin viewer (AdminDrugInteractions.jsx) can add / edit / delete
-- rows as evidence changes, without a schema migration.
--
-- Drug names are stored lowercase + trimmed. The /api check endpoint
-- normalises both sides before comparing. Combination products are keyed
-- on the active-ingredient name the clinician is most likely to type (e.g.
-- "amoxicillin+clavulanate" is matched on "amoxicillin" — the allergen
-- table does the beta-lactam fan-out).
--
-- Severity semantics (used by DrugInteractionWarningBanner.jsx):
--   contraindicated  — hard red, blocks prescribe by default
--   major            — amber, requires explicit acknowledgement tick
--   moderate         — yellow, informational, does not block
--   minor            — grey, informational only

BEGIN;

CREATE TABLE IF NOT EXISTS drug_interactions (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  drug_a       TEXT        NOT NULL,
  drug_b       TEXT        NOT NULL,
  severity     TEXT        NOT NULL
                 CHECK (severity IN ('contraindicated', 'major', 'moderate', 'minor')),
  description  TEXT        NOT NULL,
  management   TEXT        NOT NULL DEFAULT '',
  source       TEXT        NOT NULL DEFAULT 'NIH DailyMed',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS drug_interactions_drug_a_idx ON drug_interactions (drug_a);
CREATE INDEX IF NOT EXISTS drug_interactions_drug_b_idx ON drug_interactions (drug_b);

CREATE TABLE IF NOT EXISTS allergen_classes (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  drug_name           TEXT        NOT NULL UNIQUE,
  drug_class          TEXT        NOT NULL,
  cross_react_classes TEXT[]      NOT NULL DEFAULT ARRAY[]::TEXT[],
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS allergen_classes_class_idx ON allergen_classes (drug_class);

-- ─── Seed: drug_interactions ──────────────────────────────────────────────
-- 32 clinically-significant pairs. Ordered loosely by severity. Lowercase
-- drug names + conservative wording so a GP opening the banner can
-- immediately see the action.

INSERT INTO drug_interactions (drug_a, drug_b, severity, description, management, source) VALUES
  -- Warfarin — bleeding axis
  ('warfarin',    'ibuprofen',       'major',           'NSAIDs increase bleeding risk with warfarin (platelet inhibition + GI mucosal injury).',           'Avoid. Use paracetamol for analgesia. If NSAID unavoidable, add PPI + check INR within 3-5 days.', 'NIH DailyMed'),
  ('warfarin',    'naproxen',        'major',           'NSAIDs increase bleeding risk with warfarin.',                                                     'Avoid. Use paracetamol. If unavoidable, add PPI + monitor INR.', 'NIH DailyMed'),
  ('warfarin',    'diclofenac',      'major',           'NSAIDs increase bleeding risk with warfarin.',                                                     'Avoid. Use paracetamol. If unavoidable, add PPI + monitor INR.', 'NIH DailyMed'),
  ('warfarin',    'aspirin',         'major',           'Dual antiplatelet + anticoagulant increases major bleeding risk.',                                 'Only combine on specialist advice (eg. mechanical valve). Review INR + bleeding signs weekly.', 'NIH DailyMed'),
  ('warfarin',    'amiodarone',      'major',           'Amiodarone potentiates warfarin via CYP2C9 inhibition. INR can double within 1-3 weeks.',          'Reduce warfarin dose by 30-50% on starting amiodarone. Check INR at 3-5 days, weekly for 4 weeks.', 'NIH DailyMed'),
  ('warfarin',    'trimethoprim',    'major',           'Trimethoprim/sulfamethoxazole displaces warfarin from protein binding and inhibits CYP2C9.',        'Avoid where possible. If needed, reduce warfarin dose and check INR at 3 days.', 'NIH DailyMed'),
  ('warfarin',    'metronidazole',   'major',           'Metronidazole inhibits warfarin metabolism, increasing INR within days.',                           'Consider warfarin dose reduction. Check INR at 3-5 days.', 'NIH DailyMed'),
  ('warfarin',    'ciprofloxacin',   'major',           'Ciprofloxacin inhibits warfarin metabolism; variable but real INR rise.',                           'Check INR 3-5 days after start. Consider dose reduction if INR already therapeutic.', 'NIH DailyMed'),
  ('warfarin',    'erythromycin',    'moderate',        'Macrolides moderately increase warfarin effect via CYP3A4 inhibition.',                             'Monitor INR 3-5 days after start.', 'NIH DailyMed'),

  -- Serotonin syndrome axis
  ('ssri',        'tramadol',        'major',           'SSRIs + tramadol raise risk of serotonin syndrome (agitation, clonus, hyperthermia, autonomic instability).', 'Avoid combination. If tramadol essential, warn patient about symptoms and keep course short.', 'NIH DailyMed'),
  ('sertraline',  'tramadol',        'major',           'Serotonin syndrome risk when combining SSRI with tramadol.',                                       'Avoid; consider paracetamol/codeine instead. Warn patient of symptoms.', 'NIH DailyMed'),
  ('fluoxetine',  'tramadol',        'major',           'Serotonin syndrome risk when combining SSRI with tramadol. Fluoxetine long half-life persists after stopping.', 'Avoid. Use alternative analgesia.', 'NIH DailyMed'),
  ('citalopram',  'tramadol',        'major',           'Serotonin syndrome risk when combining SSRI with tramadol.',                                       'Avoid; use alternative analgesia.', 'NIH DailyMed'),
  ('ssri',        'maoi',            'contraindicated', 'MAOI + SSRI combination causes life-threatening serotonin syndrome.',                              'Contraindicated. Wash out MAOI for 14 days before SSRI; 5 weeks for fluoxetine before MAOI.', 'NIH DailyMed'),
  ('sumatriptan', 'ssri',            'moderate',        'Mild serotonin syndrome risk when triptan combined with SSRI.',                                    'Counsel patient on symptoms; routine co-prescription is accepted.', 'NIH DailyMed'),

  -- Statin + macrolide / fibrate axis
  ('simvastatin', 'clarithromycin',  'contraindicated', 'Clarithromycin strongly inhibits CYP3A4; simvastatin levels rise massively (rhabdomyolysis risk).',  'Suspend simvastatin during clarithromycin course, or switch antibiotic.', 'NIH DailyMed'),
  ('simvastatin', 'erythromycin',    'major',           'Erythromycin inhibits CYP3A4; raises simvastatin / atorvastatin levels.',                           'Suspend statin during course, or switch antibiotic to amoxicillin/doxycycline.', 'NIH DailyMed'),
  ('atorvastatin','clarithromycin',  'major',           'Clarithromycin raises atorvastatin levels — myopathy risk.',                                       'Limit atorvastatin to 20 mg while on clarithromycin, or switch antibiotic.', 'NIH DailyMed'),
  ('simvastatin', 'gemfibrozil',     'contraindicated', 'Gemfibrozil + simvastatin markedly increases rhabdomyolysis risk.',                                 'Avoid combination. Use fenofibrate if a fibrate is needed.', 'NIH DailyMed'),

  -- ACE / renal / potassium axis
  ('lisinopril',  'spironolactone',  'major',           'ACE inhibitor + potassium-sparing diuretic can cause severe hyperkalaemia.',                        'Check U&E within 1 week of starting or increasing. Avoid in CKD stage 4-5.', 'NIH DailyMed'),
  ('enalapril',   'spironolactone',  'major',           'ACE inhibitor + potassium-sparing diuretic can cause severe hyperkalaemia.',                        'Check U&E within 1 week. Avoid in advanced CKD.', 'NIH DailyMed'),
  ('lisinopril',  'potassium',       'major',           'ACE inhibitor + potassium supplement risks hyperkalaemia.',                                         'Avoid routine potassium supplementation. Check U&E if combined.', 'NIH DailyMed'),
  ('lithium',     'ibuprofen',       'major',           'NSAIDs reduce renal lithium clearance; toxicity risk.',                                             'Avoid NSAIDs. If unavoidable, check lithium level at 5-7 days.', 'NIH DailyMed'),
  ('lithium',     'lisinopril',      'major',           'ACE inhibitors reduce renal lithium clearance.',                                                    'Check lithium level at 1 week after start / dose change.', 'NIH DailyMed'),

  -- Metformin + contrast
  ('metformin',   'iodinated contrast', 'major',        'Iodinated IV contrast + metformin risks contrast-induced AKI and lactic acidosis.',                 'Withhold metformin on day of contrast + 48h after. Check creatinine before restart.', 'NIH DailyMed'),

  -- Digoxin axis
  ('digoxin',     'verapamil',       'major',           'Verapamil raises digoxin levels (P-gp inhibition) and adds AV-node block.',                         'Reduce digoxin dose by ~50% and check level + ECG at 1 week.', 'NIH DailyMed'),
  ('digoxin',     'amiodarone',      'major',           'Amiodarone raises digoxin levels; AV block risk.',                                                  'Reduce digoxin dose by 50% and check level at 1 week.', 'NIH DailyMed'),
  ('digoxin',     'clarithromycin',  'moderate',        'Macrolides raise digoxin levels.',                                                                  'Check digoxin level mid-course if prolonged antibiotic.', 'NIH DailyMed'),

  -- Methotrexate axis
  ('methotrexate','trimethoprim',    'contraindicated', 'Trimethoprim + methotrexate causes severe bone marrow suppression (additive antifolate).',           'Avoid. Use non-antifolate antibiotic (eg. nitrofurantoin for UTI).', 'NIH DailyMed'),
  ('methotrexate','ibuprofen',       'major',           'NSAIDs reduce methotrexate clearance; myelosuppression / mucositis risk.',                           'Advise patient to avoid NSAIDs while on methotrexate. Use paracetamol.', 'NIH DailyMed'),

  -- Carbamazepine + CYP3A4 inhibitor
  ('carbamazepine','erythromycin',   'major',           'Erythromycin inhibits carbamazepine metabolism — toxicity (ataxia, nausea, diplopia).',             'Avoid or reduce carbamazepine dose and warn patient of symptoms.', 'NIH DailyMed'),

  -- Beta-blocker + rate-limiting calcium-channel blocker
  ('verapamil',   'metoprolol',      'major',           'Non-dihydropyridine CCB + beta-blocker can cause severe bradycardia / heart block / heart failure.', 'Avoid combination outside specialist cardiology input.', 'NIH DailyMed'),
  ('diltiazem',   'metoprolol',      'moderate',        'Additive AV-node and negative-inotropic effects.',                                                  'Use with caution. Monitor HR + for signs of heart failure.', 'NIH DailyMed'),

  -- Codeine ultrarapid / respiratory depression
  ('codeine',     'tramadol',        'moderate',        'Both are opioids metabolised by CYP2D6; additive respiratory depression + overlapping efficacy.',    'Do not co-prescribe. Pick one.', 'NIH DailyMed')
ON CONFLICT DO NOTHING;


-- ─── Seed: allergen_classes ───────────────────────────────────────────────
-- Common drugs mapped to their class, plus any cross-reactive classes the
-- prescribing banner should fan out to when the patient is recorded as
-- allergic to the drug or the class itself (eg. patient allergy entry of
-- "penicillin" matches drug_name=penicillin AND any drug whose class is
-- beta-lactam / cephalosporin / carbapenem via the cross-reactive fan-out
-- logic in /api/drug-interaction-check).

INSERT INTO allergen_classes (drug_name, drug_class, cross_react_classes) VALUES
  -- Beta-lactam family
  ('penicillin',          'beta-lactam',     ARRAY['beta-lactam', 'cephalosporin', 'carbapenem']),
  ('amoxicillin',         'beta-lactam',     ARRAY['beta-lactam', 'cephalosporin', 'carbapenem']),
  ('ampicillin',          'beta-lactam',     ARRAY['beta-lactam', 'cephalosporin', 'carbapenem']),
  ('flucloxacillin',      'beta-lactam',     ARRAY['beta-lactam', 'cephalosporin', 'carbapenem']),
  ('cefalexin',           'cephalosporin',   ARRAY['beta-lactam', 'cephalosporin']),
  ('cefuroxime',          'cephalosporin',   ARRAY['beta-lactam', 'cephalosporin']),
  ('ceftriaxone',         'cephalosporin',   ARRAY['beta-lactam', 'cephalosporin']),
  ('meropenem',           'carbapenem',      ARRAY['beta-lactam', 'carbapenem']),

  -- Sulfa family
  ('sulfamethoxazole',    'sulfa',           ARRAY['sulfa']),
  ('trimethoprim',        'antifolate',      ARRAY['antifolate']),
  ('sulfasalazine',       'sulfa',           ARRAY['sulfa']),

  -- Macrolides
  ('erythromycin',        'macrolide',       ARRAY['macrolide']),
  ('clarithromycin',      'macrolide',       ARRAY['macrolide']),
  ('azithromycin',        'macrolide',       ARRAY['macrolide']),

  -- Fluoroquinolones
  ('ciprofloxacin',       'fluoroquinolone', ARRAY['fluoroquinolone']),
  ('norfloxacin',         'fluoroquinolone', ARRAY['fluoroquinolone']),

  -- Tetracyclines
  ('doxycycline',         'tetracycline',    ARRAY['tetracycline']),
  ('tetracycline',        'tetracycline',    ARRAY['tetracycline']),

  -- NSAIDs
  ('ibuprofen',           'nsaid',           ARRAY['nsaid']),
  ('naproxen',            'nsaid',           ARRAY['nsaid']),
  ('diclofenac',          'nsaid',           ARRAY['nsaid']),
  ('celecoxib',           'cox2-nsaid',      ARRAY['nsaid', 'sulfa']),
  ('aspirin',             'salicylate',      ARRAY['salicylate', 'nsaid']),

  -- Opioids
  ('codeine',             'opioid',          ARRAY['opioid']),
  ('tramadol',            'opioid',          ARRAY['opioid']),
  ('morphine',            'opioid',          ARRAY['opioid']),
  ('oxycodone',           'opioid',          ARRAY['opioid']),

  -- Statins
  ('simvastatin',         'statin',          ARRAY['statin']),
  ('atorvastatin',        'statin',          ARRAY['statin']),
  ('rosuvastatin',        'statin',          ARRAY['statin']),

  -- ACE inhibitors / ARBs
  ('lisinopril',          'ace-inhibitor',   ARRAY['ace-inhibitor']),
  ('enalapril',           'ace-inhibitor',   ARRAY['ace-inhibitor']),
  ('cilazapril',          'ace-inhibitor',   ARRAY['ace-inhibitor']),
  ('losartan',            'arb',             ARRAY['arb']),
  ('candesartan',         'arb',             ARRAY['arb']),

  -- Local anaesthetics (common dental declaration)
  ('lignocaine',          'amide-anaesthetic', ARRAY['amide-anaesthetic']),
  ('lidocaine',           'amide-anaesthetic', ARRAY['amide-anaesthetic'])
ON CONFLICT (drug_name) DO NOTHING;

COMMIT;
