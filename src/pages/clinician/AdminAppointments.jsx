// Admin → Appointments — provider slot book across the fleet.
//
// Rows = providers, columns = 7 days. Click a cell to create a slot;
// click an existing slot to edit/cancel. Filter by rural_practice or
// pho_contract.
//
// Backend: /api/appointment-slots  (api/_appointment-slots.js)
// Schema:  supabase/2026-12-12_appointment_slots.sql
//
// Shell + SubPageNavMenu pattern mirrors AdminPractices.jsx. Everything
// (shell, menu, modal) is inlined because the shared Shell is not
// exported from AdminSubPage.jsx and hard constraints forbid touching it.

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'
import AppointmentSlotGrid from '../../components/clinician/AppointmentSlotGrid'
import {
  listSlots,
  createSlot,
  cancelSlot,
} from '../../lib/appointments'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const TEAL_LIGHT = '#D4EEF0'
const GREEN = '#065F46'
const RED  = '#B91C1C'
const GREY = '#64748B'
const FF   = 'Plus Jakarta Sans, sans-serif'
const TZ   = 'Pacific/Auckland'

const SLOT_TYPE_OPTIONS = [
  { value: 'standard',   label: 'Standard' },
  { value: 'long',       label: 'Long (double)' },
  { value: 'telehealth', label: 'Telehealth' },
  { value: 'acute',      label: 'Acute (same-day)' },
  { value: 'admin',      label: 'Admin (non-clinical block)' },
]

function nzDateKey(d) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d)
}

// Build an ISO timestamp for a local NZ "YYYY-MM-DD" + "HH:MM" pair.
// Uses +13 in NZDT (Oct-Apr) and +12 otherwise. For slot grids this
// granularity is sufficient; Postgres canonicalises on store.
function nzIso(dayKey, hhmm) {
  const [y, m, d] = dayKey.split('-').map(Number)
  const sample = new Date(Date.UTC(y, m - 1, d, 0, 0, 0))
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, timeZoneName: 'shortOffset',
  }).formatToParts(sample)
  const offset = parts.find(p => p.type === 'timeZoneName')?.value || 'GMT+12'
  const match = /GMT([+-]\d{1,2})/.exec(offset)
  const hoursOffset = match ? parseInt(match[1], 10) : 12
  const sign = hoursOffset >= 0 ? '+' : '-'
  const absH = Math.abs(hoursOffset).toString().padStart(2, '0')
  return `${dayKey}T${hhmm}:00${sign}${absH}:00`
}

