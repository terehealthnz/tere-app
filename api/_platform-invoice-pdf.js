// SouthLink platform SaaS monthly invoice PDF builder.
//
// Export: buildPlatformInvoicePdf({ invoice, practice, phoContract, consults })
//   → Promise<Buffer>
//
// Shape matches the house style of _pdf-builders.js (pdfkit, teal brand strip,
// NZD formatting via en-NZ). Called by _cron-platform-invoices.js on the 1st
// of each month for the prior calendar period, and by the admin regenerate
// action in _admin-platform-invoices.js.
//
// Unlike medical services (GST-exempt under s21 GSTA 1985; see buildArcMonthlyReportPdf),
// the platform SaaS line is a taxable supply (software access), and the
// overflow line is a per-consult service invoiced to a GST-registered practice.
// Tere Health Limited is GST-registered (148-897-530) so we charge 15% GST on
// the full subtotal here, consistent with buildPayslipPdf's BCTI path.
//
// Invoice data contract (all cents, integer):
//   invoice: {
//     invoice_number, billing_period_label,
//     billing_period_start, billing_period_end,
//     platform_fee_cents, consult_count, included_consults,
//     overage_consult_count, overage_cents,
//     overflow_consult_count, overflow_cents,
//     total_cents, generated_at,
//   }
//   practice:    { name, billing_contact_name, billing_email, nzbn, hpi_fac_id }
//   phoContract: { name, slug, included_consults_per_month, overage_cents_per_consult }
//   consults:    [{ id, completed_at, is_acc, payment_amount, patient_first_name,
//                   patient_last_name, consultation_type, billing_mode }]
//                 (only the practice_overflow rows are itemised in the appendix).

import PDFDocument from 'pdfkit'
import fs from 'node:fs'
import path from 'node:path'

const GST_RATE = 0.15
const GST_NUMBER = '148-897-530'
const NZBN = '9429053723413'
const HPI_O = 'G11238-E'

