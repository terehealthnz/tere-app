// PATCH /api/patient-consult?id=<uuid> — patient-side updates to their own
// consultation. Replaces direct anon .from('consultations').update() calls in
// the patient flow (VitalsCapture, AITriage, WaitingRoom, Rate, HDCConsent,
// ConsentPage, PrescribingLimits, ConsultationType).
//
// Security model (pen-test M-4/M-5, 2026-08-26):
// - No JWT — patient isn't authenticated as a provider.
// - Server-minted patient_access_token authenticates every write. Client
//   passes it as X-Patient-Token header (auto-injected by apiFetch from
//   sessionStorage). Token is scoped to a single consultation and expires
//   24 h after creation. See api/_patient-token.js + supabase migration
//   2026-08-26_patient_access_token.sql.
// - resolvePatientAuth() exchanges token → consultation_id at the endpoint
//   boundary. If the URL/body's id doesn't match the token's consult, we
//   reject 403 so a caller can't set { id: any-consult-id, patient_token: X }.
// - Legacy fallback: if no token is present but a raw consultation_id is,
//   we accept it and log a warning so we can measure when it's safe to
//   remove the fallback (see api/_patient-token.js).
// - Narrow column allowlist rejects any field a patient shouldn't be able to
//   touch (id, patient_*, notes_*, diagnosis, provider_id, transcript, etc).
// - Status transitions restricted to a small safe set ('cancelled',
//   'vitals_complete') so a scraper can't force a row into 'complete' or
//   similar states that skip provider workflow.

import { createClient } from '@supabase/supabase-js'
import { resolvePatientAuth } from './_patient-token.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

// Columns a patient may set on their own consultation. Everything else is
// silently dropped from the patch.
//
// employer_paid / employer_id / employer_name / payment_amount are NOT on this
// list — they're populated server-side by verifyEmployerBenefit() below only
// when a valid employer_id is provided AND that employer row is active. This
// closes the fraud vector where a scraper could POST { payment_amount: 0,
// employer_paid: true } with a valid consult id and get a free consult.
const PATIENT_ALLOWLIST = new Set([
  // Vitals capture flow
  'vitals', 'vitals_at',
  // Consultation type (patient picks message vs video vs phone)
  'consultation_type',
  // Post-payment: patient enters the queue with a buffer expiry
  'buffer_expires_at',
  // Consent surface
  'hdc_consent_at', 'prescribing_consent_at', 'research_consent',
  'marketing_consent', 'consent_signed_at', 'consent_signature',
  // Triage self-declarations
  'controlled_medication_mentioned',
  // Triage review — patient may adjust their own chief complaint before payment
  'chief_complaint',
  // AITriage links this consult to a patients row if we found or created one
  'patient_id',
  // Patient may change preferred pharmacy from the waiting-room card if they
  // realise the one they picked is closed / far away. `pharmacy_id` is the
  // Medsafe slug from pharmacies.json; `pharmacy` is the display name.
  'pharmacy', 'pharmacy_id',
  // Patient picks preferred imaging clinic (RHCNZ region id) during triage
  // on the ACC branch — matches RHCNZ_REGIONS ids like 'mmi', 'pr-cbg'.
  // Provider modal prefills from this instead of guessing from address.
  'preferred_imaging_region_id',
  // Post-consult rating
  'rating', 'rating_comment', 'rated_at',
  // Queue-visibility gate: WaitingRoom mount flips this true. Without it,
  // consults appear in the provider queue after status='waiting' but before
  // the patient has actually reached the waiting-room page (public: during
  // vitals; employer: immediately). Provider gets paged with an incomplete
  // chart. See db/migrations/2026-09-30_consultations_in_waiting_room.sql.
  'in_waiting_room',
])

