// Admin surface for GP-PMS Phase 5 quarterly PHO capitation claims.
//
// Capitation is the OTHER half of GP-PMS revenue alongside per-consult fees:
// the PHO pays Tere a flat quarterly amount per enrolled patient regardless
// of how often (or if) they consulted. This endpoint runs the generate →
// approve → invoice → paid lifecycle against the capitation_claims /
// capitation_claim_lines audit ledger (see supabase/2026-11-29_capitation_claims.sql).
//
// Trust bar: the PHO may later dispute the enrolled count. Every claim keeps
// a per-enrollee snapshot row (capitation_claim_lines) so Tere can produce
// the roll it billed against, even if downstream patient_enrolments rows
// mutate (transfer-out, correction, deceased, etc).
//
// Pro-rata semantics — a patient enrolled for only part of the quarter is
// billed pro rata: `line_amount = rate * (days_in_period / days_in_quarter)`.
// A patient enrolled the full quarter → fraction = 1. This both days_in_period
// and pro_rata_fraction are stored on the line for audit transparency.
//
// Role model (money movement is is_admin-only):
//   read (list / get / preview_generate) → is_admin OR is_billing_admin
//   write / state transitions            → is_admin only
//     * generate      — inserts draft claim + lines
//     * approve       — draft → approved
//     * mark_invoiced — approved → invoiced  (+ invoice_number + optional pdf_url)
//     * mark_paid     — invoiced → paid       (+ paid_amount + paid_at default now)
//     * cancel        — any-non-paid → cancelled   (paid is terminal; file a
//                        negative claim if a payment later reverses — future work)
//
// Actions:
//   GET  ?action=list[&pho_contract_id=&status=&year=&page=1&per_page=50]
//                                     → claims list (default = all, grouped
//                                       in response by contract, period DESC)
//   GET  ?action=get&id=<uuid>        → full claim + up to 2000 claim_lines
//   GET  ?action=list_contracts       → convenience lookup for the picker
//                                       (mirrors admin-enrolment helper)
//   GET  ?action=export_csv&id=<uuid>[&exporter=...]
//                                     → CSV of claim_lines, watermarked with
//                                       exporter + timestamp as row 1
//   POST ?action=preview_generate     → dry-run: { enrolled_count, total_amount,
//                                                  sample_lines: [first 20] }
//                                       body: { pho_contract_id, period_start, period_end }
//   POST ?action=generate             → actually insert draft claim + lines
//                                       body: { pho_contract_id, period_start, period_end,
//                                               period_label? }
//   POST ?action=approve&id=<uuid>    → draft → approved
//   POST ?action=mark_invoiced        → approved → invoiced
//                                       body: { id, invoice_number, invoice_pdf_url? }
//   POST ?action=mark_paid            → invoiced → paid
//                                       body: { id, paid_amount, paid_at? }
//   POST ?action=cancel&id=<uuid>     → * → cancelled  (rejects if paid)
//                                       body: { reason? }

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

// ── Date helpers ─────────────────────────────────────────────────────────────
// All date math here operates on YYYY-MM-DD strings (DATE columns in Postgres)
// so we never cross into timezone/DST territory. UTC midnight is used for the
// JS Date objects purely for arithmetic — we never format back through the
// local TZ, only ISO slicing.

function toUtcDate(s) {
  // 'YYYY-MM-DD' → Date at UTC midnight. Reject anything we can't parse so
  // we don't silently pro-rata off NaN.
  if (!s) return null
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return null
  const d = new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10)))
  return isNaN(d.getTime()) ? null : d
}
function diffDaysExclusive(startIso, endIsoExclusive) {
  // Days in [start, end). Period end is exclusive per the schema convention
  // (period_end = first day of NEXT quarter).
  const a = toUtcDate(startIso)
  const b = toUtcDate(endIsoExclusive)
  if (!a || !b) return 0
  return Math.round((b.getTime() - a.getTime()) / (24 * 60 * 60 * 1000))
}
function maxIso(a, b) {
  const da = toUtcDate(a); const db = toUtcDate(b)
  if (!da) return b; if (!db) return a
  return da.getTime() >= db.getTime() ? a : b
}
function minIso(a, b) {
  const da = toUtcDate(a); const db = toUtcDate(b)
  if (!da) return b; if (!db) return a
  return da.getTime() <= db.getTime() ? a : b
}