function SubPageNavMenu({ navigate }) {
  const [open, setOpen] = useState(false)
  const menuRef = useRef(null)
  useEffect(() => {
    if (!open) return
    const onDoc = e => { if (!menuRef.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])
  const go = (path) => { setOpen(false); navigate(path) }
  const signOut = () => { setOpen(false); providerLogout(); navigate('/clinician') }
  const items = [
    { label: '← Admin panel',     onClick: () => go('/admin') },
    { label: '← Queue',           onClick: () => go('/provider') },
    { label: '← Dashboard',       onClick: () => go('/clinician/dashboard') },
    { label: 'Messages',          onClick: () => go('/admin/messages') },
    { label: 'Analytics',         onClick: () => go('/admin/analytics') },
    { label: 'Bookings',          onClick: () => go('/admin/bookings') },
    { label: 'Practices',         onClick: () => go('/clinician/admin/practices') },
    { label: 'Sign out',          onClick: signOut, danger: true },
  ]
  return (
    <div ref={menuRef} style={{ position:'relative' }}>
      <button onClick={() => setOpen(o => !o)} aria-label="Open navigation menu" aria-expanded={open}
        style={{ background:'rgba(255,255,255,.1)', border:'none', color:'rgba(255,255,255,.9)', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.9rem', display:'flex', alignItems:'center', gap:'.4rem', fontWeight:500 }}>
        <span aria-hidden="true" style={{ fontSize:'1rem', lineHeight:1 }}>≡</span>
        <span>Menu</span>
      </button>
      {open && (
        <div style={{ position:'absolute', top:'calc(100% + 8px)', right:0, minWidth:200, background:'white', borderRadius:10, boxShadow:'0 8px 24px rgba(0,0,0,.18)', border:'1px solid #E2E8F0', overflow:'hidden', zIndex:1000 }}>
          {items.map((it, i) => (
            <button key={i} onClick={it.onClick}
              style={{ width:'100%', textAlign:'left', background:'none', border:'none', padding:'.75rem 1rem', cursor:'pointer', fontFamily:FF, fontSize:'.9rem', color: it.danger ? RED : NAVY, fontWeight:500, borderTop: i === 0 ? 'none' : '1px solid #F1F5F9' }}
              onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function Shell({ title, subtitle, children }) {
  const navigate = useNavigate()
  return (
    <div style={{ minHeight:'100dvh', background:'#F0F2F5', fontFamily:FF }}>
      <nav style={{ background:NAVY, padding:'.875rem 1.5rem', paddingTop:'calc(.875rem + env(safe-area-inset-top, 0px))', display:'flex', alignItems:'center', justifyContent:'space-between', position:'sticky', top:0, zIndex:10 }}>
        <div style={{ display:'flex', alignItems:'center', gap:'1.5rem' }}>
          <span onClick={() => navigate('/admin')} style={{ fontFamily:'Cormorant Garamond, serif', fontStyle:'italic', color:'#D4EEF0', fontSize:'1.3rem', cursor:'pointer', userSelect:'none' }} role="link" aria-label="Tere Health, back to admin">Tere</span>
          <span style={{ color:'rgba(255,255,255,.4)', fontSize:'.8125rem' }}>Admin · {title}</span>
        </div>
        <SubPageNavMenu navigate={navigate} />
      </nav>
      <div style={{ maxWidth:1480, margin:'0 auto', padding:'2rem 1.5rem 3rem' }}>
        {subtitle && <p style={{ fontSize:'.875rem', color:GREY, marginBottom:'1rem' }}>{subtitle}</p>}
        {children}
      </div>
    </div>
  )
}

function Toast({ kind, text }) {
  return (
    <div style={{ position:'fixed', top:16, right:16, zIndex:9999,
      background: kind === 'ok' ? '#D1FAE5' : '#FEE2E2',
      color: kind === 'ok' ? GREEN : RED,
      padding:'.5rem 1rem', borderRadius:8, fontSize:'.875rem', fontWeight:600 }}>
      {text}
    </div>
  )
}

export default function AdminAppointments() {
  const navigate = useNavigate()

  const [providers, setProviders]       = useState([])
  const [practices, setPractices]       = useState([])
  const [phoContracts, setPhoContracts] = useState([])

  const [filterPractice, setFilterPractice] = useState('all')
  const [filterPho, setFilterPho]           = useState('all')

  const [fromDay, setFromDay] = useState(() => nzDateKey(new Date()))

  const [slots, setSlots]       = useState([])
  const [bookings, setBookings] = useState([])

  const [loading, setLoading] = useState(true)
  const [error, setError]     = useState(null)
  const [toast, setToast]     = useState(null)
  const [modal, setModal]     = useState(null)  // { providerId, dayKey, slot|null }

  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/admin/appointments')
    }
  }, [navigate])

  function showToast(kind, text, ms = 2500) {
    setToast({ kind, text })
    setTimeout(() => setToast(null), ms)
  }

  const loadDirectory = useCallback(async () => {
    try {
      const res = await apiFetch('/api/providers?list=1')
      if (res.ok) {
        const j = await res.json()
        const rows = (j.providers || j || []).filter(p => p.is_active !== false)
        setProviders(rows.map(p => ({
          id: p.id,
          first_name: p.first_name,
          last_name: p.last_name,
          credential: p.credential || null,
          rural_practice_id: p.rural_practice_id || null,
          pho_contract_id: p.pho_contract_id || null,
        })))
      }
    } catch { /* non-fatal */ }

    try {
      const res = await apiFetch('/api/admin-practices?action=list')
      if (res.ok) {
        const j = await res.json()
        setPractices((j.practices || []).map(p => ({
          id: p.practice_id || p.id,
          name: p.name,
          pho_contract_id: p.pho_contract_id,
        })))
        setPhoContracts(j.pho_contracts || [])
      }
    } catch { /* non-fatal */ }
  }, [])

  const loadWindow = useCallback(async (listOfProviders, from) => {
    setLoading(true); setError(null)
    try {
      const fromDate = new Date(from + 'T00:00:00')
      const toDate = new Date(fromDate.getTime() + 7 * 86400000)
      const results = await Promise.all(
        listOfProviders.map(p =>
          listSlots({ providerId: p.id, from: fromDate, to: toDate })
            .then(j => ({ ok: true, slots: j.slots || [], bookings: j.bookings || [] }))
            .catch(e => ({ ok: false, error: e }))
        )
      )
      const allSlots = []
      const allBookings = []
      for (const r of results) {
        if (!r.ok) continue
        allSlots.push(...r.slots)
        allBookings.push(...r.bookings)
      }
      setSlots(allSlots)
      setBookings(allBookings)
    } catch (e) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { loadDirectory() }, [loadDirectory])

  const filteredProviders = useMemo(() => {
    let rows = providers
    if (filterPractice !== 'all') rows = rows.filter(p => p.rural_practice_id === filterPractice)
    if (filterPho !== 'all')      rows = rows.filter(p => p.pho_contract_id === filterPho)
    return rows
  }, [providers, filterPractice, filterPho])

  useEffect(() => {
    if (filteredProviders.length === 0) { setSlots([]); setBookings([]); return }
    loadWindow(filteredProviders, fromDay)
  }, [filteredProviders, fromDay, loadWindow])

  function shiftDays(delta) {
    const d = new Date(fromDay + 'T00:00:00')
    d.setDate(d.getDate() + delta)
    setFromDay(nzDateKey(d))
  }

  function handleCellClick(providerId, dayKey, _startIso, slot) {
    setModal({ providerId, dayKey, slot: slot || null })
  }

  async function handleCreate({ providerId, dayKey, timeHhmm, slotType, durationMinutes, capacity, ruralPracticeId, phoContractId }) {
    const startIso = nzIso(dayKey, timeHhmm)
    const [hh, mm] = timeHhmm.split(':').map(Number)
    const endMinutes = hh * 60 + mm + Number(durationMinutes || 15)
    const endHh = String(Math.floor(endMinutes / 60) % 24).padStart(2, '0')
    const endMm = String(endMinutes % 60).padStart(2, '0')
    const endIso = nzIso(dayKey, `${endHh}:${endMm}`)
    try {
      await createSlot({
        provider_id: providerId,
        start_at: startIso,
        end_at: endIso,
        duration_minutes: Number(durationMinutes || 15),
        slot_type: slotType,
        capacity: Number(capacity || 1),
        rural_practice_id: ruralPracticeId || null,
        pho_contract_id: phoContractId || null,
      })
      showToast('ok', 'Slot created.')
      setModal(null)
      loadWindow(filteredProviders, fromDay)
    } catch (e) {
      showToast('err', e.message || 'Could not create slot', 4000)
    }
  }

  async function handleCancel(slotId) {
    const reason = window.prompt('Reason for cancelling this slot?') || null
    if (reason === null) return  // user cancelled the prompt
    try {
      await cancelSlot(slotId, reason)
      showToast('ok', 'Slot cancelled.')
      setModal(null)
      loadWindow(filteredProviders, fromDay)
    } catch (e) {
      showToast('err', e.message || 'Could not cancel slot', 4000)
    }
  }

  return (
    <Shell title="Appointments" subtitle="Provider slot book across your fleet. Click any empty cell to add a slot; click a slot to edit or cancel. Drag the date window to move forward or back a week.">
      {/* Top bar */}
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'1rem', gap:'1rem', flexWrap:'wrap' }}>
        <div style={{ display:'flex', alignItems:'center', gap:'.75rem' }}>
          <h1 style={{ color:TEAL, margin:0, fontSize:'1.5rem' }}>Appointments</h1>
          <span style={{ color:GREY, fontSize:'.875rem' }}>
            {loading ? 'loading…' : `${filteredProviders.length} provider${filteredProviders.length === 1 ? '' : 's'} · ${slots.length} slots`}
          </span>
        </div>
        <div style={{ display:'flex', gap:'.5rem', alignItems:'center', flexWrap:'wrap' }}>
          <select value={filterPractice} onChange={e => setFilterPractice(e.target.value)} style={selectStyle}>
            <option value="all">All practices</option>
            {practices.map(p => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
          <select value={filterPho} onChange={e => setFilterPho(e.target.value)} style={selectStyle}>
            <option value="all">All PHOs</option>
            {phoContracts.map(p => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
          <div style={{ display:'flex', gap:'.25rem', alignItems:'center' }}>
            <button onClick={() => shiftDays(-7)} style={buttonSecondary}>← Prev week</button>
            <input type="date" value={fromDay} onChange={e => setFromDay(e.target.value)}
              style={{ padding:'.5rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.875rem' }} />
            <button onClick={() => shiftDays(7)} style={buttonSecondary}>Next week →</button>
          </div>
        </div>
      </div>

      {error && (
        <div style={{ background:'#FEE2E2', border:'1px solid #FCA5A5', color:RED, padding:'.75rem 1rem', borderRadius:8, marginBottom:'1rem', fontSize:'.875rem' }}>
          {error}
        </div>
      )}

      {toast && <Toast kind={toast.kind} text={toast.text} />}

      <AppointmentSlotGrid
        providers={filteredProviders}
        slots={slots}
        bookings={bookings}
        dayWindow={{ from: new Date(fromDay + 'T00:00:00'), to: new Date(new Date(fromDay + 'T00:00:00').getTime() + 7*86400000) }}
        onCellClick={handleCellClick}
      />

      {modal && (
        <SlotModal
          providers={providers}
          practices={practices}
          phoContracts={phoContracts}
          providerId={modal.providerId}
          dayKey={modal.dayKey}
          slot={modal.slot}
          onClose={() => setModal(null)}
          onCreate={handleCreate}
          onCancel={handleCancel}
        />
      )}
    </Shell>
  )
}

function SlotModal({ providers, practices, phoContracts, providerId, dayKey, slot, onClose, onCreate, onCancel }) {
  const prov = useMemo(() => providers.find(p => p.id === providerId), [providers, providerId])

  // When editing an existing slot, prefill from it. For now, Edit is
  // read-only metadata + Cancel action. Full edit (reschedule) is left
  // for Phase 2 to keep this surface tight.
  const [timeHhmm, setTimeHhmm]   = useState('09:00')
  const [slotType, setSlotType]   = useState('standard')
  const [duration, setDuration]   = useState(15)
  const [capacity, setCapacity]   = useState(1)
  const [ruralPracticeId, setRuralPracticeId] = useState(prov?.rural_practice_id || '')
  const [phoContractId,  setPhoContractId]    = useState(prov?.pho_contract_id  || '')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  const isEditing = !!slot
  const title = isEditing
    ? `Slot · ${prov?.first_name || ''} ${prov?.last_name || ''}`
    : `New slot · ${prov?.first_name || ''} ${prov?.last_name || ''}`

  async function submit() {
    if (!timeHhmm || !/^\d{2}:\d{2}$/.test(timeHhmm)) return
    setSaving(true)
    try {
      await onCreate({
        providerId, dayKey, timeHhmm,
        slotType, durationMinutes: duration, capacity,
        ruralPracticeId: ruralPracticeId || null,
        phoContractId: phoContractId || null,
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div onClick={onClose}
      style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.4)', zIndex:9000, display:'flex', alignItems:'flex-start', justifyContent:'center', padding:'3rem 1rem', overflowY:'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background:'white', borderRadius:12, boxShadow:'0 24px 48px rgba(0,0,0,.2)', width:'100%', maxWidth:520, padding:'1.25rem 1.5rem', fontFamily:FF, color:NAVY }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'.75rem' }}>
          <h2 style={{ margin:0, fontSize:'1.125rem', color:TEAL }}>{title}</h2>
          <button onClick={onClose} aria-label="Close"
            style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:GREY, lineHeight:1 }}>×</button>
        </div>

        <div style={{ color:GREY, fontSize:'.75rem', marginBottom:'1rem' }}>
          {dayKey} · Pacific/Auckland
        </div>

        {isEditing ? (
          <div>
            <div style={{ background: TEAL_LIGHT, borderRadius:8, padding:'.75rem', marginBottom:'1rem', fontSize:'.8125rem' }}>
              <div><strong>Type:</strong> {slot.slot_type}</div>
              <div><strong>Duration:</strong> {slot.duration_minutes} min</div>
              <div><strong>Capacity:</strong> {slot.booked_count}/{slot.capacity}</div>
              <div><strong>Start:</strong> {new Date(slot.start_at).toLocaleString('en-NZ', { timeZone: TZ })}</div>
              {slot.cancelled_at && <div style={{ color: RED }}><strong>Cancelled</strong> {slot.cancelled_reason ? `(${slot.cancelled_reason})` : ''}</div>}
            </div>
            <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end' }}>
              <button onClick={onClose} style={buttonSecondary}>Close</button>
              {!slot.cancelled_at && (
                <button onClick={() => onCancel(slot.id)} style={buttonDanger}>Cancel slot</button>
              )}
            </div>
          </div>
        ) : (
          <div>
            <Field label="Start time (24h, NZT)">
              <input type="time" value={timeHhmm} onChange={e => setTimeHhmm(e.target.value)} style={input} />
            </Field>
            <Field label="Slot type">
              <select value={slotType} onChange={e => setSlotType(e.target.value)} style={input}>
                {SLOT_TYPE_OPTIONS.map(o => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </Field>
            <Field label="Duration (minutes)">
              <input type="number" min={5} max={240} value={duration} onChange={e => setDuration(e.target.value)} style={input} />
            </Field>
            <Field label="Capacity">
              <input type="number" min={1} max={20} value={capacity} onChange={e => setCapacity(e.target.value)} style={input} />
              <div style={{ fontSize:'.6875rem', color:GREY, marginTop:'.25rem' }}>
                Normally 1. Set higher for nurse clinics or group sessions.
              </div>
            </Field>
            <Field label="Rural practice (optional)">
              <select value={ruralPracticeId || ''} onChange={e => setRuralPracticeId(e.target.value)} style={input}>
                <option value="">— none —</option>
                {practices.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </Field>
            <Field label="PHO contract (optional)">
              <select value={phoContractId || ''} onChange={e => setPhoContractId(e.target.value)} style={input}>
                <option value="">— none —</option>
                {phoContracts.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </Field>

            <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end', marginTop:'1rem' }}>
              <button onClick={onClose} style={buttonSecondary}>Cancel</button>
              <button onClick={submit} disabled={saving}
                style={{ ...buttonPrimary, background: saving ? '#CBD5E1' : TEAL, cursor: saving ? 'wait' : 'pointer' }}>
                {saving ? 'Creating…' : 'Create slot'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function Field({ label, children }) {
  return (
    <div style={{ marginBottom:'.75rem' }}>
      <label style={{ display:'block', fontSize:'.75rem', fontWeight:600, color:GREY, textTransform:'uppercase', marginBottom:'.25rem', letterSpacing:'.02em' }}>
        {label}
      </label>
      {children}
    </div>
  )
}

const input = { width:'100%', padding:'.5rem .625rem', fontSize:'.875rem', border:'1px solid #CBD5E1', borderRadius:6, fontFamily:FF, boxSizing:'border-box', color:NAVY, background:'white' }
const selectStyle = { padding:'.5rem .75rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.875rem' }
const buttonSecondary = { background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }
const buttonPrimary   = { color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, fontFamily:FF, fontSize:'.8125rem', background: TEAL, cursor:'pointer' }
const buttonDanger    = { background: RED, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }
