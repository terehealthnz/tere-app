# Runbook — Patient payment not completing

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P0 (revenue-blocking, patient abandonment)
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

A patient at the Payment step of the triage flow either:

- Sees the Windcave HPP spinner forever and the page never returns.
- Gets "card declined" on a card they say usually works.
- Submits payment and the waiting-room page does not advance.

They will typically report it via the support contact form, by replying to the automated email, or (worst case) by giving up and calling the clinic phone.

## Who sees it first

Patient, within 2 minutes of trying to pay. If multiple patients in a short window, the SES "bounce" or Vercel error-rate alert will fire shortly after.

## First 5 minutes

1. **Confirm it is prod-wide, not single-patient.** Open Vercel → Tere project → Functions → `/api/windcave-create-session` and `/api/windcave-fprn`. Last-hour error rate under 5%? → single patient. Over 20%? → prod-wide, treat as outage.

2. **Check the Windcave dashboard.** 1Password → Tere Ops → Windcave REST. Log in, go to Transactions. Are recent transactions going through at all, or all declined / errored? If zero traffic reached Windcave in the last 15 minutes, the failure is on our side (step 3). If they are hitting Windcave and being declined, step 4.

3. **Check Vercel env + feature flag.** `use_windcave` flag must be `true` in the `feature_flags` table:
   ```sql
   SELECT key, enabled, updated_at FROM feature_flags WHERE key = 'use_windcave';
   ```
   Confirm Vercel env has these set (do not reveal values):
   `WINDCAVE_USERNAME`, `WINDCAVE_API_KEY`, `WINDCAVE_HPP_URL`.

4. **Check the consultation row.** The patient-support ticket should include the consult ID or email. Pull:
   ```sql
   SELECT id, status, payment_status, payment_test_mode, patient_email,
          windcave_session_id, created_at, updated_at
   FROM consultations
   WHERE patient_email = '<email>'
   ORDER BY created_at DESC LIMIT 5;
   ```
   Expected healthy path: `status='waiting'`, `payment_status='authorised'` or `'captured'`. If stuck on `payment_status='draft'` with a `windcave_session_id` populated, it is the FPRN race (cause #2 below).

## Common root causes (ranked by prior frequency)

### 1. Windcave FPRN never fired or arrived after Vercel function timeout

**Symptom detail:** `payment_status='draft'`, `windcave_session_id` is set, patient says they definitely entered card details and saw "approved".

**Fix:** Manually mark the consult paid after verifying Windcave side.
```sql
-- First verify Windcave has the transaction as approved, then:
UPDATE consultations
SET payment_status = 'captured',
    payment_captured_at = NOW(),
    status = 'waiting'
WHERE id = '<consult_id>'
  AND payment_status = 'draft';
```
Then push the patient into the queue:
```sql
UPDATE consultations SET in_waiting_room = true WHERE id = '<consult_id>';
```

**Verify:** patient refreshes browser, sees the waiting-room card. Provider queue lights up.

**Prior incident:** P0 2026-11-?? (task #524) — draft status until FPRN approves shipped as the systemic fix.

### 2. Windcave credentials rotated or expired

**Symptom detail:** every transaction fails with "authentication failed" in Vercel function logs. Zero transactions reach Windcave dashboard.

**Fix:** Windcave dashboard → API users → verify `TereHealth_Rest` is enabled, rotate key if needed, update Vercel env vars, redeploy (`vercel --prod` or promote latest in dashboard).

**Verify:** fire a $0.10 test-mode payment (see `docs/runbooks/_test-mode-payment.md` — TODO stub) end-to-end.

### 3. Patient on international card that Windcave is blocking

**Symptom detail:** single patient, card from outside AU/NZ, Windcave returns "declined".

**Fix:** not a prod issue — this is per-patient. Point patient at the International $100 tier flow if eligible, or manual Stripe invoice for one-offs. Add to "declined international cards" tracker (task TBC).

### 4. CSP frame-src blocked

**Symptom detail:** patient's browser console shows `Refused to frame '...windcave...'`, Windcave HPP never renders. Rare unless `vercel.json` was changed recently.

**Fix:** verify `frame-src 'self' https://*.windcave.com https://sec.windcave.com` in `vercel.json`. Previously shipped as fix for the 2026-?? P0 (task #525).

## Escalation

Page the founder if:

- Prod-wide failure and no root cause match within 15 minutes.
- Any need to rotate Windcave credentials (requires 2-person change).
- More than 3 consults need manual DB fixes — likely a systemic issue, not isolated.

## Prevention / monitoring

- 5-minute Vercel function-error-rate alert on `/api/windcave-*` endpoints.
- Weekly $0.10 test-mode canary (automated Playwright script, task TBC).
- Daily SQL check for consults stuck on `payment_status='draft'` > 10 minutes (admin UI badge).
