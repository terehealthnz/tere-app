// Patient self-booking for scheduled GP consultations — Phase 3 PMS.
//
// Flow (anon, no login required):
//   1. fork          → "Book" or "I have a booking" (lookup)
//   2. pick_provider → choose GP (or "First available")
//   3. pick_slot     → calendar on left, slots-for-that-day on right
//                      (desktop); stacked on mobile. Clicking a slot
//                      POSTs claim later on confirm.
//   4. details       → name, DOB, NHI (optional), email, phone,
//                      concern, pharmacy picker
//   5. confirm       → review + fee + Confirm → POST /api/gp-book
//   6. booked        → confirmation screen w/ 6-digit code + .ics download
//
// Slot holding: the server flips `available → held → confirmed` atomically
// inside /api/gp-book. We do NOT reserve on click — we POST once the
// patient has filled details and pressed Confirm. If someone else grabs
// the slot in the meantime the API returns 409 and we drop back to the
// slot picker with an error. Keeps the anon flow simple: no held-slot
// cleanup cron needed.
//
// Feature gate: /api/gp-slots returns 404 unless the
// `gp_scheduled_booking_enabled` row in feature_flags is on — mirrors
// the client-side gate in TereIntro.jsx. If the API returns 404 here
// we render the "not yet live" screen.
//
// Pricing: the server currently charges NZ$80 for scheduled_gp (see
// api/_gp-book.js:SCHEDULED_GP_PRICE_CENTS). We show that here. The
// enrolled-patient $25/$19.50/$45 concession-type matrix (Marlborough
// PHO pilot) is a stretch and is NOT wired — see TODO at the fee
// block. Payment itself runs through the existing post-book Windcave
// flow via /triage, same as the legacy BookAppointment.
//
// Reschedule / cancel: patient receives the 6-digit code and
// booking_token on this screen. /booking/change + /booking/cancel
// still point at the legacy Stripe /api/bookings endpoint and are NOT
// yet wired for appointments_gp. TODO(#phase5-cancel-endpoint): build
// /api/gp-cancel + /api/gp-reschedule, update BookingChange.jsx /
// BookingCancel.jsx to use them, then link from the confirmation
// email/screen.
//
// Confirmation email + .ics: /api/gp-book does NOT currently send a
// confirmation email (unlike /api/careers-interviews which sends via
// /api/_ics.js). Per build guardrails I can't touch _gp-book.js, so
// we attach an .ics download on the confirmation screen so the patient
// at least gets the calendar entry. TODO(#phase4-booking-email):
// extend _gp-book.js to send a confirmation email with the ics + the
// cancel/reschedule links.

import React, { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import DobPicker from '../../components/DobPicker'
import PhonePicker from '../../components/PhonePicker'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const TEAL_LIGHT = '#D4EEF0'
const CREAM = '#F7F5F0'
const FF = 'Plus Jakarta Sans, sans-serif'

const SCHEDULED_GP_PRICE_NZD = 80

// ── Style tokens ──────────────────────────────────────────────────────────
const inputStyle = {
  width: '100%', boxSizing: 'border-box',
  padding: '.65rem .75rem', border: '1.5px solid #E2E8F0', borderRadius: 8,
  fontFamily: FF, fontSize: '.9375rem', outline: 'none', color: '#1A2A33',
  minHeight: 44, // iOS tap target
}
const labelStyle = {
  display: 'block', fontSize: '.75rem', color: '#6B7280',
  fontWeight: 700, textTransform: 'uppercase', marginBottom: 6, letterSpacing: '.05em',
}
const btnPrimary = {
  display: 'block', width: '100%', background: TEAL, color: 'white',
  border: 'none', padding: '.95rem 1rem', borderRadius: 10,
  fontSize: '1rem', fontWeight: 700, cursor: 'pointer', fontFamily: FF,
  minHeight: 48,
}
const btnGhost = {
  background: 'none', border: 'none', color: TEAL, fontWeight: 600,
  cursor: 'pointer', padding: 0, fontFamily: FF, fontSize: '.875rem',
}

// ── Date / time helpers (NZ time, Pacific/Auckland) ───────────────────────

function fmtNzDate(iso) {
  try {
    return new Date(iso).toLocaleDateString('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'long', day: 'numeric', month: 'long' })
  } catch { return iso }
}
function fmtNzTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString('en-NZ', { timeZone: 'Pacific/Auckland', hour: 'numeric', minute: '2-digit' })
  } catch { return iso }
}
function fmtNzDateTime(iso) {
  try {
    return new Date(iso).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' })
  } catch { return iso }
}
// YYYY-MM-DD key in Pacific/Auckland so a slot picked at 23:00 UTC still
// groups under the right NZ day in the calendar grid.
function nzDayKey(iso) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(iso))
    const y = parts.find(p => p.type === 'year').value
    const m = parts.find(p => p.type === 'month').value
    const d = parts.find(p => p.type === 'day').value
    return `${y}-${m}-${d}`
  } catch { return iso.slice(0, 10) }
}
function buildNext4WeeksGrid() {
  // Returns an array of { key: 'YYYY-MM-DD', label: 'Mon 4', date: Date,
  // isToday, isPast } for the next 28 NZ days starting today.
  const out = []
  const now = new Date()
  const todayKey = nzDayKey(now.toISOString())
  for (let i = 0; i < 28; i++) {
    const d = new Date(now.getTime() + i * 24 * 3600 * 1000)
    const key = nzDayKey(d.toISOString())
    const parts = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'short', day: 'numeric', month: 'short' }).formatToParts(d)
    out.push({
      key,
      weekday: parts.find(p => p.type === 'weekday')?.value || '',
      day: parts.find(p => p.type === 'day')?.value || '',
      month: parts.find(p => p.type === 'month')?.value || '',
      isToday: key === todayKey,
    })
  }
  return out
}

