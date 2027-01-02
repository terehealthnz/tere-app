// Shared helper: create a practice-scoped consultation row + mint patient
// resume token. Factored out of _practice-receptionist.js so the phone-IVR
// webhook (_telnyx-voice-webhook.js) can reuse the exact same create shape.
//
// Caller is responsible for input validation (NZ mobile shape, name/DOB
// present, etc.) and for sending the resume-link SMS. This helper just
// handles the DB insert + token mint + joinUrl composition.

import { mintAndAttachToken } from './_patient-token.js'

/**
 * Insert a practice-scoped consultation and return join details.
 *
 * @param {object} args
 * @param {object} args.supabase — service-role client
 * @param {object} args.practice — rural_practices row; needs id + overflow_timeout_minutes
 * @param {string} args.firstName
 * @param {string} args.lastName
 * @param {string} args.dob — YYYY-MM-DD
 * @param {string} args.phone — E.164 preferred, compact NZ (02x...) accepted
 * @param {string} args.reason — chief complaint
 * @param {'phone'|'receptionist'} [args.intakeSource='receptionist']
 * @param {object} [args.extra] — extra column values merged into the insert
 * @returns {Promise<{consultation: object, token: string|null, joinUrl: string}>}
 */
export async function createPracticeScopedConsult({
  supabase,
  practice,
  firstName,
  lastName,
  dob,
  phone,
  reason,
  intakeSource = 'receptionist',
  extra = {},
}) {
  const overflowMinutes = Number.isFinite(practice.overflow_timeout_minutes)
    ? practice.overflow_timeout_minutes
    : 30
  const overflowEligibleAt = new Date(Date.now() + overflowMinutes * 60 * 1000).toISOString()

  // Seed payment_amount + fee_tier at intake so _cron-platform-invoices.js
  // has a number to invoice the practice when this consult overflows to the
  // Tere pool (billing_mode flips to 'practice_overflow' inside
  // _initiate-call.js). Defaults to the NZ standard rate (6500 cents = $65).
  // If the consult is later converted to ACC via NotesCompletion, the
  // convert-to-acc flow re-stamps payment_amount=2500 + is_acc=true, and the
  // invoice cron reads the final value off the row. Without this seed, the
  // overflow line-item would sum to $0 and Tere would eat the cost.
  const insertPayload = {
    patient_first_name: firstName || '',
    patient_last_name:  lastName  || '',
    patient_dob:        dob || null,
    patient_phone:      phone || null,
    chief_complaint:    reason || '',
    rural_practice_id:  practice.id,
    funding_source:     'practice_platform_saas',
    billing_mode:       'practice_platform_saas',
    overflow_eligible_at: overflowEligibleAt,
    booking_type:       'acute',
    status:             'waiting',
    patient_language:   'en',
    intake_source:      intakeSource,
    fee_tier:           'standard',
    payment_amount:     6500,
    ...extra,
  }

  const { data: inserted, error: insErr } = await supabase
    .from('consultations')
    .insert(insertPayload)
    .select('id, patient_first_name, patient_last_name, patient_phone, created_at, overflow_eligible_at, intake_source, phone_intake_review_needed')
    .single()
  if (insErr) {
    const err = new Error(`consult insert failed: ${insErr.message}`)
    err.cause = insErr
    throw err
  }

  const token = await mintAndAttachToken(supabase, inserted.id)
  const joinUrl = token
    ? `https://terehealth.co.nz/t/${token}`
    : `https://terehealth.co.nz/triage?consultation=${inserted.id}`

  return { consultation: inserted, token, joinUrl }
}
