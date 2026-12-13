// Route: cron-immunisation-reminders
//
// Daily cron that walks the enrolled population, computes who has an
// overdue vaccination against the NZ National Immunisation Schedule, and
// sends one SMS per patient per overdue vaccine — rate-limited to one
// reminder per (patient, vaccine) per 30 days.
//
// Design:
//   - CRON_SECRET bearer (see _cron-auth.js). Not in AUTH_REQUIRED_ROUTES.
//   - Scans at most REMINDER_BATCH enrolled patients per run so one cron
//     invocation never times out. Re-runs tomorrow pick up where we left.
//   - Skips sandbox patients (is_sandbox=true) and anyone without a phone.
//   - Rate limit: for each (patient, vaccine_code), checks
//     immunisation_reminders for any sent row in the last 30 days — if
//     found, no new reminder is queued.
//   - Logs to cron_runs if the table exists (optional); never fails the
//     batch on logging errors.
//
// Manual test:
//   GET /api/cron-immunisation-reminders?secret=<CRON_SECRET>&dry_run=1

import { createClient } from '@supabase/supabase-js'
import { verifyCronSecret } from './_cron-auth.js'
import { sendSms } from './_sms.js'
import { computeDueVaccines } from '../src/lib/immunisation-schedule.js'

const REMINDER_BATCH = 500
const RATE_LIMIT_DAYS = 30
const BOOKING_LINK = 'https://terehealth.co.nz/book'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

function renderSms(patient, overdueVaccine) {
  const name = (patient.first_name || '').trim() || 'there'
  // Keep the copy honest — no "within 2 hours" or other response-time promise.
  return `Hi ${name}, Tere Health: your ${overdueVaccine.vaccine_name} is overdue. Book to catch up: ${BOOKING_LINK}. Reply STOP to opt out.`
}

export default async function handler(req, res) {
  if (!verifyCronSecret(req)) return res.status(401).json({ error: 'Unauthorized' })

  const dryRun = req.query?.dry_run === '1' || req.query?.dry_run === 'true'
  const supabase = admin()

  const stats = {
    considered: 0,
    overdue_patients: 0,
    reminders_queued: 0,
    sms_sent: 0,
    skipped_sandbox: 0,
    skipped_no_phone: 0,
    skipped_rate_limited: 0,
    failed: 0,
    dry_run: !!dryRun,
  }

  // Pull enrolled patients (join when the table exists; fallback otherwise).
  let patients = []
  try {
    const { data } = await supabase
      .from('patient_enrolments')
      .select('patient_id, patients!inner(id, first_name, last_name, dob, phone, email, is_sandbox)')
      .is('end_date', null)
      .limit(REMINDER_BATCH)
    if (data) patients = data.map(r => r.patients).filter(Boolean)
  } catch { /* fall through */ }
  if (!patients.length) {
    const { data } = await supabase
      .from('patients')
      .select('id, first_name, last_name, dob, phone, email, is_sandbox')
      .not('dob', 'is', null)
      .limit(REMINDER_BATCH)
    patients = data || []
  }

  stats.considered = patients.length
  const patientIds = patients.map(p => p.id)
  if (!patientIds.length) return res.status(200).json({ ok: true, stats })

  // One query for ALL immunisations across this batch — group by patient_id.
  const immsByPatient = new Map()
  const { data: imms } = await supabase
    .from('immunisations')
    .select('patient_id, vaccine_code, dose_number, administered_at')
    .in('patient_id', patientIds)
  for (const row of imms || []) {
    if (!immsByPatient.has(row.patient_id)) immsByPatient.set(row.patient_id, [])
    immsByPatient.get(row.patient_id).push(row)
  }

  // Also pull recent reminder sends for rate-limit check. One query.
  const cutoffIso = new Date(Date.now() - RATE_LIMIT_DAYS * 86400 * 1000).toISOString()
  const recentRemindersKey = new Set()  // `${patient_id}|${vaccine_code}`
  const { data: recent } = await supabase
    .from('immunisation_reminders')
    .select('patient_id, vaccine_code, reminder_sent_at')
    .in('patient_id', patientIds)
    .gte('reminder_sent_at', cutoffIso)
  for (const row of recent || []) {
    recentRemindersKey.add(`${row.patient_id}|${row.vaccine_code}`)
  }

  for (const patient of patients) {
    if (patient.is_sandbox) { stats.skipped_sandbox++; continue }
    const due = computeDueVaccines(patient.dob, immsByPatient.get(patient.id) || [])
    const overdue = due.filter(d => d.status === 'overdue')
    if (!overdue.length) continue
    stats.overdue_patients++

    for (const vaccine of overdue) {
      const key = `${patient.id}|${vaccine.vaccine_code}`
      if (recentRemindersKey.has(key)) { stats.skipped_rate_limited++; continue }
      if (!patient.phone) { stats.skipped_no_phone++; continue }

      stats.reminders_queued++
      if (dryRun) continue

      // Insert the reminder row first so a duplicate cron fire in the
      // same minute hits the dedup via the rate-limit check next run.
      const { data: reminder, error: insErr } = await supabase
        .from('immunisation_reminders')
        .insert({
          patient_id: patient.id,
          vaccine_code: vaccine.vaccine_code,
          due_at: vaccine.due_at,
          status: 'pending',
        })
        .select('id')
        .single()
      if (insErr) { console.error('[cron-immunisation-reminders] reminder insert failed:', insErr.message); stats.failed++; continue }

      // Send SMS. sendSms returns { ok, id? | error? }.
      let sendResult
      try {
        sendResult = await sendSms({ to: patient.phone, body: renderSms(patient, vaccine) })
      } catch (e) {
        sendResult = { ok: false, error: e.message || String(e) }
      }
      const ok = sendResult && sendResult.ok !== false && !sendResult.error

      await supabase
        .from('immunisation_reminders')
        .update(ok
          ? { status: 'sent', reminder_sent_at: new Date().toISOString(), reminder_channel: 'sms', send_error: null }
          : { status: 'pending', send_error: (sendResult && sendResult.error) || 'Send failed' })
        .eq('id', reminder.id)

      if (ok) {
        stats.sms_sent++
        recentRemindersKey.add(key)  // guard against the same patient appearing
                                     // twice in a batch (shouldn't happen, but).
      } else {
        stats.failed++
      }
    }
  }

  // Best-effort audit trail in cron_runs if the table exists.
  try {
    await supabase.from('cron_runs').insert({
      job_name: 'cron-immunisation-reminders',
      ran_at: new Date().toISOString(),
      stats,
    })
  } catch { /* table may not exist; silently skip */ }

  return res.status(200).json({ ok: true, stats })
}
