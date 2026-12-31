import React, { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useConsultId } from '../../lib/consultUrl'
import { getPatientConsult, patientUpdateConsultation, sendPatientHeartbeat, patientUploadDocument } from '../../lib/supabase'
import { apiFetch } from '../../lib/api'
import { requestUserLocation, nearestPharmacies, formatDistance } from '../../lib/nearestPharmacy'
import { useAutoT } from '../../lib/i18n'

const VAPID_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY

function urlBase64ToUint8Array(b64) {
  const padding = '='.repeat((4 - (b64.length % 4)) % 4)
  const base64 = (b64 + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = window.atob(base64)
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)))
}

async function registerPatientPush(consultationId) {
  try {
    const isNative = window.Capacitor?.isNativePlatform?.()
    if (isNative) {
      const { PushNotifications } = await import('@capacitor/push-notifications')
      const status = await PushNotifications.checkPermissions()
      let perm = status.receive
      if (perm === 'prompt' || perm === 'prompt-with-rationale') {
        const result = await PushNotifications.requestPermissions()
        perm = result.receive
      }
      if (perm !== 'granted') return
      await PushNotifications.register()
      PushNotifications.addListener('registration', async (tokenData) => {
        await apiFetch('/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            consultationId,
            token: tokenData.value,
            platform: window.Capacitor.getPlatform(),
          }),
        })
      })
    } else if ('serviceWorker' in navigator && 'PushManager' in window && VAPID_KEY) {
      if (Notification.permission === 'denied') return
      const perm = await Notification.requestPermission()
      if (perm !== 'granted') return
      const reg = await navigator.serviceWorker.ready
      const existing = await reg.pushManager.getSubscription()
      const sub = existing || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(VAPID_KEY) })
      await apiFetch('/api/push-subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId, subscription: sub.toJSON() }),
      })
    }
  } catch {}
}

