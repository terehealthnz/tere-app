// Single Vercel serverless function — lazy-loads only the requested handler
// bodyParser disabled so multipart streams reach _transcribe.js intact via formidable
export const config = { api: { bodyParser: false } }

// Staging env aliasing — Preview branch deploys read _STAGING variants so no
// individual endpoint has to know about the split. Runs once per cold start
// before any endpoint module is imported. Falls through to prod values if
// staging vars aren't defined (safe default for local dev + Production).
if (process.env.VERCEL_ENV === 'preview') {
  if (process.env.VITE_SUPABASE_URL_STAGING)         process.env.VITE_SUPABASE_URL         = process.env.VITE_SUPABASE_URL_STAGING
  if (process.env.VITE_SUPABASE_ANON_KEY_STAGING)    process.env.VITE_SUPABASE_ANON_KEY    = process.env.VITE_SUPABASE_ANON_KEY_STAGING
  if (process.env.SUPABASE_SERVICE_ROLE_KEY_STAGING) process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY_STAGING
}

// Routes that require an authenticated provider (Supabase JWT OR sessionStorage
// x-provider-id). Everything not in this set is either patient-facing (with its
// own guards inside the endpoint — token verification, column allowlist,
// rate-limit), a public info endpoint, a webhook (Stripe/Telnyx/ACC signature
// verified by the endpoint itself), or a cron (CRON_SECRET verified in the
// endpoint). If you add a new provider-only route to the ROUTES map below,
// add its key here too — otherwise anyone can hit it without signing in.
const AUTH_REQUIRED_ROUTES = new Set([
  // PHI reads/writes on consultations + related tables. create-consultation
  // is NOT here — patient triage / repeat-Rx flows call it before login;
  // security is enforced by the CREATE_REJECT allowlist inside the endpoint.
  // Same for patient-consult (patient updates own consult with PATIENT_ALLOWLIST).
  // Same for patients (action=create/lookup for anon triage; guarded inside).
  'consultations', 'prescriptions', 'providers',
  'get-queue', 'appointments',
  // Employer directory — writes affect who can get a free consult, so admin-gate
  'employers', 'employer-employees',
  // Validation subsystem (research data)
  //   validation-subjects — GET/POST are anon (patient self-enrolls); guarded inline
  //   validation-readings — GET/POST are anon; PATCH (provider corrections) guarded inline
  //   model-version — also anon so an unauth /vitals-validate scan auto-persists
  //     the trained BP model without requiring a clinician sign-in on the device
  //     that ran the training
  'flags',
  // Provider clinical work
  'billing-country',
  'convert-to-acc', 'acc-confirm', 'reclassifications', 'acc-claims', 'acc-claim-invoice', 'acc-audit-bundle', 'acc-outcome-measures',
  'consult-timings',
  'acc-communications', 'consultation-peer-reviews', 'generate-acc-cert',
  'patient-record-export', 'elevation', 'break-glass', 'phi-training',
  'disclosures', 'hl7-audit', 'cultural-safety-training', 'conflict-of-interest',
  'consult-break-glass',
  'investigation-orders', 'prescribing-surveillance', 'prescription-templates', 'cgm-meetings', 'provider-competencies',
  // Admin-to-provider async work queue (represcribe / follow-up requests).
  // Clinical safety rule: every task references a prior completed consult.
  'provider-tasks',
  // Admin review surface for public_anonymous validation subjects
  // (migration 2026-10-19). Non-admin providers get 403 inside the endpoint.
  'public-input-review',
  // Admin-only drilldown behind FunnelPanel abandoned-consult cards —
  // surfaces sandbox + payment_test_mode + employer + first_ip + session
  // span so an admin can triage test/bot/real-person in one click.
  'consult-diagnostic',
  // Admin-triggered "are you still OK?" follow-up email to abandoned
  // consults. Idempotent (check_in_sent_at), refuses sandbox + test-mode.
  'consult-checkin',
  'resend-prescription',
  'generate-notes', 'generate-med-cert', 'generate-prescription-pdf', 'generate-referral-pdf', 'generate-lab-pdf',
  'generate-supervision-plan',
  'drug-interactions', 'drug-interaction-check', 'dismiss-patient',
  // GP PMS parity features (shipped 2026-12-12 — six parallel agent builds)
  'appointment-slots', 'immunisations', 'pho-qi', 'households', 'recall-templates',
  'patient-snapshot-pdf', 'lab-results',
  'create-room',
  'initiate-call', 'make-call', 'end-call', 'ring-timeout', 'mark-no-show',
  'send-waiting-link',
  'consult-heartbeat',
  // Provider admin surfaces (task C migrations)
  'audit-log', 'radiology-referrals', 'radiology-reports', 'lab-orders', 'clinic-schedule',
  'supervision',
  // Imaging result peer-review (retrospective QI)
  'imaging-reviews', 'imaging-review',
  // Patient documents (provider-uploaded lab results / referral letters / etc.)
  'patient-documents',
  // Structured patient history — allergens, medications, conditions (task #223)
  'patient-allergens', 'patient-medications', 'patient-conditions',
  // LTC care plans — per-patient per-condition structured review loop (Phase 4, 2026-11-28)
  'ltc-care-plans',
  // Provider MFA — enroll / verify / disable own TOTP (2026-08-04)
  'provider-mfa',
  // Admin listing of provider login sessions. NB: provider-logout is deliberately
  // NOT here — logout must succeed even after the client has already begun
  // wiping sessionStorage (see api/_provider-logout.js header for details).
  'provider-sessions',
  // Admin funnel analytics — GET aggregated event counts + drop-off. The
  // WRITE side (patient-event) stays anon so the patient's browser can
  // fire beacons without a session; the READ side is admin-only.
  'patient-funnel',
  // Operations consultation funnel — per-consult drop-off classification +
  // severity-flagged abandoned list for admin rescue (task #582).
  'consult-funnel',
  // Provider inbox: GET returns caller's own broadcasts + targeted notifications,
  // POST broadcasts (admin only), PATCH marks read. Server infers provider from
  // auth — client-supplied providerId is ignored (task #563).
  'provider-notifications',
  // Internal Tere Chat (provider/admin team channel, 2026-08-05)
  'team-messages',
  // Admin read of triage_agent_runs (IT resilience triage bot shadow log).
  // Admin-only enforced inside the handler too.
  'admin-triage-runs',
  // Clinical-ops agent tier 1 (classify + draft). GET list, PATCH approve/
  // reject / edit a draft. Admin-only enforced inside the handler too.
  'admin-ops-drafts',
  // SouthLink / PHO fleet management — rural_practices CRUD, access-code
  // rotation, billing + MO endpoint config. Admin-only inline.
  'admin-practices',
  // Partner Networks — the pho_contracts layer above practices (PHOs, practice-
  // services orgs, corporate GP chains). Admin-only inline.
  'partner-networks',
  // Practice-manager scoped admin surface — read-only, PHI-redacted.
  // is_practice_manager + rural_practice_id required; gated inside.
  'practice-admin',
  // Monthly platform-fee invoices for practice_platform_saas practices
  // (list/resend/mark_paid/regenerate). Admin-only inline.
  'admin-platform-invoices',
  // Outbound HL7 to GP PMS via Medical-Objects (REF^I12 with PDF OBX).
  // List + queue + destinations + admin mutations are all admin-gated inline.
  'mo-outbound',
  // MO FHIR directory recipient lookup at message-authoring time. Returns
  // HealthcareService candidates filtered to active via_mo_gateway Endpoints.
  'mo-fhir-directory',
  // Per-provider shift-rate windows (replaces the hardcoded ARC overnight
  // rate with a flexible table; see supabase/2026-12-01_provider_shift_rates.sql).
  'provider-shift-rates',
  // Admin moderation of post-consult thumbs-up testimonials. Public read
  // side (/api/public-testimonials) stays anon. /api/feedback (patient
  // submit from the thank-you email) is also anon, token-gated inline.
  'admin-testimonials',
  'admin-arc-outreach-ni',
  // Admin one-shot seeder for the HNZ NHI compliance screenshot pipeline
  // (ticket IN-3589). GET upserts a sandbox patient + consult pre-attached
  // to a test NHI; DELETE tears it back down.
  'admin-nhi-sandbox-seed',
  // Admin surface for GP scheduled booking: per-provider queue toggles,
  // slot generation, funder config. /api/gp-slots, /api/gp-book, and
  // /api/gp-booking-lookup are anon, flag-gated inline.
  'admin-gp-config',
  'admin-enrolment',
  // Phase 5 GP PMS: quarterly PHO capitation claim ledger (money movement).
  // Reads are is_admin OR is_billing_admin; generate / approve / mark_invoiced
  // / mark_paid / cancel are is_admin-only (enforced inside the endpoint).
  'capitation-claims',
  // Phase 4 GP PMS: population-level recall campaigns (SMS/email/call "come
  // in for your flu jab", "overdue cervical screen", etc.). Admin-gated
  // inside the endpoint; approve + fire are is_admin-only (billing_admin
  // can read + draft but cannot flip outbound spend).
  'recall-campaigns',
  // GP-PMS Phase 4: provider-facing recall dashboard aggregator (GET-only,
  // one roundtrip for Sections A/B/C on /clinician/recalls). Mutations
  // go through sibling endpoints (recall-campaigns, ltc-care-plans).
  'recall-dashboard',
  // GP-PMS Phase 5: PHO quarterly reporting (enrolment roll + recall
  // completion + LTC reviews + demographic breakdown). Admin + billing_admin
  // can list/preview/export; only is_admin can `generate` a saved snapshot.
  'pho-quarterly-reports',
  // NOT here:
  //   patient-repeat-rx — anon POST with NHI+DOB match; guarded inside
  //   patients         — action=create/lookup are anon triage; guarded inside
  //   spo2-calibrations — GET is public, POST guards inside (VitalsValidate)
  //   push-subscribe   — anon patient/provider subscription; upsert-only
  //   job-listings     — GET is public (Careers page); writes guarded inside
  //   job-applications — POST is anon submit; other verbs guarded inside
  // NOT auth-required (patient-side callers, own guards inside):
  //   assess-acc      — patient triage AI classifies ACC eligibility
  //   verify-acc      — patient triage verifies ACC injury details
  //   translate       — patient-side i18n (Te Reo triage translation)
  //   hpi-search      — patient uses to look up pharmacy in triage
  //   employer-lookup — /work/[slug] slug validation before triage starts;
  //                     only returns non-sensitive company_name + employer_id
  //                     for a valid, active, under-cap slug (see file header
  //                     for the leak-model reasoning)
  //   join-room       — patient joins the video call (has consultationId gate)
  //   messages        — dual-mode: patient AND provider chat inserts (server
  //                     forces sender=patient|provider based on presence of
  //                     provider credentials, so no spoofing risk)
  // Provider comms
  'send-email', 'send-to-gp', 'send-waitlist-email', 'notify-waitlist', 'sms',
  // Schedule + availability
  'schedule', 'set-availability',
  // Approvals + admin
  'approve-draft', 'admin-patch', 'audit', 'payroll',
  'incidents', 'complaints', 'breach', 'handover', 'patient-flags',
  // Data integrations (provider-triggered)
  'pms-data',
  // HL7 inbox filing (assign message to patient chart)
  'hl7-file',
  // Provider-only payment capture. Requires provider auth + ownership check
  // (see api/_capture-payment.js). Cancel-payment stays anon because the
  // patient can abandon during triage — it has its own consult-existence
  // check to prevent random paymentIntentId spam.
  'capture-payment',
  // Provider practice-mode sandbox seed / reset
  'practice-seed', 'practice-reset',
  // Te Whatu Ora HPI FHIR proxy (admin-only, PII lookup on clinicians/facilities)
  'hpi',
  // Te Whatu Ora NHI FHIR admin/diag surface (admin-only). Patient-facing
  // /api/nhi-lookup stays anon; this endpoint carries the compliance-pack
  // and OAuth probe actions that must be admin-gated.
  'nhi',
  // Windcave money-movement — only providers/admin may capture or refund
  'windcave-complete', 'windcave-refund', 'capture-consult',
  // Windcave live-cred smoke test (admin-only, checks env + auth against Windcave)
  'windcave-health',
  // Scribe audio presigner — only providers should be able to mint S3 PUT URLs
  // (otherwise anyone can spam uploads and drive the bucket bill). transcribe
  // itself stays open because the Live Subtitles path hits it anonymously
  // during video calls.
  'scribe-upload-url',
])

