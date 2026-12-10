# Runbook — AI scribe transcript empty or missing

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P1 (consult already happened; the provider still has to write notes manually, no acute patient-safety impact but material productivity loss and lost clinical detail)
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

Provider ends the call and opens the Notes modal. Transcript panel is empty, or has only one side of the conversation (provider but not patient, or vice versa), or has gibberish / wrong-language text. Draft SOAP note from Bedrock is missing or built from almost nothing.

## Who sees it first

Provider, at the end of a consult when they hit Complete Encounter and the Notes modal opens. Sometimes caught earlier if the live subtitle panel never shows any text during the call.

## First 5 minutes

1. **Confirm which scribe path the call used.** There are two, gated by the `scribe_agent_enabled` feature flag:
   - **Flag ON:** server-side agent on Fly.io (tere-scribe-agent) subscribed to the LiveKit room, pushed audio through AWS Transcribe ap-southeast-2.
   - **Flag OFF:** client-side MediaRecorder on the provider's browser, uploaded chunks to our Transcribe pipeline.

   Query:
   ```sql
   SELECT key, enabled FROM feature_flags WHERE key = 'scribe_agent_enabled';
   ```

2. **Pull the consult and its transcript source.**
   ```sql
   SELECT id, status, transcript_source,
          LENGTH(transcript_text) AS transcript_len,
          LEFT(transcript_text, 200) AS transcript_preview,
          ai_note IS NOT NULL AS has_note,
          updated_at
   FROM consultations
   WHERE id = '<consult_id>';
   ```
   - `transcript_source='agent'` + `transcript_len=0` → agent path failed. Cause #1 or #2.
   - `transcript_source='client'` + `transcript_len=0` → client MediaRecorder failed. Cause #3 or #4.
   - `transcript_source=NULL` → nothing was ever wired up. Cause #5.

3. **If agent path, check Fly.io.** `fly status --app tere-scribe-agent` (or Fly dashboard). Confirm the app is running, the LiveKit dispatch logs show the consult's room name within a few seconds of consult start.

## Common root causes (ranked by prior frequency)

### 1. Fly.io scribe-agent machine stopped

**Symptom detail:** flag ON, `transcript_source='agent'`, zero transcript. Fly status shows 0 running machines (auto-stopped due to idle, or crashed).

**Fix:**
```bash
fly status --app tere-scribe-agent
fly machine list --app tere-scribe-agent
fly machine start <id> --app tere-scribe-agent
# Or scale it:
fly scale count 1 --app tere-scribe-agent
```
Verify the agent reconnects to LiveKit by watching logs for a fresh dispatch.

**Prior incident:** none yet in prod (service launched 2026-11-??, task #670).

### 2. LiveKit agent dispatch did not fire

**Symptom detail:** flag ON, Fly running, agent logs show no dispatch for this room. Means either `/api/_initiate-call.js` or `/api/_make-call.js` did not call `agentDispatch`.

**Fix:** verify the dispatch call still exists in both initiate-call and make-call (tasks #673, #674). Grep:
```bash
grep -rn "agentDispatch" api/
```
If missing or guarded by a stale check, add back. Workaround for the current consult: nothing — call is over, transcript is lost.

### 3. iOS MediaRecorder MIME type failure (provider is on iPad/iPhone for the call)

**Symptom detail:** flag OFF, provider was on iOS, transcript empty. MediaRecorder('audio/webm') throws silently on iOS Safari (memory flag [[feedback-tere-scribe-mobile-mime]]).

**Fix:** code should probe audio/mp4 fallback. If regressed, re-add the probe. Workaround: tell provider to use desktop for consults until fixed.

### 4. AWS Transcribe ap-southeast-2 outage or quota

**Symptom detail:** transcript rows for ALL consults in the last window are empty. AWS Health dashboard shows an incident.

**Fix:** if it's AWS-side, nothing to do except wait. If it's quota, request an increase. Verify we did not silently exceed concurrent-stream limits (unlikely at current volume).

### 5. `scribe_agent_enabled` flag toggled accidentally

**Symptom detail:** recent consults all have `transcript_source=NULL` or inconsistent. Flag was flipped mid-day and the client path was not falling back cleanly.

**Fix:** decide which path you want, set the flag, verify one test consult end-to-end before closing the ticket.

### 6. Scribe subscribed too late (late-joiner bug)

**Symptom detail:** transcript starts mid-way through the call. First minute of audio is missing.

**Fix:** this was task #598, should already be fixed. If regressed, the agent is not subscribing to patient audio at room-join time.

## Escalation

Page the founder if:

- All consults in the last hour show empty transcripts (prod-wide, likely AWS or Fly).
- You need to restart the Fly agent and `fly deploy` has not been documented in `docs/runbooks/_fly-scribe-redeploy.md` (TODO).
- Transcript rows contain PHI that leaked across consults (serious bug, treat as a security incident).

## Prevention / monitoring

- 10-minute Fly.io healthcheck on `tere-scribe-agent`.
- Daily SQL check: ratio of `transcript_len > 100` to total completed consults in last 24h. Alert if < 90%.
- Weekly audit sample: pick 3 random completed consults, open their transcripts, verify they are coherent English (not gibberish from a Transcribe model mix-up).
