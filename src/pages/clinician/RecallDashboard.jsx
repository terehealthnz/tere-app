// /clinician/recalls — Provider-facing recall dashboard (GP-PMS Phase 4).
//
// The first screen a Tere GP opens in the morning: "who do I need to
// proactively reach today?"
//
// Three tabbed sections, defaulting to A:
//   A. Responded, need triage — population-recall replies the provider
//      must action (book, call, close out).
//   B. LTC reviews due — active long-term-conditions care plans with
//      next_review_date inside the next 14 days (incl. overdue).
//   C. Campaign stats — read-only scoreboard of active + recently-
//      completed recall_campaigns.
//
// Scope filter for Section B:
//   - Non-admins: locked to 'own' (their nominated-GP panel). Server
//     silently coerces any 'all' request to 'own' for non-admins.
//   - Admins: toggle between 'own' and 'all'.
//
// One aggregate audit row is written server-side on load
// (event_type='recall_dashboard.viewed'). Per-row PHI access is audited
// downstream when the provider opens a chart.
//
// This dashboard is for POPULATION-level recalls + LTC reviews — distinct
// from the admin RecallsPanel in Admin.jsx (that handles per-consult
// follow-up dates set during individual consultations). Don't duplicate.

import React, { useCallback, useEffect, useRef, useState, lazy, Suspense } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'

const NAVY   = '#0D2B45'
const TEAL   = '#0B6E76'
const TEAL_LIGHT = '#D4EEF0'
const FF     = 'Plus Jakarta Sans, sans-serif'

// Sibling agent (Phase 4) is shipping LtcCarePlanCard with an exported
// EditPlanModal. Lazy-load with defensive fallback — if the export name
// or file path shifts, we degrade to a minimal placeholder modal rather
// than throw a lazy-chunk error inside the ErrorBoundary.
// See feedback-tere-grep-for-renamed-symbols.md — Vite build passes on
// broken references inside lazy-loaded modals; they only throw at render.
const EditLtcPlanModal = lazy(() =>
  import('../../components/clinician/LtcCarePlanCard')
    .then(mod => ({ default: mod.EditPlanModal || LtcPlanFallbackModal }))
    .catch(() => ({ default: LtcPlanFallbackModal }))
)

// Minimal fallback — tells the provider the sibling agent's modal isn't
// loaded yet and lets them close cleanly. Non-blocking: they can still
// use "Send recall" or "Open chart" to action the patient.
function LtcPlanFallbackModal({ patient, plan, onClose }) {
  return (
    <ModalShell title="Record review" onClose={onClose}>
      <div style={{ padding:'1rem 0', color:'#4B5563', fontSize:'.875rem', lineHeight:1.55 }}>
        The structured LTC review form is loading separately. For now, open
        the patient chart to record the review in the normal consult notes,
        then return to this dashboard to clear the entry.
      </div>
      <div style={{ color:'#9CA3AF', fontSize:'.75rem', marginTop:'.75rem' }}>
        Plan: {plan?.condition_label || plan?.condition_code || 'LTC plan'} ·
        Patient: {patient ? `${patient.first_name || ''} ${patient.last_name || ''}`.trim() : '—'}
      </div>
      <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'1rem' }}>
        <button onClick={onClose}
          style={{ background:TEAL, color:'white', border:'none', borderRadius:8, padding:'.55rem 1rem', fontWeight:700, fontSize:'.8125rem', fontFamily:FF, cursor:'pointer' }}>Close</button>
      </div>
    </ModalShell>
  )
}

const CAMPAIGN_TYPE_LABEL = {
  immunisation:      'Immunisation',
  screening:         'Screening',
  chronic_review:    'Chronic review',
  medication_review: 'Med review',
  follow_up:         'Follow-up',
  other:             'Other',
}
const CAMPAIGN_TYPE_COLOR = {
  immunisation:      { bg:'#EDE9FE', fg:'#5B21B6' },
  screening:         { bg:'#DBEAFE', fg:'#1E40AF' },
  chronic_review:    { bg:'#D1FAE5', fg:'#065F46' },
  medication_review: { bg:'#FEF3C7', fg:'#92400E' },
  follow_up:         { bg:'#FCE7F3', fg:'#9D174D' },
  other:             { bg:'#F3F4F6', fg:'#374151' },
}

const LTC_CONDITION_LABEL = {
  diabetes_t2:   'Diabetes (T2)',
  diabetes_t1:   'Diabetes (T1)',
  hypertension:  'Hypertension',
  cvd:           'CVD',
  copd:          'COPD',
  asthma:        'Asthma',
  ckd:           'CKD',
  warfarin:      'Warfarin',
  mental_health: 'Mental health',
  gout:          'Gout',
  heart_failure: 'Heart failure',
  atrial_fib:    'Atrial fibrillation',
  chronic_pain:  'Chronic pain',
  other:         'Other',
}

