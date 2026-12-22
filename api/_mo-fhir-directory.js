// Medical-Objects FHIR directory lookup.
//
// Looks up a receiving site (practice/service) in the MO FHIR directory
// at message-authoring time so an outbound HL7 (REF^I12 GP letter,
// ORU^R01 report, future ORM^O01 lab eOrder) can target the correct
// MSH-5|MSH-6 address.
//
// Tony Cruice (MO helpdesk 2026-12-21) confirmed:
//   - no rate limiting but NOT a bulk-update mechanism
//   - no pagination on HealthcareService
//   - only use HealthcareService whose active Endpoint has
//     connectionType=via_mo_gateway (there is no alternative pathway in NZ)
//
// Transport: mTLS using the dev client cert MO issued against our CSR
//   (CN: "Development: Tere Health"). Cert + key are base64-encoded PEM
//   in env vars so Vercel serverless can load them cold.
//
// Actions:
//   GET ?action=lookup_recipient&name=...&hpi_fac=...&city=...
//     Returns { addressable, candidates[], raw_match_count }.
//     candidates are filtered to only the via_mo_gateway subset. If all
//     matches fail the filter, addressable=false with the raw_match_count
//     so the UI can surface "found but not MO-addressable" cleanly.
//
// Auth: guardProvider — any authed clinician (used during compose/send).
// Audit: writeAuditEvent per lookup for HIPC/NZ-health traceability.

import { guardProvider } from './_auth.js'
import { writeAuditEvent } from './_audit-write.js'

const VIA_MO_GATEWAY = 'via_mo_gateway'
const LOOKUP_TIMEOUT_MS = 5000
const MAX_CANDIDATES = 25

// Cached cert + key loaded once at cold start. We use node:https directly
// (not undici via globalThis.fetch) because Vercel's bundled undici and the
// npm `undici` Agent classes don't share a Dispatcher interface — passing
// an Agent constructed from one to a fetch from the other throws
// "agent.dispatch is not a function". Native https avoids the mismatch.
let cachedTlsOpts = null
function getTlsOpts() {
  if (cachedTlsOpts) return cachedTlsOpts
  const certB64 = process.env.MO_FHIR_DIR_CLIENT_CERT_B64
  const keyB64  = process.env.MO_FHIR_DIR_CLIENT_KEY_B64
  if (!certB64 || !keyB64) {
    throw new Error('MO_FHIR_DIR_CLIENT_CERT_B64 / MO_FHIR_DIR_CLIENT_KEY_B64 not configured')
  }
  cachedTlsOpts = {
    cert: Buffer.from(certB64, 'base64').toString('utf8'),
    key:  Buffer.from(keyB64,  'base64').toString('utf8'),
  }
  return cachedTlsOpts
}

// Native https.request wrapper that returns { status, body, headers }. Uses
// mTLS via the cached cert/key. Separate from the usual fetch path so we
// can control TLS options without fighting globalThis.fetch internals.
async function httpsGet({ url, headers, timeoutMs, correlationId }) {
  const { request } = await import('node:https')
  const { URL }     = await import('node:url')
  const tls         = getTlsOpts()
  const u = new URL(url)
  return await new Promise((resolve, reject) => {
    const req = request({
      method:   'GET',
      protocol: u.protocol,
      hostname: u.hostname,
      port:     u.port || 443,
      path:     u.pathname + u.search,
      headers:  { ...headers, 'X-Correlation-Id': correlationId },
      cert:     tls.cert,
      key:      tls.key,
      rejectUnauthorized: true,
      timeout:  timeoutMs,
    }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        resolve({
          status:  res.statusCode,
          headers: res.headers,
          body:    Buffer.concat(chunks).toString('utf8'),
        })
      })
      res.on('error', reject)
    })
    req.on('timeout', () => { req.destroy(new Error(`MO directory request timed out after ${timeoutMs}ms`)) })
    req.on('error', reject)
    req.end()
  })
}

