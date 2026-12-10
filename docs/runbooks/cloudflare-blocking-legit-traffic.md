# Runbook — Cloudflare blocking legitimate traffic

**Version:** 1.0
**Date:** 2026-12-07
**Severity:** P1 (patients bounce at the edge, providers can't reach admin) — occasional P0 if Cloudflare Zero Trust locks every admin out
**Audience:** First-line on-call.
**Owner:** Founder until first tech hire lands.

---

## Symptom

A patient, provider, or admin cannot reach the Tere app, and the failure is coming from Cloudflare (not Vercel, not Supabase). Variants:

- Patient on the triage form sees "Error 1020 Access denied" or "Error 1015 Rate limited".
- Admin lands on a Cloudflare Zero Trust login page instead of our /admin page, and the OTP email never arrives.
- Contact form shows a persistent Turnstile "verify you're human" loop.
- A specific country / ISP range is being blocked (customer in regional NZ, their mobile ISP CGNAT exit IP got flagged).
- All of terehealth.co.nz 5xx while tere.co.nz is fine (or vice versa — two separate zones).

## Who sees it first

- Patient on the triage flow (most common) — reports it to support with a screenshot of the Cloudflare error page.
- Admin / clinician on /admin or /clinician — redirected to Cloudflare login, OTP not arriving.
- Tere ops seeing an unusually quiet queue (hidden symptom — the top of the funnel got blocked silently).

## First 5 minutes

1. **What error code is Cloudflare showing?** Each number means a specific thing.
   - `1020` — hit a Cloudflare WAF rule. Block from Firewall > Managed rules or Custom rules.
   - `1015` — rate limiter. Hit our own rate limit rules (task #295).
   - `1012` / `1010` — bot fight mode blocking a legit user agent.
   - `1016` — origin DNS error. Means Vercel origin lookup broken, not CF filtering.
   - `522` / `524` — origin timeout. Vercel / Supabase slow, not CF filtering.
   - `525` — SSL handshake with origin failed. Almost always a cert issue at the origin.

2. **Pull the specific request from Cloudflare logs.** Dashboard → Zone → Analytics & Logs → Security Events.
   - Filter by the patient's IP or user agent or path.
   - Each event shows the rule name that blocked it + action taken.

3. **Immediate relief for the specific patient:** add their IP to the "Allow" list on the offending rule (temporary, do not forget to review in 24h).

## Common root causes (ranked)

### 1. Rate limit rule blocking a legitimate burst

**Symptom detail:** patient retrying a stuck payment hits the Windcave return a few times → rate limit triggers. Or a GP admin loading the patient history multiple times hits the API rate cap.

**Fix:**
- Dashboard → Security → WAF → Rate limiting rules. Find the rule that fired.
- Short term: add the IP to the rule's bypass list (temporary).
- Long term: tune the threshold if the pattern is legitimate. Rate limits were tightened per task #295; some are aggressive.

Don't disable the rule entirely without reviewing — rate limits are part of our Blacklock cert evidence.

### 2. Zero Trust blocking an admin

**Symptom detail:** admin tries to reach /admin, is redirected to Cloudflare Access, but the OTP email never lands. Task #510 added the One-Time PIN provider; if SES is simultaneously degraded, no OTP arrives.

**Fix:**
- Cloudflare dashboard → Zero Trust → Access → Logs. Find the attempt.
- If "Deny: user not in policy": verify the admin's email is in the allowed list for the /admin application.
- If "Allow" but email never arrived: check SES (see `docs/runbooks/email-not-delivering.md`). CF Access OTP emails come via their infrastructure, but if the admin's mailbox blocks them, that's mailbox-side.
- Workaround: add the admin's IP to an IP-based allow rule temporarily, then fix the email path.

### 3. Turnstile (contact form) failing for a legit user

**Symptom detail:** patient tries to submit the contact form, Turnstile widget never resolves, form never submits. Task #553 wired Turnstile; task #569 added the matching CSP allowance.

**Fix:**
- Dashboard → Turnstile → the site in question → see recent attempts.
- Common cause: user has strict privacy settings blocking `challenges.cloudflare.com`. Nothing we can fix for that specific user.
- If broad failures: verify Turnstile keys are current in Vercel env (`TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`) and CSP in `vercel.json` still allows `https://challenges.cloudflare.com`.

### 4. Bot Fight Mode / Super Bot Fight Mode blocking real patients

**Symptom detail:** patients on uncommon devices / old browsers get flagged as bots.

**Fix:** Dashboard → Security → Bots. Lower sensitivity or move to "Managed" with specific allowlists. If seeing a pattern (eg. old iOS versions) carve those out explicitly.

### 5. SSL mode mismatch

**Symptom detail:** 525 errors across the board, usually after a recent DNS or TLS change. Our origin is Vercel, which uses Full (strict) mode.

**Fix:** Dashboard → SSL/TLS → Overview — confirm "Full (strict)" mode. If someone switched it to Flexible, requests get downgraded and Vercel rejects. Flip back.

### 6. Zone-level outage (Cloudflare incident)

**Symptom detail:** status.cloudflare.com has an incident for the NZ / AU / APAC regions. Everything on the zone is returning 5xx.

**Fix:** nothing to do. Wait. Patient-facing banner (task #437) can tell patients to call the fallback number. Comms to Justin + Rachel via out-of-band.

### 7. Country / CGNAT block incident

**Symptom detail:** entire NZ regional mobile ISP range or a VPN exit IP is on a WAF block list (either ours or Cloudflare's managed list).

**Fix:**
- Dashboard → Security → WAF → Firewall rules. Look for rules matching country or ASN.
- Create an allow rule for NZ ASNs specifically if a managed rule is being too aggressive.
- If it's a VPN exit IP being blocked — we probably want to keep that (geo-attestation model, [[feedback-tere-geo-attestation-model]]), but confirm with the patient whether they are physically in NZ.

### 8. DNS was changed and propagation broke a redirect

**Symptom detail:** `www.terehealth.co.nz` or `www.tere.co.nz` goes to the wrong place. Memory flag — our redirect rule requires exact `www.` → apex host behaviour.

**Fix:** Dashboard → DNS → verify the `www` A/CNAME records point where expected. Verify `vercel.json redirects` rules still match. Clear CF cache on the affected paths.

## Escalation

- Page the founder if all admin accounts are locked out of /admin (can happen if the Zero Trust policy itself is misconfigured — no one can fix it from inside).
- Page the founder immediately if the zone is returning 5xx service-wide for > 5 min.
- Cloudflare support ticket is a reasonable escalation on their side; account is attached to Patrick's email.
- Registrar + DNSSEC + CAA posture is part of task #507 — any DNS-level change should be reviewed against that doc.

## Prevention / monitoring

- 2-minute canary: `curl https://terehealth.co.nz/` from an external monitor. Alert on 5xx / timeout.
- Weekly: scan Cloudflare security event logs for "Block" actions that affected real patient IPs (false positives).
- Monthly: review Rate Limiting rules against current traffic — they were tuned for 2026-mid volume; may need adjustment as volume grows.
- Quarterly: full DNS + SSL + Zero Trust posture review alongside the pen test cycle (task #297).
