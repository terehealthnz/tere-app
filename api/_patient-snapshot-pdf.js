// Route "patient-snapshot-pdf" — register in api/handler.js ROUTES as:
//   'patient-snapshot-pdf': () => import('./_patient-snapshot-pdf.js'),
// AND add 'patient-snapshot-pdf' to AUTH_REQUIRED_ROUTES so guardProvider
// fires via the router. (The endpoint re-checks via guardProvider anyway
// as belt + braces.)
//
// POST /api/patient-snapshot-pdf
//   body: { patient_id: uuid }
//   returns: application/pdf stream (A4, single page where it fits)
//   filename: tere-snapshot-{first_initial}{last_name}-{YYYY-MM-DD}.pdf
//
// Builds the one-pager Epic "Patient Summary" equivalent surfaced by
// SnapshotSummary.jsx. All data is pulled server-side under service_role
// (allergies / meds / conditions, last five consults, overdue recalls,
// latest vitals). Watermarked with the exporter's name + timestamp per
// task #375 and audited as `patient_snapshot_exported` so we can trace
// who pulled a chart one-pager and when.
//
// Schema assumptions (task #223 structured history + Phase 4 recalls):
//   patient_allergens    — (allergen, reaction_severity, reaction, is_active)
//   patient_conditions   — (condition, icd10_code, status, onset_date)
//   patient_medications  — (drug, dose, frequency, started_date, is_active)
//   recall_runs          — (patient_id, campaign_id, status, created_at)
//   recall_campaigns     — (template_id, scheduled_fire_at)
//   recall_templates     — (name, action_required)
//   consultations        — (chief_complaint, provider_name, disposition,
//                           patient_hr, patient_bp_systolic, patient_bp_diastolic,
//                           patient_spo2, patient_temp_c, patient_bmi, created_at)
//
// Vitals column names vary by era — we tolerate three common shapes
// (patient_* prefixed, plain hr/bp_sys, or a vitals JSONB blob) and fall
// through on first match. If no latest consult has any vital, the Vitals
// card renders "No vitals recorded".

import PDFDocument from 'pdfkit'
import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'
import { writeAuditEvent } from './_audit-write.js'
import { drawWatermark } from './_pdf-builders.js'

function supabaseAdmin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const NAVY       = '#0D2B45'
const TEAL       = '#0B6E76'
const TEAL_LIGHT = '#D4EEF0'
const RED        = '#DC2626'
const AMBER      = '#B45309'
const SLATE_600  = '#4B5563'
const SLATE_500  = '#6B7280'
const SLATE_400  = '#9CA3AF'
const SLATE_200  = '#E5E7EB'

function calcAge(dob) {
  if (!dob) return null
  const s = String(dob).slice(0, 10)
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s); if (!m) return null
  const [, y, mo, d] = m
  const dt = new Date(Number(y), Number(mo) - 1, Number(d))
  const now = new Date()
  let age = now.getFullYear() - dt.getFullYear()
  const dm = now.getMonth() - dt.getMonth()
  if (dm < 0 || (dm === 0 && now.getDate() < dt.getDate())) age--
  return age
}

function formatNhi(nhi) {
  if (!nhi) return 'No NHI'
  const s = String(nhi).toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (s.length !== 7) return s || 'No NHI'
  return `${s.slice(0, 3)} ${s.slice(3, 6)} ${s.slice(6, 7)}`
}

function sexLabel(sex) {
  if (!sex) return ''
  const s = String(sex).toUpperCase()
  if (s === 'M' || s === 'MALE')   return 'M'
  if (s === 'F' || s === 'FEMALE') return 'F'
  return s
}

function nzDate(iso) {
  if (!iso) return ''
  try { return new Date(iso).toLocaleDateString('en-NZ', { timeZone: 'Pacific/Auckland', day: '2-digit', month: 'short', year: 'numeric' }) }
  catch { return '' }
}

