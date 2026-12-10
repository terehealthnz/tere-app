# Senior Full-Stack Engineer — Tere Health (first tech hire)

**Reports to:** Dr Patrick Herling, Founder / CMO (also current solo engineer).
**Location:** Remote. NZ-resident preferred; AU considered. Must overlap 10am-4pm NZT for on-call rotation.
**Hours:** Full-time.
**Pay:** NZ$150,000 to NZ$180,000 base, depending on experience. Equity is on the table but we want to talk about the real tradeoffs before promising a number.
**Start:** Flexible. Signed-and-started in January 2027 is the realistic target; earlier is welcome.

---

## What Tere is, honestly

Tere is a nationwide New Zealand telehealth clinic serving rural workers, aged-care facilities, and employer groups, plus a pending enrolled-GP pilot with a Marlborough PHO. The platform is in-house, React + Node + Vercel + Supabase + AWS Sydney BAA. We have HPI and NHI integration with Health NZ, Medical-Objects HL7 secure messaging, ERMS onboarding with Pegasus, AWS Bedrock-backed AI for scribing and note generation, and a WAND-certified remote PPG vitals capture flow.

Patrick founded the company and wrote almost all of the code. Justin runs business operations. There are a handful of contractor clinicians.

That means the current tech bus factor is one. You are being hired to change that.

## Why now, and why this specific role

Two drivers:

1. **Resilience.** Tere ships regulated clinical software. If Patrick is unreachable for a day during a P0, nobody else can fix anything. That is a patient-safety risk, a regulatory risk, and a founder-burnout risk. Hiring an experienced senior engineer who can own prod end-to-end solves it.

2. **Growth.** The Pegasus Health integration, the Marlborough PHO pilot, and the GP PMS pivot are real and starting now. We need another person who can both ship net-new features and hold the pager without supervision.

This is the **first** tech hire. Not the fifth. There is no team to join yet. You and Patrick will set the engineering culture, the review standards, the on-call rotation, and the hiring bar for the next hire.

## What you will actually do in the first 90 days

- **Day 1-14: shadow.** Pair with Patrick on every P0 and P1 for two weeks. Read the operational runbooks (`docs/runbooks/`). Trace one patient-triage end-to-end in your head. Run the deploy checklist on a real PR.
- **Day 15-45: own the on-call.** Take the first on-call shift. Patrick stays available as backup for 30 days but your name is on the pager. Ship 2-3 small changes to prod via the normal PR flow.
- **Day 45-90: own a feature.** Pick a workstream from the backlog (candidates right now: HealthLink EDI onboarding completion, GP PMS phase 7 enrolments, provider-tasks inbox v2, triage-agent tier 2 draft-mode fixer). Scope it, ship it, document it.

After 90 days you are the person who owns the health of the system day to day. Patrick moves back to the roles only he can do (founder, CMO, clinician, head of product).

## What the tech looks like

- **Frontend:** React 18 + Vite. Patient and provider surfaces are the same SPA with route-gated flows. Styling is mostly inline-style objects (we are not fighting a design system; opinionated minimalism works).
- **Backend:** Vercel serverless functions in a single lazy-loaded handler. 200+ routes, all admin-gated with a shared auth helper. Service-role Supabase client for anything behind auth.
- **Database:** Supabase (Postgres) in ap-southeast-2. RLS on every PHI table. pg_cron for scheduled work. Immutable 7-year S3 Object Lock backup.
- **AI:** AWS Bedrock (Claude Sonnet 4.6 / Haiku 4.5, BAA-covered). AWS Transcribe for scribing. Deepgram as a legacy path, being rotated out.
- **Realtime:** LiveKit Cloud for video + audio, Supabase Broadcast for chat.
- **Secrets:** Vercel env vars, with a staging alias pattern. Rotating quarterly where feasible.
- **Deploy:** Vercel preview branches, promotion-to-prod via dashboard. No GitHub Actions deploys yet (the deploy checklist is manual today).
- **Monitoring:** Blacklock annual pen test, triage agent shadow mode now, Cloudflare Zero Trust on /admin, custom audit_logs append-only. No Datadog, no PagerDuty, no Honeycomb — intentional minimalism, not neglect.

If any of the above makes you want to rebuild it from scratch on day 1, this role is not for you. If you can live with "it works, it is regulated, we add the next layer when there is a clear reason", we will get along.

## What we need you to be good at

- **Shipping safe changes in a regulated codebase.** Patient-safety guardrails matter more than velocity. You should be able to read a PR, see a missed edge case, and send it back without ceremony.
- **PostgreSQL + Supabase at a competent level.** You can read a slow query plan, write a migration that does not corrupt data, and understand what RLS is for.
- **Node + modern React.** You do not need React Server Components experience, but you should know what an effect hook race looks like and how to avoid shipping one.
- **AWS at a working level.** SES, SNS, S3, IAM policies. You do not need to be a certified solutions architect, but you should be comfortable reading a CloudWatch log and knowing when to ask for help.
- **Writing clear English in PR descriptions, incident reports, and runbooks.** This is on-par with coding ability for our size. New runbooks are written by the person whose feature triggered the need for them.
- **Being honest about what you do not know.** "I have never shipped a health-data integration, but I have read HIPC Rule 9 and here is what I think it means" is a better answer than confident fiction.

## What would be a bonus

- NZ healthcare experience (HNZ, HPI, NHI, ACC, HealthLink, HL7 v2, FHIR).
- AWS BAA / HIPAA / HISO 10029 compliance experience.
- rPPG / remote vitals / signal processing (we do this; the model is in the repo).
- Prior startup first-engineer experience.
- Having been on-call for a patient-facing system before.

## What you should NOT expect

- A design system, a QA team, a product manager, a design review process. There is one engineer, who is also the clinician and founder. You help us pick the first of these when we are ready.
- A GitHub Actions CI pipeline that enforces everything. The deploy checklist is a markdown file today. We will build the automation together.
- Clean architecture everywhere. There are 500 completed tasks worth of trade-offs in this codebase; some are elegant, some are pragmatic, a few are embarrassing. We will fix them one at a time, not in a rewrite.
- A clear career ladder. We have not written one. We will when it matters, with you.

## Compensation details

- NZ$150,000 to NZ$180,000 base, as a contractor or employee at your preference. Payroll fully covered either way.
- Equity: a serious conversation after a 3-month trial, not before. Tere has not raised institutional capital. We will share the current cap table at that point so the numbers are honest.
- Benefits: KiwiSaver employer contribution (standard), PI insurance covered, laptop and monitor allowance, $500 annual learning budget (books, courses, conferences that help the role).
- Fully remote, your hours. Overlap with NZ business hours when the on-call rotation demands it.

## How to apply

Email **patrick@terehealth.co.nz** with:

1. A short note — plain text email, not a cover letter. Tell us who you are, what you have shipped that you are proud of, and what bothers you about healthcare software today.
2. CV or LinkedIn or GitHub. Links are fine, we will read them.
3. One concrete example of a production incident you handled. What broke, what you did, what you learned, what you would do differently.

We reply within 5 working days. The process is:

1. 45-minute video chat with Patrick. Mostly about the real work.
2. A take-home: we send you a self-contained 2-4 hour problem that mirrors something real we shipped. You produce a PR-style response. Paid at your target hourly rate.
3. 90-minute walkthrough of your take-home with Patrick plus a sanity-check call with Justin for the operational side.
4. Reference checks.
5. Offer.

End-to-end is 2-3 weeks assuming you have the cycles.

---

*Tere Health Ltd | NZBN 9429053723413 | HPI-O G11238-E | AWS Sydney BAA-covered hosting*