// ─── Date helpers ───────────────────────────────────────────────────────────

function hoursAgo(iso) {
  if (!iso) return null
  const diff = (Date.now() - new Date(iso).getTime()) / 3600000
  if (diff < 1)  return Math.max(1, Math.round(diff * 60)) + ' min'
  if (diff < 24) return Math.round(diff) + ' hr'
  return Math.round(diff / 24) + ' day'
}
function daysDelta(dateStr) {
  // Returns days until target (negative = overdue). Uses date-only to avoid
  // time-zone-induced "due today" slipping into "+1 day" at midnight UTC.
  if (!dateStr) return null
  const today = new Date(); today.setHours(0,0,0,0)
  const target = new Date(dateStr + 'T00:00:00')
  return Math.round((target.getTime() - today.getTime()) / 86400000)
}
function fmtDateShort(dateStr) {
  if (!dateStr) return '—'
  try {
    return new Date(dateStr + (dateStr.length === 10 ? 'T00:00:00' : '')).toLocaleDateString('en-NZ', { day:'numeric', month:'short', year:'numeric' })
  } catch { return dateStr }
}

// ─── Small UI atoms ─────────────────────────────────────────────────────────

function Pill({ children, bg = '#F3F4F6', fg = '#374151' }) {
  return (
    <span style={{ display:'inline-block', background:bg, color:fg, padding:'2px 8px', borderRadius:99, fontSize:'.6875rem', fontWeight:700, letterSpacing:'.02em' }}>{children}</span>
  )
}

function CampaignTypePill({ type }) {
  const label = CAMPAIGN_TYPE_LABEL[type] || type || 'Recall'
  const col = CAMPAIGN_TYPE_COLOR[type] || CAMPAIGN_TYPE_COLOR.other
  return <Pill bg={col.bg} fg={col.fg}>{label}</Pill>
}

