import React, { useState, useEffect, useMemo } from 'react'
import { apiFetch } from '../../lib/api'
import { updateConsultation } from '../../lib/supabase'
import { calculateAge } from '../../lib/dob'
import {
  loadNzfNamesOnce, loadNzfDetailsOnce, findNzfEntry,
  NZF_NAMES, NZF_INDEX, NZF_DETAILS,
} from '../../lib/nzfLoader'

// Legacy alias retained so any in-file call site still works.
const loadNzfOnce = loadNzfNamesOnce

// ── Shared modal shell ────────────────────────────────────────────────────────

export function Modal({ open, onClose, title, children }) {
  if (!open) return null
  return (
    <div className="modal-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-header">
          <h3 className="modal-title">{title}</h3>
          <button className="modal-close" onClick={onClose}>✕</button>
        </div>
        {children}
      </div>
    </div>
  )
}

// ── Prescribing reference tables ──────────────────────────────────────────────
//
// Reference: NZ Formulary (NZF), release 171, September 2026.
// Provider is responsible for verifying dose/frequency/indication against
// the current NZF entry before prescribing — this table is a convenience
// starting point, not a substitute for the provider's own reference check.
//
// Entries below cover ~90% of common outpatient GP presentations for
// telehealth (analgesia, common infections, respiratory, allergy, GI).
// Not exhaustive. Anything not in this list, the provider enters manually.
//
// Paediatric doses are body-weight based (mg/kg). The calculator caps at
// maxMg so a 60kg 14-year-old doesn't get an adult overdose from the
// per-kg formula.

const PAED_DRUGS = {
  // ── Analgesia / antipyresis ──
  'paracetamol':    { mgPerKg:15, maxMg:1000, concentration:{ mg:250, mL:5 }, form:'oral suspension 250mg/5mL', freq:'every 4–6 hours (max 4 doses/24h)', maxRepeats:0 },
  'ibuprofen':      { mgPerKg:10, maxMg:400,  concentration:{ mg:100, mL:5 }, form:'oral suspension 100mg/5mL', freq:'every 6–8 hours with food',        maxRepeats:0 },
  // ── Common antibiotics ──
  'amoxicillin':    { mgPerKg:25, maxMg:500,  concentration:{ mg:250, mL:5 }, form:'oral suspension 250mg/5mL', freq:'three times daily for 5 days',     maxRepeats:0 },
  'cefalexin':      { mgPerKg:25, maxMg:500,  concentration:{ mg:250, mL:5 }, form:'oral suspension 250mg/5mL', freq:'three times daily for 5 days',     maxRepeats:0 },
  'flucloxacillin': { mgPerKg:12.5, maxMg:500,concentration:{ mg:125, mL:5 }, form:'oral suspension 125mg/5mL', freq:'four times daily for 7 days (skin/soft-tissue)', maxRepeats:0 },
  'phenoxymethylpenicillin': { mgPerKg:12.5, maxMg:500, concentration:{ mg:250, mL:5 }, form:'oral suspension 250mg/5mL', freq:'four times daily for 10 days (strep throat)', maxRepeats:0 },
  'co-amoxiclav':   { mgPerKg:20, maxMg:625,  concentration:{ mg:400, mL:5 }, form:'oral suspension 400/57 per 5mL', freq:'three times daily for 5–7 days', maxRepeats:0 },
  'erythromycin':   { mgPerKg:10, maxMg:500,  concentration:{ mg:200, mL:5 }, form:'oral suspension 200mg/5mL', freq:'four times daily for 7 days',      maxRepeats:0 },
  'trimethoprim':   { mgPerKg:4,  maxMg:150,  concentration:{ mg:50,  mL:5 }, form:'oral suspension 50mg/5mL',  freq:'twice daily for 3 days (UTI)',     maxRepeats:0 },
  'metronidazole':  { mgPerKg:7.5,maxMg:400,  concentration:{ mg:200, mL:5 }, form:'oral suspension 200mg/5mL', freq:'three times daily for 5–7 days',   maxRepeats:0 },
  // ── Steroids ──
  'prednisolone':   { mgPerKg:1,  maxMg:40,   concentration:{ mg:5,   mL:1 }, form:'oral liquid 5mg/mL',        freq:'once daily for 3 days (short course)', maxRepeats:0 },
  // ── Antihistamines ──
  'cetirizine':     { mgPerKg:0.25,maxMg:10,  concentration:{ mg:5,   mL:5 }, form:'oral solution 5mg/5mL',     freq:'once daily',                        maxRepeats:2 },
  'loratadine':     { mgPerKg:0.2, maxMg:10,  concentration:{ mg:5,   mL:5 }, form:'oral solution 5mg/5mL',     freq:'once daily',                        maxRepeats:2 },
  // ── Antiemetic ──
  'ondansetron':    { mgPerKg:0.15,maxMg:8,   concentration:{ mg:4,   mL:5 }, form:'oral liquid 4mg/5mL',       freq:'every 8 hours as needed for nausea (short use only)', maxRepeats:0 },
}

// Common adult outpatient presentations. Not weight-based — flat starting
// dose. Provider must verify against NZF for the specific indication +
// patient factors (renal function, interactions, allergy) before
// prescribing. Provided as autocomplete presets to reduce typing errors.
// Quantity intentionally omitted from every preset — providers were finding
// pre-populated "100 tablets" etc. annoying (wanted to think about qty per
// patient without deleting a default first). Provider types the qty; if
// they save as a personal favourite it round-trips fine.
// UTI first-line: cefalexin 500mg BD per Patrick's clinical preference —
// nitrofurantoin kept in the preset list but no longer UTI-labelled.
export const ADULT_DRUG_PRESETS = {
  'paracetamol':               { strength:'500mg',  form:'tablets',      dose:'2 tablets (1g)',  frequency:'QID',   duration:'as needed for pain' },
  'ibuprofen':                 { strength:'400mg',  form:'tablets',      dose:'1 tablet',        frequency:'TDS',   duration:'as needed for pain, with food' },
  'amoxicillin':               { strength:'500mg',  form:'capsules',     dose:'1 capsule',       frequency:'TDS',   duration:'5 days' },
  'amoxicillin-clavulanate':   { strength:'625mg',  form:'tablets',      dose:'1 tablet',        frequency:'TDS',   duration:'5–7 days' },
  'cefalexin':                 { strength:'500mg',  form:'tablets',      dose:'1 tablet',        frequency:'BD',    duration:'5 days (uncomplicated UTI)' },
  'flucloxacillin':            { strength:'500mg',  form:'capsules',     dose:'1 capsule',       frequency:'QID',   duration:'7 days' },
  'phenoxymethylpenicillin':   { strength:'500mg',  form:'tablets',      dose:'1 tablet',        frequency:'BD',    duration:'10 days (strep throat)' },
  'trimethoprim':              { strength:'300mg',  form:'tablets',      dose:'1 tablet',        frequency:'nocte', duration:'3 days (uncomplicated UTI, female)' },
  'nitrofurantoin':            { strength:'50mg',   form:'capsules',     dose:'1 capsule',       frequency:'QID',   duration:'5 days' },
  'doxycycline':               { strength:'100mg',  form:'capsules',     dose:'1 capsule',       frequency:'BD',    duration:'7 days' },
  'metronidazole':             { strength:'400mg',  form:'tablets',      dose:'1 tablet',        frequency:'TDS',   duration:'7 days' },
  'roxithromycin':             { strength:'300mg',  form:'tablets',      dose:'1 tablet',        frequency:'OD',    duration:'5 days' },
  'erythromycin':              { strength:'400mg',  form:'tablets',      dose:'1 tablet',        frequency:'QID',   duration:'7 days' },
  'fluconazole':               { strength:'150mg',  form:'capsules',     dose:'1 capsule',       frequency:'STAT',  duration:'single dose (vaginal candidiasis)' },
  'prednisone':                { strength:'20mg',   form:'tablets',      dose:'2 tablets (40mg)',frequency:'OD',    duration:'5 days (adult asthma exacerbation)' },
  'salbutamol':                { strength:'100 micrograms/dose', form:'inhaler', dose:'1–2 puffs', frequency:'PRN', duration:'as needed for wheeze / SOB' },
  'fluticasone':               { strength:'50 micrograms/dose (nasal)', form:'inhaler', dose:'2 sprays each nostril', frequency:'OD', duration:'ongoing for allergic rhinitis' },
  'loratadine':                { strength:'10mg',   form:'tablets',      dose:'1 tablet',        frequency:'OD',    duration:'as needed for allergy' },
  'cetirizine':                { strength:'10mg',   form:'tablets',      dose:'1 tablet',        frequency:'OD',    duration:'as needed for allergy' },
  'omeprazole':                { strength:'20mg',   form:'capsules',     dose:'1 capsule',       frequency:'OD',    duration:'ongoing (review at 4 weeks)' },
  'pantoprazole':              { strength:'40mg',   form:'tablets',      dose:'1 tablet',        frequency:'OD',    duration:'ongoing (review at 4 weeks)' },
  'ondansetron':               { strength:'4mg',    form:'tablets',      dose:'1 tablet',        frequency:'Q8H',   duration:'as needed for nausea, max 3 days' },
  'metoclopramide':            { strength:'10mg',   form:'tablets',      dose:'1 tablet',        frequency:'TDS',   duration:'as needed for nausea, max 5 days' },
}

// ── Paediatric dose calculator ────────────────────────────────────────────────

// Parse a strength string like "120mg/5mL" or "250 mg / 5 ml" into an
// { mg, mL } concentration. Returns null for non-liquid strengths ("500mg"
// bare) or anything that doesn't match. Safety-critical: paracetamol comes
// as both 120/5 (infants) and 250/5 (children) — if the provider picks the
// 120/5 formulation from the NZF picker we MUST recompute mL against 120/5,
// not against the hardcoded PAED_DRUGS default of 250/5. Half-dose bug
// otherwise.
export function parseLiquidStrength(str) {
  if (!str) return null
  const m = String(str).match(/(\d+(?:\.\d+)?)\s*mg\s*\/\s*(\d+(?:\.\d+)?)\s*m[Ll]/i)
  if (!m) return null
  const mg = parseFloat(m[1])
  const mL = parseFloat(m[2])
  if (!(mg > 0) || !(mL > 0)) return null
  return { mg, mL }
}

export function calcPaedDose(drug, weightKg, strengthOverride = null) {
  const d = PAED_DRUGS[drug?.toLowerCase().split(' ')[0]]
  if (!d || !weightKg) return null
  const mg = Math.min(Math.round(d.mgPerKg * weightKg / 5) * 5, d.maxMg)
  // Prefer a concentration parsed from the currently-selected preparation.
  // Falls back to the PAED_DRUGS default only when no liquid strength has
  // been picked yet. Fixes half-dose bug when provider changes the NZF
  // formulation (e.g. paracetamol 120/5 vs 250/5) after entering weight.
  const parsed = parseLiquidStrength(strengthOverride)
  const conc = parsed || d.concentration
  const form = parsed ? `oral liquid ${parsed.mg}mg/${parsed.mL}mL` : d.form
  const mL = Math.round((mg / conc.mg) * conc.mL * 10) / 10
  return { dose:`${mg}mg (${mL}mL)`, directions:`${mL}mL ${form} ${d.freq}`, qty:`100mL` }
}

// ── Prescribe modal ───────────────────────────────────────────────────────────

// Structured prescription fields — decomposes what used to be a free-text
// "Directions" field into the individual components a pharmacist needs:
// strength (concentration — critical for anything liquid), form, dose,
// frequency, duration. Composed back into the compound drug / directions
// strings on submit so backend + PDF renderer are unchanged.
const FREQUENCY_OPTIONS = [
  { v: 'OD',     l: 'Once daily (OD / mane)' },
  { v: 'BD',     l: 'Twice daily (BD)' },
  { v: 'TDS',    l: 'Three times daily (TDS)' },
  { v: 'QID',    l: 'Four times daily (QID)' },
  { v: 'nocte',  l: 'At night (nocte)' },
  { v: 'Q4H',    l: 'Every 4 hours' },
  { v: 'Q6H',    l: 'Every 6 hours' },
  { v: 'Q8H',    l: 'Every 8 hours' },
  { v: 'PRN',    l: 'As needed (PRN)' },
  { v: 'STAT',   l: 'Immediately (STAT), single dose' },
  { v: 'weekly', l: 'Weekly' },
]
const FORM_OPTIONS = [
  { v: '',              l: '— select form —' },
  { v: 'tablets',       l: 'Tablets' },
  { v: 'capsules',      l: 'Capsules' },
  { v: 'oral liquid',   l: 'Oral liquid / suspension' },
  { v: 'drops',         l: 'Drops' },
  { v: 'cream',         l: 'Cream / ointment' },
  { v: 'inhaler',       l: 'Inhaler' },
  { v: 'suppository',   l: 'Suppository' },
  { v: 'patch',         l: 'Patch' },
  { v: 'injection',     l: 'Injection' },
]
function composeRx(rx) {
  const drug = [rx.medication, rx.strength, rx.form].filter(Boolean).join(' ').trim()
  const freqLabel = FREQUENCY_OPTIONS.find(f => f.v === rx.frequency)?.l?.replace(/\s*\([^)]*\)/, '') || rx.frequency
  const parts = []
  if (rx.dose) parts.push(rx.dose)
  if (freqLabel) parts.push(freqLabel.toLowerCase())
  if (rx.duration) parts.push(`for ${rx.duration}`)
  let directions = parts.join(' ')
  if (rx.notes) directions = directions ? `${directions}. ${rx.notes}` : rx.notes
  return { drug, directions }
}

