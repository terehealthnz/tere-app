import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { getActiveConsultations, subscribeToQueue, getCompleteSince, getPendingNotes, getCompletedNotes } from '../../lib/supabase'
import { apiFetch } from '../../lib/api'
import { isUS } from '../../lib/region'
import { PrescribeModal, XrayModal, NotesModal, InPersonModal, UpgradeModal } from '../../components/clinician/ConsultModals'
import ProviderEarnings from './ProviderEarnings'
import ImagingReviewsPending from '../../components/clinician/ImagingReviewsPending.jsx'
import MfaEnrollModal from '../../components/clinician/MfaEnrollModal.jsx'
import TereChatTab, { useTereChatUnread } from '../../components/clinician/TereChatTab.jsx'
import { useRecallResponsesCount } from './RecallDashboard'
import PracticeModeBanner from '../../components/clinician/PracticeModeBanner.jsx'
import { providerLogout } from '../../lib/providerLogout'
import { getPatientPresence, presencePillStyle, presenceLabel } from '../../lib/patientPresence'

// ── Constants ─────────────────────────────────────────────────────────────────

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const FF   = 'Plus Jakarta Sans, sans-serif'
const VAPID_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY

const STATUS_COLOR = { waiting:'#F59E0B', vitals_requested:'#0B6E76', vitals_complete:'#059669', ready:'#059669', in_progress:'#7C3AED' }
const STATUS_LABEL = { waiting:'Waiting', vitals_requested:'Vitals pending', vitals_complete:'Vitals ready', ready:'Ready', in_progress:'In progress' }
const TYPE_CFG     = { video:{icon:'📹',label:'Video',c:'#0B6E76'}, phone:{icon:'📞',label:'Phone',c:'#7C3AED'}, message:{icon:'💬',label:'Message',c:'#D97706'} }

// On-call SMS self-toggle in the top nav. Reads + writes providers.sms_on_call
// via /api/providers PATCH. Requires a mobile_phone on the provider row —
// prompts a jump to MyProfile if missing. Notifications only fire 08:00-20:00
// NZT server-side (see api/_notify-on-call.js).
function OnCallChip({ providerId }) {
  const navigate = useNavigate()
  const [on, setOn] = useState(null) // null = loading, true/false = known
  const [hasPhone, setHasPhone] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!providerId) return
    let cancelled = false
    ;(async () => {
      try {
        const r = await apiFetch(`/api/providers?id=${providerId}&columns=sms_on_call,mobile_phone`)
        if (!r.ok) return
        const j = await r.json()
        const row = j.provider || j.providers?.[0]
        if (cancelled || !row) return
        setOn(!!row.sms_on_call)
        setHasPhone(!!(row.mobile_phone && String(row.mobile_phone).trim()))
      } catch {}
    })()
    return () => { cancelled = true }
  }, [providerId])

  async function toggle() {
    if (saving) return
    // No phone on file — send them to profile to add one before enabling.
    if (!hasPhone && !on) {
      if (window.confirm('Add a mobile number in My profile first?')) {
        navigate('/clinician/profile')
      }
      return
    }
    const next = !on
    setSaving(true)
    setOn(next)  // optimistic
    try {
      const r = await apiFetch(`/api/providers?id=${providerId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sms_on_call: next }),
      })
      if (!r.ok) throw new Error('save failed')
    } catch {
      setOn(!next)  // rollback
    } finally {
      setSaving(false)
    }
  }

  if (on === null) return null  // hide until loaded
  const label = on ? '📱 SMS on' : '📱 SMS off'
  const bg    = on ? 'rgba(16,185,129,.18)' : 'rgba(255,255,255,.1)'
  const brd   = on ? 'rgba(16,185,129,.5)'   : 'rgba(255,255,255,.18)'
  const clr   = on ? '#6EE7B7'               : 'rgba(255,255,255,.85)'
  return (
    <button onClick={toggle} disabled={saving}
      title={on ? 'Turn off SMS pings when patients enter the queue' : 'Get an SMS when a new patient enters the queue (08:00-20:00 NZT)'}
      style={{ display:'flex', alignItems:'center', gap:5, padding:'5px 10px', borderRadius:8, background:bg, border:`1px solid ${brd}`, color:clr, fontSize:'.75rem', cursor: saving ? 'wait' : 'pointer', fontFamily:FF, minHeight:34, flexShrink:0, fontWeight:600 }}>
      {label}
    </button>
  )
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function timeAgo(d) {
  const s = Math.floor((Date.now() - new Date(d)) / 1000)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s/60)}m`
  return `${Math.floor(s/3600)}h`
}

// Elapsed wait time, anchored to when the patient actually landed in the
// waiting room (not when the consult row was first inserted during triage).
// Falls back to created_at for rows written before in_waiting_room_at was
// added so the display doesn't blank out during the transition. Colour band
// escalates with wait length: green <30min, amber 30-60min, red >60min.
// Replaces the previous 2-hour-SLA countdown which was misread as elapsed
// (Ian 2026-10-25: dashboard said "1h 55m", patient was actually 5min in).
function bufferInfo(c, now) {
  const anchor = c.in_waiting_room_at || c.created_at
  const elapsedMs = Math.max(0, now - new Date(anchor).getTime())
  const totalMins = Math.floor(elapsedMs / 60000)
  const h = Math.floor(totalMins / 60)
  const m = totalMins % 60
  // Cap anything over 24h as "24h+ waiting" — triple-digit hour counts
  // (sandbox crust, real stale rows) read as absurd and look bad in the
  // queue. The sandbox sweep cron handles cleanup, but the cap is a
  // defence-in-depth so the queue never surfaces "1041h waiting" again.
  const label =
    totalMins >= 24 * 60 ? '24h+ waiting'
    : h > 0 ? `${h}h ${m}m waiting`
    : `${m}m waiting`
  if (totalMins >= 60) return { label, color: '#DC2626', bg: '#FEE2E2' }
  if (totalMins >= 30) return { label, color: '#D97706', bg: '#FEF3C7' }
  return { label, color: '#059669', bg: '#D1FAE5' }
}

function queueStatus(c, now) {
  const s = c.status
  if (['complete', 'cancelled', 'dismissed'].includes(s)) return { label: 'Completed', color: '#065F46', bg: '#D1FAE5' }
  if (s === 'no_answer')  return { label: 'No answer',  color: '#991B1B', bg: '#FEE2E2' }
  if (s === 'expired')    return { label: 'Expired',    color: '#6B7280', bg: '#F3F4F6' }
  if (s === 'in_progress') return { label: 'In Progress', color: '#7C3AED', bg: '#EDE9FE' }
  if (s === 'reviewing')  return { label: `Reviewing — ${c.provider_display_name || 'Provider'}`, color: '#92400E', bg: '#FEF3C7' }
  // Row was just released by /api/ring-timeout (patient didn't answer). Row
  // stays in queue so the provider can retry — 3 attempts total. Attempt
  // number reflects how many rings have already fired (join_attempts is
  // incremented by initiate-call).
  const cooldownMs = c.cooldown_until ? new Date(c.cooldown_until).getTime() - now : 0
  if (cooldownMs > 0) {
    const attempts = c.join_attempts || 0
    return { label: `No answer · retry (${attempts}/3)`, color: '#92400E', bg: '#FEF3C7' }
  }
  // 'waiting' is the standard "queued, ready to pick up" state now that the
  // post-payment vitals scan is gone. 'vitals_requested' is the transient
  // "provider asked the patient to run a scan during the call" state; label
  // that one with the camera badge.
  if (s === 'waiting')          return { label: 'In queue',            color: '#065F46', bg: '#D1FAE5' }
  if (s === 'vitals_requested') return { label: '📸 Scanning vitals',  color: '#D97706', bg: '#FEF3C7' }
  if (s === 'vitals_complete')  return { label: '✓ Vitals ready',      color: '#059669', bg: '#D1FAE5' }
  const deadline = new Date(c.created_at).getTime() + 2 * 60 * 60 * 1000
  const minsLeft = (deadline - now) / 60000
  if (minsLeft <= 30) return { label: 'Upcoming', color: '#1E40AF', bg: '#DBEAFE' }
  return { label: 'Pending', color: '#92400E', bg: '#FEF3C7' }
}

function fmtEnteredAt(iso) {
  const d = new Date(iso)
  const date = d.toLocaleDateString('en-NZ', { timeZone: 'Pacific/Auckland', day: '2-digit', month: 'short', year: 'numeric' })
  const time = d.toLocaleTimeString('en-NZ', { timeZone: 'Pacific/Auckland', hour: '2-digit', minute: '2-digit', hour12: true }).toUpperCase()
  return `${date}, ${time} NZST`
}

function urlBase64ToUint8Array(b64) {
  const pad = '='.repeat((4 - b64.length % 4) % 4)
  const raw = window.atob((b64 + pad).replace(/-/g,'+').replace(/_/g,'/'))
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)))
}

async function registerPush(providerId) {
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
        const platform = window.Capacitor.getPlatform()
        await apiFetch('/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId, token: tokenData.value, platform }),
        })
      })
    } else {
      if (!('serviceWorker' in navigator) || !('PushManager' in window) || !VAPID_KEY) return
      if (Notification.permission === 'denied') return
      const perm = await Notification.requestPermission()
      if (perm !== 'granted') return
      const reg = await navigator.serviceWorker.ready
      const existing = await reg.pushManager.getSubscription()
      const sub = existing || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(VAPID_KEY) })
      await apiFetch('/api/push-subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ providerId, subscription: sub.toJSON() }) })
    }
  } catch {}
}

function getSaved() {
  try {
    const s = localStorage.getItem('tere_device')
    if (!s) return null
    const d = JSON.parse(s)
    if (!d.savedAt || Date.now() - d.savedAt > 30 * 86400000) { localStorage.removeItem('tere_device'); return null }
    return d
  } catch { return null }
}

export function saveDevice() {
  const keys = ['providerId','providerDisplayName','providerIsAdmin','providerIsProvider','providerIsSupervisor','providerIsBillingAdmin','providerCanPrescribe','providerCanRefer','providerCanAcc','providerRequiresSupervision','providerColor','prescriberNumber','providerCpn']
  const d = { savedAt: Date.now() }
  keys.forEach(k => { const v = sessionStorage.getItem(k); if (v) d[k] = v })
  localStorage.setItem('tere_device', JSON.stringify(d))
}

function restoreDevice(d) {
  const keys = ['providerId','providerDisplayName','providerIsAdmin','providerIsProvider','providerIsSupervisor','providerIsBillingAdmin','providerCanPrescribe','providerCanRefer','providerCanAcc','providerRequiresSupervision','providerColor','prescriberNumber','providerCpn']
  sessionStorage.setItem('clinicianAuth', 'true')
  keys.forEach(k => { if (d[k]) sessionStorage.setItem(k, d[k]) })
}

// ── Install prompt ─────────────────────────────────────────────────────────────

function InstallBanner({ onDismiss }) {
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches
  if (isStandalone) return null
  return (
    <div style={{ background:'#0B6E76', color:'white', padding:'1rem 1.25rem', display:'flex', alignItems:'flex-start', gap:'1rem', fontFamily:FF }}>
      <div style={{ fontSize:'2rem', lineHeight:1 }}>📲</div>
      <div style={{ flex:1 }}>
        <div style={{ fontWeight:700, fontSize:'.9375rem', marginBottom:'.25rem' }}>Add Tere to your home screen</div>
        {isIos
          ? <div style={{ fontSize:'.8125rem', opacity:.85 }}>Tap the share button <strong>⬆</strong> then "Add to Home Screen"</div>
          : <div style={{ fontSize:'.8125rem', opacity:.85 }}>Tap your browser menu → "Add to Home Screen" for instant access</div>
        }
      </div>
      <button onClick={onDismiss} style={{ background:'none', border:'none', color:'rgba(255,255,255,.6)', fontSize:'1.375rem', cursor:'pointer', padding:4, minWidth:44, minHeight:44, display:'flex', alignItems:'center', justifyContent:'center' }}>✕</button>
    </div>
  )
}

const TYPE_BADGE = {
  video:     { icon:'📹', bg: TEAL,      color:'white', label:'Video' },
  phone:     { icon:'📞', bg: NAVY,      color:'white', label:'Phone' },
  message:   { icon:'✉️', bg: '#6B7280', color:'white', label:'Message' },
  // repeat_rx: patient-initiated refill request. No video pre-check, no call —
  // provider reviews requested medications, prescribes, finalises in <30s.
  // Orange differentiator so the card jumps out in a mixed queue.
  repeat_rx: { icon:'💊', bg: '#D97706', color:'white', label:'Repeat Rx' },
}

