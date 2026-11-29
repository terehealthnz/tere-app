// Patient-initiated repeat-prescription request.
//
// Phase 2 of the GP-PMS build. Patient picks from their structured
// medication list on /patient/medications and submits one or more
// requested medications in a single consultation. $25 flat per request
// (not per med) — bundle to save the patient repeat consult fees.
//
// Wraps the existing /api/create-consultation flow with:
//   - Explicit NHI+DOB match against patient_id (anti-fraud)
//   - Validation of the structured requested_medications payload
//   - Generation of human-readable chief_complaint + notes_draft so the
//     provider's existing queue-card + notes UI "just works" even if the
//     new prefill UI hasn't loaded
//   - consultation_type='repeat_rx' (triggers $25 server-derived price)
//
// Returns the created consult row so the client can redirect to Payment.jsx.
// Auth model mirrors the existing /api/create-consultation: anonymous POST
// with NHI+DOB verification handled here before the insert.

import { createClient } from '@supabase/supabase-js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

function normNhi(v) { return String(v || '').toUpperCase().trim() }
function normDob(v) { return String(v || '').trim().slice(0, 10) }  // YYYY-MM-DD

// Build a provider-friendly summary of the requested meds for the queue
// card + fallback-visible notes_draft section. Keeps it short because
// the queue card only has ~2 lines.
function summariseMeds(meds) {
  if (!Array.isArray(meds) || meds.length === 0) return 'Repeat Rx request'
  const parts = meds.map(m => {
    const drug = String(m.drug || '').trim() || '(unnamed drug)'
    const dose = String(m.dose || '').trim()
    return dose ? `${drug} ${dose}` : drug
  })
  if (parts.length === 1) return `Repeat Rx: ${parts[0]}`
  if (parts.length === 2) return `Repeat Rx: ${parts.join(' + ')}`
  return `Repeat Rx: ${parts[0]} + ${parts.length - 1} more`
}

function buildNotesDraft(meds, patientNotes) {
  const lines = ['Patient-requested repeat prescription.']
  if (patientNotes && patientNotes.trim()) {
    lines.push('')
    lines.push('Patient notes:')
    lines.push(patientNotes.trim())
  }
  lines.push('')
  lines.push('Requested medications:')
  for (const m of (meds || [])) {
    const parts = [
      m.drug || '(unnamed)',
      m.dose && `(${m.dose})`,
      m.directions && `— ${m.directions}`,
      m.quantity && `· qty ${m.quantity}`,
      m.repeats != null && `· ${m.repeats} repeat(s)`,
    ].filter(Boolean)
    lines.push('• ' + parts.join(' '))
    if (m.pharmacy_name) lines.push(`    Pharmacy: ${m.pharmacy_name}`)
    if (m.patient_notes) lines.push(`    Note: ${m.patient_notes}`)
  }
  return lines.join('\n')
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

  const b = req.body || {}
  const nhi = normNhi(b.nhi)
  const dob = normDob(b.dob || b.patient_dob)
  const meds = Array.isArray(b.requested_medications) ? b.requested_medications : []

  // ── Validation ──────────────────────────────────────────────────────────
  if (!nhi || !dob) return res.status(400).json({ error: 'nhi and dob (YYYY-MM-DD) required' })
  if (meds.length === 0) return res.status(400).json({ error: 'requested_medications must have at least one item' })
  if (meds.length > 10) return res.status(400).json({ error: 'maximum 10 medications per request' })
  for (const m of meds) {
    if (!m?.drug || !String(m.drug).trim()) {
      return res.status(400).json({ error: 'each requested medication must have a drug name' })
    }
  }

  const supabase = admin()

  // ── NHI + DOB match → patient_id (prevents arbitrary patient hijack) ────
  const { data: pt, error: ptErr } = await supabase
    .from('patients')
    .select('id, first_name, last_name, date_of_birth, nhi, phone, email')
    .eq('nhi', nhi)
    .eq('date_of_birth', dob)
    .maybeSingle()
  if (ptErr) { console.error('[patient-repeat-rx] patient lookup failed:', ptErr); return res.status(500).json({ error: 'Server error' }) }
  if (!pt) return res.status(404).json({ error: 'No matching patient (NHI + DOB combination not on file).' })

  // ── Normalise the medication payload for storage ────────────────────────
  const normalisedMeds = meds.slice(0, 10).map(m => ({
    patient_medication_id: m.patient_medication_id || null,
    drug: String(m.drug || '').trim(),
    dose: String(m.dose || '').trim() || null,
    directions: String(m.directions || '').trim() || null,
    quantity: m.quantity != null ? String(m.quantity).trim() : null,
    repeats: m.repeats != null ? Number(m.repeats) : null,
    pharmacy_id: m.pharmacy_id || null,
    pharmacy_name: m.pharmacy_name || null,
    patient_notes: m.patient_notes ? String(m.patient_notes).trim() : null,
  }))

  const chief = summariseMeds(normalisedMeds)
  const notesDraft = buildNotesDraft(normalisedMeds, b.patient_notes)

  // ── Create the consultation ─────────────────────────────────────────────
  // consultation_type='repeat_rx' triggers server-derived payment_amount=2500
  // in api/_create-consultation.js, but we're inserting directly here (not
  // routing through that endpoint) so we set it explicitly. Kept in sync
  // with CREATE_AMOUNTS_BY_TYPE.repeat_rx in that file.
  const insertRow = {
    patient_id: pt.id,
    patient_first_name: pt.first_name,
    patient_last_name: pt.last_name,
    patient_dob: pt.date_of_birth,
    patient_nhi: pt.nhi,
    patient_phone: b.patient_phone || pt.phone || null,
    patient_email: b.patient_email || pt.email || null,
    consultation_type: 'repeat_rx',
    status: 'draft',
    payment_amount: 2500,
    requested_medications: normalisedMeds,
    chief_complaint: chief,
    notes_draft: { v: 1, s1: notesDraft, _source: 'patient_repeat_rx_request' },
  }

  const { data: consult, error: insErr } = await supabase
    .from('consultations')
    .insert(insertRow)
    .select('id, patient_id, consultation_type, status, payment_amount, chief_complaint, created_at')
    .single()
  if (insErr) { console.error('[patient-repeat-rx] insert failed:', insErr); return res.status(500).json({ error: insErr.message || 'Server error' }) }

  // Audit trail — mirrors other patient-initiated creation paths.
  try {
    await supabase.from('audit_logs').insert({
      event_type: 'consultation_created',
      consultation_id: consult.id,
      metadata: {
        source: 'patient_repeat_rx',
        med_count: normalisedMeds.length,
        patient_initiated: true,
      },
    })
  } catch { /* non-fatal */ }

  return res.status(201).json({
    consultation: consult,
    // Patient client should redirect to the standard payment flow for this
    // consult id — mirrors the RepeatPrescription.jsx behaviour. Payment.jsx
    // picks up the amount from the row.
    next: `/payment/${consult.id}`,
  })
}
