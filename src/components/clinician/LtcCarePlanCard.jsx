// LtcCarePlanCard — provider-side view of a patient's long-term-condition
// care plans. Phase 4 of the GP-PMS build (migration 2026-11-28).
//
// Mounts inside ClinicianPatient.jsx between the structured medical history
// and the Reports / HL7 sections. Backed by /api/ltc-care-plans with
// provider auth.
//
// Design notes:
//   - No diagnostic AI anywhere on this surface. Every plan field is
//     manually entered by the provider. Do not add auto-populate from
//     consult notes without a separate review.
//   - "Record review" PATCHes { last_review_date, last_reviewed_by },
//     server auto-computes next_review_date from last + cadence.
//   - Close plan is a soft delete — the historical row is retained with
//     status='closed'. Capitation + longitudinal reporting depends on it.
//   - Partial unique index on (patient_id, condition_code) WHERE
//     status='active' means a POST for an already-active condition will
//     409 with existing_id — we route the user into the edit modal for
//     that existing row instead of surfacing a confusing error.

import React, { useEffect, useMemo, useState, useCallback } from 'react'
import { apiFetch } from '../../lib/api'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const FF   = 'Plus Jakarta Sans, sans-serif'

// Condition picker — the 14 top NZ LTCs enumerated in the schema header
// (supabase/2026-11-28_recalls_and_ltc_care_plans.sql). Each entry maps
// to a label + emoji that drives the header and dropdown.
const CONDITIONS = [
  { code: 'diabetes_t2',     label: 'Type 2 Diabetes',           emoji: '💉' },
  { code: 'diabetes_t1',     label: 'Type 1 Diabetes',           emoji: '💉' },
  { code: 'hypertension',    label: 'Hypertension',              emoji: '🩺' },
  { code: 'cvd',             label: 'Cardiovascular Disease',    emoji: '❤️'  },
  { code: 'copd',            label: 'COPD',                      emoji: '🫁' },
  { code: 'asthma',          label: 'Asthma',                    emoji: '🫁' },
  { code: 'ckd',             label: 'Chronic Kidney Disease',    emoji: '🧪' },
  { code: 'warfarin',        label: 'Warfarin / Anticoagulation', emoji: '🩸' },
  { code: 'mental_health',   label: 'Mental Health',             emoji: '🧠' },
  { code: 'gout',            label: 'Gout',                      emoji: '🦶' },
  { code: 'heart_failure',   label: 'Heart Failure',             emoji: '❤️'  },
  { code: 'atrial_fib',      label: 'Atrial Fibrillation',       emoji: '❤️'  },
  { code: 'chronic_pain',    label: 'Chronic Pain',              emoji: '💢' },
  { code: 'other',           label: 'Other long-term condition', emoji: '📋' },
]
const CONDITION_MAP = Object.fromEntries(CONDITIONS.map(c => [c.code, c]))

const CLOSE_REASONS = [
  { v: 'resolved',        label: 'Resolved' },
  { v: 'transferred_out', label: 'Transferred to another practice' },
  { v: 'deceased',        label: 'Deceased' },
  { v: 'other',           label: 'Other (specify)' },
]

const card    = { background:'white', borderRadius:12, border:'1px solid #E2E8F0', padding:'1rem 1.125rem', marginBottom:'.75rem' }
const btn     = { background:TEAL, color:'white', border:'none', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700, fontFamily:FF }
const btnGhost = { background:'#F0F9FA', color:TEAL, border:'none', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontWeight:600, fontFamily:FF }
const btnCancel = { background:'white', color:'#374151', border:'1px solid #D1D5DB', padding:'8px 16px', borderRadius:6, cursor:'pointer', fontSize:'.875rem', fontWeight:600, fontFamily:FF }
const btnDangerGhost = { background:'#FEF2F2', color:'#991B1B', border:'none', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontWeight:600, fontFamily:FF }
const inp     = { border:'1.5px solid #E2E8F0', borderRadius:6, padding:'7px 10px', fontSize:'.875rem', fontFamily:FF, outline:'none', width:'100%', boxSizing:'border-box' }
const label   = { fontSize:'.75rem', color:'#6B7280', display:'block', marginBottom:2, fontWeight:600 }
const errBox  = { color:'#DC2626', fontSize:'.8125rem', padding:'.5rem .75rem', background:'#FEF2F2', borderRadius:6 }
const pillBase = { fontSize:'.6875rem', fontWeight:700, padding:'2px 10px', borderRadius:99, whiteSpace:'nowrap', display:'inline-flex', alignItems:'center', gap:4 }

