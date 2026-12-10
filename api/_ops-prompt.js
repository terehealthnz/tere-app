// Tere Health — Clinical-ops agent prompt builder + reply parser.
//
// Classifies an inbound patient_support_requests row to one of the 11 SOPs
// in docs/clinical-ops-sop.md (or HUMAN-ONLY), then drafts a reply the admin
// can review and send. Tier 1 is DRAFT MODE — no autonomous sends.
//
// System prompt pins the agent's constraints:
//   - Must pick a single SOP id or HUMAN-ONLY
//   - Must produce a confidence between 0 and 1
//   - Draft replies must include the disclosure footer
//   - Never fabricate patient IDs, consult IDs, or clinical facts
//   - Never promise response times or clinical outcomes
//
// Keep the prompt deterministic and short — model picks one SOP, drafts one
// reply, done.

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

// Canonical SOP catalog. Keep in sync with docs/clinical-ops-sop.md.
// Each entry: id, short title, trigger phrases the classifier should match,
// and whether tier 2 could ever autonomously execute this SOP (used in a
// later phase; informational only in tier 1).
const SOP_CATALOG = [
  {
    id: 'SOP-01', title: 'Provider cannot log in',
    triggers: ['can\'t log in', 'cannot log in', 'forgot PIN', 'MFA not working', 'password reset', 'locked out'],
    autonomous_safe: false,  // identity verification required
  },
  {
    id: 'SOP-02', title: 'Patient paid, consult not in queue',
    triggers: ['paid but no doctor', 'queue not showing', 'where is my consult', 'paid already'],
    autonomous_safe: true,
  },
  {
    id: 'SOP-03', title: 'Payment stuck on draft (FPRN race)',
    triggers: ['charged twice', 'payment went through but', 'card was charged but consult'],
    autonomous_safe: false,  // Windcave verification
  },
  {
    id: 'SOP-04', title: 'Resend prescription to different pharmacy',
    triggers: ['wrong pharmacy', 'send to different pharmacy', 'change pharmacy', 'prescription went to'],
    autonomous_safe: true,
  },
  {
    id: 'SOP-05', title: 'Missed consult (P0)',
    triggers: ['no one showed up', 'waited over 30 minutes', 'nobody called me', 'missed appointment'],
    autonomous_safe: false,  // patient safety — always human
  },
  {
    id: 'SOP-06', title: 'Set up new employer slug',
    triggers: ['new company', 'set up employer', 'add our business', 'onboarding our team'],
    autonomous_safe: false,  // business decision
  },
  {
    id: 'SOP-07', title: 'Send patient their records',
    triggers: ['copy of my notes', 'medical records', 'send me my record', 'health summary'],
    autonomous_safe: false,  // identity + consent
  },
  {
    id: 'SOP-08', title: 'ACC case-manager bundle',
    triggers: ['ACC claim bundle', 'case manager requesting', 'claim number ', 'ACC audit'],
    autonomous_safe: true,
  },
  {
    id: 'SOP-09', title: 'GP asks who saw their patient',
    triggers: ['GP letter missing', 'as their GP', 'enrolled with me', 'did you see my patient'],
    autonomous_safe: true,
  },
  {
    id: 'SOP-10', title: 'Pharmacy did not get Rx',
    triggers: ['pharmacy never received', 'no prescription arrived', 'we never got', 'faxed script'],
    autonomous_safe: true,
  },
  {
    id: 'SOP-11', title: 'Patient refund request',
    triggers: ['want a refund', 'refund please', 'money back', 'charged in error'],
    autonomous_safe: false,  // human-approve
  },
]

// Pull the actual SOP markdown at cold start so the classifier has the
// steps + escalation rules verbatim, not just a one-line summary.
function loadSopText() {
  try {
    const path = join(process.cwd(), 'docs', 'clinical-ops-sop.md')
    if (!existsSync(path)) return null
    return readFileSync(path, 'utf8')
  } catch { return null }
}

