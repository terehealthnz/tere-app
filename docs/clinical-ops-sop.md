# Tere Health — Clinical Ops SOP

**Version:** 1.0
**Date:** 2026-12-07
**Audience:** First-tier clinical-ops / support person (part-time, remote). Day-one reference.
**Owner:** Founder until first hire lands and takes ownership.

---

## What this role is for

Most support tickets at Tere are not engineering problems. They are:

- A provider forgot their PIN or lost their phone and cannot do MFA.
- A patient paid but the consult did not light up in the queue.
- A pharmacy says they never got the prescription.
- A GP asks who at Tere saw their patient and when.
- An ACC case manager wants a copy of a consult note bundle.
- A new employer wants to be set up for the `/work/<slug>` flow.

Tier-1 clinical ops resolves these from the Admin UI without touching code, SQL, or waking Patrick. Anything that escalates past this document goes to the on-call engineer (currently Patrick, future first tech hire).

## What this role is NOT for

- Clinical decisions (prescribing, diagnosis, triage overrides) — those stay with the duty clinician.
- Writing code or SQL — if a ticket requires either, escalate.
- Approving refunds > $200 or any ACC claim adjustment — escalate.
- Anything involving a patient-safety event (missed consult, wrong Rx, deceased patient flagged late) — follow `docs/incident-response-plan.md` immediately, do not sit on it.

## Starting the shift (daily)

