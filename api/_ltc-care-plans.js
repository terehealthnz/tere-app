// /api/ltc-care-plans — structured long-term-condition care plans per patient.
//
// Phase 4 of the GP-PMS build (migration 2026-11-28_recalls_and_ltc_care_plans.sql).
// Every NZ GP practice runs structured review cycles for diabetes / CVD / COPD /
// asthma / warfarin etc. This endpoint is the provider-side CRUD + patient
// self-read that replaces the free-text "conditions" field with a proper
// goals/targets/medications/review-cadence record.
//
// Auth model (mirrors _patient-medications.js):
//   - Default: provider session (guardProvider applied by handler.js) —
//     read + write
//   - Patient self-read: x-patient-token header set by the magic-link patient
//     portal grants a READ-ONLY view of the patient's OWN active plans.
//     handler.js validates the token + sets req.patientAuth before this
//     endpoint runs. The patient_id query param MUST match
//     req.patientAuth.patient_id — otherwise 403. Closed plans and internal
//     columns (created_by / last_reviewed_by / closed_reason) are stripped
//     for the patient response.
//
// Actions:
//   GET    ?patient_id=<uuid>       → list plans (active + closed)
//   GET    ?id=<uuid>               → single plan with full plan_json
//   POST   (body)                   → create new plan
//   PATCH  ?id=<uuid>               → merge plan_json / cadence / review dates
//   POST   ?action=close&id=<uuid>  → flip status='closed' + closed_reason
//
// Partial unique index idx_ltc_plans_one_active_per_condition on
// (patient_id, condition_code) WHERE status='active' means a second INSERT
// for the same active condition returns 23505 — we translate to 409 with the
// existing_id so the UI can route to edit instead of forcing the provider to
// hunt for the active row manually.

import { createClient } from '@supabase/supabase-js'
import { writeAuditEvent } from './_audit-write.js'

// Columns the provider may set via PATCH. plan_json is handled specially
// (merge, not replace) below.
const PATCH_ALLOWLIST = new Set([
  'review_cadence_months', 'next_review_date', 'last_review_date',
  'last_reviewed_by', 'condition_label',
])

// Columns stripped from the patient-self-read response. These are internal
// provider/admin fields that patients should never see.
const PATIENT_STRIP = ['created_by', 'last_reviewed_by', 'closed_reason']

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

function stripForPatient(row) {
  if (!row) return row
  const out = { ...row }
  for (const k of PATIENT_STRIP) delete out[k]
  return out
}

// Add N months to an ISO date string ('YYYY-MM-DD') and return the same shape.
// Mirrors Postgres (date + N * interval '1 month') semantics: clamp end-of-month
// overflow to the last valid day of the target month (e.g. Jan 31 + 1mo → Feb 28).
function addMonthsIso(isoDate, months) {
  if (!isoDate || !Number.isFinite(months)) return null
  const [y, m, d] = String(isoDate).slice(0, 10).split('-').map(Number)
  if (!y || !m || !d) return null
  const target = new Date(Date.UTC(y, m - 1 + months, 1))
  const targetYear = target.getUTCFullYear()
  const targetMonth = target.getUTCMonth()
  // Days in the target month
  const daysInTarget = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate()
  const day = Math.min(d, daysInTarget)
  const mm = String(targetMonth + 1).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  return `${targetYear}-${mm}-${dd}`
}

function todayIso() {
  // UTC date is fine here — NZ date would at worst drift by a day for a few
  // hours around midnight UTC, and review cadences are month-granular.
  return new Date().toISOString().slice(0, 10)
}

