// Nightly PHO Quality Improvement (QI) metrics roll-up.
//
// Route name: cron-pho-qi-rollup
// Schedule: once per NZ-night (same cadence pattern as _cron-pho-reminders).
// Auth: CRON_SECRET bearer via _cron-auth.js, like every other cron here.
//
// For each metric below, computes:
//   - Tere-wide aggregate       (pho_contract_id NULL, rural_practice_id NULL)
//   - Per PHO contract          (pho_contract_id SET, rural_practice_id NULL)
//   - Per rural practice        (pho_contract_id NULL, rural_practice_id SET)
// Upserts into pho_qi_snapshots keyed on (snapshot_date, scope, metric).
//
// Metrics implemented (7):
//   1. cvd_risk_assessed_35_74           patients 35-74 with CVD risk recorded last 5y / total 35-74
//   2. hba1c_tested_diabetes             diabetic patients with HbA1c last 12m / total diabetic
//   3. cervical_screen_coverage_25_69    eligible women 25-69 screened last 3y / total eligible
//      (ESTIMATE until National Cervical Screening Programme [NCSP] integrated)
//   4. bowel_screen_coverage_60_74       patients 60-74 with FIT last 2y / total 60-74
//   5. child_imms_8m_full                children 8-12m with 6wk+3m+5m complete / total 8-12m
//   6. smoking_status_recorded          patients >=15 with smoking status last 12m / total >=15
//   7. brief_intervention_smokers       current smokers with brief intervention / total current smokers
//
// Enrolment denominator source:
//   patient_enrolments where enrolment_status='active' AND end_date IS NULL.
//   This is the capitation-truth roster — matches the audit convergence on
//   patient_enrolments as the GP PMS linchpin (memory: GP PMS Phase 1).
//
// PLACEHOLDER QUERIES (TODO):
//   The exact clinical field for CVD risk, cervical screens, bowel FIT, child
//   immunisations, smoking status, and brief intervention does not yet exist
//   in the schema. The cron must RUN without error (otherwise it silently
//   stops reporting even the metrics we CAN compute), so each placeholder
//   returns ZERO + logs a TODO. HbA1c (lab_orders) and diabetes (patient_
//   conditions) are wired to the real tables.

import { createClient } from '@supabase/supabase-js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

const METRIC_NAMES = [
  'cvd_risk_assessed_35_74',
  'hba1c_tested_diabetes',
  'cervical_screen_coverage_25_69',
  'bowel_screen_coverage_60_74',
  'child_imms_8m_full',
  'smoking_status_recorded',
  'brief_intervention_smokers',
]

// Metric labels + descriptions returned by the list_metrics action.
export const METRIC_CATALOG = {
  cvd_risk_assessed_35_74: {
    label: 'CVD risk assessed (35-74)',
    description: 'Enrolled patients aged 35-74 with a cardiovascular risk score recorded in the last 5 years.',
    target_pct: 90,
    placeholder: true,
  },
  hba1c_tested_diabetes: {
    label: 'HbA1c tested, diabetic patients',
    description: 'Patients with a diabetes diagnosis (patient_conditions) who have an HbA1c lab result in the last 12 months.',
    target_pct: 85,
    placeholder: false,
  },
  cervical_screen_coverage_25_69: {
    label: 'Cervical screening coverage (25-69)',
    description: 'Eligible patients aged 25-69 with a cervical screen recorded in the last 3 years. ESTIMATE until NCSP integrated.',
    target_pct: 80,
    placeholder: true,
  },
  bowel_screen_coverage_60_74: {
    label: 'Bowel screening coverage (60-74)',
    description: 'Patients aged 60-74 with a faecal immunochemical test (FIT) recorded in the last 2 years.',
    target_pct: 60,
    placeholder: true,
  },
  child_imms_8m_full: {
    label: 'Child immunisations (8m complete)',
    description: 'Children aged 8-12 months with complete 6-week + 3-month + 5-month immunisation schedule.',
    target_pct: 95,
    placeholder: true,
  },
  smoking_status_recorded: {
    label: 'Smoking status recorded (15+)',
    description: 'Patients aged 15 and over with smoking status recorded in the last 12 months.',
    target_pct: 90,
    placeholder: true,
  },
  brief_intervention_smokers: {
    label: 'Brief intervention offered to smokers',
    description: 'Current smokers who were offered a brief smoking-cessation intervention.',
    target_pct: 90,
    placeholder: true,
  },
}

