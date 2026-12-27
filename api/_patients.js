// GET/POST /api/patients — server-mediated gateway for provider-side patient
// reads and admin operations (merge). Runs with service_role, requires an
// authenticated provider.
//
// GET   /api/patients?id=<uuid>              → single patient record
// POST  /api/patients?action=merge           → merges secondary → primary
//                                              body: { primaryId, secondaryId }
//
// Patient-side self-service (updating your own contact details) is not covered
// here — that would go through a token-verified /api/patient/self endpoint
// when the patient portal auth is wired up.

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'
import { resolveDataMode } from './_provider-access-gate.js'
import { getClientIp } from './_client-ip.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

// Columns a patient may set on their own record via the anon-facing
// action=create and PATCH ?anon=1 code paths. Excludes any provider-only or
// billing fields; a scraper with a valid consult id can only populate demographic
// data that the triage flow would normally collect anyway.
const PATIENT_ANON_ALLOWLIST = new Set([
  'first_name', 'last_name', 'date_of_birth',
  'phone', 'email', 'address', 'nhi',
  'pharmacy_name', 'pharmacy_id',
  'gp_name', 'gp_clinic', 'gp_email',
  'medical_history', 'current_medications', 'allergies',
  'preferred_language',
  'acc_employer',
  'research_consent', 'research_consent_updated_at',
  'first_consultation_at', 'last_consultation_at',
  'total_consultations',
])

// Extra columns providers can patch that anon flows must NOT. admin_notes +
// doctor_notes are cross-consult free-text notes visible only to the
// clinical team; letting anon patch them would let a patient write their
// own "doctor notes." Add here (not to the anon allowlist) for any future
// provider-only patient column.
const PATIENT_PROVIDER_ONLY_ALLOWLIST = new Set([
  'admin_notes', 'doctor_notes',
])

function projectAnonPatch(raw) {
  const patch = {}
  for (const [k, v] of Object.entries(raw || {})) {
    if (PATIENT_ANON_ALLOWLIST.has(k)) patch[k] = v
  }
  return patch
}

function projectProviderPatch(raw) {
  const patch = {}
  for (const [k, v] of Object.entries(raw || {})) {
    if (PATIENT_ANON_ALLOWLIST.has(k) || PATIENT_PROVIDER_ONLY_ALLOWLIST.has(k)) patch[k] = v
  }
  return patch
}

// NHI = 3 letters + 4 characters (last is check-digit-eligible so allow letter or digit)
// Case-insensitive. Used only for outcome-tag classification, not validation.
const NHI_LOOKS_LIKE = /^[A-Z]{3}[0-9]{4}$/i

// Server-side patient-access audit. Every provider lookup / search / NHI query
// writes a row so we can answer "who accessed patient X" during an OPC or
// HDC audit. Body payloads never touch this log (audit_logs.metadata is
// deliberately shallow — id + search term only). Silent failure so a broken
// audit_logs table can't take down the primary API.
async function auditPatientAccess(supabase, auth, req, event_type, patient_ref, extra) {
  try {
    const provider = auth?.provider || {}
    await supabase.from('audit_logs').insert({
      event_type,
      provider_id:   provider.id || null,
      provider_name: [provider.first_name, provider.last_name].filter(Boolean).join(' ') || null,
      provider_role: provider.is_billing_admin ? 'billing_admin'
                    : provider.is_supervisor    ? 'supervisor'
                    : provider.is_admin         ? 'admin'
                    : provider.is_provider      ? 'provider'
                    : null,
      resource_type: 'Patient',
      resource_id:   patient_ref ? String(patient_ref).slice(0, 100) : null,
      patient_ref:   patient_ref ? String(patient_ref).slice(0, 100) : null,
      metadata:      extra || null,
      ip:            getClientIp(req),
      user_agent:    req.headers['user-agent'] || null,
    })
  } catch { /* audit failures never block the primary action */ }
}

