# Runbook — Vitals capture not persisting to the chart

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P0 (patient-safety — provider making decisions without vitals)
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

A patient completes the `/vitals` flow (sees the HR / RR / SpO₂ / BP readings on their screen) but the provider opens the consult chart and sees no vitals card, or sees it empty, or sees stale values from a previous session.

May also present as the patient being asked to re-do their vitals because the consult still thinks they have none.

## Who sees it first

Provider, on opening the chart. Or patient, bounced back to the vitals step by the waiting-room routing.

## First 5 minutes

1. **Pull the consult row.**
   ```sql
   SELECT id, patient_first_name, patient_last_name, status,
          vitals_at, vitals IS NOT NULL AS has_vitals_json,
          jsonb_pretty(vitals) AS vitals_preview,
          updated_at, created_at
   FROM consultations
   WHERE id = '<consult_id>';
   ```
   - `vitals_at` NULL + `vitals` NULL → patient never submitted anything. Cause #4.
   - `vitals` JSON present but all fields NULL → model could not fit. Cause #3.
   - `vitals_at` NULL + `vitals` present → write partially succeeded. Rare. Cause #2.
   - All present → the chart UI did not re-fetch. Cause #5.

2. **Check the validation_readings table for the same patient.** rPPG writes per-reading rows there even when the consultation row fails to update.
   ```sql
   SELECT id, reading_type, value_num, confidence, created_at, consultation_id
   FROM validation_readings
   WHERE consultation_id = '<consult_id>'
     AND created_at > NOW() - INTERVAL '2 hours'
   ORDER BY created_at DESC;
   ```
   If rows exist here but `consultations.vitals` is empty → cause #1 (surface failure).

3. **Check Vercel function logs for the save.** Filter for `/api/patient-consult` PATCH calls from the patient's session. Look for errors around the time `/vitals` was completed.

## Common root causes (ranked by prior frequency)

### 1. Supabase PATCH succeeded in the function logs but RLS silently blocked the vitals field

**Symptom detail:** `/api/patient-consult` returns 200, but `consultations.vitals` is still NULL after the PATCH. Means the PATIENT_ALLOWLIST did not include `vitals` at the time (regression from a prior sweep).

**Fix:** verify `api/_patient-consult.js` PATIENT_ALLOWLIST contains `vitals` and `vitals_at`. If missing, add them, deploy. Backfill the patient's chart manually from `validation_readings`:
```sql
UPDATE consultations
SET vitals = (
      SELECT jsonb_object_agg(reading_type, value_num)
      FROM validation_readings
      WHERE consultation_id = '<consult_id>'
    ),
    vitals_at = NOW()
WHERE id = '<consult_id>';
```

**Prior incident:** task #526 — vitals save silently drops errors — surface failure.

### 2. rPPG model produced a reading but confidence was below the display floor

**Symptom detail:** `vitals` JSON has keys but all values are `null` or `0`. SpO₂ specifically is filtered by `formatSpO2Display` when confidence is too low (task #32).

**Fix:** not a prod bug — this is expected behavior when the patient's lighting / camera was poor. Ask them to retake vitals in better light. Prescribing stays gated on the missing fields (per WAND scope).

### 3. iOS Safari MediaRecorder failure (patient is on iPhone)

**Symptom detail:** patient is on iOS, vitals card shows nothing. Patient console (if you can get it) shows `MediaRecorder('audio/webm') not supported`. Camera stream was open but no frames were processed.

**Fix:** code should already fall back to `audio/mp4` on iOS (per memory flag [[feedback-tere-scribe-mobile-mime]]). If this is happening fresh, the fallback regressed. Verify in `src/lib/mediaRecorder.js` (or wherever the probe logic lives) that iOS detection + mp4 fallback is intact.

**Workaround for the patient right now:** ask them to retake on a laptop or Android device.

### 4. Patient closed the tab before vitals were posted

**Symptom detail:** `vitals_at` NULL, no `validation_readings` rows. Patient support ticket says "I saw my BP on the screen but then closed it."

**Fix:** patient-side issue, not a bug. Ask them to redo vitals from the waiting room (the "redo vitals" button on the patient card — task #597 clears `in_waiting_room` on vitals mount so they can re-enter the flow).

### 5. Provider chart did not re-fetch after patient saved vitals

**Symptom detail:** `vitals` is present in the DB but provider sees empty card. Hard refresh (Cmd+Shift+R) shows the vitals.

**Fix:** stale React Query cache on the provider side. Confirms the data is there, patient is fine. Open a task to add a Supabase Broadcast subscription on `consultations.vitals` so the provider chart auto-updates (TBC).

### 6. iOS rVFC callback dead (patient is on iOS, model never processed any frames)

**Symptom detail:** patient on iOS WebKit, zero rows in `validation_readings` for this consult, camera stream opened fine. The `requestVideoFrameCallback` on iOS silently stops firing under MediaPipe + DL load.

**Fix:** memory flag [[feedback-tere-rvfc-ios-webkit-dead]]. Shipped fix ded71d2 (rAF watchdog). If regression, check that `rafWatchdog` exists in the rPPG sampler. Workaround: ask patient to redo on non-iOS device.

## Escalation

Page the founder if:

- Multiple consults in the last hour show missing vitals (prod-wide issue).
- `vitals` field was recently removed from the allowlist by a change (needs rollback).
- Any consult where the provider went ahead without vitals and prescribed anyway — that is a clinical-governance event, log in `docs/incidents/`.

## Prevention / monitoring

- Nightly cron: count consults where `status='completed'` AND `vitals IS NULL` in the last 24 hours. Alert if > 5% of the day's volume.
- iOS canary: Playwright-on-iOS-Safari that runs a full vitals capture weekly on prod (task TBC).
- Surface vitals-save errors via toast on the patient side (task #526 shipped but verify it still works post-React 18 upgrade).
