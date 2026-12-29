import React, { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate, useParams, useLocation } from 'react-router-dom'
import { getConsultation, getChatMessages, subscribeToChatMessages, sendChatMessage, updateConsultation } from '../../lib/supabase'
import { apiFetch } from '../../lib/api'
import { ACC_PATIENT_CONTRIBUTION_CENTS } from '../../lib/consultationType'
import { PrescribeModal, XrayModal, MedCertModal, LabsModal } from '../../components/clinician/ClinicalActionModals'
import ConvertToAccModal from '../../components/clinician/ConvertToAccModal'
import ConfirmAccModal from '../../components/clinician/ConfirmAccModal'
import AccIcd10Picker from '../../components/clinician/AccIcd10Picker'
import { isNZ } from '../../lib/region'
import { SAFETY_NET_TEMPLATES, SAFETY_NET_MIN_CHARS } from '../../lib/safetyNettingTemplates'
import { abnormalVitals, INTERPRETATION_STATUSES, interpretationSentence } from '../../lib/vitalsAbnormal'
import { getRrDisplay } from '../../lib/rrDisplay'

// Continuity-of-care GP autocomplete — hits /api/gp-directory as provider
// types. Selecting a GP fills name+practice+email in one click; selecting
// a practice fills just practice+email (patients often know their clinic
// but not their specific GP). Falls back to plain typed value if no
// directory hit (rural GPs not yet in the seeded roster still work).
function GpDirectoryPicker({ value, onChange, onSelect, onSelectPractice, placeholder }) {
  const [open,        setOpen]        = useState(false)
  const [loading,     setLoading]     = useState(false)
  const [providers,   setProviders]   = useState([])
  const [practices,   setPractices]   = useState([])
  const timerRef = useRef(null)
  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    const q = String(value || '').trim()
    if (q.length < 2) { setProviders([]); setPractices([]); return }
    setLoading(true)
    timerRef.current = setTimeout(async () => {
      try {
        const r = await apiFetch(`/api/gp-directory?q=${encodeURIComponent(q)}`)
        const body = await r.json().catch(() => ({}))
        setProviders(Array.isArray(body.providers) ? body.providers : [])
        setPractices(Array.isArray(body.practices) ? body.practices : [])
      } catch { setProviders([]); setPractices([]) }
      setLoading(false)
    }, 250)
    return () => clearTimeout(timerRef.current)
  }, [value])
  return (
    <div style={{ position:'relative' }}>
      <input
        value={value || ''}
        onChange={e => { onChange(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        placeholder={placeholder}
        style={{ padding:'.5rem .75rem', border:'1px solid #E2E8F0', borderRadius:6, fontSize:'.8125rem', width:'100%', boxSizing:'border-box' }} />
      {open && (loading || providers.length > 0 || practices.length > 0 || String(value || '').trim().length >= 2) && (
        <div style={{ position:'absolute', top:'100%', left:0, right:0, marginTop:2, background:'white', border:'1px solid #E2E8F0', borderRadius:6, boxShadow:'0 4px 14px rgba(0,0,0,0.10)', zIndex:100, maxHeight:320, overflowY:'auto' }}>
          {loading && providers.length === 0 && practices.length === 0 && (
            <div style={{ padding:'.5rem .75rem', color:'#6B7280', fontSize:'.8125rem' }}>Searching…</div>
          )}
          {providers.length > 0 && (
            <div style={{ padding:'.35rem .75rem', fontSize:'.6875rem', fontWeight:700, color:'#9CA3AF', textTransform:'uppercase', letterSpacing:'.5px', background:'#F9FAFB', borderBottom:'1px solid #F1F5F9' }}>GPs</div>
          )}
          {providers.map(p => (
            <div
              key={p.id}
              onMouseDown={(e) => { e.preventDefault(); onSelect(p); setOpen(false) }}
              style={{ padding:'.55rem .75rem', fontSize:'.8125rem', cursor:'pointer', borderBottom:'1px solid #F1F5F9', lineHeight:1.4 }}
            >
              <div style={{ fontWeight:600, color:'#0D2B45' }}>{p.title} {p.given_name} {p.family_name}</div>
              {p.practice && (
                <div style={{ fontSize:'.75rem', color:'#6B7280' }}>{p.practice.name}{p.practice.email ? ` · ${p.practice.email}` : ''}</div>
              )}
            </div>
          ))}
          {/* Practices — patients often know their clinic but not their
              specific GP. Clicking a practice fills practice+email and
              leaves the GP name field blank for the provider to fill in
              (or leave as "GP at Renwick Medical Centre" for the letter). */}
          {practices.length > 0 && (
            <div style={{ padding:'.35rem .75rem', fontSize:'.6875rem', fontWeight:700, color:'#9CA3AF', textTransform:'uppercase', letterSpacing:'.5px', background:'#F9FAFB', borderBottom:'1px solid #F1F5F9', borderTop: providers.length > 0 ? '1px solid #E2E8F0' : 'none' }}>Practices</div>
          )}
          {practices.map(p => (
            <div
              key={p.id}
              onMouseDown={(e) => { e.preventDefault(); onSelectPractice && onSelectPractice(p); setOpen(false) }}
              style={{ padding:'.55rem .75rem', fontSize:'.8125rem', cursor:'pointer', borderBottom:'1px solid #F1F5F9', lineHeight:1.4 }}
            >
              <div style={{ fontWeight:600, color:'#0D2B45' }}>🏥 {p.name}</div>
              <div style={{ fontSize:'.75rem', color:'#6B7280' }}>{p.email}{p.address ? ` · ${p.address}` : ''}</div>
            </div>
          ))}
          {/* Escape hatch — always offer to keep the typed name for GPs
              not yet in the seeded directory. Mirrors the address picker
              behaviour so providers never feel stuck. */}
          {!loading && String(value || '').trim().length >= 2 && (
            <div
              onMouseDown={(e) => { e.preventDefault(); setOpen(false) }}
              style={{ padding:'.55rem .75rem', fontSize:'.8125rem', cursor:'pointer', background:'#F0F9FA', color:'#0B6E76', lineHeight:1.4, fontWeight:600, borderTop: (providers.length > 0 || practices.length > 0) ? '1px solid #E2E8F0' : 'none' }}
            >
              ✓ Use what I typed: <span style={{ fontWeight:400 }}>“{value}”</span>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', fontWeight:400, marginTop:2 }}>Fill practice + email manually below</div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const FF    = 'Plus Jakarta Sans, sans-serif'
const TEAL  = '#0B6E76'
const NAVY  = '#0D2B45'
const GREEN = '#059669'

// Common ACC injury read codes for NZ urgent care. Expanded 2026-12-28
// (Patrick) from 15 → 55 entries covering head/neck/trunk/upper/lower limb
// wounds + sprains + fractures + burns + eye/finger injuries. Provider can
// filter this list by typing in the search box above the picker. Non-ACC
// codes (UTI/URTI/chest pain etc.) removed — this picker is behind the
// isAcc gate, so only injury-shaped codes belong here.
const ACC_READ_CODES = [
  // Head / face / eye
  { code:'S000', label:'Superficial injury of scalp' },
  { code:'S010', label:'Open wound of scalp' },
  { code:'S019', label:'Open wound of head, part unspecified' },
  { code:'S020', label:'Fracture of vault of skull' },
  { code:'S061', label:'Concussion / traumatic brain injury (closed)' },
  { code:'F29',  label:'Eye injury (foreign body / corneal abrasion)' },
  // Neck / back
  { code:'S130', label:'Neck sprain / whiplash' },
  { code:'S230', label:'Thoracic spine sprain' },
  { code:'S330', label:'Lumbar / low back sprain' },
  { code:'A84',  label:'Back pain (non-injury — use only if ACC-eligible)' },
  // Shoulder / upper arm
  { code:'S430', label:'Shoulder sprain / rotator cuff strain' },
  { code:'S420', label:'Fracture of clavicle' },
  { code:'S423', label:'Fracture of shaft of humerus' },
  // Elbow / forearm
  { code:'S530', label:'Elbow sprain' },
  { code:'S520', label:'Fracture of upper end of radius' },
  { code:'S525', label:'Fracture of lower end of radius (Colles / Smith)' },
  { code:'S517', label:'Open wound of forearm' },
  // Wrist / hand
  { code:'S630', label:'Wrist sprain' },
  { code:'S20',  label:'Superficial wrist injury (legacy)' },
  { code:'S610', label:'Open wound of finger (no nail damage)' },
  { code:'S611', label:'Open wound of finger (with nail damage)' },
  { code:'S619', label:'Open wound of wrist and hand, unspecified' },
  { code:'S617', label:'Multiple open wounds of wrist and hand' },
  { code:'S620', label:'Fracture of scaphoid' },
  { code:'S626', label:'Fracture of other finger' },
  { code:'S60',  label:'Finger injury (legacy)' },
  // Trunk / abdomen
  { code:'S219', label:'Open wound of thorax, unspecified' },
  { code:'S311', label:'Open wound of abdominal wall' },
  // Hip / thigh
  { code:'S720', label:'Fracture of neck of femur' },
  { code:'S763', label:'Hamstring strain' },
  // Knee / leg
  { code:'S830', label:'Knee sprain (MCL/LCL)' },
  { code:'S832', label:'Meniscus tear' },
  { code:'S835', label:'ACL / PCL sprain' },
  { code:'S829', label:'Fracture of lower leg, unspecified' },
  { code:'S814', label:'Open wound of lower leg' },
  // Ankle / foot
  { code:'S930', label:'Dislocation of ankle' },
  { code:'S934', label:'Ankle sprain (lateral ligament)' },
  { code:'S932', label:'Rupture of ligaments at ankle and foot' },
  { code:'S30',  label:'Ankle sprain (legacy)' },
  { code:'S39',  label:'Other ankle injury (legacy)' },
  { code:'S921', label:'Fracture of other tarsal bone' },
  { code:'S927', label:'Multiple fractures of foot' },
  { code:'S912', label:'Open wound of toe' },
  // Soft tissue / generic
  { code:'M13',  label:'Laceration (generic / site unspecified)' },
  { code:'M10',  label:'Contusion / bruise' },
  { code:'T14',  label:'Burn, site unspecified' },
  { code:'T140', label:'Superficial injury of unspecified body region' },
  { code:'T141', label:'Open wound of unspecified body region' },
  { code:'T142', label:'Fracture of unspecified body region' },
  { code:'T143', label:'Dislocation / sprain of unspecified body region' },
  // Dental / mouth
  { code:'S037', label:'Dental injury / knocked tooth' },
]

const OUTCOMES = [
  { value:'discharged',        label:'Discharged' },
  { value:'prescription_only', label:'Prescription only' },
  { value:'acc_lodged',        label:'ACC claim lodged' },
  { value:'referred_gp',       label:'Referred to GP' },
  { value:'referred_ed',       label:'Referred to ED' },
  { value:'follow_up',         label:'Follow-up arranged' },
  { value:'watchful_waiting',  label:'Watchful waiting' },
  { value:'async_response',    label:'Message response sent' },
]

function getSaved() {
  try {
    const s = localStorage.getItem('tere_device')
    if (!s) return null
    const d = JSON.parse(s)
    if (!d.savedAt || Date.now() - d.savedAt > 30 * 86400000) { localStorage.removeItem('tere_device'); return null }
    return d
  } catch { return null }
}

function restoreDevice(d) {
  const keys = ['providerId','providerDisplayName','providerIsAdmin','providerIsProvider','providerIsSupervisor','providerIsBillingAdmin','providerCanPrescribe','providerCanRefer','providerCanAcc','providerRequiresSupervision','providerColor','prescriberNumber','providerCpn']
  sessionStorage.setItem('clinicianAuth', 'true')
  keys.forEach(k => { if (d[k]) sessionStorage.setItem(k, d[k]) })
}

function formatDeadline(iso) {
  if (!iso) return ''
  const TZ = 'Pacific/Auckland'
  const d  = new Date(iso)
  const t  = d.toLocaleTimeString('en-NZ', { timeZone: TZ, hour: '2-digit', minute: '2-digit' })
  const dlDay  = d.toLocaleDateString('en-CA', { timeZone: TZ })
  const nowDay = new Date().toLocaleDateString('en-CA', { timeZone: TZ })
  const tomDay = new Date(Date.now() + 86400000).toLocaleDateString('en-CA', { timeZone: TZ })
  if (dlDay === nowDay) return `by ${t} today`
  if (dlDay === tomDay) return `by ${t} tomorrow`
  return `by ${t} ${d.toLocaleDateString('en-NZ', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' })}`
}

function buildNZNote(data, consult, actions) {
  const consultDate = consult?.created_at
    ? new Date(consult.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Pacific/Auckland' })
    : ''
  const consultType  = consult?.consultation_type || 'video'
  const typeLabel    = consultType === 'phone' ? 'Phone' : consultType === 'message' ? 'Written message' : 'Video'
  const billing      = data.billing?.serviceCode || ''
  const providerName = consult?.provider_display_name || sessionStorage.getItem('providerDisplayName') || 'Treating clinician'
  const isAcc        = consult?.acc_eligible === 'yes'
  const lines        = []

  lines.push(`TELEHEALTH CONSULTATION — ${typeLabel.toUpperCase()}`)
  lines.push(`Date: ${consultDate}  |  Provider: ${providerName}${billing ? `  |  Billing: ${billing}` : ''}`)
  lines.push('')
  lines.push('SUBJECTIVE')
  lines.push(`Presenting complaint: ${data.presentingHistory || consult?.chief_complaint || '—'}`)
  if (data.medicalHistory) { lines.push(''); lines.push(`Past medical history: ${data.medicalHistory}`) }
  lines.push(`Current medications: ${consult?.medications || 'Nil regular medications'}`)
  lines.push(`Allergies: ${consult?.patient_allergies || 'NKDA'}`)

  const soc = data.social || {}
  const socialItems = []
  if (soc.occupation && soc.occupation !== 'Not disclosed') socialItems.push(`Occupation: ${soc.occupation}`)
  if (soc.tobacco    && soc.tobacco    !== 'Not disclosed') socialItems.push(`Smoking: ${soc.tobacco}`)
  if (soc.alcohol    && soc.alcohol    !== 'Not disclosed') socialItems.push(`Alcohol: ${soc.alcohol}`)
  if (socialItems.length) { lines.push(''); lines.push('Social history:'); socialItems.forEach(s => lines.push(s)) }

  if (isAcc) {
    lines.push('')
    lines.push('ACC injury details:')
    if (data.accSection?.mechanism || consult?.acc_injury_details) lines.push(`Mechanism: ${data.accSection?.mechanism || consult?.acc_injury_details}`)
    if (consult?.acc_injury_date) lines.push(`Date of injury: ${consult.acc_injury_date}`)
    if (consult?.acc_employer)    lines.push(`Employer: ${consult.acc_employer}`)
  }

  lines.push('')
  lines.push('OBJECTIVE')
  lines.push('Examination (telehealth visual assessment):')
  if (data.generalAppearance) lines.push(data.generalAppearance)
  if (data.visibleFindings)   lines.push(data.visibleFindings)
  if (!data.generalAppearance && !data.visibleFindings) {
    lines.push('Full physical examination not possible via telehealth. Assessment based on history and visual observation.')
  }

  const vitals = consult?.vitals
  if (vitals && typeof vitals === 'object' && !vitals.skipped && Object.values(vitals).some(Boolean)) {
    const vParts = []
    const hr   = vitals.heart_rate || vitals.hr
    const bp   = vitals.blood_pressure || vitals.bp
    const rrDisp = getRrDisplay(vitals)
    const rr   = rrDisp.show ? rrDisp.value : (vitals.respiratory_rate && !vitals.rr_source ? vitals.respiratory_rate : null)
    const spo2 = vitals.spo2
    const temp = vitals.temperature
    const gcs  = vitals.gcs
    if (hr)   vParts.push(`HR ${hr}`)
    if (bp)   vParts.push(`BP ${bp}`)
    if (spo2) vParts.push(`SpO₂ ${spo2}%`)
    if (rr)   vParts.push(`RR ${rr}`)
    if (temp) vParts.push(`Temp ${temp}°C`)
    if (gcs)  vParts.push(`GCS ${gcs}`)
    if (vParts.length) lines.push(`Vitals (captured via Tere vitals system): ${vParts.join(', ')}`)
  }

  lines.push('')
  lines.push('ASSESSMENT')
  // Impression: plain-English NZ urgent-care wording (from AI clinical_impression
  // or legacy icd10Label fallback). ACC ICD-10 code below is mandatory for
  // ACC45 lodgement — HL7 NZ acc-icd10 CodeSystem (12,494 codes, no-dot format).
  const impression = data.clinicalImpression || data.icd10Label || null
  if (impression) lines.push(`Impression: ${impression}`)
  if (isAcc && data.accSection?.accIcd10Code) {
    lines.push(`ACC ICD-10: ${data.accSection.accIcd10Code}${data.accSection.accIcd10Description ? ` — ${data.accSection.accIcd10Description}` : ''}`)
  }
  if (data.mdm) { lines.push(''); lines.push('Clinical reasoning:'); lines.push(data.mdm) }

  lines.push('')
  lines.push('PLAN')
  const rxItems = actions.filter(a => a.type === 'prescription')
  const xrItems = actions.filter(a => a.type === 'radiology')
  let planNum = 1
  rxItems.forEach(rx => lines.push(`${planNum++}. Prescription: ${rx.medication || rx.drug || rx.name || 'medication prescribed'}`))
  xrItems.forEach(xr => lines.push(`${planNum++}. Radiology: ${xr.type_of_scan || xr.body_part || xr.name || 'imaging requested'}`))
  if (data.planItems?.length) data.planItems.forEach(item => lines.push(`${planNum++}. ${item}`))
  else if (data.plan) lines.push(data.plan)
  if (!rxItems.length && !xrItems.length && !data.planItems?.length && !data.plan) lines.push('[Complete plan]')
  if (data.returnPrecautions) { lines.push(''); lines.push(`Return precautions: ${data.returnPrecautions}`) }

  lines.push('')
  lines.push('---')
  lines.push('Patient identity confirmed at consultation commencement per MCNZ telehealth guidelines (August 2023).')
  if (isAcc) lines.push('Three-part ACC45 consent (treatment, lodgement, collection of information) obtained at triage registration.')

  return lines.join('\n')
}

// ── ChangePharmacyModal ──────────────────────────────────────────────────────
// Reused pattern from ClinicalActionModals: lazy-load /pharmacies.json,
// filter by query, submit selection to /api/redirect-prescription.
function ChangePharmacyModal({ rx, onClose, onDone }) {
  const [medsafeList, setMedsafeList] = useState(null)
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState(null)
  const [email, setEmail] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => {
    ;(async () => {
      try {
        const [registerRes, { fetchEmailablePharmacyIds }] = await Promise.all([
          fetch('/pharmacies.json'),
          import('../../lib/supabase'),
        ])
        const list = registerRes.ok ? await registerRes.json() : []
        if (!Array.isArray(list)) { setMedsafeList([]); return }
        const emailable = await fetchEmailablePharmacyIds()
        setMedsafeList(emailable && emailable.size > 0 ? list.filter(p => emailable.has(p.id)) : list)
      } catch { setMedsafeList([]) }
    })()
  }, [])

  // When a pharmacy is picked, auto-load its dispensary email from pharmacy_contacts.
  useEffect(() => {
    if (!picked?.id) { setEmail(''); return }
    ;(async () => {
      try {
        // Server-mediated — anon SELECT on pharmacy_contacts was revoked
        // in 2026-08-09_rls_lockdown.sql. Route via /api/pharmacy-contacts?id=…
        // which uses service_role. See ClinicalActionModals.jsx for context.
        const { apiFetch } = await import('../../lib/api')
        const r = await apiFetch(`/api/pharmacy-contacts?id=${encodeURIComponent(picked.id)}`)
        const j = await r.json().catch(() => ({}))
        if (j.contact?.dispensary_email) setEmail(j.contact.dispensary_email)
      } catch {}
    })()
  }, [picked])

  const filtered = (() => {
    if (!medsafeList) return []
    const q = query.trim().toLowerCase()
    if (q.length < 2) return []
    const nameHits = [], otherHits = []
    for (const p of medsafeList) {
      const name = (p.premises_name || '').toLowerCase()
      const address = (p.address || '').toLowerCase()
      const town = (p.town || '').toLowerCase()
      if (name.includes(q)) nameHits.push(p)
      else if (address.includes(q) || town.includes(q)) otherHits.push(p)
      if (nameHits.length + otherHits.length >= 40) break
    }
    return [...nameHits, ...otherHits].slice(0, 8)
  })()

  async function submit() {
    if (!picked) { setError('Pick a pharmacy first'); return }
    if (!email.trim()) { setError('Dispensary email required'); return }
    setSubmitting(true); setError(null)
    try {
      const res = await apiFetch('/api/redirect-prescription', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prescriptionId: rx.id,
          pharmacyId: picked.id,
          pharmacyName: picked.premises_name,
          pharmacyAddress: picked.address || '',
          pharmacyEmail: email.trim(),
          deliveryChannel: 'email',
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Redirect failed')
      onDone?.(data)
    } catch (e) {
      setError(e.message)
    } finally { setSubmitting(false) }
  }

  return (
    <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.6)', zIndex:200, display:'flex', alignItems:'center', justifyContent:'center', padding:16 }}>
      <div style={{ background:'white', borderRadius:14, padding:'1.5rem', maxWidth:520, width:'100%', maxHeight:'90vh', overflowY:'auto' }}>
        <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:12 }}>
          <div style={{ fontWeight:800, fontSize:'1.0625rem', color:'#0D2B45' }}>Change pharmacy</div>
          <button onClick={onClose} style={{ background:'none', border:'none', color:'#6B7280', fontSize:'1.25rem', cursor:'pointer' }}>×</button>
        </div>
        <div style={{ background:'#F8FAFC', borderRadius:8, padding:'10px 12px', fontSize:'.8125rem', color:'#374151', marginBottom:12 }}>
          <div><strong>{rx.drug}</strong> · Qty {rx.quantity}</div>
          <div style={{ color:'#6B7280', marginTop:2 }}>Currently at: {rx.pharmacy_name || '—'}</div>
        </div>
        {!picked ? (
          <>
            <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search new pharmacy by name or town"
              autoFocus
              style={{ width:'100%', boxSizing:'border-box', padding:'.75rem', border:'1.5px solid #E2E8F0', borderRadius:8, fontFamily:'Plus Jakarta Sans,sans-serif', fontSize:'.9375rem' }} />
            {medsafeList === null && <div style={{ marginTop:12, color:'#6B7280', fontSize:'.8125rem' }}>Loading pharmacy register…</div>}
            {medsafeList && query.trim().length >= 2 && filtered.length === 0 && (
              <div style={{ marginTop:12, color:'#6B7280', fontSize:'.8125rem' }}>No matches. Try a broader term.</div>
            )}
            <div style={{ marginTop:12, display:'flex', flexDirection:'column', gap:6 }}>
              {filtered.map(p => (
                <button key={p.id} onClick={() => setPicked(p)}
                  style={{ textAlign:'left', background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, padding:'10px 12px', cursor:'pointer', fontFamily:'Plus Jakarta Sans,sans-serif' }}>
                  <div style={{ fontWeight:700, color:'#0D2B45' }}>{p.premises_name}</div>
                  <div style={{ fontSize:'.75rem', color:'#6B7280' }}>{p.address} · {p.town}</div>
                </button>
              ))}
            </div>
          </>
        ) : (
          <>
            <div style={{ background:'#EFF9F9', border:'1px solid #A7D4D8', borderRadius:8, padding:'10px 12px', marginBottom:12 }}>
              <div style={{ fontWeight:700, color:'#0B6E76' }}>{picked.premises_name}</div>
              <div style={{ fontSize:'.75rem', color:'#374151' }}>{picked.address} · {picked.town}</div>
              <button onClick={() => setPicked(null)} style={{ marginTop:6, background:'none', border:'none', color:'#0B6E76', fontSize:'.75rem', fontWeight:700, cursor:'pointer', padding:0 }}>Change</button>
            </div>
            <div style={{ marginBottom:12 }}>
              <label style={{ fontSize:'.75rem', color:'#6B7280', fontWeight:700, display:'block', marginBottom:4 }}>Dispensary email</label>
              <input value={email} onChange={e => setEmail(e.target.value)} placeholder="dispensary@pharmacy.co.nz" type="email"
                style={{ width:'100%', boxSizing:'border-box', padding:'.6rem', border:'1px solid #E2E8F0', borderRadius:6, fontFamily:'Plus Jakarta Sans,sans-serif', fontSize:'.875rem' }} />
            </div>
            {error && <div style={{ background:'#FEE2E2', color:'#991B1B', padding:'8px 12px', borderRadius:6, fontSize:'.8125rem', marginBottom:10 }}>{error}</div>}
            <button onClick={submit} disabled={submitting}
              style={{ width:'100%', background:'#0B6E76', color:'white', border:'none', padding:'.75rem', borderRadius:8, fontFamily:'Plus Jakarta Sans,sans-serif', fontWeight:800, fontSize:'.9375rem', cursor: submitting ? 'wait' : 'pointer' }}>
              {submitting ? 'Sending…' : 'Submit'}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

export default function ProviderNotes({ popupMode = false, onEnd, consultationId: propConsultationId } = {}) {
  const params     = useParams()
  const { id: paramId } = params
  const id = propConsultationId || paramId
  // Route every "notes are done, back to queue" path through onEnd when
  // popupMode is on — the parent ClinicianPatient owns the transition and
  // the notes render inside a modal on top of the chart, not a route.
  const finishSession = useCallback((destination = '/provider') => {
    if (popupMode) {
      if (typeof onEnd === 'function') onEnd()
      return
    }
    navigate(destination)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [popupMode, onEnd])
  const navigate   = useNavigate()
  const location   = useLocation()

  const [consult,     setConsult]     = useState(null)
  const [loading,     setLoading]     = useState(true)
  const [loadError,   setLoadError]   = useState(null)
  const [generating,  setGenerating]  = useState(false)
  const [finalising,  setFinalising]  = useState(false)
  const [finaliseSteps, setFinaliseSteps] = useState([]) // { label, status: 'pending'|'running'|'done'|'error', detail }
  const [finaliseResult, setFinaliseResult] = useState(null) // { accClaimNumber, chargeCents, ... }
  const [genError,    setGenError]    = useState(null)

  // Clinical note
  const [noteText,      setNoteText]      = useState('')
  const [noteConfirmed, setNoteConfirmed] = useState(false)
  const [modals,        setModals]        = useState({ rx: false, xr: false, medcert: false, labs: false })
  const [medCertSent,   setMedCertSent]   = useState(false)
  // NHI deceased check — mirrors ClinicianPatient + ConsultView. Blocks Rx + XR
  // when HNZ reports patient deceased. Populated by POST /api/nhi-refresh on load.
  const [nhiCheck,      setNhiCheck]      = useState(null)

  // Work / ACC / outcome
  const [workCapacity,   setWorkCapacity]   = useState('fit')
  const [dutyLevel,      setDutyLevel]      = useState('')
  const [workLimitation, setWorkLimitation] = useState('')
  const [returnDate,     setReturnDate]     = useState('')
  const [accReadCode,    setAccReadCode]    = useState('')
  const [accMechanism,   setAccMechanism]   = useState('')
  const [accBodyPart,    setAccBodyPart]    = useState('')
  const [accInjuryDate,  setAccInjuryDate]  = useState('')
  const [accReadFilter,  setAccReadFilter]  = useState('')
  const [accToggleBusy,  setAccToggleBusy]  = useState(false)
  const [outcome,        setOutcome]        = useState('')
  const [showAccConvert, setShowAccConvert] = useState(false)
  const [actualMethod,   setActualMethod]   = useState(() => sessionStorage.getItem('consultationType') || 'video')
  // Safety-netting — gated field required for finalise (task #417). Provider
  // picks a template then edits. Included in the after-visit summary emailed
  // to the patient. HDC Right 6 evidence.
  const [safetyNetTemplateId, setSafetyNetTemplateId] = useState('')
  const [safetyNetText,       setSafetyNetText]       = useState('')

  // Vital interpretations — one per abnormal vital. Keyed by vital key
  // (hr/rr/spo2/bp). Shape: { [key]: { status, reason } }. Hydrated from
  // consult.vital_interpretations on load, persisted on finalise + inlined
  // into the SOAP noteText assessment so the clinical reasoning sits in the
  // narrative that goes to GP, patient, ACC.
  const [vitalInterps, setVitalInterps] = useState({})
  // AI-recommended safety-netting (diagnosis-specific). Populated by
  // /api/generate-notes when it extracts a clinical impression. Provider
  // sees this as an amber chip above the templates picker; one-click
  // accept populates safetyNetText. Cleared after accept so the chip
  // doesn't linger over their edited wording.
  const [aiSafetyNet, setAiSafetyNet] = useState(null)
  // AI-extracted diagnosis surfaced as a discrete Diagnosis section above
  // the free-text note. Not editable here — the source of truth is the
  // clinical impression the AI drafted from the transcript; provider can
  // edit the note prose if wording differs.
  const [aiDx, setAiDx] = useState({ impression: null, accIcd10Code: null, accIcd10Description: null })
  // Provider's personal safety-net templates (task 466 follow-up 2026-09-08).
  // Merged into the built-in SAFETY_NET_TEMPLATES dropdown with a "⭐" prefix.
  const [mySafetyNetTemplates, setMySafetyNetTemplates] = useState([])
  const [savingSafetyNet, setSavingSafetyNet] = useState(false)
  const [safetyNetSaveName, setSafetyNetSaveName] = useState('')
  const [showSafetyNetSave, setShowSafetyNetSave] = useState(false)

  useEffect(() => {
    const providerId = sessionStorage.getItem('providerId')
    if (!providerId) return
    apiFetch('/api/appointments', { method:'POST', body: JSON.stringify({ action:'get_safety_net_templates', provider_id: providerId }) })
      .then(r => r.json()).then(d => setMySafetyNetTemplates(d.templates || [])).catch(() => {})
  }, [])

  // Auto fee-tier from Stripe billing country (task 466 follow-up 2026-09-08).
  // Provider should not be making the NZ-vs-International call themselves.
  // Default to nz_resident (99% case); auto-flip to international ONLY when
  // Stripe returns a non-NZ card country. Picker hidden unless provider
  // clicks the override link — so provider never sees a "please pick" state.
  const [billingCountry, setBillingCountry] = useState(null)
  const [billingCountrySource, setBillingCountrySource] = useState(null)
  const [showFeeTierOverride, setShowFeeTierOverride] = useState(false)
  useEffect(() => {
    if (!id) return
    // Don't guess a fee tier until the consult record has loaded — otherwise
    // we race the consult's real `consultation_type` (e.g. 'employee' for
    // employer-paid workers) and can silently flip it to a paying tier before
    // the loader overwrites it. That race charged $65 on an employer-paid
    // consult on 2026-09-28; gating fixes it.
    if (!consult) return
    // Immediate safe default only if the consult itself has no method set.
    // Employer-paid consults (WorkIntake) MUST default to 'employee' — a
    // silent flip to 'nz_resident' shows "Charged $65" on the finalise card
    // and writes payment_amount=6500 for a worker who never touched a card.
    if (!actualMethod || actualMethod === 'consult' || actualMethod === 'video' || actualMethod === 'phone') {
      const isEmployerConsult = consult.consultation_type === 'employee' || consult.employer_paid === true
      setActualMethod(isEmployerConsult ? 'employee' : 'nz_resident')
    }
    ;(async () => {
      try {
        const r = await apiFetch(`/api/billing-country?consultationId=${id}`)
        const j = await r.json()
        if (j.country) {
          setBillingCountry(j.country)
          setBillingCountrySource(j.source)
          // Auto-flip to international if the card was issued outside NZ.
          // Skip when tier is 'employee' — employer pays regardless of country.
          setActualMethod(prev => prev === 'employee' ? prev : (j.country === 'NZ' ? 'nz_resident' : 'international'))
        }
      } catch {}
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, consult?.id])

  async function saveMySafetyNetTemplate() {
    const providerId = sessionStorage.getItem('providerId')
    const name = (safetyNetSaveName || '').trim()
    const text = (safetyNetText || '').trim()
    if (!providerId || !name || !text) return
    setSavingSafetyNet(true)
    try {
      const r = await apiFetch('/api/appointments', { method:'POST', body: JSON.stringify({
        action: 'save_safety_net_template', provider_id: providerId, name, text,
      }) })
      const d = await r.json()
      if (d.ok) {
        setMySafetyNetTemplates(ts => [...ts.filter(t => t.name !== name), d.template].sort((a,b)=>a.name.localeCompare(b.name)))
        setShowSafetyNetSave(false)
        setSafetyNetSaveName('')
      }
    } catch {} finally { setSavingSafetyNet(false) }
  }
  // Continuity of care (task #421) — required for finalise. HDC Right 4(4).
  const [contDisposition,  setContDisposition]  = useState('')
  const [contGpName,       setContGpName]       = useState('')
  const [contGpPractice,   setContGpPractice]   = useState('')
  const [contGpEmail,      setContGpEmail]      = useState('')
  const [contNotes,        setContNotes]        = useState('')
  const [contPatientTold,  setContPatientTold]  = useState(false)
  const [showContOverride, setShowContOverride] = useState(false)
  const [attested,       setAttested]       = useState(false)

  // Async message — thread
  const [threadMsgs,   setThreadMsgs]   = useState([])
  const [threadInput,  setThreadInput]  = useState('')
  const [threadSending,setThreadSending]= useState(false)
  const threadScrollRef = useRef(null)
  const threadSubRef    = useRef(null)

  // Async message — response
  const [asyncResponse,   setAsyncResponse]   = useState('')
  const [asyncGenerating, setAsyncGenerating] = useState(false)
  const [asyncPolishing,  setAsyncPolishing]  = useState(false)
  const [asyncSending,    setAsyncSending]    = useState(false)

  // Async message — escalation bottom sheet
  const [escalate,        setEscalate]        = useState(null) // null | 'phone' | 'video' | 'gp' | 'er'
  const [escalateNote,    setEscalateNote]    = useState('')
  const [escalateSending, setEscalateSending] = useState(false)

  // Support-ticket context (present when opened from Messages tab notification)
  const ticketId = new URLSearchParams(location.search).get('ticket')
  const [ticket, setTicket] = useState(null)
  const [ticketRxList, setTicketRxList] = useState(null)
  const [redirectingRx, setRedirectingRx] = useState(null) // rx row being redirected
  const [redirectResult, setRedirectResult] = useState(null)

  const actionsRef    = useRef([])
  const transcriptRef = useRef('')
  const draftKey      = `tere_notes_draft_${id}`

  // Auth
  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      const saved = getSaved()
      if (saved) restoreDevice(saved)
      else { navigate('/clinician?redirect=/provider'); return }
    }
  }, [navigate])

  // Load consultation + (optionally) generate note.
  // Uses a small retry loop because /api/consultations occasionally 429s
  // right after an intense subtitle-heavy call (many concurrent requests
  // just finished). Silently dropping the load leaves the provider on a
  // dead "← Back to queue" screen with a full transcript stranded in the
  // DB — hard to recover, easy to think the whole consult was lost.
  useEffect(() => {
    async function loadWithRetry() {
      const attempts = 3
      let lastErr = null
      for (let i = 0; i < attempts; i++) {
        try {
          return await getConsultation(id)
        } catch (e) {
          lastErr = e
          if (i < attempts - 1) await new Promise(r => setTimeout(r, 500 * (i + 1)))
        }
      }
      throw lastErr
    }
    async function load() {
      try {
        setLoadError(null)
        const data = await loadWithRetry()
        setConsult(data)
        setActualMethod(data.consultation_type || sessionStorage.getItem('consultationType') || 'video')
        // Hydrate any prior vital interpretations (returning to a draft or
        // re-opening a finalised note). Shape: { [key]: { status, reason, ... } }
        if (data.vital_interpretations && typeof data.vital_interpretations === 'object') {
          setVitalInterps(data.vital_interpretations)
        }

        // Refresh HNZ NHI snapshot for deceased/mismatch gates on Rx + XR.
        if (data?.patient_nhi) {
          apiFetch(`/api/nhi-refresh?consultationId=${encodeURIComponent(data.id)}`, { method: 'POST' })
            .then(r => r.ok ? r.json() : null)
            .then(j => { if (j && j.ok) setNhiCheck(j) })
            .catch(() => {})
        }

        // Hydrate the Diagnosis section from persisted consult data — so a
        // page reload or provider returning later still sees the diagnosis
        // chip, not just the fresh-post-generation state. clinicalImpression
        // isn't stored as its own column (yet); parse it out of the saved
        // note text if present ("Impression: <text>" line, our own NZ
        // urgent-care template convention).
        const parsedImpression = (typeof data.notes_final === 'string' ? data.notes_final : '')
          .match(/^\s*Impression:\s*(.+)$/im)?.[1]?.trim() || null
        if (parsedImpression || data.acc_icd10_code) {
          setAiDx({
            impression:          parsedImpression,
            accIcd10Code:        data.acc_icd10_code || null,
            accIcd10Description: data.acc_icd10_description || null,
          })
        }

        const rs = location.state
        actionsRef.current    = rs?.actions || data.notes_draft?.actions || []
        transcriptRef.current = rs?.transcript || data.transcript || ''

        // Draft moved to sessionStorage so PHI-carrying note content dies
        // when the tab closes. Purges after logout survive naturally.
        // Blacklock WEB-0923-0708178226.
        //
        // Stale-draft guard added 2026-12-28: if a prior popup open called
        // runGenerate against an empty transcript (the agent race fixed in
        // 94276f8), it wrote a sparse/empty draft to sessionStorage. On
        // reopen that draft gets restored BEFORE runGenerate fires, so the
        // provider never gets another AI pass even after the transcript
        // has landed in the DB. Treat a localDraft as useless if its
        // noteText is empty AND the consult now has a real transcript —
        // fall through to runGenerate instead of restoring the empty stub.
        const localDraft = sessionStorage.getItem(draftKey)
        if (localDraft) {
          try {
            const parsed = JSON.parse(localDraft)
            const draftNoteEmpty = !parsed?.noteText || !parsed.noteText.trim()
            const haveFreshTranscript = !!data?.transcript && data.transcript.trim().length > 50
            if (draftNoteEmpty && haveFreshTranscript) {
              sessionStorage.removeItem(draftKey)
              // fall through to the runGenerate path below
            } else {
              restoreDraft(parsed); setLoading(false); return
            }
          } catch { /* unparseable draft — nuke it and continue */
            try { sessionStorage.removeItem(draftKey) } catch {}
          }
        }
        if (data.notes_finalised && data.notes_final) {
          try {
            const final = typeof data.notes_final === 'string' ? JSON.parse(data.notes_final) : data.notes_final
            restoreDraft(final)
          } catch {}
          setLoading(false)
          return
        }
        if (data.notes_draft && data.note_generated_at) {
          restoreDraft(data.notes_draft)
          setLoading(false)
          return
        }
        setLoading(false)
        await runGenerate(data)
      } catch (e) {
        console.error('[ProviderNotes] load failed:', e)
        setLoadError(e?.message || 'Failed to load consultation')
        setLoading(false)
      }
    }
    load()
  }, [id])

  // Pre-fill continuity GP details from what the patient told us at triage
  // (AITriage collects gp_name + gp_clinic + optional gp_email → consult row).
  // Provider should not retype what the patient already answered. Runs once
  // when consult loads and only fills blanks — never overwrites edits.
  //
  // Also sets the DEFAULT continuity disposition based on GP presence:
  //   GP on file → 'gp_letter_sent' (auto-fires letter at finalise, zero clicks)
  //   No GP      → 'patient_no_gp_told_to_enrol' (after-visit summary carries
  //                enrolment guidance instead of a letter)
  // Provider can override via the "Don't send this one" link (declined /
  // no follow-up / specialist handover). Simplification per Patrick 2026-09-08.
  useEffect(() => {
    if (!consult) return
    if (!contGpName && consult.gp_name)      setContGpName(consult.gp_name)
    if (!contGpPractice && consult.gp_clinic) setContGpPractice(consult.gp_clinic)
    if (!contGpEmail && consult.gp_email)    setContGpEmail(consult.gp_email)
    if (!contDisposition) {
      setContDisposition(consult.gp_name ? 'gp_letter_sent' : 'patient_no_gp_told_to_enrol')
    }
    // ACC injury date: surface the patient's triage answer inline without the
    // provider having to open the convert modal to see it. Only applies when
    // the consult is already ACC-eligible — non-ACC consults don't render the
    // field. Trim to YYYY-MM-DD so the <input type=date> accepts the value.
    if (!accInjuryDate && consult.acc_injury_date) {
      setAccInjuryDate(String(consult.acc_injury_date).slice(0, 10))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consult?.id])

  // Support ticket context — load ticket + finalised prescriptions when deep-linked
  useEffect(() => {
    if (!ticketId || !consult) return
    async function loadTicket() {
      try {
        const tRes = await apiFetch(`/api/patient-support?id=${ticketId}`)
        const tData = await tRes.json()
        if (tRes.ok && tData.ticket) setTicket(tData.ticket)
      } catch {}
      try {
        const pRes = await apiFetch(`/api/prescriptions?consultationId=${consult.id}`)
        const pData = await pRes.json()
        if (pRes.ok && Array.isArray(pData.prescriptions)) setTicketRxList(pData.prescriptions)
      } catch {}
    }
    loadTicket()
  }, [ticketId, consult])

  // Thread subscription for async message consultations
  useEffect(() => {
    if (!id || !consult) return
    const isAsync = consult.consultation_subtype === 'async_message' || consult.consultation_type === 'message'
    if (!isAsync) return
    getChatMessages(id).then(msgs => setThreadMsgs(msgs || [])).catch(() => {})
    const sub = subscribeToChatMessages(id, msg => {
      setThreadMsgs(prev => prev.some(m => m.id === msg.id) ? prev : [...prev, msg])
    })
    threadSubRef.current = sub
    return () => { sub?.unsubscribe?.(); threadSubRef.current = null }
  }, [id, consult?.id])

  // Auto-scroll thread
  useEffect(() => {
    setTimeout(() => {
      if (threadScrollRef.current) threadScrollRef.current.scrollTop = threadScrollRef.current.scrollHeight
    }, 50)
  }, [threadMsgs])

  function restoreDraft(d) {
    if (d.noteText) {
      setNoteText(d.noteText)
    } else if (d.sections) {
      const s = d.sections, e = d.exam || {}, parts = []
      if (s.presentingHistory) parts.push(`PRESENTING HISTORY\n${s.presentingHistory}`)
      if (s.medicalHistory)    parts.push(`PAST MEDICAL HISTORY\n${s.medicalHistory}`)
      if (s.allergies)         parts.push(`ALLERGIES\n${s.allergies}`)
      if (s.socialHistory)     parts.push(`SOCIAL HISTORY\n${s.socialHistory}`)
      const examParts = []
      if (e.general) examParts.push(`General: ${e.general}`)
      if (e.vitals)  examParts.push(`Vitals: ${e.vitals}`)
      if (e.msk)     examParts.push(`MSK: ${e.msk}`)
      if (examParts.length) parts.push(`EXAMINATION\n${examParts.join('\n')}`)
      if (s.mdm)  parts.push(`CLINICAL REASONING\n${s.mdm}`)
      if (s.plan) parts.push(`PLAN\n${s.plan}`)
      if (parts.length) setNoteText(parts.join('\n\n'))
    }
    if (d.workCapacity)   setWorkCapacity(d.workCapacity)
    if (d.dutyLevel)      setDutyLevel(d.dutyLevel)
    if (d.workLimitation) setWorkLimitation(d.workLimitation)
    if (d.returnDate)     setReturnDate(d.returnDate)
    if (d.accReadCode)    setAccReadCode(d.accReadCode)
    if (d.accMechanism)   setAccMechanism(d.accMechanism)
    if (d.accBodyPart)    setAccBodyPart(d.accBodyPart)
    if (d.accInjuryDate)  setAccInjuryDate(d.accInjuryDate)
    if (d.outcome)        setOutcome(d.outcome)
    if (d.asyncResponse)  setAsyncResponse(d.asyncResponse)
    if (d.safetyNetTemplateId) setSafetyNetTemplateId(d.safetyNetTemplateId)
    if (d.safetyNetText)       setSafetyNetText(d.safetyNetText)
    if (d.contDisposition)     setContDisposition(d.contDisposition)
    if (d.contGpEmail)         setContGpEmail(d.contGpEmail)
    if (d.contGpName)          setContGpName(d.contGpName)
    if (d.contGpPractice)      setContGpPractice(d.contGpPractice)
    if (d.contNotes)           setContNotes(d.contNotes)
    if (d.contPatientTold)     setContPatientTold(!!d.contPatientTold)
  }

  async function runGenerate(consultData) {
    setGenerating(true)
    setGenError(null)
    try {
      const isAsync = consultData.consultation_subtype === 'async_message' || consultData.consultation_type === 'message'

      // Transcript-write race fix (Patrick + Rachel + Ian 2026-12-28). The Fly
      // scribe agent writes consultations.transcript AFTER the LiveKit room
      // closes, which can trail End Call by 5-30 s. Client-scribe's stopScribe
      // upload has the same shape on a shorter timescale. When the provider
      // clicks Complete Encounter, this component mounts instantly, reads
      // consult.transcript (still empty), and calls runGenerate with no
      // transcript — AI returns an empty SOAP note and the provider ends up
      // typing everything by hand against a blank textarea. Poll the DB for
      // up to ~15 s (10 x 1.5 s) for the transcript to show up before giving
      // up. Only if we don't already have one locally AND the consult ended
      // recently (so we aren't waiting on a transcript that's never coming
      // for an old reopened chart).
      if (!isAsync && !transcriptRef.current && consultData?.id) {
        const endedAt = consultData.completed_at
          ? new Date(consultData.completed_at).getTime()
          : Date.now()
        const ageMs = Date.now() - endedAt
        if (ageMs < 2 * 60 * 1000) {
          for (let i = 0; i < 10; i++) {
            try {
              const fresh = await getConsultation(consultData.id)
              if (fresh?.transcript && fresh.transcript.trim()) {
                transcriptRef.current = fresh.transcript
                setConsult(fresh)
                break
              }
            } catch { /* non-fatal — fall through to empty transcript */ }
            await new Promise(r => setTimeout(r, 1500))
          }
        }
      }

      const asyncTranscript = isAsync
        ? [
            '[ASYNC MESSAGE CONSULTATION]',
            consultData.async_symptom_detail ? `Patient message: ${consultData.async_symptom_detail}` : '',
            consultData.async_symptom_progression ? `Progression: ${consultData.async_symptom_progression}` : '',
            consultData.async_daily_impact ? `Daily impact: ${consultData.async_daily_impact}` : '',
            consultData.async_requests?.length ? `Requests: ${consultData.async_requests.join(', ')}` : '',
          ].filter(Boolean).join('\n')
        : transcriptRef.current || ''

      const prescriptions = (actionsRef.current || []).filter(a => a.type === 'prescription')
      const referrals     = (actionsRef.current || []).filter(a => a.type === 'radiology')

      const res = await apiFetch('/api/generate-notes', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({
          transcript: asyncTranscript,
          triage: {
            patientName:          `${consultData.patient_first_name} ${consultData.patient_last_name}`,
            patientDob:           consultData.patient_dob,
            patientNhi:           consultData.patient_nhi,
            chiefComplaint:       consultData.chief_complaint,
            medicalHistory:       consultData.medical_history,
            medications:          consultData.medications,
            allergies:            consultData.patient_allergies,
            accEligible:          consultData.acc_eligible === 'yes',
            accInjuryDescription: consultData.acc_injury_details,
            accInjuryDate:        consultData.acc_injury_date,
            accEmployer:          consultData.acc_employer,
          },
          vitals:          consultData.vitals,
          prescriptions,
          referrals,
          providerName:    sessionStorage.getItem('providerDisplayName') || '',
          consultationDate: consultData.created_at,
        }),
      })
      const data = await res.json()
      if (!res.ok || data.error) throw new Error(data.error || 'Generation failed')

      setNoteText(buildNZNote(data, consultData, actionsRef.current || []))
      // Capture the AI diagnosis surface so we can render the Diagnosis
      // section + prefill the ACC modal end-to-end without provider retyping.
      setAiDx({
        impression:          data.clinicalImpression || null,
        accIcd10Code:        data.accSection?.accIcd10Code || null,
        accIcd10Description: data.accSection?.accIcd10Description || null,
      })
      if (data.accSection) {
        if (data.accSection.mechanism) setAccMechanism(data.accSection.mechanism)
        if (data.accSection.bodyPart)  setAccBodyPart(data.accSection.bodyPart)
      }
      if (data.suggestedReadCode) setAccReadCode(data.suggestedReadCode)
      if (data.workCapacity)      setWorkCapacity(data.workCapacity)
      // Diagnosis-specific safety-net recommendation. Only surface if the
      // provider hasn't already picked / edited a safety-net; don't clobber
      // their work if they re-run generation.
      if (data.recommendedSafetyNet && (safetyNetText || '').trim().length === 0) {
        setAiSafetyNet(data.recommendedSafetyNet)
      }

      // Persist ACC extraction to the consultation row so ConvertToAccModal
      // reads it back via its `consult` prop and prefills mechanism, body
      // part, and ICD-10 code. Only fields the allowlist accepts (see
      // api/_create-consultation.js).
      const accPatch = {}
      if (data.accSection?.mechanism)          accPatch.acc_injury_details   = data.accSection.mechanism
      if (data.accSection?.bodyPart)           accPatch.acc_body_part        = data.accSection.bodyPart
      if (data.accSection?.accIcd10Code)       accPatch.acc_icd10_code       = data.accSection.accIcd10Code
      if (data.accSection?.accIcd10Description) accPatch.acc_icd10_description = data.accSection.accIcd10Description
      await updateConsultation(id, { note_generated_at: new Date().toISOString(), ...accPatch })
    } catch (e) {
      console.error(e)
      setGenError(e.message)
    }
    setGenerating(false)
  }

  // Auto-save draft
  useEffect(() => {
    if (!id || !consult) return
    const draft = { noteText, workCapacity, dutyLevel, workLimitation, returnDate, accReadCode, accMechanism, accBodyPart, accInjuryDate, outcome, asyncResponse, safetyNetTemplateId, safetyNetText, contDisposition, contGpName, contGpPractice, contGpEmail, contNotes, contPatientTold }
    sessionStorage.setItem(draftKey, JSON.stringify(draft))
  }, [noteText, workCapacity, dutyLevel, workLimitation, returnDate, accReadCode, accMechanism, accBodyPart, accInjuryDate, outcome, asyncResponse, safetyNetTemplateId, safetyNetText, contDisposition, contGpName, contGpPractice, contNotes, contPatientTold])

  // ── Thread handlers ───────────────────────────────────────────────────────────

  async function sendThreadMsg() {
    const text = threadInput.trim()
    if (!text || threadSending) return
    setThreadSending(true)
    const optId = `opt-${Date.now()}`
    setThreadMsgs(prev => [...prev, { id: optId, sender: 'provider', message: text, created_at: new Date().toISOString() }])
    setThreadInput('')
    try {
      await sendChatMessage({ consultation_id: id, message: text })
      apiFetch('/api/async-consult', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({
          action: 'notify_question', consultationId: id,
          providerName: sessionStorage.getItem('providerDisplayName') || '',
          questionText: text,
        }),
      }).catch(() => {})
    } catch {
      setThreadMsgs(prev => prev.filter(m => m.id !== optId))
      setThreadInput(text)
    } finally { setThreadSending(false) }
  }

  // ── Async response handlers ───────────────────────────────────────────────────

  async function generateAsyncDraft() {
    setAsyncGenerating(true)
    try {
      const res = await apiFetch('/api/async-consult', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ action:'generate_summary', consultationId:id, providerMessages:threadMsgs }),
      })
      const data = await res.json()
      if (data.summary) setAsyncResponse(data.summary)
    } catch {}
    setAsyncGenerating(false)
  }

  async function polishAsyncResponse() {
    if (!asyncResponse.trim()) return
    setAsyncPolishing(true)
    try {
      const res = await apiFetch('/api/async-consult', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ action:'polish_response', consultationId:id, draft:asyncResponse }),
      })
      const data = await res.json()
      if (data.polished) setAsyncResponse(data.polished)
    } catch {}
    setAsyncPolishing(false)
  }

  async function sendAsyncResponse() {
    if (!asyncResponse.trim() || asyncSending) return
    setAsyncSending(true)
    try {
      const providerId   = sessionStorage.getItem('providerId')   || ''
      const providerName = sessionStorage.getItem('providerDisplayName') || ''
      const res = await apiFetch('/api/async-consult', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({
          action: 'respond', consultationId: id,
          responseText: asyncResponse, providerId, providerName,
          isAcc: consult.acc_eligible === 'yes',
        }),
      })
      const data = await res.json()
      if (!data.ok) throw new Error(data.error || 'Send failed')

      // Save clinical note as internal record
      if (noteText) {
        const now = new Date().toISOString()
        try {
          await updateConsultation(id, {
            notes_final: JSON.stringify({ noteText, outcome: outcome || 'async_response', actions: actionsRef.current }),
            notes_draft: null,
            note_finalised_by: providerName,
            notes_finalised_at: now,
            acc_read_code: accReadCode || null,
            work_capacity: workCapacity || null,
          })
        } catch {}
      }
      sessionStorage.removeItem(draftKey)
      finishSession('/provider')
    } catch (e) { console.error(e) }
    setAsyncSending(false)
  }

  async function sendEscalate() {
    if (escalateSending || !escalate) return
    setEscalateSending(true)
    try {
      const providerId   = sessionStorage.getItem('providerId')   || ''
      const providerName = sessionStorage.getItem('providerDisplayName') || ''
      if (escalate === 'gp' || escalate === 'er') {
        await apiFetch('/api/async-consult', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body: JSON.stringify({ action:'in_person', consultationId:id, referralType:escalate, notes:escalateNote, providerId, providerName }),
        })
      } else {
        await apiFetch('/api/async-consult', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body: JSON.stringify({ action:'upgrade_to_live', consultationId:id, consultationType:escalate, message:escalateNote, providerId, providerName }),
        })
      }
      sessionStorage.removeItem(draftKey)
      finishSession('/provider')
    } catch (e) { console.error(e) }
    setEscalateSending(false)
  }

  // ── Standard finalise (video / phone) ────────────────────────────────────────

  const safetyNetOk = (safetyNetText || '').trim().length >= SAFETY_NET_MIN_CHARS
  // Continuity gate: disposition selected AND (if handoff, patient told box
  // ticked; if letter-to-send, notes explain why not sent immediately)
  const HANDOFF_TYPES = new Set(['gp_letter_sent','gp_letter_to_send','handover_to_specialist'])
  const contOk = !!contDisposition && (
    !HANDOFF_TYPES.has(contDisposition) || contPatientTold
  )
  // ACC billing decision gate (Option B): if AI extracted an ACC ICD-10 code
  // but provider hasn't converted OR explicitly overridden ("bill privately"),
  // block finalise. Prevents the silent-revenue-leak failure mode where an
  // ACC-eligible injury gets billed at the private rate because the provider
  // forgot to click Confirm.
  const accBillingDecided = !aiDx.accIcd10Code
    || !!consult?.acc_converted_by_provider
    || consult?.acc_eligible === 'no'
    || consult?.acc_eligible === 'yes'
  const canFinalise = noteConfirmed && !!outcome && attested && safetyNetOk && contOk && accBillingDecided

  function addAction(action) {
    actionsRef.current = [...actionsRef.current, action]
    setNoteConfirmed(false)
    const label = action.type === 'prescription'
      ? `Rx: ${action.drug}${action.directions ? ` — ${action.directions}` : ''}`
      : action.type === 'radiology'
      ? `${action.investigation}: ${action.bodyPart}${action.urgency ? ` (${action.urgency})` : ''}`
      : null
    if (label) setNoteText(t => t + `\n${label}`)
  }

  function stepUpdate(steps, index, patch) {
    return steps.map((s, i) => i === index ? { ...s, ...patch } : s)
  }

  async function finalise() {
    if (!canFinalise) return

    // Soft warn (Patrick 2026-10-17): if any abnormal vital is uninterpreted,
    // confirm before proceeding. Provider can click through — we don't want
    // to be ACC-ICD-10-hard-gate for this because the provider may already
    // know the answer and not want to retype it. The audit trail of the
    // interpretations (persisted on consult + injected into noteText) is the
    // material thing; the warn is just a nudge.
    const abn = abnormalVitals(consult?.vitals)
    const uninterpreted = abn.filter(a => !vitalInterps[a.key]?.status)
    if (uninterpreted.length > 0) {
      const list = uninterpreted.map(a => `  • ${a.label} ${a.value} (${a.reason})`).join('\n')
      const ok = window.confirm(
        `You haven't interpreted ${uninterpreted.length} abnormal vital${uninterpreted.length === 1 ? '' : 's'}:\n\n${list}\n\n` +
        `Close the encounter without interpretation?\n\n(Click Cancel to go back and tag each one as Confirmed / Likely artefact / Noted.)`
      )
      if (!ok) return
    }

    setFinalising(true)

    // Flat pricing — 'consult' unified type is $65; legacy video/phone rows
    // resolve to the same $65. Message stays $25 as an async product. ACC
    // patients owe Tere the ACC_PATIENT_CONTRIBUTION_CENTS constant (single
    // source of truth in src/lib/consultationType.js).
    const METHOD_PRICES = { consult: 6500, video: 6500, phone: 6500, message: 2500, nz_resident: 6500, international: 10000, employee: 0 }
    // Hard guard: employer-paid consults are ALWAYS $0 regardless of what the
    // fee-tier picker shows. Prevents a fat-finger tier change from billing a
    // worker who never provided a card. Auto-default should already have set
    // actualMethod='employee' upstream — this is the belt for the braces.
    const isEmployerPaidConsult = consult?.consultation_type === 'employee' || consult?.employer_paid === true
    const chargeCents   = isEmployerPaidConsult ? 0 : (isAcc ? ACC_PATIENT_CONTRIBUTION_CENTS : (actualMethod === 'employee' ? 0 : (METHOD_PRICES[actualMethod] || 6500)))

    const steps = [
      { label: 'Saving clinical notes',    status: 'pending' },
      { label: 'Charging patient',         status: 'pending' },
      ...(isAcc ? [{ label: 'Queueing ACC claim for admin', status: 'pending' }] : []),
      { label: 'Sending patient summary',  status: 'pending' },
    ]
    setFinaliseSteps(steps)

    const result = { chargeCents, accClaimNumber: null, accClaimPending: false, chargeError: null, accError: null }
    let currentSteps = [...steps]

    function setStep(i, patch) {
      currentSteps = stepUpdate(currentSteps, i, patch)
      setFinaliseSteps([...currentSteps])
    }

    try {
      // ── Step 0: Save notes ───────────────────────────────────────────────────
      setStep(0, { status: 'running' })
      const now          = new Date().toISOString()
      const providerName = sessionStorage.getItem('providerDisplayName') || ''
      const durationSec  = consult.consultation_duration_seconds ||
        (consult.started_at ? Math.round((Date.now() - new Date(consult.started_at)) / 1000) : null)

      // Build the vital-interpretation persistence record + the sentences
      // to inject into noteText. One line per interpreted abnormal vital,
      // appended under a "Vitals interpretation" subheading so GP + patient
      // + ACC reviewers see the clinical reasoning in the narrative.
      const interpSentences = []
      const persistedInterps = {}
      for (const a of abn) {
        const interp = vitalInterps[a.key]
        if (!interp?.status) continue
        persistedInterps[a.key] = {
          ...interp,
          abnormal: `${a.label} ${a.value}`,
          interpreted_at: now,
          interpreted_by: providerName || null,
        }
        interpSentences.push(interpretationSentence(a, interp))
      }
      const noteTextWithInterps = interpSentences.length
        ? `${noteText}\n\nVitals interpretation:\n${interpSentences.map(s => '• ' + s).join('\n')}`
        : noteText

      const finalNote = { noteText: noteTextWithInterps, workCapacity, dutyLevel, workLimitation, returnDate, accReadCode, accSection:{ mechanism:accMechanism, bodyPart:accBodyPart, injuryDate:accInjuryDate || null }, outcome, providerName, attestedAt:now, actions:actionsRef.current, safetyNet: { templateId: safetyNetTemplateId || 'custom', text: (safetyNetText || '').trim() }, vitalInterpretations: persistedInterps }

      try {
        // Self-heal the ACC decision stamp. The server-side ACC gate 409s a
        // flagged-ACC consult without `acc_provider_confirmed_at`. The Yes/No
        // toggle is supposed to set that, but if the toggle PATCH failed
        // silently (network blip, stale api function right after deploy,
        // etc.) finalise would 409 with no way for the provider to recover
        // except manual SQL (Hardaker 2026-12-28). If we're closing an ACC
        // consult without a decision stamp, include one in the final PATCH.
        const needsAccStamp = isAcc && !consult?.acc_provider_confirmed_at
        await updateConsultation(id, {
          notes_final:   JSON.stringify(finalNote), notes_draft:null, notes_finalised:true,
          notes_finalised_at:now, note_finalised_by:providerName,
          ...(needsAccStamp ? { acc_provider_confirmed_at: now } : {}),
          acc_read_code:accReadCode, acc_injury_date: isAcc && accInjuryDate ? accInjuryDate : null, work_capacity:workCapacity,
          return_to_work_date: workCapacity !== 'fit' && returnDate ? returnDate : null,
          billing_code: durationSec >= 1800 ? 'CS2T' : 'CS1T',
          outcome, status:'complete', completed_at:consult.completed_at || now,
          consultation_duration_seconds:durationSec, consultation_type:actualMethod,
          // Stored in cents (integer) to match every other writer of this
          // column: _windcave-create-session, _async-consult, _convert-to-acc,
          // NotesCompletion. Prior version divided by 100 which caused the
          // patient receipt to render "$0.65" (65 dollars ÷ 100).
          payment_amount:chargeCents, is_acc:isAcc,
          safety_netting_text:        (safetyNetText || '').trim(),
          safety_netting_template_id: safetyNetTemplateId || 'custom',
          safety_netting_at:          now,
          continuity_disposition:     contDisposition,
          continuity_gp_name:         contGpName.trim() || null,
          continuity_gp_practice:     contGpPractice.trim() || null,
          continuity_gp_email:        contGpEmail.trim() || null,
          continuity_notes:           contNotes.trim() || null,
          continuity_patient_told:    !!contPatientTold,
          continuity_captured_at:     now,
          vital_interpretations:      Object.keys(persistedInterps).length ? persistedInterps : null,
        })
      } catch (updateErr) { throw updateErr }
      setStep(0, { status: 'done' })

      // Continuity → GP letter auto-send (task #421 phase 2 close-out).
      // If provider picked 'GP letter SENT this consult' AND supplied an email,
      // fire /api/send-to-gp so the attestation actually sends. Best-effort:
      // failure doesn't block finalise — the row lands in the Admin 'Pending
      // GP letters' worklist for retry. If no email, the disposition falls
      // through to the same worklist for manual send later.
      if (contDisposition === 'gp_letter_sent' && contGpEmail.trim()) {
        try {
          await apiFetch('/api/send-to-gp', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              consultationId: id,
              gpName: contGpName.trim() || 'Recipient GP',
              gpEmail: contGpEmail.trim(),
              patientName: `${consult.patient_first_name || ''} ${consult.patient_last_name || ''}`.trim(),
              patientNhi: consult.patient_nhi,
              patientDob: consult.patient_dob,
              consultationDate: consult.started_at || consult.created_at,
              providerName,
              providerCredentials: sessionStorage.getItem('providerCredentials') || '',
              chiefComplaint: consult.chief_complaint,
              noteContent: { presentingHistory: noteText, plan: (safetyNetText || '').trim() },
            }),
          })
        } catch (sendErr) {
          console.error('[finalise] auto-send-to-gp failed (row will appear in Admin pending worklist):', sendErr.message)
        }
      }

      // ── Step 1: Capture payment ──────────────────────────────────────────────
      setStep(1, { status: 'running' })
      const paymentIntentId = consult.payment_intent_id || sessionStorage.getItem('paymentIntentId')
      if (paymentIntentId) {
        try {
          const cRes = await apiFetch('/api/capture-payment', {
            method:'POST', headers:{'Content-Type':'application/json'},
            body: JSON.stringify({ paymentIntentId, consultationId:id, amount_cents:chargeCents }),
          })
          // apiFetch does NOT throw on non-2xx — check explicitly. Without this
          // the UI cheerfully showed "$25 charged" while capture returned 500
          // and the Windcave dashboard still showed Complete=X. Bug seen live
          // 2026-09-30 04:36 NZT.
          if (!cRes.ok) {
            const body = await cRes.json().catch(() => ({}))
            const detail = body?.error || body?.windcave_body?.errorMessage || `HTTP ${cRes.status}`
            result.chargeError = detail
            setStep(1, { status: 'error', detail: `Charge failed — ${detail}` })
          } else {
            const body = await cRes.json().catch(() => ({}))
            // Server returns amount_cents (post 1a92f0f rewrite). Fall back to
            // amount_nzd for any older response shapes that might still be in
            // flight during deploy. If neither is present, fall back to the
            // requested amount rather than lying about "$65 charged" when the
            // server may have capped to the auth ceiling.
            const actualCents = body?.amount_cents != null ? body.amount_cents
                              : body?.amount_nzd    != null ? Math.round(body.amount_nzd * 100)
                              : chargeCents
            // Overwrite the summary line so the "Consultation complete" card
            // shows what actually moved, not what we asked for (matters most
            // in test-mode where auth ceiling caps $65 → $0.10).
            result.chargeCents = actualCents
            const label = body?.capped
              ? `$${(actualCents/100).toFixed(2)} charged (capped to auth ceiling)`
              : `$${(actualCents/100).toFixed(2)} charged`
            setStep(1, { status: 'done', detail: label })
          }
        } catch (e) {
          result.chargeError = e.message
          setStep(1, { status: 'error', detail: 'Charge failed — manual capture needed' })
        }
      } else {
        setStep(1, { status: 'done', detail: 'No payment hold — skipped' })
      }

      // ── Step 2 (conditional): queue ACC claim for admin ────────────────────
      // Admin files ACC claims by logging in to the ACC portal directly (2026-12-03
      // flow change — no auto-API lodgement). At finalise we just mark the
      // consult as pending admin filing; admin picks it up from Admin > ACC,
      // creates the claim in ACC's portal, enters the claim number back via
      // /api/acc-claim-invoice action=mark_lodged.
      //
      // Previously called /api/acc-claims here which 400'd whenever no real
      // ACC claim number was already on the consult (which is always, since
      // the number is only knowable after admin files). UI then showed
      // "Failed — retry from PMS" which was misleading — the claim was fine,
      // just not yet filed.
      const accStepIdx = isAcc ? 2 : -1
      if (isAcc) {
        setStep(accStepIdx, { status: 'running' })
        try {
          await updateConsultation(id, { acc_claim_status: 'pending_admin_filing' })
          result.accClaimPending = true
          setStep(accStepIdx, { status: 'done', detail: 'Queued for admin filing' })
        } catch (e) {
          result.accError = e?.message || 'Could not mark claim as pending'
          setStep(accStepIdx, { status: 'error', detail: 'Could not mark claim as pending — admin will still see it in ACC tab' })
        }
      }

      // ── Step 3: Patient email ────────────────────────────────────────────────
      const emailStepIdx = isAcc ? 3 : 2
      setStep(emailStepIdx, { status: 'running' })
      if (consult.patient_email) {
        apiFetch('/api/send-email', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body: JSON.stringify({
            to:consult.patient_email,
            name:`${consult.patient_first_name} ${consult.patient_last_name}`,
            noteText, notes:{}, actions:actionsRef.current,
            consult:{ chief_complaint:consult.chief_complaint },
            consultationId:id,
            accClaimNumber: result.accClaimNumber || undefined,
            // Continuity signals: server injects the enrolment-guidance block
            // (with a link to the record-forward portal) for no-GP patients.
            continuityDisposition: contDisposition,
            patientHasGp: !!(contGpName || consult.gp_name),
          }),
        }).catch(() => {})
        // Free basic payment receipt — fire-and-forget, idempotent server-side
        // via consultations.basic_receipt_sent_at. Separate email from the
        // clinical summary above so patients can file it with expenses.
        apiFetch('/api/send-email', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body: JSON.stringify({ isBasicReceipt: true, consultationId: id }),
        }).catch(() => {})
      }
      setStep(emailStepIdx, { status: 'done', detail: consult.patient_email || 'No email on file' })

      sessionStorage.removeItem(draftKey)
      setFinaliseResult({ ...result, steps: currentSteps })
    } catch (e) {
      console.error('finalise error:', e)
      setFinalising(false)
    }
  }

  // ── Render ────────────────────────────────────────────────────────────────────

  // popupMode wrapper — renders notes as a large modal overlay on top of
  // the ClinicianPatient chart instead of a full page. Provider closes it
  // via the header ✕ button (calls onEnd) or by finishing the note flow
  // (which routes through finishSession → onEnd).
  const wrapPopup = (children) => {
    if (!popupMode) return children
    return (
      <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.55)', backdropFilter:'blur(4px)', zIndex:150, display:'flex', alignItems:'center', justifyContent:'center', padding:'2vh 2vw', fontFamily:FF }}>
        <div style={{ background:'white', width:'100%', maxWidth:960, height:'96dvh', borderRadius:16, boxShadow:'0 24px 48px rgba(0,0,0,.35)', overflow:'hidden', display:'flex', flexDirection:'column', position:'relative' }}>
          <button
            onClick={() => finishSession('/provider')}
            title="Close notes (discards nothing; drafts autosave)"
            style={{ position:'absolute', top:12, right:12, zIndex:2, width:36, height:36, borderRadius:'50%', border:'none', background:'rgba(0,0,0,.06)', color:NAVY, fontSize:'1.125rem', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}
          >✕</button>
          <div style={{ flex:1, overflowY:'auto' }}>{children}</div>
        </div>
      </div>
    )
  }

  if (loading) return wrapPopup(
    <div style={{ height: popupMode ? '100%' : '100dvh', display:'flex', alignItems:'center', justifyContent:'center', background:'#F0F2F5' }}>
      <div style={{ width:36, height:36, border:'3px solid #D4EEF0', borderTopColor:TEAL, borderRadius:'50%', animation:'spin .8s linear infinite' }} />
</div>
  )

  if (!consult) return wrapPopup(
    <div style={{ height: popupMode ? '100%' : '100dvh', display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', fontFamily:FF, gap:'1rem', padding:'2rem', textAlign:'center' }}>
      <div style={{ fontSize:'2rem' }}>⚠️</div>
      <div style={{ fontSize:'1.125rem', fontWeight:700, color:NAVY }}>Couldn't load this consultation</div>
      {loadError && <div style={{ fontSize:'.875rem', color:'#6B7280', maxWidth:480 }}>{loadError}</div>}
      <div style={{ fontSize:'.8125rem', color:'#6B7280', maxWidth:480, lineHeight:1.5 }}>
        The transcript and any notes you already recorded are saved. Reloading this page will bring them back — nothing was lost.
      </div>
      <div style={{ display:'flex', gap:'.75rem', marginTop:'.5rem' }}>
        <button onClick={() => window.location.reload()} style={{ background:TEAL, color:'white', border:'none', padding:'12px 24px', borderRadius:10, fontFamily:FF, cursor:'pointer', fontWeight:700 }}>
          Reload notes
        </button>
        <button onClick={() => finishSession('/provider')} style={{ background:'white', color:NAVY, border:'1.5px solid #E2E8F0', padding:'12px 24px', borderRadius:10, fontFamily:FF, cursor:'pointer' }}>
          ← Back to queue
        </button>
      </div>
    </div>
  )

  const isAcc           = consult.acc_eligible === 'yes'
  const isFinalised     = !!consult.notes_finalised
  const isAsyncMessage  = consult.consultation_subtype === 'async_message' || consult.consultation_type === 'message'
  const isAlreadyResponded = isAsyncMessage && !!consult.async_response
  const patientName     = `${consult.patient_first_name} ${consult.patient_last_name}`
  const providerName    = sessionStorage.getItem('providerDisplayName') || 'Treating clinician'
  const asyncDeadline   = consult.async_deadline
  const isOverdue       = asyncDeadline && !isAlreadyResponded && new Date(asyncDeadline) < Date.now()

  return wrapPopup(
    <div style={{ minHeight: popupMode ? '100%' : '100dvh', background:'#F0F2F5', fontFamily:FF }}>

      {/* Finalising progress overlay */}
      {finalising && finaliseSteps.length > 0 && !finaliseResult && (
        <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.95)', zIndex:999, display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', gap:'1.25rem', padding:'2rem' }}>
          <div style={{ width:48, height:48, border:'4px solid rgba(255,255,255,.2)', borderTopColor:'#D4EEF0', borderRadius:'50%', animation:'spin .8s linear infinite', marginBottom:'.5rem' }} />
          <div style={{ color:'white', fontSize:'1.125rem', fontWeight:800, marginBottom:'.25rem' }}>Finalising consultation…</div>
          <div style={{ background:'rgba(255,255,255,.07)', borderRadius:16, padding:'1.25rem 1.5rem', width:'100%', maxWidth:360, display:'flex', flexDirection:'column', gap:'.75rem' }}>
            {finaliseSteps.map((step, i) => (
              <div key={i} style={{ display:'flex', alignItems:'flex-start', gap:'.75rem' }}>
                <div style={{ width:22, height:22, borderRadius:'50%', flexShrink:0, marginTop:1, display:'flex', alignItems:'center', justifyContent:'center',
                  background: step.status==='done'?'#059669':step.status==='error'?'#DC2626':step.status==='running'?'transparent':'rgba(255,255,255,.15)',
                  border: step.status==='running'?'2px solid rgba(255,255,255,.4)':'2px solid transparent',
                }}>
                  {step.status==='done'  && <span style={{color:'white',fontSize:12,fontWeight:700}}>✓</span>}
                  {step.status==='error' && <span style={{color:'white',fontSize:12,fontWeight:700}}>✕</span>}
                  {step.status==='running' && <div style={{width:8,height:8,borderRadius:'50%',background:'rgba(255,255,255,.6)',animation:'pulse 1s ease-in-out infinite'}} />}
                  {step.status==='pending' && <div style={{width:6,height:6,borderRadius:'50%',background:'rgba(255,255,255,.25)'}} />}
                </div>
                <div>
                  <div style={{ color: step.status==='done'?'#6EE7B7':step.status==='error'?'#FCA5A5':step.status==='running'?'white':'rgba(255,255,255,.45)', fontWeight:step.status==='running'?700:400, fontSize:'.9375rem' }}>
                    {step.label}
                  </div>
                  {step.detail && <div style={{ fontSize:'.75rem', color:'rgba(255,255,255,.4)', marginTop:2 }}>{step.detail}</div>}
                </div>
              </div>
            ))}
          </div>
</div>
      )}

      {/* Finalise result overlay */}
      {finaliseResult && (
        <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.97)', zIndex:999, display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', padding:'2rem', gap:'1rem' }}>
          <div style={{ fontSize:'3rem', marginBottom:'.25rem' }}>✓</div>
          <div style={{ color:'white', fontSize:'1.25rem', fontWeight:800 }}>Consultation complete</div>
          <div style={{ background:'rgba(255,255,255,.07)', borderRadius:16, padding:'1.25rem 1.5rem', width:'100%', maxWidth:360, display:'flex', flexDirection:'column', gap:'.625rem' }}>
            {finaliseResult.accClaimNumber && (
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                <span style={{ color:'rgba(255,255,255,.6)', fontSize:'.875rem' }}>ACC claim</span>
                <span style={{ color:'#6EE7B7', fontWeight:700, fontSize:'.9375rem' }}>
                  {finaliseResult.accClaimNumber}{finaliseResult.accSimulated ? ' (test)' : ''}
                </span>
              </div>
            )}
            {finaliseResult.accClaimPending && !finaliseResult.accClaimNumber && (
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                <span style={{ color:'rgba(255,255,255,.6)', fontSize:'.875rem' }}>ACC claim</span>
                <span style={{ color:'#6EE7B7', fontWeight:600, fontSize:'.8125rem' }}>✓ Queued for admin filing</span>
              </div>
            )}
            {finaliseResult.accError && !finaliseResult.accClaimPending && (
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                <span style={{ color:'rgba(255,255,255,.6)', fontSize:'.875rem' }}>ACC claim</span>
                <span style={{ color:'#FCA5A5', fontWeight:600, fontSize:'.8125rem' }}>Not saved — check Admin &gt; ACC</span>
              </div>
            )}
            {finaliseResult.chargeCents > 0 && !finaliseResult.chargeError && (
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                <span style={{ color:'rgba(255,255,255,.6)', fontSize:'.875rem' }}>Charged</span>
                <span style={{ color:'white', fontWeight:700 }}>${(finaliseResult.chargeCents/100).toFixed(2)}</span>
              </div>
            )}
            {finaliseResult.chargeCents === 0 && !finaliseResult.chargeError && (consult?.consultation_type === 'employee' || consult?.employer_paid === true) && (
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                <span style={{ color:'rgba(255,255,255,.6)', fontSize:'.875rem' }}>Billed to</span>
                <span style={{ color:'#6EE7B7', fontWeight:700, fontSize:'.9375rem' }}>{consult?.employer_name || 'employer'}</span>
              </div>
            )}
            {finaliseResult.chargeError && (
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', flexDirection:'column', gap:'.25rem' }}>
                <span style={{ color:'rgba(255,255,255,.6)', fontSize:'.875rem' }}>Payment</span>
                <span style={{ color:'#FCA5A5', fontSize:'.8125rem', textAlign:'right' }}>
                  Not charged — {finaliseResult.chargeError}
                </span>
              </div>
            )}
          </div>
          <button onClick={() => finishSession('/provider')}
            style={{ marginTop:'.5rem', background:TEAL, color:'white', border:'none', padding:'14px 32px', borderRadius:12, fontFamily:FF, fontWeight:800, fontSize:'1rem', cursor:'pointer', minHeight:52 }}>
            ← Next patient
          </button>
        </div>
      )}

      {/* Generating overlay */}
      {generating && (
        <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.9)', zIndex:999, display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', gap:'1rem' }}>
          <div style={{ width:44, height:44, border:'4px solid rgba(255,255,255,.2)', borderTopColor:'#D4EEF0', borderRadius:'50%', animation:'spin .8s linear infinite' }} />
          <div style={{ color:'white', fontSize:'1.125rem', fontWeight:700 }}>Tere Scribe generating notes…</div>
          <div style={{ color:'rgba(255,255,255,.5)', fontSize:'.875rem', textAlign:'center', maxWidth:320 }}>Analysing transcript and triage data<br />This takes about 20 seconds</div>