function nzDateTime(iso) {
  if (!iso) return ''
  try { return new Date(iso).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland' }) }
  catch { return '' }
}

function relativeTime(iso) {
  if (!iso) return ''
  const t = new Date(iso).getTime(); if (isNaN(t)) return ''
  const ms = Date.now() - t
  const min = Math.round(ms / 60000)
  if (min < 1)   return 'just now'
  if (min < 60)  return `${min} min ago`
  const hr = Math.round(min / 60)
  if (hr < 24)   return `${hr} hr ago`
  const d = Math.round(hr / 24)
  if (d < 14)    return `${d} day${d === 1 ? '' : 's'} ago`
  const w = Math.round(d / 7)
  if (w < 9)     return `${w} wk${w === 1 ? '' : 's'} ago`
  return nzDate(iso)
}

// Vitals reader — tolerant of three common column shapes on consultations.
function readVitals(consult) {
  if (!consult) return null
  const pick = (a, b) => (a != null ? a : (b != null ? b : null))
  const vitalsBlob = (typeof consult.vitals === 'object' && consult.vitals) ? consult.vitals : {}
  const out = {
    hr:     pick(consult.patient_hr,          pick(consult.hr,     vitalsBlob.hr)),
    bp_sys: pick(consult.patient_bp_systolic, pick(consult.bp_sys, vitalsBlob.bp_sys)),
    bp_dia: pick(consult.patient_bp_diastolic,pick(consult.bp_dia, vitalsBlob.bp_dia)),
    spo2:   pick(consult.patient_spo2,        pick(consult.spo2,   vitalsBlob.spo2)),
    temp:   pick(consult.patient_temp_c,      pick(consult.temp,   vitalsBlob.temp)),
    bmi:    pick(consult.patient_bmi,         pick(consult.bmi,    vitalsBlob.bmi)),
    captured_at: pick(consult.vitals_captured_at, pick(consult.vitals_at, consult.created_at)),
  }
  const hasAny = out.hr || out.bp_sys || out.spo2 || out.temp || out.bmi
  if (!hasAny) return null
  return out
}

function slugFilename(first_name, last_name) {
  const today = new Date().toISOString().slice(0, 10) // YYYY-MM-DD, deterministic
  const first = String(first_name || '').trim().toLowerCase().replace(/[^a-z]/g, '')
  const last  = String(last_name  || '').trim().toLowerCase().replace(/[^a-z]/g, '')
  if (!first && !last) return `tere-snapshot-${today}.pdf`
  return `tere-snapshot-${first.slice(0, 1)}${last}-${today}.pdf`
}

// ── PDF rendering ──────────────────────────────────────────────────────

function buildSnapshotPdf(data) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 36, size: 'A4', bufferPages: true })
    const chunks = []
    doc.on('data', c => chunks.push(c))
    doc.on('end',  () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)

    const W = doc.page.width, H = doc.page.height
    const LEFT = 36, RIGHT = W - 36, CW = RIGHT - LEFT

    // A4 at 210mm × 297mm = 595 × 842 pt. We aim to keep the whole snapshot
    // on one page; if a column overflows we switch to the overflow helper
    // rather than hard-cropping (page-break beats silently truncating a
    // "complete" one-pager).
    const BOTTOM_LIMIT = H - 40  // leave room for footer + watermark pass

    // ── Header bar ────────────────────────────────────────────────────
    doc.rect(0, 0, W, 70).fill(TEAL)
    doc.fillColor('white').font('Helvetica-Bold').fontSize(9)
      .text('SNAPSHOT · PATIENT SUMMARY', LEFT, 14, { characterSpacing: 2 })
    const fullName = [data.patient?.first_name, data.patient?.last_name].filter(Boolean).join(' ') || 'Unknown patient'
    const age = calcAge(data.patient?.dob)
    const sx  = sexLabel(data.patient?.sex)
    const headerLine = [
      fullName,
      age != null ? `${age} y` : null,
      sx || null,
    ].filter(Boolean).join(' · ')
    doc.fillColor('white').font('Helvetica-Bold').fontSize(16).text(headerLine, LEFT, 26)
    const subLine = [
      `NHI ${formatNhi(data.patient?.nhi)}`,
      data.patient?.dob ? `DOB ${nzDate(data.patient.dob)}` : null,
    ].filter(Boolean).join(' · ')
    doc.font('Helvetica').fontSize(9).fillColor('white').text(subLine, LEFT, 50)

    // Deceased banner (if applicable)
    let y = 82
    if (data.patient?.deceased) {
      doc.save()
      doc.rect(LEFT, y, CW, 22).fill('#FEE2E2').strokeColor(RED).lineWidth(2).stroke()
      doc.fillColor(RED).font('Helvetica-Bold').fontSize(10)
        .text('DECEASED  ·  Do not attempt contact. For records continuity only.', LEFT + 10, y + 6, { width: CW - 20 })
      doc.restore()
      y += 30
    }

    // ── Secondary identity row (Contact | Location | GP | Pharmacy) ───
    const idRowH = 36
    doc.save()
    doc.rect(LEFT, y, CW, idRowH).fill(TEAL_LIGHT)
    doc.restore()
    const colW = CW / 4
    const idCols = [
      ['CONTACT',  [data.patient?.phone || 'No phone', data.patient?.email || 'No email']],
      ['LOCATION', [data.patient?.patient_location || 'Unknown', '']],
      ['GP',       [data.patient?.gp_name || 'Not enrolled', data.patient?.gp_email || '']],
      ['PHARMACY', [data.patient?.pharmacy || 'Not nominated', '']],
    ]
    idCols.forEach(([label, lines], i) => {
      const x = LEFT + i * colW
      doc.fillColor(SLATE_500).font('Helvetica-Bold').fontSize(6.5).text(label, x + 8, y + 4, { characterSpacing: 1 })
      doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(9).text(lines[0], x + 8, y + 14, { width: colW - 16, ellipsis: true, height: 10 })
      if (lines[1]) doc.fillColor(SLATE_600).font('Helvetica').fontSize(7.5).text(lines[1], x + 8, y + 25, { width: colW - 16, ellipsis: true, height: 10 })
    })
    y += idRowH + 12

    // ── Three columns ─────────────────────────────────────────────────
    const GUTTER = 10
    const colWidth = (CW - 2 * GUTTER) / 3
    const colX = [LEFT, LEFT + colWidth + GUTTER, LEFT + 2 * (colWidth + GUTTER)]
    const colY = [y, y, y]

    const cardHeader = (ci, title, count, tone = 'default') => {
      let cy = colY[ci]
      // Page break guard — rare on a one-pager but keeps us safe for heavy charts.
      if (cy > BOTTOM_LIMIT - 60) { doc.addPage(); colY[0] = colY[1] = colY[2] = 50; cy = colY[ci] }
      const headerBg = tone === 'warn' ? RED : TEAL
      doc.save()
      doc.rect(colX[ci], cy, colWidth, 18).fill(headerBg)
      doc.restore()
      doc.fillColor('white').font('Helvetica-Bold').fontSize(7.5)
        .text(title, colX[ci] + 8, cy + 5, { width: colWidth - 60, characterSpacing: 1 })
      if (typeof count === 'number') {
        doc.fillColor('white').font('Helvetica-Bold').fontSize(7.5)
          .text(String(count), colX[ci] + colWidth - 20, cy + 5, { width: 14, align: 'right' })
      }
      colY[ci] = cy + 18
    }

    const cardBodyStart = (ci) => {
      colY[ci] += 4
    }

    const writeLine = (ci, text, { bold = false, color = NAVY, size = 8.5, indent = 0 } = {}) => {
      const x = colX[ci] + 8 + indent
      const width = colWidth - 16 - indent
      doc.fillColor(color).font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size)
      doc.text(String(text), x, colY[ci], { width })
      const h = doc.heightOfString(String(text), { width })
      colY[ci] += h + 1
    }

    const rowSep = (ci) => {
      doc.save()
      doc.moveTo(colX[ci] + 8, colY[ci] + 2).lineTo(colX[ci] + colWidth - 8, colY[ci] + 2).strokeColor(SLATE_200).lineWidth(0.5).stroke()
      doc.restore()
      colY[ci] += 5
    }

    const cardBodyEnd = (ci) => {
      // Light rule under each card so bentos read as distinct blocks.
      colY[ci] += 4
    }

    const emptyLine = (ci, msg) => {
      doc.fillColor(SLATE_500).font('Helvetica-Oblique').fontSize(8)
        .text(msg, colX[ci] + 8, colY[ci] + 2, { width: colWidth - 16 })
      colY[ci] += 14
    }

    // Column 1: Problems + Medications
    cardHeader(0, 'ACTIVE PROBLEMS', data.activeConditions?.length || 0)
    cardBodyStart(0)
    if (!data.activeConditions?.length) emptyLine(0, 'None recorded')
    else data.activeConditions.forEach((c) => {
      writeLine(0, c.name || c.condition || 'Unknown', { bold: true })
      const meta = [
        c.code ? c.code : null,
        c.onset_date ? `Onset ${nzDate(c.onset_date)}` : null,
        c.severity || null,
      ].filter(Boolean).join(' · ')
      if (meta) writeLine(0, meta, { color: SLATE_500, size: 7.5 })
      rowSep(0)
    })
    cardBodyEnd(0)

    cardHeader(0, 'ACTIVE MEDICATIONS', data.activeMedications?.length || 0)
    cardBodyStart(0)
    if (!data.activeMedications?.length) emptyLine(0, 'None recorded')
    else data.activeMedications.forEach((m) => {
      writeLine(0, m.name || m.drug || 'Unknown', { bold: true })
      const dose = [m.dose, m.frequency].filter(Boolean).join(' · ')
      if (dose) writeLine(0, dose, { color: SLATE_600, size: 7.5 })
      if (m.started_at) writeLine(0, `Started ${nzDate(m.started_at)}`, { color: SLATE_500, size: 7.5 })
      rowSep(0)
    })
    cardBodyEnd(0)

    // Column 2: Allergies + Vitals
    const hasSevere = (data.activeAllergies || []).some(a => /severe|anaphylaxis|life/i.test(String(a.severity || '')))
    cardHeader(1, 'ALLERGIES', data.activeAllergies?.length || 0, hasSevere ? 'warn' : 'default')
    cardBodyStart(1)
    if (!data.activeAllergies?.length) emptyLine(1, 'No known allergies recorded')
    else data.activeAllergies.forEach((a) => {
      const name = a.name || a.allergen || 'Unknown'
      const sev  = a.severity ? ` [${String(a.severity).toUpperCase()}]` : ''
      writeLine(1, `${name}${sev}`, { bold: true })
      if (a.reaction) writeLine(1, a.reaction, { color: SLATE_600, size: 7.5 })
      rowSep(1)
    })
    cardBodyEnd(1)

    cardHeader(1, 'LATEST VITALS')
    cardBodyStart(1)
    const v = data.latestVitals
    if (!v || !v.captured_at) {
      emptyLine(1, 'No vitals recorded')
    } else {
      const cells = [
        ['HR',   v.hr != null   ? `${v.hr} bpm` : null],
        ['BP',   (v.bp_sys && v.bp_dia) ? `${v.bp_sys}/${v.bp_dia} mmHg` : null],
        ['SpO2', v.spo2 != null ? `${v.spo2}%` : null],
        ['Temp', v.temp != null ? `${v.temp} °C` : null],
        ['BMI',  v.bmi  != null ? String(v.bmi) : null],
      ].filter(([, val]) => val != null)
      if (!cells.length) {
        emptyLine(1, 'No vitals recorded')
      } else {
        // Two-column grid inside the card
        const gridX = colX[1] + 8
        const gridW = (colWidth - 16) / 2
        for (let i = 0; i < cells.length; i += 2) {
          const left  = cells[i]
          const right = cells[i + 1]
          doc.fillColor(SLATE_500).font('Helvetica').fontSize(6.5).text(left[0], gridX, colY[1], { characterSpacing: 1 })
          doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(10).text(left[1], gridX, colY[1] + 8)
          if (right) {
            doc.fillColor(SLATE_500).font('Helvetica').fontSize(6.5).text(right[0], gridX + gridW, colY[1], { characterSpacing: 1 })
            doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(10).text(right[1], gridX + gridW, colY[1] + 8)
          }
          colY[1] += 22
        }
        writeLine(1, relativeTime(v.captured_at), { color: SLATE_500, size: 7 })
      }
    }
    cardBodyEnd(1)

    // Column 3: Encounters + Recalls
    cardHeader(2, 'RECENT ENCOUNTERS', data.recentEncounters?.length || 0)
    cardBodyStart(2)
    if (!data.recentEncounters?.length) emptyLine(2, 'None recorded')
    else data.recentEncounters.slice(0, 5).forEach((e) => {
      writeLine(2, e.chief_complaint || 'Encounter', { bold: true })
      const meta = [relativeTime(e.created_at), e.provider_name, e.disposition].filter(Boolean).join(' · ')
      if (meta) writeLine(2, meta, { color: SLATE_500, size: 7.5 })
      rowSep(2)
    })
    cardBodyEnd(2)

    cardHeader(2, 'OVERDUE RECALLS', data.overdueRecalls?.length || 0, (data.overdueRecalls?.length || 0) > 0 ? 'warn' : 'default')
    cardBodyStart(2)
    if (!data.overdueRecalls?.length) emptyLine(2, 'No overdue recalls')
    else data.overdueRecalls.forEach((r) => {
      writeLine(2, r.template_name || 'Recall', { bold: true })
      const label = typeof r.days_overdue === 'number'
        ? `${r.days_overdue} day${r.days_overdue === 1 ? '' : 's'} overdue`
        : (r.due_at ? `Due ${nzDate(r.due_at)}` : 'Overdue')
      writeLine(2, label, { color: AMBER, size: 7.5, bold: true })
      rowSep(2)
    })
    cardBodyEnd(2)

    // ── Footer on every page ──────────────────────────────────────────
    const pageRange = doc.bufferedPageRange()
    const genLine = `Tere Health · Snapshot generated ${nzDateTime(data.generated_at)} by ${data.exporter || 'clinician'}`
    const useLine = 'For clinical handover and pre-consult review. Not a complete record.'
    for (let i = pageRange.start; i < pageRange.start + pageRange.count; i++) {
      doc.switchToPage(i)
      doc.fillColor(SLATE_400).font('Helvetica-Oblique').fontSize(7.5)
        .text(`${genLine} · Page ${i + 1} of ${pageRange.count}`, LEFT, H - 36, { width: CW })
      doc.fillColor(SLATE_400).font('Helvetica-Oblique').fontSize(7.5)
        .text(useLine, LEFT, H - 24, { width: CW })
    }

    // ── Watermark (task #375) ─────────────────────────────────────────
    drawWatermark(doc, {
      exporter: data.exporter,
      exportedAt: data.generated_at,
      label: 'CONFIDENTIAL · SNAPSHOT',
    })

    doc.end()
  })
}

