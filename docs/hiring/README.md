# Tere Health — Hiring

Open role descriptions and the hiring philosophy that underlies them.

## Open roles

| Role | File | Lead time | Why now |
|---|---|---|---|
| Clinical Operations Coordinator (part-time, remote NZ) | `clinical-ops-coordinator-jd.md` | Weeks | Handles 70% of operational tickets so Patrick stops being first-line support |
| Senior Full-Stack Engineer (first tech hire) | `senior-full-stack-engineer-jd.md` | 2-3 months | Fixes the bus-factor-of-1 on production code; needed before Pegasus and PHO go live at scale |

## Hiring philosophy

- **Honest about tradeoffs.** The JDs tell applicants exactly what is broken, what is missing, and what they would be walking into. We would rather have 3 applicants who understand than 30 who do not.
- **Clinical-ops before more dev.** The first non-founder hire should resolve the biggest bottleneck in operational time, not the biggest technical ambition. For us that is clinical-ops.
- **Senior before junior.** As a solo-founder-tech-shop, we cannot absorb the training overhead of a junior dev. The first tech hire has to own prod without supervision. Juniors come later, when we can mentor them properly.
- **Remote by default, NZ-timezone-aligned.** NZ-resident preferred for employment simplicity and healthcare-regulation understanding. AU residents on contract are considered for the engineering role.
- **Paid trial over interview whiteboarding.** For both roles the final stage is paid work on something representative. For clinical-ops a 2-hour live shift. For engineering a take-home scoped to 2-4 hours at target hourly rate. We pay. If you turn down the offer, we both know what we were getting into.

## Order of hire

1. **Clinical-ops** first. Lower cost, faster lead time, unblocks founder's inbox. Target: hired by end of February 2027.
2. **Senior full-stack engineer** second. Longer lead time, higher cost, but higher impact on bus-factor. Target: signed by mid-February, started early March 2027.
3. **Clinical-ops full-time or second coordinator** third. Trigger when volume demands it (consistent > 25 hours per week for the first one).
4. **Junior or mid-level engineer** fourth. Not until the senior engineer is bedded in and can mentor properly.
5. **CTO-equivalent** never, until we are a much larger team. A CTO without a team is a strategy-slide generator.

## Where to post

- **LinkedIn** (both roles): Patrick's personal post + company page.
- **Seek.co.nz** (both roles): paid listing.
- **nurse.org.nz** (clinical-ops): paid listing (we already use this, task #212).
- **Reactiflux / dev.to / Hacker News "Who's Hiring"** (engineer role): free, focused dev audience.
- **NZ Tech Slack, Rangatahi Tech, Kamanawa (iwi-affiliated tech networks)** (engineer role): free, relationship-based.
- **Direct outreach**: Patrick personally pings known-strong candidates in his network. Highest conversion.

## Companion documents

- `docs/clinical-ops-sop.md` — the operating procedures the clinical-ops person inherits on day one.
- `docs/runbooks/README.md` — the operational runbook catalog the engineer inherits on day one.
- `docs/deploy-checklist.md` — the change-management checklist that becomes mandatory with two humans.
- `docs/access-audit.md` — the access-delegation list that drives the day-one 1Password + AWS IAM onboarding.