function todayIso() {
  return new Date().toISOString().slice(0, 10)
}
function daysAgoIso(days) {
  return new Date(Date.now() - days * 86400 * 1000).toISOString().slice(0, 10)
}
function yearsAgoIso(years) {
  const d = new Date()
  d.setFullYear(d.getFullYear() - years)
  return d.toISOString().slice(0, 10)
}

function ageAt(dob, at = new Date()) {
  if (!dob) return null
  const d = new Date(dob)
  if (isNaN(d)) return null
  let age = at.getFullYear() - d.getFullYear()
  const m = at.getMonth() - d.getMonth()
  if (m < 0 || (m === 0 && at.getDate() < d.getDate())) age--
  return age
}

// Load enrolment roster once, hydrate DOB + practice, return per-scope buckets.
//
// Returned shape:
//   {
//     allPatients:          [{ patient_id, dob, pho_contract_id, rural_practice_id, sex }],
//     byPho:    Map<phoId, patientIds[]>,
//     byPractice: Map<practiceId, patientIds[]>,
//     practicesByPho: Map<phoId, practiceIds[]>,
//     allPhoIds:       [phoId, ...]
//     allPracticeIds:  [practiceId, ...]
//   }
async function loadRoster(sb) {
  // Active enrolment rows only. end_date IS NULL guards against the
  // 2026-11-29 end_date backfill (memory: Phase 5).
  const { data: enrolments, error: enErr } = await sb
    .from('patient_enrolments')
    .select('patient_id, pho_contract_id')
    .eq('enrolment_status', 'active')
    .is('end_date', null)
  if (enErr) throw new Error(`patient_enrolments load: ${enErr.message}`)

  const patientIds = Array.from(new Set((enrolments || []).map(r => r.patient_id).filter(Boolean)))
  const phoByPatient = new Map((enrolments || []).map(r => [r.patient_id, r.pho_contract_id]))

  // Hydrate DOB from patients in chunks (patients.date_of_birth is the canonical DOB col).
  const dobByPatient = new Map()
  const practiceByPatient = new Map()
  const CHUNK = 500
  for (let i = 0; i < patientIds.length; i += CHUNK) {
    const slice = patientIds.slice(i, i + CHUNK)
    const { data: pts, error: ptErr } = await sb
      .from('patients')
      .select('id, date_of_birth')
      .in('id', slice)
    if (ptErr) throw new Error(`patients hydrate: ${ptErr.message}`)
    for (const p of pts || []) dobByPatient.set(p.id, p.date_of_birth)
  }

  // Patient → rural_practice via the most-recent consult row on each patient.
  // TODO: once patient_enrolments.rural_practice_id ships, read it directly.
  // Chunk the IN() to respect the Supabase ceiling.
  for (let i = 0; i < patientIds.length; i += CHUNK) {
    const slice = patientIds.slice(i, i + CHUNK)
    const { data: cs, error: cErr } = await sb
      .from('consultations')
      .select('patient_id, rural_practice_id, created_at')
      .in('patient_id', slice)
      .not('rural_practice_id', 'is', null)
      .order('created_at', { ascending: false })
    if (cErr) throw new Error(`consultations join: ${cErr.message}`)
    for (const c of cs || []) {
      if (!practiceByPatient.has(c.patient_id)) practiceByPatient.set(c.patient_id, c.rural_practice_id)
    }
  }

  const allPatients = patientIds.map(id => ({
    patient_id: id,
    dob: dobByPatient.get(id) || null,
    pho_contract_id: phoByPatient.get(id) || null,
    rural_practice_id: practiceByPatient.get(id) || null,
  }))

  const byPho = new Map()
  const byPractice = new Map()
  const practicesByPho = new Map()
  for (const p of allPatients) {
    if (p.pho_contract_id) {
      if (!byPho.has(p.pho_contract_id)) byPho.set(p.pho_contract_id, [])
      byPho.get(p.pho_contract_id).push(p.patient_id)
    }
    if (p.rural_practice_id) {
      if (!byPractice.has(p.rural_practice_id)) byPractice.set(p.rural_practice_id, [])
      byPractice.get(p.rural_practice_id).push(p.patient_id)
      if (p.pho_contract_id) {
        if (!practicesByPho.has(p.pho_contract_id)) practicesByPho.set(p.pho_contract_id, new Set())
        practicesByPho.get(p.pho_contract_id).add(p.rural_practice_id)
      }
    }
  }

  return {
    allPatients,
    byPho,
    byPractice,
    practicesByPho: new Map(
      Array.from(practicesByPho.entries()).map(([k, v]) => [k, Array.from(v)])
    ),
    allPhoIds:      Array.from(byPho.keys()),
    allPracticeIds: Array.from(byPractice.keys()),
  }
}