// Routes where the magic-link patient portal session (x-patient-token header
// against patient_portal_tokens) is an accepted ALTERNATIVE to provider auth
// for GET requests only, scoped to the token's own patient_id. Phase 3 of the
// GP-PMS build (patient self-service portal: labs, imaging, enrolment, meds).
// Writes still require provider auth — this is a read-only patient surface.
const PATIENT_TOKEN_READ_ROUTES = new Set([
  'patient-medications',
  'lab-orders',
  'lab-results',
  'radiology-reports',
  'patient-enrolment-own',
  // Phase 4 — patient sees their own active LTC care plans on /patient/gp
  'ltc-care-plans',
])

// ── Rate limiting (in-memory, per instance) ──────────────────────────────────
const RATE_WINDOWS = new Map() // key → { count, reset }
const PAYMENT_ROUTES = new Set(['create-payment-intent', 'capture-payment', 'cancel-payment', 'windcave-create-session', 'windcave-query', 'windcave-complete', 'windcave-refund', 'capture-consult'])
// Unauth routes that burn Bedrock or Deepgram tokens per request. Kept to
// 20/15min/IP so a single patient's triage (~1 assess-acc + ~1 verify-acc)
// has 10× headroom while a cost-abuse flood is capped at ~$0.30/15min/IP
// on Bedrock Sonnet pricing.
const AI_TIGHT_RATE_ROUTES = new Set(['assess-acc', 'verify-acc', 'transcribe', 'scribe-upload-url'])

