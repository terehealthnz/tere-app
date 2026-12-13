// AppointmentSlotGrid — pure render.
//
// Rows = providers, columns = days in the dayWindow. Each cell shows a
// stack of slots (a slot per time). Click a cell to create a new slot
// at the clicked time; click an existing slot card to edit/cancel.
//
// Props:
//   providers  : [{ id, first_name, last_name, credential? }]
//   slots      : [{ id, provider_id, start_at, end_at, slot_type, capacity, booked_count, cancelled_at }]
//   bookings   : [{ id, slot_id, status, patient_id, consultation_id }]
//   dayWindow  : { from: Date, to: Date } — inclusive of the "from" day
//                                           (grid shows 7 days starting
//                                           at the from-day in NZT)
//   onCellClick(providerId, dayIsoDate, startAtIso|null, slotRow|null)
//
// Keeps styling consistent with AdminPractices.jsx: Plus Jakarta Sans,
// navy + teal + teal-light bento cards. No network calls here.

import React, { useMemo } from 'react'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const TEAL_LIGHT = '#D4EEF0'
const AMBER = '#B45309'
const RED  = '#992E2E'
const GREY = '#64748B'
const FF   = 'Plus Jakarta Sans, sans-serif'
const TZ   = 'Pacific/Auckland'

function nzDateKey(iso) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(iso))
}