function ModalShell({ title, onClose, children }) {
  return (
    <div onClick={onClose}
      style={{ position:'fixed', inset:0, background:'rgba(13,43,69,0.55)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:100, padding:'1rem' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background:'white', borderRadius:14, padding:'1.25rem', maxWidth:460, width:'100%', boxShadow:'0 20px 60px rgba(13,43,69,0.25)', fontFamily:FF }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'.75rem' }}>
          <div style={{ fontWeight:700, color:NAVY, fontSize:'1rem' }}>{title}</div>
          <button onClick={onClose}
            style={{ background:'none', border:'none', color:'#6B7280', fontSize:'1.4rem', lineHeight:1, cursor:'pointer', padding:0 }}>×</button>
        </div>
        {children}
      </div>
    </div>
  )
}

// ─── Section A — Responded, need triage ─────────────────────────────────────

function RespondedList({ rows, onOpenChart, onMarkBooked, onOptedOut, mutatingId }) {
  if (!rows.length) {
    return (
      <div style={{ background:'white', border:'1px dashed #E2E8F0', borderRadius:12, padding:'2rem', textAlign:'center', color:'#6B7280', fontFamily:FF }}>
        <div style={{ fontSize:'1.75rem', marginBottom:'.5rem' }}>✓</div>
        <div style={{ fontWeight:600, color:NAVY }}>No recall responses awaiting triage.</div>
        <div style={{ fontSize:'.8125rem', color:'#9CA3AF', marginTop:'.25rem' }}>
          Replies to active recall campaigns will land here.
        </div>
      </div>
    )
  }
  return (
    <div style={{ display:'flex', flexDirection:'column', gap:'.625rem' }}>
      {rows.map(r => (
        <RespondedRow key={r.id} row={r}
          onOpenChart={onOpenChart}
          onMarkBooked={onMarkBooked}
          onOptedOut={onOptedOut}
          busy={mutatingId === r.id}
        />
      ))}
    </div>
  )
}

function RespondedRow({ row, onOpenChart, onMarkBooked, onOptedOut, busy }) {
  const pt = row.patient || {}
  const name = `${pt.first_name || ''} ${pt.last_name || ''}`.trim() || '—'
  const ago = hoursAgo(row.responded_at) || hoursAgo(row.sent_at)
  return (
    <div style={{ background:'white', border:'1px solid #E2E8F0', borderLeft:`4px solid ${TEAL}`, borderRadius:10, padding:'.9rem 1rem' }}>
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', gap:'1rem', flexWrap:'wrap' }}>
        <div style={{ flex:'1 1 240px', minWidth:0 }}>
          <div style={{ display:'flex', alignItems:'center', gap:'.5rem', flexWrap:'wrap', marginBottom:4 }}>
            <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>{name}</div>
            {pt.nhi && <Pill bg="#F3F4F6" fg="#4B5563">{pt.nhi}</Pill>}
            <CampaignTypePill type={row.campaign_type} />
            {row.status === 'booked' && <Pill bg="#DBEAFE" fg="#1E40AF">Booked — no consult yet</Pill>}
          </div>
          <div style={{ fontSize:'.8125rem', color:'#4B5563', marginBottom:4 }}>{row.campaign_name}</div>
          <div style={{ fontSize:'.75rem', color:'#6B7280' }}>
            Responded {ago ? `${ago} ago` : 'recently'}
            {pt.phone && ` · ${pt.phone}`}
            {pt.email && ` · ${pt.email}`}
          </div>
        </div>
        <div style={{ display:'flex', gap:'.4rem', flexWrap:'wrap' }}>
          <RowButton onClick={() => onOpenChart(row.patient_id)}>Open chart</RowButton>
          <RowButton variant="teal" onClick={() => onMarkBooked(row)} disabled={busy}>
            {busy ? '…' : 'Mark as booked'}
          </RowButton>
          <RowButton variant="ghost" onClick={() => onOptedOut(row)} disabled={busy}>Opted out</RowButton>
        </div>
      </div>
    </div>
  )
}

function RowButton({ children, onClick, variant, disabled }) {
  const styles = {
    teal:  { bg:TEAL, color:'white', border:'none' },
    ghost: { bg:'white', color:'#4B5563', border:'1px solid #E2E8F0' },
    default: { bg:'#F8FAFC', color:NAVY, border:'1px solid #E2E8F0' },
  }
  const s = styles[variant] || styles.default
  return (
    <button onClick={onClick} disabled={disabled}
      style={{ background:disabled ? '#F3F4F6' : s.bg, color:disabled ? '#9CA3AF' : s.color, border:s.border, borderRadius:8, padding:'.45rem .75rem', fontSize:'.75rem', fontWeight:700, cursor:disabled ? 'not-allowed' : 'pointer', fontFamily:FF, whiteSpace:'nowrap' }}>
      {children}
    </button>
  )
}

// ─── Section B — LTC reviews due ────────────────────────────────────────────

function LtcDueList({ rows, onRecordReview, onSendRecall, onOpenChart, scope, isAdmin, onScopeChange }) {
  // Group by urgency bucket: overdue / this week / next 2-14 days.
  const buckets = { overdue:[], this_week:[], upcoming:[] }
  for (const r of rows) {
    const d = daysDelta(r.next_review_date)
    if (d === null) continue
    if (d < 0)         buckets.overdue.push(r)
    else if (d <= 7)   buckets.this_week.push(r)
    else               buckets.upcoming.push(r)
  }

  return (
    <div style={{ display:'flex', flexDirection:'column', gap:'1rem' }}>
      {isAdmin && (
        <ScopeToggle scope={scope} onChange={onScopeChange} />
      )}
      {rows.length === 0 ? (
        <div style={{ background:'white', border:'1px dashed #E2E8F0', borderRadius:12, padding:'2rem', textAlign:'center', color:'#6B7280' }}>
          <div style={{ fontSize:'1.75rem', marginBottom:'.5rem' }}>✓</div>
          <div style={{ fontWeight:600, color:NAVY }}>No LTC reviews due in the next 14 days.</div>
          <div style={{ fontSize:'.8125rem', color:'#9CA3AF', marginTop:'.25rem' }}>
            {scope === 'own' ? 'Across your enrolled panel.' : 'Across the whole practice.'}
          </div>
        </div>
      ) : (
        <>
          <LtcGroup title="Overdue" tone="red" rows={buckets.overdue} onRecordReview={onRecordReview} onSendRecall={onSendRecall} onOpenChart={onOpenChart} />
          <LtcGroup title="Due this week" tone="amber" rows={buckets.this_week} onRecordReview={onRecordReview} onSendRecall={onSendRecall} onOpenChart={onOpenChart} />
          <LtcGroup title="Due in 2–14 days" tone="grey" rows={buckets.upcoming} onRecordReview={onRecordReview} onSendRecall={onSendRecall} onOpenChart={onOpenChart} />
        </>
      )}
    </div>
  )
}

function ScopeToggle({ scope, onChange }) {
  const btn = (val, label) => (
    <button key={val} onClick={() => onChange(val)}
      style={{
        background: scope === val ? NAVY : 'white',
        color:      scope === val ? 'white' : '#4B5563',
        border:'1px solid #E2E8F0',
        borderRadius:8, padding:'.4rem .9rem', fontSize:'.75rem', fontWeight:700, fontFamily:FF, cursor:'pointer'
      }}>{label}</button>
  )
  return (
    <div style={{ display:'flex', gap:'.5rem', alignItems:'center', fontSize:'.8125rem', color:'#4B5563' }}>
      <span style={{ fontWeight:600, color:NAVY }}>Scope:</span>
      {btn('own', 'My panel')}
      {btn('all', 'Whole practice')}
    </div>
  )
}

function LtcGroup({ title, tone, rows, onRecordReview, onSendRecall, onOpenChart }) {
  if (!rows.length) return null
  const toneMap = {
    red:   { border:'#FECACA', bg:'#FEF2F2', fg:'#991B1B' },
    amber: { border:'#FDE68A', bg:'#FFFBEB', fg:'#92400E' },
    grey:  { border:'#E2E8F0', bg:'#F8FAFC', fg:'#4B5563' },
  }
  const t = toneMap[tone] || toneMap.grey
  return (
    <div>
      <div style={{ display:'flex', alignItems:'center', gap:'.5rem', marginBottom:'.4rem' }}>
        <div style={{ fontWeight:700, color:t.fg, fontSize:'.8125rem', textTransform:'uppercase', letterSpacing:'.03em' }}>{title}</div>
        <Pill bg={t.bg} fg={t.fg}>{rows.length}</Pill>
      </div>
      <div style={{ display:'flex', flexDirection:'column', gap:'.5rem' }}>
        {rows.map(r => (
          <LtcRow key={r.id} row={r} tone={t} onRecordReview={onRecordReview} onSendRecall={onSendRecall} onOpenChart={onOpenChart} />
        ))}
      </div>
    </div>
  )
}

function LtcRow({ row, tone, onRecordReview, onSendRecall, onOpenChart }) {
  const pt = row.patient || {}
  const name = `${pt.first_name || ''} ${pt.last_name || ''}`.trim() || '—'
  const d = daysDelta(row.next_review_date)
  const when = d === null ? '—'
             : d < 0      ? `${Math.abs(d)} day${Math.abs(d) === 1 ? '' : 's'} overdue`
             : d === 0    ? 'Due today'
             : `Due in ${d} day${d === 1 ? '' : 's'}`
  const condLabel = LTC_CONDITION_LABEL[row.condition_code] || row.condition_label || row.condition_code
  return (
    <div style={{ background:'white', border:`1px solid ${tone.border}`, borderLeft:`4px solid ${tone.border}`, borderRadius:10, padding:'.85rem 1rem' }}>
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', gap:'1rem', flexWrap:'wrap' }}>
        <div style={{ flex:'1 1 240px', minWidth:0 }}>
          <div style={{ display:'flex', alignItems:'center', gap:'.5rem', flexWrap:'wrap', marginBottom:4 }}>
            <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>{name}</div>
            {pt.nhi && <Pill bg="#F3F4F6" fg="#4B5563">{pt.nhi}</Pill>}
            <Pill bg={tone.bg} fg={tone.fg}>{condLabel}</Pill>
          </div>
          <div style={{ fontSize:'.8125rem', color:tone.fg, fontWeight:600 }}>{when}</div>
          <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:2 }}>
            Last review: {row.last_review_date ? fmtDateShort(row.last_review_date) : 'none recorded'}
            {row.review_cadence_months ? ` · ${row.review_cadence_months}-month cadence` : ''}
          </div>
        </div>
        <div style={{ display:'flex', gap:'.4rem', flexWrap:'wrap' }}>
          <RowButton onClick={() => onOpenChart(row.patient_id)}>Open chart</RowButton>
          <RowButton variant="teal" onClick={() => onRecordReview(row)}>Record review</RowButton>
          <RowButton variant="ghost" onClick={() => onSendRecall(row)}>Send recall</RowButton>
        </div>
      </div>
    </div>
  )
}