function fmtDate(v) {
  if (!v) return '—'
  try { return new Date(v).toLocaleDateString('en-NZ', { day:'2-digit', month:'short', year:'numeric' }) }
  catch { return String(v) }
}

// Status pill driven by next_review_date vs today. "Up to date" if the next
// review is > 14 days away; "Due soon" within 14d; "Overdue" if past;
// "Closed" if the plan has been closed.
function reviewStatus(plan) {
  if (plan.status === 'closed') return { label: 'Closed', emoji: '⚫', bg:'#F3F4F6', fg:'#374151' }
  if (plan.status === 'paused') return { label: 'Paused', emoji: '⏸', bg:'#E5E7EB', fg:'#374151' }
  const next = plan.next_review_date
  if (!next) return { label: 'No review date', emoji: '•', bg:'#F3F4F6', fg:'#6B7280' }
  const today = new Date(); today.setHours(0,0,0,0)
  const n = new Date(next); n.setHours(0,0,0,0)
  const days = Math.round((n.getTime() - today.getTime()) / 86400000)
  if (days < 0) return { label: `Overdue by ${Math.abs(days)}d`, emoji: '🔴', bg:'#FEE2E2', fg:'#991B1B' }
  if (days <= 14) return { label: `Due in ${days}d`, emoji: '🟡', bg:'#FEF3C7', fg:'#92400E' }
  return { label: 'Up to date', emoji: '🟢', bg:'#D1FAE5', fg:'#065F46' }
}

function Modal({ children, onClose, width=640, disabled=false }) {
  return (
    <div onClick={() => !disabled && onClose?.()} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,.45)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:200, padding:'2rem' }}>
      <div onClick={e => e.stopPropagation()} style={{ background:'white', borderRadius:12, padding:'1.5rem', width:`min(${width}px, 100%)`, maxHeight:'90vh', overflow:'auto', boxShadow:'0 20px 60px rgba(0,0,0,.3)', fontFamily:FF }}>{children}</div>
    </div>
  )
}
function ModalHeader({ title, onClose, disabled }) {
  return (
    <div style={{ display:'flex', justifyContent:'space-between', alignItems:'baseline', marginBottom:'1rem' }}>
      <div style={{ fontSize:'1.0625rem', fontWeight:700, color:NAVY }}>{title}</div>
      <button onClick={() => !disabled && onClose()} style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:'#9CA3AF' }}>×</button>
    </div>
  )
}

