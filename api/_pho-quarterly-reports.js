// Admin surface for GP-PMS PHO quarterly reporting (Phase 5).
//
// Backs the PhoReportingPanel admin UI. Every quarter, NZ PHOs require a
// data drop from contracted practices: enrolment roll + concession mix +
// age bands + recall campaign completion + LTC review completion. This
// feeds HNZ's Health Target reporting and underwrites capitation.
//
// Actions:
//   GET  ?action=list                            → saved snapshots, period DESC
//   GET  ?action=get&id=X                        → one saved snapshot (payload)
//   GET  ?action=list_pho_contracts              → picker dropdown
//   POST ?action=preview                         → compute payload on-the-fly, NO save
//   POST ?action=generate                        → compute + save as immutable snapshot
//   GET  ?action=export_csv&id=X                 → multi-section CSV of a saved snapshot
//   GET  ?action=export_pdf&id=X                 → NOT IMPLEMENTED (TODO)
//
// Admin + billing_admin can list / get / preview / export_csv.
// Only is_admin can `generate` — snapshots are the auditable artefact
// the PHO sees, so creating one stays behind the tightest gate.
//
// GUARDRAIL: all operations are READ-ONLY on PHI. Payload stores
// AGGREGATE COUNTS ONLY — no NHIs / names / DOBs ever enter the blob.
// Patient-level audit lives on capitation_claim_lines, not here.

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

function requireAdminOrBilling(auth) {
  const p = auth?.provider
  return !!(p && (p.is_admin || p.is_billing_admin))
}
function requireAdminOnly(auth) {
  const p = auth?.provider
  return !!(p && p.is_admin)
}

// Age at `asOf` from a date-of-birth string (yyyy-mm-dd or ISO).
// Period-local: report "demographic at period end", not "demographic today".
function ageAtDate(dob, asOf) {
  if (!dob) return null
  const d = new Date(dob)
  const a = asOf ? new Date(asOf) : new Date()
  if (isNaN(d) || isNaN(a)) return null
  let age = a.getFullYear() - d.getFullYear()
  const m = a.getMonth() - d.getMonth()
  if (m < 0 || (m === 0 && a.getDate() < d.getDate())) age--
  return age
}

function ageBand(age) {
  if (age == null) return 'unknown'
  if (age < 15) return '0-14'
  if (age < 25) return '15-24'
  if (age < 65) return '25-64'
  return '65+'
}

// NZ financial year quarter labelling. NZ FY runs Apr-Mar.
//   Q1 = Apr-Jun · Q2 = Jul-Sep · Q3 = Oct-Dec · Q4 = Jan-Mar
// A period starting 2027-04-01 is "FY28 Q1" (FY28 = year ending 2028-03-31).
function periodLabel(periodStart) {
  if (!periodStart) return null
  const d = new Date(periodStart)
  if (isNaN(d)) return null
  const m = d.getUTCMonth() // 0-indexed
  const y = d.getUTCFullYear()
  // Map calendar month → NZ FY quarter + which FY it belongs to.
  //   Apr-Jun (3-5)  → Q1, FY = y+1
  //   Jul-Sep (6-8)  → Q2, FY = y+1
  //   Oct-Dec (9-11) → Q3, FY = y+1
  //   Jan-Mar (0-2)  → Q4, FY = y  (already in the final quarter of FY=y)
  let q, fyEnd
  if (m >= 3 && m <= 5)       { q = 'Q1'; fyEnd = y + 1 }
  else if (m >= 6 && m <= 8)  { q = 'Q2'; fyEnd = y + 1 }
  else if (m >= 9 && m <= 11) { q = 'Q3'; fyEnd = y + 1 }
  else                         { q = 'Q4'; fyEnd = y     }
  const fyShort = String(fyEnd).slice(-2)
  return `FY${fyShort} ${q}`
}