// Build the HealthcareService search URL per Tony Cruice's NZ instructions
// (MO helpdesk 2026-12-20): FHIR root is /rest/fhir; location.address-country=NZ
// is REQUIRED; include Location/Endpoint/providedBy so the full picture
// lands in one Bundle (no pagination exists on this directory).
//
// MO_FHIR_DIR_BASE_URL is just the host (e.g. https://hd-...medical-objects.com.au);
// we append /rest/fhir in code so the env stays symmetric with other MO envs.
function buildSearchUrl({ name, hpiFac, city }) {
  const base = (process.env.MO_FHIR_DIR_BASE_URL || '').replace(/\/+$/, '')
  if (!base) throw new Error('MO_FHIR_DIR_BASE_URL not configured')
  const sp = new URLSearchParams()
  if (name)   sp.set('name', name)
  if (hpiFac) sp.set('identifier', `https://standards.digital.health.nz/ns/hpi-facility-id|${hpiFac}`)
  if (city)   sp.set('address-city', city)
  // Required by MO's NZ directory — without this the server refuses the query.
  sp.set('location.address-country', 'NZ')
  // Pull Location + Endpoint + providedBy into the same Bundle.
  // URLSearchParams keeps repeated keys, which is what FHIR _include wants.
  sp.append('_include', 'HealthcareService:location')
  sp.append('_include', 'HealthcareService:endpoint')
  sp.append('_include', 'HealthcareService:providedBy')
  return `${base}/rest/fhir/HealthcareService?${sp.toString()}`
}

