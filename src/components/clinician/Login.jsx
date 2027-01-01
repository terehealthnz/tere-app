import React, { useState, useEffect } from 'react'
import { Link, useNavigate, useLocation } from 'react-router-dom'
import { providerDisplayName } from '../../lib/supabase'
import { apiFetch } from '../../lib/api'

// Device-remember TTL shortened from 30 days → 7 days (pen test 2026-08-23
// L-2). The tere_device blob stores provider role flags, which are XSS-
// exfil targets. Shorter TTL reduces the window a stolen device / hijacked
// browser can auto-restore an authenticated session.
const DEVICE_REMEMBER_MS = 7 * 86400000

function getSaved() {
  try {
    const s = localStorage.getItem('tere_device')
    if (!s) return null
    const d = JSON.parse(s)
    if (!d.savedAt || Date.now() - d.savedAt > DEVICE_REMEMBER_MS) { localStorage.removeItem('tere_device'); return null }
    return d
  } catch { return null }
}

function defaultDest(isAdmin, isPhoCoordinator, isPracticeManager, isProvider) {
  // Practice-manager route (2027-01-02): a SouthLink practice coordinator
  // (is_practice_manager + rural_practice_id, not a Tere admin, not a
  // clinician) lands on their own scoped dashboard. An admin or provider
  // flag wins — if someone is BOTH a manager and a clinician, they expect
  // the clinical surface after sign-in, not the read-only manager view.
  if (isPracticeManager && !isAdmin && !isProvider) return '/practice-admin'
  // PHO coordinators have no clinical view — route them to their
  // dashboard. An admin flag wins (admin panel) because an admin who
  // is also a coord typically wants the admin surface post-login.
  if (!isAdmin && isPhoCoordinator) return '/clinician/pho-coordinator'
  const isPWA    = window.matchMedia('(display-mode: standalone)').matches
  const isMobile = window.innerWidth < 768
  if (isPWA || isMobile) return isAdmin ? '/admin' : '/provider'
  return '/clinician/dashboard'
}

// Only accept `?redirect=` values that stay on this origin. Rejects
// `//evil.com` (protocol-relative), `/\evil.com` (backslash trick),
// `https://…`, and anything that doesn't start with a single `/`.
// Pen-test 2026-08-27: open-redirect at clinician login gate.
function safeRedirect(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null
  if (raw[0] !== '/') return null
  if (raw[1] === '/' || raw[1] === '\\') return null
  return raw
}