function nzTime(iso) {
  return new Intl.DateTimeFormat('en-NZ', {
    timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(iso))
}

function nzDayHeader(isoDate) {
  const dt = new Date(isoDate + 'T12:00:00Z')
  return dt.toLocaleDateString('en-NZ', {
    timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short',
  })
}

const SLOT_TYPE_COLOR = {
  standard:   { bg: '#EEF6F7', border: TEAL_LIGHT, label: 'Standard' },
  long:       { bg: '#E0F2FE', border: '#7DD3FC', label: 'Long' },
  telehealth: { bg: '#F0FDF4', border: '#86EFAC', label: 'Telehealth' },
  acute:      { bg: '#FEF3C7', border: '#FDE68A', label: 'Acute' },
  admin:      { bg: '#F1F5F9', border: '#CBD5E1', label: 'Admin' },
}

function slotBadge(slot) {
  if (slot.cancelled_at) {
    return { bg: '#F1F5F9', border: '#CBD5E1', fg: GREY, text: 'Cancelled' }
  }
  if (slot.booked_count >= slot.capacity) {
    return { bg: '#FEE2E2', border: '#FCA5A5', fg: RED, text: `Full ${slot.booked_count}/${slot.capacity}` }
  }
  if (slot.booked_count > 0) {
    return { bg: '#FEF3C7', border: '#FDE68A', fg: AMBER, text: `Booked ${slot.booked_count}/${slot.capacity}` }
  }
  return { bg: '#F0FDF4', border: '#86EFAC', fg: '#065F46', text: 'Open' }
}

export default function AppointmentSlotGrid({
  providers = [],
  slots = [],
  bookings = [],
  dayWindow,
  onCellClick,
}) {
  // Compute 7 day columns starting at dayWindow.from (in NZT).
  const dayCols = useMemo(() => {
    const from = dayWindow?.from ? new Date(dayWindow.from) : new Date()
    const out = []
    for (let i = 0; i < 7; i += 1) {
      const d = new Date(from.getTime() + i * 86400000)
      out.push(nzDateKey(d.toISOString()))
    }
    return out
  }, [dayWindow?.from])

  // Index slots: providerId -> dayKey -> [slot...]
  const slotsByCell = useMemo(() => {
    const idx = {}
    for (const s of slots) {
      const dayKey = nzDateKey(s.start_at)
      if (!idx[s.provider_id]) idx[s.provider_id] = {}
      if (!idx[s.provider_id][dayKey]) idx[s.provider_id][dayKey] = []
      idx[s.provider_id][dayKey].push(s)
    }
    for (const pid of Object.keys(idx)) {
      for (const dk of Object.keys(idx[pid])) {
        idx[pid][dk].sort((a, b) => new Date(a.start_at) - new Date(b.start_at))
      }
    }
    return idx
  }, [slots])

  // Index bookings by slot.
  const bookingsBySlot = useMemo(() => {
    const idx = {}
    for (const b of bookings) {
      if (!idx[b.slot_id]) idx[b.slot_id] = []
      idx[b.slot_id].push(b)
    }
    return idx
  }, [bookings])

  function handleCellBackdropClick(providerId, dayKey) {
    if (typeof onCellClick === 'function') onCellClick(providerId, dayKey, null, null)
  }

  function handleSlotClick(e, providerId, dayKey, slot) {
    e.stopPropagation()
    if (typeof onCellClick === 'function') onCellClick(providerId, dayKey, slot.start_at, slot)
  }

  return (
    <div style={{ fontFamily: FF, color: NAVY }}>
      <div style={{ overflowX: 'auto', border: '1px solid #E2E8F0', borderRadius: 12, background: 'white' }}>
        <table style={{ width: '100%', borderCollapse: 'separate', borderSpacing: 0, fontSize: '.8125rem' }}>
          <thead>
            <tr style={{ background: TEAL_LIGHT }}>
              <th style={{ ...thStyle, position: 'sticky', left: 0, background: TEAL_LIGHT, zIndex: 2, minWidth: 180 }}>Provider</th>
              {dayCols.map(d => (
                <th key={d} style={{ ...thStyle, minWidth: 180 }}>
                  {nzDayHeader(d)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {providers.length === 0 && (
              <tr>
                <td colSpan={dayCols.length + 1} style={{ padding: '1.5rem', textAlign: 'center', color: GREY }}>
                  No providers to show. Adjust filters or add shifts.
                </td>
              </tr>
            )}
            {providers.map(p => (
              <tr key={p.id}>
                <td style={{ ...tdProvider, position: 'sticky', left: 0, background: 'white', zIndex: 1 }}>
                  <div style={{ fontWeight: 600 }}>
                    {p.first_name || ''} {p.last_name || ''}
                  </div>
                  {p.credential && (
                    <div style={{ fontSize: '.6875rem', color: GREY }}>{p.credential}</div>
                  )}
                </td>
                {dayCols.map(dayKey => {
                  const daySlots = slotsByCell[p.id]?.[dayKey] || []
                  return (
                    <td key={dayKey}
                        onClick={() => handleCellBackdropClick(p.id, dayKey)}
                        style={tdCell}>
                      {daySlots.length === 0 ? (
                        <div style={emptyCell}>+ add slot</div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          {daySlots.map(s => {
                            const typeColor = SLOT_TYPE_COLOR[s.slot_type] || SLOT_TYPE_COLOR.standard
                            const badge = slotBadge(s)
                            const bList = bookingsBySlot[s.id] || []
                            const activeBookings = bList.filter(b =>
                              b.status !== 'cancelled' && b.status !== 'no_show'
                            )
                            return (
                              <button type="button"
                                      key={s.id}
                                      onClick={(e) => handleSlotClick(e, p.id, dayKey, s)}
                                      style={{
                                        textAlign: 'left',
                                        background: typeColor.bg,
                                        border: `1px solid ${typeColor.border}`,
                                        borderRadius: 8,
                                        padding: '.4rem .5rem',
                                        fontFamily: FF,
                                        cursor: 'pointer',
                                        color: NAVY,
                                        opacity: s.cancelled_at ? 0.55 : 1,
                                      }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '.25rem' }}>
                                  <span style={{ fontWeight: 600, fontSize: '.8125rem' }}>
                                    {nzTime(s.start_at)}
                                  </span>
                                  <span style={{
                                    fontSize: '.625rem', fontWeight: 600,
                                    background: badge.bg, border: `1px solid ${badge.border}`,
                                    color: badge.fg,
                                    padding: '1px 6px', borderRadius: 999,
                                    whiteSpace: 'nowrap',
                                  }}>
                                    {badge.text}
                                  </span>
                                </div>
                                <div style={{ fontSize: '.6875rem', color: GREY, marginTop: 2 }}>
                                  {typeColor.label} · {s.duration_minutes} min
                                </div>
                                {activeBookings.length > 0 && (
                                  <div style={{ fontSize: '.625rem', color: GREY, marginTop: 2 }}>
                                    {activeBookings.length} patient{activeBookings.length === 1 ? '' : 's'}
                                  </div>
                                )}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

const thStyle = {
  padding: '.625rem .75rem',
  fontSize: '.6875rem',
  fontWeight: 700,
  textTransform: 'uppercase',
  letterSpacing: '.02em',
  color: TEAL,
  textAlign: 'left',
  borderBottom: '1px solid #CBD5E1',
}

const tdCell = {
  padding: 6,
  verticalAlign: 'top',
  borderBottom: '1px solid #F1F5F9',
  borderLeft: '1px solid #F1F5F9',
  cursor: 'pointer',
  minHeight: 64,
}

const tdProvider = {
  padding: '.75rem',
  verticalAlign: 'top',
  borderBottom: '1px solid #F1F5F9',
  borderRight: '1px solid #E2E8F0',
  minWidth: 180,
}

const emptyCell = {
  color: '#94A3B8',
  fontSize: '.6875rem',
  textAlign: 'center',
  padding: '.5rem 0',
  border: '1px dashed #E2E8F0',
  borderRadius: 8,
  background: '#FAFAFA',
}