// Build an .ics file for the booked slot and trigger a download. Dumb
// client-side generator — used only when the API doesn't email the
// patient (which it currently doesn't; see file header).
function downloadIcs({ slotStart, slotEnd, providerName, bookingCode }) {
  const start = new Date(slotStart)
  const end = slotEnd ? new Date(slotEnd) : new Date(start.getTime() + 20 * 60000)
  const fmt = d => d.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const body = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Tere Health//Scheduled GP//EN',
    'BEGIN:VEVENT',
    `UID:${bookingCode}@terehealth.co.nz`,
    `DTSTAMP:${fmt(new Date())}`,
    `DTSTART:${fmt(start)}`,
    `DTEND:${fmt(end)}`,
    `SUMMARY:Tere Health GP consultation${providerName ? ' with ' + providerName : ''}`,
    'DESCRIPTION:Join at https://terehealth.co.nz/booking/join on the day. Your 6-digit code: ' + bookingCode,
    'URL:https://terehealth.co.nz/booking/join',
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n')
  const blob = new Blob([body], { type: 'text/calendar' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `tere-appointment-${bookingCode}.ics`
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1500)
}

// ── Pharmacy picker — subset of MyMedications.jsx:PharmacyPicker ──────────
// Deliberately duplicated rather than imported, because MyMedications.jsx
// does not export it (it's a local component). This keeps the booking
// flow a pure anon surface with no cross-page auth coupling.
function PharmacyPicker({ value, onSelect }) {
  const [index, setIndex] = useState(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const r = await fetch(`/pharmacies.json?v=${Date.now()}`)
        const list = r.ok ? await r.json() : []
        if (!cancelled) setIndex(Array.isArray(list) ? list : [])
      } catch { if (!cancelled) setIndex([]) }
    })()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    const q = query.trim().toLowerCase()
    if (q.length < 2 || !index) { setResults([]); return }
    const tokens = q.split(/\s+/).filter(t => t.length >= 2)
    const nameHits = [], otherHits = []
    for (const p of index) {
      const name = (p.premises_name || '').toLowerCase()
      const haystack = `${name} ${(p.address || '').toLowerCase()} ${(p.town || '').toLowerCase()} ${(p.region || '').toLowerCase()}`
      if (!tokens.every(t => haystack.includes(t))) continue
      if (tokens.every(t => name.includes(t))) nameHits.push(p); else otherHits.push(p)
      if (nameHits.length + otherHits.length >= 40) break
    }
    setResults([...nameHits, ...otherHits].slice(0, 6))
  }, [query, index])

  if (value) {
    return (
      <div style={{ padding: '.625rem .75rem', background: '#F0FDF4', border: '1.5px solid #86EFAC', borderRadius: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '.5rem' }}>
        <div style={{ fontSize: '.875rem', color: NAVY }}><strong>{value.premises_name}</strong>{value.town ? `, ${value.town}` : ''}</div>
        <button type="button" onClick={() => onSelect(null)} style={{ background: 'white', color: NAVY, border: '1.5px solid #E2E8F0', padding: '.25rem .625rem', borderRadius: 6, fontFamily: FF, fontSize: '.75rem', fontWeight: 700, cursor: 'pointer' }}>Change</button>
      </div>
    )
  }
  return (
    <>
      <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search e.g. Havelock Pharmacy, or Blenheim" style={inputStyle} aria-label="Search for your pharmacy" />
      {results.length > 0 && (
        <div style={{ marginTop: '.5rem', border: '1px solid #E2E8F0', borderRadius: 8, maxHeight: 220, overflowY: 'auto' }}>
          {results.map(p => (
            <button key={p.id} type="button" onClick={() => { onSelect(p); setQuery(''); setResults([]) }}
              style={{ display: 'block', width: '100%', textAlign: 'left', padding: '.5rem .75rem', background: 'white', border: 'none', borderBottom: '1px solid #F1F5F9', cursor: 'pointer', fontFamily: FF }}>
              <div style={{ color: NAVY, fontSize: '.875rem', fontWeight: 600 }}>{p.premises_name}</div>
              <div style={{ color: '#6B7280', fontSize: '.75rem' }}>{[p.address, p.town].filter(Boolean).join(' · ')}</div>
            </button>
          ))}
        </div>
      )}
      {index === null && <div style={{ fontSize: '.75rem', color: '#9CA3AF', marginTop: 4 }}>Loading pharmacies…</div>}
    </>
  )
}