// Doses-per-day map for the structured frequencies. PRN/STAT/weekly return
// null because they don't produce a daily cadence we can multiply out for
// a quantity estimate — provider has to type qty by hand on those.
const DOSES_PER_DAY = {
  OD: 1, mane: 1, nocte: 1,
  BD: 2, TDS: 3, QID: 4,
  Q4H: 6, Q6H: 4, Q8H: 3,
}

// Compute implied quantity from dose × frequency × duration.
// Anchor: 2026-10-24 Callie Moyo consult — provider entered 16 ondansetron
// tablets for Q8H × max 3 days (implied 9). Soft warn at >=1.3× catches
// "inconsistent", hard confirm at >=2× catches "typo" (e.g. 10 → 100).
// Returns null when any component can't be numerically resolved — in which
// case the UI leaves qty untouched (no auto-fill, no warning).
function impliedQuantity(rx) {
  // Only solid oral forms have a straightforward "dose × days = tablets"
  // relationship. Liquids/drops/creams/inhalers are measured by volume or
  // puffs — qty semantics differ, skip them.
  const form = String(rx.form || '').toLowerCase()
  const okForm = form === 'tablets' || form === 'capsules'
  if (!okForm) return null
  const dpd = DOSES_PER_DAY[rx.frequency]
  if (!dpd) return null
  // Dose per administration: pull first integer from strings like "1 tablet",
  // "2 tablets (1g)", "2 capsules". A dose of "0.5 tablet" is rare in NZ
  // outpatient and would produce 0 here — we return null so we don't
  // under-fill.
  const doseMatch = String(rx.dose || '').match(/\d+/)
  const doseQty = doseMatch ? parseInt(doseMatch[0], 10) : 0
  if (!doseQty) return null
  // Duration: accept "5 days", "7 day", "5-7 days" (take upper bound to err
  // toward enough), "max 3 days", "as needed for nausea, max 3 days". If
  // the string has no number at all (ongoing / until finished / as needed)
  // we can't compute.
  const durStr = String(rx.duration || '').toLowerCase()
  const nums = Array.from(durStr.matchAll(/\d+/g)).map(m => parseInt(m[0], 10))
  if (!nums.length) return null
  // Range like "5-7 days" → take the upper end. "max 3 days" has one number
  // → take it. "7 days, review at 4 weeks" → the "4" is weeks, not days —
  // but we don't try to disambiguate, we just take the first number as the
  // primary duration. The 1.3×/2× guard is loose enough to tolerate this.
  const durDays = /-|–/.test(durStr) && nums.length >= 2 ? Math.max(...nums) : nums[0]
  if (!durDays) return null
  return dpd * durDays * doseQty
}

