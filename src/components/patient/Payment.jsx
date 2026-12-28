import React, { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { detectNzAddress } from '../../lib/nzAddress'

// Flat $65 consult across every live-consult type (video and phone are the
// same price — patient picks whichever suits them, provider decides on the
// call). ACC-eligible consults charge only the $25 administrative fee — the
// consultation itself is billed direct to ACC (see docs/security-compliance.md
// and Terms §5). International visitor rate is $100 (illness only; ACC still
// covers accidental-injury consults at the standard rate). `message` kept
// for backend repeat-Rx compat but not surfaced as a user-facing product.
// Must stay in sync with api/_windcave-create-session.js PRICES.
const BASE_PRICES = {
  consult: { private: 65, acc: 25, international: 100 },
  video:   { private: 65, acc: 25, international: 100 },
  phone:   { private: 65, acc: 25, international: 100 },
  message: { private: 25, acc: 25, international: 40 },
}
const COUPON_DISCOUNT = 10

// Billing-country dropdown. NZ = local rate. Anything else = international
// rate. Compact list covering top NZ visitor origins + a fallback. We don't
// display a full ISO country list because the price rule is binary
// (NZ vs. non-NZ); more granularity here just adds friction. Blank default
// + mandatory pick — address auto-detect kept biting on ambiguous cases
// (Rebecca Au 2026-11-10: US address silently bucketed as NZ → charged $65).
const BILLING_COUNTRIES = [
  { code: '',      name: 'Select your country…' },
  { code: 'NZ',    name: 'New Zealand' },
  { code: 'AU',    name: 'Australia' },
  { code: 'US',    name: 'United States' },
  { code: 'GB',    name: 'United Kingdom' },
  { code: 'CA',    name: 'Canada' },
  { code: 'DE',    name: 'Germany' },
  { code: 'FR',    name: 'France' },
  { code: 'NL',    name: 'Netherlands' },
  { code: 'CN',    name: 'China' },
  { code: 'JP',    name: 'Japan' },
  { code: 'KR',    name: 'South Korea' },
  { code: 'IN',    name: 'India' },
  { code: 'SG',    name: 'Singapore' },
  { code: 'OTHER', name: 'Other' },
]


// Windcave Hosted Payment Page — embedded iframe integration.
//
// Flow:
//   1. Component mounts → create Windcave session server-side
//   2. Render <iframe src={hppUrl}> on our page (Tere branding preserved)
//   3. Patient enters card details in Windcave's iframe (SAQ A — card
//      data never touches our origin)
//   4. Windcave redirects the iframe to callbackUrls.approved/declined/
//      cancelled — which points at /payment-return
//   5. PaymentReturn.jsx, running INSIDE the iframe, detects it's framed
//      and posts { type:'tere-windcave', status, consultationId } to the
//      parent (this component)
//   6. We re-query /api/windcave-query for authoritative approval, then
//      navigate to /waiting
//
// FPRN webhook remains the source of truth for the consultation's
// payment_status column — the postMessage/query dance is purely for
// smooth UX inside the browser.
//
// Restored 2026-08-27 after Windcave approval landed (task-scope reversal
// of 2026-08-04 rip). Gated behind use_windcave feature flag — stays OFF
// in prod until Vercel WINDCAVE_* live creds are set + flag flipped on.
function WindcavePayment({ consultationId, accEligible, consultationType }) {
  const navigate = useNavigate()
  const [phase, setPhase] = useState('billing')  // billing | loading | ready | verifying | approved | declined
  const [session, setSession] = useState(null)
  const [error, setError]     = useState(null)
  // Promo code state. The client preview is informational — the server
  // re-validates on windcave-create-session so a tampered discountCents
  // never actually makes it onto the Windcave auth. finalCents here is
  // only for the on-page breakdown.
  const [promoInput, setPromoInput] = useState('')
  const [promoApplying, setPromoApplying] = useState(false)
  const [promoError, setPromoError] = useState(null)
  const [promo, setPromo] = useState(null)  // { code, discount_type, discount_value, discount_applied_cents, final_amount_cents } | null

  // Billing country — explicit pick only, no address auto-detect default.
  // The old auto-detect defaulted ambiguous addresses to NZ, which charged a
  // US patient (Rebecca Au, 2026-11-10) the $65 NZ rate instead of $100
  // international. Blank default forces the picker; address detection only
  // supplies a pre-filled hint, which the user still has to confirm.
  const [billingCountry, setBillingCountry] = useState(() => {
    const stored = sessionStorage.getItem('billing_country')
    if (stored) return stored
    return ''
  })
  // Non-binding hint. If the triage address clearly reads non-NZ ("USA",
  // state abbrev, 5-digit ZIP, etc) we surface a small suggestion under the
  // dropdown so the patient can one-tap it. They still have to pick.
  const [countryHint] = useState(() => {
    const address = sessionStorage.getItem('patient_address') || ''
    const detected = detectNzAddress(address)
    if (detected.nz === false) return 'OTHER'
    if (detected.nz === true) return 'NZ'
    return null
  })
  // Password-gated test mode. Ops path: enter shared password → server
  // validates PAYMENT_TEST_PASSWORD env var and drops amount to NZ$0.10 so
  // we can run live Windcave auth/capture/refund on prod. Never persisted —
  // never touches sessionStorage — so a real patient can never inherit the
  // toggle from a prior session on a shared device.
  const [testPanelOpen, setTestPanelOpen] = useState(false)
  const [testPassword, setTestPassword] = useState('')
  const [testUnlocked, setTestUnlocked] = useState(false)
  const [testError, setTestError] = useState(null)
  // Blank country is the "not picked yet" state — don't price as international
  // until the patient has made an explicit choice (we gate the Continue button
  // below). When blank, bias toward the NZ rate for the preview so the big
  // button doesn't read "$100" before the patient has even seen the dropdown.
  const hasBillingCountry = !!billingCountry
  const isInternational = hasBillingCountry && billingCountry !== 'NZ'
  const priceSet = BASE_PRICES[consultationType] || BASE_PRICES.video
  const normalAmount = isInternational
    ? priceSet.international
    : (accEligible === 'yes' ? priceSet.acc : priceSet.private)
  const baseAmount = testUnlocked ? 0.10 : normalAmount
  // Promo preview is applied on top of baseAmount only when test mode is OFF.
  // Test mode (NZ$0.10) does not stack with promos.
  const promoDiscount = (!testUnlocked && promo) ? (promo.discount_applied_cents / 100) : 0
  const amount = Math.max(0, +(baseAmount - promoDiscount).toFixed(2))

  // Promo apply handler. Hits the public check endpoint; result is purely
  // informational for the on-page breakdown. Server-side windcave-create-session
  // re-validates (don't trust client).
  async function tryPromo() {
    const code = promoInput.trim().toUpperCase()
    if (!code) return
    setPromoApplying(true); setPromoError(null)
    try {
      const baseCents = Math.round(baseAmount * 100)
      const qs = `?action=check&code=${encodeURIComponent(code)}&billing_country=${encodeURIComponent(billingCountry)}&base_amount_cents=${baseCents}`
      const r = await apiFetch('/api/promo-codes' + qs)
      const d = await r.json()
      if (!r.ok || !d.valid) {
        setPromoError(d.reason || 'This code is not valid')
        setPromo(null)
      } else {
        setPromo({
          code: d.code,
          discount_type: d.discount_type,
          discount_value: d.discount_value,
          discount_applied_cents: d.discount_applied_cents,
          final_amount_cents: d.final_amount_cents,
        })
      }
    } catch {
      setPromoError('Could not check code. Try again.')
      setPromo(null)
    }
    setPromoApplying(false)
  }

  function clearPromo() {
    setPromo(null)
    setPromoInput('')
    setPromoError(null)
  }

  async function startSession(intlOverride) {
    setPhase('loading'); setError(null); setTestError(null)
    const intl = typeof intlOverride === 'boolean' ? intlOverride : isInternational
    try {
      const r = await apiFetch('/api/windcave-create-session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId, accEligible, consultationType,
          isInternational: intl,
          ...(billingCountry ? { billingCountry } : {}),
          ...(testUnlocked && testPassword ? { testPassword } : {}),
          ...(promo && !testUnlocked ? { promo_code: promo.code } : {}),
        }),
      })
      const data = await r.json()
      if (!r.ok || !data.hppUrl) {
        setError(data.error || 'Could not start payment. Please try again.')
        setPhase('declined')
        return
      }
      // Server is authoritative on the amount. If we asked for test mode but
      // came back with the full price, the password was wrong — surface it
      // so the operator isn't accidentally about to charge a real card.
      if (testUnlocked && data.amount !== 10) {
        setTestError('Test password did not match on the server — full price returned. Cancel and try again.')
      }
      setSession(data)
      setPhase('ready')
      // Funnel instrumentation — fires once per successful Windcave session
      // create. Pairs with the `payment_returned` event from PaymentReturn
      // so we can measure abandonment INSIDE the Windcave iframe (session
      // created but never returned = patient closed tab at HPP). Added
      // 2026-12-28 after Isla Spence incident (session created, no auth,
      // no FPRN, no return — fully invisible drop-off without this pair).
      try {
        const { fireFunnelEvent } = await import('../../lib/funnelClient')
        fireFunnelEvent('payment_session_created', {
          consultationId,
          meta: { intl: !!intl, test_mode: !!(testUnlocked && testPassword) },
        })
      } catch {}
    } catch {
      setError('Could not reach payment service. Please try again.')
      setPhase('declined')
    }
  }

  function confirmBilling() {
    if (!billingCountry) return
    sessionStorage.setItem('billing_country', billingCountry)
    startSession(billingCountry !== 'NZ')
  }

  // Always show the billing picker on landing. Earlier build auto-skipped
  // when sessionStorage.billing_country was set (declined-payment retry
  // convenience) but that also hides the Test-patient toggle. The dropdown
  // pre-selects from sessionStorage anyway, so the retry cost is one extra
  // click — worth it to keep the test-mode link reachable on every visit.

  // Listen for postMessage from the iframe's callback page.
  // MUST be declared before any conditional returns — React's Rules of Hooks
  // require the same number of hook calls on every render. Previously this
  // hook lived after `if (phase === 'billing') return ...` which caused
  // React error #310 when phase transitioned from 'billing' → 'ready'.
  useEffect(() => {
    if (phase !== 'ready' || !session) return
    async function onMessage(e) {
      if (e.origin !== window.location.origin) return
      if (e.data?.type !== 'tere-windcave') return
      const { status } = e.data
      if (status === 'approved') {
        setPhase('verifying')
        try {
          const r = await apiFetch(`/api/windcave-query?sessionId=${encodeURIComponent(session.sessionId)}`)
          const q = await r.json()
          if (q.approved) {
            setPhase('approved')
            // Route mirrors the back-button guard below — video/phone/consult
            // go to /vitals so the patient records vitals before the doctor
            // picks up; async message skips vitals and lands on the sent-page.
            const forwardTo = consultationType === 'message'
              ? '/message-sent'
              : `/vitals/${consultationId}`
            setTimeout(() => navigate(forwardTo, { replace: true }), 900)
          } else {
            setError('Payment could not be verified. Please try again.')
            setPhase('declined')
          }
        } catch {
          setError('Could not verify payment. If you were charged, please contact support.')
          setPhase('declined')
        }
      } else {
        setError(status === 'cancelled' ? 'Payment cancelled.' : 'Payment was not approved. Please try again with a different card.')
        setPhase('declined')
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [phase, session, navigate])

  if (phase === 'billing') return (
    <div>
      <div className="card" style={{padding:'1.5rem'}}>
        <h2 style={{marginBottom:'.5rem'}}>Where will you be paying from?</h2>
        <p style={{fontSize:'.9375rem',color:'#6B7280',marginBottom:'1.25rem'}}>
          This sets your consultation price. NZ residents pay the local rate; international
          visitors pay a flat NZ$100.
        </p>
        <label style={{ display:'block', fontSize:'.8125rem', fontWeight:700, color:'#0D2B45', marginBottom:'.4rem' }}>
          Billing country
        </label>
        <select value={billingCountry} onChange={e => setBillingCountry(e.target.value)}
          style={{ width:'100%', padding:'.65rem .7rem', fontSize:'.9375rem', fontFamily:'Plus Jakarta Sans, sans-serif', color: billingCountry ? '#1A2A33' : '#9CA3AF', background:'white', border:`1.5px solid ${billingCountry ? '#E2E8F0' : '#FCA5A5'}`, borderRadius:8, cursor:'pointer', marginBottom:'.5rem' }}>
          {BILLING_COUNTRIES.map(c => (
            <option key={c.code || 'blank'} value={c.code} disabled={c.code === ''}>{c.name}</option>
          ))}
        </select>
        {!billingCountry && countryHint && (
          <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:'.6rem' }}>
            From your address this looks like{' '}
            <button type="button" onClick={() => setBillingCountry(countryHint)}
              style={{ background:'none', border:'none', padding:0, color:'#0B6E76', fontWeight:600, textDecoration:'underline', cursor:'pointer', fontSize:'.75rem', fontFamily:'inherit' }}>
              {countryHint === 'NZ' ? 'New Zealand' : 'outside New Zealand'}
            </button>
            . Please confirm.
          </div>
        )}
        {!billingCountry && !countryHint && (
          <div style={{ fontSize:'.75rem', color:'#B91C1C', marginBottom:'.6rem' }}>
            Please pick where you are paying from to see your price.
          </div>
        )}
        {billingCountry && isInternational ? (
          <div style={{ fontSize:'.8125rem', color:'#6B7280', lineHeight:1.55, marginBottom:'.75rem' }}>
            International visitor rate: <strong>NZ${priceSet.international}</strong>. Includes an itemised receipt suitable for travel-insurance claims.
            {accEligible === 'yes' && (
              <div style={{ marginTop:'.5rem', fontSize:'.75rem', color:'#B45309', fontStyle:'italic' }}>
                * Full price applies — ACC is only available to NZ residents.
              </div>
            )}
          </div>
        ) : billingCountry ? (
          <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'.75rem' }}>
            New Zealand resident rate: <strong>NZ${accEligible === 'yes' ? priceSet.acc : priceSet.private}</strong>
            {accEligible === 'yes' ? ' — ACC covers the consultation itself.' : '.'}
          </div>
        ) : null}
        {/* Promo code input. Preview only — server re-validates on charge. */}
        {!testUnlocked && (
          <div style={{ marginBottom:'.75rem', padding:'.65rem .75rem', background: promo ? '#F0FDF4' : '#F8FAFC', border: `1px solid ${promo ? '#BBF7D0' : '#E2E8F0'}`, borderRadius: 8 }}>
            {promo ? (
              <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:'.5rem' }}>
                <div style={{ fontSize:'.8125rem', color:'#065F46' }}>
                  <strong>✓ Code applied: {promo.code}</strong>
                  <div style={{ fontSize:'.75rem', color:'#047857', marginTop: 2 }}>
                    NZ${(promo.discount_applied_cents / 100).toFixed(2)} off, new total NZ${(promo.final_amount_cents / 100).toFixed(2)}
                  </div>
                </div>
                <button type="button" onClick={clearPromo}
                  style={{ background:'none', border:'none', color:'#065F46', textDecoration:'underline', cursor:'pointer', fontSize:'.75rem' }}>
                  remove
                </button>
              </div>
            ) : (
              <>
                <label style={{ display:'block', fontSize:'.75rem', fontWeight:700, color:'#0D2B45', marginBottom:'.3rem' }}>
                  Promo code (optional)
                </label>
                <div style={{ display:'flex', gap:'.4rem' }}>
                  <input type="text" value={promoInput}
                    onChange={e => setPromoInput(e.target.value.toUpperCase())}
                    onKeyDown={e => { if (e.key === 'Enter' && promoInput.trim()) tryPromo() }}
                    placeholder="e.g. SPRING50"
                    style={{ flex:1, padding:'.45rem .55rem', fontSize:'.875rem', border:'1.5px solid #E2E8F0', borderRadius:6, fontFamily:'inherit', textTransform:'uppercase' }} />
                  <button type="button" disabled={!promoInput.trim() || promoApplying}
                    onClick={tryPromo}
                    style={{ background:'#0B6E76', color:'white', border:'none', padding:'.45rem .9rem', borderRadius:6, fontSize:'.8125rem', fontWeight:600, cursor: promoInput.trim() ? 'pointer' : 'not-allowed', opacity: (promoInput.trim() && !promoApplying) ? 1 : 0.5 }}>
                    {promoApplying ? '…' : 'Apply'}
                  </button>
                </div>
                {promoError && (
                  <div style={{ fontSize:'.75rem', color:'#B91C1C', marginTop:'.35rem' }}>
                    {promoError}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {testUnlocked ? (
          <div style={{ background:'#FFFBEB', border:'1px solid #FCD34D', borderRadius:8, padding:'.6rem .75rem', marginBottom:'.75rem', fontSize:'.8125rem', color:'#92400E' }}>
            <strong>Test mode ON</strong> — this session will charge NZ$0.10 for live payment/refund testing.
            <button type="button" onClick={() => { setTestUnlocked(false); setTestPassword('') }}
              style={{ marginLeft:'.5rem', background:'none', border:'none', color:'#92400E', textDecoration:'underline', cursor:'pointer', fontSize:'.75rem' }}>
              turn off
            </button>
          </div>
        ) : testPanelOpen ? (
          <div style={{ display:'flex', gap:'.4rem', marginBottom:'.75rem' }}>
            <input type="password" value={testPassword} onChange={e => setTestPassword(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && testPassword) { setTestUnlocked(true) } }}
              autoFocus placeholder="Admin password"
              style={{ flex:1, padding:'.45rem .55rem', fontSize:'.875rem', border:'1.5px solid #E2E8F0', borderRadius:6, fontFamily:'inherit' }} />
            <button type="button" disabled={!testPassword}
              onClick={() => setTestUnlocked(true)}
              style={{ background:'#0B6E76', color:'white', border:'none', padding:'.45rem .8rem', borderRadius:6, fontSize:'.8125rem', fontWeight:600, cursor: testPassword ? 'pointer' : 'not-allowed', opacity: testPassword ? 1 : 0.5 }}>
              Apply
            </button>
            <button type="button" onClick={() => { setTestPanelOpen(false); setTestPassword('') }}
              style={{ background:'none', border:'none', color:'#6B7280', fontSize:'.75rem', cursor:'pointer' }}>
              cancel
            </button>
          </div>
        ) : (
          <button type="button" onClick={() => setTestPanelOpen(true)}
            style={{ display:'block', background:'none', border:'none', color:'#9CA3AF', fontSize:'.6875rem', padding:'.25rem 0', cursor:'pointer', marginBottom:'.4rem', fontFamily:'Plus Jakarta Sans, sans-serif', textDecoration:'underline' }}>
            Admin
          </button>
        )}
        <button type="button" onClick={confirmBilling} disabled={!hasBillingCountry && !testUnlocked}
          className="btn btn-primary btn-full"
          style={{marginTop:'.5rem', ...(testUnlocked ? { background:'#B45309', borderColor:'#B45309' } : {}), ...((!hasBillingCountry && !testUnlocked) ? { opacity: 0.5, cursor: 'not-allowed' } : {})}}>
          {testUnlocked
            ? `Continue — NZ$0.10 (TEST)`
            : (hasBillingCountry ? `Continue — NZ$${amount}` : 'Select your country to continue')}
        </button>
      </div>
    </div>
  )

  if (phase === 'loading') return (
    <div style={{ textAlign: 'center', padding: '2rem 0' }}>
      <div className="spinner" style={{ margin: '0 auto 1rem' }} />
      <div style={{ color: '#6B7280' }}>Preparing secure payment…</div>
    </div>
  )

  if (phase === 'approved') return (
    <div style={{ textAlign: 'center', padding: '1.5rem 0' }}>
      <div style={{ fontSize: '2.5rem', marginBottom: '.75rem' }}>✅</div>
      <h2 style={{ color: '#0D2B45', fontWeight: 700, marginBottom: '.5rem' }}>Payment confirmed</h2>
      <p style={{ color: '#374151' }}>Taking you to the waiting room…</p>
    </div>
  )

  if (phase === 'declined') return (
    <div>
      <h2 style={{ color: '#0D2B45', fontWeight: 700, marginBottom: '.5rem' }}>Payment not completed</h2>
      <p style={{ color: '#374151', marginBottom: '1.25rem' }}>{error || 'Please try again.'}</p>
      <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
        <button onClick={startSession}
          style={{ background: '#0B6E76', color: 'white', border: 'none', padding: '.75rem 1.25rem', borderRadius: 99, fontWeight: 700, cursor: 'pointer', fontSize: '.9375rem' }}>
          Try again
        </button>
        <button onClick={() => navigate('/contact?source=payment_failed')}
          style={{ background: 'white', color: '#0B6E76', border: '2px solid #0B6E76', padding: '.6875rem 1.125rem', borderRadius: 99, fontWeight: 700, cursor: 'pointer', fontSize: '.9375rem' }}>
          Contact support
        </button>
      </div>
    </div>
  )

  // phase === 'ready' or 'verifying'
  const displayAmount = session?.amount != null ? (session.amount / 100).toFixed(2) : amount
  return (
    <div>
      {testUnlocked && !testError && (
        <div style={{ background:'#FFFBEB', border:'1px solid #FCD34D', borderRadius:8, padding:'.6rem .75rem', marginBottom:'.75rem', fontSize:'.8125rem', color:'#92400E' }}>
          <strong>TEST MODE</strong> — this iframe will charge NZ$0.10 to a live card. Refundable via admin.
        </div>
      )}
      {testError && (
        <div style={{ background:'#FEF2F2', border:'1px solid #FCA5A5', borderRadius:8, padding:'.6rem .75rem', marginBottom:'.75rem', fontSize:'.8125rem', color:'#991B1B' }}>
          <strong>Test password rejected.</strong> {testError}
        </div>
      )}
      <div className="card" style={{padding:'1.5rem',marginBottom:'1rem'}}>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',marginBottom:'1.25rem'}}>
          <div>
            <h2 style={{marginBottom:'.25rem'}}>Consultation fee</h2>
            <p style={{fontSize:'.9375rem'}}>
              Consultation with an Emergency Medicine physician
              {accEligible === 'yes' ? ' — ACC administrative fee' : ''}
            </p>
          </div>
          <div style={{textAlign:'right'}}>
            <div style={{fontSize:'2rem',fontWeight:700,color:'var(--navy)'}}>
              ${displayAmount}
            </div>
          </div>
        </div>

        {accEligible === 'yes' ? (
          <div style={{background:'#F0FDF4',border:'1px solid #BBF7D0',borderRadius:'var(--radius-sm)',padding:'1rem',marginBottom:'1.25rem',fontSize:'.875rem',lineHeight:1.7}}>
            <div style={{display:'flex',alignItems:'center',gap:'.625rem',marginBottom:'.5rem'}}>
              <span style={{fontSize:'1.1rem'}}>✓</span>
              <strong style={{color:'#065F46'}}>ACC covered — $25 administrative fee</strong>
            </div>
            <div style={{fontSize:'.8125rem',color:'#065F46'}}>If your visit is for an eligible injury, ACC covers the consultation. You pay a $25 administrative fee to Tere for lodging your ACC claim and looking after your records. If ACC declines cover (for example, pre-existing conditions or gradual onset), our standard consult fee applies.</div>
          </div>
        ) : (
          <div style={{background:'#F0F9FA',border:'1px solid #D4EEF0',borderRadius:'var(--radius-sm)',padding:'1rem',marginBottom:'1.25rem',fontSize:'.875rem',lineHeight:1.7}}>
            <strong style={{display:'block',marginBottom:'.5rem',color:'#0D2B45'}}>About this fee</strong>
            <div style={{fontSize:'.8125rem',color:'#6B7280',marginBottom:'.5rem'}}>
              This is a private telehealth consultation with an Emergency Medicine physician. Prescriptions and referrals are included.
            </div>
            <div style={{fontSize:'.8125rem',color:'#6B7280'}}>If your condition turns out to be ACC-eligible during the consultation, your clinician will lodge a claim and the difference will be refunded to your card.</div>
          </div>
        )}

        <div style={{background:'var(--bg)',borderRadius:'var(--radius-sm)',padding:'.875rem',marginBottom:'1.25rem',fontSize:'.8125rem',lineHeight:1.7,color:'#6B7280'}}>
          🔒 <strong>Card hold:</strong> Your card is held at up to <strong>${displayAmount}</strong> but <strong>not charged</strong> until your consultation is complete. Cancel before it starts and the hold is released automatically.
        </div>

        {phase === 'verifying' && (
          <div style={{ background: '#F0F9FA', border: '1px solid #BAE6E9', borderRadius: 10, padding: '.75rem 1rem', marginBottom: '.75rem', fontSize: '.8125rem', color: '#0B4F5A', display: 'flex', alignItems: 'center', gap: '.5rem' }}>
            <div className="spinner" style={{ width: 16, height: 16, borderWidth: 2, margin: 0, flexShrink: 0 }} />
            Confirming payment with Windcave…
          </div>
        )}

        <iframe
          src={session?.hppUrl}
          title="Windcave secure payment"
          style={{ width: '100%', height: 720, border: '1px solid #E5E7EB', borderRadius: 12, background: 'white', display: 'block' }}
          scrolling="auto"
          allow="payment"
        />
      </div>
      <div style={{textAlign:'center'}}>
        <div style={{fontSize:'.75rem',color:'var(--muted)',marginBottom:'.5rem'}}>
          🔒 Card entry is hosted securely by <strong>Windcave</strong> — Tere never sees your card details.
        </div>
        <div style={{display:'flex',justifyContent:'center',gap:'1.25rem',flexWrap:'wrap'}}>
          <button type="button"
            onClick={() => navigate('/')}
            style={{background:'none',border:'none',color:'var(--muted)',fontSize:'.8125rem',cursor:'pointer',textDecoration:'underline'}}>
            Cancel and start over
          </button>
        </div>
      </div>
    </div>
  )
}

export default function Payment() {
  const navigate = useNavigate()
  const consultationId   = sessionStorage.getItem('consultationId')
  const accEligible      = sessionStorage.getItem('accEligible') || 'no'
  const consultationType = sessionStorage.getItem('consultationType') || 'consult'
  useEffect(() => {
    if (!consultationId) { navigate('/start'); return }
    // Back-button guard: if the patient already paid for THIS
    // consultation, rendering the payment form again risks a duplicate
    // charge. Verify against the DB (not sessionStorage) so a stale
    // paymentIntentId from a previous completed visit doesn't
    // accidentally block a legitimate new payment.
    let cancelled = false
    ;(async () => {
      try {
        const { getConsultation } = await import('../../lib/supabase')
        const c = await getConsultation(consultationId)
        if (cancelled) return
        // 'pre_triage' and 'draft' → not yet paid, show form.
        // 'waiting' or beyond → already paid, forward to next step.
        const PAID_STATUSES = new Set(['waiting','vitals_requested','vitals_complete','ready','in_progress','waitlisted','complete','completed'])
        if (c && PAID_STATUSES.has(c.status)) {
          const forwardTo = consultationType === 'message'
            ? '/message-sent'
            : `/vitals/${consultationId}`
          navigate(forwardTo, { replace: true })
        }
      } catch { /* If lookup fails, show the form and let server-side + Windcave FPRN idempotency handle it. */ }
    })()
    return () => { cancelled = true }
  }, [consultationId, consultationType, navigate])

  return (
    <div className="page">
      <nav className="navbar">
        <div style={{display:'flex',alignItems:'center',gap:'1rem'}}>
          <button onClick={() => navigate('/consultation-type')} style={{background:'none',border:'none',color:'rgba(255,255,255,.7)',cursor:'pointer',fontSize:'1.1rem',padding:'0',lineHeight:1}} aria-label="Go back">←</button>
          <span className="navbar-brand" onClick={() => navigate('/')} style={{cursor:'pointer',userSelect:'none',transition:'opacity .15s'}} onMouseEnter={e=>e.currentTarget.style.opacity='.8'} onMouseLeave={e=>e.currentTarget.style.opacity='1'} role="link" aria-label="Tere Health — go to home">Tere</span>
        </div>
      </nav>
      <div className="container" style={{paddingTop:'2rem',paddingBottom:'3rem',maxWidth:480}}>
        <WindcavePayment consultationId={consultationId} accEligible={accEligible} consultationType={consultationType} />
        <p style={{fontSize:'.8125rem',color:'var(--muted)',marginTop:'1.25rem',textAlign:'center'}}>
          Emergency? Call <strong>111</strong> immediately.
        </p>
      </div>
    </div>
  )
}
