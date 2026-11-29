// Admin surface for GP-PMS recall campaigns (Phase 4).
//
// Backs the RecallCampaignsPanel admin UI. Recall campaigns are the engine of
// population health: an admin creates a target_criteria predicate (e.g. "every
// female 25-69 with no cervical screen in 3 years"), previews the match,
// approves it, then fires. Each matched patient generates a recall_runs row
// at status='pending'. A separate send cron (NOT in this PR) will later
// dequeue the pending rows and actually SMS/email/call — this endpoint only
// enqueues. Belt-and-braces: fire requires status='approved', approve + fire
// are is_admin-only (billing_admin is not allowed to flip a cent of outbound).
//
// Actions:
//   GET  ?action=list                             → all campaigns + bucket counts
//   GET  ?action=get&id=X                         → campaign + first 100 runs
//   POST                                          → create draft campaign
//   PATCH ?action=patch&id=X                      → edit while draft only
//   POST  ?action=approve&id=X                    → draft → approved (admin only)
//   POST  ?action=preview_match&id=X              → READ-ONLY run of the matcher
//   POST  ?action=fire&id=X                       → approved → firing, enqueue runs
//   POST  ?action=pause&id=X                      → firing → paused
//   POST  ?action=resume&id=X                     → paused → firing
//   POST  ?action=archive&id=X                    → any → archived
//   POST  ?action=cancel_run&run_id=X             → single run → opted_out
//
// Admin + billing_admin can list/get/preview_match + create/patch drafts +
// cancel individual runs. Only is_admin can approve, fire, pause, resume,
// archive — capitation-spend-adjacent actions stay admin-tight.

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

function requireAdminOrBilling(auth) {
  const p = auth?.provider
  return !!(p && (p.is_admin || p.is_billing_admin))
}
function requireAdminOnly(auth) {
  const p = auth?.provider
  return !!(p && p.is_admin)
}

const CAMPAIGN_TYPES   = ['immunisation','screening','chronic_review','medication_review','follow_up','other']
const CONTACT_METHODS  = ['sms','email','call','letter']
const STATUS_VALUES    = ['draft','approved','firing','paused','completed','archived']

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