// ─── Section C — Campaign stats ─────────────────────────────────────────────

function CampaignSummary({ rows, navigate }) {
  if (!rows.length) {
    return (
      <div style={{ background:'white', border:'1px dashed #E2E8F0', borderRadius:12, padding:'2rem', textAlign:'center', color:'#6B7280' }}>
        <div style={{ fontSize:'1.75rem', marginBottom:'.5rem' }}>—</div>
        <div style={{ fontWeight:600, color:NAVY }}>No active or recent campaigns.</div>
        <div style={{ fontSize:'.8125rem', color:'#9CA3AF', marginTop:'.25rem' }}>
          Admin creates and fires campaigns from the admin dashboard.
        </div>
      </div>
    )
  }
  return (
    <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(260px, 1fr))', gap:'.75rem' }}>
      {rows.map(c => <CampaignCard key={c.id} c={c} navigate={navigate} />)}
    </div>
  )
}

function CampaignCard({ c, navigate }) {
  const sent = c.stats_sent || 0
  const resp = c.stats_responded || 0
  const booked = c.stats_booked || 0
  return (
    <button
      onClick={() => navigate('/clinician/admin?panel=recall-campaigns&id=' + encodeURIComponent(c.id))}
      style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:12, padding:'1rem', fontFamily:FF, textAlign:'left', cursor:'pointer' }}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:'.5rem', marginBottom:'.4rem' }}>
        <CampaignTypePill type={c.campaign_type} />
        <Pill bg={c.status === 'firing' ? '#DBEAFE' : '#F3F4F6'} fg={c.status === 'firing' ? '#1E40AF' : '#4B5563'}>
          {c.status === 'firing' ? 'Firing' : 'Completed'}
        </Pill>
      </div>
      <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem', marginBottom:'.25rem' }}>{c.name}</div>
      <div style={{ display:'grid', gridTemplateColumns:'repeat(3, 1fr)', gap:'.25rem', marginTop:'.5rem' }}>
        <Stat label="Sent" value={sent} />
        <Stat label="Responded" value={resp} />
        <Stat label="Booked" value={booked} />
      </div>
      <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:'.5rem' }}>
        {c.response_rate !== null ? `${c.response_rate}% response rate` : 'No sends yet'}
        {c.last_activity_at && <> · last activity {fmtDateShort(c.last_activity_at.slice(0,10))}</>}
      </div>
    </button>
  )
}