// ── Plan edit modal ─────────────────────────────────────────────────────────
// Used for both "Record review" (prefilled, stamps last_review_date) and
// "Edit plan" (prefilled, does not touch review dates).
// Exported for the Phase 4 RecallDashboard — keep signature stable.
export function EditPlanModal({ plan, mode, onCancel, onSave, saving, error }) {
  const initial = plan?.plan_json || {}
  const [goalsText, setGoalsText]       = useState((initial.goals || []).join('\n'))
  const [hba1c, setHba1c]               = useState(initial.targets?.hba1c_mmol ?? '')
  const [sbp, setSbp]                   = useState(initial.targets?.sbp ?? '')
  const [dbp, setDbp]                   = useState(initial.targets?.dbp ?? '')
  const [ldl, setLdl]                   = useState(initial.targets?.ldl ?? '')
  const [medications, setMedications]   = useState(
    (initial.medications_core || []).length > 0
      ? initial.medications_core.map(m => ({ drug: m.drug || '', dose: m.dose || '' }))
      : [{ drug:'', dose:'' }]
  )
  const [lifestyle, setLifestyle]       = useState(initial.lifestyle_notes || '')
  const [redFlagsText, setRedFlagsText] = useState((initial.red_flags || []).join('\n'))

  function updateMed(i, k, v) {
    setMedications(ms => ms.map((m, idx) => idx === i ? { ...m, [k]: v } : m))
  }
  function addMedRow()    { setMedications(ms => [...ms, { drug:'', dose:'' }]) }
  function removeMedRow(i){ setMedications(ms => ms.filter((_, idx) => idx !== i)) }

  function submit() {
    const nextTargets = {}
    if (hba1c !== '' && !Number.isNaN(Number(hba1c))) nextTargets.hba1c_mmol = Number(hba1c)
    if (sbp   !== '' && !Number.isNaN(Number(sbp)))   nextTargets.sbp         = Number(sbp)
    if (dbp   !== '' && !Number.isNaN(Number(dbp)))   nextTargets.dbp         = Number(dbp)
    if (ldl   !== '' && !Number.isNaN(Number(ldl)))   nextTargets.ldl         = Number(ldl)

    const plan_json = {
      goals: goalsText.split('\n').map(s => s.trim()).filter(Boolean),
      targets: nextTargets,
      medications_core: medications
        .map(m => ({ drug: (m.drug || '').trim(), dose: (m.dose || '').trim() }))
        .filter(m => m.drug.length > 0),
      lifestyle_notes: lifestyle.trim() || undefined,
      red_flags: redFlagsText.split('\n').map(s => s.trim()).filter(Boolean),
    }
    // Strip undefined/empty so the merge doesn't overwrite with nulls
    for (const k of Object.keys(plan_json)) {
      const v = plan_json[k]
      if (v === undefined) delete plan_json[k]
      else if (Array.isArray(v) && v.length === 0) delete plan_json[k]
      else if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) delete plan_json[k]
    }
    onSave({ plan_json })
  }

  const title = mode === 'review' ? `Record review · ${plan.condition_label || plan.condition_code}` : `Edit plan · ${plan.condition_label || plan.condition_code}`

  return (
    <Modal onClose={onCancel} disabled={saving}>
      <ModalHeader title={title} onClose={onCancel} disabled={saving} />
      <div style={{ display:'grid', gap:'.75rem' }}>
        <div>
          <label style={label}>Goals (one per line)</label>
          <textarea rows={3} style={{ ...inp, fontFamily:'inherit', minHeight:70 }} value={goalsText}
            onChange={e => setGoalsText(e.target.value)}
            placeholder={'HbA1c < 53 mmol/mol\nBP < 130/80\nStop smoking'} />
        </div>

        <div>
          <label style={label}>Targets</label>
          <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr 1fr', gap:'.5rem' }}>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', marginBottom:2 }}>HbA1c (mmol/mol)</div>
              <input type="number" step="1" style={inp} value={hba1c} onChange={e => setHba1c(e.target.value)} placeholder="e.g. 53" />
            </div>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', marginBottom:2 }}>SBP (mmHg)</div>
              <input type="number" step="1" style={inp} value={sbp} onChange={e => setSbp(e.target.value)} placeholder="e.g. 130" />
            </div>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', marginBottom:2 }}>DBP (mmHg)</div>
              <input type="number" step="1" style={inp} value={dbp} onChange={e => setDbp(e.target.value)} placeholder="e.g. 80" />
            </div>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', marginBottom:2 }}>LDL (mmol/L)</div>
              <input type="number" step="0.1" style={inp} value={ldl} onChange={e => setLdl(e.target.value)} placeholder="e.g. 2.0" />
            </div>
          </div>
        </div>

        <div>
          <label style={label}>Core medications</label>
          <div style={{ display:'flex', flexDirection:'column', gap:'.375rem' }}>
            {medications.map((m, i) => (
              <div key={i} style={{ display:'grid', gridTemplateColumns:'1fr 1fr auto', gap:'.375rem', alignItems:'center' }}>
                <input style={inp} placeholder="Drug (e.g. metformin)" value={m.drug} onChange={e => updateMed(i, 'drug', e.target.value)} />
                <input style={inp} placeholder="Dose (e.g. 1g BD)" value={m.dose} onChange={e => updateMed(i, 'dose', e.target.value)} />
                <button type="button" onClick={() => removeMedRow(i)} disabled={medications.length === 1}
                  style={{ ...btnDangerGhost, padding:'6px 10px', opacity: medications.length === 1 ? 0.4 : 1 }}>Remove</button>
              </div>
            ))}
            <button type="button" onClick={addMedRow} style={{ ...btnGhost, alignSelf:'flex-start', marginTop:2 }}>+ Add medication</button>
          </div>
        </div>

        <div>
          <label style={label}>Lifestyle notes</label>
          <textarea rows={2} style={{ ...inp, fontFamily:'inherit', minHeight:50 }} value={lifestyle}
            onChange={e => setLifestyle(e.target.value)}
            placeholder="e.g. Smoker — nicotine replacement offered." />
        </div>

        <div>
          <label style={label}>Red flags (one per line)</label>
          <textarea rows={2} style={{ ...inp, fontFamily:'inherit', minHeight:50 }} value={redFlagsText}
            onChange={e => setRedFlagsText(e.target.value)}
            placeholder={'unexplained weight loss > 5%\nchest pain at rest'} />
        </div>

        {error && <div style={errBox}>{error}</div>}

        <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'.25rem' }}>
          <button onClick={onCancel} disabled={saving} style={btnCancel}>Cancel</button>
          <button onClick={submit} disabled={saving} style={{ ...btn, padding:'8px 16px', fontSize:'.875rem', opacity:saving ? 0.6 : 1 }}>
            {saving ? 'Saving…' : (mode === 'review' ? 'Save review' : 'Save changes')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

// ── New-plan modal ──────────────────────────────────────────────────────────
function StartPlanModal({ onCancel, onSave, saving, error, onNavigateToExisting }) {
  const [conditionCode, setConditionCode]   = useState('diabetes_t2')
  const [diagnosisDate, setDiagnosisDate]   = useState('')
  const [cadence, setCadence]               = useState(3)
  const [goalsText, setGoalsText]           = useState('')
  const [hba1c, setHba1c]                   = useState('')
  const [sbp, setSbp]                       = useState('')
  const [dbp, setDbp]                       = useState('')
  const [ldl, setLdl]                       = useState('')
  const [medications, setMedications]       = useState([{ drug:'', dose:'' }])
  const [lifestyle, setLifestyle]           = useState('')
  const [redFlagsText, setRedFlagsText]     = useState('')

  function updateMed(i, k, v) {
    setMedications(ms => ms.map((m, idx) => idx === i ? { ...m, [k]: v } : m))
  }
  function addMedRow()    { setMedications(ms => [...ms, { drug:'', dose:'' }]) }
  function removeMedRow(i){ setMedications(ms => ms.filter((_, idx) => idx !== i)) }

  function submit() {
    const cond = CONDITION_MAP[conditionCode]
    const plan_json = {
      goals: goalsText.split('\n').map(s => s.trim()).filter(Boolean),
      targets: Object.fromEntries(
        [['hba1c_mmol', hba1c], ['sbp', sbp], ['dbp', dbp], ['ldl', ldl]]
          .filter(([_, v]) => v !== '' && !Number.isNaN(Number(v)))
          .map(([k, v]) => [k, Number(v)])
      ),
      medications_core: medications
        .map(m => ({ drug: (m.drug || '').trim(), dose: (m.dose || '').trim() }))
        .filter(m => m.drug.length > 0),
      lifestyle_notes: lifestyle.trim() || undefined,
      red_flags: redFlagsText.split('\n').map(s => s.trim()).filter(Boolean),
    }
    // Strip empty
    for (const k of Object.keys(plan_json)) {
      const v = plan_json[k]
      if (v === undefined) delete plan_json[k]
      else if (Array.isArray(v) && v.length === 0) delete plan_json[k]
      else if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) delete plan_json[k]
    }
    onSave({
      condition_code: conditionCode,
      condition_label: cond?.label || conditionCode,
      diagnosis_date: diagnosisDate || null,
      review_cadence_months: Number(cadence) || 3,
      plan_json,
    })
  }

  return (
    <Modal onClose={onCancel} disabled={saving}>
      <ModalHeader title="Start care plan" onClose={onCancel} disabled={saving} />
      <div style={{ display:'grid', gap:'.75rem' }}>
        <div style={{ display:'grid', gridTemplateColumns:'2fr 1fr 1fr', gap:'.5rem' }}>
          <div>
            <label style={label}>Condition</label>
            <select style={inp} value={conditionCode} onChange={e => setConditionCode(e.target.value)}>
              {CONDITIONS.map(c => <option key={c.code} value={c.code}>{c.emoji} {c.label}</option>)}
            </select>
          </div>
          <div>
            <label style={label}>Diagnosis date</label>
            <input type="date" style={inp} value={diagnosisDate} onChange={e => setDiagnosisDate(e.target.value)} />
          </div>
          <div>
            <label style={label}>Review cadence (months)</label>
            <input type="number" min={1} max={60} step={1} style={inp} value={cadence} onChange={e => setCadence(e.target.value)} />
          </div>
        </div>

        <div>
          <label style={label}>Goals (one per line)</label>
          <textarea rows={3} style={{ ...inp, fontFamily:'inherit', minHeight:70 }} value={goalsText}
            onChange={e => setGoalsText(e.target.value)}
            placeholder={'HbA1c < 53 mmol/mol\nBP < 130/80'} />
        </div>

        <div>
          <label style={label}>Targets</label>
          <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr 1fr', gap:'.5rem' }}>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', marginBottom:2 }}>HbA1c (mmol/mol)</div>
              <input type="number" step="1" style={inp} value={hba1c} onChange={e => setHba1c(e.target.value)} placeholder="e.g. 53" />
            </div>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', marginBottom:2 }}>SBP (mmHg)</div>
              <input type="number" step="1" style={inp} value={sbp} onChange={e => setSbp(e.target.value)} placeholder="e.g. 130" />
            </div>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', marginBottom:2 }}>DBP (mmHg)</div>
              <input type="number" step="1" style={inp} value={dbp} onChange={e => setDbp(e.target.value)} placeholder="e.g. 80" />
            </div>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', marginBottom:2 }}>LDL (mmol/L)</div>
              <input type="number" step="0.1" style={inp} value={ldl} onChange={e => setLdl(e.target.value)} placeholder="e.g. 2.0" />
            </div>
          </div>
        </div>

        <div>
          <label style={label}>Core medications</label>
          <div style={{ display:'flex', flexDirection:'column', gap:'.375rem' }}>
            {medications.map((m, i) => (
              <div key={i} style={{ display:'grid', gridTemplateColumns:'1fr 1fr auto', gap:'.375rem', alignItems:'center' }}>
                <input style={inp} placeholder="Drug" value={m.drug} onChange={e => updateMed(i, 'drug', e.target.value)} />
                <input style={inp} placeholder="Dose" value={m.dose} onChange={e => updateMed(i, 'dose', e.target.value)} />
                <button type="button" onClick={() => removeMedRow(i)} disabled={medications.length === 1}
                  style={{ ...btnDangerGhost, padding:'6px 10px', opacity: medications.length === 1 ? 0.4 : 1 }}>Remove</button>
              </div>
            ))}
            <button type="button" onClick={addMedRow} style={{ ...btnGhost, alignSelf:'flex-start' }}>+ Add medication</button>
          </div>
        </div>

        <div>
          <label style={label}>Lifestyle notes</label>
          <textarea rows={2} style={{ ...inp, fontFamily:'inherit', minHeight:50 }} value={lifestyle}
            onChange={e => setLifestyle(e.target.value)} />
        </div>

        <div>
          <label style={label}>Red flags (one per line)</label>
          <textarea rows={2} style={{ ...inp, fontFamily:'inherit', minHeight:50 }} value={redFlagsText}
            onChange={e => setRedFlagsText(e.target.value)} />
        </div>

        {error && (
          <div style={errBox}>
            {error.message}
            {error.existing_id && onNavigateToExisting && (
              <div style={{ marginTop:'.375rem' }}>
                <button onClick={() => onNavigateToExisting(error.existing_id)} style={{ ...btnGhost, padding:'4px 10px' }}>Open existing plan →</button>
              </div>
            )}
          </div>
        )}

        <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'.25rem' }}>
          <button onClick={onCancel} disabled={saving} style={btnCancel}>Cancel</button>
          <button onClick={submit} disabled={saving} style={{ ...btn, padding:'8px 16px', fontSize:'.875rem', opacity:saving ? 0.6 : 1 }}>
            {saving ? 'Saving…' : 'Create plan'}
          </button>
        </div>
      </div>
    </Modal>
  )
}

