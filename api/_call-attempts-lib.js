// Insert one row into consult_call_attempts. Best-effort — callers should
// not block on failure. Returns the inserted row or null.
//
// See supabase/2026-12-03_consult_call_attempts.sql for the schema.
export async function recordCallAttempt(supabase, {
  consultationId,
  providerId = null,
  providerDisplayName = null,
  channel = 'unknown',
  outcome = 'attempted',
  outcomeAt = null,
  durationSec = null,
  reason = null,
}) {
  if (!consultationId) return null
  try {
    const row = {
      consultation_id: consultationId,
      provider_id: providerId,
      provider_display_name: providerDisplayName,
      channel,
      outcome,
      outcome_at: outcomeAt,
      duration_sec: durationSec,
      reason,
    }
    const { data, error } = await supabase
      .from('consult_call_attempts')
      .insert(row)
      .select('*')
      .maybeSingle()
    if (error) {
      console.error('[call-attempts] insert failed:', error.message)
      return null
    }
    return data
  } catch (e) {
    console.error('[call-attempts] insert threw:', e?.message)
    return null
  }
}
