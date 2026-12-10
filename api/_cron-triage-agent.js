// Tere Health — Triage Agent (tier 1 read-only shadow-mode build).
//
// Runs every 3 minutes via Vercel cron. Each run:
//   1. Collects a signal bundle from audit_logs + ops tables + health probes.
//   2. If any signal crosses an anomaly threshold, matches it to a runbook
//      in docs/runbooks/ (file list hard-coded here; add new runbooks by
//      bumping RUNBOOK_CATALOG).
//   3. Calls Claude Sonnet via Bedrock (BAA-covered) with the signals +
//      matched runbook content + rules that the bot can ONLY recommend,
//      never execute.
//   4. Writes a row to triage_agent_runs.
//   5. In shadow mode (TRIAGE_AGENT_LIVE != 'true'): stops here.
//      In live mode: posts to TRIAGE_SLACK_WEBHOOK_URL if the LLM's
//      recommendation is 'notify' or 'escalate'.
//
// Design principles (companion to docs/triage-agent-architecture.md):
//   - Never writes to anything except triage_agent_runs + audit_logs.
//     No SQL UPDATEs on consultations, providers, payments, or anything
//     that touches patients. The whole point of tier 1 is to be a
//     diagnostic observer, not an operator.
//   - Never sends email or SMS to patients or providers directly. Any
//     human notification is to a dedicated ops channel (Slack webhook
//     or admin email), never to a clinician's personal number or a
//     patient-facing channel.
//   - Fails safe: on Bedrock error, timeout, or unparseable output, logs
//     the error and returns 200 so the cron keeps running. Never escalates
//     on an error, because an escalation based on "I failed to think
//     clearly" is worse than silence.
//   - PHI minimum: signals are counts, rates, timestamps, and IDs — not
//     patient names, NHIs, or content.
//   - Rate limit itself: one run per cron tick; if the previous run's
//     duration_ms > 90000, skip this tick (something is wrong, do not
//     stack up).
//
// Env vars:
//   CRON_SECRET                  — required, Vercel cron passes as Bearer
//   SUPABASE_SERVICE_ROLE_KEY    — required
//   VITE_SUPABASE_URL            — required
//   TRIAGE_AGENT_LIVE            — 'true' to enable notifications; anything
//                                  else means shadow mode (default)
//   TRIAGE_SLACK_WEBHOOK_URL     — required when LIVE and recommendation='notify'
//   TRIAGE_ESCALATION_EMAIL      — required when LIVE and recommendation='escalate'
//                                  (defaults to admin email table if unset)
//   AWS_REGION / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY — for Bedrock
//
// Not yet live. See docs/runbooks/_triage-agent.md for the enablement checklist.

import { createClient } from '@supabase/supabase-js'

// ─── Guardrails ────────────────────────────────────────────────────────────
const MAX_PREVIOUS_RUN_DURATION_MS = 90_000  // skip tick if last run was this slow
const BEDROCK_TIMEOUT_MS            = 25_000  // shorter than Vercel 60s so we can log
const MAX_TOKENS_OUT                = 1200    // compact structured reply

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

function liveMode() {
  return process.env.TRIAGE_AGENT_LIVE === 'true'
}

