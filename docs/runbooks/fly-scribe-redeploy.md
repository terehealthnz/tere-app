# Runbook — Fly.io scribe agent redeploy / restart

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P1 (consults still happen; providers write notes manually without the scribe)
**Audience:** First-line on-call (requires Fly CLI access).
**Owner:** Founder until first tech hire lands.
**Companion runbook:** `ai-scribe-not-working.md` (diagnosis); this doc is the fix path.

---

## When to use

Use this runbook after `ai-scribe-not-working.md` has identified the root cause as one of:

- Fly machine stopped / crashed (cause #1 in the diagnosis runbook).
- Need to deploy a code change to `tere-scribe-agent/`.
- Need to rotate the AWS Transcribe credentials or Deepgram key on the agent.
- Restarting after a Fly.io regional incident.

Do NOT use this to "try restarting it" if you have not confirmed the agent is actually the broken component — restart is low-risk but noisy.

## Prerequisites

- `fly` CLI installed locally (`brew install flyctl` on macOS).
- `fly auth login` with an account that is a member of the Tere Fly org.
- SSH key configured if using `fly ssh console`.

If you do not have CLI access, this is a Patrick-only runbook until the first tech hire is onboarded.

## First 5 minutes — status check

```bash
fly status --app tere-scribe-agent
fly machine list --app tere-scribe-agent
fly logs --app tere-scribe-agent | tail -200
```

Interpretation:

- `status.running = 1` and recent log lines showing LiveKit dispatches → agent is healthy, problem is elsewhere.
- `status.running = 0` and last machine state `stopped` (not `destroyed`) → auto-stopped due to idle. Start it (step 1).
- `status.running = 0` and recent logs show a stack trace → crashed. Diagnose before restart (step 2).
- No logs for > 1 hour → either idle-stopped or connection to Fly broken. Check Fly status page first.

## Fix paths

### 1. Simple restart (machine stopped, no crash)

```bash
fly machine list --app tere-scribe-agent
# Note the machine ID (e.g. 148e4e95f06478)

fly machine start <machine-id> --app tere-scribe-agent
# OR scale up:
fly scale count 1 --app tere-scribe-agent
```

Verify:
```bash
fly status --app tere-scribe-agent
fly logs --app tere-scribe-agent | tail -20
# Watch for "Agent connected to LiveKit" or similar startup line
```

Then trigger a test consult (sandbox is fine) and confirm `transcript_source='agent'` with non-empty transcript on the resulting row.

### 2. Crashed machine — investigate before restart

```bash
fly logs --app tere-scribe-agent | tail -500
# Look for the stack trace at the moment of crash
```

Common crash causes:

- **Deepgram / Transcribe credential expired:** restart will just re-crash. Rotate the credential, update Fly secret:
  ```bash
  fly secrets set DEEPGRAM_API_KEY=<new-key> --app tere-scribe-agent
  # Or for AWS Transcribe:
  fly secrets set AWS_ACCESS_KEY_ID=<new-key> AWS_SECRET_ACCESS_KEY=<new-secret> --app tere-scribe-agent
  ```
  Fly auto-restarts after secrets change.
- **Out of memory:** scale up the machine class:
  ```bash
  fly scale vm shared-cpu-2x --memory 512 --app tere-scribe-agent
  ```
- **Dependency bug:** roll back to a prior image:
  ```bash
  fly releases --app tere-scribe-agent
  fly deploy --image registry.fly.io/tere-scribe-agent:<prior-image> --app tere-scribe-agent
  ```

### 3. Full redeploy from source

Only use this if you have intentionally changed code in `tere-scribe-agent/` (the separate Fly repo / subfolder).

```bash
cd tere-scribe-agent/   # NOT the main tere-app repo
fly deploy --app tere-scribe-agent
# Watch the build + deploy; confirms LiveKit connection in logs
```

### 4. Rotate the LiveKit shared secret

If LiveKit credentials rotated (unlikely but possible if someone regenerated the API key in LiveKit Cloud):

```bash
fly secrets set LIVEKIT_API_KEY=<new-key> LIVEKIT_API_SECRET=<new-secret> LIVEKIT_URL=<url> --app tere-scribe-agent
```

Also update the same secrets in Vercel so `api/_initiate-call.js` and `api/_make-call.js` can keep dispatching.

## Verification

After any restart or redeploy:

1. `fly status --app tere-scribe-agent` shows `running = 1`.
2. `fly logs --app tere-scribe-agent | tail -20` shows no errors in the last minute.
3. Fire a sandbox consult (is_practice=true), play 30 s of audio into it.
4. Query:
   ```sql
   SELECT id, transcript_source, LENGTH(transcript_text) AS len
   FROM consultations WHERE is_practice = true
   ORDER BY created_at DESC LIMIT 1;
   ```
   Expect `transcript_source='agent'` and `len > 50`.
5. Close the sandbox consult. Cleanup not required.

## Rollback

If the redeploy broke things worse than before:

```bash
fly releases --app tere-scribe-agent
# Identify the prior successful release (vN-1)
fly deploy --image registry.fly.io/tere-scribe-agent:<previous-sha> --app tere-scribe-agent
```

Fly keeps the last ~10 images; if the needed image is pruned, rebuild from the previous git SHA in the `tere-scribe-agent/` repo.

## Escalation

Page the founder if:

- Multiple restarts have not brought the agent back and clinicians are writing notes manually.
- The crash is because of a dependency we do not control (eg. LiveKit Agents SDK breaking change).
- Any evidence that patient audio is being sent to a non-BAA endpoint (would be a notifiable breach).

## Related

- `docs/runbooks/ai-scribe-not-working.md` — the diagnostic runbook that points here.
- `tere-scribe-agent/README.md` — the agent's own code-level docs (if present; task TBC to confirm it exists).
- Memory flag [[project-tere-bedrock]] — BAA coverage for Bedrock; Transcribe is covered under the same AWS BAA since task #483.