const DISCLOSURE_FOOTER = [
  '',
  '---',
  'This reply was drafted by Tere Health\'s automated clinical-ops assistant and reviewed by a human before sending.',
  'If any detail is wrong, please reply to this email and a team member will follow up personally.',
  '',
  'Ngā mihi,',
  'Tere Health support',
  'patient@terehealth.co.nz',
].join('\n')

// ─── Prompt builder ────────────────────────────────────────────────────────

export function buildOpsPrompt(ticket, contextSnapshot) {
  const sopFullText = loadSopText()

  const system = [
    'You are Tere Health\'s clinical-ops drafting assistant. You read an inbound',
    'support request and (a) classify it to one of the 11 Standard Operating',
    'Procedures or HUMAN-ONLY, and (b) draft a short, friendly, factually',
    'accurate reply the admin can send after a 10-second review.',
    '',
    'Hard rules:',
    '- You have ZERO ability to send email, flip rows, refund money, or take any',
    '  action in the system. Your only output is this structured JSON reply.',
    '- Pick EXACTLY ONE sop_match: one of SOP-01 through SOP-11, or HUMAN-ONLY.',
    '- confidence must be a number between 0 and 1. If multiple SOPs plausibly',
    '  fit, pick the most specific match and lower the confidence to reflect that.',
    '- The draft body must be plain text (no markdown code fences, no HTML).',
    '- Never fabricate or guess at specific identifiers: consult IDs, NHIs,',
    '  appointment times, prescription names. If the ticket does not provide',
    '  the fact, do not invent it; use neutral language like "we will check".',
    '- Never promise a specific response time, a clinical outcome, or a refund',
    '  amount. Say "a team member will confirm" and route to a human.',
    '- For HUMAN-ONLY tickets (identity verification needed, patient-safety P0,',
    '  refunds over $100, anything ambiguous): set draft_body to an empty string',
    '  and set a short reviewer_hint explaining why a human must handle it.',
    '- Match the tone the sender used. Formal in, formal out. Casual in, warm',
    '  but still professional out. Short in, short out (do not pad).',
    '- End every non-empty draft with EXACTLY this closing block:',
    '',
    DISCLOSURE_FOOTER,
    '',
    'Reply with ONLY valid JSON matching this exact shape, no prose, no',
    'code fences:',
    '{',
    '  "sop_match": "SOP-02 | SOP-04 | ... | HUMAN-ONLY",',
    '  "confidence": 0.00,',
    '  "draft_subject": "Re: <echo or compose a short subject>",',
    '  "draft_body": "...with the disclosure footer appended... or empty if HUMAN-ONLY",',
    '  "reviewer_hint": "one sentence explaining your classification choice"',
    '}',
  ].join('\n')

  const sopBlock = sopFullText
    ? `\n\n── Full SOP document (reference) ──\n\n${sopFullText}\n`
    : `\n\n── SOP catalog summary (fallback) ──\n${SOP_CATALOG.map(s => `- ${s.id}: ${s.title}`).join('\n')}\n`

  const user = [
    'Inbound support ticket:',
    '',
    `Category (system-assigned): ${ticket.category || '(none)'}`,
    `Sender name: ${ticket.patient_name || '(not provided)'}`,
    `Sender email: ${ticket.patient_email || '(not provided)'}`,
    `Sender phone: ${ticket.patient_phone || '(not provided)'}`,
    `Related consult id: ${ticket.consultation_id || '(none)'}`,
    '',
    'Message body:',
    '```',
    ticket.message || '(no message body)',
    '```',
    '',
    'Context the server already pulled (may be empty):',
    '```json',
    JSON.stringify(contextSnapshot || {}, null, 2),
    '```',
    sopBlock,
    '',
    'Produce the JSON reply now.',
  ].join('\n')

  return { system, user }
}

// ─── Reply parser ──────────────────────────────────────────────────────────

export function parseOpsReply(text) {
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

export { SOP_CATALOG, DISCLOSURE_FOOTER }