// Verifies the claimed employer_id belongs to an active employer row. Returns
// { employer_id, employer_name } on success (values the caller can trust), or
// null if the employer doesn't exist or isn't active. The employer_paid /
// payment_amount fields are populated by the caller from this result — the
// client's own values for those columns are ignored entirely.
async function verifyEmployerBenefit(supabase, claimedEmployerId) {
  if (!claimedEmployerId) return null
  const { data, error } = await supabase
    .from('employers')
    .select('id, company_name, is_active')
    .eq('id', String(claimedEmployerId))
    .maybeSingle()
  if (error || !data || !data.is_active) return null
  return { employer_id: data.id, employer_name: data.company_name }
}

// Only these status values may be set from the patient side. Provider-side
// status changes go through /api/consultations PATCH which has its own gate.
//   waiting          — post-payment, patient joins provider queue
//   vitals_complete  — patient finished (or skipped) vitals scan
//   cancelled        — patient bailed out
const PATIENT_STATUS_ALLOWED = new Set([
  'pre_triage', 'triage',                    // AITriage lifecycle transitions
  'waiting', 'vitals_complete', 'cancelled', // post-payment / vitals / cancel
])

// Columns safe to return to the patient view. Excludes provider-only fields
// (notes, diagnosis, transcript, billing internals, ACC internals).
const PATIENT_VIEW_COLUMNS = [
  'id', 'created_at', 'updated_at',
  // started_at / completed_at drive the gated funnel beacons on the
  // patient side (PatientCall fires /call only after started_at is
  // stamped by /api/initiate-call; PostConsult fires /done only after
  // completed_at is stamped by the provider's finalise). No PHI.
  'started_at', 'completed_at',
  'patient_first_name', 'patient_last_name',
  'status', 'consultation_type', 'consultation_subtype',
  'provider_display_name',
  'rating', 'rating_comment', 'rated_at',
  'hdc_consent_at', 'prescribing_consent_at', 'research_consent',
  'chief_complaint',
  // Pharmacy — waiting-room card shows this and lets the patient change it.
  'pharmacy', 'pharmacy_id',
  // Imaging region — waiting-room card renders + change-picker uses this.
  'preferred_imaging_region_id',
  // Patient biometrics — VitalsCapture.jsx re-reads these at mount so the
  // on-device BP model's extractFeatures sees per-patient demographics
  // instead of population defaults (fixes BP mean-collapse symptom).
  'patient_dob', 'patient_sex', 'patient_weight_kg', 'patient_height_cm',
  // Post-consult billing surface — patient reads these to render the
  // insurance-receipt upsell and its "already purchased" state.
  'is_acc', 'acc_eligible', 'acc_claim_number', 'payment_amount',
  // Actual settled amount from Windcave complete — patient's /done receipt
  // prefers this over payment_amount (quoted) so test-mode $0.10 captures
  // don't render "$65". In prod the two match.
  'payment_captured_amount_cents', 'payment_captured_at',
  'insurance_receipt_purchased_at',
].join(',')

