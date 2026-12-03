// Hours-boundary on-call SMS sweep.
//
// Fires at the 08:00 and 20:00 NZT boundaries (scheduled via pg_cron, see
// supabase/2026-12-03_oncall_hours_boundary_cron.sql). Picks up any waiting
// consult that was unpaged because notifyOnCallProviders bailed on its hours
// gate during the overnight (or daytime, for aged-care) period, and re-runs
// the notifier now that the clock has flipped.
//
// Why this exists alongside the 2-min sweep (api/_cron-notify-on-call-sweep.js):
//   - The 2-min sweep is a race backstop for the primary fire-and-forget path
//     and the pg_net trigger. It scans every 2 min and defers to
//     notifyOnCallProviders' atomic dedup.
//   - This boundary sweep makes the state transition explicit: "at 08:00 NZT,
//     any overnight-submitted consult still waiting gets paged to the day
//     shift. At 20:00 NZT, any daytime aged-care consult still waiting gets
//     paged to the overnight shift."
//   - If the 2-min sweep is healthy, this is a no-op (dedup via
//     on_call_sms_sent_at). If the 2-min sweep is dead, this is the one that
//     keeps Nadjela-style consults from sitting silently.
//
// Context: 2026-12-03 03:00 NZT, patient Nadjela Salimi submitted a public
// consult at 22:42 NZT. notifyOnCallProviders' hours gate stopped the SMS
// because (a) outside 08:00-20:00 NZT clinic hours and (b) not an aged-care
// facility (so isArcOvernight was false). Patrick noticed at 04:18 NZT with
// no page. Existing 2-min sweep would have retried every tick; this cron
// guarantees the 08:00 boundary explicitly.

import { createClient } from '@supabase/supabase-js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

export default async function handler(req, res) {
  const { verifyCronSecret } = await import('./_cron-auth.js')
  if (!verifyCronSecret(req)) return res.status(401).json({ error: 'Unauthorized' })

  const supabase = admin()

  // Look back 12 hours. Covers the full overnight window (20:00 prior day
  // through 08:00) and the full daytime window (08:00 through 20:00) with
  // margin for consults that entered the waiting room late in the window.
  const cutoffIso = new Date(Date.now() - 12 * 3600 * 1000).toISOString()

  // Same filter as the 2-min sweep (api/_cron-notify-on-call-sweep.js):
  // status='waiting' + in_waiting_room=true + unpaged + non-practice.
  // Deliberately mirrors the other sweep so we don't invent a new definition
  // of "needs notifying" that drifts from the primary path.
  const { data: stuck, error } = await supabase
    .from('consultations')
    .select('id, in_waiting_room_at, created_at, employer_id')
    .eq('in_waiting_room', true)
    .eq('status', 'waiting')
    .is('on_call_sms_sent_at', null)
    .eq('is_practice', false)
    .gt('in_waiting_room_at', cutoffIso)
    .order('in_waiting_room_at', { ascending: true })
    .limit(100)

  if (error) {
    console.error('[cron-oncall-hours-boundary] query failed:', error.message)
    return res.status(500).json({ error: 'query failed' })
  }

  const count = stuck?.length || 0
  if (count === 0) return res.status(200).json({ ok: true, swept: 0 })

  const { notifyOnCallProviders } = await import('./_notify-on-call.js')
  const results = []
  for (const row of stuck) {
    try {
      await notifyOnCallProviders({ consultationId: row.id, source: 'cron-hours-boundary' })
      results.push({ id: row.id, ok: true })
    } catch (e) {
      console.error(`[cron-oncall-hours-boundary] notify failed for ${row.id}:`, e?.message)
      results.push({ id: row.id, ok: false, error: e?.message })
    }
  }

  return res.status(200).json({ ok: true, swept: count, results })
}
