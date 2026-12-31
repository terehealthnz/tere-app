// GET/PATCH /api/consultations — server-mediated gateway for provider-side
// consultation reads and writes. Runs with service_role, requires an
// authenticated provider (Supabase JWT via Authorization header).
//
// GET   /api/consultations?id=<uuid>            → single consultation row
// GET   /api/consultations?filter=active        → active queue rows
// GET   /api/consultations?filter=queue         → same as active, alias
// GET   /api/consultations?patientId=<uuid>     → recent consults for a patient
// PATCH /api/consultations?id=<uuid>            → arbitrary column update, with
//                                                 an allowlist to prevent
//                                                 tampering with billing /
//                                                 payment / auth columns
//
// Patient-facing consultation views (via consultation_tokens) go through a
// separate token-verified endpoint — this one is provider-only.

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'
import { resolveDataMode } from './_provider-access-gate.js'
import { getClientIp } from './_client-ip.js'
import { sendEmail } from './_email-client.js'
import { sendSms } from './_sms.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

// Columns the client is allowed to update via this endpoint. Anything not on
// the list is silently dropped from the patch to prevent providers (or a
// compromised client) from mutating auth / billing / audit columns directly.
// Columns the client is allowed to PATCH via this endpoint. Anything not on
// this list is silently dropped from the patch. The list captures every
// column legitimately written by provider-side flows (Dashboard, ConsultView,
// NotesCompletion, ProviderNotes, ProviderConsult, ClinicalActionModals,
// Admin, AdminApp). Deliberately excluded: id, created_at, patient_id,
// patient_name/email/phone (identity), payment_intent_id / payment_status
// (billing), acc_claim_number (external identity), consultation_token.
const UPDATE_ALLOWLIST = new Set([
  // Notes & clinical documentation
  'notes_draft', 'notes_final', 'notes_flagged', 'note_generated_at',
  'notes_finalised', 'notes_finalised_at', 'notes_finalised_by', 'note_finalised_by',
  'notes_completed_seconds', 'clinical_notes',
  'transcript', 'summary', 'chief_complaint',
  'diagnosis', 'diagnosis_code', 'icd10_code', 'acc_read_code',
  // ACC extraction fields — provider chart writes these after AI note gen so
  // the Convert-to-ACC modal prefills mechanism + body part + ICD-10 code
  // instead of the provider retyping. All also written by _convert-to-acc.js.
  // acc_injury_date added 2026-12-28 — ProviderNotes inline ACC section now
  // persists the date field alongside mechanism/body-part, replacing the
  // convert-modal-only write path that preceded the UX simplification.
  'acc_injury_details', 'acc_body_part', 'acc_icd10_code', 'acc_icd10_description',
  'acc_injury_date',
  'mdm_summary', 'plan_summary',
  // Async consult response
  'async_response', 'async_responded_at',
  // Workflow status
  'status', 'work_capacity', 'outcome',
  'provider_id', 'provider_display_name',
  'started_at', 'completed_at', 'consultation_duration_seconds',
  // Vitals + measurements
  'vitals', 'measured_temperature', 'vitals_requested_at',
  // Consultation type (provider may correct e.g. video→phone)
  'consultation_type',
  // Consultation output
  'prescription_issued', 'referral_issued', 'gp_letter_sent_at',
  'return_to_work_date',
  // Room + logistics
  'daily_room_url', 'daily_room_name',
  // Approval / admin
  'acc_approval_status', 'acc_draft', 'acc_reviewed_at', 'acc_reviewer_id',
  'is_acc', 'acc_eligible', 'billing_code', 'payment_amount',
  // ACC decision stamps — set by the inline Yes/No toggle on ProviderNotes
  // (commit 1ee873d follow-up). The server-side ACC gate (line ~959)
  // requires one of these to be truthy before it lets a flagged ACC consult
  // close; without them in the allowlist the toggle PATCH drops the stamp
  // silently and the finalise then 409s with ACC_UNDECIDED (Philip Hardaker
  // 2026-12-28 incident).
  'acc_provider_confirmed_at', 'acc_provider_declined_at',
  'recall_completed', 'controlled_medication_mentioned',
  // Pharmacy
  'pharmacy', 'pharmacy_id',
  // Imaging region (RHCNZ). Patient sets in triage, provider can override
  // mid-consult from the XrayModal referral dropdown so the chart tracks
  // the current choice for future consults.
  'preferred_imaging_region_id',
  // Language / accessibility
  'patient_language', 'preferred_language',
  // Two-attempt no-show flow (see supabase-no-show-migration.sql)
  'ring_started_at', 'patient_joined_at', 'cooldown_until',
  'join_attempts', 'join_attempt_history', 'no_show_at',
  // ACC regulatory extensions (migration 2026-09-03_acc_regulatory_extensions.sql)
  'rehab_plan', 'discharge_summary', 'rtw_status',
  // HDC Right 8 (migration 2026-09-03_hdc_privacy_extras.sql)
  'support_person_present', 'support_person_name',
  // HDC Rights 5(4), 7(2) (migration 2026-09-03_hdc_rights_extensions.sql).
  // interpreter_requested column pre-exists (big-migration.sql).
  'interpreter_requested', 'interpreter_language',
  // Interpreter source recording (task #436, migration 2026-09-03_interpreter_source.sql)
  'interpreter_source', 'interpreter_source_notes',
  'interpreter_source_recorded_at', 'interpreter_source_recorded_by',
  'capacity_confirmed_at', 'capacity_confirmed_by_self',
  // Auto fee-tier from Stripe billing (migration 2026-09-08_patient_billing_country.sql).
  'patient_billing_country',
  // Safety-netting gated field (task #417, migration 2026-09-03_safety_netting.sql)
  'safety_netting_text', 'safety_netting_template_id', 'safety_netting_at',
  // Continuity / GP-handover gated field (task #421, migration 2026-09-03_continuity_handover.sql)
  // GP email added 2026-09-08 (migration 2026-09-08_continuity_gp_email.sql) so
  // finalise can auto-fire /api/send-to-gp on 'gp_letter_sent'.
  'continuity_disposition', 'continuity_gp_name', 'continuity_gp_practice',
  'continuity_gp_hpi', 'continuity_gp_email', 'continuity_notes',
  'continuity_captured_at', 'continuity_patient_told',
  // Patient identity verification (task #426, migration 2026-09-03_patient_identity_verification.sql)
  'id_verification_status', 'id_verification_method', 'id_verification_document_id',
  'id_verification_document_type', 'id_verification_provider_id',
  'id_verification_provider_name', 'id_verification_at', 'id_verification_notes',
  // Child safeguarding pathway (task #434, migration 2026-09-03_child_safeguarding.sql)
  'consenting_adult_name', 'consenting_adult_relationship', 'consenting_adult_phone',
  'guardianship_verified_at', 'guardianship_verified_by',
  'safeguarding_concern_flagged', 'safeguarding_concern_at', 'safeguarding_concern_notes',
  'safeguarding_concern_flagged_by', 'safeguarding_concern_type',
  // Denormalised patient demographics on the consultation snapshot. The
  // master truth lives in `patients` and is updated via /api/patients from
  // the same handler (ClinicianPatient Edit modal); mirroring here keeps
  // the chart view consistent without a full refetch. Edit modal was
  // throwing "No allowed columns in patch" without these.
  'patient_first_name', 'patient_last_name', 'patient_dob', 'patient_nhi',
  'patient_phone', 'patient_email', 'patient_address',
])