// Shared matcher for preview_match AND fire. Must be the SAME function for
// both so the preview the admin eyeballs is byte-identical to what fire
// actually enqueues. Dry-run returns the hydrated patient rows; fire-run
// returns matched patient_ids only (keeps the insert slim).
//
// Criteria shape (all optional, all ANDed; empty criteria → NO match, which
// is a safer default than "every patient"):
//   { age_min, age_max, sex,
//     concession_in: [string],
//     no_consult_since_days: int,
//     condition_codes: [string],
//     nhi_whitelist: [string] }
//
// Sex handling note: the patients table has NO `sex` column (verified against
// schema migrations up to 2026-11-28). The only sex field in the system lives
// on consultations.patient_sex (values: male/female/other/prefer_not_to_say).
// The target_criteria JSON uses "M" / "F" / "any" (matches the schema comment
// example). We resolve a patient's sex by taking the most recent non-null
// patient_sex off their consultations. A patient with zero consults + a sex
// filter set will NOT match — safer than including them silently.
async function matchPatients(supabase, campaign, { limitSample = 0 } = {}) {
  const c = campaign.target_criteria || {}
  const hasAny = (
    c.age_min != null || c.age_max != null ||
    (c.sex && c.sex !== 'any') ||
    (Array.isArray(c.concession_in) && c.concession_in.length > 0) ||
    (c.no_consult_since_days != null) ||
    (Array.isArray(c.condition_codes) && c.condition_codes.length > 0) ||
    (Array.isArray(c.nhi_whitelist) && c.nhi_whitelist.length > 0)
  )
  // Empty criteria → match nothing. Deliberate safety default vs. the usual
  // "no filter means everything" API convention — we're about to text
  // thousands of patients.
  if (!hasAny) return { ids: [], sample: [], total: 0 }

  // ── Step 1: candidate patients from the base table.
  let q = supabase.from('patients')
    .select('id, first_name, last_name, nhi, date_of_birth')
    .eq('is_sandbox', false)   // never mass-text the sandbox cohort
    .order('created_at', { ascending: false })
    .limit(10000)  // hard ceiling so a runaway criteria doesn't OOM the function

  if (Array.isArray(c.nhi_whitelist) && c.nhi_whitelist.length > 0) {
    const nhis = c.nhi_whitelist.map(n => String(n || '').toUpperCase().trim()).filter(Boolean)
    if (nhis.length === 0) return { ids: [], sample: [], total: 0 }
    q = q.in('nhi', nhis)
  }

  const { data: patients, error } = await q
  if (error) throw new Error(`patient fetch: ${error.message}`)
  let rows = patients || []

  // ── Step 2: age filter (computed client-side).
  if (c.age_min != null || c.age_max != null) {
    rows = rows.filter(r => {
      const age = ageFromDob(r.date_of_birth)
      if (age == null) return false
      if (c.age_min != null && age < Number(c.age_min)) return false
      if (c.age_max != null && age > Number(c.age_max)) return false
      return true
    })
  }

  if (rows.length === 0) return { ids: [], sample: [], total: 0 }
  const patientIds = rows.map(r => r.id)

  // ── Step 3: pull latest patient_enrolments (one per patient, active).
  let enrolmentByPatient = new Map()
  const needsConcession = Array.isArray(c.concession_in) && c.concession_in.length > 0
  if (needsConcession) {
    const { data: enrs } = await supabase.from('patient_enrolments')
      .select('patient_id, concession_type, enrolment_status')
      .in('patient_id', patientIds)
      .eq('enrolment_status', 'active')
    for (const e of (enrs || [])) enrolmentByPatient.set(e.patient_id, e)
    rows = rows.filter(r => {
      const e = enrolmentByPatient.get(r.id)
      if (!e) return false
      return c.concession_in.includes(e.concession_type || 'none')
    })
  }

  if (rows.length === 0) return { ids: [], sample: [], total: 0 }

  // ── Step 4: latest consultation per patient (for sex + no_consult_since_days).
  const needsConsult = (c.sex && c.sex !== 'any') || (c.no_consult_since_days != null)
  let latestConsultByPatient = new Map()
  if (needsConsult) {
    const ids = rows.map(r => r.id)
    const { data: cons } = await supabase.from('consultations')
      .select('patient_id, created_at, patient_sex')
      .in('patient_id', ids)
      .order('created_at', { ascending: false })
    for (const row of (cons || [])) {
      if (!latestConsultByPatient.has(row.patient_id)) {
        latestConsultByPatient.set(row.patient_id, row)
      }
    }
  }

  if (c.sex && c.sex !== 'any') {
    const wanted = String(c.sex).toLowerCase() === 'f' ? 'female'
                 : String(c.sex).toLowerCase() === 'm' ? 'male'
                 : String(c.sex).toLowerCase()
    rows = rows.filter(r => {
      const last = latestConsultByPatient.get(r.id)
      if (!last || !last.patient_sex) return false
      return String(last.patient_sex).toLowerCase() === wanted
    })
  }

  if (c.no_consult_since_days != null) {
    const cutoff = Date.now() - Number(c.no_consult_since_days) * 86400000
    rows = rows.filter(r => {
      const last = latestConsultByPatient.get(r.id)
      if (!last) return true   // never consulted qualifies as "no consult since"
      return new Date(last.created_at).getTime() < cutoff
    })
  }

  if (rows.length === 0) return { ids: [], sample: [], total: 0 }

  // ── Step 5: condition codes via ltc_care_plans (status=active).
  if (Array.isArray(c.condition_codes) && c.condition_codes.length > 0) {
    const ids = rows.map(r => r.id)
    const { data: plans } = await supabase.from('ltc_care_plans')
      .select('patient_id, condition_code')
      .in('patient_id', ids)
      .in('condition_code', c.condition_codes)
      .eq('status', 'active')
    const matched = new Set((plans || []).map(p => p.patient_id))
    rows = rows.filter(r => matched.has(r.id))
  }

  if (rows.length === 0) return { ids: [], sample: [], total: 0 }

  const ids = rows.map(r => r.id)
  let sample = []
  if (limitSample > 0) {
    // Hydrate sample with enrolment/consult info already in-hand.
    const sampleRows = rows.slice(0, limitSample)
    // Fill concession/last-consult from caches; if we didn't need them for the
    // filter we fetch just for the sample so the admin sees meaningful context.
    if (!needsConcession && sampleRows.length > 0) {
      const { data: enrs } = await supabase.from('patient_enrolments')
        .select('patient_id, concession_type')
        .in('patient_id', sampleRows.map(r => r.id))
        .eq('enrolment_status', 'active')
      for (const e of (enrs || [])) enrolmentByPatient.set(e.patient_id, e)
    }
    if (!needsConsult && sampleRows.length > 0) {
      const { data: cons } = await supabase.from('consultations')
        .select('patient_id, created_at')
        .in('patient_id', sampleRows.map(r => r.id))
        .order('created_at', { ascending: false })
      for (const row of (cons || [])) {
        if (!latestConsultByPatient.has(row.patient_id)) latestConsultByPatient.set(row.patient_id, row)
      }
    }
    sample = sampleRows.map(r => ({
      patient_id:     r.id,
      first_name:     r.first_name,
      last_name:      r.last_name,
      nhi:            r.nhi,
      age:            ageFromDob(r.date_of_birth),
      concession_type: enrolmentByPatient.get(r.id)?.concession_type || null,
      last_consult_at: latestConsultByPatient.get(r.id)?.created_at || null,
    }))
  }
  return { ids, sample, total: ids.length }
}

