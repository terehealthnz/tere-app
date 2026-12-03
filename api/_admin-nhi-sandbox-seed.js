// /api/admin-nhi-sandbox-seed - one-shot sandbox seeder for the HNZ NHI
// compliance screenshot pipeline (HNZ reviewer Noel Babu, ticket IN-3589).
//
// Playwright drives the provider ClinicianPatient chart for every HNZ test
// NHI so Noel can see the demographics + banners our product surfaces. For
// that we need a sandbox (is_practice=true) patient + consultation already
// attached to each NHI, in status='waiting' with provider_id=null so any
// sandboxed admin/provider can pop into the chart from the queue without
// collision.
//
// Target NHIs (idempotent re-runs upsert the same deterministic UUIDs):
//
//   GET positive (minimum identity, live persona):
//     ZJS7596 (Jamie Maraka)          ZAT2364
//     ZAT2496                         ZBE4905
//     ZUA48EH (new alpha-num format)  ZCX7065
//     ZJM9567                         ZAU8023
//     ZAV8657                         ZHS7524
//
//   GET special:
//     ZAT2348 (deceased)
//     ZAT2518 (dormant, HNZ redirects to ZAT2496)
//     ZAA0044 (negative, 404 not-found)
//     ZXE24NV (new-format identifier)
//
//   Match personas (client runs Patient/$match first; this endpoint is
//   still useful for pre-seeding the resulting chart):
//     ZJS7596 (Jamie Maraka, positive match)
//     ZJK9604 (Jaime Jones, negative match)
//     plus whatever HNZ returns for Noah Owen / Compliance Thebook / etc.
//
// Auth:
//   Signed-in provider + is_admin. Mirror of _admin-arc-outreach-ni.js.
//
// Usage:
//   GET    /api/admin-nhi-sandbox-seed?nhi=ZJS7596   → upsert + returns chart_url
//   DELETE /api/admin-nhi-sandbox-seed?nhi=ZJS7596   → removes seeded rows

import { createClient } from '@supabase/supabase-js'
import { createHash } from 'crypto'
import { guardProvider } from './_auth.js'
import { validateNhi } from './_nz-identifiers.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

// Same deterministic UUID helper as _practice-seed.js. Same input → same
// UUID every run, so the "seed" is really an upsert and "delete" can target
// exactly the row this endpoint would create.
function detUuid(...parts) {
  const h = createHash('sha1').update(parts.join('|')).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

// FHIR Patient → {first_name, last_name, dob, address}. Mirrors
// api/_nhi-lookup.js parseFhirPatient; kept local to avoid dragging the
// anon rate-limit infra into an admin-only path.
function demographicsFromFhir(resource) {
  if (!resource || typeof resource !== 'object') return null
  const nameObj = (resource.name || []).find(n => n.use === 'official') || resource.name?.[0] || {}
  const given  = Array.isArray(nameObj.given) ? nameObj.given.join(' ').trim() : ''
  const family = (nameObj.family || '').trim()
  if (!given && !family) return null
  const home = (resource.address || []).find(a => a.use === 'home') || (resource.address || [])[0] || {}
  const line = Array.isArray(home.line) ? home.line.join(' ') : (home.line || '')
  const addr = [line, home.city, home.postalCode].filter(Boolean).join(', ') || null
  return {
    first_name:    given || 'UNKNOWN',
    last_name:     family || 'UNKNOWN',
    date_of_birth: resource.birthDate || null,
    address:       addr,
  }
}

// Delegate to the existing admin NHI endpoint so all OAuth + retry + userid
// logic (api/_nhi.js) stays in one place. Any non-200 HNZ response
// (deceased, dormant, 404, malformed) returns null; caller seeds anyway
// with placeholder demographics.
async function resolveDemographics(req, nhi) {
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host
    const proto = (req.headers['x-forwarded-proto'] || 'https').toString().split(',')[0].trim()
    if (!host) return null
    const url = `${proto}://${host}/api/nhi?action=get_patient&nhi=${encodeURIComponent(nhi)}`
    const headers = { Accept: 'application/json' }
    // Forward auth so /api/nhi's guardProvider + is_admin check passes.
    if (req.headers.cookie) headers.cookie = String(req.headers.cookie)
    if (req.headers.authorization) headers.authorization = String(req.headers.authorization)
    const r = await fetch(url, { method: 'GET', headers })
    if (!r.ok) return null
    const payload = await r.json().catch(() => null)
    if (!payload) return null
    const upstreamStatus = Number(payload.status || 0)
    if (upstreamStatus < 200 || upstreamStatus >= 300) return null
    return demographicsFromFhir(payload.body)
  } catch (e) {
    console.error('[admin-nhi-sandbox-seed] resolveDemographics failed:', e?.message)
    return null
  }
}

