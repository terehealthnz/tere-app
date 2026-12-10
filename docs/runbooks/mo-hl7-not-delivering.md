# Runbook — Medical-Objects HL7 messages not delivering

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P1 outbound (GP letters queued but not delivered to GP PMS); P0 inbound sustained (radiology / pathology reports never land, continuity of care at risk)
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

Variants:

- **Outbound:** a GP letter / consult summary was composed and marked sent in Tere, but the receiving GP PMS never received it.
- **Inbound:** a radiology or pathology report that MO should have forwarded to Tere's HPI-O (G11238-E) did not land in the provider inbox.
- **MO queue backlog:** patient or GP reports multiple missing deliveries from a prior window (not just one).
- **Specific GP PMS declines:** one GP (eg. Medtech EVO M32) receives nothing, others are fine.

## Who sees it first

- Outbound: GP phones asking for a letter we claim we sent.
- Inbound: provider or patient notices "no imaging report yet" days after an X-ray was expected.
- Both: the MO Delivery Report email that cron receives from MO (see task #513 — 5 errors in TO_TERE_HEALTH queue on 2026-08-28, still open).

## First 5 minutes

1. **Scope.** Is this one message or many? If many across different recipients → MO-side or our Fly service. If one → specific-recipient or specific-message issue.

2. **Pull the outbound record.**
   ```sql
   SELECT id, consultation_id, recipient_hpi_o, status, sent_at,
          mo_message_id, mo_ack_status, mo_last_error, retries
   FROM mo_outbound
   WHERE consultation_id = '<consult_id>'
     OR recipient_hpi_o = '<hpi-o>'
   ORDER BY sent_at DESC LIMIT 20;
   ```
   - `status='sent'` + `mo_ack_status='AA'` (application accept) → MO took it and the receiving PMS ACKed. Not our problem.
   - `status='sent'` + `mo_ack_status=NULL` → MO took it but no ACK yet. Wait 10 min, then follow up with MO helpdesk.
   - `status='sent'` + `mo_ack_status='AR'` or `'AE'` → receiving PMS rejected. Read `mo_last_error`.
   - `status='queued'` for > 5 min → our Fly service is stuck or down. Jump to cause #2.

3. **Check the Fly service.**
   ```bash
   fly status --app tere-mo
   fly logs --app tere-mo | tail -200
   ```
   App: `tere-mo` (the Fly HL7 bridge running Capricorn Cloud client). Expect `status.running=1` and recent `MSH|...sent` log lines.

4. **For inbound: check the MO Capricorn Cloud test endpoint.** Memory flag [[project-tere-medical-objects]] + task #513 — our queue URL and client cert are at Capricorn Cloud. MO portal shows delivery attempts to our HPI-O.

## Common root causes (ranked)

### 1. Fly MO service stopped or crashed

**Symptom detail:** `fly status --app tere-mo` shows 0 running machines, or recent crash loop in logs. Memory flag [[project-tere-medical-objects]] + task #266 (upload chain + server cert + deploy).

**Fix:** mirrors the scribe runbook pattern (see `docs/runbooks/fly-scribe-redeploy.md`):
```bash
fly machine start <machine-id> --app tere-mo
# Or redeploy:
cd tere-mo/   # NOT the main tere-app repo
fly deploy --app tere-mo
```
Verify: `fly logs --app tere-mo | tail -20` shows MSH / ACK traffic resuming.

### 2. Client certificate expired at Capricorn Cloud

**Symptom detail:** logs show TLS handshake failure. MO rotates / allows us to rotate the cert annually.

**Fix:** regenerate cert on Capricorn Cloud → MO portal → download new chain → upload to Fly volume (task #277 shipped the LE cert pattern). Specifically:
```bash
fly ssh console --app tere-mo
# Inside: replace /mnt/certs/client.pem, /mnt/certs/chain.pem, /mnt/certs/key.pem
# Then restart the Fly machine to pick up new certs
```

Companion memory: `project-tere-medical-objects` has the test endpoint URL + client cert CN + 3 MSH-6 variants.

### 3. Receiving PMS rejected the message (AR / AE ACK)

**Symptom detail:** `mo_ack_status='AR'` (application reject) or `'AE'` (application error). `mo_last_error` contains the reason.

Common causes by error text:
- `Unknown patient` → the receiving GP PMS does not have that NHI enrolled. Likely user error (patient gave wrong GP), not a fix on our side.
- `Invalid MSH` → our message shape broke. Look at recent code changes to the HL7 template.
- `Ack pending timeout` → the PMS is slow but not actively rejecting. Retry via "Resend" on the admin UI; if it keeps timing out, raise with Tony Cruice at MO (case #1058382).

**Fix:** per error — some are user-confirmable (wrong GP), some are code bugs, some are PMS-side.

### 4. Correct message, wrong MSH-6 facility code

**Symptom detail:** messages go through MO but never appear in the receiving PMS. MO delivery report shows `delivered` but the GP never sees them.

**Fix:** memory flag [[project-tere-medical-objects]] lists 3 MSH-6 variants. The receiving PMS might be filtering by facility code. Verify we are sending the right variant for the destination. Task #267/#268 covered the test-client-CN registration.

### 5. MO helpdesk queue backlog (their problem)

**Symptom detail:** task #513 — "5 errors in TO_TERE_HEALTH queue (28/08)". MO sometimes has infrastructure issues on their side.

**Fix:** open a ticket with MO helpdesk. Hannah / Tony / the MO support channel are the right contacts. There is nothing to do code-side.

### 6. MO BDM commercial issue (access rescinded)

**Symptom detail:** very unlikely but worth including. All delivery stops simultaneously AND email from MO says our account is suspended / under review.

**Fix:** contact Paul Gladstone (MO BDM — memory flag [[project-tere-mo-private-only-radiology]]). Not a technical fix.

## Escalation

- Page the founder if outbound has been down > 30 min (prescriptions and GP letters pile up).
- Page the founder immediately if inbound radiology has been missing for a whole day (patient-safety risk).
- For helpdesk tickets, contacts are: `servicedesk@medicalobjects.com` general, Tony Cruice BDM, Paul Gladstone BDM (memory flag [[project-tere-mo-medtech-coverage-2026-12-01]]).

## Prevention / monitoring

- 5-minute Fly healthcheck on `tere-mo` app.
- Daily cron: count `mo_outbound.status='queued'` > 10 min; alert on > 3.
- Weekly: check the MO delivery report email for errors; sweep `mo_ack_status IS NULL` rows > 24h.
- Monthly: inbound sample — pick 5 random radiology reports delivered this month, verify they landed in the right patient chart.
- Memory flags: [[project-tere-medical-objects]], [[project-tere-mo-private-only-radiology]], [[project-tere-mo-medtech-coverage-2026-12-01]].