// Resolve a HealthcareService to the Endpoint we'll actually send to.
// MO publishes multiple Endpoint resources per HealthcareService — one per
// receiving-facility shape (GUID, namespace-only, HF-typed). Tony's NZ rule
// (helpdesk 2026-12-20): use any shape EXCEPT the default base GUID one.
//
// We iterate the linked endpoints and return the first via_mo_gateway + active
// one whose receivingfacility extension has universal-id-type != 'GUID'. If
// nothing qualifies, return null (treat site as un-addressable via MO).
function resolveMoGatewayEndpoint(hs, endpointIndex) {
  const refs = Array.isArray(hs.endpoint) ? hs.endpoint : []
  for (const ref of refs) {
    const id = ref?.reference?.replace(/^Endpoint\//, '')
    if (!id) continue
    const ep = endpointIndex.get(id)
    if (!ep) continue
    if (ep.status && ep.status !== 'active') continue
    const code = ep.connectionType?.code
      || ep.connectionType?.coding?.[0]?.code
    if (code !== VIA_MO_GATEWAY) continue
    // Only return this endpoint if its receivingfacility is a usable (non-GUID)
    // shape — otherwise skip to the next candidate.
    const recv = extractReceivingFacility(ep)
    if (!recv) continue
    return ep
  }
  return null
}

// Extract the receiving facility addressing for MSH-6 from an Endpoint.
// Tony: there are multiple au-receivingfacility extensions on an Endpoint;
// ALL are valid for NZ MSH-6 EXCEPT the default base GUID one (e.g.
// FEE401EB-CE80-4C8D-8711-F97A03EFEE45). The non-GUID namespace-id is the
// one we outbound as MSH-6.
const AU_RECEIVING_FACILITY_URL = 'http://hl7.org.au/fhir/StructureDefinition/au-receivingfacility'
function _extensionValue(ext, url) {
  return ext?.extension?.find?.(e => e.url === url)?.valueString || null
}
function extractReceivingFacility(endpoint) {
  const exts = Array.isArray(endpoint?.extension) ? endpoint.extension : []
  const candidates = exts
    .filter(e => e.url === AU_RECEIVING_FACILITY_URL)
    .map(e => ({
      namespace_id:       _extensionValue(e, 'namespace-id'),
      universal_id:       _extensionValue(e, 'universal-id'),
      universal_id_type:  _extensionValue(e, 'universal-id-type'),
    }))
  // Drop the default base GUID one — identified by universal-id-type=GUID.
  // The non-GUID entry is the real NZ MSH-6 address.
  const usable = candidates.filter(c => c.universal_id_type !== 'GUID')
  return usable[0] || null
}

function normaliseCandidate(hs, endpoint, locationIndex, orgIndex) {
  const org = (() => {
    if (!hs.providedBy) return null
    const inlineDisplay = hs.providedBy.display
    const id = hs.providedBy.reference?.replace(/^Organization\//, '')
    const resolved = id ? orgIndex.get(id) : null
    return resolved?.name || inlineDisplay || hs.providedBy.reference || null
  })()
  const locationRefs = Array.isArray(hs.location) ? hs.location : []
  const firstLoc = locationRefs
    .map(ref => locationIndex.get(ref?.reference?.replace(/^Location\//, '') || ''))
    .find(Boolean) || null
  const locCity    = firstLoc?.address?.city || null
  const locSuburb  = firstLoc?.address?.district || null
  const locAddress = (firstLoc?.address?.line || []).filter(Boolean).join(', ') || null

  const recv = extractReceivingFacility(endpoint)
  return {
    hpi_fac:             hs.identifier?.find(i => /hpi-facility/i.test(i.system || ''))?.value || null,
    practice_name:       hs.name || null,
    providing_org:       org,
    location_address:    locAddress,
    location_suburb:     locSuburb,
    location_city:       locCity,
    endpoint_address:    endpoint.address || null,
    endpoint_name:       endpoint.name || null,
    endpoint_connection: endpoint.connectionType?.code || endpoint.connectionType?.coding?.[0]?.code || null,
    msh6_namespace_id:   recv?.namespace_id || null,
    msh6_universal_id:   recv?.universal_id || null,
    msh6_id_type:        recv?.universal_id_type || null,
  }
}

async function lookupRecipient({ name, hpiFac, city, correlationId }) {
  const url = buildSearchUrl({ name, hpiFac, city })
  const { status, body: text } = await httpsGet({
    url,
    headers: {
      Accept:       'application/fhir+json',
      'User-Agent': 'TereHealth/1.0 (server; MO FHIR directory client)',
    },
    timeoutMs:     LOOKUP_TIMEOUT_MS,
    correlationId,
  })

  if (status < 200 || status >= 300) {
    return {
      ok:     false,
      status,
      error:  `MO directory HTTP ${status}`,
      body:   text.slice(0, 1000),
      url,
    }
  }
  const res = { status, ok: true }

  let bundle = null
  try { bundle = JSON.parse(text) } catch {
    return { ok: false, status: res.status, error: 'MO directory returned non-JSON', body: text.slice(0, 500), url }
  }
  if (bundle?.resourceType !== 'Bundle') {
    return { ok: false, status: res.status, error: 'MO directory response not a Bundle', url }
  }

  const entries   = Array.isArray(bundle.entry) ? bundle.entry : []
  const resources = entries.map(e => e.resource).filter(Boolean)
  const services  = resources.filter(r => r.resourceType === 'HealthcareService')
  const endpoints = resources.filter(r => r.resourceType === 'Endpoint')
  const locations = resources.filter(r => r.resourceType === 'Location')
  const orgs      = resources.filter(r => r.resourceType === 'Organization')
  const endpointIndex = new Map(endpoints.map(e => [e.id, e]))
  const locationIndex = new Map(locations.map(l => [l.id, l]))
  const orgIndex      = new Map(orgs.map(o => [o.id, o]))

  const candidates = []
  for (const hs of services) {
    const ep = resolveMoGatewayEndpoint(hs, endpointIndex)
    if (!ep) continue
    candidates.push(normaliseCandidate(hs, ep, locationIndex, orgIndex))
    if (candidates.length >= MAX_CANDIDATES) break
  }

  return {
    ok:                 true,
    addressable:        candidates.length > 0,
    candidates,
    raw_match_count:    services.length,
    filtered_out_count: services.length - candidates.length,
    url,
  }
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return

  const action = (req.query?.action || '').toString()

  // Diag action: report what cert/key the serverless function actually
  // loaded, so we can tell if the env vars are swapped / corrupted /
  // mismatched without leaking the private material.
  if (req.method === 'GET' && action === 'cert_diag') {
    try {
      const certB64 = process.env.MO_FHIR_DIR_CLIENT_CERT_B64 || ''
      const keyB64  = process.env.MO_FHIR_DIR_CLIENT_KEY_B64  || ''
      const cert    = Buffer.from(certB64, 'base64').toString('utf8')
      const key     = Buffer.from(keyB64,  'base64').toString('utf8')
      const { createHash } = await import('node:crypto')
      const certSha256 = createHash('sha256').update(cert).digest('hex')
      const keySha256  = createHash('sha256').update(key).digest('hex')
      const { X509Certificate, createPrivateKey, createPublicKey } = await import('node:crypto')
      let certSubject = null, certIssuer = null, certValidFrom = null, certValidTo = null, certModulusMd5 = null
      let keyType = null, keyModulusMd5 = null, modulusMatch = null
      try {
        const x = new X509Certificate(cert)
        certSubject   = x.subject
        certIssuer    = x.issuer
        certValidFrom = x.validFrom
        certValidTo   = x.validTo
        const pub = createPublicKey(x.publicKey)
        certModulusMd5 = createHash('md5').update(pub.export({ format: 'der', type: 'spki' })).digest('hex')
      } catch (e) { certSubject = `PARSE_ERROR: ${e.message}` }
      try {
        const k = createPrivateKey(key)
        keyType = k.asymmetricKeyType
        const pubFromKey = createPublicKey(k)
        keyModulusMd5 = createHash('md5').update(pubFromKey.export({ format: 'der', type: 'spki' })).digest('hex')
      } catch (e) { keyType = `PARSE_ERROR: ${e.message}` }
      if (certModulusMd5 && keyModulusMd5) modulusMatch = certModulusMd5 === keyModulusMd5
      return res.status(200).json({
        cert_env_length:   certB64.length,
        key_env_length:    keyB64.length,
        cert_pem_sha256:   certSha256,
        key_pem_sha256:    keySha256,
        cert_pem_head:     cert.split('\n')[0] || null,
        key_pem_head:      key.split('\n')[0]  || null,
        cert_subject:      certSubject,
        cert_issuer:       certIssuer,
        cert_valid_from:   certValidFrom,
        cert_valid_to:     certValidTo,
        cert_modulus_md5:  certModulusMd5,
        key_type:          keyType,
        key_modulus_md5:   keyModulusMd5,
        modulus_match:     modulusMatch,
        base_url:          (process.env.MO_FHIR_DIR_BASE_URL || '').slice(0, 80),
      })
    } catch (err) {
      return res.status(500).json({ error: err.message })
    }
  }

  if (req.method !== 'GET' || action !== 'lookup_recipient') {
    return res.status(400).json({ error: 'Unsupported method/action; use GET ?action=lookup_recipient or ?action=cert_diag' })
  }

  const name   = (req.query?.name   || '').toString().trim() || null
  const hpiFac = (req.query?.hpi_fac || req.query?.hpiFac || '').toString().trim() || null
  const city   = (req.query?.city   || '').toString().trim() || null
  if (!name && !hpiFac && !city) {
    return res.status(400).json({ error: 'At least one of name, hpi_fac, city is required' })
  }

  const { randomUUID } = await import('node:crypto')
  const correlationId = randomUUID()

  try {
    const result = await lookupRecipient({ name, hpiFac, city, correlationId })

    // Fire-and-forget audit; never block the lookup on log failures.
    writeAuditEvent(req, auth, {
      event_type:    'mo.directory.lookup',
      resource_type: 'mo_fhir_directory',
      metadata: {
        query:              { name, hpi_fac: hpiFac, city },
        correlation_id:     correlationId,
        ok:                 result.ok,
        addressable:        result.addressable || false,
        raw_match_count:    result.raw_match_count || 0,
        filtered_out_count: result.filtered_out_count || 0,
      },
    }).catch(() => {})

    if (!result.ok) {
      return res.status(502).json({
        error:          result.error,
        status:         result.status,
        correlation_id: correlationId,
      })
    }
    return res.status(200).json({
      addressable:        result.addressable,
      candidates:         result.candidates,
      raw_match_count:    result.raw_match_count,
      filtered_out_count: result.filtered_out_count,
      correlation_id:     correlationId,
    })
  } catch (err) {
    // Surface the underlying cause chain — undici wraps TLS failures in a
    // generic "fetch failed" with the real reason on .cause. Without this
    // we can't tell a handshake failure from a DNS failure from a timeout.
    const causeChain = []
    let cur = err
    while (cur && causeChain.length < 5) {
      causeChain.push({
        name:    cur.name || null,
        message: cur.message || null,
        code:    cur.code || null,
      })
      cur = cur.cause
    }
    console.error('[mo-fhir-directory] lookup failed', JSON.stringify(causeChain))
    return res.status(500).json({
      error:          err.message || 'MO directory lookup failed',
      cause_chain:    causeChain,
      correlation_id: correlationId,
    })
  }
}

// Exported for tests / other server modules (e.g. _mo-outbound enqueue).
export { lookupRecipient, buildSearchUrl }
