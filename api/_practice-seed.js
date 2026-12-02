// /api/practice-seed — populate the provider sandbox with fake patients.
//
// GET  → returns { count } current practice patients visible to the provider
// POST → idempotently seeds the 3 fake patients + consultations + structured
//         history using DETERMINISTIC UUIDs per (provider, patient). Upsert
//         semantics — running it any number of times converges to the same
//         canonical state, so this doubles as the "reset sandbox" action.
//         No delete-then-reinsert dance, no unique-constraint collisions.
//
// Design:
//   - Every row is tagged is_practice=true. Practice-mode-aware endpoints
//     filter by that flag and never mix practice with real data.
//   - Patient + consultation IDs are sha1(provider.id + patient_name)
//     formatted as UUID, so re-running the seed hits the SAME row every
//     time (upsert), instead of trying to insert a new one and tripping
//     unique indexes.
//   - Consultation status is force-reset to 'waiting' on every seed so
//     the trainee's queue is always populated with fresh cases.
//   - Child tables (allergens, meds, conditions) are wiped for these
//     specific patient_ids and re-inserted so any provider-added items
//     from a previous training run are cleaned up.
//   - Names are obviously mock but realistic-sounding (see MOCK_PATIENTS).
//     Practice NHIs use PRAC prefix which is not in the HNZ NHI range.

import { createClient } from '@supabase/supabase-js'
import { createHash } from 'crypto'
import { guardProvider } from './_auth.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

// Deterministic UUID from arbitrary inputs. Same inputs → same UUID every
// time. Lets us upsert practice rows by primary key so reset === re-seed.
function detUuid(...parts) {
  const h = createHash('sha1').update(parts.join('|')).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

// Deterministic mock NHI derived from provider+patient key. Same key →
// same NHI every seed, so no unique-constraint drift.
function detNhi(providerId, patientKey) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
  const h = createHash('sha1').update(providerId + '|' + patientKey).digest()
  return 'PRAC' + chars[h[0] % 24] + chars[h[1] % 24] + chars[h[2] % 24] + chars[h[3] % 24]
}

// Shared sandbox aged-care facility. One row for all providers — the sandbox
// consult for Mavis Whitmore (the ARC resident) links here so it routes
// correctly through the aged_care bucket (api/_consult-bucket.js) and gets
// $125 overnight / $65 day pricing (api/_consultations.js server-authoritative
// enforcement). Deterministic UUID so repeated seeds upsert in place.
const SANDBOX_ARC_EMPLOYER_ID = detUuid('practice-aged-care-facility', 'global', 'v1')

async function ensureSandboxArcEmployer(supabase) {
  const fields = {
    company_name:     'Sandbox Rest Home (practice)',
    org_type:         'aged_care',
    is_active:        true,
    contact_name:     'Sandbox RN on duty',
    contact_phone:    '+6402904323427',
    site_address:     '1 Practice Lane, Sandbox, 9999',
    site_phone:       '+6402904323427',
    billing_email:    'practice.billing@example.test',
    billing_contact_name: 'Sandbox Billing',
    require_employee_match: false,
    // No slug — this facility isn't reachable via /work/[slug], only
    // via the sandbox seeder.
  }
  // Upsert by fixed id so repeated seeds don't accumulate rows.
  const { error } = await supabase.from('employers')
    .upsert({ id: SANDBOX_ARC_EMPLOYER_ID, ...fields }, { onConflict: 'id' })
  if (error) console.error('[practice-seed] sandbox ARC employer upsert failed (non-fatal):', error.message)
  return SANDBOX_ARC_EMPLOYER_ID
}