// ─── Main handler ──────────────────────────────────────────────────────────
export default async function handler(req, res) {
  const t0 = Date.now()
  const { verifyCronSecret } = await import('./_cron-auth.js')
  if (!verifyCronSecret(req)) return res.status(404).json({ error: 'Not found' })

  const supabase = admin()
  const mode = liveMode() ? 'live' : 'shadow'

  // Back-pressure: if the previous run took too long, skip this tick.
  try {
    const { data: prev } = await supabase
      .from('triage_agent_runs')
      .select('duration_ms, ran_at')
      .order('ran_at', { ascending: false })
      .limit(1)
    if (prev?.[0]?.duration_ms > MAX_PREVIOUS_RUN_DURATION_MS) {
      return res.status(200).json({ ok: true, skipped: 'previous run slow', prev_duration_ms: prev[0].duration_ms })
    }
  } catch { /* best-effort; continue on error */ }

  // 1. Collect signals (read-only from the DB).
  const { collectSignals } = await import('./_triage-signals.js')
  let signals
  try {
    signals = await collectSignals(supabase)
  } catch (e) {
    await recordRun(supabase, { mode, signals: {}, error: `signal collection failed: ${e.message}`, duration_ms: Date.now() - t0 })
    return res.status(200).json({ ok: true, error: 'signal collection failed' })
  }

  // 2. Any threshold crossed?
  const anomaly = hasAnomaly(signals)

  if (!anomaly) {
    await recordRun(supabase, { mode, signals, anomaly_detected: false, duration_ms: Date.now() - t0 })
    return res.status(200).json({ ok: true, anomaly: false })
  }

  // 3. Match to a runbook + ask Claude for a triage report.
  const { buildTriagePrompt, parseTriageReply } = await import('./_triage-prompt.js')
  let report = null, runbookMatch = null, confidence = null
  let tokens_in = null, tokens_out = null, bedrock_model = null, aiError = null

  try {
    const prompt = buildTriagePrompt(signals)
    const { aiCall, resolveModel } = await import('./_ai.js')
    const text = await Promise.race([
      aiCall({ tier: 'sonnet', system: prompt.system, user: prompt.user, maxTokens: MAX_TOKENS_OUT }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('Bedrock timeout')), BEDROCK_TIMEOUT_MS)),
    ])
    const parsed = parseTriageReply(text)
    report = parsed
    runbookMatch = parsed?.runbook_match || null
    confidence = typeof parsed?.confidence === 'number' ? parsed.confidence : null
    bedrock_model = resolveModel('sonnet')
    // Token counts are not returned by aiCall; leave null until we extend the helper.
  } catch (e) {
    aiError = e.message
  }

  // 4. Decide if we would notify (gated by confidence + recommendation).
  const wouldNotify = report?.recommendation && ['notify', 'escalate'].includes(report.recommendation)
    && (confidence == null || confidence >= 0.6)

  // 5. In live mode, actually post. In shadow, log only.
  let notified_channel = null
  let notified_at = null
  if (mode === 'live' && wouldNotify) {
    try {
      if (report.recommendation === 'escalate') {
        await sendEscalationEmail(report, signals)
        notified_channel = 'email'
      } else {
        await postSlack(report, signals)
        notified_channel = 'slack'
      }
      notified_at = new Date().toISOString()
    } catch (e) {
      aiError = (aiError ? aiError + ' | ' : '') + `notify failed: ${e.message}`
    }
  }

  await recordRun(supabase, {
    mode,
    signals,
    anomaly_detected: true,
    runbook_match: runbookMatch,
    confidence,
    report,
    would_notify: wouldNotify,
    notified_channel,
    notified_at,
    tokens_in, tokens_out, bedrock_model,
    duration_ms: Date.now() - t0,
    error: aiError,
  })

  return res.status(200).json({
    ok: true,
    mode,
    anomaly: true,
    runbook_match: runbookMatch,
    confidence,
    would_notify: wouldNotify,
    notified_channel,
  })
}

// ─── Helpers ───────────────────────────────────────────────────────────────

async function recordRun(supabase, row) {
  try {
    await supabase.from('triage_agent_runs').insert(row)
  } catch (e) {
    console.error('[triage-agent] failed to write run row:', e.message)
  }
}

function hasAnomaly(signals) {
  // Any of these crossing is enough to invoke the LLM. Thresholds tuned to
  // avoid spam but catch the Alexandra-Rankin class of silent miss.
  if (signals.oncall_sweep_last_run_age_s > 300) return true  // cron silent > 5 min
  if (signals.oncall_sweep_last_run_status && signals.oncall_sweep_last_run_status !== 'succeeded') return true
  if (signals.payment_draft_stuck_count > 2) return true        // > 2 draft >10 min
  if (signals.nhi_5xx_rate_30m > 0.1) return true               // > 10% HNZ errors
  if (signals.oncall_unpaged_consult_count > 0) return true     // any unpaged acute
  if (signals.vitals_empty_rate_1h > 0.3) return true           // > 30% missing vitals
  if (signals.scribe_empty_rate_1h > 0.3) return true           // > 30% missing transcripts
  if (signals.auth_failed_burst_5m > 20) return true            // brute-force or outage
  return false
}

async function postSlack(report, signals) {
  const url = process.env.TRIAGE_SLACK_WEBHOOK_URL
  if (!url) throw new Error('TRIAGE_SLACK_WEBHOOK_URL not set')
  const text = [
    `*Tere triage — ${report.runbook_match || 'uncategorised anomaly'}*`,
    `Confidence: ${report.confidence ?? 'n/a'}`,
    `Suggested cause: ${report.suggested_cause || 'unknown'}`,
    `Recommendation: *${report.recommendation}*`,
    '',
    report.next_action_text || '(no specific next action)',
    '',
    `Runbook section: ${report.runbook_section || 'none'}`,
    `Signals: \`${JSON.stringify(signals)}\``,
  ].join('\n')
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  })
  if (!r.ok) throw new Error(`Slack webhook ${r.status}`)
}

async function sendEscalationEmail(report, signals) {
  // Reuse the existing SES helper so we stay on AWS Sydney BAA for any
  // email the agent sends.
  const to = process.env.TRIAGE_ESCALATION_EMAIL || 'patrick@terehealth.co.nz'
  const subject = `[TRIAGE-ESCALATE] ${report.runbook_match || 'uncategorised anomaly'}`
  const body = [
    'Tere triage agent escalation.',
    '',
    `Runbook: ${report.runbook_match || '(none matched)'}`,
    `Confidence: ${report.confidence ?? 'n/a'}`,
    `Suggested cause: ${report.suggested_cause || 'unknown'}`,
    `Recommendation: ${report.recommendation}`,
    '',
    report.next_action_text || '(no specific next action)',
    '',
    `Signals: ${JSON.stringify(signals, null, 2)}`,
  ].join('\n')
  const { sendEmail } = await import('./_email-client.js')
  await sendEmail({ to, subject, text: body })
}