async function handleSeed(req, res, nhi) {
  const supabase = admin()
  const consultId = detUuid('nhi-sandbox-consult', nhi)

  // Negative scenarios (404 / malformed) still seed so the screenshot
  // pipeline can capture the "unknown patient" chart.
  const demographics = await resolveDemographics(req, nhi)
  const resolved = demographics || {
    first_name: 'UNKNOWN (GET returned non-200)', last_name: '',
    date_of_birth: null, address: null,
  }
  // patients.date_of_birth is NOT NULL. HNZ test personas sometimes omit
  // birthDate, and the negative/malformed fallback never has one. Use a
  // deterministic placeholder so the row inserts.
  if (!resolved.date_of_birth) resolved.date_of_birth = '1970-01-01'

  // 2026-12-03: reuse existing patient row if one exists for this NHI.
  // A prior Admin NHI lookup likely already inserted a row (either prod or
  // sandbox); the composite patients_identity_idx blocks a second insert
  // even with a different det-UUID. Reusing the existing row also means
  // the chart shows whatever real demographics are already stored.
  let patientId = null

  // Try several lookup variants — the stored nhi column may be upper/lower,
  // trimmed, or absent (identity-matched only).
  async function findExisting() {
    const normalised = nhi.trim().toUpperCase()
    const { data: byNhi } = await supabase.from('patients').select('id').ilike('nhi', normalised).limit(1).maybeSingle()
    if (byNhi?.id) return byNhi.id
    // Fall back to identity triplet (name + DOB) — same fields the
    // identity index covers. Works for rows where NHI was never populated
    // but the patient was created with the same name + DOB.
    if (resolved.first_name && resolved.last_name && resolved.date_of_birth) {
      const { data: byIdentity } = await supabase.from('patients')
        .select('id')
        .ilike('first_name', resolved.first_name)
        .ilike('last_name',  resolved.last_name)
        .eq('date_of_birth', resolved.date_of_birth)
        .limit(1)
        .maybeSingle()
      if (byIdentity?.id) return byIdentity.id
    }
    return null
  }

  patientId = await findExisting()
  if (!patientId) {
    patientId = detUuid('nhi-sandbox-patient', nhi)
    const patientFields = {
      id:            patientId,
      first_name:    resolved.first_name,
      last_name:     resolved.last_name,
      date_of_birth: resolved.date_of_birth,
      address:       resolved.address,
      nhi,
      is_practice:   true,
    }
    const { error: pErr } = await supabase.from('patients').insert(patientFields)
    if (pErr) {
      // 23505 = unique_violation. Collision means a row already exists
      // that our lookup missed (different case, trimmed, etc). Retry the
      // lookup — one of the variants will match this time because the
      // conflicting row's values are now known to overlap ours.
      if (pErr.code === '23505' || /duplicate key/i.test(pErr.message || '')) {
        const retryId = await findExisting()
        if (retryId) {
          patientId = retryId
        } else {
          console.error('[admin-nhi-sandbox-seed] patient insert collision but no match found:', pErr.message)
          return res.status(500).json({ error: `patient insert failed: ${pErr.message} (no colliding row located)` })
        }
      } else {
        console.error('[admin-nhi-sandbox-seed] patient insert failed:', pErr.message)
        return res.status(500).json({ error: `patient insert failed: ${pErr.message}` })
      }
    }
  }

  // provider_id=null so any sandboxed admin can open the chart from the
  // queue without owning the consult.
  const consultFields = {
    patient_id:         patientId,
    patient_first_name: resolved.first_name,
    patient_last_name:  resolved.last_name,
    patient_dob:        resolved.date_of_birth,
    patient_nhi:        nhi,
    patient_address:    resolved.address,
    chief_complaint:    '[NHI compliance seed - do not call]',
    consultation_type:  'video',
    status:             'waiting',
    provider_id:        null,
    is_practice:        true,
  }

  const { error: cErr } = await supabase.from('consultations')
    .upsert({ id: consultId, ...consultFields }, { onConflict: 'id' })
  if (cErr) {
    console.error('[admin-nhi-sandbox-seed] consult upsert failed:', cErr.message)
    return res.status(500).json({ error: `consult upsert failed: ${cErr.message}` })
  }

  return res.status(200).json({
    ok: true,
    nhi,
    patient_id:        patientId,
    consultation_id:   consultId,
    demographics_resolved: !!demographics,
    chart_url: `/clinician/patient/${patientId}`,
  })
}

