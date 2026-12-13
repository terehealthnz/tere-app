// Appointment Slot Grid — server endpoint.
//
// ROUTE NAME (for handler.js ROUTES map, integrator action required):
//   'appointment-slots': () => import('./_appointment-slots.js'),
//
// Register this route NOT 'appointments' — the existing 'appointments'
// slot in handler.js points at api/_appointments.js, which is a separate
// legacy endpoint (reservation-fee bookings + prescription templates).
// Co-locating two features under one route key would collide, so this
// endpoint takes a fresh key. Add 'appointment-slots' to the
// AUTH_REQUIRED_ROUTES Set alongside 'appointments' + 'get-queue'.
//
// Schema: supabase/2026-12-12_appointment_slots.sql
//
// Actions (all guarded by guardProvider):
//   GET  ?action=list_slots&provider_id=X&from=ISO&to=ISO
//   GET  ?action=my_day  (slots for caller in next 24h with bookings joined)
//   POST action=create_slot          { slot: {...} }
//   POST action=bulk_create_slots    { slots: [{...}, ...] }
//   POST action=cancel_slot          { slot_id, reason? }
//   POST action=book_slot            { slot_id, patient_id, consultation_id? }
//   POST action=cancel_booking       { booking_id, reason }
//
// Audit: every write emits an audit_logs row (append-only, enforced by
// triggers audit_logs_no_update + audit_logs_no_delete).

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

const VALID_SLOT_TYPES = new Set(['standard', 'long', 'telehealth', 'acute', 'admin'])
const MAX_BULK = 500  // enough for a 2-week schedule at 15-min slots for a single provider

function badReq(res, msg) { return res.status(400).json({ error: msg }) }

async function writeAudit(supabase, eventType, providerId, resourceId, metadata) {
  try {
    await supabase.from('audit_logs').insert({
      event_type: eventType,
      provider_id: providerId,
      resource_type: 'appointment_slot',
      resource_id: resourceId,
      metadata: metadata || {},
    })
  } catch (e) {
    // audit is append-only; best-effort. Never block the primary write.
    console.error('[appointment-slots] audit write failed:', e?.message || e)
  }
}

