// HL7 v2.5.1 REF^I12 (Referral Information) builder for outbound GP-letter
// delivery via Medical-Objects to Medtech / MyPractice PMS.
//
// Confirmed message type with Medical-Objects helpdesk 2026-11-30: a PDF
// OBX alongside a TXT OBX renders the PDF by default in the receiver's
// PMS and leaves the TXT for future structured parsing (AI / FHIR
// transformation).
//
// Structure of the message produced:
//   MSH  — message header, routing + control id
//   PID  — patient identification (NHI + name + DOB + sex + address)
//   NK1  — next of kin (optional, included if patient_emergency_contact set)
//   PV1  — patient visit (tells receiver this is from an episodic/telehealth encounter)
//   RF1  — referral information (referral type, status)
//   PRD  — provider data, repeating segments for referring (RP) and referred-to (RT)
//   OBR  — observation request, the "what are we sending" header
//   OBX  — one per data element: TXT first, PDF second (per MO guidance)
//   NTE  — optional closing notes
//
// Encoding characters per HL7 standard:
//   | ^ ~ \ &
//
// Segments are joined with \r (CR) at send time by the transport layer.

// ── Low-level helpers ────────────────────────────────────────────────────

const FIELD_SEP = '|'
const COMP_SEP  = '^'
const REP_SEP   = '~'
const ESCAPE    = '\\'
const SUBCOMP   = '&'

// HL7 escape of special characters within a field value. Receivers will
// un-escape to render the original. See HL7 v2.5 2.7.
function escapeField(value) {
  if (value == null) return ''
  return String(value)
    .replace(/\\/g,  '\\E\\')
    .replace(/\|/g,  '\\F\\')
    .replace(/\^/g,  '\\S\\')
    .replace(/~/g,   '\\R\\')
    .replace(/&/g,   '\\T\\')
    .replace(/\r/g,  '\\X0D\\')
    .replace(/\n/g,  '\\X0A\\')
}

// Format a Date (or YYYY-MM-DD string) as HL7 TS (YYYYMMDDHHMMSS). HL7
// uses local time without timezone separator; we emit NZ local per
// convention for domestic messages.
function hl7Ts(input, { dateOnly = false } = {}) {
  if (!input) return ''
  const d = input instanceof Date ? input : new Date(input)
  if (isNaN(d.getTime())) return ''
  const fmt = d.toLocaleString('sv-SE', { timeZone: 'Pacific/Auckland', hour12: false })
  // 'sv-SE' gives '2026-12-01 09:15:07' — strip punctuation to HL7 form.
  const compact = fmt.replace(/[-: ]/g, '')
  return dateOnly ? compact.slice(0, 8) : compact
}

// Build a sex code for PID-8. HL7 uses F / M / O (other) / U (unknown) / A / N.
function hl7Sex(value) {
  if (!value) return 'U'
  const v = String(value).trim().toLowerCase()
  if (v === 'f' || v === 'female')   return 'F'
  if (v === 'm' || v === 'male')     return 'M'
  if (v === 'o' || v === 'other')    return 'O'
  if (v === 'a' || v === 'ambiguous') return 'A'
  if (v === 'n' || v === 'none')     return 'N'
  return 'U'
}

// Chunk a Base64 string into 80-char lines. Historically required by some
// receiving systems that enforce line length limits on ED-typed OBX
// payloads. Modern Medtech is tolerant but this costs nothing.
function chunkBase64(s, size = 80) {
  const out = []
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size))
  return out.join('\r')
}

// ── Segment builders ─────────────────────────────────────────────────────

function buildMSH({ messageControlId, sendingFacility, receivingApplication, receivingFacility, timestamp }) {
  // MSH-1 is the field separator itself, MSH-2 is the encoding characters.
  // Everything after follows the standard field order.
  //
  // receivingFacility accepts:
  //   - a string (legacy: single namespace-id, e.g. destination.mo_address)
  //   - an object { namespace_id, universal_id, id_type } (HD data type)
  //     per HL7 v2.5.1 2.A.35. Used when the MO FHIR directory supplies
  //     all three components so the receiver can disambiguate.
  // String form goes through escapeField. Object form builds the HD
  // component string with per-component escaping so the ^ separators
  // survive (escapeField would otherwise escape them to \S\).
  let msh6 = ''
  if (receivingFacility && typeof receivingFacility === 'object') {
    const ns  = escapeField(receivingFacility.namespace_id || '')
    const uni = escapeField(receivingFacility.universal_id || '')
    const typ = escapeField(receivingFacility.id_type || '')
    msh6 = uni || typ ? `${ns}${COMP_SEP}${uni}${COMP_SEP}${typ}` : ns
  } else {
    msh6 = escapeField(receivingFacility || '')
  }
  return [
    'MSH',
    `${COMP_SEP}${REP_SEP}${ESCAPE}${SUBCOMP}`,                             // MSH-2 encoding chars
    'Tere',                                                                  // MSH-3 Sending Application
    escapeField(sendingFacility || 'G11238-E'),                              // MSH-4 Sending Facility (Tere HPI-O)
    escapeField(receivingApplication || 'Medtech'),                          // MSH-5 Receiving Application
    msh6,                                                                    // MSH-6 Receiving Facility
    hl7Ts(timestamp || new Date()),                                          // MSH-7 Date/Time of Message
    '',                                                                      // MSH-8 Security (unused)
    'REF^I12^REF_I12',                                                       // MSH-9 Message Type
    escapeField(messageControlId),                                           // MSH-10 Control ID
    'P',                                                                     // MSH-11 Processing ID (P=production)
    '2.5.1',                                                                 // MSH-12 Version ID
  ].join(FIELD_SEP)
}

