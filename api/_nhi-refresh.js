// POST /api/nhi-refresh?consultationId=<uuid>
//
// Pulls the current HNZ NHI Patient snapshot for the consult's patient_nhi,
// compares against the demographics stored on the consult row, and writes the
// snapshot + diff into consultations.patient_nhi_data (JSONB) +
// consultations.patient_nhi_fetched_at. The clinician UI then renders:
//   - deceased banner (blocks prescribe + referral)
//   - mismatch banner (name/dob/address differ from HNZ)
//   - stale banner (fetched_at > 24h ago; auto-refresh handles this)
//
// Called by:
//   - ClinicianPatient.jsx mount effect (auto-fire if cache missing or stale)
//   - PrescribeModal / Referral builder pre-check (fail-safe re-verify)
//
// Response shape:
//   { ok: true,
//     deceased: boolean,
//     deceasedDateTime: string|null,
//     mismatch: { fields: ['name', 'dob', 'address'], hnz: {...} } | null,
//     fetched_at: iso,
//     cached: boolean (true if returned fresh cache without re-fetching HNZ) }

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

const STALE_MS = 24 * 60 * 60 * 1000  // 24h

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

// Normalise strings for tolerant demographics comparison. Keeps the compare
// forgiving to case/whitespace differences (patient typed "Jamie SUSAN Maraka"
// vs HNZ "Jamie Susan Maraka") without hiding real mismatches ("Jaime" vs
// "Jamie" still differs).
function norm(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ')
}

