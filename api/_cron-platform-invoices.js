// Monthly platform SaaS invoice cron.
//
// Fires 02:00 Pacific/Auckland on day 1 of each month (= 13:00 UTC on day 0
// in NZDT, 14:00 UTC in NZST; using 15:00 UTC on day 0 covers both all year
// so the cron always lands between midnight and 05:00 NZ local on day 1).
// Covers the previous NZ calendar month. One platform_invoices row per
// (rural_practice, period) with billing_model IN ('practice_platform_saas', 'hybrid').
//
// Billing math (SouthLink model):
//   consult_count   = complete consults WHERE billing_mode='practice_platform_saas'
//                     AND rural_practice_id = practice.id AND completed_at IN period
//   overage_count   = max(0, consult_count - included_consults_per_month)
//   overage_cents   = overage_count * overage_cents_per_consult
//   overflow_*      = separately. practice_overflow consults billed at
//                     Tere standard per-consult rates ($65 NZ / $25 ACC / $100 intl),
//                     summed from consultations.payment_amount (already set at
//                     consult creation by /api/_create-consultation.js).
//   total_cents     = platform_fee_cents + overage_cents + overflow_cents
//
// Idempotence: UNIQUE INDEX idx_platform_invoices_unique_active_period on
// (rural_practice_id, billing_period_start, billing_period_end) WHERE
// status <> 'cancelled' means a second run in the same month returns the
// existing row (we detect via a pre-fetch; Supabase REST doesn't do a true
// INSERT ON CONFLICT DO NOTHING on partial unique indexes).
//
// Manual test:
//   curl 'https://terehealth.co.nz/api/cron-platform-invoices?secret=$CRON_SECRET'
//   curl 'https://terehealth.co.nz/api/cron-platform-invoices?secret=$CRON_SECRET&period=2026-11'
//   curl 'https://terehealth.co.nz/api/cron-platform-invoices?secret=$CRON_SECRET&rural_practice_id=<uuid>&period=2026-11'
//     (single practice; useful for debugging a bad month without re-running the whole batch)

import { createClient } from '@supabase/supabase-js'
import crypto from 'crypto'
import { verifyCronSecret } from './_cron-auth.js'
import { sendEmail, hasEmailProvider } from './_email-client.js'
import { writeAuditEvent } from './_audit-write.js'
import { buildPlatformInvoicePdf } from './_platform-invoice-pdf.js'

const FROM_ADDRESS   = process.env.SES_FROM_EMAIL || 'Tere Health <hello@terehealth.co.nz>'
const ADMIN_EMAIL    = 'terehealthnz@gmail.com'
const STORAGE_BUCKET = 'platform-invoices'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

// ── Period helpers (Pacific/Auckland calendar month) ─────────────────────
// Mirrors _arc-monthly-report.js for consistency. Period is [start, end) where
// both are UTC Date objects representing 00:00 NZ local on day-1 of the month
// and day-1 of the following month.

