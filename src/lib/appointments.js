// Client helpers for the Appointment Slot Grid.
// Backend: api/_appointment-slots.js  (route "appointment-slots")
// Schema:  supabase/2026-12-12_appointment_slots.sql

import { apiFetch } from './api'

async function callJson(path, init) {
  const res = await apiFetch(path, init)
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(body?.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return body
}

export function listSlots({ providerId, from, to }) {
  const qs = new URLSearchParams({
    action: 'list_slots',
    provider_id: providerId,
    from: from instanceof Date ? from.toISOString() : String(from),
    to:   to   instanceof Date ? to.toISOString()   : String(to),
  }).toString()
  return callJson(`/api/appointment-slots?${qs}`)
}

export function listMyDay() {
  return callJson('/api/appointment-slots?action=my_day')
}

export function createSlot(slot) {
  return callJson('/api/appointment-slots', {
    method: 'POST',
    body: JSON.stringify({ action: 'create_slot', slot }),
  })
}

export function bulkCreateSlots(slots) {
  return callJson('/api/appointment-slots', {
    method: 'POST',
    body: JSON.stringify({ action: 'bulk_create_slots', slots }),
  })
}

export function cancelSlot(slotId, reason) {
  return callJson('/api/appointment-slots', {
    method: 'POST',
    body: JSON.stringify({ action: 'cancel_slot', slot_id: slotId, reason: reason || null }),
  })
}

export function bookSlot({ slotId, patientId, consultationId, bookedByPatient }) {
  return callJson('/api/appointment-slots', {
    method: 'POST',
    body: JSON.stringify({
      action: 'book_slot',
      slot_id: slotId,
      patient_id: patientId || null,
      consultation_id: consultationId || null,
      booked_by_patient: !!bookedByPatient,
    }),
  })
}

export function cancelBooking(bookingId, reason) {
  return callJson('/api/appointment-slots', {
    method: 'POST',
    body: JSON.stringify({ action: 'cancel_booking', booking_id: bookingId, reason }),
  })
}