async function hydrateCampaigns(supabase, rows) {
  if (!rows?.length) return []
  const phoIds     = Array.from(new Set(rows.map(r => r.pho_contract_id).filter(Boolean)))
  const providerIds = Array.from(new Set([
    ...rows.map(r => r.created_by).filter(Boolean),
    ...rows.map(r => r.approved_by).filter(Boolean),
  ]))
  const [phos, provs] = await Promise.all([
    phoIds.length
      ? supabase.from('pho_contracts').select('id, name, slug').in('id', phoIds)
      : Promise.resolve({ data: [] }),
    providerIds.length
      ? supabase.from('providers').select('id, first_name, last_name').in('id', providerIds)
      : Promise.resolve({ data: [] }),
  ])
  const phoMap  = new Map((phos.data  || []).map(r => [r.id, r]))
  const provMap = new Map((provs.data || []).map(r => [r.id, r]))
  return rows.map(r => ({
    ...r,
    pho_contract: phoMap.get(r.pho_contract_id) || null,
    created_by_provider:  provMap.get(r.created_by)  || null,
    approved_by_provider: provMap.get(r.approved_by) || null,
  }))
}

async function hydrateRuns(supabase, runs) {
  if (!runs?.length) return []
  const patientIds = Array.from(new Set(runs.map(r => r.patient_id).filter(Boolean)))
  const { data: patients } = await supabase.from('patients')
    .select('id, first_name, last_name, nhi, phone, email')
    .in('id', patientIds)
  const map = new Map((patients || []).map(r => [r.id, r]))
  return runs.map(r => ({ ...r, patient: map.get(r.patient_id) || null }))
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (!requireAdminOrBilling(auth)) return res.status(403).json({ error: 'Admin only' })

  const supabase = admin()
  const action = req.method === 'GET' ? req.query?.action : (req.body?.action || req.query?.action)
  const actorId = auth.provider?.id || null
  const id = req.query?.id || req.body?.id || null

  // ── LIST ────────────────────────────────────────────────────────────────
  if (req.method === 'GET' && (action === 'list' || !action)) {
    const { data, error } = await supabase.from('recall_campaigns')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(500)
    if (error) { console.error('[recall-campaigns] list failed:', error); return res.status(500).json({ error: 'Server error' }) }
    const rows = data || []
    const hydrated = await hydrateCampaigns(supabase, rows)
    const buckets = {
      draft:     hydrated.filter(r => r.status === 'draft'),
      approved:  hydrated.filter(r => r.status === 'approved'),
      firing:    hydrated.filter(r => r.status === 'firing'),
      paused:    hydrated.filter(r => r.status === 'paused'),
      completed: hydrated.filter(r => r.status === 'completed'),
      archived:  hydrated.filter(r => r.status === 'archived'),
    }
    const stats = {
      draft:     buckets.draft.length,
      approved:  buckets.approved.length,
      firing:    buckets.firing.length,
      paused:    buckets.paused.length,
      completed: buckets.completed.length,
      archived:  buckets.archived.length,
      total:     hydrated.length,
    }
    return res.status(200).json({ campaigns: hydrated, buckets, stats })
  }

  // ── GET one campaign + first 100 runs ───────────────────────────────────
  if (req.method === 'GET' && action === 'get') {
    if (!id) return res.status(400).json({ error: 'id required' })
    const { data: camp, error: campErr } = await supabase.from('recall_campaigns')
      .select('*').eq('id', id).maybeSingle()
    if (campErr) { console.error('[recall-campaigns] get failed:', campErr); return res.status(500).json({ error: 'Server error' }) }
    if (!camp) return res.status(404).json({ error: 'Not found' })
    const [hydrated] = await hydrateCampaigns(supabase, [camp])

    const { data: runs, error: runErr } = await supabase.from('recall_runs')
      .select('*').eq('campaign_id', id).order('created_at', { ascending: false }).limit(100)
    if (runErr) { console.error('[recall-campaigns] runs fetch failed:', runErr); return res.status(500).json({ error: 'Server error' }) }
    const hydratedRuns = await hydrateRuns(supabase, runs || [])

    // Per-status run counts (total-across-all-runs, not just the first 100)
    const { data: allRuns } = await supabase.from('recall_runs')
      .select('status').eq('campaign_id', id).limit(100000)
    const runStats = {}
    for (const r of (allRuns || [])) runStats[r.status] = (runStats[r.status] || 0) + 1

    return res.status(200).json({ campaign: hydrated, runs: hydratedRuns, run_stats: runStats, run_total: (allRuns || []).length })
  }

  // ── CREATE (draft) ──────────────────────────────────────────────────────
  if (req.method === 'POST' && (!action || action === 'create')) {
    const b = req.body || {}
    if (!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'name required' })
    if (!b.campaign_type || !CAMPAIGN_TYPES.includes(b.campaign_type)) {
      return res.status(400).json({ error: 'invalid campaign_type' })
    }
    const contact = b.contact_method || 'sms'
    if (!CONTACT_METHODS.includes(contact)) return res.status(400).json({ error: 'invalid contact_method' })
    const row = {
      name:              String(b.name).trim(),
      description:       b.description ? String(b.description) : null,
      campaign_type:     b.campaign_type,
      target_criteria:   b.target_criteria && typeof b.target_criteria === 'object' ? b.target_criteria : {},
      contact_method:    contact,
      message_template:  b.message_template || null,
      pho_contract_id:   b.pho_contract_id || null,
      scheduled_fire_at: b.scheduled_fire_at || null,
      status:            'draft',
      created_by:        actorId,
    }
    const { data, error } = await supabase.from('recall_campaigns').insert(row).select().single()
    if (error) { console.error('[recall-campaigns] create failed:', error); return res.status(500).json({ error: error.message || 'Server error' }) }
    const [hydrated] = await hydrateCampaigns(supabase, [data])
    return res.status(201).json({ campaign: hydrated })
  }

  // ── PATCH (draft-only) ──────────────────────────────────────────────────
  if (req.method === 'PATCH' || (req.method === 'POST' && action === 'patch')) {
    if (!id) return res.status(400).json({ error: 'id required' })
    const { data: existing, error: fetchErr } = await supabase.from('recall_campaigns')
      .select('status').eq('id', id).maybeSingle()
    if (fetchErr) return res.status(500).json({ error: 'Server error' })
    if (!existing) return res.status(404).json({ error: 'Not found' })
    if (existing.status !== 'draft') {
      return res.status(409).json({ error: `Can only patch while in draft (current: ${existing.status})` })
    }
    const b = req.body || {}
    const patch = {}
    if ('name' in b)              patch.name = String(b.name).trim()
    if ('description' in b)       patch.description = b.description || null
    if ('target_criteria' in b)   patch.target_criteria = b.target_criteria && typeof b.target_criteria === 'object' ? b.target_criteria : {}
    if ('message_template' in b)  patch.message_template = b.message_template || null
    if ('scheduled_fire_at' in b) patch.scheduled_fire_at = b.scheduled_fire_at || null
    if ('contact_method' in b) {
      if (!CONTACT_METHODS.includes(b.contact_method)) return res.status(400).json({ error: 'invalid contact_method' })
      patch.contact_method = b.contact_method
    }
    if ('pho_contract_id' in b)   patch.pho_contract_id = b.pho_contract_id || null
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'nothing to patch' })
    const { data, error } = await supabase.from('recall_campaigns').update(patch).eq('id', id).select().single()
    if (error) return res.status(500).json({ error: error.message || 'Server error' })
    const [hydrated] = await hydrateCampaigns(supabase, [data])
    return res.status(200).json({ campaign: hydrated })
  }

  // ── APPROVE (admin only) ────────────────────────────────────────────────
  if (req.method === 'POST' && action === 'approve') {
    if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only' })
    if (!id) return res.status(400).json({ error: 'id required' })
    const { data: existing } = await supabase.from('recall_campaigns').select('status').eq('id', id).maybeSingle()
    if (!existing) return res.status(404).json({ error: 'Not found' })
    if (existing.status !== 'draft') return res.status(409).json({ error: `Can only approve from draft (current: ${existing.status})` })
    const { data, error } = await supabase.from('recall_campaigns').update({
      status: 'approved',
      approved_by: actorId,
      approved_at: new Date().toISOString(),
    }).eq('id', id).select().single()
    if (error) return res.status(500).json({ error: error.message || 'Server error' })
    const [hydrated] = await hydrateCampaigns(supabase, [data])
    return res.status(200).json({ campaign: hydrated })
  }

  // ── PREVIEW_MATCH (dry-run, read-only, inserts NOTHING) ─────────────────
  if (req.method === 'POST' && action === 'preview_match') {
    if (!id) return res.status(400).json({ error: 'id required' })
    const { data: camp } = await supabase.from('recall_campaigns').select('*').eq('id', id).maybeSingle()
    if (!camp) return res.status(404).json({ error: 'Not found' })
    try {
      const { ids, sample } = await matchPatients(supabase, camp, { limitSample: 20 })
      return res.status(200).json({ match_count: ids.length, sample })
    } catch (e) {
      console.error('[recall-campaigns] preview_match error:', e)
      return res.status(500).json({ error: e.message || 'Server error' })
    }
  }

  // ── FIRE (admin only; status=approved → firing + enqueue runs) ──────────
  // Does NOT actually send any SMS/email/call. The fire cron (future PR)
  // will dequeue recall_runs WHERE status='pending' and do the outbound work.
  // This action only inserts the per-patient rows + flips the campaign status.
  if (req.method === 'POST' && action === 'fire') {
    if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only' })
    if (!id) return res.status(400).json({ error: 'id required' })
    const { data: camp } = await supabase.from('recall_campaigns').select('*').eq('id', id).maybeSingle()
    if (!camp) return res.status(404).json({ error: 'Not found' })
    if (camp.status !== 'approved') {
      return res.status(409).json({ error: `Can only fire from approved (current: ${camp.status})` })
    }

    let matchResult
    try {
      matchResult = await matchPatients(supabase, camp, { limitSample: 0 })
    } catch (e) {
      console.error('[recall-campaigns] fire match error:', e)
      return res.status(500).json({ error: e.message || 'Server error' })
    }
    const ids = matchResult.ids

    // Flip status first so a concurrent fire can't double-enqueue. If the
    // insert later fails we leave the campaign in 'firing' (admin can patch
    // back to draft by archiving + cloning; preferable to silent half-fire).
    await supabase.from('recall_campaigns').update({
      status: 'firing',
      fired_at: new Date().toISOString(),
    }).eq('id', id)

    if (ids.length === 0) {
      return res.status(200).json({ queued_count: 0, note: 'Fired with zero matches — check target_criteria.' })
    }

    // Insert in chunks of 500 so we don't blow the PostgREST payload cap.
    const CHUNK = 500
    let queued = 0
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK)
      const rows = slice.map(pid => ({
        campaign_id: id,
        patient_id:  pid,
        contact_method: camp.contact_method,
        rendered_message: null,  // cron will render from message_template at send time
        status: 'pending',
      }))
      const { error: insErr, count } = await supabase.from('recall_runs')
        .insert(rows, { count: 'exact' })
        .select('id', { count: 'exact' })
      if (insErr) {
        // UNIQUE(campaign_id, patient_id) collision → ignore and carry on.
        // Any other error → bail with what we've queued so far.
        if (!String(insErr.message || '').toLowerCase().includes('duplicate')) {
          console.error('[recall-campaigns] enqueue insert failed:', insErr)
          return res.status(500).json({ error: insErr.message || 'Server error', queued_count: queued })
        }
      }
      queued += count ?? slice.length
    }
    return res.status(200).json({ queued_count: queued })
  }

  // ── PAUSE / RESUME / ARCHIVE (admin only) ───────────────────────────────
  if (req.method === 'POST' && (action === 'pause' || action === 'resume' || action === 'archive')) {
    if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only' })
    if (!id) return res.status(400).json({ error: 'id required' })
    const { data: camp } = await supabase.from('recall_campaigns').select('status').eq('id', id).maybeSingle()
    if (!camp) return res.status(404).json({ error: 'Not found' })
    let next
    if (action === 'pause') {
      if (!['firing','approved'].includes(camp.status)) return res.status(409).json({ error: `Cannot pause from ${camp.status}` })
      next = 'paused'
    } else if (action === 'resume') {
      if (camp.status !== 'paused') return res.status(409).json({ error: `Cannot resume from ${camp.status}` })
      next = 'firing'
    } else {
      next = 'archived'
    }
    const patch = { status: next }
    if (next === 'archived') patch.completed_at = new Date().toISOString()
    const { data, error } = await supabase.from('recall_campaigns').update(patch).eq('id', id).select().single()
    if (error) return res.status(500).json({ error: error.message || 'Server error' })
    const [hydrated] = await hydrateCampaigns(supabase, [data])
    return res.status(200).json({ campaign: hydrated })
  }

  // ── CANCEL a single recall_runs row (admin or billing_admin) ────────────
  if (req.method === 'POST' && action === 'cancel_run') {
    const run_id = req.query?.run_id || req.body?.run_id
    if (!run_id) return res.status(400).json({ error: 'run_id required' })
    const { data, error } = await supabase.from('recall_runs').update({
      status: 'opted_out',
      opted_out_at: new Date().toISOString(),
    }).eq('id', run_id).select().single()
    if (error) return res.status(500).json({ error: error.message || 'Server error' })
    if (!data) return res.status(404).json({ error: 'Run not found' })
    return res.status(200).json({ run: data })
  }

  // ── UPDATE a single recall_runs row (Phase 4 dashboard: mark booked /
  //    complete / opted_out from the provider recall dashboard).
  //    Status transitions are whitelisted — no arbitrary flips.
  if (req.method === 'POST' && action === 'update_run') {
    const run_id = req.query?.run_id || req.body?.run_id
    if (!run_id) return res.status(400).json({ error: 'run_id required' })
    const statusRaw = req.body?.status
    const ALLOWED = new Set(['booked', 'complete', 'opted_out'])
    if (!ALLOWED.has(statusRaw)) {
      return res.status(400).json({ error: `status must be one of ${[...ALLOWED].join(', ')}` })
    }
    const patch = { status: statusRaw }
    if (statusRaw === 'opted_out') patch.opted_out_at = new Date().toISOString()
    if (statusRaw === 'booked' || statusRaw === 'complete') patch.responded_at = new Date().toISOString()
    const { data, error } = await supabase.from('recall_runs')
      .update(patch).eq('id', run_id).select().single()
    if (error) return res.status(500).json({ error: error.message || 'Server error' })
    if (!data) return res.status(404).json({ error: 'Run not found' })
    return res.status(200).json({ run: data })
  }

  // ── AD-HOC single-patient recall (Phase 4 dashboard: "Send recall" row
  //    action). Creates a size-1 campaign targeted at one NHI, optionally
  //    auto-approves + fires it immediately. Admin only — same bar as fire.
  //    Used by RecallDashboard when the clinician wants to pull a single
  //    overdue patient in RIGHT NOW rather than wait for the next bulk run.
  if (req.method === 'POST' && action === 'create_ad_hoc') {
    if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only' })
    const body = req.body || {}
    const criteria = body.target_criteria || {}
    const whitelist = Array.isArray(criteria.nhi_whitelist) ? criteria.nhi_whitelist.filter(Boolean) : []
    if (whitelist.length === 0) {
      return res.status(400).json({ error: 'target_criteria.nhi_whitelist (at least one NHI) required for ad-hoc recall' })
    }
    const campaignType = body.campaign_type || 'follow_up'
    const contactMethod = body.contact_method || 'sms'
    const insertRow = {
      name: body.name || `Ad-hoc recall · ${whitelist[0]}`,
      description: body.description || body.source || 'Ad-hoc recall from provider dashboard',
      campaign_type: campaignType,
      target_criteria: { nhi_whitelist: whitelist },
      contact_method: contactMethod,
      message_template: body.message_template || body.message || null,
      status: 'draft',
      created_by: auth?.provider?.id || null,
    }
    const { data: camp, error: insErr } = await supabase.from('recall_campaigns')
      .insert(insertRow).select().single()
    if (insErr) return res.status(500).json({ error: insErr.message || 'Server error' })

    // Auto-approve + fire if the caller asked for it. Each step is admin-only
    // which the caller already is, so no extra gate needed.
    if (body.auto_approve) {
      await supabase.from('recall_campaigns').update({
        status: 'approved',
        approved_by: auth?.provider?.id || null,
        approved_at: new Date().toISOString(),
      }).eq('id', camp.id)

      // Inline fire (same matcher as the fire action above).
      let matchResult
      try {
        matchResult = await matchPatients(supabase, { ...camp, status: 'approved' }, { limitSample: 0 })
      } catch (e) {
        console.error('[recall-campaigns] ad_hoc match error:', e)
        return res.status(500).json({ error: e.message || 'Server error', campaign_id: camp.id })
      }
      await supabase.from('recall_campaigns').update({
        status: 'firing', fired_at: new Date().toISOString(),
      }).eq('id', camp.id)
      let queued = 0
      if (matchResult.ids.length) {
        const rows = matchResult.ids.map(pid => ({
          campaign_id: camp.id, patient_id: pid,
          contact_method: contactMethod, status: 'pending',
        }))
        const { error: runErr, count } = await supabase.from('recall_runs')
          .insert(rows, { count: 'exact' }).select('id', { count: 'exact' })
        if (runErr && !String(runErr.message || '').toLowerCase().includes('duplicate')) {
          console.error('[recall-campaigns] ad_hoc enqueue failed:', runErr)
        } else {
          queued = count ?? rows.length
        }
      }
      return res.status(200).json({ campaign_id: camp.id, queued_count: queued, matched: matchResult.ids.length })
    }

    return res.status(200).json({ campaign_id: camp.id, queued_count: 0 })
  }

  return res.status(405).json({ error: 'Method / action not allowed' })
}