// ── Enrolment overlap computation ────────────────────────────────────────────
// A patient is counted if their enrolment's date-range overlaps the claim
// period [period_start, period_end).
//
// Close-date sourcing (priority order):
//   1. end_date — the explicit column added in 2026-11-29_capitation_claims.sql.
//   2. updated_at::date — legacy fallback for terminal-status rows whose end_date
//      hasn't been backfilled yet. (The migration backfills terminal rows but
//      newly-written code should always SET end_date explicitly.)
//
// The spec also asks us to include:
//   • rows whose status='active' at period_end, OR
//   • rows currently transferred_out whose close date falls inside the period
// So we fetch both actives AND recently-closed rows, then filter on overlap.
function closeDateFor(row) {
  if (!row) return null
  if (row.enrolment_status === 'active') return null
  // Explicit end_date wins when present (post-migration standard).
  if (row.end_date) {
    const m = String(row.end_date).match(/^(\d{4})-(\d{2})-(\d{2})/)
    if (m) return `${m[1]}-${m[2]}-${m[3]}`
  }
  // Legacy fallback — any row written before admin-enrolment started stamping
  // end_date explicitly closes on the status-flip timestamp.
  if (row.updated_at) {
    const m = String(row.updated_at).match(/^(\d{4})-(\d{2})-(\d{2})/)
    if (m) return `${m[1]}-${m[2]}-${m[3]}`
  }
  return null
}

function computeLine(row, periodStart, periodEnd) {
  // Return the shaped line_row or null if there's no period overlap.
  const enrolStart = row.enrolment_date
  const enrolEnd = closeDateFor(row) // null = still active
  const effectiveEnd = enrolEnd ? minIso(enrolEnd, periodEnd) : periodEnd
  const lineStart = maxIso(enrolStart, periodStart)
  const lineEnd = effectiveEnd
  const days = diffDaysExclusive(lineStart, lineEnd)
  if (days <= 0) return null
  return { lineStart, lineEnd, days }
}

// ── Patient / contract hydrate for responses ─────────────────────────────────
async function hydrateClaims(supabase, rows) {
  if (!rows?.length) return []
  const contractIds = Array.from(new Set(rows.map(r => r.pho_contract_id).filter(Boolean)))
  const providerIds = Array.from(new Set([
    ...rows.map(r => r.approved_by).filter(Boolean),
    ...rows.map(r => r.created_by).filter(Boolean),
  ]))
  const [phos, provs] = await Promise.all([
    contractIds.length
      ? supabase.from('pho_contracts').select('id, name, slug').in('id', contractIds)
      : Promise.resolve({ data: [] }),
    providerIds.length
      ? supabase.from('providers').select('id, first_name, last_name, email').in('id', providerIds)
      : Promise.resolve({ data: [] }),
  ])
  const phoMap = new Map((phos.data || []).map(r => [r.id, r]))
  const provMap = new Map((provs.data || []).map(r => [r.id, r]))
  return rows.map(r => ({
    ...r,
    pho_contract: phoMap.get(r.pho_contract_id) || null,
    approved_by_provider: provMap.get(r.approved_by) || null,
    created_by_provider: provMap.get(r.created_by) || null,
  }))
}

async function hydrateLines(supabase, lines) {
  if (!lines?.length) return []
  const patientIds = Array.from(new Set(lines.map(l => l.patient_id).filter(Boolean)))
  const { data: pts } = patientIds.length
    ? await supabase.from('patients').select('id, first_name, last_name, nhi, date_of_birth').in('id', patientIds)
    : { data: [] }
  const ptMap = new Map((pts || []).map(p => [p.id, p]))
  return lines.map(l => ({ ...l, patient: ptMap.get(l.patient_id) || null }))
}