// ── Close-plan modal ────────────────────────────────────────────────────────
function ClosePlanModal({ plan, onCancel, onConfirm, saving, error }) {
  const [reason, setReason] = useState('resolved')
  const [otherText, setOtherText] = useState('')
  const finalReason = reason === 'other' ? (otherText.trim() || '') : reason
  return (
    <Modal onClose={onCancel} width={500} disabled={saving}>
      <ModalHeader title={`Close care plan · ${plan.condition_label || plan.condition_code}`} onClose={onCancel} disabled={saving} />
      <div style={{ fontSize:'.875rem', color:'#374151', marginBottom:'.75rem' }}>
        The historical plan will be retained on this patient's chart with status <code>closed</code>. A new active plan for the same condition can then be started.
      </div>
      <label style={label}>Reason</label>
      <select style={inp} value={reason} onChange={e => setReason(e.target.value)}>
        {CLOSE_REASONS.map(r => <option key={r.v} value={r.v}>{r.label}</option>)}
      </select>
      {reason === 'other' && (
        <div style={{ marginTop:'.5rem' }}>
          <label style={label}>Describe</label>
          <input autoFocus style={inp} value={otherText} onChange={e => setOtherText(e.target.value)} placeholder="Short reason" />
        </div>
      )}
      {error && <div style={{ ...errBox, marginTop:'.5rem' }}>{error}</div>}
      <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'1rem' }}>
        <button onClick={onCancel} disabled={saving} style={btnCancel}>Cancel</button>
        <button onClick={() => onConfirm(finalReason)} disabled={saving || !finalReason}
          style={{ ...btn, background:'#991B1B', padding:'8px 16px', fontSize:'.875rem', opacity:(saving || !finalReason) ? 0.6 : 1 }}>
          {saving ? 'Closing…' : 'Confirm close'}
        </button>
      </div>
    </Modal>
  )
}

