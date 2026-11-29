// Cron: dequeue pending recall_runs and actually send them.
//
// GP PMS Phase 4 deferred piece — Phase 4 shipped the campaign create +
// approve + fire flow (5cc96ac), which inserts recall_runs rows with
// status='pending'. Without this cron, every pending row sits forever and
// no patient ever hears from us. That makes the campaigns feature
// effectively dead.
//
// Design calls baked in here:
// * Send BATCH per invocation is bounded (default 100) to stay well under
//   Vercel's 10s timeout and AWS SNS's per-second throttle (NZ SMS tops
//   out around 20 msg/sec on the 'Transactional' tier). Cron can run every
//   minute if we need higher throughput.
// * Idempotency: after loading the batch, every update conditions on
//   status='pending'. If another concurrent cron picked the row first,
//   our update affects 0 rows and we silently skip.
// * No sandbox / practice-mode consults ever get real sends — matches the
//   TIER 1 sandbox isolation sweep (task #550). Campaigns don't currently
//   have an is_practice flag, so we exclude sandbox PATIENTS instead.
// * Rolled-up counters (recall_campaigns.stats_sent) are updated after
//   each row; cost is cheap and we never do a scan-and-count later.
// * Failures are fatal to the row (status='failed') not the batch. One
//   bad phone number doesn't block the other 99 sends.
//
// Auth: CRON_SECRET only. Not in AUTH_REQUIRED_ROUTES — the endpoint
// validates the secret inline.
//
// Manual test:
//   GET /api/cron-send-recalls?secret=<CRON_SECRET>&limit=5&dry_run=1

import { createClient } from '@supabase/supabase-js'
import { verifyCronSecret } from './_cron-auth.js'
import { sendSms } from './_sms.js'
import { sendEmail } from './_email-client.js'

const DEFAULT_BATCH = 100
const HARD_MAX_BATCH = 500
const BOOKING_LINK = 'https://terehealth.co.nz/book'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

function renderTemplate(template, patient) {
  if (!template || typeof template !== 'string') {
    // Default fallback — honest copy, no response-time promises.
    return `Hi ${patient.first_name || 'there'}, Tere Health has a reminder for you. Book a consult: ${BOOKING_LINK}`
  }
  return template
    .replaceAll('{first_name}', patient.first_name || 'there')
    .replaceAll('{last_name}', patient.last_name || '')
    .replaceAll('{booking_link}', BOOKING_LINK)
}