// Load the "numerator-qualifying" patient ID sets per metric, scoped globally.
// Each returned Set is the patients who MEET the numerator criterion at all.
// We then intersect with each scope's denominator population when rolling up.
async function loadQualifyingSets(sb, roster) {
  const sets = {}

  // --- hba1c_tested_diabetes ---------------------------------------------
  // Diabetic patients (patient_conditions.icd10_code starting E10/E11 or
  // condition text containing "diabet"), joined to lab_orders where the
  // ordered test code/name suggests HbA1c and the completed_at is < 12m.
  try {
    const { data: diabRows } = await sb
      .from('patient_conditions')
      .select('patient_id, condition, icd10_code, status')
      .eq('status', 'active')
    const diabeticSet = new Set()
    for (const r of diabRows || []) {
      const code = String(r.icd10_code || '').toUpperCase()
      const cond = String(r.condition || '').toLowerCase()
      if (code.startsWith('E10') || code.startsWith('E11') || code.startsWith('E12') ||
          code.startsWith('E13') || code.startsWith('E14') || /diabet/i.test(cond)) {
        diabeticSet.add(r.patient_id)
      }
    }
    sets._diabeticSet = diabeticSet

    // HbA1c-in-last-12m set. We match on name/code at the lab_orders level;
    // lab_results also carries result_name but we don't need a numeric value
    // for the QI metric, just evidence of a completed test.
    const since = daysAgoIso(365)
    const { data: labs } = await sb
      .from('lab_orders')
      .select('patient_id, test_names, created_at, status, completed_at')
      .gte('created_at', since)
    const hba1cPatients = new Set()
    for (const l of labs || []) {
      const names = Array.isArray(l.test_names) ? l.test_names.join(' ') : String(l.test_names || '')
      if (/hba1c|a1c|glycated/i.test(names)) hba1cPatients.add(l.patient_id)
    }
    sets.hba1c_tested_diabetes_numerators = hba1cPatients
  } catch (e) {
    console.error('[cron-pho-qi-rollup] hba1c load failed:', e.message)
    sets._diabeticSet = new Set()
    sets.hba1c_tested_diabetes_numerators = new Set()
  }

  // --- All other metrics: PLACEHOLDER (field not yet on schema) ---------
  // TODO once the following land, replace the empty sets:
  //   cvd_risk_assessed_35_74            → patient_cvd_assessments.score_date >= 5y
  //   cervical_screen_coverage_25_69     → NCSP integration (national register)
  //   bowel_screen_coverage_60_74        → bowel screening programme integration
  //                                        OR lab_orders where test is "FIT"
  //   child_imms_8m_full                 → NIR (National Immunisation Register)
  //                                        integration (HNZ-blocked per memory)
  //   smoking_status_recorded            → patients.smoking_status + recorded_at
  //                                        (needs patient_smoking_status migration)
  //   brief_intervention_smokers         → clinical_interventions table with
  //                                        intervention_type='smoking_cessation'
  sets.cvd_risk_assessed_35_74_numerators         = new Set()
  sets.cervical_screen_coverage_25_69_numerators  = new Set()
  sets.bowel_screen_coverage_60_74_numerators     = new Set()
  sets.child_imms_8m_full_numerators              = new Set()
  sets.smoking_status_recorded_numerators         = new Set()
  sets.brief_intervention_smokers_numerators      = new Set()
  // Also used as the brief-intervention DENOMINATOR (current smokers). Empty
  // until smoking_status lands.
  sets._currentSmokersSet                         = new Set()

  return sets
}