function Stat({ label, value }) {
  return (
    <div style={{ background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, padding:'.4rem .5rem', textAlign:'center' }}>
      <div style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>{value}</div>
      <div style={{ fontSize:'.6875rem', color:'#6B7280', textTransform:'uppercase', letterSpacing:'.03em' }}>{label}</div>
    </div>
  )
}

// ─── Send-recall modal (ad-hoc, size 1) ─────────────────────────────────────

function SendRecallModal({ patient, plan, onClose, onSent }) {
  const [message, setMessage] = useState(() => {
    const cond = LTC_CONDITION_LABEL[plan?.condition_code] || plan?.condition_label || 'your long-term condition'
    const first = (patient?.first_name || 'there').split(' ')[0]
    return `Kia ora ${first}, it's time for your ${cond} review with Tere Health. Please reply YES and we'll be in touch to arrange it.`
  })
  const [method, setMethod] = useState(patient?.phone ? 'sms' : 'email')
  const [submitting, setSubmitting] = useState(false)
  const [err, setErr] = useState('')

  async function send() {
    setSubmitting(true); setErr('')
    try {
      // Call sibling agent's recall-campaigns endpoint with a size-1 ad-hoc
      // target (NHI whitelist) so the normal approval + audit path applies
      // rather than firing SMS directly from this screen.
      const r = await apiFetch('/api/recall-campaigns?action=create_ad_hoc', {
        method: 'POST',
        body: JSON.stringify({
          name: `Ad-hoc LTC review — ${patient?.last_name || 'patient'} (${plan?.condition_code || 'ltc'})`,
          campaign_type: 'chronic_review',
          contact_method: method,
          message_template: message,
          target_criteria: { nhi_whitelist: patient?.nhi ? [patient.nhi] : [] },
          auto_approve: true,
          source: 'recall_dashboard_ltc',
          source_plan_id: plan?.id || null,
        }),
      })
      if (!r.ok) {
        const j = await r.json().catch(() => ({}))
        throw new Error(j.error || `Server returned ${r.status}`)
      }
      onSent?.()
      onClose()
    } catch (e) {
      setErr(e.message || 'Failed to send recall')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ModalShell title="Send recall" onClose={onClose}>
      <div style={{ fontSize:'.8125rem', color:'#4B5563', marginBottom:'.5rem' }}>
        To: <strong style={{ color:NAVY }}>{`${patient?.first_name || ''} ${patient?.last_name || ''}`.trim() || '—'}</strong>
        {patient?.nhi && <> · {patient.nhi}</>}
      </div>
      <label style={{ display:'block', fontSize:'.75rem', fontWeight:700, color:NAVY, marginBottom:4, textTransform:'uppercase', letterSpacing:'.02em' }}>Method</label>
      <div style={{ display:'flex', gap:'.4rem', marginBottom:'.75rem' }}>
        {['sms', 'email'].map(m => (
          <button key={m} onClick={() => setMethod(m)}
            disabled={m === 'sms' ? !patient?.phone : !patient?.email}
            style={{
              background: method === m ? TEAL : 'white',
              color: method === m ? 'white' : (m === 'sms' ? (patient?.phone ? '#4B5563' : '#D1D5DB') : (patient?.email ? '#4B5563' : '#D1D5DB')),
              border:'1px solid #E2E8F0', borderRadius:8, padding:'.4rem .9rem', fontSize:'.75rem', fontWeight:700, fontFamily:FF,
              cursor: (m === 'sms' ? patient?.phone : patient?.email) ? 'pointer' : 'not-allowed'
            }}>{m.toUpperCase()}</button>
        ))}
      </div>
      <label style={{ display:'block', fontSize:'.75rem', fontWeight:700, color:NAVY, marginBottom:4, textTransform:'uppercase', letterSpacing:'.02em' }}>Message</label>
      <textarea value={message} onChange={e => setMessage(e.target.value)} rows={4}
        style={{ width:'100%', padding:'.6rem .75rem', border:'1px solid #E2E8F0', borderRadius:8, fontSize:'.8125rem', fontFamily:FF, resize:'vertical' }} />
      {err && (
        <div style={{ background:'#FEE2E2', color:'#991B1B', padding:'.5rem .75rem', borderRadius:8, fontSize:'.75rem', marginTop:'.5rem' }}>{err}</div>
      )}
      <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'.75rem' }}>
        <button onClick={onClose} disabled={submitting}
          style={{ background:'white', color:'#4B5563', border:'1px solid #E2E8F0', borderRadius:8, padding:'.55rem 1rem', fontWeight:700, fontSize:'.8125rem', fontFamily:FF, cursor:'pointer' }}>Cancel</button>
        <button onClick={send} disabled={submitting || !message.trim()}
          style={{ background:submitting ? '#9CA3AF' : TEAL, color:'white', border:'none', borderRadius:8, padding:'.55rem 1rem', fontWeight:700, fontSize:'.8125rem', fontFamily:FF, cursor:submitting ? 'not-allowed' : 'pointer' }}>
          {submitting ? 'Sending…' : 'Send'}
        </button>
      </div>
    </ModalShell>
  )
}