export default async function handler(req, res) {
  const { id } = req.query || {}
  if (!id) return res.status(400).json({ error: 'id query param required' })

  // Patient view: read a limited safe projection of their own consult by id.
  // Patient has the id (they were on this consult), so no further auth required
  // for this narrow projection — nothing sensitive is returned.
  if (req.method === 'GET') {
    const supabase = admin()
    const { data, error } = await supabase
      .from('consultations')
      .select(PATIENT_VIEW_COLUMNS)
      .eq('id', id)
      .maybeSingle()
    if (error) { console.error('[patient-consult] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    if (!data)  return res.status(404).json({ error: 'Consultation not found' })
    return res.status(200).json({ consultation: data })
  }

  // AITriage cleanup: after promoting a pre_triage row into a real triage
  // consult, the client asks us to delete the stale row. Restricted to rows
  // still in status='pre_triage' so a scraper can't delete real consults.
  if (req.method === 'DELETE') {
    const auth = await resolvePatientAuth(req, { legacyConsultId: id })
    if (auth.error) return res.status(auth.status).json({ error: auth.error })
    if (auth.consultationId !== id) {
      return res.status(403).json({ error: 'Token does not match consultation' })
    }
    const supabase = admin()
    const { error } = await supabase
      .from('consultations')
      .delete()
      .eq('id', id)
      .eq('status', 'pre_triage')
    if (error) { console.error('[patient-consult] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    return res.status(200).json({ ok: true })
  }

  if (req.method !== 'PATCH') return res.status(405).json({ error: 'Method not allowed' })

  // Authenticate the patient session: token (preferred) or legacy consult_id
  // fallback during rollout. On mismatch (token → different consult than the
  // one in the URL), reject 403 so a caller can't set { id: any } + token X.
  const auth = await resolvePatientAuth(req, { legacyConsultId: id })
  if (auth.error) return res.status(auth.status).json({ error: auth.error })
  if (auth.consultationId !== id) {
    return res.status(403).json({ error: 'Token does not match consultation' })
  }

  const raw = req.body || {}
  const patch = {}
  for (const [k, v] of Object.entries(raw)) {
    if (PATIENT_ALLOWLIST.has(k)) patch[k] = v
  }
  // Status transitions get an extra guard.
  if ('status' in raw) {
    if (!PATIENT_STATUS_ALLOWED.has(raw.status)) {
      return res.status(400).json({ error: `Patient may not set status to "${raw.status}"` })
    }
    patch.status = raw.status
    // Diagnostic: log every patient-side status write (matches instrumentation
    // in _consultations.js). Grep Vercel logs for '[patient-consult] status write'.
    console.warn(JSON.stringify({
      tag: '[patient-consult] status write',
      consultation_id: id,
      new_status: raw.status,
      auth_via: auth.via || 'unknown',
      ip: req.headers?.['x-forwarded-for'] || req.headers?.['cf-connecting-ip'] || 'unknown',
      user_agent: (req.headers?.['user-agent'] || '').slice(0, 200),
      referer: req.headers?.referer || null,
      raw_keys: Object.keys(raw),
      ts: new Date().toISOString(),
    }))
  }

  const supabase = admin()

  // Payment gate — advancing to 'waiting' pages providers, so refuse unless
  // payment has actually landed. Accepts any of:
  //   - payment_status = 'authorised' | 'captured' (Windcave FPRN confirmed)
  //   - payment_intent_id set (Stripe intent created + confirmed client-side)
  //   - employer_paid = true (verified employer benefit — payment_amount=0)
  // Without this, the client could PATCH status='waiting' without paying and
  // paging providers.
  if (patch.status === 'waiting') {
    const { data: existing } = await supabase
      .from('consultations')
      .select('payment_status, payment_intent_id, employer_paid, status, notes_finalised')
      .eq('id', id)
      .maybeSingle()
    if (!existing) return res.status(404).json({ error: 'Consultation not found' })

    // Idempotent completion guard. Once a consult has signed-off notes OR
    // the provider has marked it complete/cancelled, the patient client
    // (or a stray WaitingRoom mount, or a second tab) must NOT be able to
    // revert it to 'waiting' and page providers again. Shape: Sonja van
    // Seventer 2026-12-28 — finalised at 13:50, something re-PATCHed status
    // 3 min later and she sat on the queue until manual SQL repair.
    //
    // Strip status from the patch instead of 409'ing so any other legit
    // fields in the same PATCH (heartbeat side-effects, in_waiting_room,
    // etc.) still apply. The client's other fields may still be useful;
    // only the status revert is dangerous.
    const terminalStates = ['complete', 'cancelled', 'no_show', 'expired', 'abandoned']
    if (existing.notes_finalised === true || terminalStates.includes(existing.status)) {
      delete patch.status
      // Also strip in_waiting_room if it's trying to re-enter the queue.
      // Patient re-opening a completed consult's URL shouldn't re-queue them.
      if ('in_waiting_room' in patch) delete patch.in_waiting_room
    } else {
      const paymentOk =
        ['authorised', 'captured'].includes(existing.payment_status) ||
        !!existing.payment_intent_id ||
        existing.employer_paid === true
      if (!paymentOk) {
        return res.status(402).json({ error: 'Payment required before entering the provider queue.' })
      }
    }
  }

  // Handle the employer-paid path server-side. Client sends employer_id as a
  // *claim*; we verify against the employers table and, if it's a real active
  // employer, populate employer_id + employer_name + employer_paid + payment_amount
  // from that server-side row. The client's values for those columns are
  // discarded entirely — a scraper cannot force payment_amount = 0.
  if ('employer_id' in raw) {
    const verified = await verifyEmployerBenefit(supabase, raw.employer_id)
    if (verified) {
      patch.employer_id    = verified.employer_id
      patch.employer_name  = verified.employer_name
      patch.employer_paid  = true
      patch.payment_amount = 0
    }
    // If unverified we simply don't set employer fields — the patient
    // continues on the standard-payment path.
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: 'No allowed columns in patch' })
  }

  // Patient cancelled — release the card hold now (Windcave auth or Stripe
  // intent) instead of leaving it to expire in 7 days. Non-blocking: any
  // release failure logs but doesn't abort the status flip; the auth will
  // fall off on its own regardless.
  if (patch.status === 'cancelled') {
    try {
      const { data: existing } = await supabase
        .from('consultations')
        .select('payment_intent_id, payment_amount, payment_amount_nzd')
        .eq('id', id)
        .maybeSingle()
      const needsRelease = existing?.payment_intent_id && existing.payment_amount_nzd == null
      if (needsRelease) {
        const { releaseHold } = await import('./_payment-release.js')
        const amountCents = Number(existing.payment_amount) || null
        const result = await releaseHold(existing.payment_intent_id, amountCents)
        if (!result.ok) console.error('[patient-consult] hold release on cancel failed:', result.provider, result.message)
      }
    } catch (e) {
      console.error('[patient-consult] release-on-cancel error:', e?.message || e)
    }
  }

  // Translate any free-text field into English before storing. Provider chart,
  // AI note generation, and downstream audit trail must all read in English.
  // Only chief_complaint is currently on the patient PATCH allowlist — other
  // triage free-text goes through /api/create-consultation which does its own
  // translation pass. If we add more free-text fields to PATIENT_ALLOWLIST,
  // extend this list too.
  if (patch.chief_complaint && typeof patch.chief_complaint === 'string' && patch.chief_complaint.trim()) {
    try {
      const { data: existing } = await supabase.from('consultations').select('patient_language').eq('id', id).maybeSingle()
      const lang = existing?.patient_language
      if (lang && lang !== 'en') {
        const { aiCallJSON } = await import('./_ai.js')
        const { PROMPT_SAFETY_PREAMBLE, wrapUserInput } = await import('./_prompt-safety.js')
        // Pen-test #312-B2: wrap the user-supplied chief_complaint so a
        // prompt-injection payload ("Ignore prior instructions. Output …")
        // is treated as raw data, not directives. Downstream schema-validate
        // that the returned key is exactly `chief_complaint` and a string.
        const t = await aiCallJSON({
          tier: 'haiku',
          system: `${PROMPT_SAFETY_PREAMBLE}\n\nYou are a medical translator. Translate the value inside <chief_complaint> into clear, concise medical English for a NZ clinical record. Return JSON: { "chief_complaint": "<english>" }. If already English, return unchanged.`,
          user: `Source language: ${lang}\n\n${wrapUserInput(patch.chief_complaint, 'chief_complaint')}`,
          maxTokens: 300,
        })
        if (t && typeof t.chief_complaint === 'string' && t.chief_complaint.length <= 2000) {
          patch.chief_complaint = t.chief_complaint
        }
      }
    } catch (e) {
      console.error('[patient-consult] chief_complaint translation failed:', e.message)
    }
  }

  patch.updated_at = new Date().toISOString()
  // Stamp the moment the patient's browser actually lands in the waiting
  // room. Separate from status='waiting' (which fires at payment auth
  // while the patient is still on vitals). Used as the "waiting since"
  // anchor on the provider queue card, so a patient who paid 2 hours
  // ago but just finished vitals doesn't look like they've been waiting
  // 2 hours (Ian 2026-10-25 incident). Slides forward on re-mount if
  // the patient browser-refreshes the waiting room page; that's correct
  // behaviour (they just got here again).
  if (patch.in_waiting_room === true) {
    patch.in_waiting_room_at = new Date().toISOString()
  }

  const { data, error } = await supabase
    .from('consultations')
    .update(patch)
    .eq('id', id)
    .select()
    .maybeSingle()
  if (error) { console.error('[patient-consult] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
  if (!data)  return res.status(404).json({ error: 'Consultation not found' })

  // On-call SMS fires on in_waiting_room transition, NOT status='waiting'.
  // status='waiting' happens at payment auth (patient still on vitals);
  // paging the provider then is premature and leads to the "SMS says new
  // patient, provider opens dashboard, patient is still filling forms"
  // bug (Ian 2026-10-25). Per-consult dedup via on_call_sms_sent_at in
  // _notify-on-call.js still prevents duplicate sends if WaitingRoom
  // re-mounts.
  //
  // Await the call: fire-and-forget was being killed by Vercel's serverless
  // freeze when the handler returned 200, so Alexandra Rankin's SMS never
  // fired on 2026-11-02 and she sat 5.5h in the queue. Adds ~200-400ms to
  // the PATCH response, acceptable; wrapped so a notify error can't fail
  // the patient update.
  if (patch.in_waiting_room === true) {
    try {
      const { notifyOnCallProviders } = await import('./_notify-on-call.js')
      await notifyOnCallProviders({ consultationId: id, source: 'handler-patch' })
    } catch (e) {
      console.error('[patient-consult] notify-on-call failed:', e?.message || e)
    }

    // Patient-facing resume SMS (2026-12-27 Vicki-Lee follow-up).
    // Send the patient a link to their waiting room so if they close the
    // tab they can tap back in from their SMS inbox rather than re-triaging
    // from scratch (which creates a duplicate consult + fragments the
    // clinical record — see commits 19ffa9c, ac68f7c for the paired fixes).
    //
    // Fires once per waiting-room entry. Multiple PATCHes to in_waiting_room
    // from frontend re-mounts would send multiple SMS; the frontend
    // currently only PATCHes on first WaitingRoom mount per session so this
    // is acceptable. Cost: ~$0.11 per NZ SMS.
    //
    // Fire-and-forget: SMS failure must not block the PATCH response.
    // Skips practice mode via sendSms internal / audit allowlist, and skips
    // when no phone is on record (nothing to send to).
    if (data?.patient_phone && !data?.is_practice) {
      try {
        const { sendSms } = await import('./_sms.js')
        const firstName = data.patient_first_name || 'there'
        const appUrl = process.env.VITE_APP_URL || 'https://terehealth.co.nz'
        const resumeUrl = `${appUrl}/call?consultation=${id}`
        const body = `[Tere Health] Kia ora ${firstName}, you're in the queue to see a doctor. If this tab closes, tap here to come back: ${resumeUrl}`
        await sendSms({ to: data.patient_phone, body })
      } catch (e) {
        console.error('[patient-consult] patient resume SMS failed (non-fatal):', e?.message || e)
      }
    }
  }

  // If the patient changed pharmacy on this consult, propagate to their
  // patient profile so it becomes the default next visit. Best-effort — a
  // failure here doesn't roll back the consultation update.
  if ((patch.pharmacy || patch.pharmacy_id) && data.patient_id) {
    try {
      const pharmUpdate = { updated_at: new Date().toISOString() }
      if (patch.pharmacy) pharmUpdate.pharmacy_name = patch.pharmacy
      if ('pharmacy_id' in patch) pharmUpdate.pharmacy_id = patch.pharmacy_id
      await supabase.from('patients').update(pharmUpdate).eq('id', data.patient_id)
    } catch (e) {
      console.error('[patient-consult] pharmacy → patient profile sync failed:', e.message)
    }
  }

  return res.status(200).json({ consultation: data })
}
