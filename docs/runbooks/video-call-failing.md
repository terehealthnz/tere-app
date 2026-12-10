# Runbook — Video / audio call not working

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P0 (patient and provider cannot conduct the consult; the whole product stops)
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

A patient-provider consultation cannot complete the call. Variants:

- Provider clicks "Start call" and the LiveKit panel never mounts.
- Call connects but patient sees "waiting for doctor to join" forever even though the provider is in-room.
- Call connects but one side has no audio or no video.
- Video connects but subtitles / live transcript never appears.
- Patient's camera never releases after vitals, so the call starts with a camera-in-use error (memory flag [[task #596]]).
- "Camera lockout" error on retry of a call (memory flag [[task #574]]).

## Who sees it first

Provider on the queue page clicking a waiting patient, or patient in the waiting room who never sees the call UI start. Also appears as a complete-but-blank consult: `status='completed'` with no vitals, no transcript, and the provider wrote a note from memory.

## First 5 minutes

1. **Confirm which call stack.** Tere migrated off Chime back to LiveKit + Deepgram (task #580, reverted). All current calls go through LiveKit Cloud + the Fly.io scribe agent.

2. **Check LiveKit Cloud status.** https://status.livekit.io/ — if their region (we use the one closest to ap-southeast-2) shows an incident, nothing we can do except wait and comms to patients.

3. **Pull the consult row.**
   ```sql
   SELECT id, status, provider_id,
          patient_joined_at, provider_joined_at, call_started_at,
          vitals IS NOT NULL AS has_vitals, LENGTH(transcript_text) AS tx_len,
          updated_at
   FROM consultations WHERE id = '<consult_id>';
   ```
   Interpretation:
   - `provider_joined_at` null but patient complaining: the provider's browser never fired `initiate-call`. Check Vercel function logs for the consult ID.
   - Both joined_at populated but no transcript: scribe agent did not join (SOP → `docs/runbooks/ai-scribe-not-working.md`).
   - `patient_joined_at` null: patient never clicked "Start call" (or the gate blocked them, task #480). Check if `provider_joined_at` is set — patient gate requires provider in-room first.

4. **Check for stuck lock on the consult (race fix, task #591 / commit 602a5f7).** If `status='in_progress'` but no one is actually on the call:
   ```sql
   SELECT id, status, provider_id, call_started_at
   FROM consultations
   WHERE status = 'in_progress'
     AND call_started_at < NOW() - INTERVAL '30 minutes';
   ```
   Any row matching is a stuck lock. The lock-release cron (task #535) should clear it within 2 minutes; if it doesn't, something is wrong with that cron.

## Common root causes (ranked by prior frequency)

### 1. Patient's camera never released after vitals

**Symptom detail:** patient closed the vitals tab but did not stop the camera stream. Next consult attempt errors with "Could not access camera: already in use".

**Fix:** memory flag [[task #596]]. Vitals flow should release camera + mic on unmount. If regressed, verify `useEffect` cleanup in `VitalsCapture.jsx` calls `stream.getTracks().forEach(t => t.stop())`.

**Workaround for the patient right now:** tell them to close ALL browser tabs with the Tere site open, then reload and try the call again. On iOS, this may require fully quitting Safari.

### 2. Provider's End Call did not tear down the Chime/LiveKit meeting

**Symptom detail:** prior patient's call ended but the room is still active in LiveKit. New call tries to join the stale room and gets kicked.

**Fix:** memory flag [[task #574]]. End Call should `await stopScribe()` and then disconnect from the room. If regressed, verify `ProviderConsult.jsx endCall()` handler.

**Workaround right now:** manually disconnect the stale room via LiveKit Cloud dashboard → Rooms → find the consult-id room → "Delete room".

### 3. unlock() fire-and-forget race

**Symptom detail:** popup never mounts for the provider, even though they click. Audit log shows `initiate-call` fired but `status` reverts to `waiting` immediately.

**Fix:** memory flag [[project-tere-video-call-race-fix]], commit 602a5f7. The unlock() was fire-and-forget and clobbered initiate-call's `status='in_progress'`. If regressed, `unlock()` must be awaited before any subsequent status write.

### 4. LiveKit API credentials rotated

**Symptom detail:** zero calls can connect. Vercel function logs for `/api/_initiate-call.js` show 401 from LiveKit.

**Fix:** verify Vercel env has current `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_URL`. LiveKit Cloud → Project Settings → API keys. If rotated, update Vercel and also update the Fly scribe agent secrets (`docs/runbooks/fly-scribe-redeploy.md` step 4).

### 5. Patient browser blocked by Chrome / Safari permissions

**Symptom detail:** patient says "I clicked Start but nothing happened" and their browser shows a camera-blocked icon in the address bar.

**Fix:** walk them through enabling camera + microphone permissions for terehealth.co.nz. For Safari on iOS, this may be in Settings → Safari → Camera. Not a code issue.

### 6. CSP / Permissions-Policy blocking LiveKit WebRTC

**Symptom detail:** patient console shows `Blocked by Permissions Policy` or `wss://*.livekit.cloud not allowed by CSP connect-src`. Rare but possible after a `vercel.json` edit.

**Fix:** verify `vercel.json` CSP `connect-src` includes `wss://*.livekit.cloud https://*.livekit.cloud`, and Permissions-Policy allows `camera=(self), microphone=(self)` for patient-facing paths. Both are present today.

### 7. SIP identity mismatch on phone-only calls

**Symptom detail:** patient is on phone (not video) and the call rings but immediately drops. Audit shows `sip-patient-*` identity not matching.

**Fix:** memory flag [[project-tere-video-call-race-fix]]. SIP patient identity convention `sip-patient-<consult_id>` must match on both initiate-call and make-call. If a field was renamed, grep for the pattern.

## Escalation

**Page the founder immediately if:**

- No call has connected in the last 30 minutes (service-wide outage).
- Any consult where the provider went ahead without video / audio and prescribed anyway — clinical-governance event, log in `docs/incidents/`.
- LiveKit Cloud outage with no ETA — may need to activate the "platform down" phone fallback banner (task #437).

## Prevention / monitoring

- 5-minute canary: Playwright-driven dummy consult that starts a LiveKit room and tears it down. Alert if it fails twice in a row.
- Nightly cron: count consults with `status='completed'` and `transcript_len=0` AND `vitals IS NULL` (likely bad calls); alert if > 2% of completed.
- Monthly: full tabletop with a provider + patient on separate devices + networks, hit every edge case (mobile Safari, old Android, slow 4G).