export default async function handler(req, res) {
  const supabase = admin()

  // ── Patient self-read path ─────────────────────────────────────────────────
  // handler.js has validated the x-patient-token header and stashed
  // req.patientAuth. Scope strictly to the token's patient_id; return only
  // active plans; strip internal columns.
  if (req.patientAuth) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Patient session: GET only' })
    const { patient_id: patientId, id } = req.query || {}
    if (id) {
      return res.status(403).json({ error: 'Patient session cannot read single-plan detail.' })
    }
    if (!patientId) return res.status(400).json({ error: 'patient_id query param required' })
    if (String(req.patientAuth.patient_id) !== String(patientId)) {
      return res.status(403).json({ error: 'Patient session can only read own care plans.' })
    }
    const { data, error } = await supabase
      .from('ltc_care_plans')
      .select('id, patient_id, condition_code, condition_label, diagnosis_date, review_cadence_months, next_review_date, last_review_date, plan_json, status, created_at, updated_at')
      .eq('patient_id', patientId)
      .eq('status', 'active')
      .order('condition_code', { ascending: true })
    if (error) {
      console.error('[ltc-care-plans] patient read failed:', error)
      return res.status(500).json({ error: 'Server error' })
    }
    const rows = (data || []).map(stripForPatient)
    return res.status(200).json({ care_plans: rows })
  }

  // ── Provider path ──────────────────────────────────────────────────────────
  const auth = req.auth
  if (!auth) return res.status(401).json({ error: 'Auth required' })

  // GET — list or single
  if (req.method === 'GET') {
    const { patient_id: patientId, id } = req.query || {}
    if (id) {
      const { data, error } = await supabase
        .from('ltc_care_plans')
        .select('*')
        .eq('id', id)
        .maybeSingle()
      if (error) {
        console.error('[ltc-care-plans] GET single failed:', error)
        return res.status(500).json({ error: 'Server error' })
      }
      if (!data) return res.status(404).json({ error: 'Not found' })
      return res.status(200).json({ care_plan: data })
    }
    if (!patientId) return res.status(400).json({ error: 'patient_id or id query param required' })
    const { data, error } = await supabase
      .from('ltc_care_plans')
      .select('*')
      .eq('patient_id', patientId)
      .in('status', ['active', 'paused', 'closed'])
      .order('condition_code', { ascending: true })
    if (error) {
      console.error('[ltc-care-plans] GET list failed:', error)
      return res.status(500).json({ error: 'Server error' })
    }
    return res.status(200).json({ care_plans: data || [] })
  }

  // POST — create new OR close (?action=close&id=X)
  if (req.method === 'POST') {
    const action = (req.query?.action || '').toString()

    if (action === 'close') {
      const { id } = req.query || {}
      if (!id) return res.status(400).json({ error: 'id query param required' })
      const closed_reason = (req.body?.closed_reason || '').toString().trim()
      if (!closed_reason) return res.status(400).json({ error: 'closed_reason required' })
      const { data, error } = await supabase
        .from('ltc_care_plans')
        .update({ status: 'closed', closed_reason })
        .eq('id', id)
        .select()
        .single()
      if (error) {
        console.error('[ltc-care-plans] close failed:', error)
        return res.status(500).json({ error: 'Server error' })
      }
      writeAuditEvent(req, auth, {
        event_type: 'ltc.care_plan.closed',
        resource_type: 'ltc_care_plan', resource_id: id,
        metadata: { plan_id: id, patient_id: data?.patient_id, condition_code: data?.condition_code, closed_reason },
      })
      return res.status(200).json({ care_plan: data })
    }

    // Create path
    const body = req.body || {}
    const patientId = body.patient_id
    const conditionCode = (body.condition_code || '').toString().trim()
    if (!patientId || !conditionCode) {
      return res.status(400).json({ error: 'patient_id + condition_code required' })
    }
    const cadence = Number.isFinite(Number(body.review_cadence_months))
      ? Math.max(1, Math.min(60, Math.floor(Number(body.review_cadence_months))))
      : 3
    const diagnosisDate = body.diagnosis_date || null
    const baseForReview = diagnosisDate || todayIso()
    const nextReviewDate = addMonthsIso(baseForReview, cadence)

    const row = {
      patient_id: patientId,
      condition_code: conditionCode,
      condition_label: body.condition_label || null,
      diagnosis_date: diagnosisDate,
      review_cadence_months: cadence,
      next_review_date: nextReviewDate,
      plan_json: (body.plan_json && typeof body.plan_json === 'object') ? body.plan_json : {},
      status: 'active',
      created_by: auth.provider?.id || null,
    }

    const { data, error } = await supabase
      .from('ltc_care_plans')
      .insert(row)
      .select()
      .single()

    if (error) {
      // Partial unique index on (patient_id, condition_code) WHERE
      // status='active'. Translate to a 409 with the existing_id so the
      // UI can route the provider to edit instead of a mystery 500.
      if (error.code === '23505' || /ltc_plans_one_active_per_condition/i.test(error.message || '')) {
        const { data: existing } = await supabase
          .from('ltc_care_plans')
          .select('id')
          .eq('patient_id', patientId)
          .eq('condition_code', conditionCode)
          .eq('status', 'active')
          .maybeSingle()
        return res.status(409).json({
          error: 'An active care plan for this condition already exists for this patient.',
          existing_id: existing?.id || null,
        })
      }
      console.error('[ltc-care-plans] create failed:', error)
      return res.status(500).json({ error: 'Server error' })
    }

    writeAuditEvent(req, auth, {
      event_type: 'ltc.care_plan.created',
      resource_type: 'ltc_care_plan', resource_id: data?.id,
      metadata: { plan_id: data?.id, patient_id: patientId, condition_code: conditionCode },
    })
    return res.status(200).json({ care_plan: data })
  }

  // PATCH — update existing plan. plan_json merges (top level, non-recursive)
  // so the UI can send partial payloads without clobbering untouched sections.
  if (req.method === 'PATCH') {
    const { id } = req.query || {}
    if (!id) return res.status(400).json({ error: 'id query param required' })
    const body = req.body || {}

    // Fetch existing for merge + change tracking
    const { data: existing, error: fetchErr } = await supabase
      .from('ltc_care_plans')
      .select('*')
      .eq('id', id)
      .maybeSingle()
    if (fetchErr) {
      console.error('[ltc-care-plans] PATCH fetch failed:', fetchErr)
      return res.status(500).json({ error: 'Server error' })
    }
    if (!existing) return res.status(404).json({ error: 'Not found' })

    const patch = {}
    for (const [k, v] of Object.entries(body)) {
      if (PATCH_ALLOWLIST.has(k)) patch[k] = v
    }

    // plan_json merge (shallow / top-level only, per spec).
    if (body.plan_json && typeof body.plan_json === 'object' && !Array.isArray(body.plan_json)) {
      const current = (existing.plan_json && typeof existing.plan_json === 'object') ? existing.plan_json : {}
      patch.plan_json = { ...current, ...body.plan_json }
    }

    // Auto-compute next_review_date when last_review_date is being set and
    // next_review_date was NOT passed in the same request.
    if (
      Object.prototype.hasOwnProperty.call(body, 'last_review_date') &&
      !Object.prototype.hasOwnProperty.call(body, 'next_review_date') &&
      body.last_review_date
    ) {
      const cadence = patch.review_cadence_months || existing.review_cadence_months || 3
      patch.next_review_date = addMonthsIso(body.last_review_date, cadence)
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'No allowed columns in patch' })
    }

    const { data, error } = await supabase
      .from('ltc_care_plans')
      .update(patch)
      .eq('id', id)
      .select()
      .single()
    if (error) {
      console.error('[ltc-care-plans] PATCH failed:', error)
      return res.status(500).json({ error: 'Server error' })
    }

    // Audit — distinguish a "record review" (last_review_date set) from a
    // plain edit so the clinical trail reads cleanly.
    const isReviewRecording = Object.prototype.hasOwnProperty.call(body, 'last_review_date')
    writeAuditEvent(req, auth, {
      event_type: isReviewRecording ? 'ltc.care_plan.reviewed' : 'ltc.care_plan.updated',
      resource_type: 'ltc_care_plan', resource_id: id,
      metadata: {
        plan_id: id,
        patient_id: data?.patient_id,
        condition_code: data?.condition_code,
        fields: Object.keys(patch),
      },
    })
    return res.status(200).json({ care_plan: data })
  }

  return res.status(405).json({ error: 'Method not allowed' })
}