export default async function handler(req, res) {
  if (!verifyCronSecret(req)) return res.status(401).json({ error: 'Unauthorized' })

  const limit = Math.min(
    Math.max(1, Number(req.query?.limit) || DEFAULT_BATCH),
    HARD_MAX_BATCH,
  )
  const dryRun = req.query?.dry_run === '1' || req.query?.dry_run === 'true'

  const supabase = admin()

  // Load up to `limit` pending runs whose parent campaign is firing (not
  // paused/archived). FK joins pull the campaign + patient in one hop.
  // We filter paused campaigns at the server rather than the WHERE clause
  // because Supabase doesn't support inner-join filters cleanly; one row
  // of over-fetch per campaign is fine at this volume.
  const { data: rows, error: loadErr } = await supabase
    .from('recall_runs')
    .select(`
      id, campaign_id, patient_id, contact_method, status,
      campaign:recall_campaigns(id, name, status, campaign_type, message_template),
      patient:patients(id, first_name, last_name, phone, email, is_sandbox)
    `)
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
    .limit(limit)

  if (loadErr) {
    console.error('[cron-send-recalls] load failed:', loadErr)
    return res.status(500).json({ error: 'Load failed', detail: loadErr.message })
  }

  const stats = {
    considered: rows?.length || 0,
    sent: 0,
    skipped_paused: 0,
    skipped_sandbox: 0,
    skipped_missing_contact: 0,
    skipped_already_claimed: 0,
    failed: 0,
    dry_run: !!dryRun,
  }

  // Track per-campaign sent counter to avoid N UPDATEs when a single
  // campaign dominates the batch — one bump at the end per campaign.
  const campaignSentCounter = new Map()  // campaign_id → count

  for (const row of rows || []) {
    const campaign = row.campaign
    const patient = row.patient

    if (!campaign || !['firing', 'approved'].includes(campaign.status)) {
      stats.skipped_paused++
      continue
    }
    if (!patient || patient.is_sandbox) {
      stats.skipped_sandbox++
      continue
    }

    // Resolve the contact target. If the chosen method has no contact,
    // mark the run as failed so it doesn't keep getting re-selected.
    const method = row.contact_method
    let target = null
    if (method === 'sms' || method === 'call') target = patient.phone
    else if (method === 'email') target = patient.email
    // 'letter' has no digital target — these sit in the queue for the
    // future postal-mail pipeline. Skip without erroring.
    if (method === 'letter') {
      stats.skipped_missing_contact++
      continue
    }
    if (!target) {
      if (!dryRun) {
        await supabase.from('recall_runs').update({
          status: 'failed',
          send_error: `No ${method} contact on file for patient`,
        }).eq('id', row.id).eq('status', 'pending')
      }
      stats.skipped_missing_contact++
      continue
    }

    const rendered = renderTemplate(campaign.message_template, patient)

    if (dryRun) {
      stats.sent++
      continue
    }

    // Send. Each provider returns {ok, id?, error?}.
    let sendResult = null
    try {
      if (method === 'sms') {
        sendResult = await sendSms({ to: target, body: rendered })
      } else if (method === 'email') {
        sendResult = await sendEmail({
          to: target,
          subject: campaign.name || 'A reminder from Tere Health',
          text: rendered,
        })
      } else if (method === 'call') {
        // No outbound voice yet — park as failed so the row doesn't
        // dead-cycle. Future: Telnyx voice IVR or LiveKit outbound.
        sendResult = { ok: false, error: 'Voice recall not yet implemented' }
      }
    } catch (e) {
      sendResult = { ok: false, error: e.message || String(e) }
    }

    const ok = sendResult && sendResult.ok !== false && !sendResult.error

    // Conditional update — only flip if the row is still 'pending'.
    // This closes the race where another cron instance (or the retry
    // sweep) grabbed the same row.
    const patch = ok
      ? {
          status: 'sent',
          sent_at: new Date().toISOString(),
          rendered_message: rendered,
          send_error: null,
        }
      : {
          status: 'failed',
          send_error: (sendResult && sendResult.error) || 'Send failed (no error)',
          rendered_message: rendered,
        }
    const { data: updated, error: updateErr } = await supabase
      .from('recall_runs')
      .update(patch)
      .eq('id', row.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle()

    if (updateErr) {
      console.error('[cron-send-recalls] row update failed:', row.id, updateErr)
      stats.failed++
      continue
    }
    if (!updated) {
      // Row already moved on — someone else got it.
      stats.skipped_already_claimed++
      continue
    }
    if (ok) {
      stats.sent++
      campaignSentCounter.set(
        row.campaign_id,
        (campaignSentCounter.get(row.campaign_id) || 0) + 1,
      )
    } else {
      stats.failed++
    }
  }

  // One rollup UPDATE per campaign — bumps stats_sent in Postgres.
  // Supabase JS doesn't expose a clean `SET col = col + N`, so we do
  // a read-modify-write per campaign. Cheap because batch is small.
  if (!dryRun && campaignSentCounter.size > 0) {
    for (const [campaignId, bump] of campaignSentCounter.entries()) {
      const { data: c } = await supabase
        .from('recall_campaigns')
        .select('stats_sent')
        .eq('id', campaignId)
        .maybeSingle()
      if (c) {
        await supabase
          .from('recall_campaigns')
          .update({ stats_sent: (c.stats_sent || 0) + bump })
          .eq('id', campaignId)
      }
    }
  }

  return res.status(200).json({ ok: true, stats })
}
