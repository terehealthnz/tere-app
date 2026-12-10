// Tere Health — Clinical-ops agent cron (tier 1 draft mode).
//
// Runs every 60 seconds via Vercel cron. Each run:
//   1. Pulls new patient_support_requests rows with status='open' that do
//      NOT already have an ops_agent_drafts row.
//   2. For each, pulls shallow context (related consult status + recent audit
//      events for the patient's email) so the LLM has real facts to ground in.
//   3. Calls Claude Sonnet via Bedrock with buildOpsPrompt().
//   4. Writes an ops_agent_drafts row with status='pending'.
//   5. Records an ops_agent_runs row with totals.
//
// Hard guardrails (match the triage-agent shape):
//   - No table write except ops_agent_drafts, ops_agent_runs, audit_logs.
//   - No email, SMS, or SIP from this cron. Human approves + sends from the
//     admin UI, which hits a separate endpoint.
//   - PHI minimum: the LLM sees the ticket body + category + email (which it
//     needs to compose a reply), but no raw NHI, no chart content, no
//     prescription text beyond what the sender already wrote.
//   - Fail safe: on Bedrock error / timeout, logs error + returns 200. No
//     notification. No partial draft.
//   - Back-pressure: if the previous run took > 90s, skip this tick.
//
// Env vars:
//   CRON_SECRET                  — required
//   VITE_SUPABASE_URL            — required
//   SUPABASE_SERVICE_ROLE_KEY    — required
//   AWS_* for Bedrock
//   OPS_AGENT_LIVE               — tier 2 flag, NOT USED in tier 1 (shape for future)
//
// Not yet live. Add cron entry to vercel.json after reviewing this scaffold.

import { createClient } from '@supabase/supabase-js'

const MAX_TICKETS_PER_TICK = 10            // cap per cron run
const MAX_PREVIOUS_DURATION_MS = 90_000    // back-pressure
const BEDROCK_TIMEOUT_MS = 25_000
const MAX_TOKENS_OUT = 1200

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

