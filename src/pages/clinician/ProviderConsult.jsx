import React, { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { getConsultation, updateConsultation, broadcastConsultationEnded } from '../../lib/supabase'
import { formatDob } from '../../lib/dob'
import { ConsultationRecorder, transcribeAudio } from '../../lib/tereScribe'
import { LiveKitRoom, useParticipants, useRoomContext } from '@livekit/components-react'
import FloatingCallWidget from '../../components/clinician/FloatingCallWidget'
import EncounterActionBar from '../../components/clinician/EncounterActionBar'
import '@livekit/components-styles'
import { apiFetch } from '../../lib/api'
import { getLangMeta, LANGUAGES } from '../../lib/i18n'
import CallSubtitles from '../../components/clinical/CallSubtitles'
import ChimeCallSubtitles from '../../components/clinical/ChimeCallSubtitles'
import ChimeCall from '../../components/call/ChimeCall'
import { useChimeSdk } from '../../lib/chime'
import ChatPanel from '../../components/ChatPanel'
import { getRrDisplay } from '../../lib/rrDisplay'
import { useConsultHeartbeat } from '../../lib/useConsultHeartbeat'
import { useFeatureFlag } from '../../lib/featureFlags'
import { loadNzfNamesOnce, loadNzfDetailsOnce } from '../../lib/nzfLoader'

const FF   = 'Plus Jakarta Sans, sans-serif'
const TEAL = '#0B6E76'
const NAVY = '#0D2B45'
const GREEN = '#059669'

function getSaved() {
  try {
    const s = localStorage.getItem('tere_device')
    if (!s) return null
    const d = JSON.parse(s)
    if (!d.savedAt || Date.now() - d.savedAt > 30 * 86400000) { localStorage.removeItem('tere_device'); return null }
    return d
  } catch { return null }
}

function restoreDevice(d) {
  const keys = ['providerId','providerDisplayName','providerIsAdmin','providerIsProvider','providerIsSupervisor','providerIsBillingAdmin','providerCanPrescribe','providerCanRefer','providerCanAcc','providerRequiresSupervision','providerColor','prescriberNumber','providerCpn']
  sessionStorage.setItem('clinicianAuth', 'true')
  keys.forEach(k => { if (d[k]) sessionStorage.setItem(k, d[k]) })
}

function VitalBadge({ label, value, unit, status }) {
  const colors = { normal:'#059669', warning:'#D97706', danger:'#DC2626' }
  const bgs    = { normal:'#F0FDF4', warning:'#FFFBEB', danger:'#FEF2F2' }
  const c = colors[status] || '#374151'
  const bg = bgs[status] || '#F8FAFC'
  return (
    <div style={{ background:bg, borderRadius:10, padding:'10px 14px', flex:1, textAlign:'center', minWidth:0 }}>
      <div style={{ fontSize:'.625rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.06em', color:'#9CA3AF', marginBottom:2 }}>{label}</div>
      <div style={{ fontSize:'1.5rem', fontWeight:700, color:c, lineHeight:1 }}>{value || '—'}</div>
      {unit && <div style={{ fontSize:'.625rem', color:'#9CA3AF' }}>{unit}</div>}
    </div>
  )
}

// RoomCapture — invisible child that lives inside <LiveKitRoom> and copies
// the underlying Room instance into a parent-owned ref via useRoomContext.
// Needed because tereScribe wants to pull audio tracks directly from the
// Room, but the Room only exists in React context — parents can't read it
// without this bridge. `onReady` fires ONLY once the local audio track has
// been published — otherwise scribe kicks off before there's anything to
// record, #collectLiveKitAudioTracks returns empty, falls back to
// getUserMedia which is usually blocked (mic already held by LiveKit) →
// silent 0-byte blob → null transcript. Waiting on the first LocalTrackPublished
// event (or discovering an already-published audio track on mount) gives
// scribe real audio to work with.
function RoomCapture({ roomRef, onReady }) {
  const room = useRoomContext()
  useEffect(() => {
    if (!room) return
    if (roomRef) roomRef.current = room

    const hasLocalAudio = () => {
      try {
        const pubs = room.localParticipant?.audioTrackPublications
        if (!pubs) return false
        for (const [, pub] of pubs) if (pub?.track) return true
      } catch {}
      return false
    }

    let fired = false
    const fire = () => {
      if (fired) return
      fired = true
      onReady?.()
    }

    if (hasLocalAudio()) { fire(); return }

    // Listen for the local audio track publishing. Safety net: fire after
    // 6s even without a published track so scribe still attempts (falls back
    // to getUserMedia); better a provider-only transcript than nothing.
    const onPub = () => { if (hasLocalAudio()) fire() }
    try { room.on('localTrackPublished', onPub) } catch {}
    const t = setTimeout(fire, 6000)
    return () => {
      clearTimeout(t)
      try { room.off('localTrackPublished', onPub) } catch {}
    }
  }, [room, roomRef, onReady])
  return null
}

// AudioResilience - keeps the provider's published mic alive across network
// reconnects and device swaps. Lives inside <LiveKitRoom> so it can grab the
// Room via useRoomContext. Three failure modes it covers:
//
//   1. Network blip -> LiveKit reconnects WS, but the local audio track that
//      died during the drop is NOT auto-republished. Patient hears silence
//      from the moment of the drop onward. Fix: on 'reconnected', if the
//      local participant has zero audio publications, re-enable the mic.
//      Guarded on publication count so we never un-mute a provider who hit
//      the mute button (mute keeps the publication; drop removes it).
//
//   2. Audio-input device swap mid-call (headphones unplug, Bluetooth
//      disconnect, OS default swap). LiveKit keeps the publication but the
//      underlying MediaStreamTrack is dead; patient hears silence. Fix: on
//      navigator.mediaDevices devicechange, if any audio pub's track is
//      not 'live', cycle setMicrophoneEnabled false->true to re-acquire the
//      current default input.
//
//   3. Full track drop with no explicit LocalTrackUnpublished event (seen
//      on mobile network blips). Covered by case 2 - a dead-track publication
//      is caught by the devicechange sweep.
//
// Ian 2026-10-25: patient lost his audio mid-call for several minutes. Pre-
// fix the only handler on <LiveKitRoom> was onDisconnected (final teardown).
function AudioResilience() {
  const room = useRoomContext()
  useEffect(() => {
    if (!room) return

    const reEnableIfDropped = async () => {
      const local = room.localParticipant
      if (!local) return
      const noPubs = !local.audioTrackPublications || local.audioTrackPublications.size === 0
      if (noPubs) {
        try { await local.setMicrophoneEnabled(true) }
        catch (e) { console.warn('[audio-resilience] mic re-enable failed:', e?.message) }
      }
    }

    const onDeviceChange = async () => {
      const local = room.localParticipant
      if (!local) return
      try {
        const pubs = local.audioTrackPublications
        let hasDeadTrack = false
        if (pubs) {
          for (const [, pub] of pubs) {
            const t = pub?.track?.mediaStreamTrack
            if (t && t.readyState !== 'live') { hasDeadTrack = true; break }
          }
        }
        const noPubs = !pubs || pubs.size === 0
        if (hasDeadTrack || noPubs) {
          await local.setMicrophoneEnabled(false).catch(() => {})
          await local.setMicrophoneEnabled(true)
          console.warn('[audio-resilience] mic cycled after devicechange')
        }
      } catch (e) {
        console.warn('[audio-resilience] devicechange recovery failed:', e?.message)
      }
    }

    const onReconnecting = () => console.warn('[audio-resilience] LiveKit reconnecting')
    const onReconnected = () => { console.warn('[audio-resilience] LiveKit reconnected'); reEnableIfDropped() }

    try { room.on('reconnecting', onReconnecting) } catch {}
    try { room.on('reconnected', onReconnected) } catch {}
    try { navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange) } catch {}

    return () => {
      try { room.off('reconnecting', onReconnecting) } catch {}
      try { room.off('reconnected', onReconnected) } catch {}
      try { navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange) } catch {}
    }
  }, [room])
  return null
}

// PatientPresenceStamp — lives inside <LiveKitRoom>. Watches the participants
// list; the first time a participant whose identity starts with 'patient-'
// appears, it (a) reports "yes, patient's here" up to the parent and (b)
// stamps patient_joined_at on the consult once (idempotent — the parent's
// stampedRef prevents multiple PATCHes if the patient briefly disconnects).
function PatientPresenceStamp({ consultationId, onPatientHere }) {
  const participants = useParticipants()
  const stampedRef = useRef(false)
  useEffect(() => {
    // Count patient-* (browser) AND sip-patient-* (phone bridge via
    // Telnyx SIP). The Phone-button path dials SIP directly so the
    // patient's browser never joins — without the sip-patient-* match
    // patientHere never flips true → widget stays on "Return to queue"
    // / "Mark no-show" instead of showing "Consult Complete".
    const hasPatient = participants.some(p => {
      const id = p.identity || ''
      return id.startsWith('patient-') || id.startsWith('sip-patient-')
    })
    if (!hasPatient) return
    onPatientHere()
    if (stampedRef.current) return
    stampedRef.current = true
    updateConsultation(consultationId, { patient_joined_at: new Date().toISOString() }).catch(() => {})
  }, [participants, consultationId, onPatientHere])
  return null
}

// PhoneRingback — plays a NZ-style double-ring (400+450Hz, 0.4s on / 0.2s off /
// 0.4s on / 2.0s off) through the provider's speakers while a Phone call is
// waiting for the SIP leg to answer. Without this the provider hears nothing
// between clicking 📞 Phone and the carrier connecting (5–15s of silence that
// looks like a broken call). Stops the moment a sip-patient-* participant
// appears in the room. Also unmounts cleanly when `enabled` flips false.
function PhoneRingback({ enabled }) {
  const participants = useParticipants()
  // Any non-provider participant means the call has connected — whether the
  // patient answered via SIP (phone) or opened the SMS link in a browser
  // (patient-*). Earlier version only matched sip-patient-* so ringback kept
  // playing over the live call audio when the patient joined browser-side.
  const patientHere = participants.some(p => {
    const id = p.identity || ''
    return id.startsWith('patient-') || id.startsWith('sip-patient-')
  })
  const shouldPlay = enabled && !patientHere
  useEffect(() => {
    if (!shouldPlay) return
    const AC = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)
    if (!AC) return
    const ctx = new AC()
    const osc1 = ctx.createOscillator(); osc1.frequency.value = 400
    const osc2 = ctx.createOscillator(); osc2.frequency.value = 450
    const gain = ctx.createGain(); gain.gain.value = 0
    osc1.connect(gain); osc2.connect(gain); gain.connect(ctx.destination)
    osc1.start(); osc2.start()
    let stopped = false
    const scheduleRing = (t) => {
      const g = gain.gain
      g.setValueAtTime(0, t)
      g.linearRampToValueAtTime(0.08, t + 0.02)
      g.setValueAtTime(0.08, t + 0.38)
      g.linearRampToValueAtTime(0, t + 0.40)
      g.setValueAtTime(0, t + 0.60)
      g.linearRampToValueAtTime(0.08, t + 0.62)
      g.setValueAtTime(0.08, t + 0.98)
      g.linearRampToValueAtTime(0, t + 1.00)
    }
    const loop = () => {
      if (stopped) return
      scheduleRing(ctx.currentTime)
      setTimeout(loop, 3000)
    }
    loop()
    return () => {
      stopped = true
      // Cancel any already-scheduled gain ramps and snap to silence BEFORE
      // tearing down oscillators + context — otherwise a few hundred ms of
      // tail audio can leak through after the SIP leg answers.
      try { gain.gain.cancelScheduledValues(ctx.currentTime) } catch {}
      try { gain.gain.setValueAtTime(0, ctx.currentTime) } catch {}
      try { osc1.stop(); osc2.stop() } catch {}
      try { ctx.close() } catch {}
    }
  }, [shouldPlay])
  return null
}