</div>
      )}

      {/* Top bar */}
      <div style={{ background:NAVY, padding:'14px 16px', display:'flex', alignItems:'center', justifyContent:'space-between', position:'sticky', top:0, zIndex:10 }}>
        <button onClick={() => finishSession('/provider')}
          style={{ background:'rgba(255,255,255,.1)', border:'none', color:'rgba(255,255,255,.7)', padding:'8px 14px', borderRadius:8, cursor:'pointer', fontFamily:FF, fontSize:'.875rem', minHeight:44 }}>
          ← Queue
        </button>
        <div style={{ textAlign:'center' }}>
          <div onClick={() => navigate('/clinician/dashboard')}
            style={{ fontFamily:'Cormorant Garamond, serif', fontStyle:'italic', color:'#D4EEF0', fontSize:'1.1rem', lineHeight:1, cursor:'pointer', userSelect:'none' }}
            role="link" aria-label="Tere Health — go to dashboard">Tere</div>
          <div style={{ color:'rgba(255,255,255,.45)', fontSize:'.6875rem' }}>
            {isAsyncMessage ? '💬 Message' : 'Clinical notes'}
          </div>
        </div>
        {isFinalised || isAlreadyResponded
          ? <span style={{ background:'#065F46', color:'#6EE7B7', fontSize:'.6875rem', fontWeight:700, padding:'4px 10px', borderRadius:99 }}>DONE</span>
          : isOverdue
          ? <span style={{ background:'#DC2626', color:'white', fontSize:'.6875rem', fontWeight:700, padding:'4px 10px', borderRadius:99 }}>OVERDUE</span>
          : <div style={{ width:72 }} />
        }
      </div>

      <div style={{ padding:'1rem', paddingBottom:24 }}>

        {/* Patient header */}
        <div style={{ background:'white', borderRadius:14, padding:'1.25rem', marginBottom:12, border:'1px solid #E2E8F0', borderTop:`4px solid ${isAsyncMessage ? '#1D4ED8' : TEAL}` }}>
          <h2 style={{ fontSize:'1.25rem', fontWeight:800, color:NAVY, margin:'0 0 4px' }}>{patientName}</h2>
          <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:10 }}>
            NHI: {consult.patient_nhi || '—'} · {new Date(consult.created_at).toLocaleDateString('en-NZ', { timeZone: 'Pacific/Auckland' })}
            {isAsyncMessage && (
              <span style={{ marginLeft:8, background:'#DBEAFE', color:'#1D4ED8', borderRadius:99, padding:'1px 8px', fontWeight:700, fontSize:'.75rem' }}>
                💬 Message consultation
              </span>
            )}
          </div>
          <div style={{ background:'#F8FAFC', borderRadius:8, padding:'10px 12px', fontSize:'.9375rem', color:'#374151' }}>
            {consult.chief_complaint}
          </div>
          {genError && (
            <div style={{ marginTop:10, background:'#FEF2F2', border:'1px solid #FECACA', borderRadius:8, padding:'10px 12px', fontSize:'.8125rem', color:'#DC2626', display:'flex', alignItems:'center', justifyContent:'space-between' }}>
              <span>Generation failed</span>
              <button onClick={() => runGenerate(consult)} style={{ background:'#DC2626', color:'white', border:'none', borderRadius:6, padding:'4px 10px', cursor:'pointer', fontFamily:FF, fontSize:'.75rem', fontWeight:700 }}>Retry</button>
            </div>
          )}
        </div>

        {/* ── SUPPORT TICKET banner — shown when opened from Messages tab ────── */}
        {ticket && (
          <div style={{ background:'#FFF7ED', borderRadius:14, padding:'1.25rem', marginBottom:12, border:'1.5px solid #FED7AA' }}>
            <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:8 }}>
              <span style={{ fontSize:'.6875rem', fontWeight:800, textTransform:'uppercase', letterSpacing:'.05em', color:'#9A3412' }}>
                🎫 Patient support request
              </span>
              <span style={{ background:'#F97316', color:'white', fontSize:'.625rem', fontWeight:700, padding:'2px 8px', borderRadius:99 }}>
                {ticket.category?.replace('_',' ')}
              </span>
            </div>
            <div style={{ fontSize:'.75rem', color:'#78350F', marginBottom:10 }}>
              From {ticket.patient_name || ticket.patient_email} · {new Date(ticket.created_at).toLocaleString('en-NZ',{ day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'})}
            </div>
            <div style={{ background:'white', borderRadius:8, padding:'12px 14px', fontSize:'.9375rem', color:'#374151', lineHeight:1.7, whiteSpace:'pre-wrap', marginBottom:12 }}>
              {ticket.message}
            </div>
            {redirectResult && (
              <div style={{ background:'#D1FAE5', border:'1px solid #6EE7B7', color:'#065F46', padding:'8px 12px', borderRadius:8, fontSize:'.8125rem', marginBottom:10 }}>
                ✓ Prescription redirected: {redirectResult.previousPharmacy || '—'} → <strong>{redirectResult.newPharmacy}</strong>
                {redirectResult.deliveryErrors?.length ? (
                  <div style={{ marginTop:6, color:'#92400E' }}>Delivery issues: {redirectResult.deliveryErrors.join('; ')}</div>
                ) : null}
              </div>
            )}
            {ticketRxList && ticketRxList.length > 0 && (
              <div>
                <div style={{ fontSize:'.75rem', fontWeight:700, color:'#9A3412', marginBottom:6 }}>Prescriptions on this consult</div>
                {ticketRxList.map(rx => (
                  <div key={rx.id} style={{ background:'white', borderRadius:8, padding:'10px 12px', marginBottom:6, display:'flex', alignItems:'center', gap:10, border:'1px solid #FED7AA' }}>
                    <div style={{ flex:1, fontSize:'.8125rem' }}>
                      <div style={{ fontWeight:700, color:NAVY }}>{rx.drug}</div>
                      <div style={{ color:'#6B7280' }}>
                        {rx.directions} · Qty {rx.quantity} · Pharmacy: {rx.pharmacy_name || '—'}
                        {rx.redirected_at && <span style={{ color:'#059669', marginLeft:6 }}>· redirected {new Date(rx.redirected_at).toLocaleDateString('en-NZ')}</span>}
                      </div>
                    </div>
                    <button onClick={() => setRedirectingRx(rx)}
                      style={{ background:TEAL, color:'white', border:'none', padding:'6px 12px', borderRadius:6, fontFamily:FF, fontSize:'.75rem', fontWeight:700, cursor:'pointer' }}>
                      Change pharmacy →
                    </button>
                  </div>
                ))}
              </div>
            )}
            {ticketRxList && ticketRxList.length === 0 && (
              <div style={{ fontSize:'.8125rem', color:'#78350F', fontStyle:'italic' }}>No prescriptions on this consult.</div>
            )}
          </div>
        )}

        {redirectingRx && (
          <ChangePharmacyModal
            rx={redirectingRx}
            onClose={() => setRedirectingRx(null)}
            onDone={async (result) => {
              setRedirectResult(result)
              setRedirectingRx(null)
              // Reload the rx list to show the updated pharmacy
              try {
                const pRes = await apiFetch(`/api/prescriptions?consultationId=${consult.id}`)
                const pData = await pRes.json()
                if (pRes.ok && Array.isArray(pData.prescriptions)) setTicketRxList(pData.prescriptions)
              } catch {}
            }}
          />
        )}

        {/* ── ASYNC MESSAGE — Patient message panel ───────────────────────────── */}
        {isAsyncMessage && (
          <div style={{ background:'white', borderRadius:14, padding:'1.25rem', marginBottom:12, border:'1.5px solid #BFDBFE' }}>
            <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:12 }}>
              <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#1D4ED8' }}>
                Patient message
              </div>
              {asyncDeadline && (
                <div style={{ fontSize:'.75rem', fontWeight:600, color: isOverdue ? '#DC2626' : '#6B7280' }}>
                  {isAlreadyResponded ? '✓ Responded' : isOverdue ? '⚠ Overdue' : `Due ${formatDeadline(asyncDeadline)}`}
                </div>
              )}
            </div>

            {consult.async_symptom_detail ? (
              <div style={{ background:'#EFF6FF', borderRadius:10, padding:'12px 14px', marginBottom:10, fontSize:'.9375rem', color:'#1A2A33', lineHeight:1.75, whiteSpace:'pre-wrap' }}>
                {consult.async_symptom_detail}
              </div>
            ) : (
              <div style={{ color:'#9CA3AF', fontSize:'.875rem', marginBottom:10, fontStyle:'italic' }}>No symptom detail provided</div>
            )}

            {(consult.async_symptom_progression || consult.async_daily_impact) && (
              <div style={{ display:'flex', gap:8, flexWrap:'wrap', marginBottom:10 }}>
                {consult.async_symptom_progression && (
                  <span style={{ background:'#EEF2FF', color:'#4338CA', fontSize:'.8125rem', padding:'4px 10px', borderRadius:99, fontWeight:600 }}>
                    {consult.async_symptom_progression}
                  </span>
                )}
                {consult.async_daily_impact && (
                  <span style={{ background:'#FEF9EC', color:'#92400E', fontSize:'.8125rem', padding:'4px 10px', borderRadius:99, fontWeight:600 }}>
                    {consult.async_daily_impact}
                  </span>
                )}
              </div>
            )}

            {consult.async_requests?.length > 0 && (
              <div style={{ display:'flex', flexWrap:'wrap', gap:6, marginBottom:10 }}>
                <span style={{ fontSize:'.6875rem', color:'#9CA3AF', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', alignSelf:'center', marginRight:2 }}>Requests:</span>
                {consult.async_requests.map(r => (
                  <span key={r} style={{ background:'#EFF9F9', color:TEAL, fontSize:'.75rem', padding:'3px 9px', borderRadius:99, border:`1px solid ${TEAL}33`, fontWeight:600 }}>
                    {r}
                  </span>
                ))}
              </div>
            )}

            {consult.async_photo_urls?.length > 0 && (
              <div>
                <div style={{ fontSize:'.6875rem', color:'#9CA3AF', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', marginBottom:6 }}>
                  Photos ({consult.async_photo_urls.length})
                </div>
                <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
                  {consult.async_photo_urls.map((url, i) => (
                    <a key={i} href={url} target="_blank" rel="noreferrer"
                      style={{ display:'block', borderRadius:8, overflow:'hidden', border:'1px solid #E2E8F0', flexShrink:0 }}>
                      <img src={url} alt={`Patient photo ${i+1}`}
                        style={{ width:90, height:90, objectFit:'cover', display:'block' }} />
                    </a>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── ASYNC MESSAGE — Thread ───────────────────────────────────────────── */}
        {isAsyncMessage && !isAlreadyResponded && (
          <div style={{ background:NAVY, borderRadius:14, marginBottom:12, overflow:'hidden' }}>
            <div style={{ padding:'10px 14px', borderBottom:'1px solid rgba(255,255,255,.08)', display:'flex', alignItems:'center', justifyContent:'space-between' }}>
              <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'rgba(212,238,240,.5)' }}>
                Thread
              </div>
              <div style={{ fontSize:'.6875rem', color:'rgba(212,238,240,.25)' }}>Messages here notify patient by email</div>
            </div>

            <div ref={threadScrollRef} style={{ minHeight:72, maxHeight:260, overflowY:'auto', WebkitOverflowScrolling:'touch', padding:'10px 12px', display:'flex', flexDirection:'column', gap:6 }}>
              {threadMsgs.length === 0 && (
                <div style={{ color:'rgba(212,238,240,.25)', fontSize:'.8125rem', textAlign:'center', padding:'16px 0' }}>
                  No messages yet
                </div>
              )}
              {threadMsgs.map(msg => {
                const isProvider = msg.sender === 'provider'
                const isOpt      = String(msg.id).startsWith('opt-')
                return (
                  <div key={msg.id} style={{ display:'flex', justifyContent: isProvider ? 'flex-end' : 'flex-start' }}>
                    <div style={{
                      maxWidth:'80%',
                      background: isProvider ? TEAL : 'rgba(255,255,255,.12)',
                      color:'white',
                      borderRadius: isProvider ? '12px 12px 3px 12px' : '12px 12px 12px 3px',
                      padding:'7px 11px',
                      fontSize:'.875rem',
                      lineHeight:1.55,
                      opacity: isOpt ? .6 : 1,
                      transition:'opacity .2s',
                    }}>
                      <div style={{ fontSize:'.625rem', opacity:.5, marginBottom:2 }}>
                        {isProvider ? 'You' : patientName} · {new Date(msg.created_at).toLocaleTimeString('en-NZ', { hour:'2-digit', minute:'2-digit' })}
                      </div>
                      {msg.message}
                    </div>
                  </div>
                )
              })}
            </div>

            <div style={{ padding:'8px 10px', borderTop:'1px solid rgba(255,255,255,.08)', display:'flex', gap:6, alignItems:'flex-end' }}>
              <textarea
                value={threadInput}
                onChange={e => setThreadInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendThreadMsg() } }}
                placeholder="Ask a clarifying question… (Enter to send)"
                rows={1}
                style={{ flex:1, background:'rgba(255,255,255,.1)', border:'1px solid rgba(255,255,255,.15)', borderRadius:8, padding:'8px 12px', color:'white', fontFamily:FF, fontSize:'.9375rem', outline:'none', resize:'none', maxHeight:80, lineHeight:1.4, boxSizing:'border-box' }}
                onInput={e => { e.target.style.height='auto'; e.target.style.height = Math.min(e.target.scrollHeight,80)+'px' }}
              />
              <button onClick={sendThreadMsg} disabled={threadSending || !threadInput.trim()}
                style={{ width:40, height:40, borderRadius:8, background: threadInput.trim() ? TEAL : 'rgba(255,255,255,.1)', border:'none', color:'white', fontWeight:700, fontSize:'1.1rem', cursor: threadInput.trim() ? 'pointer' : 'default', opacity: threadSending ? .5 : 1, flexShrink:0, display:'flex', alignItems:'center', justifyContent:'center' }}>
                {threadSending ? '…' : '↑'}
              </button>
            </div>
          </div>
        )}

        {/* ── ASYNC MESSAGE — Response composer ───────────────────────────────── */}
        {isAsyncMessage && !isAlreadyResponded && (
          <div style={{ background:'white', borderRadius:14, marginBottom:12, border:'1.5px solid #BBF7D0', overflow:'hidden' }}>
            <div style={{ padding:'14px 16px', display:'flex', alignItems:'center', justifyContent:'space-between', borderBottom:'1px solid #F3F4F6' }}>
              <span style={{ fontWeight:700, fontSize:'.9375rem', color:NAVY }}>Response to patient</span>
              <div style={{ display:'flex', gap:6 }}>
                <button onClick={generateAsyncDraft} disabled={asyncGenerating}
                  style={{ background:'#EFF9F9', border:`1px solid ${TEAL}44`, color:TEAL, borderRadius:8, padding:'5px 10px', fontSize:'.75rem', fontWeight:700, cursor:'pointer', fontFamily:FF, minHeight:34, opacity: asyncGenerating ? .6 : 1 }}>
                  {asyncGenerating ? 'Drafting…' : '✨ AI draft'}
                </button>
                {asyncResponse.trim() && (
                  <button onClick={polishAsyncResponse} disabled={asyncPolishing}
                    style={{ background:'#EFF9F9', border:`1px solid ${TEAL}44`, color:TEAL, borderRadius:8, padding:'5px 10px', fontSize:'.75rem', fontWeight:700, cursor:'pointer', fontFamily:FF, minHeight:34, opacity: asyncPolishing ? .6 : 1 }}>
                    {asyncPolishing ? 'Polishing…' : '✨ Polish'}
                  </button>
                )}
              </div>
            </div>

            <textarea
              value={asyncResponse}
              onChange={e => setAsyncResponse(e.target.value)}
              rows={9}
              placeholder="Write your response to the patient here…&#10;&#10;Tip: use 'AI draft' to generate a response based on the patient's message and your thread messages, then edit as needed."
              style={{ width:'100%', boxSizing:'border-box', border:'none', padding:'12px 16px', fontFamily:FF, fontSize:'.9375rem', lineHeight:1.75, resize:'vertical', outline:'none', color:'#1A2A33' }}
            />

            <div style={{ padding:'0 16px 16px', display:'flex', flexDirection:'column', gap:8 }}>
              {/* Primary — send response */}
              <button
                onClick={sendAsyncResponse}
                disabled={!asyncResponse.trim() || asyncSending}
                style={{ width:'100%', minHeight:56, borderRadius:12, border:'none', background: asyncResponse.trim() ? GREEN : '#E2E8F0', color: asyncResponse.trim() ? 'white' : '#9CA3AF', fontFamily:FF, fontWeight:800, fontSize:'1.0625rem', cursor: asyncResponse.trim() ? 'pointer' : 'not-allowed', boxShadow: asyncResponse.trim() ? '0 4px 16px rgba(5,150,105,.3)' : 'none', transition:'all .2s' }}>
                {asyncSending ? 'Sending…' : `✓ Send response · $25 charged`}
              </button>

              {/* Escalation row */}
              <div style={{ display:'flex', gap:6 }}>
                <button onClick={() => { setEscalate('phone'); setEscalateNote('') }}
                  style={{ flex:1, minHeight:44, borderRadius:10, border:'1.5px solid #E2E8F0', background:'white', color:'#6B7280', fontFamily:FF, fontSize:'.8125rem', fontWeight:600, cursor:'pointer' }}>
                  📞 Upgrade to call
                </button>
                <button onClick={() => { setEscalate('gp'); setEscalateNote('') }}
                  style={{ flex:1, minHeight:44, borderRadius:10, border:'1.5px solid #E2E8F0', background:'white', color:'#6B7280', fontFamily:FF, fontSize:'.8125rem', fontWeight:600, cursor:'pointer' }}>
                  🏥 Refer in person
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ── ASYNC MESSAGE — Already responded ───────────────────────────────── */}
        {isAsyncMessage && isAlreadyResponded && (
          <div style={{ background:'#F0FDF4', borderRadius:14, padding:'1.25rem', marginBottom:12, border:'1.5px solid #BBF7D0' }}>
            <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#065F46', marginBottom:10 }}>
              ✓ Response sent {consult.async_responded_at ? new Date(consult.async_responded_at).toLocaleString('en-NZ', { day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' }) : ''}
            </div>
            <div style={{ background:'white', borderRadius:10, padding:'12px 14px', fontSize:'.9375rem', color:'#1A2A33', lineHeight:1.75, whiteSpace:'pre-wrap' }}>
              {consult.async_response}
            </div>
          </div>
        )}

        {/* Rx / XR actions */}
        <div style={{ background:'white', borderRadius:14, padding:'1rem 1.25rem', marginBottom:12, border:'1px solid #E2E8F0' }}>
          {nhiCheck?.deceased && (
            <div style={{ background:'#1F2937', color:'#F9FAFB', padding:'.5rem .75rem', borderRadius:8, marginBottom:10, fontSize:'.8125rem' }}>
              <strong>Patient deceased (NHI).</strong> Date of death: {nhiCheck.deceasedDateTime || 'not recorded'}. Prescribing and referrals are disabled.
            </div>
          )}
          {nhiCheck?.mismatch && nhiCheck.mismatch.fields?.length > 0 && !nhiCheck.deceased && !nhiCheck?.verification?.nhi_verified_at && (
            <div style={{ background:'#FEF3C7', border:'1px solid #D97706', padding:'.5rem .75rem', borderRadius:8, marginBottom:10, fontSize:'.8125rem', color:'#78350F' }}>
              <strong>NHI mismatch ({nhiCheck.mismatch.fields.join(', ')}).</strong> Confirm identity with the patient before prescribing or referring.
            </div>
          )}
          <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:10 }}>Actions</div>
          <div style={{ display:'flex', gap:8, marginBottom: actionsRef.current.length ? 10 : 0 }}>
            {!isFinalised && !isAlreadyResponded && (
              <>
                <button onClick={() => setModals(m => ({ ...m, rx:true }))}
                  disabled={!!nhiCheck?.deceased}
                  title={nhiCheck?.deceased ? 'Patient recorded as deceased on NHI — prescribing disabled' : ''}
                  style={{ flex:1, minHeight:44, borderRadius:10, border:'1.5px solid #E2E8F0', background: nhiCheck?.deceased ? '#F3F4F6' : 'white', color: nhiCheck?.deceased ? '#9CA3AF' : NAVY, fontFamily:FF, fontSize:'.875rem', fontWeight:700, cursor: nhiCheck?.deceased ? 'not-allowed' : 'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:6 }}>
                  💊 Prescribe
                </button>
                <button onClick={() => setModals(m => ({ ...m, xr:true }))}
                  disabled={!!nhiCheck?.deceased}
                  title={nhiCheck?.deceased ? 'Patient recorded as deceased on NHI — referrals disabled' : ''}
                  style={{ flex:1, minHeight:44, borderRadius:10, border:'1.5px solid #E2E8F0', background: nhiCheck?.deceased ? '#F3F4F6' : 'white', color: nhiCheck?.deceased ? '#9CA3AF' : NAVY, fontFamily:FF, fontSize:'.875rem', fontWeight:700, cursor: nhiCheck?.deceased ? 'not-allowed' : 'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:6 }}>
                  🩻 Imaging
                </button>
                <button onClick={() => setModals(m => ({ ...m, labs:true }))}
                  disabled={!!nhiCheck?.deceased}
                  title={nhiCheck?.deceased ? 'Patient recorded as deceased on NHI — lab orders disabled' : ''}
                  style={{ flex:1, minHeight:44, borderRadius:10, border:'1.5px solid #E2E8F0', background: nhiCheck?.deceased ? '#F3F4F6' : 'white', color: nhiCheck?.deceased ? '#9CA3AF' : NAVY, fontFamily:FF, fontSize:'.875rem', fontWeight:700, cursor: nhiCheck?.deceased ? 'not-allowed' : 'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:6 }}>
                  🧪 Labs
                </button>
                <button onClick={() => setModals(m => ({ ...m, medcert:true }))}
                  style={{ flex:1, minHeight:44, borderRadius:10, border:'1.5px solid #E2E8F0', background: medCertSent ? '#D1FAE5' : 'white', color: medCertSent ? '#065F46' : NAVY, fontFamily:FF, fontSize:'.875rem', fontWeight:700, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:6 }}>
                  {medCertSent ? '✓ Med cert sent' : '📄 Med cert'}
                </button>
              </>
            )}
          </div>
          {actionsRef.current.length > 0 && (
            <div style={{ display:'flex', flexDirection:'column', gap:6 }}>
              {actionsRef.current.map((a, i) => {
                const chipBg = a.type === 'prescription' ? '#EFF9F9'
                             : a.type === 'lab'          ? '#F0F9FF'
                                                         : '#F5F3FF'
                const chipFg = a.type === 'prescription' ? TEAL
                             : a.type === 'lab'          ? '#0369A1'
                                                         : '#7C3AED'
                const chipLabel = a.type === 'prescription' ? 'Rx'
                                : a.type === 'lab'          ? 'Lab'
                                                            : (a.investigation || 'Xr')
                const summary = a.type === 'prescription'
                  ? `${a.drug}${a.directions ? ` — ${a.directions}` : ''}${a.pending ? ' (pending approval)' : ''}`
                  : a.type === 'lab'
                    ? `${(a.tests || []).join(', ')}${a.freetext ? ` + ${a.freetext}` : ''}`
                    : `${a.bodyPart}${a.urgency ? ` — ${a.urgency}` : ''}${a.pending ? ' (pending approval)' : ''}`
                return (
                  <div key={i} style={{ display:'flex', alignItems:'center', gap:8, background: chipBg, borderRadius:8, padding:'8px 12px', fontSize:'.8125rem' }}>
                    <span style={{ fontWeight:700, color: chipFg }}>{chipLabel}</span>
                    <span style={{ color:'#374151', flex:1 }}>{summary}</span>
                  </div>
                )
              })}
            </div>
          )}
          {!isFinalised && !isAlreadyResponded && actionsRef.current.length === 0 && (
            <div style={{ fontSize:'.8125rem', color:'#9CA3AF', fontStyle:'italic' }}>No prescriptions or imaging ordered yet</div>
          )}
        </div>

        {/* Diagnosis — AI-extracted clinical impression + editable ACC ICD-10
            picker. Renders above the note so the code is visible + changeable
            without opening the ACC modal. Any change here persists to the
            consult row and pre-fills the ACC modal downstream. */}
        {(aiDx.impression || aiDx.accIcd10Code) && (
          <div style={{ background:'#F0F9FF', border:'1.5px solid #BAE6FD', borderRadius:14, padding:'12px 16px', marginBottom:12 }}>
            <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#0369A1', marginBottom:6 }}>
              Diagnosis
            </div>
            {aiDx.impression && (
              <div style={{ fontSize:'.9375rem', color:'#0C4A6E', fontWeight:600, lineHeight:1.45, marginBottom:10 }}>
                {aiDx.impression}
              </div>
            )}
            <div style={{ fontSize:'.6875rem', color:'#075985', fontWeight:600, marginBottom:6, textTransform:'uppercase', letterSpacing:'.03em' }}>
              ACC ICD-10 code {!aiDx.accIcd10Code && <span style={{ color:'#9CA3AF', fontWeight:400, textTransform:'none' }}>— search 12,494 codes</span>}
            </div>
            <AccIcd10Picker
              value={aiDx.accIcd10Code || ''}
              label={aiDx.accIcd10Description || ''}
              recommendedCode={aiDx.accIcd10Code || null}
              onPick={async (code, description) => {
                setAiDx(prev => ({ ...prev, accIcd10Code: code, accIcd10Description: description }))
                try { await updateConsultation(id, { acc_icd10_code: code, acc_icd10_description: description }) } catch {}
              }}
            />
            {/* Inline ACC confirm — folds the previously-separate "Convert to
                ACC claim" button into the Diagnosis card since the AI has
                already extracted everything the ACC45 needs. Same modal, same
                explicit consent tick still required (regulatory audit). */}
            {isNZ() && !isFinalised && aiDx.accIcd10Code && !consult?.acc_converted_by_provider && consult?.acc_eligible !== 'yes' && (
              <button type="button" onClick={() => setShowAccConvert(true)}
                style={{ marginTop:10, width:'100%', padding:'8px 12px', border:'1.5px solid #059669', borderRadius:8, background:'#ECFDF5', color:'#065F46', cursor:'pointer', fontFamily:FF, fontWeight:700, fontSize:'.8125rem' }}>
                ✓ Confirm ACC claim & lodge
              </button>
            )}
            {isNZ() && consult?.acc_converted_by_provider && (
              <div style={{ marginTop:10, padding:'6px 10px', border:'1px solid #BBF7D0', borderRadius:6, background:'#F0FDF4', color:'#065F46', fontSize:'.75rem', fontWeight:600 }}>
                ✓ ACC claim confirmed — pending admin lodgement
              </div>
            )}
          </div>
        )}

        {/* ACC Yes/No toggle — Patrick 2026-12-28 UX rewrite. Single
            question above the clinical note replaces the clunky
            "Convert to ACC" button + full-form modal + duplicate entry
            in the discharge section. Yes flips consult.acc_eligible
            which makes the existing inline ACC section (Read code /
            Mechanism / Body part) render below as the one place to
            enter those details. No duplicate typing. */}
        {!isAsyncMessage && isNZ() && (
          <div style={{ background:'white', borderRadius:14, padding:'1rem 1.25rem', marginBottom:12, border:'1.5px solid #E2E8F0' }}>
            <div style={{ display:'flex', alignItems:'center', gap:12, flexWrap:'wrap' }}>
              <div style={{ flex:'1 1 auto', minWidth:200 }}>
                <div style={{ fontWeight:700, fontSize:'.9375rem', color:NAVY }}>Is this an ACC injury consult?</div>
                <div style={{ color:'#9CA3AF', fontSize:'.75rem', marginTop:2 }}>
                  Yes opens the ACC Read code and mechanism fields below.
                </div>
              </div>
              <div style={{ display:'flex', gap:8 }}>
                <button
                  onClick={async () => {
                    if (isFinalised || accToggleBusy) return
                    setAccToggleBusy(true)
                    try {
                      // Stamp acc_provider_confirmed_at too so the server-side
                      // ACC gate (api/_consultations.js ~959) accepts the
                      // decision — flagging ACC without a decision stamp 409s
                      // on finalise (Philip Hardaker 2026-12-28).
                      await updateConsultation(id, { acc_eligible: 'yes', acc_provider_confirmed_at: new Date().toISOString() })
                      const fresh = await getConsultation(id)
                      if (fresh) setConsult(fresh)
                    } catch (e) { console.error('[acc-toggle] yes failed:', e?.message || e) }
                    setAccToggleBusy(false)
                  }}
                  disabled={isFinalised || accToggleBusy}
                  style={{
                    padding:'10px 22px', minWidth:72,
                    border:`2px solid ${isAcc ? '#2563EB' : '#E2E8F0'}`,
                    background: isAcc ? '#2563EB' : 'white',
                    color: isAcc ? 'white' : '#6B7280',
                    borderRadius:8, fontFamily:FF, fontWeight:700, fontSize:'.9375rem',
                    cursor: isFinalised || accToggleBusy ? 'default' : 'pointer',
                  }}>
                  {accToggleBusy && isAcc ? '…' : 'Yes'}
                </button>
                <button
                  onClick={async () => {
                    if (isFinalised || accToggleBusy) return
                    setAccToggleBusy(true)
                    try {
                      await updateConsultation(id, { acc_eligible: 'no', acc_provider_declined_at: new Date().toISOString() })
                      const fresh = await getConsultation(id)
                      if (fresh) setConsult(fresh)
                    } catch (e) { console.error('[acc-toggle] no failed:', e?.message || e) }
                    setAccToggleBusy(false)
                  }}
                  disabled={isFinalised || accToggleBusy}
                  style={{
                    padding:'10px 22px', minWidth:72,
                    border:`2px solid ${consult?.acc_eligible === 'no' ? '#6B7280' : '#E2E8F0'}`,
                    background: consult?.acc_eligible === 'no' ? '#6B7280' : 'white',
                    color: consult?.acc_eligible === 'no' ? 'white' : '#6B7280',
                    borderRadius:8, fontFamily:FF, fontWeight:700, fontSize:'.9375rem',
                    cursor: isFinalised || accToggleBusy ? 'default' : 'pointer',
                  }}>
                  {accToggleBusy && consult?.acc_eligible === 'no' ? '…' : 'No'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Clinical note — labelled 'internal' for async */}
        <div style={{ background:'white', borderRadius:14, border:`1.5px solid ${noteConfirmed?'#BBF7D0':'#E2E8F0'}`, marginBottom:12, overflow:'hidden' }}>
          <div style={{ padding:'14px 16px', display:'flex', alignItems:'center', gap:10 }}>
            {noteConfirmed
              ? <span style={{ width:22, height:22, borderRadius:'50%', background:GREEN, display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0 }}><span style={{ color:'white', fontSize:12, fontWeight:700 }}>✓</span></span>
              : <span style={{ width:22, height:22, borderRadius:'50%', border:'2px solid #E2E8F0', display:'inline-block', flexShrink:0 }} />
            }
            <span style={{ fontWeight:700, fontSize:'.9375rem', color:noteConfirmed?GREEN:NAVY }}>
              {isAsyncMessage ? 'Internal clinical note' : 'Clinical note'}
            </span>
            {isAsyncMessage && <span style={{ fontSize:'.6875rem', color:'#9CA3AF' }}>— not sent to patient</span>}
            {generating && <span style={{ fontSize:'.6875rem', color:'#9CA3AF', marginLeft:4 }}>Generating…</span>}
          </div>
          <div style={{ borderTop:'1px solid #F3F4F6' }}>
            <textarea
              value={noteText}
              onChange={e => { setNoteText(e.target.value); setNoteConfirmed(false) }}
              readOnly={isFinalised || isAlreadyResponded}
              rows={22}
              style={{ width:'100%', boxSizing:'border-box', border:'none', padding:'12px 16px', fontFamily:FF, fontSize:'.9375rem', lineHeight:1.7, resize:'vertical', outline:'none', color:'#1A2A33', background:noteConfirmed?'#F0FDF4':isFinalised||isAlreadyResponded?'#F8FAFC':'white' }}
            />
            {!noteConfirmed && !isFinalised && !isAlreadyResponded && (
              <div style={{ padding:'0 16px 14px' }}>
                <button onClick={() => setNoteConfirmed(true)}
                  style={{ width:'100%', minHeight:48, borderRadius:10, border:`1.5px solid ${GREEN}`, background:'#F0FDF4', color:GREEN, fontFamily:FF, fontWeight:700, fontSize:'.9375rem', cursor:'pointer' }}>
                  ✓ Confirm note
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Work capacity — ACC only. Fit/Modified/Unfit are ACC concepts
            (workability after injury). Non-ACC private consults don't need
            this field, so hide the whole block. */}
        {isAcc && (
        <div style={{ background:'white', borderRadius:14, padding:'1.25rem', marginBottom:12, border:'1px solid #E2E8F0' }}>
          <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:12 }}>Work capacity</div>
          <div style={{ display:'flex', gap:8 }}>
            {[
              { val:'fit',      label:'Fit',      color:GREEN,     bg:'#F0FDF4', border:'#BBF7D0' },
              { val:'modified', label:'Modified', color:'#D97706', bg:'#FFFBEB', border:'#FDE68A' },
              { val:'unfit',    label:'Unfit',    color:'#DC2626', bg:'#FEF2F2', border:'#FECACA' },
            ].map(o => (
              <button key={o.val} onClick={() => !(isFinalised||isAlreadyResponded) && setWorkCapacity(o.val)}
                style={{ flex:1, minHeight:52, borderRadius:10, border:`1.5px solid ${workCapacity===o.val?o.border:'#E2E8F0'}`, background:workCapacity===o.val?o.bg:'white', color:workCapacity===o.val?o.color:'#9CA3AF', fontFamily:FF, fontSize:'.8125rem', fontWeight:700, cursor:isFinalised||isAlreadyResponded?'default':'pointer' }}>
                {o.label}
              </button>
            ))}
          </div>

          {workCapacity === 'modified' && (
            <div style={{ marginTop:12 }}>
              <label style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#D97706', display:'block', marginBottom:8 }}>Duty level</label>
              <div style={{ display:'flex', gap:8, marginBottom:12 }}>
                {[{val:'sedentary',label:'Sedentary'},{val:'light',label:'Light'},{val:'moderate',label:'Moderate'}].map(o => (
                  <button key={o.val} onClick={() => !(isFinalised||isAlreadyResponded) && setDutyLevel(o.val)}
                    style={{ flex:1, minHeight:44, borderRadius:8, border:`1.5px solid ${dutyLevel===o.val?'#F59E0B':'#E2E8F0'}`, background:dutyLevel===o.val?'#FFFBEB':'white', color:dutyLevel===o.val?'#D97706':'#9CA3AF', fontFamily:FF, fontSize:'.8125rem', fontWeight:700, cursor:isFinalised||isAlreadyResponded?'default':'pointer' }}>
                    {o.label}
                  </button>
                ))}
              </div>
              <label style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', display:'block', marginBottom:6 }}>Limitations / restrictions</label>
              <textarea value={workLimitation} onChange={e => setWorkLimitation(e.target.value)} readOnly={isFinalised||isAlreadyResponded} rows={3}
                placeholder="e.g. No lifting over 5kg, no prolonged standing, avoid repetitive bending…"
                style={{ width:'100%', boxSizing:'border-box', border:'1.5px solid #E2E8F0', borderRadius:8, padding:'10px 12px', fontFamily:FF, fontSize:'.9375rem', lineHeight:1.6, resize:'none', outline:'none', background:isFinalised||isAlreadyResponded?'#F8FAFC':'white' }} />
            </div>
          )}

          {workCapacity !== 'fit' && (() => {
            // Cap RTW date at today + 14 days. Beyond that the patient needs
            // to be re-seen — a telehealth consult can't reliably predict
            // work capacity more than two weeks out. Clamps in the UI via
            // min/max attributes and re-clamps setReturnDate to be safe
            // against paste-in dates that dodge the picker.
            const today = new Date()
            const iso = (d) => d.toISOString().slice(0, 10)
            const minDate = iso(today)
            const maxDate = iso(new Date(today.getTime() + 14 * 24 * 3600 * 1000))
            return (
              <div style={{ marginTop:10 }}>
                <label style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', display:'block', marginBottom:6 }}>Return to work date <span style={{ fontWeight:400, color:'#9CA3AF', textTransform:'none', letterSpacing:0 }}>(max 2 weeks — re-see beyond)</span></label>
                <input type="date" value={returnDate} min={minDate} max={maxDate}
                  onChange={e => {
                    const v = e.target.value
                    if (!v) { setReturnDate(''); return }
                    // Reject anything outside the 2-week window even if the
                    // user typed rather than picked. Silently clamp to max
                    // so we never persist an out-of-range date.
                    if (v > maxDate) setReturnDate(maxDate)
                    else if (v < minDate) setReturnDate(minDate)
                    else setReturnDate(v)
                  }}
                  readOnly={isFinalised||isAlreadyResponded}
                  style={{ width:'100%', boxSizing:'border-box', padding:'10px 12px', border:'1.5px solid #E2E8F0', borderRadius:8, fontFamily:FF, fontSize:'1rem', outline:'none', background:isFinalised||isAlreadyResponded?'#F8FAFC':'white' }} />
              </div>
            )
          })()}
        </div>
        )}

        {/* ACC section — only for video/phone; message consultations cannot lodge ACC claims */}
        {isAcc && !isAsyncMessage && (() => {
          const filter = (accReadFilter || '').trim().toLowerCase()
          const filteredCodes = filter
            ? ACC_READ_CODES.filter(c =>
                c.code.toLowerCase().includes(filter) ||
                c.label.toLowerCase().includes(filter))
            : ACC_READ_CODES
          const selectedKnown = accReadCode && ACC_READ_CODES.some(c => c.code === accReadCode)
          return (
          <div style={{ background:'#EFF6FF', borderRadius:14, padding:'1.25rem', marginBottom:12, border:'1px solid #BFDBFE' }}>
            <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#1D4ED8', marginBottom:12 }}>ACC section</div>
            <div style={{ marginBottom:10 }}>
              <label style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#3B82F6', display:'block', marginBottom:6 }}>Read code</label>
              {/* Filter box narrows the picker by code or label — type "hand"
                  or "S619" to find the matching code. If the exact code the
                  provider wants isn't in the shortlist, they can type it into
                  the free-text override below. */}
              <input value={accReadFilter} onChange={e => setAccReadFilter(e.target.value)}
                placeholder="Search by code or injury (e.g. hand, S619, wrist)…"
                readOnly={isFinalised||isAlreadyResponded}
                style={{ width:'100%', boxSizing:'border-box', padding:'8px 10px', border:'1.5px solid #BFDBFE', borderRadius:8, fontFamily:FF, fontSize:'.875rem', outline:'none', background:isFinalised||isAlreadyResponded?'#F0F6FF':'white', marginBottom:6 }} />
              <select value={selectedKnown ? accReadCode : ''} onChange={e => { setAccReadCode(e.target.value); setAccReadFilter('') }} disabled={isFinalised||isAlreadyResponded}
                style={{ width:'100%', padding:'10px 12px', border:'1.5px solid #BFDBFE', borderRadius:8, fontFamily:FF, fontSize:'1rem', outline:'none', background:isFinalised||isAlreadyResponded?'#F0F6FF':'white', WebkitAppearance:'none', appearance:'none' }}>
                <option value="">{filter && filteredCodes.length === 0 ? 'No matches — use override below' : 'Select Read code…'}</option>
                {filteredCodes.map(c => <option key={c.code} value={c.code}>{c.code} — {c.label}</option>)}
              </select>
              {/* Free-text override: any ICD-10 code the provider knows. Keeps
                  the shortlist sensible while not forcing them to re-pick when
                  the specific code isn't curated (e.g. a rare dislocation). */}
              <input value={selectedKnown ? '' : accReadCode} onChange={e => setAccReadCode(e.target.value.toUpperCase())}
                placeholder="Or type any ICD-10 code (overrides the picker)"
                readOnly={isFinalised||isAlreadyResponded}
                style={{ width:'100%', boxSizing:'border-box', padding:'8px 10px', border:'1.5px solid #DBEAFE', borderRadius:8, fontFamily:FF, fontSize:'.8125rem', outline:'none', background:isFinalised||isAlreadyResponded?'#F0F6FF':'white', marginTop:6 }} />
            </div>
            <div style={{ marginBottom:10 }}>
              <label style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#3B82F6', display:'block', marginBottom:6 }}>Date of injury</label>
              {/* Patient's triage answer pre-fills via consult.acc_injury_date.
                  Clamp to today so a provider can't type a future date, which
                  ACC45 would reject at lodgement. */}
              <input type="date" value={accInjuryDate} onChange={e => setAccInjuryDate(e.target.value)}
                max={new Date().toLocaleDateString('en-CA', { timeZone:'Pacific/Auckland' })}
                readOnly={isFinalised||isAlreadyResponded}
                style={{ width:'100%', boxSizing:'border-box', padding:'10px 12px', border:'1.5px solid #BFDBFE', borderRadius:8, fontFamily:FF, fontSize:'1rem', outline:'none', background:isFinalised||isAlreadyResponded?'#F0F6FF':'white' }} />
            </div>
            {[
              { key:'accMechanism', label:'Mechanism', val:accMechanism, set:setAccMechanism, placeholder:'How did the injury occur?' },
              { key:'accBodyPart',  label:'Body part',  val:accBodyPart,  set:setAccBodyPart,  placeholder:'e.g. Right lateral malleolus' },
            ].map(f => (
              <div key={f.key} style={{ marginBottom:10 }}>
                <label style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#3B82F6', display:'block', marginBottom:6 }}>{f.label}</label>
                <input value={f.val} onChange={e => f.set(e.target.value)} placeholder={f.placeholder} readOnly={isFinalised||isAlreadyResponded}
                  style={{ width:'100%', boxSizing:'border-box', padding:'10px 12px', border:'1.5px solid #BFDBFE', borderRadius:8, fontFamily:FF, fontSize:'1rem', outline:'none', background:isFinalised||isAlreadyResponded?'#F0F6FF':'white' }} />
              </div>
            ))}
            <div style={{ fontSize:'.8125rem', color:'#1D4ED8', fontWeight:600 }}>✓ Three-part ACC45 consent obtained at triage</div>
          </div>
          )
        })()}

        {/* Outcome */}
        <div style={{ background:'white', borderRadius:14, padding:'1.25rem', marginBottom:12, border:`1.5px solid ${!outcome&&!isFinalised&&!isAlreadyResponded?'#FDE68A':'#E2E8F0'}` }}>
          <label style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', display:'block', marginBottom:10 }}>
            Consultation outcome {!isAsyncMessage && <span style={{ color:'#DC2626' }}>*</span>}
          </label>
          <select value={outcome} onChange={e => setOutcome(e.target.value)} disabled={isFinalised||isAlreadyResponded}
            style={{ width:'100%', padding:'12px', border:`1.5px solid ${!outcome&&!isAsyncMessage?'#FDE68A':'#E2E8F0'}`, borderRadius:10, fontFamily:FF, fontSize:'1rem', color:outcome?'#1A2A33':'#9CA3AF', background:isFinalised||isAlreadyResponded?'#F8FAFC':'white', outline:'none', WebkitAppearance:'none', appearance:'none' }}>
            <option value="">Select outcome…</option>
            {OUTCOMES.filter(o => !isAsyncMessage || o.value !== 'acc_lodged').map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          {/* Legacy "Convert to ACC claim" button retired 2026-12-28 — the
              Yes/No toggle above the clinical note is the single entry point
              now. AI-detected quick-confirm (ConfirmAccModal, via aiDx)
              still works the same from the Diagnosis card above. */}
        </div>

        {showAccConvert && consult && (
          aiDx.accIcd10Code ? (
            // Compact confirm popup — AI already extracted everything.
            // Read-only summary + injury date + consent tick + one button.
            <ConfirmAccModal
              consult={consult}
              aiDx={aiDx}
              onClose={() => setShowAccConvert(false)}
              onSuccess={async () => {
                setShowAccConvert(false)
                try {
                  const { getConsultation } = await import('../../lib/supabase')
                  const fresh = await getConsultation(consult.id)
                  if (fresh && setConsult) setConsult(fresh)
                } catch {}
              }}
            />
          ) : (
            // Fallback full-form modal — used only when AI did NOT detect
            // ACC and the provider is manually opening a claim from scratch.
            <ConvertToAccModal
              consult={consult}
              onClose={() => setShowAccConvert(false)}
              onSuccess={async () => {
                setShowAccConvert(false)
                try {
                  const { getConsultation } = await import('../../lib/supabase')
                  const fresh = await getConsultation(consult.id)
                  if (fresh && setConsult) setConsult(fresh)
                } catch {}
              }}
            />
          )
        )}

        {/* Abnormal-vitals interpretation (Patrick 2026-10-17). Appears
            only when at least one camera-estimated vital is outside adult
            reference range. Soft-warn at finalise if uninterpreted; the
            provider's chosen status + reason auto-inject into noteText as
            a "Vitals interpretation" block so the clinical reasoning sits
            in the narrative visible to GP + patient + ACC. */}
        {(() => {
          const abn = abnormalVitals(consult?.vitals)
          if (abn.length === 0) return null
          const allInterpreted = abn.every(a => vitalInterps[a.key]?.status)
          return (
            <div style={{ background:'white', borderRadius:14, padding:'1.25rem', marginBottom:12, border:`1.5px solid ${allInterpreted ? '#BBF7D0' : '#FECACA'}` }}>
              <label style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', display:'block', marginBottom:10 }}>
                Abnormal vitals interpretation {!isFinalised && <span style={{ color:'#DC2626' }}>*</span>}
                <span style={{ color:'#9CA3AF', fontWeight:400, textTransform:'none', letterSpacing:0, marginLeft:8 }}>
                  — camera estimates outside reference range; tag each and add a short reason
                </span>
              </label>
              <div style={{ display:'flex', flexDirection:'column', gap:12 }}>
                {abn.map(a => {
                  const current = vitalInterps[a.key] || {}
                  return (
                    <div key={a.key} style={{ padding:'.75rem .875rem', background:'#FFFBEB', borderRadius:10, border:'1px solid #FDE68A' }}>
                      <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:8, flexWrap:'wrap' }}>
                        <span style={{ fontWeight:700, color:'#991B1B', fontSize:'.9375rem' }}>{a.label} {a.value}</span>
                        <span style={{ fontSize:'.75rem', color:'#92400E' }}>({a.reason})</span>
                      </div>
                      <div style={{ display:'flex', gap:6, flexWrap:'wrap', marginBottom:current.status ? 8 : 0 }}>
                        {INTERPRETATION_STATUSES.map(s => (
                          <button key={s.key} type="button" disabled={isFinalised}
                            onClick={() => setVitalInterps(prev => ({ ...prev, [a.key]: { ...prev[a.key], status: s.key } }))}
                            style={{ padding:'5px 11px', borderRadius:8, border:`1.5px solid ${current.status === s.key ? s.colour : '#E2E8F0'}`, background:current.status === s.key ? s.colour : 'white', color:current.status === s.key ? 'white' : '#6B7280', fontSize:'.8125rem', fontWeight:700, cursor:isFinalised ? 'default' : 'pointer', fontFamily:'inherit' }}>
                            {s.label}
                          </button>
                        ))}
                      </div>
                      {current.status && (
                        <input type="text" placeholder="One-line reason (e.g. patient asymptomatic, speaking in full sentences)"
                          value={current.reason || ''} disabled={isFinalised}
                          onChange={e => setVitalInterps(prev => ({ ...prev, [a.key]: { ...prev[a.key], reason: e.target.value } }))}
                          style={{ width:'100%', padding:'7px 10px', border:'1px solid #FDE68A', borderRadius:8, fontSize:'.8125rem', fontFamily:'inherit', background:'white' }} />
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })()}

        {/* Safety-netting (task #417) — HDC Right 6 evidence. Required for
            finalise on video/phone consults. Provider picks a template then
            edits; edited text is stored on the row + goes into the after-
            visit patient email. */}
        {!isAsyncMessage && (
          <div style={{ background:'white', borderRadius:14, padding:'1.25rem', marginBottom:12, border:`1.5px solid ${safetyNetOk || isFinalised ? '#BBF7D0' : '#FDE68A'}` }}>
            <label style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', display:'block', marginBottom:10 }}>
              Safety-netting / return advice {!isFinalised && <span style={{ color:'#DC2626' }}>*</span>}
              <span style={{ color:'#9CA3AF', fontWeight:400, textTransform:'none', letterSpacing:0, marginLeft:8 }}>
                — what the patient should watch for + when to come back
              </span>
            </label>
            {/* AI-recommended safety-net (diagnosis-specific). Amber chip shows
                above the template picker. One-click accept populates the
                textarea; dismiss removes the chip for this session. Never
                overrides a provider's edited text — accept is a fill, not a
                merge. */}
            {!isFinalised && aiSafetyNet && (safetyNetText || '').trim().length === 0 && (
              <div style={{
                background:'#FFFBEB', border:'1.5px solid #FCD34D', borderRadius:10,
                padding:'12px 14px', marginBottom:12, display:'flex', gap:12, alignItems:'flex-start',
              }}>
                <div style={{ flex:1, minWidth:0 }}>
                  <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#B45309', marginBottom:6 }}>
                    AI suggestion: diagnosis-specific return advice
                  </div>
                  <div style={{ fontSize:'.8125rem', color:'#78350F', whiteSpace:'pre-wrap', lineHeight:1.5 }}>
                    {aiSafetyNet}
                  </div>
                </div>
                <div style={{ display:'flex', flexDirection:'column', gap:6, flexShrink:0 }}>
                  <button
                    type="button"
                    onClick={() => {
                      setSafetyNetText(aiSafetyNet)
                      setSafetyNetTemplateId('')
                      setAiSafetyNet(null)
                    }}
                    style={{ background:'#F59E0B', color:'white', border:'none', borderRadius:6, padding:'.4rem .75rem', fontFamily:FF, fontSize:'.75rem', fontWeight:700, cursor:'pointer', whiteSpace:'nowrap' }}
                  >
                    Use this
                  </button>
                  <button
                    type="button"
                    onClick={() => setAiSafetyNet(null)}
                    style={{ background:'transparent', color:'#B45309', border:'1px solid #FCD34D', borderRadius:6, padding:'.4rem .75rem', fontFamily:FF, fontSize:'.75rem', fontWeight:600, cursor:'pointer', whiteSpace:'nowrap' }}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}
            {!isFinalised && (
              <select value={safetyNetTemplateId}
                onChange={e => {
                  const tid = e.target.value
                  setSafetyNetTemplateId(tid)
                  // Provider's own templates (id prefix "mine:") beat the built-ins.
                  if (tid.startsWith('mine:')) {
                    const mine = mySafetyNetTemplates.find(t => `mine:${t.id}` === tid)
                    if (mine) setSafetyNetText(mine.text)
                  } else {
                    const t = SAFETY_NET_TEMPLATES.find(x => x.id === tid)
                    if (t) setSafetyNetText(t.text)
                  }
                }}
                style={{ width:'100%', padding:'10px', border:'1.5px solid #E2E8F0', borderRadius:8, fontFamily:FF, fontSize:'.875rem', marginBottom:10, background:'white', outline:'none', WebkitAppearance:'none', appearance:'none' }}>
                <option value="">Pick a template to start…</option>
                {mySafetyNetTemplates.length > 0 && (
                  <optgroup label="⭐ My saved wording">
                    {mySafetyNetTemplates.map(t => <option key={t.id} value={`mine:${t.id}`}>{t.name}</option>)}
                  </optgroup>
                )}
                <optgroup label="Built-in templates">
                  {SAFETY_NET_TEMPLATES.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                </optgroup>
              </select>
            )}
            <textarea value={safetyNetText}
              onChange={e => setSafetyNetText(e.target.value)}
              readOnly={isFinalised}
              placeholder="Return advice for the patient. Include: what to expect, what should worsen and prompt review, when to seek in-person care, when to call 111. Minimum 40 chars."
              rows={7}
              style={{ width:'100%', boxSizing:'border-box', border:`1.5px solid ${safetyNetOk?'#BBF7D0':'#E2E8F0'}`, borderRadius:8, padding:'10px 12px', fontFamily:FF, fontSize:'.875rem', lineHeight:1.55, resize:'vertical', outline:'none', color:'#1A2A33', background:isFinalised?'#F8FAFC':safetyNetOk?'#F0FDF4':'white', minHeight:120 }} />
            {!isFinalised && (
              <div style={{ fontSize:'.6875rem', color: safetyNetOk ? GREEN : '#D97706', marginTop:4, fontWeight:600 }}>
                {(safetyNetText || '').trim().length}/{SAFETY_NET_MIN_CHARS} chars minimum {safetyNetOk && '✓'}
              </div>
            )}
            {/* ⭐ Save my wording — provider can persist their custom safety-net text
                for reuse. Shown when the textarea has ≥40 chars and either no
                template is picked OR the text has been edited from the source. */}
            {!isFinalised && safetyNetOk && (() => {
              const source = safetyNetTemplateId.startsWith('mine:')
                ? mySafetyNetTemplates.find(t => `mine:${t.id}` === safetyNetTemplateId)?.text
                : SAFETY_NET_TEMPLATES.find(x => x.id === safetyNetTemplateId)?.text
              const isCustom = !source || (source.trim() !== safetyNetText.trim())
              if (!isCustom) return null
              return (
                <div style={{ marginTop:8, display:'flex', gap:8, alignItems:'center', flexWrap:'wrap' }}>
                  {showSafetyNetSave ? (
                    <>
                      <input value={safetyNetSaveName} onChange={e => setSafetyNetSaveName(e.target.value)}
                        placeholder="Name this template (e.g. 'My URTI advice')"
                        style={{ flex:1, minWidth:200, padding:'.4rem .625rem', border:'1.5px solid #E2E8F0', borderRadius:6, fontFamily:FF, fontSize:'.8125rem' }} />
                      <button onClick={saveMySafetyNetTemplate} disabled={savingSafetyNet || !safetyNetSaveName.trim()}
                        style={{ background:'#0B6E76', color:'white', border:'none', borderRadius:6, padding:'.4rem .875rem', cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>
                        {savingSafetyNet ? '…' : 'Save'}
                      </button>
                      <button onClick={() => { setShowSafetyNetSave(false); setSafetyNetSaveName('') }}
                        style={{ background:'none', border:'none', color:'var(--muted)', cursor:'pointer', padding:'.4rem' }}>✕</button>
                    </>
                  ) : (
                    <button type="button" onClick={() => setShowSafetyNetSave(true)}
                      style={{ background:'#FEF3C7', border:'1px solid #FDE68A', color:'#92400E', fontSize:'.75rem', fontWeight:700, cursor:'pointer', fontFamily:FF, padding:'.25rem .625rem', borderRadius:6 }}>
                      ⭐ Save my current wording as a template
                    </button>
                  )}
                </div>
              )
            })()}
            {!isFinalised && (
              <div style={{ fontSize:'.6875rem', color:'#9CA3AF', marginTop:6, lineHeight:1.5 }}>
                This will be included in the patient’s after-visit summary. Required for finalise (HDC Right 6 — informed choice on what to do next).
              </div>
            )}
          </div>
        )}

        {/* Continuity of care (task #421) — HDC Right 4(4). Every consult
            must record how the loop closes. Required for finalise. */}
        {!isAsyncMessage && (
          <div style={{ background:'white', borderRadius:14, padding:'1.25rem', marginBottom:12, border:`1.5px solid ${contOk || isFinalised ? '#BBF7D0' : '#FDE68A'}` }}>
            <label style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', display:'block', marginBottom:10 }}>
              Continuity of care {!isFinalised && <span style={{ color:'#DC2626' }}>*</span>}
              <span style={{ color:'#9CA3AF', fontWeight:400, textTransform:'none', letterSpacing:0, marginLeft:8 }}>
                — where does this patient's care go next?
              </span>
            </label>
            {!isFinalised ? (
              <>
                {/* Compact status line — reads what will happen at Finalise
                    based on the default (or overridden) disposition. */}
                {/* Status line — everything a provider needs to see for the
                    common (default) case. Recipient details stay hidden
                    unless provider clicks Change GP details OR opens the
                    override picker OR needs to supply a missing GP email. */}
                {contDisposition === 'gp_letter_sent' && (
                  <div style={{ padding:'10px 14px', background:'#F0FDF4', border:'1.5px solid #BBF7D0', borderRadius:8, fontSize:'.875rem', color:'#065F46', fontWeight:600, lineHeight:1.5 }}>
                    <div>✓ GP letter will auto-send at Finalise{contGpName && ` to ${contGpName}${contGpPractice ? ` (${contGpPractice})` : ''}`}</div>
                    <label style={{ display:'flex', gap:8, alignItems:'center', marginTop:8, cursor:'pointer', fontSize:'.8125rem', color: contPatientTold ? '#065F46' : '#B45309', fontWeight:600 }}>
                      <input type="checkbox" checked={contPatientTold} onChange={e => setContPatientTold(e.target.checked)} />
                      I told the patient I'm sending this
                    </label>
                    {!contGpEmail && (
                      <div style={{ marginTop:8, fontSize:'.75rem', color:'#B45309', fontWeight:600 }}>
                        ⚠ No GP email on file — letter will land in Admin's pending-letters worklist unless you add one.
                      </div>
                    )}
                  </div>
                )}
                {contDisposition === 'gp_letter_to_send' && (
                  <div style={{ padding:'10px 14px', background:'#FFFBEB', border:'1.5px solid #FDE68A', borderRadius:8, fontSize:'.875rem', color:'#92400E', fontWeight:600, lineHeight:1.5 }}>
                    <div>Queued for admin to send later</div>
                    <label style={{ display:'flex', gap:8, alignItems:'center', marginTop:8, cursor:'pointer', fontSize:'.8125rem', color: contPatientTold ? '#065F46' : '#B45309', fontWeight:600 }}>
                      <input type="checkbox" checked={contPatientTold} onChange={e => setContPatientTold(e.target.checked)} />
                      I told the patient I'm sending this
                    </label>
                  </div>
                )}
                {contDisposition === 'handover_to_specialist' && (
                  <div style={{ padding:'10px 14px', background:'#EFF6FF', border:'1.5px solid #BFDBFE', borderRadius:8, fontSize:'.875rem', color:'#1D4ED8', fontWeight:600, lineHeight:1.5 }}>
                    <div>Handover to specialist{contGpName && `: ${contGpName}${contGpPractice ? ` (${contGpPractice})` : ''}`}</div>
                    <label style={{ display:'flex', gap:8, alignItems:'center', marginTop:8, cursor:'pointer', fontSize:'.8125rem', color: contPatientTold ? '#065F46' : '#B45309', fontWeight:600 }}>
                      <input type="checkbox" checked={contPatientTold} onChange={e => setContPatientTold(e.target.checked)} />
                      I told the patient I'm handing them over
                    </label>
                  </div>
                )}
                {contDisposition === 'patient_no_gp_told_to_enrol' && (
                  <div style={{ padding:'10px 14px', background:'#FFFBEB', border:'1.5px solid #FDE68A', borderRadius:8, fontSize:'.875rem', color:'#92400E', fontWeight:600, lineHeight:1.5 }}>
                    ⚠ No GP on file — after-visit summary will include GP enrolment guidance
                  </div>
                )}
                {contDisposition === 'closed_no_followup_needed' && (
                  <div style={{ padding:'10px 14px', background:'#F8FAFC', border:'1.5px solid #E2E8F0', borderRadius:8, fontSize:'.875rem', color:'#374151', fontWeight:600, lineHeight:1.5 }}>
                    Closed — no follow-up needed
                  </div>
                )}
                {contDisposition === 'patient_declined_gp_disclosure' && (
                  <div style={{ padding:'10px 14px', background:'#FEF2F2', border:'1.5px solid #FECACA', borderRadius:8, fontSize:'.875rem', color:'#991B1B', fontWeight:600, lineHeight:1.5 }}>
                    Patient asked me not to tell their GP — no letter sent (HDC Right 7)
                  </div>
                )}

                {/* Override link — expands to reveal the 6-option reason picker
                    AND the recipient card (name/practice/email) for editing.
                    Hidden by default so the common case reads as a single
                    status line. */}
                <div style={{ marginTop:10, display:'flex', justifyContent:'flex-end', alignItems:'center', gap:8 }}>
                  <button type="button" onClick={() => setShowContOverride(s => !s)}
                    style={{ background:'none', border:'none', color:'var(--teal)', fontSize:'.75rem', fontWeight:600, cursor:'pointer', padding:0 }}>
                    {showContOverride ? 'Hide options' : "Not right? Change what happens →"}
                  </button>
                </div>
                {showContOverride && (
                  <div style={{ marginTop:8, padding:12, background:'#FAFAFA', borderRadius:8, border:'1px solid #E2E8F0' }}>
                    <div style={{ fontSize:'.75rem', fontWeight:700, color:'#374151', marginBottom:8 }}>What actually happens with this consult?</div>
                    {[
                      { v:'gp_letter_sent',                l:'Send GP letter now (default when a GP is on file)' },
                      { v:'gp_letter_to_send',             l:'Queue GP letter for admin to send later' },
                      { v:'handover_to_specialist',        l:'Handover to a specialist (not their GP)' },
                      { v:'closed_no_followup_needed',     l:'No follow-up needed (e.g. simple UTI, resolved)' },
                      { v:'patient_no_gp_told_to_enrol',   l:'Patient has no GP — enrolment guidance in summary' },
                      { v:'patient_declined_gp_disclosure',l:'Patient asked me not to tell their GP (Right 7)' },
                    ].map(o => (
                      <label key={o.v} style={{ display:'flex', gap:8, alignItems:'center', padding:'.375rem 0', cursor:'pointer', fontSize:'.8125rem', color:'#374151' }}>
                        <input type="radio" name="cont-override" value={o.v} checked={contDisposition === o.v} onChange={() => setContDisposition(o.v)} />
                        {o.l}
                      </label>
                    ))}
                    {HANDOFF_TYPES.has(contDisposition) && (
                      <div style={{ marginTop:12, paddingTop:12, borderTop:'1px solid #E2E8F0' }}>
                        <div style={{ fontSize:'.75rem', fontWeight:700, color:'#374151', marginBottom:8 }}>
                          Recipient details {consult?.gp_name && <span style={{ fontWeight:400, color:'#6B7280' }}>· pre-filled from triage</span>}
                        </div>
                        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:8 }}>
                          <GpDirectoryPicker
                            value={contGpName}
                            onChange={setContGpName}
                            onSelect={p => {
                              // One-click fill: name → "Dr Thomas Bongaerts",
                              // practice → "Renwick Medical Centre",
                              // email → "info@renwickmedical.co.nz".
                              const fullName = [p.title, p.given_name, p.family_name].filter(Boolean).join(' ')
                              setContGpName(fullName)
                              if (p.practice?.name)  setContGpPractice(p.practice.name)
                              if (p.practice?.email) setContGpEmail(p.practice.email)
                            }}
                            onSelectPractice={p => {
                              // Patient knows the clinic but not the GP —
                              // fill practice+email, leave name generic so
                              // reception can route the letter internally.
                              setContGpName(`GP at ${p.name}`)
                              setContGpPractice(p.name)
                              if (p.email) setContGpEmail(p.email)
                            }}
                            placeholder="GP name or practice (type to search)" />
                          <input value={contGpPractice} onChange={e => setContGpPractice(e.target.value)} placeholder="Practice / clinic" style={{ padding:'.5rem .75rem', border:'1px solid #E2E8F0', borderRadius:6, fontFamily:FF, fontSize:'.8125rem' }} />
                        </div>
                        <input value={contGpEmail} onChange={e => setContGpEmail(e.target.value)} type="email"
                          placeholder="Email (auto-sends at Finalise; blank → admin worklist)"
                          style={{ marginTop:8, width:'100%', boxSizing:'border-box', padding:'.5rem .75rem', border:`1px solid ${contDisposition === 'gp_letter_sent' && !contGpEmail ? '#D97706' : '#E2E8F0'}`, borderRadius:6, fontFamily:FF, fontSize:'.8125rem' }} />
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div style={{ fontSize:'.8125rem', color:'#374151' }}>
                {contDisposition || '—'} {contGpName && ` · ${contGpName}${contGpPractice ? ' ('+contGpPractice+')' : ''}`}
                {contNotes && <div style={{ marginTop:4, fontSize:'.75rem', color:'#6B7280' }}>{contNotes}</div>}
              </div>
            )}
            {!isFinalised && (
              <div style={{ fontSize:'.6875rem', color:'#9CA3AF', marginTop:6, lineHeight:1.5 }}>
                HDC Right 4(4) — quality and continuity of care. Especially critical for rural patients without a regular GP.
              </div>
            )}
          </div>
        )}

        {/* Patient-fee tier — single unified pricing. NZ residents pay the
            standard fee; overseas patients pay the international rate.
            Provider records which was charged for reporting + audit. Method
            (video vs phone) is no longer priced separately — provider picks
            the media type inside the call itself. */}
        {!isAsyncMessage && !isFinalised && (
          <div style={{ background:'white', borderRadius:14, padding:'1rem 1.25rem', marginBottom:12, border:'1px solid #E2E8F0' }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', gap:12 }}>
              <div>
                <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:2 }}>
                  Patient fee tier
                </div>
                <div style={{ fontSize:'.9375rem', fontWeight:700, color:'#0D2B45' }}>
                  {isAcc                              ? '⚡ ACC — $25 patient co-pay'
                   : actualMethod === 'employee'      ? '🧑‍💼 Employee — covered by employer'
                   : actualMethod === 'international' ? '🌍 International — $100'
                   : '🇳🇿 NZ resident — $65'}
                </div>
                <div style={{ fontSize:'.6875rem', color:'#065F46', marginTop:2, fontWeight:600 }}>
                  {isAcc
                    ? 'ACC pays the $40 balance to vendor on invoice lodgement'
                    : billingCountry
                      ? `✓ auto-detected from card billing country (${billingCountry})`
                      : 'default (no overseas card on file)'}
                </div>
              </div>
              <button type="button" onClick={() => setShowFeeTierOverride(s => !s)}
                style={{ background:'none', border:'none', color:'var(--teal)', fontSize:'.75rem', fontWeight:600, cursor:'pointer', padding:0, whiteSpace:'nowrap' }}>
                {showFeeTierOverride ? 'Hide' : 'Change tier'} ⇅
              </button>
            </div>
            {showFeeTierOverride && (
              <>
                <div style={{ display:'flex', gap:8, marginTop:10, flexWrap:'wrap' }}>
                  {[
                    { val:'nz_resident',   label:'🇳🇿 NZ resident',   price: 65 },
                    { val:'international', label:'🌍 International', price: 100 },
                    { val:'employee',      label:'🧑‍💼 Employee',      price: 0 },
                  ].map(o => (
                    <button key={o.val} onClick={() => { setActualMethod(o.val); setShowFeeTierOverride(false) }}
                      style={{ flex:'1 1 120px', minHeight:52, borderRadius:10, border:`1.5px solid ${!isAcc && actualMethod===o.val?TEAL:'#E2E8F0'}`, background:!isAcc && actualMethod===o.val?'#EFF9F9':'white', color:!isAcc && actualMethod===o.val?TEAL:'#9CA3AF', fontFamily:FF, fontSize:'.8125rem', fontWeight:700, cursor:'pointer' }}>
                      <div>{o.label}</div>
                      <div style={{ fontSize:'.6875rem', fontWeight:400, marginTop:2 }}>${o.price}</div>
                    </button>
                  ))}
                  {/* ACC tile — fires the same ConvertToAccModal used at
                      diagnosis (ICD-10 picker + injury-event consent). If
                      the consult is already ACC, show as selected and open
                      the modal again on click so the provider can review /
                      update the claim number. */}
                  <button onClick={() => { setShowAccConvert(true); setShowFeeTierOverride(false) }}
                    style={{ flex:'1 1 120px', minHeight:52, borderRadius:10, border:`1.5px solid ${isAcc?TEAL:'#E2E8F0'}`, background:isAcc?'#EFF9F9':'white', color:isAcc?TEAL:'#9CA3AF', fontFamily:FF, fontSize:'.8125rem', fontWeight:700, cursor:'pointer' }}>
                    <div>⚡ ACC</div>
                    <div style={{ fontSize:'.6875rem', fontWeight:400, marginTop:2 }}>$25 co-pay</div>
                  </button>
                </div>
                <div style={{ fontSize:'.6875rem', color:'#6B7280', marginTop:6, lineHeight:1.5 }}>
                  Only override if the auto-detected tier is wrong (e.g. NZ resident paid with an overseas-issued card). ACC opens the injury-claim picker.
                </div>
              </>
            )}
          </div>
        )}

        {/* ACC billing decision banner (Option B). Shown when AI extracted
            an ACC ICD-10 code but the provider hasn't yet Confirmed the
            claim OR explicitly opted out via "Not ACC — bill privately".
            Blocks finalise (via canFinalise gate) until one path is chosen —
            prevents the silent-revenue-leak failure mode where an ACC
            injury gets finalised at private rates because the provider
            forgot the button. */}
        {isNZ() && !isAsyncMessage && !isFinalised && aiDx.accIcd10Code
          && !consult?.acc_converted_by_provider
          && consult?.acc_eligible !== 'no'
          && consult?.acc_eligible !== 'yes' && (
          <div style={{ background:'#FEF2F2', border:'2px solid #FCA5A5', borderRadius:14, padding:'1rem 1.25rem', marginBottom:12 }}>
            <div style={{ fontWeight:800, color:'#991B1B', fontSize:'.9375rem', marginBottom:6 }}>
              ⚠ ACC decision required before finalise
            </div>
            <div style={{ fontSize:'.8125rem', color:'#7F1D1D', lineHeight:1.5, marginBottom:12 }}>
              AI detected an ACC-covered injury (<b style={{ fontFamily:'monospace' }}>{aiDx.accIcd10Code}</b>
              {aiDx.accIcd10Description ? ` — ${aiDx.accIcd10Description}` : ''}).
              Confirm to bill at ACC rates, or override to bill privately. Choice is audit-logged.
            </div>
            <div style={{ display:'flex', gap:8 }}>
              <button type="button" onClick={() => setShowAccConvert(true)}
                style={{ flex:2, padding:'10px 12px', border:'none', borderRadius:8, background:'#059669', color:'white', cursor:'pointer', fontFamily:FF, fontWeight:700, fontSize:'.8125rem' }}>
                ✓ Confirm ACC claim
              </button>
              <button type="button"
                onClick={async () => {
                  if (!confirm('Bill this consultation privately (not ACC)? This will be recorded in the audit log.')) return
                  try {
                    await updateConsultation(id, { acc_eligible: 'no' })
                    if (setConsult) {
                      const fresh = await getConsultation(id)
                      if (fresh) setConsult(fresh)
                    }
                  } catch (e) { alert('Could not save override: ' + e.message) }
                }}
                style={{ flex:1, padding:'10px 12px', border:'1.5px solid #DC2626', borderRadius:8, background:'white', color:'#991B1B', cursor:'pointer', fontFamily:FF, fontWeight:700, fontSize:'.8125rem' }}>
                Not ACC — bill privately
              </button>
            </div>
          </div>
        )}

        {/* Attestation + Finalise — video / phone only */}
        {!isAsyncMessage && (
          !isFinalised ? (
            <div style={{ background:attested?'#F0FDF4':'white', borderRadius:14, padding:'1.25rem', marginBottom:12, border:`1.5px solid ${attested?'#BBF7D0':'#E2E8F0'}` }}>
              <label style={{ display:'flex', gap:12, alignItems:'flex-start', cursor:'pointer', marginBottom:'1rem' }} onClick={() => setAttested(v => !v)}>
                <div style={{ width:24, height:24, borderRadius:6, flexShrink:0, border:`2px solid ${attested?GREEN:'#D1D5DB'}`, background:attested?GREEN:'white', display:'flex', alignItems:'center', justifyContent:'center', marginTop:2 }}>
                  {attested && <span style={{ color:'white', fontSize:14, fontWeight:700 }}>✓</span>}
                </div>
                <span style={{ fontSize:'.875rem', lineHeight:1.6, color:'#374151' }}>
                  I, <strong>{providerName}</strong>, confirm these notes accurately reflect the telehealth consultation I conducted with <strong>{patientName}</strong> and accept clinical responsibility for this record.
                </span>
              </label>
              <button onClick={finalise} disabled={!canFinalise || finalising}
                style={{ width:'100%', minHeight:60, borderRadius:12, border:'none', background:canFinalise?GREEN:'#E2E8F0', color:canFinalise?'white':'#9CA3AF', fontFamily:FF, fontWeight:800, fontSize:'1.125rem', cursor:canFinalise?'pointer':'not-allowed', boxShadow:canFinalise?'0 4px 20px rgba(5,150,105,.35)':'none', transition:'all .2s' }}>
                {finalising ? 'Finalising…' : '✓ Finalise & complete'}
              </button>
              {!noteConfirmed && <div style={{ textAlign:'center', fontSize:'.8125rem', color:'#D97706', marginTop:8 }}>Confirm the clinical note above to continue</div>}
              {noteConfirmed && !outcome && <div style={{ textAlign:'center', fontSize:'.8125rem', color:'#D97706', marginTop:8 }}>Select a consultation outcome to continue</div>}
              {noteConfirmed && outcome && !attested && <div style={{ textAlign:'center', fontSize:'.8125rem', color:'#9CA3AF', marginTop:8 }}>Tick the attestation above to finalise</div>}
              {noteConfirmed && outcome && attested && !accBillingDecided && <div style={{ textAlign:'center', fontSize:'.8125rem', color:'#991B1B', marginTop:8, fontWeight:700 }}>Choose ACC or private billing above to finalise</div>}
            </div>
          ) : (
            <div style={{ background:'#F0FDF4', borderRadius:14, padding:'1.5rem', border:'1.5px solid #BBF7D0', textAlign:'center', marginBottom:12 }}>
              <div style={{ fontSize:'2rem', marginBottom:8 }}>✓</div>
              <div style={{ fontWeight:800, color:GREEN, fontSize:'1.125rem', marginBottom:4 }}>Notes finalised</div>
              {consult.notes_finalised_at && <div style={{ fontSize:'.875rem', color:'#6B7280' }}>{new Date(consult.notes_finalised_at).toLocaleString('en-NZ')}</div>}
              <button onClick={() => finishSession('/provider')}
                style={{ marginTop:'1rem', background:TEAL, color:'white', border:'none', padding:'12px 24px', borderRadius:10, fontFamily:FF, fontWeight:700, fontSize:'.9375rem', cursor:'pointer', minHeight:48 }}>
                ← Back to queue
              </button>
            </div>
          )
        )}

        {/* Done banner — async */}
        {isAsyncMessage && isAlreadyResponded && (
          <div style={{ background:'#F0FDF4', borderRadius:14, padding:'1.5rem', border:'1.5px solid #BBF7D0', textAlign:'center', marginBottom:12 }}>
            <div style={{ fontSize:'2rem', marginBottom:8 }}>✓</div>
            <div style={{ fontWeight:800, color:GREEN, fontSize:'1.125rem', marginBottom:4 }}>Response sent to patient</div>
            {consult.async_responded_at && <div style={{ fontSize:'.875rem', color:'#6B7280' }}>{new Date(consult.async_responded_at).toLocaleString('en-NZ')}</div>}
            <button onClick={() => finishSession('/provider')}
              style={{ marginTop:'1rem', background:TEAL, color:'white', border:'none', padding:'12px 24px', borderRadius:10, fontFamily:FF, fontWeight:700, fontSize:'.9375rem', cursor:'pointer', minHeight:48 }}>
              ← Back to queue
            </button>
          </div>
        )}

      </div>

{/* ── Escalation bottom sheet ─────────────────────────────────────────────── */}
      {escalate && (
        <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,.55)', zIndex:200, display:'flex', alignItems:'flex-end' }}
          onClick={e => { if (e.target === e.currentTarget) { setEscalate(null); setEscalateNote('') } }}>
          <div style={{ background:'white', borderRadius:'18px 18px 0 0', padding:'1.5rem 1.25rem calc(1.5rem + env(safe-area-inset-bottom))', width:'100%', maxWidth:520, margin:'0 auto' }}>

            <div style={{ fontWeight:800, fontSize:'1.0625rem', color:NAVY, marginBottom:16 }}>
              {escalate === 'gp' || escalate === 'er' ? 'Refer patient in person' : 'Upgrade to live call'}
            </div>

            {/* Call type toggle */}
            {(escalate === 'phone' || escalate === 'video') && (
              <div style={{ display:'flex', gap:8, marginBottom:14 }}>
                {[{val:'phone',label:'📞 Phone call'},{val:'video',label:'📹 Video call'}].map(o => (
                  <button key={o.val} onClick={() => setEscalate(o.val)}
                    style={{ flex:1, minHeight:44, borderRadius:10, border:`1.5px solid ${escalate===o.val?TEAL:'#E2E8F0'}`, background:escalate===o.val?'#EFF9F9':'white', color:escalate===o.val?TEAL:'#6B7280', fontFamily:FF, fontSize:'.9rem', fontWeight:700, cursor:'pointer' }}>
                    {o.label}
                  </button>
                ))}
              </div>
            )}

            {/* In-person type toggle */}
            {(escalate === 'gp' || escalate === 'er') && (
              <div style={{ display:'flex', gap:8, marginBottom:14 }}>
                {[{val:'gp',label:'🏥 GP'},{val:'er',label:'🚨 Emergency Dept'}].map(o => (
                  <button key={o.val} onClick={() => setEscalate(o.val)}
                    style={{ flex:1, minHeight:44, borderRadius:10, border:`1.5px solid ${escalate===o.val?'#DC2626':'#E2E8F0'}`, background:escalate===o.val?'#FEF2F2':'white', color:escalate===o.val?'#DC2626':'#6B7280', fontFamily:FF, fontSize:'.9rem', fontWeight:700, cursor:'pointer' }}>
                    {o.label}
                  </button>
                ))}
              </div>
            )}

            <label style={{ fontSize:'.8125rem', fontWeight:700, color:'#6B7280', display:'block', marginBottom:6 }}>
              {escalate === 'gp' || escalate === 'er' ? 'Notes for patient (optional)' : 'Message to patient explaining why'}
            </label>
            <textarea
              value={escalateNote}
              onChange={e => setEscalateNote(e.target.value)}
              rows={3}
              placeholder={escalate === 'gp' || escalate === 'er'
                ? 'e.g. Your condition requires hands-on examination…'
                : "e.g. I'd like to talk through your symptoms in more detail…"}
              style={{ width:'100%', boxSizing:'border-box', border:'1.5px solid #E2E8F0', borderRadius:10, padding:'10px 12px', fontFamily:FF, fontSize:'.9375rem', lineHeight:1.6, resize:'none', outline:'none', marginBottom:14 }}
            />

            {escalate === 'er' && (
              <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', borderRadius:10, padding:'10px 12px', fontSize:'.8125rem', color:'#DC2626', marginBottom:14, lineHeight:1.5 }}>
                🚨 Patient will be advised to go to ED immediately. Payment will be cancelled — no charge.
              </div>
            )}
            {(escalate === 'gp') && (
              <div style={{ background:'#FEF9EC', border:'1px solid #FDE68A', borderRadius:10, padding:'10px 12px', fontSize:'.8125rem', color:'#92400E', marginBottom:14, lineHeight:1.5 }}>
                Payment will be cancelled — no charge for in-person referral.
              </div>
            )}

            <div style={{ display:'flex', gap:8 }}>
              <button onClick={() => { setEscalate(null); setEscalateNote('') }}
                style={{ flex:1, minHeight:48, borderRadius:10, border:'1.5px solid #E2E8F0', background:'white', color:'#6B7280', fontFamily:FF, fontSize:'.9375rem', fontWeight:700, cursor:'pointer' }}>
                Cancel
              </button>
              <button onClick={sendEscalate} disabled={escalateSending}
                style={{ flex:2, minHeight:48, borderRadius:10, border:'none', background: escalate==='er' ? '#DC2626' : TEAL, color:'white', fontFamily:FF, fontSize:'.9375rem', fontWeight:800, cursor:'pointer', opacity: escalateSending ? .7 : 1 }}>
                {escalateSending ? 'Sending…'
                  : escalate === 'gp' ? 'Refer to GP — no charge'
                  : escalate === 'er' ? 'Refer to ED — no charge'
                  : `Request ${escalate} call`}
              </button>
            </div>
          </div>
        </div>
      )}

      <PrescribeModal
        open={modals.rx && !nhiCheck?.deceased}
        onClose={() => setModals(m => ({ ...m, rx:false }))}
        consult={consult}
        onDone={action => { addAction(action); setModals(m => ({ ...m, rx:false })) }}
      />
      <XrayModal
        open={modals.xr && !nhiCheck?.deceased}
        onClose={() => setModals(m => ({ ...m, xr:false }))}
        consult={consult}
        onDone={action => { addAction(action); setModals(m => ({ ...m, xr:false })) }}
      />
      <LabsModal
        open={modals.labs && !nhiCheck?.deceased}
        onClose={() => setModals(m => ({ ...m, labs:false }))}
        consult={consult}
        onDone={action => { addAction(action); setModals(m => ({ ...m, labs:false })) }}
      />
      <MedCertModal
        open={modals.medcert}
        onClose={() => setModals(m => ({ ...m, medcert:false }))}
        consult={{ ...consult, diagnosis_description: consult?.diagnosis_code_description || consult?.notes_final?.icd10?.description }}
        onDone={() => { setMedCertSent(true); setModals(m => ({ ...m, medcert:false })) }}
      />
    </div>
  )
}