function buildPID({ setId = 1, patient }) {
  // CX components for PID-3 (NHI): id^^^assigning_authority^type_code
  // NZ NHI assigning authority is "NHI" per HISO 10046.
  const nhi = patient?.nhi
    ? `${escapeField(patient.nhi)}${COMP_SEP}${COMP_SEP}${COMP_SEP}NHI${COMP_SEP}NI`
    : ''
  const name = patient
    ? [
        escapeField(patient.last_name || ''),
        escapeField(patient.first_name || ''),
      ].join(COMP_SEP)
    : ''
  const addr = patient?.address
    ? escapeField(patient.address)
    : ''

  return [
    'PID',
    String(setId),
    '',                                          // PID-2 external id (unused)
    nhi,                                         // PID-3 NHI
    '',                                          // PID-4 alternate id
    name,                                        // PID-5 patient name
    '',                                          // PID-6 mother's maiden name
    patient?.dob ? hl7Ts(patient.dob, { dateOnly: true }) : '',  // PID-7 DOB
    hl7Sex(patient?.sex),                        // PID-8 sex
    '',                                          // PID-9 patient alias
    '',                                          // PID-10 race
    addr,                                        // PID-11 address
    '',                                          // PID-12 county
    escapeField(patient?.phone || ''),           // PID-13 phone (home)
    '',                                          // PID-14 phone (business)
    '',                                          // PID-15 primary language
    '',                                          // PID-16 marital status
    '',                                          // PID-17 religion
    '',                                          // PID-18 account number
    '',                                          // PID-19 SSN (US only, blank)
  ].join(FIELD_SEP)
}

function buildPV1({ patientClass = 'O' }) {
  // Minimal PV1 — telehealth encounters register as 'O' (Outpatient) per
  // HL7 HL70004. Receivers care mostly about PID; PV1 is required by the
  // REF_I12 schema but we don't need to populate visit detail.
  return [
    'PV1',
    '1',
    patientClass,
  ].join(FIELD_SEP)
}

function buildRF1({ referralType = 'Medical', referralStatus = 'A' }) {
  // RF1-2 status: A=Accepted, P=Pending, R=Rejected. For an outbound
  // consult-note delivery the message IS the acceptance.
  // RF1-3 priority: left empty (R=Routine is default on receivers).
  // RF1-7 effective date = now.
  return [
    'RF1',
    referralStatus,                               // RF1-1 originally referral status; per v2.5.1 moved to field 2, keeping consistent
    '',
    '',                                           // RF1-3 priority
    escapeField(referralType),                    // RF1-4 type
    '',                                           // RF1-5 disposition
    '',                                           // RF1-6 category
    hl7Ts(new Date()),                            // RF1-7 effective date
  ].join(FIELD_SEP)
}

function buildPRD({ role, provider }) {
  // role: 'RP' (referring provider) | 'RT' (referred-to provider).
  // Minimal population: role code + name.
  const name = provider
    ? [
        escapeField(provider.last_name || ''),
        escapeField(provider.first_name || ''),
      ].join(COMP_SEP)
    : ''
  return [
    'PRD',
    role,                                         // PRD-1 provider role
    name,                                         // PRD-2 provider name
    '',                                           // PRD-3 provider address
    '',                                           // PRD-4 provider location
    '',                                           // PRD-5 communication number
    '',                                           // PRD-6 preferred method
    '',                                           // PRD-7 effective start date
    '',                                           // PRD-8 effective end date
    escapeField(provider?.hpi_cpn || ''),         // PRD-9 provider identifier (HPI-CPN)
  ].join(FIELD_SEP)
}

function buildOBR({ setId = 1, subject = 'Consult note' }) {
  // OBR-4 universal service id: free-text description of what we're sending.
  return [
    'OBR',
    String(setId),
    '',
    '',
    `${COMP_SEP}${COMP_SEP}${COMP_SEP}${escapeField(subject)}`,   // OBR-4
    '',                                           // OBR-5 priority
    hl7Ts(new Date()),                            // OBR-6 requested date/time
    '',                                           // OBR-7 observation date/time
  ].join(FIELD_SEP)
}