// RR-specific badge — tiered display driven by fusion metadata (rr_source)
// via getRrDisplay(). Shows a small caption when confidence is medium/low
// so providers know which readings to weight more carefully. See
// src/lib/rrDisplay.js for the policy details.
function RrBadge({ vitals }) {
  const disp = getRrDisplay(vitals)
  const status = disp.show && disp.value != null && (disp.value < 12 || disp.value > 20) ? 'warning' : 'normal'
  const colors = { normal:'#059669', warning:'#D97706', danger:'#DC2626' }
  const bgs    = { normal:'#F0FDF4', warning:'#FFFBEB', danger:'#FEF2F2' }
  const c  = disp.show ? colors[status] : '#9CA3AF'
  const bg = disp.show ? bgs[status]    : '#F8FAFC'
  const captionColor = disp.tier === 'low' || disp.tier === 'clamped' || disp.tier === 'suppressed'
    ? '#B45309' : '#6B7280'
  return (
    <div style={{ background:bg, borderRadius:10, padding:'10px 14px', flex:1, textAlign:'center', minWidth:0 }}>
      <div style={{ fontSize:'.625rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.06em', color:'#9CA3AF', marginBottom:2 }}>RR</div>
      <div style={{ fontSize:'1.5rem', fontWeight:700, color:c, lineHeight:1 }}>{disp.show ? disp.value : '—'}</div>
      {disp.show && <div style={{ fontSize:'.625rem', color:'#9CA3AF' }}>br/min</div>}
      {disp.caption && (
        <div style={{ fontSize:'.55rem', color:captionColor, marginTop:2, lineHeight:1.2 }}>
          {disp.caption}
        </div>
      )}
    </div>
  )
}

function VitalsRow({ vitals }) {
  if (!vitals || vitals.skipped) return (
    <div style={{ fontSize:'.875rem', color:'#9CA3AF', textAlign:'center', padding:'10px' }}>No vitals captured</div>
  )
  const hrS = vitals.hr ? (vitals.hr < 60 || vitals.hr > 100 ? 'warning' : 'normal') : ''
  return (
    <div style={{ display:'flex', gap:8 }}>
      {vitals.hr  && <VitalBadge label="HR"   value={vitals.hr}   unit="bpm"      status={hrS} />}
      <RrBadge vitals={vitals} />
      {vitals.spo2 && <VitalBadge label="SpO₂" value={`${vitals.spo2}%`} unit="" status="normal" />}
      {vitals.bp  && <VitalBadge label="BP"   value={vitals.bp}   unit="mmHg"     status="" />}
    </div>
  )
}