const MOCK_PATIENTS = [
  {
    key: 'aroha-mitchell',
    first_name: 'Aroha',   last_name: 'Mitchell', date_of_birth: '1984-07-05',
    // Sandbox seed phones point to Patrick's personal mobile so if any
    // outbound-call path ever slips past the sandbox guard (2026-09-20
    // incident), the ring lands on the founder rather than a stranger.
    // Server-side guard in _make-call.js + _initiate-call.js remains the
    // primary defence; this is a fallback safety net.
    phone: '+6402904323427', email: 'practice.aroha@example.test',
    complaint: 'Fatigue and dizziness for the past week. Concerned about iron levels.',
    allergens: [{ allergen: 'Penicillin', allergen_type: 'drug', reaction: 'Rash', reaction_severity: 'moderate' }],
    medications: [{ drug: 'Ferrous sulphate', dose: '325 mg', frequency: 'BD', indication: 'Iron deficiency' }],
    conditions: [{ condition: 'Iron deficiency anaemia', icd10_code: 'D50.9', status: 'active' }],
  },
  {
    key: 'david-chen',
    first_name: 'David',   last_name: 'Chen',     date_of_birth: '1969-02-18',
    phone: '+6402904323427', email: 'practice.david@example.test',
    complaint: 'Sore throat and fever for 3 days. History of tonsillitis.',
    allergens: [],
    medications: [
      { drug: 'Atorvastatin', dose: '20 mg', frequency: 'nocte', indication: 'Cholesterol' },
      { drug: 'Losartan',     dose: '50 mg', frequency: 'mane',  indication: 'Hypertension' },
    ],
    conditions: [
      { condition: 'Hypertension',                icd10_code: 'I10',   status: 'active' },
      { condition: 'Hypercholesterolaemia',       icd10_code: 'E78.0', status: 'active' },
    ],
  },
  {
    key: 'emily-thompson',
    first_name: 'Emily',   last_name: 'Thompson', date_of_birth: '1991-09-24',
    phone: '+6402904323427', email: 'practice.emily@example.test',
    complaint: 'UTI symptoms. Sixth episode this year — asks about prophylaxis.',
    allergens: [{ allergen: 'Trimethoprim', allergen_type: 'drug', reaction: 'GI upset', reaction_severity: 'mild' }],
    medications: [],
    conditions: [{ condition: 'Recurrent urinary tract infection', icd10_code: 'N39.0', status: 'active' }],
  },
  {
    // Sandbox ARC resident. Routes via SANDBOX_ARC_EMPLOYER_ID so the bucket
    // derivation in api/_consult-bucket.js returns 'aged_care_overnight' (if
    // seeded 20:00-08:00 NZT) or 'aged_care_day' (08:00-20:00 NZT). Lets a
    // UK locum restricted to aged_care_overnight see this patient overnight;
    // Patrick (no restriction) sees her any time of day.
    key: 'mavis-whitmore',
    first_name: 'Mavis',   last_name: 'Whitmore', date_of_birth: '1943-04-22',
    phone: '+6402904323427', email: 'practice.mavis@example.test',
    complaint: 'Rest-home RN requesting review — 82F resident, new-onset confusion since dinner, low-grade fever 37.9, possible UTI. Known mild dementia at baseline.',
    allergens: [],
    medications: [
      { drug: 'Paracetamol', dose: '1 g', frequency: 'QID PRN', indication: 'Analgesia' },
      { drug: 'Amlodipine',  dose: '5 mg', frequency: 'mane',    indication: 'Hypertension' },
    ],
    conditions: [
      { condition: 'Mild Alzheimer dementia', icd10_code: 'G30.0', status: 'active' },
      { condition: 'Hypertension',            icd10_code: 'I10',   status: 'active' },
      { condition: 'Recurrent UTI',           icd10_code: 'N39.0', status: 'active' },
    ],
    // ARC-specific markers — applied to the consult, not the patient row.
    is_arc:               true,
    calling_on_behalf_name: 'Jenny Reeves, RN',
    calling_on_behalf_role: 'rn',
  },
]

async function countPracticeForProvider(supabase, providerId) {
  // Count via canonical deterministic IDs so we don't rely on
  // created_by_provider_id (may not exist in every schema version).
  const ids = MOCK_PATIENTS.map(p => detUuid('practice-patient', providerId, p.key))
  const { count } = await supabase.from('patients')
    .select('id', { count: 'exact', head: true })
    .in('id', ids)
  return count || 0
}

