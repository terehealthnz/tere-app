// _radiology-reports.js — provider inbox for received radiology reports.
//
// Provider-auth REQUIRED (registered in handler.js AUTH_REQUIRED_ROUTES).
//
// GET /api/radiology-reports                → list reports, newest first
//   ?status=unmatched|matched|reviewed|archived (default: all)
//
// GET /api/radiology-reports?id=<uuid>      → single report + signed PDF URL
//
// PATCH /api/radiology-reports              → update matching / workflow
//   Body: { id, patient_id?, referral_id?, consultation_id?,
//           provider_notes?,
//           action?: 'mark_reviewed'|'archive'|'mark_patient_notified',
//           notification_method?: 'phone'|'sms'|'email'|'in_person'|'portal'|'other',
//           notification_notes?: string }
//
// mark_patient_notified stamps patient_notified_at = now(),
// patient_notified_by = actor, patient_notified_method, patient_notification_notes.
// Closed-loop evidence for HDC/ACC/peer-review.

import { createClient } from '@supabase/supabase-js'
import { resolveDataMode } from './_provider-access-gate.js'

function admin() {
  return createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
}

const SIGNED_URL_TTL_SECONDS = 60 * 15  // 15-min viewer link

export default async function handler(req, res) {
  const supabase = admin()

  // Patient self-read path (Phase 3 GP-PMS). handler.js validates the
  // x-patient-token header and sets req.patientAuth before this runs.
  // Scoped strictly to the token's patient_id and non-practice rows.
  // Only list-view is exposed to patients; single-report view + signed PDF
  // URL still gates through the provider path (patients get summary only).
  if (req.patientAuth) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Patient session: GET only' })
    if (req.query?.id) return res.status(403).json({ error: 'Patient session: list view only' })
    const { patient_id } = req.query || {}
    if (!patient_id) return res.status(400).json({ error: 'patient_id query param required' })
    if (String(req.patientAuth.patient_id) !== String(patient_id)) {
      return res.status(403).json({ error: 'Patient session can only read own reports.' })
    }
    const { data, error } = await supabase
      .from('radiology_reports')
      .select('id, received_at, study_type, body_part, clinical_impression, status, reviewed_at, sender_name')
      .eq('patient_id', patient_id)
      .eq('is_practice', false)
      .in('status', ['matched', 'reviewed'])  // patients see matched/reviewed only, not unmatched/archived
      .order('received_at', { ascending: false })
      .limit(100)
    if (error) { console.error('[radiology-reports] patient read failed:', error); return res.status(500).json({ error: 'Server error' }) }
    return res.status(200).json({ reports: data || [] })
  }

  // x-provider-id header removed 2026-09-27 (Blacklock retest). Use cookie-authed provider only.
  const providerId = req.auth?.provider?.id || req.auth?.providerId || null
  // Practice-mode scope for radiology report reads/writes (auth applied at router).
  const { practice } = resolveDataMode(req.auth?.provider, req)

  if (req.method === 'GET') {
    const id = req.query?.id
    if (id) {
      const { data, error } = await supabase
        .from('radiology_reports')
        .select('*')
        .eq('id', id)
        .eq('is_practice', practice)
        .maybeSingle()
      if (error) { console.error('[radiology-reports] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      if (!data) return res.status(404).json({ error: 'Not found' })

      // Sign a short-lived viewer URL for the PDF.
      let signedUrl = null
      try {
        const { data: sig } = await supabase.storage
          .from('radiology-reports')
          .createSignedUrl(data.storage_path, SIGNED_URL_TTL_SECONDS)
        signedUrl = sig?.signedUrl || null
      } catch (e) {
        console.warn('[radiology-reports] signed URL failed:', e.message)
      }

      // Audit-log this PHI view.
      try {
        await supabase.from('audit_logs').insert({
          event_type: 'radiology_report_view',
          provider_id: providerId,
          metadata: {
            actor_role: 'provider',
            target_type: 'radiology_report', target_id: data.id,
            patient_id: data.patient_id, referral_id: data.referral_id,
          },
        })
      } catch (e) { console.warn('[radiology-reports] view audit-log write failed:', e.message) }

      return res.status(200).json({ report: data, pdf_url: signedUrl })
    }

    const status = req.query?.status
    const patientId = req.query?.patient_id
    let q = supabase.from('radiology_reports').select('*').eq('is_practice', practice).order('received_at', { ascending: false }).limit(200)
    if (status) q = q.eq('status', status)
    if (patientId) q = q.eq('patient_id', patientId)
    const { data, error } = await q
    if (error) { console.error('[radiology-reports] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    return res.status(200).json({ reports: data || [] })
  }

  if (req.method === 'PATCH') {
    const { id, patient_id, referral_id, consultation_id, provider_notes, action, notification_method, notification_notes } = req.body || {}
    if (!id) return res.status(400).json({ error: 'id required' })
    if (!providerId) return res.status(401).json({ error: 'Provider auth required' })

    const patch = { updated_at: new Date().toISOString() }
    if (patient_id !== undefined) patch.patient_id = patient_id
    if (referral_id !== undefined) patch.referral_id = referral_id
    if (consultation_id !== undefined) patch.consultation_id = consultation_id
    if (provider_notes !== undefined) patch.provider_notes = provider_notes

    if (patient_id) {
      patch.status = 'matched'
      patch.matched_by = providerId
      patch.matched_at = new Date().toISOString()
    }
    if (action === 'mark_reviewed') {
      patch.status = 'reviewed'
      patch.reviewed_by = providerId
      patch.reviewed_at = new Date().toISOString()
    }
    if (action === 'archive') {
      patch.status = 'archived'
    }
    if (action === 'mark_patient_notified') {
      const allowedMethods = ['phone','sms','email','in_person','portal','other']
      if (!notification_method || !allowedMethods.includes(notification_method)) {
        return res.status(400).json({ error: `notification_method required (one of: ${allowedMethods.join(', ')})` })
      }
      patch.patient_notified_at = new Date().toISOString()
      patch.patient_notified_by = providerId
      patch.patient_notified_method = notification_method
      if (notification_notes !== undefined) patch.patient_notification_notes = notification_notes
    }

    const { data, error } = await supabase
      .from('radiology_reports')
      .update(patch)
      .eq('id', id)
      .eq('is_practice', practice)
      .select()
      .single()

    if (error) { console.error('[radiology-reports] error failed:', error); return res.status(500).json({ error: 'Server error' }) }

    try {
      await supabase.from('audit_logs').insert({
        event_type: `radiology_report_${action || 'update'}`,
        provider_id: providerId,
        metadata: {
          actor_role: 'provider',
          target_type: 'radiology_report', target_id: id,
          patient_id: patch.patient_id, referral_id: patch.referral_id, status: patch.status,
        },
      })
    } catch (e) { console.warn('[radiology-reports] update audit-log write failed:', e.message) }

    return res.status(200).json({ report: data })
  }

  return res.status(405).json({ error: 'Method not allowed' })
}
