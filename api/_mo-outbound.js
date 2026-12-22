// /api/mo-outbound — admin + provider surface for outbound MO messages.
//
// Scope right now (ahead of transport-layer wiring):
//   GET  ?action=queue         — list messages (admin)
//   GET  ?action=destinations  — list destinations (admin)
//   GET  ?action=destination_lookup&q=... — search destinations by name/hpi/mo_address
//   POST { action:'queue_from_consult', consultationId, destinationId, closingNote? }
//        — render the GP letter PDF for the consult, build the REF^I12
//        message, enqueue as status='queued'. Does NOT send yet — the
//        transport layer lands separately once MO / ALEX commercials
//        and chart-landing behaviour are confirmed.
//   POST { action:'add_destination', ... }     — admin add/edit destination row
//   POST { action:'import_destinations', rows } — bulk import from MO spreadsheet
//   PATCH { action:'cancel', id }               — mark a queued message cancelled
//   PATCH { action:'retry',  id }               — reset status to 'queued' for resend
//
// auth: AUTH_REQUIRED_ROUTES includes 'mo-outbound'. Admin-only mutations
// are enforced inline.

import { createClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import { guardProvider } from './_auth.js'
import { buildRefI12 } from './_hl7-ref-i12.js'
import { lookupRecipient } from './_mo-fhir-directory.js'
import { writeAuditEvent } from './_audit-write.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

function assertAdmin(provider) {
  if (!provider?.is_admin) {
    const err = new Error('Admin role required')
    err.statusCode = 403
    return err
  }
  return null
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return  // guardProvider already wrote 401/403
  const { provider } = auth
  const supabase = admin()

  const action = (req.query?.action || req.body?.action || '').toString()

  try {
    if (req.method === 'GET') {
      if (action === 'queue') {
        const err = assertAdmin(provider); if (err) return res.status(err.statusCode).json({ error: err.message })
        const status = req.query?.status
        let q = supabase
          .from('mo_outbound_messages')
          .select('id, consultation_id, patient_id, destination_id, message_type, message_control_id, status, queued_at, sent_at, ack_at, ack_code, retry_count, last_error, is_practice, destination:mo_destinations(practice_name, mo_address, pms_vendor)')
          .order('queued_at', { ascending: false })
          .limit(200)
        if (status) q = q.eq('status', status)
        const { data, error } = await q
        if (error) return res.status(500).json({ error: error.message })
        return res.status(200).json({ messages: data || [] })
      }

      if (action === 'destinations') {
        const err = assertAdmin(provider); if (err) return res.status(err.statusCode).json({ error: err.message })
        const { data, error } = await supabase
          .from('mo_destinations')
          .select('*')
          .order('practice_name', { ascending: true })
          .limit(1000)
        if (error) return res.status(500).json({ error: error.message })
        return res.status(200).json({ destinations: data || [] })
      }

      if (action === 'destination_lookup') {
        // Open to any authed provider — used by the prescribe / send-to-GP
        // flow to find a receiving practice.
        const q = (req.query?.q || '').toString().trim()
        if (q.length < 2) return res.status(200).json({ destinations: [] })
        const { data, error } = await supabase
          .from('mo_destinations')
          .select('id, practice_name, hpi_fac, mo_address, pms_vendor, city')
          .eq('active', true)
          .or(`practice_name.ilike.%${q}%,hpi_fac.ilike.%${q}%,mo_address.ilike.%${q}%`)
          .order('practice_name', { ascending: true })
          .limit(25)
        if (error) return res.status(500).json({ error: error.message })
        return res.status(200).json({ destinations: data || [] })
      }

      return res.status(400).json({ error: 'Unknown GET action' })
    }

    if (req.method === 'POST') {
      if (action === 'queue_from_consult') {
        const err = assertAdmin(provider); if (err) return res.status(err.statusCode).json({ error: err.message })
        const { consultationId, destinationId, closingNote } = req.body || {}
        if (!consultationId || !destinationId) {
          return res.status(400).json({ error: 'consultationId and destinationId are required' })
        }

        // Pull the consult + patient + provider rows we need for the message.
        const { data: consultation, error: cErr } = await supabase
          .from('consultations')
          .select('id, patient_id, provider_id, chief_complaint, notes_final, notes_finalised_at, patient_first_name, patient_last_name, patient_dob, patient_nhi, patient_sex, patient_phone, patient_address, is_practice')
          .eq('id', consultationId)
          .maybeSingle()
        if (cErr || !consultation) return res.status(404).json({ error: 'Consultation not found' })

        const { data: destination } = await supabase
          .from('mo_destinations').select('*').eq('id', destinationId).maybeSingle()
        if (!destination) return res.status(404).json({ error: 'Destination not found' })

        // ── MO FHIR directory lookup at queue time ────────────────────────
        // Tony Cruice (MO helpdesk 2026-12-21): the directory is designed
        // to be called at message-authoring time, not pre-synced into
        // mo_destinations. We look up the receiving site now and use the
        // directory-reported MSH-6 addressing. If the directory is down we
        // fall back to the manually-seeded destination.mo_address so a
        // network blip doesn't block a send. If the directory says the
        // site exists but has no via_mo_gateway endpoint, we refuse to
        // queue — sending anyway would just bounce.
        const directoryCorrelationId = randomUUID()
        let msh6Source = 'manual'
        let directoryFallbackReason = null
        let matchedCandidate = null
        let directoryResult = null
        try {
          directoryResult = await lookupRecipient({
            name:          destination.practice_name,
            hpiFac:        destination.hpi_fac || undefined,
            correlationId: directoryCorrelationId,
          })
        } catch (lookupErr) {
          console.warn('[mo-outbound] directory lookup threw', lookupErr?.message || lookupErr)
          directoryResult = { ok: false, error: lookupErr?.message || 'lookup threw' }
        }

        if (directoryResult?.ok && directoryResult.addressable && directoryResult.candidates?.length > 0) {
          // Prefer the candidate whose hpi_fac matches the destination row
          // (when we have an hpi_fac on file). Otherwise take the first.
          matchedCandidate = destination.hpi_fac
            ? directoryResult.candidates.find(c => c.hpi_fac === destination.hpi_fac) || directoryResult.candidates[0]
            : directoryResult.candidates[0]
          msh6Source = 'directory'
        } else if (directoryResult?.ok && !directoryResult.addressable) {
          // Directory responded but site has no via_mo_gateway endpoint.
          // Refuse to queue — the provider UI should surface this so the
          // clinician picks a different destination or escalates.
          await writeAuditEvent(req, auth, {
            event_type:      'mo.outbound.directory_lookup',
            consultation_id: consultation.id,
            resource_type:   'mo_destinations',
            resource_id:     destination.id,
            metadata: {
              correlation_id:     directoryCorrelationId,
              destination_id:     destination.id,
              destination_hpi_fac: destination.hpi_fac || null,
              destination_name:   destination.practice_name,
              outcome:            'not_addressable',
              raw_match_count:    directoryResult.raw_match_count || 0,
              filtered_out_count: directoryResult.filtered_out_count || 0,
            },
          }).catch(() => {})
          return res.status(409).json({
            error: 'Recipient not MO-addressable',
            directory_result: {
              raw_match_count:    directoryResult.raw_match_count || 0,
              filtered_out_count: directoryResult.filtered_out_count || 0,
            },
          })
        } else {
          // Lookup failed (network / TLS / 5xx) — fall back to the manually-
          // seeded mo_address on the destination row so a directory outage
          // doesn't block sends.
          msh6Source = 'fallback'
          directoryFallbackReason = directoryResult?.error
            ? `${directoryResult.status ? `HTTP ${directoryResult.status}: ` : ''}${directoryResult.error}`.slice(0, 500)
            : 'directory lookup returned no result'
          console.warn('[mo-outbound] directory lookup failed, falling back to destination.mo_address:', directoryFallbackReason)
        }

        // Compute the MSH-6 override we hand to the HL7 builder. For
        // directory candidates with universal-id + id-type, pass the HD
        // tuple so MSH-6 renders as namespace^universal^type. Otherwise
        // pass the namespace-id as a bare string (legacy shape).
        let receivingFacility = null
        if (matchedCandidate) {
          if (matchedCandidate.msh6_universal_id && matchedCandidate.msh6_id_type) {
            receivingFacility = {
              namespace_id: matchedCandidate.msh6_namespace_id || '',
              universal_id: matchedCandidate.msh6_universal_id,
              id_type:      matchedCandidate.msh6_id_type,
            }
          } else {
            receivingFacility = matchedCandidate.msh6_namespace_id || destination.mo_address
          }
        }

        // Rehydrate patient row (or fall back to consult-denormalised fields).
        let patient = null
        if (consultation.patient_id) {
          const r = await supabase.from('patients')
            .select('id, first_name, last_name, date_of_birth, nhi, sex, phone, email, address')
            .eq('id', consultation.patient_id).maybeSingle()
          patient = r.data
        }
        const patientForMsg = patient || {
          first_name: consultation.patient_first_name,
          last_name:  consultation.patient_last_name,
          dob:        consultation.patient_dob,
          nhi:        consultation.patient_nhi,
          sex:        consultation.patient_sex,
          phone:      consultation.patient_phone,
          address:    consultation.patient_address,
        }
        // Normalise dob field for the builder.
        if (patient) patientForMsg.dob = patient.date_of_birth

        // Referring provider (us).
        let referringProvider = null
        if (consultation.provider_id) {
          const r = await supabase.from('providers')
            .select('id, first_name, last_name, hpi_cpn')
            .eq('id', consultation.provider_id).maybeSingle()
          referringProvider = r.data
        }

        // Render the GP letter PDF. Lazy-import _pdf-builders.js so the
        // list endpoints stay snappy (pdfkit is heavy at cold-start).
        const { buildGpLetterPdf } = await import('./_pdf-builders.js')
        const pdfBytes = await buildGpLetterPdf({
          consultation,
          patient: patientForMsg,
          provider: referringProvider,
          gp: {
            name: destination.practice_name,
            practice_name: destination.practice_name,
            address: destination.address_line || destination.city || null,
          },
          // Structured note content isn't persisted in a single column today,
          // so fall back to the free-text notes_final which the HTML letter
          // path also uses. The TXT OBX carries the same content separately.
          noteContent: null,
        })

        const txtContent = consultation.notes_final
          || `Chief complaint: ${consultation.chief_complaint || '(unspecified)'}\n\nFull notes available in attached PDF.`

        const { payload, messageControlId, messageType } = buildRefI12({
          consultation,
          patient: patientForMsg,
          provider: referringProvider,
          destination,
          pdfBytes,
          txtContent,
          closingNote,
          receivingFacility,  // null when matchedCandidate missing — builder falls back to destination.mo_address
        })

        const { data: inserted, error: insErr } = await supabase
          .from('mo_outbound_messages')
          .insert({
            consultation_id: consultation.id,
            patient_id:      consultation.patient_id || null,
            destination_id:  destination.id,
            message_type:    messageType,
            message_control_id: messageControlId,
            payload,
            status: 'queued',
            created_by_provider_id: provider.id,
            is_practice: !!consultation.is_practice,
            // Directory-lookup provenance (see 2026-12-22_mo_outbound_directory_fields.sql)
            msh6_source:               msh6Source,
            directory_correlation_id:  directoryCorrelationId,
            directory_matched_hpi_fac: matchedCandidate?.hpi_fac || null,
            directory_fallback_reason: directoryFallbackReason,
          })
          .select()
          .single()
        if (insErr) return res.status(500).json({ error: insErr.message })

        await writeAuditEvent(req, auth, {
          event_type:      'mo.outbound.directory_lookup',
          consultation_id: consultation.id,
          resource_type:   'mo_outbound_messages',
          resource_id:     inserted.id,
          metadata: {
            correlation_id:            directoryCorrelationId,
            destination_id:            destination.id,
            destination_hpi_fac:       destination.hpi_fac || null,
            destination_name:          destination.practice_name,
            msh6_source:               msh6Source,
            matched_hpi_fac:           matchedCandidate?.hpi_fac || null,
            msh6_namespace_id:         matchedCandidate?.msh6_namespace_id || null,
            msh6_universal_id:         matchedCandidate?.msh6_universal_id || null,
            msh6_id_type:              matchedCandidate?.msh6_id_type || null,
            fallback_used:             msh6Source === 'fallback',
            directory_fallback_reason: directoryFallbackReason,
            raw_match_count:           directoryResult?.raw_match_count ?? null,
            filtered_out_count:        directoryResult?.filtered_out_count ?? null,
          },
        }).catch(() => {})

        return res.status(200).json({ message: inserted })
      }

      if (action === 'add_destination') {
        const err = assertAdmin(provider); if (err) return res.status(err.statusCode).json({ error: err.message })
        const { practice_name, hpi_fac, mo_address, medtech_user_id, pms_vendor, city, address_line, source = 'manual', notes } = req.body || {}
        if (!practice_name || !mo_address) {
          return res.status(400).json({ error: 'practice_name and mo_address required' })
        }
        const { data, error } = await supabase
          .from('mo_destinations')
          .insert({ practice_name, hpi_fac: hpi_fac || null, mo_address, medtech_user_id: medtech_user_id || null, pms_vendor: pms_vendor || null, city: city || null, address_line: address_line || null, source, notes: notes || null })
          .select().single()
        if (error) return res.status(500).json({ error: error.message })
        return res.status(200).json({ destination: data })
      }

      if (action === 'import_destinations') {
        const err = assertAdmin(provider); if (err) return res.status(err.statusCode).json({ error: err.message })
        const { rows, source = 'mo_spreadsheet' } = req.body || {}
        if (!Array.isArray(rows) || rows.length === 0) {
          return res.status(400).json({ error: 'rows array is required' })
        }
        // Dedup by mo_address, upsert.
        const prepared = rows.map(r => ({
          practice_name:   r.practice_name,
          hpi_fac:         r.hpi_fac || null,
          mo_address:      r.mo_address,
          medtech_user_id: r.medtech_user_id || null,
          pms_vendor:      r.pms_vendor || null,
          city:            r.city || null,
          address_line:    r.address_line || null,
          source,
          active:          r.active !== false,
          notes:           r.notes || null,
        })).filter(r => r.practice_name && r.mo_address)

        const { data, error } = await supabase
          .from('mo_destinations')
          .upsert(prepared, { onConflict: 'mo_address' })
          .select()
        if (error) return res.status(500).json({ error: error.message })
        return res.status(200).json({ imported: data?.length || 0, destinations: data || [] })
      }

      return res.status(400).json({ error: 'Unknown POST action' })
    }

    if (req.method === 'PATCH') {
      if (action === 'cancel') {
        const err = assertAdmin(provider); if (err) return res.status(err.statusCode).json({ error: err.message })
        const { id } = req.body || {}
        if (!id) return res.status(400).json({ error: 'id required' })
        const { data, error } = await supabase
          .from('mo_outbound_messages')
          .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), cancelled_by_provider_id: provider.id })
          .eq('id', id).in('status', ['queued', 'failed'])
          .select().single()
        if (error) return res.status(500).json({ error: error.message })
        return res.status(200).json({ message: data })
      }

      if (action === 'retry') {
        const err = assertAdmin(provider); if (err) return res.status(err.statusCode).json({ error: err.message })
        const { id } = req.body || {}
        if (!id) return res.status(400).json({ error: 'id required' })
        const { data, error } = await supabase
          .from('mo_outbound_messages')
          .update({ status: 'queued', last_error: null, retry_count: 0 })
          .eq('id', id).in('status', ['failed', 'cancelled'])
          .select().single()
        if (error) return res.status(500).json({ error: error.message })
        return res.status(200).json({ message: data })
      }

      return res.status(400).json({ error: 'Unknown PATCH action' })
    }

    return res.status(405).json({ error: 'Method not allowed' })
  } catch (e) {
    console.error('[mo-outbound] error:', e)
    return res.status(500).json({ error: 'Server error' })
  }
}