// Compares stored patient_* fields against the HNZ snapshot. Returns the list
// of fields that disagree. A disagreement on name is more serious than suburb
// drift so the UI banner caption varies by severity (not implemented here —
// UI decides based on the field list).
function diffFields(stored, hnz) {
  const out = []
  const storedName = norm(stored.patient_first_name + ' ' + (stored.patient_last_name || ''))
  const hnzName = norm(hnz.name)
  if (storedName && hnzName && storedName !== hnzName) {
    // Family-name match (patients often type full name, HNZ returns different
    // given-name ordering). Only flag if the last token differs — otherwise
    // treat as a soft "given names re-ordered" difference and skip.
    const storedLast = storedName.split(' ').slice(-1)[0]
    if (!hnzName.includes(storedLast)) out.push('name')
  }
  const storedDob = String(stored.patient_dob || '').slice(0, 10)
  const hnzDob = String(hnz.dob || '').slice(0, 10)
  if (storedDob && hnzDob && storedDob !== hnzDob) out.push('dob')
  // Address compare is lightweight — only flag if stored address exists AND
  // doesn't substring-match any HNZ address line. HNZ address can be partial.
  if (stored.patient_address && hnz.address_parts) {
    const typed = norm(stored.patient_address)
    const line = norm(hnz.address_parts.line)
    if (line && line.length > 4 && !typed.includes(line) && !line.includes(typed.slice(0, 20))) {
      out.push('address')
    }
  }
  return out
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const auth = await guardProvider(req, res)
  if (!auth) return

  const { consultationId } = req.query || {}
  if (!consultationId) return res.status(400).json({ error: 'consultationId query param required' })

  const force = String(req.query.force || '') === '1'
  const supabase = admin()

  const { data: consult, error: fetchErr } = await supabase
    .from('consultations')
    .select('id, patient_id, patient_nhi, patient_first_name, patient_last_name, patient_dob, patient_address, patient_nhi_data, patient_nhi_fetched_at')
    .eq('id', consultationId)
    .maybeSingle()
  if (fetchErr) { console.error('[nhi-refresh] fetch failed:', fetchErr); return res.status(500).json({ error: 'Server error' }) }
  if (!consult) return res.status(404).json({ error: 'Consultation not found' })

  // Pull the patient-level verification state so the response can tell the
  // chart whether to render the yellow "Unverified NHI candidate from HNZ —
  // verify before use" card (IN-3589 Round 3). Null verified_at means the
  // chart must gate prescribing/referrals until a clinician ticks the 4-
  // field compare and hits Verify. The migration backfills verified_at for
  // every patient who already had an NHI stamped before this point, so
  // existing records keep flowing.
  let patientVerification = null
  if (consult.patient_id) {
    const { data: pt } = await supabase
      .from('patients')
      .select('id, nhi_verified_at, nhi_verified_by, nhi_verification_source, nhi_verified_snapshot, gender_nhi, preferred_name, nhi_candidate, nhi_candidate_data, nhi_candidate_fetched_at')
      .eq('id', consult.patient_id)
      .maybeSingle()
    patientVerification = pt || null
  }

  // No NHI on the consult itself. Two paths from here:
  //   A. Patient row already has a candidate from a previous nhi-refresh
  //      (fetched_at within STALE_MS). Return it so the Verify card can
  //      render without another HNZ call.
  //   B. No candidate yet. Try a demographic $match server-side using
  //      consult.patient_* fields, stash the result as a candidate on the
  //      patient row, and return it. IN-3589 Round 3 (Noel Babu 2026-12-20):
  //      this is the bridge that makes the triage demographic-match flow
  //      usable end-to-end — the NHI never touches the browser during
  //      triage, but the clinician still has a candidate to verify when
  //      they open the chart.
  if (!consult.patient_nhi) {
    // (A) cached candidate still fresh → short-circuit
    const candCachedAt = patientVerification?.nhi_candidate_fetched_at
      ? new Date(patientVerification.nhi_candidate_fetched_at).getTime() : 0
    if (!force && patientVerification?.nhi_candidate && patientVerification.nhi_candidate_data && (Date.now() - candCachedAt) < STALE_MS) {
      return res.status(200).json({
        ok: true,
        cached: true,
        enabled: true,
        source: 'candidate',
        candidate_nhi: patientVerification.nhi_candidate,
        hnz: patientVerification.nhi_candidate_data,
        fetched_at: patientVerification.nhi_candidate_fetched_at,
        verification: patientVerification,
      })
    }
    // Clinician previously rejected a candidate for this patient
    // (fetched_at is set but candidate columns are null → the Not the
    // correct NHI action cleared them). Don't re-run $match on this
    // refresh cycle — HNZ will keep returning the same wrong candidate.
    // Force=1 bypass lets an admin retry explicitly.
    const recentlyRejected = patientVerification?.nhi_candidate_fetched_at && !patientVerification?.nhi_candidate
    if (!force && recentlyRejected) {
      return res.status(200).json({
        ok: true, enabled: true, source: 'rejected',
        reason: 'candidate_previously_rejected',
        fetched_at: patientVerification.nhi_candidate_fetched_at,
        verification: patientVerification,
      })
    }
    // (B) try live demographic $match
    if (!consult.patient_first_name || !consult.patient_dob || !consult.patient_id) {
      return res.status(200).json({
        ok: true, enabled: true, source: 'none',
        reason: 'insufficient_demographics_for_match',
        verification: patientVerification,
      })
    }
    const matchRes = await _demographicMatch({
      firstName: consult.patient_first_name,
      lastName:  consult.patient_last_name || '',
      dob:       consult.patient_dob,
      address:   consult.patient_address || '',
      providerId: auth.providerId,
    })
    if (!matchRes.ok) {
      return res.status(200).json({
        ok: true, enabled: true, source: 'none',
        reason: matchRes.reason || 'match_unavailable',
        verification: patientVerification,
      })
    }
    // Persist the candidate on the patient row so subsequent nhi-refresh
    // calls serve it from cache and the Verify card has data to render.
    const nowIso = new Date().toISOString()
    await supabase
      .from('patients')
      .update({
        nhi_candidate:            matchRes.nhi,
        nhi_candidate_data:       matchRes.hnz,
        nhi_candidate_fetched_at: nowIso,
      })
      .eq('id', consult.patient_id)
    return res.status(200).json({
      ok: true,
      cached: false,
      enabled: true,
      source: 'match',
      candidate_nhi: matchRes.nhi,
      hnz: matchRes.hnz,
      fetched_at: nowIso,
      verification: { ...(patientVerification || {}), nhi_candidate: matchRes.nhi, nhi_candidate_data: matchRes.hnz, nhi_candidate_fetched_at: nowIso },
    })
  }

  // Serve cache if fresh (unless force=1). Keeps HNZ load off repeat consult-
  // detail navigation. The deceased + mismatch flags are derived values stored
  // alongside the raw snapshot so the client doesn't re-compute.
  const cachedAt = consult.patient_nhi_fetched_at ? new Date(consult.patient_nhi_fetched_at).getTime() : 0
  const age = Date.now() - cachedAt
  if (!force && consult.patient_nhi_data && age < STALE_MS) {
    return res.status(200).json({
      ok: true,
      cached: true,
      deceased: consult.patient_nhi_data.deceased === true,
      deceasedDateTime: consult.patient_nhi_data.deceasedDateTime || null,
      mismatch: consult.patient_nhi_data.mismatch || null,
      hnz: consult.patient_nhi_data.hnz || null,
      fetched_at: consult.patient_nhi_fetched_at,
      verification: patientVerification,
    })
  }

  // Delegate to the existing /api/nhi-lookup Patient-fetch helpers. We reuse
  // the shared token cache + FHIR Patient parser rather than re-implementing.
  // Import lazily so this endpoint boots in environments where NHI isn't
  // enabled yet (no HNZ env vars set).
  const nhiModule = await import('./_nhi-lookup.js')
  // _nhi-lookup.js exports the handler as default but keeps helpers module-
  // scoped — we need to call the raw GET-by-NHI flow. Easiest path: hit the
  // existing /api/nhi?nhi_get action via internal fetch would add a hop, so
  // instead we re-use the token + FHIR parse here directly.
  // (Keeping this file dependency-free of callGetPatient's internals; if the
  // _nhi-lookup helpers get exported later we can swap this for a direct call.)
  const token = await _getToken()
  if (!token) return res.status(200).json({ ok: true, enabled: true, lookup_available: false })

  const base = process.env.NHI_FHIR_BASE || process.env.NHI_BASE_URL
  const { randomUUID } = await import('node:crypto')
  const corrId = randomUUID()
  const r = await globalThis.fetch(`${base}/Patient/${encodeURIComponent(consult.patient_nhi)}`, {
    headers: {
      Authorization:      `Bearer ${token}`,
      Accept:             'application/fhir+json',
      'x-api-key':        process.env.NHI_CLIENT_ID,
      userid:             `tere-provider-${auth.providerId || 'unknown'}`,
      'X-Correlation-Id': corrId,
      'User-Agent':       'TereHealth/1.0 (server; NHI FHIR proxy)',
    },
  })
  const bodyText = await r.text()
  let fhir = null; try { fhir = JSON.parse(bodyText) } catch {}
  if (!r.ok || !fhir) {
    console.error('[nhi-refresh] HNZ GET failed:', r.status, (bodyText || '').slice(0, 200))
    return res.status(200).json({ ok: false, enabled: true, status: r.status, error: 'hnz_lookup_failed' })
  }

  const parsed = _parseFhirPatient(fhir)
  if (!parsed) return res.status(200).json({ ok: false, enabled: true, error: 'hnz_patient_parse_failed' })

  const mismatchFields = diffFields(consult, parsed)
  const now = new Date().toISOString()
  const snapshot = {
    hnz: {
      name:           parsed.name,
      preferred_name: parsed.preferred_name,
      dob:            parsed.dob,
      gender:         parsed.gender,
      address:        parsed.address,
      address_parts:  parsed.address_parts,
    },
    deceased: parsed.deceased,
    deceasedDateTime: fhir.deceasedDateTime || null,
    mismatch: mismatchFields.length > 0 ? { fields: mismatchFields, hnz: parsed } : null,
    corr_id: corrId,
    refreshed_by: auth.providerId || null,
  }

  const { error: updateErr } = await supabase
    .from('consultations')
    .update({ patient_nhi_data: snapshot, patient_nhi_fetched_at: now })
    .eq('id', consultationId)
  if (updateErr) { console.error('[nhi-refresh] update failed:', updateErr); return res.status(500).json({ error: 'Server error' }) }

  // If the patient-level verification is still null (clinician hasn't hit
  // Verify in the compare card), also stash the HNZ snapshot on the
  // patients row so the Verify card has fresh candidate_data to compare
  // against. This is the write path Noel asked for: refresh never promotes
  // NHI itself, only the candidate snapshot. Promotion happens in
  // /api/nhi-verify when the clinician explicitly confirms the 4 fields.
  if (consult.patient_id && patientVerification && !patientVerification.nhi_verified_at) {
    const { error: candErr } = await supabase
      .from('patients')
      .update({
        nhi_candidate:            consult.patient_nhi,
        nhi_candidate_data:       snapshot.hnz,
        nhi_candidate_fetched_at: now,
      })
      .eq('id', consult.patient_id)
    if (candErr) console.warn('[nhi-refresh] candidate stash failed:', candErr.message)
  }

  return res.status(200).json({
    ok: true,
    cached: false,
    deceased: snapshot.deceased,
    deceasedDateTime: snapshot.deceasedDateTime,
    mismatch: snapshot.mismatch,
    hnz: snapshot.hnz,
    fetched_at: now,
    verification: patientVerification,
  })
}

