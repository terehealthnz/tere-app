// Admin surface for the recall-campaign TEMPLATE LIBRARY.
//
// Separation of concerns:
//   recall_campaigns  — a firing instance (Phase 4, _recall-campaigns.js).
//   recall_templates  — the curated clinical library of standard NZ GP
//                       recalls (this file). Admin CRUDs templates; a
//                       campaign clones from a template at create time.
//
// Backing table: supabase/2026-12-12_recall_templates.sql
//
// Auth: guardProvider, admin-only on EVERY action. Templates drive
// outbound population messaging (same risk surface as campaigns). All
// writes write an audit_logs row.
//
// Actions:
//   GET  ?action=list                                → all templates
//   GET  ?action=get&id=<uuid>                       → one template
//   POST {action:'create', ...fields}                → create new template
//   POST {action:'update', id, patch}                → patch fields
//   POST {action:'toggle_active', id}                → flip is_active
//   POST {action:'preview_eligible_patients',
//         template_id}                               → match count + 20 sample
//
// Eligibility matcher (preview_eligible_patients) is structurally the same
// shape as the one in _recall-campaigns.js so admins get a consistent view.
// It evaluates eligibility_rules against:
//   patients.date_of_birth          (age min/max)
//   consultations.patient_sex       (sex; latest consult per patient)
//   ltc_care_plans (status=active)  (required_diagnoses / exclusion_diagnoses)
// Patients in sandbox mode (is_sandbox=true) are excluded.

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'
import { writeAuditEvent } from './_audit-write.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

function requireAdminOnly(auth) {
  const p = auth?.provider
  return !!(p && p.is_admin)
}

const CATEGORIES = ['screening','immunisation','chronic_disease','assessment','medical']
const SMS_MAX = 160  // hard safety ceiling (soft target 140 per NZ carrier best practice)

function ageFromDob(dob) {
  if (!dob) return null
  const d = new Date(dob)
  if (isNaN(d)) return null
  const now = new Date()
  let age = now.getFullYear() - d.getFullYear()
  const m = now.getMonth() - d.getMonth()
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--
  return age
}

function validatePatch(patch) {
  // Returns { ok, error? , cleaned }. Only the whitelisted fields are
  // accepted; everything else is silently ignored to keep the admin UI
  // from poisoning future server fields (immutable_once_set pattern).
  if (!patch || typeof patch !== 'object') return { ok: false, error: 'patch required' }
  const out = {}
  if ('name' in patch) {
    const v = String(patch.name || '').trim()
    if (!v) return { ok: false, error: 'name cannot be empty' }
    out.name = v
  }
  if ('category' in patch) {
    if (!CATEGORIES.includes(patch.category)) return { ok: false, error: `category must be one of ${CATEGORIES.join(', ')}` }
    out.category = patch.category
  }
  if ('eligibility_rules' in patch) {
    if (patch.eligibility_rules == null || typeof patch.eligibility_rules !== 'object' || Array.isArray(patch.eligibility_rules)) {
      return { ok: false, error: 'eligibility_rules must be a JSON object' }
    }
    out.eligibility_rules = patch.eligibility_rules
  }
  if ('interval_months' in patch) {
    if (patch.interval_months === null || patch.interval_months === '') {
      out.interval_months = null
    } else {
      const n = Number(patch.interval_months)
      if (!Number.isFinite(n) || n < 0 || n > 240) return { ok: false, error: 'interval_months must be 0-240 or null' }
      out.interval_months = Math.round(n)
    }
  }
  if ('message_sms' in patch) {
    const v = String(patch.message_sms || '').trim()
    if (!v) return { ok: false, error: 'message_sms cannot be empty' }
    if (v.length > SMS_MAX) return { ok: false, error: `message_sms must be <= ${SMS_MAX} chars` }
    out.message_sms = v
  }
  if ('message_email_subject' in patch) {
    out.message_email_subject = patch.message_email_subject ? String(patch.message_email_subject).trim() : null
  }
  if ('message_email_body' in patch) {
    out.message_email_body = patch.message_email_body ? String(patch.message_email_body) : null
  }
  if ('action_required' in patch) {
    const v = String(patch.action_required || '').trim()
    if (!v) return { ok: false, error: 'action_required cannot be empty' }
    out.action_required = v
  }
  if ('pho_qi_metric_name' in patch) {
    out.pho_qi_metric_name = patch.pho_qi_metric_name ? String(patch.pho_qi_metric_name).trim() : null
  }
  if ('is_active' in patch) {
    out.is_active = !!patch.is_active
  }
  if ('slug' in patch) {
    const v = String(patch.slug || '').trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(v)) return { ok: false, error: 'slug must be lowercase alphanumeric + hyphens' }
    out.slug = v
  }
  return { ok: true, cleaned: out }
}

