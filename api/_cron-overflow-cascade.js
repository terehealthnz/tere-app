// SouthLink overflow cascade (2026-12-09).
//
// Runs every 2 min (vercel.json). Finds practice-scoped consults whose
// overflow_eligible_at window has elapsed without a Tere pool pickup, and
// pages the Tere on-call rota so one of them claims the consult. The row
// is already visible in the internal Tere queue via _get-queue.js's
// practice-scope filter; this cron is the push side of the signal so a
// provider actually opens their dashboard to pick it up.
//
// Guards (same posture as _cron-notify-on-call-sweep.js):
//   - CRON_SECRET verified via _cron-auth.js.
//   - is_practice=false (sandbox rows never ping real providers).
//   - created_at >= NOW() - 4h. Abandoned ancient rows don't wake anyone up.
//   - overflow_alert_sent_at IS NULL. Atomic claim per consult prevents
//     the 2-min cron from re-paging the same stuck consult.
//
// Notification fan-out reuses notifyOnCallProviders() so every opted-in
// provider gets the same generic "new patient in queue" SMS they'd get
// for a direct-intake acute consult. The SMS body is deliberately
// structural (no response-time promise, no PHI) per feedback-tere-no-
// response-time-promises-cold-outreach.md. We never put a "within N
// minutes" promise in writing.
//
// A row is also inserted into provider_notifications so providers logged
// into the dashboard see the overflow in their inbox without relying on
// SMS reaching them. The row is a broadcast (to_provider_id NULL) so any
// Tere pool provider can claim.

import { createClient } from '@supabase/supabase-js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

const ACTIVE_QUEUE_STATUSES = ['waiting', 'vitals_requested', 'vitals_complete', 'ready']

export default async function handler(req, res) {
  const { verifyCronSecret } = await import('./_cron-auth.js')
  if (!verifyCronSecret(req)) return res.status(401).json({ error: 'Unauthorized' })

  const supabase = admin()
  const nowIso = new Date().toISOString()
  const fourHoursAgoIso = new Date(Date.now() - 4 * 3600 * 1000).toISOString()

  // Candidate consults: practice-scoped, eligible window elapsed, no Tere
  // pool claim yet, not already paged by a previous cron tick, still in an
  // active queue status, and recent enough to be worth paging about.
  const { data: candidates, error } = await supabase
    .from('consultations')
    .select('id, rural_practice_id, created_at, overflow_eligible_at, patient_first_name, patient_last_name')
    .not('rural_practice_id', 'is', null)
    .not('overflow_eligible_at', 'is', null)
    .lte('overflow_eligible_at', nowIso)
    .is('overflow_taken_at', null)
    .is('overflow_alert_sent_at', null)
    .in('status', ACTIVE_QUEUE_STATUSES)
    .eq('is_practice', false)
    .gte('created_at', fourHoursAgoIso)
    .limit(50)

  if (error) {
    console.error('[cron-overflow-cascade] query failed:', error.message)
    return res.status(500).json({ error: 'query failed' })
  }

  const total = candidates?.length || 0
  if (total === 0) return res.status(200).json({ ok: true, alerted: 0 })

  const { notifyOnCallProviders } = await import('./_notify-on-call.js')

  let alerted = 0
  let skipped = 0

  for (const row of candidates) {
    // Atomic per-consult claim. Only the first cron tick that flips
    // overflow_alert_sent_at from NULL proceeds with the page. A parallel
    // run (or retry) sees 0 rows and skips.
    const { data: claimed } = await supabase
      .from('consultations')
      .update({ overflow_alert_sent_at: nowIso })
      .eq('id', row.id)
      .is('overflow_alert_sent_at', null)
      .select('id')
      .maybeSingle()
    if (!claimed) { skipped++; continue }

    // Inbox broadcast. Visible to every provider in the dashboard so a
    // provider already signed in sees the overflow without needing SMS.
    // Structural copy only. No PHI, no response-time commitment.
    try {
      await supabase.from('provider_notifications').insert({
        from_name: 'Tere Queue',
        subject: 'Practice overflow available',
        body: 'A practice-scoped consult has passed its local queue window and is now open to the Tere pool. Open the queue to see it.',
        is_pinned: false,
      })
    } catch (e) {
      console.error('[cron-overflow-cascade] inbox insert failed (non-fatal):', e?.message || e)
    }

    // SMS fan-out to the on-call rota (clinic-hours gated, rate-limited,
    // per-consult dedup via on_call_sms_sent_at inside the helper).
    try {
      await notifyOnCallProviders({ consultationId: row.id, source: 'overflow-cascade' })
    } catch (e) {
      console.error('[cron-overflow-cascade] notifyOnCallProviders failed:', e?.message || e)
    }

    // Notify the origin practice via billing_email so receptionist staff
    // know their queued consult has moved into the Tere pool. Before this,
    // the practice had no visibility into overflow — patient waited longer
    // because reception couldn't proactively chase. No PHI beyond patient
    // initials (avoids broad-inbox PHI exposure at a non-clinical mailbox).
    // 2027-01-02 audit DR-OVR1.
    try {
      const { data: practice } = await supabase
        .from('rural_practices')
        .select('name, billing_email, billing_contact_name')
        .eq('id', row.rural_practice_id)
        .maybeSingle()
      if (practice?.billing_email) {
        const initials = [row.patient_first_name, row.patient_last_name]
          .filter(Boolean).map(s => String(s)[0]?.toUpperCase() || '?').join('')
        const { sendEmail } = await import('./_email-client.js')
        await sendEmail({
          to: practice.billing_email,
          subject: `Tere overflow — consult now in Tere pool (patient ${initials || 'unknown'})`,
          text: [
            `Kia ora${practice.billing_contact_name ? ' ' + practice.billing_contact_name : ''},`,
            '',
            `One of ${practice.name || 'your practice'}'s queued consults has passed its`,
            `local queue window and is now open to the Tere on-call provider pool.`,
            '',
            `Patient: ${initials || '(no name recorded)'}`,
            `Queued: ${new Date(row.created_at).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland' })}`,
            '',
            `You do not need to do anything — Tere will pick this up. We are telling you`,
            `so your reception team knows the patient is being looked after and can follow`,
            `up by phone if they want to.`,
            '',
            `— Tere Health`,
          ].join('\n'),
        })
      }
    } catch (e) {
      console.error('[cron-overflow-cascade] practice email failed (non-fatal):', e?.message || e)
    }

    alerted++
  }

  return res.status(200).json({ ok: true, alerted, skipped, scanned: total })
}
