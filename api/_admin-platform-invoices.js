// Admin surface for the SouthLink platform SaaS monthly invoice ledger.
//
// Actions:
//   GET  ?action=list[&rural_practice_id=&period=YYYY-MM&status=&page=1&per_page=50]
//                                    -> list platform_invoices with filters
//   POST ?action=resend              -> re-email the stored PDF to the practice billing contact
//                                       body: { invoice_id }
//   POST ?action=mark_paid           -> flip status to 'paid' + stamp paid_at / paid_amount_cents
//                                       body: { invoice_id, paid_amount_cents, paid_at? (ISO) }
//   POST ?action=regenerate          -> cancel current row + run the cron generator for the same
//                                       (practice, period). New row will be in draft/sent on success.
//                                       body: { invoice_id }
//
// Auth: is_admin (money-movement actions always admin-only, matching the
// capitation_claims pattern).

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'
import { sendEmail, hasEmailProvider } from './_email-client.js'
import { writeAuditEvent } from './_audit-write.js'
import { generateAndSendPlatformInvoice } from './_cron-platform-invoices.js'

const FROM_ADDRESS   = process.env.SES_FROM_EMAIL || 'Tere Health <hello@terehealth.co.nz>'
const STORAGE_BUCKET = 'platform-invoices'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

function monthPeriodToDateRange(periodStr) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(periodStr || ''))
  if (!m) return null
  const y = parseInt(m[1], 10)
  const mo = parseInt(m[2], 10)
  if (mo < 1 || mo > 12) return null
  const nextY = mo === 12 ? y + 1 : y
  const nextMo = mo === 12 ? 1 : mo + 1
  return {
    startDate: `${y}-${String(mo).padStart(2, '0')}-01`,
    endDate:   `${nextY}-${String(nextMo).padStart(2, '0')}-01`,
  }
}