// OBX for free text (type TX / FT). Set ID increments per OBX in the group.
function buildTxtOBX({ setId, text, observationId = 'CONSULT_NOTE' }) {
  const lines = String(text || '').split(/\r?\n/).map(escapeField)
  // One OBX with FT (formatted text) — line breaks within a single OBX
  // use \.br\ per HL7 Chapter 2A for inline rendering.
  const body = lines.join('\\.br\\')
  return [
    'OBX',
    String(setId),
    'FT',                                         // OBX-2 value type (formatted text)
    `${observationId}${COMP_SEP}Consultation Note${COMP_SEP}L`,  // OBX-3 observation id
    '1',                                          // OBX-4 sub-id
    body,                                         // OBX-5 observation value
    '',                                           // OBX-6 units
    '',                                           // OBX-7 reference range
    '',                                           // OBX-8 abnormal flags
    '',                                           // OBX-9 probability
    '',                                           // OBX-10 nature of abnormal
    'F',                                          // OBX-11 observation result status (F=Final)
  ].join(FIELD_SEP)
}

// OBX for the encapsulated PDF (type ED). MO confirmed the PDF renders
// by default in the receiver so this is the clinician-facing payload.
function buildPdfOBX({ setId, pdfBytes, observationId = 'CONSULT_NOTE_PDF' }) {
  const base64 = Buffer.isBuffer(pdfBytes)
    ? pdfBytes.toString('base64')
    : Buffer.from(pdfBytes).toString('base64')
  // ED value: source_app ^ type_of_data ^ data_subtype ^ encoding ^ data
  const edValue = `^AP${COMP_SEP}PDF${COMP_SEP}Base64${COMP_SEP}${chunkBase64(base64)}`
  return [
    'OBX',
    String(setId),
    'ED',                                         // encapsulated data
    `${observationId}${COMP_SEP}Consultation Note PDF${COMP_SEP}L`,
    '1',
    edValue,
    '',
    '',
    '',
    '',
    '',
    'F',
  ].join(FIELD_SEP)
}

function buildNTE({ setId = 1, text }) {
  return [
    'NTE',
    String(setId),
    '',
    escapeField(text || ''),
  ].join(FIELD_SEP)
}

// ── Public API ──────────────────────────────────────────────────────────

// Build a REF^I12 message ready for transport. Returns an object with the
// raw message string (segments joined with \r) and the message control
// id so the caller can persist it for ACK correlation.
//
// Inputs:
//   consultation       — row from consultations
//   patient            — row from patients (or embedded on consult)
//   provider           — row from providers (the referring Tere clinician)
//   destination        — row from mo_destinations
//   pdfBytes           — Buffer with the rendered GP letter PDF
//   txtContent         — plain-text consult summary (for the TXT OBX)
//   closingNote        — optional NTE at the end ("Any questions please contact...")
//   messageControlId   — optional override; if not given a random one is minted

export function buildRefI12({
  consultation,
  patient,
  provider,
  destination,
  pdfBytes,
  txtContent,
  closingNote,
  messageControlId,
  receivingFacility,
} = {}) {
  if (!patient)     throw new Error('buildRefI12: patient is required')
  if (!destination) throw new Error('buildRefI12: destination is required')
  if (!pdfBytes)    throw new Error('buildRefI12: pdfBytes is required')

  const controlId = messageControlId || `TERE${Date.now()}${Math.floor(Math.random() * 10000)}`

  // receivingFacility override lets the caller supply directory-resolved
  // MSH-6 addressing (plain namespace-id string OR { namespace_id,
  // universal_id, id_type } HD object). When omitted we fall back to the
  // manually-seeded destination.mo_address — preserves the legacy path.
  const msh6 = receivingFacility != null ? receivingFacility : destination.mo_address

  const segments = [
    buildMSH({
      messageControlId: controlId,
      receivingFacility: msh6,
      receivingApplication: destination.pms_vendor === 'medtech_evolution' ? 'Evolution'
        : destination.pms_vendor === 'medtech32' ? 'Medtech32'
        : destination.pms_vendor === 'mypractice' ? 'MyPractice'
        : 'Medtech',
      timestamp: new Date(),
    }),
    buildPID({ setId: 1, patient }),
    buildPV1({ patientClass: 'O' }),
    buildRF1({ referralType: 'Medical', referralStatus: 'A' }),
    buildPRD({ role: 'RP', provider }),                    // referring (us)
    buildPRD({ role: 'RT', provider: { last_name: destination.practice_name || '' } }),
    buildOBR({ setId: 1, subject: consultation?.chief_complaint || 'Consultation summary' }),
    buildTxtOBX({ setId: 1, text: txtContent || '(see attached PDF)' }),
    buildPdfOBX({ setId: 2, pdfBytes }),
  ]
  if (closingNote) segments.push(buildNTE({ setId: 1, text: closingNote }))

  return {
    messageControlId: controlId,
    messageType: 'REF^I12',
    payload: segments.join('\r'),
  }
}

export const _internal = {
  escapeField,
  hl7Ts,
  hl7Sex,
  chunkBase64,
  buildMSH,
  buildPID,
  buildPV1,
  buildRF1,
  buildPRD,
  buildOBR,
  buildTxtOBX,
  buildPdfOBX,
  buildNTE,
}
