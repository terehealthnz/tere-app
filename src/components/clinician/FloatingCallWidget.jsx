// FloatingCallWidget — draggable video + call controls that overlay the
// provider's chart view during a live consult (Doctegrity-style pattern).
//
// Renders inside a <LiveKitRoom> — uses LiveKit React hooks to grab the
// participant tracks rather than the opinionated pre-built VideoConference
// component (which takes over the screen).
//
// Position is persisted per-provider in sessionStorage. Minimize collapses
// to a small circular avatar in the corner. Controls: mute mic, toggle
// camera, end call.

import React, { useEffect, useRef, useState, useMemo } from 'react'
import {
  useTracks,
  useLocalParticipant,
  useRemoteParticipants,
  useRoomContext,
  RoomAudioRenderer,
  VideoTrack,
} from '@livekit/components-react'
import { Track } from 'livekit-client'
import { apiFetch } from '../../lib/api'

const STORAGE_KEY = 'tere_call_widget_pos'
const WIDGET_W = 320
const WIDGET_H = 260

function loadPos() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const p = JSON.parse(raw)
    if (typeof p.x !== 'number' || typeof p.y !== 'number') return null
    return p
  } catch { return null }
}

function defaultPos() {
  // Top-right corner, ~16px inset from viewport edge.
  const x = Math.max(16, window.innerWidth - WIDGET_W - 16)
  const y = 88   // clear the top nav bar
  return { x, y }
}

function clampToViewport(pos, w, h) {
  const maxX = window.innerWidth - w - 8
  const maxY = window.innerHeight - h - 8
  return {
    x: Math.max(8, Math.min(pos.x, maxX)),
    y: Math.max(8, Math.min(pos.y, maxY)),
  }
}