// Normalise + validate a slot payload before INSERT.
function normaliseSlot(input) {
  const out = {}
  if (!input || typeof input !== 'object') return { error: 'slot payload required' }

  out.provider_id = String(input.provider_id || '').trim()
  if (!out.provider_id) return { error: 'provider_id required' }

  const startMs = new Date(input.start_at).getTime()
  const endMs   = new Date(input.end_at).getTime()
  if (!Number.isFinite(startMs)) return { error: 'start_at invalid' }
  if (!Number.isFinite(endMs))   return { error: 'end_at invalid' }
  if (endMs <= startMs)          return { error: 'end_at must be after start_at' }
  out.start_at = new Date(startMs).toISOString()
  out.end_at   = new Date(endMs).toISOString()

  const dur = Number(input.duration_minutes)
  out.duration_minutes = Number.isFinite(dur) && dur > 0 && Number.isInteger(dur)
    ? dur
    : Math.max(1, Math.round((endMs - startMs) / 60000))

  const slotType = input.slot_type || 'standard'
  if (!VALID_SLOT_TYPES.has(slotType)) return { error: `slot_type must be one of ${[...VALID_SLOT_TYPES].join(', ')}` }
  out.slot_type = slotType

  const cap = input.capacity == null ? 1 : Number(input.capacity)
  if (!Number.isFinite(cap) || !Number.isInteger(cap) || cap < 1 || cap > 50) {
    return { error: 'capacity must be an integer between 1 and 50' }
  }
  out.capacity = cap

  if (input.pho_contract_id)   out.pho_contract_id = String(input.pho_contract_id)
  if (input.rural_practice_id) out.rural_practice_id = String(input.rural_practice_id)

  return { slot: out }
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  const me = auth.provider
  const supabase = admin()
  const method = req.method
  const action = req.query.action || req.body?.action

  try {
    // ── GET list_slots ────────────────────────────────────────────────────
    if (method === 'GET' && action === 'list_slots') {
      const provider_id = req.query.provider_id
      const from = req.query.from
      const to   = req.query.to
      if (!provider_id) return badReq(res, 'provider_id required')
      if (!from || !to)  return badReq(res, 'from + to required (ISO timestamps)')

      // Only admin/pho_coordinator can see another provider's full slot book.
      // A regular provider sees only their own slots.
      const isSelf = provider_id === me.id
      if (!isSelf && !me.is_admin && !me.is_pho_coordinator) {
        return res.status(403).json({ error: "Can only list your own slots unless admin or PHO coordinator" })
      }

      let q = supabase.from('appointment_slots')
        .select('id, provider_id, start_at, end_at, duration_minutes, slot_type, capacity, booked_count, pho_contract_id, rural_practice_id, cancelled_at, cancelled_reason')
        .eq('provider_id', provider_id)
        .gte('start_at', from)
        .lte('start_at', to)
        .order('start_at')

      const { data: slots, error } = await q
      if (error) return res.status(500).json({ error: error.message })

      const slotIds = (slots || []).map(s => s.id)
      let bookings = []
      if (slotIds.length) {
        const { data: bk } = await supabase.from('appointment_bookings')
          .select('id, slot_id, patient_id, consultation_id, status, booked_at, booked_by_patient, cancellation_reason, cancelled_at')
          .in('slot_id', slotIds)
        bookings = bk || []
      }
      return res.status(200).json({ slots: slots || [], bookings })
    }

    // ── GET my_day ────────────────────────────────────────────────────────
    if (method === 'GET' && action === 'my_day') {
      const now = new Date()
      const in24h = new Date(now.getTime() + 24 * 3600 * 1000)
      const { data: slots, error } = await supabase.from('appointment_slots')
        .select('id, provider_id, start_at, end_at, duration_minutes, slot_type, capacity, booked_count, pho_contract_id, rural_practice_id, cancelled_at, cancelled_reason')
        .eq('provider_id', me.id)
        .gte('start_at', now.toISOString())
        .lte('start_at', in24h.toISOString())
        .is('cancelled_at', null)
        .order('start_at')
      if (error) return res.status(500).json({ error: error.message })

      const slotIds = (slots || []).map(s => s.id)
      let bookings = []
      if (slotIds.length) {
        const { data: bk } = await supabase.from('appointment_bookings')
          .select('id, slot_id, patient_id, consultation_id, status, booked_at, booked_by_patient')
          .in('slot_id', slotIds)
          .not('status', 'in', '("cancelled","no_show")')
        bookings = bk || []
      }
      return res.status(200).json({ slots: slots || [], bookings })
    }

    // Everything below is POST.
    if (method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

    // ── create_slot ───────────────────────────────────────────────────────
    if (action === 'create_slot') {
      const parsed = normaliseSlot(req.body?.slot)
      if (parsed.error) return badReq(res, parsed.error)
      const row = parsed.slot

      // Non-admin providers may only create slots for themselves.
      if (row.provider_id !== me.id && !me.is_admin) {
        return res.status(403).json({ error: 'Can only create slots for yourself unless admin' })
      }

      const { data, error } = await supabase.from('appointment_slots').insert(row).select('id').single()
      if (error) return res.status(500).json({ error: error.message })
      await writeAudit(supabase, 'appointment_slot_created', me.id, data.id, {
        provider_id: row.provider_id, start_at: row.start_at, slot_type: row.slot_type, capacity: row.capacity,
      })
      return res.status(200).json({ ok: true, slot_id: data.id })
    }

    // ── bulk_create_slots ─────────────────────────────────────────────────
    if (action === 'bulk_create_slots') {
      const slots = Array.isArray(req.body?.slots) ? req.body.slots : null
      if (!slots || slots.length === 0) return badReq(res, 'slots array required')
      if (slots.length > MAX_BULK) return badReq(res, `bulk_create_slots capped at ${MAX_BULK} rows per request`)

      const rows = []
      for (let i = 0; i < slots.length; i += 1) {
        const parsed = normaliseSlot(slots[i])
        if (parsed.error) return badReq(res, `slot[${i}]: ${parsed.error}`)
        if (parsed.slot.provider_id !== me.id && !me.is_admin) {
          return res.status(403).json({ error: `slot[${i}]: can only create slots for yourself unless admin` })
        }
        rows.push(parsed.slot)
      }

      const { data, error } = await supabase.from('appointment_slots').insert(rows).select('id, provider_id, start_at')
      if (error) return res.status(500).json({ error: error.message })

      await writeAudit(supabase, 'appointment_slot_bulk_created', me.id, null, {
        count: data?.length || 0,
        provider_ids: [...new Set(rows.map(r => r.provider_id))],
      })
      return res.status(200).json({ ok: true, created: data?.length || 0, slot_ids: (data || []).map(s => s.id) })
    }

    // ── cancel_slot (soft cancel) ─────────────────────────────────────────
    if (action === 'cancel_slot') {
      const slotId = req.body?.slot_id
      const reason = req.body?.reason || null
      if (!slotId) return badReq(res, 'slot_id required')

      const { data: before, error: loadErr } = await supabase.from('appointment_slots')
        .select('id, provider_id, start_at, cancelled_at')
        .eq('id', slotId)
        .maybeSingle()
      if (loadErr) return res.status(500).json({ error: loadErr.message })
      if (!before) return res.status(404).json({ error: 'Slot not found' })
      if (before.provider_id !== me.id && !me.is_admin) {
        return res.status(403).json({ error: 'Can only cancel your own slots unless admin' })
      }
      if (before.cancelled_at) return res.status(200).json({ ok: true, already_cancelled: true })

      // Block if there are active bookings — ops must cancel bookings first
      // so they can message the patient instead of a silent disappearing slot.
      const { count } = await supabase.from('appointment_bookings')
        .select('id', { count: 'exact', head: true })
        .eq('slot_id', slotId)
        .not('status', 'in', '("cancelled","no_show")')
      if (count && count > 0) {
        return res.status(409).json({ error: 'Slot has active bookings. Cancel the bookings first.' })
      }

      const { error: upErr } = await supabase.from('appointment_slots')
        .update({ cancelled_at: new Date().toISOString(), cancelled_reason: reason })
        .eq('id', slotId)
      if (upErr) return res.status(500).json({ error: upErr.message })

      await writeAudit(supabase, 'appointment_slot_cancelled', me.id, slotId, {
        start_at: before.start_at, reason,
      })
      return res.status(200).json({ ok: true })
    }

    // ── book_slot ─────────────────────────────────────────────────────────
    if (action === 'book_slot') {
      const slotId          = req.body?.slot_id
      const patientId       = req.body?.patient_id || null
      const consultationId  = req.body?.consultation_id || null
      const bookedByPatient = !!req.body?.booked_by_patient
      if (!slotId) return badReq(res, 'slot_id required')

      const { data: slot, error: loadErr } = await supabase.from('appointment_slots')
        .select('id, provider_id, start_at, cancelled_at, capacity, booked_count')
        .eq('id', slotId)
        .maybeSingle()
      if (loadErr) return res.status(500).json({ error: loadErr.message })
      if (!slot) return res.status(404).json({ error: 'Slot not found' })
      if (slot.cancelled_at) return res.status(409).json({ error: 'Slot is cancelled' })

      // Trigger-level capacity guard is the authoritative check; this is a
      // friendlier 409 path when we already know the slot is full.
      if (slot.booked_count >= slot.capacity) {
        return res.status(409).json({ error: 'Slot is full' })
      }

      const insertRow = {
        slot_id: slotId,
        patient_id: patientId,
        consultation_id: consultationId,
        booked_by_patient: bookedByPatient,
        status: 'booked',
      }
      const { data, error } = await supabase.from('appointment_bookings')
        .insert(insertRow)
        .select('id')
        .single()
      if (error) {
        // ERRCODE 23505 is raised by the capacity trigger when the race lost.
        if (String(error.code) === '23505' || /is full/i.test(error.message || '')) {
          return res.status(409).json({ error: 'Slot is full' })
        }
        return res.status(500).json({ error: error.message })
      }

      await writeAudit(supabase, 'appointment_booking_created', me.id, data.id, {
        slot_id: slotId, patient_id: patientId, consultation_id: consultationId,
        start_at: slot.start_at, booked_by_patient: bookedByPatient,
      })
      return res.status(200).json({ ok: true, booking_id: data.id })
    }

    // ── cancel_booking ────────────────────────────────────────────────────
    if (action === 'cancel_booking') {
      const bookingId = req.body?.booking_id
      const reason    = req.body?.reason || null
      if (!bookingId) return badReq(res, 'booking_id required')
      if (!reason)    return badReq(res, 'reason required')

      const { data: before, error: loadErr } = await supabase.from('appointment_bookings')
        .select('id, slot_id, patient_id, status')
        .eq('id', bookingId)
        .maybeSingle()
      if (loadErr) return res.status(500).json({ error: loadErr.message })
      if (!before) return res.status(404).json({ error: 'Booking not found' })
      if (before.status === 'cancelled') {
        return res.status(200).json({ ok: true, already_cancelled: true })
      }

      const { error: upErr } = await supabase.from('appointment_bookings')
        .update({
          status: 'cancelled',
          cancellation_reason: reason,
          cancelled_at: new Date().toISOString(),
        })
        .eq('id', bookingId)
      if (upErr) return res.status(500).json({ error: upErr.message })

      await writeAudit(supabase, 'appointment_booking_cancelled', me.id, bookingId, {
        slot_id: before.slot_id, patient_id: before.patient_id, reason,
      })
      return res.status(200).json({ ok: true })
    }

    return badReq(res, `Unknown action "${action}" for method ${method}`)
  } catch (e) {
    console.error('[appointment-slots] handler error:', e)
    return res.status(500).json({ error: 'Server error' })
  }
}
