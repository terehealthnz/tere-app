# Tere Health — Deploy Checklist

**Version:** 1.0
**Date:** 2026-12-07
**Audience:** Any contributor shipping code to prod.
**Companion to:** `docs/rollback-runbook.md` (if this checklist fails).

---

## Why

Tere ships regulated clinical software. A bad deploy can block patient flow, leak PHI, or silently break a safety control. The checklist below is the minimum that must pass before any merge to `main`. Two-person review becomes mandatory the day the first tech hire lands; until then, Patrick self-reviews with discipline.

## Scope

- **In scope:** any change to `api/`, `src/`, `supabase/migrations/`, `vercel.json`, feature flags, env vars, cron schedules.
- **Out of scope:** docs-only changes (this file, the runbooks, other `docs/` markdown), outreach drafts in `~/Downloads/`.

## The checklist

### 1. Before writing the PR

- [ ] The change has a task ID in the main task tracker. If it is an incident fix, link the incident report in `docs/incidents/`.
- [ ] If the change touches PHI (any row in `patients`, `consultations`, `prescriptions`, `validation_readings`, or any table with `patient_*` columns) — confirm the change path cannot leak PHI to a non-BAA sub-processor. Default sub-processor list is in `docs/hosting-and-data-residency-statement.md`.
- [ ] If the change is a schema migration — the migration file is additive (ADD COLUMN, CREATE TABLE) and reversible without data loss, OR a rollback script is included in the same PR.
- [ ] If the change adds a new API route — it is added to the ROUTES map in `api/handler.js` AND (if provider-only) to `AUTH_REQUIRED_ROUTES`.

### 2. Before pushing

- [ ] `npm run build` passes locally. (Build errors on Vercel often surface as a runtime import crash in a lazy-loaded modal — memory flag [[feedback-tere-grep-for-renamed-symbols]].)
- [ ] If renaming a symbol, exported constant, or file: grep for every caller, update them in the same commit. A Vite build success does not prove runtime safety because many surfaces are lazy-loaded.
- [ ] If adding a new file under `src/` with internal imports: grep for existing consumers of the imports to confirm the paths resolve. Local esbuild parse does not resolve imports — Vercel Rollup will fail with a cryptic error (memory flag [[feedback-tere-verify-import-paths]]).
- [ ] Sensitive values (API keys, PII, PHI) are not hardcoded or logged.

### 3. PR body minimum

- [ ] One-sentence what-changed.
- [ ] One-sentence why (link task / incident).
- [ ] How to test manually (even if there is an automated test).
- [ ] Rollback plan: which `rollback-runbook.md` section applies, or "schema revert: `DROP COLUMN X`".
- [ ] Blast radius: "patient flow" / "provider flow" / "admin only" / "internal data path" / "ops tooling".

### 4. Review (once a second human exists)

- [ ] One approving reviewer who is not the author.
- [ ] For schema changes touching PHI tables: a second reviewer or a documented reason the second review was skipped.
- [ ] For changes to the auth path (`api/_auth.js`, `api/_provider-auth.js`, `AUTH_REQUIRED_ROUTES`): mandatory review by Patrick regardless of who the first reviewer was.
- [ ] For changes to cron handlers that touch PHI (`_cron-break-glass-revoke.js`, `_cron-results-reconciliation.js`, etc.): same rule.

### 5. After merge, before closing the task

- [ ] Vercel deploy succeeded (not just the build — confirm the preview URL responds).
- [ ] If a migration ran: verified in prod Supabase SQL editor that the expected rows / columns exist.
- [ ] Hit one end-user path that would exercise the change in an incognito window. If it is a provider-only change, hit it with a test provider account.
- [ ] If the change was a P0 fix: run a Playwright smoke of the affected flow before marking resolved (memory flag [[feedback-tere-hardening-needs-e2e]]).
- [ ] Mark the task completed in the task tracker with the commit SHA.

## Special-case flows

### Payment / Windcave changes

- [ ] Verified on the $0.10 test-mode path first (`TRIAGE_PAYMENT_TEST_MODE` password-gated at `/pay`).
- [ ] Verified FPRN return URL still points to the correct Vercel domain (no `www.` leak).
- [ ] If flipping `use_windcave` flag: screenshot the flag toggle in audit log before/after.

### HNZ FHIR changes (NHI / HPI)

- [ ] `NHI_DIAG_ENABLED` is `false` in prod before merging (lock-down task #257 pattern).
- [ ] No test NHIs or test CPNs hardcoded in production code paths.
- [ ] If adding an outbound FHIR call: `userid` header is derived from the authenticated caller, not a shared string (memory flag + [[project-tere-hpi-uat]] task #440).

### Clinical safety features (prescribing, vitals, triage, divert lists)

- [ ] Change reviewed against the WAND cert scope: HR + RR + SpO₂ + BP, adult 18+, spot-check, non-diagnostic. Anything else needs a WAND amendment before ship (memory flag [[reference-tere-vitals-wand-cert]]).
- [ ] If disabling or changing a divert / safety-net rule: paired PR adds a canary + the change is signed off by Patrick in the PR.

### Contract / payroll changes

- [ ] GST-inclusive math is preserved end-to-end (payroll, BCTI, invoice PDF).
- [ ] Contract placeholder substitutions are tested with the full v8.1 template (Playwright render check).

## Hard "do not deploy" blockers

The following make a PR an automatic no-merge regardless of approvals:

- Any `git revert` of a commit that touched PHI without a paired rollback-verified migration.
- Any change that writes to `audit_logs` outside the existing helper (append-only triggers will block it; memory flag [[feedback-tere-audit-logs-triggers]]).
- Any change to `patient_consult` or `patient-consult` PATIENT_ALLOWLIST without explicit Patrick sign-off (patient-safety impact; memory flag [[feedback-tere-flagged-concern-blocks-destructive-action]]).
- Any `--no-verify` or `--no-gpg-sign` push flag.
- Any direct push to `main` that bypasses the PR flow (once branch protection is on).

## Branch protection settings (to configure on GitHub)

Once Justin or the first dev hire has GitHub Owner access:

1. Settings → Branches → Branch protection rule for `main`:
   - Require a pull request before merging.
   - Require 1 approval.
   - Dismiss stale approvals on new commits.
   - Require conversation resolution before merging.
   - Do not allow force pushes.
   - Do not allow deletions.
   - Include administrators (so Patrick cannot accidentally bypass on his own PR).
2. Settings → Code security → Dependabot alerts: enabled.
3. Settings → Actions → General → Workflow permissions: read-only by default.

## Pre-Christmas reality note

This checklist is aspirational until the first second-human reviewer exists. Until then, Patrick self-reviews using this doc as a checklist of "things I would catch for someone else". The value of writing it now is (a) the discipline itself, (b) the first dev hire has the rules on day one, and (c) it feeds the ISO 27001 pathway work (task #321) which wants documented change management anyway.