function zonedWallTimeToUtc(y, mo, d, h, mi) {
  const pad = (n) => String(n).padStart(2, '0')
  const target = `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}`
  let utc = Date.UTC(y, mo - 1, d, h - 13, mi, 0)
  for (let i = 0; i < 2; i++) {
    const rendered = new Date(utc).toLocaleString('sv-SE', {
      timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).replace(' ', 'T').slice(0, 16)
    if (rendered === target) break
    const [ry, rmo, rd, rh, rmi] = rendered.split(/[-T:]/).map(Number)
    const renderedUtc = Date.UTC(ry, rmo - 1, rd, rh, rmi, 0)
    const targetUtc   = Date.UTC(y, mo - 1, d, h, mi, 0)
    utc += (targetUtc - renderedUtc)
  }
  return new Date(utc)
}

export function parseMonthPeriod(periodStr) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(periodStr || ''))
  if (!m) return null
  const year = parseInt(m[1], 10)
  const month = parseInt(m[2], 10)
  if (month < 1 || month > 12) return null

  const startNz = zonedWallTimeToUtc(year, month, 1, 0, 0)
  const nextMonth = month === 12 ? 1 : month + 1
  const nextYear  = month === 12 ? year + 1 : year
  const endNz     = zonedWallTimeToUtc(nextYear, nextMonth, 1, 0, 0)

  const label = startNz.toLocaleString('en-NZ', {
    timeZone: 'Pacific/Auckland', month: 'long', year: 'numeric',
  })
  // billing_period_start / _end are DATE (not timestamptz) in platform_invoices
  // pad to the Pacific/Auckland calendar day for the storage representation.
  const startDate = `${year}-${String(month).padStart(2, '0')}-01`
  const endDate   = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`

  return {
    startIso: startNz.toISOString(),
    endIso:   endNz.toISOString(),
    label,
    startDate,
    endDate,
    periodSlug: `${year}-${String(month).padStart(2, '0')}`,
  }
}

export function previousMonthPeriodNz(now = new Date()) {
  const parts = now.toLocaleString('en-CA', {
    timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit',
  })
  const [y, m] = parts.split('-').map(Number)
  const prevMonth = m === 1 ? 12 : m - 1
  const prevYear  = m === 1 ? y - 1 : y
  return `${prevYear}-${String(prevMonth).padStart(2, '0')}`
}

// Build the "TERE-PI-YYYYMM-<SLUG>" invoice number. Practice slug is already
// unique + URL-safe (see rural_practices.slug UNIQUE constraint).
function buildInvoiceNumber(practiceSlug, periodSlug) {
  const safeSlug = String(practiceSlug || 'practice').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '')
  const safePeriod = String(periodSlug || '').replace(/-/g, '')
  return `TERE-PI-${safePeriod}-${safeSlug}`
}

// Core generator: one practice, one period.
// Returns {ok, skipped?, reason?, invoice_id?, consult_count, overflow_count, ...}.
// Idempotent: if an active (non-cancelled) row exists for (practice, period),
// returns {ok:true, skipped:true, reason:'already_exists'} without re-sending.
export async function generateAndSendPlatformInvoice({ rural_practice_id, period, trigger = 'cron', actor = null }) {
  if (!rural_practice_id) return { ok: false, reason: 'missing_rural_practice_id' }
  const bounds = parseMonthPeriod(period)
  if (!bounds) return { ok: false, reason: 'invalid_period' }

  const sb = admin()

  // 1. Resolve the practice + contract. Both must be active and the
  //    contract's billing_model must include SaaS.
  const { data: practice, error: pErr } = await sb
    .from('rural_practices')
    .select('id, name, slug, active, pho_contract_id, billing_email, billing_contact_name, nzbn, hpi_fac_id')
    .eq('id', rural_practice_id)
    .maybeSingle()
  if (pErr) return { ok: false, reason: 'practice_lookup_failed', detail: pErr.message }
  if (!practice) return { ok: false, reason: 'practice_not_found' }
  if (practice.active === false) return { ok: false, reason: 'practice_inactive' }
  if (!practice.billing_email) return { ok: false, reason: 'no_billing_email' }

  const { data: contract, error: cErr } = await sb
    .from('pho_contracts')
    .select('id, name, slug, active, billing_model, platform_fee_cents, included_consults_per_month, overage_cents_per_consult')
    .eq('id', practice.pho_contract_id)
    .maybeSingle()
  if (cErr) return { ok: false, reason: 'contract_lookup_failed', detail: cErr.message }
  if (!contract) return { ok: false, reason: 'contract_not_found' }
  if (contract.active === false) return { ok: false, reason: 'contract_inactive' }
  if (!['practice_platform_saas', 'hybrid'].includes(contract.billing_model)) {
    return { ok: true, skipped: true, reason: 'billing_model_not_saas', billing_model: contract.billing_model }
  }

  // 2. Idempotence check. The partial unique index enforces this at DB level,
  //    but a pre-fetch gives us a clean "already_exists" branch without racing
  //    an insert error.
  const { data: existing, error: exErr } = await sb
    .from('platform_invoices')
    .select('id, status, invoice_number, invoice_pdf_url, sent_at, total_cents')
    .eq('rural_practice_id', practice.id)
    .eq('billing_period_start', bounds.startDate)
    .eq('billing_period_end', bounds.endDate)
    .neq('status', 'cancelled')
    .maybeSingle()
  if (exErr) return { ok: false, reason: 'idempotence_check_failed', detail: exErr.message }
  if (existing) {
    return {
      ok: true,
      skipped: true,
      reason: 'already_exists',
      invoice_id: existing.id,
      invoice_number: existing.invoice_number,
      status: existing.status,
      total_cents: existing.total_cents,
    }
  }

  // 3. Fetch completed consults for both billing modes in parallel.
  const [saasRes, overflowRes] = await Promise.all([
    sb.from('consultations')
      .select('id, completed_at, payment_amount, is_acc, billing_mode')
      .eq('rural_practice_id', practice.id)
      .eq('status', 'complete')
      .eq('is_practice', false)
      .eq('billing_mode', 'practice_platform_saas')
      .gte('completed_at', bounds.startIso)
      .lt('completed_at', bounds.endIso),
    sb.from('consultations')
      .select('id, completed_at, payment_amount, is_acc, fee_tier, billing_mode, consultation_type, patient_first_name, patient_last_name')
      .eq('rural_practice_id', practice.id)
      .eq('status', 'complete')
      .eq('is_practice', false)
      .eq('billing_mode', 'practice_overflow')
      .gte('completed_at', bounds.startIso)
      .lt('completed_at', bounds.endIso)
      .order('completed_at', { ascending: true }),
  ])
  if (saasRes.error)     return { ok: false, reason: 'saas_consults_query_failed', detail: saasRes.error.message }
  if (overflowRes.error) return { ok: false, reason: 'overflow_consults_query_failed', detail: overflowRes.error.message }

  const consultCount = (saasRes.data || []).length
  const overflowConsults = overflowRes.data || []
  const overflowCount = overflowConsults.length

  // 4. Dollar math (all cents, integer).
  const platformFeeCents = Number(contract.platform_fee_cents || 0)
  const included         = Number(contract.included_consults_per_month || 0)
  const perOverage       = Number(contract.overage_cents_per_consult || 0)
  const overageCount     = Math.max(0, consultCount - included)
  const overageCents     = overageCount * perOverage

  // Overflow fees sum payment_amount server-authoritative field (cents).
  // _create-consultation.js populates this at consult creation based on
  // is_acc / fee_tier / international country, so there is no re-pricing
  // to do here; we trust the row.
  let overflowCents = 0
  for (const c of overflowConsults) {
    if (Number.isFinite(c.payment_amount) && c.payment_amount > 0) {
      overflowCents += c.payment_amount
    }
  }

  const totalCents = platformFeeCents + overageCents + overflowCents

  // 5. Insert the platform_invoices row as draft. Unique index catches a race.
  const invoice_number = buildInvoiceNumber(practice.slug, bounds.periodSlug)
  const { data: inserted, error: insErr } = await sb
    .from('platform_invoices')
    .insert({
      rural_practice_id:     practice.id,
      pho_contract_id:       contract.id,
      billing_period_start:  bounds.startDate,
      billing_period_end:    bounds.endDate,
      billing_period_label:  bounds.label,
      platform_fee_cents:    platformFeeCents,
      consult_count:         consultCount,
      included_consults:     included,
      overage_consult_count: overageCount,
      overage_cents:         overageCents,
      overflow_consult_count: overflowCount,
      overflow_cents:        overflowCents,
      total_cents:           totalCents,
      status:                'draft',
      invoice_number,
    })
    .select('id, invoice_number, generated_at')
    .single()
  if (insErr) {
    // Unique-index collision = someone else just ran the same (practice, period).
    if (insErr.code === '23505' || /duplicate key/i.test(insErr.message || '')) {
      return { ok: true, skipped: true, reason: 'race_duplicate' }
    }
    return { ok: false, reason: 'insert_failed', detail: insErr.message }
  }

  // 6. Build the PDF.
  let pdfBuf
  try {
    pdfBuf = await buildPlatformInvoicePdf({
      invoice: {
        invoice_number: inserted.invoice_number,
        billing_period_label: bounds.label,
        billing_period_start: bounds.startDate,
        billing_period_end:   bounds.endDate,
        platform_fee_cents:   platformFeeCents,
        consult_count:        consultCount,
        included_consults:    included,
        overage_consult_count: overageCount,
        overage_cents:         overageCents,
        overflow_consult_count: overflowCount,
        overflow_cents:         overflowCents,
        total_cents:            totalCents,
        generated_at:           inserted.generated_at,
      },
      practice,
      phoContract: contract,
      consults: overflowConsults,
    })
  } catch (e) {
    console.error('[cron-platform-invoices] PDF build failed:', e)
    return { ok: false, reason: 'pdf_build_failed', detail: e?.message || 'unknown', invoice_id: inserted.id }
  }

  const pdfSha256 = crypto.createHash('sha256').update(pdfBuf).digest('hex')

  // 7. Upload to Supabase storage. Private bucket; signed URL stored on the
  //    row so the admin UI can re-download without re-generating.
  try {
    await sb.storage.createBucket(STORAGE_BUCKET, { public: false })
  } catch { /* bucket already exists, fine */ }
  const storagePath = `${practice.slug}/${bounds.periodSlug}-${inserted.invoice_number}.pdf`
  const { error: upErr } = await sb.storage.from(STORAGE_BUCKET)
    .upload(storagePath, pdfBuf, { contentType: 'application/pdf', upsert: true, cacheControl: '0' })
  if (upErr) {
    console.error('[cron-platform-invoices] storage upload failed:', upErr)
    return { ok: false, reason: 'pdf_upload_failed', detail: upErr.message, invoice_id: inserted.id }
  }
  const invoice_pdf_url = `${STORAGE_BUCKET}/${storagePath}`

  // 8. Email the PDF to the practice billing contact.
  const subject = `Tere Health platform invoice - ${practice.name} - ${bounds.label}`
  const greeting = practice.billing_contact_name
    ? `Kia ora ${String(practice.billing_contact_name).split(/\s+/)[0]},`
    : 'Kia ora,'
  const dueLabel = (() => {
    const d = new Date(new Date(inserted.generated_at || Date.now()).getTime() + 20 * 24 * 60 * 60 * 1000)
    return d.toLocaleDateString('en-NZ', { timeZone: 'Pacific/Auckland', day: '2-digit', month: 'long', year: 'numeric' })
  })()
  const totalLabel = (totalCents / 100).toLocaleString('en-NZ', { style: 'currency', currency: 'NZD' })
  const gstIncLabel = ((totalCents * 1.15) / 100).toLocaleString('en-NZ', { style: 'currency', currency: 'NZD' })

  const text = [
    greeting,
    '',
    `Attached is the Tere Health platform invoice for ${practice.name}, covering ${bounds.label}.`,
    '',
    `Invoice number: ${inserted.invoice_number}`,
    `Subtotal (excl. GST): ${totalLabel}`,
    `Total (incl. GST):    ${gstIncLabel}`,
    `Due by:               ${dueLabel}`,
    '',
    `Consults completed under the SaaS plan: ${consultCount} (${included} included; ${overageCount} overage).`,
    overflowCount > 0 ? `Overflow consults (Tere clinician): ${overflowCount}.` : '',
    '',
    'Questions? Reply to this email or contact hello@terehealth.co.nz.',
    '',
    'Nga mihi,',
    'The Tere Health team',
  ].filter(Boolean).join('\n')

  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const html = `<!DOCTYPE html><html><body style="font-family:'Helvetica Neue',Arial,sans-serif;color:#1A2A33;max-width:600px;margin:0 auto;padding:20px">
    <p>${esc(greeting)}</p>
    <p>Attached is the Tere Health platform invoice for <strong>${esc(practice.name)}</strong>, covering <strong>${esc(bounds.label)}</strong>.</p>
    <table cellpadding="6" cellspacing="0" style="border-collapse:collapse;margin:14px 0;font-size:14px">
      <tr><td style="color:#6B7280">Invoice number</td><td><strong>${esc(inserted.invoice_number)}</strong></td></tr>
      <tr><td style="color:#6B7280">Subtotal (excl. GST)</td><td><strong>${esc(totalLabel)}</strong></td></tr>
      <tr><td style="color:#6B7280">Total (incl. GST)</td><td><strong>${esc(gstIncLabel)}</strong></td></tr>
      <tr><td style="color:#6B7280">Due by</td><td><strong>${esc(dueLabel)}</strong></td></tr>
      <tr><td style="color:#6B7280">SaaS consults</td><td>${consultCount} (${included} included, ${overageCount} overage)</td></tr>
      ${overflowCount > 0 ? `<tr><td style="color:#6B7280">Overflow consults (Tere clinician)</td><td>${overflowCount}</td></tr>` : ''}
    </table>
    <p>Questions? Reply to this email or contact <a href="mailto:hello@terehealth.co.nz" style="color:#0B6E76">hello@terehealth.co.nz</a>.</p>
    <p>Nga mihi,<br>The Tere Health team</p>
    <hr style="border:none;border-top:1px solid #E2E8F0;margin-top:24px">
    <p style="font-size:11px;color:#9CA3AF">Tere Health Limited  .  terehealth.co.nz  .  GST 148-897-530  .  NZBN 9429053723413</p>
  </body></html>`

  const sendRes = await sendEmail({
    from: FROM_ADDRESS,
    to: [practice.billing_email],
    replyTo: 'hello@terehealth.co.nz',
    subject,
    text,
    html,
    attachments: [{
      filename: `${inserted.invoice_number}.pdf`,
      content: pdfBuf,
      contentType: 'application/pdf',
    }],
  })

  if (!sendRes?.ok) {
    // Leave the row as draft + pdf_url populated; admin can retry via resend.
    await sb.from('platform_invoices').update({ invoice_pdf_url }).eq('id', inserted.id)
    return {
      ok: false,
      reason: 'send_failed',
      detail: sendRes?.error || 'unknown',
      invoice_id: inserted.id,
      invoice_number: inserted.invoice_number,
    }
  }

  // 9. Flip status to sent + stamp the PDF URL + recipient + timestamp.
  const { error: updErr } = await sb.from('platform_invoices').update({
    status:         'sent',
    invoice_pdf_url,
    sent_to_email:  practice.billing_email,
    sent_at:        new Date().toISOString(),
  }).eq('id', inserted.id)
  if (updErr) console.warn('[cron-platform-invoices] status update failed:', updErr?.message || updErr)

  // 10. Audit row. Patrick can trace which invoice fired when + where.
  try {
    await writeAuditEvent({ headers: {} }, actor ? { provider: { id: actor.id, email: actor.email, is_admin: true } } : null, {
      event_type:    'platform_invoice_sent',
      resource_type: 'platform_invoices',
      resource_id:   inserted.id,
      metadata: {
        rural_practice_id: practice.id,
        practice_name:     practice.name,
        practice_slug:     practice.slug,
        pho_contract_id:   contract.id,
        period:            bounds.label,
        period_slug:       bounds.periodSlug,
        trigger,
        invoice_number:    inserted.invoice_number,
        consult_count:     consultCount,
        overage_count:     overageCount,
        overflow_count:    overflowCount,
        total_cents:       totalCents,
        recipient:         practice.billing_email,
        ses_message_id:    sendRes.id || null,
        provider:          sendRes.provider || null,
        pdf_sha256:        pdfSha256,
      },
    })
  } catch (e) {
    console.warn('[cron-platform-invoices] audit write failed:', e?.message || e)
  }

  return {
    ok: true,
    invoice_id:     inserted.id,
    invoice_number: inserted.invoice_number,
    rural_practice_id: practice.id,
    practice_name:  practice.name,
    period:         bounds.label,
    consult_count:  consultCount,
    overage_count:  overageCount,
    overflow_count: overflowCount,
    total_cents:    totalCents,
    recipient:      practice.billing_email,
    ses_message_id: sendRes.id || null,
    pdf_sha256:     pdfSha256,
  }
}

export default async function handler(req, res) {
  if (!verifyCronSecret(req)) return res.status(401).json({ error: 'Unauthorized' })
  if (!hasEmailProvider()) return res.status(503).json({ error: 'no_email_provider_configured' })

  const sb = admin()
  const period = String(req.query?.period || '').trim() || previousMonthPeriodNz()
  const singlePractice = String(req.query?.rural_practice_id || '').trim() || null

  // 1. Resolve the set of (practice, contract) pairs to bill. Join via
  //    rural_practices.pho_contract_id so we can filter by contract.billing_model
  //    at JS time (Supabase REST does not expose a server-side join filter here).
  let practicesQuery = sb.from('rural_practices')
    .select('id, name, slug, active, pho_contract_id, billing_email')
    .eq('active', true)
  if (singlePractice) practicesQuery = practicesQuery.eq('id', singlePractice)
  const { data: practices, error: pErr } = await practicesQuery
  if (pErr) return res.status(500).json({ error: 'practices_query_failed', detail: pErr.message })

  const contractIds = Array.from(new Set((practices || []).map(p => p.pho_contract_id).filter(Boolean)))
  const { data: contracts, error: cErr } = contractIds.length
    ? await sb.from('pho_contracts')
        .select('id, name, slug, active, billing_model')
        .in('id', contractIds)
    : { data: [], error: null }
  if (cErr) return res.status(500).json({ error: 'contracts_query_failed', detail: cErr.message })

  const contractMap = new Map((contracts || []).map(c => [c.id, c]))
  const eligible = (practices || []).filter(p => {
    const c = contractMap.get(p.pho_contract_id)
    return c && c.active !== false && ['practice_platform_saas', 'hybrid'].includes(c.billing_model)
  })

  if (eligible.length === 0) {
    return res.status(200).json({ ok: true, period, scanned: (practices || []).length, dispatched: 0, skipped: 0, errors: 0, message: 'no_eligible_practices' })
  }

  const results = []
  let dispatched = 0
  let skipped = 0
  let errors = 0
  for (const p of eligible) {
    try {
      const r = await generateAndSendPlatformInvoice({
        rural_practice_id: p.id,
        period,
        trigger: singlePractice ? 'cron_manual' : 'cron',
      })
      results.push({ rural_practice_id: p.id, practice_name: p.name, ...r })
      if (r.ok && r.skipped) { skipped++; continue }
      if (r.ok) { dispatched++; continue }
      errors++
    } catch (e) {
      errors++
      results.push({
        rural_practice_id: p.id, practice_name: p.name,
        ok: false, reason: 'unexpected_exception',
        detail: e?.message || String(e),
      })
      console.error('[cron-platform-invoices] exception for', p.id, e?.message || e)
    }
  }

  // Admin heads-up on any error. Stay quiet on clean success to avoid the
  // same inbox-noise anti-pattern as cron-arc-monthly-report.
  if (errors > 0) {
    try {
      await sendEmail({
        from: FROM_ADDRESS,
        to: [ADMIN_EMAIL],
        subject: `[Tere] platform invoice cron: ${errors} error${errors === 1 ? '' : 's'}`,
        text: [
          `Platform invoice cron finished for period ${period}.`,
          '',
          `Dispatched OK: ${dispatched}`,
          `Skipped:       ${skipped}`,
          `Errors:        ${errors}`,
          '',
          'Details:',
          ...results.filter(r => !r.ok).map(r => `  - ${r.practice_name} (${r.rural_practice_id}): ${r.reason}${r.detail ? ' - ' + r.detail : ''}`),
        ].join('\n'),
      })
    } catch (e) {
      console.error('[cron-platform-invoices] admin alert failed:', e?.message || e)
    }
  }

  return res.status(200).json({ ok: true, period, scanned: (practices || []).length, dispatched, skipped, errors, results })
}
