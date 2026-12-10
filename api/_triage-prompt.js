// Tere Health — Triage agent prompt builder + reply parser.
//
// Builds the system + user prompt for the Claude call in _cron-triage-agent.js,
// and parses the structured reply back into a plain object.
//
// The system prompt pins the agent's role tightly: observer, not operator.
// It MAY recommend a runbook + a fix; it MUST NOT propose SQL updates to
// clinical tables or any action that would send email / SMS / phone calls
// to patients. Those guardrails are enforced in the handler (the agent
// literally has no write tools) but we also pin them in the prompt so the
// LLM doesn't waste tokens suggesting things we'll never do.

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

// Runbook catalog. Keep in sync with docs/runbooks/README.md table.
// filename (without .md) → one-line symptom summary for the LLM to match against.
const RUNBOOK_CATALOG = [
  {
    file: 'payment-not-completing',
    severity: 'P0',
    symptom: 'Patient card declined or payment HPP spins forever; payment_status stuck on draft; FPRN race.',
    signals: ['payment_draft_stuck_count'],
  },
  {
    file: 'oncall-sms-not-firing',
    severity: 'P0',
    symptom: 'New acute or ARC overnight consult does not page on-call doctor; sweep cron silent or unpaged_consult_count > 0.',
    signals: ['oncall_sweep_last_run_age_s', 'oncall_sweep_last_run_status', 'oncall_unpaged_consult_count'],
  },
  {
    file: 'vitals-save-failing',
    severity: 'P0',
    symptom: 'Patient completes vitals flow but consultations.vitals is NULL; vitals_empty_rate_1h elevated.',
    signals: ['vitals_empty_rate_1h'],
  },
  {
    file: 'ai-scribe-not-working',
    severity: 'P1',
    symptom: 'AI scribe transcript empty on completed consults; scribe_empty_rate_1h elevated; Fly.io agent may be down.',
    signals: ['scribe_empty_rate_1h'],
  },
  {
    file: 'hnz-fhir-api-errors',
    severity: 'P1',
    symptom: 'NHI / HPI FHIR calls returning 5xx or 403; nhi_5xx_rate_30m elevated.',
    signals: ['nhi_5xx_rate_30m'],
  },
  {
    file: 'provider-cant-login',
    severity: 'P1',
    symptom: 'Provider login bursts failing; auth_failed_burst_5m elevated; could be a single locked-out provider or auth outage.',
    signals: ['auth_failed_burst_5m'],
  },
]

// Pulled once per cold start. The repo is bundled into the Vercel function
// via includeFiles in vercel.json (TODO: add docs/runbooks to that list).
function loadRunbook(file) {
  try {
    const path = join(process.cwd(), 'docs', 'runbooks', `${file}.md`)
    if (!existsSync(path)) return null
    return readFileSync(path, 'utf8')
  } catch { return null }
}

// ─── Prompt builder ────────────────────────────────────────────────────────

export function buildTriagePrompt(signals) {
  const system = [
    'You are the Tere Health triage agent, a read-only observer embedded in a',
    'live telehealth platform. Your single job is to look at a bundle of',
    'operational signals, match them to one of a fixed set of runbooks, and',
    'propose a short triage report.',
    '',
    'Hard rules you must follow:',
    '- You have ZERO ability to write anything to the database, send email',
    '  or SMS to patients, or deploy code. Do NOT propose any action that',
    '  would require those. Your only outputs are text recommendations for a',
    '  human on-call to read.',
    '- Match to AT MOST ONE runbook per report. If no runbook fits, set',
    '  runbook_match to null and recommendation to "escalate".',
    '- Confidence must be between 0 and 1. Be honest: if the signals are',
    '  ambiguous (eg. a rate of 15% that could be anomaly or noise), pick',
    '  confidence around 0.5. If they are unambiguous (eg. cron silent for',
    '  20 minutes), pick 0.9+.',
    '- recommendation is exactly one of: "wait" | "notify" | "escalate".',
    '  - "wait": signals are elevated but not yet urgent; another cron tick',
    '    will confirm or clear it.',
    '  - "notify": write to the ops Slack channel so the on-call sees it.',
    '  - "escalate": page the founder directly (email + future SMS).',
    '- Do NOT include any patient identifiers (names, NHIs, emails) in your',
    '  reply, even if they appear in the signals (they should not, but',
    '  double-check).',
    '',
    'Reply with ONLY valid JSON matching this exact shape, no prose, no',
    'code fences:',
    '{',
    '  "runbook_match": "<runbook-filename-without-md> | null",',
    '  "confidence": 0.0,',
    '  "suggested_cause": "one sentence, the likeliest cause from the runbook",',
    '  "read_only_checks_run": [],',
    '  "recommendation": "wait|notify|escalate",',
    '  "next_action_text": "one to three sentences for the on-call to read",',
    '  "runbook_section": "## heading of the matching section inside the runbook (or null)"',
    '}',
  ].join('\n')

  const matchedRunbook = matchRunbookToSignals(signals)
  const runbookBlock = matchedRunbook
    ? `\n\n── Candidate runbook: ${matchedRunbook.file} (${matchedRunbook.severity}) ──\n\n${loadRunbook(matchedRunbook.file) || '(runbook file not found at runtime; use catalog summary only)'}\n`
    : '\n\n(No runbook candidate matches the elevated signals. Set runbook_match=null and recommendation=escalate.)\n'

  const user = [
    'Signals bundle (JSON):',
    '```json',
    JSON.stringify(signals, null, 2),
    '```',
    '',
    'Runbook catalog summary (for context on what is available):',
    ...RUNBOOK_CATALOG.map(r => `- ${r.file} (${r.severity}): ${r.symptom}`),
    runbookBlock,
    '',
    'Produce the JSON reply now.',
  ].join('\n')

  return { system, user }
}

function matchRunbookToSignals(signals) {
  // Pick the first runbook in catalog order whose watched signals are elevated.
  // Cheap deterministic match; the LLM has the catalog too and can override by
  // picking a different runbook_match in its reply.
  for (const rb of RUNBOOK_CATALOG) {
    for (const sig of rb.signals) {
      const v = signals[sig]
      if (v == null) continue
      if (sig.endsWith('_rate_30m') || sig.endsWith('_rate_1h')) {
        if (v > 0.1) return rb
      } else if (sig.endsWith('_count')) {
        if (v > 0) return rb
      } else if (sig.endsWith('_age_s')) {
        if (v > 300) return rb
      } else if (sig.endsWith('_burst_5m')) {
        if (v > 20) return rb
      } else if (sig === 'oncall_sweep_last_run_status') {
        if (v && v !== 'succeeded') return rb
      }
    }
  }
  return null
}

// ─── Reply parser ──────────────────────────────────────────────────────────

export function parseTriageReply(text) {
  if (!text) return null
  let s = text.trim()
    .replace(/^```(?:json)?\n?/, '')
    .replace(/\n?```$/, '')
    .trim()
  try { return JSON.parse(s) } catch {
    const first = s.indexOf('{')
    const last = s.lastIndexOf('}')
    if (first >= 0 && last > first) {
      try { return JSON.parse(s.slice(first, last + 1)) } catch { return null }
    }
    return null
  }
}