// ── Single plan row ─────────────────────────────────────────────────────────
function PlanRow({ plan, expanded, onToggle, onRecordReview, onEdit, onClose }) {
  const cond   = CONDITION_MAP[plan.condition_code] || { label: plan.condition_label || plan.condition_code, emoji: '📋' }
  const label0 = plan.condition_label || cond.label
  const status = reviewStatus(plan)
  const j = plan.plan_json || {}
  const targets = j.targets || {}
  const meds = j.medications_core || []

  return (
    <div style={{ ...card, padding:'.875rem 1rem' }}>
      <button onClick={onToggle} style={{ background:'none', border:'none', padding:0, textAlign:'left', width:'100%', cursor:'pointer', fontFamily:FF }}>
        <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:'.75rem', flexWrap:'wrap' }}>
          <div style={{ display:'flex', alignItems:'center', gap:'.5rem', minWidth:0 }}>
            <span style={{ fontSize:'1.125rem' }} aria-hidden="true">{cond.emoji}</span>
            <span style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>{label0}</span>
            <span style={{ ...pillBase, background:status.bg, color:status.fg }}>
              <span aria-hidden="true">{status.emoji}</span>{status.label}
            </span>
          </div>
          <div style={{ fontSize:'.75rem', color:'#6B7280', display:'flex', gap:'1rem', flexWrap:'wrap' }}>
            <span>Last review: <b style={{ color:'#374151' }}>{fmtDate(plan.last_review_date)}</b></span>
            <span>Next review: <b style={{ color:'#374151' }}>{fmtDate(plan.next_review_date)}</b></span>
            <span style={{ color:TEAL }}>{expanded ? '▴' : '▾'}</span>
          </div>
        </div>
      </button>

      {expanded && (
        <div style={{ marginTop:'.75rem', paddingTop:'.75rem', borderTop:'1px solid #F1F5F9', fontSize:'.875rem', color:'#374151' }}>
          {j.goals?.length > 0 && (
            <div style={{ marginBottom:'.75rem' }}>
              <div style={{ fontSize:'.75rem', fontWeight:700, color:'#6B7280', marginBottom:4, textTransform:'uppercase', letterSpacing:'.04em' }}>Goals</div>
              <ul style={{ margin:0, paddingLeft:'1.125rem' }}>
                {j.goals.map((g, i) => <li key={i}>{g}</li>)}
              </ul>
            </div>
          )}

          {Object.keys(targets).length > 0 && (
            <div style={{ marginBottom:'.75rem' }}>
              <div style={{ fontSize:'.75rem', fontWeight:700, color:'#6B7280', marginBottom:4, textTransform:'uppercase', letterSpacing:'.04em' }}>Targets</div>
              <div style={{ display:'flex', gap:'.375rem', flexWrap:'wrap' }}>
                {targets.hba1c_mmol != null && <span style={{ ...pillBase, background:'#EEF2FF', color:'#3730A3' }}>HbA1c target &lt; {targets.hba1c_mmol} mmol/mol</span>}
                {targets.sbp != null && <span style={{ ...pillBase, background:'#EEF2FF', color:'#3730A3' }}>SBP target &lt; {targets.sbp} mmHg</span>}
                {targets.dbp != null && <span style={{ ...pillBase, background:'#EEF2FF', color:'#3730A3' }}>DBP target &lt; {targets.dbp} mmHg</span>}
                {targets.ldl != null && <span style={{ ...pillBase, background:'#EEF2FF', color:'#3730A3' }}>LDL target &lt; {targets.ldl} mmol/L</span>}
              </div>
            </div>
          )}

          {meds.length > 0 && (
            <div style={{ marginBottom:'.75rem' }}>
              <div style={{ fontSize:'.75rem', fontWeight:700, color:'#6B7280', marginBottom:4, textTransform:'uppercase', letterSpacing:'.04em' }}>Core medications</div>
              <div style={{ display:'flex', gap:'.375rem', flexWrap:'wrap' }}>
                {meds.map((m, i) => (
                  <span key={i} style={{ ...pillBase, background:'#F0F9FA', color:TEAL }}>
                    {m.drug}{m.dose ? ` · ${m.dose}` : ''}
                  </span>
                ))}
              </div>
            </div>
          )}

          {j.lifestyle_notes && (
            <div style={{ marginBottom:'.75rem' }}>
              <div style={{ fontSize:'.75rem', fontWeight:700, color:'#6B7280', marginBottom:4, textTransform:'uppercase', letterSpacing:'.04em' }}>Lifestyle notes</div>
              <div>{j.lifestyle_notes}</div>
            </div>
          )}

          {j.red_flags?.length > 0 && (
            <div style={{ marginBottom:'.75rem', background:'#FEF3C7', border:'1px solid #FCD34D', color:'#78350F', padding:'.5rem .75rem', borderRadius:6 }}>
              <div style={{ fontSize:'.75rem', fontWeight:700, marginBottom:4, textTransform:'uppercase', letterSpacing:'.04em' }}>Red flags</div>
              <ul style={{ margin:0, paddingLeft:'1.125rem' }}>
                {j.red_flags.map((f, i) => <li key={i}>{f}</li>)}
              </ul>
            </div>
          )}

          {plan.status !== 'closed' && (
            <div style={{ display:'flex', gap:'.5rem', flexWrap:'wrap', marginTop:'.5rem' }}>
              <button onClick={onRecordReview} style={btn}>Record review</button>
              <button onClick={onEdit}         style={btnGhost}>Edit plan</button>
              <button onClick={onClose}        style={btnDangerGhost}>Close plan</button>
            </div>
          )}
          {plan.status === 'closed' && plan.closed_reason && (
            <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:'.5rem' }}>Closed · {plan.closed_reason}</div>
          )}
        </div>
      )}
    </div>
  )
}