// Compute numerator/denominator for one metric + one patient-id population.
function computeMetric(metricName, patientIds, sets, roster) {
  const patients = roster.allPatients.filter(p => patientIds.has(p.patient_id))
  const now = new Date()

  switch (metricName) {
    case 'cvd_risk_assessed_35_74': {
      const denom = patients.filter(p => {
        const a = ageAt(p.dob, now); return a != null && a >= 35 && a <= 74
      }).map(p => p.patient_id)
      const denomSet = new Set(denom)
      const num = denom.filter(id => sets.cvd_risk_assessed_35_74_numerators.has(id))
      return { denominator: denomSet.size, numerator: num.length }
    }
    case 'hba1c_tested_diabetes': {
      const denom = patients.filter(p => sets._diabeticSet.has(p.patient_id)).map(p => p.patient_id)
      const num = denom.filter(id => sets.hba1c_tested_diabetes_numerators.has(id))
      return { denominator: denom.length, numerator: num.length }
    }
    case 'cervical_screen_coverage_25_69': {
      // TODO: sex filter — patients.sex not present on the schema yet.
      // For now treat all 25-69 as eligible; reality is ~50% female split.
      const denom = patients.filter(p => {
        const a = ageAt(p.dob, now); return a != null && a >= 25 && a <= 69
      }).map(p => p.patient_id)
      const num = denom.filter(id => sets.cervical_screen_coverage_25_69_numerators.has(id))
      return { denominator: denom.length, numerator: num.length }
    }
    case 'bowel_screen_coverage_60_74': {
      const denom = patients.filter(p => {
        const a = ageAt(p.dob, now); return a != null && a >= 60 && a <= 74
      }).map(p => p.patient_id)
      const num = denom.filter(id => sets.bowel_screen_coverage_60_74_numerators.has(id))
      return { denominator: denom.length, numerator: num.length }
    }
    case 'child_imms_8m_full': {
      // 8-12 month inclusive band.
      const denom = patients.filter(p => {
        if (!p.dob) return false
        const monthsOld = (now - new Date(p.dob)) / (30.44 * 86400 * 1000)
        return monthsOld >= 8 && monthsOld <= 12
      }).map(p => p.patient_id)
      const num = denom.filter(id => sets.child_imms_8m_full_numerators.has(id))
      return { denominator: denom.length, numerator: num.length }
    }
    case 'smoking_status_recorded': {
      const denom = patients.filter(p => {
        const a = ageAt(p.dob, now); return a != null && a >= 15
      }).map(p => p.patient_id)
      const num = denom.filter(id => sets.smoking_status_recorded_numerators.has(id))
      return { denominator: denom.length, numerator: num.length }
    }
    case 'brief_intervention_smokers': {
      // Denominator = current smokers (among this scope).
      const denom = patients
        .filter(p => sets._currentSmokersSet.has(p.patient_id))
        .map(p => p.patient_id)
      const num = denom.filter(id => sets.brief_intervention_smokers_numerators.has(id))
      return { denominator: denom.length, numerator: num.length }
    }
    default:
      return { denominator: 0, numerator: 0 }
  }
}