export default async function handler(req, res) {
  const t0 = Date.now()
  const { verifyCronSecret } = await import('./_cron-auth.js')
  if (!verifyCronSecret(req)) return res.status(404).json({ error: 'Not found' })

  const supabase = admin()

  // Back-pressure check.
  try {
    const { data: prev } = await supabase
      .from('ops_agent_runs')
      .select('duration_ms')
      .order('ran_at', { ascending: false })
      .limit(1)
    if (prev?.[0]?.duration_ms > MAX_PREVIOUS_DURATION_MS) {
      return res.status(200).json({ ok: true, skipped: 'previous run slow', prev_duration_ms: prev[0].duration_ms })
    }
  } catch { /* best-effort */ }

  // 1. Fetch new tickets that need a draft.
  const { data: tickets, error: tErr } = await supabase
    .from('patient_support_requests')
    .select('id, created_at, category, message, patient_name, patient_email, patient_phone, consultation_id, source, status')
    .eq('status', 'open')
    .order('created_at', { ascending: true })
    .limit(MAX_TICKETS_PER_TICK * 3)  // over-fetch; filter against existing drafts below

  if (tErr) {
    await recordRun(supabase, { error: `ticket fetch failed: ${tErr.message}`, duration_ms: Date.now() - t0 })
    return res.status(200).json({ ok: true, error: 'ticket fetch failed' })
  }

  // Filter out any that already have a draft row.
  const toDraft = []
  for (const t of tickets || []) {
    const { count } = await supabase
      .from('ops_agent_drafts')
      .select('*', { count: 'exact', head: true })
      .eq('source_ticket_id', t.id)
      .eq('source_type', 'patient_support')
    if ((count || 0) === 0) toDraft.push(t)
    if (toDraft.length >= MAX_TICKETS_PER_TICK) break
  }

  if (toDraft.length === 0) {
    await recordRun(supabase, { tickets_scanned: 0, drafts_created: 0, duration_ms: Date.now() - t0 })
    return res.status(200).json({ ok: true, drafts_created: 0 })
  }

  // 2 + 3 + 4. For each, pull context, call LLM, insert draft.
  const classifiedAs = {}
  let draftsCreated = 0
  let aiError = null

  const { buildOpsPrompt, parseOpsReply } = await import('./_ops-prompt.js')
  const { aiCall, resolveModel } = await import('./_ai.js')

  for (const ticket of toDraft) {
    try {
      const context = await pullContext(supabase, ticket)
      const prompt = buildOpsPrompt(ticket, context)
      const text = await Promise.race([
        aiCall({ tier: 'sonnet', system: prompt.system, user: prompt.user, maxTokens: MAX_TOKENS_OUT }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Bedrock timeout')), BEDROCK_TIMEOUT_MS)),
      ])
      const parsed = parseOpsReply(text)

      if (!parsed || typeof parsed.sop_match !== 'string') {
        // Could not parse — log and move on.
        await supabase.from('ops_agent_drafts').insert({
          source_ticket_id: ticket.id,
          source_type: 'patient_support',
          sop_match: null,
          confidence: null,
          draft_subject: null,
          draft_body: '',
          context_snapshot: { ticket_body_hash: hash(ticket.message || ''), context },
          bedrock_model: resolveModel('sonnet'),
        })
        classifiedAs['UNPARSEABLE'] = (classifiedAs['UNPARSEABLE'] || 0) + 1
        continue
      }

      await supabase.from('ops_agent_drafts').insert({
        source_ticket_id: ticket.id,
        source_type: 'patient_support',
        sop_match: parsed.sop_match,
        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : null,
        draft_subject: parsed.draft_subject || null,
        draft_body: parsed.draft_body || '',
        context_snapshot: { context, reviewer_hint: parsed.reviewer_hint || null },
        bedrock_model: resolveModel('sonnet'),
      })

      classifiedAs[parsed.sop_match] = (classifiedAs[parsed.sop_match] || 0) + 1
      draftsCreated += 1

    } catch (e) {
      aiError = (aiError ? aiError + ' | ' : '') + `ticket ${ticket.id}: ${e.message}`
    }
  }

  await recordRun(supabase, {
    tickets_scanned: toDraft.length,
    drafts_created: draftsCreated,
    classified_as: classifiedAs,
    duration_ms: Date.now() - t0,
    error: aiError,
  })

  return res.status(200).json({ ok: true, tickets_scanned: toDraft.length, drafts_created: draftsCreated, classified_as: classifiedAs })
}

// ─── Helpers ───────────────────────────────────────────────────────────────

async function recordRun(supabase, row) {
  try {
    await supabase.from('ops_agent_runs').insert({ mode: 'draft', ...row })
  } catch (e) {
    console.error('[ops-agent] failed to write run row:', e.message)
  }
}

// Pull shallow context relevant to the ticket. Stays PHI-minimum: we expose
// consult status + timestamps + payment status, NOT clinical notes or vitals.
async function pullContext(supabase, ticket) {
  const context = {}
  if (ticket.consultation_id) {
    try {
      const { data: c } = await supabase
        .from('consultations')
        .select('id, status, payment_status, created_at, updated_at, in_waiting_room, provider_id')
        .eq('id', ticket.consultation_id)
        .maybeSingle()
      if (c) {
        context.consult = c
      }
    } catch { /* ignore */ }
  }
  if (ticket.patient_email) {
    try {
      const { data: recent } = await supabase
        .from('consultations')
        .select('id, status, payment_status, created_at')
        .eq('patient_email', ticket.patient_email)
        .order('created_at', { ascending: false })
        .limit(3)
      if (recent?.length) context.recent_consults = recent
    } catch { /* ignore */ }
  }
  return context
}

function hash(s) {
  // Non-crypto fingerprint just for dedup logging. Keeps PHI out of the log.
  let h = 0
  for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0 }
  return h
}
