// x-tere-api-key has been removed. The router in api/handler.js no longer
// checks a shared secret — real auth is per-endpoint (guardProvider for
// provider work; token verification for patient consult views; Stripe /
// Twilio / ACC signature verification for webhooks; CRON_SECRET for cron
// routes). VITE_TERE_API_KEY can be deleted from the Vercel env.

// Mobile diagnostic registry (2026-12-30 Patrick "Operations still hard
// loading" on admin mobile). Each in-flight apiFetch call pushes an entry
// here with its lifecycle state; the MobileApiDiagnostic component on
// Operations renders a live list so mobile users without devtools can see
// which endpoints hang, how long they've been pending, and what stage of
// the request pipeline they're stuck in.
const __apiDiag = {
  entries: [],
  listeners: new Set(),
}
function diagPush(entry) {
  __apiDiag.entries.push(entry)
  if (__apiDiag.entries.length > 80) __apiDiag.entries.shift()
  __apiDiag.listeners.forEach(fn => { try { fn() } catch {} })
  return entry
}
function diagUpdate(entry, patch) {
  Object.assign(entry, patch)
  __apiDiag.listeners.forEach(fn => { try { fn() } catch {} })
}
export function subscribeApiDiag(fn) {
  __apiDiag.listeners.add(fn)
  return () => __apiDiag.listeners.delete(fn)
}
export function getApiDiag() {
  return __apiDiag.entries.slice()
}

export async function apiFetch(path, options = {}) {
  const diag = diagPush({
    path: String(path).slice(0, 60),
    state: 'starting',
    startedAt: Date.now(),
    completedAt: null,
    status: null,
    error: null,
  })
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  }
  // Don't force Content-Type for FormData (browser sets boundary automatically)
  if (options.body instanceof FormData) delete headers['Content-Type']

  // Identify the caller to server endpoints that use requireProvider().
  // Preferred: Supabase JWT (Authorization: Bearer ...). Otherwise the
  // HttpOnly `tere_session` cookie sent below via credentials:'include' is
  // resolved by _auth.js. The old x-provider-id header fallback was removed
  // once the cookie rollout stabilised (Blacklock WEB-0923-0655443636).
  //
  // CRITICAL: getSession() can hang indefinitely on iOS Safari when the
  // Supabase auth IndexedDB lock is held by another tab/PWA context, or
  // when the auth storage is corrupt. Prior to 2026-12-30, that hang
  // blocked the whole `await` chain in apiFetch BEFORE the AbortController
  // timeout was wired up, so the fetch never started, nothing timed out,
  // and every panel on Operations (and any tab with fan-out requests) spun
  // forever. Patrick 2026-12-30 "Operations page still not loading on
  // admin mobile" — root cause.
  //
  // Fix: race getSession against a 1s timeout. If it doesn't resolve, skip
  // the header and let cookie auth handle it. Cookie auth is the admin's
  // real credential anyway (JWT header is only populated if the browser
  // happens to have an active Supabase session in localStorage).
  diagUpdate(diag, { state: 'auth-header' })
  if (!headers['Authorization']) {
    try {
      const { supabase } = await import('./supabase')
      const session = await Promise.race([
        supabase.auth.getSession().then(r => r?.data?.session || null),
        new Promise(resolve => setTimeout(() => resolve(null), 1000)),
      ])
      const token = session?.access_token
      if (token) headers['Authorization'] = `Bearer ${token}`
    } catch {}
  }

  // Practice mode toggle. When the provider has flipped the practice
  // toggle in the header, sessionStorage.practice_mode = '1'. Every
  // /api/ call carries the header so server endpoints filter
  // is_practice accordingly. Server ignores the header for
  // onboarding-gated providers (they're always in practice regardless)
  // and for admins unless they've explicitly enabled it.
  //
  // ROUTE SCOPE: never send the practice-mode header from admin surfaces.
  // Sandbox data belongs to provider/consult views only. Without this
  // check, a provider who toggled practice mode ON leaks Aroha/David/Emily
  // into their admin queue the moment they switch to the Admin tab —
  // because the sessionStorage flag is session-wide, not route-scoped.
  if (typeof sessionStorage !== 'undefined') {
    try {
      const path = typeof window !== 'undefined' ? window.location.pathname : ''
      const isAdminRoute = path.startsWith('/admin') || path.startsWith('/clinician/admin')
      if (!isAdminRoute && sessionStorage.getItem('practice_mode') === '1') {
        headers['x-practice-mode'] = 'true'
      }
    } catch {}
  }

  // JIT elevation token — attached to every request when available so the
  // server's checkElevation() gate can validate it. Falls off automatically
  // after 5 min (see ElevationModal.getElevationToken). Dynamic-import race
  // added 2026-12-30 for same reason as the getSession race: on iOS Safari
  // a chunk that stalls mid-load (CDN blip, cached-but-invalidated chunk
  // URL) can hang an `await import(...)` indefinitely with no error, and
  // without this race the whole apiFetch stalls before the request even
  // leaves the browser. Elevation token is optional for most reads — skip
  // and let the request go without it rather than blocking forever.
  diagUpdate(diag, { state: 'elev-token' })
  if (!headers['x-elevation-token']) {
    try {
      const modOrNull = await Promise.race([
        import('../components/clinician/ElevationModal'),
        new Promise(resolve => setTimeout(() => resolve(null), 1000)),
      ])
      const token = modOrNull?.getElevationToken?.()
      if (token) headers['x-elevation-token'] = token
    } catch {}
  }

  // Patient session token — automatically attached to every /api/ call
  // when the browser is in a patient session. Server endpoints exchange
  // this token → consultation_id via resolvePatientAuth() rather than
  // trusting a raw consultation_id in the body. Pen-test M-4/M-5 fix.
  // Set at /api/create-consultation response time (see supabase.js
  // createConsultation) and cleared at post-consult /done navigation.
  if (!headers['x-patient-token'] && typeof sessionStorage !== 'undefined') {
    try {
      const t = sessionStorage.getItem('patient_access_token')
      if (t) headers['x-patient-token'] = t
    } catch {}
  }

  // Per-request timeout. Belt-and-braces alongside the 1s getSession race
  // above. Long-poll / streaming callers can override via options.timeoutMs.
  const timeoutMs = options.timeoutMs ?? 25_000
  let abortCtrl = null
  let timer = null
  if (timeoutMs > 0 && typeof AbortController !== 'undefined' && !options.signal) {
    abortCtrl = new AbortController()
    timer = setTimeout(() => abortCtrl.abort(new Error(`Request timeout after ${timeoutMs}ms: ${path}`)), timeoutMs)
  }
  // Include the HttpOnly session cookie on every /api/ call. Same-origin
  // requests would send cookies by default, but explicit `credentials:
  // include` covers the `fetch(...)` polyfill path and any future PWA
  // context. Cookie-based auth closes Blacklock WEB-0923-0655443636.
  let res
  try {
    diagUpdate(diag, { state: 'fetching' })
    res = await fetch(path, { credentials: 'include', ...options, headers, signal: abortCtrl?.signal || options.signal })
    diagUpdate(diag, { state: 'response', status: res.status, completedAt: Date.now() })
  } catch (e) {
    diagUpdate(diag, { state: 'error', error: (e?.message || String(e)).slice(0, 80), completedAt: Date.now() })
    throw e
  } finally {
    if (timer) clearTimeout(timer)
  }

  // Note (2026-10-01): previously we cleared `tere_auth_reload` on every 2xx
  // so a future expiry could re-trigger reload. That created a reload loop
  // when one endpoint (e.g. provider-notifications) 401'd while another
  // (e.g. consultations) 200'd — the 2xx cleared the flag, next 401 set it
  // and reloaded again. The 401 path below now uses a timestamp cooldown
  // instead of a binary flag, so we never need to clear it from here.

  // MFA-mandatory: if the server rejects with MFA_REQUIRED, the caller is
  // an authenticated provider who hasn't enrolled TOTP yet. Punt the whole
  // window to the enrollment page — no dashboard access until enrolled.
  // Exception: we're already on the enrollment page (avoid redirect loop)
  // or hitting the enrollment endpoint itself.
  if (res.status === 403 && typeof window !== 'undefined') {
    const alreadyOnMfaPage = window.location.pathname === '/clinician/mfa-required'
    const isMfaEndpoint    = /\/api\/provider-mfa\b/.test(String(path))
    if (!alreadyOnMfaPage && !isMfaEndpoint) {
      // Clone the response before reading body so callers can still consume it
      try {
        const clone = res.clone()
        const body = await clone.json()
        if (body?.error === 'MFA_REQUIRED') {
          window.location.href = '/clinician/mfa-required'
        }
      } catch { /* not a JSON body, or already consumed — safe to ignore */ }
    }
  }

  // 401 auto-recovery: a provider's long-running session can expire mid-flow
  // (Supabase JWT refresh fails, cookie TTL hits, idle re-auth fires in a
  // background tab). The next provider API call returns 401, which many
  // components don't guard — the error bubbles to <ChunkErrorBoundary> and
  // the user sees "Something went wrong" on an otherwise-recoverable
  // state. Instead: reload the current URL once per session. On reload,
  // Supabase auto-refreshes the JWT and the server re-reads the cookie;
  // if auth is genuinely dead the login page handles it, otherwise the
  // user is back in action with the same route. Guarded against loops
  // with a sessionStorage key (same pattern as the chunk-reload path).
  //
  // Only triggers on provider surfaces — patient flows have their own
  // consultation-token recovery and shouldn't force-reload.
  if (res.status === 401 && typeof window !== 'undefined') {
    const pathname = window.location.pathname
    const isProviderSurface =
      pathname.startsWith('/clinician') ||
      pathname.startsWith('/provider') ||
      pathname.startsWith('/admin')
    const isAuthEndpoint =
      /\/api\/(provider-auth|provider-session|provider-logout|provider-mfa|forgot-password|reset-password)\b/.test(String(path))
    if (isProviderSurface && !isAuthEndpoint) {
      // Dead-cookie recovery (2026-10-02): previously this did
      // window.location.reload() which just reloaded the same route — if the
      // cookie was genuinely dead, Dashboard reloaded, 401'd again, cooldown
      // suppressed the next reload, provider got stuck on an empty queue with
      // no visible logout. PWAs hit this most because their cookies live
      // longer than browser tabs. Now: clear the sessionStorage auth flags
      // AND navigate to the login route, so Login.jsx renders the sign-in
      // form instead of its "already logged in → bounce to dashboard" path.
      const AUTH_RELOAD_KEY = 'tere_auth_reload_at'
      const AUTH_RELOAD_COOLDOWN_MS = 60_000
      let lastReloadAt = 0
      try { lastReloadAt = parseInt(sessionStorage.getItem(AUTH_RELOAD_KEY) || '0', 10) } catch {}
      if (Date.now() - lastReloadAt >= AUTH_RELOAD_COOLDOWN_MS) {
        try {
          sessionStorage.setItem(AUTH_RELOAD_KEY, String(Date.now()))
          // Clear every provider-session flag so Login.jsx's "already signed
          // in" bounce doesn't ping-pong us straight back to the dashboard
          // on a dead cookie. See src/components/clinician/Login.jsx mount
          // effect — it reads clinicianAuth + providerId and redirects.
          const authKeys = [
            'clinicianAuth', 'providerId', 'providerSessionId', 'providerDisplayName',
            'providerIsAdmin', 'providerIsProvider', 'providerIsSupervisor', 'providerIsBillingAdmin',
            'providerCanPrescribe', 'providerCanRefer', 'providerCanAcc',
            'providerRequiresSupervision', 'providerEmail', 'providerColor', 'providerType',
            'providerSupervisorId', 'providerMfaEnabled', 'providerComplianceCompleted',
            'prescriberNumber', 'providerCpn', 'providerHpiNumber',
          ]
          for (const k of authKeys) { try { sessionStorage.removeItem(k) } catch {} }
        } catch {}
        console.warn('[apiFetch] 401 on provider surface — session dead, routing to login', { path })
        // Use location.href so the full app bundle re-boots cleanly (SW,
        // state, everything). PWAs that stayed logged in forever on dead
        // cookies now get bounced to login, matching desktop behaviour.
        window.location.href = '/clinician'
      }
      // Within cooldown — let the 401 propagate so the caller can show
      // "please log in" copy (Dashboard's queueError banner, etc.) instead
      // of looping.
    }
  }

  return res
}