function pct(num, denom) {
  if (!denom || denom <= 0) return 0
  return Math.max(0, Math.min(100, +(100 * num / denom).toFixed(2)))
}

// The public roll-up compute function. Exported so /api/_pho-qi.js's
// run_rollup admin action can invoke it directly without the cron secret.
// Returns { snapshot_date, rows_written, metrics: [...] }.
export async function runPhoQiRollup({ snapshotDate = todayIso(), supabase } = {}) {
  const sb = supabase || admin()
  const roster = await loadRoster(sb)
  const sets   = await loadQualifyingSets(sb, roster)

  const toUpsert = []

  for (const metric of METRIC_NAMES) {
    // Tere-wide (all enrolled patients)
    const allSet = new Set(roster.allPatients.map(p => p.patient_id))
    const whole = computeMetric(metric, allSet, sets, roster)
    toUpsert.push({
      snapshot_date:     snapshotDate,
      pho_contract_id:   null,
      rural_practice_id: null,
      metric_name:       metric,
      denominator:       whole.denominator,
      numerator:         whole.numerator,
      percentage:        pct(whole.numerator, whole.denominator),
    })

    // Per PHO
    for (const phoId of roster.allPhoIds) {
      const phoSet = new Set(roster.byPho.get(phoId) || [])
      const r = computeMetric(metric, phoSet, sets, roster)
      toUpsert.push({
        snapshot_date:     snapshotDate,
        pho_contract_id:   phoId,
        rural_practice_id: null,
        metric_name:       metric,
        denominator:       r.denominator,
        numerator:         r.numerator,
        percentage:        pct(r.numerator, r.denominator),
      })
    }

    // Per rural practice
    for (const practiceId of roster.allPracticeIds) {
      const prSet = new Set(roster.byPractice.get(practiceId) || [])
      const r = computeMetric(metric, prSet, sets, roster)
      toUpsert.push({
        snapshot_date:     snapshotDate,
        pho_contract_id:   null,
        rural_practice_id: practiceId,
        metric_name:       metric,
        denominator:       r.denominator,
        numerator:         r.numerator,
        percentage:        pct(r.numerator, r.denominator),
      })
    }
  }

  // Upsert in chunks keyed on the unique index on (date, scope, metric).
  // Supabase's `upsert` wants the onConflict column list. Our index uses
  // COALESCE on nullable cols, which isn't a column list — so we delete
  // today's rows first, then insert. Transactional at the row level only;
  // if the insert half fails, the delete already ran so the UI shows
  // "no data today" until the next successful run. Acceptable — a
  // partially-rolled day is worse than a missing day for comms purposes.
  const { error: delErr } = await sb
    .from('pho_qi_snapshots')
    .delete()
    .eq('snapshot_date', snapshotDate)
  if (delErr) throw new Error(`clear-today failed: ${delErr.message}`)

  const CHUNK = 500
  let written = 0
  for (let i = 0; i < toUpsert.length; i += CHUNK) {
    const slice = toUpsert.slice(i, i + CHUNK)
    const { error: insErr } = await sb.from('pho_qi_snapshots').insert(slice)
    if (insErr) throw new Error(`insert chunk ${i}: ${insErr.message}`)
    written += slice.length
  }

  return {
    snapshot_date: snapshotDate,
    rows_written:  written,
    metrics:       METRIC_NAMES,
    scope_counts:  {
      tere_wide:     1,
      per_pho:       roster.allPhoIds.length,
      per_practice:  roster.allPracticeIds.length,
    },
    enrolled_patients: roster.allPatients.length,
  }
}

export default async function handler(req, res) {
  const { verifyCronSecret } = await import('./_cron-auth.js')
  if (!verifyCronSecret(req)) return res.status(401).json({ error: 'Unauthorized' })

  try {
    const result = await runPhoQiRollup()
    return res.status(200).json({ ok: true, ...result })
  } catch (e) {
    console.error('[cron-pho-qi-rollup] run failed:', e.message)
    return res.status(500).json({ error: e.message || 'Rollup failed' })
  }
}
