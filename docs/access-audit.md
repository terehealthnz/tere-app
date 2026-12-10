# Tere Health — Access Audit

**Version:** 1.0
**Date:** 2026-12-07
**Owner:** Founder (until first tech hire).
**Review cadence:** Quarterly, plus any time a person joins or leaves.

---

## Why this document exists

The single biggest resilience gap Tere has today is that one person (Patrick) is the only holder of production credentials for most third-party services. If that person is unreachable for even a day during a P0, nobody else can fix anything.

This document is both an inventory (what access exists, where) and a work list (what needs to be delegated before the next review). Every row should have at least **two humans** who can act in an emergency, even if only one is the normal operator.

Fill in the "Current holder(s)" and "Break-glass holder" columns. The target state is that no row has only one name in either column.

---

## Severity categories

- **🔴 Kill-switch** — if this is lost / compromised, Tere is down or seriously impacted. Requires 2-person control.
- **🟠 Operational** — needed for day-to-day fixes. Should have a primary + a backup.
- **🟡 Admin-only** — business / billing / contractual. One primary is fine, backup nice-to-have.

---

## Core infrastructure (🔴 kill-switch)

| Service | Purpose | Current holder(s) | Break-glass holder | Secret location | Action to delegate |
|---|---|---|---|---|---|
| **Vercel** (project: Tere) | Production hosting + env vars | Patrick | | 1Password → Tere Ops | Add Justin as Owner, verify he can `vercel env ls` |
| **Supabase** (project: tere-prod) | Database + auth + storage | Patrick | | 1Password → Tere Ops | Add Justin as Owner, verify he can run SQL in SQL Editor |
| **AWS** (account: Tere Health) | Bedrock, SES, SNS, S3 backup, IAM | Patrick | | 1Password → Tere Ops | Add Justin as IAM user with Billing + ReadOnlyAccess + specific break-glass role |
| **Cloudflare** (zone: terehealth.co.nz + tere.co.nz) | DNS, CDN, Zero Trust, rate limits | Patrick | | 1Password → Tere Ops | Add Justin as Admin on the account |
| **Domain registrar** (terehealth.co.nz + tere.co.nz) | Domain control | Patrick | | 1Password → Tere Ops | Verify registrar lock + DNSSEC + CAA (per task #507); delegate account access to Justin |
| **GitHub** (repo: tere-app, org if any) | Source + deploy | Patrick | | 1Password → Tere Ops | Add Justin as Owner, enforce branch protection on main |

**Rule:** no single-holder row in this section is acceptable past 2026-12-31.

---

## Clinical + patient-facing third parties (🟠 operational)

| Service | Purpose | Current holder(s) | Break-glass holder | Secret location | Action to delegate |
|---|---|---|---|---|---|
| **Windcave** | Patient payments (LIVE 2026-09-10) | Patrick | | 1Password → Tere Ops → Windcave | Add a second user; test with $0.10 test-mode payment |
| **HealthLink** (portal + EDI, pending) | Referral transport | Patrick | | 1Password → Tere Ops → HealthLink | Add Rachel or Justin as secondary; task #177 blocker |
| **Medical Objects** (Capricorn Cloud) | HL7 secure messaging | Patrick | | 1Password → Tere Ops → MO | Register second user with Tony Cruice (case #1058382) |
| **Pegasus ERMS Online** | Public radiology referrals | Patrick, Rachel, Ian (per [[reference-tere-erms-pegasus]]) | Rachel | app.erms.health.nz | 3 users already; no action |
| **HNZ Digital Services Hub** | HPI / NHI compliance tickets | Patrick | | HI_Provider@tewhatuora.govt.nz | Add Justin to the escalation thread for IN-3502, IN-3589 |
| **Telnyx** | Fax + wake-up voice calls | Patrick | | 1Password → Tere Ops → Telnyx | Add Justin as secondary |
| **Fly.io** (app: tere-scribe-agent) | AI scribe agent | Patrick | | `fly auth` from Patrick's laptop | Rotate FLY_API_TOKEN, store in 1Password, add Justin to the Fly org |
| **AWS Bedrock + SES + SNS** (via main AWS account) | AI inference, email, SMS | Patrick | | Covered under AWS row above | Scope-limited IAM role for Justin: read-only CloudWatch + SES suppression list |
| **ACC ProviderHub** | Current manual ACC45 lodgement | Patrick (Vendor G11238) | | ProviderHub login | Jennifer Templeton enabling Vendor ID (as of 2026-12-07); once PAN arrives, add Rachel as secondary clinician |

---

## Business / contractual (🟡 admin-only)

| Service | Purpose | Current holder(s) | Backup | Secret location | Action |
|---|---|---|---|---|---|
| **Xero** | Accounting | Justin | Patrick | 1Password → Tere Business | Verify Patrick can issue an invoice if Justin unavailable |
| **BNZ business banking** | Payments in + payroll out | Patrick + Justin (verify) | | Bank tokens | Confirm dual-sign on withdrawals above threshold |
| **IRD myIR** | GST + PAYE | Justin | Patrick | 1Password → Tere Business | — |
| **Companies Office** | Entity registration | Patrick | Justin | — | Verify both are directors |
| **MCNZ portal** (Patrick's practising cert) | Renewal 2026-11-30 (task #171) | Patrick | — | — | This is personal; cannot be delegated |
| **Resend** (legacy, kept 1-week fallback) | Outbound email backup | Patrick | | 1Password → Tere Ops → Resend | Can be deleted once SES stable 3+ months (task TBC) |
| **GitHub Actions secrets** | CI builds | Patrick | | GitHub repo settings | Same as GitHub access; verify Justin can view secret names (not values) for audit |
| **1Password Business vault "Tere Ops"** | Where all the above live | Patrick | Justin | 1Password | **If this row has only one holder, every other row above is single-point-of-failure.** |

---

## Patient-data secondary systems (🟠 operational)

| Service | Purpose | Current holder(s) | Backup | Action |
|---|---|---|---|---|
| **AWS Transcribe** (scribe pipeline) | Audio → text | Patrick (via main AWS) | — | Covered by AWS row |
| **AWS S3 Object Lock backup vault** (992868470289) | Immutable 7y backup | Patrick | — | Verify Justin has read access to backup account for a restore drill |
| **Blacklock** (pen test portal) | Scheduled scans | Patrick | — | Add Justin to portal after next scan |
| **ISO 27001 pathway docs** (task #321) | Certification trail | Patrick | — | Store all evidence in Supabase or a shared folder, not Patrick's laptop |

---

## People directory (who to call)

| Role | Name | Primary contact | Scope |
|---|---|---|---|
| Founder / CMO / primary dev | Patrick Herling | patrick@terehealth.co.nz | Everything |
| Co-founder / business | Justin | justin@terehealth.co.nz | Business, contracts, billing |
| Supervising physician (MCNZ) | Dr Rachel Thomas (FACEM) | per contract | Clinical supervision only, not ops |
| Legal | Heather Collins (Pitt and Moore) | — | Contract review |
| HNZ HPI compliance | Noel Babu | HI_Provider@tewhatuora.govt.nz (IN-3502) | HPI + NHI compliance |
| ERMS escalation | Joanna Jordan | Joanna.Jordan@healthone.health.nz | ERMS integration |
| MO BDM | Paul Gladstone | — | MO commercials + coverage |

---

## Review checklist (run quarterly)

1. Confirm every 🔴 row has at least 2 current holders OR an active delegation task.
2. Rotate any shared credential older than 90 days (Windcave API key, Fly token, etc.).
3. Cross-check 1Password vault membership against the people directory above.
4. Verify an offboarding runbook exists for each person (not written yet — task TBC).
5. Run one tabletop exercise: "Patrick is unreachable, Justin is on-call. Fix a payment outage." Confirm it is possible end-to-end.

## Companion documents

- `docs/business-continuity-plan.md` — the non-technical side (comms, patient-facing banner, phone fallback).
- `docs/disaster-recovery-plan.md` — region failure, Supabase outage, backup restore.
- `docs/incident-response-plan.md` — legal timers + notification chain.
- `docs/runbooks/README.md` — operational runbooks that reference these access rows.