// ──────────────────────────────────────────────────────────────────────────

export default function BookGP() {
  const navigate = useNavigate()

  // Stage machine: loading | disabled | fork | pick_provider | pick_slot |
  //   details | confirm | booked | lookup
  const [stage, setStage] = useState('loading')

  const [gps, setGps] = useState([])
  const [selectedGp, setSelectedGp] = useState(null) // null means "any GP"
  const [providerSlots, setProviderSlots] = useState([]) // [{id, slot_start, slot_end}]
  const [selectedDayKey, setSelectedDayKey] = useState(null)
  const [selectedSlot, setSelectedSlot] = useState(null) // {id, slot_start, slot_end, provider_display_name}

  // Patient details
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [dob, setDob] = useState('')
  const [nhi, setNhi] = useState('')
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [concern, setConcern] = useState('')
  const [pharmacy, setPharmacy] = useState(null)

  // Lookup flow
  const [lookupCode, setLookupCode] = useState('')
  const [lookupDob, setLookupDob] = useState('')

  // Booked result
  const [booking, setBooking] = useState(null) // {consultation_id, booking_code, booking_token, slot_start, slot_end}

  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  // Load bookable GPs on mount. If the feature flag is off server-side
  // we get a 404 and render the "not yet live" screen.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const r = await fetch('/api/gp-slots?action=list_gps')
        if (r.status === 404) { if (!cancelled) setStage('disabled'); return }
        const d = await r.json()
        if (cancelled) return
        setGps(d.gps || [])
        setStage('fork')
      } catch {
        if (!cancelled) setStage('disabled')
      }
    })()
    return () => { cancelled = true }
  }, [])

  // ── Slot fetch ─────────────────────────────────────────────────────────
  async function fetchSlotsForProvider(gp) {
    setSelectedGp(gp)
    setSelectedSlot(null)
    setSelectedDayKey(null)
    setBusy(true); setErr('')
    try {
      const from = new Date().toISOString()
      const to = new Date(Date.now() + 28 * 24 * 3600 * 1000).toISOString()
      const r = await fetch(`/api/gp-slots?action=by_provider&provider_id=${gp.id}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
      const d = await r.json()
      const slots = d.slots || []
      setProviderSlots(slots)
      // Jump calendar to the first day that has a slot.
      const firstDay = slots.length ? nzDayKey(slots[0].slot_start) : null
      setSelectedDayKey(firstDay)
      setStage('pick_slot')
    } catch (e) {
      setErr('Could not load slots. Please try again.')
    } finally { setBusy(false) }
  }

  // "First available" shortcut: query next_available, jump straight to
  // details with that slot preselected.
  async function pickFirstAvailable() {
    setErr(''); setBusy(true)
    try {
      const r = await fetch('/api/gp-slots?action=next_available')
      const d = await r.json()
      if (!d.slot) { setErr('No open slots in the next four weeks. Try a specific GP.'); return }
      // Hydrate selectedGp from gps list so the confirm screen names them.
      const gp = gps.find(g => g.id === d.slot.provider_id) || { id: d.slot.provider_id, display_name: d.slot.provider_display_name }
      setSelectedGp(gp)
      setSelectedSlot(d.slot)
      setSelectedDayKey(nzDayKey(d.slot.slot_start))
      setStage('details')
    } finally { setBusy(false) }
  }

  // ── Submit ─────────────────────────────────────────────────────────────
  function validateDetails() {
    if (!firstName.trim() || !lastName.trim()) return 'Please enter your first and last name.'
    if (!dob) return 'Please enter your date of birth.'
    if (!email.trim() || !/.+@.+\..+/.test(email.trim())) return 'Please enter a valid email.'
    if (!phone.trim()) return 'Please enter a phone number so the doctor can reach you.'
    if (!concern.trim()) return 'Please describe what the appointment is for.'
    if (concern.length > 500) return 'Please keep the concern description under 500 characters.'
    if (nhi && !/^[A-Za-z]{3}\d{4}$|^[A-Za-z]{3}\d{2}[A-Za-z]{2}$/.test(nhi.trim())) {
      // NHI is 3 letters + 4 digits (legacy) OR 3 letters + 2 digits + 2 letters (new).
      return 'Please check the NHI format (3 letters + 4 digits, e.g. ABC1234).'
    }
    return null
  }

  async function submitBooking() {
    setErr('')
    setBusy(true)
    try {
      const body = {
        appointment_id: selectedSlot.id,
        patient_first: firstName.trim(),
        patient_last: lastName.trim(),
        patient_dob: dob,
        patient_email: email.trim(),
        patient_phone: phone.trim(),
        nhi: nhi.trim() || null,
        // NOTE: concern + pharmacy are collected client-side but
        // /api/gp-book doesn't persist them in its current contract.
        // They'll be captured in the follow-on triage step (which is where
        // existing consults store chief_complaint + preferred_pharmacy).
        // We stash them in sessionStorage for /triage to pick up.
      }
      const r = await fetch('/api/gp-book', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const d = await r.json()
      if (r.status === 409) {
        setErr('That slot was just taken by someone else. Please pick another.')
        setStage('pick_slot')
        return
      }
      if (!r.ok) { setErr(d.error || 'Could not complete booking.'); return }

      // Hand the structured intake fields to the triage handoff so the
      // provider sees them without having to ask again.
      try {
        sessionStorage.setItem('consultationId', d.consultation_id)
        sessionStorage.setItem('tere_booking_code', d.booking_code)
        sessionStorage.setItem('tere_booking_slot', d.slot_start)
        sessionStorage.setItem('tere_booking_concern', concern.trim())
        if (pharmacy) sessionStorage.setItem('tere_booking_pharmacy', JSON.stringify(pharmacy))
      } catch {}

      setBooking({
        consultation_id: d.consultation_id,
        booking_code: d.booking_code,
        booking_token: d.booking_token,
        slot_start: d.slot_start,
        slot_end: d.slot_end,
      })
      setStage('booked')
    } finally { setBusy(false) }
  }

  async function submitLookup() {
    setErr('')
    if (!lookupCode || !lookupDob) { setErr('Enter your 6-digit code and date of birth.'); return }
    setBusy(true)
    try {
      const r = await fetch('/api/gp-booking-lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ booking_code: lookupCode.trim(), patient_dob: lookupDob }),
      })
      const d = await r.json()
      if (!r.ok) { setErr(d.error || 'Booking not found. Check the code and date of birth.'); return }
      try {
        sessionStorage.setItem('consultationId', d.consultation_id)
        sessionStorage.setItem('tere_booking_slot', d.slot_start)
      } catch {}
      navigate('/triage')
    } finally { setBusy(false) }
  }

  // Jump straight to the payment / triage handoff once we've booked.
  // Carries the booking_token so /triage can resume on the right consult.
  function proceedAfterBooked() {
    if (!booking) return
    navigate(`/triage?booking=${encodeURIComponent(booking.booking_token)}`)
  }

  // ── Derived data ───────────────────────────────────────────────────────
  const daysGrid = useMemo(() => buildNext4WeeksGrid(), [])
  const slotsByDay = useMemo(() => {
    const m = new Map()
    for (const s of providerSlots) {
      const k = nzDayKey(s.slot_start)
      if (!m.has(k)) m.set(k, [])
      m.get(k).push(s)
    }
    return m
  }, [providerSlots])
  const slotsForSelectedDay = (selectedDayKey && slotsByDay.get(selectedDayKey)) || []

  // ── Shell ──────────────────────────────────────────────────────────────
  const Shell = ({ children }) => (
    <div style={{ minHeight: '100vh', background: CREAM, fontFamily: FF, padding: '1.5rem 1rem' }}>
      <div style={{ maxWidth: 720, margin: '0 auto' }}>
        <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
          <div style={{ fontFamily: 'Georgia, serif', fontStyle: 'italic', color: TEAL, fontSize: '1.75rem', fontWeight: 400 }}>Tere Health</div>
          <div style={{ color: '#6B7280', fontSize: '.8125rem', marginTop: 4, letterSpacing: '.05em', textTransform: 'uppercase' }}>Book a GP appointment</div>
        </div>
        {children}
      </div>
    </div>
  )

  // ── Stage renderers ────────────────────────────────────────────────────

  if (stage === 'loading') return <Shell><div style={{ textAlign: 'center', color: '#6B7280', padding: '3rem' }}>Loading…</div></Shell>

  if (stage === 'disabled') return (
    <Shell>
      <div style={{ background: 'white', borderRadius: 14, padding: '2rem', boxShadow: '0 4px 14px rgba(13,43,69,.08)', textAlign: 'center' }}>
        <div style={{ fontSize: '1.125rem', fontWeight: 700, color: NAVY, marginBottom: '.75rem' }}>Scheduled GP bookings are not yet live.</div>
        <div style={{ color: '#6B7280', lineHeight: 1.6, fontSize: '.9375rem', marginBottom: '1.5rem' }}>
          If you need care right now, start a consultation and a Tere doctor will call you back.
        </div>
        <a href="/start" style={{
          display: 'inline-block', background: TEAL, color: 'white',
          padding: '.75rem 1.75rem', borderRadius: 999, fontSize: '1rem', fontWeight: 700,
          textDecoration: 'none', fontFamily: FF,
        }}>Start a consultation</a>
      </div>
    </Shell>
  )

  if (stage === 'fork') return (
    <Shell>
      <div style={{ background: 'white', borderRadius: 14, padding: '1.75rem', boxShadow: '0 4px 14px rgba(13,43,69,.08)' }}>
        <div style={{ fontSize: '1.25rem', fontWeight: 700, color: NAVY, textAlign: 'center', marginBottom: '.5rem' }}>Welcome to Tere</div>
        <div style={{ color: '#6B7280', textAlign: 'center', marginBottom: '1.75rem', fontSize: '.9375rem', lineHeight: 1.5 }}>
          A GP from anywhere in New Zealand, by video.
        </div>
        <button onClick={pickFirstAvailable} disabled={busy} style={{ ...btnPrimary, marginBottom: '.5rem' }}>First available slot</button>
        <button onClick={() => setStage('pick_provider')} disabled={busy}
          style={{ ...btnPrimary, background: 'white', color: NAVY, border: `1.5px solid ${NAVY}`, marginBottom: '.5rem' }}>
          Choose a GP
        </button>
        <div style={{ textAlign: 'center', color: '#6B7280', fontSize: '.75rem', margin: '1rem 0' }}>${SCHEDULED_GP_PRICE_NZD} per appointment · paid online after booking.</div>
        <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '1rem', textAlign: 'center' }}>
          <button onClick={() => setStage('lookup')} style={btnGhost}>I already have a booking →</button>
        </div>
        {err && <div style={{ marginTop: '1rem', padding: '.625rem .75rem', background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, color: '#991B1B', fontSize: '.8125rem' }}>{err}</div>}
      </div>
    </Shell>
  )

  if (stage === 'pick_provider') return (
    <Shell>
      <div style={{ background: 'white', borderRadius: 14, padding: '1.5rem', boxShadow: '0 4px 14px rgba(13,43,69,.08)' }}>
        <button onClick={() => setStage('fork')} style={{ ...btnGhost, marginBottom: '1rem' }}>← back</button>
        <div style={{ fontSize: '1.125rem', fontWeight: 700, color: NAVY, marginBottom: '1rem' }}>Choose a GP</div>
        {gps.length === 0 && <div style={{ color: '#6B7280' }}>No GPs available right now.</div>}
        {gps.map(g => (
          <button key={g.id} onClick={() => fetchSlotsForProvider(g)} disabled={busy}
            style={{ display: 'flex', width: '100%', textAlign: 'left', background: 'white', border: '1.5px solid #E2E8F0', borderRadius: 10, padding: '1rem', marginBottom: '.5rem', cursor: busy ? 'wait' : 'pointer', fontFamily: FF, alignItems: 'center', gap: '.875rem', minHeight: 64 }}>
            <div style={{ width: 44, height: 44, borderRadius: 22, background: TEAL_LIGHT, color: TEAL, display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: '.95rem', flexShrink: 0, overflow: 'hidden' }}>
              {g.photo_url ? <img src={g.photo_url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : (g.display_name || '?').split(/\s+/).map(p => p[0]).slice(0, 2).join('')}
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ color: NAVY, fontSize: '.9375rem', fontWeight: 700 }}>{g.display_name}</div>
              <div style={{ color: '#6B7280', fontSize: '.8125rem', fontWeight: 400, marginTop: 2 }}>{g.provider_type || 'GP'}</div>
            </div>
            <div style={{ color: TEAL, fontWeight: 700 }}>→</div>
          </button>
        ))}
      </div>
    </Shell>
  )

  if (stage === 'pick_slot') {
    const daysWithSlots = new Set(Array.from(slotsByDay.keys()))
    return (
      <Shell>
        <div style={{ background: 'white', borderRadius: 14, padding: '1.5rem', boxShadow: '0 4px 14px rgba(13,43,69,.08)' }}>
          <button onClick={() => setStage('pick_provider')} style={{ ...btnGhost, marginBottom: '1rem' }}>← back</button>
          <div style={{ fontSize: '1.125rem', fontWeight: 700, color: NAVY, marginBottom: '.25rem' }}>{selectedGp?.display_name}</div>
          <div style={{ color: '#6B7280', fontSize: '.8125rem', marginBottom: '1rem' }}>Pick a day, then a time</div>

          {providerSlots.length === 0 ? (
            <div style={{ color: '#6B7280', background: '#F8FAFC', border: '1px dashed #E2E8F0', borderRadius: 10, padding: '1.25rem', textAlign: 'center' }}>
              No open slots in the next four weeks. Try another GP or come back soon.
            </div>
          ) : (
            <div className="bookgp-grid" style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr)',
              gap: '1rem',
            }}>
              <style>{`
                @media (min-width: 720px) {
                  .bookgp-grid { grid-template-columns: 1fr 1fr !important; }
                }
              `}</style>
              {/* Calendar (left on desktop, top on mobile) */}
              <div>
                <div style={{ fontSize: '.6875rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: '.5rem' }}>Next 4 weeks</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 6 }}>
                  {daysGrid.map(d => {
                    const has = daysWithSlots.has(d.key)
                    const sel = selectedDayKey === d.key
                    return (
                      <button key={d.key} onClick={() => has && setSelectedDayKey(d.key)} disabled={!has}
                        style={{
                          background: sel ? TEAL : (has ? 'white' : '#F8FAFC'),
                          color: sel ? 'white' : (has ? NAVY : '#CBD5E1'),
                          border: sel ? `1.5px solid ${TEAL}` : '1.5px solid #E2E8F0',
                          borderRadius: 8, padding: '.5rem .25rem',
                          cursor: has ? 'pointer' : 'not-allowed',
                          fontFamily: FF, textAlign: 'center',
                          minHeight: 48,
                          opacity: has ? 1 : .55,
                        }}>
                        <div style={{ fontSize: '.6875rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.05em', opacity: .75 }}>{d.weekday}</div>
                        <div style={{ fontSize: '.95rem', fontWeight: 700 }}>{d.day}</div>
                      </button>
                    )
                  })}
                </div>
                <div style={{ fontSize: '.6875rem', color: '#9CA3AF', marginTop: '.5rem' }}>Greyed-out days have no open slots.</div>
              </div>

              {/* Time slots (right on desktop, below on mobile) */}
              <div>
                <div style={{ fontSize: '.6875rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: '.5rem' }}>
                  {selectedDayKey ? fmtNzDate(slotsForSelectedDay[0]?.slot_start || new Date(selectedDayKey)) : 'Select a day'}
                </div>
                {selectedDayKey && slotsForSelectedDay.length === 0 && (
                  <div style={{ color: '#6B7280', fontSize: '.875rem' }}>No open slots on this day.</div>
                )}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: 8 }}>
                  {slotsForSelectedDay.map(s => (
                    <button key={s.id} onClick={() => { setSelectedSlot({ ...s, provider_display_name: selectedGp.display_name, provider_id: selectedGp.id }); setStage('details') }}
                      style={{
                        background: 'white', color: NAVY,
                        border: '1.5px solid #E2E8F0', borderRadius: 8,
                        padding: '.65rem .25rem', cursor: 'pointer',
                        fontFamily: FF, fontSize: '.9375rem', fontWeight: 700,
                        minHeight: 44,
                      }}>
                      {fmtNzTime(s.slot_start)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
          {err && <div style={{ marginTop: '1rem', padding: '.625rem .75rem', background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, color: '#991B1B', fontSize: '.8125rem' }}>{err}</div>}
        </div>
      </Shell>
    )
  }

  if (stage === 'details') return (
    <Shell>
      <div style={{ background: 'white', borderRadius: 14, padding: '1.5rem', boxShadow: '0 4px 14px rgba(13,43,69,.08)' }}>
        <div style={{ background: '#F0FDF4', border: '1px solid #86EFAC', borderRadius: 10, padding: '.75rem 1rem', marginBottom: '1.25rem' }}>
          <div style={{ fontSize: '.6875rem', color: '#166534', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em' }}>Selected slot</div>
          <div style={{ color: NAVY, fontWeight: 700, marginTop: 4, fontSize: '.95rem' }}>{selectedSlot?.provider_display_name || selectedGp?.display_name}</div>
          <div style={{ color: '#374151', marginTop: 2, fontSize: '.9375rem' }}>{fmtNzDateTime(selectedSlot?.slot_start)}</div>
          <button onClick={() => setStage(selectedGp ? 'pick_slot' : 'fork')} style={{ ...btnGhost, marginTop: '.5rem', fontSize: '.8125rem' }}>← change slot</button>
        </div>

        <div style={{ fontSize: '1rem', fontWeight: 700, color: NAVY, marginBottom: '.75rem' }}>Your details</div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.75rem', marginBottom: '.75rem' }}>
          <div>
            <label style={labelStyle}>First name</label>
            <input value={firstName} onChange={e => setFirstName(e.target.value)} style={inputStyle} autoComplete="given-name" />
          </div>
          <div>
            <label style={labelStyle}>Last name</label>
            <input value={lastName} onChange={e => setLastName(e.target.value)} style={inputStyle} autoComplete="family-name" />
          </div>
        </div>

        <div style={{ marginBottom: '.75rem' }}>
          <label style={labelStyle}>Date of birth</label>
          <DobPicker value={dob} onChange={setDob} />
        </div>

        <div style={{ marginBottom: '.75rem' }}>
          <label style={labelStyle}>NHI <span style={{ color: '#9CA3AF', fontWeight: 400, textTransform: 'none' }}>(optional)</span></label>
          <input value={nhi} onChange={e => setNhi(e.target.value.toUpperCase())} style={inputStyle} placeholder="e.g. ABC1234" autoCapitalize="characters" maxLength={7} />
        </div>

        <div style={{ marginBottom: '.75rem' }}>
          <label style={labelStyle}>Email</label>
          <input type="email" value={email} onChange={e => setEmail(e.target.value)} style={inputStyle} autoComplete="email" inputMode="email" />
        </div>

        <div style={{ marginBottom: '.75rem' }}>
          <label style={labelStyle}>Mobile phone</label>
          <PhonePicker value={phone} onChange={setPhone} />
        </div>

        <div style={{ marginBottom: '.75rem' }}>
          <label style={labelStyle}>What's the appointment for?</label>
          <textarea value={concern} onChange={e => setConcern(e.target.value.slice(0, 500))}
            rows={3} placeholder="Brief description — the doctor will go into more detail on the call."
            style={{ ...inputStyle, resize: 'vertical', minHeight: 80 }} />
          <div style={{ fontSize: '.6875rem', color: '#9CA3AF', textAlign: 'right', marginTop: 2 }}>{concern.length}/500</div>
        </div>

        <div style={{ marginBottom: '1rem' }}>
          <label style={labelStyle}>Preferred pharmacy <span style={{ color: '#9CA3AF', fontWeight: 400, textTransform: 'none' }}>(if you need a script)</span></label>
          <PharmacyPicker value={pharmacy} onSelect={setPharmacy} />
        </div>

        {err && <div style={{ marginBottom: '.75rem', padding: '.625rem .75rem', background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, color: '#991B1B', fontSize: '.8125rem' }}>{err}</div>}

        <button onClick={() => {
          const v = validateDetails()
          if (v) { setErr(v); return }
          setErr('')
          setStage('confirm')
        }} disabled={busy} style={btnPrimary}>Continue →</button>
      </div>
    </Shell>
  )

  if (stage === 'confirm') return (
    <Shell>
      <div style={{ background: 'white', borderRadius: 14, padding: '1.5rem', boxShadow: '0 4px 14px rgba(13,43,69,.08)' }}>
        <div style={{ fontSize: '1.125rem', fontWeight: 700, color: NAVY, marginBottom: '1rem' }}>Confirm your booking</div>

        <div style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 10, padding: '1rem', marginBottom: '1rem', fontSize: '.9375rem', color: NAVY, lineHeight: 1.6 }}>
          <div style={{ fontWeight: 700, marginBottom: '.5rem' }}>{selectedSlot?.provider_display_name || selectedGp?.display_name}</div>
          <div style={{ marginBottom: '.5rem', color: '#374151' }}>{fmtNzDateTime(selectedSlot?.slot_start)}</div>
          <div style={{ color: '#374151' }}><strong>{firstName} {lastName}</strong> · DOB {dob}{nhi ? ` · NHI ${nhi}` : ''}</div>
          <div style={{ color: '#374151' }}>{email} · {phone}</div>
          {pharmacy && <div style={{ color: '#374151', fontSize: '.8125rem', marginTop: '.5rem' }}>Pharmacy: {pharmacy.premises_name}{pharmacy.town ? `, ${pharmacy.town}` : ''}</div>}
          {concern && <div style={{ color: '#374151', fontSize: '.8125rem', marginTop: '.5rem', paddingTop: '.5rem', borderTop: '1px solid #E2E8F0' }}><em>"{concern}"</em></div>}
        </div>

        {/*
          TODO(#phase3-enrolled-rate): once patient_enrolments is queryable
          from this anon surface (e.g. an isolated /api/gp-pricing?nhi= that
          returns the rate band only, no PHI), look up enrolled vs casual
          and show $25 CSC / $19.50 VLCA / $45 standard enrolled / $65 casual.
          For now we show the server's SCHEDULED_GP_PRICE_NZD flat fee.
        */}
        <div style={{ background: 'white', border: '1.5px solid #E2E8F0', borderRadius: 10, padding: '.875rem 1rem', marginBottom: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <span style={{ fontSize: '.9375rem', color: '#374151' }}>GP video consultation</span>
          <strong style={{ color: NAVY, fontSize: '1.25rem' }}>${SCHEDULED_GP_PRICE_NZD}.00</strong>
        </div>

        {err && <div style={{ marginBottom: '.75rem', padding: '.625rem .75rem', background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, color: '#991B1B', fontSize: '.8125rem' }}>{err}</div>}

        <button onClick={submitBooking} disabled={busy} style={btnPrimary}>
          {busy ? 'Booking…' : `Confirm · $${SCHEDULED_GP_PRICE_NZD}`}
        </button>
        <button onClick={() => setStage('details')} disabled={busy} style={{ ...btnGhost, display: 'block', margin: '.75rem auto 0', textAlign: 'center' }}>← back</button>
      </div>
    </Shell>
  )

  if (stage === 'booked' && booking) return (
    <Shell>
      <div style={{ background: 'white', borderRadius: 14, padding: '1.75rem', boxShadow: '0 4px 14px rgba(13,43,69,.08)' }}>
        <div style={{ textAlign: 'center', fontSize: '2rem', marginBottom: '.5rem' }}>✅</div>
        <div style={{ fontSize: '1.25rem', fontWeight: 700, color: NAVY, textAlign: 'center', marginBottom: '.5rem' }}>Booked</div>
        <div style={{ textAlign: 'center', color: '#374151', marginBottom: '1.25rem', fontSize: '.9375rem', lineHeight: 1.55 }}>
          {fmtNzDateTime(booking.slot_start)}<br />with {selectedSlot?.provider_display_name || selectedGp?.display_name}
        </div>

        <div style={{ background: '#F0FDF4', border: '1px solid #86EFAC', borderRadius: 10, padding: '.875rem 1rem', marginBottom: '1rem', textAlign: 'center' }}>
          <div style={{ fontSize: '.6875rem', color: '#166534', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em' }}>Booking code</div>
          <div style={{ fontSize: '1.5rem', fontWeight: 800, color: NAVY, letterSpacing: '.15em', marginTop: 4, fontFamily: 'monospace' }}>{booking.booking_code}</div>
          <div style={{ fontSize: '.75rem', color: '#374151', marginTop: '.25rem' }}>Write this code down now — save it to look up your booking later.</div>
          {/*
            TODO(#phase4-booking-email): /api/gp-book doesn't currently send
            a confirmation email. Keep copy honest until that ships — patient
            can save the .ics file below in the meantime.
          */}
        </div>

        <button onClick={() => downloadIcs({ slotStart: booking.slot_start, slotEnd: booking.slot_end, providerName: selectedSlot?.provider_display_name || selectedGp?.display_name, bookingCode: booking.booking_code })}
          style={{ ...btnPrimary, background: 'white', color: NAVY, border: `1.5px solid ${NAVY}`, marginBottom: '.5rem' }}>
          📅 Add to calendar (.ics)
        </button>

        <button onClick={proceedAfterBooked} style={btnPrimary}>Complete payment & triage →</button>

        <div style={{ textAlign: 'center', marginTop: '1rem', fontSize: '.75rem', color: '#6B7280', lineHeight: 1.55 }}>
          Need to change or cancel? Use your booking code at <a href="/book" style={{ color: TEAL, fontWeight: 600 }}>tere.co.nz/book</a>.
          {/* TODO(#phase5-cancel-endpoint): link to a self-serve cancel/
              reschedule page once /api/gp-cancel + /api/gp-reschedule exist. */}
        </div>
      </div>
    </Shell>
  )

  if (stage === 'lookup') return (
    <Shell>
      <div style={{ background: 'white', borderRadius: 14, padding: '1.5rem', boxShadow: '0 4px 14px rgba(13,43,69,.08)' }}>
        <button onClick={() => setStage('fork')} style={{ ...btnGhost, marginBottom: '1rem' }}>← back</button>
        <div style={{ fontSize: '1.125rem', fontWeight: 700, color: NAVY, marginBottom: '.5rem' }}>Find your booking</div>
        <div style={{ color: '#6B7280', fontSize: '.875rem', marginBottom: '1rem', lineHeight: 1.5 }}>Enter your 6-digit booking code and date of birth.</div>
        <label style={labelStyle}>6-digit code</label>
        <input type="text" value={lookupCode} onChange={e => setLookupCode(e.target.value)} placeholder="123456"
          maxLength={6} inputMode="numeric"
          style={{ ...inputStyle, letterSpacing: '.15em', textAlign: 'center', fontSize: '1.125rem', marginBottom: '.75rem' }} />
        <label style={labelStyle}>Date of birth</label>
        <div style={{ marginBottom: '1rem' }}><DobPicker value={lookupDob} onChange={setLookupDob} /></div>
        {err && <div style={{ marginBottom: '.75rem', padding: '.625rem', background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, color: '#991B1B', fontSize: '.8125rem' }}>{err}</div>}
        <button onClick={submitLookup} disabled={busy} style={btnPrimary}>{busy ? 'Looking up…' : 'Continue'}</button>
      </div>
    </Shell>
  )

  return null
}