export default function ClinicianLogin() {
  const navigate = useNavigate()
  const location = useLocation()
  // Email-first login (Blacklock WEB-0923-0701117607). The old avatar
  // picker dumped the full provider directory to any unauth visitor;
  // replaced with an email input step. `selected` now just holds the
  // typed/remembered email string, not a provider row.
  const [selected, setSelected] = useState(null)
  const [emailInput, setEmailInput] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [savedDevice, setSavedDevice] = useState(null)
  const [showSavePrompt, setShowSavePrompt] = useState(false)
  // MFA step: server returns { needsMfa: true } after correct PIN when the
  // provider has TOTP enabled. Keep PIN in state and prompt for the code.
  const [needsMfa, setNeedsMfa] = useState(false)
  const [mfaCode, setMfaCode] = useState('')
  // "Trust this device for 30 days" — on successful MFA the server mints
  // a tere_trust cookie so the next 30 days of logins from this browser
  // skip the TOTP prompt. Default on because the typical user wants it.
  const [trustDevice, setTrustDevice] = useState(true)

  // If the provider is already signed in and lands back on /clinician — via
  // browser-back from /clinician/profile, a bookmark, direct URL typing —
  // bounce them straight into the app instead of rendering the login UI.
  // Previously this looked exactly like being logged out (full email+password
  // form, no visible session state) even though sessionStorage was intact,
  // and the first click re-logged them in silently. Reported 2026-10-01.
  useEffect(() => {
    if (sessionStorage.getItem('clinicianAuth') === '1' && sessionStorage.getItem('providerId')) {
      navigate('/clinician/dashboard', { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Check for remembered device on mount. Saved blob may be from the old
  // (providerId-based) or new (email-based) format — accept either.
  useEffect(() => {
    const d = getSaved()
    if (d?.providerDisplayName || d?.providerEmail) setSavedDevice(d)
  }, [])

  // The "remembered device" is a UX convenience: it pre-fills the email so
  // the user only has to type their PIN + TOTP code, not their email again.
  // It does NOT bypass PIN or MFA — every login goes through /api/provider-auth
  // with PIN and (if enrolled) TOTP.
  function pickSavedProvider() {
    if (savedDevice?.providerEmail) {
      setSelected({ email: savedDevice.providerEmail, displayName: savedDevice.providerDisplayName })
    }
    setSavedDevice(null)
  }

  function submitEmail(e) {
    e?.preventDefault()
    const clean = String(emailInput || '').trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
      setError('Please enter a valid email address')
      return
    }
    setError('')
    setSelected({ email: clean.toLowerCase() })
  }

  async function handleSubmit(e) {
    e.preventDefault()
    setLoading(true); setError('')
    try {
      const body = { email: selected?.email, pin: password }
      if (needsMfa) {
        body.mfaCode = mfaCode
        body.trustDevice = !!trustDevice
      }
      const res = await apiFetch('/api/provider-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
      let data
      try { data = await res.json() } catch { data = {} }
      if (!res.ok || !data.provider) {
        if (data.needsMfa) {
          setNeedsMfa(true)
          if (needsMfa) setError(data.error || 'Invalid MFA code.')
          setLoading(false)
          return
        }
        setError(data.error || 'Incorrect password. Please try again.')
        setLoading(false)
        return
      }
      const p = data.provider
      sessionStorage.setItem('clinicianAuth', 'true')
      sessionStorage.setItem('providerId', p.id)
      // Session id from /api/provider-auth — stash for /api/provider-logout
      // so the provider_sessions row can be closed cleanly on sign-out.
      if (data.sessionId) sessionStorage.setItem('providerSessionId', data.sessionId)
      sessionStorage.setItem('providerDisplayName', providerDisplayName(p))
      sessionStorage.setItem('providerIsAdmin', String(p.is_admin))
      sessionStorage.setItem('providerIsProvider', String(p.is_provider))
      sessionStorage.setItem('providerIsSupervisor', String(p.is_supervisor ?? false))
      sessionStorage.setItem('providerIsBillingAdmin', String(p.is_billing_admin ?? false))
      sessionStorage.setItem('providerCanPrescribe', String(p.can_prescribe ?? true))
      sessionStorage.setItem('providerCanRefer', String(p.can_refer ?? true))
      sessionStorage.setItem('providerCanAcc', String(p.can_acc ?? true))
      sessionStorage.setItem('providerCanWorkAcute', String(p.can_work_acute ?? true))
      sessionStorage.setItem('providerCanWorkGp', String(p.can_work_gp ?? false))
      // PHO coordinator role — non-clinical user scoped to one PHO.
      // Login redirects them to /clinician/pho-coordinator; the server
      // enforces pho_contract_id scoping on every coord action.
      sessionStorage.setItem('providerIsPhoCoordinator', String(p.is_pho_coordinator ?? false))
      if (p.pho_contract_id) sessionStorage.setItem('providerPhoContractId', p.pho_contract_id)
      // Practice-manager role (2027-01-02). Needs rural_practice_id to be
      // useful; the /practice-admin API re-checks both server-side so this
      // is display-only state.
      sessionStorage.setItem('providerIsPracticeManager', String(p.is_practice_manager ?? false))
      if (p.rural_practice_id) sessionStorage.setItem('providerRuralPracticeId', p.rural_practice_id)
      // Practice name stashed so the provider shell can render the
      // "Working for <Practice>" banner without a round-trip. Server
      // attaches it in _provider-auth.js when rural_practice_id is set.
      if (p.rural_practice_name) sessionStorage.setItem('providerRuralPracticeName', p.rural_practice_name)
      // Single-toggle supervision gate (2026-09-20). When true, prescriptions
      // and radiology referrals draft for countersign by supervisor_id
      // instead of dispatching directly. See _generate-prescription-pdf.js
      // notifyAssignedSupervisor. Replaces the ad-hoc can_prescribe=false
      // trigger which caused Rachel to get Ian's drafts by mistake.
      sessionStorage.setItem('providerRequiresSupervision', String(p.requires_supervision ?? false))
      // Email is used by the Admin UI to hide the "Countersign" button on
      // an offer whose applicant email matches the logged-in admin — a
      // director signing their own contract is a conflict of interest.
      // Server-side check in countersign_offer enforces the same rule.
      if (p.email) sessionStorage.setItem('providerEmail', p.email)
      sessionStorage.setItem('providerColor', p.color || '#0B6E76')
      if (p.prescriber_number) sessionStorage.setItem('prescriberNumber', p.prescriber_number)
      if (p.cpn) sessionStorage.setItem('providerCpn', p.cpn)
      // HPI-CPN + HPI number forwarded as userid on HPI FHIR API calls
      // (task #440, IN-3502 Security 3 traceability).
      if (p.hpi_number) sessionStorage.setItem('providerHpiNumber', p.hpi_number)
      // MCNZ supervision — supervised RMOs see the supervisor contact panel
      // and the prescribing modal warns on categories listed in the RMO's
      // supervision_scope.escalate_immediately. Default 'senior' so older
      // provider rows without provider_type act as unchanged.
      sessionStorage.setItem('providerType', p.provider_type || 'senior')
      if (p.supervisor_id) sessionStorage.setItem('providerSupervisorId', p.supervisor_id)

      localStorage.setItem('tere_portal', p.is_admin ? 'admin' : 'provider')
      // MFA is mandatory on every provider account (task #448). If the caller
      // hasn't enrolled yet, punt them to the hard-block enrollment page
      // before any dashboard. Server-side guardProvider ALSO rejects PHI
      // endpoints for un-enrolled providers, so this is belt-and-braces.
      sessionStorage.setItem('providerMfaEnabled', String(p.mfa_enabled === true))
      // Compliance gate: APC + Medical Indemnity must be on file with
      // future expiries before any sandbox / patient access. Server
      // auto-stamps compliance_completed_at when the trailing upload
      // lands. Only clinical providers hit this gate — non-clinical
      // admins (e.g. business ops) have no APC to upload and would
      // otherwise be stuck here indefinitely.
      const needsCompliance = p.is_provider === true && !p.compliance_completed_at
      sessionStorage.setItem('providerComplianceCompleted', String(!!p.compliance_completed_at))
      if (p.must_change_password) {
        navigate('/clinician/change-password')
      } else if (!p.mfa_enabled) {
        navigate('/clinician/mfa-required')
      } else if (needsCompliance) {
        navigate('/clinician/compliance-required')
      } else {
        // Offer to save device if not already saved for this provider
        const existing = getSaved()
        if (!existing || (existing.providerEmail || existing.providerId) !== (p.email || p.id)) {
          setShowSavePrompt(true)
          setLoading(false)
          return
        }
        const params = new URLSearchParams(location.search)
        navigate(safeRedirect(params.get('redirect')) || defaultDest(p.is_admin, p.is_pho_coordinator, p.is_practice_manager, p.is_provider))
      }
    } catch {
      setError('Connection error. Please try again.')
    }
    setLoading(false)
  }

  // "Welcome back" screen — remembered device
  if (savedDevice && !showSavePrompt) return (
    <div className="page" style={{background:'var(--navy)',minHeight:'100dvh',alignItems:'center',justifyContent:'center',display:'flex'}}>
      <div style={{width:'100%',maxWidth:360,padding:'1.5rem',textAlign:'center'}}>
        <div style={{fontFamily:'Cormorant Garamond, Georgia, serif',fontSize:'2.5rem',fontStyle:'italic',color:'var(--teal-light)',letterSpacing:'.08em',marginBottom:'2rem'}}>
          Tere
        </div>
        <div style={{background:'white',borderRadius:16,padding:'2rem'}}>
          <div style={{width:64,height:64,borderRadius:'50%',background:savedDevice.providerColor||'#0B6E76',display:'flex',alignItems:'center',justifyContent:'center',margin:'0 auto 1rem',color:'white',fontWeight:700,fontSize:'1.5rem'}}>
            {(savedDevice.providerDisplayName||'?').split(' ').map(w=>w[0]).slice(0,2).join('')}
          </div>
          <div style={{fontWeight:700,fontSize:'1.125rem',color:'#0D2B45',marginBottom:'.25rem'}}>{savedDevice.providerDisplayName}</div>
          <div style={{fontSize:'.875rem',color:'#6B7280',marginBottom:'1.5rem'}}>Welcome back</div>
          <button onClick={pickSavedProvider}
            style={{width:'100%',minHeight:52,background:'#0B6E76',color:'white',border:'none',borderRadius:10,fontFamily:'Plus Jakarta Sans, sans-serif',fontWeight:700,fontSize:'1rem',cursor:'pointer',marginBottom:'.75rem',boxShadow:'0 4px 16px rgba(11,110,118,.3)'}}>
            🔐 Sign in as {(savedDevice.providerDisplayName||'').split(' ')[0]}
          </button>
          <button onClick={() => setSavedDevice(null)}
            style={{background:'none',border:'none',color:'#9CA3AF',fontSize:'.875rem',cursor:'pointer',textDecoration:'underline'}}>
            Sign in as a different provider
          </button>
        </div>
        <p style={{color:'rgba(255,255,255,.3)',fontSize:'.75rem',marginTop:'1rem'}}>
          Device remembers who you are · Password and authenticator code required every login
        </p>
      </div>
    </div>
  )

  // "Save device?" prompt — shown after successful login
  if (showSavePrompt) {
    const params = new URLSearchParams(location.search)
    const isAdmin = sessionStorage.getItem('providerIsAdmin') === 'true'
    const isPhoCoordinator = sessionStorage.getItem('providerIsPhoCoordinator') === 'true'
    const isPracticeManager = sessionStorage.getItem('providerIsPracticeManager') === 'true'
    const isProvider = sessionStorage.getItem('providerIsProvider') === 'true'
    const dest = safeRedirect(params.get('redirect')) || defaultDest(isAdmin, isPhoCoordinator, isPracticeManager, isProvider)
    return (
      <div className="page" style={{background:'var(--navy)',minHeight:'100dvh',alignItems:'center',justifyContent:'center',display:'flex'}}>
        <div style={{width:'100%',maxWidth:360,padding:'1.5rem',textAlign:'center'}}>
          <div style={{background:'white',borderRadius:16,padding:'2rem'}}>
            <div style={{fontSize:'2rem',marginBottom:'1rem'}}>📱</div>
            <div style={{fontWeight:700,fontSize:'1.125rem',color:'#0D2B45',marginBottom:'.5rem'}}>Remember this device?</div>
            <div style={{fontSize:'.875rem',color:'#6B7280',marginBottom:'1.5rem',lineHeight:1.6}}>
              Stay signed in for 30 days on this device. Protected by your screen lock.
            </div>
            <button onClick={() => {
              // Cache providerEmail too so the "Welcome back" pre-fill works
              // with the new email-first login flow (Blacklock WEB-0923-0701117607).
              const keys = ['providerId','providerEmail','providerDisplayName','providerIsAdmin','providerIsProvider','providerIsSupervisor','providerIsBillingAdmin','providerCanPrescribe','providerCanRefer','providerCanAcc','providerRequiresSupervision','providerColor','prescriberNumber','providerCpn','providerRuralPracticeId','providerRuralPracticeName','providerIsPracticeManager']
              const d = { savedAt: Date.now() }
              keys.forEach(k => { const v = sessionStorage.getItem(k); if (v) d[k] = v })
              localStorage.setItem('tere_device', JSON.stringify(d))
              navigate(dest)
            }}
              style={{width:'100%',minHeight:52,background:'#0B6E76',color:'white',border:'none',borderRadius:10,fontFamily:'Plus Jakarta Sans, sans-serif',fontWeight:700,fontSize:'1rem',cursor:'pointer',marginBottom:'.75rem'}}>
              Yes, remember me
            </button>
            <button onClick={() => navigate(dest)}
              style={{background:'none',border:'none',color:'#9CA3AF',fontSize:'.875rem',cursor:'pointer',textDecoration:'underline'}}>
              No thanks, just this session
            </button>
          </div>
        </div>
      </div>
    )
  }

  const showPasswordStep = !!selected

  return (
    <div className="page" style={{background:'var(--navy)',minHeight:'100dvh',alignItems:'center',justifyContent:'center',display:'flex'}}>
      <div style={{width:'100%',maxWidth: showPasswordStep ? '380px' : '480px',padding:'1.5rem',transition:'max-width .2s'}}>
        <div style={{textAlign:'center',marginBottom:'2rem'}}>
          <div style={{fontFamily:'Cormorant Garamond, Georgia, serif',fontSize:'2.5rem',fontStyle:'italic',color:'var(--teal-light)',letterSpacing:'.08em',marginBottom:'.375rem'}}>
            Tere
          </div>
          <div style={{color:'rgba(255,255,255,.45)',fontSize:'.875rem',fontStyle:'italic'}}>Clinician dashboard</div>
        </div>

        {!showPasswordStep ? (
          <div className="card">
            {/* Email-first login. The old avatar picker enumerated every
                clinician to any unauthenticated visitor. Blacklock
                WEB-0923-0701117607. */}
            <form onSubmit={submitEmail}>
              <div className="form-group">
                <label>Email</label>
                <input
                  type="email"
                  value={emailInput}
                  onChange={e => setEmailInput(e.target.value)}
                  placeholder="you@example.com"
                  autoComplete="username"
                  autoFocus
                  required
                />
              </div>
              {error && <div className="alert alert-danger">{error}</div>}
              <button type="submit" className="btn btn-primary btn-full">
                Continue
              </button>
            </form>
          </div>
        ) : (
          <div className="card">
            {selected && (
              <div style={{display:'flex',alignItems:'center',gap:'.75rem',marginBottom:'1.25rem',padding:'.875rem',background:'var(--bg)',borderRadius:'var(--radius-sm)'}}>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontWeight:700,fontSize:'.9375rem',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
                    {selected.displayName || selected.email}
                  </div>
                  {selected.displayName && (
                    <div style={{fontSize:'.8125rem',color:'var(--muted)',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{selected.email}</div>
                  )}
                </div>
                <button onClick={() => { setSelected(null); setEmailInput(''); setPassword(''); setError(''); setNeedsMfa(false); setMfaCode('') }}
                  style={{background:'none',border:'none',color:'var(--muted)',cursor:'pointer',fontSize:'.875rem',padding:'.5rem .75rem',margin:'-.5rem -.75rem'}}>
                  Change
                </button>
              </div>
            )}
            <form onSubmit={handleSubmit}>
              {!needsMfa ? (
                <div className="form-group">
                  <label>Password</label>
                  <input type="password" value={password} onChange={e => setPassword(e.target.value)}
                    placeholder="Enter your password" required autoComplete="current-password" />
                </div>
              ) : (
                <div className="form-group">
                  <label>Authenticator code</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={mfaCode}
                    onChange={e => setMfaCode(e.target.value.replace(/\D/g,'').slice(0,6))}
                    placeholder="6-digit code"
                    autoFocus
                    style={{letterSpacing:'.3em',fontSize:'1.25rem',textAlign:'center'}}
                    required
                  />
                  <div style={{fontSize:'.75rem',color:'var(--muted)',marginTop:'.5rem',textAlign:'center'}}>
                    Open your authenticator app (Google Authenticator, 1Password, etc.)
                  </div>
                  <label style={{ display:'flex', alignItems:'flex-start', gap:8, marginTop:'1rem', padding:'.625rem .75rem', border:'1px solid #E2E8F0', borderRadius:8, cursor:'pointer', background: trustDevice ? '#F0FDFA' : 'white' }}>
                    <input type="checkbox" checked={trustDevice} onChange={e => setTrustDevice(e.target.checked)}
                      style={{ marginTop:2 }} />
                    <div>
                      <div style={{ fontSize:'.8125rem', fontWeight:700, color:'#0D2B45' }}>
                        Trust this device for 30 days
                      </div>
                      <div style={{ fontSize:'.6875rem', color:'var(--muted)', lineHeight:1.4, marginTop:2 }}>
                        Skip the 6-digit code on this browser until the trust expires or you sign out of all devices. Sensitive actions (ACC bundles, break-glass, after-hours admin) still require fresh verification.
                      </div>
                    </div>
                  </label>
                </div>
              )}
              {error && <div className="alert alert-danger">{error}</div>}
              <button type="submit" className="btn btn-primary btn-full"
                disabled={loading || (needsMfa ? mfaCode.length !== 6 : !password)}>
                {loading ? 'Signing in…' : needsMfa ? 'Verify' : 'Sign in'}
              </button>
              {needsMfa && (
                <button type="button" onClick={() => { setNeedsMfa(false); setMfaCode(''); setError('') }}
                  style={{background:'none',border:'none',color:'var(--muted)',cursor:'pointer',fontSize:'.8125rem',textDecoration:'underline',display:'block',margin:'.75rem auto 0'}}>
                  Back
                </button>
              )}
            </form>
            <p style={{textAlign:'center',marginTop:'1rem',marginBottom:'.5rem'}}>
              <Link to="/clinician/forgot-password" style={{color:'var(--muted)',fontSize:'.8125rem',textDecoration:'underline'}}>
                Forgot your password?
              </Link>
            </p>
            <p style={{fontSize:'.8125rem',color:'var(--muted)',textAlign:'center',marginTop:'.5rem'}}>
              MCNZ-registered clinicians only.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