// Match the live patient pool against an eligibility_rules predicate.
// Mirrors the matcher pattern in _recall-campaigns.js for consistency
// (date_of_birth age, consultations.patient_sex, ltc_care_plans for
// diagnoses). Returns { total, sample: [first 20 rows] }. "Empty" rules
// here are treated as "match every non-sandbox patient" — unlike the
// campaigns engine's safer "empty-means-nothing" default, because this
// is a non-destructive preview surface.
async function matchEligible(supabase, rules) {
  rules = rules && typeof rules === 'object' ? rules : {}
  const minAge = rules.min_age_years != null ? Number(rules.min_age_years) : null
  const maxAge = rules.max_age_years != null ? Number(rules.max_age_years) : null
  const sex    = rules.sex && rules.sex !== 'any' ? String(rules.sex).toUpperCase() : null
  const required  = Array.isArray(rules.required_diagnoses) ? rules.required_diagnoses.filter(Boolean) : []
  const exclusion = Array.isArray(rules.exclusion_diagnoses) ? rules.exclusion_diagnoses.filter(Boolean) : []

  // Step 1 — candidate patients.
  let q = supabase.from('patients')
    .select('id, first_name, last_name, nhi, date_of_birth')
    .eq('is_sandbox', false)
    .order('created_at', { ascending: false })
    .limit(10000)
  const { data: patients, error } = await q
  if (error) throw new Error(`patient fetch: ${error.message}`)
  let rows = patients || []

  // Step 2 — age filter (computed client-side off date_of_birth).
  if (minAge != null || maxAge != null) {
    rows = rows.filter(r => {
      const age = ageFromDob(r.date_of_birth)
      if (age == null) return false
      if (minAge != null && age < minAge) return false
      if (maxAge != null && age > maxAge) return false
      return true
    })
  }
  if (rows.length === 0) return { total: 0, sample: [] }

  // Step 3 — sex filter via latest consultation.patient_sex.
  if (sex) {
    const ids = rows.map(r => r.id)
    const { data: cons } = await supabase.from('consultations')
      .select('patient_id, patient_sex, created_at')
      .in('patient_id', ids)
      .order('created_at', { ascending: false })
    const latestSex = new Map()
    for (const c of (cons || [])) {
      if (!latestSex.has(c.patient_id) && c.patient_sex) latestSex.set(c.patient_id, c.patient_sex)
    }
    const wanted = sex === 'F' ? 'female' : sex === 'M' ? 'male' : sex.toLowerCase()
    rows = rows.filter(r => {
      const v = latestSex.get(r.id)
      return !!v && String(v).toLowerCase() === wanted
    })
  }
  if (rows.length === 0) return { total: 0, sample: [] }

  // Step 4 — required_diagnoses / exclusion_diagnoses via ltc_care_plans.
  if (required.length || exclusion.length) {
    const ids = rows.map(r => r.id)
    const { data: plans } = await supabase.from('ltc_care_plans')
      .select('patient_id, condition_code')
      .in('patient_id', ids)
      .eq('status', 'active')
    const byPatient = new Map()
    for (const p of (plans || [])) {
      if (!byPatient.has(p.patient_id)) byPatient.set(p.patient_id, new Set())
      byPatient.get(p.patient_id).add(p.condition_code)
    }
    if (required.length) {
      rows = rows.filter(r => {
        const conds = byPatient.get(r.id)
        if (!conds) return false
        return required.some(c => conds.has(c))
      })
    }
    if (exclusion.length && rows.length) {
      rows = rows.filter(r => {
        const conds = byPatient.get(r.id)
        if (!conds) return true
        return !exclusion.some(c => conds.has(c))
      })
    }
  }

  const total = rows.length
  const sample = rows.slice(0, 20).map(r => ({
    patient_id: r.id,
    first_name: r.first_name,
    last_name:  r.last_name,
    nhi:        r.nhi,
    age:        ageFromDob(r.date_of_birth),
  }))
  return { total, sample }
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only' })

  const supabase = admin()
  const action = req.method === 'GET' ? req.query?.action : (req.body?.action || req.query?.action)
  const id = req.query?.id || req.body?.id || null

  try {
    // ── LIST ────────────────────────────────────────────────────────────────
    if (req.method === 'GET' && (action === 'list' || !action)) {
      const { data, error } = await supabase.from('recall_templates')
        .select('*')
        .order('category', { ascending: true })
        .order('name', { ascending: true })
        .limit(500)
      if (error) { console.error('[recall-templates] list failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ templates: data || [] })
    }

    // ── GET one ─────────────────────────────────────────────────────────────
    if (req.method === 'GET' && action === 'get') {
      if (!id) return res.status(400).json({ error: 'id required' })
      const { data, error } = await supabase.from('recall_templates')
        .select('*').eq('id', id).maybeSingle()
      if (error) { console.error('[recall-templates] get failed:', error); return res.status(500).json({ error: 'Server error' }) }
      if (!data) return res.status(404).json({ error: 'Not found' })
      return res.status(200).json({ template: data })
    }

    // ── CREATE ──────────────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'create') {
      const b = req.body || {}
      // slug is required on create
      if (!b.slug || !String(b.slug).trim()) return res.status(400).json({ error: 'slug required' })
      if (!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'name required' })
      if (!b.category || !CATEGORIES.includes(b.category)) return res.status(400).json({ error: `category must be one of ${CATEGORIES.join(', ')}` })
      if (!b.message_sms || !String(b.message_sms).trim()) return res.status(400).json({ error: 'message_sms required' })
      if (!b.action_required || !String(b.action_required).trim()) return res.status(400).json({ error: 'action_required required' })

      const { ok, error: valErr, cleaned } = validatePatch(b)
      if (!ok) return res.status(400).json({ error: valErr })
      // Ensure defaults
      if (!('eligibility_rules' in cleaned)) cleaned.eligibility_rules = {}
      if (!('is_active' in cleaned)) cleaned.is_active = true

      const { data, error } = await supabase.from('recall_templates').insert(cleaned).select().single()
      if (error) {
        if (String(error.code) === '23505') return res.status(409).json({ error: 'A template with that slug already exists' })
        console.error('[recall-templates] create failed:', error)
        return res.status(500).json({ error: error.message || 'Server error' })
      }
      await writeAuditEvent(req, auth, {
        event_type: 'recall_template.created',
        resource_type: 'recall_template',
        resource_id: data.id,
        metadata: { slug: data.slug, name: data.name, category: data.category },
      })
      return res.status(201).json({ template: data })
    }

    // ── UPDATE ──────────────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'update') {
      if (!id) return res.status(400).json({ error: 'id required' })
      const b = req.body?.patch || req.body?.row || req.body
      // Strip the action wrapper if the caller folded it into the patch
      const { action: _a, id: _id, ...patchRaw } = b || {}
      const { ok, error: valErr, cleaned } = validatePatch(patchRaw)
      if (!ok) return res.status(400).json({ error: valErr })
      if (Object.keys(cleaned).length === 0) return res.status(400).json({ error: 'nothing to patch' })

      const { data: before } = await supabase.from('recall_templates').select('*').eq('id', id).maybeSingle()
      if (!before) return res.status(404).json({ error: 'Not found' })

      const { data, error } = await supabase.from('recall_templates')
        .update(cleaned).eq('id', id).select().single()
      if (error) {
        if (String(error.code) === '23505') return res.status(409).json({ error: 'slug collides with another template' })
        console.error('[recall-templates] update failed:', error)
        return res.status(500).json({ error: error.message || 'Server error' })
      }
      await writeAuditEvent(req, auth, {
        event_type: 'recall_template.updated',
        resource_type: 'recall_template',
        resource_id: id,
        metadata: { fields: Object.keys(cleaned) },
      })
      return res.status(200).json({ template: data })
    }

    // ── TOGGLE ACTIVE ───────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'toggle_active') {
      if (!id) return res.status(400).json({ error: 'id required' })
      const { data: existing } = await supabase.from('recall_templates')
        .select('id, is_active').eq('id', id).maybeSingle()
      if (!existing) return res.status(404).json({ error: 'Not found' })
      const next = !existing.is_active
      const { data, error } = await supabase.from('recall_templates')
        .update({ is_active: next }).eq('id', id).select().single()
      if (error) { console.error('[recall-templates] toggle failed:', error); return res.status(500).json({ error: 'Server error' }) }
      await writeAuditEvent(req, auth, {
        event_type: 'recall_template.toggle_active',
        resource_type: 'recall_template',
        resource_id: id,
        metadata: { is_active: next },
      })
      return res.status(200).json({ template: data })
    }

    // ── PREVIEW ELIGIBLE PATIENTS ───────────────────────────────────────────
    if (req.method === 'POST' && action === 'preview_eligible_patients') {
      const tplId = req.body?.template_id || id
      if (!tplId) return res.status(400).json({ error: 'template_id required' })
      const { data: tpl, error } = await supabase.from('recall_templates')
        .select('id, slug, name, eligibility_rules').eq('id', tplId).maybeSingle()
      if (error) { console.error('[recall-templates] preview fetch failed:', error); return res.status(500).json({ error: 'Server error' }) }
      if (!tpl) return res.status(404).json({ error: 'Not found' })
      const match = await matchEligible(supabase, tpl.eligibility_rules || {})
      await writeAuditEvent(req, auth, {
        event_type: 'recall_template.previewed',
        resource_type: 'recall_template',
        resource_id: tplId,
        metadata: { slug: tpl.slug, matched: match.total },
      })
      return res.status(200).json({
        template_id: tpl.id,
        slug: tpl.slug,
        name: tpl.name,
        total: match.total,
        sample: match.sample,
      })
    }

    return res.status(400).json({ error: `Unknown action "${action}" for method ${req.method}` })
  } catch (e) {
    console.error('[recall-templates] handler error:', e)
    return res.status(500).json({ error: 'Server error' })
  }
}