// action=lookup (name+DOB) and action=create are anon-facing (patient triage
// runs before login). All other paths require provider auth.
export default async function handler(req, res) {
  const { action } = req.query || {}
  const isAnonFlow =
    (req.method === 'POST' && (action === 'create' || action === 'lookup')) ||
    (req.method === 'PATCH' && req.query?.anon === '1')

  let auth = null
  if (!isAnonFlow) {
    auth = await guardProvider(req, res)
    if (!auth) return
  }

  // Practice-mode scope for provider paths. Anon triage flows (create/lookup)
  // don't have an auth context and always write live patient rows.
  const { practice } = resolveDataMode(auth?.provider, req)

  const supabase = admin()

  if (req.method === 'PATCH') {
    const { id } = req.query || {}
    if (!id) return res.status(400).json({ error: 'id query param required' })
    // Anon path (patient triage) uses the narrow allowlist. Provider path
    // extends it with admin_notes + doctor_notes so the clinical team can
    // maintain persistent per-patient notes without exposing them to anon.
    const patch = isAnonFlow ? projectAnonPatch(req.body) : projectProviderPatch(req.body)
    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'No allowed columns in patch' })
    }
    patch.updated_at = new Date().toISOString()
    let updateQ = supabase.from('patients').update(patch).eq('id', id)
    if (!isAnonFlow) updateQ = updateQ.eq('is_practice', practice)
    const { error } = await updateQ
    if (error) { console.error('[patients] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    return res.status(200).json({ ok: true })
  }

  if (req.method === 'GET') {
    const { id, search, limit: rawLimit, offset: rawOffset } = req.query || {}

    if (id) {
      const { data, error } = await supabase.from('patients').select('*').eq('id', id).eq('is_practice', practice).maybeSingle()
      if (error) { console.error('[patients] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      if (!data) return res.status(404).json({ error: 'Patient not found' })
      await auditPatientAccess(supabase, auth, req, 'patient_lookup', data.nhi || data.id, { by: 'id' })
      return res.status(200).json({ patient: data })
    }

    // GET ?nhi=<code> — dedicated NHI-first lookup used by the admin header
    // search widget. Distinct event_type so we can filter "who queried this
    // patient's NHI" separately from bulk directory searches.
    //
    // Also returns the patient's most-recent consult id so the UI can jump
    // straight into the patient's chart (ClinicianPatient page is anchored
    // on a consult id, not a patient id).
    if (req.query?.nhi) {
      const nhi = String(req.query.nhi).trim().toUpperCase()
      const { data, error } = await supabase
        .from('patients')
        .select('id, first_name, last_name, date_of_birth, nhi, phone, email, total_consultations, last_consultation_at')
        .ilike('nhi', nhi)
        .eq('is_practice', practice)
        .maybeSingle()
      if (error) { console.error('[patients] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      let last_consultation_id = null
      if (data?.id) {
        const { data: lastConsult } = await supabase
          .from('consultations')
          .select('id')
          .eq('patient_id', data.id)
          .eq('is_practice', practice)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        last_consultation_id = lastConsult?.id || null
      }
      await auditPatientAccess(supabase, auth, req, 'nhi_query', nhi, { found: !!data })
      return res.status(200).json({ patient: data ? { ...data, last_consultation_id } : null })
    }

    // List with optional search — provider-side patient directory (AdminPatients.jsx).
    const limit  = Math.max(1, Math.min(200, parseInt(rawLimit) || 50))
    const offset = Math.max(0, parseInt(rawOffset) || 0)
    let q = supabase
      .from('patients')
      .select('id, first_name, last_name, date_of_birth, nhi, phone, email, total_consultations, last_consultation_at, research_consent', { count: 'exact' })
      .eq('is_practice', practice)
      .order('last_consultation_at', { ascending: false, nullsFirst: false })
      .range(offset, offset + limit - 1)
    if (search && search.trim()) {
      const s = search.trim()
      // Strip anything PostgREST's .or() parser treats as structural — comma,
      // parens, quote — to prevent filter injection via the search term.
      const safe = s.replace(/[,()"']/g, '')
      // DOB match: accept YYYY-MM-DD, DD/MM/YYYY and DD/MM/YY. Any other shape
      // falls through and only hits the text filters below.
      let dobIso = null
      const iso = safe.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
      const nz  = safe.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/)
      if (iso) {
        dobIso = `${iso[1]}-${String(iso[2]).padStart(2,'0')}-${String(iso[3]).padStart(2,'0')}`
      } else if (nz) {
        const yr = nz[3].length === 2 ? (Number(nz[3]) > 30 ? '19' + nz[3] : '20' + nz[3]) : nz[3]
        dobIso = `${yr}-${String(nz[2]).padStart(2,'0')}-${String(nz[1]).padStart(2,'0')}`
      }
      const clauses = [
        `first_name.ilike.%${safe}%`,
        `last_name.ilike.%${safe}%`,
        `email.ilike.%${safe}%`,
        `phone.ilike.%${safe}%`,
        `nhi.ilike.%${safe}%`,
        `address.ilike.%${safe}%`,
      ]
      if (dobIso) clauses.push(`date_of_birth.eq.${dobIso}`)
      q = q.or(clauses.join(','))
    }
    const { data, error, count } = await q
    if (error) { console.error('[patients] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
    // Audit the search itself — one row per query, not per result — with the
    // search term in metadata so an audit can reconstruct what was hunted for.
    // Bulk directory browsing (no search term) isn't audited to avoid noise.
    if (search && search.trim()) {
      const term = search.trim()
      const eventType = NHI_LOOKS_LIKE.test(term) ? 'nhi_query' : 'patient_search'
      await auditPatientAccess(supabase, auth, req, eventType, term, { result_count: data?.length || 0 })
    }
    return res.status(200).json({ patients: data || [], count: count || 0 })
  }

  if (req.method === 'POST') {
    // Anon patient triage lookup by name + DOB. Returns a limited safe
    // projection so a scraper can't harvest full patient records even with a
    // guessed name+DOB combo.
    if (action === 'lookup') {
      const { first_name, last_name, date_of_birth } = req.body || {}
      if (!first_name || !last_name || !date_of_birth) {
        return res.status(400).json({ error: 'first_name, last_name, date_of_birth required' })
      }
      const { data } = await supabase
        .from('patients')
        .select('id, first_name, last_name, date_of_birth, phone, email, nhi, pharmacy_name, pharmacy_id, gp_name, gp_clinic, gp_email, medical_history, current_medications, allergies, preferred_language, acc_employer, research_consent, total_consultations, last_consultation_at')
        .ilike('first_name', String(first_name).trim())
        .ilike('last_name', String(last_name).trim())
        .eq('date_of_birth', date_of_birth)
        .maybeSingle()
      return res.status(200).json({ patient: data || null })
    }

    // Anon patient triage create — narrow column allowlist prevents tampering
    // with provider-only fields like risk_score, do_not_prescribe_list, etc.
    if (action === 'create') {
      const patch = projectAnonPatch(req.body)
      if (!patch.first_name || !patch.last_name || !patch.date_of_birth) {
        return res.status(400).json({ error: 'first_name, last_name, date_of_birth required' })
      }

      // Phone-based dedup (2026-12-26 Vicki-Lee incident). If the patient
      // bails mid-triage and comes back later (different browser, fresh tab,
      // forgot the resume link) and types their name slightly differently
      // (nickname, hyphen, Māori diacritics, DOB typo), the name+DOB lookup
      // above misses — so they land here and would create a new patient row,
      // which in turn lets them bypass the DB-level one-open-consult
      // constraint (constraint only matches on patient_id). Phone number is
      // a far more reliable self-identifier than name+DOB, so if the same
      // mobile already has a patient row, treat it as a duplicate.
      //
      // Matches on normalised (+64…) OR raw stored form, since older rows
      // may not have been normalised. Only runs when NHI didn't already
      // give us a match — NHI is still the stronger signal when present.
      if (patch.phone && !patch.nhi) {
        try {
          // Inline phone normaliser — equivalent to _sms.js normaliseNZNumber
          // but kept local to avoid cross-module export churn. NZ mobile forms:
          //   "021 xxx xxxx"       → +64…   (strip leading 0, prepend +64)
          //   "+6421…"              → as-is (dedupe + prefix if missing)
          //   "+1541…"              → as-is (US number, trusted)
          const rawPhone = String(patch.phone).trim()
          let digits = rawPhone.replace(/\D/g, '')
          let normalised = null
          if (digits.length >= 7) {
            if (rawPhone.startsWith('+')) normalised = '+' + digits
            else if (digits.startsWith('0')) normalised = '+64' + digits.slice(1)
            else if (digits.startsWith('64')) normalised = '+' + digits
            else normalised = '+' + digits
          }
          const candidates = [rawPhone, normalised].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i)
          if (candidates.length) {
            const { data: byPhone } = await supabase
              .from('patients')
              .select('id, first_name, last_name, dob, phone, nhi')
              .in('phone', candidates)
              .eq('is_practice', patch.is_practice ?? false)
              .limit(1)
              .maybeSingle()
            if (byPhone) {
              // Silent reuse: return the existing patient as if it were just
              // created. The downstream consult create links to byPhone.id,
              // which lets the Postgres one-open-consult-per-patient partial
              // unique index do its job (blocks the second open consult). No
              // frontend changes required — callers that don't inspect the
              // new matched_by flag just see a normal patient object and
              // carry on. Frontend can use matched_by to surface "welcome
              // back" UX later.
              //
              // Fetch full projection so the shape matches an insert().
              const { data: existingFull } = await supabase
                .from('patients')
                .select('*')
                .eq('id', byPhone.id)
                .maybeSingle()
              return res.status(200).json({
                patient: existingFull || byPhone,
                matched_by: 'phone',
                reused: true,
              })
            }
          }
        } catch (e) {
          // Non-fatal — if dedup helper import fails, fall through to insert
          // rather than block a legitimate new patient on infrastructure.
          console.warn('[patients] phone dedup check failed (non-fatal):', e?.message || e)
        }
      }

      // NHI validation + de-duplication (tasks #385, #387). If an NHI is
      // supplied, it must pass Mod-11 and must not already exist. We return
      // 409 with the existing patient_id so the client can decide (open the
      // existing chart vs. proceed without NHI).
      if (patch.nhi) {
        const { validateNhi } = await import('./_nz-identifiers.js')
        const v = validateNhi(patch.nhi)
        if (!v.valid) {
          return res.status(400).json({ error: v.reason, field: 'nhi', validation: 'failed' })
        }
        const { data: existing } = await supabase
          .from('patients').select('id, first_name, last_name, dob')
          .eq('nhi', String(patch.nhi).trim().toUpperCase())
          .eq('is_practice', patch.is_practice ?? false)
          .maybeSingle()
        if (existing) {
          return res.status(409).json({
            error: `A patient with NHI ${patch.nhi} already exists (${existing.first_name || ''} ${existing.last_name || ''}). Open that chart or continue without an NHI.`,
            existing_patient_id: existing.id,
            existing_patient_summary: existing,
            duplicate: true,
          })
        }
        // Normalise casing for consistent lookups.
        patch.nhi = String(patch.nhi).trim().toUpperCase()
      }

      const { data, error } = await supabase
        .from('patients')
        .insert(patch)
        .select()
        .single()
      if (error) { console.error('[patients] error failed:', error); return res.status(500).json({ error: 'Server error' }) }
      return res.status(200).json({ patient: data })
    }

    const { primaryId, secondaryId } = req.body || {}

    if (action === 'merge') {
      if (!primaryId || !secondaryId) return res.status(400).json({ error: 'primaryId and secondaryId required' })
      if (primaryId === secondaryId) return res.status(400).json({ error: 'Primary and secondary must differ' })

      // Re-parent consultations + consents, then delete the secondary patient row.
      // Total consultations is summed to preserve the analytics history.
      const [pRes, sRes] = await Promise.all([
        supabase.from('patients').select('total_consultations').eq('id', primaryId).eq('is_practice', practice).maybeSingle(),
        supabase.from('patients').select('total_consultations').eq('id', secondaryId).eq('is_practice', practice).maybeSingle(),
      ])
      if (pRes.error || !pRes.data) return res.status(404).json({ error: 'Primary patient not found' })
      if (sRes.error || !sRes.data) return res.status(404).json({ error: 'Secondary patient not found' })

      const consultUpdate = await supabase.from('consultations').update({ patient_id: primaryId }).eq('patient_id', secondaryId).eq('is_practice', practice)
      if (consultUpdate.error) { console.error('[patients] consultUpdate.error failed:', consultUpdate.error); return res.status(500).json({ error: 'Server error' }) }

      const consentUpdate = await supabase.from('consents').update({ consultation_id: primaryId }).eq('consultation_id', secondaryId)
      if (consentUpdate.error) { console.error('[patients] consentUpdate.error failed:', consentUpdate.error); return res.status(500).json({ error: 'Server error' }) }

      const total = (pRes.data.total_consultations || 0) + (sRes.data.total_consultations || 0)
      const pUpdate = await supabase.from('patients')
        .update({ total_consultations: total, updated_at: new Date().toISOString() })
        .eq('id', primaryId)
        .eq('is_practice', practice)
      if (pUpdate.error) { console.error('[patients] pUpdate.error failed:', pUpdate.error); return res.status(500).json({ error: 'Server error' }) }

      const del = await supabase.from('patients').delete().eq('id', secondaryId).eq('is_practice', practice)
      if (del.error) { console.error('[patients] del.error failed:', del.error); return res.status(500).json({ error: 'Server error' }) }

      return res.status(200).json({ ok: true, primaryId, mergedFrom: secondaryId, total })
    }

    return res.status(400).json({ error: 'Unknown POST action (supported: merge, create, lookup)' })
  }

  return res.status(405).json({ error: 'Method not allowed' })
}