// Fields to dual-write encrypted alongside their plaintext columns (task #381).
// Value must be serialisable to a text form for pgp_sym_encrypt.
const ENCRYPT_FIELDS = {
  rehab_plan:        { enc: 'rehab_plan_enc',        serialise: (v) => v == null ? null : JSON.stringify(v) },
  discharge_summary: { enc: 'discharge_summary_enc', serialise: (v) => v == null ? null : JSON.stringify(v) },
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return

  // Practice-mode / onboarding-gate scope for all consultation reads/writes.
  const { practice } = resolveDataMode(auth.provider, req)

  // Billing-only role — user has is_billing_admin but no clinical role
  // (not admin, supervisor, or provider). Their view of consultations
  // must have clinical notes / narrative fields redacted so they see
  // billing metadata only (task 119 established billing_admin sub-role;
  // the redaction path wasn't wired then — pen test 2026-08-23 caught it).
  const isBillingOnly = auth.provider.is_billing_admin && !auth.provider.is_admin
    && !auth.provider.is_supervisor && !auth.provider.is_provider
  const CLINICAL_FIELDS_TO_REDACT = [
    'notes_draft', 'notes_final', 'clinical_notes', 'chief_complaint',
    'transcript', 'summary', 'mdm_summary', 'plan_summary',
    'diagnosis', 'diagnosis_code', 'icd10_code',
    'async_response',
  ]
  function redactClinical(row) {
    if (!row || !isBillingOnly) return row
    const clean = { ...row }
    for (const k of CLINICAL_FIELDS_TO_REDACT) {
      if (k in clean) clean[k] = null
    }
    clean.__redacted_for = 'billing_admin'
    return clean
  }
  function redactList(rows) {
    if (!isBillingOnly || !Array.isArray(rows)) return rows
    return rows.map(redactClinical)
  }

  const supabase = admin()

  if (req.method === 'GET') {
    const { id, filter, patientId } = req.query || {}

    if (id) {
      const { data, error } = await supabase.from('consultations').select('*').eq('id', id).eq('is_practice', practice).maybeSingle()
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      if (!data) return res.status(404).json({ error: 'Consultation not found' })

      // Break-glass gate on off-queue chart access (task #414, tightened
      // 2026-10-03 after Patrick flagged being able to revisit his supervisor
      // Dr Rachel Thomas's chart with no justification because he'd been the
      // attending provider on a prior consult). A consult counts as "active
      // queue" ONLY if status is a live-workflow state (waiting through
      // in_progress). Any post-call state (complete, completed, no_show,
      // cancelled, archived, closed) requires a break-glass justification
      // via /api/consult-break-glass in the last 60 minutes — including the
      // original attending provider revisiting their own completed charts.
      // Rationale: the ClinicianPatient view surfaces the full longitudinal
      // record (every past consult, structured history, meds, Reports) via
      // the patient_id join, not just the one consult the provider ran.
      // Letting the assigned provider skip break-glass forever means one
      // legitimate consult grants perpetual snoop rights. Admins and
      // supervisors are still gated — the whole point is to force a
      // documented reason for every off-queue view.
      const ACTIVE_STATES = new Set(['waiting', 'vitals_requested', 'vitals_complete', 'ready', 'reviewing', 'in_progress'])
      const callerId = auth.provider?.id || null
      const isActiveState = ACTIVE_STATES.has(data.status)
      // Narrow carve-out (Patrick 2026-10-03): if the call just ended and
      // the attending provider still owes notes on this consult, let them
      // open the chart to finish the signoff without break-glass. This is
      // the "active workflow notes" case — the provider's own current
      // chart, not a historical one. Guard tightly: must be status=complete
      // AND notes_finalised=false AND the caller IS the attending provider.
      // Any other post-call state (notes signed, no-show, cancelled) OR an
      // admin / different provider still requires break-glass.
      const isCallerPendingNotes = data.status === 'complete'
        && data.notes_finalised === false
        && data.provider_id
        && callerId
        && data.provider_id === callerId
      if (!isActiveState && !isCallerPendingNotes) {
        // Check for a recent break-glass grant.
        const sixtyMinAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
        const { data: recent } = await supabase.from('audit_logs')
          .select('id')
          .eq('provider_id', callerId)
          .eq('event_type', 'consult_break_glass_access')
          .eq('resource_id', data.id)
          .gte('created_at', sixtyMinAgo)
          .limit(1)
        if (!recent || recent.length === 0) {
          return res.status(428).json({
            error: 'Off-queue chart access requires a break-glass justification.',
            requires_break_glass: true,
            consultation_id: data.id,
            patient_name: [data.patient_first_name, data.patient_last_name].filter(Boolean).join(' ') || null,
            consultation_status: data.status,
            consultation_created: data.created_at,
          })
        }
      }

      // ARC enrichment: if this consult belongs to an aged_care facility,
      // attach employer_org_type + employer_company_name + resident row so
      // the ClinicianPatient ACP banner (red/amber/green ACP status at top
      // of chart) can render without a second round-trip. Non-ARC consults
      // pay the cost of one `employers` SELECT and no roster SELECT — the
      // employers fetch is keyed on employer_id which is indexed and only
      // runs when employer_id is non-null.
      //
      // Resident match: prefer the stable facility_resident_id if captured
      // on the consult at roster-match time; fall back to case-insensitive
      // name + exact DOB scoped by employer_id (same matching logic as
      // _create-consultation.js:matchEmployerRoster so a consult that was
      // name+DOB-matched at intake surfaces the same row here).
      if (data.employer_id) {
        try {
          const { data: emp } = await supabase
            .from('employers')
            .select('org_type, company_name')
            .eq('id', data.employer_id)
            .maybeSingle()
          if (emp) {
            data.employer_org_type     = emp.org_type || null
            data.employer_company_name = emp.company_name || data.employer_name || null
          }
          if (emp?.org_type === 'aged_care') {
            let resident = null
            // 1. Stable ID path (preferred) — soft-delete-aware so a
            //    re-admitted resident on a new row doesn't shadow the
            //    deleted one that this consult actually ran against.
            if (data.facility_resident_id) {
              const { data: r } = await supabase
                .from('employer_employees')
                .select('id, resus_status, transfer_to_hospital, acp_summary, epoa_name, epoa_phone, epoa_email, epoa_type, epoa_activated, room_number, facility_resident_id')
                .eq('employer_id', data.employer_id)
                .eq('facility_resident_id', data.facility_resident_id)
                .is('deleted_at', null)
                .maybeSingle()
              resident = r || null
            }
            // 2. Name + DOB fallback — same matcher as create-consultation.
            if (!resident && data.patient_first_name && data.patient_last_name && data.patient_dob) {
              const { data: r } = await supabase
                .from('employer_employees')
                .select('id, resus_status, transfer_to_hospital, acp_summary, epoa_name, epoa_phone, epoa_email, epoa_type, epoa_activated, room_number, facility_resident_id')
                .eq('employer_id', data.employer_id)
                .ilike('first_name', String(data.patient_first_name).trim())
                .ilike('last_name',  String(data.patient_last_name).trim())
                .eq('dob', String(data.patient_dob).slice(0, 10))
                .is('deleted_at', null)
                .maybeSingle()
              resident = r || null
            }
            data.resident = resident
          }
        } catch (e) {
          // Non-fatal — the banner handles missing resident gracefully by
          // rendering a neutral "phone the facility to confirm ACP" prompt.
          console.warn('[consultations] ARC enrichment failed:', e?.message || e)
        }
      }

      return res.status(200).json({ consultation: redactClinical(data) })
    }

    if (patientId) {
      const { data, error } = await supabase
        .from('consultations')
        .select('id, created_at, chief_complaint, notes_final, acc_read_code, icd10_code, work_capacity, status, consultation_type, provider_display_name, gp_letter_sent_at, prescription_issued, referral_issued, vitals, patient_joined_at, started_at, notes_finalised_at, completed_at, payment_amount, ring_started_at, patient_sex, patient_dob, patient_weight_kg, patient_height_cm')
        .eq('patient_id', patientId)
        .eq('is_practice', practice)
        .order('created_at', { ascending: false })
        .limit(20)
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    if (filter === 'active' || filter === 'queue') {
      // Queue order (2026-09-19): employer-covered consults surface first,
      // then paying-patient consults in FIFO order within each tier. This
      // supports the B2B SLA — employers pay a monthly retainer expecting
      // tight response times for their workers. Paying patients still get
      // served in the order they arrived; they just wait behind the
      // covered tier. If paying-patient bounce becomes a problem we can
      // add a max-wait guard here later.
      const { data, error } = await supabase
        .from('consultations')
        .select('*')
        .in('status', ['waiting', 'vitals_requested', 'vitals_complete', 'ready', 'in_progress'])
        .eq('is_practice', practice)
        // Gate: patient must have actually reached the /waiting/:id page.
        // Public consults flip status='waiting' at payment authorisation
        // (still on vitals page); employer consults are 'waiting' immediately
        // at create-time. Neither should page a provider until the patient
        // is looking at the waiting room. WaitingRoom.jsx PATCHes true on
        // mount via /api/patient-consult (in_waiting_room in PATIENT_ALLOWLIST).
        .eq('in_waiting_room', true)
        // Scheduled GP consults live in the Appointments tab (filter=appointments);
        // keep them out of the walk-in acute queue. .neq is a no-op for rows
        // where consult_type is NULL (pre-migration) so this is safe.
        .neq('consult_type', 'scheduled_gp')
        .order('employer_paid', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: true })
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    if (filter === 'appointments') {
      // Scheduled GP appointments tab. Returns upcoming + in-progress only;
      // completed consults go to the normal chart view, not here.
      const { data, error } = await supabase
        .from('consultations')
        .select('*, appointments_gp:appointment_id(slot_start, slot_end, booking_status)')
        .eq('consult_type', 'scheduled_gp')
        .in('status', ['waiting', 'vitals_requested', 'vitals_complete', 'ready', 'in_progress'])
        .eq('is_practice', practice)
        .order('created_at', { ascending: true })
      if (error) { console.error('[consultations] appointments failed:', error); return res.status(500).json({ error: 'Server error' }) }
      const hoisted = (data || []).map(r => ({
        ...r,
        slot_start: r.appointments_gp?.slot_start || null,
        slot_end: r.appointments_gp?.slot_end || null,
      }))
      return res.status(200).json({ consultations: redactList(hoisted) })
    }

    // Admin queue: consultations where the provider flagged a GP letter
    // (either 'sent this consult' as an attestation OR 'to send' as queued)
    // and no letter has actually been sent. Widened 2026-09-08 to include
    // BOTH the new continuity_disposition flow AND the legacy gp_email flow,
    // and to include rows with no email (so admin can chase the email + send).
    if (filter === 'pending_gp_letter') {
      const { data, error } = await supabase
        .from('consultations')
        .select('id, created_at, notes_finalised_at, chief_complaint, patient_first_name, patient_last_name, patient_email, patient_nhi, patient_dob, gp_name, gp_clinic, gp_email, continuity_disposition, continuity_gp_name, continuity_gp_practice, continuity_gp_email, continuity_notes, provider_display_name, provider_id, notes_final, status')
        .not('notes_finalised_at', 'is', null)
        .is('gp_letter_sent_at', null)
        .or('continuity_disposition.in.(gp_letter_sent,gp_letter_to_send),gp_email.not.is.null')
        .eq('is_practice', practice)
        .order('notes_finalised_at', { ascending: true })
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      // Merge new continuity_* fields into legacy gp_* fields so GpLettersPanel
      // renders both flows uniformly.
      const merged = (data || []).map(r => ({
        ...r,
        gp_name:   r.gp_name   || r.continuity_gp_name   || null,
        gp_clinic: r.gp_clinic || r.continuity_gp_practice || null,
        gp_email:  r.gp_email  || r.continuity_gp_email  || null,
      }))
      return res.status(200).json({ consultations: redactList(merged) })
    }

    if (filter === 'waitlist') {
      const { data, error } = await supabase
        .from('consultations')
        .select('id, patient_first_name, patient_last_name, patient_email, patient_phone, created_at')
        .eq('status', 'waitlisted')
        .eq('is_practice', practice)
        .order('created_at', { ascending: true })
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // ── Supervisor / admin approval + review filters ──────────────────────────
    // Each of these takes optional ?columns=a,b,c so the client can request a
    // narrower projection matching whatever it displays. If omitted the server
    // sends a sensible default that matches the callers currently on prod.
    // Columns that were referenced in code but never migrated into the deployed
    // schema. Strip them from any client-supplied projection so we return
    // meaningful data instead of a 500. Client callers null-coalesce them
    // (`row.payment_amount_nzd || row.payment_amount / 100`) so absence is safe.
    const MISSING_SCHEMA_COLUMNS = new Set([
      'payment_amount_nzd', 'is_acc', 'notes_finalised',
      'acc_draft', 'acc_approval_status',
      'recall_date', 'recall_completed', 'recall_note',
    ])
    const projection = req.query?.columns
      ? String(req.query.columns).split(',').map(c => c.trim())
          .filter(c => c && !MISSING_SCHEMA_COLUMNS.has(c)).join(', ')
      : null

    // NOTE: acc_pending / acc_pending_count filter on `acc_approval_status`
    // and default-project `acc_draft` — both columns do not exist in the
    // deployed schema (the ACC approval flow was planned but never migrated
    // in). Return empty gracefully instead of surfacing a Postgres error;
    // switch to a real query if/when acc_approval_status ships.
    if (filter === 'acc_pending') {
      return res.status(200).json({ consultations: [] })
    }

    if (filter === 'acc_pending_count') {
      return res.status(200).json({ count: 0 })
    }

    if (filter === 'notes_flagged') {
      const cols = projection || '*'
      const { data, error } = await supabase
        .from('consultations')
        .select(cols)
        .eq('notes_flagged', true)
        .eq('is_practice', practice)
        .order('created_at', { ascending: false })
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Recent consults (all statuses) — analytics panel.
    // Accepts ?since=<iso> for date-range analytics (VendorSlaMetrics),
    // otherwise defaults to a limit-based recent window.
    if (filter === 'recent') {
      // payment_amount_nzd is a planned column that was never migrated in;
      // drop from default projection. Client callers that reference it fall
      // back to payment_amount safely.
      const cols = projection || 'id, created_at, completed_at, patient_first_name, patient_last_name, patient_nhi, chief_complaint, status, payment_amount, acc_eligible, acc_read_code, consultation_duration_seconds'
      const limit = Math.max(1, Math.min(2000, parseInt(req.query?.limit) || 100))
      let q = supabase
        .from('consultations').select(cols)
        .eq('is_practice', practice)
        .order('created_at', { ascending: false }).limit(limit)
      if (req.query?.since) q = q.gte('created_at', String(req.query.since))
      const { data, error } = await q
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Consults with a REAL Windcave auth, awaiting capture. Previously this
    // just matched "any row with payment_intent_id set and not complete",
    // which lied about drafts that opened the Windcave HPP but never
    // submitted a card. Isla Spence 2026-12-27 was rescued as if she'd paid
    // because the admin Overview badge trusted this filter. The strict
    // version now requires payment_authorised_at IS NOT NULL — i.e. FPRN
    // actually confirmed a bank auth — and payment_captured_at IS NULL —
    // i.e. money hasn't been collected yet.
    if (filter === 'payment_pending') {
      const cols = projection || 'id, created_at, patient_first_name, patient_last_name, payment_amount, payment_intent_id, status'
      const { data, error } = await supabase
        .from('consultations').select(cols)
        .not('payment_authorised_at', 'is', null)
        .is('payment_captured_at', null)
        .neq('status', 'complete')
        .eq('is_practice', practice)
        .order('created_at', { ascending: false })
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Consults where the patient opened the Windcave HPP, we attached a
    // payment_intent_id, and they never completed the payment (no FPRN,
    // no payment_authorised_at). These are stuck in status='draft' and
    // invisible to the provider queue. Admin needs to see these so they
    // can decide: resend the payment link, call the patient, or cancel.
    // 15-minute age floor keeps patients mid-flow out of the alert.
    if (filter === 'payment_abandoned') {
      const cols = projection || 'id, created_at, patient_first_name, patient_last_name, patient_phone, patient_email, payment_amount, payment_intent_id, status'
      const cutoffNew = new Date(Date.now() - 15 * 60 * 1000).toISOString()
      const cutoffOld = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
      const { data, error } = await supabase
        .from('consultations').select(cols)
        .eq('status', 'draft')
        .not('payment_intent_id', 'is', null)
        .is('payment_authorised_at', null)
        .eq('is_practice', practice)
        .lt('created_at', cutoffNew)
        .gt('created_at', cutoffOld)
        .order('created_at', { ascending: false })
        .limit(50)
      if (error) { console.error('[consultations] payment_abandoned failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Rated consults — ratings panel.
    if (filter === 'rated') {
      const cols = projection || 'id, patient_first_name, patient_last_name, provider_display_name, rating, rating_comment, rated_at, created_at'
      const { data, error } = await supabase
        .from('consultations').select(cols)
        .not('rating', 'is', null)
        .eq('is_practice', practice)
        .order('rated_at', { ascending: false })
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Recalls waiting for follow-up. recall_date / recall_completed / recall_note
    // are planned columns that were never migrated in — return empty gracefully.
    if (filter === 'recall_pending') {
      return res.status(200).json({ consultations: [] })
    }

    // All complete consults — supervisor review of closed consults.
    if (filter === 'all_complete') {
      const cols = projection || 'id, created_at, patient_first_name, patient_last_name, chief_complaint, acc_eligible, notes_flagged, notes_finalised, notes_finalised_at, notes_draft, clinical_notes, outcome, follow_up_days'
      const limit = Math.max(1, Math.min(500, parseInt(req.query?.limit) || 200))
      const { data, error } = await supabase
        .from('consultations').select(cols)
        .eq('status', 'complete')
        .eq('is_practice', practice)
        .order('created_at', { ascending: false })
        .limit(limit)
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Message-type consults in queue (async workload panel).
    if (filter === 'message_pending') {
      const cols = projection || '*'
      const { data, error } = await supabase
        .from('consultations').select(cols)
        .eq('consultation_type', 'message')
        .in('status', ['waiting', 'in_progress'])
        .eq('is_practice', practice)
        .order('created_at', { ascending: true })
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Provider's own completed consults in a date range (ProviderEarnings).
    // Non-admin callers can only see their own; admins may pass ?providerId=<uuid>.
    if (filter === 'provider_period') {
      const wantId = req.query?.providerId || auth.provider.id
      if (wantId !== auth.provider.id && !auth.provider.is_admin) {
        return res.status(403).json({ error: 'Cannot query another provider\'s consults' })
      }
      const start = req.query?.start
      const end   = req.query?.end
      const cols = projection || 'id, created_at, patient_first_name, patient_last_name, consultation_type'
      let q = supabase.from('consultations').select(cols).eq('status', 'complete').eq('provider_id', wantId).eq('is_practice', practice)
      if (start) q = q.gte('created_at', String(start))
      if (end)   q = q.lte('created_at', String(end))
      q = q.order('created_at', { ascending: false })
      const { data, error } = await q
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Research-consented complete consults (AdminApp research panel).
    if (filter === 'research_consented') {
      const cols = projection || 'id, created_at, patient_dob, patient_location, acc_eligible, chief_complaint, consultation_type, consultation_duration_seconds, work_capacity'
      const { data, error } = await supabase
        .from('consultations')
        .select(cols)
        .eq('research_consent', true)
        .eq('status', 'complete')
        .eq('is_practice', practice)
        .order('created_at', { ascending: false })
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // ACC provider conversions that were subsequently flagged (admin safety review).
    // Fail-soft: if any of the acc_converted_* columns aren't in the current
    // schema (migration not yet run), return an empty list rather than 500 —
    // the panel gracefully renders "no flagged conversions" instead of
    // crashing the admin overview.
    if (filter === 'acc_converted_flagged') {
      const cols = projection || 'id, patient_first_name, patient_last_name, acc_converted_at, acc_injury_details, acc_body_part, acc_read_code, notes_flagged, acc_converted_by'
      const limit = Math.max(1, Math.min(200, parseInt(req.query?.limit) || 20))
      try {
        const { data, error } = await supabase
          .from('consultations')
          .select(cols)
          .eq('acc_converted_by_provider', true)
          .eq('notes_flagged', true)
          .eq('is_practice', practice)
          .order('acc_converted_at', { ascending: false })
          .limit(limit)
        if (error) {
          console.warn('[acc_converted_flagged] query error, returning []:', error.message)
          return res.status(200).json({ consultations: [], warning: 'query failed' })
        }
        return res.status(200).json({ consultations: redactList(data || []) })
      } catch (e) {
        console.warn('[acc_converted_flagged] threw, returning []:', e.message)
        return res.status(200).json({ consultations: [], warning: 'query threw' })
      }
    }

    if (filter === 'notes_flagged_count') {
      const { count, error } = await supabase
        .from('consultations')
        .select('id', { count: 'exact', head: true })
        .eq('notes_flagged', true)
        .eq('is_practice', practice)
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ count: count || 0 })
    }

    if (filter === 'complete_count') {
      const { count, error } = await supabase
        .from('consultations')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'complete')
        .eq('is_practice', practice)
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ count: count || 0 })
    }

    // Today's complete consults for the provider dashboard summary.
    // ?since=<iso> lets the caller pick the day-start (usually midnight local).
    if (filter === 'complete_today' || filter === 'complete_since') {
      const since = req.query?.since || (() => {
        // NZ midnight (DST-aware). Vercel functions run in UTC, so `new
        // Date().setHours(0,0,0,0)` would give UTC midnight and miss up to
        // 13 hours of real NZ-today activity. Patrick 2026-12-30 Maaka
        // Lawson incident — client was sending a bad `since` AND the
        // server fallback would have been equally wrong. Both now fixed.
        const nzDate = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit',
        }).format(new Date())
        for (const off of ['+13:00', '+12:00']) {
          const c = new Date(`${nzDate}T00:00:00${off}`)
          const h = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', hour: '2-digit', hour12: false }).format(c)
          if (h === '00') return c.toISOString()
        }
        return new Date(Date.now() - 24*3600*1000).toISOString()
      })()
      const cols = projection || 'id, status, consultation_type, payment_amount, created_at, patient_first_name, patient_last_name, chief_complaint, acc_claim_number, acc_claim_status, outcome'
      const { data, error } = await supabase
        .from('consultations')
        .select(cols)
        .eq('status', 'complete')
        .eq('is_practice', practice)
        .gte('created_at', String(since))
        .order('created_at', { ascending: false })
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Revenue-today semantic: money captured today, independent of whether
    // the provider has signed off notes. payment_captured_at is stamped by
    // _capture-consult.js the moment Windcave Comp returns APPROVED, so this
    // reflects actual cash collected. Fixes the Overview showing $0 while a
    // Windcave Auth + Comp both read APPROVED (anchor: Ian 2026-10-25 saw
    // T Hansen for $65, Windcave showed Comp APPROVED, Overview showed $0
    // because the consult was still mid-notes, status != 'complete').
    if (filter === 'captured_since') {
      const since = req.query?.since || (() => {
        // NZ midnight (DST-aware). Vercel functions run in UTC, so `new
        // Date().setHours(0,0,0,0)` would give UTC midnight and miss up to
        // 13 hours of real NZ-today activity. Patrick 2026-12-30 Maaka
        // Lawson incident — client was sending a bad `since` AND the
        // server fallback would have been equally wrong. Both now fixed.
        const nzDate = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit',
        }).format(new Date())
        for (const off of ['+13:00', '+12:00']) {
          const c = new Date(`${nzDate}T00:00:00${off}`)
          const h = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', hour: '2-digit', hour12: false }).format(c)
          if (h === '00') return c.toISOString()
        }
        return new Date(Date.now() - 24*3600*1000).toISOString()
      })()
      const until = req.query?.until || null
      const cols = projection || 'id, status, payment_amount, payment_captured_at, patient_first_name, patient_last_name'
      let q = supabase
        .from('consultations')
        .select(cols)
        .not('payment_captured_at', 'is', null)
        .eq('is_practice', practice)
        .gte('payment_captured_at', String(since))
      if (until) q = q.lt('payment_captured_at', String(until))
      const { data, error } = await q.order('payment_captured_at', { ascending: false })
      if (error) { console.error('[consultations] captured_since failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Notes work: consults that finished the video but need clinical note completion.
    if (filter === 'pending_notes') {
      const cols = projection || 'id, created_at, patient_first_name, patient_last_name, chief_complaint, acc_eligible'
      const limit = Math.max(1, Math.min(200, parseInt(req.query?.limit) || 50))
      const { data, error } = await supabase
        .from('consultations')
        .select(cols)
        .eq('status', 'complete')
        .eq('notes_finalised', false)
        .eq('is_practice', practice)
        .order('created_at', { ascending: false })
        .limit(limit)
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Notes work: consults that are fully closed out (for the dashboard history).
    // Scope to the signed-in provider's OWN completed notes — admins see org-wide
    // for billing/supervision/audit purposes, non-admin providers see only their
    // own. Without this scope every non-admin provider sees every other
    // provider's finalised notes, which breaks HDC Right 6 need-to-know.
    if (filter === 'completed_notes') {
      const cols = projection || 'id, created_at, patient_first_name, patient_last_name, chief_complaint, notes_finalised_at, outcome, note_finalised_by, prescription_issued, referral_issued'
      const limit = Math.max(1, Math.min(200, parseInt(req.query?.limit) || 50))
      let q = supabase
        .from('consultations')
        .select(cols)
        .eq('status', 'complete')
        .eq('notes_finalised', true)
        .eq('is_practice', practice)
      if (!auth.provider.is_admin) q = q.eq('provider_id', auth.provider.id)
      const { data, error } = await q
        .order('notes_finalised_at', { ascending: false })
        .limit(limit)
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    // Employer usage report: consults billed against a given employer within a
    // date range. Provider must be admin (enforced via the endpoint's guard).
    if (filter === 'by_employer') {
      const { employerId, since } = req.query || {}
      if (!employerId) return res.status(400).json({ error: 'employerId query param required' })
      const cols = projection || 'patient_first_name, patient_last_name, created_at, consultation_type, billing_code'
      let q = supabase.from('consultations').select(cols).eq('employer_id', String(employerId)).eq('is_practice', practice)
      if (since) q = q.gte('created_at', String(since))
      const { data, error } = await q
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ consultations: redactList(data || []) })
    }

    return res.status(400).json({ error: 'Provide id, patientId, or filter=active|waitlist|acc_pending|acc_pending_count|notes_flagged|notes_flagged_count|complete_count|complete_today|complete_since|pending_notes|completed_notes|by_employer' })
  }

  if (req.method === 'POST') {
    const { action } = req.query || {}
    if (action === 'mark-waitlist-notified') {
      // Called by admin after emailing the entire waitlist to promote them into
      // the active queue. Bulk operation — no per-row body needed.
      const { error } = await supabase
        .from('consultations')
        .update({ status: 'waiting', updated_at: new Date().toISOString() })
        .eq('status', 'waitlisted')
        .eq('is_practice', practice)
      if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ ok: true })
    }

    // admin_send_to_queue — admin-initiated queue re-entry for a patient.
    // Two encounter modes: reopen (same encounter, no new charge) and waiver
    // (fresh consult, fee waived by admin — Tere absorbs the patient fee but
    // the provider still gets paid per-consult). Both write an audit_logs row.
    if (action === 'admin_send_to_queue') {
      if (!auth?.provider?.is_admin) return res.status(403).json({ error: 'Admin only' })

      const { patient_id, encounter_type, reason, waiver_reason, notify_patient } = req.body || {}
      if (!patient_id) return res.status(400).json({ error: 'patient_id required' })
      if (!['reopen', 'waiver'].includes(encounter_type)) return res.status(400).json({ error: 'encounter_type must be reopen or waiver' })
      if (!reason || String(reason).trim().length < 2) return res.status(400).json({ error: 'reason required' })

      // Load patient for downstream notification + audit.
      const { data: pt } = await supabase.from('patients').select('id, first_name, last_name, email, phone, nhi').eq('id', patient_id).eq('is_practice', practice).maybeSingle()
      if (!pt) return res.status(404).json({ error: 'Patient not found' })

      const nowIso = new Date().toISOString()
      let resultConsult = null

      if (encounter_type === 'reopen') {
        // 7-day cap: find the most recent completed OR no-show-dismissed
        // consult for this patient within the last 7 days. Older encounters
        // cannot be reopened — admin must use the waiver path (fresh consult)
        // instead so clinical records don't blur across episodes of care.
        //
        // no_show_at added 2026-12-03: when a consult gets dismissed after 3
        // no-answer attempts, the completed_at column stays NULL, so the
        // original completed_at-only filter rejected the reopen even for the
        // obvious "patient finally called us back" case.
        const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
        const { data: recent } = await supabase.from('consultations')
          .select('id, status, completed_at, no_show_at, created_at, notes_final')
          .eq('patient_id', patient_id)
          .eq('is_practice', practice)
          .or(`completed_at.gte.${cutoff},no_show_at.gte.${cutoff}`)
          .order('created_at', { ascending: false })
          .limit(1)
        const target = (recent || [])[0]
        if (!target) return res.status(400).json({ error: 'No completed or dismissed consult within the last 7 days — use the waiver (fresh consult) path instead.' })

        const { data: updated, error: uErr } = await supabase.from('consultations')
          .update({
            status:          'waiting',
            reopened_at:     nowIso,
            reopened_by:     auth.provider.id,
            admin_initiated_reason: String(reason).trim().slice(0, 500),
            // Clear the dismissal stamps so the row reads as waiting, not
            // as "waiting AND dismissed" (which analytics + queue filters
            // can mis-count). Idempotent — null to null is a no-op for rows
            // that were truly completed (not no-show-dismissed).
            no_show_at:       null,
            no_answer_count:  0,
            provider_id:              null,
            provider_display_name:    null,
            cooldown_until:           null,
            updated_at:      nowIso,
          })
          .eq('id', target.id)
          .eq('is_practice', practice)
          .select('id, patient_id, patient_first_name, patient_email, patient_phone, patient_nhi')
          .single()
        if (uErr) { console.error('[consultations] uErr failed:', uErr); return res.status(500).json({ error: 'Server error' }) }
        resultConsult = updated
      } else {
        // waiver — fresh consult row with fee_waived=true, admin_initiated=true.
        const { data: created, error: cErr } = await supabase.from('consultations').insert({
          patient_id,
          patient_first_name: pt.first_name,
          patient_last_name:  pt.last_name,
          patient_email:      pt.email,
          patient_phone:      pt.phone,
          patient_nhi:        pt.nhi,
          status:             'waiting',
          chief_complaint:    String(reason).trim().slice(0, 500),
          fee_waived:         true,
          waiver_reason:      String(waiver_reason || reason).trim().slice(0, 200),
          waived_by_provider_id: auth.provider.id,
          waived_at:          nowIso,
          admin_initiated:    true,
          admin_initiated_by: auth.provider.id,
          admin_initiated_reason: String(reason).trim().slice(0, 500),
          payment_amount:     0,
          is_practice:        practice,
        }).select('id, patient_id, patient_first_name, patient_email, patient_phone, patient_nhi').single()
        if (cErr) { console.error('[consultations] cErr failed:', cErr); return res.status(500).json({ error: 'Server error' }) }
        resultConsult = created
      }

      // Audit log — one row per admin queue action.
      try {
        await supabase.from('audit_logs').insert({
          event_type:     'admin_sent_to_queue',
          provider_id:    auth.provider.id,
          provider_name:  [auth.provider.first_name, auth.provider.last_name].filter(Boolean).join(' ') || null,
          provider_role:  'admin',
          consultation_id: resultConsult.id,
          resource_type:  'Consultation',
          resource_id:    resultConsult.id,
          patient_ref:    pt.nhi || pt.id,
          metadata:       { encounter_type, reason: String(reason).trim().slice(0, 500), waiver_reason: waiver_reason || null, notify_patient: !!notify_patient },
          ip:            getClientIp(req),
          user_agent:     req.headers['user-agent'] || null,
        })
      } catch { /* audit failures never block */ }

      // Optional patient notification — email + SMS. Admin can uncheck per-encounter
      // when the follow-up is provider-internal (e.g., "clinician wants to reassess"
      // without patient prompt).
      if (notify_patient && (pt.email || pt.phone)) {
        const APP_URL = process.env.VITE_APP_URL || 'https://terehealth.co.nz'
        const shortReason = String(reason).trim().slice(0, 120)
        const bodyText = `Tere Health has queued you for a follow-up (${shortReason}). A doctor will call you shortly. ${APP_URL}`
        // Fire-and-forget — notification failure does not roll back the queue entry.
        // Direct helper calls — no internal HTTP round-trip. The previous
        // fetch pattern relied on the x-provider-id header for auth, which
        // was removed 2026-09-27 after Blacklock retest of WEB-0923-0655443636.
        if (pt.email) {
          sendEmail({
            to:      pt.email,
            subject: `Tere Health — follow-up requested`,
            html:    `<div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1A2A33">
              <p style="font-size:1.4rem;font-family:Georgia,serif;font-style:italic;color:#0D2B45">Tere Health</p>
              <p>Kia ora ${pt.first_name || 'there'},</p>
              <p>Our team has queued you for a follow-up consultation regarding your recent visit.</p>
              <p><strong>Reason:</strong> ${shortReason}</p>
              <p>A doctor will call you shortly. No further action is needed from you unless we're unable to reach you.</p>
              <p style="color:#6B7280;font-size:.85rem;margin-top:1.5rem">Ngā mihi,<br><strong>Tere Health</strong></p>
            </div>`,
          }).catch(() => {})
        }
        if (pt.phone) {
          sendSms({ to: pt.phone, body: bodyText }).catch(() => {})
        }
      }

      return res.status(200).json({ ok: true, consultation_id: resultConsult.id, encounter_type })
    }

    return res.status(400).json({ error: 'Unknown POST action (supported: mark-waitlist-notified, admin_send_to_queue)' })
  }

  if (req.method === 'PATCH') {
    const { id } = req.query || {}
    if (!id) return res.status(400).json({ error: 'id query param is required' })

    const raw = req.body || {}
    const patch = {}
    for (const [k, v] of Object.entries(raw)) {
      if (UPDATE_ALLOWLIST.has(k)) patch[k] = v
    }
    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'No allowed columns in patch. Allowed: ' + Array.from(UPDATE_ALLOWLIST).join(', ') })
    }

    // Dual-write encrypted variants for the highest-sensitivity ACC fields
    // (task #381). Best-effort — if the key isn't set or the RPC isn't there,
    // encryptPhi returns null and we just skip the enc column.
    for (const [field, { enc, serialise }] of Object.entries(ENCRYPT_FIELDS)) {
      if (field in patch) {
        try {
          const { encryptPhi } = await import('./_phi-crypto.js')
          const plaintext = serialise(patch[field])
          const cipher = plaintext ? await encryptPhi(plaintext) : null
          patch[enc] = cipher
        } catch (e) { console.warn('[consultations] enc field skip:', field, e.message) }
      }
    }
    patch.updated_at = new Date().toISOString()

    // Ownership check — the assigned provider on the consult can PATCH it,
    // admins and supervisors can PATCH any consult. Unclaimed consults
    // (provider_id null) are queue items any provider may pick up. Blocks
    // provider A from tampering with provider B's clinical notes / diagnosis.
    // Pure billing_admin (no clinical role) cannot PATCH anything.
    const isPrivileged = auth.provider.is_admin || auth.provider.is_supervisor
    const isBillingOnly = auth.provider.is_billing_admin && !auth.provider.is_admin
      && !auth.provider.is_supervisor && !auth.provider.is_provider
    if (isBillingOnly) {
      return res.status(403).json({ error: 'Billing role cannot modify clinical records.' })
    }
    if (!isPrivileged) {
      const { data: pre } = await supabase
        .from('consultations')
        .select('provider_id')
        .eq('id', id)
        .eq('is_practice', practice)
        .maybeSingle()
      if (!pre) return res.status(404).json({ error: 'Consultation not found' })
      const owns = pre.provider_id === auth.provider.id || pre.provider_id == null
      if (!owns) return res.status(403).json({ error: 'Not authorised for this consultation.' })
    }

    // SERVER-SIDE ACC GATE — Patrick 2026-11-24, 2nd lost-money incident.
    // If this PATCH is attempting to close an ACC-flagged consult (either
    // flipping status→'complete' OR stamping notes_finalised_at) without
    // the provider having first explicitly confirmed/declined the ACC
    // flag, refuse. Prior to this gate the NotesCompletion "Finalise &
    // Submit" path PATCHed {status:'complete', is_acc: acc_eligible === 'yes'}
    // directly, locking the consult at the $25 ACC co-pay even when the
    // provider meant to charge $65 non-ACC. Eilidh Jones 2026-11-24 hit
    // this; Melanie's otitis externa consult earlier hit it too. Belt-and-
    // braces with the client gate in AccConfirmModal — the client modal
    // handles the happy path; this stops the row from ever reaching
    // complete+ACC+undecided.
    const isClosingPatch = (patch.status === 'complete') || !!patch.notes_finalised_at
    if (isClosingPatch && !practice) {
      const { data: preAcc, error: preAccErr } = await supabase
        .from('consultations')
        .select('is_acc, acc_eligible, acc_provider_confirmed_at, acc_provider_declined_at, acc_converted_by_provider, employer_id, created_at')
        .eq('id', id)
        .maybeSingle()
      if (preAccErr) { console.error('[consultations] acc gate fetch failed:', preAccErr); return res.status(500).json({ error: 'Server error' }) }
      if (preAcc) {
        // Apply in-flight PATCH values first so a provider flipping
        // is_acc=false in the same request bypasses the gate cleanly.
        const resolvedIsAcc      = 'is_acc'      in patch ? patch.is_acc      : preAcc.is_acc
        const resolvedEligible   = 'acc_eligible' in patch ? patch.acc_eligible : preAcc.acc_eligible
        const flaggedAcc         = resolvedIsAcc === true || resolvedEligible === 'yes'
        const alreadyDecided     = !!preAcc.acc_provider_confirmed_at
                                || !!preAcc.acc_provider_declined_at
                                || !!preAcc.acc_converted_by_provider
                                // In-flight ACC decision counts too (the
                                // ConvertToAcc / AccConfirmModal handlers
                                // may PATCH these in the same submit).
                                || !!patch.acc_provider_confirmed_at
                                || !!patch.acc_provider_declined_at
                                || !!patch.acc_converted_by_provider
        if (flaggedAcc && !alreadyDecided) {
          return res.status(409).json({
            error: 'ACC decision required before closing this consultation.',
            code: 'ACC_UNDECIDED',
            hint: 'On the chart, hit the "Not ACC — reclassify" (or confirm ACC) button and answer the popup. This blocks closing-without-deciding so the consult can\'t get locked at the $25 ACC rate when the visit wasn\'t injury-related.',
          })
        }

        // ARC after-hours server-authoritative pricing — if the consult
        // was from an aged_care facility AND created between 20:00-08:00
        // NZT AND the provider is closing it as Non-ACC, force
        // payment_amount = $125 regardless of what the client sent.
        // Facility is billed monthly via the MOU; no Windcave capture
        // path. Belt-and-braces against stale clients / tampered patches.
        // ACC consults (resolvedIsAcc===true) stay at the ACC co-pay the
        // provider picked — ACC takes precedence over after-hours.
        //
        // Partner-clinic facility-billed clamp — if the consult belongs
        // to an employer flagged bill_mode='facility_monthly' (FHW and
        // similar MOUs where the clinic handles patient-side billing),
        // force employer_paid=true AND payment_amount=0 so no Windcave
        // capture ever fires against the patient's card. The monthly
        // invoice cron reconstructs the agreed rate from fee_tier /
        // is_acc for the facility bill. Patrick 2026-12-30 FHW MOU:
        // patients were getting double-billed when a provider's fee
        // picker overrode the create-time $0 to patient-paid $65 at
        // sign-off.
        if (preAcc.employer_id) {
          try {
            const { data: emp } = await supabase
              .from('employers')
              .select('org_type, bill_mode')
              .eq('id', preAcc.employer_id)
              .maybeSingle()
            if (emp?.bill_mode === 'facility_monthly') {
              patch.employer_paid  = true
              patch.payment_amount = 0
            } else if (emp?.org_type === 'aged_care' && !flaggedAcc && preAcc.created_at) {
              const hour = Number(
                new Intl.DateTimeFormat('en-NZ', {
                  hour: 'numeric', hour12: false, timeZone: 'Pacific/Auckland',
                }).format(new Date(preAcc.created_at))
              )
              const isArcOvernight = hour >= 20 || hour < 8
              if (isArcOvernight) {
                patch.payment_amount = 12500
              }
            }
          } catch (e) {
            console.error('[consultations] facility billing clamp failed (non-fatal):', e)
          }
        }
      }
    }

    // Payment-amount ceiling guard (Windcave capture ≤ auth rule).
    // Windcave silently rejects a Complete/capture that exceeds the
    // original auth amount, so any provider action that would raise
    // payment_amount above what the patient authorised leaves the money
    // uncaptured (we discovered this on launch eve 2026-09-29 with a
    // consult stuck at Authorised). Decreases are always safe (partial
    // capture releases the delta), so ACC downgrades / coupons still
    // work. Only fires when payment has actually been authorised —
    // pre-payment patches are unrestricted.
    // Payment-amount ceiling guard temporarily disabled 2026-09-30 launch eve.
    // The guard was rejecting employer_paid finalises where the client sent
    // payment_amount=6500 (tier picker showed 'NZ resident') even though the
    // real charge is $0 (client-side chargeCents hard-guard zeros it before
    // Windcave capture runs). Ceiling was $0 (no real auth) so guard 400'd.
    // Windcave itself rejects over-captures so the safety net remains at the
    // payment provider level. Reinstate the DB-level guard post-launch with
    // proper handling for the employer_paid case + zero-auth rows.

    // Atomic claim guard — when the patch attempts to SET provider_id
    // (i.e. a provider claiming an unclaimed queue item), only allow the
    // UPDATE if the row is still unclaimed. Prevents two providers both
    // reading provider_id=null then both writing their own id — race
    // where the last-write-wins and the losing provider silently thinks
    // they claimed it.
    if (!isPrivileged && 'provider_id' in patch && patch.provider_id === auth.provider.id) {
      const { data: claimed } = await supabase
        .from('consultations')
        .update(patch)
        .eq('id', id)
        .eq('is_practice', practice)
        .or(`provider_id.is.null,provider_id.eq.${auth.provider.id}`)
        .select()
        .maybeSingle()
      if (!claimed) {
        return res.status(409).json({ error: 'Consultation already claimed by another provider.' })
      }
      return res.status(200).json({ consultation: claimed })
    }

    // Diagnostic: log EVERY status write to Vercel console with full context.
    // Broader than the audit_logs insert so we still see it if the insert
    // silently fails (e.g. RLS/trigger noise). Grep Vercel logs for
    // '[consultations] status write' to trace every caller.
    if ('status' in patch) {
      console.warn(JSON.stringify({
        tag: '[consultations] status write',
        consultation_id: id,
        new_status: patch.status,
        caller_provider_id: auth.provider.id,
        caller_name: `${auth.provider.first_name || ''} ${auth.provider.last_name || ''}`.trim(),
        is_admin: !!auth.provider.is_admin,
        ip: req.headers?.['x-forwarded-for'] || req.headers?.['cf-connecting-ip'] || 'unknown',
        user_agent: (req.headers?.['user-agent'] || '').slice(0, 200),
        referer: req.headers?.referer || null,
        patch_keys: Object.keys(patch),
        ts: new Date().toISOString(),
      }))
    }

    const DEAD_STATUSES = new Set(['expired', 'cancelled', 'no_show', 'abandoned'])
    if ('status' in patch && DEAD_STATUSES.has(patch.status)) {
      const { data: pre } = await supabase
        .from('consultations')
        .select('status, provider_id')
        .eq('id', id)
        .maybeSingle()
      const meta = {
        consultation_id: id,
        new_status: patch.status,
        previous_status: pre?.status || 'unknown',
        previous_provider_id: pre?.provider_id || null,
        caller_provider_id: auth.provider.id,
        caller_name: `${auth.provider.first_name || ''} ${auth.provider.last_name || ''}`.trim(),
        ip: req.headers?.['x-forwarded-for'] || req.headers?.['cf-connecting-ip'] || 'unknown',
        user_agent: (req.headers?.['user-agent'] || '').slice(0, 200),
        patch_keys: Object.keys(patch),
      }
      console.warn('[consultations] DEAD_STATUS write:', JSON.stringify(meta))
      try {
        await supabase.from('audit_logs').insert({
          event_type: `consult_status_dead_${patch.status}`,
          provider_id: auth.provider.id,
          provider_name: meta.caller_name,
          resource_type: 'consultation',
          resource_id: id,
          metadata: meta,
        })
      } catch (e) { console.error('[consultations] dead-status audit insert failed:', e.message) }
    }

    const { data, error } = await supabase
      .from('consultations')
      .update(patch)
      .eq('id', id)
      .eq('is_practice', practice)
      .select()
      .maybeSingle()
    if (error) { console.error('[consultations] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    // No row matched (id doesn't exist OR is_practice mismatch — e.g. trying
    // to PATCH a live consult while in practice mode). Surface as 404 rather
    // than 200-with-null, otherwise the client silently thinks the save
    // worked. Was masking notes-editor bugs in sandbox before 2026-09-20.
    if (!data) {
      return res.status(404).json({ error: 'Consultation not found or not accessible in current mode.' })
    }
    return res.status(200).json({ consultation: redactClinical(data) })
  }

  return res.status(405).json({ error: 'Method not allowed' })
}
