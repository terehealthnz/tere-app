import React, { useState, useEffect, useRef, Suspense, lazy } from 'react'
import { useParams, useNavigate, useSearchParams, useLocation } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { formatDob, calculateAge } from '../../lib/dob'
import { getPatientConsultations, updatePatient, createPatient, getConsultation, updateConsultation, getPatient, getPatientPrescriptions, getPatientDocuments, uploadPatientDocument, deletePatientDocument, patientAllergensApi, patientMedicationsApi, patientConditionsApi, providerTasksApi, resendPrescription } from '../../lib/supabase'
import { useFeatureFlag } from '../../lib/featureFlags'
import EncounterActionBar from '../../components/clinician/EncounterActionBar'
import PatientPresenceGateModal from '../../components/clinician/PatientPresenceGateModal'
import { getPatientPresence } from '../../lib/patientPresence'
import StructuredHistoryCard from '../../components/clinician/StructuredHistoryCard'
import LtcCarePlanCard from '../../components/clinician/LtcCarePlanCard'
import StoryboardRail from '../../components/clinician/StoryboardRail'
import FlowsheetView from '../../components/clinician/FlowsheetView'
import SnapshotSummary from '../../components/clinician/SnapshotSummary'
import { downloadSnapshotPdf } from '../../lib/snapshot'
import SendBackToQueueModal from '../../components/clinician/SendBackToQueueModal'
import PatientAccessHistoryModal from '../../components/clinician/PatientAccessHistoryModal'
import CreateProviderTaskModal from '../../components/clinician/CreateProviderTaskModal'
import AccConsultWidgets from '../../components/clinician/AccConsultWidgets'
import CallAttemptsSection from '../../components/clinician/CallAttemptsSection'
import SupportPersonPrompt from '../../components/clinician/SupportPersonPrompt'
import IdVerificationPanel from '../../components/clinician/IdVerificationPanel'
import ChildSafeguardingPanel from '../../components/clinician/ChildSafeguardingPanel'
import InterpreterSourcePanel from '../../components/clinician/InterpreterSourcePanel'
import ConsultBreakGlassPrompt from '../../components/clinician/ConsultBreakGlassPrompt'
import { PrescribeModal } from '../../components/clinician/ConsultModals'
import ConvertToAccModal from '../../components/clinician/ConvertToAccModal'
import AccConfirmModal from '../../components/clinician/AccConfirmModal'
import { isNZ } from '../../lib/region'
import { useConsultHeartbeat } from '../../lib/useConsultHeartbeat'
// Lazy-load ProviderConsult only when a call actually starts — keeps
// LiveKit + tereScribe out of the ClinicianPatient initial bundle. Mounted
// in popupMode so it renders as the floating widget on top of the chart.
const ProviderConsult = lazy(() => import('./ProviderConsult'))
// Notes popup (task #218) — same lazy pattern. Provider clicks Complete
// Encounter and the notes modal appears on top of the chart.
const ProviderNotes = lazy(() => import('./ProviderNotes'))

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const FF   = 'Plus Jakarta Sans, sans-serif'

// Floating "practice call in progress" widget — stand-in for the real
// LiveKit FloatingCallWidget when the consult is is_practice=true. Lets
// the trainee see a visible call state and progress to the notes popup
// via End Call, matching the real-call UX without needing a LiveKit room.
function PracticeCallWidget({ patientName, startedAt, onEnd }) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    const t = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => clearInterval(t)
  }, [startedAt])
  const mm = String(Math.floor(elapsed / 60)).padStart(2, '0')
  const ss = String(elapsed % 60).padStart(2, '0')
  return (
    <div style={{ position: 'fixed', bottom: 100, right: 20, zIndex: 60, background: '#0D2B45', color: 'white', borderRadius: 14, padding: '0.875rem 1rem', boxShadow: '0 10px 30px rgba(0,0,0,.3)', fontFamily: 'Plus Jakarta Sans, sans-serif', minWidth: 240, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', background: '#F59E0B', boxShadow: '0 0 0 4px rgba(245,158,11,.25)' }} />
        <div style={{ fontSize: '.6875rem', fontWeight: 700, color: '#F59E0B', textTransform: 'uppercase', letterSpacing: '.04em' }}>Practice call</div>
      </div>
      <div style={{ fontSize: '.9375rem', fontWeight: 700 }}>{patientName}</div>
      <div style={{ fontSize: '1.5rem', fontWeight: 800, fontVariantNumeric: 'tabular-nums', color: '#D4EEF0' }}>{mm}:{ss}</div>
      <div style={{ fontSize: '.75rem', color: 'rgba(255,255,255,.6)', lineHeight: 1.4 }}>
        No real patient on the line — simulated for training. Try notes, prescribing, and referrals while the "call" is active.
      </div>
      <button onClick={onEnd}
        style={{ marginTop: 4, background: '#DC2626', color: 'white', border: 'none', borderRadius: 10, padding: '0.5rem 0.875rem', fontFamily: 'Plus Jakarta Sans, sans-serif', fontWeight: 700, fontSize: '.8125rem', cursor: 'pointer' }}>
        End call → go to notes
      </button>
    </div>
  )
}

// ARC ACP banner (wave 9). Renders at the top of the chart whenever the
// consult carries employer_org_type='aged_care'. Red / amber / green tint by
// resus_status. Click toggles the full ACP detail + EPOA contact block
// which otherwise stays collapsed to keep the chart dense. If no ACP data
// is on file for the resident, renders a grey "No ACP on file - confirm
// with facility before escalating" prompt instead of hiding entirely -
// the absence of an ACP is itself a safety-relevant signal.
//
// If `resident` is entirely missing (e.g. patient entered details that
// didn't quite match the facility roster), the banner still renders in a
// neutral grey so the provider KNOWS this is an ARC consult but has no
// ACP colour to act on - they can phone the facility to confirm wishes.
function ArcAcpBanner({ consult, resident, onAcpOverride }) {
  const [open, setOpen] = React.useState(false)
  // arc_acp_divert_override - dev-flagged third option on NFR residents.
  // Patrick keeps this OFF until Rachel signs off on the clinical pathway;
  // when enabled, the banner surfaces a button that lets the provider set
  // disposition=acp_comfort_in_place without going through the Finalise
  // dropdown (saves a click in the "obvious NFR" case).
  const divertOverrideEnabled = useFeatureFlag('arc_acp_divert_override')
  const isNfr = resident?.resus_status === 'nfr'
  const [overriding, setOverriding] = React.useState(false)
  async function handleOverride() {
    if (!onAcpOverride || overriding) return
    setOverriding(true)
    try { await onAcpOverride() } catch (e) { alert(e?.message || 'Could not apply ACP disposition') }
    setOverriding(false)
  }
  const facilityName = consult?.employer_company_name || 'Facility'
  // No resident match at all - lighter banner so the provider still sees
  // this is an ARC consult even though the triage name/DOB didn't match
  // the facility roster. Handled separately from the "has resident row
  // but no ACP fields filled in" case below.
  if (!resident) {
    return (
      <div style={{ background: '#F3F4F6', border: '2px solid #D1D5DB', borderRadius: 10, padding: '.75rem 1rem', marginBottom: '.75rem' }}>
        <div style={{ fontSize: '.625rem', fontWeight: 800, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 4 }}>
          Aged residential care
        </div>
        <div style={{ fontSize: '.8125rem', color: '#374151', lineHeight: 1.5 }}>
          This consult is from <strong>{facilityName}</strong>. No matching resident row found - ACP status unknown. Phone the facility to confirm resus / transfer wishes before escalating.
        </div>
      </div>
    )
  }
  const hasAcp = !!(resident?.resus_status || resident?.acp_summary || resident?.transfer_to_hospital != null)
  const tint = !hasAcp ? { bg: '#F3F4F6', border: '#D1D5DB', fg: '#374151', label: '#6B7280' }
    : resident.resus_status === 'nfr'      ? { bg: '#FEE2E2', border: '#FCA5A5', fg: '#7F1D1D', label: '#991B1B' }
    : resident.resus_status === 'for_resus'? { bg: '#DCFCE7', border: '#86EFAC', fg: '#166534', label: '#15803D' }
    :                                        { bg: '#FEF3C7', border: '#FCD34D', fg: '#78350F', label: '#92400E' }

  const resusLabel = resident?.resus_status === 'nfr' ? 'NFR'
    : resident?.resus_status === 'for_resus' ? 'FOR RESUS'
    : resident?.resus_status === 'unknown' ? 'UNKNOWN'
    : hasAcp ? 'UNSPECIFIED' : 'NO ACP ON FILE'

  const transferLabel = resident?.transfer_to_hospital === false ? 'Comfort in place'
    : resident?.transfer_to_hospital === true ? 'Transfer OK'
    : null

  const consentLabel = consult?.consent_source === 'epoa_personal_care' ? 'EPOA (Personal Care & Welfare)'
    : consult?.consent_source === 'next_of_kin_only' ? 'Next of kin'
    : consult?.consent_source === 'emergency_implied' ? 'Emergency - implied'
    : 'Resident'

  return (
    <div style={{ background: tint.bg, border: `2px solid ${tint.border}`, borderRadius: 10, padding: '.75rem 1rem', marginBottom: '.75rem' }}>
      <button type="button" onClick={() => setOpen(v => !v)}
        style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', width: '100%', textAlign: 'left' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '.625rem', fontWeight: 800, color: tint.label, textTransform: 'uppercase', letterSpacing: '.06em' }}>
            Aged residential care
          </span>
          <span style={{ fontSize: '.6875rem', color: tint.fg, opacity: .8 }}>{facilityName}</span>
          <span style={{ marginLeft: 'auto', fontSize: '.6875rem', color: tint.label, fontWeight: 700 }}>{open ? '▾ Hide' : '▸ Expand'}</span>
        </div>
        <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: '.875rem', fontWeight: 700, color: tint.fg }}>
          <span>RESUS: {resusLabel}</span>
          {transferLabel && <span>· TRANSFER: {transferLabel}</span>}
          {resident?.room_number && <span>· Room {resident.room_number}</span>}
          <span>· CONSENT: {consentLabel}</span>
        </div>
        {resident?.epoa_type === 'property_only' && (
          /* Property-only EPOA chip. Clinically important because a
             property EPOA has NO authority to consent to treatment -
             the provider must not accept the EPOA as the decision
             maker here. Chip stays in the compact row so it's visible
             without expanding. */
          <div style={{ marginTop: 6, display: 'inline-block', background: '#FEF3C7', color: '#78350F', border: '1px solid #FCD34D', borderRadius: 6, padding: '3px 8px', fontSize: '.6875rem', fontWeight: 700 }}>
            Property EPOA - cannot consent to treatment
          </div>
        )}
        {!open && hasAcp && resident?.acp_summary && (
          <div style={{ marginTop: 6, fontSize: '.8125rem', color: tint.fg, opacity: .85, lineHeight: 1.45, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            ACP: {resident.acp_summary}
          </div>
        )}
      </button>
      {open && (
        <div style={{ marginTop: 10, borderTop: `1px solid ${tint.border}`, paddingTop: 10, fontSize: '.8125rem', color: tint.fg, lineHeight: 1.55 }}>
          {resident?.acp_summary && (
            <div style={{ marginBottom: 8 }}>
              <div style={{ fontSize: '.6875rem', fontWeight: 700, opacity: .7, textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: 3 }}>ACP summary</div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{resident.acp_summary}</div>
            </div>
          )}
          {resident && (resident.epoa_name || resident.epoa_phone || resident.epoa_email) && (
            <div style={{ background: 'rgba(255,255,255,.4)', borderRadius: 6, padding: '8px 10px', marginBottom: 8 }}>
              <div style={{ fontSize: '.6875rem', fontWeight: 700, opacity: .7, textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: 3 }}>
                EPOA contact
                {resident.epoa_type && <span style={{ marginLeft: 6, fontWeight: 600, opacity: .8 }}>({String(resident.epoa_type).replace(/_/g, ' ')}{resident.epoa_activated ? ' - activated' : ' - not activated'})</span>}
              </div>
              <div>{resident.epoa_name || '(name not on file)'}</div>
              {resident.epoa_phone && <div><a href={`tel:${resident.epoa_phone}`} style={{ color: tint.fg, textDecoration: 'underline' }}>{resident.epoa_phone}</a></div>}
              {resident.epoa_email && <div><a href={`mailto:${resident.epoa_email}`} style={{ color: tint.fg, textDecoration: 'underline' }}>{resident.epoa_email}</a></div>}
            </div>
          )}
          {consult?.calling_on_behalf_name && (
            <div style={{ marginBottom: 8 }}>
              <div style={{ fontSize: '.6875rem', fontWeight: 700, opacity: .7, textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: 3 }}>Call relayed by</div>
              <div>{consult.calling_on_behalf_name}{consult.calling_on_behalf_role ? ` - ${String(consult.calling_on_behalf_role).toUpperCase()}` : ''}</div>
            </div>
          )}
          {consult?.consent_source === 'epoa_personal_care' && consult?.consent_override_reason && (
            <div style={{ background: 'rgba(255,255,255,.4)', borderRadius: 6, padding: '8px 10px' }}>
              <div style={{ fontSize: '.6875rem', fontWeight: 700, opacity: .7, textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: 3 }}>Consent override reason (EPOA)</div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{consult.consent_override_reason}</div>
            </div>
          )}
          {!hasAcp && (
            <div style={{ fontSize: '.75rem', opacity: .8 }}>
              No advance care plan on file for this resident. Confirm resus / transfer wishes with the facility clinical lead before escalating to 111 / ED - the resident may have a verbal ACP that hasn't been entered into the Tere roster yet.
            </div>
          )}
          {/* arc_acp_divert_override flag: one-click "continue under ACP"
              shortcut for the NFR comfort-in-place path. Only visible when
              the resident is NFR AND the flag is enabled - Patrick keeps
              it OFF until Rachel signs off on the clinical pathway. */}
          {divertOverrideEnabled && isNfr && consult?.disposition !== 'acp_comfort_in_place' && (
            <button
              type="button"
              onClick={handleOverride}
              disabled={overriding}
              style={{
                marginTop: 10, background: '#7F1D1D', color: 'white', border: 'none',
                padding: '10px 14px', borderRadius: 8, cursor: overriding ? 'wait' : 'pointer',
                fontSize: '.8125rem', fontWeight: 700, fontFamily: 'Plus Jakarta Sans, sans-serif',
                width: '100%', opacity: overriding ? .7 : 1,
              }}>
              {overriding ? 'Applying...' : 'Continue under ACP: comfort in place (NFR)'}
            </button>
          )}
          {consult?.disposition === 'acp_comfort_in_place' && (
            <div style={{ marginTop: 10, background: 'rgba(255,255,255,.4)', border: `1px solid ${tint.border}`, borderRadius: 6, padding: '8px 10px', fontSize: '.75rem', fontWeight: 700, color: tint.fg }}>
              Disposition set: ACP comfort in place
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function InfoRow({ label, value, placeholder }) {
  // Hide the row entirely when there's no value AND no placeholder — the
  // original behaviour. Pass a `placeholder` string to render an explicit
  // "— not provided —" style note instead of silently vanishing. Used for
  // identity fields (NHI, DOB) where the provider should know the field
  // was asked but left blank at triage.
  if (!value && !placeholder) return null
  const empty = !value
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <div style={{ fontSize: '.625rem', fontWeight: 700, color: '#9CA3AF', textTransform: 'uppercase', letterSpacing: '.04em' }}>{label}</div>
      <div style={{ fontSize: '.9375rem', color: empty ? '#9CA3AF' : NAVY, fontStyle: empty ? 'italic' : 'normal', lineHeight: 1.5 }}>{value || placeholder}</div>
    </div>
  )
}

// Pharmacy preference shown at a glance on the chart. Inline-editable so
// the provider can change the patient's default without waiting until the
// prescribe modal (e.g. patient tells them mid-consult "I actually use X
// pharmacy now"). Picker lazy-loads the same pharmacies.json + emailable
// filter used everywhere else so we only ever send scripts to pharmacies
// with a dispensary email on file.
function PreferencesCard({ consult, onPharmacyChange }) {
  const pharmacyLabel = consult?.pharmacy || null

  const [showPickPharmacy, setShowPickPharmacy] = useState(false)
  const [pharmacyList, setPharmacyList] = useState(null)  // Medsafe register once loaded
  const [pharmacyQuery, setPharmacyQuery] = useState('')
  const [savingPharmacy, setSavingPharmacy] = useState(false)

  useEffect(() => {
    if (!showPickPharmacy || pharmacyList !== null) return
    ;(async () => {
      try {
        const [registerRes, { fetchEmailablePharmacyIds }] = await Promise.all([
          fetch('/pharmacies.json'),
          import('../../lib/supabase'),
        ])
        const list = registerRes.ok ? await registerRes.json() : []
        if (!Array.isArray(list)) { setPharmacyList([]); return }
        const emailable = await fetchEmailablePharmacyIds()
        setPharmacyList(emailable && emailable.size > 0 ? list.filter(p => emailable.has(p.id)) : list)
      } catch { setPharmacyList([]) }
    })()
  }, [showPickPharmacy, pharmacyList])

  const filteredPharmacies = (() => {
    if (!pharmacyList) return []
    const q = pharmacyQuery.trim().toLowerCase()
    if (q.length < 2) return []
    const nameHits = [], otherHits = []
    for (const p of pharmacyList) {
      const name    = (p.premises_name || '').toLowerCase()
      const address = (p.address       || '').toLowerCase()
      const town    = (p.town          || '').toLowerCase()
      const region  = (p.region        || '').toLowerCase()
      if (name.includes(q)) nameHits.push(p)
      else if (address.includes(q) || town.includes(q) || region.includes(q)) otherHits.push(p)
      if (nameHits.length + otherHits.length >= 40) break
    }
    return [...nameHits, ...otherHits].slice(0, 8)
  })()

  async function pickPharmacy(p) {
    setSavingPharmacy(true)
    try {
      await onPharmacyChange({
        pharmacy: p.premises_name || '',
        pharmacy_id: p.id || null,
      })
      setShowPickPharmacy(false)
      setPharmacyQuery('')
    } finally { setSavingPharmacy(false) }
  }

  return (
    <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
      <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '1rem' }}>Patient preferences</div>
      <div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ fontSize: '.625rem', fontWeight: 700, color: '#9CA3AF', textTransform: 'uppercase', letterSpacing: '.04em' }}>Preferred pharmacy</div>
            {!showPickPharmacy && (
              <button type="button" onClick={() => setShowPickPharmacy(true)}
                style={{ background: 'none', border: 'none', color: '#0B6E76', fontSize: '.6875rem', fontWeight: 700, cursor: 'pointer', padding: 0 }}>
                {pharmacyLabel ? 'Change' : 'Set'}
              </button>
            )}
          </div>
          {!showPickPharmacy ? (
            <>
              <div style={{ fontSize: '.9375rem', color: pharmacyLabel ? NAVY : '#9CA3AF', lineHeight: 1.5 }}>
                {pharmacyLabel || 'Not set — patient can pick from their waiting-room card'}
              </div>
              <div style={{ fontSize: '.6875rem', color: '#6B7280' }}>Can also override per-script from the Prescribe modal.</div>
            </>
          ) : (
            <>
              <input
                autoFocus
                value={pharmacyQuery}
                onChange={e => setPharmacyQuery(e.target.value)}
                placeholder="Search name, suburb, or postcode…"
                disabled={savingPharmacy}
                style={{ padding: '.5rem .625rem', border: '1px solid #E2E8F0', borderRadius: 8, background: 'white', color: NAVY, fontFamily: FF, fontSize: '.875rem' }}
              />
              {pharmacyList === null && pharmacyQuery.length >= 2 && (
                <div style={{ fontSize: '.75rem', color: '#6B7280', padding: '.25rem 0' }}>Loading pharmacies…</div>
              )}
              {filteredPharmacies.length > 0 && (
                <div style={{ maxHeight: 200, overflowY: 'auto', border: '1px solid #E2E8F0', borderRadius: 8 }}>
                  {filteredPharmacies.map(p => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => pickPharmacy(p)}
                      disabled={savingPharmacy}
                      style={{ display: 'block', width: '100%', textAlign: 'left', padding: '.5rem .75rem', background: 'white', border: 'none', borderBottom: '1px solid #F1F5F9', cursor: savingPharmacy ? 'wait' : 'pointer', fontSize: '.8125rem', color: NAVY }}
                    >
                      <div style={{ fontWeight: 600 }}>{p.premises_name}</div>
                      <div style={{ fontSize: '.6875rem', color: '#6B7280' }}>{[p.town, p.region].filter(Boolean).join(', ')}</div>
                    </button>
                  ))}
                </div>
              )}
              <button type="button" onClick={() => { setShowPickPharmacy(false); setPharmacyQuery('') }}
                style={{ alignSelf: 'flex-start', background: 'none', border: 'none', color: '#6B7280', fontSize: '.6875rem', cursor: 'pointer', padding: 0 }}>
                Cancel
              </button>
            </>
          )}
        </div>

      </div>
    </div>
  )
}

