# Tere Health — Operational Runbook Index

**Version:** 1.0
**Date:** 2026-12-07
**Audience:** First-line on-call (clinical ops, support engineer, or the founder during out-of-hours).
**Scope:** P0 and P1 operational incidents that affect live patient flow, provider workflow, or regulated data paths.

---

## How to use this index

When something is broken, find the symptom in the table below and open the matching runbook. Each runbook is self-contained: symptom, first-5-minute triage, common root causes ranked by prior incident frequency, escalation path, and prevention.

If the symptom is not in the table, it is either (a) not yet documented (add a stub, raise with founder), or (b) a policy / regulatory event — those live under `docs/regulatory/` and `docs/incident-response-plan.md`.

Companion documents:

- `docs/incident-response-plan.md` — procedural *what* and *when* (notification chain, legal timers, HIPC Rule 9).
- `docs/rollback-runbook.md` — how to undo a deploy, migration, or feature flag.
- `docs/disaster-recovery-plan.md` — region failure, Supabase outage, immutable backup restore.
- `docs/business-continuity-plan.md` — non-technical continuity (comms, patient-facing banner, phone fallback).

---

## P0 runbooks (immediate response, patient-safety or revenue impact)

| Symptom | Runbook | Typical first signal |
|---|---|---|
| Patient card declined or payment flow spins forever | `payment-not-completing.md` | Patient support ticket, patient abandons at Payment.jsx |
| New aged-care or acute consult does not page on-call doctor | `oncall-sms-not-firing.md` | Clinician reports a missed consult, or the sweep cron logs a stale `in_progress` row |
| Patient finishes vitals capture but provider sees no vitals on the chart | `vitals-save-failing.md` | Provider reports "no HR / SpO₂ on chart", patient reports vitals re-ran repeatedly |
| Consult note transcript is empty or missing after the call ends | `ai-scribe-not-working.md` | Provider reports empty SOAP note, subtitle panel never showed text |
| Provider cannot look up an NHI / HPI, or NHI panel returns 500 or 403 | `hnz-fhir-api-errors.md` | Provider reports identity verification not working, admin NHI panel shows an error chip |
| A specific provider cannot log in (PIN, MFA, or session cookie) | `provider-cant-login.md` | Provider texts / Slacks about login, bounces at email-and-PIN or MFA step |
| Outbound email (Rx PDF, GP letter, password reset, provider notify) not arriving | `email-not-delivering.md` | Patient / provider reports missing email, or SES suppression list grows |
| Supabase slow, timing out, or returning 500 across the board | `supabase-degraded.md` | Everyone at once; triage-agent and on-call-sweep alerts cluster |
| AI scribe is broken and we need to restart or redeploy the Fly service | `fly-scribe-redeploy.md` | Follow after `ai-scribe-not-working.md` identifies Fly as the cause |
| Video / audio call does not start, one-way audio, camera-in-use error | `video-call-failing.md` | Provider clicks Start but no call panel mounts; patient stuck in waiting room |
| Medical-Objects HL7 message (GP letter, radiology inbound) not delivering | `mo-hl7-not-delivering.md` | GP calls asking for a missing letter, or radiology report never appears in patient chart |
| Cloudflare blocking real patients / admins (WAF, rate limit, Zero Trust, Turnstile) | `cloudflare-blocking-legit-traffic.md` | Patient sees Cloudflare error page, admin can't pass Zero Trust, contact form stuck on Turnstile |

## Internal-service runbooks

| Service | Runbook | Why |
|---|---|---|
| Triage agent (watches the above runbooks on our behalf) | `_triage-agent.md` | Troubleshoot the bot when it stops writing rows or starts firing false positives |

## Writing new runbooks

Use `_template.md` as the starting point. Every P0 or P1 should have a runbook before the feature goes live. Add the entry to the table above in the same PR that ships the feature.

Rules:

- One page per runbook. If it is longer than ~400 lines, it is probably two runbooks.
- Lead with the **symptom the on-call will actually see**, not the internal cause.
- "First 5 minutes" is the most important section. It should have copy-paste commands or UI click paths, no prose.
- Rank root causes by **prior-incident frequency** (link to `docs/incidents/` postmortems where they exist), not by what seems theoretically likeliest.
- End with the **escalation path**: at what point do you wake the founder, and how.

## Access and tooling the on-call needs

To work through any of these runbooks the on-call needs:

- Supabase dashboard read access (prod project).
- Vercel dashboard read access (Tere project).
- AWS console read access (SES, SNS, Bedrock health in ap-southeast-2 Sydney).
- 1Password shared "Tere Ops" vault (for third-party dashboards: Windcave, Telnyx, Cloudflare, Fly.io, HealthLink portal).
- Admin role in Tere's own admin surface (/admin) with MFA enrolled.
- A copy of `docs/rollback-runbook.md` open in another tab.

If any of these are missing for the on-call on duty, do not start the shift — escalate to the founder first.

## Severity classification used across these runbooks

- **P0** — active patient-safety risk, revenue-blocking, or regulated data at risk. Respond immediately, page the founder if not resolved in 15 minutes.
- **P1** — one or more providers / patients blocked, workaround exists. Respond within 1 hour in-hours, next morning out-of-hours.
- **P2** — degraded but functional. Ticket for next business day.

Clinical safety events that rise to HIPC Rule 9 notifiable breach go through `incident-response-plan.md` regardless of the technical severity above.
