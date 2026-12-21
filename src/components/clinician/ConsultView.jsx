import React, { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { getConsultation, updateConsultation } from '../../lib/supabase'
import { useConsultHeartbeat } from '../../lib/useConsultHeartbeat'
// Live transcription via Deepgram WebSocket — no SDK required
import { LiveKitRoom, VideoConference, useRoomContext } from '@livekit/components-react'
import '@livekit/components-styles'
import ChatPanel from '../ChatPanel'
import ClinicalTools from './ClinicalTools'
import ConvertToAccModal from './ConvertToAccModal'
import VirtualBgControls from './VirtualBgControls'
import { CONSULT_TYPE_LABELS } from '../../lib/consultationType'
import { getLangMeta } from '../../lib/i18n'
import MaoriFlagIcon from '../MaoriFlagIcon'
import { apiFetch } from '../../lib/api'
import { getRrDisplay } from '../../lib/rrDisplay'
import { isNZ } from '../../lib/region'
import { Modal, PrescribeModal, XrayModal, ACCModal } from './ClinicalActionModals'

// ── Sub-components ────────────────────────────────────────────────────────────

// Mounted inside LiveKitRoom so it can useRoomContext(). Writes the connected
// room to the parent's ref so startScribe() can pull remote audio tracks and
// mix them into the transcription stream (fixing the "scribe only hears provider" bug).
function LKRoomRefCapture({ roomRef }) {
  const room = useRoomContext()
  useEffect(() => {
    roomRef.current = room || null
    return () => { roomRef.current = null }
  }, [room, roomRef])
  return null
}

function VitalsPanel({ vitals }) {
  if (!vitals || vitals.skipped) return (
    <div style={{background:'var(--bg)',borderRadius:'var(--radius-sm)',padding:'1rem',fontSize:'.875rem',color:'var(--muted)'}}>
      No vital signs captured for this patient.
    </div>
  )
  const v = vitals
  const hrCls = v.hr ? (v.hr < 60 || v.hr > 100 ? 'warning' : 'normal') : ''
  const rrCls = v.rr ? (v.rr < 12 || v.rr > 20 ? 'warning' : 'normal') : ''
  return (
    <div>
      <div className="vitals-grid">
        {v.hr && <div className={`vital-card ${hrCls}`}>
          <div className="vital-label">Heart Rate</div>
          <div className={`vital-value ${hrCls}`}>{v.hr}</div>
          <div className="vital-unit">bpm</div>
        </div>}
        {v.rr && <div className={`vital-card ${rrCls}`}>
          <div className="vital-label">Resp. Rate</div>
          <div className={`vital-value ${rrCls}`}>{v.rr}</div>
          <div className="vital-unit">br/min</div>
        </div>}
        {v.spo2 && <div className="vital-card normal">
          <div className="vital-label">SpO₂</div>
          <div className="vital-value normal">{v.spo2}</div>
          <div className="vital-unit">%</div>
        </div>}
        {v.bp && <div className="vital-card">
          <div className="vital-label">BP</div>
          <div className="vital-value">{v.bp}</div>
          <div className="vital-unit">mmHg</div>
        </div>}
      </div>

      {/* AF screening — provider only, never shown to patient */}
      {v.afDetection?.possible && (
        <div style={{background:'#FEF3C7',border:'1px solid #F59E0B',borderRadius:8,padding:'10px 14px',marginTop:8}}>
          <div style={{fontWeight:700,color:'#92400E',fontSize:'.875rem'}}>
            ⚠️ HRV pattern warrants attention
          </div>
          <div style={{fontSize:'.8125rem',color:'#92400E',marginTop:4}}>
            RMSSD: {v.afDetection.rmssd}ms | RR variability: {v.afDetection.cvRR}%
            {v.afDetection.likelihood && ` | Likelihood: ${v.afDetection.likelihood}`}
          </div>
          <div style={{fontSize:'.75rem',color:'#B45309',marginTop:4,lineHeight:1.5}}>
            Elevated RR variability detected. Clinical correlation required — not diagnostic for AF. Consider ECG if clinically indicated.
          </div>
        </div>
      )}

      {/* HRV assessment — provider only */}
      {v.hrv && (
        <div style={{marginTop:8,padding:'10px 14px',background:'#F9FAFB',borderRadius:8,fontSize:'.8125rem'}}>
          <div style={{fontWeight:700,color:'#0D2B45',marginBottom:4}}>HRV Assessment</div>
          <div style={{color:'#374151'}}>SDNN: {v.hrv.sdnn}ms | RMSSD: {v.hrv.rmssd}ms</div>
          <div style={{color:'#6B7280',marginTop:2}}>{v.hrv.interpretation}</div>
          {v.hrv.clinical_note && (
            <div style={{color:'#B45309',marginTop:4,fontStyle:'italic'}}>Note: {v.hrv.clinical_note}</div>
          )}
        </div>
      )}

      {/* Physiological stress — provider only */}
      {v.stress && (
        <div style={{marginTop:8,padding:'10px 14px',background:v.stress.score>=70?'#FEF3C7':'#F9FAFB',borderRadius:8,border:v.stress.score>=70?'1px solid #F59E0B':'none'}}>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:4}}>
            <span style={{fontWeight:700,fontSize:'.875rem',color:'#0D2B45'}}>Physiological stress</span>
            <span style={{fontSize:'.875rem',fontWeight:700,color:v.stress.score>=70?'#92400E':v.stress.score>=40?'#D97706':'#059669'}}>
              {v.stress.level?.toUpperCase()} ({v.stress.score}/100)
            </span>
          </div>
          <div style={{fontSize:'.8125rem',color:'#6B7280'}}>{v.stress.clinicalContext}</div>
        </div>
      )}

      <p style={{fontSize:'.75rem',color:'var(--muted)',marginTop:'.5rem',fontStyle:'italic'}}>
        {v.source === 'manual' ? 'Manually entered' : 'Tere rPPG — indicative screening only'}
      </p>
    </div>
  )
}


// ── Main ConsultView ──────────────────────────────────────────────────────────

// Diagnostic beacon (no-op). Was used during the scribe debugging pass — kept
// as a shim so callers don't need to be removed, but no longer writes to the
// consultations table (that produced a race with real transcripts, see task 44).
async function beacon(_id, _tag) { /* intentionally empty */ }