// Pull the drug names from a consultation's requested_medications JSONB blob.
// Used in queue cards for the "Requested: ..." line and in the PrescribeModal
// chip picker when the patient asked for more than one refill.
function repeatRxDrugNames(c) {
  const list = Array.isArray(c?.requested_medications) ? c.requested_medications : []
  return list
    .map(m => m?.drug || m?.drug_name || m?.medication || '')
    .filter(Boolean)
}

// ── Today's appointments strip ────────────────────────────────────────────────

function TodayAppointments() {
  const [appts, setAppts] = useState([])

  useEffect(() => {
    async function load() {
      try {
        const pid = sessionStorage.getItem('providerId')
        const { getTodaysAppointments, getTodaysBookings } = await import('../../lib/supabase')
        const [ar, br] = await Promise.allSettled([
          getTodaysAppointments(pid),
          getTodaysBookings(pid),
        ])
        const apptData = ar.value || []
        const bookData = br.value || []
        const merged = [
          ...apptData.map(a => ({ id: a.id, time: a.slot_time, name: a.patient_name, label: a.reason || 'General' })),
          ...bookData.map(b => ({ id: b.id, time: b.appointment_time, name: b.patient_name, label: (b.reason || 'General') + ' 📅', isBooked: true })),
        ].sort((a, b) => (a.time || '').localeCompare(b.time || ''))
        setAppts(merged)
      } catch {}
    }
    load()
  }, [])

  if (!appts.length) return null

  return (
    <div style={{ margin:'1rem 1rem 0', background:'white', borderRadius:12, border:'1px solid #BFDBFE', padding:'.875rem 1rem' }}>
      <div style={{ fontSize:'.75rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#1D4ED8', marginBottom:'.5rem' }}>Today's appointments</div>
      <div style={{ display:'flex', flexDirection:'column', gap:'.375rem' }}>
        {appts.map(a => (
          <div key={a.id} style={{ display:'flex', justifyContent:'space-between', alignItems:'center', fontSize:'.8125rem', gap:'.5rem' }}>
            <span style={{ fontWeight:600, color:NAVY, flex:1, minWidth:0, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{a.time?.slice(0,5)} — {a.name}</span>
            <span style={{ color:'#6B7280', flexShrink:0 }}>{a.label}</span>
            {a.isBooked && (
              <Link to={`/booking/join/${a.id}`} style={{ color:TEAL, fontSize:'.75rem', fontWeight:700, textDecoration:'none', background:'#EFF9F9', border:`1px solid ${TEAL}`, padding:'3px 8px', borderRadius:6, flexShrink:0, whiteSpace:'nowrap' }}>Start →</Link>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

// ── Handover notes banner ─────────────────────────────────────────────────────

function HandoverBanner() {
  const [notes, setNotes] = useState([])
  const [dismissed, setDismissed] = useState([])

  useEffect(() => {
    apiFetch('/api/handover?action=get')
      .then(r => r.json())
      .then(d => setNotes(d.notes || []))
      .catch(() => {})
  }, [])

  async function acknowledge(noteId) {
    const pid = sessionStorage.getItem('providerId')
    await apiFetch('/api/handover', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'acknowledge', id: noteId, providerId: pid })
    }).catch(() => {})
    setDismissed(d => [...d, noteId])
  }

  const visible = notes.filter(n => !dismissed.includes(n.id))
  if (!visible.length) return null

  return (
    <div style={{ margin:'1rem 1rem 0', borderRadius:12, overflow:'hidden', border:'1px solid #FDE68A' }}>
      <div style={{ background:'#FEF3C7', padding:'.5rem .875rem', display:'flex', alignItems:'center', gap:'.5rem' }}>
        <span style={{ fontSize:'.75rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#92400E' }}>📋 Handover notes</span>
      </div>
      {visible.map(n => (
        <div key={n.id} style={{ background:'white', borderTop:'1px solid #FDE68A', padding:'.75rem .875rem', display:'flex', alignItems:'flex-start', gap:'.75rem' }}>
          <div style={{ flex:1 }}>
            <div style={{ fontSize:'.75rem', color:'#92400E', fontWeight:600, marginBottom:2 }}>{n.provider_name} · {new Date(n.created_at).toLocaleTimeString('en-NZ',{hour:'2-digit',minute:'2-digit'})}</div>
            <div style={{ fontSize:'.875rem', color:'#374151', lineHeight:1.5 }}>{n.content}</div>
          </div>
          <button onClick={() => acknowledge(n.id)}
            style={{ background:'#FEF3C7', border:'1px solid #FDE68A', color:'#92400E', borderRadius:8, padding:'4px 8px', fontSize:'.75rem', fontWeight:600, cursor:'pointer', whiteSpace:'nowrap', flexShrink:0 }}>
            Acknowledged ✓
          </button>
        </div>
      ))}
    </div>
  )
}

// ── Tasks tab ─────────────────────────────────────────────────────────────────
// Admin-created follow-ups (represcribe_request, review_result, countersign_referral,
// patient_callback, other). Shows my assigned open tasks + the unassigned pool.
// Click a row → navigate to the parent consult's chart with ?task=<id>; the chart
// page handles auto-claim + banner + "Mark complete".

const TASK_TYPE_LABEL = {
  represcribe_request:   'Represcribe',
  review_result:         'Review result',
  countersign_referral:  'Countersign',
  patient_callback:      'Callback',
  other:                 'Other',
}

function fmtTaskAge(ts) {
  if (!ts) return ''
  const mins = Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 60000))
  if (mins < 60)   return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24)    return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  if (days < 7)    return `${days}d ago`
  return new Date(ts).toLocaleDateString('en-NZ', { day:'numeric', month:'short' })
}

function TasksTab({ setTasksBadge, navigate }) {
  const [tasks, setTasks] = useState([])
  const [loading, setLoading] = useState(true)
  const providerId = sessionStorage.getItem('providerId')

  const load = useCallback(async () => {
    try {
      const { providerTasksApi } = await import('../../lib/supabase')
      const rows = await providerTasksApi.list({ scope: 'mine' })
      // Keep only actionable rows (not completed/cancelled); server returns
      // my-assigned + unassigned-pending via scope=mine.
      const open = (rows || []).filter(t => t.status === 'pending' || t.status === 'in_progress')
      setTasks(open)
      setTasksBadge?.(open.length)
    } catch {
      setTasks([])
      setTasksBadge?.(0)
    } finally {
      setLoading(false)
    }
  }, [setTasksBadge])

  useEffect(() => {
    load()
    const iv = setInterval(load, 30000)
    return () => clearInterval(iv)
  }, [load])

  const mine = tasks.filter(t => t.assigned_to === providerId)
  const open = tasks.filter(t => !t.assigned_to)

  if (loading) return <div style={{ textAlign:'center', padding:'4rem' }}><div className="spinner" style={{ borderColor:'rgba(11,110,118,.2)', borderTopColor:TEAL }} /></div>

  if (!tasks.length) return (
    <div style={{ textAlign:'center', padding:'4rem 2rem', fontFamily:FF }}>
      <div style={{ fontSize:'3rem', marginBottom:'1rem' }}>📋</div>
      <div style={{ fontWeight:700, color:NAVY, fontSize:'1.125rem', marginBottom:'.5rem' }}>No tasks</div>
      <div style={{ color:'#6B7280', fontSize:'.9375rem' }}>Follow-ups from admin appear here</div>
    </div>
  )

  function openTask(t) {
    if (!t.parent_consultation_id) return
    navigate(`/clinician/patient/${t.parent_consultation_id}?task=${t.id}`)
  }

  const Section = ({ title, rows, emptyNote }) => (
    <div style={{ marginBottom:'1.25rem' }}>
      <div style={{ fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.05em', marginBottom:'.5rem', padding:'0 .25rem' }}>
        {title} {rows.length > 0 && <span style={{ color:'#9CA3AF' }}>· {rows.length}</span>}
      </div>
      {rows.length === 0 ? (
        <div style={{ fontSize:'.8125rem', color:'#9CA3AF', padding:'.5rem .75rem', fontStyle:'italic' }}>{emptyNote}</div>
      ) : rows.map(t => {
        const urgent = t.priority === 'urgent'
        const name = `${t.patient_first_name || ''} ${t.patient_last_name || ''}`.trim() || 'Patient'
        return (
          <div key={t.id}
            onClick={() => openTask(t)}
            style={{
              background:'white', borderRadius:14,
              border:`1px solid ${urgent ? '#FCA5A5' : '#E2E8F0'}`,
              borderLeft:`4px solid ${urgent ? '#DC2626' : TEAL}`,
              padding:'.875rem 1rem', marginBottom:'.625rem',
              cursor:'pointer', display:'flex', gap:'.75rem', alignItems:'flex-start',
            }}>
            <div style={{ flex:1, minWidth:0 }}>
              <div style={{ display:'flex', alignItems:'baseline', gap:8, marginBottom:4, flexWrap:'wrap' }}>
                <span style={{ background: urgent ? '#FEE2E2' : '#E0F2F1', color: urgent ? '#991B1B' : TEAL, fontSize:'.625rem', fontWeight:700, padding:'2px 7px', borderRadius:99 }}>
                  {TASK_TYPE_LABEL[t.task_type] || t.task_type}
                </span>
                {urgent && <span style={{ background:'#DC2626', color:'white', fontSize:'.625rem', fontWeight:700, padding:'2px 7px', borderRadius:99 }}>URGENT</span>}
                {t.status === 'in_progress' && <span style={{ background:'#EDE9FE', color:'#5B21B6', fontSize:'.625rem', fontWeight:700, padding:'2px 7px', borderRadius:99 }}>IN PROGRESS</span>}
                <span style={{ color:'#9CA3AF', fontSize:'.6875rem', marginLeft:'auto' }}>{fmtTaskAge(t.created_at)}</span>
              </div>
              <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem', marginBottom:2 }}>
                {t.title}
              </div>
              <div style={{ fontSize:'.8125rem', color:'#374151' }}>
                {name}{t.patient_nhi ? ` · ${t.patient_nhi}` : ''}
              </div>
              {t.body && (
                <div style={{ fontSize:'.8125rem', color:'#6B7280', marginTop:4, lineHeight:1.5, overflow:'hidden', textOverflow:'ellipsis', display:'-webkit-box', WebkitLineClamp:2, WebkitBoxOrient:'vertical' }}>
                  {t.body}
                </div>
              )}
            </div>
            <div style={{ color:TEAL, fontSize:'1.125rem', flexShrink:0, alignSelf:'center' }}>→</div>
          </div>
        )
      })}
    </div>
  )

  return (
    <div style={{ padding:'1rem', fontFamily:FF }}>
      <Section title="Your tasks" rows={mine} emptyNote="Nothing assigned to you right now." />
      <Section title="Open pool" rows={open} emptyNote="No unassigned tasks. Open ones you claim move to Your tasks." />
    </div>
  )
}

// ── Queue tab ─────────────────────────────────────────────────────────────────

const TH = { fontSize:'.6875rem', fontWeight:700, color:'#374151', padding:'.625rem .75rem', textAlign:'left', whiteSpace:'nowrap', background:'#F9FAFB', borderBottom:'1px solid #E2E8F0' }
// minWidth: 0 forces grid cells to honour their track budget (1.5fr etc).
// Without it CSS grid defaults to min-width: auto which equals the intrinsic
// min-width of the content; an unbroken long string (HNZ test persona
// ZBE4905 "GivenVeryVeryLong...Surname") then expands past the track and
// pushes the other columns off-screen. 2026-12-03.
const TD = { padding:'.75rem .75rem', verticalAlign:'middle', minWidth: 0 }

// Live-updating presence pill for the queue card. Reads in_waiting_room_at
// and last_seen_at straight off the consult row and re-renders every 15s so
// the "last seen Xs ago" number stays accurate without re-fetching the queue.
// Hidden on in-progress / completed / no-answer rows - presence only makes
// sense for rows a provider might still click to start a call on.
function PresencePill({ consult }) {
  const [, setTick] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setTick(t => t + 1), 15000)
    return () => clearInterval(id)
  }, [])
  if (!consult) return null
  const status = String(consult.status || '')
  // Rows that have moved past the queue pickup phase. in_progress is live, the
  // others are terminal. Hiding keeps the row tidy and avoids a stale pill
  // suggesting "not yet joined" on a row that's already finished.
  if (['in_progress', 'complete', 'completed', 'cancelled', 'dismissed', 'no_answer', 'no_show', 'expired'].includes(status)) {
    return null
  }
  const presence = getPatientPresence(consult)
  return (
    <span style={presencePillStyle(presence.status)} title={presenceLabel(presence)}>
      {presence.status === 'in_waiting_room' ? '🟢' : presence.status === 'joined_but_stale' ? '🟡' : '⚪'}
      {' '}
      {presenceLabel(presence)}
    </span>
  )
}

function QueueTab({ consultations, loading, starting, onStart, onDismiss, navigate }) {
  const [now, setNow]             = useState(Date.now())
  const [dismissTarget, setDismissTarget] = useState(null)
  const [dismissing, setDismissing]       = useState(false)
  // Narrow-viewport flag. The desktop table needs ~680px to look right;
  // below that we stack each row as a card so nothing overflows off-screen.
  const [isNarrow, setIsNarrow] = useState(() =>
    typeof window !== 'undefined' && window.innerWidth < 720
  )
  const currentProviderId = sessionStorage.getItem('providerId')

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    const onResize = () => setIsNarrow(window.innerWidth < 720)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const queue = [...consultations].sort((a, b) => new Date(a.created_at) - new Date(b.created_at))

  if (loading) return <div style={{ textAlign:'center', padding:'4rem' }}><div className="spinner" style={{ borderColor:'rgba(11,110,118,.2)', borderTopColor:TEAL }} /></div>

  if (!queue.length) return (
    <>
      <HandoverBanner />
      <TodayAppointments />
      <div style={{ textAlign:'center', padding:'4rem 2rem', fontFamily:FF }}>
        <div style={{ fontSize:'3rem', marginBottom:'1rem' }}>✓</div>
        <div style={{ fontWeight:700, color:NAVY, fontSize:'1.125rem', marginBottom:'.5rem' }}>Queue is clear</div>
        <div style={{ color:'#6B7280', fontSize:'.9375rem' }}>New patients will appear here</div>
      </div>
    </>
  )

  const COLS = '44px 1.5fr 1.8fr 1.1fr 1.6fr 100px 72px'

  // ── Narrow-viewport (mobile) card layout ──────────────────────────────────
  if (isNarrow) return (
    <div>
      <HandoverBanner />
      <TodayAppointments />
      <div style={{ padding:'.75rem', fontFamily:FF, display:'flex', flexDirection:'column', gap:'.625rem' }}>
        {queue.map(c => {
          const isLocked   = c.provider_id && c.provider_id !== currentProviderId
          // "Scanning" gate: provider previously initiated the vitals capture
          // flow. In that state the queue row is not clickable — you don't want
          // to interrupt a running scan. Plain 'waiting' means the patient is
          // ready in the queue (either fresh consult or post-cooldown retry)
          // and the row MUST stay clickable.
          const isScanning = c.status === 'vitals_requested'
          const isBlocked  = isLocked || isScanning
          const buf = bufferInfo(c, now)
          const sta = queueStatus(c, now)
          const tb  = TYPE_BADGE[c.consultation_type || 'video'] || TYPE_BADGE.video
          const isCalling = starting === c.id
          // Repeat Rx: patient-initiated refill. Smaller surface — no vitals
          // gate, no video pre-check, just "Review & Prescribe". We append
          // ?action=repeat_rx so the chart auto-opens PrescribeModal with the
          // requested meds prefilled.
          const isRepeatRx = c.consultation_type === 'repeat_rx'
          const patientHref = isRepeatRx
            ? `/clinician/patient/${c.id}?action=repeat_rx`
            : `/clinician/patient/${c.id}`
          const requestedDrugs = isRepeatRx ? repeatRxDrugNames(c) : []
          const complaint = (c.chief_complaint || '').length > 60
            ? c.chief_complaint.slice(0, 60) + '…'
            : c.chief_complaint

          return (
            <div
              key={c.id}
              onClick={() => { if (!isBlocked) navigate(patientHref) }}
              title={isScanning ? 'Patient completing vitals scan' : isLocked ? 'Being reviewed by another provider' : undefined}
              style={{
                border: isRepeatRx ? '1px solid #FBBF24' : '1px solid #E2E8F0',
                borderRadius:12, background:isLocked ? '#F3F4F6' : 'white',
                padding: isRepeatRx ? '.625rem .75rem' : '.75rem',
                cursor: isBlocked ? 'not-allowed' : 'pointer',
                opacity: isBlocked ? 0.6 : 1, display:'flex', gap:'.75rem', alignItems:'flex-start',
              }}
            >
              <div style={{ width:40, height:40, borderRadius:10, background: isScanning ? '#FEF3C7' : tb.bg, display:'flex', alignItems:'center', justifyContent:'center', fontSize:'1.25rem', flexShrink:0 }}>
                {isScanning ? '📸' : tb.icon}
              </div>
              <div style={{ flex:1, minWidth:0 }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'baseline', gap:8 }}>
                  <div style={{ fontWeight:600, color:NAVY, fontSize:'.9375rem', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                    {c.patient_first_name} {c.patient_last_name}
                  </div>
                  <span style={{ background:sta.bg, color:sta.color, fontSize:'.625rem', fontWeight:700, padding:'3px 7px', borderRadius:99, whiteSpace:'nowrap', flexShrink:0 }}>
                    {isCalling ? 'Calling…' : sta.label}
                  </span>
                </div>
                {isRepeatRx && requestedDrugs.length > 0 && (
                  <div style={{ fontSize:'.8125rem', color:'#92400E', marginTop:2, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                    <span style={{ fontWeight:600 }}>Requested:</span> {requestedDrugs.join(', ')}
                  </div>
                )}
                {!isRepeatRx && c.chief_complaint && (
                  <div style={{ fontSize:'.8125rem', color:'#374151', fontStyle:'italic', marginTop:2, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                    {complaint}
                  </div>
                )}
                <div style={{ display:'flex', gap:6, marginTop:6, alignItems:'center', flexWrap:'wrap' }}>
                  <span style={{ background:buf.bg, color:buf.color, fontSize:'.625rem', fontWeight:700, padding:'2px 6px', borderRadius:99, whiteSpace:'nowrap' }}>
                    {buf.label}
                  </span>
                  {!isRepeatRx && <PresencePill consult={c} />}
                  {c.acc_eligible === 'yes' && (
                    <span style={{ background:'#D4EEF0', color:TEAL, fontSize:'.5625rem', fontWeight:700, padding:'2px 6px', borderRadius:99 }}>ACC</span>
                  )}
                  {c.patient_allergies && !['none','no','nkda','nil','no known allergies','no allergies','n/a'].includes(c.patient_allergies.toLowerCase().trim()) && (
                    <span style={{ color:'#DC2626', fontSize:'.625rem', fontWeight:700 }}>⚠ Allergy</span>
                  )}
                  <span style={{ marginLeft:'auto', fontSize:'.6875rem', color:'#6B7280', whiteSpace:'nowrap' }}>
                    {fmtEnteredAt(c.created_at)}
                  </span>
                </div>
                {!isScanning && !isLocked && (
                  <div style={{ display:'flex', gap:6, marginTop:8 }}>
                    {isRepeatRx ? (
                      <button onClick={e => { e.stopPropagation(); navigate(patientHref) }}
                        style={{ flex:1, background:'#FFFBEB', border:'1.5px solid #FBBF24', borderRadius:8, padding:'6px 10px', fontSize:'.75rem', fontWeight:700, color:'#92400E', cursor:'pointer' }}>
                        💊 Review &amp; Prescribe
                      </button>
                    ) : (
                      <button onClick={e => { e.stopPropagation(); navigate(patientHref) }}
                        style={{ flex:1, background:'white', border:'1.5px solid #E2E8F0', borderRadius:8, padding:'6px 10px', fontSize:'.75rem', fontWeight:600, color:'#374151', cursor:'pointer' }}>
                        👁 View
                      </button>
                    )}
                    <button onClick={e => { e.stopPropagation(); setDismissTarget(c) }}
                      style={{ background:'white', border:'1.5px solid #FCA5A5', borderRadius:8, padding:'6px 10px', fontSize:'.75rem', fontWeight:600, color:'#B91C1C', cursor:'pointer' }}>
                      Dismiss
                    </button>
                  </div>
                )}
              </div>
            </div>
          )
        })}
        <div style={{ fontSize:'.6875rem', color:'#9CA3AF', textAlign:'center', marginTop:'.25rem' }}>
          {queue.length} patient{queue.length !== 1 ? 's' : ''} in queue · Tap a card to open
        </div>
      </div>

      {/* Dismiss confirmation modal — same JSX as the desktop layout uses below */}
      {dismissTarget && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,.5)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:1000, padding:'1rem' }}
          onClick={e => { if (e.target === e.currentTarget) setDismissTarget(null) }}>
          <div style={{ background:'white', borderRadius:14, maxWidth:400, width:'100%', padding:'1.25rem', fontFamily:FF }}>
            <div style={{ fontSize:'1.0625rem', fontWeight:700, color:NAVY, marginBottom:'.5rem' }}>Dismiss {dismissTarget.patient_first_name} {dismissTarget.patient_last_name}?</div>
            <div style={{ fontSize:'.875rem', color:'#4B5563', lineHeight:1.5, marginBottom:'1rem' }}>
              They will be removed from the queue. <strong>No charge will be applied</strong> and they'll receive an email letting them know.
            </div>
            <div style={{ display:'flex', gap:'.5rem' }}>
              <button onClick={() => setDismissTarget(null)}
                style={{ flex:1, background:'#F1F5F9', color:NAVY, border:'none', borderRadius:8, padding:'.625rem', fontWeight:700, cursor:'pointer', fontFamily:FF }}>Cancel</button>
              <button disabled={dismissing}
                onClick={async () => { setDismissing(true); await onDismiss(dismissTarget); setDismissing(false); setDismissTarget(null) }}
                style={{ flex:1, background:'#DC2626', color:'white', border:'none', borderRadius:8, padding:'.625rem', fontWeight:700, cursor:dismissing?'wait':'pointer', fontFamily:FF, opacity:dismissing?.7:1 }}>
                {dismissing ? 'Dismissing…' : 'Dismiss'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )

  return (
    <div>
      <HandoverBanner />
      <TodayAppointments />
      <div style={{ padding:'1rem', overflowX:'auto' }}>
        <div style={{ minWidth:680, borderRadius:14, overflow:'hidden', border:'1px solid #E2E8F0', background:'white', fontFamily:FF }}>

          {/* Header */}
          <div style={{ display:'grid', gridTemplateColumns:COLS }}>
            {['','Patient','Date / Time','Buffer','Main Complaint','Status',''].map((h, i) => (
              <div key={i} style={{ ...TH, textAlign: i === 0 ? 'center' : 'left' }}>{h}</div>
            ))}
          </div>

          {/* Rows */}
          {queue.map((c, i) => {
            const isLocked    = c.provider_id && c.provider_id !== currentProviderId
            // See note in mobile queue above — 'waiting' means ready in queue,
            // 'vitals_requested' means an in-progress scan.
            const isScanning  = c.status === 'vitals_requested'
            const isBlocked   = isLocked || isScanning
            const buf = bufferInfo(c, now)
            const sta = queueStatus(c, now)
            const tb  = TYPE_BADGE[c.consultation_type || 'video'] || TYPE_BADGE.video
            const isLast = i === queue.length - 1
            const isCalling = starting === c.id
            // Repeat Rx row — same anchor behaviour as the mobile card: deep
            // link to the chart with ?action=repeat_rx so PrescribeModal
            // auto-opens with the patient's requested medications prefilled.
            const isRepeatRx  = c.consultation_type === 'repeat_rx'
            const patientHref = isRepeatRx
              ? `/clinician/patient/${c.id}?action=repeat_rx`
              : `/clinician/patient/${c.id}`
            const requestedDrugs = isRepeatRx ? repeatRxDrugNames(c) : []
            const complaint = (c.chief_complaint || '').length > 20
              ? c.chief_complaint.slice(0, 20) + '…'
              : c.chief_complaint

            return (
              <div
                key={c.id}
                onClick={() => { if (!isBlocked) navigate(patientHref) }}
                title={isScanning ? 'Patient completing vitals scan' : isLocked ? 'Being reviewed by another provider' : undefined}
                style={{
                  display:'grid', gridTemplateColumns:COLS,
                  borderBottom: isLast ? 'none' : '1px solid #F3F4F6',
                  cursor: isBlocked ? 'not-allowed' : 'pointer',
                  background: isLocked ? '#F3F4F6' : 'white',
                  opacity: isBlocked ? 0.55 : 1,
                  transition:'background .1s, opacity .15s',
                  alignItems:'center',
                }}
                onMouseEnter={e => { if (!isBlocked) e.currentTarget.style.background='#F0F9FA' }}
                onMouseLeave={e => { e.currentTarget.style.background = isLocked ? '#F3F4F6' : 'white' }}
              >
                {/* Type icon — shows 📸 when scanning */}
                <div style={{ ...TD, display:'flex', justifyContent:'center' }}>
                  <div style={{ width:40, height:40, borderRadius:10, background: isScanning ? '#FEF3C7' : tb.bg, display:'flex', alignItems:'center', justifyContent:'center', fontSize:'1.25rem', flexShrink:0 }}>
                    {isScanning ? '📸' : tb.icon}
                  </div>
                </div>

                {/* Patient name */}
                <div style={TD}>
                  <div style={{ fontWeight:600, color:NAVY, fontSize:'.9375rem', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                    {c.patient_first_name} {c.patient_last_name}
                  </div>
                  <div style={{ display:'flex', gap:4, marginTop:3, flexWrap:'wrap' }}>
                    {c.acc_eligible==='yes' && (
                      <span style={{ background:'#D4EEF0', color:TEAL, fontSize:'.5625rem', fontWeight:700, padding:'1px 5px', borderRadius:99, whiteSpace:'nowrap' }}>ACC</span>
                    )}
                  </div>
                </div>

                {/* Date/time */}
                <div style={TD}>
                  <div style={{ fontSize:'.75rem', color:'#374151', lineHeight:1.5, whiteSpace:'nowrap' }}>{fmtEnteredAt(c.created_at)}</div>
                </div>

                {/* Buffer + presence */}
                <div style={TD}>
                  <div style={{ display:'flex', flexDirection:'column', gap:4, alignItems:'flex-start' }}>
                    <span style={{ background:buf.bg, color:buf.color, fontSize:'.6875rem', fontWeight:700, padding:'4px 8px', borderRadius:99, whiteSpace:'nowrap', display:'inline-block' }}>
                      {buf.label}
                    </span>
                    <PresencePill consult={c} />
                  </div>
                </div>

                {/* Complaint — or requested drugs for repeat_rx */}
                <div style={TD}>
                  {isRepeatRx ? (
                    <div style={{ fontSize:'.8125rem', color:'#92400E', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }} title={requestedDrugs.join(', ')}>
                      <span style={{ fontWeight:600 }}>Requested:</span> {requestedDrugs.join(', ') || '—'}
                    </div>
                  ) : (
                    <div style={{ fontSize:'.875rem', color:'#374151', fontStyle:'italic', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }} title={c.chief_complaint}>
                      {complaint}
                    </div>
                  )}
                  {c.patient_allergies && !['none','no','nkda','nil','no known allergies','no allergies','n/a'].includes(c.patient_allergies.toLowerCase().trim()) && (
                    <div style={{ fontSize:'.625rem', color:'#DC2626', fontWeight:700, marginTop:2 }}>⚠ Allergy</div>
                  )}
                </div>

                {/* Status */}
                <div style={{ ...TD, paddingRight:'.5rem' }}>
                  <span style={{ background:sta.bg, color:sta.color, fontSize:'.6875rem', fontWeight:700, padding:'4px 8px', borderRadius:99, whiteSpace:'nowrap', display:'inline-block' }}>
                    {isCalling ? 'Calling…' : sta.label}
                  </span>
                </div>

                {/* Actions */}
                <div style={{ ...TD, display:'flex', gap:4, justifyContent:'flex-end', paddingRight:'.875rem' }}>
                  {!isBlocked && isRepeatRx && (
                    <button
                      onClick={e => { e.stopPropagation(); navigate(patientHref) }}
                      title="Review & Prescribe"
                      style={{ background:'#FFFBEB', border:'1.5px solid #FBBF24', borderRadius:8, padding:'0 10px', height:32, fontSize:'.6875rem', fontWeight:700, color:'#92400E', cursor:'pointer', whiteSpace:'nowrap', fontFamily:FF }}
                    >💊 Review</button>
                  )}
                  {!isBlocked && !isRepeatRx && (
                    <button
                      onClick={e => { e.stopPropagation(); navigate(patientHref) }}
                      title="View patient"
                      style={{ background:'none', border:'1.5px solid #E2E8F0', borderRadius:8, width:32, height:32, display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', fontSize:'1rem', color:'#6B7280' }}
                    >👁</button>
                  )}
                  {!isScanning && !isLocked && (
                    <button
                      onClick={e => { e.stopPropagation(); setDismissTarget(c) }}
                      title="Dismiss patient"
                      style={{ background:'none', border:'1.5px solid #E2E8F0', borderRadius:8, width:32, height:32, display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', fontSize:'.875rem', color:'#9CA3AF' }}
                    >✕</button>
                  )}
                </div>
              </div>
            )
          })}
        </div>

        <div style={{ textAlign:'center', padding:'.625rem 0 .25rem', fontSize:'.75rem', color:'#9CA3AF' }}>
          {queue.length} patient{queue.length !== 1 ? 's' : ''} in queue · Click a row to view
        </div>
      </div>

      {/* Dismiss confirmation modal */}
      {dismissTarget && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,.5)', zIndex:500, display:'flex', alignItems:'flex-end', justifyContent:'center', padding:'0 0 calc(env(safe-area-inset-bottom) + .5rem)' }}
          onClick={e => { if (e.target === e.currentTarget) setDismissTarget(null) }}>
          <div style={{ background:'white', borderRadius:'20px 20px 0 0', padding:'1.5rem 1.25rem', width:'100%', maxWidth:480, fontFamily:FF }}>
            <div style={{ fontWeight:700, fontSize:'1.0625rem', color:NAVY, marginBottom:'.5rem' }}>
              Dismiss {dismissTarget.patient_first_name} {dismissTarget.patient_last_name}?
            </div>
            <div style={{ fontSize:'.875rem', color:'#6B7280', marginBottom:'1.25rem', lineHeight:1.6 }}>
              They will be removed from the queue. <strong>No charge will be applied</strong> and they'll receive an email letting them know.
            </div>
            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.75rem' }}>
              <button onClick={() => setDismissTarget(null)}
                style={{ background:'white', border:'1.5px solid #D1D5DB', color:'#374151', borderRadius:12, padding:'13px', fontWeight:600, fontSize:'.9375rem', cursor:'pointer', fontFamily:FF }}>
                Cancel
              </button>
              <button
                disabled={dismissing}
                onClick={async () => {
                  setDismissing(true)
                  await onDismiss(dismissTarget)
                  setDismissTarget(null)
                  setDismissing(false)
                }}
                style={{ background:'#DC2626', color:'white', border:'none', borderRadius:12, padding:'13px', fontWeight:700, fontSize:'.9375rem', cursor: dismissing ? 'not-allowed' : 'pointer', fontFamily:FF, opacity: dismissing ? .7 : 1 }}
              >
                {dismissing ? 'Dismissing…' : 'Dismiss patient'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Response templates ────────────────────────────────────────────────────────

const RESPONSE_TEMPLATES = [
  {
    label: 'URTI',
    text: 'Based on your symptoms, this appears consistent with an upper respiratory tract infection (URTI), which is most likely viral. Antibiotics won\'t help here. I recommend rest, staying well hydrated, and paracetamol or ibuprofen for fever and discomfort. Most URTIs resolve within 7–10 days. Please seek care if your symptoms worsen significantly, you develop shortness of breath, a high fever (over 39°C), or your symptoms persist beyond 2 weeks.',
  },
  {
    label: 'UTI',
    text: 'Your symptoms are consistent with an uncomplicated urinary tract infection. I\'m prescribing trimethoprim 300mg at night for 3 nights — please fill this at your pharmacy. Drink plenty of water throughout the day. If symptoms worsen, you develop fever or flank pain, or if you\'re not improving after 2–3 days, please seek further medical attention.',
  },
  {
    label: 'Repeat Rx',
    text: 'I\'ve reviewed your medication history and am happy to issue a repeat prescription. This will be sent to your nominated pharmacy. Please continue as previously prescribed. It would be worth booking a regular medication review to ensure everything remains appropriate for you.',
  },
  {
    label: 'Medical cert',
    text: 'Based on your symptoms, I can confirm you are unfit for work from today. I recommend rest and a gradual return to normal activities as you feel able. If your symptoms are not improving or you need a further certificate, please consult us again.',
  },
  {
    label: 'Reassurance',
    text: 'Based on the information you\'ve provided, your symptoms do not appear to indicate anything serious at this stage. I\'d recommend monitoring how you feel over the next few days with rest and over-the-counter relief if needed. Please get in touch if your symptoms worsen, change, or you remain concerned — we\'re here to help.',
  },
]

// ── Messages tab ──────────────────────────────────────────────────────────────

function fmtDeadline(iso) {
  if (!iso) return null
  const TZ = 'Pacific/Auckland'
  const dl  = new Date(iso)
  const t   = dl.toLocaleTimeString('en-NZ', { timeZone: TZ, hour: '2-digit', minute: '2-digit' })
  const dlDay  = dl.toLocaleDateString('en-CA', { timeZone: TZ }) // YYYY-MM-DD
  const nowDay = new Date().toLocaleDateString('en-CA', { timeZone: TZ })
  const tomDay = new Date(Date.now() + 86400000).toLocaleDateString('en-CA', { timeZone: TZ })
  if (dlDay === nowDay) return `by ${t} today`
  if (dlDay === tomDay) return `by ${t} tomorrow`
  return `by ${t} ${dl.toLocaleDateString('en-NZ', { timeZone: TZ, weekday: 'short' })}`
}

function AppointmentsTab({ appointments, loading, navigate }) {
  const fmtSlot = (iso) => {
    if (!iso) return ''
    try {
      return new Date(iso).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
    } catch { return iso }
  }
  // Appointments tab shows upcoming + in-progress scheduled GP consults
  // only. Completed ones go to the normal chart view. The 10-min admit
  // lead is enforced on the server where it matters; here we show the
  // slot time plainly so the provider knows when to call.
  const now = Date.now()
  const sorted = [...(appointments || [])].sort((a, b) => {
    const ta = a.slot_start ? new Date(a.slot_start).getTime() : Infinity
    const tb = b.slot_start ? new Date(b.slot_start).getTime() : Infinity
    return ta - tb
  })
  if (loading) return <div style={{ textAlign:'center', padding:'4rem' }}><div className="spinner" style={{ borderColor:'rgba(11,110,118,.2)', borderTopColor:TEAL }} /></div>
  if (!sorted.length) return (
    <div style={{ textAlign:'center', padding:'4rem 2rem', fontFamily:FF }}>
      <div style={{ fontSize:'3rem', marginBottom:'1rem' }}>🗓</div>
      <div style={{ fontWeight:700, color:NAVY, fontSize:'1.125rem', marginBottom:'.5rem' }}>No appointments</div>
      <div style={{ color:'#6B7280', fontSize:'.875rem' }}>Scheduled GP appointments will appear here as patients book.</div>
    </div>
  )
  return (
    <div style={{ padding:'.75rem', fontFamily:FF, display:'flex', flexDirection:'column', gap:'.625rem' }}>
      {sorted.map(c => {
        const slotMs = c.slot_start ? new Date(c.slot_start).getTime() : null
        const isLive = c.status === 'in_progress' || (slotMs && slotMs - now <= 10 * 60 * 1000)
        return (
          <div key={c.id} onClick={() => navigate(`/clinician/patient/${c.id}`)}
            style={{ background:'white', border:'1px solid #E2E8F0', borderLeft:`4px solid ${TEAL}`, borderRadius:12, padding:'.75rem .9rem', cursor:'pointer', display:'flex', alignItems:'center', gap:'.75rem' }}>
            <div style={{ flex:1, minWidth:0 }}>
              <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>{c.patient_first_name} {c.patient_last_name}</div>
              <div style={{ color:'#6B7280', fontSize:'.75rem', marginTop:2 }}>{c.chief_complaint ? (c.chief_complaint.length > 60 ? c.chief_complaint.slice(0, 60) + '...' : c.chief_complaint) : 'Scheduled GP consult'}</div>
            </div>
            <div style={{ textAlign:'right' }}>
              <div style={{ color:TEAL, fontWeight:700, fontSize:'.8125rem' }}>{fmtSlot(c.slot_start)}</div>
              <div style={{ fontSize:'.6875rem', color:isLive ? '#DC2626' : '#9CA3AF', fontWeight:600, marginTop:2 }}>{isLive ? 'Ready to call' : c.status}</div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function MessagesTab({ msgBadge, setMsgBadge }) {
  const [notifications, setNotifications] = useState([])
  const [loading, setLoading]             = useState(true)
  const [busy, setBusy]                   = useState(null) // notification id currently actioning
  const [error, setError]                 = useState(null)
  const navigate                          = useNavigate()
  const providerId = sessionStorage.getItem('providerId')

  async function load() {
    try {
      // Server infers providerId from auth cookie; client no longer sends it
      // in the URL (task #563, ex-Blacklock hardening).
      const res = await apiFetch('/api/provider-notifications')
      const data = await res.json()
      // Hide already-resolved routed notifications (support tickets that have been actioned)
      const notifs = (data.notifications || []).filter(n => !n.resolved_at)
      setNotifications(notifs)
      const unread = notifs.filter(n => !n.is_read).length
      if (setMsgBadge) setMsgBadge(unread)
    } catch {} finally { setLoading(false) }
  }

  async function ticketAction(notif, kind) {
    if (!notif.context_id) return
    setBusy(notif.id); setError(null)
    try {
      const res = await apiFetch(`/api/patient-support?action=ticket_action&id=${notif.context_id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed')
      // Remove the notification locally so it disappears from the tab
      setNotifications(ns => ns.filter(n => n.id !== notif.id))
      setMsgBadge?.(prev => Math.max(0, (prev || 0) - (notif.is_read ? 0 : 1)))
      if (kind === 'handle_now' && notif.action_url) {
        navigate(notif.action_url)
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(null)
    }
  }

  async function markRead(id) {
    setNotifications(ns => ns.map(n => n.id === id ? { ...n, is_read: true } : n))
    setMsgBadge?.(prev => Math.max(0, (prev || 0) - 1))
    apiFetch('/api/provider-notifications', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    }).catch(() => {})
  }

  async function markAllRead() {
    setNotifications(ns => ns.map(n => ({ ...n, is_read: true })))
    setMsgBadge?.(0)
    apiFetch('/api/provider-notifications', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markAllRead: true }),
    }).catch(() => {})
  }

  useEffect(() => { load() }, [])

  if (loading) return <div style={{ textAlign: 'center', padding: '4rem' }}><div className="spinner" /></div>

  return (
    <div style={{ padding: '1rem', fontFamily: FF }}>
      {/* Shared cross-provider radiology-review queue — any active provider
          can sign off. Renders nothing when empty. Same component as the
          Queue tab / Admin Dashboard so state is consistent everywhere. */}
      <ImagingReviewsPending />

      {!notifications.length ? (
        <div style={{ textAlign: 'center', padding: '3rem 1.5rem' }}>
          <div style={{ fontSize: '3rem', marginBottom: '.75rem' }}>✉️</div>
          <div style={{ fontWeight: 700, color: NAVY, fontSize: '1.125rem', marginBottom: '.5rem' }}>No messages</div>
          <div style={{ color: '#6B7280', fontSize: '.9375rem' }}>Admin notifications will appear here</div>
        </div>
      ) : (
        <>
          {notifications.some(n => !n.is_read) && (
            <button onClick={markAllRead}
              style={{ display: 'block', marginLeft: 'auto', marginBottom: '.75rem', background: 'none', border: 'none', color: TEAL, fontSize: '.8125rem', fontWeight: 600, cursor: 'pointer', fontFamily: FF }}>
              Mark all read ✓
            </button>
          )}
          {error && (
            <div style={{ background: '#FEE2E2', border: '1px solid #FCA5A5', color: '#991B1B', padding: '.5rem .75rem', borderRadius: 8, fontSize: '.8125rem', marginBottom: '.75rem' }}>{error}</div>
          )}
          {notifications.map(n => {
            const isTicket = n.context_type === 'support_ticket'
            return (
            <div key={n.id} onClick={() => !n.is_read && markRead(n.id)}
              style={{ background: n.is_read ? 'white' : '#EFF9F9', borderRadius: 14, border: `1px solid ${n.is_read ? '#E2E8F0' : '#A7D4D8'}`, borderLeft: `4px solid ${n.is_pinned ? '#D97706' : n.is_read ? '#E2E8F0' : TEAL}`, padding: '1rem 1.25rem', marginBottom: '.75rem', cursor: n.is_read ? 'default' : 'pointer' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '.5rem', marginBottom: '.25rem' }}>
                <div style={{ fontWeight: n.is_read ? 600 : 700, fontSize: '.9375rem', color: NAVY }}>{n.subject}</div>
                <div style={{ display: 'flex', gap: '.375rem', flexShrink: 0 }}>
                  {isTicket && <span style={{ background: '#EDE9FE', color: '#5B21B6', fontSize: '.625rem', fontWeight: 700, padding: '2px 7px', borderRadius: 99 }}>PATIENT</span>}
                  {!n.is_read && <span style={{ background: TEAL, color: 'white', fontSize: '.625rem', fontWeight: 700, padding: '2px 7px', borderRadius: 99 }}>NEW</span>}
                  {n.is_pinned && <span style={{ background: '#FEF3C7', color: '#92400E', fontSize: '.625rem', fontWeight: 700, padding: '2px 7px', borderRadius: 99 }}>PINNED</span>}
                </div>
              </div>
              <div style={{ fontSize: '.75rem', color: '#9CA3AF', marginBottom: '.5rem' }}>
                {n.from_name} · {new Date(n.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </div>
              <div style={{ fontSize: '.875rem', color: '#374151', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{n.body}</div>
              {isTicket && (
                <div style={{ marginTop: '.875rem', display: 'flex', flexWrap: 'wrap', gap: '.5rem' }}>
                  <button
                    disabled={busy === n.id}
                    onClick={e => { e.stopPropagation(); ticketAction(n, 'handle_now') }}
                    style={{ background: TEAL, color: 'white', border: 'none', padding: '.5rem .875rem', borderRadius: 99, fontSize: '.8125rem', fontWeight: 700, cursor: busy === n.id ? 'wait' : 'pointer', fontFamily: FF }}>
                    Handle now (no charge) →
                  </button>
                  <button
                    disabled={busy === n.id}
                    onClick={e => { e.stopPropagation(); if (confirm('Create a new async consult in the queue? Patient may be billed the standard $25 async fee on sign-off.')) ticketAction(n, 'convert_to_consult') }}
                    style={{ background: 'white', color: NAVY, border: `1px solid ${NAVY}`, padding: '.5rem .875rem', borderRadius: 99, fontSize: '.8125rem', fontWeight: 700, cursor: busy === n.id ? 'wait' : 'pointer', fontFamily: FF }}>
                    Convert to async consult
                  </button>
                  <button
                    disabled={busy === n.id}
                    onClick={e => { e.stopPropagation(); ticketAction(n, 'bounce_to_admin') }}
                    style={{ background: 'transparent', color: '#6B7280', border: 'none', padding: '.5rem .5rem', fontSize: '.8125rem', fontWeight: 600, cursor: busy === n.id ? 'wait' : 'pointer', fontFamily: FF, textDecoration: 'underline' }}>
                    Not clinical — bounce to admin
                  </button>
                </div>
              )}
            </div>
            )
          })}
        </>
      )}
    </div>
  )
}


// ── PMS tab ───────────────────────────────────────────────────────────────────

const ACC_STATUS_COLOR = { submitted:'#D97706', simulated:'#6B7280', invoiced:'#2563EB', paid:'#059669', declined:'#DC2626', pending:'#9CA3AF' }
const ACC_STATUS_LABEL = { submitted:'Submitted', simulated:'Test', invoiced:'Invoiced', paid:'Paid', declined:'Declined', pending:'Pending' }

function PMSStat({ label, value, sub, color }) {
  return (
    <div style={{ background:'white', borderRadius:14, padding:'1rem', border:'1px solid #E2E8F0', textAlign:'center' }}>
      <div style={{ fontSize:'1.625rem', fontWeight:800, color:color||NAVY, lineHeight:1 }}>{value}</div>
      <div style={{ fontSize:'.6875rem', fontWeight:700, color:'#9CA3AF', textTransform:'uppercase', letterSpacing:'.04em', marginTop:4 }}>{label}</div>
      {sub && <div style={{ fontSize:'.6875rem', color:'#9CA3AF', marginTop:2 }}>{sub}</div>}
    </div>
  )
}

function PMSTab({ navigate }) {
  const [subTab, setSubTab]     = useState('overview')
  const [loading, setLoading]   = useState(true)
  const [data, setData]         = useState(null)
  const [pendingNotes, setPendingNotes] = useState([])
  const [completedNotes, setCompletedNotes] = useState([])
  const [notesTab, setNotesTab] = useState('pending')
  const providerId = sessionStorage.getItem('providerId') || ''

  async function load() {
    setLoading(true)
    try {
      const { getAccClaims, getRecentPrescriptionsList } = await import('../../lib/supabase')
      const nzNow      = new Date(new Date().toLocaleString('en-US', { timeZone:'Pacific/Auckland' }))
      const todayStart = new Date(nzNow.getFullYear(), nzNow.getMonth(), nzNow.getDate()).toISOString()

      const [todayRes, claimsRes, rxRes, pendingRes, completedRes] = await Promise.allSettled([
        getCompleteSince(todayStart),
        getAccClaims({ limit: 50 }),
        getRecentPrescriptionsList(30),
        getPendingNotes(),
        getCompletedNotes(),
      ])

      const today     = todayRes.status   === 'fulfilled' ? (todayRes.value  || []) : []
      const claims    = claimsRes.status  === 'fulfilled' ? (claimsRes.value || []) : []
      const rx        = rxRes.status      === 'fulfilled' ? (rxRes.value     || []) : []

      const claimsByStatus = claims.reduce((m,c) => { m[c.status]=(m[c.status]||0)+1; return m }, {})
      const outstandingCents = claims.filter(c=>['submitted','invoiced'].includes(c.status)).reduce((s,c)=>s+(c.amount_claimed||0),0)
      const paidCents        = claims.filter(c=>c.status==='paid').reduce((s,c)=>s+(c.amount_paid||0),0)
      const todayRevenue     = today.reduce((s,c)=>s+(c.payment_amount_nzd||0),0)

      setData({ today, claims, rx, claimsByStatus, outstandingCents, paidCents, todayRevenue })
      setPendingNotes(pendingRes.status   === 'fulfilled' ? (pendingRes.value   || []) : [])
      setCompletedNotes(completedRes.status === 'fulfilled' ? (completedRes.value || []) : [])
    } catch (e) { console.error(e) }
    setLoading(false)
  }

  useEffect(() => { load() }, [])

  if (loading) return (
    <div style={{ display:'flex', alignItems:'center', justifyContent:'center', padding:'4rem', gap:12, fontFamily:FF, color:'#9CA3AF' }}>
      <div style={{ width:20,height:20,border:'2px solid #D4EEF0',borderTopColor:TEAL,borderRadius:'50%',animation:'spin .8s linear infinite' }} />
      Loading…
</div>
  )

  const subTabs = [
    { id:'overview', label:'Overview' },
    { id:'notes',    label:`Notes${pendingNotes.length ? ` (${pendingNotes.length})` : ''}` },
    { id:'claims',   label:`ACC${(data?.claims||[]).length ? ` (${(data?.claims||[]).length})` : ''}` },
    { id:'rx',       label:`Rx${(data?.rx||[]).length ? ` (${(data?.rx||[]).length})` : ''}` },
  ]

  return (
    <div style={{ fontFamily:FF, minHeight:'100%' }}>
      {/* Sub-tab bar */}
      <div style={{ display:'flex', background:'white', borderBottom:'1px solid #E2E8F0', position:'sticky', top:0, zIndex:10 }}>
        {subTabs.map(t => (
          <button key={t.id} onClick={() => setSubTab(t.id)}
            style={{ flex:1, padding:'.75rem .25rem', background:'none', border:'none', borderBottom:`2px solid ${subTab===t.id?TEAL:'transparent'}`, color:subTab===t.id?TEAL:'#6B7280', fontFamily:FF, fontWeight:700, fontSize:'.75rem', cursor:'pointer' }}>
            {t.label}
          </button>
        ))}
      </div>

      <div style={{ padding:'1rem' }}>

        {/* ── OVERVIEW ──────────────────────────────────────────────────────── */}
        {subTab === 'overview' && (
          <>
            <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:'.625rem' }}>
              Today
            </div>
            <div style={{ display:'grid', gridTemplateColumns:'repeat(2,1fr)', gap:'.625rem', marginBottom:'1.25rem' }}>
              <PMSStat label="Consults"     value={data?.today?.length || 0} color={NAVY} />
              <PMSStat label="Revenue"      value={`$${((data?.todayRevenue||0)).toFixed(0)}`} color='#059669' />
              <PMSStat label="ACC claims"   value={data?.today?.filter(c=>c.is_acc)?.length || 0} color='#2563EB' />
              <PMSStat label="Pending notes" value={pendingNotes.length} color={pendingNotes.length>0?'#D97706':'#059669'} />
            </div>

            {pendingNotes.length > 0 && (
              <>
                <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#D97706', marginBottom:'.625rem' }}>
                  Pending notes ({pendingNotes.length})
                </div>
                {pendingNotes.slice(0,3).map(c => (
                  <div key={c.id} style={{ background:'white', borderRadius:14, border:'1px solid #E2E8F0', borderLeft:'4px solid #D97706', padding:'1rem 1.25rem', marginBottom:'.625rem', cursor:'pointer' }}
                    onClick={() => navigate(`/provider/notes/${c.id}`)}>
                    <div style={{ display:'flex', justifyContent:'space-between', marginBottom:4 }}>
                      <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>{c.patient_first_name} {c.patient_last_name}</div>
                      <span style={{ fontSize:'.75rem', color:'#9CA3AF' }}>{timeAgo(c.created_at)}</span>
                    </div>
                    <div style={{ fontSize:'.8125rem', color:'#6B7280', fontStyle:'italic', marginBottom:'.75rem' }}>{c.chief_complaint}</div>
                    <div style={{ fontSize:'.75rem', fontWeight:700, color:TEAL }}>Complete notes →</div>
                  </div>
                ))}
                {pendingNotes.length > 3 && (
                  <button onClick={() => setSubTab('notes')} style={{ width:'100%', background:'none', border:'1px dashed #E2E8F0', borderRadius:12, padding:'.75rem', color:'#9CA3AF', fontFamily:FF, fontSize:'.8125rem', cursor:'pointer', marginBottom:'1.25rem' }}>
                    + {pendingNotes.length - 3} more pending notes
                  </button>
                )}
              </>
            )}

            {(data?.claims||[]).length > 0 && (
              <>
                <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:'.625rem' }}>
                  ACC claims
                </div>
                <div style={{ background:'white', borderRadius:14, border:'1px solid #E2E8F0', padding:'1rem 1.25rem', marginBottom:'1.25rem' }}>
                  <div style={{ display:'flex', flexWrap:'wrap', gap:'.5rem', marginBottom:'.875rem' }}>
                    {Object.entries(data.claimsByStatus).map(([status, count]) => (
                      <span key={status} style={{ background:`${ACC_STATUS_COLOR[status]}18`, color:ACC_STATUS_COLOR[status]||'#6B7280', borderRadius:99, padding:'3px 10px', fontSize:'.75rem', fontWeight:700 }}>
                        {ACC_STATUS_LABEL[status]||status}: {count}
                      </span>
                    ))}
                  </div>
                  {data.outstandingCents > 0 && (
                    <div style={{ display:'flex', justifyContent:'space-between', fontSize:'.875rem' }}>
                      <span style={{ color:'#6B7280' }}>Outstanding</span>
                      <span style={{ fontWeight:700, color:NAVY }}>${(data.outstandingCents/100).toFixed(2)}</span>
                    </div>
                  )}
                  {data.paidCents > 0 && (
                    <div style={{ display:'flex', justifyContent:'space-between', fontSize:'.875rem', marginTop:4 }}>
                      <span style={{ color:'#6B7280' }}>Total received</span>
                      <span style={{ fontWeight:700, color:'#059669' }}>${(data.paidCents/100).toFixed(2)}</span>
                    </div>
                  )}
                </div>
              </>
            )}

            {data?.today?.length > 0 && (
              <>
                <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:'.625rem' }}>
                  Today's consultations
                </div>
                {data.today.map(c => (
                  <div key={c.id} onClick={() => navigate(`/provider/notes/${c.id}`)}
                    style={{ background:'white', borderRadius:14, border:'1px solid #E2E8F0', borderLeft:`4px solid ${c.is_acc?'#2563EB':'#059669'}`, padding:'1rem 1.25rem', marginBottom:'.625rem', cursor:'pointer' }}>
                    <div style={{ display:'flex', justifyContent:'space-between', marginBottom:3 }}>
                      <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>{c.patient_first_name} {c.patient_last_name}</div>
                      <div style={{ display:'flex', gap:4 }}>
                        {c.is_acc && <span style={{ background:'#DBEAFE', color:'#1D4ED8', fontSize:'.625rem', fontWeight:700, padding:'2px 6px', borderRadius:99 }}>ACC</span>}
                        {c.acc_claim_number && <span style={{ background:'#D1FAE5', color:'#065F46', fontSize:'.625rem', fontWeight:700, padding:'2px 6px', borderRadius:99 }}>✓ Claim</span>}
                      </div>
                    </div>
                    <div style={{ fontSize:'.8125rem', color:'#6B7280', fontStyle:'italic' }}>{c.chief_complaint}</div>
                    {c.acc_claim_number && <div style={{ fontSize:'.75rem', color:'#059669', marginTop:3 }}>Claim: {c.acc_claim_number}</div>}
                  </div>
                ))}
              </>
            )}

            {!data?.today?.length && !pendingNotes.length && (
              <div style={{ textAlign:'center', padding:'3rem 1.5rem' }}>
                <div style={{ fontSize:'3rem', marginBottom:'.75rem' }}>📊</div>
                <div style={{ fontWeight:700, color:NAVY, fontSize:'1.125rem', marginBottom:'.5rem' }}>PMS ready</div>
                <div style={{ color:'#6B7280', fontSize:'.875rem' }}>Activity from today's consultations will appear here</div>
              </div>
            )}
          </>
        )}

        {/* ── NOTES ─────────────────────────────────────────────────────────── */}
        {subTab === 'notes' && (
          <>
            <div style={{ display:'flex', gap:8, marginBottom:'1rem' }}>
              {[{id:'pending',label:'Pending',count:pendingNotes.length},{id:'completed',label:'Completed',count:completedNotes.length}].map(t => (
                <button key={t.id} onClick={() => setNotesTab(t.id)}
                  style={{ flex:1, padding:'.75rem', borderRadius:10, border:`1.5px solid ${notesTab===t.id?TEAL:'#E2E8F0'}`, background:notesTab===t.id?'#EFF9F9':'white', color:notesTab===t.id?TEAL:'#6B7280', fontFamily:FF, fontWeight:700, fontSize:'.875rem', cursor:'pointer' }}>
                  {t.label} {t.count>0&&`(${t.count})`}
                </button>
              ))}
            </div>

            {notesTab === 'pending' && (
              !pendingNotes.length ? (
                <div style={{ textAlign:'center', padding:'3rem 1.5rem' }}>
                  <div style={{ fontSize:'3rem', marginBottom:'.75rem' }}>✓</div>
                  <div style={{ fontWeight:700, color:NAVY, fontSize:'1.125rem' }}>All notes complete</div>
                </div>
              ) : pendingNotes.map(c => (
                <div key={c.id} style={{ background:'white', borderRadius:14, border:'1px solid #E2E8F0', borderLeft:'4px solid #D97706', padding:'1.25rem', marginBottom:'.75rem' }}>
                  <div style={{ display:'flex', justifyContent:'space-between', marginBottom:4 }}>
                    <div style={{ fontWeight:700, color:NAVY }}>{c.patient_first_name} {c.patient_last_name}</div>
                    <span style={{ fontSize:'.75rem', color:'#9CA3AF' }}>{timeAgo(c.created_at)}</span>
                  </div>
                  <div style={{ fontSize:'.875rem', color:'#6B7280', marginBottom:'1rem', fontStyle:'italic' }}>{c.chief_complaint}</div>
                  <button onClick={() => navigate(`/provider/notes/${c.id}`)} style={{ width:'100%', background:NAVY, color:'white', border:'none', borderRadius:12, padding:'14px', fontWeight:700, fontSize:'1rem', cursor:'pointer', fontFamily:FF, minHeight:52 }}>
                    Complete notes →
                  </button>
                </div>
              ))
            )}

            {notesTab === 'completed' && (
              !completedNotes.length ? (
                <div style={{ textAlign:'center', padding:'3rem 1.5rem' }}>
                  <div style={{ fontSize:'3rem', marginBottom:'.75rem' }}>📋</div>
                  <div style={{ fontWeight:700, color:NAVY, fontSize:'1.125rem' }}>No completed notes yet</div>
                </div>
              ) : completedNotes.map(c => (
                <div key={c.id} onClick={() => navigate(`/provider/notes/${c.id}`)}
                  style={{ background:'white', borderRadius:14, border:'1px solid #E2E8F0', borderLeft:'4px solid #059669', padding:'1.25rem', marginBottom:'.75rem', cursor:'pointer' }}>
                  <div style={{ display:'flex', justifyContent:'space-between', marginBottom:4 }}>
                    <div style={{ fontWeight:700, color:NAVY }}>{c.patient_first_name} {c.patient_last_name}</div>
                    <div style={{ display:'flex', gap:4 }}>
                      {c.prescription_issued && <span style={{ background:'#EFF9F9', color:TEAL, fontSize:'.625rem', fontWeight:700, padding:'2px 6px', borderRadius:99 }}>Rx</span>}
                      {c.referral_issued && <span style={{ background:'#F5F3FF', color:'#7C3AED', fontSize:'.625rem', fontWeight:700, padding:'2px 6px', borderRadius:99 }}>Xr</span>}
                    </div>
                  </div>
                  <div style={{ fontSize:'.875rem', color:'#6B7280', fontStyle:'italic', marginBottom:4 }}>{c.chief_complaint}</div>
                  <div style={{ fontSize:'.75rem', color:'#9CA3AF' }}>
                    {c.notes_finalised_at ? new Date(c.notes_finalised_at).toLocaleDateString('en-NZ',{day:'numeric',month:'short',year:'numeric'}) : ''}
                    {c.note_finalised_by ? ` · ${c.note_finalised_by}` : ''}
                    {c.outcome ? ` · ${c.outcome.replace(/_/g,' ')}` : ''}
                  </div>
                </div>
              ))
            )}
          </>
        )}

        {/* ── ACC CLAIMS ────────────────────────────────────────────────────── */}
        {subTab === 'claims' && (
          !(data?.claims||[]).length ? (
            <div style={{ textAlign:'center', padding:'3rem 1.5rem' }}>
              <div style={{ fontSize:'3rem', marginBottom:'.75rem' }}>🏥</div>
              <div style={{ fontWeight:700, color:NAVY, fontSize:'1.125rem', marginBottom:'.5rem' }}>No ACC claims yet</div>
              <div style={{ color:'#6B7280', fontSize:'.875rem', lineHeight:1.6 }}>
                Claims appear here automatically when you finalise a consultation marked as ACC eligible.
              </div>
              <div style={{ marginTop:'1rem', background:'#EFF6FF', borderRadius:12, padding:'.875rem', fontSize:'.8125rem', color:'#1D4ED8', lineHeight:1.6 }}>
                ℹ️ ACC API credentials not yet configured — claims will be simulated until ACC_API_KEY and ACC_VENDOR_ID are set.
              </div>
            </div>
          ) : (
            <>
              <div style={{ display:'grid', gridTemplateColumns:'repeat(2,1fr)', gap:'.625rem', marginBottom:'1.25rem' }}>
                <PMSStat label="Outstanding" value={`$${((data?.outstandingCents||0)/100).toFixed(0)}`} color='#D97706' />
                <PMSStat label="Total paid"  value={`$${((data?.paidCents||0)/100).toFixed(0)}`} color='#059669' />
              </div>
              {(data?.claims||[]).map(c => (
                <div key={c.id} style={{ background:'white', borderRadius:14, border:`1px solid ${ACC_STATUS_COLOR[c.status]||'#E2E8F0'}33`, borderLeft:`4px solid ${ACC_STATUS_COLOR[c.status]||'#9CA3AF'}`, padding:'1rem 1.25rem', marginBottom:'.625rem' }}>
                  <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:6 }}>
                    <div>
                      <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>{c.patient_name}</div>
                      <div style={{ fontSize:'.75rem', color:'#9CA3AF', marginTop:2 }}>
                        {new Date(c.created_at).toLocaleDateString('en-NZ',{day:'numeric',month:'short',year:'numeric'})}
                        {c.provider_name ? ` · ${c.provider_name}` : ''}
                      </div>
                    </div>
                    <span style={{ background:`${ACC_STATUS_COLOR[c.status]||'#9CA3AF'}18`, color:ACC_STATUS_COLOR[c.status]||'#9CA3AF', borderRadius:99, padding:'3px 10px', fontSize:'.6875rem', fontWeight:700, flexShrink:0, marginLeft:8 }}>
                      {ACC_STATUS_LABEL[c.status]||c.status}
                    </span>
                  </div>
                  <div style={{ display:'flex', justifyContent:'space-between', fontSize:'.8125rem' }}>
                    <span style={{ color:'#6B7280' }}>
                      {c.claim_number ? `#${c.claim_number}` : 'No claim number'}
                      {c.service_code ? ` · ${c.service_code}` : ''}
                    </span>
                    <span style={{ fontWeight:700, color:c.status==='paid'?'#059669':NAVY }}>
                      {c.status==='paid' && c.amount_paid ? `$${(c.amount_paid/100).toFixed(2)} paid` : c.amount_claimed ? `$${(c.amount_claimed/100).toFixed(2)} claimed` : ''}
                    </span>
                  </div>
                  {c.decline_reason && (
                    <div style={{ marginTop:6, background:'#FEF2F2', borderRadius:8, padding:'6px 10px', fontSize:'.75rem', color:'#DC2626' }}>
                      Declined: {c.decline_reason}
                    </div>
                  )}
                </div>
              ))}
            </>
          )
        )}

        {/* ── PRESCRIPTIONS ─────────────────────────────────────────────────── */}
        {subTab === 'rx' && (
          !(data?.rx||[]).length ? (
            <div style={{ textAlign:'center', padding:'3rem 1.5rem' }}>
              <div style={{ fontSize:'3rem', marginBottom:'.75rem' }}>💊</div>
              <div style={{ fontWeight:700, color:NAVY, fontSize:'1.125rem', marginBottom:'.5rem' }}>No prescriptions yet</div>
              <div style={{ color:'#6B7280', fontSize:'.875rem' }}>Issued prescriptions will appear here</div>
            </div>
          ) : (data?.rx||[]).map(rx => (
            <div key={rx.id} style={{ background:'white', borderRadius:14, border:'1px solid #E2E8F0', borderLeft:'4px solid #EFF9F9', padding:'1rem 1.25rem', marginBottom:'.625rem' }}>
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:4 }}>
                <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>{rx.drug_name||rx.drug}</div>
                <span style={{ background: rx.delivery_status==='sent'?'#D1FAE5':rx.delivery_status==='error'?'#FEE2E2':'#F3F4F6', color:rx.delivery_status==='sent'?'#065F46':rx.delivery_status==='error'?'#991B1B':'#6B7280', borderRadius:99, padding:'2px 8px', fontSize:'.625rem', fontWeight:700 }}>
                  {rx.delivery_status||'draft'}
                </span>
              </div>
              {rx.dose && <div style={{ fontSize:'.8125rem', color:'#6B7280' }}>{rx.dose}</div>}
              <div style={{ fontSize:'.75rem', color:'#9CA3AF', marginTop:4 }}>
                {rx.patient_name && `${rx.patient_name} · `}
                {new Date(rx.created_at).toLocaleDateString('en-NZ',{day:'numeric',month:'short'})}
              </div>
              {rx.nzeps_token && (
                <div style={{ marginTop:6, background:'#EFF9F9', borderRadius:8, padding:'4px 10px', fontSize:'.75rem', color:TEAL, fontWeight:700 }}>
                  NZePS token: {rx.nzeps_token}
                </div>
              )}
            </div>
          ))
        )}

      </div>
    </div>
  )
}

// ── Menu tab ──────────────────────────────────────────────────────────────────

function MenuTab({ navigate, displayName, isAdmin }) {
  const [showMfa, setShowMfa] = useState(false)
  const providerId = sessionStorage.getItem('providerId')
  // GP-PMS Phase 4: recall-responses badge polls /api/recall-dashboard every
  // 5 min. Not realtime — population recalls aren't time-critical. The red
  // dot flags "N people have replied YES to a campaign; please triage".
  const recallCount = useRecallResponsesCount()
  function signOut() {
    providerLogout()
    navigate('/clinician')
  }
  const items = [
    ...(isAdmin ? [{ label:'Admin dashboard', icon:'⚙️', action:()=>navigate('/clinician/admin'), color:NAVY }] : []),
    { label:'My profile', icon:'👤', action:()=>navigate('/clinician/profile'), color:'#374151' },
    { label:'Test my setup', icon:'🔊', action:()=>navigate('/provider/test-call'), color:'#374151' },
    { label:'Provider dashboard (desktop)', icon:'🖥', action:()=>navigate('/clinician/dashboard'), color:'#374151' },
    { label:'Earnings — payment records', icon:'💰', action:()=>navigate('/provider/earnings'), color:'#374151' },
    ...(isUS() ? [{ label:'US state licenses', icon:'🪪', action:()=>navigate('/clinician/state-licenses'), color:'#374151' }] : []),
    { label:'Inbox — results & referrals', icon:'📥', action:()=>navigate('/clinician/inbox'), color:'#374151' },
    { label:'Recalls', icon:'📢', action:()=>navigate('/clinician/recalls'), color:'#374151', badge: recallCount > 0 },
    { label:'Change password', icon:'🔑', action:()=>navigate('/clinician/change-password'), color:'#374151' },
    { label:'Two-factor authentication', icon:'🛡', action:()=>setShowMfa(true), color:'#374151' },
    { label:'Sign out', icon:'→', action:signOut, color:'#DC2626' },
  ]
  return (
    <div style={{ padding:'1.25rem', fontFamily:FF }}>
      <div style={{ textAlign:'center', padding:'1.5rem 0 2rem' }}>
        <div style={{ width:64, height:64, borderRadius:'50%', background:sessionStorage.getItem('providerColor')||TEAL, color:'white', display:'flex', alignItems:'center', justifyContent:'center', fontSize:'1.5rem', fontWeight:700, margin:'0 auto .75rem' }}>
          {(displayName||'?').split(' ').map(n=>n[0]).join('').slice(0,2)}
        </div>
        <div style={{ fontWeight:700, color:NAVY, fontSize:'1.0625rem' }}>{displayName}</div>
        <div style={{ color:'#6B7280', fontSize:'.8125rem', marginTop:'.25rem' }}>Tere Provider</div>
      </div>
      <div style={{ background:'white', borderRadius:16, border:'1px solid #E2E8F0', overflow:'hidden' }}>
        {items.map((item,i) => (
          <button key={item.label} onClick={item.action}
            style={{ width:'100%', background:'none', border:'none', borderBottom: i<items.length-1 ? '1px solid #F3F4F6' : 'none', padding:'1rem 1.25rem', display:'flex', alignItems:'center', gap:'1rem', cursor:'pointer', fontFamily:FF, textAlign:'left', minHeight:56, position:'relative' }}>
            <span style={{ fontSize:'1.25rem', width:28, textAlign:'center', position:'relative' }}>
              {item.icon}
              {item.badge && (
                <span style={{ position:'absolute', top:-2, right:-2, width:8, height:8, borderRadius:'50%', background:'#DC2626', border:'1.5px solid white' }} />
              )}
            </span>
            <span style={{ fontWeight:600, color:item.color, fontSize:'.9375rem' }}>{item.label}</span>
          </button>
        ))}
      </div>
      {showMfa && providerId && (
        <MfaEnrollModal providerId={providerId} providerName={displayName} onClose={() => setShowMfa(false)} />
      )}
    </div>
  )
}

// ── Bottom nav ────────────────────────────────────────────────────────────────

function BottomNav({ tab, setTab, queueBadge, notesBadge, msgBadge, teamBadge, tasksBadge, canWorkAcute = true, canWorkGp = false, apptBadge = 0 }) {
  // Hide Tere-internal chat tab for practice-scoped users (customer-side GPs).
  // Per-practice chat is a separate build (needs team_messages.rural_practice_id
  // column + server scoping). Until then, practice GPs have no chat tab —
  // not Tere's team channel.
  const isPracticeScoped = !!sessionStorage.getItem('providerRuralPracticeId')
  const items = [
    canWorkAcute && { id:'queue',    icon:'🏥', label:'Queue',    badge:queueBadge },
    canWorkGp    && { id:'appointments', icon:'🗓', label:'Appts', badge:apptBadge },
    { id:'tasks',    icon:'📋', label:'Tasks',    badge:tasksBadge },
    { id:'messages', icon:'✉️', label:'Messages', badge:msgBadge },
    !isPracticeScoped && { id:'tere-chat',icon:'💬', label:'Chat',     badge:teamBadge },
    { id:'pms',      icon:'📊', label:'PMS',      badge:notesBadge },
    { id:'menu',     icon:'☰',  label:'Menu',     badge:0 },
  ].filter(Boolean)
  return (
    <div style={{ background:NAVY, display:'flex', flexShrink:0, minHeight:60, paddingBottom:'env(safe-area-inset-bottom)', borderTop:'1px solid rgba(255,255,255,.08)' }}>
      {items.map(item => (
        <button key={item.id} onClick={() => setTab(item.id)}
          style={{ flex:1, background:'none', border:'none', cursor:'pointer', display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', gap:2, padding:'8px 4px', position:'relative', color: tab===item.id ? '#D4EEF0' : 'rgba(255,255,255,.4)', minHeight:60 }}>
          {item.badge > 0 && (
            <span style={{ position:'absolute', top:6, right:'50%', marginRight:-16, background:'#DC2626', color:'white', fontSize:'.625rem', fontWeight:700, padding:'1px 5px', borderRadius:99, minWidth:16, textAlign:'center', lineHeight:1.4 }}>
              {item.badge > 9 ? '9+' : item.badge}
            </span>
          )}
          <span style={{ fontSize:'1.375rem', lineHeight:1 }}>{item.icon}</span>
          <span style={{ fontSize:'.625rem', fontWeight: tab===item.id ? 700 : 400, letterSpacing:'.02em', fontFamily:FF }}>
            {item.label}
          </span>
        </button>
      ))}
    </div>
  )
}

// ── Main ──────────────────────────────────────────────────────────────────────

export default function ProviderApp() {
  const navigate = useNavigate()

  // Auth check
  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      // Try restoring from saved device
      const saved = getSaved()
      if (saved) { restoreDevice(saved) }
      else { navigate('/clinician?redirect=/provider'); return }
    }
  }, [navigate])

  const providerId    = sessionStorage.getItem('providerId')
  const displayName   = sessionStorage.getItem('providerDisplayName') || 'Provider'
  const isAdmin       = sessionStorage.getItem('providerIsAdmin') === 'true'
  const provColor     = sessionStorage.getItem('providerColor') || TEAL
  // SouthLink / PHO: if the provider is scoped to a single rural practice
  // their queue only shows that practice's consults. Show a banner so they
  // know which practice they're working for — avoids a "why is my queue
  // empty" support ticket when their practice has no waiting consults.
  const ruralPracticeName = sessionStorage.getItem('providerRuralPracticeName') || ''
  // Queue participation flags. Default canWorkAcute=true keeps every
  // existing provider in the acute queue tab without a login round-trip
  // (even if the session was created before the migration ran).
  const canWorkAcute  = sessionStorage.getItem('providerCanWorkAcute') !== 'false'
  const canWorkGp     = sessionStorage.getItem('providerCanWorkGp') === 'true'

  const [tab, setTab]             = useState(canWorkAcute ? 'queue' : (canWorkGp ? 'appointments' : 'queue'))
  const [msgBadge, setMsgBadge]   = useState(0)
  const [tasksBadge, setTasksBadge] = useState(0)
  const teamBadge = useTereChatUnread()
  const [consultations, setConsultations] = useState([])
  const [appointments, setAppointments] = useState([])
  const [apptsLoading, setApptsLoading] = useState(false)
  const [loading, setLoading]     = useState(true)
  const [starting, setStarting]   = useState(null)
  const [isOnline, setIsOnline]   = useState(navigator.onLine)
  const [showInstall, setShowInstall] = useState(false)
  const [showSaveDevice, setShowSaveDevice] = useState(false)
  const installPromptRef = useRef(null)

  const load = useCallback(async () => {
    try {
      const res = await apiFetch('/api/get-queue')
      // Scoped Plan B: if server build SHA differs from ours, auto-reload
      // from this safe context (queue page — no in-call/notes state).
      // Fires BEFORE we consume the JSON body so a stale bundle can't
      // linger and misinterpret new server response shapes.
      try {
        const serverVersion = res.headers.get('x-min-client-version')
        if (serverVersion) {
          const { checkAndReloadIfStale } = await import('../../lib/forceRefreshApp')
          const reloading = await checkAndReloadIfStale(serverVersion)
          if (reloading) return  // page is about to reload; skip state updates
        }
      } catch {}
      const { consultations: data } = await res.json()
      setConsultations(data || [])
    } catch { setConsultations([]) }
    finally { setLoading(false) }
  }, [])

  const loadAppointments = useCallback(async () => {
    if (!canWorkGp) return
    setApptsLoading(true)
    try {
      const res = await apiFetch('/api/consultations?filter=appointments')
      const { consultations: data } = await res.json()
      setAppointments(data || [])
    } catch { setAppointments([]) }
    finally { setApptsLoading(false) }
  }, [canWorkGp])

  useEffect(() => {
    if (tab !== 'appointments') return
    loadAppointments()
    const t = setInterval(loadAppointments, 10000)
    return () => clearInterval(t)
  }, [tab, loadAppointments])

  useEffect(() => {
    load()
    let interval = setInterval(load, 5000)
    let sub = subscribeToQueue(() => load())
    // Re-fetch immediately when practice mode toggles so the queue swaps
    // between practice (sandbox) and live without a 15s wait.
    const onPracticeChanged = () => load()
    window.addEventListener('tere:practice-mode-changed', onPracticeChanged)

    // iOS PWA foreground/background handling. When the standalone-mode
    // web app is backgrounded, JS execution is throttled to zero and the
    // Supabase Broadcast websocket dies silently. When the app comes
    // back to the foreground, setInterval resumes but ~all accumulated
    // 5s ticks are lost, AND the websocket doesn't auto-reconnect. Net
    // effect: provider taps back to Tere on their phone and sees a
    // stale queue for however long they were away (a "queue is clear"
    // even when there's a waiting consult). Fix: on every foreground
    // event, fire load() immediately and rebuild the Broadcast sub +
    // interval fresh. Cheap — load() is a single GET.
    const onForeground = () => {
      if (document.visibilityState !== 'visible') return
      load()
      try { sub?.unsubscribe?.() } catch {}
      sub = subscribeToQueue(() => load())
      clearInterval(interval)
      interval = setInterval(load, 5000)
    }
    document.addEventListener('visibilitychange', onForeground)
    window.addEventListener('focus', onForeground)
    // pageshow fires when iOS restores from BFCache — sometimes visibilitychange
    // doesn't fire in that case (Safari quirk).
    window.addEventListener('pageshow', onForeground)

    return () => {
      clearInterval(interval)
      try { sub?.unsubscribe?.() } catch {}
      window.removeEventListener('tere:practice-mode-changed', onPracticeChanged)
      document.removeEventListener('visibilitychange', onForeground)
      window.removeEventListener('focus', onForeground)
      window.removeEventListener('pageshow', onForeground)
    }
  }, [load])

  // Audit: log that this provider viewed the queue. Once per browser session
  // (the flag is cleared when sessionStorage dies), so the noise is bounded
  // to one entry per shift/session rather than one per poll. Fire-and-forget.
  useEffect(() => {
    try {
      const flag = 'tere_queue_view_audited'
      if (sessionStorage.getItem(flag) === '1') return
      sessionStorage.setItem(flag, '1')
      apiFetch('/api/audit-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'queue_viewed', metadata: { source: 'ProviderApp' } }),
      }).catch(() => {})
    } catch {}
  }, [])

  // Poll unread message count so the ✉️ badge stays fresh even when the
  // provider hasn't opened the Messages tab yet. Filters out already-resolved
  // support-ticket notifications (they're closed and shouldn't nag).
  useEffect(() => {
    if (!providerId) return
    let cancelled = false
    async function refresh() {
      try {
        const res = await apiFetch('/api/provider-notifications')
        const data = await res.json()
        const notifs = (data.notifications || []).filter(n => !n.resolved_at)
        const unread = notifs.filter(n => !n.is_read).length
        if (!cancelled) setMsgBadge(unread)
      } catch {}
    }
    refresh()
    const iv = setInterval(refresh, 30000)
    return () => { cancelled = true; clearInterval(iv) }
  }, [providerId])

  // Poll Tasks badge off-tab so providers see new follow-ups land even while
  // they're on Queue. TasksTab itself also polls when open; whichever is more
  // recent wins (both call setTasksBadge).
  useEffect(() => {
    if (!providerId) return
    let cancelled = false
    async function refresh() {
      try {
        const { providerTasksApi } = await import('../../lib/supabase')
        const rows = await providerTasksApi.list({ scope: 'mine' })
        const open = (rows || []).filter(t => t.status === 'pending' || t.status === 'in_progress').length
        if (!cancelled) setTasksBadge(open)
      } catch {}
    }
    refresh()
    const iv = setInterval(refresh, 60000)
    return () => { cancelled = true; clearInterval(iv) }
  }, [providerId])

  // Register push + service worker
  useEffect(() => {
    if (providerId) registerPush(providerId)
  }, [providerId])

  // Capture install prompt (Android)
  useEffect(() => {
    const onPrompt = e => { e.preventDefault(); installPromptRef.current = e; setShowInstall(true) }
    window.addEventListener('beforeinstallprompt', onPrompt)
    return () => window.removeEventListener('beforeinstallprompt', onPrompt)
  }, [])

  // Show install hint on iOS after a delay
  useEffect(() => {
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent)
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches
    const dismissed = localStorage.getItem('tere_install_dismissed')
    if (isIos && !isStandalone && !dismissed) {
      setTimeout(() => setShowInstall(true), 3000)
    }
  }, [])

  // Show "remember device?" once per session
  useEffect(() => {
    if (getSaved()) return // already saved
    const shown = sessionStorage.getItem('tere_save_prompt')
    if (!shown) { setTimeout(() => setShowSaveDevice(true), 2000); sessionStorage.setItem('tere_save_prompt','1') }
  }, [])

  // Online/offline
  useEffect(() => {
    const on = () => setIsOnline(true)
    const off = () => setIsOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  }, [])

  async function startConsult(c) {
    const isMessage = c.consultation_type === 'message' || c.consultation_subtype === 'async_message'
    if (isMessage) {
      navigate(`/provider/notes/${c.id}`)
      return
    }
    setStarting(c.id)
    try {
      await apiFetch('/api/initiate-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: c.id,
          providerId,
          providerName: displayName,
        }),
      })
    } catch {}
    setStarting(null)
    navigate(`/provider/consult/${c.id}`)
  }

  async function dismiss(c) {
    try {
      await apiFetch('/api/dismiss-patient', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: c.id,
          patientEmail: c.patient_email,
          patientName: `${c.patient_first_name || ''} ${c.patient_last_name || ''}`.trim(),
          paymentIntentId: c.payment_intent_id || undefined,
        }),
      })
    } catch {}
    setConsultations(cs => cs.filter(x => x.id !== c.id))
  }

  const queueCount = consultations.length

  return (
    <div style={{ height:'100dvh', background:'#F7F5F0', display:'flex', flexDirection:'column', fontFamily:FF, userSelect:'none', WebkitUserSelect:'none', position:'relative', overflow:'hidden' }}>
      {/* Practice/onboarding mode banner (hidden in live mode) */}
      <PracticeModeBanner />

      {/* Practice-scoped provider banner — fires when rural_practice_id is
          set on the signed-in provider. Purely informational; queue scoping
          is enforced server-side in _get-queue.js. */}
      {ruralPracticeName && (
        <div style={{ background:'#0F766E', color:'white', padding:'.5rem 1rem', fontSize:'.8125rem', fontWeight:600, display:'flex', alignItems:'center', justifyContent:'center', gap:6, flexShrink:0, fontFamily:FF }}>
          <span style={{ opacity:.7, fontWeight:500 }}>Working for</span>
          <span>{ruralPracticeName}</span>
        </div>
      )}

      {/* Offline banner */}
      {!isOnline && (
        <div style={{ background:'#DC2626', color:'white', textAlign:'center', padding:'.625rem', fontSize:'.875rem', fontWeight:600, zIndex:300 }}>
          ⚠️ No connection — data may be stale
        </div>
      )}

      {/* Install prompt */}
      {showInstall && !window.matchMedia('(display-mode: standalone)').matches && (
        <InstallBanner onDismiss={() => { setShowInstall(false); localStorage.setItem('tere_install_dismissed','1') }} />
      )}

      {/* Top bar */}
      <div style={{ background:NAVY, paddingTop:'calc(.875rem + env(safe-area-inset-top))', paddingBottom:'.875rem', paddingLeft:'1.25rem', paddingRight:'1.25rem', display:'flex', alignItems:'center', justifyContent:'space-between', flexShrink:0 }}>
        <span style={{ fontFamily:'Cormorant Garamond,Georgia,serif', fontStyle:'italic', color:'#D4EEF0', fontSize:'1.4rem', letterSpacing:'.06em' }}>Tere</span>
        <div style={{ display:'flex', alignItems:'center', gap:'.5rem' }}>
          <OnCallChip providerId={providerId} />
          <button onClick={() => navigate('/clinician/profile')}
            title="Edit my profile"
            style={{ display:'flex', alignItems:'center', gap:5, padding:'5px 10px', borderRadius:8, background:'rgba(255,255,255,.1)', border:'1px solid rgba(255,255,255,.18)', color:'rgba(255,255,255,.85)', fontSize:'.75rem', cursor:'pointer', fontFamily:FF, minHeight:34, flexShrink:0 }}>
            👤 Profile
          </button>
          {isAdmin && (
            <button onClick={() => navigate('/admin')}
              style={{ display:'flex', alignItems:'center', gap:5, padding:'5px 10px', borderRadius:8, background:'rgba(255,255,255,.1)', border:'1px solid rgba(255,255,255,.18)', color:'rgba(255,255,255,.85)', fontSize:'.75rem', cursor:'pointer', fontFamily:FF, minHeight:34, flexShrink:0 }}>
              ⚙️ Admin
            </button>
          )}
          <span style={{ color:'rgba(255,255,255,.7)', fontSize:'.875rem', maxWidth:120, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{displayName}</span>
        </div>
      </div>

      {/* Content */}
      <div style={{ flex:1, overflowY:'auto', minHeight:0, WebkitOverflowScrolling:'touch' }}>
        {tab === 'queue'    && <QueueTab consultations={consultations} loading={loading} starting={starting} onStart={startConsult} onDismiss={dismiss} navigate={navigate} />}
        {tab === 'appointments' && <AppointmentsTab appointments={appointments} loading={apptsLoading} navigate={navigate} />}
        {tab === 'tasks'    && <TasksTab setTasksBadge={setTasksBadge} navigate={navigate} />}
        {tab === 'messages' && <MessagesTab msgBadge={msgBadge} setMsgBadge={setMsgBadge} />}
        {tab === 'tere-chat' && <TereChatTab />}
        {tab === 'pms'      && <PMSTab navigate={navigate} />}
        {tab === 'menu'     && <MenuTab navigate={navigate} displayName={displayName} isAdmin={isAdmin} />}
      </div>

      {/* Save device prompt */}
      {showSaveDevice && (
        <div style={{ position:'absolute', bottom:60, left:0, right:0, zIndex:250, padding:'0 1rem' }}>
          <div style={{ background:NAVY, borderRadius:16, padding:'1.25rem', boxShadow:'0 8px 32px rgba(0,0,0,.4)', border:'1px solid rgba(255,255,255,.1)' }}>
            <div style={{ fontWeight:700, color:'white', marginBottom:'.375rem', fontFamily:FF }}>🔐 Remember this device?</div>
            <div style={{ fontSize:'.8125rem', color:'rgba(255,255,255,.6)', marginBottom:'.875rem', fontFamily:FF }}>Stay signed in for 30 days. Protected by your device lock screen.</div>
            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.5rem' }}>
              <button onClick={() => setShowSaveDevice(false)} style={{ background:'rgba(255,255,255,.1)', border:'none', color:'rgba(255,255,255,.7)', borderRadius:10, padding:'12px', fontFamily:FF, fontWeight:600, cursor:'pointer' }}>Not now</button>
              <button onClick={() => { saveDevice(); setShowSaveDevice(false) }} style={{ background:TEAL, border:'none', color:'white', borderRadius:10, padding:'12px', fontFamily:FF, fontWeight:700, cursor:'pointer' }}>Save 🔐</button>
            </div>
          </div>
        </div>
      )}

      {/* Bottom nav. On desktop the "PMS" tab is a shortcut into the
          real desktop dashboard at /clinician/dashboard instead of the
          cramped mobile PMSTab view — provider was having to click PMS
          then Menu → Provider dashboard (desktop) to get anywhere useful. */}
      <BottomNav tab={tab} setTab={(next) => {
        if (next === 'pms' && typeof window !== 'undefined' && window.innerWidth >= 900) {
          navigate('/clinician/dashboard')
          return
        }
        setTab(next)
      }} queueBadge={queueCount} notesBadge={0} msgBadge={msgBadge} teamBadge={teamBadge} tasksBadge={tasksBadge} canWorkAcute={canWorkAcute} canWorkGp={canWorkGp} apptBadge={appointments.length} />
    </div>
  )
}