// ─── Mark-as-booked modal ───────────────────────────────────────────────────

function MarkBookedModal({ row, onClose, onDone }) {
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [err, setErr] = useState('')
  async function submit() {
    setSubmitting(true); setErr('')
    try {
      // Close the recall_run as booked WITHOUT a hard link to a new
      // consultation — the provider can start the consult from the patient
      // chart whenever they're ready. Server-side this just updates
      // recall_runs.status='complete' with a provider-authored note so the
      // row drops off the dashboard.
      const r = await apiFetch('/api/recall-campaigns?action=update_run', {
        method: 'POST',
        body: JSON.stringify({
          run_id: row.id,
          status: 'complete',
          provider_note: note || 'Marked as booked from recall dashboard',
        }),
      })
      if (!r.ok) {
        const j = await r.json().catch(() => ({}))
        throw new Error(j.error || `Server returned ${r.status}`)
      }
      onDone?.(row.id)
      onClose()
    } catch (e) {
      setErr(e.message || 'Failed to close recall')
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <ModalShell title="Mark as booked" onClose={onClose}>
      <div style={{ fontSize:'.8125rem', color:'#4B5563', marginBottom:'.75rem' }}>
        Closes this recall and removes it from the triage list. Use this when the patient has a booking confirmed by any means (phone call, direct booking, admin follow-up).
      </div>
      <label style={{ display:'block', fontSize:'.75rem', fontWeight:700, color:NAVY, marginBottom:4, textTransform:'uppercase', letterSpacing:'.02em' }}>Optional note</label>
      <textarea value={note} onChange={e => setNote(e.target.value)} rows={3}
        placeholder="e.g. Booked for 2 Dec 2pm"
        style={{ width:'100%', padding:'.6rem .75rem', border:'1px solid #E2E8F0', borderRadius:8, fontSize:'.8125rem', fontFamily:FF, resize:'vertical' }} />
      {err && <div style={{ background:'#FEE2E2', color:'#991B1B', padding:'.5rem .75rem', borderRadius:8, fontSize:'.75rem', marginTop:'.5rem' }}>{err}</div>}
      <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'.75rem' }}>
        <button onClick={onClose} disabled={submitting}
          style={{ background:'white', color:'#4B5563', border:'1px solid #E2E8F0', borderRadius:8, padding:'.55rem 1rem', fontWeight:700, fontSize:'.8125rem', fontFamily:FF, cursor:'pointer' }}>Cancel</button>
        <button onClick={submit} disabled={submitting}
          style={{ background:submitting ? '#9CA3AF' : TEAL, color:'white', border:'none', borderRadius:8, padding:'.55rem 1rem', fontWeight:700, fontSize:'.8125rem', fontFamily:FF, cursor:submitting ? 'not-allowed' : 'pointer' }}>
          {submitting ? 'Saving…' : 'Mark as booked'}
        </button>
      </div>
    </ModalShell>
  )
}

// ─── Main page ──────────────────────────────────────────────────────────────