export default function FloatingCallWidget({
  primaryAction, secondaryAction, isAudioOnly, patientName,
  // Subtitle props — parent (ProviderConsult) decides whether subtitles
  // are supported for this patient's language and owns the on/off state.
  // Widget just renders the toggle button and calls back on click.
  subtitlesAvailable = false,
  subtitlesOn = false,
  onToggleSubtitles,
  // Manual language override picker (fullscreen only). If the patient's
  // actual language differs from what triage recorded, the provider can
  // pick the real source language mid-call.
  subtitleLanguages = [],         // [{ code, name, flag }, …] — supported source langs
  currentSubtitleLang = null,     // code currently used as source
  onChangeSubtitleLang,           // (code: string) => void
  // Capture-from-video: parent renders a 📸 button in fullscreen when
  // provided, widget grabs the current remote video frame as JPEG blob
  // and invokes onCapture(blob) — parent handles the upload.
  onCapture,
  // Optional: consultation id so iOS mic diagnostic audit events can be
  // tied back to a specific consult. Widget still works without it.
  consultationId,
}) {
  // Backwards-compatible default so a caller that forgets to pass
  // primaryAction still gets an End Call button that no-ops safely.
  const action = primaryAction || { label: '🔴 End call', color: '#DC2626', onClick: () => {}, disabled: true }
  const [pos, setPos] = useState(() => loadPos() || defaultPos())
  const [minimized, setMinimized] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const dragOffset = useRef({ x: 0, y: 0 })

  // Escape shrinks fullscreen back to widget without ending the call.
  useEffect(() => {
    if (!fullscreen) return
    const onKey = (e) => { if (e.key === 'Escape') setFullscreen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [fullscreen])

  const remoteParticipants = useRemoteParticipants()
  const { localParticipant, isMicrophoneEnabled, isCameraEnabled } = useLocalParticipant()

  // hasRemote is read by several useEffects below (iOS cold-start cycle,
  // mic-health watchdog, diagnostic audit). Declared here instead of the
  // original ~line 356 position so those effects can reference it without
  // hitting a temporal-dead-zone error at render. Bug reproduced 2026-12-26
  // as "Something went wrong" on /clinician/patient/:id when provider pressed
  // Call — minified TDZ for `v` surfaced through the top-level ErrorBoundary.
  const hasRemote = remoteParticipants.length > 0

  // Pull the patient's remote camera track if they have one.
  const cameraTracks = useTracks([Track.Source.Camera], { onlySubscribed: true })
  const remoteCameraTrack = cameraTracks.find(t => t.participant && !t.participant.isLocal)
  // Local self-view — the provider's own camera. Needed for split-screen
  // PiP so the provider can see themselves during the consult.
  const localCameraTrack = cameraTracks.find(t => t.participant && t.participant.isLocal)

  // iOS CallKit interruption recovery.
  //
  // When a native phone call comes in during a Tere consult on iPhone,
  // iOS CallKit hijacks the audio session for the duration of the call.
  // When the native call ends, iOS releases the session back to Safari,
  // BUT Safari's WebRTC does not auto-republish the mic track — LiveKit
  // still thinks the mic is enabled (isMicrophoneEnabled stays true, the
  // LocalAudioTrack still exists), yet the OS has silenced it. Net
  // effect: provider can still hear the patient (remote tracks aren't
  // affected) but the patient hears nothing. First caught 2026-11-02 on
  // Patrick's own iPhone during a phone consult.
  //
  // Fix: on visibility-return (phone-call-ended → Safari foreground),
  // cycle setMicrophoneEnabled(false) → setMicrophoneEnabled(true) to
  // force LiveKit to republish the local audio track. Guarded on iOS +
  // only cycles when the mic was intentionally on, so an in-call manual
  // mute isn't accidentally unmuted.
  useEffect(() => {
    if (!localParticipant) return
    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
                  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    if (!isIos) return

    let hidden = false
    const onHide = () => { if (document.visibilityState === 'hidden') hidden = true }
    const onShow = async () => {
      if (document.visibilityState !== 'visible' || !hidden) return
      hidden = false
      // Small delay so the OS audio session fully returns before we cycle.
      await new Promise(r => setTimeout(r, 300))
      if (!isMicrophoneEnabled) return  // provider deliberately muted
      try {
        await localParticipant.setMicrophoneEnabled(false)
        await new Promise(r => setTimeout(r, 100))
        await localParticipant.setMicrophoneEnabled(true)
        console.log('[call-widget] iOS mic cycled after interruption')
      } catch (e) {
        console.error('[call-widget] iOS mic recovery failed:', e?.message || e)
      }
    }
    document.addEventListener('visibilitychange', onHide)
    document.addEventListener('visibilitychange', onShow)
    // Safari sometimes fires pageshow but not visibilitychange after a bfcache
    // or hard interruption restore — belt-and-braces.
    window.addEventListener('pageshow', onShow)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      document.removeEventListener('visibilitychange', onShow)
      window.removeEventListener('pageshow', onShow)
    }
  }, [localParticipant, isMicrophoneEnabled])

  // ── iOS cold-start mic cycle + mic-health safety-net + diagnostic logging ─
  //
  // Patrick 2026-12-21 patient consult: on iPhone Safari he could hear the
  // patient but the patient couldn't hear him. Classic iOS WebRTC pattern —
  // getUserMedia returns a MediaStreamTrack that LiveKit publishes, but the
  // OS-level audio session was never actually unlocked, so isMicrophoneEnabled
  // reads true yet nothing streams. The existing visibility-return cycle
  // (above) catches this post-interruption; it doesn't catch cold start.
  //
  // Three stacked mitigations here:
  //   1. One-shot mic cycle on iOS once the room is Connected AND the first
  //      remote participant has joined (so we only cycle when it matters).
  //   2. Mic-health watchdog that samples the local audio MediaStreamTrack
  //      `.muted` flag at T+8s and surfaces a "mic not publishing — tap to
  //      retry" banner if it looks dead, regardless of what LiveKit's
  //      isMicrophoneEnabled state says.
  //   3. Diagnostic audit event on iOS when the room first connects, so the
  //      next real-world failure is debuggable.
  const room = useRoomContext()
  const [micHealthWarning, setMicHealthWarning] = useState(false)
  const coldStartCycledRef = useRef(false)
  const diagLoggedRef = useRef(false)

  // Shared iOS detection — matches the existing useEffect above.
  const isIos = useMemo(() => {
    if (typeof navigator === 'undefined') return false
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  }, [])

  // Retry handler surfaced in the safety-net banner. Also exported via the
  // widget's mic button so the provider can manually re-acquire if they
  // suspect audio isn't going through even without the banner.
  async function retryMicPublish() {
    if (!localParticipant) return
    try {
      await localParticipant.setMicrophoneEnabled(false)
      await new Promise(r => setTimeout(r, 120))
      await localParticipant.setMicrophoneEnabled(true)
      setMicHealthWarning(false)
      console.log('[call-widget] manual mic re-acquire complete')
    } catch (e) {
      console.error('[call-widget] manual mic re-acquire failed:', e?.message || e)
    }
  }

  // (1) Cold-start mic cycle — runs once per call, iOS only, triggered by the
  // first remote participant joining (so we don't cycle before the call is
  // actually meaningful).
  useEffect(() => {
    if (!isIos) return
    if (!localParticipant) return
    if (!hasRemote) return
    if (!isMicrophoneEnabled) return   // provider deliberately muted
    if (coldStartCycledRef.current) return
    coldStartCycledRef.current = true
    ;(async () => {
      // Give LiveKit's publish handshake time to settle before we cycle; a
      // too-early cycle can race the initial track publication and leave
      // isMicrophoneEnabled flapping.
      await new Promise(r => setTimeout(r, 400))
      try {
        await localParticipant.setMicrophoneEnabled(false)
        await new Promise(r => setTimeout(r, 120))
        await localParticipant.setMicrophoneEnabled(true)
        console.log('[call-widget] iOS cold-start mic cycled')
      } catch (e) {
        console.error('[call-widget] iOS cold-start mic cycle failed:', e?.message || e)
      }
    })()
  }, [isIos, localParticipant, hasRemote, isMicrophoneEnabled])

  // (2) Mic-health watchdog — 8s after the first remote joined, check whether
  // the local audio track exists and is unmuted at source. If not, surface
  // the safety-net banner.
  useEffect(() => {
    if (!localParticipant) return
    if (!hasRemote) return
    const timer = setTimeout(() => {
      try {
        const pubs = Array.from(localParticipant.audioTrackPublications?.values?.() || [])
        const micPub = pubs.find(p => p.source === Track.Source.Microphone)
        const mst = micPub?.track?.mediaStreamTrack
        // Three possible sick states:
        //   a) No publication at all despite mic being "enabled" in UI
        //   b) Publication exists but no underlying MediaStreamTrack
        //   c) MediaStreamTrack present but .muted = true (OS silenced source)
        const looksDead = !micPub || !mst || mst.muted === true
        if (isMicrophoneEnabled && looksDead) {
          setMicHealthWarning(true)
        }
      } catch { /* non-fatal — never crash the call */ }
    }, 8000)
    return () => clearTimeout(timer)
  }, [localParticipant, hasRemote, isMicrophoneEnabled])

  // Clear the warning once the provider toggles mic (signals they've seen it
  // and either retried or deliberately muted).
  useEffect(() => {
    setMicHealthWarning(false)
  }, [isMicrophoneEnabled])

  // (3) Diagnostic audit event. Fires once per call when the room is Connected,
  // iOS-only. Captures UA, publication state, remote participant count so a
  // future failure comes with ground-truth logs rather than hand-reported
  // symptoms.
  useEffect(() => {
    if (!isIos) return
    if (!room) return
    if (!localParticipant) return
    if (!hasRemote) return
    if (diagLoggedRef.current) return
    diagLoggedRef.current = true
    // Delay 2s so publish state has settled before we snapshot.
    const timer = setTimeout(() => {
      try {
        const audioPubs = Array.from(localParticipant.audioTrackPublications?.values?.() || [])
        const videoPubs = Array.from(localParticipant.videoTrackPublications?.values?.() || [])
        const micPub = audioPubs.find(p => p.source === Track.Source.Microphone)
        const camPub = videoPubs.find(p => p.source === Track.Source.Camera)
        const metadata = {
          ua:                          navigator.userAgent,
          platform:                    navigator.platform,
          max_touch_points:            navigator.maxTouchPoints,
          is_audio_only:               !!isAudioOnly,
          room_state:                  room.state,
          room_name:                   room.name,
          remote_participants:         remoteParticipants.length,
          mic_enabled_lk:              !!isMicrophoneEnabled,
          cam_enabled_lk:              !!isCameraEnabled,
          mic_pub_present:             !!micPub,
          mic_track_muted_at_source:   micPub?.track?.mediaStreamTrack?.muted ?? null,
          mic_track_ready_state:       micPub?.track?.mediaStreamTrack?.readyState ?? null,
          cam_pub_present:             !!camPub,
          cam_track_muted_at_source:   camPub?.track?.mediaStreamTrack?.muted ?? null,
        }
        apiFetch('/api/audit', {
          method: 'POST',
          body: JSON.stringify({
            event_type:      'call.ios_diagnostic',
            consultation_id: consultationId || null,
            metadata,
          }),
        }).catch(() => { /* non-fatal */ })
      } catch { /* non-fatal */ }
    }, 2000)
    return () => clearTimeout(timer)
  }, [isIos, room, localParticipant, hasRemote, isAudioOnly, consultationId, remoteParticipants.length, isMicrophoneEnabled, isCameraEnabled])

  // Save position when drag ends
  useEffect(() => {
    if (!dragging) {
      try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(pos)) } catch {}
    }
  }, [dragging, pos])

  // Keep widget on-screen if window resizes
  useEffect(() => {
    const onResize = () => setPos(p => clampToViewport(p, minimized ? 72 : WIDGET_W, minimized ? 72 : WIDGET_H))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [minimized])

  // Global mouse/touch move handlers while dragging
  useEffect(() => {
    if (!dragging) return
    const onMove = (e) => {
      const t = e.touches?.[0] || e
      const next = clampToViewport(
        { x: t.clientX - dragOffset.current.x, y: t.clientY - dragOffset.current.y },
        minimized ? 72 : WIDGET_W,
        minimized ? 72 : WIDGET_H,
      )
      setPos(next)
    }
    const onUp = () => setDragging(false)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('touchmove', onMove, { passive: false })
    window.addEventListener('touchend', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('touchmove', onMove)
      window.removeEventListener('touchend', onUp)
    }
  }, [dragging, minimized])

  function startDrag(e) {
    const t = e.touches?.[0] || e
    dragOffset.current = { x: t.clientX - pos.x, y: t.clientY - pos.y }
    setDragging(true)
    e.preventDefault?.()
  }

  const patientInitials = useMemo(() => {
    if (!patientName) return '?'
    const parts = patientName.trim().split(/\s+/)
    return (parts[0]?.[0] || '') + (parts[1]?.[0] || '')
  }, [patientName])

  // ── Fullscreen: viewport-covering video + controls ────────────────────────
  // Task #217. Provider clicks the ⛶ button in the widget header to expand.
  // Escape or the collapse button (⤡) shrinks back to the floating widget
  // without ending the call. LiveKit tracks stay subscribed the whole time
  // — the underlying <LiveKitRoom> in the parent is untouched, so scribe +
  // subtitles + patient presence keep running.
  if (fullscreen) {
    return (
      <>
        <RoomAudioRenderer />
        <div style={{
          position: 'fixed', inset: 0, zIndex: 300,
          background: '#000', display: 'flex', flexDirection: 'column',
          fontFamily: 'Plus Jakarta Sans, sans-serif',
        }}>
          {/* Header bar */}
          <div style={{
            padding: '14px 20px', background: 'rgba(0,0,0,.6)', backdropFilter: 'blur(8px)',
            color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            flexShrink: 0, borderBottom: '1px solid rgba(255,255,255,.1)',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{
                width: 10, height: 10, borderRadius: '50%',
                background: hasRemote ? '#10B981' : '#F59E0B',
                display: 'inline-block',
              }}/>
              <span style={{ fontWeight: 700, fontSize: '.9375rem' }}>
                {patientName || 'Call'} — {hasRemote ? 'connected' : 'waiting for patient'}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {subtitlesAvailable && subtitleLanguages.length > 0 && (
                <div title="Patient's spoken language for subtitles" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: '.75rem', color: 'rgba(255,255,255,.6)' }}>Subtitles from</span>
                  <select
                    value={currentSubtitleLang || ''}
                    onChange={(e) => { if (typeof onChangeSubtitleLang === 'function') onChangeSubtitleLang(e.target.value) }}
                    style={{
                      background: 'rgba(255,255,255,.1)', color: 'white', border: '1px solid rgba(255,255,255,.2)',
                      padding: '6px 10px', borderRadius: 6, fontFamily: 'inherit', fontSize: '.8125rem',
                      cursor: 'pointer',
                    }}
                  >
                    {subtitleLanguages.map(l => (
                      <option key={l.code} value={l.code} style={{ background: '#0D1117' }}>{l.flag} {l.name}</option>
                    ))}
                  </select>
                </div>
              )}
              <button
                onClick={() => { setFullscreen(false); setMinimized(true) }}
                title="Minimize to circle (Esc)"
                style={{
                  background: 'rgba(255,255,255,.15)', border: '1px solid rgba(255,255,255,.25)', color: 'white',
                  padding: '8px 14px', borderRadius: 8, cursor: 'pointer',
                  fontFamily: 'inherit', fontSize: '.875rem', fontWeight: 600,
                }}
              >— Minimize</button>
              <button
                onClick={() => setFullscreen(false)}
                title="Back to widget"
                style={{
                  background: 'rgba(255,255,255,.1)', border: '1px solid rgba(255,255,255,.15)', color: 'white',
                  padding: '8px 14px', borderRadius: 8, cursor: 'pointer',
                  fontFamily: 'inherit', fontSize: '.875rem', fontWeight: 600,
                }}
              >⤡ Widget</button>
            </div>
          </div>

          {/* Video body */}
          <div style={{ flex: 1, position: 'relative', overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            {micHealthWarning && <MicHealthBanner onRetry={retryMicPublish} onDismiss={() => setMicHealthWarning(false)} />}
            {remoteCameraTrack ? (
              <VideoTrack
                trackRef={remoteCameraTrack}
                style={{ width: '100%', height: '100%', objectFit: 'contain', background: '#000' }}
              />
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16, color: 'rgba(255,255,255,.7)' }}>
                <div style={{
                  width: 128, height: 128, borderRadius: '50%',
                  background: 'rgba(255,255,255,.08)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: '2.5rem', fontWeight: 700, color: 'white',
                }}>{patientInitials.toUpperCase()}</div>
                <div style={{ fontSize: '1rem' }}>{isAudioOnly ? '📞 Audio call' : hasRemote ? 'Camera off' : 'Waiting for patient…'}</div>
              </div>
            )}
            {/* Self-view PiP — provider sees their own camera in the corner
                so they can check framing/lighting during the consult. Only
                renders when the local camera is actually publishing. */}
            {localCameraTrack && isCameraEnabled && (
              <div style={{
                position: 'absolute', top: 16, right: 16,
                width: 200, height: 140, borderRadius: 10, overflow: 'hidden',
                background: '#000', border: '2px solid rgba(255,255,255,.25)',
                boxShadow: '0 8px 24px rgba(0,0,0,.5)',
              }}>
                <VideoTrack
                  trackRef={localCameraTrack}
                  style={{ width: '100%', height: '100%', objectFit: 'cover', transform: 'scaleX(-1)' }}
                />
              </div>
            )}
          </div>

          {/* Controls */}
          <div style={{
            padding: '18px 20px calc(18px + env(safe-area-inset-bottom))',
            background: 'rgba(0,0,0,.85)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 16,
            flexShrink: 0, borderTop: '1px solid rgba(255,255,255,.08)',
          }}>
            <button
              onClick={() => localParticipant?.setMicrophoneEnabled(!isMicrophoneEnabled)}
              title={isMicrophoneEnabled ? 'Mute mic' : 'Unmute mic'}
              style={{
                width: 56, height: 56, borderRadius: '50%',
                background: isMicrophoneEnabled ? 'rgba(255,255,255,.15)' : '#DC2626',
                border: 'none', color: 'white', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.375rem',
              }}
            >{isMicrophoneEnabled ? '🎙' : '🔇'}</button>

            <button
              onClick={() => localParticipant?.setCameraEnabled(!isCameraEnabled)}
              title={isCameraEnabled ? 'Turn camera off' : 'Turn camera on'}
              style={{
                width: 56, height: 56, borderRadius: '50%',
                background: isCameraEnabled ? 'rgba(255,255,255,.15)' : 'rgba(255,255,255,.05)',
                border: 'none', color: 'white', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.375rem',
              }}
            >{isCameraEnabled ? '📹' : '📷'}</button>

            {subtitlesAvailable && (
              <button
                onClick={() => { if (typeof onToggleSubtitles === 'function') onToggleSubtitles() }}
                title={subtitlesOn ? 'Turn subtitles off' : 'Turn subtitles on'}
                style={{
                  width: 56, height: 56, borderRadius: '50%',
                  background: subtitlesOn ? '#0B6E76' : 'rgba(255,255,255,.15)',
                  border: 'none', color: 'white', cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.375rem',
                }}
              >💬</button>
            )}

            {onCapture && remoteCameraTrack && (
              <button
                onClick={() => {
                  // Find the remote video element rendered by LiveKit's VideoTrack,
                  // grab the current frame into a canvas, hand the JPEG blob to
                  // the parent's onCapture callback for upload.
                  try {
                    const videos = Array.from(document.querySelectorAll('video')).filter(v => v.srcObject && !v.muted)
                    const src = videos[videos.length - 1]  // last-mounted = fullscreen video tile
                    if (!src) { alert('No live video to capture'); return }
                    const cv = document.createElement('canvas')
                    cv.width = src.videoWidth || 640
                    cv.height = src.videoHeight || 480
                    const ctx = cv.getContext('2d')
                    ctx.drawImage(src, 0, 0, cv.width, cv.height)
                    cv.toBlob((blob) => {
                      if (!blob) { alert('Capture failed — video frame not ready'); return }
                      onCapture(blob)
                    }, 'image/jpeg', 0.9)
                  } catch (e) {
                    alert('Capture failed: ' + e.message)
                  }
                }}
                title="Capture screenshot from video"
                style={{
                  width: 56, height: 56, borderRadius: '50%',
                  background: 'rgba(255,255,255,.15)',
                  border: 'none', color: 'white', cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.375rem',
                }}
              >📸</button>
            )}

            {secondaryAction && (
              <button
                onClick={() => {
                  setFullscreen(false)
                  if (secondaryAction.onClick) secondaryAction.onClick()
                }}
                disabled={secondaryAction.disabled || !secondaryAction.onClick}
                title={secondaryAction.label}
                style={{
                  minWidth: 160, height: 56, borderRadius: 28,
                  background: secondaryAction.color || '#DC2626',
                  color: 'white', border: 'none', padding: '0 20px',
                  cursor: (secondaryAction.disabled || !secondaryAction.onClick) ? 'not-allowed' : 'pointer',
                  fontFamily: 'inherit', fontWeight: 700, fontSize: '.875rem',
                  opacity: (secondaryAction.disabled || !secondaryAction.onClick) ? 0.6 : 1,
                }}
              >{secondaryAction.label}</button>
            )}
            <button
              onClick={() => {
                // Exit fullscreen synchronously BEFORE handing off to the
                // parent's end-call callback. Parent's handler is often async
                // (writing status → DB, waiting for LiveKit disconnect) and
                // during that window the fullscreen overlay was staying up
                // over the notes screen — provider had no way back. Set the
                // local UI state first so the overlay drops immediately.
                setFullscreen(false)
                if (action.onClick) action.onClick()
              }}
              disabled={action.disabled || !action.onClick}
              title={action.disabled && !action.onClick ? 'Give the patient a chance to join' : undefined}
              style={{
                minWidth: 180, height: 56, borderRadius: 28,
                background: action.color || '#DC2626',
                color: 'white', border: 'none', padding: '0 24px',
                cursor: (action.disabled || !action.onClick) ? 'not-allowed' : 'pointer',
                fontFamily: 'inherit', fontWeight: 700, fontSize: '.9375rem',
                opacity: (action.disabled || !action.onClick) ? 0.6 : 1,
              }}
            >{action.label}</button>
          </div>
        </div>
      </>
    )
  }

  // ── Minimized: circular avatar only ────────────────────────────────────────
  if (minimized) {
    return (
      <>
        <RoomAudioRenderer />
        <div
          onMouseDown={startDrag}
          onTouchStart={startDrag}
          onClick={() => { if (!dragging) setMinimized(false) }}
          style={{
            position: 'fixed', left: pos.x, top: pos.y, zIndex: 100,
            width: 64, height: 64, borderRadius: '50%',
            background: hasRemote ? '#0B6E76' : '#6B7280',
            color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontWeight: 800, fontSize: '1.125rem', fontFamily: 'Plus Jakarta Sans, sans-serif',
            boxShadow: '0 8px 24px rgba(0,0,0,.35)',
            cursor: dragging ? 'grabbing' : 'grab', userSelect: 'none',
            border: '3px solid white',
          }}
          title="Tap to expand call"
        >
          {patientInitials.toUpperCase()}
          {hasRemote && (
            <span style={{
              position: 'absolute', bottom: 2, right: 2,
              width: 14, height: 14, borderRadius: '50%',
              background: '#10B981', border: '2px solid white',
            }}/>
          )}
        </div>
      </>
    )
  }

  // ── Expanded widget ─────────────────────────────────────────────────────────
  return (
    <>
      <RoomAudioRenderer />
      <div
        style={{
          position: 'fixed', left: pos.x, top: pos.y, zIndex: 100,
          width: WIDGET_W, height: WIDGET_H,
          background: '#0D1117', borderRadius: 12, overflow: 'hidden',
          boxShadow: '0 12px 32px rgba(0,0,0,.35)',
          display: 'flex', flexDirection: 'column',
          fontFamily: 'Plus Jakarta Sans, sans-serif',
          border: '1px solid rgba(255,255,255,.15)',
        }}
      >
        {/* Drag handle / header */}
        <div
          onMouseDown={startDrag}
          onTouchStart={startDrag}
          style={{
            padding: '8px 12px',
            background: 'rgba(0,0,0,.7)',
            color: 'white',
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            cursor: dragging ? 'grabbing' : 'grab',
            userSelect: 'none', flexShrink: 0,
          }}
        >
          <div style={{ fontSize: '.75rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{
              width: 8, height: 8, borderRadius: '50%',
              background: hasRemote ? '#10B981' : '#F59E0B',
              display: 'inline-block',
            }}/>
            {hasRemote ? 'Patient connected' : 'Waiting for patient…'}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            <button
              onClick={() => setFullscreen(true)}
              onMouseDown={e => e.stopPropagation()}
              onTouchStart={e => e.stopPropagation()}
              style={{
                background: 'none', border: 'none', color: 'rgba(255,255,255,.7)',
                cursor: 'pointer', padding: '2px 8px', fontSize: '.875rem', lineHeight: 1,
              }}
              title="Expand to fullscreen"
            >⛶</button>
            <button
              onClick={() => setMinimized(true)}
              onMouseDown={e => e.stopPropagation()}
              onTouchStart={e => e.stopPropagation()}
              style={{
                background: 'none', border: 'none', color: 'rgba(255,255,255,.7)',
                cursor: 'pointer', padding: '2px 8px', fontSize: '1rem', lineHeight: 1,
              }}
              title="Minimize"
            >–</button>
          </div>
        </div>

        {/* Video body */}
        <div style={{ flex: 1, position: 'relative', background: '#000', overflow: 'hidden' }}>
          {micHealthWarning && <MicHealthBanner onRetry={retryMicPublish} onDismiss={() => setMicHealthWarning(false)} compact />}
          {remoteCameraTrack ? (
            <VideoTrack
              trackRef={remoteCameraTrack}
              style={{ width: '100%', height: '100%', objectFit: 'cover' }}
            />
          ) : (
            // Audio-only or patient camera off: show a large avatar
            <div style={{
              width: '100%', height: '100%',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              color: 'rgba(255,255,255,.5)', fontSize: '.875rem',
              flexDirection: 'column', gap: 8,
            }}>
              <div style={{
                width: 64, height: 64, borderRadius: '50%',
                background: 'rgba(255,255,255,.1)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: '1.5rem', fontWeight: 700, color: 'white',
              }}>{patientInitials.toUpperCase()}</div>
              <div>{isAudioOnly ? '📞 Audio call' : hasRemote ? 'Camera off' : 'Waiting…'}</div>
            </div>
          )}
          {/* Self-view PiP — small provider camera tile in the corner. */}
          {localCameraTrack && isCameraEnabled && (
            <div style={{
              position: 'absolute', top: 8, right: 8,
              width: 80, height: 60, borderRadius: 6, overflow: 'hidden',
              background: '#000', border: '1.5px solid rgba(255,255,255,.3)',
              boxShadow: '0 4px 12px rgba(0,0,0,.4)',
            }}>
              <VideoTrack
                trackRef={localCameraTrack}
                style={{ width: '100%', height: '100%', objectFit: 'cover', transform: 'scaleX(-1)' }}
              />
            </div>
          )}
        </div>

        {/* Controls */}
        <div style={{
          padding: '10px 12px', background: 'rgba(0,0,0,.85)',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
          flexShrink: 0,
        }}>
          {/* Mic toggle */}
          <button
            onClick={() => localParticipant?.setMicrophoneEnabled(!isMicrophoneEnabled)}
            title={isMicrophoneEnabled ? 'Mute mic' : 'Unmute mic'}
            style={{
              width: 40, height: 40, borderRadius: '50%',
              background: isMicrophoneEnabled ? 'rgba(255,255,255,.15)' : '#DC2626',
              border: 'none', color: 'white', cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1rem',
            }}
          >{isMicrophoneEnabled ? '🎙' : '🔇'}</button>

          {/* Camera toggle */}
          <button
            onClick={() => localParticipant?.setCameraEnabled(!isCameraEnabled)}
            title={isCameraEnabled ? 'Turn camera off' : 'Turn camera on'}
            style={{
              width: 40, height: 40, borderRadius: '50%',
              background: isCameraEnabled ? 'rgba(255,255,255,.15)' : 'rgba(255,255,255,.05)',
              border: 'none', color: 'white', cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1rem',
            }}
          >{isCameraEnabled ? '📹' : '📷'}</button>

          {/* Subtitles toggle — only rendered when parent has told us the
              patient's language supports live translation (excellent/very_good
              subtitle tier + non-English). */}
          {subtitlesAvailable && (
            <button
              onClick={() => { if (typeof onToggleSubtitles === 'function') onToggleSubtitles() }}
              title={subtitlesOn ? 'Turn subtitles off' : 'Turn subtitles on'}
              style={{
                width: 40, height: 40, borderRadius: '50%',
                background: subtitlesOn ? '#0B6E76' : 'rgba(255,255,255,.15)',
                border: 'none', color: 'white', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1rem',
              }}
            >💬</button>
          )}

          {/* Primary action — label + colour + handler come from the parent
              and depend on whether the patient has joined + how long we've
              been waiting + how many attempts already made. See
              ProviderConsult.jsx for the state machine.
              secondaryAction (optional) surfaces "Failed Call" when patient
              is in the room so provider can bail out without pushing patient
              to post-consult (patient goes back to /waiting instead). */}
          {secondaryAction && (
            <button
              onClick={secondaryAction.onClick || undefined}
              disabled={secondaryAction.disabled || !secondaryAction.onClick}
              title={secondaryAction.label}
              style={{
                height: 40, borderRadius: 20, padding: '0 12px',
                background: secondaryAction.color || '#DC2626',
                color: 'white', border: 'none',
                cursor: (secondaryAction.disabled || !secondaryAction.onClick) ? 'not-allowed' : 'pointer',
                fontFamily: 'Plus Jakarta Sans, sans-serif',
                fontWeight: 700, fontSize: '.75rem', whiteSpace: 'nowrap',
                opacity: (secondaryAction.disabled || !secondaryAction.onClick) ? 0.6 : 1,
              }}
            >{secondaryAction.label}</button>
          )}
          <button
            onClick={action.onClick || undefined}
            disabled={action.disabled || !action.onClick}
            title={action.disabled && !action.onClick ? 'Give the patient a chance to join' : undefined}
            style={{
              flex: 1, height: 40, borderRadius: 20,
              background: action.color || '#DC2626',
              color: 'white', border: 'none',
              cursor: (action.disabled || !action.onClick) ? 'not-allowed' : 'pointer',
              fontFamily: 'Plus Jakarta Sans, sans-serif',
              fontWeight: 700, fontSize: '.8125rem',
              opacity: (action.disabled || !action.onClick) ? 0.6 : 1,
            }}
          >{action.label}</button>
        </div>
      </div>
    </>
  )
}