async function handleDelete(_req, res, nhi) {
  const supabase = admin()
  const patientId = detUuid('nhi-sandbox-patient', nhi)
  const consultId = detUuid('nhi-sandbox-consult', nhi)

  // Scoped by is_practice=true so a stray prod row with the same UUID
  // (astronomically unlikely) cannot be removed by this endpoint.
  const { error: cErr } = await supabase.from('consultations')
    .delete().eq('id', consultId).eq('is_practice', true)
  if (cErr) {
    console.error('[admin-nhi-sandbox-seed] consult delete failed:', cErr.message)
    return res.status(500).json({ error: `consult delete failed: ${cErr.message}` })
  }
  const { error: pErr } = await supabase.from('patients')
    .delete().eq('id', patientId).eq('is_practice', true)
  if (pErr) {
    console.error('[admin-nhi-sandbox-seed] patient delete failed:', pErr.message)
    return res.status(500).json({ error: `patient delete failed: ${pErr.message}` })
  }

  return res.status(200).json({ ok: true, nhi, deleted: { patient_id: patientId, consultation_id: consultId } })
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (!auth.provider?.is_admin) {
    return res.status(403).json({ error: 'Admin role required' })
  }

  const raw = String(req.query?.nhi || '').trim()
  if (!raw) return res.status(400).json({ error: 'nhi query param required' })
  // Allow HNZ test NHIs that fail Mod-11 (ZAA0044 is the negative-404
  // persona, ZXE24NV is the new alpha-numeric format). Enforce only the
  // shape: 7 chars, letters A-H/J-N/P-Z + digits.
  const nhi = raw.toUpperCase()
  if (!/^[A-HJ-NP-Z0-9]{7}$/.test(nhi)) {
    return res.status(400).json({ error: `nhi must be 7 chars (A-Z excl I/O, 0-9); got "${raw}"` })
  }
  // Soft-log Mod-11 failures but do NOT reject. HNZ's test set includes
  // deliberately-malformed check digits.
  const check = validateNhi(nhi)
  if (!check.valid) {
    console.log('[admin-nhi-sandbox-seed] NHI fails Mod-11 (expected for some HNZ test IDs):', nhi, check.reason)
  }

  if (req.method === 'GET')    return handleSeed(req, res, nhi)
  if (req.method === 'DELETE') return handleDelete(req, res, nhi)
  return res.status(405).json({ error: 'Method not allowed' })
}