// Idempotent seed. Same (provider, patient) always maps to the same row IDs,
// so this can be called any number of times and converges to the same state.
export async function seedPracticePatientsForProvider(supabase, provider) {
  // Upsert the shared sandbox ARC facility once per seed run. Failures are
  // non-fatal — the ARC patient still inserts; her consult just won't link to
  // the aged_care facility and will bucket as 'public' instead of
  // 'aged_care_*'. We log so a bucket-routing test that mysteriously fails
  // has a breadcrumb.
  const arcEmployerId = await ensureSandboxArcEmployer(supabase)

  const results = []
  for (const p of MOCK_PATIENTS) {
    const patientId = detUuid('practice-patient', provider.id, p.key)
    const consultId = detUuid('practice-consult', provider.id, p.key)
    const nhi = detNhi(provider.id, p.key)

    // Patient: lookup by identity → update in place if exists, else insert.
    // Avoids fighting unknown unique indexes (patients_identity_idx,
    // idx_patients_nhi_unique, etc.) that we can't hit via onConflict.
    const patientFields = {
      first_name:    p.first_name,
      last_name:     p.last_name,
      date_of_birth: p.date_of_birth,
      phone:         p.phone,
      email:         p.email,
      nhi,
      is_practice:   true,
    }
    let existingPatientId = null
    {
      const { data: existing } = await supabase.from('patients').select('id')
        .eq('first_name', p.first_name)
        .eq('last_name',  p.last_name)
        .eq('date_of_birth', p.date_of_birth)
        .eq('is_practice', true)
        .limit(1).maybeSingle()
      if (existing?.id) existingPatientId = existing.id
    }
    let usedPatientId = existingPatientId || patientId
    if (existingPatientId) {
      const { error: uErr } = await supabase.from('patients').update(patientFields).eq('id', existingPatientId)
      if (uErr) { results.push({ ok: false, name: `${p.first_name} ${p.last_name}`, error: `patient update: ${uErr.message}` }); continue }
    } else {
      // Try insert with our deterministic id. If it trips
      // created_by_provider_id, retry without.
      let { error: iErr } = await supabase.from('patients').insert({ id: patientId, ...patientFields, created_by_provider_id: provider.id })
      if (iErr?.message?.includes('created_by_provider_id')) {
        ;({ error: iErr } = await supabase.from('patients').insert({ id: patientId, ...patientFields }))
      }
      if (iErr) { results.push({ ok: false, name: `${p.first_name} ${p.last_name}`, error: `patient insert: ${iErr.message}` }); continue }
    }

    // Consultation: same treatment. Find any active practice consult for this
    // patient, update in place; else insert fresh with deterministic id.
    //
    // ARC branch: link to the shared sandbox aged_care facility so the
    // bucket derivation in api/_consult-bucket.js returns aged_care_overnight
    // (20:00-08:00 NZT) or aged_care_day (08:00-20:00 NZT), and the $125 /
    // $65 pricing in api/_consultations.js resolves correctly.
    //
    // fee_tier is deliberately NOT set here — the comment in
    // supabase/2026-11-05_aged_care_org_type.sql confirms it's a pricing-layer
    // value, not a DB column. Including it in the upsert blows up every seed
    // with "Could not find the 'fee_tier' column of 'consultations' in the
    // schema cache".
    const consultFields = {
      patient_id:         usedPatientId,
      patient_first_name: p.first_name,
      patient_last_name:  p.last_name,
      patient_dob:        p.date_of_birth,
      patient_nhi:        nhi,
      patient_phone:      p.phone,
      patient_email:      p.email,
      chief_complaint:    p.complaint,
      consultation_type:  'video',
      status:             'waiting',
      provider_id:        provider.id,
      is_practice:        true,
      cooldown_until:     null,
      employer_id:        p.is_arc ? arcEmployerId : null,
      employer_paid:      p.is_arc ? true          : false,
      employer_name:      p.is_arc ? 'Sandbox Rest Home (practice)' : null,
      calling_on_behalf_name: p.calling_on_behalf_name || null,
      calling_on_behalf_role: p.calling_on_behalf_role || null,
      // Zero out notes state on every seed so a prior training run's
      // finalised notes don't lock the editor read-only next time the
      // provider revisits the same seeded consult ID. Without this,
      // notes_finalised=true persists across upserts → NotesCompletion
      // sets disabled=true on every input → "can't edit notes in sandbox".
      notes_draft:        null,
      notes_final:        null,
      notes_finalised:    false,
      notes_finalised_at: null,
      note_finalised_by:  null,
      notes_finalised_by: null,
      note_generated_at:  null,
      completed_at:       null,
      started_at:         null,
      patient_joined_at:  null,
      ring_started_at:    null,
      outcome:            null,
      work_capacity:      null,
      return_to_work_date: null,
    }
    // Deterministic upsert on the seed's fixed consult id. Safe because
    // the unique index consultations_one_open_per_patient_idx (as of
    // 2026-09-16_sandbox_isolation.sql) is scoped to is_practice=false
    // rows only — sandbox rows can freely coexist, so we don't need
    // status-list lookup gymnastics anymore.
    //
    // Upsert semantics: any existing row with the same UUID gets its
    // status reset to 'waiting' and provider_id refreshed. Any orphans
    // from prior sessions (in whatever state) get overwritten in place.
    const { error: uErr } = await supabase.from('consultations')
      .upsert({ id: consultId, ...consultFields }, { onConflict: 'id' })
    if (uErr) { results.push({ ok: false, name: `${p.first_name} ${p.last_name}`, error: `consult upsert: ${uErr.message}` }); continue }
    const existingConsultId = consultId

    // Wipe + reseed child rows for this patient. Scoped to the used
    // patient_id (may be existing or freshly-inserted) so we never touch
    // other patients' data.
    await supabase.from('patient_allergens').delete().eq('patient_id', usedPatientId)
    await supabase.from('patient_medications').delete().eq('patient_id', usedPatientId)
    await supabase.from('patient_conditions').delete().eq('patient_id', usedPatientId)
    if (p.allergens.length) {
      await supabase.from('patient_allergens').insert(p.allergens.map(a => ({
        patient_id: usedPatientId, ...a, is_practice: true, created_by_name: 'Practice seed',
      })))
    }
    if (p.medications.length) {
      await supabase.from('patient_medications').insert(p.medications.map(m => ({
        patient_id: usedPatientId, ...m, is_active: true, is_practice: true, created_by_name: 'Practice seed',
      })))
    }
    if (p.conditions.length) {
      await supabase.from('patient_conditions').insert(p.conditions.map(c => ({
        patient_id: usedPatientId, ...c, is_practice: true, created_by_name: 'Practice seed',
      })))
    }

    // Also wipe prescriptions + referrals added during previous training runs
    // so the sandbox comes back clean.
    await supabase.from('prescriptions').delete().eq('is_practice', true).eq('patient_id', usedPatientId)
    await supabase.from('radiology_referrals').delete().eq('is_practice', true).eq('patient_id', usedPatientId)

    results.push({ ok: true, patient_id: usedPatientId, consultation_id: existingConsultId || consultId, name: `${p.first_name} ${p.last_name}` })
  }
  return results
}

// Ensure the sandbox is ready. Deterministic seed means we can just always
// call it — it's a no-op if rows already match.
export async function ensurePracticeSandbox(supabase, provider) {
  const { count } = await supabase.from('consultations')
    .select('id', { count: 'exact', head: true })
    .eq('is_practice', true)
    .eq('provider_id', provider.id)
    .in('status', ['waiting', 'vitals_requested', 'vitals_complete', 'ready', 'in_progress', 'reviewing'])
  if ((count || 0) > 0) return { seeded: false, existingConsults: count }
  const results = await seedPracticePatientsForProvider(supabase, provider)
  return { seeded: true, results }
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  const provider = auth.provider
  const supabase = admin()

  if (req.method === 'GET') {
    const count = await countPracticeForProvider(supabase, provider.id)
    return res.status(200).json({ count })
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const results = await seedPracticePatientsForProvider(supabase, provider)
  const count = await countPracticeForProvider(supabase, provider.id)
  return res.status(200).json({ seeded: results, total: count })
}