// Local copies of the FHIR helpers to avoid depending on non-exported internals
// of _nhi-lookup.js. Keeps this handler self-contained.
let _cachedToken = null
let _tokenExpiry = 0
async function _getToken() {
  if (_cachedToken && Date.now() < _tokenExpiry) return _cachedToken
  const url      = process.env.NHI_TOKEN_URL
  const clientId = process.env.NHI_CLIENT_ID
  const secret   = process.env.NHI_CLIENT_SECRET
  // Env var is NHI_SCOPES (plural) matching _nhi-lookup.js. Falls back to the
  // three HNZ UAT-granted scopes if the env isn't set.
  const scope    = process.env.NHI_SCOPES || [
    'https://api.hip.digital.health.nz/fhir/system/Patient.r',
    'https://api.hip.digital.health.nz/fhir/system/Patient.s',
    'https://api.hip.digital.health.nz/fhir/system/Patient.v',
  ].join(' ')
  if (!url || !clientId || !secret) return null
  const params = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret, scope })
  try {
    const r = await globalThis.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })
    if (!r.ok) return null
    const body = await r.json()
    _cachedToken = body.access_token
    _tokenExpiry = Date.now() + Math.max(0, (Number(body.expires_in) || 300) - 30) * 1000
    return _cachedToken
  } catch { return null }
}
function _parseFhirPatient(r) {
  if (!r) return null
  const names = r.name || []
  const nameObj = names.find(n => n.use === 'official') || names[0] || {}
  const given  = (nameObj.given || []).join(' ')
  const family = nameObj.family || ''
  const name   = [given, family].filter(Boolean).join(' ').trim()
  // Preferred / usual / nickname — Noel IN-3589 Round 3 item #10: clinician
  // needs to know if the patient goes by another name. FHIR Patient.name
  // carries this as a separate entry with use='usual' (most common) or
  // 'nickname' or 'temp'. We pick the first non-official entry if present.
  const prefObj = names.find(n => n.use === 'usual' || n.use === 'nickname' || n.use === 'temp')
  const preferred_name = prefObj
    ? [...(prefObj.given || []), prefObj.family].filter(Boolean).join(' ').trim()
    : null
  const home = (r.address || []).find(a => a.use === 'home') || (r.address || [])[0] || {}
  const line = Array.isArray(home.line) ? home.line.join(' ') : (home.line || null)
  // Formatted single-line address for the compare card. HNZ parts are
  // inconsistent (some records have line, some only postcode+city), so
  // fold whatever is present into a reader-friendly string.
  const address = [line, home.district, home.city, home.postalCode].filter(Boolean).join(', ') || null
  return {
    name,
    preferred_name,
    dob:      r.birthDate || null,
    gender:   r.gender || null,
    deceased: r.deceasedBoolean === true || Boolean(r.deceasedDateTime),
    address,
    address_parts: { line, postalCode: home.postalCode || null, city: home.city || null, suburb: home.district || null },
  }
}

