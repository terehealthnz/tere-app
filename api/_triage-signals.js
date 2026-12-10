// Tere Health — Triage signal collector.
//
// Returns a flat JSON object of named metrics the triage agent can inspect
// to decide whether an anomaly is happening. All signals are read-only
// SQL queries. No table is written to from this module.
//
// Keep the signal set small and predictable: the LLM reasons over a fixed
// list, not an open-ended stream. Add new signals by extending the object
// below AND the hasAnomaly thresholds in _cron-triage-agent.js.
//
// PHI minimum: signals are counts, rates, timestamps, and status strings.
// No patient names, NHIs, emails, or free-text content from PHI tables.

export async function collectSignals(supabase) {
  const now = Date.now()

  const [
    oncallSweep,
    unpagedConsults,
    paymentDrafts,
    nhiAudit,
    vitalsEmpty,
    scribeEmpty,
    authFailed,
  ] = await Promise.all([
    oncallSweepHealth(supabase),
    unpagedAcuteConsults(supabase),
    paymentDraftStuck(supabase),
    nhiFiveHundredRate(supabase),
    vitalsEmptyRate(supabase),
    scribeEmptyRate(supabase),
    authFailedBurst(supabase),
  ])

  return {
    ts: new Date().toISOString(),
    oncall_sweep_last_run_age_s:     oncallSweep.last_run_age_s,
    oncall_sweep_last_run_status:    oncallSweep.last_run_status,
    oncall_unpaged_consult_count:    unpagedConsults.count,
    payment_draft_stuck_count:       paymentDrafts.count,
    nhi_5xx_rate_30m:                nhiAudit.rate_5xx,
    nhi_call_count_30m:              nhiAudit.total,
    vitals_empty_rate_1h:            vitalsEmpty.rate,
    vitals_completed_count_1h:       vitalsEmpty.total,
    scribe_empty_rate_1h:            scribeEmpty.rate,
    scribe_completed_count_1h:       scribeEmpty.total,
    auth_failed_burst_5m:            authFailed.count,
    collected_in_ms:                 Date.now() - now,
  }
}

// ─── Individual signal queries ─────────────────────────────────────────────

async function oncallSweepHealth(supabase) {
  // Try pg_cron.job directly; if not accessible, fall back to the audit_logs
  // trail of oncall_sweep runs that our own cron writes.
  try {
    const { data } = await supabase
      .from('audit_logs')
      .select('created_at, metadata')
      .eq('event_type', 'oncall_sweep_ran')
      .order('created_at', { ascending: false })
      .limit(1)
    if (data?.[0]) {
      const age = (Date.now() - new Date(data[0].created_at).getTime()) / 1000
      return {
        last_run_age_s: Math.round(age),
        last_run_status: data[0].metadata?.status || 'unknown',
      }
    }
  } catch { /* ignore */ }
  return { last_run_age_s: null, last_run_status: null }
}

async function unpagedAcuteConsults(supabase) {
  // Consults waiting > 5 min and no oncall_notified_at. Non-practice only.
  const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString()
  const { count } = await supabase
    .from('consultations')
    .select('*', { count: 'exact', head: true })
    .eq('is_practice', false)
    .eq('status', 'waiting')
    .lt('created_at', fiveMinAgo)
    .is('oncall_notified_at', null)
  return { count: count || 0 }
}

async function paymentDraftStuck(supabase) {
  // Consults with payment_status='draft' for > 10 minutes AND windcave_session_id set
  // (means the HPP was entered; FPRN race, task #524 pattern).
  const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString()
  const { count } = await supabase
    .from('consultations')
    .select('*', { count: 'exact', head: true })
    .eq('payment_status', 'draft')
    .not('windcave_session_id', 'is', null)
    .lt('updated_at', tenMinAgo)
  return { count: count || 0 }
}

async function nhiFiveHundredRate(supabase) {
  // NHI calls in the last 30 min and the proportion that failed with 5xx.
  const since = new Date(Date.now() - 30 * 60_000).toISOString()
  const { data } = await supabase
    .from('audit_logs')
    .select('metadata')
    .in('event_type', ['nhi_query', 'nhi_match', 'nhi_validate'])
    .gte('created_at', since)
  const rows = data || []
  if (rows.length === 0) return { rate_5xx: 0, total: 0 }
  const fiveHundreds = rows.filter(r => {
    const s = Number(r.metadata?.status)
    return s >= 500 && s < 600
  }).length
  return { rate_5xx: fiveHundreds / rows.length, total: rows.length }
}

async function vitalsEmptyRate(supabase) {
  // Consults completed in last hour where vitals IS NULL.
  const since = new Date(Date.now() - 60 * 60_000).toISOString()
  const { data, error } = await supabase
    .from('consultations')
    .select('id, vitals')
    .gte('updated_at', since)
    .eq('status', 'completed')
    .eq('is_practice', false)
  if (error) return { rate: 0, total: 0 }
  const rows = data || []
  if (rows.length === 0) return { rate: 0, total: 0 }
  const empty = rows.filter(r => !r.vitals || Object.keys(r.vitals).length === 0).length
  return { rate: empty / rows.length, total: rows.length }
}

async function scribeEmptyRate(supabase) {
  // Completed consults in last hour where transcript is < 100 chars.
  const since = new Date(Date.now() - 60 * 60_000).toISOString()
  const { data, error } = await supabase
    .from('consultations')
    .select('id, transcript_text')
    .gte('updated_at', since)
    .eq('status', 'completed')
    .eq('is_practice', false)
  if (error) return { rate: 0, total: 0 }
  const rows = data || []
  if (rows.length === 0) return { rate: 0, total: 0 }
  const empty = rows.filter(r => !r.transcript_text || r.transcript_text.length < 100).length
  return { rate: empty / rows.length, total: rows.length }
}

async function authFailedBurst(supabase) {
  // Failed provider logins in the last 5 min. Normal baseline is near zero.
  const since = new Date(Date.now() - 5 * 60_000).toISOString()
  const { count } = await supabase
    .from('audit_logs')
    .select('*', { count: 'exact', head: true })
    .eq('event_type', 'provider_login_failed')
    .gte('created_at', since)
  return { count: count || 0 }
}