function csvEscape(v) {
  if (v == null) return ''
  const s = String(v)
  if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`
  return s
}

// ── Payload computation ─────────────────────────────────────────────────────
//
// Shape (what preview + get return and what gets snapshotted into
// pho_quarterly_reports.payload):
//
//   { pho_contract: { id, name, slug },
//     period_start, period_end, period_label, generated_at,
//     enrolment_roll: { active_at_period_end, joined_during_period,
//                       left_during_period, net_change,
//                       concession_mix: {...}, age_bands: {...} },
//     recall_campaigns: [ { id, name, campaign_type, fired_at,
//                            sent_count, responded_count, booked_count,
//                            response_rate, booking_rate } ],
//     ltc_reviews: { active_plans_at_period_end, by_condition: {...},
//                    reviews_completed_during_period,
//                    overdue_at_period_end, completion_rate } }
//
// Semantics:
//   period_start inclusive, period_end exclusive (first day of NEXT quarter).
//   "during_period" = date >= period_start AND date <  period_end
//   "at_period_end" = state evaluated at (period_end - 1 day)
//
// LTC review stats are keyed by patient_enrolments.pho_contract_id — we
// join ltc_care_plans → patient_enrolments (active) → pho_contract. Care
// plans for patients NOT enrolled with this PHO are excluded.
async function computeReport(supabase, phoContractId, periodStart, periodEnd) {
  // ── PHO contract header ─────────────────────────────────────────────
  const { data: phoRow, error: phoErr } = await supabase
    .from('pho_contracts').select('id, name, slug').eq('id', phoContractId).maybeSingle()
  if (phoErr) throw new Error(`pho_contracts lookup failed: ${phoErr.message}`)
  if (!phoRow) throw new Error('pho_contract_id not found')

  // Derive "at period end" as the last calendar day of the period
  // (period_end is exclusive, so subtract one day for the snapshot date).
  const periodEndDate = new Date(periodEnd + 'T00:00:00Z')
  periodEndDate.setUTCDate(periodEndDate.getUTCDate() - 1)
  const snapshotDate = periodEndDate.toISOString().slice(0, 10)

  // ── Enrolment roll — active AT period end ────────────────────────────
  // "active at period end" = row is still status='active' AND was enrolled
  // on or before period_end. We trust the live `enrolment_status` field
  // because historical rows get set to transferred_out when a new active
  // row is inserted (see _admin-enrolment.js auto-close behaviour).
  const { data: activeAtEnd, error: activeErr } = await supabase
    .from('patient_enrolments')
    .select('id, patient_id, concession_type, enrolment_date')
    .eq('pho_contract_id', phoContractId)
    .eq('enrolment_status', 'active')
    .lte('enrolment_date', snapshotDate)
  if (activeErr) throw new Error(`enrolment active-at-end failed: ${activeErr.message}`)

  // Hydrate DOBs separately (so patients.date_of_birth never enters the
  // payload — we only consume it to compute age bands, then discard).
  const patientIds = Array.from(new Set((activeAtEnd || []).map(r => r.patient_id).filter(Boolean)))
  let dobMap = new Map()
  if (patientIds.length) {
    // Chunk to stay under the Supabase IN(...) ceiling on very large rolls.
    const CHUNK = 500
    for (let i = 0; i < patientIds.length; i += CHUNK) {
      const slice = patientIds.slice(i, i + CHUNK)
      const { data: ptRows, error: ptErr } = await supabase
        .from('patients').select('id, date_of_birth').in('id', slice)
      if (ptErr) throw new Error(`patients lookup failed: ${ptErr.message}`)
      for (const p of ptRows || []) dobMap.set(p.id, p.date_of_birth)
    }
  }

  const concessionMix = {}
  const ageBands = { '0-14': 0, '15-24': 0, '25-64': 0, '65+': 0, 'unknown': 0 }
  for (const r of activeAtEnd || []) {
    const c = r.concession_type || 'none'
    concessionMix[c] = (concessionMix[c] || 0) + 1
    const age = ageAtDate(dobMap.get(r.patient_id), snapshotDate)
    ageBands[ageBand(age)] += 1
  }

  // ── Joined during period ─────────────────────────────────────────────
  const { count: joinedCount, error: joinedErr } = await supabase
    .from('patient_enrolments')
    .select('id', { count: 'exact', head: true })
    .eq('pho_contract_id', phoContractId)
    .gte('enrolment_date', periodStart)
    .lt('enrolment_date', periodEnd)
  if (joinedErr) throw new Error(`joined_during_period failed: ${joinedErr.message}`)

  // ── Left during period ───────────────────────────────────────────────
  // Rows that flipped to transferred_out / deceased / inactive during the
  // period. Prefer the explicit end_date column (added in
  // 2026-11-29_capitation_claims.sql); fall back to updated_at::date for
  // rows that pre-date the backfill.
  const { data: leftRows, error: leftErr } = await supabase
    .from('patient_enrolments')
    .select('id, enrolment_status, end_date, updated_at')
    .eq('pho_contract_id', phoContractId)
    .in('enrolment_status', ['transferred_out', 'deceased', 'inactive'])
  if (leftErr) throw new Error(`left_during_period failed: ${leftErr.message}`)
  const leftCount = (leftRows || []).filter(r => {
    const d = r.end_date || (r.updated_at ? String(r.updated_at).slice(0, 10) : null)
    return d && d >= periodStart && d < periodEnd
  }).length

  const activeCount = (activeAtEnd || []).length
  const enrolmentRoll = {
    active_at_period_end:  activeCount,
    joined_during_period:  joinedCount || 0,
    left_during_period:    leftCount,
    net_change:            (joinedCount || 0) - leftCount,
    concession_mix:        concessionMix,
    age_bands:             ageBands,
  }

  // ── Recall campaigns ─────────────────────────────────────────────────
  // Campaigns whose fired_at falls in the period AND which target this
  // PHO contract (or which target no specific PHO — those are included
  // because they MAY have reached this PHO's enrolees; the PHO can filter
  // further if they prefer).
  let campaignsQuery = supabase
    .from('recall_campaigns')
    .select('id, name, campaign_type, fired_at, pho_contract_id')
    .gte('fired_at', periodStart)
    .lt('fired_at', periodEnd)
  const { data: campaignRows, error: campaignErr } = await campaignsQuery
  if (campaignErr) throw new Error(`recall_campaigns failed: ${campaignErr.message}`)

  const relevantCampaigns = (campaignRows || []).filter(c =>
    !c.pho_contract_id || c.pho_contract_id === phoContractId
  )

  const recallCampaigns = []
  for (const c of relevantCampaigns) {
    const { data: runs, error: runsErr } = await supabase
      .from('recall_runs')
      .select('status')
      .eq('campaign_id', c.id)
    if (runsErr) throw new Error(`recall_runs failed: ${runsErr.message}`)

    const SENT_STATUSES      = new Set(['sent','delivered','responded','booked','complete'])
    const RESPONDED_STATUSES = new Set(['responded','booked','complete'])
    const BOOKED_STATUSES    = new Set(['booked','complete'])

    let sent = 0, responded = 0, booked = 0
    for (const r of runs || []) {
      if (SENT_STATUSES.has(r.status))      sent++
      if (RESPONDED_STATUSES.has(r.status)) responded++
      if (BOOKED_STATUSES.has(r.status))    booked++
    }
    recallCampaigns.push({
      id:               c.id,
      name:             c.name,
      campaign_type:    c.campaign_type,
      fired_at:         c.fired_at,
      sent_count:       sent,
      responded_count:  responded,
      booked_count:     booked,
      response_rate:    sent > 0 ? +(responded / sent).toFixed(4) : 0,
      booking_rate:     sent > 0 ? +(booked    / sent).toFixed(4) : 0,
    })
  }

  // ── LTC reviews ──────────────────────────────────────────────────────
  // ltc_care_plans has no pho_contract_id; we join via patient_enrolments
  // (active, this PHO). Only care plans for patients enrolled with this
  // PHO at period end are counted.
  const enrolledPatientSet = new Set((activeAtEnd || []).map(r => r.patient_id))

  const { data: planRows, error: planErr } = await supabase
    .from('ltc_care_plans')
    .select('id, patient_id, condition_code, status, last_review_date, next_review_date')
  if (planErr) throw new Error(`ltc_care_plans failed: ${planErr.message}`)

  const myPlans = (planRows || []).filter(p => enrolledPatientSet.has(p.patient_id))

  const byCondition = {}
  let activePlanCount = 0
  let completedInPeriod = 0
  let overdueAtEnd = 0
  for (const p of myPlans) {
    if (p.status === 'active') {
      activePlanCount++
      const c = p.condition_code || 'other'
      byCondition[c] = (byCondition[c] || 0) + 1
      if (p.next_review_date && p.next_review_date < snapshotDate) overdueAtEnd++
    }
    if (p.last_review_date && p.last_review_date >= periodStart && p.last_review_date < periodEnd) {
      completedInPeriod++
    }
  }

  // Top 10 conditions only (strip the long tail from the PHO report).
  const topByCondition = Object.fromEntries(
    Object.entries(byCondition).sort((a, b) => b[1] - a[1]).slice(0, 10)
  )

  const denom = completedInPeriod + overdueAtEnd
  const ltcReviews = {
    active_plans_at_period_end:        activePlanCount,
    by_condition:                      topByCondition,
    reviews_completed_during_period:   completedInPeriod,
    overdue_at_period_end:             overdueAtEnd,
    completion_rate:                   denom > 0 ? +(completedInPeriod / denom).toFixed(4) : 0,
  }

  return {
    pho_contract: { id: phoRow.id, name: phoRow.name, slug: phoRow.slug },
    period_start: periodStart,
    period_end:   periodEnd,
    period_label: periodLabel(periodStart),
    generated_at: new Date().toISOString(),
    enrolment_roll: enrolmentRoll,
    recall_campaigns: recallCampaigns,
    ltc_reviews:  ltcReviews,
  }
}

// ── CSV builder ─────────────────────────────────────────────────────────────
function buildCsv(payload, meta) {
  const lines = []
  // Watermark header — generator + timestamp (task #375 pattern).
  lines.push(`# Tere Health — PHO quarterly report`)
  lines.push(`# PHO: ${payload.pho_contract?.name || ''} (${payload.pho_contract?.slug || ''})`)
  lines.push(`# Period: ${payload.period_label || ''} (${payload.period_start} to ${payload.period_end})`)
  lines.push(`# Generated at: ${meta.generated_at}`)
  lines.push(`# Generated by: ${meta.generated_by_name || 'Unknown'}`)
  lines.push(`# Report ID: ${meta.report_id || '(preview)'}`)
  lines.push('')

  // Section 1 — Enrolment roll
  const er = payload.enrolment_roll || {}
  lines.push('## Enrolment roll')
  lines.push('metric,value')
  lines.push(`active_at_period_end,${csvEscape(er.active_at_period_end)}`)
  lines.push(`joined_during_period,${csvEscape(er.joined_during_period)}`)
  lines.push(`left_during_period,${csvEscape(er.left_during_period)}`)
  lines.push(`net_change,${csvEscape(er.net_change)}`)
  lines.push('')

  // Section 1b — Concession mix
  lines.push('## Concession mix (active at period end)')
  lines.push('concession,count')
  for (const [k, v] of Object.entries(er.concession_mix || {})) {
    lines.push(`${csvEscape(k)},${csvEscape(v)}`)
  }
  lines.push('')

  // Section 1c — Age bands
  lines.push('## Age bands (at period end)')
  lines.push('band,count')
  for (const [k, v] of Object.entries(er.age_bands || {})) {
    lines.push(`${csvEscape(k)},${csvEscape(v)}`)
  }
  lines.push('')

  // Section 2 — Recall campaigns
  lines.push('## Recall campaigns fired during period')
  lines.push('campaign_name,campaign_type,fired_at,sent,responded,booked,response_rate,booking_rate')
  for (const c of payload.recall_campaigns || []) {
    lines.push([
      csvEscape(c.name),
      csvEscape(c.campaign_type),
      csvEscape(c.fired_at),
      csvEscape(c.sent_count),
      csvEscape(c.responded_count),
      csvEscape(c.booked_count),
      csvEscape(c.response_rate),
      csvEscape(c.booking_rate),
    ].join(','))
  }
  if (!(payload.recall_campaigns || []).length) lines.push('(no campaigns fired in period),,,,,,,')
  lines.push('')

  // Section 3 — LTC reviews
  const ltc = payload.ltc_reviews || {}
  lines.push('## LTC reviews')
  lines.push('metric,value')
  lines.push(`active_plans_at_period_end,${csvEscape(ltc.active_plans_at_period_end)}`)
  lines.push(`reviews_completed_during_period,${csvEscape(ltc.reviews_completed_during_period)}`)
  lines.push(`overdue_at_period_end,${csvEscape(ltc.overdue_at_period_end)}`)
  lines.push(`completion_rate,${csvEscape(ltc.completion_rate)}`)
  lines.push('')

  lines.push('## LTC plans by condition (top 10, active at period end)')
  lines.push('condition_code,count')
  for (const [k, v] of Object.entries(ltc.by_condition || {})) {
    lines.push(`${csvEscape(k)},${csvEscape(v)}`)
  }

  return lines.join('\n')
}