export function PrescribeModal({ open, onClose, consult, onDone, prefill, represcribeTaskId = null, prefillFromRequestedMedications = null }) {
  // Lazy NZF load — two-stage to keep first-paint cheap.
  //   Stage 1 (on mount): names bundle (216 KB) → populates the datalist
  //     so the provider can start typing immediately.
  //   Stage 2 (on first char typed): details bundle (443 KB) → indications
  //     + dose block. Deferred until we know the provider is actually
  //     about to prescribe, so patients whose consult never reaches Rx
  //     never pay for the extra 443 KB of warm-cache transfer.
  // nzfTick forces a re-render whenever either bundle resolves.
  const [nzfTick, setNzfTick] = useState(0)
  useEffect(() => {
    if (NZF_INDEX) return
    let cancelled = false
    loadNzfNamesOnce().then(() => { if (!cancelled) setNzfTick(t => t + 1) }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  const [rx, setRx] = useState({
    medication: '', strength: '', form: '',
    dose: '', frequency: '', duration: '',
    notes: '', qty: '', repeats: 0,
  })

  // Kick the details bundle the moment the provider starts typing a
  // medication (or a prefill payload arrives). Idempotent — safe to run
  // on every medication-change render.
  useEffect(() => {
    if (!rx.medication) return
    if (NZF_DETAILS) return
    let cancelled = false
    loadNzfDetailsOnce().then(() => { if (!cancelled) setNzfTick(t => t + 1) }).catch(() => {})
    return () => { cancelled = true }
  }, [rx.medication])
  // DoseSpot-style batch drafting: provider fills the form → "Add to list"
  // parks the composed prescription into `drafts` and clears the form so
  // the next drug can be entered. "Send all N" fires generate-prescription-pdf
  // for each in sequence. Each script still hits the pharmacy as its own
  // PDF/email — data model unchanged, just batched at submit time.
  // Persisted per consult in sessionStorage so an accidental refresh
  // doesn't lose the provider's queued drafts.
  const draftsKey = consult?.id ? `tere_rx_drafts_${consult.id}` : null
  const [drafts, setDrafts] = useState(() => {
    if (typeof window === 'undefined' || !draftsKey) return []
    try { return JSON.parse(sessionStorage.getItem(draftsKey) || '[]') } catch { return [] }
  })
  useEffect(() => {
    if (!draftsKey) return
    try { sessionStorage.setItem(draftsKey, JSON.stringify(drafts)) } catch {}
  }, [drafts, draftsKey])
  const [sendProgress, setSendProgress] = useState(null) // { current, total, errors }

  // Auto-fill quantity from dose × frequency × duration when the provider
  // picks the three components but hasn't typed a quantity yet. Removes the
  // manual-arithmetic failure mode. Provider can still override — the warn
  // banner catches overrides that drift >=1.3× / >=2× from implied.
  const implied = impliedQuantity(rx)
  useEffect(() => {
    if (implied == null) return
    if (rx.qty && String(rx.qty).trim() !== '') return
    setRx(r => ({ ...r, qty: String(implied) }))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [implied])

  // Re-issue prefill: when the modal is opened with a prefill payload
  // (from clicking "Re-issue" on a past prescription), populate the form
  // from the previous script. Old scripts may not have the new structured
  // fields (strength/form/frequency/duration) — those get dumped into
  // `notes` so the provider sees them and re-enters them properly.
  useEffect(() => {
    if (!open || !prefill) return
    setRx({
      medication: prefill.drug_name || prefill.drug || prefill.medication || '',
      strength:   prefill.strength || '',
      form:       prefill.form || '',
      dose:       prefill.dose || '',
      frequency:  prefill.frequency || '',
      duration:   prefill.duration || '',
      notes:      prefill.directions || prefill.notes || '',   // legacy free-text directions land here for provider review
      qty:        prefill.quantity || prefill.qty || '',
      repeats:    prefill.repeats || 0,
    })
    if (prefill.pharmacy_name) {
      setPharmacy(p => ({
        ...p,
        name:  prefill.pharmacy_name,
        email: prefill.pharmacy_email || p.email,
        hpiId: prefill.pharmacy_hpi_id || p.hpiId,
      }))
    }
  }, [open, prefill])

  // Repeat Rx prefill: patient-initiated refill request. consultations
  // .requested_medications is a JSONB array of {patient_medication_id, drug,
  // dose, directions, quantity, repeats, pharmacy_id}. On modal open we
  // prefill the form with the FIRST entry. Provider can switch via the chip
  // picker when the patient asked for >1 refill. Pharmacy_id is looked up
  // via /api/pharmacy-contacts (same path pickPharmacy uses).
  const requestedList = Array.isArray(prefillFromRequestedMedications)
    ? prefillFromRequestedMedications.filter(x => x && (x.drug || x.drug_name || x.medication))
    : []
  const [selectedRequestedIdx, setSelectedRequestedIdx] = useState(0)
  function applyRequestedMedication(entry) {
    if (!entry) return
    setRx({
      medication: entry.drug || entry.drug_name || entry.medication || '',
      strength:   entry.strength || '',
      form:       entry.form || '',
      dose:       entry.dose || '',
      frequency:  entry.frequency || '',
      duration:   entry.duration || '',
      notes:      entry.directions || entry.notes || '',
      qty:        entry.quantity || entry.qty || '',
      repeats:    entry.repeats || 0,
    })
    const pid = entry.pharmacy_id
    if (pid) {
      ;(async () => {
        try {
          const r = await apiFetch(`/api/pharmacy-contacts?id=${encodeURIComponent(pid)}`)
          const j = await r.json().catch(() => ({}))
          const data = j.contact
          setPharmacy(p => ({
            ...p,
            medsafeId: pid,
            name:  p.name || data?.premises_name || '',
            email: data?.dispensary_email || p.email || '',
            phone: data?.phone || p.phone || '',
            hpiId: data?.hpi_id || p.hpiId || '',
          }))
        } catch {
          setPharmacy(p => ({ ...p, medsafeId: pid }))
        }
      })()
    }
  }
  useEffect(() => {
    if (!open || requestedList.length === 0) return
    setSelectedRequestedIdx(0)
    applyRequestedMedication(requestedList[0])
  // Trigger only on open + presence of a prefill payload — the array
  // reference changes every render upstream so we intentionally don't list
  // `requestedList` itself as a dep.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, requestedList.length])
  const [pharmacy, setPharmacy] = useState({ name:'', hpiId:'', email:'', phone:'', address:'', medsafeId:'' })
  // Medsafe register picker state — lets the provider swap from the patient's
  // triage selection to another Medsafe pharmacy. Filtered to emailable ones
  // (fax decommissioned 2026-08-01). Ported from ClinicalActionModals when
  // the two PrescribeModals were consolidated (2026-09-08).
  const [medsafeList, setMedsafeList] = useState(null)
  const [showPharmacyPicker, setShowPharmacyPicker] = useState(false)
  const [pharmacyQuery, setPharmacyQuery] = useState('')
  // Allergen cross-check (task #223 phase E). Matches rx.medication against
  // patient's active structured allergens. Provider must tick to override
  // the red banner before submit fires.
  const [allergens, setAllergens] = useState([])
  const [allergenAck, setAllergenAck] = useState(false)
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState(null)
  const [templates, setTemplates] = useState([])
  const [savingTemplate, setSavingTemplate] = useState(false)
  const [templateName, setTemplateName] = useState('')
  const [showSaveTemplate, setShowSaveTemplate] = useState(false)
  // Clinic-wide curated templates (task #229). Distinct from `templates`
  // above, which is per-provider ⭐ favourites. Loaded once per modal open.
  // Filter is applied client-side so the picker feels responsive; the
  // set is small (~12 seed rows, admins add sparingly).
  const [sharedTemplates, setSharedTemplates] = useState([])
  const [sharedTemplateFilter, setSharedTemplateFilter] = useState('')
  const [showSharedPicker, setShowSharedPicker] = useState(false)
  const [interactions, setInteractions] = useState(null)
  const [checkingInteractions, setCheckingInteractions] = useState(false)
  const [interactionOverride, setInteractionOverride] = useState(false)
  const [overrideReason, setOverrideReason] = useState('')
  const [isPaediatric, setIsPaediatric] = useState(false)
  const [paedWeight, setPaedWeight] = useState('')

  // Load structured allergens once when the modal opens for cross-check.
  useEffect(() => {
    if (!open || !consult?.patient_id) { setAllergens([]); return }
    ;(async () => {
      try {
        const { patientAllergensApi } = await import('../../lib/supabase')
        const rows = await patientAllergensApi.list(consult.patient_id)
        setAllergens((rows || []).filter(r => r.is_active !== false))
      } catch { setAllergens([]) }
    })()
    setAllergenAck(false)
  }, [open, consult?.patient_id])

  // Lazy-load the Medsafe register when the picker is opened. Filtered to
  // pharmacies with a crowdsourced dispensary_email — same as patient triage picker.
  useEffect(() => {
    if (!showPharmacyPicker || medsafeList !== null) return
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
  }, [showPharmacyPicker, medsafeList])

  const filteredPharmacies = useMemo(() => {
    if (!medsafeList) return []
    const q = pharmacyQuery.trim().toLowerCase()
    if (q.length < 2) return []
    // Token match (2026-10-03) — see AITriage/WorkIntake comment.
    const tokens = q.split(/\s+/).filter(t => t.length >= 2)
    if (!tokens.length) return []
    const nameHits = [], otherHits = []
    for (const p of medsafeList) {
      const name    = (p.premises_name || '').toLowerCase()
      const address = (p.address       || '').toLowerCase()
      const town    = (p.town          || '').toLowerCase()
      const region  = (p.region        || '').toLowerCase()
      const haystack = `${name} ${address} ${town} ${region}`
      if (!tokens.every(t => haystack.includes(t))) continue
      if (tokens.every(t => name.includes(t))) nameHits.push(p)
      else otherHits.push(p)
      if (nameHits.length + otherHits.length >= 80) break
    }
    // Sort name-match group alphabetically so a chain query like
    // "bargain chemist" returns stores in a stable order rather than
    // pharmacies.json iteration order (which previously hid everything
    // past the 8th match — e.g. Papanui was position 21 of 26 Bargain
    // Chemists and never surfaced).
    const byName = (a, b) => (a.premises_name || '').localeCompare(b.premises_name || '')
    nameHits.sort(byName)
    otherHits.sort(byName)
    return [...nameHits, ...otherHits].slice(0, 20)
  }, [medsafeList, pharmacyQuery])

  async function pickPharmacy(p) {
    setPharmacy({
      name: p.premises_name || '',
      medsafeId: p.id || '',
      hpiId: '',
      email: '',
      phone: '',
      address: p.address || '',
    })
    setShowPharmacyPicker(false)
    setPharmacyQuery('')
    // Server-mediated lookup — anon SELECT on pharmacy_contacts is revoked,
    // so route via /api/pharmacy-contacts?id=… (service_role).
    if (p.id) {
      try {
        const r = await apiFetch(`/api/pharmacy-contacts?id=${encodeURIComponent(p.id)}`)
        const j = await r.json().catch(() => ({}))
        const data = j.contact
        if (data) {
          setPharmacy(prev => ({
            ...prev,
            email: data.dispensary_email || '',
            phone: data.phone || '',
            hpiId: data.hpi_id || '',
          }))
        }
      } catch {}
    }
    // Persist the change on the consultation row so downstream steps
    // (prescription PDF, patient email, provider notes) all agree.
    if (consult?.id) {
      try {
        await updateConsultation(consult.id, {
          pharmacy: p.premises_name || null,
          pharmacy_id: p.id || null,
        })
      } catch {}
    }
  }

  // Auto-enable paediatric mode when patient is a child + auto-fill weight
  // from what they entered at intake. Provider can still turn it off or
  // change the weight if they weighed the child on the call and got a
  // different reading. Also picks up if a persisted patients.weight_kg is
  // in scope (e.g. re-consult where the child was weighed last time).
  useEffect(() => {
    if (!open || !consult) return
    const dob = consult.patient_dob
    if (!dob) return
    const ageYears = calculateAge(dob)
    if (ageYears != null && ageYears >= 2 && ageYears <= 14) {
      setIsPaediatric(true)
      const w = consult.patient_weight_kg || consult.patient?.weight_kg
      if (w) setPaedWeight(String(w))
    }
  }, [open, consult?.id])

  // Safety-critical: whenever the strength changes while paediatric mode is
  // on with a weight entered, re-derive the volume from the *current*
  // strength. Catches the case where the provider hand-edits the strength
  // field to a different mg/mL ratio after typing weight — the picker path
  // is handled inline in onChange, this covers the direct-text-edit path.
  useEffect(() => {
    if (!isPaediatric) return
    const w = parseFloat(paedWeight)
    if (!(w > 0) || !rx.medication) return
    const parsed = parseLiquidStrength(rx.strength)
    if (!parsed) return
    const calc = calcPaedDose(rx.medication, w, rx.strength)
    if (!calc) return
    // Only overwrite if the derived mL differs from what's currently shown,
    // otherwise every render triggers a state churn.
    if (rx.dose === calc.dose && rx.notes === calc.directions) return
    setRx(r => ({ ...r, dose: calc.dose, qty: calc.qty, notes: calc.directions }))
  }, [rx.strength, rx.medication, paedWeight, isPaediatric])
  const hasAllergyNote = consult?.patient_allergies?.toLowerCase().includes('penicillin') || false
  const canPrescribe = sessionStorage.getItem('providerCanPrescribe') !== 'false'
  // Single supervision toggle (2026-09-20). When true, drafts route to the
  // provider's assigned supervisor for countersign instead of dispatching
  // directly. Replaces the implicit can_prescribe=false trigger which was
  // too easy to leave unset at onboarding.
  const requiresSupervision = sessionStorage.getItem('providerRequiresSupervision') === 'true'
  const providerId = sessionStorage.getItem('providerId')

  // Pre-fill pharmacy from triage data when modal opens — name + medsafe id
  // + crowdsourced contact if we have a pharmacy_id on the consult row.
  useEffect(() => {
    if (!open) {
      setPharmacy({ name:'', hpiId:'', email:'', phone:'', address:'', medsafeId:'' })
      setShowPharmacyPicker(false)
      setPharmacyQuery('')
      setMedsafeList(null)
      return
    }
    if (!consult) return
    const medsafeId = consult.pharmacy_id || ''
    setPharmacy(p => ({
      ...p,
      name: p.name || consult.pharmacy || '',
      medsafeId: p.medsafeId || medsafeId,
    }))
    if (!medsafeId) return
    ;(async () => {
      try {
        const r = await apiFetch(`/api/pharmacy-contacts?id=${encodeURIComponent(medsafeId)}`)
        const j = await r.json().catch(() => ({}))
        const data = j.contact
        if (data) {
          setPharmacy(p => ({
            ...p,
            email: p.email || data.dispensary_email || '',
            phone: p.phone || data.phone || '',
            hpiId: p.hpiId || data.hpi_id || '',
          }))
        }
      } catch {}
    })()
  }, [open, consult?.id])

  async function checkDrugInteractions(drugName) {
    if (!drugName) return
    setCheckingInteractions(true)
    setInteractions(null)
    try {
      // Split free-text patient meds/allergies into token arrays for the
      // new /api/drug-interaction-check endpoint (shipped 2026-12-12 along
      // with the local drug_interactions + allergen_classes tables).
      const tokenise = (s) => String(s || '')
        .split(/[,\n;]+/).map(t => t.trim()).filter(Boolean)
      const res = await apiFetch('/api/drug-interaction-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          new_drug: drugName,
          current_medications: tokenise(consult?.medications),
          patient_allergies: tokenise(consult?.patient_allergies),
        }),
      })
      const data = await res.json()
      if (!data.error) {
        // Translate new response shape → legacy shape the UI already renders.
        // New: { warnings:[{severity,drug_a,drug_b,description,management}], allergy_alerts:[...] }
        // Legacy UI expected: { interactions:[{severity,description}], maxSeverity }
        const warnings = Array.isArray(data.warnings) ? data.warnings : []
        const allergyAlerts = Array.isArray(data.allergy_alerts) ? data.allergy_alerts : []
        const severityRank = { contraindicated: 4, major: 3, moderate: 2, minor: 1 }
        const maxSeverity = warnings.reduce((max, w) => {
          const r = severityRank[w.severity] || 0
          return r > max.r ? { severity: w.severity, r } : max
        }, { severity: null, r: 0 }).severity
        setInteractions({
          interactions: warnings,
          allergyAlerts,
          maxSeverity,
        })
      }
    } catch {}
    setCheckingInteractions(false)
  }

  useEffect(() => {
    if (!open || !providerId) return
    apiFetch('/api/appointments', { method:'POST', body: JSON.stringify({ action:'get_templates', provider_id: providerId }) })
      .then(r => r.json()).then(d => setTemplates(d.templates || [])).catch(() => {})
  }, [open, providerId])

  // Load clinic-wide curated templates (task #229). Anon caller isn't
  // authed for this endpoint (guardProvider), so we only fire once we
  // know the provider is signed in.
  useEffect(() => {
    if (!open || !providerId) return
    apiFetch('/api/prescription-templates')
      .then(r => r.json()).then(d => setSharedTemplates(d.templates || [])).catch(() => {})
  }, [open, providerId])

  function loadTemplate(t) {
    // Legacy templates store `drug` as a compound string — leave what
    // we can't parse in `medication` for the provider to split by hand.
    setRx({
      medication: t.drug || '', strength: t.strength || '', form: t.form || '',
      dose: t.dose || '', frequency: t.frequency || '', duration: t.duration || '',
      notes: t.directions || '', qty: t.quantity || '', repeats: t.repeats || 0,
    })
    setIsPaediatric(!!t.paediatric)
    setPaedWeight('')
  }

  // Apply a clinic-wide curated template (task #229). Shape differs
  // from favourites — fields are prefixed default_*, plus a distinct
  // safety_net_text field that we append to notes so the provider sees
  // it and can copy into their consult safety-net wording.
  async function loadSharedTemplate(t) {
    if (!t) return
    // Compose directions from the structured default_directions + any
    // safety-net text, separated so the provider can trim as needed.
    const directions = [t.default_directions, t.safety_net_text ? `Safety-net: ${t.safety_net_text}` : null]
      .filter(Boolean).join('\n')
    setRx({
      medication: t.drug_name || '',
      strength:   t.default_strength || '',
      form:       t.default_form || '',
      dose:       t.default_dose || '',
      frequency:  t.default_frequency || '',
      duration:   t.default_duration || '',
      notes:      directions,
      qty:        t.default_quantity || '',
      repeats:    t.default_repeats || 0,
    })
    setIsPaediatric(!!t.is_paediatric)
    setShowSharedPicker(false)
    setSharedTemplateFilter('')
    // Fire-and-forget audit — server records template applied to consult
    // so the audit trail links "template X used on consult Y". Errors
    // swallowed; audit never blocks the happy path.
    try {
      const params = new URLSearchParams({ action: 'apply', id: t.id })
      if (consult?.id) params.set('consultation_id', consult.id)
      if (consult?.patient_nhi) params.set('patient_ref', consult.patient_nhi)
      apiFetch(`/api/prescription-templates?${params.toString()}`).catch(() => {})
    } catch {}
  }

  async function saveTemplate() {
    if (!templateName.trim() || !rx.medication) return
    setSavingTemplate(true)
    try {
      const composed = composeRx(rx)
      const r = await apiFetch('/api/appointments', { method:'POST', body: JSON.stringify({
        action:'save_template', provider_id:providerId, name:templateName.trim(),
        drug: composed.drug, dose: rx.dose, directions: composed.directions,
        strength: rx.strength, form: rx.form, frequency: rx.frequency, duration: rx.duration,
        quantity: rx.qty, repeats: rx.repeats,
      }) })
      const d = await r.json()
      if (d.ok) { setTemplates(ts => [...ts, d.template]); setShowSaveTemplate(false); setTemplateName('') }
    } catch {} finally { setSavingTemplate(false) }
  }

  // Compose the current form into a draft payload — same shape we send to
  // /api/generate-prescription-pdf, minus the runtime provider/patient/pharmacy
  // context (which is re-read at Send time so it always reflects the latest
  // pharmacy pick / patient identity refresh).
  function buildDraft() {
    const composed = composeRx(rx)
    return {
      // Stable client-side id — draft-list row key + selection tracking.
      _draftId: `d_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      drug: composed.drug,
      directions: composed.directions,
      dose: rx.dose,
      quantity: rx.qty,
      repeats: rx.repeats,
      // Snapshot the pharmacy that was selected when the draft was added —
      // provider could change pharmacy mid-batch, and it would be surprising
      // if that retroactively re-routed earlier drafts.
      pharmacy: { ...pharmacy },
    }
  }

  // Fire one draft through generate-prescription-pdf. Returns { ok, error?, pending?, warnings? }.
  async function sendOne(draft) {
    const res = await apiFetch('/api/generate-prescription-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        consultationId: consult?.id,
        providerId: sessionStorage.getItem('providerId'),
        providerName: sessionStorage.getItem('providerDisplayName'),
        prescriberNumber: sessionStorage.getItem('prescriberNumber'),
        patientName: `${consult?.patient_first_name || ''} ${consult?.patient_last_name || ''}`.trim(),
        patientNhi: consult?.patient_nhi,
        patientDob: consult?.patient_dob,
        patientEmail: consult?.patient_email,
        pharmacyId: draft.pharmacy.medsafeId,
        drug: draft.drug, dose: draft.dose, directions: draft.directions,
        quantity: draft.quantity, repeats: draft.repeats,
        pharmacyName: draft.pharmacy.name, pharmacyHpiId: draft.pharmacy.hpiId,
        pharmacyEmail: draft.pharmacy.email, pharmacyPhone: draft.pharmacy.phone,
        pharmacyAddress: draft.pharmacy.address,
        needsApproval: requiresSupervision,
        draftedByName: sessionStorage.getItem('providerDisplayName'),
        // Audit back-reference: when the Rx was issued inside a provider_task
        // (admin-initiated represcribe), stamp the task id on the Rx row so
        // the full chain task→parent-consult→new-Rx is traceable.
        represcribeTaskId: represcribeTaskId || null,
      }),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok && data.ok) return { ok: true, pending: data.pending, warnings: data.deliveryErrors }
    return { ok: false, error: data.error || `HTTP ${res.status}` }
  }

  // "Add to list": run the allergen ack + interaction gates, then park the
  // composed prescription in `drafts` and clear the form so the provider can
  // enter the next drug. Does NOT send.
  function handleAddToList(e) {
    if (e) e.preventDefault()
    const drugLc = (rx.medication || '').toLowerCase().trim()
    if (!drugLc) {
      setResult({ ok: false, error: 'Enter a medication before adding to the list.' })
      return
    }
    if (allergens.length > 0) {
      const hits = allergens.filter(a => {
        const name = (a.allergen || '').toLowerCase()
        if (!name) return false
        return name.includes(drugLc) || drugLc.includes(name)
      })
      if (hits.length > 0 && !allergenAck) {
        setResult({ ok: false, error: 'Allergen alert not acknowledged — tick the confirmation checkbox in the red banner above.' })
        return
      }
    }
    if (interactions?.maxSeverity === 'major' && !interactionOverride) {
      setResult({ ok: false, error: 'Major interaction not overridden — provide a reason before adding to the list.' })
      return
    }
    // Quantity-vs-implied hard confirm at >=2×. Soft warn (>=1.3×) is handled
    // inline in the render path; this is the "likely typo" gate (e.g.
    // ondansetron Q8H × 3 days with 16 entered vs 9 implied → 1.78× is soft
    // warn only; 10 → 100 → 10× fires this confirm).
    const impliedForSubmit = impliedQuantity(rx)
    const enteredNum = parseInt(String(rx.qty).match(/\d+/)?.[0] || '', 10)
    if (impliedForSubmit != null && enteredNum && enteredNum / impliedForSubmit >= 2) {
      const ratio = (enteredNum / impliedForSubmit).toFixed(1)
      const ok = typeof window !== 'undefined' && window.confirm(
        `Quantity sanity check\n\nYou entered ${enteredNum} but dose × frequency × duration implies ${impliedForSubmit} (${ratio}× more).\n\nCommon typo zone — confirm this is the quantity you intend to prescribe.`
      )
      if (!ok) return
    }
    setDrafts(d => [...d, buildDraft()])
    // Clear form so the next drug can be entered. Pharmacy stays — providers
    // usually send all drugs to the same pharmacy for a given consult.
    setRx({ medication: '', strength: '', form: '', dose: '', frequency: '', duration: '', notes: '', qty: '', repeats: 0 })
    setResult({ ok: true, added: true, message: 'Added to list — enter the next drug or click "Send all"' })
    setAllergenAck(false)
    setInteractionOverride(false)
    setInteractions(null)
  }

  // "Send all": iterate drafts sequentially, capture per-drug success/error.
  // Sequential (not parallel) so pharmacy inbox order matches provider order
  // and per-drug safety failures are surfaced clearly.
  async function handleSendAll() {
    // If the form has a drug that hasn't been added yet, fold it in first.
    if ((rx.medication || '').trim()) {
      handleAddToList()
      // handleAddToList sets drafts async; wait a tick before reading.
      await new Promise(r => setTimeout(r, 0))
    }
    // Rebuild draft list from state — need to reflect the just-added row too.
    const toSend = rx.medication.trim() ? [...drafts, buildDraft()] : drafts
    if (toSend.length === 0) {
      setResult({ ok: false, error: 'No prescriptions to send.' })
      return
    }
    setSending(true)
    setResult(null)
    setSendProgress({ current: 0, total: toSend.length, errors: [] })
    const sent = []
    const errors = []
    let anyPending = false
    for (let i = 0; i < toSend.length; i++) {
      const d = toSend[i]
      setSendProgress({ current: i + 1, total: toSend.length, errors })
      try {
        const r = await sendOne(d)
        if (r.ok) {
          sent.push(d)
          if (r.pending) anyPending = true
          onDone?.({
            type: 'prescription', drug: d.drug, directions: d.directions,
            pharmacy: d.pharmacy.name, pending: r.pending,
            timestamp: new Date().toISOString(),
          })
        } else {
          errors.push({ drug: d.drug, error: r.error })
        }
      } catch (e) {
        errors.push({ drug: d.drug, error: e.message })
      }
    }
    setSending(false)
    setSendProgress(null)
    if (errors.length === 0) {
      setResult({ ok: true, pending: anyPending, message: `✓ ${sent.length} prescription${sent.length > 1 ? 's' : ''} sent` })
      setDrafts([])
      try { if (draftsKey) sessionStorage.removeItem(draftsKey) } catch {}
      setTimeout(() => { setResult(null); onClose() }, anyPending ? 3000 : 2000)
    } else {
      // Retain the failed ones so the provider can retry / edit / remove.
      const failedDrugs = new Set(errors.map(e => e.drug))
      setDrafts(toSend.filter(d => failedDrugs.has(d.drug)))
      setResult({
        ok: false,
        error: `${sent.length} sent, ${errors.length} failed: ${errors.map(e => `${e.drug} (${e.error})`).join('; ')}`,
      })
    }
  }

  function removeDraft(id) {
    setDrafts(d => d.filter(x => x._draftId !== id))
  }

  async function handleSubmit(e) {
    e.preventDefault()
    // Form submit === add current form to list. Sending is an explicit action.
    handleAddToList()
  }

  return (
    <Modal open={open} onClose={onClose} title="💊 Prescribe">
      <div style={{background:'#FEF3C7',border:'1px solid #D97706',borderRadius:8,padding:'.625rem .875rem',marginBottom:'1rem',fontSize:'.8125rem',color:'#92400E',lineHeight:1.5}}>
        <strong>Prescribing reminder:</strong> Controlled drugs (opioids, benzodiazepines, stimulants) and GLP-1 weight loss injections cannot be prescribed via telehealth under NZ law.
        {consult?.controlled_medication_mentioned && <span style={{display:'block',marginTop:3,fontWeight:700}}>⚠ Patient mentioned a controlled medication during triage.</span>}
      </div>
      {requestedList.length > 0 && (
        <div style={{ background:'#FFFBEB', border:'1px solid #FBBF24', borderRadius:8, padding:'.625rem .875rem', marginBottom:'1rem', fontSize:'.8125rem', color:'#78350F', lineHeight:1.5 }}>
          <div style={{ fontWeight:700, marginBottom: requestedList.length > 1 ? 6 : 0 }}>
            🔁 Prefilled from patient repeat request
          </div>
          {requestedList.length > 1 && (
            <>
              <div style={{ fontSize:'.75rem', marginBottom:4 }}>Select which to prescribe now:</div>
              <div style={{ display:'flex', flexWrap:'wrap', gap:6 }}>
                {requestedList.map((entry, idx) => {
                  const name = entry.drug || entry.drug_name || entry.medication || `Item ${idx + 1}`
                  const active = idx === selectedRequestedIdx
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => { setSelectedRequestedIdx(idx); applyRequestedMedication(entry) }}
                      style={{
                        background: active ? '#D97706' : 'white',
                        color: active ? 'white' : '#92400E',
                        border: `1.5px solid ${active ? '#D97706' : '#FBBF24'}`,
                        borderRadius: 99, padding: '3px 10px',
                        fontSize: '.75rem', fontWeight: 700, cursor: 'pointer',
                        fontFamily: 'Plus Jakarta Sans, sans-serif',
                      }}
                    >
                      {name}
                    </button>
                  )
                })}
              </div>
            </>
          )}
        </div>
      )}
      {/* Clinic-wide curated templates (task #229). Distinct from the
          per-provider ⭐ favourites picker below. Provider clicks
          "Templates" → search-filterable list → picking one populates
          the form fields; provider can then tweak before submit.
          Templates are complementary to favourites, not a replacement. */}
      {sharedTemplates.length > 0 && (
        <div style={{ marginBottom: '1rem' }}>
          <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:8, marginBottom:'.25rem' }}>
            <label style={{ fontSize:'.75rem', fontWeight:600, color:'var(--muted)' }}>
              📋 Clinic templates <span style={{ fontWeight:400, color:'#6B7280' }}>· starter rx by condition</span>
            </label>
            <button type="button" onClick={() => setShowSharedPicker(v => !v)}
              style={{ background:'#EFF9F9', color:'#0B6E76', border:'1px solid #C7EAEC', borderRadius:6, padding:'3px 10px', fontSize:'.7rem', fontWeight:700, cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
              {showSharedPicker ? 'Hide' : `Browse (${sharedTemplates.length})`}
            </button>
          </div>
          {showSharedPicker && (
            <div style={{ border:'1.5px solid #C7EAEC', borderRadius:8, padding:'.5rem', background:'#F7FCFC' }}>
              <input type="text" placeholder="Filter by condition or drug (e.g. UTI, cellulitis, otitis, amoxicillin)…"
                value={sharedTemplateFilter}
                onChange={e => setSharedTemplateFilter(e.target.value)}
                style={{ width:'100%', padding:'.375rem .5rem', border:'1px solid #E2E8F0', borderRadius:6, fontFamily:'Plus Jakarta Sans, sans-serif', fontSize:'.8125rem', marginBottom:'.5rem', boxSizing:'border-box' }} />
              <div style={{ maxHeight:220, overflowY:'auto', display:'flex', flexDirection:'column', gap:4 }}>
                {(() => {
                  const q = sharedTemplateFilter.trim().toLowerCase()
                  const rows = !q ? sharedTemplates : sharedTemplates.filter(t => {
                    return (t.name || '').toLowerCase().includes(q)
                      || (t.condition || '').toLowerCase().includes(q)
                      || (t.drug_name || '').toLowerCase().includes(q)
                  })
                  if (!rows.length) return <div style={{ fontSize:'.75rem', color:'#9CA3AF', padding:'.5rem .25rem' }}>No templates match "{sharedTemplateFilter}".</div>
                  return rows.map(t => (
                    <button key={t.id} type="button" onClick={() => loadSharedTemplate(t)}
                      style={{ textAlign:'left', background:'white', border:'1px solid #E2E8F0', borderRadius:6, padding:'.5rem .625rem', cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
                      <div style={{ fontWeight:700, fontSize:'.8125rem', color:'#0D2B45' }}>
                        {t.name}
                        {t.is_paediatric && <span style={{ marginLeft:6, background:'#DBEAFE', color:'#1E40AF', fontSize:'.65rem', fontWeight:700, padding:'1px 6px', borderRadius:99 }}>Paeds</span>}
                      </div>
                      <div style={{ fontSize:'.7rem', color:'#6B7280', marginTop:2 }}>
                        {t.condition} · <span style={{ color:'#0B6E76', fontWeight:600 }}>{t.drug_name}</span>
                        {t.default_strength && ` ${t.default_strength}`}
                        {t.default_frequency && ` · ${t.default_frequency}`}
                        {t.default_duration && ` · ${t.default_duration}`}
                      </div>
                    </button>
                  ))
                })()}
              </div>
            </div>
          )}
        </div>
      )}
      {templates.length > 0 && (
        <div style={{marginBottom:'1rem'}}>
          <label style={{fontSize:'.75rem',fontWeight:600,color:'var(--muted)',display:'block',marginBottom:'.25rem'}}>⭐ Your saved defaults</label>
          <select onChange={e => { const t = templates.find(x=>x.id===e.target.value); if(t) loadTemplate(t); e.target.value='' }}
            style={{width:'100%',padding:'.5rem .75rem',border:'1.5px solid var(--border)',borderRadius:8,fontFamily:'Plus Jakarta Sans, sans-serif',fontSize:'.875rem',cursor:'pointer'}}>
            <option value=''>— Select a saved prescription —</option>
            {templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </div>
      )}
      <form onSubmit={handleSubmit}>
        {!canPrescribe && (
          <div className="alert" style={{background:'#FEF3C7',borderColor:'#D97706',color:'#92400E',fontSize:'.8125rem',marginBottom:'1rem'}}>
            ⚠️ You are not authorised to prescribe independently. This prescription will be sent to a supervising doctor for approval.
          </div>
        )}
        {hasAllergyNote && <div className="alert alert-danger">⚠️ Penicillin allergy documented</div>}
        {/* Allergen cross-check (task #223 phase E) — matches rx.medication
            against the patient's structured allergens, both directions
            (substring), case-insensitive. Provider must tick to override
            before submit fires. */}
        {(() => {
          const drug = (rx.medication || '').toLowerCase().trim()
          if (!drug || allergens.length === 0) return null
          const hits = allergens.filter(a => {
            const name = (a.allergen || '').toLowerCase()
            if (!name) return false
            return name.includes(drug) || drug.includes(name)
          })
          if (hits.length === 0) return null
          return (
            <div style={{ marginBottom: '.75rem', borderRadius: 10, border: '2px solid #DC2626', background: '#FEF2F2', padding: '.75rem 1rem' }}>
              <div style={{ fontWeight: 800, color: '#991B1B', fontSize: '.9375rem', marginBottom: 6 }}>
                🚨 Allergen alert — patient is allergic to this drug (or a related one)
              </div>
              {hits.map(h => (
                <div key={h.id} style={{ fontSize: '.8125rem', color: '#7F1D1D', marginBottom: 3 }}>
                  <strong>{h.allergen}</strong>
                  {h.reaction && ` — ${h.reaction}`}
                  {h.reaction_severity && ` (${h.reaction_severity})`}
                </div>
              ))}
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, cursor: 'pointer', fontSize: '.8125rem', color: '#991B1B', fontWeight: 700 }}>
                <input type="checkbox" checked={allergenAck} onChange={e => setAllergenAck(e.target.checked)} />
                I have reviewed the alert and confirm this prescription is clinically appropriate
              </label>
            </div>
          )
        })()}
        <div className="form-group">
          <label>Medication name <span style={{color:'#DC2626'}}>*</span> <span style={{color:'#6B7280',fontWeight:400,fontSize:'.7rem'}}>· pick from list to auto-fill (your ⭐ defaults beat the NZF starter)</span></label>
          <input
            value={rx.medication}
            list="tere-rx-preset-list"
            onChange={e => {
              const v = e.target.value
              setRx(r => ({ ...r, medication: v }))
              const key = v.toLowerCase().trim()
              // Provider's own saved template for this drug wins over the
              // generic NZF preset — matches by drug name (first word),
              // case-insensitive. Provider's usual dose > our starter.
              const myTemplate = templates.find(t => {
                const tKey = (t.drug || '').toLowerCase().split(/\s+/)[0]
                return tKey && tKey === key
              })
              if (myTemplate) {
                setRx(r => ({
                  ...r,
                  medication: myTemplate.drug || v,
                  strength:  myTemplate.strength  || r.strength,
                  form:      myTemplate.form      || r.form,
                  dose:      myTemplate.dose      || r.dose,
                  frequency: myTemplate.frequency || r.frequency,
                  duration:  myTemplate.duration  || r.duration,
                  notes:     myTemplate.directions || r.notes,
                  qty:       myTemplate.quantity  || r.qty,
                  repeats:   myTemplate.repeats ?? r.repeats,
                }))
                return
              }
              // Fallback: the generic NZF starter preset.
              const preset = ADULT_DRUG_PRESETS[key]
              if (preset) {
                setRx(r => ({
                  ...r,
                  medication: v[0].toUpperCase() + v.slice(1),
                  strength: preset.strength,
                  form: preset.form,
                  dose: preset.dose,
                  frequency: preset.frequency,
                  duration: preset.duration,
                  qty: preset.qty,
                }))
              }
            }}
            onBlur={e => checkDrugInteractions(e.target.value)}
            required
            placeholder="Start typing to search NZ Formulary presets (paracetamol, amoxicillin, …)"
          />
          {(() => {
            const key = rx.medication.toLowerCase().trim().split(/\s+/)[0]
            const myTemplate = key && templates.find(t => (t.drug || '').toLowerCase().split(/\s+/)[0] === key)
            if (!myTemplate) return null
            return (
              <div style={{ fontSize: '.7rem', color: '#B45309', marginTop: 3, display: 'flex', alignItems: 'center', gap: 4 }}>
                ⭐ Using your saved default ({myTemplate.name}) — edit any field to override for this script only
              </div>
            )
          })()}
          <datalist id="tere-rx-preset-list">
            {/* 23 curated presets auto-fill all fields; other 427 NZF drugs
                just appear as name suggestions — provider fills the rest,
                using the NZF reference panel below for dosing guidance. */}
            {Object.keys(ADULT_DRUG_PRESETS).map(name => <option key={`p-${name}`} value={name}>{name} — auto-fills dose</option>)}
            {(NZF_NAMES || []).filter(e => !ADULT_DRUG_PRESETS[e.name]).map(e => (
              <option key={`n-${e.name}`} value={e.name} />
            ))}
          </datalist>
          {(() => {
            const nzf = findNzfEntry(rx.medication)
            if (!nzf || !nzf.dose) return null
            return (
              <div style={{ marginTop: '.5rem', background:'#F0F9FA', border:'1px solid #C7EAEC', borderRadius:8, padding:'.75rem', fontSize:'.75rem', color:'#134E5B', maxHeight:220, overflowY:'auto', lineHeight:1.5, fontFamily:'Plus Jakarta Sans, sans-serif' }}>
                <div style={{ fontWeight:700, marginBottom:4, textTransform:'uppercase', letterSpacing:'.05em', color:'#0B6E76', fontSize:'.7rem' }}>NZF dosing reference · {nzf.name}</div>
                {nzf.indications && <div style={{ marginBottom:6, fontStyle:'italic', color:'#0B6E76' }}>Indications: {nzf.indications}</div>}
                <pre style={{ margin:0, whiteSpace:'pre-wrap', fontFamily:'inherit', fontSize:'.7rem' }}>{nzf.dose}</pre>
                <div style={{ marginTop:6, fontSize:'.65rem', color:'#6B7280' }}>NZF release 171 · verify current dosing at nzf.org.nz before prescribing</div>
              </div>
            )
          })()}
          {checkingInteractions && <div style={{fontSize:'.75rem',color:'var(--muted)',marginTop:3}}>Checking interactions…</div>}
          {interactions && interactions.interactions?.length > 0 && (
            <div style={{marginTop:'.5rem',borderRadius:8,border:`1.5px solid ${interactions.maxSeverity==='major'?'#DC2626':interactions.maxSeverity==='moderate'?'#D97706':'#E2E8F0'}`,padding:'.75rem',background:interactions.maxSeverity==='major'?'#FEF2F2':interactions.maxSeverity==='moderate'?'#FFFBEB':'#F8FAFC'}}>
              <div style={{fontWeight:700,fontSize:'.8125rem',color:interactions.maxSeverity==='major'?'#DC2626':interactions.maxSeverity==='moderate'?'#D97706':'#374151',marginBottom:'.375rem'}}>
                {interactions.maxSeverity==='major'?'⛔ Major interaction detected':interactions.maxSeverity==='moderate'?'⚠ Moderate interaction':'ℹ Minor interaction'}
              </div>
              {interactions.interactions.map((ix,i)=>(
                <div key={i} style={{fontSize:'.75rem',color:'#374151',marginBottom:3}}><strong>{ix.drug1} + {ix.drug2}:</strong> {ix.description}</div>
              ))}
              {interactions.maxSeverity==='major' && !interactionOverride && (
                <div style={{marginTop:'.5rem'}}>
                  <div style={{fontSize:'.75rem',color:'#DC2626',marginBottom:4,fontWeight:600}}>Major interaction — document reason to proceed</div>
                  <input value={overrideReason} onChange={e=>setOverrideReason(e.target.value)} placeholder="Clinical reason for prescribing despite interaction…"
                    style={{width:'100%',boxSizing:'border-box',padding:'6px 8px',border:'1.5px solid #FECACA',borderRadius:6,fontSize:'.8125rem',fontFamily:'Plus Jakarta Sans, sans-serif'}} />
                  <button onClick={()=>{if(overrideReason.trim()){setInteractionOverride(true);apiFetch('/api/audit-write',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({event_type:'drug_interaction_override',target_table:'consultations',target_id:consult?.id,metadata:{drug:rx.medication,reason:overrideReason}})})}}}
                    disabled={!overrideReason.trim()}
                    style={{marginTop:'.375rem',background:'#DC2626',color:'white',border:'none',borderRadius:6,padding:'5px 12px',cursor:'pointer',fontSize:'.75rem',fontWeight:700,fontFamily:'Plus Jakarta Sans, sans-serif'}}>
                    Override — proceed with prescription
                  </button>
                </div>
              )}
              {interactions.maxSeverity==='major' && interactionOverride && (
                <div style={{fontSize:'.75rem',color:'#059669',marginTop:4,fontWeight:600}}>✓ Override documented</div>
              )}
            </div>
          )}
          {interactions && interactions.interactions?.length === 0 && (
            <div style={{fontSize:'.75rem',color:'#059669',marginTop:3}}>✓ No known interactions with current medications</div>
          )}
        </div>
        <div style={{display:'flex',alignItems:'center',gap:8,marginBottom:'.75rem'}}>
          <label style={{display:'flex',alignItems:'center',gap:6,cursor:'pointer',fontSize:'.8125rem',color:'#374151',fontFamily:'Plus Jakarta Sans, sans-serif'}}>
            <input type="checkbox" checked={isPaediatric} onChange={e=>{ setIsPaediatric(e.target.checked); setPaedWeight('') }} style={{width:16,height:16,cursor:'pointer'}} />
            Paediatric dosing (weight-based)
          </label>
        </div>
        {isPaediatric && (
          <div style={{background:'#EFF6FF',border:'1px solid #BFDBFE',borderRadius:8,padding:'.75rem',marginBottom:'.75rem'}}>
            <div style={{fontSize:'.75rem',fontWeight:700,color:'#1D4ED8',marginBottom:6,textTransform:'uppercase',letterSpacing:'.05em'}}>Weight-based dose calculator</div>
            <div style={{display:'flex',gap:8,alignItems:'center'}}>
              <input type="number" min={1} max={100} value={paedWeight} onChange={e => {
                const w = parseFloat(e.target.value); setPaedWeight(e.target.value)
                if (w > 0 && rx.medication) {
                  const calc = calcPaedDose(rx.medication, w, rx.strength)
                  if (calc) setRx(r => ({ ...r, dose: calc.dose, qty: calc.qty, notes: calc.directions }))
                }
              }} placeholder="Weight (kg)" style={{width:130,padding:'7px 10px',border:'1.5px solid #93C5FD',borderRadius:8,fontFamily:'Plus Jakarta Sans, sans-serif',fontSize:'.9rem',outline:'none'}} />
              <span style={{fontSize:'.8rem',color:'#6B7280'}}>kg</span>
              {paedWeight && calcPaedDose(rx.medication, parseFloat(paedWeight), rx.strength) && (
                <span style={{fontSize:'.8rem',color:'#1D4ED8',fontWeight:700}}>→ {calcPaedDose(rx.medication, parseFloat(paedWeight), rx.strength).dose}</span>
              )}
              {paedWeight && !calcPaedDose(rx.medication, parseFloat(paedWeight), rx.strength) && (
                <span style={{fontSize:'.8rem',color:'#D97706'}}>No auto-calc — enter dose manually</span>
              )}
            </div>
          </div>
        )}
        {/* NZ-available strength+form picker — populated from the NZF
            "Preparations" block per monograph. Provider picks what a
            community pharmacy actually stocks; select autofills both
            strength and form. "— Enter manually —" leaves fields free.
            Only rendered when the drug has ≥1 preparation on file. */}
        {(() => {
          const nzf = findNzfEntry(rx.medication)
          const preps = nzf?.preparations || []
          if (preps.length === 0) return null
          const currentValue = `${rx.strength}||${rx.form}`
          const matchesPrep = preps.some(p => `${p.strength}||${p.form}` === currentValue)
          const selVal = matchesPrep ? currentValue : (rx.strength || rx.form ? '__manual__' : '')
          return (
            <div className="form-group">
              <label>
                Available in NZ pharmacies <span style={{color:'#6B7280',fontWeight:400,fontSize:'.7rem'}}>· {preps.length} formulation{preps.length!==1?'s':''} from NZF</span>
              </label>
              <select
                value={selVal}
                onChange={e => {
                  const v = e.target.value
                  if (v === '__manual__' || v === '') return  // leave fields as they are
                  const [strength, form] = v.split('||')
                  // Paediatric recalc — if the provider previously entered a
                  // weight, mL was computed against the old (default or
                  // hardcoded) concentration. Picking a new preparation with
                  // a different mg/mL ratio (e.g. paracetamol 120/5 vs
                  // 250/5) MUST recompute mL, otherwise the printed dose is
                  // wrong by the ratio. Half-dose safety bug.
                  const w = parseFloat(paedWeight)
                  if (isPaediatric && w > 0 && rx.medication) {
                    const calc = calcPaedDose(rx.medication, w, strength)
                    if (calc) {
                      setRx(r => ({ ...r, strength, form, dose: calc.dose, qty: calc.qty, notes: calc.directions }))
                      return
                    }
                  }
                  setRx(r => ({ ...r, strength, form }))
                }}
                style={{width:'100%',padding:'.5rem .75rem',border:'1.5px solid var(--border)',borderRadius:8,fontFamily:'Plus Jakarta Sans, sans-serif',fontSize:'.875rem',cursor:'pointer'}}>
                <option value=''>— Pick a formulation —</option>
                {preps.map((p, i) => (
                  <option key={i} value={`${p.strength}||${p.form}`}>
                    {p.strength} · {p.form}
                  </option>
                ))}
                <option value='__manual__'>— Enter manually (fields below) —</option>
              </select>
            </div>
          )
        })()}
        {/* Structured prescription fields — pharmacist needs strength +
            frequency at minimum; free-text "directions" only was fragile
            (Patrick 2026-09-08 fix). Autofilled by the picker above when
            provider selects a NZ-available formulation. */}
        <div className="form-row">
          <div className="form-group">
            <label>Strength / concentration <span style={{color:'#DC2626'}}>*</span></label>
            <input value={rx.strength} onChange={e=>setRx(r=>({...r,strength:e.target.value}))} required placeholder="e.g. 400mg   or   100mg/5mL (for liquid)" />
          </div>
          <div className="form-group">
            <label>Form</label>
            <input value={rx.form} onChange={e=>setRx(r=>({...r,form:e.target.value}))} list="tere-rx-form-list" placeholder="e.g. tablets, capsules, oral liquid" />
            <datalist id="tere-rx-form-list">
              {FORM_OPTIONS.filter(o=>o.v).map(o => <option key={o.v} value={o.v} />)}
            </datalist>
          </div>
        </div>
        <div className="form-row">
          <div className="form-group">
            <label>Dose per administration <span style={{color:'#DC2626'}}>*</span></label>
            <input value={rx.dose} onChange={e=>setRx(r=>({...r,dose:e.target.value}))} required placeholder="e.g. 1 tablet   or   5mL   or   2 puffs" />
          </div>
          <div className="form-group">
            <label>Frequency <span style={{color:'#DC2626'}}>*</span></label>
            <select value={rx.frequency} onChange={e=>setRx(r=>({...r,frequency:e.target.value}))} required>
              <option value="">— select frequency —</option>
              {FREQUENCY_OPTIONS.map(o => <option key={o.v} value={o.v}>{o.l}</option>)}
            </select>
          </div>
        </div>
        <div className="form-group">
          <label>Duration <span style={{color:'#9CA3AF',fontWeight:400,fontSize:'.75rem'}}>(optional)</span></label>
          <input value={rx.duration} onChange={e=>setRx(r=>({...r,duration:e.target.value}))} placeholder="e.g. 5 days   or   until finished   or   ongoing" />
        </div>
        <div className="form-group">
          <label>Additional instructions <span style={{color:'#9CA3AF',fontWeight:400,fontSize:'.75rem'}}>(optional)</span></label>
          <input value={rx.notes} onChange={e=>setRx(r=>({...r,notes:e.target.value}))} placeholder="e.g. with food, avoid alcohol, shake well" />
        </div>
        {(rx.medication && rx.strength && rx.dose && rx.frequency) && (
          <div style={{background:'#F0FDF4',border:'1px solid #86EFAC',borderRadius:8,padding:'.5rem .75rem',marginBottom:'.75rem',fontSize:'.75rem',color:'#166534'}}>
            <strong>Preview:</strong> {composeRx(rx).drug} — {composeRx(rx).directions}
          </div>
        )}
        <div className="form-row">
          <div className="form-group"><label>Quantity <span style={{color:'#DC2626'}}>*</span></label><input value={rx.qty} onChange={e=>setRx(r=>({...r,qty:e.target.value}))} required placeholder="e.g. 30 tablets   or   100mL" /></div>
          <div className="form-group"><label>Repeats</label><input type="number" min={0} max={12} value={rx.repeats} onChange={e=>setRx(r=>({...r,repeats:parseInt(e.target.value)||0}))} /></div>
        </div>
        {(() => {
          // Quantity sanity check against implied dose × frequency × duration.
          // Amber at >=1.3× (inconsistent), red at >=2× (likely typo, caught
          // at submit by requireConfirm below). Only renders when both the
          // entered qty and the implied value are numerically resolvable.
          if (implied == null) return null
          const enteredNum = parseInt(String(rx.qty).match(/\d+/)?.[0] || '', 10)
          if (!enteredNum) return null
          const ratio = enteredNum / implied
          if (ratio < 1.3) return null
          const red = ratio >= 2
          return (
            <div style={{
              background: red ? '#FEF2F2' : '#FEF9EC',
              border: `1px solid ${red ? '#FCA5A5' : '#FDE68A'}`,
              borderRadius: 8,
              padding: '.625rem .875rem',
              marginBottom: '.875rem',
              fontSize: '.8125rem',
              color: red ? '#991B1B' : '#92400E',
              lineHeight: 1.5,
            }}>
              ⚠️ <strong>Quantity {red ? 'well above' : 'above'} implied amount.</strong>{' '}
              You entered <strong>{enteredNum}</strong>; dose × frequency × duration implies <strong>{implied}</strong> ({ratio.toFixed(1)}× more).{' '}
              {red
                ? 'Double-check before sending — this is a common typo zone (e.g. 10 vs 100).'
                : 'Confirm this is intentional, or adjust the duration / quantity to match.'}
            </div>
          )
        })()}
        {!consult?.pharmacy ? (
          <div style={{background:'#FEF9EC',border:'1px solid #FDE68A',borderRadius:8,padding:'.625rem .875rem',marginBottom:'.875rem',fontSize:'.8125rem',color:'#92400E',lineHeight:1.5}}>
            ⚠️ <strong>No pharmacy on file.</strong> Patient didn't specify a preferred pharmacy during triage. Consider messaging them to ask before sending.
          </div>
        ) : !pharmacy.hpiId ? (
          <div style={{background:'#EFF6FF',border:'1px solid #BFDBFE',borderRadius:8,padding:'.5rem .875rem',marginBottom:'.75rem',fontSize:'.8125rem',color:'#1D4ED8',lineHeight:1.5}}>
            📍 Patient's preferred pharmacy: <strong>{consult.pharmacy}</strong> — search below to confirm and get their email for delivery.
          </div>
        ) : null}
        <div className="form-group">
          <label style={{display:'flex',justifyContent:'space-between',alignItems:'baseline'}}>
            <span>Pharmacy</span>
            {pharmacy.name && !showPharmacyPicker && (
              <button type="button" onClick={() => setShowPharmacyPicker(true)}
                style={{background:'none',border:'none',color:'var(--teal)',fontSize:'.75rem',fontWeight:600,cursor:'pointer',padding:0}}>
                Change pharmacy →
              </button>
            )}
          </label>
          {pharmacy.name && !showPharmacyPicker ? (
            <div style={{border:'1.5px solid var(--border)',borderRadius:8,padding:'.5rem .75rem',background:'#F8FAFC'}}>
              <div style={{fontSize:'.875rem',fontWeight:600,color:'#111827'}}>{pharmacy.name}</div>
              {pharmacy.address && <div style={{fontSize:'.75rem',color:'var(--muted)',marginTop:2}}>{pharmacy.address}</div>}
              {pharmacy.medsafeId && <div style={{fontSize:'.6875rem',color:'var(--muted)',marginTop:2}}>Medsafe ID: {pharmacy.medsafeId}</div>}
            </div>
          ) : (
            <>
              {/* Medsafe register picker — same list as the triage patient picker. */}
              <div style={{position:'relative'}}>
                <input
                  value={pharmacyQuery}
                  onChange={e => { setPharmacyQuery(e.target.value); setShowPharmacyPicker(true) }}
                  onFocus={() => setShowPharmacyPicker(true)}
                  placeholder="Search Medsafe register — pharmacy name, town, region…"
                  style={{width:'100%',padding:'.5rem .75rem',border:'1.5px solid var(--border)',borderRadius:8,fontFamily:'Plus Jakarta Sans, sans-serif',fontSize:'.875rem',outline:'none',boxSizing:'border-box'}}
                />
                {filteredPharmacies.length > 0 && (
                  <div style={{position:'absolute',top:'100%',left:0,right:0,background:'white',border:'1.5px solid var(--border)',borderRadius:8,marginTop:2,zIndex:20,overflow:'hidden',boxShadow:'0 4px 12px rgba(0,0,0,.1)',maxHeight:280,overflowY:'auto'}}>
                    {filteredPharmacies.map((p, idx) => (
                      <button type="button" key={p.id || idx} onClick={() => pickPharmacy(p)}
                        style={{display:'block',width:'100%',textAlign:'left',padding:'9px 12px',background:'none',border:'none',fontFamily:'Plus Jakarta Sans, sans-serif',cursor:'pointer',borderBottom:idx<filteredPharmacies.length-1?'1px solid #F3F4F6':'none'}}
                        onMouseEnter={e=>e.currentTarget.style.background='#F0F9FA'} onMouseLeave={e=>e.currentTarget.style.background='none'}>
                        <div style={{fontSize:'.875rem',fontWeight:600,color:'#111827'}}>{p.premises_name}</div>
                        {(p.town || p.region) && (
                          <div style={{fontSize:'.75rem',color:'#6B7280',marginTop:1}}>{[p.town, p.region].filter(Boolean).join(' · ')}</div>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {pharmacy.address && <div style={{fontSize:'.75rem',color:'var(--muted)',marginTop:'3px'}}>{pharmacy.address}</div>}
            </>
          )}
        </div>
        {pharmacy.name && (
          <div className="form-group">
            <div style={{fontSize:'.7rem',color:'var(--muted)',marginBottom:3,fontWeight:600}}>Dispensary email</div>
            <input value={pharmacy.email} onChange={e=>setPharmacy(p=>({...p,email:e.target.value}))}
              placeholder="dispensary@pharmacy.co.nz" type="email"
              style={{width:'100%',padding:'.4rem .6rem',border:'1.5px solid var(--border)',borderRadius:6,fontFamily:'Plus Jakarta Sans, sans-serif',fontSize:'.8125rem',outline:'none',boxSizing:'border-box'}} />
            {!pharmacy.email && (
              <div style={{fontSize:'.7rem',color:'#B45309',marginTop:6}}>
                No dispensary email on file — the prescription can still be generated as a PDF, but nothing will be delivered until an email is added.
              </div>
            )}
          </div>
        )}
        {canPrescribe && <div className="alert alert-info" style={{fontSize:'.8125rem',marginBottom:'1rem'}}>PDF generated &amp; emailed to pharmacy and patient. Non-controlled medications only.</div>}
        {result && (
          <div className={`alert ${result.ok ? 'alert-success' : 'alert-danger'}`} style={{marginBottom:'1rem'}}>
            {result.added ? result.message : (result.ok ? (result.message || (result.pending ? '⏳ Sent to supervising doctor for approval' : '✓ Prescription sent successfully')) : `Error: ${result.error}`)}
            {result.warnings?.length > 0 && <div style={{fontSize:'.75rem',marginTop:4}}>⚠ {result.warnings.join('; ')}</div>}
          </div>
        )}
        {/* Pending prescriptions list — DoseSpot-style batch review. Each row
            is a fully-composed draft; provider can remove individual rows
            before firing "Send all". Persists to sessionStorage keyed by
            consult id so an accidental refresh doesn't lose queued drafts.
            Also shows a "current-form" preview row when the send button
            counts it in, so the header count reconciles with the list. */}
        {(drafts.length > 0 || (rx.medication || '').trim()) && (
          <div style={{border:'1.5px solid #C7EAEC',background:'#F7FCFC',borderRadius:8,padding:'.75rem',marginBottom:'1rem'}}>
            <div style={{fontSize:'.8125rem',fontWeight:700,color:'#0B6E76',marginBottom:'.5rem'}}>
              📋 Pending prescriptions ({drafts.length + ((rx.medication || '').trim() ? 1 : 0)}) — review before sending
            </div>
            <div style={{display:'flex',flexDirection:'column',gap:'.375rem'}}>
              {drafts.map(d => (
                <div key={d._draftId} style={{display:'flex',alignItems:'flex-start',gap:'.5rem',background:'white',padding:'.5rem .625rem',borderRadius:6,border:'1px solid #E2E8F0'}}>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontWeight:700,fontSize:'.875rem',color:'var(--navy)'}}>{d.drug}</div>
                    <div style={{fontSize:'.75rem',color:'var(--muted)',lineHeight:1.4}}>
                      {d.directions}
                      {d.quantity ? ` · Qty ${d.quantity}` : ''}
                      {d.repeats > 0 ? ` · ${d.repeats} repeat${d.repeats > 1 ? 's' : ''}` : ''}
                    </div>
                    <div style={{fontSize:'.6875rem',color:'#6B7280',marginTop:2}}>→ {d.pharmacy.name || '(no pharmacy)'}</div>
                  </div>
                  <button type="button" onClick={() => removeDraft(d._draftId)} disabled={sending}
                    style={{background:'none',border:'none',color:'#DC2626',fontSize:'.75rem',fontWeight:600,cursor:sending?'not-allowed':'pointer',padding:'.25rem .5rem'}}>
                    Remove
                  </button>
                </div>
              ))}
              {(rx.medication || '').trim() && (
                <div style={{display:'flex',alignItems:'flex-start',gap:'.5rem',background:'#FFFBEB',padding:'.5rem .625rem',borderRadius:6,border:'1px dashed #F59E0B'}}>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontWeight:700,fontSize:'.875rem',color:'var(--navy)'}}>
                      {rx.medication.trim()}
                      <span style={{fontSize:'.6875rem',fontWeight:600,color:'#92400E',marginLeft:'.5rem',textTransform:'uppercase',letterSpacing:'.03em'}}>in editor</span>
                    </div>
                    <div style={{fontSize:'.75rem',color:'var(--muted)',lineHeight:1.4}}>
                      {(rx.directions || '').trim() || '(no directions yet)'}
                      {rx.quantity ? ` · Qty ${rx.quantity}` : ''}
                      {Number(rx.repeats) > 0 ? ` · ${rx.repeats} repeat${Number(rx.repeats) > 1 ? 's' : ''}` : ''}
                    </div>
                    <div style={{fontSize:'.6875rem',color:'#92400E',marginTop:2,fontStyle:'italic'}}>
                      Will be sent with the batch. Click "+ Add to list" first to add another after this one.
                    </div>
                  </div>
                </div>
              )}
            </div>
            {sendProgress && (
              <div style={{fontSize:'.75rem',color:'#0B6E76',marginTop:'.5rem',fontWeight:600}}>
                Sending {sendProgress.current} of {sendProgress.total}…
              </div>
            )}
          </div>
        )}
        <div className="modal-footer" style={{flexWrap:'wrap',gap:'.5rem'}}>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={sending}>Cancel</button>
          <button type="submit" className="btn btn-secondary" disabled={sending || (interactions?.maxSeverity==='major' && !interactionOverride)}>
            + Add to list
          </button>
          <button type="button" className="btn btn-primary" style={{flex:1}}
            onClick={handleSendAll}
            disabled={sending || (drafts.length === 0 && !(rx.medication || '').trim()) || (interactions?.maxSeverity==='major' && !interactionOverride)}>
            {sending
              ? (sendProgress ? `Sending ${sendProgress.current}/${sendProgress.total}…` : 'Sending…')
              : (() => {
                  const n = drafts.length + ((rx.medication || '').trim() ? 1 : 0)
                  const noun = n === 1 ? 'prescription' : 'prescriptions'
                  return canPrescribe ? `Approve and send${n > 0 ? ` ${n} ${noun}` : ''}` : `Submit ${n > 0 ? n : ''} for approval`
                })()}
          </button>
        </div>
      </form>
      {rx.medication && (
        <div style={{borderTop:'1px solid var(--border)',paddingTop:'.75rem',marginTop:'.75rem',display:'flex',gap:'.75rem',flexWrap:'wrap',alignItems:'center'}}>
          {showSaveTemplate ? (
            <div style={{display:'flex',gap:'.5rem',alignItems:'center',width:'100%'}}>
              <input value={templateName} onChange={e=>setTemplateName(e.target.value)} placeholder="Template name e.g. Ibuprofen standard"
                style={{flex:1,padding:'.5rem .75rem',border:'1.5px solid var(--border)',borderRadius:8,fontSize:'.875rem',fontFamily:'Plus Jakarta Sans, sans-serif'}} />
              <button onClick={saveTemplate} disabled={savingTemplate||!templateName.trim()} style={{background:'var(--teal)',color:'white',border:'none',borderRadius:8,padding:'.5rem .875rem',cursor:'pointer',fontSize:'.875rem',fontWeight:600}}>{savingTemplate?'…':'Save'}</button>
              <button onClick={()=>setShowSaveTemplate(false)} style={{background:'none',border:'none',color:'var(--muted)',cursor:'pointer',padding:'.5rem'}}>✕</button>
            </div>
          ) : (
            <>
              {/* ⭐ Save as MY default for this drug — one click; template gets
                  named "My [Drug]" so the auto-match on next typing works. */}
              <button
                onClick={async () => {
                  const drugKey = rx.medication.toLowerCase().split(/\s+/)[0]
                  const autoName = `My ${drugKey}`
                  setTemplateName(autoName)
                  // Save immediately using the auto-name — no dialog needed.
                  setSavingTemplate(true)
                  try {
                    const composed = composeRx(rx)
                    const r = await apiFetch('/api/appointments', { method:'POST', body: JSON.stringify({
                      action:'save_template', provider_id: providerId, name: autoName,
                      drug: composed.drug, dose: rx.dose, directions: composed.directions,
                      strength: rx.strength, form: rx.form, frequency: rx.frequency, duration: rx.duration,
                      quantity: rx.qty, repeats: rx.repeats,
                    }) })
                    const d = await r.json()
                    if (d.ok) setTemplates(ts => [...ts.filter(t => t.name !== autoName), d.template])
                  } catch {} finally { setSavingTemplate(false); setTemplateName('') }
                }}
                disabled={savingTemplate}
                style={{background:'#FEF3C7',border:'1px solid #FDE68A',color:'#92400E',fontSize:'.8125rem',fontWeight:700,cursor:savingTemplate?'wait':'pointer',fontFamily:'Plus Jakarta Sans, sans-serif',padding:'.375rem .625rem',borderRadius:6}}>
                {savingTemplate ? '…' : `⭐ Save as my default for ${rx.medication.split(/\s+/)[0]}`}
              </button>
              <button onClick={()=>setShowSaveTemplate(true)} style={{background:'none',border:'none',color:'var(--muted)',fontSize:'.8125rem',cursor:'pointer',fontFamily:'Plus Jakarta Sans, sans-serif',padding:0}}>★ Save as named template…</button>
            </>
          )}
        </div>
      )}
    </Modal>
  )
}

// ── Imaging referral modal ────────────────────────────────────────────────────

export function XrayModal({ open, onClose, consult, onDone }) {
  const [xr, setXr] = useState({ investigation:'X-ray', bodyPart:'', indication:'', urgency:'Urgent (within 24 hours)', history:'' })
  const [facility, setFacility] = useState({ name:'', hpiId:'', email:'', phone:'', address:'' })
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState(null)
  const accNum = consult?.acc_claim_number || ''
  const canRefer = sessionStorage.getItem('providerCanRefer') !== 'false'
  const requiresSupervision = sessionStorage.getItem('providerRequiresSupervision') === 'true'

  async function handleSubmit(e) {
    e.preventDefault()
    setSending(true)
    setResult(null)
    try {
      const res = await apiFetch('/api/generate-referral-pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: consult?.id,
          providerId: sessionStorage.getItem('providerId'),
          providerName: sessionStorage.getItem('providerDisplayName'),
          providerCpn: sessionStorage.getItem('providerCpn'),
          patientName: `${consult?.patient_first_name || ''} ${consult?.patient_last_name || ''}`.trim(),
          patientNhi: consult?.patient_nhi, patientDob: consult?.patient_dob, patientEmail: consult?.patient_email,
          investigation: xr.investigation, bodyPart: xr.bodyPart, clinicalIndication: xr.indication,
          urgency: xr.urgency, history: xr.history, accClaimNumber: accNum,
          facilityName: facility.name, facilityHpiId: facility.hpiId, facilityEmail: facility.email,
          facilityPhone: facility.phone, facilityAddress: facility.address,
          needsApproval: requiresSupervision, draftedByName: sessionStorage.getItem('providerDisplayName'),
        }),
      })
      const data = await res.json()
      if (data.ok) {
        setResult({ ok: true, pending: data.pending, warnings: data.deliveryErrors })
        onDone({ type: 'radiology', investigation: xr.investigation, bodyPart: xr.bodyPart, urgency: xr.urgency, pending: data.pending, timestamp: new Date().toISOString() })
        setTimeout(() => { setResult(null); onClose() }, data.pending ? 3000 : 2000)
      } else {
        setResult({ ok: false, error: data.error })
      }
    } catch (e) {
      setResult({ ok: false, error: e.message })
    } finally {
      setSending(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="🩻 Order Imaging">
      <form onSubmit={handleSubmit}>
        {!canRefer && (
          <div className="alert" style={{background:'#FEF3C7',borderColor:'#D97706',color:'#92400E',fontSize:'.8125rem',marginBottom:'1rem'}}>
            ⚠️ You are not authorised to refer independently. This referral will be sent to a supervising doctor for approval.
          </div>
        )}
        <div className="form-row">
          <div className="form-group">
            <label>Investigation</label>
            <select value={xr.investigation} onChange={e=>setXr(x=>({...x,investigation:e.target.value}))}>
              <option>X-ray</option><option>CT</option><option>Ultrasound</option><option>MRI</option>
            </select>
          </div>
          <div className="form-group">
            <label>Body part / region</label>
            <input value={xr.bodyPart} onChange={e=>setXr(x=>({...x,bodyPart:e.target.value}))} required placeholder="Right ankle AP & lateral" />
          </div>
        </div>
        <div className="form-group">
          <label>Clinical indication</label>
          <textarea value={xr.indication} onChange={e=>setXr(x=>({...x,indication:e.target.value}))} required rows={2} placeholder="Suspected fracture. Ottawa rules positive." />
        </div>
        <div className="form-group">
          <label>Relevant history <span style={{color:'var(--muted)',fontWeight:400}}>(optional)</span></label>
          <input value={xr.history} onChange={e=>setXr(x=>({...x,history:e.target.value}))} placeholder="e.g. First presentation, no previous imaging" />
        </div>
        <div className="form-row">
          <div className="form-group">
            <label>Urgency</label>
            <select value={xr.urgency} onChange={e=>setXr(x=>({...x,urgency:e.target.value}))}>
              <option>Urgent (within 24 hours)</option>
              <option>Semi-urgent (within 48 hours)</option>
              <option>Routine</option>
            </select>
          </div>
          {accNum && <div className="form-group"><label>ACC claim</label><input value={accNum} readOnly style={{background:'var(--bg)',color:'var(--success)'}} /></div>}
        </div>
        <div className="form-group">
          <label>Radiology facility</label>
          <input type="text" value={facility.name}
            onChange={e => setFacility(f => ({ ...f, name: e.target.value }))}
            placeholder="e.g. Pacific Radiology Nelson"
            style={{ width:'100%', padding:'.5rem .6rem', border:'1.5px solid var(--border)', borderRadius:6, fontFamily:'Plus Jakarta Sans, sans-serif', fontSize:'.875rem', boxSizing:'border-box' }} />
          {facility.address && <div style={{fontSize:'.75rem',color:'var(--muted)',marginTop:'3px'}}>{facility.address}</div>}
        </div>
        {!facility.email && facility.name && (
          <div className="form-group">
            <label>Facility email <span style={{color:'var(--muted)',fontWeight:400}}>(if not found above)</span></label>
            <input value={facility.email} onChange={e=>setFacility(f=>({...f,email:e.target.value}))} placeholder="referrals@radiology.co.nz" type="email" />
          </div>
        )}
        {canRefer && <div className="alert alert-success" style={{fontSize:'.8125rem'}}>✓ CRR eligible as telehealth doctor. ACC-funded for injury presentations.</div>}
        {result && (
          <div className={`alert ${result.ok ? 'alert-success' : 'alert-danger'}`} style={{marginBottom:'1rem'}}>
            {result.ok ? (result.pending ? '⏳ Sent to supervising doctor for approval' : '✓ Referral sent successfully') : `Error: ${result.error}`}
            {result.warnings?.length > 0 && <div style={{fontSize:'.75rem',marginTop:4}}>⚠ {result.warnings.join('; ')}</div>}
          </div>
        )}
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={sending}>Cancel</button>
          <button type="submit" className="btn btn-primary" style={{flex:1}} disabled={sending}>
            {sending ? 'Sending…' : canRefer ? 'Send referral' : 'Submit for approval'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

// ── Labs modal ────────────────────────────────────────────────────────────────
// Orders pathology by emailing a PDF requisition to the patient. Patient
// walks the PDF into any Awanui (or Pathlab, or hospital) collection centre.
// Results come back as HL7 ORU via Medical-Objects + auto-file to the chart
// (see api/_hl7-inbound.js). Order↔result linking is manual for v1 because
// Awanui doesn't echo our order ID (we send PDFs, not ORMs).

const LAB_PANEL_CHIPS = [
  'FBC (full blood count)',
  'U&E (urea & electrolytes)',
  'Creatinine / eGFR',
  'LFTs (liver function)',
  'Lipids',
  'HbA1c',
  'TSH / thyroid',
  'CRP',
  'Iron studies',
  'Ferritin',
  'Vitamin D',
  'B12 / folate',
  'Urine dipstick',
  'Urine MC&S',
  'Urine ACR',
  'Beta-hCG',
  // Stool work-up (added 2026-11-16 after Patrick hit freetext-only block
  // ordering ova/parasites + C. diff stool PCR).
  'Stool MC&S',
  'Stool ova, cysts & parasites',
  'Faecal C. difficile PCR',
  'Giardia / Cryptosporidium PCR',
  'Faecal calprotectin',
  'Faecal occult blood',
  // STI panel
  'STI screen (chlamydia / gonorrhoea NAAT)',
  'HIV antigen/antibody',
  'Syphilis serology',
  'Hepatitis B serology',
  'Hepatitis C serology',
  // Gastro / infection common extras
  'H. pylori stool antigen',
  'Coeliac screen (tTG-IgA + total IgA)',
  'EBV serology',
  'CMV serology',
  'ASO titre',
]

export function LabsModal({ open, onClose, consult, onDone }) {
  const [selected, setSelected] = useState([])
  const [freetext, setFreetext] = useState('')
  const [clinicalInfo, setClinicalInfo] = useState('')
  const [billing, setBilling] = useState('public')
  const [accNum, setAccNum] = useState(consult?.acc_claim_number || '')
  const [urgency, setUrgency] = useState('routine')
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState(null)

  const patientName = `${consult?.patient_first_name || ''} ${consult?.patient_last_name || ''}`.trim()
  const patientEmail = consult?.patient_email

  function toggle(test) {
    setSelected(s => s.includes(test) ? s.filter(x => x !== test) : [...s, test])
  }

  async function handleSubmit(e) {
    e.preventDefault()
    if (selected.length === 0 && !freetext.trim()) {
      setResult({ ok: false, error: 'Select at least one test or enter a custom test.' })
      return
    }
    setSending(true)
    setResult(null)
    try {
      const res = await apiFetch('/api/generate-lab-pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: consult?.id,
          providerId: sessionStorage.getItem('providerId'),
          providerName: sessionStorage.getItem('providerDisplayName'),
          providerCpn: sessionStorage.getItem('providerCpn'),
          providerMcnz: sessionStorage.getItem('providerMcnz'),
          patientId: consult?.patient_id,
          patientName,
          patientNhi: consult?.patient_nhi,
          patientDob: consult?.patient_dob,
          patientEmail,
          patientPhone: consult?.patient_phone,
          patientAddress: consult?.patient_address,
          tests: selected,
          testsFreetext: freetext.trim() || null,
          clinicalInfo: clinicalInfo.trim(),
          billingType: billing,
          accClaimNumber: billing === 'acc' ? accNum : null,
          urgency,
        }),
      })
      const data = await res.json()
      if (data.ok) {
        setResult({ ok: true, warnings: data.deliveryErrors, simulated: data.simulated })
        onDone?.({ type: 'lab', tests: selected, freetext, timestamp: new Date().toISOString() })
        setTimeout(() => { setResult(null); onClose() }, 2000)
      } else {
        setResult({ ok: false, error: data.error })
      }
    } catch (e) {
      setResult({ ok: false, error: e.message })
    } finally {
      setSending(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="🧪 Order Labs">
      <form onSubmit={handleSubmit}>
        <div className="form-group">
          <label>Common panels <span style={{color:'var(--muted)',fontWeight:400}}>(tap to select)</span></label>
          <div style={{ display:'flex', flexWrap:'wrap', gap:6, marginTop:4 }}>
            {LAB_PANEL_CHIPS.map(t => {
              const on = selected.includes(t)
              return (
                <button key={t} type="button" onClick={() => toggle(t)}
                  style={{
                    padding:'6px 10px', borderRadius:99, border:`1.5px solid ${on ? '#0B6E76' : '#E2E8F0'}`,
                    background: on ? '#0B6E76' : 'white', color: on ? 'white' : '#1A2A33',
                    fontSize:'.75rem', fontWeight:600, cursor:'pointer',
                  }}>
                  {on ? '✓ ' : ''}{t}
                </button>
              )
            })}
          </div>
        </div>
        <div className="form-group">
          <label>Other tests <span style={{color:'var(--muted)',fontWeight:400}}>(free text, optional)</span></label>
          <input value={freetext} onChange={e => setFreetext(e.target.value)} placeholder="e.g. Coeliac screen, ANA, Mg" />
        </div>
        <div className="form-group">
          <label>Clinical information / question <span style={{color:'#DC2626'}}>*</span></label>
          <textarea value={clinicalInfo} onChange={e => setClinicalInfo(e.target.value)} required rows={3}
            placeholder="e.g. Fatigue + weight loss. R/O anaemia and hypothyroidism." />
        </div>
        <div className="form-group">
          <label>Billing</label>
          <div style={{ display:'flex', gap:12, flexWrap:'wrap' }}>
            {[
              { v:'public',  l:'Public (HNZ-funded)' },
              { v:'acc',     l:'ACC' },
              { v:'private', l:'Private' },
            ].map(o => (
              <label key={o.v} style={{ display:'flex', alignItems:'center', gap:6, fontSize:'.8125rem', cursor:'pointer' }}>
                <input type="radio" name="lab-billing" value={o.v} checked={billing === o.v} onChange={() => setBilling(o.v)} />
                {o.l}
              </label>
            ))}
          </div>
        </div>
        {billing === 'acc' && (
          <div className="form-group">
            <label>ACC claim number</label>
            <input value={accNum} onChange={e => setAccNum(e.target.value)} placeholder="e.g. ABC1234567" />
          </div>
        )}
        <div className="form-group">
          <label>Urgency</label>
          <select value={urgency} onChange={e => setUrgency(e.target.value)}>
            <option value="routine">Routine</option>
            <option value="urgent">Urgent</option>
          </select>
        </div>
        {!patientEmail && (
          <div className="alert alert-danger" style={{fontSize:'.8125rem'}}>
            ⚠️ No patient email on file. Add one before sending or the patient won't receive the PDF.
          </div>
        )}
        {result && (
          <div className={`alert ${result.ok ? 'alert-success' : 'alert-danger'}`} style={{marginBottom:'1rem'}}>
            {result.ok
              ? (result.simulated ? '✓ Practice mode — no email sent' : `✓ Order sent to ${patientEmail || 'patient'}`)
              : `Error: ${result.error}`}
            {result.warnings?.length > 0 && <div style={{fontSize:'.75rem',marginTop:4}}>⚠ {result.warnings.join('; ')}</div>}
          </div>
        )}
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={sending}>Cancel</button>
          <button type="submit" className="btn btn-primary" style={{flex:1}} disabled={sending || !patientEmail}>
            {sending ? 'Sending…' : 'Send to patient'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

// ── Clinical notes modal ──────────────────────────────────────────────────────
// Generates SOAP notes from triage + message exchange, lets provider edit,
// then returns the final text to be included in the consultation response.

export function NotesModal({ open, onClose, consult, messages, onInsert }) {
  const [notes, setNotes] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [generated, setGenerated] = useState(false)

  useEffect(() => {
    if (!open || generated) return
    generate()
  }, [open])

  async function generate() {
    setLoading(true)
    setError(null)
    try {
      // Build a transcript from the async message exchange
      const transcript = (messages || [])
        .map(m => `${m.sender === 'provider' ? 'Provider' : 'Patient'}: ${m.message || ''}`)
        .filter(l => l.length > 10)
        .join('\n')

      const res = await apiFetch('/api/generate-notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: consult?.id,
          transcript,
          providerName: sessionStorage.getItem('providerDisplayName') || 'Treating clinician',
        }),
      })
      const data = await res.json()
      if (data.error) throw new Error(data.error)

      // Format SOAP sections into editable text
      const n = data.notes || {}
      const lines = []
      if (n.S) lines.push(`SUBJECTIVE\n${n.S}`)
      if (n.O) lines.push(`OBJECTIVE\n${n.O}`)
      if (n.A) lines.push(`ASSESSMENT\n${n.A}`)
      if (n.P) lines.push(`PLAN\n${n.P}`)
      if (n.safetyNetting) lines.push(`SAFETY NETTING\n${n.safetyNetting}`)
      setNotes(lines.join('\n\n'))
      setGenerated(true)
    } catch (e) {
      setError(e.message || 'Could not generate notes')
    } finally {
      setLoading(false)
    }
  }

  function handleInsert() {
    onInsert(notes)
    onClose()
  }

  return (
    <Modal open={open} onClose={onClose} title="📋 Clinical Notes">
      {loading && (
        <div style={{ textAlign: 'center', padding: '2rem 1rem' }}>
          <div style={{ width: 32, height: 32, border: '3px solid var(--teal)', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.8s linear infinite', margin: '0 auto .75rem' }} />
          <div style={{ color: 'var(--muted)', fontSize: '.9375rem' }}>Generating notes from triage &amp; messages…</div>
</div>
      )}
      {error && (
        <div>
          <div className="alert alert-danger" style={{ marginBottom: '1rem' }}>{error}</div>
          <button onClick={generate} className="btn btn-secondary" style={{ width: '100%' }}>Retry</button>
        </div>
      )}
      {!loading && !error && (
        <>
          <div style={{ fontSize: '.75rem', color: 'var(--muted)', marginBottom: '.5rem' }}>
            AI-generated from triage data and message history — review and edit before using.
          </div>
          <textarea
            value={notes}
            onChange={e => setNotes(e.target.value)}
            rows={16}
            style={{ width: '100%', boxSizing: 'border-box', border: '1.5px solid var(--border)', borderRadius: 8, padding: '.75rem', fontFamily: 'monospace', fontSize: '.8125rem', lineHeight: 1.7, resize: 'vertical', outline: 'none' }}
          />
          <div className="modal-footer" style={{ marginTop: '.75rem' }}>
            <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
            <button className="btn btn-primary" style={{ flex: 1 }} onClick={handleInsert} disabled={!notes.trim()}>
              Insert into response
            </button>
          </div>
        </>
      )}
    </Modal>
  )
}

// ── In-person referral modal ──────────────────────────────────────────────────
// Closes consultation with no charge, refers patient to GP or ED,
// emails patient explaining the recommendation.

export function InPersonModal({ open, onClose, consult, onDone }) {
  const [referralType, setReferralType] = useState('gp')
  const [notes, setNotes] = useState('')
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState(null)

  useEffect(() => {
    if (!open) { setReferralType('gp'); setNotes(''); setResult(null) }
  }, [open])

  async function handleSubmit() {
    setSending(true)
    setResult(null)
    try {
      const res = await apiFetch('/api/async-consult', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'in_person',
          consultationId: consult?.id,
          referralType,
          notes: notes.trim() || undefined,
          providerId: sessionStorage.getItem('providerId'),
          providerName: sessionStorage.getItem('providerDisplayName'),
        }),
      })
      const data = await res.json()
      if (data.ok) {
        setResult({ ok: true })
        onDone({ type: 'in_person', referralType })
        setTimeout(() => { setResult(null); onClose() }, 2000)
      } else {
        setResult({ ok: false, error: data.error })
      }
    } catch (e) {
      setResult({ ok: false, error: e.message })
    } finally {
      setSending(false)
    }
  }

  const FF = 'Plus Jakarta Sans, sans-serif'
  return (
    <Modal open={open} onClose={onClose} title="🏥 Seen in person">
      <div style={{ marginBottom: '1.25rem' }}>
        <label style={{ fontSize: '.75rem', fontWeight: 700, color: 'var(--muted)', display: 'block', marginBottom: '.5rem', textTransform: 'uppercase', letterSpacing: '.05em' }}>Refer to</label>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.5rem' }}>
          <button onClick={() => setReferralType('gp')}
            style={{ padding: '14px 10px', borderRadius: 10, border: `2px solid ${referralType === 'gp' ? '#0B6E76' : '#E2E8F0'}`, background: referralType === 'gp' ? '#EFF9F9' : 'white', color: referralType === 'gp' ? '#0B6E76' : '#6B7280', fontWeight: 700, fontSize: '.875rem', cursor: 'pointer', fontFamily: FF }}>
            🏥 GP
          </button>
          <button onClick={() => setReferralType('er')}
            style={{ padding: '14px 10px', borderRadius: 10, border: `2px solid ${referralType === 'er' ? '#DC2626' : '#E2E8F0'}`, background: referralType === 'er' ? '#FEF2F2' : 'white', color: referralType === 'er' ? '#DC2626' : '#6B7280', fontWeight: 700, fontSize: '.875rem', cursor: 'pointer', fontFamily: FF }}>
            🚨 Emergency Dept
          </button>
        </div>
      </div>
      <div className="form-group">
        <label>Notes for patient <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span></label>
        <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={3}
          placeholder="e.g. Please see your GP within 24 hours for further evaluation…"
          style={{ width: '100%', boxSizing: 'border-box', border: '1.5px solid var(--border)', borderRadius: 8, padding: '.75rem', fontFamily: FF, fontSize: '.875rem', resize: 'vertical', outline: 'none' }} />
      </div>
      <div style={{ background: '#F0FDF4', border: '1px solid #BBF7D0', borderRadius: 8, padding: '.875rem', fontSize: '.8125rem', color: '#065F46', marginBottom: '1rem' }}>
        ✅ No charge will be applied — the patient's payment authorisation will be released automatically.
      </div>
      {result && (
        <div className={`alert ${result.ok ? 'alert-success' : 'alert-danger'}`} style={{ marginBottom: '1rem' }}>
          {result.ok ? '✓ Patient notified — no charge applied' : `Error: ${result.error}`}
        </div>
      )}
      <div className="modal-footer">
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={sending}>Cancel</button>
        <button className="btn btn-primary" style={{ flex: 1, ...(referralType === 'er' ? { background: '#DC2626' } : {}) }} onClick={handleSubmit} disabled={sending}>
          {sending ? 'Sending…' : `Refer to ${referralType === 'er' ? 'Emergency Dept' : 'GP'}`}
        </button>
      </div>
    </Modal>
  )
}

// ── Upgrade to live consultation modal ────────────────────────────────────────
// Changes a message consultation to video/phone, notifies patient to rejoin.

export function UpgradeModal({ open, onClose, consult, onDone }) {
  const [consultationType, setConsultationType] = useState('video')
  const [message, setMessage] = useState('')
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState(null)

  useEffect(() => {
    if (!open) { setConsultationType('video'); setMessage(''); setResult(null) }
  }, [open])

  async function handleSubmit() {
    setSending(true)
    setResult(null)
    try {
      const res = await apiFetch('/api/async-consult', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'upgrade_to_live',
          consultationId: consult?.id,
          consultationType,
          message: message.trim() || undefined,
          providerId: sessionStorage.getItem('providerId'),
          providerName: sessionStorage.getItem('providerDisplayName'),
        }),
      })
      const data = await res.json()
      if (data.ok) {
        setResult({ ok: true })
        onDone({ type: 'upgrade', consultationType })
        setTimeout(() => { setResult(null); onClose() }, 2000)
      } else {
        setResult({ ok: false, error: data.error })
      }
    } catch (e) {
      setResult({ ok: false, error: e.message })
    } finally {
      setSending(false)
    }
  }

  const FF = 'Plus Jakarta Sans, sans-serif'
  return (
    <Modal open={open} onClose={onClose} title="📹 Patient needs to be seen">
      <div style={{ marginBottom: '1.25rem' }}>
        <label style={{ fontSize: '.75rem', fontWeight: 700, color: 'var(--muted)', display: 'block', marginBottom: '.5rem', textTransform: 'uppercase', letterSpacing: '.05em' }}>Consultation type</label>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.5rem' }}>
          <button onClick={() => setConsultationType('video')}
            style={{ padding: '14px 10px', borderRadius: 10, border: `2px solid ${consultationType === 'video' ? '#0B6E76' : '#E2E8F0'}`, background: consultationType === 'video' ? '#EFF9F9' : 'white', color: consultationType === 'video' ? '#0B6E76' : '#6B7280', fontWeight: 700, fontSize: '.875rem', cursor: 'pointer', fontFamily: FF }}>
            📹 Video call
          </button>
          <button onClick={() => setConsultationType('phone')}
            style={{ padding: '14px 10px', borderRadius: 10, border: `2px solid ${consultationType === 'phone' ? '#7C3AED' : '#E2E8F0'}`, background: consultationType === 'phone' ? '#F5F3FF' : 'white', color: consultationType === 'phone' ? '#7C3AED' : '#6B7280', fontWeight: 700, fontSize: '.875rem', cursor: 'pointer', fontFamily: FF }}>
            📞 Phone call
          </button>
        </div>
      </div>
      <div className="form-group">
        <label>Message to patient <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span></label>
        <textarea value={message} onChange={e => setMessage(e.target.value)} rows={3}
          placeholder="e.g. I'd like to discuss your symptoms in more detail over a video call…"
          style={{ width: '100%', boxSizing: 'border-box', border: '1.5px solid var(--border)', borderRadius: 8, padding: '.75rem', fontFamily: FF, fontSize: '.875rem', resize: 'vertical', outline: 'none' }} />
      </div>
      <div style={{ background: '#EFF6FF', border: '1px solid #BFDBFE', borderRadius: 8, padding: '.875rem', fontSize: '.8125rem', color: '#1D4ED8', marginBottom: '1rem' }}>
        📧 The patient will receive an email and SMS asking them to return for a live {consultationType === 'phone' ? 'phone' : 'video'} call. The consultation will re-appear in your queue.
      </div>
      {result && (
        <div className={`alert ${result.ok ? 'alert-success' : 'alert-danger'}`} style={{ marginBottom: '1rem' }}>
          {result.ok ? '✓ Patient notified — consultation moved to live queue' : `Error: ${result.error}`}
        </div>
      )}
      <div className="modal-footer">
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={sending}>Cancel</button>
        <button className="btn btn-primary" style={{ flex: 1 }} onClick={handleSubmit} disabled={sending}>
          {sending ? 'Sending…' : `Request ${consultationType === 'phone' ? 'phone' : 'video'} call`}
        </button>
      </div>
    </Modal>
  )
}