// Yellow "Unverified NHI candidate from HNZ — verify before use" card.
// IN-3589 Round 3 (Noel Babu 2026-12-20). HNZ's position: a demographic
// $match returns candidates for a person to check against the patient, not
// a confirmed identity. Clinician must eyeball and tick each of name, DOB,
// gender, and primary residential address before the NHI is attached.
// On Verify, promote candidate → patients.nhi via /api/nhi-verify, which
// writes nhi_verified_at + nhi_verified_by + audit_logs row (append-only).
function NhiVerifyCard({ consult, hnz, patientId, consultationId, onVerified }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  const chartName = `${consult.patient_first_name || ''} ${consult.patient_last_name || ''}`.trim() || '—'
  const chartDob  = consult.patient_dob ? formatDob(consult.patient_dob) : '—'
  const chartGender = consult.patient_sex
    ? `${consult.patient_sex.charAt(0).toUpperCase()}${consult.patient_sex.slice(1).toLowerCase()} (self-reported as sex)`
    : '— not provided —'
  const chartAddress = consult.patient_address || '—'
  const hnzName = hnz?.name || '—'
  const hnzDob  = hnz?.dob ? formatDob(hnz.dob) : '—'
  const hnzGender = hnz?.gender ? hnz.gender.charAt(0).toUpperCase() + hnz.gender.slice(1) : '—'
  const hnzAddress = hnz?.address || (hnz?.address_parts ? [hnz.address_parts.line, hnz.address_parts.suburb, hnz.address_parts.city, hnz.address_parts.postalCode].filter(Boolean).join(', ') : '—')
  // Field-level comparison for red-highlighting obvious mismatches. Tolerant
  // normalisers: name lowercases + strips punctuation + sorts tokens so
  // ordering doesn't false-positive; DOB compares the Y-M-D segments only;
  // gender compares first letter; address checks if any significant token
  // from one appears in the other (street/suburb/city).
  const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z\s]/g, '').split(/\s+/).filter(Boolean).sort().join(' ')
  const normDob  = (s) => String(s || '').match(/\d{4}-\d{2}-\d{2}/)?.[0] || String(s || '').replace(/\s+/g, ' ').trim()
  const normGender = (s) => (String(s || '').toLowerCase().trim()[0] || '')
  const normAddrTokens = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 4)
  const addrMatch = (a, b) => {
    const at = new Set(normAddrTokens(a))
    const bt = normAddrTokens(b)
    if (at.size === 0 || bt.length === 0) return false
    return bt.some(t => at.has(t))
  }
  const rows = [
    {
      key: 'name',    label: 'Name',    chart: chartName,    hnz: hnzName,
      matches: normName(chartName) === normName(hnzName),
    },
    {
      key: 'dob',     label: 'DOB',     chart: chartDob,     hnz: hnzDob,
      matches: normDob(consult.patient_dob) === normDob(hnz?.dob),
    },
    {
      key: 'gender',  label: 'Gender',  chart: chartGender,  hnz: hnzGender,
      matches: normGender(consult.patient_sex) === normGender(hnz?.gender),
    },
    {
      key: 'address', label: 'Address', chart: chartAddress, hnz: hnzAddress,
      matches: addrMatch(chartAddress, hnzAddress),
    },
  ]
  const mismatchCount = rows.filter(r => !r.matches).length
  const anyMismatch = mismatchCount > 0
  const call = async (body) => {
    setErr(null); setBusy(true)
    try {
      const r = await apiFetch('/api/nhi-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ patient_id: patientId, consultation_id: consultationId, ...body }),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok || !j.ok) throw new Error(j.message || j.error || `HTTP ${r.status}`)
      if (onVerified) onVerified(j.patient || null)
    } catch (e) { setErr(e.message || 'Request failed') }
    finally { setBusy(false) }
  }
  const mismatchedKeys = rows.filter(r => !r.matches).map(r => r.key)
  const verify = () => call({
    acknowledged_fields: ['name', 'dob', 'gender', 'address'],
    // Clinician confirms despite drift. Server audit will capture which
    // fields the clinician accepted as different (common legitimate
    // reasons: address change, name change via marriage/deed poll, HNZ
    // not yet updated).
    mismatched_fields_accepted: mismatchedKeys,
  })
  const reject = () => call({ action: 'reject', reason: anyMismatch ? 'fields_do_not_match' : 'clinician_rejected' })
  return (
    <div data-tere-nhi-verify-card style={{ background: '#FEF3C7', color: '#78350F', border: '1px solid #FBBF24', borderRadius: 8, padding: '1rem', marginBottom: '.75rem' }}>
      <div style={{ display: 'flex', alignItems: 'start', gap: '.75rem', marginBottom: '.75rem' }}>
        <div style={{ fontSize: '1.5rem' }}>⚠</div>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: '.9375rem', fontWeight: 800 }}>Unverified NHI candidate from Health NZ — verify before use</div>
        </div>
      </div>
      <div style={{ background: 'rgba(255,255,255,.65)', borderRadius: 8, padding: '.75rem', marginBottom: '.75rem' }}>
        <div style={{ display: 'grid', gridTemplateColumns: '90px 1fr 24px 1fr', columnGap: 10, rowGap: 4, fontSize: '.8125rem' }}>
          <div style={{ fontWeight: 800, color: '#78350F', textTransform: 'uppercase', fontSize: '.6875rem', letterSpacing: '.04em', alignSelf: 'center', paddingBottom: 6 }}>Field</div>
          <div style={{ fontWeight: 800, color: '#78350F', textTransform: 'uppercase', fontSize: '.6875rem', letterSpacing: '.04em', alignSelf: 'center', paddingBottom: 6 }}>Chart</div>
          <div />
          <div style={{ fontWeight: 800, color: '#78350F', textTransform: 'uppercase', fontSize: '.6875rem', letterSpacing: '.04em', alignSelf: 'center', paddingBottom: 6 }}>From HNZ NHI</div>
          {rows.map(r => {
            const bg = r.matches ? 'transparent' : '#FEE2E2'
            const fg = r.matches ? '#422006' : '#991B1B'
            return (
              <React.Fragment key={r.key}>
                <div style={{ fontWeight: 700, alignSelf: 'center', background: bg, padding: '6px 8px', borderRadius: 6, color: fg }}>{r.label}</div>
                <div style={{ alignSelf: 'center', color: fg, background: bg, padding: '6px 8px', borderRadius: 6 }}>{r.chart}</div>
                <div style={{ alignSelf: 'center', color: r.matches ? '#B45309' : '#991B1B', textAlign: 'center', fontWeight: 700 }}>{r.matches ? '→' : '≠'}</div>
                <div style={{ alignSelf: 'center', color: fg, background: bg, padding: '6px 8px', borderRadius: 6, fontWeight: 600 }}>{r.hnz}</div>
              </React.Fragment>
            )
          })}
        </div>
        {anyMismatch && (
          <div style={{ marginTop: 10, fontSize: '.8125rem', color: '#991B1B', fontWeight: 600, lineHeight: 1.4 }}>
            {mismatchCount} of 4 fields differ from HNZ. Legitimate reasons exist (patient moved, married, HNZ not yet updated). Confirm identity with the patient on the call — if it's the same person, Verify anyway (the mismatched fields are captured in the audit log). If it's not the patient, click "Not the correct NHI".
          </div>
        )}
      </div>
      {err && <div style={{ color: '#991B1B', fontSize: '.8125rem', marginBottom: '.5rem' }}>{err}</div>}
      <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
        <button
          onClick={verify}
          disabled={busy}
          style={{
            background: '#78350F',
            color: 'white',
            border: 'none',
            padding: '.65rem 1.25rem',
            borderRadius: 8,
            fontFamily: FF,
            fontSize: '.9375rem',
            fontWeight: 700,
            cursor: busy ? 'not-allowed' : 'pointer',
            opacity: busy ? .6 : 1,
          }}>
          {busy ? 'Working…' : (anyMismatch ? '✓ Verify (despite differences)' : '✓ Verify NHI')}
        </button>
        <button
          onClick={reject}
          disabled={busy}
          style={{
            background: anyMismatch ? '#DC2626' : 'white',
            color: anyMismatch ? 'white' : '#991B1B',
            border: `1.5px solid ${anyMismatch ? '#DC2626' : '#FCA5A5'}`,
            padding: '.65rem 1.25rem',
            borderRadius: 8,
            fontFamily: FF,
            fontSize: '.9375rem',
            fontWeight: 700,
            cursor: busy ? 'not-allowed' : 'pointer',
            opacity: busy ? .6 : 1,
          }}>
          ✗ Not the correct NHI
        </button>
        <div style={{ fontSize: '.75rem', opacity: .8, flex: 1, minWidth: 200 }}>
          Verify stamps your name + timestamp. Reject discards the candidate + audit-logs the rejection. Both actions are append-only.
        </div>
      </div>
    </div>
  )
}