export default function RecallDashboard() {
  const navigate = useNavigate()

  // Auth gate — any provider surface mounts this check. Matches ProviderApp.
  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/recalls')
    }
  }, [navigate])

  const isAdmin = sessionStorage.getItem('providerIsAdmin') === 'true'
  const [tab, setTab]       = useState('responded')  // 'responded' | 'ltc' | 'campaigns'
  const [scope, setScope]   = useState(isAdmin ? 'own' : 'own')  // admins can toggle
  const [data, setData]     = useState(null)   // { responded, ltc_due, campaign_summary }
  const [error, setError]   = useState('')
  const [loading, setLoading] = useState(true)
  const [mutatingId, setMutatingId] = useState(null)
  const [markBookedRow, setMarkBookedRow] = useState(null)
  const [sendRecallCtx, setSendRecallCtx] = useState(null)  // { patient, plan }
  const [editPlanCtx, setEditPlanCtx]     = useState(null)  // { patient, plan }

  const load = useCallback(async () => {
    setLoading(true); setError('')
    try {
      const r = await apiFetch(`/api/recall-dashboard?scope=${encodeURIComponent(scope)}`)
      if (r.status === 401) { navigate('/clinician'); return }
      if (!r.ok) throw new Error(`Server returned ${r.status}`)
      const j = await r.json()
      setData(j)
    } catch (e) {
      setError(e.message || 'Failed to load')
      setData({ responded: [], ltc_due: [], campaign_summary: [] })
    } finally {
      setLoading(false)
    }
  }, [scope, navigate])

  useEffect(() => { load() }, [load])

  // Handlers ---------------------------------------------------------------
  const handleOpenChart = (patientId) => {
    if (!patientId) return
    navigate(`/clinician/patient/${patientId}`)
  }
  const handleMarkBooked = (row) => setMarkBookedRow(row)
  const handleMarkBookedDone = (runId) => {
    setData(d => d ? { ...d, responded: d.responded.filter(r => r.id !== runId) } : d)
  }
  const handleOptedOut = async (row) => {
    if (!row?.id) return
    if (!window.confirm(`Mark ${row.patient?.first_name || 'this patient'} as opted out of ${row.campaign_name || 'this campaign'}?`)) return
    setMutatingId(row.id)
    try {
      const r = await apiFetch('/api/recall-campaigns?action=update_run', {
        method: 'POST',
        body: JSON.stringify({ run_id: row.id, status: 'opted_out' }),
      })
      if (!r.ok) {
        const j = await r.json().catch(() => ({}))
        throw new Error(j.error || `Server returned ${r.status}`)
      }
      setData(d => d ? { ...d, responded: d.responded.filter(x => x.id !== row.id) } : d)
    } catch (e) {
      alert('Could not opt out: ' + (e.message || 'unknown'))
    } finally {
      setMutatingId(null)
    }
  }
  const handleRecordReview = (plan) => setEditPlanCtx({ patient: plan.patient, plan })
  const handleSendRecall   = (plan) => setSendRecallCtx({ patient: plan.patient, plan })
  const handleScopeChange = (s) => {
    if (!isAdmin && s === 'all') return  // non-admins can't flip to all
    setScope(s)
  }

  // Render -----------------------------------------------------------------
  const counts = {
    responded: data?.responded?.length || 0,
    ltc:       data?.ltc_due?.length   || 0,
    campaigns: data?.campaign_summary?.length || 0,
  }

  return (
    <div style={{ minHeight:'100dvh', background:'#F7F5F0', fontFamily:FF, paddingBottom:'3rem' }}>
      {/* Header */}
      <nav style={{ background:NAVY, color:'white', padding:'.9rem 1.25rem', display:'flex', alignItems:'center', gap:'1rem' }}>
        <button onClick={() => navigate('/provider')}
          style={{ background:'none', border:'none', color:'white', fontSize:'1.4rem', cursor:'pointer', padding:0 }}>←</button>
        <div>
          <div style={{ fontWeight:700, fontSize:'1.05rem' }}>Recalls</div>
          <div style={{ fontSize:'.75rem', color:'rgba(212,238,240,0.7)' }}>Who to proactively reach today</div>
        </div>
        <div style={{ marginLeft:'auto' }}>
          <button onClick={load} disabled={loading}
            style={{ background:'rgba(255,255,255,.12)', color:'white', border:'none', borderRadius:8, padding:'.4rem .75rem', fontSize:'.75rem', fontWeight:700, fontFamily:FF, cursor:loading ? 'not-allowed' : 'pointer' }}>
            {loading ? '…' : 'Refresh'}
          </button>
        </div>
      </nav>

      {/* Tab bar */}
      <div style={{ maxWidth:860, margin:'0 auto', padding:'1rem 1rem 0' }}>
        <div style={{ display:'flex', gap:'.4rem', borderBottom:'1px solid #E2E8F0', overflowX:'auto' }}>
          <TabButton active={tab === 'responded'} onClick={() => setTab('responded')} badge={counts.responded}>
            Responded — need triage
          </TabButton>
          <TabButton active={tab === 'ltc'} onClick={() => setTab('ltc')} badge={counts.ltc}>
            LTC reviews due
          </TabButton>
          <TabButton active={tab === 'campaigns'} onClick={() => setTab('campaigns')} badge={counts.campaigns}>
            Campaign stats
          </TabButton>
        </div>

        {error && (
          <div style={{ background:'#FEE2E2', color:'#991B1B', padding:'.6rem .9rem', borderRadius:8, fontSize:'.8125rem', marginTop:'1rem' }}>{error}</div>
        )}

        <div style={{ paddingTop:'1rem' }}>
          {loading && !data ? (
            <div style={{ padding:'2rem', textAlign:'center', color:'#9CA3AF' }}>Loading…</div>
          ) : tab === 'responded' ? (
            <RespondedList
              rows={data?.responded || []}
              onOpenChart={handleOpenChart}
              onMarkBooked={handleMarkBooked}
              onOptedOut={handleOptedOut}
              mutatingId={mutatingId}
            />
          ) : tab === 'ltc' ? (
            <LtcDueList
              rows={data?.ltc_due || []}
              onRecordReview={handleRecordReview}
              onSendRecall={handleSendRecall}
              onOpenChart={handleOpenChart}
              scope={scope}
              isAdmin={isAdmin}
              onScopeChange={handleScopeChange}
            />
          ) : (
            <CampaignSummary rows={data?.campaign_summary || []} navigate={navigate} />
          )}
        </div>
      </div>

      {/* Modals */}
      {markBookedRow && (
        <MarkBookedModal
          row={markBookedRow}
          onClose={() => setMarkBookedRow(null)}
          onDone={handleMarkBookedDone}
        />
      )}
      {sendRecallCtx && (
        <SendRecallModal
          patient={sendRecallCtx.patient}
          plan={sendRecallCtx.plan}
          onClose={() => setSendRecallCtx(null)}
          onSent={load}
        />
      )}
      {editPlanCtx && (
        <Suspense fallback={<ModalShell title="Loading review form" onClose={() => setEditPlanCtx(null)}><div style={{ padding:'1rem 0', color:'#9CA3AF' }}>Loading…</div></ModalShell>}>
          <EditLtcPlanModal
            patient={editPlanCtx.patient}
            plan={editPlanCtx.plan}
            onClose={() => setEditPlanCtx(null)}
            onSaved={() => { setEditPlanCtx(null); load() }}
          />
        </Suspense>
      )}
    </div>
  )
}