export default function ConsultView() {
  const { id } = useParams()
  const navigate = useNavigate()
  useEffect(() => { if (id) beacon(id, 'ConsultView MOUNTED') }, [id])
  // Prevent the abandoned-consult cron sweep (30-min threshold) from
  // releasing an active consult while this surface is mounted.
  useConsultHeartbeat(id, true)
  const [consult, setConsult] = useState(null)
  const [tab, setTab] = useState('vitals')
  const [notes, setNotes] = useState({ S:'', O:'', A:'', P:'' })
  const [aiNotes, setAiNotes] = useState(null)
  const [scribeState, setScribeState] = useState('idle') // idle|recording|transcribing|done
  const [transcript, setTranscript] = useState('')
  const [actions, setActions] = useState([])
  const [modals, setModals] = useState({ rx:false, xr:false, acc:false })
  // NHI deceased/mismatch/stale check — mirrors ClinicianPatient. Populated by
  // POST /api/nhi-refresh on mount when consult.patient_nhi is set. Gates the
  // Rx + XR buttons on deceased per Noel's IN-3589 compliance feedback.
  const [nhiCheck, setNhiCheck] = useState(null)
  const [vitalsConfirmed, setVitalsConfirmed] = useState(false)
  const [lkToken, setLkToken] = useState(null)
  const [lkUrl, setLkUrl] = useState(null)
  const [supervisorLinkCopied, setSupervisorLinkCopied] = useState(false)
  const [showClinicalTools, setShowClinicalTools] = useState(false)
  const [patientFlags, setPatientFlags] = useState([])
  const [showAccConvert, setShowAccConvert] = useState(false)
  const [showIncidentModal, setShowIncidentModal] = useState(false)
  const [incidentForm, setIncidentForm] = useState({ incident_type:'Clinical', severity:'low', description:'', immediate_actions:'', contributing_factors:'' })
  const [submittingIncident, setSubmittingIncident] = useState(false)
  const [incidentDone, setIncidentDone] = useState(false)
  const [liveTranscript, setLiveTranscript] = useState('')
  const [showTranscript, setShowTranscript] = useState(false)
  const [phoneCallState, setPhoneCallState] = useState('idle') // idle|dialling|ringing|answered|completed|no_answer|busy|failed|canceled
  const wsRef              = useRef(null)
  const mediaRecorderRef   = useRef(null)
  const streamRef          = useRef(null)
  const transcriptPanelRef = useRef(null)
  // LiveKit room ref — captured via onConnected — used by startScribe() to mix
  // remote patient audio into the transcription stream (otherwise the scribe
  // only hears the provider's local mic and misses everything the patient says).
  const lkRoomRef          = useRef(null)
  const audioCtxRef        = useRef(null)

  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) { navigate('/clinician'); return }
    async function load() {
      try {
        const data = await getConsultation(id)
        setConsult(data)

        if (!data.daily_room_url) {
          try {
            const res = await apiFetch('/api/create-room', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ consultationId: id })
            })
            if (res.ok) {
              const { roomName } = await res.json()
              await updateConsultation(id, { daily_room_url: roomName })
              setConsult(d => ({...d, daily_room_url: roomName}))
            }
          } catch (e) { console.error('Room creation error:', e) }
        }

        // Get clinician token (always — covers page refreshes too)
        try {
          const tr = await apiFetch('/api/join-room', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ consultationId: id, identity: `clinician-${id.slice(0,8)}` })
          })
          if (tr.ok) {
            const { token, serverUrl } = await tr.json()
            if (token) { setLkToken(token); setLkUrl(serverUrl) }
          }
        } catch (e) { console.error('Token fetch error:', e) }

        if (data?.vitals) {
          {
            const rrDisp = getRrDisplay(data.vitals)
            setNotes(n => ({...n, O: `Vitals (Tere rPPG): HR ${data.vitals.hr||'—'} bpm, RR ${rrDisp.show ? rrDisp.value : '—'} br/min${data.vitals.spo2?`, SpO₂ ${data.vitals.spo2}%`:''}${data.vitals.bp?`, BP ${data.vitals.bp}`:''}. `}))
          }
        }
        // Load patient flags if NHI available
        if (data?.patient_nhi) {
          apiFetch(`/api/patient-flags?patient_nhi=${data.patient_nhi}`)
            .then(r => r.json()).then(d => setPatientFlags(d.flags || [])).catch(() => {})
          // Refresh HNZ NHI snapshot — gates Rx/XR on deceased + surfaces drift.
          apiFetch(`/api/nhi-refresh?consultationId=${encodeURIComponent(id)}`, { method: 'POST' })
            .then(r => r.ok ? r.json() : null)
            .then(j => { if (j && j.ok) setNhiCheck(j) })
            .catch(() => {})
        }
      } catch {
        // Demo mode
        setConsult({
          id, patient_first_name:'James', patient_last_name:'Taitoko',
          patient_nhi:'ZKJ7823', patient_dob:'1986-03-14',
          chief_complaint:'Right ankle injury — fell from ladder on boat',
          acc_eligible:'yes', acc_employer:'Sanford Aquaculture',
          patient_location:'Pelorus Sound', patient_allergies:'Penicillin',
          vitals:{ hr:88, rr:16, confidence:'indicative', source:'rppg' },
          daily_room_url: null, status:'in_progress',
        })
        setNotes(n => ({...n, O:'Vitals (Tere rPPG): HR 88 bpm, RR 16 br/min. '}))
      }
    }
    load()
  }, [id, navigate])

  // Poll for vitals and status changes until patient is admitted
  useEffect(() => {
    const interval = setInterval(async () => {
      try {
        const data = await getConsultation(id)
        setConsult(prev => {
          if (!prev) return data
          // Only re-render if status or vitals changed
          if (data.status !== prev.status || JSON.stringify(data.vitals) !== JSON.stringify(prev.vitals)) {
            return data
          }
          return prev
        })
        // Populate O notes once when vitals first arrive
        if (data?.vitals && !data.vitals.skipped) {
          {
            const rrDisp = getRrDisplay(data.vitals)
            setNotes(n => n.O ? n : ({...n, O: `Vitals (Tere rPPG): HR ${data.vitals.hr||'—'} bpm, RR ${rrDisp.show ? rrDisp.value : '—'} br/min${data.vitals.spo2?`, SpO₂ ${data.vitals.spo2}%`:''}${data.vitals.bp?`, BP ${data.vitals.bp}`:''}. `}))
          }
        }
      } catch {}
    }, 4000)
    return () => clearInterval(interval)
  }, [id])

  // Persist transcript to the consultation record continuously (debounced),
  // so a partial transcript survives even if the provider closes the browser
  // without going through the "Finish consult → notes" flow. Also gives us
  // DB signal for whether scribe was capturing anything at all when debugging.
  useEffect(() => {
    if (!liveTranscript || !id) return
    const t = setTimeout(() => {
      updateConsultation(id, { transcript: liveTranscript }).catch(e => {
        console.warn('[scribe] transcript persist failed:', e?.message)
      })
    }, 3000)
    return () => clearTimeout(t)
  }, [liveTranscript, id])

  // Auto-scroll live transcript panel
  useEffect(() => {
    if (transcriptPanelRef.current) {
      transcriptPanelRef.current.scrollTop = transcriptPanelRef.current.scrollHeight
    }
  }, [liveTranscript])

  // Cleanup live transcription on unmount
  useEffect(() => {
    return () => {
      mediaRecorderRef.current?.stop()
      streamRef.current?.getTracks().forEach(t => t.stop())
      audioCtxRef.current?.close().catch(() => {})
      wsRef.current?.close()
    }
  }, [])

  const NZ_DRUG_KEYTERMS = [
    'paracetamol','ibuprofen','amoxicillin','flucloxacillin','metformin','atorvastatin',
    'omeprazole','salbutamol','prednisone','cephalexin','trimethoprim','nitrofurantoin',
    'azithromycin','doxycycline','diclofenac','naproxen','levothyroxine','amlodipine',
    'lisinopril','warfarin','aspirin','dabigatran','sertraline','fluoxetine',
  ]

  async function startScribe() {
    // Live transcription on this legacy route is disabled. The active scribe runs on
    // /provider/consult/:id (ProviderConsult.jsx) and uses the server-side /api/transcribe
    // endpoint so the Deepgram key never touches the browser. This stub keeps the button
    // wired but does not expose an API key in the client bundle.
    beacon(id, 'startScribe DISABLED on /clinician/consult — use /provider/consult route instead')
    alert('Live transcription is not available on this route. Please use the provider consult route.')
    setScribeState('idle')
  }

  function stopScribe() {
    mediaRecorderRef.current?.stop()
    streamRef.current?.getTracks().forEach(t => t.stop())
    audioCtxRef.current?.close().catch(() => {})
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'CloseStream' }))
      wsRef.current.close()
    }
    wsRef.current = null
    mediaRecorderRef.current = null
    streamRef.current = null
    audioCtxRef.current = null
    setScribeState('done')
    setTab('notes')
  }

  async function initiatePhoneCall() {
    setPhoneCallState('dialling')
    try {
      const res = await apiFetch('/api/make-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId: id }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        alert(err.error || 'Failed to initiate call')
        setPhoneCallState('idle')
      }
    } catch {
      setPhoneCallState('idle')
    }
  }

  // Poll twilio_call_status from the consultation record
  useEffect(() => {
    if (consult?.consultation_type !== 'phone') return
    if (!['dialling', 'ringing', 'answered'].includes(phoneCallState)) return
    const interval = setInterval(async () => {
      try {
        const data = await getConsultation(id)
        const s = data?.twilio_call_status
        if (s && s !== phoneCallState) setPhoneCallState(s)
      } catch {}
    }, 3000)
    return () => clearInterval(interval)
  }, [id, phoneCallState, consult?.consultation_type])

  // Auto-start scribe when phone call is answered
  useEffect(() => {
    if (consult?.consultation_type !== 'phone') return
    if (phoneCallState === 'answered' && scribeState === 'idle') startScribe()
  }, [phoneCallState])

  // Auto-start scribe when video call goes in_progress
  useEffect(() => {
    if (id && consult?.status) beacon(id, `useEffect fired: type=${consult?.consultation_type}, status=${consult?.status}, scribeState=${scribeState}`)
    if (consult?.consultation_type !== 'video') return
    if (consult?.status === 'in_progress' && scribeState === 'idle') startScribe()
  }, [consult?.status])

  function addAction(action) {
    setActions(a => [...a, action])
  }

  async function submitIncident() {
    setSubmittingIncident(true)
    try {
      await apiFetch('/api/incidents', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...incidentForm,
          consultation_id: id,
          provider_id: sessionStorage.getItem('providerId'),
          provider_name: sessionStorage.getItem('providerDisplayName'),
          patient_nhi: consult?.patient_nhi,
        }),
      })
      setIncidentDone(true)
    } catch {}
    setSubmittingIncident(false)
  }

  async function endConsult() {
    if (scribeState === 'recording') stopScribe()
    const durationSec = consult.started_at
      ? Math.round((Date.now() - new Date(consult.started_at)) / 1000) : null
    try {
      const patch = { notes_draft: { actions }, consultation_duration_seconds: durationSec }
      if (liveTranscript) patch.transcript = liveTranscript
      await updateConsultation(id, patch)
    } catch {}
    navigate(`/clinician/notes/${id}`, { state: { actions, transcript: liveTranscript || '' } })
  }

  if (!consult) return <div style={{display:'flex',alignItems:'center',justifyContent:'center',height:'100dvh'}}><div className="spinner" /></div>

  return (
    <div style={{display:'grid',gridTemplateColumns:'360px 1fr',height:'100dvh',overflow:'hidden',fontFamily:'Plus Jakarta Sans, sans-serif'}}>

      {/* ── Left panel ── */}
      <div style={{background:'white',borderRight:'1px solid var(--border)',display:'flex',flexDirection:'column',overflow:'hidden'}}>
        {/* Top bar */}
        <div style={{background:'var(--navy)',padding:'.875rem 1rem',flexShrink:0}}>
          <div style={{display:'flex',alignItems:'center',justifyContent:'space-between'}}>
            <span onClick={() => navigate('/clinician/dashboard')} style={{fontFamily:'Cormorant Garamond, serif',fontStyle:'italic',color:'var(--teal-light)',fontSize:'1.2rem',cursor:'pointer',userSelect:'none',transition:'opacity .15s'}} onMouseEnter={e=>e.currentTarget.style.opacity='.8'} onMouseLeave={e=>e.currentTarget.style.opacity='1'} role="link" aria-label="Tere Health — go to dashboard">Tere</span>
            <div style={{display:'flex',gap:'.375rem',alignItems:'center'}}>
              <button
                onClick={() => {
                  const url = `${window.location.origin}/clinician/consult/${id}`
                  navigator.clipboard.writeText(url).then(() => {
                    setSupervisorLinkCopied(true)
                    setTimeout(() => setSupervisorLinkCopied(false), 2500)
                  })
                }}
                title="Copy supervisor join link"
                style={{background:'rgba(255,255,255,.12)',border:'none',color:'rgba(255,255,255,.75)',padding:'4px 8px',borderRadius:'6px',cursor:'pointer',fontSize:'.75rem',whiteSpace:'nowrap'}}>
                {supervisorLinkCopied ? '✓ Copied' : '👥 Supervise'}
              </button>
              <button onClick={() => setShowClinicalTools(true)} title="Clinical decision tools"
                style={{background:'rgba(255,255,255,.12)',border:'none',color:'rgba(255,255,255,.75)',padding:'4px 8px',borderRadius:'6px',cursor:'pointer',fontSize:'.75rem',whiteSpace:'nowrap'}}>
                🔬 Tools
              </button>
              <button onClick={() => setShowIncidentModal(true)} title="Report incident"
                style={{background:'rgba(220,38,38,.25)',border:'none',color:'rgba(255,180,180,.9)',padding:'4px 8px',borderRadius:'6px',cursor:'pointer',fontSize:'.75rem',whiteSpace:'nowrap'}}>
                ⚠ Incident
              </button>
              <button onClick={() => navigate('/clinician/dashboard')}
                style={{background:'rgba(255,255,255,.1)',border:'none',color:'rgba(255,255,255,.7)',padding:'4px 10px',borderRadius:'6px',cursor:'pointer',fontSize:'.8125rem'}}>
                ← Queue
              </button>
            </div>
          </div>
          <div style={{color:'white',fontWeight:600,marginTop:'.375rem',fontSize:'1rem'}}>
            {consult.patient_first_name} {consult.patient_last_name}
          </div>
          <div style={{color:'rgba(255,255,255,.5)',fontSize:'.8125rem',marginTop:'2px'}}>
            {consult.chief_complaint}
          </div>
          {(consult.provider_display_name || sessionStorage.getItem('providerDisplayName')) && (
            <div style={{color:'rgba(255,255,255,.35)',fontSize:'.75rem',marginTop:'2px'}}>
              {consult.provider_display_name || sessionStorage.getItem('providerDisplayName')}
            </div>
          )}
          {consult.patient_language && consult.patient_language !== 'en' && (() => {
            const lm = getLangMeta(consult.patient_language)
            return (
              <div style={{marginTop:4,display:'inline-flex',alignItems:'center',gap:4,background:'rgba(11,110,118,.4)',border:'1px solid rgba(11,110,118,.6)',borderRadius:12,padding:'2px 8px',fontSize:'.7rem',color:'#D4EEF0'}}>
                {lm.customFlag === 'MaoriFlagIcon' ? <MaoriFlagIcon width={14} height={9} /> : lm.flag} {lm.name}
              </div>
            )
          })()}
        </div>

        {/* Tabs */}
        <div style={{display:'flex',borderBottom:'1px solid var(--border)',flexShrink:0}}>
          {['vitals','patient','notes'].map(t => (
            <button key={t} onClick={() => setTab(t)} style={{
              flex:1,padding:'.625rem 4px',fontSize:'.75rem',fontWeight:600,
              border:'none',background:'none',cursor:'pointer',borderBottom:'2px solid',
              borderBottomColor: tab===t ? 'var(--teal)' : 'transparent',
              color: tab===t ? 'var(--teal)' : 'var(--muted)',
              fontFamily:'Plus Jakarta Sans, sans-serif',
              textTransform:'capitalize',
            }}>
              {t}
            </button>
          ))}
        </div>

        {/* NHI deceased + mismatch + stale banners. Dark grey = deceased
            (gates Rx/XR), amber = demographics drift vs HNZ, blue = cache
            older than 24h (auto-refresh runs anyway). Mirrors ClinicianPatient. */}
        {nhiCheck?.deceased && (
          <div style={{background:'#1F2937',color:'#F3F4F6',padding:'.625rem 1rem',borderBottom:'2px solid #111827',flexShrink:0}}>
            <div style={{fontSize:'.7rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'.05em',color:'#F9FAFB',marginBottom:'.125rem'}}>Patient deceased (NHI)</div>
            <div style={{fontSize:'.8125rem',color:'#D1D5DB'}}>
              Date of death: {nhiCheck.deceasedDateTime || 'not recorded'}. Prescribing and referrals are disabled on this consult.
            </div>
          </div>
        )}
        {(() => {
          if (!nhiCheck?.mismatch || !nhiCheck.mismatch.fields?.length || nhiCheck.deceased) return null
          const accepted = nhiCheck?.verification?.nhi_verified_snapshot?.mismatched_fields_accepted || []
          const fields = nhiCheck.mismatch.fields
          const newDrift = nhiCheck?.verification?.nhi_verified_at ? fields.filter(f => !accepted.includes(f)) : fields
          if (newDrift.length === 0) return null
          return (
            <div style={{background:'#FEF3C7',borderBottom:'2px solid #D97706',padding:'.5rem 1rem',flexShrink:0}}>
              <div style={{fontSize:'.7rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'.05em',color:'#92400E',marginBottom:'.125rem'}}>NHI mismatch ({newDrift.join(', ')})</div>
              <div style={{fontSize:'.8125rem',color:'#78350F'}}>Confirm identity with the patient before proceeding with prescribing or referrals.</div>
            </div>
          )
        })()}

        {/* Patient flags banner */}
        {patientFlags.length > 0 && (
          <div style={{background:'#FEF2F2',borderBottom:'2px solid #DC2626',padding:'.5rem 1rem',flexShrink:0}}>
            <div style={{fontSize:'.7rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'.05em',color:'#DC2626',marginBottom:'.25rem'}}>Patient flags</div>
            {patientFlags.map((f,i) => (
              <div key={i} style={{fontSize:'.8125rem',color:'#7F1D1D',display:'flex',gap:'.375rem',alignItems:'flex-start',marginBottom:2}}>
                <span style={{color:'#DC2626',fontWeight:700}}>⚑</span>
                <span><strong>{f.flag_type}:</strong> {f.description}</span>
              </div>
            ))}
          </div>
        )}

        {/* Tab content */}
        <div style={{flex:1,overflowY:'auto',padding:'1rem'}}>
          {tab === 'vitals' && (
            <>
              {/* Vitals — waiting or received */}
              {consult.vitals ? (
                <VitalsPanel vitals={consult.vitals} />
              ) : (
                <div style={{background:'var(--bg)',borderRadius:'var(--radius-sm)',padding:'1.25rem',textAlign:'center',fontSize:'.875rem',color:'var(--muted)'}}>
                  <div style={{fontSize:'1.5rem',marginBottom:'.5rem'}}>⏳</div>
                  Waiting for patient to complete their vitals scan…
                </div>
              )}

              {/* Patient info */}
              <div style={{marginTop:'1rem'}}>
                <div style={{fontSize:'.6875rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'.05em',color:'var(--muted)',marginBottom:'.5rem'}}>
                  Patient info
                </div>
                {[
                  isNZ() ? ['NHI', consult.patient_nhi] : null,
                  ['DOB', consult.patient_dob],
                  ['Location', consult.patient_location],
                  isNZ() ? ['ACC', consult.acc_eligible === 'yes' ? '✓ Eligible' : 'Not eligible'] : null,
                  isNZ() ? ['Employer', consult.acc_employer] : null,
                  ['Allergies', consult.patient_allergies || 'None documented'],
                  ['Interpreter', consult.interpreter_requested ? '🌐 Requested' : null],
                ].filter(row => row && row[1]).map(([k,v]) => (
                  <div key={k} style={{display:'flex',justifyContent:'space-between',padding:'5px 0',borderBottom:'1px solid var(--border)',fontSize:'.8125rem'}}>
                    <span style={{color:'var(--muted)'}}>{k}</span>
                    <span style={{fontWeight:500,color: k==='ACC'&&v.startsWith('✓') ? 'var(--success)' : k==='Allergies'&&v!=='None documented' ? 'var(--danger)' : 'var(--text)'}}>{v}</span>
                  </div>
                ))}
              </div>

              {/* Convert to ACC — NZ only, only when not already ACC.
                  ACC is NZ workers' comp; AU uses Medicare/private billing. */}
              {isNZ() && consult.acc_eligible !== 'yes' && !consult.acc_converted_by_provider && (
                <button
                  onClick={() => setShowAccConvert(true)}
                  style={{ width:'100%', marginTop:'.75rem', padding:'8px 12px', border:'1.5px solid #D97706', borderRadius:8, background:'#FFFBEB', color:'#92400E', cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif', fontWeight:700, fontSize:'.875rem' }}
                >
                  ⚡ Convert to ACC claim
                </button>
              )}
              {isNZ() && consult.acc_converted_by_provider && (
                <div style={{ marginTop:'.75rem', padding:'8px 12px', border:'1px solid #BBF7D0', borderRadius:8, background:'#F0FDF4', color:'#065F46', fontSize:'.8125rem', fontWeight:600 }}>
                  ✓ Converted to ACC — pending admin lodgement
                </div>
              )}

              {/* Step 2: Vitals received (or skipped) — clinician confirms review */}
              {consult.status === 'vitals_complete' && !vitalsConfirmed && (
                <button
                  onClick={() => setVitalsConfirmed(true)}
                  className="btn btn-primary btn-lg"
                  style={{width:'100%',marginTop:'1rem'}}
                >
                  ✓ Vitals confirmed
                </button>
              )}

              {/* Step 3: Admit — only visible after vitals confirmed */}
              {vitalsConfirmed && consult.status !== 'in_progress' && (
                <button
                  onClick={async () => {
                    const { supabase } = await import('../../lib/supabase')
                    const startedAt = new Date().toISOString()
                    // Ensure room exists before admitting (guard against silent create-room failure at load time)
                    let roomName = consult.daily_room_url
                    if (!roomName) {
                      try {
                        const rr = await apiFetch('/api/create-room', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ consultationId: consult.id }),
                        })
                        if (rr.ok) { const rd = await rr.json(); roomName = rd.roomName }
                      } catch {}
                    }
                    const patch = { status: 'in_progress', started_at: startedAt }
                    if (roomName) patch.daily_room_url = roomName
                    try {
                      await updateConsultation(consult.id, patch)
                    } catch (e) { console.error('Admit update failed:', e); return }
                    setConsult(d => ({...d, ...patch}))
                    if (consult.payment_intent_id) {
                      apiFetch('/api/capture-payment', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ paymentIntentId: consult.payment_intent_id })
                      }).catch(e => console.error('Payment capture error:', e))
                    }
                  }}
                  className="btn btn-primary btn-lg"
                  style={{width:'100%',marginTop:'.625rem',background:'#065F46',borderColor:'#065F46'}}
                >
                  Admit patient to call →
                </button>
              )}

              {consult.status === 'in_progress' && (
                <div style={{marginTop:'1rem',background:'var(--success-bg)',border:'1px solid var(--success)',borderRadius:'var(--radius-sm)',padding:'.75rem',textAlign:'center',fontSize:'.875rem',color:'var(--success)',fontWeight:600}}>
                  ✓ Patient admitted — joining call
                </div>
              )}

              {/* Twilio fallback — available for all consultation types */}
              {consult.status === 'in_progress' && (() => {
                const isActive = ['dialling','ringing','answered'].includes(phoneCallState)
                const failed = ['no_answer','busy','failed','canceled'].includes(phoneCallState)
                return (
                  <div style={{marginTop:'.75rem',border:'1px solid var(--border)',borderRadius:'var(--radius-sm)',padding:'.75rem',background:'var(--bg)'}}>
                    <div style={{fontSize:'.6875rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'.05em',color:'var(--muted)',marginBottom:'.5rem'}}>
                      Connection issues? Call their phone
                    </div>
                    {phoneCallState === 'idle' && (
                      <button onClick={initiatePhoneCall}
                        style={{width:'100%',padding:'7px 10px',background:'white',border:'1.5px solid var(--border)',borderRadius:7,color:'var(--text)',fontFamily:'Plus Jakarta Sans, sans-serif',fontWeight:600,fontSize:'.8125rem',cursor:'pointer'}}>
                        📞 Call their phone instead
                      </button>
                    )}
                    {isActive && (
                      <div style={{display:'flex',alignItems:'center',gap:6,fontSize:'.8125rem',color:phoneCallState==='answered'?'var(--success)':'#D97706',fontWeight:600}}>
                        <div style={{width:7,height:7,borderRadius:'50%',background:'currentColor',animation:'blink 1.2s infinite',flexShrink:0}} />
                        {phoneCallState==='dialling'?'Dialling…':phoneCallState==='ringing'?"Patient's phone ringing…":'Call in progress'}
                      </div>
                    )}
                    {(phoneCallState === 'completed') && (
                      <div style={{fontSize:'.8125rem',color:'var(--success)',fontWeight:600}}>✓ Phone call ended</div>
                    )}
                    {failed && (
                      <div style={{display:'flex',alignItems:'center',justifyContent:'space-between'}}>
                        <span style={{fontSize:'.8125rem',color:'#DC2626',fontWeight:600}}>
                          {phoneCallState === 'no_answer' ? 'No answer' : phoneCallState === 'busy' ? 'Line busy' : 'Call failed'}
                        </span>
                        <button onClick={initiatePhoneCall}
                          style={{padding:'4px 10px',background:'white',border:'1.5px solid #DC2626',borderRadius:6,color:'#DC2626',fontFamily:'Plus Jakarta Sans, sans-serif',fontWeight:600,fontSize:'.75rem',cursor:'pointer'}}>
                          Retry
                        </button>
                      </div>
                    )}
                  </div>
                )
              })()}
            </>
          )}

          {tab === 'patient' && (
            <div>
              <div style={{fontSize:'.6875rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'.05em',color:'var(--muted)',marginBottom:'.75rem'}}>Chief complaint</div>
              <div style={{background:'var(--bg)',borderRadius:'var(--radius-sm)',padding:'.875rem',fontSize:'.9375rem',lineHeight:1.6,marginBottom:'1rem'}}>
                {consult.chief_complaint}
              </div>
              {consult.acc_injury_details && <>
                <div style={{fontSize:'.6875rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'.05em',color:'var(--muted)',marginBottom:'.5rem'}}>Injury details</div>
                <div style={{background:'var(--bg)',borderRadius:'var(--radius-sm)',padding:'.875rem',fontSize:'.875rem',lineHeight:1.6}}>
                  {consult.acc_injury_details}
                </div>
              </>}
            </div>
          )}

          {tab === 'notes' && (
            <>
              {/* Tere Scribe status */}
              <div style={{background: scribeState==='recording' ? '#FEF2F2' : scribeState==='done' ? '#F0FDF4' : 'var(--bg)', borderRadius:'var(--radius-sm)',padding:'.875rem',marginBottom:'1rem',border:`1px solid ${scribeState==='recording'?'#FECACA':scribeState==='done'?'#BBF7D0':'var(--border)'}`}}>
                <div style={{display:'flex',alignItems:'center',justifyContent:'space-between'}}>
                  <div style={{display:'flex',alignItems:'center',gap:'6px'}}>
                    {scribeState==='recording' && <div style={{width:8,height:8,borderRadius:'50%',background:'#DC2626',animation:'blink 1s infinite'}} />}
                    <span style={{fontSize:'.8125rem',fontWeight:600,color: scribeState==='recording'?'#DC2626':scribeState==='done'?'var(--success)':'var(--muted)'}}>
                      {scribeState==='idle'?'Tere Scribe':scribeState==='recording'?'Recording…':'Transcript ready'}
                    </span>
                  </div>
                  {scribeState==='idle' && <button onClick={startScribe} style={{background:'var(--teal)',color:'white',border:'none',padding:'4px 10px',borderRadius:'99px',fontSize:'.75rem',fontWeight:600,cursor:'pointer'}}>▶ Start</button>}
                  {scribeState==='recording' && <button onClick={stopScribe} style={{background:'#DC2626',color:'white',border:'none',padding:'4px 10px',borderRadius:'99px',fontSize:'.75rem',fontWeight:600,cursor:'pointer'}}>■ Stop</button>}
                </div>
              </div>

              {/* SOAP notes */}
              {[
                { key:'S', label:'S — Subjective', placeholder:'History and presenting complaint…' },
                { key:'O', label:'O — Objective', placeholder:'Vital signs, examination findings…' },
                { key:'A', label:'A — Assessment', placeholder:'Diagnosis or differential…' },
                { key:'P', label:'P — Plan', placeholder:'Management plan…' },
              ].map(({ key, label, placeholder }) => (
                <div key={key} style={{marginBottom:'.875rem'}}>
                  <div style={{fontSize:'.6875rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'.05em',color:'var(--teal)',marginBottom:'.25rem',display:'flex',alignItems:'center',gap:'6px'}}>
                    {label}
                    {aiNotes && <span style={{fontSize:'.625rem',background:'var(--teal-light)',color:'var(--teal)',padding:'1px 6px',borderRadius:'99px',fontWeight:600,textTransform:'none',letterSpacing:0}}>AI draft</span>}
                  </div>
                  <textarea value={notes[key]} onChange={e => setNotes(n=>({...n,[key]:e.target.value}))}
                    rows={key==='P'?4:3} placeholder={placeholder}
                    style={{width:'100%',border:`1px solid ${aiNotes?'#BBF7D0':'var(--border)'}`,borderRadius:'var(--radius-sm)',padding:'.625rem .75rem',fontFamily:'Plus Jakarta Sans,sans-serif',fontSize:'.8125rem',resize:'vertical',background:aiNotes?'#F0FDF4':'white',lineHeight:1.6,outline:'none'}} />
                </div>
              ))}
              {aiNotes && <div style={{fontSize:'.6875rem',color:'var(--muted)',fontStyle:'italic',marginBottom:'.75rem'}}>Review all AI-generated content. You are clinically responsible.</div>}

              {/* Completed actions */}
              {actions.length > 0 && (
                <div style={{marginTop:'.75rem'}}>
                  <div style={{fontSize:'.6875rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'.05em',color:'var(--muted)',marginBottom:'.5rem'}}>Actions</div>
                  {actions.map((a,i) => (
                    <div key={i} style={{fontSize:'.8125rem',color:'var(--success)',background:'var(--success-bg)',borderRadius:'var(--radius-sm)',padding:'4px 8px',marginBottom:'4px'}}>
                      ✓ {a.type==='prescription'?`Rx: ${a.drug}`:a.type==='radiology'?`${a.investigation}: ${a.bodyPart}`:a.type==='acc45'?`ACC45 lodged: ${a.injury}`:'Action'}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        {/* Action buttons */}
        <div style={{borderTop:'1px solid var(--border)',padding:'.75rem',flexShrink:0,display:'flex',flexDirection:'column',gap:'.5rem'}}>
          <div style={{display:'grid',gridTemplateColumns: isNZ() ? '1fr 1fr 1fr' : '1fr 1fr',gap:'.5rem'}}>
            <button onClick={() => setModals(m=>({...m,rx:true}))} disabled={!!nhiCheck?.deceased} title={nhiCheck?.deceased ? 'Patient recorded as deceased on NHI — prescribing disabled' : ''} style={{background: nhiCheck?.deceased ? '#E5E7EB' : '#EDE9FE',color: nhiCheck?.deceased ? '#9CA3AF' : '#5B21B6',border:'none',padding:'8px 4px',borderRadius:'var(--radius-sm)',fontSize:'.8125rem',fontWeight:600,cursor: nhiCheck?.deceased ? 'not-allowed' : 'pointer',fontFamily:'Plus Jakarta Sans,sans-serif'}}>
              💊 Rx
            </button>
            <button onClick={() => setModals(m=>({...m,xr:true}))} disabled={!!nhiCheck?.deceased} title={nhiCheck?.deceased ? 'Patient recorded as deceased on NHI — referrals disabled' : ''} style={{background: nhiCheck?.deceased ? '#E5E7EB' : '#FEF3C7',color: nhiCheck?.deceased ? '#9CA3AF' : '#92400E',border:'none',padding:'8px 4px',borderRadius:'var(--radius-sm)',fontSize:'.8125rem',fontWeight:600,cursor: nhiCheck?.deceased ? 'not-allowed' : 'pointer',fontFamily:'Plus Jakarta Sans,sans-serif'}}>
              🩻 XR
            </button>
            {isNZ() && (
              <button onClick={() => setModals(m=>({...m,acc:true}))} style={{background:'var(--success-bg)',color:'#065F46',border:'none',padding:'8px 4px',borderRadius:'var(--radius-sm)',fontSize:'.8125rem',fontWeight:600,cursor:'pointer',fontFamily:'Plus Jakarta Sans,sans-serif'}}>
                ✓ ACC
              </button>
            )}
          </div>
          <button onClick={endConsult} className="btn btn-primary btn-full" style={{borderRadius:'var(--radius-sm)'}}>
            Complete consultation
          </button>
        </div>
      </div>

      {/* ── Right panel: Video / Audio ── */}
      {(() => {
        const isPhone = consult?.consultation_type === 'phone'
        const typeLabel = CONSULT_TYPE_LABELS[consult?.consultation_type] || CONSULT_TYPE_LABELS.video
        return (
          <div style={{background:'#0D1117',display:'flex',flexDirection:'column',position:'relative'}}>
            {/* Video header */}
            <div style={{background:'rgba(0,0,0,.4)',padding:'.625rem 1rem',display:'flex',alignItems:'center',justifyContent:'space-between',flexShrink:0}}>
              <div style={{display:'flex',alignItems:'center',gap:'8px'}}>
                <div style={{width:7,height:7,borderRadius:'50%',background: lkToken ? '#22C55E' : '#6B7280'}} />
                <span style={{color:'rgba(255,255,255,.7)',fontSize:'.8125rem',fontWeight:600}}>
                  {typeLabel.icon} Tere {isPhone ? 'Phone' : 'Video'}
                </span>
                <span style={{color:'rgba(255,255,255,.35)',fontSize:'.75rem'}}>· encrypted · Scribe {scribeState==='recording'?'on':'ready'}</span>
              </div>
              {(scribeState === 'recording' || liveTranscript) && (
                <button onClick={() => setShowTranscript(v => !v)}
                  style={{background:showTranscript?'rgba(11,110,118,.5)':'rgba(255,255,255,.12)',border:'none',color:'rgba(255,255,255,.8)',padding:'3px 9px',borderRadius:6,cursor:'pointer',fontSize:'.75rem',fontWeight:600,fontFamily:'Plus Jakarta Sans, sans-serif'}}>
                  📝 {showTranscript ? 'Hide transcript' : 'Transcript'}
                </button>
              )}
            </div>

            {/* Audio-only banner for phone */}
            {isPhone && (
              <div style={{background:'rgba(11,110,118,.85)',padding:'.5rem 1rem',fontSize:'.875rem',color:'white',fontFamily:'Plus Jakarta Sans,sans-serif',display:'flex',alignItems:'center',gap:'.5rem',flexShrink:0}}>
                📞 <strong>Audio only</strong> — video disabled · 🔊 Put phone on speaker for Scribe
              </div>
            )}

            {/* Video/audio area */}
            <div style={{flex:1,overflow:'hidden',position:'relative'}}>
              {lkToken && lkUrl ? (
                <LiveKitRoom
                  token={lkToken}
                  serverUrl={lkUrl}
                  video={!isPhone}
                  audio={true}
                  data-lk-theme="default"
                  style={{width:'100%',height:'100%'}}
                >
                  <LKRoomRefCapture roomRef={lkRoomRef} />
                  <VideoConference />
                  <VirtualBgControls />
                </LiveKitRoom>
              ) : (
                <div style={{height:'100%',display:'flex',alignItems:'center',justifyContent:'center'}}>
                  <div style={{textAlign:'center',color:'rgba(255,255,255,.5)'}}>
                    <div style={{width:32,height:32,border:'3px solid rgba(255,255,255,.2)',borderTopColor:'var(--teal)',borderRadius:'50%',animation:'spin .8s linear infinite',margin:'0 auto 1rem'}}/>
                    <div style={{fontSize:'.9375rem',color:'rgba(255,255,255,.4)'}}>Connecting…</div>
                  </div>
                </div>
              )}
              {/* Live transcript panel */}
              {showTranscript && (
                <div style={{position:'absolute',bottom:0,left:0,right:0,height:'38%',background:'rgba(0,0,0,.88)',backdropFilter:'blur(4px)',borderTop:'1px solid rgba(255,255,255,.12)',display:'flex',flexDirection:'column',zIndex:5}}>
                  <div style={{padding:'5px 12px',display:'flex',alignItems:'center',justifyContent:'space-between',borderBottom:'1px solid rgba(255,255,255,.1)',flexShrink:0}}>
                    <span style={{color:'rgba(255,255,255,.6)',fontSize:'.75rem',fontWeight:600,display:'flex',alignItems:'center',gap:6}}>
                      {scribeState==='recording' && <span style={{display:'inline-block',width:7,height:7,borderRadius:'50%',background:'#EF4444',animation:'blink 1s infinite'}} />}
                      Live Transcript {scribeState==='recording' ? '· live' : '· stopped'}
                    </span>
                    <button onClick={() => setShowTranscript(false)} style={{background:'none',border:'none',color:'rgba(255,255,255,.4)',cursor:'pointer',fontSize:'.875rem',padding:'2px 6px',lineHeight:1}}>✕</button>
                  </div>
                  <div ref={transcriptPanelRef} style={{flex:1,overflowY:'auto',padding:'8px 12px',fontFamily:'monospace',fontSize:'.8125rem',lineHeight:1.8,whiteSpace:'pre-wrap',wordBreak:'break-word'}}>
                    {liveTranscript
                      ? liveTranscript.split('\n').map((line, i) => (
                          <div key={i} style={{color: line.startsWith('[PROVIDER]') ? '#7ECFD4' : line.startsWith('[PATIENT]') ? '#86EFAC' : 'rgba(255,255,255,.75)', marginBottom:2}}>
                            {line}
                          </div>
                        ))
                      : <span style={{color:'rgba(255,255,255,.3)',fontFamily:'Plus Jakarta Sans, sans-serif',fontStyle:'italic',fontSize:'.8rem'}}>Waiting for speech…</span>
                    }
                  </div>
                </div>
              )}
              {/* In-call chat */}
              <ChatPanel
                consultationId={id}
                sender="provider"
                patientLanguage={consult?.patient_language || 'en'}
                onPhotoReceived={(photoUrl) => {
                  setNotes(n => ({ ...n, O: (n.O ? n.O + '\n' : '') + '[Patient photo attached — see chat]' }))
                }}
                style={{ bottom: 16, right: 16 }}
              />
            </div>

            <div style={{background:'rgba(0,0,0,.3)',padding:'5px',textAlign:'center',flexShrink:0}}>
              <span style={{fontSize:'.6875rem',color:'rgba(255,255,255,.2)'}}>
                Tere · {isPhone ? 'Phone' : 'Video'} · {id}
              </span>
            </div>
          </div>
        )
      })()}

      {/* Modals */}
      <PrescribeModal open={modals.rx && !nhiCheck?.deceased} onClose={() => setModals(m=>({...m,rx:false}))} consult={consult} onDone={addAction} />
      <XrayModal open={modals.xr && !nhiCheck?.deceased} onClose={() => setModals(m=>({...m,xr:false}))} consult={consult} onDone={addAction} />
      <ACCModal open={modals.acc} onClose={() => setModals(m=>({...m,acc:false}))} consult={consult} onDone={addAction} />
      {showAccConvert && (
        <ConvertToAccModal
          consult={consult}
          onClose={() => setShowAccConvert(false)}
          onSuccess={() => {
            setConsult(c => ({ ...c, acc_eligible: 'yes', is_acc: true, acc_converted_by_provider: true }))
            setShowAccConvert(false)
          }}
        />
      )}

      {/* Clinical tools modal */}
      {showClinicalTools && (
        <div className="modal-overlay" onClick={e => e.target === e.currentTarget && setShowClinicalTools(false)}>
          <div className="modal" style={{maxWidth:520,width:'100%',maxHeight:'90vh',overflowY:'auto'}}>
            <div className="modal-header">
              <h3 className="modal-title">🔬 Clinical Decision Tools</h3>
              <button className="modal-close" onClick={() => setShowClinicalTools(false)}>✕</button>
            </div>
            <ClinicalTools
              onAddToMdm={(result) => {
                setNotes(n => ({ ...n, A: (n.A ? n.A + '\n' : '') + result }))
                setShowClinicalTools(false)
              }}
              onClose={() => setShowClinicalTools(false)}
            />
          </div>
        </div>
      )}

      {/* Incident report modal */}
      <Modal open={showIncidentModal} onClose={() => { setShowIncidentModal(false); setIncidentDone(false) }} title="⚠ Report Incident">
        {incidentDone ? (
          <div>
            <div className="alert alert-success" style={{marginBottom:'1rem'}}>
              <strong>Incident reported.</strong> Management have been notified. Ref: {new Date().getTime().toString(36).toUpperCase()}
            </div>
            <button className="btn btn-secondary btn-full" onClick={() => { setShowIncidentModal(false); setIncidentDone(false) }}>Close</button>
          </div>
        ) : (
          <div>
            <div className="form-row">
              <div className="form-group">
                <label>Incident type</label>
                <select value={incidentForm.incident_type} onChange={e => setIncidentForm(f=>({...f,incident_type:e.target.value}))}
                  style={{width:'100%',padding:'.5rem .75rem',border:'1.5px solid var(--border)',borderRadius:8,fontFamily:'Plus Jakarta Sans, sans-serif',fontSize:'.875rem'}}>
                  <option>Clinical</option><option>Medication</option><option>Falls</option><option>Equipment</option><option>Privacy / Data</option><option>Other</option>
                </select>
              </div>
              <div className="form-group">
                <label>Severity</label>
                <select value={incidentForm.severity} onChange={e => setIncidentForm(f=>({...f,severity:e.target.value}))}
                  style={{width:'100%',padding:'.5rem .75rem',border:`1.5px solid ${incidentForm.severity==='critical'||incidentForm.severity==='high'?'#DC2626':'var(--border)'}`,borderRadius:8,fontFamily:'Plus Jakarta Sans, sans-serif',fontSize:'.875rem',background:incidentForm.severity==='critical'?'#FEF2F2':incidentForm.severity==='high'?'#FFF7ED':'white'}}>
                  <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="critical">Critical</option>
                </select>
              </div>
            </div>
            {(incidentForm.severity === 'high' || incidentForm.severity === 'critical') && (
              <div className="alert" style={{background:'#FEF2F2',borderColor:'#DC2626',color:'#7F1D1D',fontSize:'.8125rem',marginBottom:'1rem'}}>
                ⛔ High/critical incidents are immediately escalated to management and the clinical lead.
              </div>
            )}
            <div className="form-group">
              <label>Description</label>
              <textarea value={incidentForm.description} onChange={e => setIncidentForm(f=>({...f,description:e.target.value}))}
                rows={3} placeholder="Describe what happened…"
                style={{width:'100%',border:'1.5px solid var(--border)',borderRadius:8,padding:'.625rem .75rem',fontFamily:'Plus Jakarta Sans, sans-serif',fontSize:'.875rem',resize:'vertical',lineHeight:1.6}} />
            </div>
            <div className="form-group">
              <label>Immediate actions taken</label>
              <textarea value={incidentForm.immediate_actions} onChange={e => setIncidentForm(f=>({...f,immediate_actions:e.target.value}))}
                rows={2} placeholder="What was done immediately after the incident…"
                style={{width:'100%',border:'1.5px solid var(--border)',borderRadius:8,padding:'.625rem .75rem',fontFamily:'Plus Jakarta Sans, sans-serif',fontSize:'.875rem',resize:'vertical',lineHeight:1.6}} />
            </div>
            <div className="form-group">
              <label>Contributing factors <span style={{color:'var(--muted)',fontWeight:400}}>(optional)</span></label>
              <textarea value={incidentForm.contributing_factors} onChange={e => setIncidentForm(f=>({...f,contributing_factors:e.target.value}))}
                rows={2} placeholder="System, environmental, or human factors…"
                style={{width:'100%',border:'1.5px solid var(--border)',borderRadius:8,padding:'.625rem .75rem',fontFamily:'Plus Jakarta Sans, sans-serif',fontSize:'.875rem',resize:'vertical',lineHeight:1.6}} />
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setShowIncidentModal(false)} disabled={submittingIncident}>Cancel</button>
              <button className="btn btn-primary" style={{flex:1,background:'#DC2626',borderColor:'#DC2626'}}
                onClick={submitIncident} disabled={submittingIncident || !incidentForm.description.trim()}>
                {submittingIncident ? 'Submitting…' : 'Submit incident report'}
              </button>
            </div>
          </div>
        )}
      </Modal>

</div>
  )
}