export default function ProviderConsult({ popupMode = false, onEnd, onCapture, consultationId: propConsultationId, nhiVerificationPending = false, onJumpToVerify } = {}) {
  const params = useParams()
  const navigate = useNavigate()
  const id = propConsultationId || params.id

  // In popupMode the component is mounted inside ClinicianPatient as the
  // call-in-progress surface (task #216). It should never navigate — the
  // parent decides what happens when the call ends. finishSession funnels
  // every "call is over" path (hangup, return-to-queue, no-show, complete,
  // consult-not-found) through onEnd if provided, else falls back to the
  // legacy /provider navigation.
  // Hoisted to component scope so the auto-fallback useEffect (line ~376)
  // can reference them in its dependency array without hitting a
  // ReferenceError. Previously providerId/displayName only existed inside
  // initiateCall's local scope — worked most of the time in the standalone
  // route because the effect never fired before initiateCall ran, but the
  // popupMode path calls initiate-call externally and mounts ProviderConsult
  // with the effect ready to evaluate immediately.
  const providerId = typeof window !== 'undefined' ? sessionStorage.getItem('providerId') : null
  const displayName = typeof window !== 'undefined' ? (sessionStorage.getItem('providerDisplayName') || 'Provider') : 'Provider'
  // Prevent the abandoned-consult cron sweep (30-min threshold) from
  // releasing an active consult during a long phone-call phase where
  // scribe/notes writes may not fire for extended periods.
  useConsultHeartbeat(id, true)

  // Pre-warm the NZF formulary bundles the moment the provider enters a
  // call. By the time they open PrescribeModal mid-consult both the names
  // bundle (autocomplete) and the details bundle (dosing monograph) are
  // already warm, so the modal's first paint is instant instead of
  // triggering a 660 KB dynamic import under live-call network load.
  // PrescribeModal keeps its own first-keystroke fallback for paths that
  // skip the call (re-issue, countersign).
  useEffect(() => {
    loadNzfNamesOnce().catch(() => {})
    loadNzfDetailsOnce().catch(() => {})
  }, [])

  const finishSession = useCallback((destination = '/provider') => {
    if (popupMode) {
      if (typeof onEnd === 'function') onEnd()
      return
    }
    navigate(destination)
  }, [popupMode, onEnd, navigate])

  const [consult, setConsult]           = useState(null)
  const [loading, setLoading]           = useState(true)
  const [calling, setCalling]           = useState(false)
  const [inCall, setInCall]             = useState(false)
  const [lkToken, setLkToken]           = useState(null)
  const [lkUrl, setLkUrl]               = useState(null)
  const [scribeState, setScribeState]   = useState('idle') // idle|recording|transcribing
  const [transcript, setTranscript]     = useState('')
  const [showNotes, setShowNotes]       = useState(false)
  const [subtitlesOn, setSubtitlesOn]   = useState(false)
  // Manual override for the source language of live subtitles. null =
  // derive from consult.patient_language. Provider can pick a different
  // language mid-call from the fullscreen widget picker.
  const [subtitleLangOverride, setSubtitleLangOverride] = useState(null)
  const [callNotes, setCallNotes]       = useState('')
  const [actions, setActions]           = useState([])
  const [endingCall, setEndingCall]     = useState(false)
  // "Call has stopped, encounter not yet marked complete." Provider stays on
  // this page and uses the EncounterActionBar to decide next step (another
  // call attempt, mark no-answer, or complete encounter → notes). Prevents
  // the previous auto-push-to-notes behaviour on any LiveKit disconnect.
  const [callComplete, setCallComplete] = useState(false)
  const [callStart, setCallStart]       = useState(null)
  const [elapsed, setElapsed]           = useState(0)
  // Patient presence — true once someone with identity `patient-<id>` joins
  // the LiveKit room. Drives the 90s "Return to queue" button.
  const [patientHere, setPatientHere]   = useState(false)
  const markPatientHere = useCallback(() => setPatientHere(true), [])
  const chimeMode = useChimeSdk()
  const [phoneCallState, setPhoneCallState] = useState('idle') // idle|dialling|ringing|answered|completed|no_answer|busy|failed
  // Final-attempt phone-only flow — provider dials patient directly from
  // their own phone (tel: link), no LiveKit involved. State tracks whether
  // they've clicked the dial link yet so we can show the answered/no-answer
  // decision buttons afterwards.
  const [finalAttemptClicked, setFinalAttemptClicked] = useState(false)
  // Inline pharmacy-change picker on the in-call chart card. Reuses the
  // same /pharmacies.json Medsafe register as ClinicalActionModals + the
  // triage picker so downstream (Rx PDF, patient email) stays consistent.
  const [showPharmacyPicker, setShowPharmacyPicker] = useState(false)
  const [pharmacyQuery, setPharmacyQuery] = useState('')
  const [medsafeList, setMedsafeList] = useState(null)
  const recorderRef = useRef(null)
  // Unmount guard: if the parent (ClinicianPatient popup) tears us down while a
  // call is still active — e.g. provider hits "Complete Encounter" on the chart
  // bar instead of ✓ Consult Complete on the floating widget — React just
  // unmounts us. endCall() never runs → stopScribe() never fires → the audio
  // blob is lost on GC and the transcript column stays null. The ref carries
  // the LATEST closure (inCall/endingCall values + endCall fn) so the
  // mount-only cleanup effect below can fire the correct version. Fetches
  // started inside endCall survive the unmount; React setState warnings in
  // that path are harmless (we're already gone).
  const latestEndCallRef = useRef(null)
  // Captured LiveKit Room instance — populated by <RoomCapture> below when
  // <LiveKitRoom> connects. tereScribe uses it to pull the local + remote
  // audio tracks directly (avoids the empty-blob bug from grabbing a second
  // getUserMedia stream). scribeRoomReady is the state twin that triggers
  // re-render — refs alone don't wake the auto-start effect below.
  const scribeRoomRef = useRef(null)
  const [scribeRoomReady, setScribeRoomReady] = useState(false)
  // Chime path equivalent: ChimeCall exposes its bound <audio> element via
  // onAudioElReady. tereScribe captureStream()s the remote mix from it and
  // grabs a parallel getUserMedia for local mic.
  const chimeAudioElRef = useRef(null)
  // Remote MediaStream captured from ChimeCall's bound <audio> once mounted.
  // Fed to ChimeCallSubtitles for AWS Transcribe STT. In 1:1 consults the
  // audio element carries only the other person's mixed audio — exactly what
  // subtitles need.
  const [chimeRemoteStream, setChimeRemoteStream] = useState(null)
  const chimeAudioReady = useCallback((el) => {
    chimeAudioElRef.current = el
    try {
      const captureFn = el?.captureStream || el?.mozCaptureStream
      if (typeof captureFn === 'function') {
        const ms = captureFn.call(el)
        if (ms?.getAudioTracks?.().length) setChimeRemoteStream(ms)
      }
    } catch (e) { console.warn('[chime] audio captureStream failed:', e?.message) }
  }, [])
  const pollRef = useRef(null)

  // Lazy-load pharmacy register the first time the picker opens.
  useEffect(() => {
    if (!showPharmacyPicker || medsafeList !== null) return
    fetch('/pharmacies.json')
      .then(r => r.ok ? r.json() : [])
      .then(list => setMedsafeList(Array.isArray(list) ? list : []))
      .catch(() => setMedsafeList([]))
  }, [showPharmacyPicker, medsafeList])

  // Extract a NZ 4-digit postcode from any address / location string. NZ
  // postcodes are 4 digits (e.g., 7201 = Blenheim). Patients often include
  // it in their address; pharmacies always do (embedded in the address
  // string on the Medsafe register).
  function extractPostcode(s) {
    const m = String(s || '').match(/\b(\d{4})\b/)
    return m ? m[1] : null
  }

  // Postcode "distance" — higher = closer. Shared first digit = 1,
  // first two = 10, first three = 100. Same postcode = 1000.
  function postcodeAffinity(a, b) {
    if (!a || !b) return 0
    if (a === b) return 1000
    if (a.slice(0, 3) === b.slice(0, 3)) return 100
    if (a.slice(0, 2) === b.slice(0, 2)) return 10
    if (a.slice(0, 1) === b.slice(0, 1)) return 1
    return 0
  }

  const patientPostcode = extractPostcode(consult?.patient_location)

  const filteredPharmacies = (() => {
    if (!medsafeList) return []
    const q = pharmacyQuery.trim().toLowerCase()

    // No query + patient has a postcode → show top 8 "nearby" pharmacies
    // by postcode affinity so the provider sees relevant options
    // immediately without typing.
    if (q.length < 2) {
      if (!patientPostcode) return []
      const scored = medsafeList
        .map(p => ({ p, score: postcodeAffinity(extractPostcode(p.address), patientPostcode) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
      return scored.slice(0, 20).map(x => x.p)
    }

    // With query: match on name / address / town / region, then within each
    // group prioritise pharmacies that are geographically nearer the patient
    // (postcode affinity) so the top results aren't a Wellington pharmacy for a
    // Marlborough patient.
    const nameHits = [], otherHits = []
    for (const p of medsafeList) {
      const name    = (p.premises_name || '').toLowerCase()
      const address = (p.address       || '').toLowerCase()
      const town    = (p.town          || '').toLowerCase()
      const region  = (p.region        || '').toLowerCase()
      if (name.includes(q)) nameHits.push(p)
      else if (address.includes(q) || town.includes(q) || region.includes(q)) otherHits.push(p)
      if (nameHits.length + otherHits.length >= 120) break
    }
    const byName = (a, b) => (a.premises_name || '').localeCompare(b.premises_name || '')
    const rank = (p) => postcodeAffinity(extractPostcode(p.address), patientPostcode)
    if (patientPostcode) {
      // Postcode affinity primary, name alphabetical as tiebreaker.
      nameHits.sort((a, b) => rank(b) - rank(a) || byName(a, b))
      otherHits.sort((a, b) => rank(b) - rank(a) || byName(a, b))
    } else {
      // No postcode: fall back to alphabetical so a chain query like
      // "bargain chemist" returns stores in a stable, predictable order
      // instead of pharmacies.json iteration order.
      nameHits.sort(byName)
      otherHits.sort(byName)
    }
    return [...nameHits, ...otherHits].slice(0, 20)
  })()

  async function pickPharmacyForConsult(p) {
    setShowPharmacyPicker(false)
    setPharmacyQuery('')
    try {
      await updateConsultation(id, {
        pharmacy: p.premises_name || null,
        pharmacy_id: p.id || null,
      })
      setConsult(c => c ? { ...c, pharmacy: p.premises_name || null } : c)
    } catch (e) {
      console.error('[pharmacy] update failed:', e.message)
    }
  }

  // Auth check — support remembered device
  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      const saved = getSaved()
      if (saved) restoreDevice(saved)
      else { navigate('/clinician?redirect=/provider'); return }
    }
  }, [navigate])

  function buildTriageContext(data) {
    const lines = []
    if (data.vitals && !data.vitals.skipped) {
      const v = data.vitals
      const vparts = [
        v.hr  && `HR ${v.hr} bpm`,
        v.rr  && `RR ${v.rr} br/min`,
        v.spo2 && `SpO₂ ${v.spo2}%`,
        v.bp  && `BP ${v.bp}`,
      ].filter(Boolean)
      if (vparts.length) lines.push(`Estimated Vitals: ${vparts.join(', ')}`)
    }
    const social = []
    if (data.tobacco_use === 'yes') social.push(`Smoker${data.tobacco_amount ? ` (${data.tobacco_amount})` : ''}`)
    else if (data.tobacco_use === 'no') social.push('Non-smoker')
    if (data.alcohol_use === 'yes') social.push(`Drinks alcohol${data.alcohol_amount ? ` (${data.alcohol_amount})` : ''}`)
    else if (data.alcohol_use === 'no') social.push('Non-drinker')
    if (social.length) lines.push(`Social Hx: ${social.join('. ')}.`)
    return lines.join('\n')
  }

  // Load consultation
  useEffect(() => {
    async function load() {
      try {
        const data = await getConsultation(id)
        setConsult(data)
        const ctx = buildTriageContext(data)
        if (ctx) setCallNotes(ctx + '\n\n')
        // Auto-enable subtitles when the patient's language is non-English and
        // on the whitelist — the provider shouldn't have to hunt for the
        // 💬 Subtitles button for every non-English consult.
        const patientLang = data?.patient_language || data?.preferred_language
        if (patientLang && patientLang !== 'en') {
          const meta = getLangMeta(patientLang)
          if (meta && (meta.subtitleSupport === 'excellent' || meta.subtitleSupport === 'very_good')) {
            setSubtitlesOn(true)
          }
        }
        if (data.status === 'in_progress') {
          setInCall(true)
          await fetchToken()
        }
      } catch (e) {
        console.error(e)
      }
      setLoading(false)
    }
    load()
  }, [id])

  // Poll for status changes
  useEffect(() => {
    pollRef.current = setInterval(async () => {
      try {
        const data = await getConsultation(id)
        setConsult(prev => {
          if (!prev) return data
          if (data.status !== prev.status || JSON.stringify(data.vitals) !== JSON.stringify(prev.vitals)) return data
          return prev
        })
        // Inject vitals into notes once they arrive (if notes don't already have them)
        if (data.vitals && !data.vitals.skipped) {
          setCallNotes(prev => {
            if (prev.includes('Estimated Vitals:') || prev.includes('Vitals:')) return prev
            const ctx = buildTriageContext(data)
            return ctx ? ctx + '\n\n' + prev.replace(/^(?:Estimated )?Vitals:[^\n]*\n?/, '') : prev
          })
        }
        if (data.status === 'in_progress' && !inCall) {
          setInCall(true)
        }
      } catch {}
    }, 4000)
    return () => clearInterval(pollRef.current)
  }, [id, inCall])

  // Call timer
  useEffect(() => {
    if (!inCall) return
    if (!callStart) setCallStart(Date.now())
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - (callStart || Date.now())) / 1000)), 1000)
    return () => clearInterval(t)
  }, [inCall, callStart])

  async function fetchToken() {
    try {
      const tr = await apiFetch('/api/join-room', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ consultationId:id, identity:`provider-${id.slice(0,8)}` })
      })
      if (tr.ok) {
        const { token, serverUrl } = await tr.json()
        if (token) { setLkToken(token); setLkUrl(serverUrl) }
      }
    } catch {}
  }

  // Safety net: whenever we're in a call but don't yet have a LiveKit token,
  // fetch one. Closes the race where the 4s status-poll flipped inCall=true
  // (because status flipped 'waiting'→'in_progress' between load() and poll)
  // but fetchToken() was only called from the initial load path. Without this
  // the provider popup mounts, inCall goes true, but <LiveKitRoom> never
  // renders → widget never appears → patient joins alone. Reproduced 2026-09-29
  // when Patrick clicked Video on a second computer.
  useEffect(() => {
    if (!inCall || chimeMode) return
    if (lkToken && lkUrl) return
    fetchToken()

  }, [inCall, chimeMode, lkToken, lkUrl])

  // popupMode race fix (2026-12-26 lost-patient incident): when ClinicianPatient
  // mounts us in popupMode the call is already in flight — ClinicianPatient
  // awaited /api/initiate-call before calling setActiveCall. The 4s status-poll
  // delay between mount and inCall=true is long enough for the patient to join
  // the LiveKit room before the provider does. Patient's local-participant UI
  // flashes "connected" while the provider is still fetching a token and sits
  // on "Waiting for patient…". Flip inCall + fetch the token immediately on
  // popupMode mount so provider joins the room first.
  useEffect(() => {
    if (!popupMode || chimeMode) return
    if (!inCall) setInCall(true)
    if (!lkToken || !lkUrl) fetchToken()
  }, [popupMode, chimeMode, inCall, lkToken, lkUrl])

  async function initiatePhoneCall() {
    setPhoneCallState('dialling')
    try {
      const res = await apiFetch('/api/make-call', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId: id }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        alert(err.error || 'Failed to initiate call')
        setPhoneCallState('idle')
      }
    } catch { setPhoneCallState('idle') }
  }

  // Poll twilio_call_status when a Twilio call is active
  useEffect(() => {
    if (!['dialling', 'ringing', 'answered'].includes(phoneCallState)) return
    const interval = setInterval(async () => {
      try {
        const data = await getConsultation(id)
        const s = data?.twilio_call_status
        if (s && s !== phoneCallState) setPhoneCallState(s)
      } catch {}
    }, 3000)
    return () => clearInterval(interval)
  }, [id, phoneCallState])

  // Ringback tone while phone bridge is dialling or ringing. Web Audio
  // API generates a soft dual-tone (NZ-style 400+450 Hz) at 3s intervals
  // so the provider hears audible feedback that the call is active — the
  // SIP call rings on the patient's phone, not the provider's browser,
  // so without this the provider sees "Dialling…" text and no audio.
  useEffect(() => {
    if (!['dialling', 'ringing'].includes(phoneCallState)) return
    let ctx = null, interval = null
    try {
      ctx = new (window.AudioContext || window.webkitAudioContext)()
      const beep = () => {
        const now = ctx.currentTime
        for (const freq of [400, 450]) {
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.type = 'sine'
          osc.frequency.value = freq
          gain.gain.setValueAtTime(0.001, now)
          gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.4)
          osc.connect(gain).connect(ctx.destination)
          osc.start(now)
          osc.stop(now + 0.42)
        }
      }
      beep()
      interval = setInterval(beep, 3000)
    } catch {}
    return () => {
      if (interval) clearInterval(interval)
      if (ctx) try { ctx.close() } catch {}
    }
  }, [phoneCallState])

  // Ringback tone for the browser video/audio call while waiting for the
  // patient to join. Same NZ dual-tone pattern as the phone bridge. Fires
  // once LiveKit is up but before the patient's participant has joined —
  // silent again as soon as patientHere flips true. Added 2026-09-28 after
  // provider reported no audible feedback during the "waiting for patient"
  // stretch (thought the call had stalled).
  useEffect(() => {
    if (!inCall || patientHere) return
    let ctx = null, interval = null
    try {
      ctx = new (window.AudioContext || window.webkitAudioContext)()
      const beep = () => {
        const now = ctx.currentTime
        for (const freq of [400, 450]) {
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.type = 'sine'
          osc.frequency.value = freq
          gain.gain.setValueAtTime(0.001, now)
          gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.4)
          osc.connect(gain).connect(ctx.destination)
          osc.start(now)
          osc.stop(now + 0.42)
        }
      }
      beep()
      interval = setInterval(beep, 3000)
    } catch {}
    return () => {
      if (interval) clearInterval(interval)
      if (ctx) try { ctx.close() } catch {}
    }
  }, [inCall, patientHere])

  // Keep the unmount-guard ref pointed at the latest closure so the cleanup
  // effect below can fire endCall with current state values. Runs every
  // render — cheap, no deps array needed.
  latestEndCallRef.current = { inCall, endingCall, endCall: (p, r) => endCall(p, r) }

  // Mount-only cleanup. Fires when the parent unmounts us mid-call (ending
  // call via chart's static "Complete Encounter" button, or any navigate-away).
  // Calls endCall(true, 'complete') so stopScribe + transcript upload still
  // happen even though we're being torn down. endCall is fire-and-forget here
  // because cleanups can't await — the inner fetch chains survive the unmount.
  useEffect(() => {
    return () => {
      const g = latestEndCallRef.current
      if (g?.inCall && !g.endingCall && typeof g.endCall === 'function') {
        try { g.endCall(true, 'complete') } catch {}
      }
    }
  }, [])

  // Tab-close safety net. React cleanups don't fire on raw browser close
  // (ctrl/cmd-W, X button, hard navigate to a non-React URL), so the patient
  // was being left in a live LiveKit room with camera + mic on until the
  // 20s LiveKit grace period on their side timed out — Patrick confirmed
  // 2026-10-03 that his test patient's phone stayed hot after he closed
  // the provider tab. We fire the provider_left broadcast synchronously-ish
  // from pagehide/beforeunload so patient's subscribeToConsultationEnded
  // routes them to /done immediately.
  useEffect(() => {
    const onExit = () => {
      const g = latestEndCallRef.current
      if (!g?.inCall || g.endingCall) return
      try { broadcastConsultationEnded(id, 'provider_left').catch(() => {}) } catch {}
    }
    window.addEventListener('beforeunload', onExit)
    window.addEventListener('pagehide',     onExit)
    return () => {
      window.removeEventListener('beforeunload', onExit)
      window.removeEventListener('pagehide',     onExit)
    }
  }, [id])

  // Auto-start scribe when entering in-call state.
  //
  // Bug fix: previously depended only on [inCall]. On the LiveKit path,
  // scribeRoomRef.current is populated asynchronously by <RoomCapture> once
  // LiveKitRoom connects — but inCall flips true the moment the provider
  // clicks Start Call, BEFORE the room is connected. ConsultationRecorder
  // then got { room: null }, silently produced no audio, and the transcript
  // was empty. Now we wait on scribeRoomReady (or chimeAudioElRef for the
  // Chime path) so we only kick off scribe when we actually have audio.
  //
  // 2026-10-03 (Patrick): orange mic indicator stayed on after a call.
  // Root cause: endCall()'s stopScribe flips scribeState back to 'idle'
  // but inCall stays true until status flips, so this effect re-fired,
  // started scribe a SECOND time — by then LiveKit had already
  // disconnected so tereScribe fell through to its getUserMedia
  // fallback, grabbing a fresh mic that nothing ever released. Gating
  // on endingCall prevents the re-start.
  const scribeAgentEnabled = useFeatureFlag('scribe_agent_enabled')

  useEffect(() => {
    if (!inCall || endingCall || scribeState !== 'idle') return
    // Server-side scribe (tere-scribe-agent on Fly) handles transcription when
    // the agent flag is on. Client-side scribe stays dormant to avoid duplicate
    // transcripts and iOS Safari WebKit bugs. See supabase/2026-10-30_scribe_agent.sql.
    if (scribeAgentEnabled) return
    if (chimeMode) {
      // Chime path - chimeAudioElRef is populated via ChimeCall's
      // onAudioElReady prop. If it's still null we can't scribe yet.
      if (!chimeAudioElRef.current) return
    } else {
      // LiveKit path - wait for RoomCapture to signal ready.
      if (!scribeRoomReady) return
    }
    startScribe()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inCall, endingCall, scribeRoomReady, chimeMode, scribeState, scribeAgentEnabled])

  // Hold a Screen Wake Lock while in-call. Anchor: 2026-10-24 Callie Moyo
  // consult produced a NULL transcript on iPhone because the provider's
  // screen locked mid-call; iOS Safari suspends MediaRecorder when the
  // tab loses foreground, so the audio stream silently stops producing
  // chunks and stopScribe() gets an empty blob. Wake Lock keeps the
  // display on so this failure mode cannot recur. Mirror of the pattern
  // already used on PatientCall.jsx. visibilitychange re-acquires if the
  // lock is released when the tab is backgrounded then returned to.
  // Wake Lock API has been in iOS Safari since 16.4 (Mar 2023); older
  // Safari falls through silently and the provider loses the guarantee
  // but nothing crashes.
  useEffect(() => {
    if (!inCall) return
    let wakeLock = null
    async function acquire() {
      try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen') } catch {}
    }
    acquire()
    const reacquire = () => { if (document.visibilityState === 'visible') acquire() }
    document.addEventListener('visibilitychange', reacquire)
    return () => {
      document.removeEventListener('visibilitychange', reacquire)
      wakeLock?.release().catch(() => {})
    }
  }, [inCall])

  async function initiateCall() {
    setCalling(true)
    try {
      const res = await apiFetch('/api/initiate-call', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId: id, providerId, providerName: displayName }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `Failed (HTTP ${res.status})`)
      // Missing token means server accepted the call but LiveKit isn't
      // configured. Surface loudly so the provider doesn't stare at a
      // silent screen — matches how the phone-only path handles errors.
      if (!data.token || !data.serverUrl) {
        throw new Error('Video service returned no token. Check LIVEKIT_* env vars in Vercel.')
      }
      setConsult(d => ({ ...d, status: 'in_progress' }))
      setLkToken(data.token); setLkUrl(data.serverUrl)
      setCallStart(Date.now())
      setInCall(true)
    } catch (e) {
      console.error('[initiateCall]', e)
      alert(`Could not start video: ${e.message}`)
    }
    setCalling(false)
  }

  async function startScribe() {
    setScribeState('recording')
    console.log('[scribe] startScribe called', { chimeMode, hasRoom: !!scribeRoomRef.current, hasChimeAudio: !!chimeAudioElRef.current })
    recorderRef.current = new ConsultationRecorder({
      room: scribeRoomRef.current,
      chimeAudioEl: chimeMode ? chimeAudioElRef.current : null,
    })
    try {
      await recorderRef.current.start()
      console.log('[scribe] recorder started ok')
    } catch (e) {
      console.error('[scribe] recorder start failed:', e?.message)
      setScribeState('idle')
    }
  }

  async function stopScribe() {
    setScribeState('transcribing')
    console.log('[scribe] stopScribe called')
    try {
      const blob = await recorderRef.current.stop()
      console.log('[scribe] recorder produced blob', { size: blob?.size, type: blob?.type })
      if (!blob || blob.size === 0) {
        console.warn('[scribe] Empty audio blob — skipping transcribe (would 400)')
        return null
      }
      const text = await transcribeAudio(blob, id)
      console.log('[scribe] transcribe completed', { chars: text?.length })
      setTranscript(text)
      setCallNotes(n => n ? `${n}\n\n[Transcript]\n${text}` : `[Transcript]\n${text}`)
      setShowNotes(true)
      return text
    } catch (e) {
      console.error('[scribe] pipeline failed:', e?.message)
    } finally {
      setScribeState('idle')
    }
    return null
  }

  async function endCall(providerInitiated = false, reason = 'complete') {
    if (endingCall) return
    setEndingCall(true)
    const durationSec = callStart ? Math.round((Date.now() - callStart) / 1000) : null

    // Failed-call path: provider explicitly signalled the call had video/
    // audio issues and the patient was never actually seen. We route the
    // patient back to /waiting (not /done) and release the consult lock so
    // it re-enters the queue. No notes, no auto-finalise, no charge — mirror
    // of the "patient dropped" path below but explicitly signalled so the
    // patient's UI knows to keep waiting instead of jumping to post-consult.
    const isFailedCall = providerInitiated && reason === 'failed'

    // INSTANT teardown first (2026-09-28): both sides used to sit staring
    // at a frozen video for 3-10s while stopScribe uploaded audio to
    // /api/transcribe before the LiveKit room disconnected. Now we release
    // the room + fire the broadcast first (~200ms end-to-end) so the video
    // visibly ends immediately, then run transcription behind a "wrapping
    // up" spinner (setEndingCall(true) above already flipped the widget).
    // Fire-and-forget broadcast — we don't block hangup on ack.
    const broadcastReason = isFailedCall
      ? 'call_failed'
      : (providerInitiated ? 'provider_ended' : 'provider_left')
    broadcastConsultationEnded(id, broadcastReason).catch(() => {})

    // Kick the SIP participant (patient phone leg) + delete the room on
    // LiveKit's side. room.disconnect() below only drops THIS browser —
    // without this server call the sip-patient-* participant lingers and
    // the patient's phone keeps ringing / stays connected.
    apiFetch('/api/end-call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ consultationId: id }),
    }).catch(() => {})

    // Explicitly stop every local track (mic + camera) BEFORE calling
    // room.disconnect(). LiveKit's disconnect closes the WebSocket + server
    // participant but DOES NOT reliably stop the underlying MediaStreamTrack
    // — on iOS Safari this leaves the orange mic indicator on in the status
    // bar until GC eventually releases the stream, which can be minutes
    // later and is a bad trust signal for providers. Reported 2026-10-02.
    try {
      const local = scribeRoomRef.current?.localParticipant
      if (local) {
        const pubs = [
          ...(local.audioTrackPublications?.values?.() || []),
          ...(local.videoTrackPublications?.values?.() || []),
        ]
        for (const pub of pubs) {
          try {
            // LiveKit's track.stop() stops the underlying MediaStreamTrack;
            // setMicrophoneEnabled(false) / setCameraEnabled(false) would also
            // work but we need both so the direct track.stop is simpler.
            pub?.track?.stop?.()
            pub?.track?.mediaStreamTrack?.stop?.()
          } catch {}
        }
      }
    } catch (e) { console.warn('[endCall] local track stop:', e?.message) }

    try { await scribeRoomRef.current?.disconnect?.() } catch (e) { console.warn('[endCall] room.disconnect:', e?.message) }

    // Failed calls skip notes entirely — no transcript, no notes_draft save,
    // just release the lock and drop back to the queue. Complete calls run
    // the normal wrap-up (transcribe → save draft → notes).
    //
    // popupMode guard: in popupMode we're a child of ClinicianPatient. The
    // parent already handled Complete via onEnd({complete:true}) and set
    // status='complete' on the server; reverting it to 'waiting' here (fired
    // by LiveKit onDisconnected cleanup after the parent unmounts us) pushes
    // the just-completed patient back into the queue. Navigation also belongs
    // to the parent in popupMode — we must not call navigate().
    if (isFailedCall) {
      // Always revert status back to waiting + release the lock, regardless
      // of popupMode. The Complete path has a parent-side status handler
      // (onEnd({complete:true}) → ClinicianPatient opens notes which later
      // flips status), but the Failed path has no parent-side equivalent.
      // 2026-12-03: popupMode Failed Call left Nadjela Salimi's consult
      // stuck at status='in_progress' with the widget frozen on-screen.
      try {
        await updateConsultation(id, {
          status: 'waiting',
          provider_id: null,
          provider_display_name: null,
        })
      } catch {}
      // Nudge the patient by SMS in case their tab closed/backgrounded
      // during the video hiccup. The in-tab case is already handled by the
      // broadcast → /waiting redirect above; this closes the closed-tab
      // edge case. Fire-and-forget — server-side sandbox suppression via
      // consultationId means practice-mode consults simulate the send.
      const phone = consult?.patient_phone
      if (phone) {
        apiFetch('/api/sms', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: phone,
            type: 'call_failed',
            consultationId: id,
            message: `Sorry, we had a technical issue on the call. We're ready to try again — open ${window.location.origin}/waiting/${id} to rejoin.`,
          }),
        }).catch(() => {})
      }
      if (popupMode) {
        // Signal the parent (ClinicianPatient) to dismiss the widget.
        // Without this the parent keeps activeCall set and the widget stays
        // frozen on-screen with the provider stuck on the chart.
        if (typeof onEnd === 'function') onEnd()
      } else {
        navigate('/provider')
      }
      return
    }

    // Now transcribe. The video is already gone; provider sees the "ending
    // call" state on the widget while the audio blob uploads. Notes page
    // reads transcript from the consult row on load, so we still await
    // this before navigate.
    let finalTranscript = transcript
    if (scribeState === 'recording' && recorderRef.current) {
      const captured = await stopScribe()
      if (captured) finalTranscript = captured
    }

    try {
      // Only write transcript if the client-scribe actually captured one.
      // When scribe_agent_enabled is on, the Fly agent races to write the
      // real transcript at room disconnect. Sending transcript:null here
      // overwrites it with NULL and loses the agent's work (seen 2026-11-02:
      // agent wrote 499 chars at T+0, this patch nuked it at T+3s).
      const patch = {
        notes_draft: { actions, callNotes },
        consultation_duration_seconds: durationSec,
        note_generated_at: null,
      }
      if (finalTranscript) patch.transcript = finalTranscript
      await updateConsultation(id, patch)
    } catch {}
    // Only navigate to notes when the PROVIDER intentionally clicked End Call
    // AND the patient actually joined. Everything else (patient dropped mid-
    // call, browser closed their tab, network hiccup that outlasted the grace
    // period) goes back to the queue with no charge. This closes the P0 loop
    // where a patient hang-up was firing an auto-finalise + $65 charge.
    if (providerInitiated && patientHere) {
      // Keep the prod-tested navigate to the standalone notes page. In
      // popupMode this still fires — the parent's activeNotes popup opens
      // briefly and then we navigate away. Preserving the known-good
      // behavior for real patients; the sandbox (patientHere=false) fix
      // lives in the else branch below.
      navigate(`/provider/notes/${id}`)
      return
    }
    // Patient dropped OR phantom call — release the lock so the consult is
    // pickable again from the queue. No auto-charge, no notes navigation.
    //
    // popupMode skips the status revert + navigate: the parent (ClinicianPatient)
    // handled Complete via onEnd({complete:true}) which set status='complete' on
    // the server. Reverting to 'waiting' here would push the just-completed
    // patient back into the queue and the raw navigate('/provider') would
    // unmount the parent's notes modal.
    if (!popupMode) {
      try {
        await updateConsultation(id, {
          status: 'waiting',
          provider_id: null,
          provider_display_name: null,
        })
      } catch {}
      navigate('/provider')
    }
  }

  // Return to queue — the "patient never joined" escape hatch. Only enabled
  // after 30s of ringing (see Two-attempt no-show flow in
  // supabase-no-show-migration.sql).
  //
  // Attempt 1: fires /api/ring-timeout → 5-min cooldown, payment hold stays.
  // Attempt 2: fires /api/mark-no-show → cancels payment hold, emails patient,
  //            no charge applied. Row disappears from queue.
  async function returnToQueue() {
    if (endingCall) return
    setEndingCall(true)
    // Patient gets 3 attempts total before mark-no-show. join_attempts is
    // incremented by /api/initiate-call at call start, but consult state
    // here is loaded once and doesn't refresh — so we +1 to represent THIS
    // attempt. Server value at this point:
    //   attempt 1 → join_attempts=1 → currentAttempt=1
    //   attempt 2 → join_attempts=2 → currentAttempt=2
    //   attempt 3 → join_attempts=3 → currentAttempt=3 → mark-no-show
    const currentAttempt = (consult?.join_attempts || 0)
    const isFinalAttempt = currentAttempt >= 3
    const endpoint = isFinalAttempt ? '/api/mark-no-show' : '/api/ring-timeout'
    try {
      await apiFetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId: id }),
      })
    } catch (e) { console.error('[return-to-queue] failed:', e) }
    finishSession('/provider')
  }

  const fmtTime = (s) => `${String(Math.floor(s/60)).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`
  const canReturnToQueue = inCall && !patientHere && elapsed >= 30
  const secondsUntilReturnable = Math.max(0, 30 - elapsed)

  // In popupMode we render nothing while the consult is loading or
  // pre-call — the parent ClinicianPatient page already shows its own chart
  // and the "please wait" affordance sits on the Call button itself.
  if (loading) {
    if (popupMode) return null
    return (
      <div style={{ height:'100dvh', display:'flex', alignItems:'center', justifyContent:'center', background:'#F0F2F5' }}>
        <div style={{ width:36, height:36, border:'3px solid #D4EEF0', borderTopColor:TEAL, borderRadius:'50%', animation:'spin .8s linear infinite' }} />
</div>
    )
  }

  if (!consult) {
    if (popupMode) { finishSession(); return null }
    return (
      <div style={{ height:'100dvh', display:'flex', alignItems:'center', justifyContent:'center', fontFamily:FF }}>
        <div style={{ textAlign:'center' }}>
          <div style={{ fontSize:'1.25rem', fontWeight:700, color:NAVY }}>Consultation not found</div>
          <button onClick={() => navigate('/provider')} style={{ marginTop:'1rem', background:TEAL, color:'white', border:'none', padding:'12px 20px', borderRadius:8, fontFamily:FF, cursor:'pointer', minHeight:44 }}>← Back</button>
        </div>
      </div>
    )
  }

  const isAcc       = consult.acc_eligible === 'yes'
  // Only the legacy 'phone' type is audio-only. 'video' and 'consult'
  // (unified) start with the camera on; either side can toggle it off
  // mid-call via the VideoConference toolbar. The provider's Video / Phone
  // buttons set consultation_type explicitly at the start of each call.
  const isPhone     = consult.consultation_type === 'phone'
  const patientName = `${consult.patient_first_name} ${consult.patient_last_name}`

  // ── IN-CALL VIEW ─────────────────────────────────────────────────────────────
  // Doctegrity-style: chart view is the main workspace; LiveKit video/audio
  // renders as a floating widget in the corner so the provider can browse
  // history, prescribe, change pharmacy, etc. while the patient is on the
  // call. FloatingCallWidget owns the LiveKit tracks + call controls.
  //
  // In popupMode we render ONLY the LiveKitRoom + FloatingCallWidget +
  // subtitles + call-ended overlay — no top nav, no chart pane, no chrome.
  // The FloatingCallWidget is position:fixed so it renders as a floating
  // pill regardless of the (zero-size) parent container, letting the
  // ClinicianPatient chart underneath stay fully interactive.
  if (inCall && popupMode) return (
    <>
      {callComplete && (
        <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.7)', zIndex:200, display:'flex', alignItems:'center', justifyContent:'center', padding:16, fontFamily:FF }}>
          <div style={{ background:'white', borderRadius:14, padding:'1.5rem', maxWidth:480, width:'100%' }}>
            <div style={{ fontWeight:800, fontSize:'1.0625rem', color:NAVY, marginBottom:6 }}>Call ended</div>
            <div style={{ color:'#6B7280', fontSize:'.875rem', marginBottom:16 }}>What happened? Choose the outcome to record on this consult.</div>
            <EncounterActionBar
              consultationId={id}
              hideCall
              nhiVerificationPending={nhiVerificationPending}
              onJumpToVerify={onJumpToVerify}
              onNoAnswer={() => { setCallComplete(false); if (typeof onEnd === 'function') onEnd() }}
              onComplete={() => { if (typeof onEnd === 'function') onEnd({ complete: true, actions, transcript: transcript || '', callNotes }) }}
            />
          </div>
        </div>
      )}
      {chimeMode && id && (
        // Chime path — fixed-position floating widget carrying our own
        // ChimeCall (which owns its control bar). Skips FloatingCallWidget +
        // RoomCapture + PatientPresenceStamp + CallSubtitles — Phase 3 wires
        // scribe/subtitles onto Chime's audioVideo observer.
        <div style={{
          position:'fixed', bottom:20, right:20, width:320, height:420,
          borderRadius:14, overflow:'hidden', boxShadow:'0 12px 32px rgba(0,0,0,.35)',
          zIndex:150, background:'#000',
        }}>
          {(() => {
            const patientLang = consult?.patient_language || consult?.preferred_language || 'en'
            const activeLang = subtitleLangOverride || patientLang
            const activeMeta = getLangMeta(activeLang)
            const subtitlesAvailable = activeMeta &&
              (activeMeta.subtitleSupport === 'excellent' || activeMeta.subtitleSupport === 'very_good')
            // Languages with strong AWS Transcribe streaming coverage,
            // including English (accessibility — deaf patient reads captions).
            const supportedLangs = LANGUAGES
              .filter(l => l.subtitleSupport === 'excellent' || l.subtitleSupport === 'very_good')
              .map(l => ({ code: l.code, name: l.name, flag: l.flag }))
            return (
              <ChimeCall
                role="provider" consultationId={id} compact
                onEnded={endCall}
                onPatientHere={markPatientHere}
                onAudioElReady={chimeAudioReady}
                subtitlesAvailable={subtitlesAvailable}
                subtitlesOn={subtitlesOn}
                onToggleSubtitles={() => setSubtitlesOn(v => !v)}
                subtitleLanguages={supportedLangs}
                currentSubtitleLang={activeLang}
                onChangeSubtitleLang={(code) => setSubtitleLangOverride(code)}
                audioOnly={isPhone}
                patientPhone={consult?.patient_phone || null}
                overlay={subtitlesAvailable && chimeRemoteStream ? (
                  <ChimeCallSubtitles
                    viewerRole="provider"
                    viewerLang="en"
                    speakerLang={activeLang}
                    enabled={subtitlesOn}
                    modalOpen={showNotes}
                    consultationId={id}
                    remoteStream={chimeRemoteStream}
                  />
                ) : null}
              />
            )
          })()}
        </div>
      )}
      {/* Chat with patient — popup-mode Chime path. Renders OUTSIDE the
          320×420 call widget so the chat bubble floats over the chart page
          it's on top of. Positioned below the call widget so both are
          reachable. */}
      {chimeMode && id && popupMode && (
        <ChatPanel
          consultationId={id}
          sender="provider"
          patientLanguage={consult?.patient_language || consult?.preferred_language || 'en'}
          style={{ bottom: 460, right: 20 }}
        />
      )}
      {!chimeMode && lkToken && lkUrl && (
        <LiveKitRoom
          token={lkToken}
          serverUrl={lkUrl}
          video={!isPhone}
          audio
          data-lk-theme="default"
          // adaptiveStream lets LiveKit drop resolution / pause off-screen
          // tiles as bandwidth degrades instead of freezing the whole call.
          // dynacast tells the SFU only to publish the layers actually being
          // subscribed. Both are the standard 'quality over freeze' pair for
          // rural / mobile patients.
          adaptiveStream
          dynacast
          // Force TURN relay over TCP/443 so patients on corporate/hotel
          // firewalls that block UDP WebRTC still connect (looks like HTTPS).
          // ~50ms latency hit; worth it for universal reach.
          connectOptions={{ rtcConfig: { iceTransportPolicy: 'relay' } }}
          onDisconnected={() => { if (!endingCall) endCall() }}
        >
          <RoomCapture roomRef={scribeRoomRef} onReady={() => setScribeRoomReady(true)} />
          <AudioResilience />
          {(() => {
            const patientLang = consult?.patient_language || consult?.preferred_language || 'en'
            // Languages we can offer as override sources = all with real
            // AWS Transcribe streaming coverage (excellent/very_good) except
            // English (provider always sees English). Sorted for stable UI.
            // Always include English in the picker too — accessibility use
            // case where the provider wants to caption an English-speaking
            // patient for a deaf/HoH viewer, or as a QA aid.
            const supportedLangs = LANGUAGES
              .filter(l => l.subtitleSupport === 'excellent' || l.subtitleSupport === 'very_good')
              .map(l => ({ code: l.code, name: l.name, flag: l.flag }))
            const activeLang = subtitleLangOverride || patientLang
            const activeMeta = getLangMeta(activeLang)
            const subtitlesAvailable = supportedLangs.length > 0 &&
              activeMeta && (activeMeta.subtitleSupport === 'excellent' || activeMeta.subtitleSupport === 'very_good')
            return (
              <>
                <FloatingCallWidget
                  primaryAction={{ label: '✓ Consult Complete', color: '#059669', onClick: () => {
                    // In popupMode we must route through onEnd so the parent
                    // (ClinicianPatient) opens its ProviderNotes popup. Calling
                    // endCall directly does not surface a result to the parent
                    // and leaves the provider stuck on the chart with no notes
                    // modal (sandbox) or dumped to queue (older bug).
                    if (popupMode && typeof onEnd === 'function') {
                      onEnd({ complete: true, actions, transcript: transcript || '', callNotes })
                      return
                    }
                    endCall(true, 'complete')
                  }, disabled: endingCall }}
                  secondaryAction={{ label: '⚠ Failed Call', color: '#DC2626', onClick: () => endCall(true, 'failed'), disabled: endingCall }}
                  isAudioOnly={isPhone}
                  patientName={patientName}
                  subtitlesAvailable={subtitlesAvailable}
                  subtitlesOn={subtitlesOn}
                  onToggleSubtitles={() => setSubtitlesOn(v => !v)}
                  subtitleLanguages={supportedLangs}
                  currentSubtitleLang={activeLang}
                  onChangeSubtitleLang={(code) => setSubtitleLangOverride(code)}
                  onCapture={typeof onCapture === 'function' ? onCapture : undefined}
                  consultationId={id}
                />
                <PatientPresenceStamp consultationId={id} onPatientHere={markPatientHere} />
                {/* PhoneRingback removed 2026-11-02: iOS Safari deferred the
                    AudioContext oscillator start until the next user gesture
                    (Complete Encounter) because the Phone-button click
                    gesture didn't carry over — tone would play AFTER the
                    consult, confusing providers. The call widget shows
                    visual connection state, which is sufficient. */}
                {subtitlesAvailable && (
                  <CallSubtitles
                    viewerRole="provider"
                    viewerLang="en"
                    speakerLang={activeLang}
                    enabled={subtitlesOn}
                    modalOpen={showNotes}
                    consultationId={id}
                  />
                )}
              </>
            )
          })()}
        </LiveKitRoom>
      )}
    </>
  )

  if (inCall) return (
    <div style={{ minHeight:'100dvh', background:'#F0F2F5', display:'flex', flexDirection:'column', fontFamily:FF, position:'relative' }}>

      {/* Post-call encounter action overlay. Blocks the UI once the call ends
          so the provider must explicitly choose Complete Encounter (→ notes),
          No Answer (→ retry cadence), or Call again — no auto-push to notes. */}
      {callComplete && (
        <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.7)', zIndex:200, display:'flex', alignItems:'center', justifyContent:'center', padding:16 }}>
          <div style={{ background:'white', borderRadius:14, padding:'1.5rem', maxWidth:480, width:'100%' }}>
            <div style={{ fontWeight:800, fontSize:'1.0625rem', color:NAVY, marginBottom:6 }}>Call ended</div>
            <div style={{ color:'#6B7280', fontSize:'.875rem', marginBottom:16 }}>What happened? Choose the outcome to record on this consult.</div>
            <EncounterActionBar
              consultationId={id}
              hideCall
              nhiVerificationPending={nhiVerificationPending}
              onJumpToVerify={onJumpToVerify}
              onNoAnswer={() => { setCallComplete(false); finishSession('/provider') }}
              onComplete={() => {
                // In popupMode the parent (ClinicianPatient) owns the notes
                // popup — just close the call surface, parent opens notes next.
                if (popupMode) { if (typeof onEnd === 'function') onEnd({ complete: true, actions, transcript: transcript || '', callNotes }); return }
                navigate(`/provider/notes/${id}`, { state: { actions, transcript: transcript || '', callNotes } })
              }}
            />
          </div>
        </div>
      )}

      {/* Top bar (light-theme, matches pre-call chart) */}
      <div style={{ background:NAVY, padding:'10px 16px', display:'flex', alignItems:'center', justifyContent:'space-between', flexShrink:0, zIndex:20 }}>
        <div style={{ minWidth:0 }}>
          <div style={{ color:'white', fontWeight:700, fontSize:'.9375rem', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{patientName}</div>
          <div style={{ color:'rgba(255,255,255,.5)', fontSize:'.75rem', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{consult.chief_complaint}</div>
        </div>
        <div style={{ display:'flex', alignItems:'center', gap:12, flexShrink:0 }}>
          {/* Timer */}
          <div style={{ background:'rgba(255,255,255,.1)', padding:'4px 10px', borderRadius:99, color:'rgba(255,255,255,.8)', fontSize:'.875rem', fontWeight:700, fontFamily:'monospace' }}>
            {fmtTime(elapsed)}
          </div>
          {/* Scribe button */}
          <button
            onClick={scribeState === 'idle' ? startScribe : scribeState === 'recording' ? stopScribe : undefined}
            disabled={scribeState === 'transcribing'}
            style={{ minHeight:44, padding:'8px 14px', borderRadius:99, border:'none', cursor:'pointer', fontFamily:FF, fontWeight:700, fontSize:'.8125rem',
              background: scribeState==='recording' ? '#DC2626' : scribeState==='transcribing' ? '#374151' : TEAL,
              color:'white', display:'flex', alignItems:'center', gap:6 }}>
            {scribeState==='idle' && '🎙 Record'}
            {scribeState==='recording' && <><span style={{ width:8, height:8, background:'white', borderRadius:'50%', display:'inline-block', animation:'blink 1s infinite' }}/>Stop</>}
            {scribeState==='transcribing' && '…'}
          </button>
        </div>
      </div>

      {/* Chime path — full-screen ChimeCall covers the video area. Skips
          FloatingCallWidget + PatientPresenceStamp + CallSubtitles (Phase 3
          will re-wire scribe + subtitles onto Chime's audioVideo observer). */}
      {chimeMode && id && (
        <div style={{ position:'fixed', inset:0, zIndex:100 }}>
          {(() => {
            const patientLang = consult?.patient_language || consult?.preferred_language || 'en'
            const activeLang = subtitleLangOverride || patientLang
            const activeMeta = getLangMeta(activeLang)
            const subtitlesAvailable = activeMeta &&
              (activeMeta.subtitleSupport === 'excellent' || activeMeta.subtitleSupport === 'very_good')
            const supportedLangs = LANGUAGES
              .filter(l => l.subtitleSupport === 'excellent' || l.subtitleSupport === 'very_good')
              .map(l => ({ code: l.code, name: l.name, flag: l.flag }))
            return (
              <>
                <ChimeCall
                  role="provider" consultationId={id}
                  onEnded={endCall}
                  onPatientHere={markPatientHere}
                  onAudioElReady={chimeAudioReady}
                  subtitlesAvailable={subtitlesAvailable}
                  subtitlesOn={subtitlesOn}
                  onToggleSubtitles={() => setSubtitlesOn(v => !v)}
                  subtitleLanguages={supportedLangs}
                  currentSubtitleLang={activeLang}
                  onChangeSubtitleLang={(code) => setSubtitleLangOverride(code)}
                  audioOnly={isPhone}
                  patientPhone={consult?.patient_phone || null}
                  overlay={subtitlesAvailable && chimeRemoteStream ? (
                    <ChimeCallSubtitles
                      viewerRole="provider"
                      viewerLang="en"
                      speakerLang={activeLang}
                      enabled={subtitlesOn}
                      modalOpen={showNotes}
                      consultationId={id}
                      remoteStream={chimeRemoteStream}
                    />
                  ) : null}
                />
                {/* Chat with patient — parity with the patient side which
                    already ships ChatPanel on its Chime render. Provider
                    can send text/photos mid-call for consent, links, etc. */}
                <ChatPanel
                  consultationId={id}
                  sender="provider"
                  patientLanguage={patientLang}
                  style={{ bottom: 90, right: 16 }}
                />
              </>
            )
          })()}
        </div>
      )}
      {/* LiveKit room wrapper — provides context for the FloatingCallWidget below.
          The widget renders as a fixed-position overlay outside the normal
          flow, so it stays visible while the chart scrolls beneath it. */}
      {chimeMode ? null : lkToken && lkUrl ? (
        <LiveKitRoom
          token={lkToken}
          serverUrl={lkUrl}
          video={!isPhone}
          audio
          data-lk-theme="default"
          adaptiveStream
          dynacast
          // See popup-mode LiveKitRoom above — force TURN relay for firewall traversal.
          connectOptions={{ rtcConfig: { iceTransportPolicy: 'relay' } }}
          onDisconnected={() => { if (!endingCall) endCall() }}
        >
          <RoomCapture roomRef={scribeRoomRef} onReady={() => setScribeRoomReady(true)} />
          <AudioResilience />
          <FloatingCallWidget
            primaryAction={{ label: '✓ Consult Complete', color: '#059669', onClick: () => endCall(true, 'complete'), disabled: endingCall }}
            secondaryAction={{ label: '⚠ Failed Call', color: '#DC2626', onClick: () => endCall(true, 'failed'), disabled: endingCall }}
            isAudioOnly={isPhone}
            patientName={patientName}
            subtitlesAvailable={subtitlesAvailable}
            subtitlesOn={subtitlesOn}
            onToggleSubtitles={() => setSubtitlesOn(v => !v)}
            subtitleLanguages={supportedLangs}
            currentSubtitleLang={activeLang}
            onChangeSubtitleLang={(code) => setSubtitleLangOverride(code)}
          />
          <PatientPresenceStamp consultationId={id} onPatientHere={markPatientHere} />
          {/* PhoneRingback removed — see note on first mount site above. */}
          {subtitlesAvailable && (
            <CallSubtitles
              viewerRole="provider"
              viewerLang="en"
              speakerLang={activeLang}
              enabled={subtitlesOn}
              modalOpen={showNotes}
              consultationId={id}
            />
          )}
        </LiveKitRoom>
      ) : (
        <div style={{ padding:'2rem', textAlign:'center', color:'#6B7280' }}>
          <div style={{ width:32, height:32, border:'3px solid #D4EEF0', borderTopColor:TEAL, borderRadius:'50%', animation:'spin .8s linear infinite', margin:'0 auto 1rem' }} />
          <div>Connecting…</div>
        </div>
      )}

      {/* Main chart pane — scrollable, provider works here while widget floats */}
      <div style={{ flex:1, overflowY:'auto', padding:'1rem', paddingBottom:'120px' }}>
        <div style={{ maxWidth:720, margin:'0 auto' }}>

          {/* Patient chart card (same content as pre-call view) */}
          <div style={{ background:'white', borderRadius:14, padding:'1.25rem', marginBottom:12, border:'1px solid #E2E8F0', borderTop:`4px solid ${TEAL}` }}>
            <div style={{ display:'flex', alignItems:'flex-start', justifyContent:'space-between', marginBottom:12 }}>
              <div>
                <h1 style={{ fontSize:'1.375rem', fontWeight:800, color:NAVY, margin:0, lineHeight:1.2 }}>{patientName}</h1>
                <div style={{ fontSize:'.8125rem', color:'#6B7280', marginTop:4 }}>
                  NHI: {consult.patient_nhi || '—'}
                  {consult.patient_dob && ` · ${formatDob(consult.patient_dob)}`}
                </div>
              </div>
              <div style={{ display:'flex', flexDirection:'column', gap:4, alignItems:'flex-end' }}>
                {isAcc && (
                  <span style={{ background:'#EFF6FF', color:'#1D4ED8', border:'1px solid #BFDBFE', borderRadius:99, padding:'3px 10px', fontSize:'.6875rem', fontWeight:700 }}>ACC</span>
                )}
                <span style={{ background:'#F3F4F6', color:'#6B7280', borderRadius:99, padding:'3px 10px', fontSize:'.6875rem', fontWeight:600 }}>
                  {isPhone ? '📞 Consult' : '📹 Video'}
                </span>
              </div>
            </div>

            <div style={{ background:'#F8FAFC', borderRadius:10, padding:'12px 14px', fontSize:'.9375rem', color:'#374151', lineHeight:1.6, marginBottom:12 }}>
              {consult.chief_complaint}
            </div>

            {consult.patient_allergies && consult.patient_allergies.toLowerCase() !== 'none' && (
              <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', borderRadius:8, padding:'8px 12px', fontSize:'.8125rem', color:'#DC2626', fontWeight:600, marginBottom:12 }}>
                ⚠ Allergy: {consult.patient_allergies}
              </div>
            )}

            <div style={{ marginBottom:12 }}>
              <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:6 }}>Estimated Vitals</div>
              <VitalsRow vitals={consult.vitals} />
            </div>

            {consult.medical_history && (
              <div style={{ marginBottom:8 }}>
                <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:4 }}>Medical history</div>
                <div style={{ fontSize:'.9375rem', color:'#374151', lineHeight:1.6 }}>{consult.medical_history}</div>
              </div>
            )}

            {(consult.tobacco_use || consult.alcohol_use) && (
              <div style={{ marginBottom:8 }}>
                <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:4 }}>Social history</div>
                <div style={{ display:'flex', flexWrap:'wrap', gap:6 }}>
                  {consult.tobacco_use === 'yes' && (
                    <span style={{ background:'#FEF2F2', color:'#DC2626', border:'1px solid #FECACA', borderRadius:99, padding:'3px 10px', fontSize:'.75rem', fontWeight:600 }}>
                      🚬 Smoker{consult.tobacco_amount ? ` · ${consult.tobacco_amount}` : ''}
                    </span>
                  )}
                  {consult.tobacco_use === 'no' && (
                    <span style={{ background:'#F0FDF4', color:'#059669', border:'1px solid #BBF7D0', borderRadius:99, padding:'3px 10px', fontSize:'.75rem', fontWeight:600 }}>Non-smoker</span>
                  )}
                  {consult.alcohol_use === 'yes' && (
                    <span style={{ background:'#FFFBEB', color:'#92400E', border:'1px solid #FDE68A', borderRadius:99, padding:'3px 10px', fontSize:'.75rem', fontWeight:600 }}>
                      🍺 Drinks{consult.alcohol_amount ? ` · ${consult.alcohol_amount}` : ''}
                    </span>
                  )}
                  {consult.alcohol_use === 'no' && (
                    <span style={{ background:'#F0FDF4', color:'#059669', border:'1px solid #BBF7D0', borderRadius:99, padding:'3px 10px', fontSize:'.75rem', fontWeight:600 }}>Non-drinker</span>
                  )}
                </div>
              </div>
            )}

            {isAcc && consult.acc_injury_details && (
              <div style={{ background:'#EFF6FF', borderRadius:8, padding:'10px 12px', marginBottom:8 }}>
                <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#1D4ED8', marginBottom:4 }}>ACC injury</div>
                <div style={{ fontSize:'.9375rem', color:'#1e3a5f', lineHeight:1.6 }}>{consult.acc_injury_details}</div>
                {consult.acc_injury_date && <div style={{ fontSize:'.8125rem', color:'#3B82F6', marginTop:4 }}>Date of injury: {new Date(consult.acc_injury_date).toLocaleDateString('en-NZ')}</div>}
              </div>
            )}

            {[
              ['Location',    consult.patient_location],
              ['Employer',    consult.acc_employer],
              ['Medications', consult.medications],
              ['GP',          consult.gp_name ? `${consult.gp_name}${consult.gp_clinic ? ` · ${consult.gp_clinic}` : ''}` : null],
            ].filter(([,v]) => v).map(([k,v]) => (
              <div key={k} style={{ display:'flex', justifyContent:'space-between', padding:'5px 0', borderTop:'1px solid #F3F4F6', fontSize:'.8125rem' }}>
                <span style={{ color:'#9CA3AF' }}>{k}</span>
                <span style={{ color:'#374151', fontWeight:500, textAlign:'right', maxWidth:'60%' }}>{v}</span>
              </div>
            ))}

            {/* Pharmacy — always rendered with inline Change so the provider
                can update mid-consult without opening the prescribe modal. */}
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', padding:'5px 0', borderTop:'1px solid #F3F4F6', fontSize:'.8125rem', gap:8 }}>
              <span style={{ color:'#9CA3AF', flexShrink:0 }}>Pharmacy</span>
              <div style={{ display:'flex', alignItems:'center', gap:8, minWidth:0 }}>
                <span style={{ color: consult.pharmacy ? '#374151' : '#9CA3AF', fontWeight:500, textAlign:'right', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                  {consult.pharmacy || '— not set'}
                </span>
                <button onClick={() => setShowPharmacyPicker(true)}
                  style={{ background:'none', border:'none', color:TEAL, fontFamily:FF, fontSize:'.75rem', fontWeight:700, cursor:'pointer', textDecoration:'underline', padding:'2px 4px', flexShrink:0 }}>
                  Change
                </button>
              </div>
            </div>
          </div>

          {/* Quick action row — open the patient's full chart or the notes panel */}
          <div style={{ display:'flex', gap:8, marginBottom:12, flexWrap:'wrap' }}>
            {consult.patient_id && (
              <button onClick={() => window.open(`/clinician/patient/${consult.patient_id}`, '_blank')}
                style={{ flex:1, minWidth:140, minHeight:44, background:'white', border:'1px solid #E2E8F0', borderRadius:10, padding:'10px 14px', fontFamily:FF, fontSize:'.875rem', fontWeight:700, color:NAVY, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:8 }}>
                📋 Full patient chart
              </button>
            )}
            <button onClick={() => setShowNotes(v => !v)}
              style={{ flex:1, minWidth:140, minHeight:44, background: showNotes ? TEAL : 'white', border:`1px solid ${showNotes ? TEAL : '#E2E8F0'}`, borderRadius:10, padding:'10px 14px', fontFamily:FF, fontSize:'.875rem', fontWeight:700, color: showNotes ? 'white' : NAVY, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:8 }}>
              📝 Notes {transcript && '✓'}
            </button>
            {(() => {
              const patientLang = consult?.patient_language || consult?.preferred_language || 'en'
              const meta = getLangMeta(patientLang)
              const supported = meta && (meta.subtitleSupport === 'excellent' || meta.subtitleSupport === 'very_good') && patientLang !== 'en'
              if (!supported) return null
              return (
                <button onClick={() => setSubtitlesOn(v => !v)}
                  style={{ flex:1, minWidth:140, minHeight:44, background: subtitlesOn ? TEAL : 'white', border:`1px solid ${subtitlesOn ? TEAL : '#E2E8F0'}`, borderRadius:10, padding:'10px 14px', fontFamily:FF, fontSize:'.875rem', fontWeight:700, color: subtitlesOn ? 'white' : NAVY, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:8 }}>
                  💬 Subtitles {subtitlesOn && '✓'}
                </button>
              )
            })()}
          </div>
        </div>

        {/* Waiting-for-patient banner. The provider is in the room but the
            patient hasn't joined yet. After 90s ring window the button flips
            to a clickable "Return to queue" (see returnToQueue above). */}
        {inCall && !patientHere && (
          <div style={{
            position:'fixed', top:80, left:'50%', transform:'translateX(-50%)',
            background:'rgba(13,43,69,.92)', color:'white', padding:'10px 16px', borderRadius:12,
            fontFamily:FF, fontSize:'.875rem', fontWeight:600, zIndex:90,
            display:'flex', alignItems:'center', gap:12, backdropFilter:'blur(6px)',
            boxShadow:'0 4px 20px rgba(0,0,0,.35)',
          }}>
            <span style={{ width:8, height:8, background:'#F59E0B', borderRadius:'50%', animation:'blink 1.2s infinite' }} />
            <span>Waiting for {consult?.patient_first_name || 'patient'}… {fmtTime(elapsed)}</span>
            <button
              onClick={returnToQueue}
              disabled={!canReturnToQueue || endingCall}
              style={{
                background: canReturnToQueue ? '#DC2626' : 'rgba(255,255,255,.08)',
                border:'none', color:'white', borderRadius:8,
                padding:'6px 12px', fontFamily:FF, fontWeight:700, fontSize:'.8125rem',
                cursor: canReturnToQueue && !endingCall ? 'pointer' : 'not-allowed',
                opacity: canReturnToQueue && !endingCall ? 1 : 0.55,
              }}
              title={
                canReturnToQueue
                  ? ((consult?.join_attempts || 0) >= 3
                      ? 'Mark no-show — cancels payment hold, emails patient'
                      : 'Send patient to 5-minute cooldown queue')
                  : `Available in ${secondsUntilReturnable}s`
              }>
              {canReturnToQueue
                ? ((consult?.join_attempts || 0) >= 3 ? '✕ Mark no-show (no charge)' : '← Return to queue')
                : `Return to queue in ${secondsUntilReturnable}s`}
            </button>
          </div>
        )}

        {/* Call-phone fallback panel. After 15s of ringing with no patient
            join, we visually nudge the provider toward the phone fallback
            without hiding or auto-firing anything. Keeps provider agency
            for cases where they already know phone is the wrong choice. */}
        {(() => {
          const nudge = inCall && !patientHere && elapsed >= 15 && phoneCallState === 'idle'
          if (!inCall || patientHere) return null
          return (
          <div style={{
            position:'fixed', bottom:16, left:16,
            background: nudge ? 'rgba(217,119,6,.94)' : 'rgba(13,43,69,.9)',
            backdropFilter:'blur(4px)', borderRadius:12, padding:'10px 14px', minWidth:220, zIndex:90,
            boxShadow: nudge ? '0 0 0 2px rgba(251,191,36,.55), 0 4px 20px rgba(217,119,6,.35)' : '0 4px 20px rgba(0,0,0,.25)',
            transition: 'background .3s, box-shadow .3s',
          }}>
            <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'rgba(255,255,255,.75)', marginBottom:6 }}>
              {nudge ? `Patient hasn't joined — try phone?` : 'Connection issues? Call their phone'}
            </div>
            {phoneCallState === 'idle' && (
              <button onClick={initiatePhoneCall}
                style={{ width:'100%', padding:'7px 10px',
                  background: nudge ? 'white' : 'rgba(255,255,255,.12)',
                  color: nudge ? '#B45309' : 'white',
                  border:'1px solid rgba(255,255,255,.25)', borderRadius:8,
                  fontFamily:FF, fontWeight:700, fontSize:'.8125rem', cursor:'pointer' }}>
                📞 Call their phone
              </button>
            )}
            {['dialling','ringing','answered'].includes(phoneCallState) && (
              <div style={{ display:'flex', alignItems:'center', gap:6, fontSize:'.8125rem', color: phoneCallState==='answered' ? '#4ADE80' : '#FCD34D', fontWeight:600 }}>
                <div style={{ width:7, height:7, borderRadius:'50%', background:'currentColor', animation:'blink 1.2s infinite' }} />
                {phoneCallState==='dialling'?'Dialling…':phoneCallState==='ringing'?'Ringing…':'Call in progress'}
              </div>
            )}
            {phoneCallState === 'completed' && <div style={{ fontSize:'.8125rem', color:'#4ADE80', fontWeight:600 }}>✓ Call ended</div>}
            {['no_answer','busy','failed'].includes(phoneCallState) && (
              <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:8 }}>
                <span style={{ fontSize:'.8125rem', color:'#F87171', fontWeight:600 }}>
                  {phoneCallState==='no_answer'?'No answer':phoneCallState==='busy'?'Busy':'Failed'}
                </span>
                <button onClick={initiatePhoneCall}
                  style={{ padding:'4px 10px', background:'transparent', border:'1px solid #F87171', borderRadius:6, color:'#F87171', fontFamily:FF, fontWeight:600, fontSize:'.75rem', cursor:'pointer' }}>
                  Retry
                </button>
              </div>
            )}
          </div>
          )
        })()}

        {/* Notes slide-up panel */}
        {showNotes && (
          <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,.5)', display:'flex', flexDirection:'column', zIndex:110 }}>
            <div style={{ flex:1 }} onClick={() => setShowNotes(false)} />
            <div style={{ background:'white', borderRadius:'16px 16px 0 0', padding:'1.25rem', maxHeight:'60vh', display:'flex', flexDirection:'column' }}>
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'1rem' }}>
                <span style={{ fontWeight:700, color:NAVY }}>Call notes</span>
                <button onClick={() => setShowNotes(false)} style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:'#6B7280' }}>✕</button>
              </div>
              <textarea
                value={callNotes}
                onChange={e => setCallNotes(e.target.value)}
                placeholder="Jot notes here — AI will complete the full record after the call"
                rows={6}
                style={{ border:'1.5px solid #E2E8F0', borderRadius:10, padding:'12px', fontFamily:FF, fontSize:'1rem', resize:'none', outline:'none', flex:1 }}
              />
              {transcript && (
                <div style={{ marginTop:8, fontSize:'.75rem', color:'#059669', fontWeight:600 }}>✓ Transcript captured ({transcript.length} chars)</div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Inline pharmacy-change picker — fixed overlay so it layers above
          the FloatingCallWidget and the chart. Reuses /pharmacies.json (same
          Medsafe register as ClinicalActionModals + the patient triage picker). */}
      {showPharmacyPicker && (
        <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.55)', zIndex:120, display:'flex', alignItems:'flex-end', justifyContent:'center' }}
          onClick={e => { if (e.target === e.currentTarget) { setShowPharmacyPicker(false); setPharmacyQuery('') } }}>
          <div style={{ background:'white', borderRadius:'16px 16px 0 0', width:'100%', maxWidth:520, maxHeight:'75vh', display:'flex', flexDirection:'column' }}>
            <div style={{ padding:'1rem 1.25rem', borderBottom:'1px solid #E2E8F0', display:'flex', alignItems:'center', justifyContent:'space-between' }}>
              <div>
                <div style={{ fontWeight:800, color:NAVY, fontSize:'1rem' }}>Change pharmacy</div>
                <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:2 }}>Search NZ community pharmacies · Medsafe register</div>
              </div>
              <button onClick={() => { setShowPharmacyPicker(false); setPharmacyQuery('') }}
                style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:'#6B7280' }}>✕</button>
            </div>
            <div style={{ padding:'1rem 1.25rem', borderBottom:'1px solid #F3F4F6' }}>
              <input
                value={pharmacyQuery}
                onChange={e => setPharmacyQuery(e.target.value)}
                placeholder={patientPostcode ? 'Search — or leave empty for nearby' : 'Search by name, town, or region — min 2 chars'}
                autoFocus
                style={{ width:'100%', border:'1.5px solid #E2E8F0', borderRadius:10, padding:'10px 12px', fontFamily:FF, fontSize:'.9375rem', outline:'none', boxSizing:'border-box' }}
              />
              {medsafeList === null && (
                <div style={{ marginTop:8, fontSize:'.75rem', color:'#9CA3AF' }}>Loading pharmacy register…</div>
              )}
              {patientPostcode && medsafeList !== null && (
                <div style={{ marginTop:8, fontSize:'.75rem', color:'#059669' }}>
                  📍 Sorted by proximity to patient postcode <strong>{patientPostcode}</strong>
                </div>
              )}
            </div>
            <div style={{ flex:1, overflowY:'auto', padding:'.5rem 0' }}>
              {pharmacyQuery.trim().length >= 2 && filteredPharmacies.length === 0 && medsafeList !== null && (
                <div style={{ padding:'1rem 1.25rem', color:'#6B7280', fontSize:'.875rem', textAlign:'center' }}>
                  No matches. Try a shorter query or a nearby town.
                </div>
              )}
              {pharmacyQuery.trim().length < 2 && !patientPostcode && medsafeList !== null && (
                <div style={{ padding:'1rem 1.25rem', color:'#6B7280', fontSize:'.875rem', textAlign:'center' }}>
                  Start typing to search. Patient hasn't shared a postcode, so no nearby list is available yet.
                </div>
              )}
              {pharmacyQuery.trim().length < 2 && patientPostcode && filteredPharmacies.length > 0 && (
                <div style={{ padding:'.5rem 1.25rem .25rem', fontSize:'.6875rem', fontWeight:700, color:'#9CA3AF', textTransform:'uppercase', letterSpacing:'.04em' }}>
                  Nearby to patient
                </div>
              )}
              {filteredPharmacies.map(p => (
                <button key={p.id} onClick={() => pickPharmacyForConsult(p)}
                  style={{ display:'block', width:'100%', textAlign:'left', background:'none', border:'none', borderBottom:'1px solid #F3F4F6', padding:'.75rem 1.25rem', cursor:'pointer', fontFamily:FF }}>
                  <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>{p.premises_name}</div>
                  <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:2 }}>
                    {p.address}{p.town ? ` · ${p.town}` : ''}{p.region ? ` · ${p.region}` : ''}
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Bottom control bar removed — Notes / Subtitles now live in the
          chart-side action row; End call lives inside FloatingCallWidget. */}