function checkRateLimit(key, maxReqs, windowMs) {
  const now = Date.now()
  const entry = RATE_WINDOWS.get(key)
  if (!entry || now > entry.reset) {
    RATE_WINDOWS.set(key, { count: 1, reset: now + windowMs })
    return false // not limited
  }
  entry.count++
  return entry.count > maxReqs
}

// ── Auth failure tracking (for alert emails) ──────────────────────────────────
//
// Two layers of failure tracking:
//   1. In-memory (per-instance) — fires an immediate email at ≥10 fails/hour.
//      Fast, but state is per-lambda and resets on cold start.
//   2. Persistent — every failure is written to security_events. The nightly
//      /api/cron-security-anomalies job aggregates across all instances and
//      alerts on brute-force patterns the in-memory layer missed.
const AUTH_FAILURES = { count: 0, windowStart: Date.now(), alertSent: false }
const AUTH_FAIL_WINDOW_MS = 60 * 60 * 1000 // 1 hour

async function trackAuthFailure(ip, userAgent) {
  // Layer 2: persist every failure. Fire-and-forget.
  try {
    const { recordSecurityEvent } = await import('./_security-events.js')
    recordSecurityEvent({
      event_type: 'auth_failure',
      severity: 'info',
      ip,
      user_agent: userAgent,
    })
  } catch {}

  // Layer 1: in-memory immediate-alert threshold.
  const now = Date.now()
  if (now - AUTH_FAILURES.windowStart > AUTH_FAIL_WINDOW_MS) {
    AUTH_FAILURES.count = 0
    AUTH_FAILURES.windowStart = now
    AUTH_FAILURES.alertSent = false
  }
  AUTH_FAILURES.count++
  if (AUTH_FAILURES.count >= 10 && !AUTH_FAILURES.alertSent) {
    AUTH_FAILURES.alertSent = true
    try {
      const { sendEmail } = await import('./_email-client.js')
      await sendEmail({
        from: 'Tere Health <hello@terehealth.co.nz>',
        replyTo: 'terehealthnz@gmail.com',
        to: 'terehealthnz@gmail.com',
        subject: '[ALERT] 10+ failed auth attempts in the last hour',
        text: `Security alert: ${AUTH_FAILURES.count} failed provider auth attempts from IPs including ${ip} in the last hour. Please review access logs.`,
      })
      // Also mark the burst in security_events so the nightly summary
      // records that the immediate email was already sent (dedupe cue).
      try {
        const { recordSecurityEvent } = await import('./_security-events.js')
        recordSecurityEvent({
          event_type: 'auth_failure_burst',
          severity: 'alert',
          ip,
          metadata: { count_in_window: AUTH_FAILURES.count, window_ms: AUTH_FAIL_WINDOW_MS },
        })
      } catch {}
    } catch {}
  }
}