1. Log in to admin.terehealth.co.nz with your provider email + PIN + MFA.
2. Open four tabs:
   - Admin → **Queue** (what's live right now)
   - Admin → **Messages** (incoming support tickets)
   - Admin → **Audit** (search by email / NHI when debugging a ticket)
   - Slack / email inbox (incoming tickets from outside the app)
3. Scan the on-call sweep + triage agent channel in Slack for anything the bots flagged overnight.
4. Scan Supabase / Vercel status pages (bookmarks in your 1Password Ops vault).

## Standard procedures

### SOP-01: Provider cannot log in

**When:** a clinician texts / Slacks / emails saying their login is not working.

**Steps:**

1. Confirm their identity by voice or video (do NOT act on a text alone — social engineering vector).
2. Find their record: Admin → Providers → search by email.
3. Check: `is_active=true`, `locked_until` is in the past or null, `mfa_enrolled_at` is populated.
4. If **locked out from too many wrong PIN attempts** (brute-force lockout): click "Unlock" button. Verify with them their PIN is one they remember; if not, continue to #5.
5. If **PIN forgotten**: click "Send password reset" button on the edit modal. They get a one-time magic link email, set a new PIN, log in.
6. If **MFA / phone replaced**: reset their TOTP (click "Reset MFA" button — feature TBC, for now escalate).
7. If **email not arriving**: open `docs/runbooks/email-not-delivering.md`.

**Verify:** they confirm they are logged in and can see the queue.
**Audit:** your actions on the provider row are audit-logged automatically; no additional action needed.
**Escalate when:** multiple providers are locked out simultaneously (auth outage), or when the reset email is not delivering to anyone.

**Full diagnostic:** `docs/runbooks/provider-cant-login.md`.

### SOP-02: Patient paid but their consult is not in the queue

**When:** a patient reports they completed payment but the consult is not showing up for them (stuck at "waiting for doctor") or a provider says they never saw it.

**Steps:**

1. Admin → Audit → search by patient email → find the most recent `payment_authorised` or `payment_captured` event.
2. From the audit row's metadata, get the consultation ID.
3. Admin → Consults → open that consult:
   - Check `status`. Expected: `waiting`. If `draft` → payment did not fully settle (SOP-03). If `in_progress` or `completed` → it already went through, there is no actual problem.
4. Check `in_waiting_room` is true. If false, flip it via the "Push to queue" button on the admin consult card.
5. Tell the patient to refresh their browser; they should see the queue card.

**Verify:** patient confirms they see "A clinician will be with you shortly" on their screen. Provider queue shows the row.
**Escalate when:** multiple patients in the last hour are stuck in the same state (prod-wide payment issue).

**Full diagnostic:** `docs/runbooks/payment-not-completing.md`.

### SOP-03: Patient paid but consult still on draft status

**When:** audit shows `payment_authorised` but `consultations.payment_status='draft'`. FPRN race from Windcave.

**Steps:**

1. In the Windcave dashboard (1Password → Tere Ops → Windcave), find the transaction by date / card last 4 / amount. Confirm it shows "Approved" at Windcave.
2. If Windcave says approved, come back to Admin → Consults → open the consult and click "Mark payment captured" (admin-only button).
3. Flip the patient into the queue (SOP-02 step 4).

**Verify:** patient sees the queue card. Provider gets the new-consult alert.
**Escalate when:** more than 3 consults need this manual fix in a day (systemic FPRN issue — notify Patrick).

### SOP-04: Resend a prescription to a different pharmacy

**When:** patient calls saying their Rx was sent to the wrong pharmacy, or the pharmacy never received it.

**Steps:**

1. Admin → Consults → find the completed consult (by patient email + date).
2. Open the "Prescriptions" tab on the consult card.
3. Click the per-prescription "Change pharmacy" button (shipped as task #113).
4. Pick the new pharmacy from the dropdown (filterable by name / suburb). If the pharmacy is not listed, add it via Admin → Pharmacies → New pharmacy.
5. Click "Resend". The system emails / faxes the PDF to the new destination.
6. Confirm with the patient that the pharmacy name you just picked is the correct one BEFORE hitting resend.

**Verify:** Admin → Audit → check for a fresh `prescription_sent` event with the new pharmacy ID.
**Escalate when:** the PDF is not generating (upstream builder error — see `docs/runbooks/email-not-delivering.md`).

### SOP-05: Missed consult (patient waited > 30 min, no clinician showed up)

**When:** patient reports they waited and gave up, or on-call sweep flagged it after the fact.

**P0 — handle this first.**

**Steps:**

1. Call the patient on their mobile (number is on the consult card). Apologise, confirm they are safe.
2. If they are symptom-free and willing to retry, re-queue them. If they are unwell, escalate to the current on-call clinician immediately AND tell them to call 111 if symptoms are serious.
3. Admin → Audit → find the consult; log a note using "Add admin note" with what happened + outcome of the call.
4. Open an entry in `docs/incidents/` for the day with the consult ID, duration of the miss, and resolution. Even if it was 10 minutes, log it — pattern matters.
5. Check `docs/runbooks/oncall-sms-not-firing.md` for the technical investigation. Run the first-5-minute checks.

**Verify:** patient is reached, logged, and either rebooked or safely closed out.
**Escalate always:** this is a patient-safety event per `docs/incident-response-plan.md`. Notify Patrick same-day regardless of fix status.

### SOP-06: Set up a new employer for /work/<slug>

**When:** a company (fishing co-op, farm, rest home) wants to put their workers through the employer-paid flow.

**Steps:**

1. Confirm with Justin / Patrick that pricing and contract are signed (do not set this up based on a verbal ask — it skips payment).
2. Admin → Employers → Create.
3. Fill: company name, billing email, usage cap (per week, per month, or total), fee tier (`employee`), and the slug (short, lowercase, no spaces — this becomes `terehealth.co.nz/work/<slug>`).
4. Save. Test the slug yourself in an incognito window: `terehealth.co.nz/work/<slug>` should load the employer-branded intake (not the payment gate).
5. Send the slug URL to the employer contact with a brief "here's your URL" note.

**Verify:** slug loads, skips payment, lands in triage as expected.
**Escalate when:** usage cap logic looks wrong (patients being blocked when they shouldn't be, or going through free when the cap is hit).

### SOP-07: Send a patient their consult records

**When:** a patient asks for a copy of their consult note, prescription, or full medical record.

**Steps:**

1. Confirm identity: call or video the patient, verify DOB + email + one other detail. Do NOT send records on an email request alone.
2. Admin → Patients → open their record.
3. For one consult: click the consult → "Download consult PDF" or "Email patient their copy".
4. For a full record: click "Section 22F Bundle export" (admin-only, elevated action — requires reason-for-access entered, task #117 pattern).
5. Log in the Patient Access History for that patient (auto-logged once you use the export button).

**Verify:** patient receives the PDF; sender shows `patient@terehealth.co.nz` (or the "records" sender if we have one).
**Escalate when:** they ask for records about someone else (next of kin, parent of a child — special safeguarding and consent considerations apply, see `docs/runbooks/_safeguarding.md` — TODO stub).

### SOP-08: ACC case manager asks for a consult bundle

**When:** an ACC case manager emails asking for "all documentation related to claim ZXXXXXX".

**Steps:**

1. Confirm the case manager's identity: email domain is `@acc.co.nz`, request matches the format in `docs/regulatory/`.
2. Admin → ACC → search by claim number.
3. Click "Generate ACC audit bundle" (task #332). This produces a signed PDF with:
   - ACC45 copy
   - All consult notes under that claim
   - Rehab plan if present
   - Outcome measures
   - Case-manager comms history
4. Download the PDF, reply to the case manager with the PDF attached.
5. The bundle download is audit-logged automatically (no additional action needed).

**Verify:** case manager confirms receipt.
**Escalate when:** the claim has sensitive flags (deceased patient, HDC complaint linked) — Patrick reviews before you send.

### SOP-09: GP asks who at Tere saw their patient

**When:** a GP emails asking for the consult note or just the fact that their enrolled patient was seen.

**Steps:**

1. If the patient has set a continuity GP in triage AND consent to share, we auto-send the GP letter (task #466). First check if the GP already received it (Admin → Audit → search patient → look for `gp_letter_sent`).
2. If not yet sent, or GP needs a copy: Admin → Consults → open the consult → click "Resend GP letter".
3. If the GP is new to Tere, add them to the GP directory if we have one (otherwise ad-hoc email send is fine).

**Verify:** audit log shows a fresh `gp_letter_sent` event.
**Escalate when:** the patient has `share_with_gp=false` on the consult — do NOT send. Email the GP back explaining consent limits; forward the thread to Patrick.

### SOP-10: Pharmacy says the Rx did not arrive

**When:** a pharmacy phones / emails saying they never got a prescription Tere said was sent.

**Steps:**

1. Admin → Consults → find the consult with the Rx.
2. Check Admin → Audit for `prescription_sent` events with the pharmacy ID. Confirm which channel (email or fax).
3. **If email:** check `docs/runbooks/email-not-delivering.md`. Most likely the pharmacy inbox put it in spam or the address has a typo.
4. **If fax:** check the Telnyx dashboard for the outbound fax status. If "failed" and the number is right, retry.
5. Resend via the Admin UI "Resend prescription" button to the correct channel.

**Verify:** pharmacy confirms receipt.
**Escalate when:** the pharmacy's primary channel is faxing and our fax number is not activated yet (task #184 — Telnyx activation pending).

### SOP-11: Patient refund request

**When:** patient asks for a refund (consult cancelled, no-show from our end, duplicate charge).

**Steps:**

1. Confirm the reason with the patient. Reasonable grounds for refund:
   - Our clinician did not show (missed consult — always refund).
   - Patient paid twice (duplicate charge).
   - Patient was eligible for employer-paid or employee-paid but was charged full tier by mistake.
2. For refunds under $100 — proceed. For refunds over $100 — escalate to Patrick first.
3. Windcave dashboard → Transactions → find the transaction → "Refund" button. Partial or full as appropriate.
4. In Tere Admin → mark the consult `refunded=true` and note the reason in admin notes.
5. Email the patient confirmation of the refund (template: "Your refund of $X has been processed and will appear on your statement within 3-5 business days").

**Verify:** Windcave transaction shows "Refunded"; patient confirms.
**Escalate when:** the reason is patient dissatisfaction with clinical care — that is a HDC Right 10 complaint, not just a refund. Follow `docs/regulatory/` for the complaint workflow.

## When in doubt — escalate

The escalation chain:

1. **First dev hire on-call** (when they exist). Via Slack `#tere-ops-oncall` channel.
2. **Patrick** (founder). Via Slack mention OR SMS if after 20:00 NZT.
3. **Rachel Thomas** (supervisor) for any clinical-governance ambiguity, even if the technical fix is clear.

**Do not sit on a ticket for > 2 hours without either resolving it or escalating.** Especially patient-safety ones.

## Things you will need access to on day one

Confirm with Patrick during onboarding that you have:

- Provider account with admin role in Tere, MFA enrolled.
- 1Password Ops vault access (shared vault for third-party dashboards).
- Access to Windcave dashboard (read + refund permissions).
- Access to Telnyx dashboard (read).
- Access to Slack `#tere-ops-oncall`, `#tere-ops-triage` channels.
- Email forwarding set up so support tickets land in a shared inbox, not just Patrick's.
- A copy of this document bookmarked + `docs/runbooks/README.md` bookmarked.
- The founder's and Justin's mobile numbers in your phone.

## Things that are NOT in this SOP (yet)

Future additions as patterns emerge:

- Adding a new pharmacy to the directory (currently part of SOP-04; may need its own entry).
- Handling an inbound fax that lands in the Admin Fax Inbox.
- Backfilling vitals after a failed capture.
- Supervisor-countersign workflow when Dr Rachel is unavailable.
- International-tier patient payment issues (card from outside AU/NZ).

Add new SOPs as they repeat. Three identical tickets = write an SOP.