function nzMoney(cents) {
  const amount = (Number(cents || 0) / 100).toLocaleString('en-NZ', {
    style: 'currency',
    currency: 'NZD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return amount
}

function nzDate(d) {
  if (!d) return '-'
  try {
    return new Date(d).toLocaleDateString('en-NZ', {
      timeZone: 'Pacific/Auckland',
      day: '2-digit', month: 'long', year: 'numeric',
    })
  } catch { return String(d) }
}

function tereLogoBuffer() {
  // Mirror the logo helper in _pdf-builders.js. Tolerate missing file so a
  // local-dev run without the asset still renders the PDF cleanly.
  try {
    const p = path.resolve(process.cwd(), 'public/tere-logo.png')
    if (fs.existsSync(p)) return fs.readFileSync(p)
  } catch {}
  return null
}

export function buildPlatformInvoicePdf({ invoice, practice, phoContract, consults = [] }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'A4', bufferPages: true })
    const chunks = []
    doc.on('data', c => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)

    const W = doc.page.width
    const H = doc.page.height
    const LEFT = 50
    const RIGHT = W - 50
    const CONTENT_W = RIGHT - LEFT

    // Dollar line items (pre-GST).
    const platformCents = Number(invoice.platform_fee_cents || 0)
    const overageCount  = Number(invoice.overage_consult_count || 0)
    const overageCents  = Number(invoice.overage_cents || 0)
    const overflowCount = Number(invoice.overflow_consult_count || 0)
    const overflowCents = Number(invoice.overflow_cents || 0)
    const subtotalCents = platformCents + overageCents + overflowCents
    const gstCents      = Math.round(subtotalCents * GST_RATE)
    const totalIncGst   = subtotalCents + gstCents

    const perOverageCents = Number(phoContract?.overage_cents_per_consult || 250)
    const includedConsults = Number(invoice.included_consults ?? phoContract?.included_consults_per_month ?? 0)
    const consultCount     = Number(invoice.consult_count || 0)

    // ── Header brand strip ───────────────────────────────────────────────
    doc.rect(0, 0, W, 90).fill('#0B6E76')
    doc.fillColor('white').font('Helvetica-Bold').fontSize(22).text('Tere Health', LEFT, 24)
    doc.font('Helvetica').fontSize(10).text('Platform SaaS tax invoice', LEFT, 54)
    doc.fontSize(9).text(`terehealth.co.nz  .  GST ${GST_NUMBER}  .  NZBN ${NZBN}  .  HPI-O ${HPI_O}`, LEFT, 70)
    try {
      const logo = tereLogoBuffer()
      if (logo) doc.image(logo, RIGHT - 60, 18, { fit: [50, 50], align: 'right' })
    } catch {}

    // ── Title + invoice meta ─────────────────────────────────────────────
    let y = 108
    doc.fillColor('#0B6E76').font('Helvetica-Bold').fontSize(20).text('TAX INVOICE', LEFT, y)
    doc.fillColor('#6B7280').font('Helvetica').fontSize(9)
      .text(`Invoice number: ${invoice.invoice_number || '-'}`, LEFT, y + 28)
    doc.text(`Issued: ${nzDate(invoice.generated_at || new Date())}`, LEFT, y + 41)

    // Due date = invoice generation date + 20 days.
    const issuedDate = invoice.generated_at ? new Date(invoice.generated_at) : new Date()
    const dueDate    = new Date(issuedDate.getTime() + 20 * 24 * 60 * 60 * 1000)
    doc.text(`Due: ${nzDate(dueDate)} (20 days from issue)`, LEFT, y + 54)

    // Billing period callout on the right.
    doc.rect(300, y, RIGHT - 300, 70).fill('#F0F9FA').stroke('#0B6E76')
    doc.fillColor('#0D2B45').font('Helvetica-Bold').fontSize(9).text('BILLING PERIOD', 310, y + 8)
    doc.fillColor('#0B6E76').font('Helvetica-Bold').fontSize(13)
      .text(invoice.billing_period_label || `${invoice.billing_period_start} to ${invoice.billing_period_end}`, 310, y + 22, { width: RIGHT - 320 })
    doc.fillColor('#6B7280').font('Helvetica').fontSize(8)
      .text(`${invoice.billing_period_start}  to  ${invoice.billing_period_end}`, 310, y + 52)
    y += 94

    // ── Bill to / From blocks ────────────────────────────────────────────
    doc.fillColor('#0D2B45').font('Helvetica-Bold').fontSize(10).text('Bill to', LEFT, y)
    doc.font('Helvetica').fontSize(10).fillColor('#1A2A33')
      .text(practice?.name || 'Practice', LEFT, y + 14)
    let billY = y + 28
    if (practice?.billing_contact_name) { doc.fontSize(9).fillColor('#374151').text(`Attn: ${practice.billing_contact_name}`, LEFT, billY); billY += 12 }
    if (practice?.billing_email)        { doc.fontSize(9).fillColor('#374151').text(practice.billing_email, LEFT, billY); billY += 12 }
    if (practice?.nzbn)                 { doc.fontSize(9).fillColor('#6B7280').text(`NZBN ${practice.nzbn}`, LEFT, billY); billY += 12 }
    if (practice?.hpi_fac_id)           { doc.fontSize(9).fillColor('#6B7280').text(`HPI-Fac ${practice.hpi_fac_id}`, LEFT, billY); billY += 12 }

    doc.fillColor('#0D2B45').font('Helvetica-Bold').fontSize(10).text('From', 320, y)
    doc.font('Helvetica').fontSize(10).fillColor('#1A2A33')
      .text('Tere Health Limited', 320, y + 14)
    doc.fontSize(9).fillColor('#374151')
      .text(`GST ${GST_NUMBER}`, 320, y + 28)
      .text(`NZBN ${NZBN}`, 320, y + 40)
      .text('terehealth.co.nz', 320, y + 52)
      .text('hello@terehealth.co.nz', 320, y + 64)

    y = Math.max(billY, y + 80) + 10

    if (phoContract?.name) {
      doc.fillColor('#6B7280').font('Helvetica-Oblique').fontSize(8.5)
        .text(`PHO contract: ${phoContract.name}`, LEFT, y, { width: CONTENT_W })
      y += 14
    }
    y += 6

    // ── Line items table header ──────────────────────────────────────────
    doc.rect(LEFT, y, CONTENT_W, 22).fill('#0D2B45')
    doc.fillColor('white').font('Helvetica-Bold').fontSize(9)
      .text('DESCRIPTION', LEFT + 8,  y + 7)
      .text('QTY',         LEFT + 300, y + 7, { width: 40, align: 'right' })
      .text('UNIT',        LEFT + 360, y + 7, { width: 70, align: 'right' })
      .text('AMOUNT NZD',  RIGHT - 90, y + 7, { width: 82, align: 'right' })
    y += 26

    const drawRow = (desc, qty, unit, amount, shaded) => {
      if (shaded) doc.rect(LEFT, y - 2, CONTENT_W, 22).fill('#F8FAFC')
      doc.fillColor('#1A2A33').font('Helvetica').fontSize(9.5)
        .text(desc, LEFT + 8, y + 3, { width: 290 })
        .text(String(qty), LEFT + 300, y + 3, { width: 40, align: 'right' })
        .text(unit, LEFT + 360, y + 3, { width: 70, align: 'right' })
        .text(amount, RIGHT - 90, y + 3, { width: 82, align: 'right' })
      y += 22
    }

    // Line 1: platform access fee (always present).
    drawRow(
      `Platform access fee - ${practice?.name || 'practice'}`,
      1,
      nzMoney(platformCents),
      nzMoney(platformCents),
      false,
    )

    // Line 2: overage consults (only if > 0).
    if (overageCount > 0) {
      drawRow(
        `Consult overage: ${overageCount} consults above ${includedConsults} included (period total ${consultCount})`,
        overageCount,
        nzMoney(perOverageCents),
        nzMoney(overageCents),
        true,
      )
    }

    // Line 3: overflow consults (only if > 0). Unit is "various" because the
    // per-consult rate mixes $65 NZ / $25 ACC / $100 international.
    if (overflowCount > 0) {
      drawRow(
        'Overflow consults (Tere clinician) - itemised below',
        overflowCount,
        'various',
        nzMoney(overflowCents),
        false,
      )
    }

    y += 8
    doc.moveTo(LEFT, y).lineTo(RIGHT, y).strokeColor('#D1D5DB').lineWidth(0.5).stroke()
    y += 10

    // ── Totals block ─────────────────────────────────────────────────────
    const totalsLabel = (label, value, bold = false) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 10)
        .fillColor(bold ? '#0D2B45' : '#374151')
        .text(label, LEFT + 260, y, { width: 150, align: 'right' })
        .text(value, RIGHT - 90, y, { width: 82, align: 'right' })
      y += bold ? 20 : 16
    }
    totalsLabel('Subtotal (excl. GST)', nzMoney(subtotalCents))
    totalsLabel('GST @ 15%', nzMoney(gstCents))
    doc.moveTo(LEFT + 260, y).lineTo(RIGHT, y).strokeColor('#0B6E76').lineWidth(0.8).stroke()
    y += 6
    totalsLabel('Total (incl. GST)', nzMoney(totalIncGst), true)
    y += 4

    // ── Payment instructions ─────────────────────────────────────────────
    y += 10
    doc.rect(LEFT, y, CONTENT_W, 74).lineWidth(0.5).strokeColor('#E5E7EB').stroke()
    doc.fillColor('#0D2B45').font('Helvetica-Bold').fontSize(10).text('Payment', LEFT + 10, y + 10)
    doc.font('Helvetica').fontSize(9).fillColor('#374151')
      // TODO (Patrick): fill bank account details below before first SouthLink invoice goes out.
      // Account name, bank, account number, reference format (invoice number recommended).
      .text('Payee: Tere Health Limited', LEFT + 10, y + 26)
      .text('Bank account: TODO - add before first SouthLink invoice (see _platform-invoice-pdf.js header)', LEFT + 10, y + 40)
      .text(`Reference: ${invoice.invoice_number || 'invoice number'}  .  Queries: hello@terehealth.co.nz`, LEFT + 10, y + 54)
    y += 84

    // ── Overflow consult appendix (if any) ───────────────────────────────
    const overflowConsults = (consults || []).filter(c => c.billing_mode === 'practice_overflow')
    if (overflowConsults.length > 0) {
      if (y + 60 > H - 60) { doc.addPage(); y = 50 }
      doc.fillColor('#0D2B45').font('Helvetica-Bold').fontSize(11).text('Overflow consult appendix', LEFT, y)
      y += 6
      doc.fillColor('#6B7280').font('Helvetica').fontSize(8.5)
        .text('Consults where the practice queue timed out and a Tere clinician attended. Rates: $65 standard NZ, $25 ACC, $100 international.', LEFT, y + 10, { width: CONTENT_W })
      y += 30

      doc.rect(LEFT, y, CONTENT_W, 20).fill('#0D2B45')
      doc.fillColor('white').font('Helvetica-Bold').fontSize(8.5)
        .text('DATE',    LEFT + 8,  y + 6)
        .text('PATIENT', LEFT + 100, y + 6)
        .text('TYPE',    LEFT + 260, y + 6)
        .text('BILLING', LEFT + 340, y + 6)
        .text('AMOUNT',  RIGHT - 70, y + 6, { width: 62, align: 'right' })
      y += 22

      for (const c of overflowConsults) {
        if (y + 16 > H - 60) {
          doc.addPage()
          y = 50
        }
        const initials = `${(c.patient_first_name || '').charAt(0)}${(c.patient_last_name || '').charAt(0)}.`
        const typeLabel = c.is_acc ? 'ACC' : (c.fee_tier === 'international' ? 'International' : 'Standard')
        doc.fillColor('#1A2A33').font('Helvetica').fontSize(8.5)
          .text(nzDate(c.completed_at), LEFT + 8,  y + 3, { width: 90 })
          .text(initials || '-',         LEFT + 100, y + 3, { width: 150 })
          .text(c.consultation_type || 'video', LEFT + 260, y + 3, { width: 70 })
          .text(typeLabel,                LEFT + 340, y + 3, { width: 100 })
          .text(nzMoney(c.payment_amount), RIGHT - 70, y + 3, { width: 62, align: 'right' })
        y += 16
        doc.moveTo(LEFT, y).lineTo(RIGHT, y).strokeColor('#F1F5F9').lineWidth(0.5).stroke()
        y += 2
      }
      y += 8
      doc.rect(LEFT, y, CONTENT_W, 22).fill('#F0F9FA').stroke('#0B6E76')
      doc.fillColor('#0D2B45').font('Helvetica-Bold').fontSize(9.5)
        .text(`${overflowConsults.length} overflow consult${overflowConsults.length === 1 ? '' : 's'}`, LEFT + 12, y + 7)
      doc.fillColor('#0B6E76').font('Helvetica-Bold').fontSize(11)
        .text(nzMoney(overflowCents), RIGHT - 120, y + 5, { width: 108, align: 'right' })
      y += 32
    }

    // ── Footer ───────────────────────────────────────────────────────────
    const footerY = Math.max(y + 10, H - 36)
    doc.fillColor('#9CA3AF').font('Helvetica').fontSize(7.5).text(
      `Tere Health Limited  .  terehealth.co.nz  .  hello@terehealth.co.nz  .  GST ${GST_NUMBER}  .  NZBN ${NZBN}`,
      LEFT, footerY, { width: CONTENT_W, align: 'center' }
    )

    doc.end()
  })
}