// Shared hydrator so the list / resend paths render the same shape as the UI
// expects (practice + contract joined in).
async function hydrateInvoices(sb, rows) {
  if (!rows?.length) return []
  const practiceIds = Array.from(new Set(rows.map(r => r.rural_practice_id).filter(Boolean)))
  const contractIds = Array.from(new Set(rows.map(r => r.pho_contract_id).filter(Boolean)))
  const [practices, contracts] = await Promise.all([
    practiceIds.length
      ? sb.from('rural_practices').select('id, name, slug, billing_email, billing_contact_name, nzbn, hpi_fac_id').in('id', practiceIds)
      : Promise.resolve({ data: [] }),
    contractIds.length
      ? sb.from('pho_contracts').select('id, name, slug, billing_model, platform_fee_cents, included_consults_per_month, overage_cents_per_consult').in('id', contractIds)
      : Promise.resolve({ data: [] }),
  ])
  const practiceMap = new Map((practices.data || []).map(p => [p.id, p]))
  const contractMap = new Map((contracts.data || []).map(c => [c.id, c]))
  return rows.map(r => ({
    ...r,
    rural_practice: practiceMap.get(r.rural_practice_id) || null,
    pho_contract:   contractMap.get(r.pho_contract_id)   || null,
  }))
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (!auth.provider?.is_admin) return res.status(403).json({ error: 'Admin only' })

  const sb = admin()
  const action = req.method === 'GET' ? req.query?.action : (req.body?.action || req.query?.action)
  const actor = { id: auth.provider.id, email: auth.provider.email }

  // ── LIST ────────────────────────────────────────────────────────────────
  if (req.method === 'GET' && (action === 'list' || !action)) {
    const page     = Math.max(1, parseInt(req.query.page || '1', 10))
    const per_page = Math.min(200, Math.max(1, parseInt(req.query.per_page || '50', 10)))
    const from = (page - 1) * per_page
    const to   = from + per_page - 1

    let q = sb.from('platform_invoices').select('*', { count: 'exact' })
      .order('billing_period_start', { ascending: false })
      .order('generated_at', { ascending: false })
      .range(from, to)

    if (req.query.rural_practice_id) q = q.eq('rural_practice_id', String(req.query.rural_practice_id))
    if (req.query.status)            q = q.eq('status', String(req.query.status))
    if (req.query.period) {
      const range = monthPeriodToDateRange(req.query.period)
      if (!range) return res.status(400).json({ error: 'invalid period (expected YYYY-MM)' })
      q = q.eq('billing_period_start', range.startDate).eq('billing_period_end', range.endDate)
    }

    const { data, error, count } = await q
    if (error) { console.error('[admin-platform-invoices] list failed:', error); return res.status(500).json({ error: 'Server error' }) }

    const hydrated = await hydrateInvoices(sb, data || [])

    // Totals strip - same shape the capitation-claims admin panel uses.
    const sumFor = (status) => hydrated
      .filter(r => r.status === status)
      .reduce((s, r) => s + Number(r.total_cents || 0), 0)
    const totals = {
      draft_total_cents:    sumFor('draft'),
      sent_total_cents:     sumFor('sent'),
      paid_total_cents:     sumFor('paid'),
      overdue_total_cents:  sumFor('overdue'),
      cancelled_total_cents: sumFor('cancelled'),
    }
    totals.outstanding_total_cents = totals.draft_total_cents + totals.sent_total_cents + totals.overdue_total_cents

    return res.status(200).json({
      invoices: hydrated,
      total:    count ?? hydrated.length,
      page,
      per_page,
      totals,
    })
  }

  // ── RESEND ──────────────────────────────────────────────────────────────
  if (req.method === 'POST' && action === 'resend') {
    if (!hasEmailProvider()) return res.status(503).json({ error: 'no_email_provider_configured' })

    const invoice_id = String(req.body?.invoice_id || '').trim()
    if (!invoice_id) return res.status(400).json({ error: 'invoice_id required' })

    const { data: invoice, error } = await sb
      .from('platform_invoices').select('*').eq('id', invoice_id).maybeSingle()
    if (error)   return res.status(500).json({ error: error.message })
    if (!invoice) return res.status(404).json({ error: 'invoice_not_found' })
    if (invoice.status === 'cancelled') return res.status(422).json({ error: 'invoice_cancelled' })
    if (!invoice.invoice_pdf_url) return res.status(422).json({ error: 'no_pdf_on_record', detail: 'Regenerate the invoice first.' })

    const [hydrated] = await hydrateInvoices(sb, [invoice])
    const practice = hydrated?.rural_practice
    const recipient = (req.body?.override_email && String(req.body.override_email).trim())
      || practice?.billing_email
    if (!recipient) return res.status(422).json({ error: 'no_recipient_email' })

    // Pull the PDF back out of storage. invoice_pdf_url is stored as
    // "<bucket>/<path>" per the cron convention.
    const slash = String(invoice.invoice_pdf_url).indexOf('/')
    const bucket = slash > 0 ? invoice.invoice_pdf_url.slice(0, slash) : STORAGE_BUCKET
    const storagePath = slash > 0 ? invoice.invoice_pdf_url.slice(slash + 1) : invoice.invoice_pdf_url
    const { data: blob, error: dlErr } = await sb.storage.from(bucket).download(storagePath)
    if (dlErr || !blob) return res.status(500).json({ error: 'pdf_download_failed', detail: dlErr?.message || 'empty blob' })
    const pdfBuf = Buffer.from(await blob.arrayBuffer())

    const subject = `Tere Health platform invoice - ${practice?.name || 'practice'} - ${invoice.billing_period_label || ''} (resend)`
    const greeting = practice?.billing_contact_name
      ? `Kia ora ${String(practice.billing_contact_name).split(/\s+/)[0]},`
      : 'Kia ora,'
    const totalLabel = (Number(invoice.total_cents || 0) / 100).toLocaleString('en-NZ', { style: 'currency', currency: 'NZD' })
    const gstIncLabel = ((Number(invoice.total_cents || 0) * 1.15) / 100).toLocaleString('en-NZ', { style: 'currency', currency: 'NZD' })
    const text = [
      greeting,
      '',
      `Resending the Tere Health platform invoice for ${practice?.name || ''}, covering ${invoice.billing_period_label || ''}.`,
      '',
      `Invoice number: ${invoice.invoice_number}`,
      `Subtotal (excl. GST): ${totalLabel}`,
      `Total (incl. GST):    ${gstIncLabel}`,
      '',
      'Questions? Reply to this email or contact hello@terehealth.co.nz.',
      '',
      'Nga mihi,',
      'The Tere Health team',
    ].join('\n')

    const sendRes = await sendEmail({
      from: FROM_ADDRESS,
      to: [recipient],
      replyTo: 'hello@terehealth.co.nz',
      subject,
      text,
      attachments: [{
        filename: `${invoice.invoice_number}.pdf`,
        content: pdfBuf,
        contentType: 'application/pdf',
      }],
    })
    if (!sendRes?.ok) return res.status(502).json({ error: 'send_failed', detail: sendRes?.error || 'unknown' })

    // If this re-send came after a bounce (status still draft), promote to sent.
    const updates = { sent_to_email: recipient, sent_at: new Date().toISOString() }
    if (invoice.status === 'draft') updates.status = 'sent'
    await sb.from('platform_invoices').update(updates).eq('id', invoice.id)

    try {
      await writeAuditEvent(req, auth, {
        event_type:    'platform_invoice_resent',
        resource_type: 'platform_invoices',
        resource_id:   invoice.id,
        metadata: {
          invoice_number: invoice.invoice_number,
          rural_practice_id: invoice.rural_practice_id,
          recipient,
          ses_message_id: sendRes.id || null,
          actor_email: actor.email,
        },
      })
    } catch (e) { console.warn('[admin-platform-invoices] resend audit failed:', e?.message || e) }

    return res.status(200).json({ ok: true, invoice_id: invoice.id, recipient, ses_message_id: sendRes.id || null })
  }

  // ── MARK PAID ──────────────────────────────────────────────────────────
  if (req.method === 'POST' && action === 'mark_paid') {
    const invoice_id = String(req.body?.invoice_id || '').trim()
    if (!invoice_id) return res.status(400).json({ error: 'invoice_id required' })
    const paid_amount_cents = parseInt(req.body?.paid_amount_cents, 10)
    if (!Number.isFinite(paid_amount_cents) || paid_amount_cents <= 0) {
      return res.status(400).json({ error: 'paid_amount_cents required (positive integer)' })
    }
    const paid_at_raw = req.body?.paid_at
    let paid_at = new Date().toISOString()
    if (paid_at_raw) {
      const d = new Date(paid_at_raw)
      if (isNaN(d.getTime())) return res.status(400).json({ error: 'invalid paid_at (expected ISO date)' })
      paid_at = d.toISOString()
    }

    const { data: invoice, error } = await sb
      .from('platform_invoices').select('id, status, total_cents, rural_practice_id, invoice_number').eq('id', invoice_id).maybeSingle()
    if (error)   return res.status(500).json({ error: error.message })
    if (!invoice) return res.status(404).json({ error: 'invoice_not_found' })
    if (invoice.status === 'cancelled') return res.status(422).json({ error: 'cannot_mark_cancelled_paid' })
    if (invoice.status === 'paid')      return res.status(200).json({ ok: true, already_paid: true, invoice_id })

    const { data: updated, error: updErr } = await sb.from('platform_invoices')
      .update({ status: 'paid', paid_amount_cents, paid_at })
      .eq('id', invoice.id)
      .select('id, status, paid_amount_cents, paid_at')
      .single()
    if (updErr) return res.status(500).json({ error: updErr.message })

    try {
      await writeAuditEvent(req, auth, {
        event_type:    'platform_invoice_marked_paid',
        resource_type: 'platform_invoices',
        resource_id:   invoice.id,
        metadata: {
          invoice_number:    invoice.invoice_number,
          rural_practice_id: invoice.rural_practice_id,
          paid_amount_cents,
          paid_at,
          invoice_total_cents: invoice.total_cents,
          underpaid:         paid_amount_cents < Number(invoice.total_cents || 0),
          overpaid:          paid_amount_cents > Number(invoice.total_cents || 0),
          actor_email:       actor.email,
        },
      })
    } catch (e) { console.warn('[admin-platform-invoices] mark_paid audit failed:', e?.message || e) }

    return res.status(200).json({ ok: true, invoice: updated })
  }

  // ── REGENERATE ──────────────────────────────────────────────────────────
  // Cancel the existing row, then re-run the generator for the same
  // (practice, period). A new draft (or sent, on success) row is created.
  if (req.method === 'POST' && action === 'regenerate') {
    if (!hasEmailProvider()) return res.status(503).json({ error: 'no_email_provider_configured' })

    const invoice_id = String(req.body?.invoice_id || '').trim()
    if (!invoice_id) return res.status(400).json({ error: 'invoice_id required' })

    const { data: invoice, error } = await sb
      .from('platform_invoices')
      .select('id, status, rural_practice_id, billing_period_start, billing_period_end, invoice_number')
      .eq('id', invoice_id)
      .maybeSingle()
    if (error)   return res.status(500).json({ error: error.message })
    if (!invoice) return res.status(404).json({ error: 'invoice_not_found' })
    if (invoice.status === 'paid') return res.status(422).json({ error: 'cannot_regenerate_paid' })
    if (invoice.status === 'cancelled') return res.status(422).json({ error: 'already_cancelled', detail: 'Run generator directly if no live row exists for this period.' })

    // 1. Cancel the current row. Allows the partial unique index to admit a replacement.
    const { error: cancelErr } = await sb.from('platform_invoices')
      .update({ status: 'cancelled' })
      .eq('id', invoice.id)
    if (cancelErr) return res.status(500).json({ error: 'cancel_failed', detail: cancelErr.message })

    // 2. Derive the YYYY-MM period slug from billing_period_start.
    const m = /^(\d{4})-(\d{2})-/.exec(String(invoice.billing_period_start || ''))
    if (!m) return res.status(500).json({ error: 'period_parse_failed', detail: 'billing_period_start malformed' })
    const period = `${m[1]}-${m[2]}`

    // 3. Re-run the generator.
    const result = await generateAndSendPlatformInvoice({
      rural_practice_id: invoice.rural_practice_id,
      period,
      trigger: 'admin_regenerate',
      actor,
    })

    try {
      await writeAuditEvent(req, auth, {
        event_type:    'platform_invoice_regenerated',
        resource_type: 'platform_invoices',
        resource_id:   invoice.id,
        metadata: {
          old_invoice_number: invoice.invoice_number,
          new_invoice_id:     result?.invoice_id || null,
          new_invoice_number: result?.invoice_number || null,
          rural_practice_id:  invoice.rural_practice_id,
          period,
          result_ok:          !!result?.ok,
          result_reason:      result?.reason || null,
          actor_email:        actor.email,
        },
      })
    } catch (e) { console.warn('[admin-platform-invoices] regenerate audit failed:', e?.message || e) }

    return res.status(result?.ok ? 200 : 502).json({ ok: !!result?.ok, cancelled_invoice_id: invoice.id, generator_result: result })
  }

  return res.status(400).json({ error: 'unknown_action' })
}
