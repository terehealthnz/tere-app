# Runbook — {short symptom description}

**Version:** 1.0
**Date:** YYYY-MM-DD
**Severity:** P0 | P1 | P2
**Audience:** First-line on-call.
**Owner:** {name of person responsible for keeping this runbook current}

---

## Symptom

What the on-call will actually see or be told. Describe it in the words a clinical-ops person or a patient would use, not in internal jargon.

## Who sees it first

Who is likely to report this, through which channel, within what time frame of the actual failure.

## First 5 minutes

Copy-paste commands or exact UI click paths to confirm the problem is real and scope it.

1. Check X in Y dashboard.
2. Run this SQL:
   ```sql
   SELECT ... FROM ... WHERE ...;
   ```
3. Hit this URL in an incognito window: ...
4. If the above returns (expected safe result), close the ticket. Otherwise continue below.

## Common root causes (ranked by prior frequency)

### 1. {most common root cause}

**Symptom detail:** how you can tell it is this specific cause.
**Fix:** step-by-step. Include env var names, flag names, SQL, migration IDs.
**Verify:** how to confirm the fix landed and the user is unblocked.
**Prior incident:** link to postmortem in `docs/incidents/` if one exists.

### 2. {next most common}

...

### 3. {less common, include in case}

...

## Escalation

When to page the founder (currently: Patrick, +64 ... on SNS / Telnyx):

- If root cause does not match any of the above AND symptom persists after 15 minutes.
- If the fix requires a production secret change, a migration, or a deploy rollback that is not covered by `docs/rollback-runbook.md`.
- Any ambiguity about whether this is a HIPC Rule 9 notifiable event. When in doubt, escalate.

## Prevention / monitoring

- What alert, test, or canary would have caught this earlier.
- What runbook update or code change could prevent recurrence.
- Task ID (if any) tracking the prevention work.