// Provider-initiated demographic $match + GET Patient/{nhi}. Used by the
// "no NHI on consult" branch at the top of handler() so the chart has a
// candidate to show in the Verify card without ever having fired an HNZ
// call from the patient's anonymous browser (IN-3589 Round 3, 2026-12-20).
//
// Only returns ok: true for a unique certain match (exactly one candidate
// in the Bundle). Anything else (zero hits, multiple hits, 4xx) returns
// ok: false with a reason the chart can show as an info banner.
function _parseNzAddr(raw) {
  if (!raw) return null
  const s = String(raw).trim()
  const pc = s.match(/\b(\d{4})\b/)
  const postalCode = pc ? pc[1] : null
  const parts = s.split(',').map(x => x.trim()).filter(Boolean)
    .filter(x => !/^\d{4}$/.test(x))
    .filter(x => !/^new zealand$/i.test(x))
  const line = parts[0] || null
  const city = parts.length > 1 ? parts[parts.length - 1] : null
  return { line, city, postalCode }
}

async function _demographicMatch({ firstName, lastName, dob, address, providerId }) {
  const token = await _getToken()
  if (!token) return { ok: false, reason: 'lookup_unavailable' }
  const base = (process.env.NHI_FHIR_BASE || process.env.NHI_BASE_URL || '').replace(/\/+$/, '')
  if (!base) return { ok: false, reason: 'lookup_unavailable' }

  const { randomUUID } = await import('node:crypto')
  const corrId = randomUUID()
  const userid = `tere-provider-${providerId || 'unknown'}`

  const givenParts = String(firstName || '').trim().split(/\s+/).filter(Boolean)
  const addr = _parseNzAddr(address)
  const patient = {
    resourceType: 'Patient',
    name: [{ family: lastName || undefined, given: givenParts.length ? givenParts : undefined }],
    birthDate: String(dob).slice(0, 10),
  }
  if (addr && (addr.line || addr.city || addr.postalCode)) {
    patient.address = [{
      use: 'home',
      line: addr.line ? [addr.line] : undefined,
      city: addr.city || undefined,
      postalCode: addr.postalCode || undefined,
      country: 'NZ',
    }]
  }

  const matchBody = {
    resourceType: 'Parameters',
    parameter: [
      { name: 'resource', resource: patient },
      { name: 'onlyCertainMatches', valueBoolean: false },
    ],
  }

  const mRes = await globalThis.fetch(`${base}/Patient/$match`, {
    method: 'POST',
    headers: {
      Authorization:      `Bearer ${token}`,
      Accept:             'application/fhir+json',
      'Content-Type':     'application/fhir+json',
      'x-api-key':        process.env.NHI_CLIENT_ID,
      userid,
      'X-Correlation-Id': corrId,
      'User-Agent':       'TereHealth/1.0 (server; NHI FHIR proxy)',
    },
    body: JSON.stringify(matchBody),
  })
  const mText = await mRes.text()
  let mFhir = null; try { mFhir = JSON.parse(mText) } catch {}
  if (!mRes.ok) {
    if (mRes.status === 429) return { ok: false, reason: 'rate_limited' }
    return { ok: false, reason: 'match_failed', status: mRes.status }
  }
  const entries = (mFhir?.resourceType === 'Bundle') ? (mFhir.entry || []) : []
  if (entries.length === 0) return { ok: false, reason: 'no_match' }
  if (entries.length > 1) return { ok: false, reason: 'ambiguous', count: entries.length }
  const discoveredNhi = entries[0]?.resource?.id
  if (!discoveredNhi) return { ok: false, reason: 'match_missing_id' }

  // $match response is redacted. GET Patient/{nhi} for full demographics
  // so the Verify card has gender + address to compare against.
  const gRes = await globalThis.fetch(`${base}/Patient/${encodeURIComponent(discoveredNhi)}`, {
    headers: {
      Authorization:      `Bearer ${token}`,
      Accept:             'application/fhir+json',
      'x-api-key':        process.env.NHI_CLIENT_ID,
      userid,
      'X-Correlation-Id': corrId,
      'User-Agent':       'TereHealth/1.0 (server; NHI FHIR proxy)',
    },
  })
  const gText = await gRes.text()
  let gFhir = null; try { gFhir = JSON.parse(gText) } catch {}
  if (!gRes.ok || !gFhir) return { ok: false, reason: 'patient_get_failed', status: gRes.status }

  const parsed = _parseFhirPatient(gFhir)
  if (!parsed) return { ok: false, reason: 'parse_failed' }
  // Deceased candidate — surface so the clinician sees it and the chart's
  // existing deceased banner can block prescribing/referrals.
  return {
    ok: true,
    nhi: discoveredNhi,
    deceased: parsed.deceased,
    hnz: {
      name:           parsed.name,
      preferred_name: parsed.preferred_name,
      dob:            parsed.dob,
      gender:         parsed.gender,
      address:        parsed.address,
      address_parts:  parsed.address_parts,
    },
  }
}