// ── Security headers ──────────────────────────────────────────────────────────
//
// These headers land on /api/* responses. The SPA HTML shell has its OWN CSP
// set in vercel.json (which already omits 'unsafe-inline' for script-src +
// script-src-elem — pen-test H-3 is closed at that layer). Since API
// responses are JSON (never rendered as HTML by the browser), script-src
// here is defence-in-depth — a stray HTML error page would be blocked from
// executing any script at all.
function setSecurityHeaders(res) {
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'strict-origin')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload')
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      // API responses are JSON. No scripts should ever execute from them —
      // 'none' is the tightest possible value and matches the pen-test
      // H-3 recommendation for endpoints that never render HTML.
      "script-src 'none'",
      "style-src 'self' https://fonts.googleapis.com",
      "style-src-attr 'unsafe-inline'",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob:",
      "connect-src 'self' https://*.supabase.co wss://*.livekit.cloud https://api.daily.co https://cdn.jsdelivr.net https://storage.googleapis.com https://ipapi.co",
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; ')
  )
}

const ROUTES = {
  'assess-acc':                () => import('./_assess-acc.js'),
  'approve-draft':             () => import('./_approve-draft.js'),
  'convert-to-acc':            () => import('./_convert-to-acc.js'),
  'acc-confirm':               () => import('./_acc-confirm.js'),
  'reclassifications':         () => import('./_reclassifications.js'),
  'change-password':           () => import('./_change-password.js'),
  'cancel-payment':            () => import('./_cancel-payment.js'),
  'capture-payment':           () => import('./_capture-payment.js'),
  'create-payment-intent':     () => import('./_create-payment-intent.js'),
  'windcave-create-session':   () => import('./_windcave-create-session.js'),
  'windcave-query':            () => import('./_windcave-query.js'),
  'windcave-complete':         () => import('./_windcave-complete.js'),
  'capture-consult':           () => import('./_capture-consult.js'),
  'windcave-refund':           () => import('./_windcave-refund.js'),
  'windcave-fprn':             () => import('./_windcave-fprn.js'),
  'windcave-health':           () => import('./_windcave-health.js'),
  'create-room':               () => import('./_create-room.js'),
  'employer-check':            () => import('./_employer-check.js'),
  'generate-med-cert':         () => import('./_generate-med-cert.js'),
  'generate-notes':            () => import('./_generate-notes.js'),
  'generate-prescription-pdf': () => import('./_generate-prescription-pdf.js'),
  'generate-referral-pdf':     () => import('./_generate-referral-pdf.js'),
  'generate-lab-pdf':          () => import('./_generate-lab-pdf.js'),
  'generate-supervision-plan': () => import('./_generate-supervision-plan.js'),
  'generate-insurance-receipt':() => import('./_generate-insurance-receipt.js'),
  'redirect-prescription':     () => import('./_redirect-prescription.js'),
  'resend-prescription':       () => import('./_resend-prescription.js'),
  'live-translate':            () => import('./_live-translate.js'),
  'deepgram-token':            () => import('./_deepgram-token.js'),
  'supervision':               () => import('./_supervision.js'),
  'hpi-search':                () => import('./_hpi-search.js'),
  'nhi-lookup':                () => import('./_nhi-lookup.js'),
  'nhi-refresh':               () => import('./_nhi-refresh.js'),
  'nhi-verify':                () => import('./_nhi-verify.js'),
  'gp-directory':              () => import('./_gp-directory.js'),
  'nhi':                       () => import('./_nhi.js'),
  'hpi':                       () => import('./_hpi.js'),
  'pharmacy-contacts':         () => import('./_pharmacy-contacts.js'),
  'patient-heartbeat':         () => import('./_patient-heartbeat.js'),
  'encounter-action':          () => import('./_encounter-action.js'),
  'call-attempts':             () => import('./_call-attempts.js'),
  'billing-country':           () => import('./_billing-country.js'),
  'record-forward':            () => import('./_record-forward.js'),
  'patient-documents':         () => import('./_patient-documents.js'),
  'patient-upload':            () => import('./_patient-upload.js'),
  'patient-call-event':        () => import('./_patient-call-event.js'),
  'arc-access':                () => import('./_arc-access.js'),
  'patient-allergens':         () => import('./_patient-allergens.js'),
  'patient-medications':       () => import('./_patient-medications.js'),
  'patient-conditions':        () => import('./_patient-conditions.js'),
  'ltc-care-plans':            () => import('./_ltc-care-plans.js'),
  'provider-mfa':              () => import('./_provider-mfa.js'),
  'team-messages':             () => import('./_team-messages.js'),
  'mo-outbound':               () => import('./_mo-outbound.js'),
  'mo-fhir-directory':         () => import('./_mo-fhir-directory.js'),
  'provider-shift-rates':      () => import('./_provider-shift-rates.js'),
  'join-room':                 () => import('./_join-room.js'),
  'notify-waitlist':           () => import('./_notify-waitlist.js'),
  'send-waitlist-email':       () => import('./_send-waitlist-email.js'),
  'push-subscribe':            () => import('./_push-subscribe.js'),
  'push-notify':               () => import('./_push-notify.js'),
  'provider-auth':             () => import('./_provider-auth.js'),
  'provider-logout':           () => import('./_provider-logout.js'),
  'provider-sessions':         () => import('./_provider-sessions.js'),
  'provider-list':             () => import('./_provider-list.js'),
  'provider-licenses':         () => import('./_provider-licenses.js'),
  'provider-tasks':            () => import('./_provider-tasks.js'),
  'cron-expire-licenses':      () => import('./_cron-expire-licenses.js'),
  'cron-security-anomalies':   () => import('./_cron-security-anomalies.js'),
  'cron-capture-safety':       () => import('./_cron-capture-safety.js'),
  'hl7-inbound':               () => import('./_hl7-inbound.js'),
  'hl7-file':                  () => import('./_hl7-file.js'),
  'provider-inbox':            () => import('./_provider-inbox.js'),
  'practice-seed':             () => import('./_practice-seed.js'),
  'practice-reset':            () => import('./_practice-reset.js'),
  'chime-meeting':             () => import('./_chime-meeting.js'),
  'chime-dial':                () => import('./_chime-dial.js'),
  'cron-chime-cleanup':        () => import('./_cron-chime-cleanup.js'),
  'cron-pretriage-cleanup':    () => import('./_cron-pretriage-cleanup.js'),
  'cron-unlock-reminders':     () => import('./_cron-unlock-reminders.js'),
  'geo-check':                 () => import('./_geo-check.js'),
  'provider-reset-request':    () => import('./_provider-reset-request.js'),
  'provider-reset-complete':   () => import('./_provider-reset-complete.js'),
  'send-email':                () => import('./_send-email.js'),
  'waitlist-signup':           () => import('./_waitlist-signup.js'),
  'au-waitlist':               () => import('./_au-waitlist.js'),
  'send-to-gp':                () => import('./_send-to-gp.js'),
  'transcribe':                () => import('./_transcribe.js'),
  'scribe-upload-url':         () => import('./_scribe-upload-url.js'),
  'translate':                 () => import('./_translate.js'),
  'verify-acc':                () => import('./_verify-acc.js'),
  'schedule':                  () => import('./_schedule.js'),
  'cron-availability':         () => import('./_cron-availability.js'),
  'cron-retrain-bp-v3':        () => import('./_cron-retrain-bp-v3.js'),
  'cron-interview-reminders':  () => import('./_cron-interview-reminders.js'),
  'cron-retention-purge':      () => import('./_cron-retention-purge.js'),
  'cron-send-recalls':         () => import('./_cron-send-recalls.js'),
  'cron-complaint-deadlines':  () => import('./_cron-complaint-deadlines.js'),
  'patient-correction-request': () => import('./_patient-correction-request.js'),
  'patient-portal':             () => import('./_patient-portal.js'),
  'payroll':                   () => import('./_payroll.js'),
  'pho-rural':                 () => import('./_pho-rural.js'),
  'sms':                       () => import('./_sms.js'),
  'appointments':              () => import('./_appointments.js'),
  'audit':                     () => import('./_audit.js'),
  'address-search':            () => import('./_address-search.js'),
  'dismiss-patient':           () => import('./_dismiss-patient.js'),
  'drug-interactions':         () => import('./_drug-interactions.js'),
  'drug-interaction-check':    () => import('./_drug-interaction-check.js'),
  // GP PMS parity features (2026-12-12)
  'appointment-slots':         () => import('./_appointment-slots.js'),
  'immunisations':             () => import('./_immunisations.js'),
  'cron-immunisation-reminders': () => import('./_cron-immunisation-reminders.js'),
  'pho-qi':                    () => import('./_pho-qi.js'),
  'cron-pho-qi-rollup':        () => import('./_cron-pho-qi-rollup.js'),
  'households':                () => import('./_households.js'),
  'recall-templates':          () => import('./_recall-templates.js'),
  // Epic-style patient snapshot PDF export (2026-12-13)
  'patient-snapshot-pdf':      () => import('./_patient-snapshot-pdf.js'),
  // Lab results flowsheet source — flattens inbound HL7 ORU parsed_summary.obx
  // observations into Flowsheet-ready rows. GET only, scoped by patient_id.
  'lab-results':               () => import('./_lab-results.js'),
  'incidents':                 () => import('./_incidents.js'),
  'consents':                  () => import('./_consents.js'),
  'bookings':                  () => import('./_bookings.js'),
  'complaints':                () => import('./_complaints.js'),
  'breach':                    () => import('./_breach.js'),
  'handover':                  () => import('./_handover.js'),
  'patient-flags':             () => import('./_patient-flags.js'),
  'consultation-token':        () => import('./_consultation-token.js'),
  'analytics-events':          () => import('./_analytics-events.js'),
  'set-availability':          () => import('./_set-availability.js'),
  'get-queue':                 () => import('./_get-queue.js'),
  'get-availability':          () => import('./_get-availability.js'),
  'confirm-waiting':           () => import('./_confirm-waiting.js'),
  'waiting-rescue':            () => import('./_waiting-rescue.js'),
  'async-consult':             () => import('./_async-consult.js'),
  'admin-patch':               () => import('./_admin-patch.js'),
  'admin-test-sms':            () => import('./_admin-test-sms.js'),
  'initiate-call':             () => import('./_initiate-call.js'),
  'end-call':                  () => import('./_end-call.js'),
  'ring-timeout':              () => import('./_ring-timeout.js'),
  'mark-no-show':              () => import('./_mark-no-show.js'),
  'make-call':                 () => import('./_make-call.js'),
  'send-waiting-link':         () => import('./_send-waiting-link.js'),
  'acc-claims':                () => import('./_acc-claims.js'),
  'acc-claim-invoice':         () => import('./_acc-claim-invoice.js'),
  'acc-webhook':               () => import('./_acc-webhook.js'),
  'acc-audit-bundle':          () => import('./_acc-audit-bundle.js'),
  'acc-outcome-measures':      () => import('./_acc-outcome-measures.js'),
  'acc-communications':        () => import('./_acc-communications.js'),
  'consultation-peer-reviews': () => import('./_consultation-peer-reviews.js'),
  'generate-acc-cert':         () => import('./_generate-acc-cert.js'),
  'elevation':                 () => import('./_elevation.js'),
  'break-glass':               () => import('./_break-glass.js'),
  'phi-training':              () => import('./_phi-training.js'),
  'disclosures':               () => import('./_disclosures.js'),
  'hl7-audit':                 () => import('./_hl7-audit.js'),
  'cultural-safety-training':  () => import('./_cultural-safety-training.js'),
  'conflict-of-interest':      () => import('./_conflict-of-interest.js'),
  'cron-acc-anomaly':          () => import('./_cron-acc-anomaly.js'),
  'cron-access-review':        () => import('./_cron-access-review.js'),
  'cron-break-glass-revoke':   () => import('./_cron-break-glass-revoke.js'),
  'cron-release-abandoned-consults': () => import('./_cron-release-abandoned-consults.js'),
  'cron-notify-on-call-sweep': () => import('./_cron-notify-on-call-sweep.js'),
  'cron-overflow-cascade':     () => import('./_cron-overflow-cascade.js'),
  'cron-platform-invoices':    () => import('./_cron-platform-invoices.js'),
  'cron-oncall-hours-boundary': () => import('./_cron-oncall-hours-boundary.js'),
  'cron-pho-reminders':        () => import('./_cron-pho-reminders.js'),
  'pso':                       () => import('./_pso.js'),
  'notify-on-call-trigger':    () => import('./_notify-on-call-trigger.js'),
  'consult-heartbeat':         () => import('./_consult-heartbeat.js'),
  'cron-compliance-expiry':    () => import('./_cron-compliance-expiry.js'),
  'cron-results-reconciliation': () => import('./_cron-results-reconciliation.js'),
  'cron-clinical-anomalies':    () => import('./_cron-clinical-anomalies.js'),
  'consult-break-glass':       () => import('./_consult-break-glass.js'),
  'investigation-orders':      () => import('./_investigation-orders.js'),
  'emergency-escalations':     () => import('./_emergency-escalations.js'),
  'prescribing-surveillance':  () => import('./_prescribing-surveillance.js'),
  'prescription-templates':    () => import('./_prescription-templates.js'),
  'cgm-meetings':              () => import('./_cgm-meetings.js'),
  'patient-record-export':     () => import('./_patient-record-export.js'),
  'pms-data':                  () => import('./_pms-data.js'),
  'validation-subjects':       () => import('./_validation-subjects.js'),
  'validation-readings':       () => import('./_validation-readings.js'),
  'public-input-review':       () => import('./_public-input-review.js'),
  'consult-diagnostic':        () => import('./_consult-diagnostic.js'),
  'consult-checkin':           () => import('./_consult-checkin.js'),
  'model-version':             () => import('./_model-version.js'),
  'bp-v2-model':               () => import('./_bp-v2-model.js'),
  'bp-v3-model':               () => import('./_bp-v3-model.js'),
  'consultations':             () => import('./_consultations.js'),
  'create-consultation':       () => import('./_create-consultation.js'),
  'patient-consult':            () => import('./_patient-consult.js'),
  'patients':                  () => import('./_patients.js'),
  'prescriptions':             () => import('./_prescriptions.js'),
  'providers':                 () => import('./_providers.js'),
  'flags':                     () => import('./_flags.js'),
  'employers':                 () => import('./_employers.js'),
  'employer-employees':        () => import('./_employer-employees.js'),
  'employer-lookup':           () => import('./_employer-lookup.js'),
  'audit-log':                 () => import('./_audit-log.js'),
  'radiology-referrals':       () => import('./_radiology-referrals.js'),
  'lab-orders':                () => import('./_lab-orders.js'),
  'radiology-reports':         () => import('./_radiology-reports.js'),
  'telnyx-inbound-fax':        () => import('./_telnyx-inbound-fax.js'),
  // Inbound voice IVR triage for practice-scoped intake. Ed25519-verified
  // Telnyx Call Control webhook, no shared auth. See _telnyx-voice-webhook.js
  // for the full IVR state machine + Telnyx portal config.
  'telnyx-voice-webhook':      () => import('./_telnyx-voice-webhook.js'),
  'imaging-reviews':           () => import('./_imaging-reviews.js'),
  'imaging-review':            () => import('./_imaging-review.js'),
  'job-listings':              () => import('./_job-listings.js'),
  'clinic-schedule':           () => import('./_clinic-schedule.js'),
  'messages':                  () => import('./_messages.js'),
  'patients':                  () => import('./_patients.js'),
  'spo2-calibrations':         () => import('./_spo2-calibrations.js'),
  'job-applications':          () => import('./_job-applications.js'),
  'interview-join':            () => import('./_interview-join.js'),
  'business-meetings':         () => import('./_business-meetings.js'),
  'meeting-join':              () => import('./_meeting-join.js'),
  'patient-support':           () => import('./_patient-support.js'),
  'patient-event':             () => import('./_patient-event.js'),
  'patient-funnel':            () => import('./_patient-funnel.js'),
  'consult-funnel':            () => import('./_consult-funnel.js'),
  'consult-timings':           () => import('./_consult-timings.js'),
  'patient-stuck-alert':       () => import('./_patient-stuck-alert.js'),
  'check-payment-status':      () => import('./_check-payment-status.js'),
  'cron-promote-stuck-drafts': () => import('./_cron-promote-stuck-drafts.js'),
  'provider-notifications':    () => import('./_provider-notifications.js'),
  'cron-thank-you-emails':     () => import('./_cron-thank-you-emails.js'),
  'arc-monthly-report':        () => import('./_arc-monthly-report.js'),
  'cron-arc-monthly-report':   () => import('./_cron-arc-monthly-report.js'),
  // IT resilience triage agent (shadow mode default). Reads signals from
  // audit_logs + ops tables, matches to a runbook in docs/runbooks/, logs
  // to triage_agent_runs. Read-only guardrails inside the handler itself.
  // See docs/triage-agent-architecture.md for enablement sequence.
  'cron-triage-agent':         () => import('./_cron-triage-agent.js'),
  'admin-triage-runs':         () => import('./_admin-triage-runs.js'),
  // Clinical-ops agent tier 1 — cron + admin review endpoint.
  'cron-ops-agent':            () => import('./_cron-ops-agent.js'),
  'admin-ops-drafts':          () => import('./_admin-ops-drafts.js'),
  'admin-practices':           () => import('./_admin-practices.js'),
  'partner-networks':          () => import('./_partner-networks.js'),
  'practice-admin':            () => import('./_practice-admin.js'),
  'admin-platform-invoices':   () => import('./_admin-platform-invoices.js'),
  'practice-receptionist':     () => import('./_practice-receptionist.js'),
  'feedback':                  () => import('./_feedback.js'),
  'admin-testimonials':        () => import('./_admin-testimonials.js'),
  'admin-arc-outreach-ni':     () => import('./_admin-arc-outreach-ni.js'),
  'admin-nhi-sandbox-seed':    () => import('./_admin-nhi-sandbox-seed.js'),
  'public-testimonials':       () => import('./_public-testimonials.js'),
  'gp-slots':                  () => import('./_gp-slots.js'),
  'gp-book':                   () => import('./_gp-book.js'),
  'gp-booking-lookup':         () => import('./_gp-booking-lookup.js'),
  'admin-gp-config':           () => import('./_admin-gp-config.js'),
  'admin-enrolment':           () => import('./_admin-enrolment.js'),
  'capitation-claims':         () => import('./_capitation-claims.js'),
  'recall-campaigns':          () => import('./_recall-campaigns.js'),
  'recall-dashboard':          () => import('./_recall-dashboard.js'),
  'pho-quarterly-reports':     () => import('./_pho-quarterly-reports.js'),
  'patient-enrolment-own':     () => import('./_patient-enrolment-own.js'),
  'patient-repeat-rx':         () => import('./_patient-repeat-rx.js'),
  'promo-codes':               () => import('./_promo-codes.js'),
}