function csvEscape(v) {
  if (v == null) return ''
  const s = String(v)
  if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`
  return s
}

// ── Preview + generate shared core ───────────────────────────────────────────
// Reads the contract + relevant enrolments and produces the line set. Pure
// read (no inserts) so preview_generate and generate both reuse it. Returns
// `{ error }` on validation / lookup failure, else `{ contract, lines,
//    total_amount, enrolled_count, daysInQuarter }`.
async function buildClaimPreview(supabase, { pho_contract_id, period_start, period_end }) {
  if (!pho_contract_id)       return { error: 'pho_contract_id required' }
  if (!period_start || !period_end) return { error: 'period_start and period_end required (ISO dates)' }
  const dStart = toUtcDate(period_start)
  const dEnd   = toUtcDate(period_end)
  if (!dStart || !dEnd)       return { error: 'invalid period_start / period_end' }
  if (dEnd.getTime() <= dStart.getTime()) return { error: 'period_end must be after period_start' }

  const daysInQuarter = diffDaysExclusive(period_start, period_end)
  if (daysInQuarter <= 0) return { error: 'period must span at least one day' }

  // Contract + rate lookup. Capitation must be enabled + a rate set.
  const { data: contract, error: cErr } = await supabase
    .from('pho_contracts')
    .select('id, name, slug, capitation_rate_per_quarter, capitation_enabled, active')
    .eq('id', pho_contract_id)
    .maybeSingle()
  if (cErr) return { error: cErr.message || 'contract lookup failed' }
  if (!contract) return { error: 'pho_contract not found' }
  if (contract.active === false) return { error: 'pho_contract is inactive' }
  if (!contract.capitation_enabled) return { error: 'capitation_enabled is false on this contract' }
  const rate = Number(contract.capitation_rate_per_quarter)
  if (!(rate > 0)) return { error: 'capitation_rate_per_quarter is not set on this contract' }

  // Pull every enrolment on this contract whose enrolment_date <= period_end
  // AND is either still-active OR was closed at some point. The overlap
  // filter rejects any that resolved before period_start. Status filter is
  // deliberately broad — we trust computeLine() to reject out-of-window rows.
  // Only skip the rows a human would never bill (deceased before period_start,
  // inactive long ago) at JS time to keep the SQL predicate small.
  const { data: enrolments, error: eErr } = await supabase
    .from('patient_enrolments')
    .select('id, patient_id, enrolment_date, enrolment_status, concession_type, end_date, updated_at')
    .eq('pho_contract_id', pho_contract_id)
    .lte('enrolment_date', period_end)
    .in('enrolment_status', ['active', 'transferred_out', 'deceased', 'inactive'])
  if (eErr) return { error: eErr.message || 'enrolments lookup failed' }

  const lines = []
  for (const row of enrolments || []) {
    const span = computeLine(row, period_start, period_end)
    if (!span) continue
    const fraction = Math.min(1, span.days / daysInQuarter)
    const lineAmount = Math.round(rate * fraction * 100) / 100
    lines.push({
      enrolment: row,
      patient_id: row.patient_id,
      concession_type: row.concession_type,
      enrolment_start_date: row.enrolment_date,
      enrolment_end_date: closeDateFor(row),
      days_in_period: span.days,
      pro_rata_fraction: Math.round(fraction * 10000) / 10000,
      line_amount: lineAmount,
    })
  }
  const total = lines.reduce((s, l) => s + Number(l.line_amount || 0), 0)
  const total_amount = Math.round(total * 100) / 100

  return { contract, lines, total_amount, enrolled_count: lines.length, daysInQuarter, rate }
}

// ── Main handler ─────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (!requireAdminOrBilling(auth)) return res.status(403).json({ error: 'Admin only' })

  const supabase = admin()
  const action = req.method === 'GET' ? req.query?.action : (req.body?.action || req.query?.action)
  const actorId = auth.provider?.id || null

  // ── LIST CONTRACTS (convenience picker; mirrors admin-enrolment helper) ──
  if (req.method === 'GET' && action === 'list_contracts') {
    const { data, error } = await supabase
      .from('pho_contracts')
      .select('id, name, slug, capitation_rate_per_quarter, capitation_enabled, active')
      .order('name', { ascending: true })
    if (error) { console.error('[capitation-claims] contract list failed:', error); return res.status(500).json({ error: 'Server error' }) }
    return res.status(200).json({
      contracts: (data || []).filter(r => r.active !== false),
    })
  }

  // ── LIST claims ─────────────────────────────────────────────────────────
  if (req.method === 'GET' && (action === 'list' || !action)) {
    const page     = Math.max(1, parseInt(req.query.page || '1', 10))
    const per_page = Math.min(200, Math.max(1, parseInt(req.query.per_page || '50', 10)))
    const from = (page - 1) * per_page
    const to   = from + per_page - 1

    let q = supabase.from('capitation_claims').select('*', { count: 'exact' })
      .order('period_start', { ascending: false })
      .order('generated_at', { ascending: false })
      .range(from, to)

    if (req.query.pho_contract_id) q = q.eq('pho_contract_id', String(req.query.pho_contract_id))
    if (req.query.status)          q = q.eq('status', String(req.query.status))
    if (req.query.year) {
      const y = parseInt(req.query.year, 10)
      if (Number.isFinite(y)) {
        q = q.gte('period_start', `${y}-01-01`).lte('period_start', `${y}-12-31`)
      }
    }

    const { data, error, count } = await q
    if (error) { console.error('[capitation-claims] list failed:', error); return res.status(500).json({ error: 'Server error' }) }

    const hydrated = await hydrateClaims(supabase, data || [])

    // Group by contract for the UI's "claims grouped by contract" shape.
    // Preserve period-DESC order inside each group (matches the SQL order).
    const grouped = {}
    for (const r of hydrated) {
      const key = r.pho_contract_id || '__none__'
      if (!grouped[key]) grouped[key] = { pho_contract: r.pho_contract, claims: [] }
      grouped[key].claims.push(r)
    }

    // Also compute YTD totals — current calendar year, status-bucketed.
    const thisYear = new Date().getUTCFullYear()
    const ytdRows = hydrated.filter(r => r.period_start?.startsWith(String(thisYear)))
    const sumFor = (status) => ytdRows
      .filter(r => r.status === status)
      .reduce((s, r) => s + Number(r.paid_amount || r.computed_amount || 0), 0)
    const totals = {
      year: thisYear,
      draft_amount:     Math.round(sumFor('draft') * 100) / 100,
      approved_amount:  Math.round(sumFor('approved') * 100) / 100,
      invoiced_amount:  Math.round(sumFor('invoiced') * 100) / 100,
      paid_amount:      Math.round(sumFor('paid') * 100) / 100,
    }
    totals.outstanding_amount = Math.round(
      (totals.approved_amount + totals.invoiced_amount) * 100
    ) / 100

    return res.status(200).json({
      claims: hydrated,
      grouped,
      totals,
      total: count ?? hydrated.length,
      page,
      per_page,
    })
  }

  // ── GET one claim (full detail + up to 2000 lines) ──────────────────────
  if (req.method === 'GET' && action === 'get') {
    const id = req.query.id
    if (!id) return res.status(400).json({ error: 'id query param required' })

    const { data: claim, error } = await supabase
      .from('capitation_claims').select('*').eq('id', id).maybeSingle()
    if (error) { console.error('[capitation-claims] get failed:', error); return res.status(500).json({ error: 'Server error' }) }
    if (!claim) return res.status(404).json({ error: 'claim not found' })

    const [hydratedClaim] = await hydrateClaims(supabase, [claim])

    const { data: lineRows, error: lErr } = await supabase
      .from('capitation_claim_lines')
      .select('*')
      .eq('claim_id', id)
      .order('created_at', { ascending: true })
      .limit(2000)
    if (lErr) { console.error('[capitation-claims] get lines failed:', lErr); return res.status(500).json({ error: 'Server error' }) }
    const lines = await hydrateLines(supabase, lineRows || [])

    return res.status(200).json({ claim: hydratedClaim, lines, line_count: lines.length })
  }

  // ── EXPORT CSV (one row per claim_line; watermark row at top) ───────────
  if (req.method === 'GET' && action === 'export_csv') {
    const id = req.query.id
    if (!id) return res.status(400).json({ error: 'id query param required' })

    const { data: claim, error } = await supabase
      .from('capitation_claims').select('*').eq('id', id).maybeSingle()
    if (error || !claim) return res.status(404).json({ error: 'claim not found' })
    const [hydratedClaim] = await hydrateClaims(supabase, [claim])

    const { data: lineRows, error: lErr } = await supabase
      .from('capitation_claim_lines')
      .select('*')
      .eq('claim_id', id)
      .order('created_at', { ascending: true })
      .limit(10000) // export can be much larger than the UI detail view
    if (lErr) { console.error('[capitation-claims] export lines failed:', lErr); return res.status(500).json({ error: 'Server error' }) }
    const lines = await hydrateLines(supabase, lineRows || [])

    const exporterName = [auth.provider?.first_name, auth.provider?.last_name].filter(Boolean).join(' ') ||
                         auth.provider?.email || 'unknown'
    // Watermark row (task #375 pattern). First CSV row is a provenance note,
    // not a data record. Any PHO-side script will skip the first row that
    // doesn't match the header — document this in the row text.
    const stamp = new Date().toISOString()
    const watermark = `# CONFIDENTIAL — Tere Health capitation claim · contract=${hydratedClaim?.pho_contract?.name || ''} · period=${claim.period_label || `${claim.period_start} to ${claim.period_end}`} · exported_by=${exporterName} · exported_at=${stamp}`
    const header = [
      'patient_nhi', 'first_name', 'last_name', 'date_of_birth',
      'concession_type', 'enrolment_start_date', 'enrolment_end_date',
      'days_in_period', 'pro_rata_fraction', 'line_amount_nzd',
    ]
    const out = [watermark, header.join(',')]
    for (const l of lines) {
      out.push([
        csvEscape(l.patient_nhi || l.patient?.nhi),
        csvEscape(l.patient?.first_name),
        csvEscape(l.patient?.last_name),
        csvEscape(l.patient?.date_of_birth),
        csvEscape(l.concession_type),
        csvEscape(l.enrolment_start_date),
        csvEscape(l.enrolment_end_date),
        csvEscape(l.days_in_period),
        csvEscape(l.pro_rata_fraction),
        csvEscape(l.line_amount),
      ].join(','))
    }
    const filename = `tere-capitation-${(hydratedClaim?.pho_contract?.slug || 'claim')}-${claim.period_start}.csv`
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    return res.status(200).send(out.join('\n'))
  }

  // ── PREVIEW GENERATE (dry run; read-only) ───────────────────────────────
  if (req.method === 'POST' && action === 'preview_generate') {
    const b = req.body || {}
    const built = await buildClaimPreview(supabase, {
      pho_contract_id: b.pho_contract_id,
      period_start: b.period_start,
      period_end: b.period_end,
    })
    if (built.error) return res.status(400).json({ error: built.error })

    // First 20 for the modal preview. Hydrate so admin sees names/NHIs.
    const sampleLines = built.lines.slice(0, 20)
    const patientIds = Array.from(new Set(sampleLines.map(l => l.patient_id)))
    const { data: pts } = patientIds.length
      ? await supabase.from('patients').select('id, first_name, last_name, nhi, date_of_birth').in('id', patientIds)
      : { data: [] }
    const ptMap = new Map((pts || []).map(p => [p.id, p]))
    const preview = sampleLines.map(l => ({
      patient: ptMap.get(l.patient_id) || null,
      concession_type: l.concession_type,
      enrolment_start_date: l.enrolment_start_date,
      enrolment_end_date: l.enrolment_end_date,
      days_in_period: l.days_in_period,
      pro_rata_fraction: l.pro_rata_fraction,
      line_amount: l.line_amount,
    }))

    return res.status(200).json({
      pho_contract: { id: built.contract.id, name: built.contract.name, slug: built.contract.slug },
      rate_per_quarter: built.rate,
      period_start: b.period_start,
      period_end: b.period_end,
      days_in_quarter: built.daysInQuarter,
      enrolled_count: built.enrolled_count,
      total_amount: built.total_amount,
      sample_lines: preview,
    })
  }

  // ── GENERATE (admin only; inserts draft claim + all lines) ──────────────
  if (req.method === 'POST' && action === 'generate') {
    if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only (money movement)' })

    const b = req.body || {}
    const built = await buildClaimPreview(supabase, {
      pho_contract_id: b.pho_contract_id,
      period_start: b.period_start,
      period_end: b.period_end,
    })
    if (built.error) return res.status(400).json({ error: built.error })

    // Reject double-generation for the same (contract, period) unless the
    // prior claim was cancelled. Matches the schema's partial unique index
    // (idx_capitation_claims_unique_active_period) but check here first so
    // we can return a clean 409 instead of a 500 on insert failure.
    const { data: existing } = await supabase
      .from('capitation_claims')
      .select('id, status, period_label')
      .eq('pho_contract_id', b.pho_contract_id)
      .eq('period_start', b.period_start)
      .eq('period_end', b.period_end)
      .neq('status', 'cancelled')
      .maybeSingle()
    if (existing) {
      return res.status(409).json({
        error: `An active claim already exists for this contract + period (status: ${existing.status}). Cancel it first to regenerate.`,
        existing_claim_id: existing.id,
      })
    }

    // Insert the claim header first, then the line batch. CASCADE on lines
    // means a failed middle batch can be rolled back by deleting the claim.
    const { data: newClaim, error: insErr } = await supabase
      .from('capitation_claims')
      .insert({
        pho_contract_id: b.pho_contract_id,
        period_start: b.period_start,
        period_end: b.period_end,
        period_label: b.period_label || null,
        enrolled_count: built.enrolled_count,
        rate_per_quarter: built.rate,
        computed_amount: built.total_amount,
        status: 'draft',
        created_by: actorId,
      })
      .select()
      .single()
    if (insErr) {
      console.error('[capitation-claims] insert claim failed:', insErr)
      return res.status(500).json({ error: insErr.message || 'Server error' })
    }

    // Patient NHI snapshot — one small lookup so every line row carries the
    // NHI that was live at generation time, independent of future patient
    // record changes. Batch in chunks of 500 to stay under Postgres row limits.
    const patientIds = Array.from(new Set(built.lines.map(l => l.patient_id).filter(Boolean)))
    const { data: pts } = patientIds.length
      ? await supabase.from('patients').select('id, nhi').in('id', patientIds)
      : { data: [] }
    const nhiMap = new Map((pts || []).map(p => [p.id, p.nhi]))

    const lineRows = built.lines.map(l => ({
      claim_id: newClaim.id,
      patient_id: l.patient_id,
      patient_nhi: nhiMap.get(l.patient_id) || null,
      concession_type: l.concession_type,
      enrolment_start_date: l.enrolment_start_date,
      enrolment_end_date: l.enrolment_end_date,
      days_in_period: l.days_in_period,
      pro_rata_fraction: l.pro_rata_fraction,
      line_amount: l.line_amount,
    }))

    // Chunked insert. If any chunk fails we delete the parent claim so we
    // don't leave a partially-populated row around that would block regen.
    const CHUNK = 500
    for (let i = 0; i < lineRows.length; i += CHUNK) {
      const chunk = lineRows.slice(i, i + CHUNK)
      const { error: linesErr } = await supabase.from('capitation_claim_lines').insert(chunk)
      if (linesErr) {
        console.error('[capitation-claims] insert lines failed @', i, linesErr)
        await supabase.from('capitation_claims').delete().eq('id', newClaim.id)
        return res.status(500).json({ error: linesErr.message || 'line insert failed; claim rolled back' })
      }
    }

    const [hydrated] = await hydrateClaims(supabase, [newClaim])
    return res.status(201).json({ claim: hydrated, line_count: lineRows.length })
  }

  // ── APPROVE (admin only; draft → approved) ──────────────────────────────
  if (req.method === 'POST' && action === 'approve') {
    if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only (money movement)' })
    const id = req.query.id || req.body?.id
    if (!id) return res.status(400).json({ error: 'id required' })

    const { data: existing } = await supabase
      .from('capitation_claims').select('id, status').eq('id', id).maybeSingle()
    if (!existing) return res.status(404).json({ error: 'claim not found' })
    if (existing.status !== 'draft') {
      return res.status(409).json({ error: `Can only approve from draft (current: ${existing.status})` })
    }
    const { data, error } = await supabase
      .from('capitation_claims')
      .update({ status: 'approved', approved_by: actorId, approved_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single()
    if (error) { console.error('[capitation-claims] approve failed:', error); return res.status(500).json({ error: error.message || 'Server error' }) }
    const [hydrated] = await hydrateClaims(supabase, [data])
    return res.status(200).json({ claim: hydrated })
  }

  // ── MARK INVOICED (admin only; approved → invoiced) ─────────────────────
  if (req.method === 'POST' && action === 'mark_invoiced') {
    if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only (money movement)' })
    const b = req.body || {}
    const id = b.id || req.query.id
    if (!id) return res.status(400).json({ error: 'id required' })
    const invoice_number = (b.invoice_number || '').trim()
    if (!invoice_number) return res.status(400).json({ error: 'invoice_number required' })

    const { data: existing } = await supabase
      .from('capitation_claims').select('id, status').eq('id', id).maybeSingle()
    if (!existing) return res.status(404).json({ error: 'claim not found' })
    if (existing.status !== 'approved') {
      return res.status(409).json({ error: `Can only invoice from approved (current: ${existing.status})` })
    }
    const invoice_pdf_url = b.invoice_pdf_url ? String(b.invoice_pdf_url).trim() : null
    const { data, error } = await supabase
      .from('capitation_claims')
      .update({
        status: 'invoiced',
        invoiced_at: new Date().toISOString(),
        invoice_number,
        invoice_pdf_url,
      })
      .eq('id', id)
      .select()
      .single()
    if (error) { console.error('[capitation-claims] invoice failed:', error); return res.status(500).json({ error: error.message || 'Server error' }) }
    const [hydrated] = await hydrateClaims(supabase, [data])
    return res.status(200).json({ claim: hydrated })
  }

  // ── MARK PAID (admin only; invoiced → paid) ─────────────────────────────
  if (req.method === 'POST' && action === 'mark_paid') {
    if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only (money movement)' })
    const b = req.body || {}
    const id = b.id || req.query.id
    if (!id) return res.status(400).json({ error: 'id required' })
    const paidAmount = Number(b.paid_amount)
    if (!Number.isFinite(paidAmount) || paidAmount < 0) {
      return res.status(400).json({ error: 'paid_amount (non-negative number) required' })
    }
    const paidAtIso = b.paid_at ? new Date(b.paid_at).toISOString() : new Date().toISOString()

    const { data: existing } = await supabase
      .from('capitation_claims').select('id, status').eq('id', id).maybeSingle()
    if (!existing) return res.status(404).json({ error: 'claim not found' })
    if (existing.status !== 'invoiced') {
      return res.status(409).json({ error: `Can only mark paid from invoiced (current: ${existing.status})` })
    }

    const { data, error } = await supabase
      .from('capitation_claims')
      .update({
        status: 'paid',
        paid_at: paidAtIso,
        paid_amount: Math.round(paidAmount * 100) / 100,
      })
      .eq('id', id)
      .select()
      .single()
    if (error) { console.error('[capitation-claims] paid failed:', error); return res.status(500).json({ error: error.message || 'Server error' }) }
    const [hydrated] = await hydrateClaims(supabase, [data])
    return res.status(200).json({ claim: hydrated })
  }

  // ── CANCEL (admin only; any-non-paid → cancelled) ───────────────────────
  if (req.method === 'POST' && action === 'cancel') {
    if (!requireAdminOnly(auth)) return res.status(403).json({ error: 'Admin only (money movement)' })
    const id = req.query.id || req.body?.id
    if (!id) return res.status(400).json({ error: 'id required' })

    const { data: existing } = await supabase
      .from('capitation_claims').select('id, status').eq('id', id).maybeSingle()
    if (!existing) return res.status(404).json({ error: 'claim not found' })
    if (existing.status === 'paid') {
      return res.status(409).json({ error: 'Cannot cancel a paid claim. File a negative claim to reverse a payment.' })
    }
    if (existing.status === 'cancelled') {
      return res.status(409).json({ error: 'Claim is already cancelled.' })
    }

    // Reason captured on invoice_number column would be misleading; we don't
    // have a dedicated metadata column today, so append the reason to the
    // period_label as a cancellation audit trail that's visible in the list
    // view without a schema change.
    const reason = (req.body?.reason || '').toString().trim().slice(0, 200)
    const patch = {
      status: 'cancelled',
    }
    if (reason) {
      // Preserve original label if present, prefix with the cancellation note.
      const { data: cur } = await supabase
        .from('capitation_claims').select('period_label').eq('id', id).maybeSingle()
      const prior = cur?.period_label || ''
      patch.period_label = `${prior ? `${prior} · ` : ''}CANCELLED: ${reason}`.slice(0, 200)
    }
    const { data, error } = await supabase
      .from('capitation_claims')
      .update(patch)
      .eq('id', id)
      .select()
      .single()
    if (error) { console.error('[capitation-claims] cancel failed:', error); return res.status(500).json({ error: error.message || 'Server error' }) }
    const [hydrated] = await hydrateClaims(supabase, [data])
    return res.status(200).json({ claim: hydrated })
  }

  return res.status(405).json({ error: 'Method / action not allowed' })
}