function fmtCountdown(secs) {
  if (secs <= 0) return '0:00:00'
  const h = Math.floor(secs / 3600)
  const m = Math.floor((secs % 3600) / 60)
  const s = secs % 60
  return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`
}

function RejoinQueueButton({ consultationId }) {
  const [state, setState] = useState('idle') // idle | pending | success | error | gone
  const [message, setMessage] = useState(null)

  async function rejoin() {
    if (!consultationId || state === 'pending') return
    setState('pending')
    setMessage(null)
    try {
      const r = await apiFetch('/api/waiting-rescue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId }),
      })
      const j = await r.json().catch(() => ({}))
      if (r.ok && j.ok) {
        setState('success')
        setTimeout(() => window.location.reload(), 400)
        return
      }
      if (r.status === 404 || j.code === 'GONE') {
        setState('gone')
        setMessage(j.error || 'Consultation not found.')
        return
      }
      setState('error')
      setMessage(j.error || 'Could not rejoin the queue. Please try again in a minute.')
    } catch {
      setState('error')
      setMessage('Network error. Please try again.')
    }
  }

  if (state === 'gone') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '.5rem' }}>
        <div style={{ fontSize: '.8125rem', color: '#FCA5A5', maxWidth: 280, textAlign: 'center' }}>{message}</div>
        <a href="/" style={{ display: 'inline-block', background: '#0B6E76', color: 'white', padding: '.75rem 1.5rem', borderRadius: 999, textDecoration: 'none', fontWeight: 700, fontSize: '.9375rem' }}>
          Start a new consultation
        </a>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '.375rem' }}>
      <button
        type="button"
        onClick={rejoin}
        disabled={state === 'pending' || state === 'success'}
        style={{
          background: state === 'success' ? '#16A34A' : '#0B6E76',
          color: 'white',
          padding: '.75rem 1.5rem',
          borderRadius: 999,
          border: 'none',
          fontWeight: 700,
          fontSize: '.9375rem',
          cursor: state === 'pending' ? 'wait' : 'pointer',
          opacity: state === 'pending' ? 0.7 : 1,
          minWidth: 220,
        }}
      >
        {state === 'pending' ? 'Rejoining queue…' : state === 'success' ? 'Back in queue' : 'Try to rejoin the queue'}
      </button>
      {state === 'error' && message && (
        <div style={{ fontSize: '.75rem', color: '#FCA5A5', maxWidth: 280, textAlign: 'center' }}>{message}</div>
      )}
    </div>
  )
}

async function ensureWaiting(consultationId) {
  if (!consultationId || consultationId.startsWith('demo')) return
  try {
    await apiFetch('/api/confirm-waiting', {
      method: 'POST',
      body: JSON.stringify({ consultationId }),
    })
  } catch {}
}

export default function WaitingRoom() {
  const navigate = useNavigate()
  const idParam = useConsultId()
  const [providerName, setProviderName] = useState(null)
  const consultationId = idParam || sessionStorage.getItem('consultationId')
  const pushFiredRef = useRef(false)
  const [createdAt, setCreatedAt] = useState(null)
  const [secsLeft, setSecsLeft] = useState(null)

  // Pharmacy card + picker. Patient chose one in triage; they can swap it
  // here if they realise it's closed / far away. Updates land on the
  // consultations row via /api/patient-consult so the provider sees the
  // new pharmacy when they pick up the consult.
  // Patient-side upload widget state (task #227). Files uploaded here appear
  // in the provider chart under "📥 Patient uploads" — separate from provider
  // files. Scoped to this consultationId only via /api/patient-upload.
  const [uploadTitle, setUploadTitle] = useState('')
  const [uploadFile, setUploadFile]   = useState(null)
  const [uploading, setUploading]     = useState(false)
  const [uploadMsg, setUploadMsg]     = useState(null)
  const [uploadedCount, setUploadedCount] = useState(0)
  // Confirm modal for the Cancel button. Added 2026-12-28 after the Dianne
  // Margaret Jordan incident where a paid+waiting consult was cancelled by
  // an accidental tap; the patient then re-triaged twice before completing
  // payment again, leaving two orphan $65 auths on her card.
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false)
  // Ring state — fires when provider starts the call. Shows a full-screen
  // "Join call" card + chime + title flash so a backgrounded tab still gets
  // the patient's attention. Replaces the silent auto-navigate that was
  // missing patients whose tab Safari had suspended. Auto-navigates after
  // 45s as a backup so a patient who can't tap doesn't miss the call entirely.
  const [ringing, setRinging] = useState(false)
  const [pharmacyName, setPharmacyName] = useState(null)
  const [pharmacyId, setPharmacyId] = useState(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pharmacyIndex, setPharmacyIndex] = useState(null)
  const [pharmacyQuery, setPharmacyQuery] = useState('')
  const [savingPharmacy, setSavingPharmacy] = useState(false)
  // Geolocation-derived nearest 3 emailable pharmacies. null = not yet requested
  // or user denied / no coords in the register — either way we just hide the block
  // and fall back to text search.
  const [nearestByLocation, setNearestByLocation] = useState(null)

  const t = useAutoT({
    kiaOra: 'Kia ora, {name}',
    requestSubmitted: 'Request submitted',
    from8am: 'From 8am',
    yourDoctorWhenAvailable: 'your doctor will contact you when available',
    windowClosed: 'Window closed',
    timeRemaining: 'time remaining in your 2-hour window',
    reviewLineMessage: '{who} review your notes and send you a written reply {when}.',
    reviewLineVideo: '{who} review your notes and video call you {when}.',
    reviewLinePhone: '{who} review your notes and call you {when}.',
    aDoctorWill: 'A doctor will',
    willWord: 'will',
    withinFrom8am: 'from 8am',
    within2h: 'within 2 hours',
    watchEmail: 'Watch your email',
    keepDeviceNearby: 'Keep your device nearby',
    replyByEmailFrom8am: 'Your doctor\'s written reply will arrive by email from 8am.',
    replyByEmailIn2h: 'Your doctor\'s written reply will arrive by email within 2 hours.',
    callFrom8am: 'Your doctor will start the call from 8am. Video is optional — turn it on any time.',
    callNotify: 'You\'ll get a notification when the call starts. Video is optional — turn it on any time.',
    emailLinkJoin: 'You\'ll receive an email with a link to join your consultation.',
    prescriptionPharmacy: 'Prescription pharmacy',
    pharmacyExplain: 'If your doctor issues a prescription, it will be sent here. Please check the pharmacy is open when you need it.',
    changePharmacy: 'Change pharmacy',
    shareDoc: 'Send a photo of your concern',
    docsSent: '({n} sent)',
    docExplain: 'Rash, wound, or anything you want the doctor to see? Snap a photo with your phone. Only your treating clinician sees it.',
    docTitlePh: 'Short description (optional)',
    docDefaultTitle: 'Photo of my concern',
    takePhotoBtn: '📷 Take or choose a photo',
    sending: 'Sending…',
    sendToDoctor: 'Send to doctor',
    sentToDoctor: 'Sent to your doctor',
    stepSubmitted: 'Submitted',
    stepDrReviewing: 'Dr reviewing',
    stepCallback: 'Callback',
    cardHeld: 'Card held, not charged yet',
    cardHeldBody: 'Your card is held but you won\'t be charged until your doctor contacts you. Cancel anytime and the hold is released automatically.',
    cancelBtn: 'Cancel — remove me from the queue',
    emergencyPrefix: 'Emergency? Call',
    emergencySuffix: 'immediately',
    mentalHealth: 'Mental health: call or text',
    tereNotWorking: 'If Tere isn\'t working: email',
    orUrgent: '— or for anything urgent, always call',
    choosePharmacy: 'Choose your pharmacy',
    searchByName: 'Search by pharmacy name or suburb',
    closestToYou: '📍 Closest to you',
    locationOnlySort: 'Your location is only used to sort — nothing is sent to Tere.',
    searchPh: 'e.g. Unichem Whanganui',
    loadingPharmacies: 'Loading pharmacy list…',
    typeAtLeast2: 'Type at least 2 characters to search.',
    noPharmaciesMatched: 'No pharmacies matched. Try a different name or suburb.',
  })

  const patientName = (sessionStorage.getItem('patientName') || '').split(' ')[0] || null
  const consultType = sessionStorage.getItem('consultationType') || 'video'
  const afterHours  = sessionStorage.getItem('after_hours') === 'true'

  async function cancelConsultation() {
    try {
      await patientUpdateConsultation(consultationId, { status: 'cancelled' })
      const paymentIntentId = sessionStorage.getItem('paymentIntentId')
      if (paymentIntentId) {
        await apiFetch('/api/cancel-payment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paymentIntentId })
        })
      }
    } catch {}
    sessionStorage.clear()
    navigate('/start')
  }

  useEffect(() => {
    ensureWaiting(consultationId)
  }, [consultationId])

  // Presence heartbeat — pings /api/patient-heartbeat every 15s so the provider's
  // Call button can decide LiveKit-vs-phone routing based on how recently the
  // patient was seen. Server gate threshold is 120s (patientPresence.js).
  //
  // The plain setInterval is fragile on real mobile hardware: iOS Safari
  // throttles/suspends timers 20-40s after the tab backgrounds (screen off,
  // user swipes to Messages to copy the SMS link, Safari tab-switch, etc.)
  // and one lost tick on a network flap has no retry. The waiting-room gate
  // then reports the patient as "not present" even though she's physically
  // there — the 2026-12-28 Jennison incident shape. Three additive triggers
  // keep `last_seen_at` fresh around those backgrounding windows without
  // changing the server threshold:
  //
  //   (1) visibilitychange → fire heartbeat immediately when the tab regains
  //       focus. Covers "she came back to the page" after reading the SMS.
  //   (2) pagehide → navigator.sendBeacon the heartbeat before the tab
  //       suspends. Guarantees last_seen_at is at most ~1s stale when iOS
  //       pauses the ticker. sendBeacon runs even after the handler returns
  //       so it survives backgrounding; regular fetch gets killed.
  //   (3) online → fire heartbeat when the network recovers. Covers rural
  //       4G/Starlink flaps that would otherwise burn a missed tick.
  useEffect(() => {
    if (!consultationId || consultationId.startsWith('demo')) return
    sendPatientHeartbeat(consultationId)
    const id = setInterval(() => sendPatientHeartbeat(consultationId), 15000)

    function onVisible() {
      if (document.visibilityState === 'visible') sendPatientHeartbeat(consultationId)
    }
    function onOnline() { sendPatientHeartbeat(consultationId) }
    function onPageHide() {
      // sendBeacon returns false if queue is full or the browser rejects
      // the call; we don't retry because the next mount (or the next visible
      // fire on return) will bump last_seen_at anyway. Empty body is fine —
      // the endpoint only reads the `id` query param.
      try {
        const url = `/api/patient-heartbeat?id=${encodeURIComponent(consultationId)}`
        if (navigator.sendBeacon) {
          navigator.sendBeacon(url, new Blob([], { type: 'application/octet-stream' }))
        } else {
          // Older browsers: best-effort sync fetch with keepalive so it
          // survives the unload handler returning.
          fetch(url, { method: 'POST', keepalive: true }).catch(() => {})
        }
      } catch {}
    }

    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    window.addEventListener('pagehide', onPageHide)

    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [consultationId])

  // Flip in_waiting_room=true so this consult becomes visible in the provider
  // queue as truly ready. Also promotes status → 'waiting' — employer-paid
  // consults start as 'vitals_requested' (WorkIntake) and go through vitals
  // (patient-consult PATCH bumps to 'vitals_complete') before landing here.
  // The patient-consult endpoint gates status='waiting' on payment_intent_id
  // or employer_paid=true, so this is safe for both flows and idempotent.
  useEffect(() => {
    if (!consultationId || consultationId.startsWith('demo')) return
    let cancelled = false
    const attempt = async (tryNum) => {
      try {
        await patientUpdateConsultation(consultationId, { in_waiting_room: true, status: 'waiting' })
      } catch (e) {
        if (cancelled) return
        console.error(`[WaitingRoom] in_waiting_room PATCH failed (attempt ${tryNum}):`, e?.message || e)
        if (tryNum < 4) {
          setTimeout(() => attempt(tryNum + 1), 500 * Math.pow(2, tryNum - 1))
        } else {
          console.error('[WaitingRoom] in_waiting_room PATCH exhausted retries; relying on sweep cron to catch this consult')
        }
      }
    }
    attempt(1)
    return () => { cancelled = true }
  }, [consultationId])

  // Fetch created_at for the countdown + hydrate the pharmacy card from the
  // consult row (patient picked it in triage; may swap here).
  useEffect(() => {
    if (!consultationId || consultationId.startsWith('demo')) return
    getPatientConsult(consultationId).then(c => {
      if (c?.created_at) setCreatedAt(c.created_at)
      if (c?.pharmacy) setPharmacyName(c.pharmacy)
      if (c?.pharmacy_id) setPharmacyId(c.pharmacy_id)
    }).catch(() => {})
  }, [consultationId])

  // Lazy-load Medsafe pharmacy register the first time the picker opens,
  // then filter to pharmacies that have a dispensary_email on file (fax was
  // decommissioned 2026-08-01).
  useEffect(() => {
    if (!pickerOpen || pharmacyIndex !== null) return
    let cancelled = false
    ;(async () => {
      try {
        const [registerRes, { fetchEmailablePharmacyIds }] = await Promise.all([
          fetch('/pharmacies.json'),
          import('../../lib/supabase'),
        ])
        const list = registerRes.ok ? await registerRes.json() : []
        if (!Array.isArray(list)) { if (!cancelled) setPharmacyIndex([]); return }
        const emailable = await fetchEmailablePharmacyIds()
        const filtered = emailable && emailable.size > 0
          ? list.filter(p => emailable.has(p.id))
          : list
        if (!cancelled) setPharmacyIndex(filtered)
      } catch {
        if (!cancelled) setPharmacyIndex([])
      }
    })()
    return () => { cancelled = true }
  }, [pickerOpen, pharmacyIndex])

  // Once the picker is open and the register has loaded (with lat/lng from the
  // scripts/geocode_pharmacies.py run), ask the browser for the user's coords
  // and compute the 3 closest emailable pharmacies. Runs only when the picker
  // opens — no prompt until the patient actually needs to choose.
  useEffect(() => {
    if (!pickerOpen || !Array.isArray(pharmacyIndex) || pharmacyIndex.length === 0) return
    if (nearestByLocation !== null) return
    let cancelled = false
    ;(async () => {
      try {
        const coords = await requestUserLocation()
        if (cancelled) return
        setNearestByLocation(nearestPharmacies(coords, pharmacyIndex, 3))
      } catch {
        if (!cancelled) setNearestByLocation([])
      }
    })()
    return () => { cancelled = true }
  }, [pickerOpen, pharmacyIndex, nearestByLocation])

  const pharmacyResults = (() => {
    const q = pharmacyQuery.trim().toLowerCase()
    if (q.length < 2 || !pharmacyIndex) return []
    // Token match (2026-10-03) — see AITriage/WorkIntake comment.
    const tokens = q.split(/\s+/).filter(t => t.length >= 2)
    if (!tokens.length) return []
    const nameHits = []
    const otherHits = []
    for (const p of pharmacyIndex) {
      const name    = (p.premises_name || '').toLowerCase()
      const address = (p.address       || '').toLowerCase()
      const town    = (p.town          || '').toLowerCase()
      const region  = (p.region        || '').toLowerCase()
      const haystack = `${name} ${address} ${town} ${region}`
      if (!tokens.every(t => haystack.includes(t))) continue
      if (tokens.every(t => name.includes(t))) nameHits.push(p)
      else otherHits.push(p)
      if (nameHits.length + otherHits.length >= 80) break
    }
    // Alphabetical so chain queries return stores in a stable order.
    const byName = (a, b) => (a.premises_name || '').localeCompare(b.premises_name || '')
    nameHits.sort(byName)
    otherHits.sort(byName)
    return [...nameHits, ...otherHits].slice(0, 20)
  })()

  async function selectPharmacy(pharmacy) {
    if (!pharmacy?.premises_name) return
    setSavingPharmacy(true)
    const label = pharmacy.town
      ? `${pharmacy.premises_name}, ${pharmacy.town}`
      : pharmacy.premises_name
    try {
      await patientUpdateConsultation(consultationId, {
        pharmacy: label,
        pharmacy_id: pharmacy.id || null,
      })
      setPharmacyName(label)
      setPharmacyId(pharmacy.id || null)
      setPickerOpen(false)
      setPharmacyQuery('')
    } catch (e) {
      console.error('[waiting-room] pharmacy update failed:', e.message)
    }
    setSavingPharmacy(false)
  }

  // Countdown ticks every second
  useEffect(() => {
    if (!createdAt) return
    const deadline = new Date(createdAt).getTime() + 2 * 60 * 60 * 1000
    const tick = () => setSecsLeft(Math.max(0, Math.floor((deadline - Date.now()) / 1000)))
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [createdAt])

  // Register patient's device for push (so provider can call them back from background)
  useEffect(() => {
    if (!consultationId || consultationId.startsWith('demo')) return
    registerPatientPush(consultationId)
  }, [consultationId])

  // Fire push notification to providers once
  useEffect(() => {
    if (!consultationId || consultationId.startsWith('demo') || pushFiredRef.current) return
    pushFiredRef.current = true
    getPatientConsult(consultationId).then(c => {
      apiFetch('/api/push-notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'new_patient',
          consultationId,
          patientName: `${c.patient_first_name || ''} ${c.patient_last_name || ''}`.trim(),
          chiefComplaint: c.chief_complaint || '',
          accEligible: c.acc_eligible === 'yes',
        }),
      }).catch(() => {})
    }).catch(() => {})
  }, [consultationId])

  // Safety net: silent-failure detection. If the consult ever lands in a
  // status where no provider will ever see it (expired, cancelled,
  // no_show, abandoned) — OR if it stays 'draft' for >15 min after
  // payment (Windcave FPRN never fired, session lost, etc.) — the
  // patient would otherwise stare at "Request submitted" indefinitely.
  // We flip stuckState → the banner replaces the success panel, and
  // we fire /api/patient-stuck-alert once (deduped server-side by
  // consult id) so admin gets an email + SMS.
  const [stuckState, setStuckState] = useState(null)     // null | 'dead' | 'stuck_draft'
  const stuckAlertFiredRef = useRef(false)
  // Silent auto-rescue (added 2026-10-01 live-ops): fire /api/waiting-rescue
  // whenever a dead status is detected. If 3 consecutive rescues fail — i.e.
  // the server really can't recover the consult — THEN flip to the visible
  // stuck banner. Otherwise the patient never sees "Something went wrong".
  const autoRescueFiringRef = useRef(false)      // in-flight de-dup
  const autoRescueFailuresRef = useRef(0)        // consecutive failures
  const MAX_AUTO_RESCUE_FAILURES = 3

  async function autoRescue(observedStatus) {
    if (autoRescueFiringRef.current) return
    autoRescueFiringRef.current = true
    try {
      const r = await apiFetch('/api/waiting-rescue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId }),
      })
      if (r.ok) {
        autoRescueFailuresRef.current = 0
        // Next poll tick will see status='waiting' and setStuckState(null).
        return
      }
      autoRescueFailuresRef.current += 1
      // Rescue failed too many times in a row — surface the real banner so
      // the patient has an escape hatch (email + 111 call-to-action).
      if (autoRescueFailuresRef.current >= MAX_AUTO_RESCUE_FAILURES) {
        setStuckState('dead')
        fireStuckAlert(`status_${observedStatus}_rescue_failed`)
      }
    } catch {
      autoRescueFailuresRef.current += 1
      if (autoRescueFailuresRef.current >= MAX_AUTO_RESCUE_FAILURES) {
        setStuckState('dead')
        fireStuckAlert(`status_${observedStatus}_rescue_network_error`)
      }
    } finally {
      autoRescueFiringRef.current = false
    }
  }

  async function fireStuckAlert(reason) {
    if (stuckAlertFiredRef.current) return
    stuckAlertFiredRef.current = true
    try {
      await apiFetch('/api/patient-stuck-alert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId, reason }),
      })
    } catch {}
  }

  // Poll + realtime: when provider initiates call, navigate to /call.
  // Also runs the stuck-consult safety check on every poll tick.
  useEffect(() => {
    if (!consultationId || consultationId.startsWith('demo')) return
    const DEAD_STATUSES = new Set(['expired', 'cancelled', 'no_show', 'abandoned'])
    const STUCK_DRAFT_THRESHOLD_MS = 15 * 60 * 1000

    function checkStuck(status, created) {
      if (DEAD_STATUSES.has(status)) {
        // LIVE patients hit this on 2026-10-01. Something off-repo (pg_cron,
        // trigger, or human admin action) is flipping paying consults to
        // DEAD_STATUSES minutes after the client lands on /waiting. Root
        // cause is not yet pinned down. In the meantime, auto-rescue silently
        // so the patient never sees the error page — rescue flips status
        // back to 'waiting' server-side. If the mystery writer re-expires,
        // the next 10s poll re-rescues. Only fire the visible stuck banner
        // if N consecutive auto-rescues fail (handled via the hits counter).
        autoRescue(status)
        return false  // don't flip stuckState — rescue is in flight
      }
      if (status === 'draft' && created && (Date.now() - new Date(created).getTime()) > STUCK_DRAFT_THRESHOLD_MS) {
        setStuckState('stuck_draft')
        fireStuckAlert('stuck_draft_15min')
        return true
      }
      // Status is healthy — clear any stale stuck flag from a prior tick.
      // Without this reset, a successful /api/waiting-rescue (status flipped
      // back to 'waiting' server-side) left stuckState='dead' locally and
      // the banner kept rendering forever.
      setStuckState(null)
      stuckAlertFiredRef.current = false
      autoRescueFailuresRef.current = 0
      return false
    }

    function handleStatusChange(status, providerDisplayName, created) {
      if (providerDisplayName) setProviderName(providerDisplayName)
      if (checkStuck(status, created)) return
      // Provider started the call — trigger the ring state. The ring effect
      // (chime + title flash + overlay) handles the attention-getting; the
      // explicit "Join call" tap is what navigates. 45s backup inside the
      // ring effect auto-navigates in case the patient can't tap.
      if (['in_progress', 'ready'].includes(status)) { setRinging(true); return }
    }

    // Pull-based FPRN fallback (see api/_check-payment-status.js).
    // Fires only while status='draft' — asks the server to re-query
    // Windcave, promote if approved. Cheap: one Windcave call per 10s
    // per genuinely-stuck patient. Auto-stops the moment status flips
    // to waiting (server-side idempotent — filter on status='draft').
    let paymentCheckTick = 0
    async function checkPaymentIfDraft(status) {
      if (status !== 'draft') return
      // Rate limit — one check per ~10s (poll runs every 4s so gate 2 of 3).
      if (++paymentCheckTick % 3 !== 1) return
      try {
        await apiFetch('/api/check-payment-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ consultationId }),
        })
      } catch {}
    }

    const poll = async () => {
      try {
        const consult = await getPatientConsult(consultationId)
        if (!consult) return
        handleStatusChange(consult.status, consult.provider_display_name, consult.created_at)
        checkPaymentIfDraft(consult.status)
      } catch {}
    }

    poll()
    const interval = setInterval(poll, 4000)

    let channel
    ;(async () => {
      const { supabase } = await import('../../lib/supabase')
      channel = supabase
        .channel(`consult-patient-${consultationId}`)
        .on('postgres_changes', {
          event: 'UPDATE',
          schema: 'public',
          table: 'consultations',
          filter: `id=eq.${consultationId}`,
        }, ({ new: row }) => {
          handleStatusChange(row.status, row.provider_display_name, row.created_at)
        })
        .subscribe()
    })()

    return () => {
      clearInterval(interval)
      channel?.unsubscribe?.()
    }
  }, [consultationId, navigate])

  // Ring effect — chime loop + title flash + backup auto-navigate. Runs for
  // as long as `ringing` is true. The overlay below owns the dismiss (tap
  // Join call) which both sets ringing=false and navigates to /call.
  useEffect(() => {
    if (!ringing) return

    // ── Chime ────────────────────────────────────────────────────────────────
    // Two-tone synth via WebAudio so we don't need to ship an audio asset or
    // handle preload. iOS requires a user gesture for audio to play and the
    // patient hasn't tapped recently if the tab was backgrounded — the first
    // chime may be silent until they interact, which is fine: the visual +
    // title still fire, and the first tap on the overlay grants the gesture
    // for any follow-up tones (not that we need them — the tap dismisses).
    function playChime() {
      try {
        const AC = window.AudioContext || window.webkitAudioContext
        if (!AC) return
        const ctx = new AC()
        const now = ctx.currentTime
        function tone(freq, startSec, endSec) {
          const osc = ctx.createOscillator()
          const g = ctx.createGain()
          osc.type = 'sine'
          osc.frequency.value = freq
          g.gain.setValueAtTime(0, now + startSec)
          g.gain.linearRampToValueAtTime(0.25, now + startSec + 0.02)
          g.gain.setValueAtTime(0.25, now + endSec - 0.05)
          g.gain.linearRampToValueAtTime(0, now + endSec)
          osc.connect(g); g.connect(ctx.destination)
          osc.start(now + startSec); osc.stop(now + endSec + 0.05)
        }
        tone(880, 0, 0.18)       // A5
        tone(1320, 0.22, 0.40)   // E6
        setTimeout(() => { try { ctx.close() } catch {} }, 500)
      } catch {}
    }

    playChime()
    const chimeId = setInterval(playChime, 5000)

    // ── Title flash ──────────────────────────────────────────────────────────
    // Alternating every 1s so the backgrounded tab title bar nudges them.
    const originalTitle = document.title
    let flip = false
    const titleId = setInterval(() => {
      document.title = flip ? originalTitle : '🔔 Doctor ready — Tere'
      flip = !flip
    }, 1000)

    // ── Backup auto-navigate ─────────────────────────────────────────────────
    // If the patient hasn't tapped Join within 45s (e.g. they're on a call
    // on another app and can't get to the tab), send them through anyway.
    // Matches the old silent-redirect behaviour as a safety net.
    const fallbackId = setTimeout(() => navigate('/call'), 45000)

    return () => {
      clearInterval(chimeId)
      clearInterval(titleId)
      clearTimeout(fallbackId)
      document.title = originalTitle
    }
  }, [ringing, navigate])

  return (
    <div style={{
      minHeight: '100dvh',
      background: 'linear-gradient(160deg, #0D2B45 0%, #0a2038 60%, #061525 100%)',
      fontFamily: 'Plus Jakarta Sans, sans-serif',
      display: 'flex',
      flexDirection: 'column',
    }}>
      {/* ── Ring overlay ──────────────────────────────────────────────────────
          Full-screen take-over when the provider has started the call. Audio
          chime + title flash are handled by the ringing useEffect above; this
          is the visual + the tap-to-join affordance. Z-index high so it sits
          above the stuck-state banner, pharmacy picker, and cancel modal. */}
      {ringing && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 9999,
          background: 'linear-gradient(160deg, #0B6E76 0%, #065F68 100%)',
          display: 'flex', flexDirection: 'column',
          alignItems: 'center', justifyContent: 'center',
          padding: '2rem', fontFamily: 'Plus Jakarta Sans, sans-serif',
          animation: 'tereRingFlash 1.4s ease-in-out infinite',
        }}>
          <div style={{ fontSize: '4rem', marginBottom: '1rem' }}>📞</div>
          <div style={{ fontSize: '1.875rem', fontWeight: 800, color: 'white', marginBottom: '.5rem', textAlign: 'center', lineHeight: 1.2 }}>
            Your doctor is ready
          </div>
          <div style={{ fontSize: '1.0625rem', color: 'rgba(255,255,255,.85)', marginBottom: '2.5rem', textAlign: 'center' }}>
            {providerName ? `${providerName} is waiting for you` : 'Tap to join the call now'}
          </div>
          <button
            onClick={() => { setRinging(false); navigate('/call') }}
            style={{
              background: 'white', color: '#0B6E76', border: 'none',
              borderRadius: 999, padding: '1.25rem 3rem',
              fontSize: '1.25rem', fontWeight: 800, cursor: 'pointer',
              boxShadow: '0 8px 32px rgba(0,0,0,.28)',
              minWidth: 220,
            }}
          >
            Join call
          </button>
          <style>{`
            @keyframes tereRingFlash {
              0%, 100% { filter: brightness(1); }
              50%      { filter: brightness(1.15); }
            }
          `}</style>
        </div>
      )}

{/* Header */}
      <div style={{ padding: '1.25rem 1.5rem', paddingTop: 'calc(1.25rem + env(safe-area-inset-top, 0px))' }}>
        <div style={{ fontFamily: 'Cormorant Garamond, serif', fontStyle: 'italic', color: 'rgba(212,238,240,.8)', fontSize: '1.3rem' }}>Tere</div>
      </div>

      {/* Silent-failure safety banner. Replaces the whole success panel when
          the consult is in a dead status or stuck at draft >15min. Patient
          sees this instead of "Request submitted". Admin has already been
          emailed by the poll effect (once per consult, deduped server-side). */}
      {stuckState && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '2rem 1.5rem', textAlign: 'center' }}>
          <div style={{ maxWidth: 480, background: 'rgba(220,38,38,.12)', border: '1px solid rgba(248,113,113,.6)', borderRadius: 16, padding: '2rem 1.5rem', color: 'white' }}>
            <div style={{ fontSize: '2.5rem', marginBottom: '1rem' }}>⚠</div>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, margin: '0 0 1rem', color: '#FCA5A5' }}>
              Something went wrong with your consultation
            </h1>
            <p style={{ fontSize: '.9375rem', lineHeight: 1.6, color: 'rgba(255,255,255,.9)', margin: '0 0 1.25rem' }}>
              We've been notified and our team is looking into it now. Please contact us so we can help right away.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem', alignItems: 'center' }}>
              <RejoinQueueButton consultationId={consultationId} />
              <div style={{ fontSize: '.75rem', color: 'rgba(255,255,255,.5)', margin: '.25rem 0 .5rem' }}>or</div>
              <a href="mailto:hello@terehealth.co.nz" style={{ display: 'inline-block', background: 'transparent', color: '#7FC4C8', padding: '.5rem 1rem', borderRadius: 999, textDecoration: 'underline', fontSize: '.875rem' }}>
                Email hello@terehealth.co.nz
              </a>
              <div style={{ fontSize: '.8125rem', color: 'rgba(255,255,255,.6)', marginTop: '.5rem' }}>
                <strong style={{ color: '#FCA5A5' }}>Emergency?</strong> Call <a href="tel:111" style={{ color: '#FCA5A5', fontWeight: 700 }}>111</a> immediately.
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Main content — hidden when the safety banner is showing. */}
      {!stuckState && (
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '2rem 1.5rem', textAlign: 'center' }}>

        {/* Animated check mark */}
        <div style={{ position: 'relative', width: 96, height: 96, marginBottom: '2rem' }}>
          <div style={{ position: 'absolute', inset: 0, borderRadius: '50%', border: '1.5px solid rgba(11,110,118,.5)', animation: 'pulse-ring 2.8s ease-out 0.4s infinite' }} />
          <div style={{
            position: 'absolute', inset: 0,
            borderRadius: '50%',
            background: 'linear-gradient(135deg, #0B6E76, #0a5a62)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: '2.5rem',
            animation: 'checkIn 0.5s cubic-bezier(.17,.67,.44,1.2) forwards',
            boxShadow: '0 0 40px rgba(11,110,118,.4)',
          }}>✓</div>
        </div>

        {patientName && (
          <div style={{ color: 'rgba(212,238,240,.55)', fontSize: '.9375rem', marginBottom: '.375rem', letterSpacing: '.02em', animation: 'fadeUp .5s .3s both' }}>
            {t.kiaOra.replace('{name}', patientName)}
          </div>
        )}

        <h1 style={{ color: 'white', fontSize: '1.625rem', fontWeight: 700, margin: '0 0 .75rem', lineHeight: 1.25, animation: 'fadeUp .5s .4s both' }}>
          {t.requestSubmitted}
        </h1>

        {/* Countdown removed 2026-10-01 — the 2-hour window + "Window closed"
            red state read as broken when a patient waited past the deadline,
            and the countdown spooked people who are expecting to be seen in
            minutes. The reassuring body copy below ("within 2 hours") still
            sets expectations; a hard-ticking clock turned into stress for no
            upside. secsLeft state + tick effect left in place in case we
            want to revive it as a soft indicator later. */}

        <p style={{ color: 'rgba(255,255,255,.55)', fontSize: '1rem', lineHeight: 1.7, maxWidth: 320, margin: '0 0 2rem', animation: 'fadeUp .5s .5s both' }}>
          {(() => {
            const who = providerName ? `${providerName} ${t.willWord}` : t.aDoctorWill
            const when = afterHours ? t.withinFrom8am : t.within2h
            const tmpl = consultType === 'message' ? t.reviewLineMessage : consultType === 'video' ? t.reviewLineVideo : t.reviewLinePhone
            const parts = tmpl.replace('{who}', who).split('{when}')
            return (<>{parts[0]}<strong style={{ color: 'rgba(255,255,255,.8)' }}>{when}</strong>{parts[1] || ''}</>)
          })()}
        </p>

        {/* Info cards */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '.75rem', width: '100%', maxWidth: 360, marginBottom: '2rem', animation: 'fadeUp .5s .6s both' }}>
          <div style={{
            background: 'rgba(255,255,255,.06)',
            border: '1px solid rgba(255,255,255,.1)',
            borderRadius: 14,
            padding: '1rem 1.25rem',
            textAlign: 'left',
            display: 'flex', alignItems: 'flex-start', gap: '1rem',
          }}>
            <span style={{ fontSize: '1.5rem', flexShrink: 0 }}>
              {consultType === 'message' ? '💬' : consultType === 'video' ? '📹' : '📞'}
            </span>
            <div>
              <div style={{ color: 'rgba(212,238,240,.8)', fontWeight: 700, fontSize: '.9375rem', marginBottom: '.25rem' }}>
                {consultType === 'message' ? t.watchEmail : t.keepDeviceNearby}
              </div>
              <div style={{ color: 'rgba(255,255,255,.4)', fontSize: '.8125rem', lineHeight: 1.6 }}>
                {consultType === 'message'
                  ? afterHours
                    ? t.replyByEmailFrom8am
                    : t.replyByEmailIn2h
                  : afterHours
                    ? t.callFrom8am
                    : t.callNotify}
              </div>
            </div>
          </div>

          {consultType !== 'message' && (
            <div style={{
              background: 'rgba(255,255,255,.06)',
              border: '1px solid rgba(255,255,255,.1)',
              borderRadius: 14,
              padding: '1rem 1.25rem',
              textAlign: 'left',
              display: 'flex', alignItems: 'flex-start', gap: '1rem',
            }}>
              <span style={{ fontSize: '1.5rem', flexShrink: 0 }}>📧</span>
              <div>
                <div style={{ color: 'rgba(212,238,240,.8)', fontWeight: 700, fontSize: '.9375rem', marginBottom: '.25rem' }}>
                  {t.watchEmail}
                </div>
                <div style={{ color: 'rgba(255,255,255,.4)', fontSize: '.8125rem', lineHeight: 1.6 }}>
                  {t.emailLinkJoin}
                </div>
              </div>
            </div>
          )}
        </div>


        {/* Pharmacy card — patient can swap before doctor prescribes */}
        {pharmacyName && (
          <div style={{
            background: 'rgba(255,255,255,.06)',
            border: '1px solid rgba(255,255,255,.1)',
            borderRadius: 14,
            padding: '1rem 1.25rem',
            width: '100%',
            maxWidth: 360,
            marginBottom: '2rem',
            textAlign: 'left',
            animation: 'fadeUp .5s .65s both',
            display: 'flex', alignItems: 'flex-start', gap: '1rem',
          }}>
            <span style={{ fontSize: '1.5rem', flexShrink: 0 }}>💊</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ color: 'rgba(212,238,240,.55)', fontSize: '.75rem', letterSpacing: '.04em', textTransform: 'uppercase', marginBottom: '.25rem' }}>
                {t.prescriptionPharmacy}
              </div>
              <div style={{ color: 'rgba(212,238,240,.9)', fontWeight: 700, fontSize: '.9375rem', marginBottom: '.375rem', wordBreak: 'break-word' }}>
                {pharmacyName}
              </div>
              <div style={{ color: 'rgba(255,255,255,.4)', fontSize: '.75rem', lineHeight: 1.6, marginBottom: '.5rem' }}>
                {t.pharmacyExplain}
              </div>
              <button onClick={() => setPickerOpen(true)}
                style={{ background: 'transparent', border: 'none', color: '#4FD1D9', fontSize: '.8125rem', fontWeight: 600, padding: 0, cursor: 'pointer', fontFamily: 'inherit', textDecoration: 'underline' }}>
                {t.changePharmacy}
              </button>
            </div>
          </div>
        )}

        {/* Patient upload widget — now prominent. On 2026-11-21 Rachel had
            an Outward Bound patient who "couldn't figure out how to load a
            picture"; previous card was a muted grey block labelled "Share a
            document" and buried below the pharmacy card, so first-timers
            scrolled past it. Teal accent to match brand primary action, one-
            tap camera via capture="environment", title pre-filled so the
            patient only has to pick a file + tap Send. */}
        <div style={{
          background: 'rgba(11,110,118,.18)',
          border: '1.5px solid rgba(79,209,217,.4)',
          borderRadius: 14,
          padding: '1.1rem 1.25rem',
          width: '100%',
          maxWidth: 360,
          marginBottom: '2rem',
          textAlign: 'left',
          animation: 'fadeUp .5s .68s both',
          boxShadow: '0 4px 16px rgba(11,110,118,.18)',
        }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '.75rem', marginBottom: '.75rem' }}>
            <span style={{ fontSize: '1.75rem', flexShrink: 0, lineHeight: 1 }}>📷</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ color: '#4FD1D9', fontSize: '.9375rem', fontWeight: 800, lineHeight: 1.25, marginBottom: '.3rem' }}>
                {t.shareDoc}{uploadedCount > 0 ? ` ${t.docsSent.replace('{n}', String(uploadedCount))}` : ''}
              </div>
              <div style={{ color: 'rgba(255,255,255,.7)', fontSize: '.8125rem', lineHeight: 1.5 }}>
                {t.docExplain}
              </div>
            </div>
          </div>
          {/* Big tap target that opens the native camera on mobile. Label
              wraps the hidden <input type=file capture=environment> so the
              browser opens camera roll + camera in one picker — on iOS that
              surfaces "Photo Library / Take Photo or Video / Choose File". */}
          <label style={{
            display: 'block',
            width: '100%',
            boxSizing: 'border-box',
            background: uploadFile ? 'rgba(11,110,118,.3)' : '#0B6E76',
            border: uploadFile ? '1px dashed rgba(79,209,217,.5)' : 'none',
            color: 'white',
            padding: '.75rem 1rem',
            borderRadius: 10,
            fontWeight: 700,
            fontSize: '.9375rem',
            textAlign: 'center',
            cursor: 'pointer',
            marginBottom: '.6rem',
            fontFamily: 'inherit',
          }}>
            {uploadFile ? `✓ ${uploadFile.name}` : t.takePhotoBtn}
            <input
              type="file"
              onChange={e => setUploadFile(e.target.files?.[0] || null)}
              accept="image/*,.pdf,.heic"
              capture="environment"
              style={{ display: 'none' }}
            />
          </label>
          <input
            type="text"
            value={uploadTitle}
            onChange={e => setUploadTitle(e.target.value)}
            placeholder={t.docTitlePh}
            style={{ width: '100%', boxSizing: 'border-box', background: 'rgba(0,0,0,.25)', border: '1px solid rgba(255,255,255,.15)', color: 'white', padding: '.55rem .75rem', borderRadius: 8, fontFamily: 'inherit', fontSize: '.8125rem', marginBottom: '.6rem' }}
          />
          <button
            disabled={uploading || !uploadFile}
            onClick={async () => {
              setUploading(true); setUploadMsg(null)
              try {
                // Title is optional now — fall back to the default so the
                // backend's required-title check still passes.
                const title = uploadTitle.trim() || t.docDefaultTitle
                await patientUploadDocument({ consultationId, title, file: uploadFile })
                setUploadTitle(''); setUploadFile(null)
                setUploadedCount(n => n + 1)
                setUploadMsg({ kind: 'ok', text: t.sentToDoctor })
              } catch (e) {
                setUploadMsg({ kind: 'err', text: e.message })
              } finally { setUploading(false) }
            }}
            style={{ width: '100%', background: (uploading || !uploadFile) ? 'rgba(255,255,255,.08)' : '#4FD1D9', border: 'none', color: (uploading || !uploadFile) ? 'rgba(255,255,255,.4)' : '#0D1117', padding: '.7rem 1rem', borderRadius: 10, fontFamily: 'inherit', fontWeight: 800, fontSize: '.9375rem', cursor: (uploading || !uploadFile) ? 'not-allowed' : 'pointer' }}>
            {uploading ? t.sending : t.sendToDoctor}
          </button>
          {uploadMsg && (
            <div style={{ marginTop: '.6rem', fontSize: '.8125rem', color: uploadMsg.kind === 'ok' ? '#4FD1D9' : '#FCA5A5', fontWeight: 600 }}>
              {uploadMsg.text}
            </div>
          )}
        </div>

        {/* Step indicator */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 0, marginBottom: '2rem', animation: 'fadeUp .5s .7s both' }}>
          {[
            { label: t.stepSubmitted, done: true },
            { label: t.stepDrReviewing, done: false },
            { label: t.stepCallback, done: false },
          ].map((step, i, arr) => (
            <React.Fragment key={step.label}>
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 5 }}>
                <div style={{
                  width: 28, height: 28, borderRadius: '50%',
                  background: step.done ? '#0B6E76' : 'rgba(255,255,255,.08)',
                  border: step.done ? 'none' : '1.5px solid rgba(255,255,255,.2)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: '.75rem', color: step.done ? 'white' : 'rgba(255,255,255,.3)',
                  fontWeight: 700,
                }}>
                  {step.done ? '✓' : i + 1}
                </div>
                <span style={{ fontSize: '.6875rem', color: step.done ? 'rgba(212,238,240,.8)' : 'rgba(255,255,255,.3)', whiteSpace: 'nowrap' }}>
                  {step.label}
                </span>
              </div>
              {i < arr.length - 1 && (
                <div style={{ width: 36, height: 1, background: 'rgba(255,255,255,.12)', margin: '0 4px', marginBottom: 18 }} />
              )}
            </React.Fragment>
          ))}
        </div>

        {/* No-charge notice for after-hours */}
        {afterHours && (
          <div style={{ background: 'rgba(11,110,118,.2)', border: '1px solid rgba(11,110,118,.4)', borderRadius: 12, padding: '1rem 1.25rem', marginBottom: '1.5rem', width: '100%', maxWidth: 360, animation: 'fadeUp .5s .75s both' }}>
            <div style={{ color: 'rgba(212,238,240,.9)', fontWeight: 700, fontSize: '.9375rem', marginBottom: '.25rem' }}>{t.cardHeld}</div>
            <div style={{ color: 'rgba(255,255,255,.5)', fontSize: '.8125rem', lineHeight: 1.6 }}>{t.cardHeldBody}</div>
          </div>
        )}

        {/* Cancel — opens confirm modal rather than firing immediately. See
            cancelConfirmOpen note above for incident anchor. */}
        <button onClick={() => setCancelConfirmOpen(true)}
          style={{ background: 'rgba(255,255,255,.08)', border: '1px solid rgba(255,255,255,.2)', color: 'rgba(255,255,255,.7)', fontSize: '.9375rem', cursor: 'pointer', padding: '.75rem 1.5rem', borderRadius: 10, fontFamily: 'Plus Jakarta Sans, sans-serif', fontWeight: 600 }}>
          {t.cancelBtn}
        </button>

        {/* Cancel confirmation modal. Explicit two-step gesture prevents the
            mis-tap scenario. Copy spells out both consequences (lose place in
            queue AND release the card hold) so patients who really want to
            leave aren't confused and patients who tapped by accident back out. */}
        {cancelConfirmOpen && (
          <div
            onClick={() => setCancelConfirmOpen(false)}
            style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.65)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999, padding: '1.25rem', backdropFilter: 'blur(4px)' }}>
            <div
              onClick={(e) => e.stopPropagation()}
              style={{ background: '#0D2B45', border: '1px solid rgba(255,255,255,.12)', borderRadius: 16, padding: '1.75rem 1.5rem', maxWidth: 380, width: '100%', boxShadow: '0 20px 60px rgba(0,0,0,0.5)' }}>
              <div style={{ color: 'white', fontSize: '1.0625rem', fontWeight: 700, marginBottom: '.75rem', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
                Cancel this consult?
              </div>
              <div style={{ color: 'rgba(255,255,255,.75)', fontSize: '.9375rem', lineHeight: 1.5, marginBottom: '1.5rem', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
                You'll lose your place in the queue and your $65 card hold will be released. If you want to see a doctor you'll need to start over, which means paying again.
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '.625rem' }}>
                <button
                  onClick={() => { setCancelConfirmOpen(false); cancelConsultation() }}
                  style={{ background: '#dc2626', border: 'none', color: 'white', fontSize: '.9375rem', fontWeight: 700, padding: '.8125rem 1rem', borderRadius: 10, cursor: 'pointer', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
                  Yes, cancel my consult
                </button>
                <button
                  onClick={() => setCancelConfirmOpen(false)}
                  style={{ background: 'rgba(255,255,255,.1)', border: '1px solid rgba(255,255,255,.2)', color: 'white', fontSize: '.9375rem', fontWeight: 600, padding: '.8125rem 1rem', borderRadius: 10, cursor: 'pointer', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
                  Keep waiting
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      )}
      {/* end !stuckState guard */}

      {/* Footer — emergency + platform-fallback (task #437) */}
      <div style={{ padding: '1.25rem 1.5rem', paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))', textAlign: 'center', borderTop: '1px solid rgba(255,255,255,.06)' }}>
        <div style={{ color: 'rgba(255,255,255,.25)', fontSize: '.75rem', lineHeight: 1.8 }}>
          {t.emergencyPrefix} <a href="tel:111" style={{ color: '#ef4444', fontWeight: 700, textDecoration: 'none' }}>111</a> {t.emergencySuffix}
          &nbsp;·&nbsp;
          {t.mentalHealth} <a href="tel:1737" style={{ color: 'rgba(255,255,255,.4)', textDecoration: 'none' }}>1737</a>
        </div>
        <div style={{ color: 'rgba(255,255,255,.35)', fontSize: '.6875rem', lineHeight: 1.6, marginTop: 8 }}>
          {t.tereNotWorking} <a href="mailto:hello@terehealth.co.nz" style={{ color: 'rgba(255,255,255,.55)', textDecoration: 'none' }}>hello@terehealth.co.nz</a> {t.orUrgent} <a href="tel:111" style={{ color: '#ef4444', fontWeight: 700, textDecoration: 'none' }}>111</a>.
        </div>
      </div>

      {/* Pharmacy picker modal */}
      {pickerOpen && (
        <div onClick={e => { if (e.target === e.currentTarget) { setPickerOpen(false); setPharmacyQuery('') } }}
          style={{ position: 'fixed', inset: 0, background: 'rgba(6,21,37,.72)', backdropFilter: 'blur(4px)', zIndex: 100, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', padding: '1rem' }}>
          <div style={{ background: '#0F2E4C', border: '1px solid rgba(255,255,255,.12)', borderRadius: 16, width: '100%', maxWidth: 480, maxHeight: '90dvh', display: 'flex', flexDirection: 'column', overflow: 'hidden', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
            <div style={{ padding: '1rem 1.25rem', borderBottom: '1px solid rgba(255,255,255,.08)', display: 'flex', alignItems: 'center', gap: '.75rem' }}>
              <div style={{ flex: 1 }}>
                <div style={{ color: 'white', fontWeight: 700, fontSize: '1rem' }}>{t.choosePharmacy}</div>
                <div style={{ color: 'rgba(255,255,255,.4)', fontSize: '.75rem', marginTop: 2 }}>{t.searchByName}</div>
              </div>
              <button onClick={() => { setPickerOpen(false); setPharmacyQuery('') }}
                style={{ background: 'rgba(255,255,255,.08)', border: 'none', color: 'white', width: 32, height: 32, borderRadius: 8, fontSize: '1.125rem', cursor: 'pointer' }}>×</button>
            </div>
            <div style={{ padding: '.875rem 1.25rem' }}>
              {Array.isArray(nearestByLocation) && nearestByLocation.length > 0 && (
                <div style={{ marginBottom: 12, background: 'rgba(65,196,207,.08)', border: '1px solid rgba(65,196,207,.25)', borderRadius: 10, padding: '.625rem .75rem' }}>
                  <div style={{ fontSize: '.75rem', color: 'rgba(212,238,240,.75)', fontWeight: 600, marginBottom: 6 }}>{t.closestToYou}</div>
                  {nearestByLocation.map(p => (
                    <button key={p.id} disabled={savingPharmacy} onClick={() => selectPharmacy(p)}
                      style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '.5rem', width: '100%', textAlign: 'left', background: 'rgba(255,255,255,.04)', border: '1px solid rgba(255,255,255,.08)', color: 'white', padding: '.5rem .75rem', margin: '3px 0', borderRadius: 8, cursor: savingPharmacy ? 'default' : 'pointer', fontFamily: 'inherit', opacity: savingPharmacy ? 0.6 : 1 }}>
                      <span style={{ fontSize: '.8125rem', fontWeight: 600, color: 'rgba(212,238,240,.95)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.premises_name}</span>
                      <span style={{ fontSize: '.6875rem', color: 'rgba(65,196,207,.9)', flexShrink: 0 }}>{formatDistance(p.distanceKm)}</span>
                    </button>
                  ))}
                  <div style={{ fontSize: '.6875rem', color: 'rgba(255,255,255,.4)', marginTop: 4 }}>{t.locationOnlySort}</div>
                </div>
              )}
              <input
                autoFocus
                value={pharmacyQuery}
                onChange={e => setPharmacyQuery(e.target.value)}
                placeholder={t.searchPh}
                style={{ width: '100%', background: 'rgba(255,255,255,.06)', border: '1px solid rgba(255,255,255,.15)', borderRadius: 10, padding: '.75rem 1rem', color: 'white', fontSize: '.9375rem', fontFamily: 'inherit', outline: 'none', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ flex: 1, overflowY: 'auto', padding: '0 .5rem 1rem' }}>
              {!pharmacyIndex && (
                <div style={{ color: 'rgba(255,255,255,.4)', fontSize: '.8125rem', padding: '1rem 1.25rem' }}>{t.loadingPharmacies}</div>
              )}
              {pharmacyIndex && pharmacyQuery.trim().length < 2 && (
                <div style={{ color: 'rgba(255,255,255,.4)', fontSize: '.8125rem', padding: '.5rem 1.25rem' }}>{t.typeAtLeast2}</div>
              )}
              {pharmacyIndex && pharmacyQuery.trim().length >= 2 && pharmacyResults.length === 0 && (
                <div style={{ color: 'rgba(255,255,255,.4)', fontSize: '.8125rem', padding: '.5rem 1.25rem' }}>{t.noPharmaciesMatched}</div>
              )}
              {pharmacyResults.map(p => (
                <button key={p.id} disabled={savingPharmacy} onClick={() => selectPharmacy(p)}
                  style={{ display: 'block', width: '100%', textAlign: 'left', background: 'rgba(255,255,255,.04)', border: '1px solid rgba(255,255,255,.08)', color: 'white', padding: '.75rem 1rem', margin: '.375rem .75rem', borderRadius: 10, cursor: savingPharmacy ? 'default' : 'pointer', fontFamily: 'inherit', opacity: savingPharmacy ? 0.6 : 1 }}>
                  <div style={{ fontWeight: 600, fontSize: '.9375rem', color: 'rgba(212,238,240,.95)' }}>{p.premises_name}</div>
                  <div style={{ fontSize: '.75rem', color: 'rgba(255,255,255,.45)', marginTop: 2 }}>{p.address || p.town || p.region || ''}</div>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
