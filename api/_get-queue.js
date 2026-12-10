import { guardProvider } from './_auth.js'
import { resolveDataMode } from './_provider-access-gate.js'
import { ensurePracticeSandbox } from './_practice-seed.js'
import { getConsultBucket } from './_consult-bucket.js'

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end()

  const auth = await guardProvider(req, res)
  if (!auth) return

  // Practice mode / onboarding gate. Gated providers force practice=true;
  // non-gated providers opt in via the x-practice-mode header. All
  // consultation queries below filter by is_practice=<mode> so a gated
  // provider only ever sees the sandbox queue, and a non-gated provider
  // in practice mode is fully insulated from real patient rows.
  const { practice, mode, unlockAt } = resolveDataMode(auth.provider, req)

  try {
    const { createClient } = await import('@supabase/supabase-js')
    const supabase = createClient(
      process.env.VITE_SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY
    )

    // Practice mode invariant: the sandbox always has patients waiting.
    // If a provider lands in practice mode with an empty queue, seed the
    // 3 fake patients (Aroha / David / Emily) on demand. Idempotent — no
    // duplicate seed on subsequent loads. Fail-open: if seeding fails,
    // don't block the queue read.
    if (practice) {
      try { await ensurePracticeSandbox(supabase, auth.provider) }
      catch (e) { console.error('[get-queue] ensurePracticeSandbox failed (non-fatal):', e?.message) }
    }

    const ACTIVE = ['waiting', 'vitals_requested', 'vitals_complete', 'ready', 'in_progress', 'reviewing']

    // Auto-expire stale reviewing locks (provider closed browser without going back)
    const staleThreshold = new Date(Date.now() - 5 * 60 * 1000).toISOString()
    await supabase.from('consultations')
      .update({ status: 'waiting', provider_display_name: null, provider_id: null })
      .eq('status', 'reviewing')
      .lt('updated_at', staleThreshold)

    // Run two queries: active consultations + paid-waitlisted (patient in WaitingRoom
    // but DB status not promoted due to RLS blocking the client-side update).
    //
    // cooldown_until is set by /api/ring-timeout when a provider bails on a
    // patient who never joined. The row STAYS in the queue during cooldown
    // so the provider can retry (they get 3 attempts total before no-show).
    // The client renders a "just released — retry when ready" chip on
    // cooldown rows so it's visually clear the patient hasn't joined yet.
    //
    // SouthLink / external-practice GP scoping (2026-12-09). A provider with
    // rural_practice_id set is scoped to that practice's queue only, and
    // never sees overflowed rows (overflow_taken_at IS NOT NULL means the
    // consult has left the practice queue and belongs to the Tere pool).
    // Tere-employed providers (rural_practice_id NULL) see non-practice
    // consults plus any practice consult whose overflow_eligible_at window
    // has expired AND has not been claimed by another Tere provider. This
    // additional layer sits on top of all existing filters (is_practice,
    // consult-bucket allowlist, etc).
    const requestingPracticeId = auth.provider?.rural_practice_id || null
    const nowIso = new Date().toISOString()

    function applyPracticeScope(q) {
      if (requestingPracticeId) {
        return q
          .eq('rural_practice_id', requestingPracticeId)
          .is('overflow_taken_at', null)
      }
      // Tere internal pool: no practice scope OR overflowed-and-unclaimed.
      return q
        .or(`rural_practice_id.is.null,and(overflow_eligible_at.lte.${nowIso},overflow_taken_at.is.null)`)
    }

    const [activeRes, paidWaitlistRes] = await Promise.all([
      applyPracticeScope(
        supabase.from('consultations').select('*')
          .in('status', ACTIVE)
          .eq('is_practice', practice)
      ).order('created_at', { ascending: true }),
      applyPracticeScope(
        supabase.from('consultations').select('*')
          .eq('status', 'waitlisted')
          .eq('is_practice', practice)
          .not('payment_intent_id', 'is', null)
      ).order('created_at', { ascending: true }),
    ])

    if (activeRes.error) throw activeRes.error

    const seen = new Set()
    let consultations = [...(activeRes.data || []), ...(paidWaitlistRes.data || [])]
      .filter(c => {
        if (seen.has(c.id)) return false
        seen.add(c.id)
        return true
      })
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))

    // Consult-bucket routing. Providers with a non-empty allowed_consult_buckets
    // allowlist only see consults whose derived bucket is in the list. NULL or
    // empty = see everything (default). See api/_consult-bucket.js and
    // supabase/2026-12-01_provider_consult_bucket_routing.sql.
    //
    // Enforced server-side so the row never leaves Supabase to a provider who
    // isn't rostered for it — a UK locum rostered 'aged_care_overnight' only
    // can't accidentally claim a $65 public retail consult that rolled over
    // from the day queue.
    const buckets = auth.provider?.allowed_consult_buckets
    if (Array.isArray(buckets) && buckets.length > 0) {
      const allowed = new Set(buckets)

      // Resolve employer org_type for any consult referencing an employer so
      // the bucket derivation (aged_care overnight/day vs employer) is correct.
      const employerIds = [...new Set(consultations.map(c => c.employer_id).filter(Boolean))]
      const employerOrgTypeById = new Map()
      if (employerIds.length) {
        const { data: emps } = await supabase.from('employers')
          .select('id, org_type')
          .in('id', employerIds)
        for (const e of (emps || [])) employerOrgTypeById.set(e.id, e.org_type || null)
      }

      consultations = consultations.filter(c => allowed.has(getConsultBucket(c, employerOrgTypeById)))
    }

    // Return the effective data mode so the UI can render banner + toggle
    // state without a second round-trip. Gated providers can't turn it
    // off; live providers see the toggle sync back to whatever the
    // server actually applied.
    // Scoped Plan B: server broadcasts its own build SHA on the queue
    // response. Client compares against __BUILD_ID__ embedded at build
    // time; on mismatch, auto-reload the queue page (safe context — no
    // in-call/in-notes state to lose). See src/pages/clinician/ProviderApp.jsx
    // `load()` handler and src/lib/forceRefreshApp.js.
    const sha = process.env.VERCEL_GIT_COMMIT_SHA || 'dev'
    res.setHeader('x-min-client-version', sha)
    res.status(200).json({ consultations, dataMode: { mode, practice, unlockAt } })
  } catch (e) {
    console.error('[get-queue]', e)
    res.status(500).json({ error: 'Server error' })
  }
}