// ── Handler ─────────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (!requireAdminOrBilling(auth)) return res.status(403).json({ error: 'Admin only' })

  const supabase = admin()
  const action = req.method === 'GET' ? req.query?.action : (req.body?.action || req.query?.action)
  const actorId   = auth.provider?.id || null
  const actorName = [auth.provider?.first_name, auth.provider?.last_name].filter(Boolean).join(' ')
    || auth.provider?.email
    || 'Unknown'

  // ── LIST PHO CONTRACTS (picker) ─────────────────────────────────────
  if (req.method === 'GET' && action === 'list_pho_contracts') {
    const { data, error } = await supabase
      .from('pho_contracts')
      .select('id, name, slug, active')
      .order('name', { ascending: true })
    if (error) { console.error('[pho-quarterly-reports] pho list failed:', error); return res.status(500).json({ error: 'Server error' }) }
    return res.status(200).json({ pho_contracts: (data || []).filter(r => r.active !== false) })
  }

  // ── LIST saved reports ──────────────────────────────────────────────
  if (req.method === 'GET' && (action === 'list' || !action)) {
    const { data, error } = await supabase
      .from('pho_quarterly_reports')
      .select('id, pho_contract_id, period_start, period_end, period_label, generated_at, generated_by_name')
      .order('period_start', { ascending: false })
      .order('generated_at', { ascending: false })
      .limit(500)
    if (error) { console.error('[pho-quarterly-reports] list failed:', error); return res.status(500).json({ error: 'Server error' }) }

    // Hydrate PHO name for the UI without an extra round trip per row.
    const phoIds = Array.from(new Set((data || []).map(r => r.pho_contract_id).filter(Boolean)))
    let phoMap = new Map()
    if (phoIds.length) {
      const { data: phos } = await supabase.from('pho_contracts').select('id, name, slug').in('id', phoIds)
      phoMap = new Map((phos || []).map(r => [r.id, r]))
    }
    const reports = (data || []).map(r => ({
      id: r.id,
      pho_contract_id: r.pho_contract_id,
      pho_contract: phoMap.get(r.pho_contract_id) || null,
      period_start: r.period_start,
      period_end:   r.period_end,
      period_label: r.period_label,
      generated_at: r.generated_at,
      generated_by_name: r.generated_by_name,
    }))
    return res.status(200).json({ reports })
  }

  // ── GET one saved snapshot ──────────────────────────────────────────
  if (req.method === 'GET' && action === 'get') {
    const id = req.query.id
    if (!id) return res.status(400).json({ error: 'id required' })
    const { data, error } = await supabase
      .from('pho_quarterly_reports')
      .select('*')
      .eq('id', String(id))
      .maybeSingle()
    if (error) { console.error('[pho-quarterly-reports] get failed:', error); return res.status(500).json({ error: 'Server error' }) }
    if (!data) return res.status(404).json({ error: 'Report not found' })
    return res.status(200).json({
      id: data.id,
      pho_contract_id: data.pho_contract_id,
      period_start: data.period_start,
      period_end:   data.period_end,
      period_label: data.period_label,
      generated_at: data.generated_at,
      generated_by_name: data.generated_by_name,
      payload:      data.payload,
    })
  }

  // ── PREVIEW (compute, no save) ──────────────────────────────────────
  if (req.method === 'POST' && action === 'preview') {
    const b = req.body || {}
    if (!b.pho_contract_id || !b.period_start || !b.period_end) {
      return res.status(400).json({ error: 'pho_contract_id, period_start, period_end required' })
    }
    try {
      const payload = await computeReport(supabase, b.pho_contract_id, b.period_start, b.period_end)
      return res.status(200).json({ payload })
    } catch (e) {
      console.error('[pho-quarterly-reports] preview failed:', e)
      return res.status(400).json({ error: e.message || 'Preview failed' })
    }
  }

  // ── GENERATE + SAVE (admin only — snapshots are the auditable artefact) ──
  if (req.method === 'POST' && action === 'generate') {
    if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only (generate)' })
    const b = req.body || {}
    if (!b.pho_contract_id || !b.period_start || !b.period_end) {
      return res.status(400).json({ error: 'pho_contract_id, period_start, period_end required' })
    }
    let payload
    try {
      payload = await computeReport(supabase, b.pho_contract_id, b.period_start, b.period_end)
    } catch (e) {
      console.error('[pho-quarterly-reports] generate compute failed:', e)
      return res.status(400).json({ error: e.message || 'Report computation failed' })
    }
    const { data, error } = await supabase.from('pho_quarterly_reports').insert({
      pho_contract_id:   b.pho_contract_id,
      period_start:      b.period_start,
      period_end:        b.period_end,
      period_label:      payload.period_label,
      payload,
      generated_by:      actorId,
      generated_by_name: actorName,
    }).select().single()
    if (error) { console.error('[pho-quarterly-reports] generate failed:', error); return res.status(500).json({ error: error.message || 'Server error' }) }

    await writeAuditEvent(req, auth, {
      event_type: 'pho_report.generated',
      resource_type: 'pho_quarterly_report',
      resource_id: data.id,
      metadata: {
        pho_contract_id: b.pho_contract_id,
        period_start: b.period_start,
        period_end:   b.period_end,
        period_label: payload.period_label,
      },
    })
    return res.status(201).json({
      id: data.id,
      period_label: data.period_label,
      generated_at: data.generated_at,
      payload: data.payload,
    })
  }

  // ── EXPORT CSV ──────────────────────────────────────────────────────
  if (req.method === 'GET' && action === 'export_csv') {
    const id = req.query.id
    if (!id) return res.status(400).json({ error: 'id required' })
    const { data, error } = await supabase
      .from('pho_quarterly_reports').select('*').eq('id', String(id)).maybeSingle()
    if (error) { console.error('[pho-quarterly-reports] export_csv load failed:', error); return res.status(500).json({ error: 'Server error' }) }
    if (!data) return res.status(404).json({ error: 'Report not found' })

    const csv = buildCsv(data.payload || {}, {
      generated_at:      data.generated_at,
      generated_by_name: data.generated_by_name,
      report_id:         data.id,
    })
    const label = (data.period_label || `${data.period_start}_to_${data.period_end}`).replace(/\s+/g, '-')
    const slug  = (data.payload?.pho_contract?.slug || 'pho').replace(/[^a-z0-9-]+/gi, '-')
    const filename = `tere-pho-quarterly-${slug}-${label}.csv`
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)

    // Fire-and-forget audit — export is PHI-adjacent (even though aggregate-only).
    writeAuditEvent(req, auth, {
      event_type:    'pho_report.exported',
      resource_type: 'pho_quarterly_report',
      resource_id:   data.id,
      metadata:      { report_id: data.id, format: 'csv' },
    }).catch(() => {})

    return res.status(200).send(csv)
  }

  // ── EXPORT PDF (TODO) ───────────────────────────────────────────────
  // Pending: wire into existing PDF builder (api/_generate-*.js family
  // use pdfkit + the shared Tere header). CSV is the primary export for
  // Phase 5; PDF deferred so this PR doesn't tangle with the brittle
  // generator font-loading paths.
  if (req.method === 'GET' && action === 'export_pdf') {
    return res.status(501).json({ error: 'PDF export not yet implemented. Use export_csv.' })
  }

  return res.status(405).json({ error: 'Method / action not allowed' })
}