// ── Handler ────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
  const auth = await guardProvider(req, res); if (!auth) return

  let body = req.body
  if (typeof body === 'string') { try { body = JSON.parse(body) } catch { body = {} } }
  const patient_id = body?.patient_id
  if (!patient_id || !UUID_RE.test(String(patient_id))) {
    return res.status(400).json({ error: 'patient_id (uuid) required' })
  }

  const supabase = supabaseAdmin()

  // Patient row
  const { data: patient, error: pErr } = await supabase
    .from('patients')
    .select('id, first_name, last_name, dob, sex, nhi, phone, email, patient_location, gp_name, gp_email, pharmacy, deceased, address')
    .eq('id', patient_id)
    .maybeSingle()
  if (pErr) { console.error('[patient-snapshot-pdf] patient lookup:', pErr); return res.status(500).json({ error: 'Patient lookup failed' }) }
  if (!patient) return res.status(404).json({ error: 'Patient not found' })

  // Fetch the six child tables in parallel. Each wrap in a try so an
  // individual table error renders "None recorded" rather than 500-ing
  // the whole handover tool.
  const nullable = (p) => p.then(r => r?.data || []).catch(e => { console.warn('[patient-snapshot-pdf] sub-query failed:', e?.message); return [] })

  const [allergyRows, conditionRows, medRows, encounterRows, recallRows] = await Promise.all([
    nullable(supabase.from('patient_allergens')
      .select('allergen, reaction_severity, reaction, is_active, onset_date')
      .eq('patient_id', patient_id)
      .eq('is_active', true)
      .eq('is_practice', false)
      .order('created_at', { ascending: false })),
    nullable(supabase.from('patient_conditions')
      .select('condition, icd10_code, status, onset_date')
      .eq('patient_id', patient_id)
      .eq('status', 'active')
      .eq('is_practice', false)
      .order('onset_date', { ascending: false, nullsFirst: false })),
    nullable(supabase.from('patient_medications')
      .select('drug, dose, frequency, started_date, is_active')
      .eq('patient_id', patient_id)
      .eq('is_active', true)
      .eq('is_practice', false)
      .order('created_at', { ascending: false })),
    nullable(supabase.from('consultations')
      .select('id, created_at, chief_complaint, provider_name, disposition, patient_hr, patient_bp_systolic, patient_bp_diastolic, patient_spo2, patient_temp_c, patient_bmi, vitals_captured_at')
      .eq('patient_id', patient_id)
      .order('created_at', { ascending: false })
      .limit(5)),
    // Overdue recalls: recall_runs still pending + its campaign past the
    // scheduled fire date. Nested select pulls template name through
    // recall_campaigns.template_id → recall_templates(name, action_required).
    nullable(supabase.from('recall_runs')
      .select('id, status, created_at, campaign:recall_campaigns(scheduled_fire_at, template:recall_templates(name, action_required))')
      .eq('patient_id', patient_id)
      .in('status', ['pending','sent','delivered'])
      .order('created_at', { ascending: false })
      .limit(20)),
  ])

  // Normalise each row set to the shape SnapshotSummary.jsx expects, so
  // the on-screen component and the PDF reader agree on field names.
  const activeAllergies = allergyRows.map(a => ({
    name:     a.allergen,
    severity: a.reaction_severity,
    reaction: a.reaction,
  }))
  const activeConditions = conditionRows.map(c => ({
    code:       c.icd10_code,
    name:       c.condition,
    onset_date: c.onset_date,
    severity:   null, // no column in schema; keep key for parity
  }))
  const activeMedications = medRows.map(m => ({
    name:       m.drug,
    dose:       m.dose,
    frequency:  m.frequency,
    started_at: m.started_date,
  }))
  const recentEncounters = encounterRows.map(e => ({
    id:              e.id,
    created_at:      e.created_at,
    chief_complaint: e.chief_complaint,
    provider_name:   e.provider_name,
    disposition:     e.disposition,
  }))

  // Latest vitals from the most recent consult that has any vital.
  let latestVitals = null
  for (const e of encounterRows) {
    const v = readVitals(e)
    if (v) { latestVitals = v; break }
  }

  // Overdue recalls — a run is "overdue" if the campaign was scheduled
  // to fire before today and the run has not yet reached complete /
  // booked / opted-out. Compute days_overdue from the campaign schedule.
  const today = Date.now()
  const overdueRecalls = recallRows
    .map(r => {
      const sched = r.campaign?.scheduled_fire_at
      const tpl   = r.campaign?.template
      const dueAt = sched ? new Date(sched).getTime() : null
      const days  = dueAt ? Math.floor((today - dueAt) / 86400000) : null
      return {
        template_name: tpl?.name || tpl?.action_required || 'Recall',
        due_at:        sched,
        days_overdue:  typeof days === 'number' && days > 0 ? days : (days === 0 ? 0 : null),
      }
    })
    .filter(r => typeof r.days_overdue === 'number' && r.days_overdue >= 0)

  // Build PDF
  const exporterName =
    [auth.provider?.first_name, auth.provider?.last_name].filter(Boolean).join(' ')
    || auth.email
    || 'clinician'

  const generated_at = new Date().toISOString()

  let pdfBuf
  try {
    pdfBuf = await buildSnapshotPdf({
      patient,
      activeAllergies,
      activeConditions,
      activeMedications,
      recentEncounters,
      latestVitals,
      overdueRecalls,
      exporter:     exporterName,
      generated_at,
    })
  } catch (e) {
    console.error('[patient-snapshot-pdf] pdf failed:', e)
    return res.status(500).json({ error: 'PDF generation failed' })
  }

  // Audit — belt + braces: we want the exporter + patient ref on file so
  // "who pulled a one-pager on NHI X" is answerable from audit_logs alone.
  await writeAuditEvent(req, auth, {
    event_type:    'patient_snapshot_exported',
    resource_type: 'patient',
    resource_id:   patient.id,
    patient_ref:   patient.nhi || null,
    metadata: {
      exporter:       exporterName,
      conditions:     activeConditions.length,
      medications:    activeMedications.length,
      allergies:      activeAllergies.length,
      encounters:     recentEncounters.length,
      overdue_recalls: overdueRecalls.length,
    },
  })

  const filename = slugFilename(patient.first_name, patient.last_name)
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
  res.setHeader('Cache-Control', 'no-store')
  return res.status(200).send(pdfBuf)
}