// ── Main card ───────────────────────────────────────────────────────────────
export default function LtcCarePlanCard({ patientId, currentProviderId }) {
  const [plans, setPlans]         = useState([])
  const [loading, setLoading]     = useState(true)
  const [loadErr, setLoadErr]     = useState('')
  const [expandedId, setExpandedId] = useState(null)

  const [showNew, setShowNew]     = useState(false)
  const [editing, setEditing]     = useState(null)   // plan row OR null
  const [reviewing, setReviewing] = useState(null)   // plan row OR null — same modal, different save path
  const [closing, setClosing]     = useState(null)   // plan row OR null

  const [saving, setSaving]       = useState(false)
  const [saveErr, setSaveErr]     = useState(null)   // string OR { message, existing_id }

  const load = useCallback(async () => {
    if (!patientId) { setPlans([]); setLoading(false); return }
    setLoading(true); setLoadErr('')
    try {
      const r = await apiFetch(`/api/ltc-care-plans?patient_id=${encodeURIComponent(patientId)}`)
      if (!r.ok) {
        const body = await r.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${r.status}`)
      }
      const data = await r.json()
      setPlans(Array.isArray(data.care_plans) ? data.care_plans : [])
    } catch (e) { setLoadErr(e.message); setPlans([]) }
    setLoading(false)
  }, [patientId])

  useEffect(() => { load() }, [load])

  // ── Save paths ────────────────────────────────────────────────────────────
  async function saveNew(payload) {
    setSaving(true); setSaveErr(null)
    try {
      const r = await apiFetch('/api/ltc-care-plans', {
        method: 'POST',
        body: JSON.stringify({ patient_id: patientId, ...payload }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) {
        // 409 includes existing_id so the UI can route into edit
        if (r.status === 409 && data.existing_id) {
          setSaveErr({ message: data.error || 'Active plan already exists.', existing_id: data.existing_id })
          return
        }
        throw new Error(data.error || `HTTP ${r.status}`)
      }
      setShowNew(false)
      await load()
    } catch (e) { setSaveErr({ message: e.message }) }
    setSaving(false)
  }

  async function saveEdit(payload) {
    if (!editing?.id) return
    setSaving(true); setSaveErr(null)
    try {
      const r = await apiFetch(`/api/ltc-care-plans?id=${encodeURIComponent(editing.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setEditing(null)
      await load()
    } catch (e) { setSaveErr({ message: e.message }) }
    setSaving(false)
  }

  async function saveReview(payload) {
    if (!reviewing?.id) return
    setSaving(true); setSaveErr(null)
    try {
      const today = new Date().toISOString().slice(0, 10)
      const body = {
        ...payload,
        last_review_date: today,
        last_reviewed_by: currentProviderId || null,
      }
      const r = await apiFetch(`/api/ltc-care-plans?id=${encodeURIComponent(reviewing.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setReviewing(null)
      await load()
    } catch (e) { setSaveErr({ message: e.message }) }
    setSaving(false)
  }

  async function confirmClose(reason) {
    if (!closing?.id) return
    setSaving(true); setSaveErr(null)
    try {
      const r = await apiFetch(`/api/ltc-care-plans?action=close&id=${encodeURIComponent(closing.id)}`, {
        method: 'POST',
        body: JSON.stringify({ closed_reason: reason }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setClosing(null)
      await load()
    } catch (e) { setSaveErr({ message: e.message }) }
    setSaving(false)
  }

  // When the 409 modal "Open existing plan" is clicked
  function navigateToExisting(existingId) {
    const existing = plans.find(p => p.id === existingId)
    setShowNew(false); setSaveErr(null)
    if (existing) {
      setExpandedId(existingId)
      setEditing(existing)
    } else {
      // Not in current page state — refresh then try again
      load().then(() => {
        const refreshed = (plans || []).find(p => p.id === existingId)
        if (refreshed) { setExpandedId(existingId); setEditing(refreshed) }
      })
    }
  }

  // Sort: active before closed; within group by condition_code
  const sorted = useMemo(() => {
    const rank = (s) => (s === 'active' ? 0 : s === 'paused' ? 1 : 2)
    return [...plans].sort((a, b) => {
      const d = rank(a.status) - rank(b.status)
      if (d !== 0) return d
      return String(a.condition_code).localeCompare(String(b.condition_code))
    })
  }, [plans])

  return (
    <div style={{ background:'white', borderRadius:16, border:'1px solid #E2E8F0', padding:'1.25rem', marginBottom:'.875rem' }}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1rem', flexWrap:'wrap', gap:'.5rem' }}>
        <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>
          📋 Long-term conditions{plans.length > 0 ? ` (${plans.filter(p => p.status === 'active').length} active)` : ''}
        </div>
        <div style={{ display:'flex', gap:'.375rem' }}>
          <button onClick={() => { setSaveErr(null); setShowNew(true) }} style={btn} disabled={!patientId}>+ Start care plan</button>
          <button onClick={load} title="Refresh" style={btnGhost}>↻</button>
        </div>
      </div>

      {loadErr && <div style={{ ...errBox, marginBottom:'.5rem' }}>⚠ {loadErr}</div>}

      {loading && <div style={{ fontSize:'.875rem', color:'#9CA3AF' }}>Loading care plans…</div>}

      {!loading && sorted.length === 0 && (
        <div style={{ fontSize:'.875rem', color:'#9CA3AF', fontStyle:'italic', padding:'.5rem 0' }}>
          No long-term conditions on record.
        </div>
      )}

      {!loading && sorted.map(p => (
        <PlanRow
          key={p.id}
          plan={p}
          expanded={expandedId === p.id}
          onToggle={() => setExpandedId(x => x === p.id ? null : p.id)}
          onRecordReview={() => { setSaveErr(null); setReviewing(p) }}
          onEdit={() => { setSaveErr(null); setEditing(p) }}
          onClose={() => { setSaveErr(null); setClosing(p) }}
        />
      ))}

      {showNew && (
        <StartPlanModal
          saving={saving}
          error={saveErr}
          onCancel={() => !saving && setShowNew(false)}
          onSave={saveNew}
          onNavigateToExisting={navigateToExisting}
        />
      )}

      {editing && (
        <EditPlanModal
          plan={editing}
          mode="edit"
          saving={saving}
          error={saveErr?.message}
          onCancel={() => !saving && setEditing(null)}
          onSave={saveEdit}
        />
      )}

      {reviewing && (
        <EditPlanModal
          plan={reviewing}
          mode="review"
          saving={saving}
          error={saveErr?.message}
          onCancel={() => !saving && setReviewing(null)}
          onSave={saveReview}
        />
      )}

      {closing && (
        <ClosePlanModal
          plan={closing}
          saving={saving}
          error={saveErr?.message}
          onCancel={() => !saving && setClosing(null)}
          onConfirm={confirmClose}
        />
      )}
    </div>
  )
}