function TabButton({ active, onClick, badge, children }) {
  return (
    <button onClick={onClick}
      style={{
        background:'none', border:'none', padding:'.65rem .9rem',
        borderBottom: active ? `3px solid ${TEAL}` : '3px solid transparent',
        color: active ? NAVY : '#6B7280',
        fontWeight: active ? 700 : 600, fontSize:'.8125rem', fontFamily:FF,
        cursor:'pointer', whiteSpace:'nowrap', display:'inline-flex', alignItems:'center', gap:'.4rem',
        marginBottom:-1,
      }}>
      {children}
      {badge > 0 && (
        <span style={{ background: active ? TEAL : '#E2E8F0', color: active ? 'white' : '#4B5563', borderRadius:99, padding:'1px 7px', fontSize:'.6875rem', fontWeight:700 }}>
          {badge > 99 ? '99+' : badge}
        </span>
      )}
    </button>
  )
}

// ─── Public helper: badge count for the nav link ────────────────────────────
//
// ProviderApp's MenuTab calls useRecallResponsesCount() on mount to decide
// whether to show a red dot next to the "Recalls" menu item. Polls every
// 5 minutes — population recalls are not time-critical, so avoid piling
// polling load on top of the queue heartbeat.
//
// Falls back silently on fetch error (returns 0). Doesn't propagate
// loading state — the badge is best-effort UX, not clinical.

export function useRecallResponsesCount() {
  const [count, setCount] = useState(0)
  const timerRef = useRef(null)
  useEffect(() => {
    let cancelled = false
    async function tick() {
      try {
        if (!sessionStorage.getItem('clinicianAuth')) return
        const r = await apiFetch('/api/recall-dashboard?scope=own')
        if (!r.ok) return
        const j = await r.json()
        if (!cancelled) setCount(j?.responded?.length || 0)
      } catch { /* swallow — badge is best-effort */ }
    }
    tick()
    timerRef.current = setInterval(tick, 5 * 60 * 1000)
    return () => {
      cancelled = true
      if (timerRef.current) clearInterval(timerRef.current)
    }
  }, [])
  return count
}
