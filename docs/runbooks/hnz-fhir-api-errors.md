# Runbook — HNZ FHIR API (NHI / HPI) errors

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P1 (consult can still proceed without NHI / HPI verification; clinical risk is elevated but not blocking)
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

A provider or admin uses the NHI Lookup or HPI picker and either:

- Gets a red error chip instead of the patient resource.
- Sees a 403 or 500 from `/api/nhi` or `/api/hpi`.
- Sees "NHI not found" for an NHI they know is valid.
- Gets `rate_limit_retries=3` in the response payload (means HNZ throttled us past the retry cap).

Same runbook covers both NHI and HPI since they share the HIP AWS Gateway.

## Who sees it first

Provider at consult start (NHI confirmation), or admin using the NHI Lookup panel for a manual verification, or the patient-triage `$match` flow silently failing (telemetry only).

## First 5 minutes

1. **Confirm it is HNZ-side, not ours.** Hit the ping endpoint (only works if `NHI_DIAG_ENABLED=true` in Vercel — may need temporary flip):
   ```bash
   curl -sS "https://terehealth.co.nz/api/nhi?action=ping" -H "cookie: <admin-cookie>"
   ```
   All `true` → env vars present, token endpoint reachable. All `false` → our config.

2. **Pull recent NHI audit rows.**
   ```sql
   SELECT created_at, event_type, metadata->>'status' AS status,
          metadata->>'rate_limit_retries' AS retries,
          metadata->>'error' AS error
   FROM audit_logs
   WHERE event_type LIKE 'nhi_%'
     AND created_at > NOW() - INTERVAL '30 minutes'
   ORDER BY created_at DESC LIMIT 20;
   ```
   - All `status=403` → OAuth scope issue. Cause #1.
   - Mix of `status=200` and `status=429` → HNZ throttling. Cause #4.
   - `status=500` with error text → look at the message. Cause #2 or #3.
   - All `status=404` for valid NHIs → probably not a real failure, just the queried NHIs do not exist in UAT/prod that was pointed at.

3. **Check HNZ Digital Services Hub for incidents.** [https://digital.health.nz/](https://digital.health.nz/) → Service status. HNZ posts outages here. If they are mid-incident, nothing to do except wait and chase them.

## Common root causes (ranked by prior frequency)

### 1. OAuth token endpoint 403 (scope mismatch or app ID revoked)

**Symptom detail:** every NHI call fails with 403 "Invalid key=value pair in Authorization header" or similar. `/api/nhi?action=token_probe` returns `ok=false`.

**Fix:** verify Vercel env has:
- `NHI_TOKEN_URL` (KeyCloak token endpoint)
- `NHI_CLIENT_ID` (should be `8011eb1c-c62e-48db-a0bc-2deb70f67772`)
- `NHI_CLIENT_SECRET`
- `NHI_SCOPES` (should be `Patient.r Patient.s Patient.v`)

If scope string is wrong, the Bearer token issued will not be accepted for Patient-level operations. Prior incident: 2026-09-?? Match and Validate 403 (task #532), fixed by header formatting.

Workaround: no manual patient NHI confirmation until fixed. Consults can still proceed, provider documents in notes.

### 2. HIP AWS Gateway down

**Symptom detail:** all calls 502 / 504 / connection refused. `token_probe` succeeds (token endpoint is on a different box) but FHIR endpoint fails.

**Fix:** HNZ-side. Subscribe to [HIP incidents](https://digital.health.nz/) and wait. Notify operations channel + the Noel Babu thread if you have active compliance work in flight.

### 3. x-api-key or correlation-id header dropped by a proxy

**Symptom detail:** calls 400 "missing required header x-api-key". Cause: a middleware or env change removed the header.

**Fix:** verify `api/_nhi.js` fhirCall() is setting `X-Api-Key: CLIENT_ID` on every request. Deploy fix if regressed.

### 4. We blew past the 429 retry cap

**Symptom detail:** response payloads show `rate_limit_retries=3`, HNZ is throttling us. Likely a compliance test run went too hot, or a cron is hammering the endpoint.

**Fix:** stop the hammering source. Current retry cap is 3 with exponential backoff (1s → 2s → 4s). If it is a legitimate traffic spike, raise with HNZ to request a higher per-org rate limit. Memory flag [[project-tere-nhi-compliance-review]] has Noel Babu as the contact for this conversation.

### 5. NHI_DIAG_ENABLED flipped off after compliance submission

**Symptom detail:** admin NHI compliance panel shows "Not found" or 404 on diagnostic actions (ping, token_probe, compliance_pack), but normal NHI lookups work fine.

**Fix:** by design — after submission to HNZ we lock down diagnostics (task #257 pattern, task #531 pending for NHI). If you need to re-enable temporarily for a reviewer question, flip `NHI_DIAG_ENABLED=true` in Vercel, use it, flip back same day.

### 6. HPI-O or App ID revoked by HNZ (unlikely but include)

**Symptom detail:** very specific 401 or 403 from both NHI and HPI simultaneously. Would almost always be preceded by an email from HNZ.

**Fix:** contact HNZ immediately (HI_Provider@tewhatuora.govt.nz or the Shebi / Noel threads). Nothing to do code-side.

## Escalation

Page the founder if:

- All NHI/HPI calls failing for more than 15 minutes and root cause unknown.
- Any suggestion from HNZ or the diagnostic panel that our App ID (`HSAPP0404`) or HPI-O (`G11238-E`) may be suspended.
- A compliance test run is in flight (task #529 or similar) and the failures are blocking it.

## Prevention / monitoring

- 10-minute alert on `/api/nhi` and `/api/hpi` 5xx rate > 10%.
- Daily canary: fire one GET Patient against a known-good HNZ test NHI (ZJS7596 Jamie Maraka) and confirm 200.
- Subscribe to HNZ service status RSS / email for HIP incidents.
- [[project-tere-nhi-compliance-submitted]] and [[project-tere-hpi-uat]] memory files for the live contacts at HNZ.