// Soft overlay shown when the mic-health watchdog (see main widget) flags
// the local audio publication as dead. Clinician gets a one-tap Retry
// instead of assuming the call is working and finishing a consult the
// patient never heard.
function MicHealthBanner({ onRetry, onDismiss, compact }) {
  const base = {
    position: 'absolute', zIndex: 10, left: 0, right: 0, top: 0,
    background: 'rgba(220, 38, 38, 0.95)', color: 'white',
    padding: compact ? '8px 10px' : '10px 14px',
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
    fontFamily: 'Plus Jakarta Sans, sans-serif',
    fontSize: compact ? '.75rem' : '.8125rem', fontWeight: 600,
    boxShadow: '0 4px 12px rgba(0,0,0,.3)',
  }
  const btn = {
    background: 'white', color: '#991B1B', border: 'none',
    padding: '4px 10px', borderRadius: 6, cursor: 'pointer',
    fontFamily: 'inherit', fontSize: compact ? '.6875rem' : '.75rem', fontWeight: 700,
  }
  const dismissBtn = {
    background: 'transparent', color: 'rgba(255,255,255,.75)', border: 'none',
    padding: '0 4px', cursor: 'pointer', fontSize: '1rem', lineHeight: 1,
  }
  return (
    <div style={base}>
      <div style={{ flex: 1 }}>
        {compact ? 'Mic may not be publishing — tap Retry' : 'Your mic may not be reaching the patient. Tap Retry to re-acquire.'}
      </div>
      <button type="button" onClick={onRetry} style={btn}>Retry</button>
      <button type="button" onClick={onDismiss} style={dismissBtn} title="Dismiss">✕</button>
    </div>
  )
}