export default function ClinicianPatient() {
  const { id } = useParams()
  const navigate = useNavigate()
  // Prevent the abandoned-consult cron sweep (30-min threshold) from
  // releasing a consult while the provider has the chart open.
  useConsultHeartbeat(id, true)
  // Hold a Screen Wake Lock for the entire time the provider is on the
  // patient page (chart review before, call during, notes after). Previously
  // this only fired inside ProviderConsult during the call, so providers on
  // mobile had to scroll to prevent auto-lock while reading or writing notes.
  // wakeState feeds the small indicator at the bottom of the page so the
  // provider can see if the API is active. On iOS Safari <16.4 the request
  // throws; we fall through to 'unsupported' so the hint can suggest adding
  // the site to the Home Screen (PWA mode has more lenient suspend rules).
  const [wakeState, setWakeState] = useState('idle')

  // Mobile breakpoint — matches the 767px cutoff used by StoryboardRail. The
  // rail renders as a 280px flex-sibling on desktop and a full-width sticky
  // top strip on mobile; the flex wrapper below has to flip to column so the
  // rail stacks above the chart body instead of crushing it horizontally on
  // iOS portrait (375px viewport). Reason: 2026-12-26 lost patient.
  const [isMobileLayout, setIsMobileLayout] = useState(() => {
    if (typeof window === 'undefined') return false
    return window.matchMedia('(max-width: 767px)').matches
  })
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const mq = window.matchMedia('(max-width: 767px)')
    const handler = (e) => setIsMobileLayout(e.matches)
    if (mq.addEventListener) mq.addEventListener('change', handler)
    else mq.addListener(handler)
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', handler)
      else mq.removeListener(handler)
    }
  }, [])

  useEffect(() => {
    let wakeLock = null
    let cancelled = false
    async function acquire() {
      if (!('wakeLock' in navigator)) { if (!cancelled) setWakeState('unsupported'); return }
      try {
        wakeLock = await navigator.wakeLock.request('screen')
        if (!cancelled) setWakeState('active')
        wakeLock.addEventListener('release', () => { if (!cancelled) setWakeState('released') })
      } catch { if (!cancelled) setWakeState('failed') }
    }
    acquire()
    const reacquire = () => { if (document.visibilityState === 'visible') acquire() }
    document.addEventListener('visibilitychange', reacquire)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', reacquire)
      wakeLock?.release().catch(() => {})
    }
  }, [])
  const [consult, setConsult]     = useState(null)
  const [loading, setLoading]     = useState(true)
  const [starting, setStarting]   = useState(false)
  const [patient, setPatient]     = useState(null)
  const [history, setHistory]     = useState([])
  const [expandedId, setExpandedId] = useState(null)
  const [noteModal, setNoteModal] = useState(null) // holds a past consultation record
  const [imaging, setImaging]     = useState([])
  const [hl7Reports, setHl7Reports] = useState([])
  const [radReferrals, setRadReferrals] = useState([])
  const [labOrders, setLabOrders] = useState([])
  const [pastRx, setPastRx]       = useState([])
  const [documents, setDocuments] = useState([])
  const [allergens, setAllergens]     = useState([])
  const [medications, setMedications] = useState([])
  const [conditions, setConditions]   = useState([])
  const [labResults, setLabResults]   = useState([])
  // Epic-pattern chart surface (2026-12-13): Storyboard rail sticks on the left,
  // Flowsheet renders between Vitals trend and Biometrics, Snapshot opens as a
  // modal from the chart header.
  // Rail defaults collapsed on mobile portrait so the main chart body gets
  // viewport priority (~60vh rail + ~175px action bar leaves almost no room
  // for chief complaint / vitals / notes otherwise). Provider taps the
  // "☰ Context" strip to expand. Desktop stays expanded by default.
  // Reason: 2026-12-26 iOS scroll complaint — rail eating screen made chart
  // unreadable even with the Dec-26 flexDirection fix.
  const [storyboardCollapsed, setStoryboardCollapsed] = useState(() => {
    if (typeof window === 'undefined') return false
    return window.matchMedia('(max-width: 767px)').matches
  })
  // Auto-collapse on rotate-to-portrait, auto-expand on rotate-to-landscape /
  // viewport resize past the breakpoint. Mirrors the isMobileLayout listener.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const mq = window.matchMedia('(max-width: 767px)')
    const handler = (e) => setStoryboardCollapsed(e.matches)
    if (mq.addEventListener) mq.addEventListener('change', handler)
    else mq.addListener(handler)
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', handler)
      else mq.removeListener(handler)
    }
  }, [])
  const [snapshotOpen, setSnapshotOpen] = useState(false)
  // HNZ NHI refresh snapshot for this consult. Shape: { deceased, deceasedDateTime,
  // mismatch: { fields: [...], hnz: {...} } | null, hnz: {...}, fetched_at, cached }.
  // Null until first fetch resolves. Drives 3 banners + the prescribe-deceased
  // gate. Compliance evidence for NHI-GET-8 (change-notify) + clinician deceased
  // check + mismatch flag per IN-3589.
  const [nhiCheck, setNhiCheck]   = useState(null)
  const [nhiBusy, setNhiBusy]     = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadTitle, setUploadTitle] = useState('')
  const [uploadFile, setUploadFile]   = useState(null)
  const [editField, setEditField] = useState(null) // 'medications' | 'allergies' | 'history'
  // Patient demographics edit modal (2026-10-03). Opens when provider clicks
  // "Edit patient" in the Patient info header; writes back to patients.* AND
  // consultations.patient_* so both the master record and the current chart
  // view update at once. Audit trail is server-side on both PATCH endpoints.
  const [editPatientOpen,  setEditPatientOpen]  = useState(false)
  const [editPatientDraft, setEditPatientDraft] = useState(null)
  const [savingPatientEdit, setSavingPatientEdit] = useState(false)
  const [editValue, setEditValue] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)
  const [callError, setCallError] = useState(null)
  // Instant visual feedback for the ~1-2s /api/initiate-call round-trip
  // (Supabase fetch + status PATCH + LiveKit token). Without it, provider
  // stares at the button after clicking with nothing happening on-screen
  // until the widget finally mounts. Cleared when activeCall goes truthy
  // (widget takes over) or the call fails.
  const [callStarting, setCallStarting] = useState(false)
  // When set, mounts <ProviderConsult popupMode /> which shows the floating
  // call widget on top of the chart. Setting to null unmounts it and ends
  // the call session (task #216).
  const [activeCall, setActiveCall] = useState(null)
  // Presence gate: provider clicked Video but patient isn't in the waiting
  // room (never joined, or last_seen_at > 60s). Modal offers SMS link / phone
  // fallback / cancel. See src/lib/patientPresence.js + PatientPresenceGateModal.
  const [showPresenceGate, setShowPresenceGate] = useState(false)
  // Toast shown after presence gate auto-closes (patient joined the room while
  // the modal was open) or an SMS was sent. 3-second auto-dismiss.
  const [presenceToast, setPresenceToast] = useState(null)
  // When set, opens the ProviderNotes modal on top of the chart. Fired by
  // Complete Encounter (from the static bar OR from the post-call overlay
  // inside the call popup). Setting to null unmounts and returns focus.
  const [activeNotes, setActiveNotes] = useState(null)
  // ERMS pending breadcrumb — set by XrayModal when the provider clicks
  // "Open in ERMS", cleared by Complete Encounter. Survives XrayModal close
  // via sessionStorage so the chart surface knows to show the banner.
  const [ermsPending, setErmsPending] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem('tere-erms-pending') || 'null') } catch { return null }
  })
  useEffect(() => {
    const onChange = () => {
      try { setErmsPending(JSON.parse(sessionStorage.getItem('tere-erms-pending') || 'null')) }
      catch { setErmsPending(null) }
    }
    window.addEventListener('tere-erms-pending-changed', onChange)
    window.addEventListener('storage', onChange)
    return () => {
      window.removeEventListener('tere-erms-pending-changed', onChange)
      window.removeEventListener('storage', onChange)
    }
  }, [])
  // When the provider tabs back from the ERMS popup, scroll the Complete
  // Encounter action bar into view so they can't miss it.
  useEffect(() => {
    if (!ermsPending || ermsPending.consultId !== id) return
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      const bar = document.querySelector('[data-tere-encounter-actions]')
      if (bar && typeof bar.scrollIntoView === 'function') {
        bar.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [ermsPending, id])
  function clearErmsPending() {
    try { sessionStorage.removeItem('tere-erms-pending') } catch {}
    setErmsPending(null)
  }
  // Admin-only: send this patient back into the provider queue with a reason.
  // Fires SendBackToQueueModal, which handles reopen vs waiver + notification.
  const [sendBackOpen, setSendBackOpen] = useState(false)
  const [accessHistoryOpen, setAccessHistoryOpen] = useState(false)
  // ACC conversion (task #338 build was only wired on the deprecated
  // /provider/consult route). Adding the entry point here so providers
  // on the current chart surface can flag an injury as ACC at the
  // moment they identify it — before the 24hr claim window drifts.
  const [showAccConvert, setShowAccConvert] = useState(false)
  const [showAccDecline, setShowAccDecline] = useState(false)
  // Re-issue flow: provider clicks "Re-issue" on a past prescription row →
  // opens PrescribeModal pre-filled with the past script's values. Provider
  // reviews / edits / sends as a fresh script.
  const [reissuePrefill, setReissuePrefill] = useState(null)
  // Resend bookkeeping — tracks which Rx is mid-resend so we can disable its
  // button + flash the result once /api/resend-prescription returns.
  const [resendingRxId, setResendingRxId] = useState(null)
  const [resendFlash,   setResendFlash]   = useState(null)
  // Provider tasks (task #651/#653): admin-only "+ Create task" modal, and the
  // task-context banner when the chart was opened from an inbox task
  // (/provider/patient/:consultId?task=xxx).
  const [createTaskOpen, setCreateTaskOpen] = useState(false)
  const [activeTask, setActiveTask] = useState(null)      // the task we're actioning, if any
  const [activeTaskErr, setActiveTaskErr] = useState(null)
  const [completingTask, setCompletingTask] = useState(false)
  const [completionNotes, setCompletionNotes] = useState('')
  const [showCompletionBox, setShowCompletionBox] = useState(false)
  const [searchParams] = useSearchParams()
  const taskIdFromUrl = searchParams.get('task')
  // Repeat Rx fast path (Phase 2 GP build): queue card for consultation_type
  // 'repeat_rx' deep-links here with ?action=repeat_rx. We auto-open the
  // PrescribeModal with the patient's requested_medications prefilled and
  // render a context banner at the top of the chart so the provider knows
  // this is a refill-review flow, not a standard consult.
  const actionFromUrl = searchParams.get('action')
  const isRepeatRxFlow = actionFromUrl === 'repeat_rx'
  const [repeatRxModalOpen, setRepeatRxModalOpen] = useState(false)
  // Break-glass gate (task #414). When getConsultation throws with
  // requires_break_glass=true, we store the enriched context here and mount
  // ConsultBreakGlassPrompt. On grant we re-invoke the loader.
  const [breakGlass, setBreakGlass] = useState(null)
  const [loadAttempt, setLoadAttempt] = useState(0)

  const displayName = sessionStorage.getItem('providerDisplayName') || 'Provider'
  const providerId  = sessionStorage.getItem('providerId')
  const isAdmin     = sessionStorage.getItem('providerIsAdmin') === 'true'
  const lockedRef   = useRef(false)

  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) navigate('/clinician')
  }, [navigate])

  // Track notes_finalised in a ref so the unmount cleanup (which captures
  // consult at mount time) can read the live value when it fires. Without
  // this, a cleanup firing after notes-sign reads stale consult.notes_finalised
  // = false and the guard below fails.
  const notesFinalisedRef = useRef(false)
  useEffect(() => {
    notesFinalisedRef.current = !!consult?.notes_finalised
  }, [consult?.notes_finalised])

  // Pre-load supabase client so we can use it synchronously in cleanup
  async function unlock() {
    if (!lockedRef.current) return
    // 2026-12-26 Frances Bowie incident: the unlock PATCH was overwriting
    // status='complete' back to 'waiting' ~26s after a clean notes-sign,
    // leaving finalised + charged consults stuck in the queue. Skip when
    // the notes have already been finalised — the consult is no longer
    // ours to unlock, and the status column is the completion flag queue
    // filters on. provider_display_name/_id reset still fires because
    // there's nothing to protect there.
    if (notesFinalisedRef.current) {
      lockedRef.current = false
      return
    }
    lockedRef.current = false
    try {
      await updateConsultation(id, {
        status: 'waiting', provider_display_name: null, provider_id: null,
      })
    } catch {}
  }

  // Unlock on unmount (catches browser back button and tab close)
  useEffect(() => {
    return () => {
      if (!lockedRef.current) return
      // Same guard as unlock() — don't clobber a just-finalised consult.
      if (notesFinalisedRef.current) {
        lockedRef.current = false
        return
      }
      lockedRef.current = false
      console.log('[complete-debug] UNLOCK CLEANUP firing — resetting consult to waiting', { id, stack: new Error().stack })
      updateConsultation(id, {
        status: 'waiting', provider_display_name: null, provider_id: null,
      }).catch(() => {})
    }
  }, [id, providerId])

  // [complete-debug] Catch any URL change while on ClinicianPatient and
  // log it with a stack trace so we can see WHO called navigate() when
  // Patrick reports being thrown to /provider after Complete Encounter.
  const _location = useLocation()
  const _prevPath = useRef(_location.pathname)
  useEffect(() => {
    if (_prevPath.current !== _location.pathname) {
      console.log('[complete-debug] URL CHANGED', {
        from: _prevPath.current,
        to: _location.pathname,
        stack: new Error().stack,
      })
      _prevPath.current = _location.pathname
    }
  }, [_location.pathname])

  useEffect(() => {
    async function load() {
      try {
        let data
        try {
          data = await getConsultation(id)
        } catch (e) {
          if (e && e.requires_break_glass) {
            setBreakGlass({
              consultationId:  e.consultation_id || id,
              patientName:     e.patient_name || null,
              consultStatus:   e.consultation_status || null,
              consultCreated:  e.consultation_created || null,
            })
            setLoading(false)
            return
          }
          throw e
        }
        setBreakGlass(null)
        setConsult(data)
        // Audit: this provider just opened this chart. Providers get direct
        // clinical-care access (no PhiRevealGate reason prompt), but we still
        // want a record of who viewed which chart when. Fire-and-forget.
        try {
          apiFetch('/api/audit-log', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action:          'consult_opened',
              consultation_id: id,
              patient_ref:     data?.patient_nhi || null,
              resource_type:   'consultation',
              resource_id:     id,
              metadata:        { source: 'ClinicianPatient' },
            }),
          }).catch(() => {})
        } catch {}
        // Lock the consultation so other providers see it as being reviewed.
        // Fire-and-forget — do NOT await. The soft lock is a nice-to-have for
        // queue de-dup; blocking the chart render on a round-trip to Supabase
        // added ~500ms of dead time to every chart open. Optimistically flip
        // the local status so the UI reads 'reviewing' immediately.
        if (data && ['vitals_complete', 'ready'].includes(data.status)) {
          setConsult(c => ({ ...c, status: 'reviewing' }))
          updateConsultation(id, {
            status: 'reviewing', provider_display_name: displayName, provider_id: providerId,
          }).then(() => { lockedRef.current = true }).catch(() => {})
        } else if (data && ['in_progress', 'reviewing'].includes(data.status) && data.provider_id === providerId) {
          // Chart opened on a consult already attributed to us (resumed from
          // a prior session, or re-entering after an abnormal close). Register
          // the lock so the back-button unlock() + unmount cleanup can revert
          // status to 'waiting' on exit. Without this, consults stuck at
          // 'in_progress' with provider_id = us have no path back to the
          // queue short of a DB update. Caught 2026-12-03 when a popupMode
          // Failed Call left Nadjela Salimi's consult locked to Patrick and
          // the back arrow was a no-op.
          lockedRef.current = true
        }
        if (data?.patient_id) {
          const [pt, pastConsults, imagingRes, rx, docs, allg, meds, conds, hl7Res] = await Promise.all([
            getPatient(data.patient_id).catch(() => null),
            getPatientConsultations(data.patient_id),
            apiFetch(`/api/radiology-reports?patient_id=${encodeURIComponent(data.patient_id)}`)
              .then(r => r.json()).catch(() => ({ reports: [] })),
            getPatientPrescriptions(data.patient_id).catch(() => []),
            getPatientDocuments(data.patient_id).catch(() => []),
            patientAllergensApi.list(data.patient_id).catch(() => []),
            patientMedicationsApi.list(data.patient_id).catch(() => []),
            patientConditionsApi.list(data.patient_id).catch(() => []),
            apiFetch(`/api/provider-inbox?patient_id=${encodeURIComponent(data.patient_id)}`)
              .then(r => r.json()).catch(() => ({ messages: [] })),
          ])
          setPatient(pt || null)
          setHistory(pastConsults.filter(c => c.id !== id))
          setImaging(Array.isArray(imagingRes?.reports) ? imagingRes.reports : [])
          setPastRx(Array.isArray(rx) ? rx : [])
          setDocuments(Array.isArray(docs) ? docs : [])
          setAllergens(Array.isArray(allg) ? allg : [])
          setMedications(Array.isArray(meds) ? meds : [])
          setConditions(Array.isArray(conds) ? conds : [])
          setHl7Reports(Array.isArray(hl7Res?.messages) ? hl7Res.messages : [])
          // Lab orders ordered via /api/generate-lab-pdf. Keyed on patient_id
          // (not NHI) because the table carries the FK.
          if (data.patient_id) {
            apiFetch(`/api/lab-orders?patient_id=${encodeURIComponent(data.patient_id)}&filter=active`)
              .then(r => r.json())
              .then(d => setLabOrders(Array.isArray(d?.orders) ? d.orders : []))
              .catch(() => setLabOrders([]))
            // Lab results flowsheet source (2026-12-13). Server flattens
            // inbound HL7 ORU parsed_summary.obx observations into discrete
            // rows; Flowsheet maps test_name via its synonym matcher.
            apiFetch(`/api/lab-results?patient_id=${encodeURIComponent(data.patient_id)}`)
              .then(r => r.json())
              .then(d => setLabResults(Array.isArray(d?.results) ? d.results : []))
              .catch(() => setLabResults([]))
          } else {
            setLabOrders([])
            setLabResults([])
          }
          // Radiology referrals ordered by any Tere provider for this patient.
          // Filtered by NHI on the server since radiology_referrals doesn't
          // have a patient_id FK yet (it uses NHI + name + DOB for matching).
          const nhi = pt?.nhi || data?.patient_nhi
          // IN-3589 Round 3 (Noel Babu 2026-12-20): always fire nhi-refresh
          // when a patient_id exists — not just when an NHI is already on
          // file. The reworked /api/nhi-refresh handles three cases:
          //   (a) NHI present → existing GET Patient/{nhi} snapshot flow
          //   (b) No NHI + demographics present → provider-initiated $match,
          //       writes candidate to patients.nhi_candidate for the
          //       Verify NHI card to render
          //   (c) Neither → returns insufficient_demographics_for_match
          if (nhi || pt?.id || data?.patient_id) {
            setNhiBusy(true)
            apiFetch(`/api/nhi-refresh?consultationId=${encodeURIComponent(id)}`, { method: 'POST' })
              .then(r => r.ok ? r.json() : null)
              .then(j => { if (j && j.ok) setNhiCheck(j) })
              .catch(() => {})
              .finally(() => setNhiBusy(false))
          }
          if (nhi) {
            apiFetch(`/api/radiology-referrals?patient_nhi=${encodeURIComponent(nhi)}&columns=id,created_at,investigation,urgency,clinical_indication,referral_status,approval_status,provider_name,result_received_at`)
              .then(r => r.json())
              .then(d => setRadReferrals(Array.isArray(d?.referrals) ? d.referrals : []))
              .catch(() => setRadReferrals([]))
          } else {
            setRadReferrals([])
          }
        }
        // NHI refresh runs on the consult's patient_nhi regardless of whether
        // we have a linked patients row. Keeps the deceased/mismatch/stale
        // banners firing for admin-created test consults + any consult where
        // the patient hasn't been onboarded to a patients row yet.
        if (data?.patient_nhi && !data?.patient_id) {
          setNhiBusy(true)
          apiFetch(`/api/nhi-refresh?consultationId=${encodeURIComponent(id)}`, { method: 'POST' })
            .then(r => r.ok ? r.json() : null)
            .then(j => { if (j && j.ok) setNhiCheck(j) })
            .catch(() => {})
            .finally(() => setNhiBusy(false))
        }
      } catch {} finally { setLoading(false) }
    }
    if (id) { setLoading(true); load() }
  }, [id, loadAttempt])

  // Repeat Rx auto-open: once the consult has loaded, if the URL carries
  // ?action=repeat_rx (fired from ProviderApp's queue card), open the
  // PrescribeModal with consult.requested_medications prefilled. One-shot —
  // if the provider closes the modal we don't re-open it.
  const repeatRxArmedRef = useRef(false)
  useEffect(() => {
    if (!isRepeatRxFlow || !consult) return
    if (repeatRxArmedRef.current) return
    if (consult.consultation_type !== 'repeat_rx') return
    repeatRxArmedRef.current = true
    setRepeatRxModalOpen(true)
  }, [isRepeatRxFlow, consult])

  // Provider task context: if URL has ?task=xxx, fetch the task + auto-claim if
  // still pending. Shows the task banner at the top of the chart until the
  // provider marks it complete.
  useEffect(() => {
    if (!taskIdFromUrl) { setActiveTask(null); return }
    let cancelled = false
    async function loadTask() {
      try {
        let task = await providerTasksApi.get(taskIdFromUrl)
        if (cancelled) return
        if (!task) { setActiveTaskErr('Task not found or already closed'); return }
        if (task.status === 'pending') {
          try { task = await providerTasksApi.claim(task.id) } catch (e) { /* non-fatal */ }
        }
        setActiveTask(task)
        setActiveTaskErr(null)
      } catch (e) {
        if (!cancelled) setActiveTaskErr(e.message || 'Failed to load task')
      }
    }
    loadTask()
    return () => { cancelled = true }
  }, [taskIdFromUrl])

  async function markTaskComplete() {
    if (!activeTask || completingTask) return
    setCompletingTask(true)
    try {
      await providerTasksApi.complete(activeTask.id, completionNotes.trim() || null)
      // Clear context and navigate back to inbox / provider home
      setActiveTask(null)
      setShowCompletionBox(false)
      setCompletionNotes('')
      navigate('/provider')
    } catch (e) {
      alert(e.message || 'Failed to mark task complete')
      setCompletingTask(false)
    }
  }

  async function startCall() {
    if (!consult) return
    setStarting(true)
    try {
      await apiFetch('/api/initiate-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId: id, providerId, providerName: displayName }),
      })
    } catch {}
    navigate(`/provider/consult/${id}`)
  }

  if (loading) return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100dvh', background: '#F7F5F0' }}>
      <div className="spinner" />
    </div>
  )

  if (breakGlass) return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100dvh', flexDirection: 'column', gap: '1rem', fontFamily: FF, padding: '2rem', textAlign: 'center', background: '#F7F5F0' }}>
        <div style={{ fontSize: '1.25rem', fontWeight: 700, color: NAVY }}>🚨 Off-queue chart</div>
        <div style={{ maxWidth: 420, fontSize: '.875rem', color: '#374151', lineHeight: 1.5 }}>
          This chart isn't in your active queue. Provide a break-glass justification to open it, or return to the queue.
        </div>
        <button onClick={() => navigate('/provider')} style={{ background: 'white', color: NAVY, border: '1px solid #E2E8F0', borderRadius: 99, padding: '.75rem 1.5rem', fontWeight: 700, cursor: 'pointer', fontFamily: FF }}>
          ← Back to Queue
        </button>
      </div>
      <ConsultBreakGlassPrompt
        open
        consultationId={breakGlass.consultationId}
        patientName={breakGlass.patientName}
        consultStatus={breakGlass.consultStatus}
        consultCreated={breakGlass.consultCreated}
        onCancel={() => navigate('/provider')}
        onGranted={() => setLoadAttempt(n => n + 1)}
      />
    </>
  )

  if (!consult) return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100dvh', flexDirection: 'column', gap: '1rem', fontFamily: FF, padding: '2rem', textAlign: 'center' }}>
      <div style={{ fontSize: '1.25rem', fontWeight: 700, color: NAVY }}>Patient not found</div>
      <button onClick={() => navigate('/provider')} style={{ background: TEAL, color: 'white', border: 'none', borderRadius: 99, padding: '.75rem 1.5rem', fontWeight: 700, cursor: 'pointer', fontFamily: FF }}>
        ← Back to Queue
      </button>
    </div>
  )

  const v = consult.vitals
  const typeIcon = consult.consultation_type === 'phone' ? '📞' : consult.consultation_type === 'message' ? '💬' : '📹'
  // Callable includes 'waiting' (patient in room, hasn't run vitals) and
  // 'vitals_requested' (vitals prompt fired, still capturing). Previously the
  // Start-call button was hidden until vitals came back, but for phone-only
  // Playwright / low-camera-quality patients the vitals step can be skipped,
  // and providers still need to be able to open the call.
  const isCallable = ['waiting', 'vitals_requested', 'vitals_complete', 'ready', 'reviewing'].includes(consult.status)
  const isMessage = consult.consultation_type === 'message'

  return (
    <div style={{ minHeight: '100dvh', background: '#F7F5F0', fontFamily: FF }}>
      {/* ERMS referral in progress breadcrumb. Appears when the provider has
          clicked "Open in ERMS" in the XrayModal and the popup is still
          doing its thing. Serves as a reminder that this consult is open
          and billing isn't captured until Complete Encounter is clicked. */}
      {ermsPending && ermsPending.consultId === id && (
        <div style={{
          position: 'sticky', top: 0, zIndex: 55,
          background: '#FEF3C7', borderBottom: '1px solid #F59E0B',
          padding: '10px 16px',
          display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
          fontSize: '.8125rem', color: '#78350F', fontFamily: FF,
        }}>
          <span style={{ fontSize: '1rem' }}>🏥</span>
          <strong>ERMS referral in progress for {ermsPending.patientName}.</strong>
          <span>Come back and click <strong>✓ Complete Encounter</strong> below to close the consult.</span>
          <button type="button" onClick={clearErmsPending}
            style={{ marginLeft: 'auto', background: 'none', border: 'none', color: '#78350F', textDecoration: 'underline', fontSize: '.75rem', cursor: 'pointer', fontFamily: FF }}>
            Dismiss
          </button>
        </div>
      )}
      {/* Screen Wake Lock indicator. 'active' = silent (no chrome, just the
          dot in the corner). 'unsupported' or 'failed' = amber hint so the
          provider knows to add the app to Home Screen for persistent wake. */}
      {wakeState !== 'idle' && (
        <div style={{
          position: 'fixed', bottom: 12, right: 12, zIndex: 60,
          display: 'flex', alignItems: 'center', gap: 6,
          padding: '4px 10px', borderRadius: 999,
          background: wakeState === 'active' ? 'rgba(16,185,129,.1)' : 'rgba(245,158,11,.12)',
          border: `1px solid ${wakeState === 'active' ? 'rgba(16,185,129,.3)' : 'rgba(245,158,11,.35)'}`,
          fontSize: '.6875rem', color: wakeState === 'active' ? '#065F46' : '#92400E', fontWeight: 600,
        }}>
          <span style={{ width: 7, height: 7, borderRadius: '50%', background: wakeState === 'active' ? '#10B981' : '#F59E0B' }} />
          {wakeState === 'active' ? 'Screen staying on' : wakeState === 'unsupported' ? 'Screen may lock — iOS: add to Home Screen' : 'Screen may lock — tap to retry'}
        </div>
      )}
      {/* Active call popup — mounted only when Call has been initiated.
          ProviderConsult(popupMode) renders as an invisible container that
          hosts LiveKit + FloatingCallWidget; the widget itself is
          position:fixed so it floats over the chart with the chart
          remaining fully interactive. onEnd fires on hangup, disconnect,
          Return to queue, or Complete Encounter — always unmounts the
          popup and keeps the provider on this patient page. */}
      {/* Practice mode uses a lightweight simulated call widget instead of
          ProviderConsult — ProviderConsult tries to join a LiveKit room that
          doesn't exist for sandbox consults and hangs invisibly. The
          simulator gives the trainee the same visible "call in progress"
          state + End Call → notes flow, without touching LiveKit. */}
      {activeCall?.channel === 'practice' && (
        <PracticeCallWidget
          patientName={`${consult?.patient_first_name || ''} ${consult?.patient_last_name || ''}`.trim() || 'Practice patient'}
          startedAt={activeCall.startedAt}
          onEnd={() => {
            setActiveCall(null)
            // Mirror real-call Complete flow: open notes modal with empty
            // transcript so trainee can practise note-taking.
            setActiveNotes({ actions: [], transcript: '', callNotes: '' })
          }}
        />
      )}
      {activeCall && activeCall.channel !== 'practice' && (
        <Suspense fallback={null}>
          <ProviderConsult
            popupMode
            consultationId={id}
            nhiVerificationPending={Boolean(
              nhiCheck?.verification &&
              !nhiCheck.verification.nhi_verified_at &&
              (consult?.patient_nhi || nhiCheck?.hnz || nhiCheck.verification.nhi_candidate)
            )}
            onJumpToVerify={() => {
              const el = document.querySelector('[data-tere-nhi-verify-card]')
              if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
            }}
            onEnd={(result) => {
              setActiveCall(null)
              // Complete Encounter clicked in post-call overlay → open the
              // notes modal on this page (task #218) with the transcript +
              // actions the call surface accumulated. Everything stays on
              // the patient page — no navigation.
              if (result?.complete) {
                clearErmsPending()
                setActiveNotes({ actions: result.actions || [], transcript: result.transcript || '', callNotes: result.callNotes || '' })
              }
            }}
            onCapture={async (blob) => {
              // Video screenshot from the widget's 📸 button. Prompt for title,
              // ensure a patient row exists (lazy-create like the PMH cards),
              // upload as source='video_capture', prepend to the docs list.
              const title = window.prompt('Capture title (e.g. "Rash on left forearm"):', `Video capture ${new Date().toLocaleString('en-NZ')}`)
              if (!title) return
              try {
                let pid = patient?.id
                if (!pid) {
                  const pat = await createPatient({
                    firstName: consult.patient_first_name, lastName: consult.patient_last_name,
                    dob: consult.patient_dob, phone: consult.patient_phone,
                    email: consult.patient_email, nhi: consult.patient_nhi,
                  })
                  pid = pat?.id
                  if (pid) { await updateConsultation(id, { patient_id: pid }); setPatient(pat); setConsult(c => c ? { ...c, patient_id: pid } : c) }
                }
                if (!pid) throw new Error('Could not create/link patient record')
                const file = new File([blob], `capture-${Date.now()}.jpg`, { type: 'image/jpeg' })
                const doc = await uploadPatientDocument({ patientId: pid, title, file, source: 'video_capture' })
                setDocuments(docs => [doc, ...docs])
              } catch (e) {
                alert(`Capture upload failed: ${e.message}`)
              }
            }}
          />
        </Suspense>
      )}
      {activeNotes && (
        <Suspense fallback={null}>
          <ProviderNotes
            popupMode
            consultationId={id}
            onEnd={() => setActiveNotes(null)}
          />
        </Suspense>
      )}
      {/* Header */}
      <div style={{ background: NAVY, paddingTop: 'calc(.875rem + env(safe-area-inset-top))', paddingBottom: '.875rem', paddingLeft: '1.25rem', paddingRight: '1.25rem', display: 'flex', alignItems: 'center', gap: '1rem' }}>
        <button onClick={async () => {
          if (activeCall && !window.confirm('You have a call in progress. Leaving this page will end the call. Continue?')) return
          await unlock(); navigate('/provider')
        }} style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,.7)', cursor: 'pointer', fontSize: '1.375rem', padding: 0, minWidth: 44, minHeight: 44, display: 'flex', alignItems: 'center' }}>←</button>
        <div style={{ flex: 1 }}>
          <div style={{ fontFamily: 'Cormorant Garamond,Georgia,serif', fontStyle: 'italic', color: '#D4EEF0', fontSize: '1.1rem' }}>Tere</div>
          <div style={{ color: 'rgba(255,255,255,.55)', fontSize: '.75rem' }}>Patient details</div>
        </div>
        {isAdmin && patient?.id && (
          <>
            <button onClick={() => setCreateTaskOpen(true)}
              style={{ background: 'rgba(255,255,255,.12)', color: 'white', border: '1px solid rgba(255,255,255,.25)', padding: '6px 12px', borderRadius: 8, cursor: 'pointer', fontFamily: FF, fontWeight: 700, fontSize: '.75rem', whiteSpace: 'nowrap', marginRight: 6 }}
              title="Create a task for a provider to action (e.g. represcribe request)">
              ➕ Task
            </button>
            <button onClick={() => setSendBackOpen(true)}
              title="Admin: re-queue patient and choose billing treatment (reopen vs new consult + fee waiver). NOT a 'go back' button."
              style={{ background: 'rgba(255,255,255,.12)', color: 'white', border: '1px solid rgba(255,255,255,.25)', padding: '6px 12px', borderRadius: 8, cursor: 'pointer', fontFamily: FF, fontWeight: 700, fontSize: '.75rem', whiteSpace: 'nowrap' }}>
              🔁 Re-queue (billing)
            </button>
          </>
        )}
      </div>

      {sendBackOpen && patient && (
        <SendBackToQueueModal
          patient={patient}
          onClose={() => setSendBackOpen(false)}
          onDone={() => { /* toast + refresh could go here later */ }}
        />
      )}

      {createTaskOpen && patient && (
        <CreateProviderTaskModal
          patient={patient}
          onClose={() => setCreateTaskOpen(false)}
          onDone={() => { /* toast could go here */ }}
        />
      )}

      {/* Task-context banner. Rendered when the chart was opened via a task
          link (/provider/patient/:id?task=xxx). Shows the admin's note and
          a Mark Complete action. Represcribing from this chart will stamp
          represcribe_task_id on the new prescription row (handled server-side
          via /api/generate-prescription-pdf; client passes the taskId through). */}
      {activeTask && (
        <div style={{ background: activeTask.priority === 'urgent' ? '#FEF3C7' : '#E8F3F4',
                      borderBottom: `3px solid ${activeTask.priority === 'urgent' ? '#D97706' : '#0B6E76'}`,
                      padding: '12px 16px', fontFamily: FF }}>
          <div style={{ maxWidth: 640, margin: '0 auto' }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <div style={{ fontSize: '.6875rem', fontWeight: 700, color: activeTask.priority === 'urgent' ? '#D97706' : '#0B6E76', letterSpacing: 1, textTransform: 'uppercase', marginBottom: 4 }}>
                  📋 {activeTask.priority === 'urgent' ? '🚨 Urgent · ' : ''}{(activeTask.task_type || '').replace(/_/g, ' ')} · from admin
                </div>
                <div style={{ fontWeight: 700, color: '#0D2B45', fontSize: '.9375rem', marginBottom: 2 }}>
                  {activeTask.title}
                </div>
                {activeTask.body && (
                  <div style={{ fontSize: '.8125rem', color: '#374151', lineHeight: 1.45 }}>
                    {activeTask.body}
                  </div>
                )}
              </div>
              {!showCompletionBox && (
                <button onClick={() => setShowCompletionBox(true)}
                  style={{ background: '#0B6E76', color: 'white', border: 'none', padding: '8px 14px', borderRadius: 8, cursor: 'pointer', fontFamily: FF, fontWeight: 700, fontSize: '.8125rem', whiteSpace: 'nowrap' }}>
                  ✓ Mark complete
                </button>
              )}
            </div>
            {showCompletionBox && (
              <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid rgba(11,110,118,.25)' }}>
                <label style={{ display: 'block', fontSize: '.6875rem', fontWeight: 700, color: '#0B6E76', letterSpacing: 1, textTransform: 'uppercase', marginBottom: 4 }}>Completion notes (optional)</label>
                <textarea value={completionNotes} onChange={e => setCompletionNotes(e.target.value)} rows={2} placeholder="e.g. Represcribed metformin 500mg, 90-day supply"
                  style={{ width: '100%', padding: '.5rem .625rem', border: '1px solid #D1D5DB', borderRadius: 8, fontSize: '.8125rem', fontFamily: FF, resize: 'vertical', marginBottom: 8 }} />
                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={() => { setShowCompletionBox(false); setCompletionNotes('') }} disabled={completingTask}
                    style={{ padding: '7px 14px', borderRadius: 8, border: '1px solid #D1D5DB', background: 'white', fontWeight: 700, color: '#6B7280', cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
                    Cancel
                  </button>
                  <button onClick={markTaskComplete} disabled={completingTask}
                    style={{ padding: '7px 16px', borderRadius: 8, border: 'none', background: '#0B6E76', fontWeight: 700, color: 'white', cursor: completingTask ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
                    {completingTask ? 'Completing…' : '✓ Confirm complete'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {activeTaskErr && !activeTask && (
        <div style={{ background: '#FEE2E2', color: '#991B1B', padding: '8px 16px', fontSize: '.8125rem', fontFamily: FF, textAlign: 'center' }}>
          {activeTaskErr}
        </div>
      )}

      <PatientAccessHistoryModal
        open={accessHistoryOpen}
        onClose={() => setAccessHistoryOpen(false)}
        patientNhi={consult?.patient_nhi}
        patientName={[consult?.patient_first_name, consult?.patient_last_name].filter(Boolean).join(' ')}
      />

      {/* Patient demographics edit modal (2026-10-03). Provider-only; both
          the master patients.* record AND the current consultations.patient_*
          snapshot are updated so the chart reflects immediately. If no
          patient row exists yet (first-visit anonymous) we create one so
          the edit becomes the canonical record for future consults. */}
      {editPatientOpen && editPatientDraft && (
        <div onClick={() => !savingPatientEdit && setEditPatientOpen(false)}
          style={{ position:'fixed', inset:0, background:'rgba(15,23,42,.5)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:1000, padding:'1rem' }}>
          <div onClick={e => e.stopPropagation()}
            style={{ background:'white', borderRadius:16, maxWidth:520, width:'100%', maxHeight:'90vh', overflow:'auto', padding:'1.5rem', fontFamily:FF }}>
            <div style={{ fontWeight:700, color:NAVY, fontSize:'1.05rem', marginBottom:'.25rem' }}>Edit patient details</div>
            <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:'1rem' }}>Updates the master record + this encounter. Audit-logged.</div>
            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.75rem' }}>
              {[
                { k:'first_name', label:'First name', type:'text',  w:1 },
                { k:'last_name',  label:'Last name',  type:'text',  w:1 },
                { k:'dob',        label:'Date of birth', type:'date', w:1 },
                { k:'nhi',        label:'NHI',         type:'text',  w:1, upper:true, maxLength:7 },
                { k:'phone',      label:'Phone',       type:'tel',   w:1 },
                { k:'email',      label:'Email',       type:'email', w:1 },
                { k:'address',    label:'Address',     type:'text',  w:2 },
              ].map(f => (
                <div key={f.k} style={{ gridColumn: f.w === 2 ? '1 / -1' : 'auto' }}>
                  <label style={{ display:'block', fontSize:'.7rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:4 }}>{f.label}</label>
                  <input
                    type={f.type}
                    value={editPatientDraft[f.k] || ''}
                    maxLength={f.maxLength}
                    onChange={e => setEditPatientDraft(d => ({ ...d, [f.k]: f.upper ? e.target.value.toUpperCase() : e.target.value }))}
                    style={{ width:'100%', padding:'.5rem .65rem', border:'1.5px solid #E2E8F0', borderRadius:6, fontSize:'.9rem', fontFamily:FF, boxSizing:'border-box' }}
                  />
                </div>
              ))}
            </div>
            <div style={{ display:'flex', gap:'.6rem', marginTop:'1.25rem', justifyContent:'flex-end' }}>
              <button onClick={() => !savingPatientEdit && setEditPatientOpen(false)} disabled={savingPatientEdit}
                style={{ background:'white', border:'1.5px solid #E2E8F0', color:NAVY, padding:'.5rem 1rem', borderRadius:6, fontFamily:FF, fontSize:'.85rem', fontWeight:700, cursor: savingPatientEdit ? 'not-allowed' : 'pointer' }}>
                Cancel
              </button>
              <button onClick={async () => {
                setSavingPatientEdit(true)
                try {
                  const d = editPatientDraft
                  // 1) Patients master record. Create-if-missing mirrors the
                  //    saveNote pattern at ~L1385 so first-visit anon rows
                  //    get a persistent patients row on first edit.
                  let pat = patient
                  if (!pat) {
                    pat = await createPatient({
                      firstName: d.first_name, lastName: d.last_name,
                      dob: d.dob || null, nhi: d.nhi || null,
                      phone: d.phone || null, email: d.email || null,
                    })
                    if (pat?.id) {
                      await updateConsultation(id, { patient_id: pat.id })
                      setConsult(c => c ? { ...c, patient_id: pat.id } : c)
                    }
                  }
                  if (pat?.id) {
                    await updatePatient(pat.id, {
                      first_name: d.first_name || null,
                      last_name:  d.last_name  || null,
                      dob:        d.dob        || null,
                      nhi:        d.nhi        || null,
                      phone:      d.phone      || null,
                      email:      d.email      || null,
                      address:    d.address    || null,
                    })
                    setPatient(p => ({ ...(p || pat), ...d }))
                  }
                  // 2) Mirror onto current consultations snapshot so the
                  //    chart reflects the edit without a full refetch.
                  await updateConsultation(id, {
                    patient_first_name: d.first_name || null,
                    patient_last_name:  d.last_name  || null,
                    patient_dob:        d.dob        || null,
                    patient_nhi:        d.nhi        || null,
                    patient_phone:      d.phone      || null,
                    patient_email:      d.email      || null,
                    patient_address:    d.address    || null,
                  })
                  setConsult(c => c ? {
                    ...c,
                    patient_first_name: d.first_name, patient_last_name: d.last_name,
                    patient_dob: d.dob, patient_nhi: d.nhi,
                    patient_phone: d.phone, patient_email: d.email, patient_address: d.address,
                  } : c)
                  setEditPatientOpen(false)
                } catch (e) {
                  alert(`Save failed: ${e?.message || e}`)
                } finally {
                  setSavingPatientEdit(false)
                }
              }} disabled={savingPatientEdit}
                style={{ background:TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:6, fontFamily:FF, fontSize:'.85rem', fontWeight:700, cursor: savingPatientEdit ? 'wait' : 'pointer' }}>
                {savingPatientEdit ? 'Saving…' : 'Save changes'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* HDC Right 8 support-person question — moved from chart-open mount
          to the Complete Encounter wrap-up (activeNotes gate) because the
          provider can only answer this after seeing/hearing the patient's
          consult. Asking at chart open is guesswork. */}
      {consult && activeNotes && <SupportPersonPrompt consult={consult} onDone={async () => {
        try { const fresh = await getConsultation(id); if (fresh) setConsult(fresh) } catch {}
      }} />}

      {/* Re-issue: past-prescription "Re-issue" click opens PrescribeModal
          pre-filled with the previous script's medication/dose/pharmacy.
          Provider reviews and can adjust anything before sending. */}
      <PrescribeModal
        open={!!reissuePrefill && !nhiCheck?.deceased}
        onClose={() => setReissuePrefill(null)}
        consult={consult}
        prefill={reissuePrefill}
        represcribeTaskId={activeTask?.id || null}
        onDone={async () => {
          setReissuePrefill(null)
          try {
            const [freshRx, freshConsult] = await Promise.all([
              getPatientPrescriptions(consult?.patient_id).catch(() => []),
              getConsultation(id),
            ])
            setPastRx(freshRx || [])
            if (freshConsult) setConsult(freshConsult)
          } catch {}
        }}
      />

      {/* Repeat Rx fast path — auto-opened when the chart is reached via
          ?action=repeat_rx. Prefills form from consult.requested_medications
          (JSONB array). onDone fires per script sent; once the provider
          closes the modal we leave them on the chart to Finalise (SOAP is
          pre-stubbed over in NotesCompletion). */}
      <PrescribeModal
        open={repeatRxModalOpen && !nhiCheck?.deceased}
        onClose={() => setRepeatRxModalOpen(false)}
        consult={consult}
        prefillFromRequestedMedications={consult?.requested_medications || null}
        onDone={async () => {
          try {
            const [freshRx, freshConsult] = await Promise.all([
              getPatientPrescriptions(consult?.patient_id).catch(() => []),
              getConsultation(id),
            ])
            setPastRx(freshRx || [])
            if (freshConsult) setConsult(freshConsult)
          } catch {}
        }}
      />

      <div style={{
        display: 'flex',
        flexDirection: isMobileLayout ? 'column' : 'row',
        gap: '1rem',
        padding: '1.25rem 1rem calc(11rem + env(safe-area-inset-bottom))',
        maxWidth: 1200,
        margin: '0 auto',
        alignItems: isMobileLayout ? 'stretch' : 'flex-start',
      }}>
        {/* StoryboardRail is a desktop-only convenience surface. On iOS portrait
            it consumed too much viewport and made the floating action bar
            scroll with content instead of sitting at the bottom. Patient
            context (allergies, meds, conditions, GP) still renders in the
            chart body below for mobile. 2026-12-26 Patrick feedback.
         */}
        {!isMobileLayout && <StoryboardRail
          patient={{
            id: consult?.patient_id,
            first_name: consult?.patient_first_name,
            last_name: consult?.patient_last_name,
            dob: consult?.patient_dob,
            nhi: consult?.patient_nhi,
            sex: consult?.patient_sex,
            phone: consult?.patient_phone,
            email: consult?.patient_email,
            patient_location: consult?.patient_location,
            gp_name: consult?.gp_name,
            gp_email: consult?.gp_email,
            pharmacy: consult?.pharmacy_name,
            deceased: !!nhiCheck?.deceased,
          }}
          activeAllergies={allergens.filter(a => a.is_active !== false).map(a => ({
            name: a.allergen,
            severity: a.reaction_severity,
            reaction: a.reaction,
          }))}
          activeMedications={medications.filter(m => m.is_active !== false).map(m => ({
            name: m.drug,
            dose: m.dose,
            frequency: m.frequency,
          }))}
          activeConditions={conditions.filter(c => c.status === 'active' || !c.status).map(c => ({
            code: c.icd10_code,
            name: c.condition,
            severity: null,
          }))}
          latestVitals={(() => {
            const v = consult?.vitals || {}
            const bp = typeof v.bp === 'string' ? v.bp.split('/') : []
            return {
              hr: v.hr,
              bp_sys: v.bp_sys || (bp[0] ? Number(bp[0]) : undefined),
              bp_dia: v.bp_dia || (bp[1] ? Number(bp[1]) : undefined),
              spo2: v.spo2,
              temp: v.temp,
              rr: v.rr,
              bmi: v.bmi,
              captured_at: consult?.vitals_captured_at || consult?.created_at,
            }
          })()}
          latestConsultationAt={history[0]?.created_at}
          collapsed={storyboardCollapsed}
          onToggleCollapsed={() => setStoryboardCollapsed(v => !v)}
        />}
      <div style={{ flex: 1, minWidth: 0, maxWidth: 640, margin: '0 auto' }}>

        {/* Repeat Rx context banner — explains the flow and gives the
            provider a hook to re-open PrescribeModal if they closed it. */}
        {isRepeatRxFlow && consult?.consultation_type === 'repeat_rx' && (
          <div style={{
            background:'#FFFBEB', border:'1px solid #FBBF24', borderRadius:12,
            padding:'.75rem 1rem', marginBottom:'.875rem',
            display:'flex', alignItems:'center', gap:10, flexWrap:'wrap',
            color:'#78350F', fontSize:'.875rem', lineHeight:1.5,
          }}>
            <span style={{ fontSize:'1.125rem' }}>🔁</span>
            <div style={{ flex:1, minWidth:0 }}>
              <strong>Repeat Rx request from patient</strong> — review and prescribe, then Finalise.
            </div>
            <button
              type="button"
              onClick={() => setRepeatRxModalOpen(true)}
              style={{
                background:'#D97706', color:'white', border:'none', borderRadius:8,
                padding:'6px 12px', fontSize:'.75rem', fontWeight:700,
                cursor:'pointer', fontFamily:FF, whiteSpace:'nowrap',
              }}
            >
              Open prescribe
            </button>
          </div>
        )}

        {/* Name + type */}
        <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: '.75rem' }}>
            <div>
              {(() => {
                // IN-3589 Round 3 (Noel Babu 2026-12-21): render preferred name
                // as a short bracket next to the legal name, with the full HNZ
                // "usual" name entry on hover. The separate "Preferred name"
                // InfoRow below was removed as part of this change. wordBreak
                // on the legal name so GET-6 (max-length ZBE4905) can't clip.
                const pref = nhiCheck?.verification?.preferred_name || nhiCheck?.hnz?.preferred_name || null
                const prefShort = pref ? String(pref).split(/\s+/)[0] : null
                const legal = `${consult.patient_first_name || ''} ${consult.patient_last_name || ''}`.trim()
                const sameAsLegal = pref && legal && pref.toLowerCase() === legal.toLowerCase()
                return (
                  <div
                    style={{ fontSize: '1.375rem', fontWeight: 700, color: NAVY, marginBottom: '.25rem', wordBreak: 'break-word' }}
                    title={pref && !sameAsLegal ? `Preferred name (HNZ): ${pref}` : undefined}
                  >
                    {consult.patient_first_name} {consult.patient_last_name}
                    {pref && !sameAsLegal && (
                      <span style={{ fontWeight: 500, color: '#6B7280', marginLeft: 6 }}>({prefShort})</span>
                    )}
                  </div>
                )
              })()}
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ background: '#EFF9F9', color: TEAL, fontSize: '.6875rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                  {typeIcon} {consult.consultation_type}
                </span>
                {consult.acc_eligible === 'yes' && (
                  <span style={{ background: '#D4EEF0', color: TEAL, fontSize: '.6875rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>✓ ACC</span>
                )}
                <span style={{ background: '#F3F4F6', color: '#6B7280', fontSize: '.6875rem', fontWeight: 600, padding: '2px 8px', borderRadius: 99 }}>
                  {consult.status}
                </span>
              </div>
            </div>
          </div>

          {/* ARC facility banner - top of chart, above chief complaint.
              Renders resus status + transfer wishes + ACP summary so the
              provider sees the clinical safety carve-out BEFORE they open
              the triage narrative. Click to expand EPOA contact. */}
          {consult.employer_org_type === 'aged_care' && (
            <ArcAcpBanner
              consult={consult}
              resident={consult.resident}
              onAcpOverride={async () => {
                await updateConsultation(id, { disposition: 'acp_comfort_in_place' })
                try { const fresh = await getConsultation(id); if (fresh) setConsult(fresh) } catch {}
              }}
            />
          )}

          {/* Chief complaint */}
          <div style={{ background: '#F8FAFC', borderRadius: 10, padding: '1rem', borderLeft: `3px solid ${TEAL}` }}>
            <div style={{ fontSize: '.625rem', fontWeight: 700, color: TEAL, textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: '.375rem' }}>Chief Complaint</div>
            <div style={{ fontSize: '.9375rem', color: NAVY, lineHeight: 1.6 }}>{consult.chief_complaint}</div>
          </div>

          {/* Per-attempt contact-attempt timeline. Only renders when at least
              one attempt exists (the component bails on empty). Shipped
              2026-12-03: clinical defensibility for "we tried to reach the
              patient" at specific timestamps, visible on-chart. */}
          <CallAttemptsSection consultationId={id} refreshKey={consult?.call_attempts || 0} />

          {/* ACC 'converted' status stays visible on chart even outside the
              wrap-up so provider knows at a glance. Convert action itself
              lives in Complete Encounter (wrap-up decision, Patrick 2026-09-08). */}
          {isNZ() && consult.acc_converted_by_provider && (
            <div style={{ marginTop:'.5rem', padding:'8px 12px', border:'1px solid #BBF7D0', borderRadius:8, background:'#F0FDF4', color:'#065F46', fontSize:'.8125rem', fontWeight:600 }}>
              ✓ Converted to ACC — pending admin lodgement
            </div>
          )}

          {/* Inline ACC toggle — undo path for the Complete Encounter popup.
              If provider mis-answered (or wants to flip pre-close), these
              buttons expose the two existing modals directly from the chart.
              Patrick 2026-10-16: no-undo-after-popup was a UX trap. */}
          {isNZ() && (consult.is_acc === true || consult.acc_eligible === 'yes') && !consult.acc_provider_declined_at && (
            <button
              onClick={() => setShowAccDecline(true)}
              style={{ width:'100%', marginTop:'.5rem', padding:'8px 12px', border:'1.5px solid #CBD5E1', borderRadius:8, background:'white', color:'#475569', cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif', fontWeight:600, fontSize:'.8125rem' }}
            >
              ↩ Not ACC — reclassify (with top-up option)
            </button>
          )}
          {isNZ() && consult.acc_provider_declined_at && consult.is_acc !== true && (
            <button
              onClick={() => setShowAccConvert(true)}
              style={{ width:'100%', marginTop:'.5rem', padding:'8px 12px', border:'1.5px solid #D97706', borderRadius:8, background:'#FFFBEB', color:'#92400E', cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif', fontWeight:700, fontSize:'.8125rem' }}
            >
              ⚡ Actually this IS ACC — convert back
            </button>
          )}
        </div>

        {showAccConvert && (
          <ConvertToAccModal
            consult={consult}
            onClose={() => setShowAccConvert(false)}
            onSuccess={async () => {
              setShowAccConvert(false)
              try { const fresh = await getConsultation(id); if (fresh) setConsult(fresh) } catch {}
            }}
          />
        )}

        {showAccDecline && (
          <AccConfirmModal
            consultationId={id}
            consult={consult}
            onDecided={async () => {
              setShowAccDecline(false)
              try { const fresh = await getConsultation(id); if (fresh) setConsult(fresh) } catch {}
            }}
          />
        )}

        {/* Patient identity verification (task #426) — provider attests
            person on camera matches NHI holder. Moved from activeCall
            (during-call) to activeNotes (Complete Encounter wrap-up)
            2026-09-08 per Patrick — same pattern as SupportPersonPrompt
            below. Provider now records verification when finishing the
            encounter rather than mid-call. No hard gate on completion;
            skipping is possible (Rx flow still requires it separately). */}
        {consult && activeNotes && (
          <IdVerificationPanel
            consult={consult}
            onUpdated={async () => {
              try {
                const fresh = await getConsultation(id)
                if (fresh) setConsult(fresh)
              } catch {}
            }}
          />
        )}

        {/* Child safeguarding pathway (task #434) — required consenting-adult
            capture when patient is <18, plus a safeguarding-concern flag for
            any age patient. Runbook: docs/regulatory/child-safeguarding-oranga-tamariki-runbook.md
            Gated to activeNotes (Complete Encounter) 2026-09-08 per Patrick —
            same pattern as SupportPersonPrompt / IdVerificationPanel. */}
        {consult && activeNotes && (
          <ChildSafeguardingPanel
            consult={consult}
            onUpdated={async () => {
              try {
                const fresh = await getConsultation(id)
                if (fresh) setConsult(fresh)
              } catch {}
            }}
          />
        )}

        {/* Interpreter source (task #436) — only shows if patient ticked
            "I need an interpreter". Provider records how interpretation
            was delivered; family_member selections banner-warn re HDC risk. */}
        <InterpreterSourcePanel
          consult={consult}
          onUpdated={async () => {
            try {
              const fresh = await getConsultation(id)
              if (fresh) setConsult(fresh)
            } catch {}
          }}
        />

        {/* ACC widgets — only render when consult is ACC-billed. Populates
            the discrete fields the ACC audit bundle reads. */}
        <AccConsultWidgets
          consult={consult}
          onSaved={async () => {
            try {
              const fresh = await getConsultation(id)
              if (fresh) setConsult(fresh)
            } catch {}
          }}
        />

        {/* Patient info */}
        <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem' }}>
            <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem' }}>Patient information</div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button onClick={() => {
                setEditPatientDraft({
                  first_name: consult.patient_first_name || '',
                  last_name:  consult.patient_last_name  || '',
                  dob:        consult.patient_dob        || '',
                  nhi:        consult.patient_nhi        || '',
                  phone:      consult.patient_phone      || '',
                  email:      consult.patient_email      || '',
                  address:    consult.patient_address    || '',
                })
                setEditPatientOpen(true)
              }}
                title="Edit patient demographics (DOB, name, phone, email, NHI, address)"
                style={{ background: 'white', border: '1px solid #E2E8F0', color: NAVY, padding: '4px 10px', borderRadius: 6, fontFamily: FF, fontSize: '.75rem', fontWeight: 700, cursor: 'pointer' }}>
                ✏️ Edit patient
              </button>
              {consult.patient_nhi && (
                <button onClick={() => setAccessHistoryOpen(true)}
                  title="See who has accessed this patient's chart"
                  style={{ background: 'white', border: '1px solid #E2E8F0', color: NAVY, padding: '4px 10px', borderRadius: 6, fontFamily: FF, fontSize: '.75rem', fontWeight: 700, cursor: 'pointer' }}>
                  🔍 Access history
                </button>
              )}
              {consult.patient_id && (
                <button onClick={() => setSnapshotOpen(true)}
                  title="One-page patient summary (print + PDF)"
                  style={{ background: TEAL, border: `1px solid ${TEAL}`, color: 'white', padding: '4px 10px', borderRadius: 6, fontFamily: FF, fontSize: '.75rem', fontWeight: 700, cursor: 'pointer' }}>
                  🗂 Snapshot
                </button>
              )}
            </div>
          </div>
          {/* NHI compliance banners (IN-3589). Three states, exclusive by severity:
              deceased > mismatch > stale. Rendered above InfoRow so they're the
              first thing the clinician sees. The deceased banner is also what
              the prescribe + referral buttons key off to disable themselves. */}
          {nhiCheck?.deceased && (
            <div style={{ background: '#1F2937', color: '#FFFFFF', borderRadius: 8, padding: '.9rem 1rem', marginBottom: '.75rem', display: 'flex', alignItems: 'center', gap: '.75rem' }}>
              <div style={{ fontSize: '1.5rem' }}>⚰️</div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: '.9375rem', fontWeight: 800 }}>Patient marked deceased in NHI</div>
                <div style={{ fontSize: '.8125rem', opacity: .85 }}>
                  Date of death: {nhiCheck.deceasedDateTime || 'not recorded'}. Prescribing and referrals are disabled on this consult.
                  Verified against HNZ NHI at {new Date(nhiCheck.fetched_at).toLocaleString('en-NZ')}. (NHI-GET-8)
                </div>
              </div>
            </div>
          )}
          {!nhiCheck?.deceased && nhiCheck?.mismatch && !nhiCheck?.verification?.nhi_verified_at && (
            <div style={{ background: '#FEF3C7', color: '#78350F', border: '1px solid #FBBF24', borderRadius: 8, padding: '.9rem 1rem', marginBottom: '.75rem', display: 'flex', alignItems: 'center', gap: '.75rem' }}>
              <div style={{ fontSize: '1.5rem' }}>⚠</div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: '.9375rem', fontWeight: 800 }}>Demographics differ from HNZ NHI record</div>
                <div style={{ fontSize: '.8125rem' }}>
                  Fields that disagree: <strong>{nhiCheck.mismatch.fields.join(', ')}</strong>.
                  HNZ holds: {nhiCheck.hnz?.name || '?'}, DOB {nhiCheck.hnz?.dob || '?'}.
                  Confirm identity with the patient before proceeding with prescribing or referrals.
                </div>
              </div>
            </div>
          )}
          {!nhiCheck?.deceased && !nhiCheck?.mismatch && nhiCheck?.cached && nhiCheck?.fetched_at && nhiCheck?.verification?.nhi_verified_at && (
            // Stale: cache served without a live refresh. 24h cutoff lives server-side;
            // the server only returns cached=true when the data was still inside the
            // STALE_MS window. Shown as info-level so clinicians know when the check
            // was last live-verified against HNZ. Only shown once a clinician has
            // ticked the 4-field Verify card below (IN-3589 Round 3, Noel Babu).
            <div style={{ background: '#EFF6FF', color: '#1E3A8A', border: '1px solid #BFDBFE', borderRadius: 8, padding: '.6rem .9rem', marginBottom: '.75rem', fontSize: '.8125rem' }}>
              ✓ NHI verified against HNZ at {new Date(nhiCheck.fetched_at).toLocaleString('en-NZ')} — demographics match, patient alive.
              <button
                onClick={() => {
                  setNhiBusy(true)
                  apiFetch(`/api/nhi-refresh?consultationId=${encodeURIComponent(id)}&force=1`, { method: 'POST' })
                    .then(r => r.ok ? r.json() : null)
                    .then(j => { if (j && j.ok) setNhiCheck(j) })
                    .catch(() => {})
                    .finally(() => setNhiBusy(false))
                }}
                disabled={nhiBusy}
                style={{ marginLeft: '.75rem', background: 'none', border: 'none', color: '#1D4ED8', fontWeight: 700, cursor: 'pointer', fontSize: '.8125rem' }}>
                {nhiBusy ? 'refreshing…' : 'Refresh from NHI'}
              </button>
            </div>
          )}
          {/* IN-3589 Round 3 (Noel Babu 2026-12-20): the yellow Verify card.
              Renders when HNZ returned a candidate NHI but no clinician has
              yet ticked the 4-field compare. HNZ's position is explicit:
              a demographic $match returns candidates to check against the
              patient, not a confirmed identity. Minimum verification is
              name + DOB + gender + primary residential address. */}
          {nhiCheck?.source === 'rejected' && !nhiCheck?.deceased && (
            <div style={{ background: '#F3F4F6', color: '#374151', border: '1px solid #D1D5DB', borderRadius: 8, padding: '.6rem .9rem', marginBottom: '.75rem', fontSize: '.8125rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '.75rem' }}>
              <div>
                <strong>HNZ NHI candidate rejected</strong> — the previous HNZ match was not the correct patient. Record stays without an NHI. Prescribing and GP letters can proceed; the chart will re-check HNZ on force-refresh.
              </div>
              <button
                onClick={() => {
                  setNhiBusy(true)
                  apiFetch(`/api/nhi-refresh?consultationId=${encodeURIComponent(id)}&force=1`, { method: 'POST' })
                    .then(r => r.ok ? r.json() : null)
                    .then(j => { if (j && j.ok) setNhiCheck(j) })
                    .catch(() => {})
                    .finally(() => setNhiBusy(false))
                }}
                disabled={nhiBusy}
                style={{ background: 'white', border: '1px solid #D1D5DB', color: '#374151', padding: '4px 10px', borderRadius: 6, fontFamily: FF, fontSize: '.75rem', fontWeight: 700, cursor: nhiBusy ? 'not-allowed' : 'pointer' }}>
                {nhiBusy ? '…' : 'Re-check HNZ'}
              </button>
            </div>
          )}
          {nhiCheck?.hnz && consult.patient_id && nhiCheck?.verification && !nhiCheck.verification.nhi_verified_at && !nhiCheck?.deceased && (
            <NhiVerifyCard
              consult={consult}
              hnz={nhiCheck.hnz}
              patientId={consult.patient_id}
              consultationId={id}
              onVerified={(updatedPatient) => {
                // Refresh the NHI state so the Verify card disappears and
                // the green "verified at" banner takes its place. Keeps the
                // compare card and the resulting audit evidence tight — one
                // provider action, one surface change.
                apiFetch(`/api/nhi-refresh?consultationId=${encodeURIComponent(id)}`, { method: 'POST' })
                  .then(r => r.ok ? r.json() : null)
                  .then(j => { if (j && j.ok) setNhiCheck(j) })
                  .catch(() => {})
              }}
            />
          )}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
            <InfoRow label="Date of birth" value={(() => {
              const dateStr = formatDob(consult.patient_dob)
              if (!dateStr) return null
              const age = calculateAge(consult.patient_dob)
              return age != null ? `${dateStr} · ${age} yrs` : dateStr
            })()} placeholder="— not provided —" />
            <InfoRow
              label={
                nhiCheck?.verification?.nhi_verified_at
                  ? `NHI (verified ${new Date(nhiCheck.verification.nhi_verified_at).toLocaleDateString('en-NZ')})`
                  : consult.patient_nhi ? 'NHI (unverified)' : 'NHI'
              }
              value={consult.patient_nhi}
              placeholder="— not provided —"
            />
            {/* Gender from HNZ NHI — kept separate from patient-reported sex
                per Noel IN-3589 Round 3 (2026-12-20) items #2 + #7. HNZ holds
                the administrative gender marker; the Sex field below is what
                the patient told us at triage. Clinicians need both. */}
            <InfoRow
              label="Gender (from NHI)"
              value={(nhiCheck?.verification?.gender_nhi || nhiCheck?.hnz?.gender)
                ? (nhiCheck.verification?.gender_nhi || nhiCheck.hnz.gender).charAt(0).toUpperCase() + (nhiCheck.verification?.gender_nhi || nhiCheck.hnz.gender).slice(1)
                : null}
              placeholder="— no NHI gender on file —"
            />
            <InfoRow
              label="Sex (self-reported)"
              value={consult.patient_sex ? consult.patient_sex.charAt(0).toUpperCase() + consult.patient_sex.slice(1).toLowerCase() : null}
            />
            {/* Preferred name moved to a bracket next to the legal name in
                the header card (Noel Round 3 2026-12-21). Keeping the row
                here caused noise + duplication. Full HNZ "usual" name is
                on the header title tooltip. */}
            <InfoRow label="Weight" value={consult.patient_weight_kg ? `${consult.patient_weight_kg} kg` : null} />
            <InfoRow label="Height" value={consult.patient_height_cm ? `${consult.patient_height_cm} cm` : null} />
            <InfoRow label="Phone" value={consult.patient_phone} />
            <InfoRow label="Email" value={consult.patient_email} />
            <InfoRow label="Address" value={consult.patient_address} />
            <InfoRow label="Location" value={consult.patient_location} />
            <InfoRow label="GP" value={consult.gp_name ? `${consult.gp_name}${consult.gp_clinic ? ` — ${consult.gp_clinic}` : ''}${consult.gp_email ? ` · ${consult.gp_email}` : ''}` : null} />
            <InfoRow label="Tobacco use" value={
              consult.tobacco_use === 'yes'
                ? `Yes${consult.tobacco_amount ? ` — ${consult.tobacco_amount}` : ''}`
                : consult.tobacco_use === 'no' ? 'No' : null
            } />
            {(consult.employer_paid || consult.employer_name) && (
              <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', background: '#F0F9FF', border: '1px solid #BAE6FD', borderRadius: 8, padding: '.5rem .75rem' }}>
                <span style={{ fontSize: '.625rem', fontWeight: 700, color: '#075985', textTransform: 'uppercase', letterSpacing: '.04em' }}>Employer</span>
                <span style={{ fontSize: '.875rem', color: '#0C4A6E', fontWeight: 600 }}>{consult.employer_name || consult.acc_employer || '—'}</span>
                {consult.employer_paid && (
                  <span style={{ fontSize: '.6875rem', fontWeight: 700, background: '#0369A1', color: 'white', padding: '2px 8px', borderRadius: 999 }}>EMPLOYER PAID</span>
                )}
              </div>
            )}
            {(consult.recording_consent != null || consult.research_consent != null || consult.acc_consent != null) && (
              <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: '.6875rem' }}>
                <span style={{ fontWeight: 700, color: '#9CA3AF', textTransform: 'uppercase', letterSpacing: '.04em', marginRight: 4 }}>Consents</span>
                {consult.recording_consent != null && (
                  <span style={{ padding: '2px 8px', borderRadius: 999, fontWeight: 700, background: consult.recording_consent ? '#D1FAE5' : '#F3F4F6', color: consult.recording_consent ? '#065F46' : '#6B7280' }}>
                    Recording: {consult.recording_consent ? 'Yes' : 'No'}
                  </span>
                )}
                {consult.research_consent != null && (
                  <span style={{ padding: '2px 8px', borderRadius: 999, fontWeight: 700, background: consult.research_consent ? '#D1FAE5' : '#F3F4F6', color: consult.research_consent ? '#065F46' : '#6B7280' }}>
                    Research: {consult.research_consent ? 'Yes' : 'No'}
                  </span>
                )}
                {consult.acc_consent != null && (
                  <span style={{ padding: '2px 8px', borderRadius: 999, fontWeight: 700, background: consult.acc_consent ? '#D1FAE5' : '#F3F4F6', color: consult.acc_consent ? '#065F46' : '#6B7280' }}>
                    ACC: {consult.acc_consent ? 'Yes' : 'No'}
                  </span>
                )}
              </div>
            )}
            {consult.patient_allergies && consult.patient_allergies !== 'None' && (
              <div style={{ gridColumn: '1 / -1', background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, padding: '.75rem 1rem' }}>
                <div style={{ fontSize: '.625rem', fontWeight: 700, color: '#DC2626', textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: '.25rem' }}>⚠ Allergies</div>
                <div style={{ fontSize: '.9375rem', color: '#991B1B', fontWeight: 600 }}>{consult.patient_allergies}</div>
              </div>
            )}
            {consult.medications && (
              <div style={{ gridColumn: '1 / -1' }}>
                <InfoRow label="Current medications" value={consult.medications} />
              </div>
            )}
            {consult.medical_history && (
              <div style={{ gridColumn: '1 / -1' }}>
                <InfoRow label="Medical history" value={consult.medical_history} />
              </div>
            )}
          </div>
        </div>

        {/* Preferences — pharmacy only. Patient-set at triage; provider can
            change from here or from the prescribe modal (per-prescription).
            Imaging region picker was removed 2026-11-06 - XrayModal now
            resolves transport from billing path + patient address. */}
        <PreferencesCard
          consult={consult}
          onPharmacyChange={async (patch) => {
            try {
              await updateConsultation(id, patch)
              const fresh = await getConsultation(id)
              if (fresh) setConsult(fresh)
            } catch (e) { console.warn('[preferences] pharmacy save failed:', e.message) }
          }}
        />

        {/* Vitals */}
        {v && !v.skipped && (v.hr || v.rr || v.spo2 || v.bp) && (
          <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
            <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.875rem' }}>Estimated Vitals</div>
            <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
              {(() => {
                // Louder low-confidence marker: inline red "*" + title tooltip
                // on each vital whose confidence bucket is 'low' (or HR's
                // numericConfidence < 60). The tiny grey asterisk + footer
                // explanation we had before was easy to miss on the chart.
                const star = (tip) => (
                  <span title={tip} style={{ color:'#DC2626', fontWeight:800, marginLeft:2, cursor:'help' }}>*</span>
                )
                const hrLow = (typeof v.numericConfidence === 'number' && v.numericConfidence < 60)
                const rrLow = (v.rr_source === 'am-only' || v.rr_source === 'fm-only' || v.rr_source === 'bw-only')
                const spo2Low = v.spo2_confidence === 'low'
                const bpLow = v.bp_confidence === 'low'
                return (<>
                  {v.hr ? (
                    <div style={{ background: '#F0FDF4', borderRadius: 10, padding: '.75rem 1.25rem', textAlign: 'center' }} title={hrLow ? 'Low confidence — rPPG signal was noisy. Check pulse manually.' : undefined}>
                      <div style={{ fontSize: '1.5rem', fontWeight: 700, color: hrLow ? '#DC2626' : '#059669' }}>{v.hr}{hrLow && star('Low confidence — rPPG signal noisy; check pulse manually.')}</div>
                      <div style={{ fontSize: '.6875rem', color: '#6B7280', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em' }}>bpm</div>
                    </div>
                  ) : (
                    <div style={{ background: '#F9FAFB', borderRadius: 10, padding: '.75rem 1.25rem', textAlign: 'center' }}>
                      <div style={{ fontSize: '.875rem', color: '#9CA3AF' }}>HR N/A</div>
                      <div style={{ fontSize: '.625rem', color: '#9CA3AF', marginTop: 2 }}>check pulse manually</div>
                    </div>
                  )}
                  {v.rr ? (
                    <div style={{ background: '#EFF9F9', borderRadius: 10, padding: '.75rem 1.25rem', textAlign: 'center' }} title={rrLow ? `Low confidence — only one source (${v.rr_source}) agreed; count breaths manually.` : undefined}>
                      <div style={{ fontSize: '1.5rem', fontWeight: 700, color: rrLow ? '#DC2626' : TEAL }}>{v.rr}{rrLow && star(`Low confidence — only one source (${v.rr_source}) agreed; count breaths manually.`)}</div>
                      <div style={{ fontSize: '.6875rem', color: '#6B7280', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em' }}>resp/min</div>
                    </div>
                  ) : (
                    <div style={{ background: '#F9FAFB', borderRadius: 10, padding: '.75rem 1.25rem', textAlign: 'center' }}>
                      <div style={{ fontSize: '.875rem', color: '#9CA3AF' }}>RR N/A</div>
                      <div style={{ fontSize: '.625rem', color: '#9CA3AF', marginTop: 2 }}>count breaths if needed</div>
                    </div>
                  )}
                  {v.spo2 && !spo2Low ? (
                    <div style={{ background: '#F5F3FF', borderRadius: 10, padding: '.75rem 1.25rem', textAlign: 'center' }}>
                      <div style={{ fontSize: '1.5rem', fontWeight: 700, color: '#7C3AED' }}>~{v.spo2}%</div>
                      <div style={{ fontSize: '.6875rem', color: '#6B7280', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em' }}>SpO₂</div>
                      <div style={{ fontSize: '.625rem', color: '#9CA3AF', marginTop: 2 }}>camera est.</div>
                    </div>
                  ) : (
                    // Low-confidence SpO2 is hidden from the provider card
                    // entirely — showing it in red just trains providers to
                    // distrust the number. Anchor: 2026-10-24 2× false-positive
                    // low readings. Pulse-ox prompt replaces the number.
                    <div style={{ background: '#F9FAFB', borderRadius: 10, padding: '.75rem 1.25rem', textAlign: 'center' }} title={v.spo2 ? `Camera read ~${v.spo2}% but confidence was low — not shown. Confirm with pulse oximeter.` : undefined}>
                      <div style={{ fontSize: '.875rem', color: '#9CA3AF' }}>SpO₂ N/A</div>
                      <div style={{ fontSize: '.625rem', color: '#9CA3AF', marginTop: 2 }}>{v.spo2 ? 'low confidence · use oximeter' : 'use oximeter if needed'}</div>
                    </div>
                  )}
                  {v.bp ? (
                    <div style={{ background: '#FEF3F2', borderRadius: 10, padding: '.75rem 1.25rem', textAlign: 'center' }} title={bpLow ? 'Low confidence — training window variance was small; confirm with cuff.' : undefined}>
                      <div style={{ fontSize: '1.5rem', fontWeight: 700, color: bpLow ? '#DC2626' : '#B91C1C' }}>{v.bp}{bpLow && star('Low confidence — confirm with cuff.')}</div>
                      <div style={{ fontSize: '.6875rem', color: '#6B7280', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em' }}>BP</div>
                      <div style={{ fontSize: '.625rem', color: '#9CA3AF', marginTop: 2 }}>camera est. · confirm w/ cuff</div>
                    </div>
                  ) : (
                    <div style={{ background: '#F9FAFB', borderRadius: 10, padding: '.75rem 1.25rem', textAlign: 'center' }}>
                      <div style={{ fontSize: '.875rem', color: '#9CA3AF' }}>BP N/A</div>
                      <div style={{ fontSize: '.625rem', color: '#9CA3AF', marginTop: 2 }}>use cuff if needed</div>
                    </div>
                  )}
                </>)
              })()}
            </div>
            <div style={{ fontSize: '.6875rem', color: '#9CA3AF', marginTop: 10, fontStyle: 'italic' }}>
              <span style={{ color:'#DC2626', fontWeight:800 }}>*</span> = low confidence (hover for detail). N/A = scan ran but no result produced. All camera-derived vitals are estimates — verify manually if clinically relevant.
            </div>
          </div>
        )}

        {/* Vitals trend — combines current consult + past encounters, sorted
            newest first. Only rows that captured at least one vital appear.
            Simple table for spotting BP / HR / SpO₂ drift over time. Each
            past row is clickable → opens the source consult's note modal
            (NOW row isn't clickable, provider's already in that consult). */}
        {(() => {
          const rows = [
            ...(v && !v.skipped && (v.hr || v.rr || v.spo2 || v.bp || v.temperature) ? [{ date: consult.created_at, v, current: true, src: consult }] : []),
            ...history
              .filter(c => c.vitals && !c.vitals.skipped && (c.vitals.hr || c.vitals.rr || c.vitals.spo2 || c.vitals.bp || c.vitals.temperature))
              .map(c => ({ date: c.created_at, v: c.vitals, current: false, src: c })),
          ].sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 12)
          if (rows.length < 1) return null
          return (
            <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
              <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.75rem' }}>
                Estimated Vitals trend <span style={{ fontWeight: 400, color: '#9CA3AF', fontSize: '.75rem' }}>· last {rows.length} encounter{rows.length === 1 ? '' : 's'}</span>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.8125rem', fontFamily: 'ui-monospace, Menlo, monospace', minWidth: 380 }}>
                  <thead>
                    <tr style={{ background: '#F8FAFC' }}>
                      <th style={{ textAlign: 'left', padding: '.5rem .625rem', color: '#6B7280', fontWeight: 700, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>Date</th>
                      <th style={{ textAlign: 'right', padding: '.5rem .625rem', color: '#6B7280', fontWeight: 700, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>HR</th>
                      <th style={{ textAlign: 'right', padding: '.5rem .625rem', color: '#6B7280', fontWeight: 700, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>RR</th>
                      <th style={{ textAlign: 'right', padding: '.5rem .625rem', color: '#6B7280', fontWeight: 700, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>SpO₂</th>
                      <th style={{ textAlign: 'right', padding: '.5rem .625rem', color: '#6B7280', fontWeight: 700, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>BP</th>
                      <th style={{ textAlign: 'right', padding: '.5rem .625rem', color: '#6B7280', fontWeight: 700, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>Temp</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => {
                      const clickable = !r.current && r.src
                      return (
                      <tr key={i}
                        onClick={clickable ? () => setNoteModal(r.src) : undefined}
                        onMouseEnter={clickable ? e => { e.currentTarget.style.background = '#F1F5F9' } : undefined}
                        onMouseLeave={clickable ? e => { e.currentTarget.style.background = 'transparent' } : undefined}
                        title={clickable ? 'Click to open this encounter' : undefined}
                        style={{ borderTop: '1px solid #F1F5F9', background: r.current ? '#F0F9FA' : 'transparent', cursor: clickable ? 'pointer' : 'default', transition: 'background .12s' }}>
                        <td style={{ padding: '.5rem .625rem', color: NAVY, fontFamily: FF, fontSize: '.75rem', whiteSpace: 'nowrap' }}>
                          {new Date(r.date).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: '2-digit' })}
                          {r.current && <span style={{ marginLeft: 4, background: TEAL, color: 'white', fontSize: '.5625rem', fontWeight: 700, padding: '1px 5px', borderRadius: 99, verticalAlign: 'middle' }}>NOW</span>}
                        </td>
                        <td style={{ padding: '.5rem .625rem', textAlign: 'right', color: r.v.hr ? '#059669' : '#D1D5DB' }}>{r.v.hr || '—'}</td>
                        <td style={{ padding: '.5rem .625rem', textAlign: 'right', color: r.v.rr ? TEAL : '#D1D5DB' }}>{r.v.rr || '—'}</td>
                        <td style={{ padding: '.5rem .625rem', textAlign: 'right', color: r.v.spo2 ? '#7C3AED' : '#D1D5DB' }}>{r.v.spo2 ? `${r.v.spo2}%` : '—'}</td>
                        <td style={{ padding: '.5rem .625rem', textAlign: 'right', color: r.v.bp ? NAVY : '#D1D5DB' }}>{r.v.bp || '—'}</td>
                        <td style={{ padding: '.5rem .625rem', textAlign: 'right', color: r.v.temperature ? '#DC2626' : '#D1D5DB' }}>{r.v.temperature ? `${r.v.temperature}°` : '—'}</td>
                      </tr>
                    )})}
                  </tbody>
                </table>
              </div>
              <div style={{ fontSize: '.6875rem', color: '#9CA3AF', marginTop: '.5rem' }}>
                Newest first. Highlighted row = current encounter. Click any past row to open that encounter. SpO₂ shown for readings above the confidence threshold; camera-based BP is experimental and not clinically validated.
              </div>
            </div>
          )
        })()}

        {/* Epic-pattern Flowsheet (2026-12-13). Time-series grid of vitals +
            canonical labs across all encounters, with sparklines + reference
            ranges + abnormal arrows. Lab results fed from hl7_messages inbox
            today (Flowsheet also handles vitals-only mode gracefully; unknown
            lab names fall through its synonym matcher). Place between Vitals
            trend and Biometrics history so the chronic-disease trend view
            sits with the other longitudinal data. */}
        {consult?.patient_id && (() => {
          const normalisedConsults = [consult, ...history]
            .filter(c => c?.vitals || c?.patient_weight_kg || c?.patient_height_cm)
            .map(c => {
              const v = c?.vitals || {}
              const bp = typeof v.bp === 'string' ? v.bp.split('/') : []
              return {
                id: c.id,
                created_at: c.created_at,
                vitals: {
                  hr: v.hr,
                  bp_sys: v.bp_sys || (bp[0] ? Number(bp[0]) : undefined),
                  bp_dia: v.bp_dia || (bp[1] ? Number(bp[1]) : undefined),
                  spo2: v.spo2,
                  temp: v.temp,
                  rr: v.rr,
                  weight_kg: c.patient_weight_kg,
                  height_cm: c.patient_height_cm,
                },
              }
            })
          return (
            <FlowsheetView
              patientId={consult.patient_id}
              consultations={normalisedConsults}
              labResults={labResults}
              validationReadings={[]}
              onNavigateToConsult={(cid) => setNoteModal(history.find(h => h.id === cid) || null)}
            />
          )
        })()}

        {/* Biometrics history (2026-10-03). Aggregated per-encounter height/
            weight/sex captured at triage so provider can see weight drift,
            unexplained loss, growth-chart-style trends. Important for the
            future GP line where longitudinal weight matters (meds dosing,
            thyroid, chronic disease monitoring, paeds). Clickable rows
            open the source encounter — same UX pattern as the Vitals
            trend table above. */}
        {(() => {
          const hasBio = c => c?.patient_weight_kg != null || c?.patient_height_cm != null || c?.patient_sex
          const rows = [
            ...(hasBio(consult) ? [{ date: consult.created_at, c: consult, current: true, src: consult }] : []),
            ...history.filter(hasBio).map(c => ({ date: c.created_at, c, current: false, src: c })),
          ].sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 12)
          if (rows.length < 1) return null
          const bmi = (w, h) => (w && h && h > 50) ? (w / Math.pow(h / 100, 2)).toFixed(1) : null
          return (
            <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
              <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.75rem' }}>
                Biometrics history <span style={{ fontWeight: 400, color: '#9CA3AF', fontSize: '.75rem' }}>· last {rows.length} encounter{rows.length === 1 ? '' : 's'}</span>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.8125rem', fontFamily: 'ui-monospace, Menlo, monospace', minWidth: 380 }}>
                  <thead>
                    <tr style={{ background: '#F8FAFC' }}>
                      {['Date','Weight','Height','BMI','Sex'].map(h => (
                        <th key={h} style={{ textAlign: h === 'Date' ? 'left' : 'right', padding: '.5rem .625rem', color: '#6B7280', fontWeight: 700, fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => {
                      const clickable = !r.current && r.src
                      const b = bmi(r.c.patient_weight_kg, r.c.patient_height_cm)
                      return (
                      <tr key={i}
                        onClick={clickable ? () => setNoteModal(r.src) : undefined}
                        onMouseEnter={clickable ? e => { e.currentTarget.style.background = '#F1F5F9' } : undefined}
                        onMouseLeave={clickable ? e => { e.currentTarget.style.background = 'transparent' } : undefined}
                        title={clickable ? 'Click to open this encounter' : undefined}
                        style={{ borderTop: '1px solid #F1F5F9', background: r.current ? '#F0F9FA' : 'transparent', cursor: clickable ? 'pointer' : 'default', transition: 'background .12s' }}>
                        <td style={{ padding: '.5rem .625rem', color: NAVY, fontFamily: FF, fontSize: '.75rem', whiteSpace: 'nowrap' }}>
                          {new Date(r.date).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: '2-digit' })}
                          {r.current && <span style={{ marginLeft: 4, background: TEAL, color: 'white', fontSize: '.5625rem', fontWeight: 700, padding: '1px 5px', borderRadius: 99, verticalAlign: 'middle' }}>NOW</span>}
                        </td>
                        <td style={{ padding: '.5rem .625rem', textAlign: 'right', color: r.c.patient_weight_kg ? NAVY : '#D1D5DB' }}>{r.c.patient_weight_kg ? `${r.c.patient_weight_kg} kg` : '—'}</td>
                        <td style={{ padding: '.5rem .625rem', textAlign: 'right', color: r.c.patient_height_cm ? NAVY : '#D1D5DB' }}>{r.c.patient_height_cm ? `${r.c.patient_height_cm} cm` : '—'}</td>
                        <td style={{ padding: '.5rem .625rem', textAlign: 'right', color: b ? NAVY : '#D1D5DB', fontWeight: b ? 600 : 400 }}>{b || '—'}</td>
                        <td style={{ padding: '.5rem .625rem', textAlign: 'right', color: r.c.patient_sex ? '#6B7280' : '#D1D5DB' }}>{r.c.patient_sex || '—'}</td>
                      </tr>
                    )})}
                  </tbody>
                </table>
              </div>
              <div style={{ fontSize: '.6875rem', color: '#9CA3AF', marginTop: '.5rem' }}>
                Newest first. BMI = kg / m². Weight/height captured at each triage; useful for drift (unexplained loss, med dosing) and future longitudinal GP care.
              </div>
            </div>
          )
        })()}

        {/* Structured patient history (task #223). Renders alongside the
            free-text EditableCards above during the transition. Once every
            patient has been reviewed and either structured-out or the
            free-text explicitly kept, a follow-up will remove the legacy
            EditableCards. All three sections lazy-create the patients row
            on first add if none exists (same pattern as EditableCard). */}
        {(() => {
          async function ensurePid() {
            if (patient?.id) return patient.id
            const pat = await createPatient({
              firstName: consult.patient_first_name, lastName: consult.patient_last_name,
              dob: consult.patient_dob, phone: consult.patient_phone,
              email: consult.patient_email, nhi: consult.patient_nhi,
            })
            if (!pat?.id) throw new Error('Could not create/link patient record')
            await updateConsultation(id, { patient_id: pat.id })
            setPatient(pat)
            setConsult(c => c ? { ...c, patient_id: pat.id } : c)
            return pat.id
          }
          return <>
            <StructuredHistoryCard
              title="🩹 Structured allergens"
              rows={allergens}
              primaryKey="allergen"
              summarise={r => [r.allergen_type, r.reaction, r.reaction_severity && `severity: ${r.reaction_severity}`].filter(Boolean).join(' · ')}
              statusBadge={r => r.is_active === false ? { label: 'Inactive', color: '#6B7280', bg: '#F3F4F6' } : null}
              fields={[
                { key: 'allergen', label: 'Allergen', placeholder: 'e.g. Amoxicillin, Peanuts', required: true },
                { key: 'allergen_type', label: 'Type', kind: 'select', options: [
                    { value: 'drug', label: 'Drug' }, { value: 'food', label: 'Food' },
                    { value: 'environmental', label: 'Environmental' }, { value: 'other', label: 'Other' },
                  ] },
                { key: 'reaction', label: 'Reaction', placeholder: 'e.g. Rash, Anaphylaxis' },
                { key: 'reaction_severity', label: 'Severity', kind: 'select', options: [
                    { value: 'mild', label: 'Mild' }, { value: 'moderate', label: 'Moderate' },
                    { value: 'severe', label: 'Severe' }, { value: 'life_threatening', label: 'Life-threatening' },
                  ] },
                { key: 'onset_date', label: 'Onset date', kind: 'date' },
                { key: 'notes', label: 'Notes' },
              ]}
              color="#991B1B" bg="#FEF2F2" borderColor="#FECACA"
              emptyText="No structured allergens"
              emptyPrompt="Add an allergen"
              onAdd={async (draft) => {
                const pid = await ensurePid()
                const row = await patientAllergensApi.create({ patientId: pid, ...draft })
                setAllergens(rows => [row, ...rows])
              }}
              onDelete={async (rowId) => {
                await patientAllergensApi.remove(rowId)
                setAllergens(rows => rows.filter(r => r.id !== rowId))
              }}
            />

            <StructuredHistoryCard
              title="💊 Structured current medications"
              rows={medications}
              primaryKey="drug"
              summarise={r => [r.dose, r.frequency, r.route, r.indication && `for ${r.indication}`].filter(Boolean).join(' · ')}
              statusBadge={r => r.is_active === false ? { label: 'Discontinued', color: '#6B7280', bg: '#F3F4F6' } : null}
              fields={[
                { key: 'drug', label: 'Drug', placeholder: 'e.g. Losartan', required: true },
                { key: 'dose', label: 'Dose', placeholder: 'e.g. 50mg' },
                { key: 'frequency', label: 'Frequency', placeholder: 'e.g. mane, nocte, BD, TDS PRN' },
                { key: 'route', label: 'Route', placeholder: 'e.g. oral, topical, inhaled' },
                { key: 'indication', label: 'Indication', placeholder: 'e.g. Hypertension' },
                { key: 'prescribed_by', label: 'Prescribed by', placeholder: 'e.g. Dr Bloggs, Nelson GP' },
                { key: 'started_date', label: 'Started', kind: 'date' },
                { key: 'notes', label: 'Notes' },
              ]}
              emptyText="No structured medications"
              emptyPrompt="Add a medication"
              onAdd={async (draft) => {
                const pid = await ensurePid()
                const row = await patientMedicationsApi.create({ patientId: pid, ...draft })
                setMedications(rows => [row, ...rows])
              }}
              onDelete={async (rowId) => {
                await patientMedicationsApi.remove(rowId)
                setMedications(rows => rows.filter(r => r.id !== rowId))
              }}
            />

            <StructuredHistoryCard
              title="🩺 Structured medical history"
              rows={conditions}
              primaryKey="condition"
              summarise={r => [r.icd10_code, r.onset_date && `dx ${r.onset_date}`, r.resolved_date && `resolved ${r.resolved_date}`].filter(Boolean).join(' · ')}
              statusBadge={r => {
                const map = {
                  active:       { label: 'Active',       color: '#065F46', bg: '#D1FAE5' },
                  resolved:     { label: 'Resolved',     color: '#6B7280', bg: '#F3F4F6' },
                  in_remission: { label: 'In remission', color: '#0369A1', bg: '#DBEAFE' },
                  suspected:    { label: 'Suspected',    color: '#92400E', bg: '#FEF3C7' },
                }
                return map[r.status] || null
              }}
              fields={[
                { key: 'condition', label: 'Condition', placeholder: 'e.g. Type 2 Diabetes', required: true },
                { key: 'icd10_code', label: 'ICD-10 code', placeholder: 'e.g. E11.9' },
                { key: 'status', label: 'Status', kind: 'select', options: [
                    { value: 'active', label: 'Active' }, { value: 'resolved', label: 'Resolved' },
                    { value: 'in_remission', label: 'In remission' }, { value: 'suspected', label: 'Suspected' },
                  ] },
                { key: 'onset_date', label: 'Onset date', kind: 'date' },
                { key: 'resolved_date', label: 'Resolved date', kind: 'date' },
                { key: 'notes', label: 'Notes' },
              ]}
              emptyText="No structured conditions"
              emptyPrompt="Add a condition"
              onAdd={async (draft) => {
                const pid = await ensurePid()
                const row = await patientConditionsApi.create({ patientId: pid, ...draft })
                setConditions(rows => [row, ...rows])
              }}
              onDelete={async (rowId) => {
                await patientConditionsApi.remove(rowId)
                setConditions(rows => rows.filter(r => r.id !== rowId))
              }}
            />
          </>
        })()}

        {/* Long-term-condition care plans (Phase 4 GP-PMS, 2026-11-28).
            Structured goals / targets / medications / review cadence per
            condition. Sits alongside the free-text structured history above
            but lives in ltc_care_plans and powers the recall + capitation
            review loop. Renders even when patient.id isn't attached yet
            (no-patient state is an empty card). */}
        <LtcCarePlanCard patientId={patient?.id || consult?.patient_id || null} currentProviderId={providerId || null} />

        {/* Past prescriptions across all this patient's consults. Renders
            always (with "None on record" when empty) so the provider has an
            unmissable prescribing-history reference before writing a new Rx. */}
        <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
          <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '1rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>💊 Past prescriptions{pastRx.length > 0 ? ` (${pastRx.length})` : ''}</span>
          </div>
          {resendFlash && (
            <div style={{ background: resendFlash.startsWith('Resend failed') ? '#FEE2E2' : '#D1FAE5', color: resendFlash.startsWith('Resend failed') ? '#991B1B' : '#065F46', padding: '.5rem .75rem', borderRadius: 8, marginBottom: '.75rem', fontSize: '.8125rem', fontWeight: 600 }}>
              {resendFlash}
            </div>
          )}
          {pastRx.length === 0 ? (
            <div style={{ fontSize: '.875rem', color: '#9CA3AF', fontStyle: 'italic' }}>None on record</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
              {pastRx.map(r => (
                <div key={r.id} style={{ background: '#F8FAFC', borderRadius: 10, border: '1px solid #E2E8F0', padding: '.75rem .875rem', fontSize: '.8125rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '.75rem', marginBottom: 3, alignItems: 'flex-start' }}>
                    <div style={{ fontWeight: 700, color: NAVY, flex: 1 }}>{r.drug_name || r.drug || 'Unnamed drug'}{r.dose ? ` · ${r.dose}` : ''}</div>
                    <div style={{ color: '#6B7280', flexShrink: 0, fontSize: '.75rem' }}>{r.created_at ? new Date(r.created_at).toLocaleDateString('en-NZ') : ''}</div>
                  </div>
                  {r.directions && <div style={{ color: '#374151', marginBottom: 6 }}>{r.directions}</div>}
                  <div style={{ display: 'flex', gap: '.75rem', fontSize: '.75rem', color: '#6B7280', flexWrap: 'wrap', alignItems: 'center' }}>
                    {r.quantity && <span>Qty: {r.quantity}</span>}
                    {r.repeats != null && <span>Repeats: {r.repeats}</span>}
                    {r.pharmacy_name && <span>→ {r.pharmacy_name}</span>}
                    {r.delivery_status && <span>· {r.delivery_status}</span>}
                    {/* Resend — rebuilds PDF with current patient/provider
                        details (e.g. address correction after pharmacy
                        callback) and re-sends to the SAME pharmacy. Only
                        enabled when the pharmacy has a reachable channel. */}
                    <button
                      onClick={async () => {
                        if (resendingRxId) return
                        if (!window.confirm(`Resend this prescription to ${r.pharmacy_name || 'the same pharmacy'}? The PDF will be rebuilt with the current patient address and prescriber details.`)) return
                        setResendingRxId(r.id); setResendFlash(null)
                        try {
                          const out = await resendPrescription(r.id)
                          setResendFlash(out?.sent === false
                            ? 'Simulated — this script is in practice mode and was not sent.'
                            : `Resent to ${out?.pharmacy || 'pharmacy'} via ${out?.channel || 'default channel'}.`)
                        } catch (e) {
                          setResendFlash('Resend failed: ' + (e?.message || 'unknown error'))
                        } finally {
                          setResendingRxId(null)
                          setTimeout(() => setResendFlash(null), 5000)
                        }
                      }}
                      disabled={resendingRxId === r.id || (!r.pharmacy_email && !r.pharmacy_fax)}
                      style={{ marginLeft: 'auto', background: 'white', color: TEAL, border: `1px solid ${TEAL}`, borderRadius: 6, padding: '3px 9px', fontSize: '.75rem', fontWeight: 700, cursor: (resendingRxId === r.id || (!r.pharmacy_email && !r.pharmacy_fax)) ? 'not-allowed' : 'pointer', fontFamily: FF, opacity: (!r.pharmacy_email && !r.pharmacy_fax) ? 0.4 : 1 }}
                      title={(!r.pharmacy_email && !r.pharmacy_fax) ? 'Original pharmacy has no email or fax on file — use Change pharmacy instead' : 'Rebuild PDF with current patient address + prescriber contact, re-send to same pharmacy'}>
                      {resendingRxId === r.id ? 'Resending…' : '📧 Resend'}
                    </button>
                    <button
                      onClick={() => setReissuePrefill(r)}
                      disabled={!!nhiCheck?.deceased}
                      style={{ background: nhiCheck?.deceased ? '#9CA3AF' : TEAL, color: 'white', border: 'none', borderRadius: 6, padding: '4px 10px', fontSize: '.75rem', fontWeight: 700, cursor: nhiCheck?.deceased ? 'not-allowed' : 'pointer', fontFamily: FF }}
                      title={nhiCheck?.deceased ? 'Patient recorded as deceased on NHI — prescribing disabled' : 'Open Prescribe with this script pre-filled — review + send as fresh script'}>
                      🔁 Re-issue
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Provider files & clinical photos — anything the provider uploaded
            (manual upload) or captured mid-call (📸 button on the FloatingCallWidget).
            Distinct from Patient uploads below, which are patient-portal-side
            (not yet built). Both live in patient_documents, differentiated by
            the source column. */}
        {(() => {
          const providerDocs = documents.filter(d => (d.source || 'provider_upload') !== 'patient_upload')
          const patientDocs  = documents.filter(d => d.source === 'patient_upload')
          return <>
        <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
          <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.75rem' }}>
            📎 Provider files &amp; clinical photos{providerDocs.length > 0 ? ` (${providerDocs.length})` : ''}
          </div>
          {providerDocs.length === 0 ? (
            <div style={{ fontSize: '.875rem', color: '#9CA3AF', fontStyle: 'italic', marginBottom: '.75rem' }}>None on file</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem', marginBottom: '.75rem' }}>
              {providerDocs.map(d => (
                <div key={d.id} style={{ background: '#F8FAFC', borderRadius: 10, border: '1px solid #E2E8F0', padding: '.75rem .875rem', fontSize: '.8125rem', display: 'flex', alignItems: 'center', gap: '.75rem' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 700, color: NAVY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.title}</div>
                    {d.description && <div style={{ color: '#6B7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.description}</div>}
                    <div style={{ fontSize: '.6875rem', color: '#9CA3AF', marginTop: 2 }}>
                      {d.file_name || 'file'} · {d.uploaded_by_name || 'Unknown'} · {d.created_at ? new Date(d.created_at).toLocaleDateString('en-NZ') : ''}
                    </div>
                  </div>
                  <a href={d.file_url} target="_blank" rel="noopener noreferrer"
                    style={{ background: 'white', border: `1.5px solid ${TEAL}`, color: TEAL, padding: '.375rem .75rem', borderRadius: 8, textDecoration: 'none', fontWeight: 700, fontSize: '.75rem', flexShrink: 0, fontFamily: FF }}>
                    View
                  </a>
                  <button onClick={async () => {
                    if (!window.confirm(`Delete "${d.title}"? This can't be undone.`)) return
                    try { await deletePatientDocument(d.id); setDocuments(docs => docs.filter(x => x.id !== d.id)) }
                    catch (e) { alert(`Delete failed: ${e.message}`) }
                  }} title="Delete" style={{ background: 'none', border: 'none', color: '#DC2626', cursor: 'pointer', padding: '.25rem .5rem', fontSize: '.875rem', flexShrink: 0 }}>✕</button>
                </div>
              ))}
            </div>
          )}
          {/* Upload widget */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem', paddingTop: '.75rem', borderTop: '1px dashed #E2E8F0' }}>
            <input type="text" value={uploadTitle} onChange={e => setUploadTitle(e.target.value)} placeholder="Document title (e.g. FBC 4 Aug 2026)"
              style={{ padding: '.5rem .75rem', border: '1.5px solid #E5E7EB', borderRadius: 8, fontFamily: FF, fontSize: '.875rem' }} />
            <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center' }}>
              <input type="file" onChange={e => setUploadFile(e.target.files?.[0] || null)}
                accept=".pdf,.jpg,.jpeg,.png,.heic,.webp,.doc,.docx,.txt"
                style={{ flex: 1, fontFamily: FF, fontSize: '.8125rem' }} />
              <button
                disabled={uploading || !uploadFile || !uploadTitle.trim()}
                onClick={async () => {
                  setUploading(true)
                  try {
                    let pid = patient?.id
                    if (!pid) {
                      // Lazy-create patient row just like the PMH cards do.
                      const pat = await createPatient({
                        firstName: consult.patient_first_name, lastName: consult.patient_last_name,
                        dob: consult.patient_dob, phone: consult.patient_phone,
                        email: consult.patient_email, nhi: consult.patient_nhi,
                      })
                      pid = pat?.id
                      if (pid) { await updateConsultation(id, { patient_id: pid }); setPatient(pat); setConsult(c => c ? { ...c, patient_id: pid } : c) }
                    }
                    if (!pid) throw new Error('Could not create/link patient record')
                    const doc = await uploadPatientDocument({ patientId: pid, title: uploadTitle.trim(), file: uploadFile })
                    setDocuments(docs => [doc, ...docs])
                    setUploadTitle(''); setUploadFile(null)
                  } catch (e) {
                    alert(`Upload failed: ${e.message}`)
                  } finally { setUploading(false) }
                }}
                style={{ background: TEAL, color: 'white', border: 'none', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 700, fontSize: '.8125rem', cursor: (uploading || !uploadFile || !uploadTitle.trim()) ? 'not-allowed' : 'pointer', opacity: (uploading || !uploadFile || !uploadTitle.trim()) ? .5 : 1, fontFamily: FF }}>
                {uploading ? 'Uploading…' : 'Upload'}
              </button>
            </div>
            <div style={{ fontSize: '.6875rem', color: '#9CA3AF' }}>PDF, image, or Word — max 20MB</div>
          </div>
        </div>

        {/* Patient uploads — reserved for the future patient-portal upload
            channel. Renders empty state for now so providers know it exists
            and can distinguish "patient hasn't sent anything" from "we don't
            have this feature yet". Populated once patient-side upload lands. */}
        <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
          <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.75rem' }}>
            📥 Patient uploads{patientDocs.length > 0 ? ` (${patientDocs.length})` : ''}
          </div>
          {patientDocs.length === 0 ? (
            <div style={{ fontSize: '.875rem', color: '#9CA3AF', fontStyle: 'italic' }}>No patient uploads yet</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
              {patientDocs.map(d => (
                <div key={d.id} style={{ background: '#F8FAFC', borderRadius: 10, border: '1px solid #E2E8F0', padding: '.75rem .875rem', fontSize: '.8125rem', display: 'flex', alignItems: 'center', gap: '.75rem' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 700, color: NAVY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.title}</div>
                    {d.description && <div style={{ color: '#6B7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.description}</div>}
                    <div style={{ fontSize: '.6875rem', color: '#9CA3AF', marginTop: 2 }}>
                      {d.file_name || 'file'} · {d.created_at ? new Date(d.created_at).toLocaleDateString('en-NZ') : ''}
                    </div>
                  </div>
                  <a href={d.file_url} target="_blank" rel="noopener noreferrer"
                    style={{ background: 'white', border: `1.5px solid ${TEAL}`, color: TEAL, padding: '.375rem .75rem', borderRadius: 8, textDecoration: 'none', fontWeight: 700, fontSize: '.75rem', flexShrink: 0, fontFamily: FF }}>
                    View
                  </a>
                </div>
              ))}
            </div>
          )}
        </div>
        </>
        })()}

        {/* Past Tere consultations — renders always (with a "None on record"
            empty state) so the provider always sees the section header and
            knows where prior encounters land. Previously hidden entirely on
            empty which made new patients look like their chart was missing a
            key surface. */}
        <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
          <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '1rem' }}>
            📋 Past Tere consultations{history.length > 0 ? ` (${history.length})` : ''}
          </div>
          {history.length === 0 ? (
            <div style={{ fontSize: '.875rem', color: '#9CA3AF', fontStyle: 'italic' }}>
              None on record — this is the patient's first Tere consult.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
              {history.map(c => {
                const cv = c.vitals
                const vitalsParts = cv && !cv.skipped ? [
                  cv.hr && `HR ${cv.hr}`,
                  cv.rr && `RR ${cv.rr}`,
                  cv.spo2 && `SpO₂ ${cv.spo2}%`,
                  cv.bp && `BP ${cv.bp}`,
                  cv.temperature && `T ${cv.temperature}°`,
                ].filter(Boolean) : []
                return (
                  <button key={c.id} onClick={() => setNoteModal(c)}
                    style={{ background: '#F8FAFC', borderRadius: 10, border: '1px solid #E2E8F0', padding: '.875rem 1rem', cursor: 'pointer', textAlign: 'left', fontFamily: FF, display: 'flex', alignItems: 'center', gap: '1rem', width: '100%' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: '.8125rem', fontWeight: 600, color: NAVY, marginBottom: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.chief_complaint}</div>
                      <div style={{ fontSize: '.75rem', color: '#6B7280' }}>
                        {new Date(c.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                        {c.provider_display_name ? ` · ${c.provider_display_name}` : ''}
                      </div>
                      {vitalsParts.length > 0 && (
                        <div style={{ fontSize: '.6875rem', color: '#059669', marginTop: 3, fontFamily: 'ui-monospace, Menlo, monospace', letterSpacing: '.02em' }}>
                          {vitalsParts.join(' · ')}
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 4, flexShrink: 0, alignItems: 'center' }}>
                      {c.prescription_issued && <span style={{ background: '#EFF9F9', color: TEAL, fontSize: '.625rem', fontWeight: 700, padding: '2px 6px', borderRadius: 99 }}>Rx</span>}
                      {c.referral_issued && <span style={{ background: '#F5F3FF', color: '#7C3AED', fontSize: '.625rem', fontWeight: 700, padding: '2px 6px', borderRadius: 99 }}>Xr</span>}
                      {c.notes_final && <span style={{ color: '#9CA3AF', fontSize: '.8125rem' }}>→</span>}
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {/* Radiology referrals ordered — pending / in-flight Tere-issued
            referrals (not yet reported). Filtered on the server by patient
            NHI; renders nothing if the patient has no NHI recorded. */}
        {(() => {
          const active = radReferrals.filter(r => r.referral_status !== 'result_received' && r.referral_status !== 'cancelled' && r.referral_status !== 'dna')
          return (
            <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
              <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.75rem' }}>
                📋 Radiology referrals ordered{active.length > 0 ? ` (${active.length} pending)` : ''}
              </div>
              {active.length === 0 ? (
                <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic' }}>No pending radiology referrals for this patient.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
                  {active.map(r => {
                    const urgent = r.urgency === 'urgent' || r.urgency === 'critical'
                    return (
                      <div key={r.id} style={{ background: urgent ? '#FEF2F2' : '#F8FAFC', borderRadius: 10, border: `1px solid ${urgent ? '#FECACA' : '#E2E8F0'}`, padding: '.75rem .875rem', fontSize: '.8125rem' }}>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 3 }}>
                          <span style={{ fontWeight: 700, color: NAVY }}>{r.investigation || 'Radiology referral'}</span>
                          {urgent && <span style={{ background: '#DC2626', color: 'white', fontSize: '.625rem', fontWeight: 700, padding: '1px 6px', borderRadius: 99, textTransform: 'uppercase' }}>{r.urgency}</span>}
                          <span style={{ background: '#EFF9F9', color: TEAL, fontSize: '.625rem', fontWeight: 700, padding: '1px 6px', borderRadius: 99, textTransform: 'uppercase' }}>{r.referral_status || 'pending'}</span>
                        </div>
                        {r.clinical_indication && (
                          <div style={{ color: '#374151', fontSize: '.75rem', marginBottom: 3, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>{r.clinical_indication}</div>
                        )}
                        <div style={{ color: '#6B7280', fontSize: '.6875rem' }}>
                          Ordered {new Date(r.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                          {r.provider_name ? ` · ${r.provider_name}` : ''}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
              {radReferrals.length === 0 && !patient?.nhi && (
                <div style={{ fontSize: '.6875rem', color: '#9CA3AF', marginTop: '.5rem' }}>
                  (Referral lookup uses NHI — add an NHI to the patient record to see any referrals on file.)
                </div>
              )}
            </div>
          )
        })()}

        {/* Outbound lab orders pending — Tere-issued pathology requests that
            haven't yet been resulted. Order↔result join is manual-only for
            v1 because Awanui echoes no order ID back on the ORU. */}
        {labOrders.length > 0 && (
          <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem' }}>
              <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem' }}>
                🧪 Lab orders pending ({labOrders.length})
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
              {labOrders.map(o => (
                <div key={o.id} style={{ background: '#F8FAFC', borderRadius: 10, border: '1px solid #E2E8F0', padding: '.875rem 1rem', display: 'flex', alignItems: 'center', gap: '1rem' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: '.8125rem', fontWeight: 700, color: NAVY, marginBottom: 2 }}>
                      {(o.tests || []).join(', ')}{o.tests_freetext ? ` + ${o.tests_freetext}` : ''}
                    </div>
                    <div style={{ fontSize: '.6875rem', color: '#6B7280' }}>
                      Ordered {new Date(o.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                      {' · '}
                      {o.billing_type === 'public' ? 'Public' : o.billing_type === 'acc' ? 'ACC' : 'Private'}
                      {o.provider_name ? ` · ${o.provider_name}` : ''}
                    </div>
                  </div>
                  <span style={{ background: '#FEF3C7', color: '#78350F', fontSize: '.625rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                    PENDING
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* HL7 reports on file — inbound messages filed to this patient's chart.
            Filed automatically at receive time when PID-3 NHI matches an existing
            patient (see api/_hl7-inbound.js), or manually by a provider from the
            inbox. Click a row to open the full message viewer. */}
        {hl7Reports.length > 0 && (
          <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem' }}>
              <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem' }}>
                📨 Lab & referral reports ({hl7Reports.length})
              </div>
              <button onClick={() => navigate('/clinician/inbox')}
                style={{ background: 'transparent', color: TEAL, border: 'none', fontSize: '.75rem', fontWeight: 700, cursor: 'pointer', textDecoration: 'underline' }}>
                All inbox →
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
              {hl7Reports.map(m => {
                const title = m.obr_4_service_id || m.msh_9_message_type || 'HL7 report'
                const auto = !m.filed_by_provider_id
                return (
                  <button key={m.id} onClick={() => navigate(`/clinician/inbox?id=${m.id}`)}
                    style={{ background: '#F8FAFC', borderRadius: 10, border: '1px solid #E2E8F0', padding: '.875rem 1rem', cursor: 'pointer', textAlign: 'left', fontFamily: FF, display: 'flex', alignItems: 'center', gap: '1rem', width: '100%' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: '.8125rem', fontWeight: 700, color: NAVY, marginBottom: 2, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <span>{title}</span>
                        {m.has_pdf && <span style={{ fontSize: '.75rem' }}>📄</span>}
                      </div>
                      <div style={{ fontSize: '.6875rem', color: '#6B7280' }}>
                        {new Date(m.received_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                        {m.msh_4_sending_facility ? ` · ${m.msh_4_sending_facility}` : ''}
                        {' · '}
                        {auto ? 'Auto-filed (NHI match)' : 'Filed by provider'}
                      </div>
                    </div>
                    {m.reviewed_at && (
                      <span style={{ background: '#DCFCE7', color: '#065F46', fontSize: '.625rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                        REVIEWED
                      </span>
                    )}
                    <span style={{ color: '#9CA3AF', fontSize: '.8125rem' }}>→</span>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* Imaging on file — auto-attached radiology reports (NHI-matched via Bedrock in _telnyx-inbound-fax.js).
            Renders even when empty so providers see the section exists and know where reports will appear. */}
        <div style={{ background: 'white', borderRadius: 16, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '.875rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: imaging.length > 0 ? '1rem' : 0 }}>
            <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem' }}>
              🩻 Imaging on file{imaging.length > 0 ? ` (${imaging.length})` : ''}
            </div>
            {imaging.length > 0 && (
              <button onClick={() => navigate('/clinician/reports')}
                style={{ background: 'transparent', color: TEAL, border: 'none', fontSize: '.75rem', fontWeight: 700, cursor: 'pointer', textDecoration: 'underline' }}>
                All reports →
              </button>
            )}
          </div>
          {imaging.length === 0 ? (
            <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic', marginTop: '.5rem' }}>No imaging reports on file for this patient.</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
              {imaging.map(r => {
                const urgent = r.urgency === 'critical' || r.urgency === 'urgent'
                const needsSignoff = r.status === 'matched'
                return (
                  <button key={r.id} onClick={() => navigate(`/clinician/reports?id=${r.id}`)}
                    style={{ background: urgent ? '#FEF2F2' : '#F8FAFC', borderRadius: 10, border: `1px solid ${urgent ? '#FECACA' : '#E2E8F0'}`, padding: '.875rem 1rem', cursor: 'pointer', textAlign: 'left', fontFamily: FF, display: 'flex', alignItems: 'center', gap: '1rem', width: '100%' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: '.8125rem', fontWeight: 700, color: NAVY, marginBottom: 2, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <span>{r.study_type || 'Radiology report'}{r.body_part ? ` — ${r.body_part}` : ''}</span>
                        {urgent && (
                          <span style={{ background: r.urgency === 'critical' ? '#DC2626' : '#F59E0B', color: 'white', fontSize: '.625rem', fontWeight: 700, padding: '1px 6px', borderRadius: 99, textTransform: 'uppercase', letterSpacing: '.03em' }}>
                            {r.urgency}
                          </span>
                        )}
                      </div>
                      {r.clinical_impression && (
                        <div style={{ fontSize: '.75rem', color: '#374151', marginBottom: 3, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
                          {r.clinical_impression}
                        </div>
                      )}
                      <div style={{ fontSize: '.6875rem', color: '#6B7280' }}>
                        {new Date(r.received_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                        {r.sender_name ? ` · ${r.sender_name}` : ''}
                      </div>
                    </div>
                    <div style={{ flexShrink: 0, display: 'flex', gap: 6, alignItems: 'center' }}>
                      {needsSignoff && (
                        <span style={{ background: '#FEF3C7', color: '#78350F', fontSize: '.625rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                          NEEDS SIGN-OFF
                        </span>
                      )}
                      {r.status === 'reviewed' && (
                        <span style={{ background: '#DCFCE7', color: '#065F46', fontSize: '.625rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                          REVIEWED
                        </span>
                      )}
                      {r.patient_notified_at && (
                        <span title={`Notified ${new Date(r.patient_notified_at).toLocaleString('en-NZ')}${r.patient_notified_method ? ` via ${r.patient_notified_method.replace('_', ' ')}` : ''}`}
                          style={{ background: '#E0F2FE', color: '#075985', fontSize: '.625rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                          ✓ NOTIFIED
                        </span>
                      )}
                      <span style={{ color: '#9CA3AF', fontSize: '.8125rem' }}>→</span>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {/* Note detail modal */}
        {noteModal && (() => {
          let parsed = null
          try { parsed = typeof noteModal.notes_final === 'string' ? JSON.parse(noteModal.notes_final) : noteModal.notes_final } catch {}
          const actions = parsed?.actions || []
          const rxItems = actions.filter(a => a.type === 'prescription')
          const xrItems = actions.filter(a => a.type === 'radiology')
          const s = parsed?.sections || {}
          return (
            <div style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.7)', zIndex: 1000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
              onClick={e => { if (e.target === e.currentTarget) setNoteModal(null) }}>
              <div style={{ background: 'white', borderRadius: '20px 20px 0 0', width: '100%', maxWidth: 640, maxHeight: '90dvh', display: 'flex', flexDirection: 'column' }}>
                {/* Modal header */}
                <div style={{ padding: '1.25rem 1.25rem .75rem', borderBottom: '1px solid #E2E8F0', flexShrink: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '1rem' }}>
                    <div>
                      <div style={{ fontSize: '.75rem', color: '#6B7280', marginBottom: '.25rem' }}>
                        {new Date(noteModal.created_at).toLocaleDateString('en-NZ', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' })}
                        {noteModal.provider_display_name ? ` · ${noteModal.provider_display_name}` : ''}
                      </div>
                      <div style={{ fontWeight: 700, color: NAVY, fontSize: '1rem', lineHeight: 1.4 }}>{noteModal.chief_complaint}</div>
                    </div>
                    <button onClick={() => setNoteModal(null)} style={{ background: '#F3F4F6', border: 'none', borderRadius: 99, width: 32, height: 32, cursor: 'pointer', fontSize: '1rem', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>✕</button>
                  </div>
                  {/* Rx / Xr badges */}
                  {(rxItems.length > 0 || xrItems.length > 0) && (
                    <div style={{ display: 'flex', gap: 6, marginTop: '.75rem', flexWrap: 'wrap' }}>
                      {rxItems.map((rx, i) => (
                        <span key={i} style={{ background: '#EFF9F9', color: TEAL, fontSize: '.75rem', fontWeight: 700, padding: '3px 10px', borderRadius: 99 }}>
                          Rx: {rx.medication || rx.drug || rx.name || 'Prescription'}
                        </span>
                      ))}
                      {xrItems.map((xr, i) => (
                        <span key={i} style={{ background: '#F5F3FF', color: '#7C3AED', fontSize: '.75rem', fontWeight: 700, padding: '3px 10px', borderRadius: 99 }}>
                          Xr: {xr.type_of_scan || xr.body_part || xr.name || 'Radiology'}
                        </span>
                      ))}
                    </div>
                  )}
                  {/* Outcome + work capacity */}
                  {parsed?.outcome && (
                    <div style={{ display: 'flex', gap: 6, marginTop: rxItems.length || xrItems.length ? '.375rem' : '.75rem', flexWrap: 'wrap' }}>
                      <span style={{ background: '#F0FDF4', color: '#059669', fontSize: '.75rem', fontWeight: 600, padding: '3px 10px', borderRadius: 99 }}>
                        {parsed.outcome.replace(/_/g, ' ')}
                      </span>
                      {parsed.workCapacity && parsed.workCapacity !== 'fit' && (
                        <span style={{ background: '#FEF3C7', color: '#D97706', fontSize: '.75rem', fontWeight: 600, padding: '3px 10px', borderRadius: 99 }}>
                          {parsed.workCapacity}
                        </span>
                      )}
                    </div>
                  )}
                </div>
                {/* Modal body — scrollable */}
                <div style={{ overflowY: 'auto', padding: '1rem 1.25rem 2rem', flex: 1 }}>
                  {parsed?.noteText ? (
                    <div style={{ fontSize: '.875rem', color: '#374151', lineHeight: 1.7, whiteSpace: 'pre-wrap' }}>{parsed.noteText}</div>
                  ) : parsed ? (
                    [
                      { key: 'presentingHistory', label: 'Presenting history' },
                      { key: 'mdm', label: 'Medical decision making' },
                      { key: 'plan', label: 'Plan' },
                      { key: 'socialHistory', label: 'Social history' },
                    ].filter(({ key }) => s[key]).map(({ key, label }) => (
                      <div key={key} style={{ marginBottom: '1rem' }}>
                        <div style={{ fontSize: '.6875rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', color: '#9CA3AF', marginBottom: '.375rem' }}>{label}</div>
                        <div style={{ fontSize: '.875rem', color: '#374151', lineHeight: 1.7, whiteSpace: 'pre-wrap' }}>{s[key]}</div>
                      </div>
                    ))
                  ) : noteModal.notes_final ? (
                    <div style={{ fontSize: '.875rem', color: '#374151', lineHeight: 1.7, whiteSpace: 'pre-wrap' }}>{noteModal.notes_final}</div>
                  ) : (
                    <div style={{ color: '#9CA3AF', fontStyle: 'italic', textAlign: 'center', padding: '2rem' }}>No finalised notes for this visit</div>
                  )}
                </div>
              </div>
            </div>
          )
        })()}

        {/* ── Internal notes ─────────────────────────────────────────────
            Visually and semantically separated from the patient's clinical
            record above. These are Tere's internal working notes (cross-consult
            reminders, scheduling / billing context) and are NOT part of the
            patient's health record. On a HIPC information request we release
            the clinical record above; internal notes are subject to a
            separate assessment. */}
        {(() => {
          async function saveNote(field, value) {
            setSavingEdit(true)
            try {
              let pat = patient
              if (!pat) {
                pat = await createPatient({
                  firstName: consult.patient_first_name,
                  lastName: consult.patient_last_name,
                  dob: consult.patient_dob,
                  phone: consult.patient_phone,
                  email: consult.patient_email,
                  nhi: consult.patient_nhi,
                })
                if (pat?.id) {
                  await updateConsultation(id, { patient_id: pat.id })
                  setConsult(c => c ? { ...c, patient_id: pat.id } : c)
                }
              }
              if (!pat?.id) throw new Error('Could not create/link patient record')
              await updatePatient(pat.id, { [field]: value })
              setPatient(p => ({ ...(p || pat), [field]: value }))
            } catch (e) {
              console.error('[internal-notes] save failed:', e?.message)
            }
            setSavingEdit(false)
            setEditField(null)
          }
          function NoteCard({ fieldKey, label, bg, borderColor, value }) {
            const isEditing = editField === fieldKey
            return (
              <div style={{ background: bg, borderRadius: 12, border: `1px solid ${borderColor}`, padding: '1rem 1.15rem', marginBottom: '.625rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '.5rem' }}>
                  <div style={{ fontWeight: 700, color: NAVY, fontSize: '.875rem' }}>{label}</div>
                  <button onClick={() => { setEditField(isEditing ? null : fieldKey); setEditValue(value || '') }}
                    style={{ background: 'none', border: 'none', color: TEAL, fontSize: '.75rem', fontWeight: 600, cursor: 'pointer', fontFamily: FF }}>
                    {isEditing ? 'Cancel' : 'Edit'}
                  </button>
                </div>
                {isEditing ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <textarea value={editValue} onChange={e => setEditValue(e.target.value)} rows={4}
                      style={{ width: '100%', padding: '.5rem .625rem', border: '1.5px solid #D1D5DB', borderRadius: 8, fontFamily: FF, fontSize: '.875rem', resize: 'vertical', boxSizing: 'border-box' }} />
                    <button onClick={() => saveNote(fieldKey, editValue)} disabled={savingEdit}
                      style={{ alignSelf: 'flex-end', background: TEAL, color: 'white', border: 'none', borderRadius: 8, padding: '6px 14px', fontWeight: 700, fontSize: '.8125rem', cursor: 'pointer', fontFamily: FF, opacity: savingEdit ? .6 : 1 }}>
                      {savingEdit ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                ) : (
                  <div style={{ fontSize: '.875rem', color: NAVY, lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{value || <span style={{ color: '#9CA3AF', fontStyle: 'italic' }}>None recorded</span>}</div>
                )}
              </div>
            )
          }
          return (
            <>
              {/* Divider band — deliberately different visual language
                  from the clinical cards above so it reads as "different
                  thing" rather than "another card". */}
              <div style={{ margin: '2rem 0 1rem', display: 'flex', alignItems: 'center', gap: '.75rem' }}>
                <div style={{ flex: 1, height: 1, background: '#CBD5E1' }} />
                <div style={{ fontSize: '.6875rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.08em', color: '#64748B' }}>Internal notes · not part of patient record</div>
                <div style={{ flex: 1, height: 1, background: '#CBD5E1' }} />
              </div>
              <div style={{ background: '#F1F5F9', borderRadius: 14, border: '1px dashed #94A3B8', padding: '1rem 1.15rem 1.15rem', marginBottom: '.875rem' }}>
                <div style={{ fontSize: '.75rem', color: '#475569', lineHeight: 1.5, marginBottom: '.75rem' }}>
                  These notes are for Tere internal use (cross-consult reminders, scheduling / billing context, provider handover). They are not surfaced to the patient, and are subject to a separate release assessment on any HIPC information request.
                </div>
                <NoteCard fieldKey="doctor_notes" label="🩺 Doctor notes (cross-consult)" bg="white" borderColor="#A7D4D8" value={patient?.doctor_notes} />
                <NoteCard fieldKey="admin_notes" label="🗒️ Admin notes (scheduling / billing)" bg="white" borderColor="#CBD5E1" value={patient?.admin_notes} />
              </div>
            </>
          )
        })()}
      </div>
      </div>

      {/* Snapshot summary — Epic-style one-pager modal, triggered from the
          Access history button row. Download PDF goes through
          /api/patient-snapshot-pdf (audit + watermark + 7y retention). */}
      {snapshotOpen && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setSnapshotOpen(false)}
          style={{
            position: 'fixed', inset: 0, zIndex: 100,
            background: 'rgba(13,43,69,.55)',
            display: 'flex', alignItems: 'flex-start', justifyContent: 'center',
            padding: '2rem 1rem', overflowY: 'auto',
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{ width: '100%', maxWidth: 1100, background: 'white', borderRadius: 14, boxShadow: '0 20px 50px rgba(13,43,69,.25)' }}
          >
            <SnapshotSummary
              patient={{
                id: consult?.patient_id,
                first_name: consult?.patient_first_name,
                last_name: consult?.patient_last_name,
                dob: consult?.patient_dob,
                sex: consult?.patient_sex,
                nhi: consult?.patient_nhi,
                phone: consult?.patient_phone,
                email: consult?.patient_email,
                patient_location: consult?.patient_location,
                gp_name: consult?.gp_name,
                gp_email: consult?.gp_email,
                pharmacy: consult?.pharmacy_name,
                deceased: !!nhiCheck?.deceased,
              }}
              activeAllergies={allergens.filter(a => a.is_active !== false).map(a => ({
                name: a.allergen, severity: a.reaction_severity, reaction: a.reaction,
              }))}
              activeConditions={conditions.filter(c => c.status === 'active' || !c.status).map(c => ({
                code: c.icd10_code, name: c.condition, onset_date: c.onset_date, severity: null,
              }))}
              activeMedications={medications.filter(m => m.is_active !== false).map(m => ({
                name: m.drug, dose: m.dose, frequency: m.frequency, started_at: m.started_date,
              }))}
              recentEncounters={(history || []).slice(0, 5).map(h => ({
                id: h.id,
                created_at: h.created_at,
                chief_complaint: h.chief_complaint,
                provider_name: h.provider_name,
                disposition: h.disposition,
              }))}
              overdueRecalls={[]}
              latestVitals={(() => {
                const v = consult?.vitals || {}
                const bp = typeof v.bp === 'string' ? v.bp.split('/') : []
                return {
                  hr: v.hr,
                  bp_sys: v.bp_sys || (bp[0] ? Number(bp[0]) : undefined),
                  bp_dia: v.bp_dia || (bp[1] ? Number(bp[1]) : undefined),
                  spo2: v.spo2,
                  temp: v.temp,
                  bmi: v.bmi,
                  captured_at: consult?.vitals_captured_at || consult?.created_at,
                }
              })()}
              onDownloadPdf={() => consult?.patient_id && downloadSnapshotPdf(
                consult.patient_id,
                `${consult?.patient_first_name || ''} ${consult?.patient_last_name || ''}`.trim(),
              )}
            />
            <div style={{ padding: '0 1.5rem 1.5rem', textAlign: 'right' }}>
              <button onClick={() => setSnapshotOpen(false)} style={{ background: 'white', border: '1px solid #E2E8F0', color: NAVY, padding: '6px 14px', borderRadius: 6, fontFamily: FF, fontSize: '.8125rem', fontWeight: 700, cursor: 'pointer' }}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* Bottom action bar — three-button encounter workflow.
          Call → server checks patient heartbeat → LiveKit if online, phone bridge if not.
          No Answer → increment counter (feeds no-show flow).
          Complete Encounter → transition to notes; only path that closes the encounter.
          Rendered whenever the consult isn't a message consult (message has its own UI
          below), including after the encounter is completed — the bar must be static so
          providers don't lose access to actions on reload or status transitions. */}
      {!isMessage && (
        <div style={{ position: 'fixed', bottom: 0, left: 0, right: 0, background: 'white', borderTop: '1px solid #E2E8F0', padding: '1rem', paddingBottom: 'calc(1rem + env(safe-area-inset-bottom))', display: 'flex', flexDirection: 'column', gap: '.5rem', maxWidth: 640, margin: '0 auto' }}>
          {callStarting && (
            <div style={{ background:'#F0F9FF', border:'1px solid #7DD3FC', color:'#075985', borderRadius:8, padding:'.6rem .75rem', fontSize:'.85rem', fontFamily:FF, display:'flex', alignItems:'center', gap:8 }}>
              <span style={{ display:'inline-block', width:14, height:14, border:'2px solid #7DD3FC', borderTopColor:'#075985', borderRadius:'50%', animation:'tere-spin 0.7s linear infinite' }} />
              Starting call…
              <style>{`@keyframes tere-spin { to { transform: rotate(360deg); } }`}</style>
            </div>
          )}
          {callError && (
            <div style={{ background:'#FEE2E2', border:'1px solid #FCA5A5', color:'#991B1B', borderRadius:8, padding:'.6rem .75rem', fontSize:'.85rem', fontFamily:FF }}>
              {callError} <button onClick={() => setCallError(null)} style={{ background:'none', border:'none', color:'#991B1B', fontWeight:700, cursor:'pointer', marginLeft:8 }}>Dismiss</button>
            </div>
          )}
          <div data-tere-encounter-actions>
          <EncounterActionBar
            consultationId={id}
            consult={consult}
            // IN-3589 Round 3: remind the provider to verify the HNZ NHI
            // candidate against the patient on the call before closing.
            // Pending = the consult/patient has an NHI (or a server-stashed
            // candidate from a provider-initiated $match) and the clinician
            // hasn't yet ticked the 4-field compare.
            nhiVerificationPending={Boolean(
              nhiCheck?.verification &&
              !nhiCheck.verification.nhi_verified_at &&
              (consult.patient_nhi || nhiCheck?.hnz || nhiCheck.verification.nhi_candidate)
            )}
            onJumpToVerify={() => {
              const el = document.querySelector('[data-tere-nhi-verify-card]')
              if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
            }}
            onCall={async (channel) => {
              setCallError(null)
              // DO NOT call unlock() here. It PATCHes status='waiting' +
              // provider_id=null — the OPPOSITE of what we want. Previously
              // it was fire-and-forget "to keep click→ring latency down",
              // but the async PATCH races initiate-call and can land AFTER
              // it, silently reverting status back to 'waiting'. Result:
              // provider poll never sees in_progress → popup never mounts →
              // no video. We're claiming the patient by pressing Call, so
              // the lock is being upgraded to in_progress, not released.
              // Also clear the local lock ref so unmount cleanup doesn't
              // fire an unlock after Call succeeds.
              lockedRef.current = false
              // Practice consults now run the real LiveKit pipeline (dropped
              // the fake overlay path 2026-11-02) so the scribe agent can
              // transcribe against the provider's mic in sandbox. See
              // _initiate-call.js practice-video branch.
              // Presence gate (patient-presence modal). Only for the Video
              // path: if the patient isn't actually in the waiting room right
              // now, don't let a video call ring an empty tab. Modal offers
              // SMS link / phone fallback / cancel. Phone channel bypasses
              // the gate because SIP dials the phone directly, no browser
              // tab required. See src/lib/patientPresence.js for the rules.
              //
              // Re-fetch the consult row first (2026-11-21 fix): the cached
              // `consult` state came from the queue payload at chart-open
              // and can be 30-60+ seconds old by the time the provider
              // clicks Video. Justin was marked offline while actually in
              // the room because of that stale read. A single refetch here
              // + the widened 120s threshold in patientPresence.js close
              // the gap. On network error we fall back to the cached row.
              if (channel !== 'phone' && !consult?.is_practice) {
                let liveConsult = consult
                try {
                  const fresh = await getConsultation(id)
                  if (fresh) liveConsult = fresh
                } catch (e) {
                  console.warn('[ClinicianPatient] presence refetch failed, using cached row:', e?.message)
                }
                const presence = getPatientPresence(liveConsult)
                if (presence.status !== 'in_waiting_room') {
                  setShowPresenceGate(true)
                  return
                }
              }
              // Channel is now an explicit provider choice (2026-09-28: split
              // one "Call" button into "🎥 Video" + "📞 Phone"). Video →
              // LiveKit only; Phone → forcePhone at click time so SIP dials
              // the patient immediately, no 15s video wait.
              // Show "Starting call…" instantly so the provider gets visual
              // feedback during the ~1-2s /api/initiate-call round-trip
              // (Supabase fetch + status PATCH + LiveKit token). Cleared on
              // success (widget mount takes over) or failure (error banner).
              setCallStarting(true)
              const body = { consultationId: id, providerId, providerName: displayName, forcePhone: channel === 'phone' }
              try {
                const r = await apiFetch('/api/initiate-call', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(body),
                })
                if (!r.ok) {
                  const err = await r.json().catch(() => ({}))
                  setCallStarting(false)
                  setCallError(`Call could not start: ${err.error || `HTTP ${r.status}`}`)
                  return
                }
              } catch (e) {
                setCallStarting(false)
                setCallError(`Call could not start: ${e.message}`)
                return
              }
              // Mount ProviderConsult in popupMode instead of navigating.
              // Locked to this page: leaving unmounts the popup and ends
              // the session (endCall runs on LiveKit disconnect).
              setCallStarting(false)
              setActiveCall({ channel, startedAt: Date.now() })
            }}
            onComplete={() => {
              console.log('[complete-debug] static bar onComplete fired', { id, hasActiveCall: !!activeCall, consultStatus: consult?.status })
              // Static-bar Complete Encounter: open the notes popup here on
              // the patient page instead of navigating to /provider/notes/:id.
              // If a call is still active, tear it down first — otherwise the
              // LiveKit widget keeps playing behind the notes modal (2 videos
              // still with srcObject, "End call" still visible). The in-call
              // widget path already handles this via onEnd, but the static bar
              // bypasses that and can leave the room hot.
              //
              // Also fire /api/end-call to kick the SIP leg — a Phone call
              // leaves the patient's phone ringing on LiveKit's SIP trunk
              // until something explicitly removes the sip-patient-*
              // participant from the room. Fire-and-forget; the widget
              // unmount handles the provider side.
              if (activeCall) {
                apiFetch('/api/end-call', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ consultationId: id }),
                }).catch(() => {})
                setActiveCall(null)
              }
              clearErmsPending()
              setActiveNotes({ actions: [], transcript: '', callNotes: '' })
            }}
            onNoAnswer={async (res) => {
              // Server dismisses the patient after the 3rd no-answer. On dismiss:
              // release the lock, alert the provider (so they know the SMS fired
              // and the patient is out of their queue), and return to the queue.
              if (res?.dismissed) {
                await unlock()
                const msg = res.smsSent
                  ? "Patient dismissed after 3 no-answer attempts. They've been texted an invitation to start a new consult."
                  : "Patient dismissed after 3 no-answer attempts. SMS was NOT sent (no phone number on file or delivery failed). Follow up manually if needed."
                alert(msg)
                navigate('/provider')
              }
            }}
          />
          </div>
          <button onClick={async () => { await unlock(); navigate('/provider') }} style={{ background: 'white', border: '1.5px solid #D1D5DB', color: '#6B7280', borderRadius: 10, padding: '.6rem', fontWeight: 600, fontSize: '.85rem', cursor: 'pointer', fontFamily: FF }}>
            ← Back to queue
          </button>
        </div>
      )}

      {/* Message consultation — open in full notes view */}
      {isCallable && isMessage && (
        <div style={{ position: 'fixed', bottom: 0, left: 0, right: 0, background: 'white', borderTop: '1px solid #E2E8F0', padding: '1rem', paddingBottom: 'calc(1rem + env(safe-area-inset-bottom))', maxWidth: 640, margin: '0 auto' }}>
          <div style={{ display: 'flex', gap: '.75rem' }}>
            <button onClick={async () => { await unlock(); navigate('/provider') }} style={{ background: 'white', border: '1.5px solid #D1D5DB', color: '#6B7280', borderRadius: 12, padding: '12px 16px', fontWeight: 600, fontSize: '.9375rem', cursor: 'pointer', fontFamily: FF }}>
              ← Back
            </button>
            <button
              onClick={() => navigate(`/provider/notes/${id}`)}
              style={{ flex: 1, background: TEAL, color: 'white', border: 'none', borderRadius: 12, padding: '12px', fontWeight: 700, fontSize: '1rem', cursor: 'pointer', fontFamily: FF, minHeight: 56 }}
            >
              💬 Review &amp; respond
            </button>
          </div>
        </div>
      )}

      {/* Patient-presence gate. Opens when the provider clicked Video on a
          row where the patient isn't actually in the waiting room. State-
          driven: Ready > Text > Wait > Ready. onPatientJoined only flashes a
          toast now - the modal transitions to State 4 and the provider
          explicitly clicks Start video, so there's no auto-close race with
          the LiveKit token round-trip. */}
      {showPresenceGate && (
        <PatientPresenceGateModal
          consult={consult}
          providerId={providerId}
          providerName={displayName}
          onClose={() => setShowPresenceGate(false)}
          onStartVideo={async () => {
            setShowPresenceGate(false)
            // Same path as the regular Video button: show "Starting call..."
            // instantly, hit /api/initiate-call, mount the popup widget on
            // success. The modal only reaches State 1 / State 4 (Start video)
            // when presence.status === 'in_waiting_room', so the ring-empty-
            // tab failure mode this gate exists to prevent cannot happen here.
            lockedRef.current = false
            setCallError(null)
            setCallStarting(true)
            try {
              const r = await apiFetch('/api/initiate-call', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ consultationId: id, providerId, providerName: displayName, forcePhone: false }),
              })
              if (!r.ok) {
                const err = await r.json().catch(() => ({}))
                setCallStarting(false)
                setCallError(`Call could not start: ${err.error || `HTTP ${r.status}`}`)
                return
              }
            } catch (e) {
              setCallStarting(false)
              setCallError(`Call could not start: ${e.message}`)
              return
            }
            setCallStarting(false)
            setActiveCall({ channel: 'video', startedAt: Date.now() })
          }}
          onPatientJoined={() => {
            // Modal stays open; just surface the "they're here" toast so the
            // provider notices if they're glancing at another tab. The
            // provider clicks Start video from State 4 themselves.
            setPresenceToast('Patient is now in waiting room, ready for video')
            setTimeout(() => setPresenceToast(null), 3500)
          }}
          onPhoneFallback={() => {
            setShowPresenceGate(false)
            // Server already flipped status=in_progress inside initiate-call
            // with forcePhone:true and dialled the SIP participant. Mount the
            // call widget in popupMode so the provider sees the live call
            // surface, same as the normal Phone button path.
            setActiveCall({ channel: 'phone', startedAt: Date.now() })
          }}
        />
      )}

      {/* Transient toast - presence modal auto-closed because patient joined,
          or SMS send completed. 3.5s auto-dismiss handled by setTimeout above. */}
      {presenceToast && (
        <div style={{
          position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)',
          background: '#065F46', color: 'white', padding: '.75rem 1.1rem', borderRadius: 99,
          fontFamily: FF, fontWeight: 700, fontSize: '.875rem', zIndex: 1300,
          boxShadow: '0 8px 24px rgba(0,0,0,.25)',
        }}>
          {presenceToast}
        </div>
      )}
    </div>
  )
}