export default async function handler(req, res) {
  const segments = req.query.route
  const route = Array.isArray(segments) ? segments[0] || segments.join('/') : segments
  // Client IP resolution — Cloudflare fronts the app on all three zones,
  // so prefer `cf-connecting-ip` (single, trusted, added by Cloudflare
  // after they see the true TCP peer). Fall back to XFF; when using XFF,
  // take the LAST entry, not the first: proxies append and clients can
  // spoof the leading value to bypass per-IP rate limits.
  const cfIp = req.headers['cf-connecting-ip'] || req.headers['true-client-ip'] || null
  const xff = String(req.headers['x-forwarded-for'] || '')
  const ip = (
    (typeof cfIp === 'string' && cfIp) ||
    (xff && xff.split(',').map(s => s.trim()).filter(Boolean).slice(-1)[0]) ||
    req.socket?.remoteAddress ||
    'unknown'
  )

  setSecurityHeaders(res)

  // Parse JSON bodies manually (bodyParser is disabled globally to allow raw audio/multipart streams).
  // Also preserve the raw request bytes on req.rawBody so webhook endpoints
  // (ACC, Stripe, etc.) can verify HMAC signatures against the exact bytes
  // the sender signed. JSON.stringify(req.body) is NOT byte-identical to the
  // sender's payload (key ordering, whitespace, escaping all differ) so it
  // cannot be substituted. Pen-test P2 deferred item #316.
  //
  // Body-size cap (pen-test #315-F11). Most routes expect small payloads;
  // patient-upload / patient-documents pass their own base64-encoded files
  // which the endpoint caps separately. Streaming abort at 4 MB defeats
  // memory-DoS via a huge JSON body pointed at e.g. /api/waitlist-signup.
  const BODY_MAX_BYTES = 4 * 1024 * 1024
  const ct = req.headers['content-type'] || ''
  if (req.method !== 'GET' && !ct.startsWith('multipart/form-data') && !ct.startsWith('audio/')) {
    const parsed = await new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      let over = false
      req.on('data', c => {
        if (over) return
        total += c.length
        if (total > BODY_MAX_BYTES) {
          over = true
          req.destroy()
          reject(new Error('BODY_TOO_LARGE'))
          return
        }
        chunks.push(c)
      })
      req.on('end', () => {
        if (over) return
        const raw = Buffer.concat(chunks).toString('utf-8')
        req.rawBody = raw
        if (!raw) return resolve({})
        if (ct.includes('application/json')) {
          try { resolve(JSON.parse(raw)) } catch { resolve({}) }
        } else {
          resolve(raw)
        }
      })
      req.on('error', reject)
    }).catch(err => {
      if (err?.message === 'BODY_TOO_LARGE') {
        res.status(413).json({ error: 'Request body exceeds 4MB limit' })
        return null
      }
      throw err
    })
    if (parsed === null) return  // 413 already sent
    req.body = parsed
  }

  // ── Auth ────────────────────────────────────────────────────────────────────
  // Provider-only routes get guardProvider (Supabase JWT OR x-provider-id from
  // sessionStorage) applied at the router. Public patient-facing routes,
  // Stripe/Telnyx/ACC webhooks, cron jobs, and login endpoints are omitted.
  //
  // The old x-tere-api-key check is gone — it was a shared secret baked into
  // the client bundle, so it never provided real protection. Real security is
  // now per-endpoint: guardProvider (for provider work), token verification
  // (for /api/consultation-token patient view), CRON_SECRET (for cron routes),
  // Telnyx/Stripe signature verification (for webhooks), and rate-limits + a
  // narrow column allowlist for the anonymous patient flow endpoints.
  // Patient portal self-read bypass — Phase 3 of the GP-PMS build. A valid
  // magic-link patient session (x-patient-token header → patient_portal_tokens
  // row that's been used + not expired) grants read-only access to the
  // patient's OWN rows on a whitelist of endpoints. Scoped to the token's
  // patient_id inside each endpoint. Writes still fall through to guardProvider.
  //
  // Must run BEFORE AUTH_REQUIRED_ROUTES/guardProvider — otherwise MFA-gated
  // provider auth rejects patient callers that have no provider session.
  if (req.method === 'GET' && PATIENT_TOKEN_READ_ROUTES.has(route) &&
      (req.headers['x-patient-token'] || req.headers['X-Patient-Token'])) {
    const { verifyPatientPortalToken } = await import('./_patient-token-auth.js')
    const patientAuth = await verifyPatientPortalToken(req)
    if (!patientAuth) {
      return res.status(401).json({ error: 'Invalid or expired patient session.' })
    }
    req.patientAuth = patientAuth
    // Skip provider auth + MFA checks — this request is patient-session-authed.
  } else if (AUTH_REQUIRED_ROUTES.has(route)) {
    const { guardProvider } = await import('./_auth.js')
    const auth = await guardProvider(req, res)
    if (!auth) return
    req.auth = auth

    // MFA is mandatory for every authenticated provider. Any PHI-touching
    // endpoint rejects the request if the caller has not enrolled TOTP MFA
    // yet, EXCEPT for the enrollment endpoint itself (chicken-and-egg) and
    // audit-write (so the client can still log the redirect event).
    // Client sees { error:'MFA_REQUIRED' } and routes to /clinician/mfa-required.
    const MFA_EXEMPT_ROUTES = new Set(['provider-mfa', 'audit-write', 'audit', 'flags'])
    // Use falsy check (`!x`) not `x === false` — a provider row with
    // mfa_enabled === null (e.g. never enrolled, or column added post-hoc
    // without a backfill) must be treated as "MFA not enabled" and blocked.
    if (!MFA_EXEMPT_ROUTES.has(route) && !auth.provider?.mfa_enabled) {
      return res.status(403).json({
        error:  'MFA_REQUIRED',
        detail: 'Two-factor authentication is required for provider accounts. Enroll at /clinician/mfa-required.',
      })
    }
  }

  // ── Rate limiting ───────────────────────────────────────────────────────────
  // Four buckets keyed per-IP so a NAT'd household or corporate edge doesn't
  // trip everyone at once, and provider-authed traffic isn't clamped by anon-
  // burst limits.
  //   pay:  50/hr        — card-testing prevention on payment routes
  //   ai:   20/15min     — unauth routes that burn Bedrock / Deepgram tokens
  //                        (prompt-injection + cost-abuse defence; a single
  //                        patient does ~1 assess-acc + ~1 verify-acc per
  //                        triage, so 20 is 10× headroom for retries)
  //   auth: 1200/15min   — provider-authed routes (we know who they are; SPA
  //                        hydration + realtime polling burns fast)
  //   gen:  400/15min    — other anon routes (triage, consent, pharmacies etc.);
  //                        was 100 which failed real patients on NAT'd IPs
  const isPayment = PAYMENT_ROUTES.has(route)
  const isAiTight = AI_TIGHT_RATE_ROUTES.has(route)
  const isAuthed  = AUTH_REQUIRED_ROUTES.has(route)
  const limited = isPayment
    ? checkRateLimit(`pay:${ip}`, 50, 60 * 60 * 1000)
    : isAiTight
      ? checkRateLimit(`ai:${ip}`, 20, 15 * 60 * 1000)
      : isAuthed
        ? checkRateLimit(`auth:${ip}`, 1200, 15 * 60 * 1000)
        : checkRateLimit(`gen:${ip}`, 400, 15 * 60 * 1000)
  if (limited) {
    logRequest(ip, route, 429, 'rate_limited')
    res.setHeader('Retry-After', isPayment ? '3600' : '900')
    return res.status(429).json({ error: 'Too many requests' })
  }

  const loader = ROUTES[route]
  if (!loader) {
    logRequest(ip, route, 404)
    return res.status(404).json({ error: 'Not found', route })
  }

  try {
    const mod = await loader()
    const fn = typeof mod.default === 'function' ? mod.default : mod
    // Wrap res to capture status for logging
    const originalJson = res.json.bind(res)
    const originalStatus = res.status.bind(res)
    let statusCode = 200
    res.status = (code) => { statusCode = code; return originalStatus(code) }
    res.json = (body) => {
      logRequest(ip, route, statusCode)
      // Track provider auth failures
      if (route === 'provider-auth' && statusCode === 401) {
        trackAuthFailure(ip, req.headers['user-agent'])
      }
      return originalJson(body)
    }
    return await fn(req, res)
  } catch (e) {
    logRequest(ip, route, 500, e.message)
    console.error(`[${route}]`, e)
    return res.status(500).json({ error: 'Server error' })
  }
}

function logRequest(ip, route, status, note) {
  const entry = { ts: new Date().toISOString(), ip, route, status }
  if (note) entry.note = note
  // Never log PHI — only structural metadata
  console.log(JSON.stringify(entry))
}