</div>
  )

  // ── PRE-CALL VIEW ─────────────────────────────────────────────────────────────
  // In popupMode we never render the pre-call chart — the parent's chart is
  // already visible and the popup is only supposed to appear once the call
  // is actually in progress. Return null while inCall flips true (usually
  // <1s after mount because initiate-call sets status=in_progress).
  if (popupMode) return null

  return (
    <div style={{ height:'100dvh', background:'#F0F2F5', fontFamily:FF, display:'flex', flexDirection:'column', overflow:'hidden' }}>

      {/* Top bar */}
      <div style={{ background:NAVY, padding:'14px 16px', display:'flex', alignItems:'center', justifyContent:'space-between', flexShrink:0 }}>
        <button onClick={() => navigate('/provider')}
          style={{ background:'rgba(255,255,255,.1)', border:'none', color:'rgba(255,255,255,.7)', padding:'8px 14px', borderRadius:8, cursor:'pointer', fontFamily:FF, fontSize:'.875rem', minHeight:44 }}>
          ← Queue
        </button>
        <span onClick={() => navigate('/clinician/dashboard')} style={{ fontFamily:'Cormorant Garamond, serif', fontStyle:'italic', color:'#D4EEF0', fontSize:'1.25rem', cursor:'pointer', userSelect:'none', transition:'opacity .15s' }} onMouseEnter={e=>e.currentTarget.style.opacity='.8'} onMouseLeave={e=>e.currentTarget.style.opacity='1'} role="link" aria-label="Tere Health — go to dashboard">Tere</span>
        <div style={{ width:60 }} />
      </div>

      <div style={{ flex:1, padding:'1rem', overflowY:'auto' }}>

        {/* Triage summary — one card */}
        <div style={{ background:'white', borderRadius:14, padding:'1.25rem', marginBottom:12, border:'1px solid #E2E8F0', borderTop:`4px solid ${TEAL}` }}>
          {/* Patient name + badges */}
          <div style={{ display:'flex', alignItems:'flex-start', justifyContent:'space-between', marginBottom:12 }}>
            <div>
              <h1 style={{ fontSize:'1.375rem', fontWeight:800, color:NAVY, margin:0, lineHeight:1.2 }}>{patientName}</h1>
              <div style={{ fontSize:'.8125rem', color:'#6B7280', marginTop:4 }}>
                NHI: {consult.patient_nhi || '—'}
                {consult.patient_dob && ` · ${formatDob(consult.patient_dob)}`}
              </div>
            </div>
            <div style={{ display:'flex', flexDirection:'column', gap:4, alignItems:'flex-end' }}>
              {isAcc && (
                <span style={{ background:'#EFF6FF', color:'#1D4ED8', border:'1px solid #BFDBFE', borderRadius:99, padding:'3px 10px', fontSize:'.6875rem', fontWeight:700 }}>ACC</span>
              )}
              <span style={{ background:'#F3F4F6', color:'#6B7280', borderRadius:99, padding:'3px 10px', fontSize:'.6875rem', fontWeight:600 }}>
                {isPhone ? '📞 Consult' : '📹 Video'}
              </span>
            </div>
          </div>

          {/* Chief complaint */}
          <div style={{ background:'#F8FAFC', borderRadius:10, padding:'12px 14px', fontSize:'.9375rem', color:'#374151', lineHeight:1.6, marginBottom:12 }}>
            {consult.chief_complaint}
          </div>

          {/* Allergy warning */}
          {consult.patient_allergies && consult.patient_allergies.toLowerCase() !== 'none' && (
            <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', borderRadius:8, padding:'8px 12px', fontSize:'.8125rem', color:'#DC2626', fontWeight:600, marginBottom:12 }}>
              ⚠ Allergy: {consult.patient_allergies}
            </div>
          )}

          {/* Vitals */}
          <div style={{ marginBottom:12 }}>
            <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:6 }}>Vitals</div>
            <VitalsRow vitals={consult.vitals} />
          </div>

          {/* Medical history */}
          {consult.medical_history && (
            <div style={{ marginBottom:8 }}>
              <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:4 }}>Medical history</div>
              <div style={{ fontSize:'.9375rem', color:'#374151', lineHeight:1.6 }}>{consult.medical_history}</div>
            </div>
          )}

          {/* Social history */}
          {(consult.tobacco_use || consult.alcohol_use) && (
            <div style={{ marginBottom:8 }}>
              <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:4 }}>Social history</div>
              <div style={{ display:'flex', flexWrap:'wrap', gap:6 }}>
                {consult.tobacco_use === 'yes' && (
                  <span style={{ background:'#FEF2F2', color:'#DC2626', border:'1px solid #FECACA', borderRadius:99, padding:'3px 10px', fontSize:'.75rem', fontWeight:600 }}>
                    🚬 Smoker{consult.tobacco_amount ? ` · ${consult.tobacco_amount}` : ''}
                  </span>
                )}
                {consult.tobacco_use === 'no' && (
                  <span style={{ background:'#F0FDF4', color:'#059669', border:'1px solid #BBF7D0', borderRadius:99, padding:'3px 10px', fontSize:'.75rem', fontWeight:600 }}>Non-smoker</span>
                )}
                {consult.alcohol_use === 'yes' && (
                  <span style={{ background:'#FFFBEB', color:'#92400E', border:'1px solid #FDE68A', borderRadius:99, padding:'3px 10px', fontSize:'.75rem', fontWeight:600 }}>
                    🍺 Drinks{consult.alcohol_amount ? ` · ${consult.alcohol_amount}` : ''}
                  </span>
                )}
                {consult.alcohol_use === 'no' && (
                  <span style={{ background:'#F0FDF4', color:'#059669', border:'1px solid #BBF7D0', borderRadius:99, padding:'3px 10px', fontSize:'.75rem', fontWeight:600 }}>Non-drinker</span>
                )}
              </div>
            </div>
          )}

          {/* ACC injury details */}
          {isAcc && consult.acc_injury_details && (
            <div style={{ background:'#EFF6FF', borderRadius:8, padding:'10px 12px', marginBottom:8 }}>
              <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#1D4ED8', marginBottom:4 }}>ACC injury</div>
              <div style={{ fontSize:'.9375rem', color:'#1e3a5f', lineHeight:1.6 }}>{consult.acc_injury_details}</div>
              {consult.acc_injury_date && <div style={{ fontSize:'.8125rem', color:'#3B82F6', marginTop:4 }}>Date of injury: {new Date(consult.acc_injury_date).toLocaleDateString('en-NZ')}</div>}
            </div>
          )}

          {/* Patient info rows */}
          {[
            ['Location',    consult.patient_location],
            ['Employer',    consult.acc_employer],
            ['Pharmacy',    consult.pharmacy],
            ['Medications', consult.medications],
            ['GP',          consult.gp_name ? `${consult.gp_name}${consult.gp_clinic ? ` · ${consult.gp_clinic}` : ''}` : null],
          ].filter(([,v]) => v).map(([k,v]) => (
            <div key={k} style={{ display:'flex', justifyContent:'space-between', padding:'5px 0', borderTop:'1px solid #F3F4F6', fontSize:'.8125rem' }}>
              <span style={{ color:'#9CA3AF' }}>{k}</span>
              <span style={{ color:'#374151', fontWeight:500, textAlign:'right', maxWidth:'60%' }}>{v}</span>
            </div>
          ))}
        </div>

        {/* Spacer for bottom buttons */}
        <div style={{ height:148 }} />
      </div>

      {/* Fixed bottom action area. After 2 failed connect attempts, the 3rd
          and final attempt is a direct phone-to-phone call — provider dials
          the patient from their own phone via a tel: link, no LiveKit room
          is created. If the patient answers, provider completes the consult
          verbally and clicks "Patient answered → notes". If not, "No answer
          → mark no-show" fires the same endpoint the in-call widget uses. */}
      {(() => {
        const priorAttempts = consult?.join_attempts || 0
        const isFinalAttempt = priorAttempts >= 2
        const phoneRaw = consult?.patient_phone || ''
        const phonePretty = phoneRaw || 'no phone on record'
        const telHref = phoneRaw ? `tel:${phoneRaw.replace(/\s+/g, '')}` : null

        async function markPhoneDialled() {
          setFinalAttemptClicked(true)
          try {
            await updateConsultation(id, {
              join_attempts: priorAttempts + 1,
              join_attempt_history: [
                ...(Array.isArray(consult?.join_attempt_history) ? consult.join_attempt_history : []),
                { at: new Date().toISOString(), attempt: priorAttempts + 1, kind: 'phone_direct_dialled' },
              ],
            })
          } catch (e) { console.error('[final-attempt] log failed:', e.message) }
        }

        async function markPatientAnswered() {
          try {
            await updateConsultation(id, { status: 'in_progress', patient_joined_at: new Date().toISOString() })
          } catch {}
          navigate(`/provider/notes/${id}`)
        }

        async function markNoShowFromPhone() {
          if (endingCall) return
          setEndingCall(true)
          try {
            await apiFetch('/api/mark-no-show', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ consultationId: id }),
            })
          } catch (e) { console.error('[final-attempt] no-show failed:', e.message) }
          navigate('/provider')
        }

        return (
      <div style={{ position:'fixed', bottom:0, left:0, right:0, background:'white', borderTop:'1px solid #E2E8F0', padding:'12px 16px', paddingBottom:'calc(12px + env(safe-area-inset-bottom))' }}>
        {isFinalAttempt ? (
          <>
            <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', borderRadius:10, padding:'10px 14px', textAlign:'center', fontSize:'.875rem', color:'#991B1B', marginBottom:8 }}>
              ⚠ Final attempt — dial patient from your phone. Patient has missed {priorAttempts} connections.
              <div style={{ fontSize:'1rem', fontWeight:800, color:'#7F1D1D', marginTop:4, fontFamily:'monospace' }}>{phonePretty}</div>
            </div>
            {!finalAttemptClicked ? (
              <div style={{ display:'grid', gridTemplateColumns:'1fr 2fr', gap:8 }}>
                <button onClick={() => navigate('/provider')}
                  style={{ minHeight:48, borderRadius:10, border:'1.5px solid #E2E8F0', background:'white', color:'#374151', fontFamily:FF, fontWeight:600, fontSize:'.875rem', cursor:'pointer' }}>
                  ← Queue
                </button>
                {telHref ? (
                  <a href={telHref} onClick={markPhoneDialled}
                    style={{ minHeight:48, borderRadius:10, border:'none', background:'#DC2626', color:'white', fontFamily:FF, fontWeight:700, fontSize:'.9375rem', textDecoration:'none', display:'flex', alignItems:'center', justifyContent:'center', boxShadow:'0 4px 16px rgba(220,38,38,.3)' }}>
                    📞 Dial {phonePretty}
                  </a>
                ) : (
                  <button disabled
                    style={{ minHeight:48, borderRadius:10, border:'none', background:'#9CA3AF', color:'white', fontFamily:FF, fontWeight:700, fontSize:'.9375rem' }}>
                    No phone on record
                  </button>
                )}
              </div>
            ) : (
              <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:8 }}>
                <button onClick={markNoShowFromPhone} disabled={endingCall}
                  style={{ minHeight:48, borderRadius:10, border:'1.5px solid #DC2626', background:'white', color:'#DC2626', fontFamily:FF, fontWeight:700, fontSize:'.875rem', cursor:endingCall?'not-allowed':'pointer', opacity:endingCall?0.6:1 }}>
                  ✕ No answer — mark no-show
                </button>
                <button onClick={markPatientAnswered}
                  style={{ minHeight:48, borderRadius:10, border:'none', background:GREEN, color:'white', fontFamily:FF, fontWeight:700, fontSize:'.875rem', cursor:'pointer', boxShadow:'0 4px 16px rgba(5,150,105,.3)' }}>
                  ✓ Patient answered — notes
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <div style={{ background:'#FFFBEB', border:'1px solid #FDE68A', borderRadius:10, padding:'10px 14px', textAlign:'center', fontSize:'.875rem', color:'#92400E', marginBottom:8 }}>
              {priorAttempts > 0
                ? `⏳ Attempt ${priorAttempts + 1} of 3 — patient is being notified`
                : '⏳ Connecting — patient is being notified'}
            </div>
            <div style={{ display:'grid', gridTemplateColumns:'1fr 2fr', gap:8 }}>
              <button onClick={() => navigate('/provider')}
                style={{ minHeight:48, borderRadius:10, border:'1.5px solid #E2E8F0', background:'white', color:'#374151', fontFamily:FF, fontWeight:600, fontSize:'.875rem', cursor:'pointer' }}>
                ← Queue
              </button>
              <button onClick={initiateCall} disabled={calling}
                style={{ minHeight:48, borderRadius:10, border:'none', background:GREEN, color:'white', fontFamily:FF, fontWeight:700, fontSize:'.9375rem', cursor:calling?'not-allowed':'pointer', opacity:calling?0.6:1, boxShadow:'0 4px 16px rgba(5,150,105,.3)' }}>
                {calling ? 'Connecting…' : isPhone ? '📞 Start phone call' : '📹 Start video call'}
              </button>
            </div>
          </>
        )}
      </div>
        )
      })()}

</div>
  )
}
