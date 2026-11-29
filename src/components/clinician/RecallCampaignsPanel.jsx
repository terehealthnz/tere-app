// Admin panel: GP-PMS recall campaigns (Phase 4). Backs /api/recall-campaigns.
//
// Distinct from the per-consult "Patient recalls" panel (Admin.jsx RecallsPanel
// at the Operations tab — that one surfaces a consult's own recall_date field).
// THIS panel is population-level: admin defines a target_criteria predicate
// (e.g. "every type-2 diabetic with HbA1c > 6 months old"), previews the
// match, approves it, fires it. Each matched patient generates a recall_runs
// row at status='pending'; a separate send cron handles the outbound.
//
// Admin + billing_admin can draft + preview + cancel individual runs.
// Only is_admin can approve + fire + pause + resume + archive (server
// enforces — client-side gating here is UX only).

import React, { useEffect, useState, useCallback, useMemo } from 'react'
import { apiFetch } from '../../lib/api'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'

const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
const inp  = { border:'1.5px solid #E2E8F0', borderRadius:6, padding:'7px 10px', fontSize:'.875rem', fontFamily:'Plus Jakarta Sans, sans-serif', outline:'none', width:'100%', boxSizing:'border-box' }
const btn  = { background:TEAL, color:'white', border:'none', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700, fontFamily:'Plus Jakarta Sans, sans-serif' }
const btnGhost = { background:'#F0F9FA', color:TEAL, border:'none', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600, fontFamily:'Plus Jakarta Sans, sans-serif' }
const btnDanger = { background:'#B91C1C', color:'white', border:'none', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700 }
const btnWarn = { background:'#F59E0B', color:'white', border:'none', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontWeight:700 }
const btnCancel = { background:'white', color:'#374151', border:'1px solid #D1D5DB', padding:'8px 16px', borderRadius:6, cursor:'pointer', fontSize:'.875rem', fontWeight:600 }
const label = { fontSize:'.75rem', color:'#6B7280', display:'block', marginBottom:2 }
const errBox = { color:'#DC2626', fontSize:'.8125rem', padding:'.5rem .75rem', background:'#FEF2F2', borderRadius:6 }

const CAMPAIGN_TYPES = [
  ['immunisation',     '💉 Immunisation'],
  ['screening',        '🔬 Screening'],
  ['chronic_review',   '🩺 Chronic review'],
  ['medication_review','💊 Medication review'],
  ['follow_up',        '📞 Follow-up'],
  ['other',            '📋 Other'],
]
const CONTACT_METHODS = [
  ['sms',    'SMS'],
  ['email',  'Email'],
  ['call',   'Phone call'],
  ['letter', 'Letter'],
]
const CONCESSION_OPTS = [
  ['none','None'], ['csc','CSC'], ['huhc','HUHC'], ['csc_huhc','CSC + HUHC'],
  ['under_14_free','Under 14 (free)'], ['under_6_free','Under 6 (free)'],
  ['youth_18_free','Youth <18 (free)'], ['quintile5_vlca','Quintile 5 VLCA'],
]
const CONDITION_OPTS = [
  ['diabetes_t2',   'Diabetes T2'],
  ['diabetes_t1',   'Diabetes T1'],
  ['hypertension',  'Hypertension'],
  ['cvd',           'CVD'],
  ['copd',          'COPD'],
  ['asthma',        'Asthma'],
  ['ckd',           'CKD'],
  ['warfarin',      'Warfarin'],
  ['mental_health', 'Mental health'],
  ['gout',          'Gout'],
  ['heart_failure', 'Heart failure'],
  ['atrial_fib',    'Atrial fibrillation'],
  ['chronic_pain',  'Chronic pain'],
]

const STATUS_MAP = {
  draft:     ['Draft',     '#FEF3C7','#92400E'],
  approved:  ['Approved',  '#DBEAFE','#1E40AF'],
  firing:    ['Firing',    '#D1FAE5','#065F46'],
  paused:    ['Paused',    '#F3F4F6','#374151'],
  completed: ['Completed', '#E0E7FF','#3730A3'],
  archived:  ['Archived',  '#F3F4F6','#9CA3AF'],
}
const pillBase = { fontSize:'.6875rem', fontWeight:700, padding:'2px 8px', borderRadius:99, whiteSpace:'nowrap', display:'inline-block' }
const statusPill = (s) => {
  const [lbl, bg, fg] = STATUS_MAP[s] || [s || '—', '#F3F4F6', '#374151']
  return <span style={{ ...pillBase, background:bg, color:fg }}>{lbl}</span>
}

const fmtDate = (v) => { if (!v) return '—'; try { return new Date(v).toLocaleDateString('en-NZ') } catch { return v } }
const fmtDateTime = (v) => { if (!v) return '—'; try { return new Date(v).toLocaleString('en-NZ') } catch { return v } }

const Modal = ({ children, onClose, width=620, disabled=false }) => (
  <div onClick={() => !disabled && onClose?.()} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,.45)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:200, padding:'2rem' }}>
    <div onClick={e => e.stopPropagation()} style={{ background:'white', borderRadius:12, padding:'1.5rem', width:`min(${width}px, 100%)`, maxHeight:'90vh', overflow:'auto', boxShadow:'0 20px 60px rgba(0,0,0,.3)' }}>{children}</div>
  </div>
)
const ModalHeader = ({ title, onClose, disabled }) => (
  <div style={{ display:'flex', justifyContent:'space-between', alignItems:'baseline', marginBottom:'1rem' }}>
    <div style={{ fontSize:'1.125rem', fontWeight:700, color:NAVY }}>{title}</div>
    <button onClick={() => !disabled && onClose()} style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:'#9CA3AF' }}>×</button>
  </div>
)

// A chip-style multi-select. Click to toggle. Used for concession + condition pickers.
function ChipMulti({ options, value, onChange }) {
  const set = new Set(value || [])
  return (
    <div style={{ display:'flex', flexWrap:'wrap', gap:'.375rem' }}>
      {options.map(([v, lbl]) => {
        const on = set.has(v)
        return (
          <button key={v} type="button" onClick={() => {
            const next = new Set(set)
            if (on) next.delete(v); else next.add(v)
            onChange(Array.from(next))
          }} style={{
            padding:'4px 10px', borderRadius:99, border:`1px solid ${on ? TEAL : '#D1D5DB'}`,
            background: on ? '#F0F9FA' : 'white', color: on ? TEAL : '#374151',
            fontSize:'.75rem', fontWeight:600, cursor:'pointer',
          }}>{lbl}</button>
        )
      })}
    </div>
  )
}

// The target_criteria builder. Mirrors the server matcher's shape 1:1 so
// what-you-see-is-what-fires (critical for an operation this expensive).
function CriteriaBuilder({ value, onChange }) {
  const v = value || {}
  const set = (k, x) => onChange({ ...v, [k]: x })
  const [nhiText, setNhiText] = useState(() => Array.isArray(v.nhi_whitelist) ? v.nhi_whitelist.join('\n') : '')
  useEffect(() => {
    const lines = nhiText.split(/[\s,]+/).map(s => s.trim().toUpperCase()).filter(Boolean)
    if (lines.length === 0) {
      if ('nhi_whitelist' in v) {
        const { nhi_whitelist, ...rest } = v
        onChange(rest)
      }
    } else {
      onChange({ ...v, nhi_whitelist: lines })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nhiText])

  return (
    <div style={{ display:'grid', gap:'.75rem', background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, padding:'.875rem 1rem' }}>
      <div style={{ fontSize:'.75rem', color:'#6B7280' }}>All conditions are ANDed. Leave a filter blank to skip it. An empty criteria set matches nothing by design.</div>

      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr', gap:'.625rem' }}>
        <div>
          <label style={label}>Age min</label>
          <input type="number" style={inp} value={v.age_min ?? ''}
            onChange={e => set('age_min', e.target.value === '' ? null : parseInt(e.target.value, 10))} />
        </div>
        <div>
          <label style={label}>Age max</label>
          <input type="number" style={inp} value={v.age_max ?? ''}
            onChange={e => set('age_max', e.target.value === '' ? null : parseInt(e.target.value, 10))} />
        </div>
        <div>
          <label style={label}>Sex</label>
          <select style={inp} value={v.sex || 'any'} onChange={e => set('sex', e.target.value)}>
            <option value="any">Any</option>
            <option value="F">Female</option>
            <option value="M">Male</option>
          </select>
        </div>
      </div>

      <div>
        <label style={label}>Concession (any-of)</label>
        <ChipMulti options={CONCESSION_OPTS} value={v.concession_in || []} onChange={x => set('concession_in', x)} />
      </div>

      <div>
        <label style={label}>No consult in the last N days</label>
        <input type="number" style={{ ...inp, maxWidth:200 }} value={v.no_consult_since_days ?? ''}
          placeholder="e.g. 365"
          onChange={e => set('no_consult_since_days', e.target.value === '' ? null : parseInt(e.target.value, 10))} />
      </div>

      <div>
        <label style={label}>Condition codes (any-of, from active LTC care plans)</label>
        <ChipMulti options={CONDITION_OPTS} value={v.condition_codes || []} onChange={x => set('condition_codes', x)} />
      </div>

      <div>
        <label style={label}>NHI whitelist (one per line, for test fires)</label>
        <textarea style={{ ...inp, minHeight:70, fontFamily:'monospace' }} value={nhiText} onChange={e => setNhiText(e.target.value)} placeholder="ABC1234&#10;XYZ9876" />
      </div>
    </div>
  )
}

function CampaignForm({ initial, phos, onCancel, onSave, saving, error }) {
  const [form, setForm] = useState(() => ({
    name:              initial?.name || '',
    description:       initial?.description || '',
    campaign_type:     initial?.campaign_type || 'screening',
    target_criteria:   initial?.target_criteria || {},
    contact_method:    initial?.contact_method || 'sms',
    message_template:  initial?.message_template || 'Kia ora {first_name}, this is Tere Health. You are due for a check-in — book online: {booking_link}. An available Tere doctor will review and reach out.',
    pho_contract_id:   initial?.pho_contract_id || '',
    scheduled_fire_at: initial?.scheduled_fire_at ? new Date(initial.scheduled_fire_at).toISOString().slice(0,16) : '',
  }))
  const isEdit = !!initial?.id
  const set = (k, x) => setForm(f => ({ ...f, [k]: x }))

  function submit() {
    const payload = {
      name:              form.name.trim(),
      description:       form.description?.trim() || null,
      campaign_type:     form.campaign_type,
      target_criteria:   form.target_criteria || {},
      contact_method:    form.contact_method,
      message_template:  form.message_template?.trim() || null,
      pho_contract_id:   form.pho_contract_id || null,
      scheduled_fire_at: form.scheduled_fire_at ? new Date(form.scheduled_fire_at).toISOString() : null,
    }
    onSave(payload)
  }

  return (
    <div style={{ display:'grid', gap:'.75rem' }}>
      <div>
        <label style={label}>Campaign name *</label>
        <input style={inp} value={form.name} onChange={e => set('name', e.target.value)} placeholder="e.g. Flu vaccine autumn 2027" autoFocus />
      </div>
      <div>
        <label style={label}>Description (admin-only, not shown to patients)</label>
        <input style={inp} value={form.description} onChange={e => set('description', e.target.value)} />
      </div>
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.625rem' }}>
        <div>
          <label style={label}>Type</label>
          <select style={inp} value={form.campaign_type} onChange={e => set('campaign_type', e.target.value)}>
            {CAMPAIGN_TYPES.map(([v, lbl]) => <option key={v} value={v}>{lbl}</option>)}
          </select>
        </div>
        <div>
          <label style={label}>Contact method</label>
          <select style={inp} value={form.contact_method} onChange={e => set('contact_method', e.target.value)}>
            {CONTACT_METHODS.map(([v, lbl]) => <option key={v} value={v}>{lbl}</option>)}
          </select>
        </div>
      </div>

      <div>
        <label style={label}>Target criteria</label>
        <CriteriaBuilder value={form.target_criteria} onChange={x => set('target_criteria', x)} />
      </div>

      <div>
        <label style={label}>Message template · placeholders: {'{first_name}'} {'{booking_link}'}</label>
        <textarea style={{ ...inp, minHeight:90, fontFamily:'inherit' }} value={form.message_template} onChange={e => set('message_template', e.target.value)} />
      </div>

      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.625rem' }}>
        <div>
          <label style={label}>PHO contract (for capitation reporting)</label>
          <select style={inp} value={form.pho_contract_id} onChange={e => set('pho_contract_id', e.target.value)}>
            <option value="">— private / unassigned —</option>
            {phos.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        <div>
          <label style={label}>Scheduled fire-at (optional)</label>
          <input type="datetime-local" style={inp} value={form.scheduled_fire_at} onChange={e => set('scheduled_fire_at', e.target.value)} />
        </div>
      </div>

      {error && <div style={errBox}>{error}</div>}
      <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end', marginTop:'.5rem' }}>
        <button onClick={onCancel} disabled={saving} style={btnCancel}>Cancel</button>
        <button onClick={submit} disabled={saving || !form.name.trim()} style={{ ...btn, padding:'8px 16px', fontSize:'.875rem', opacity:saving ? 0.6 : 1 }}>
          {saving ? 'Saving…' : (isEdit ? 'Save changes' : 'Create draft')}
        </button>
      </div>
    </div>
  )
}

function PreviewModal({ campaign, onClose }) {
  const [state, setState] = useState({ loading:true, err:'', match_count:0, sample:[] })
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const r = await apiFetch(`/api/recall-campaigns?action=preview_match&id=${encodeURIComponent(campaign.id)}`, { method:'POST', body: JSON.stringify({}) })
        const data = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
        if (!cancelled) setState({ loading:false, err:'', match_count: data.match_count, sample: data.sample || [] })
      } catch (e) { if (!cancelled) setState({ loading:false, err:e.message, match_count:0, sample:[] }) }
    })()
    return () => { cancelled = true }
  }, [campaign.id])

  return (
    <Modal onClose={onClose} width={820}>
      <ModalHeader title={`Preview match · ${campaign.name}`} onClose={onClose} />
      {state.loading && <div style={{ textAlign:'center', color:'#9CA3AF', padding:'1.5rem' }}>Running matcher…</div>}
      {state.err && <div style={errBox}>{state.err}</div>}
      {!state.loading && !state.err && (
        <>
          <div style={{ background: state.match_count === 0 ? '#FEF3C7' : '#F0FDF4', border:`1px solid ${state.match_count === 0 ? '#FCD34D' : '#86EFAC'}`, borderRadius:8, padding:'.875rem 1rem', marginBottom:'1rem' }}>
            <div style={{ fontSize:'1.25rem', fontWeight:700, color: state.match_count === 0 ? '#92400E' : '#065F46' }}>
              {state.match_count} patient{state.match_count === 1 ? '' : 's'} would be messaged
            </div>
            <div style={{ fontSize:'.8125rem', color:'#6B7280', marginTop:4 }}>
              This is a dry-run. No messages have been sent, no recall_runs rows have been inserted.
            </div>
          </div>
          {state.sample.length > 0 && (
            <>
              <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'.5rem' }}>First {state.sample.length} of {state.match_count}:</div>
              <div style={{ overflow:'auto', border:'1px solid #E2E8F0', borderRadius:8 }}>
                <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
                  <thead>
                    <tr style={{ background:'#F8FAFC' }}>
                      {['Patient','NHI','Age','Concession','Last consult'].map(h => (
                        <th key={h} style={{ textAlign:'left', padding:'8px 10px', color:NAVY, fontWeight:700, whiteSpace:'nowrap', borderBottom:'1px solid #E2E8F0' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {state.sample.map(s => (
                      <tr key={s.patient_id} style={{ borderBottom:'1px solid #F3F4F6' }}>
                        <td style={{ padding:'8px 10px', fontWeight:600, color:NAVY }}>{s.first_name} {s.last_name}</td>
                        <td style={{ padding:'8px 10px', fontFamily:'monospace', color:'#374151' }}>{s.nhi || '—'}</td>
                        <td style={{ padding:'8px 10px' }}>{s.age ?? '—'}</td>
                        <td style={{ padding:'8px 10px' }}>{s.concession_type || '—'}</td>
                        <td style={{ padding:'8px 10px' }}>{fmtDate(s.last_consult_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
      <div style={{ display:'flex', justifyContent:'flex-end', marginTop:'1rem' }}>
        <button onClick={onClose} style={btnCancel}>Close</button>
      </div>
    </Modal>
  )
}

function ConfirmModal({ title, body, confirmLabel, confirmStyle, onConfirm, onClose, busy, err }) {
  return (
    <Modal onClose={onClose} width={480} disabled={busy}>
      <ModalHeader title={title} onClose={onClose} disabled={busy} />
      <div style={{ fontSize:'.875rem', color:'#374151', lineHeight:1.5, marginBottom:'1rem' }}>{body}</div>
      {err && <div style={errBox}>{err}</div>}
      <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end', marginTop:'1rem' }}>
        <button onClick={onClose} disabled={busy} style={btnCancel}>Cancel</button>
        <button onClick={onConfirm} disabled={busy} style={{ ...(confirmStyle || btn), opacity:busy ? 0.6 : 1 }}>{busy ? 'Working…' : confirmLabel}</button>
      </div>
    </Modal>
  )
}

function DrilldownModal({ campaign, onClose, onCancelRun }) {
  const [state, setState] = useState({ loading:true, err:'', campaign:null, runs:[], run_stats:{}, run_total:0 })
  const load = useCallback(async () => {
    setState(s => ({ ...s, loading:true, err:'' }))
    try {
      const r = await apiFetch(`/api/recall-campaigns?action=get&id=${encodeURIComponent(campaign.id)}`)
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setState({ loading:false, err:'', campaign: data.campaign, runs: data.runs || [], run_stats: data.run_stats || {}, run_total: data.run_total || 0 })
    } catch (e) { setState(s => ({ ...s, loading:false, err:e.message })) }
  }, [campaign.id])
  useEffect(() => { load() }, [load])

  async function cancelRun(run_id) {
    if (!confirm('Mark this patient as opted-out of this campaign? They will not be sent the recall.')) return
    try {
      await onCancelRun(run_id)
      await load()
    } catch {}
  }

  const c = state.campaign || campaign
  return (
    <Modal onClose={onClose} width={960}>
      <ModalHeader title={`Campaign · ${c.name}`} onClose={onClose} />
      {state.loading && <div style={{ textAlign:'center', color:'#9CA3AF', padding:'1.5rem' }}>Loading…</div>}
      {state.err && <div style={errBox}>{state.err}</div>}
      {!state.loading && !state.err && (
        <>
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(120px, 1fr))', gap:'.5rem', marginBottom:'1rem' }}>
            <Stat label="Status" value={statusPill(c.status)} />
            <Stat label="Sent" value={c.stats_sent ?? 0} />
            <Stat label="Responded" value={c.stats_responded ?? 0} />
            <Stat label="Booked" value={c.stats_booked ?? 0} />
            <Stat label="Total runs" value={state.run_total} />
          </div>

          {c.description && (
            <div style={{ background:'#F8FAFC', borderRadius:6, padding:'.625rem .875rem', fontSize:'.8125rem', color:'#374151', marginBottom:'1rem' }}>{c.description}</div>
          )}

          <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:4 }}>Per-status breakdown (all runs)</div>
          <div style={{ display:'flex', flexWrap:'wrap', gap:'.375rem', marginBottom:'1rem' }}>
            {Object.entries(state.run_stats).map(([k, n]) => (
              <span key={k} style={{ ...pillBase, background:'#EEF2FF', color:'#3730A3' }}>{k}: {n}</span>
            ))}
          </div>

          <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'.5rem' }}>
            Showing most-recent {state.runs.length} of {state.run_total} runs
          </div>

          <div style={{ overflow:'auto', border:'1px solid #E2E8F0', borderRadius:8, maxHeight:420 }}>
            <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem', minWidth:720 }}>
              <thead style={{ background:'#F8FAFC', position:'sticky', top:0 }}>
                <tr>
                  {['Patient','Contact','Status','Sent','Booked consult','Action'].map(h => (
                    <th key={h} style={{ textAlign:'left', padding:'8px 10px', color:NAVY, fontWeight:700, whiteSpace:'nowrap', borderBottom:'1px solid #E2E8F0' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {state.runs.length === 0 && (
                  <tr><td colSpan={6} style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>No runs enqueued yet.</td></tr>
                )}
                {state.runs.map(r => (
                  <tr key={r.id} style={{ borderBottom:'1px solid #F3F4F6' }}>
                    <td style={{ padding:'8px 10px', fontWeight:600, color:NAVY }}>
                      {r.patient ? `${r.patient.first_name} ${r.patient.last_name}` : '—'}
                      {r.patient?.nhi && <div style={{ fontFamily:'monospace', fontSize:'.6875rem', color:'#6B7280' }}>{r.patient.nhi}</div>}
                    </td>
                    <td style={{ padding:'8px 10px' }}>{r.contact_method}</td>
                    <td style={{ padding:'8px 10px' }}><span style={{ ...pillBase, background:'#F3F4F6', color:'#374151' }}>{r.status}</span></td>
                    <td style={{ padding:'8px 10px' }}>{fmtDateTime(r.sent_at)}</td>
                    <td style={{ padding:'8px 10px', fontFamily:'monospace', fontSize:'.6875rem' }}>
                      {r.booked_consultation_id ? (
                        <a href={`/clinician/consult/${r.booked_consultation_id}`} style={{ color:TEAL }}>{String(r.booked_consultation_id).slice(0,8)}</a>
                      ) : '—'}
                    </td>
                    <td style={{ padding:'8px 10px' }}>
                      {!['opted_out','complete','failed'].includes(r.status) && (
                        <button onClick={() => cancelRun(r.id)} style={{ background:'#FEE2E2', color:'#991B1B', border:'none', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.75rem', fontWeight:600 }}>Opt out</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div style={{ display:'flex', justifyContent:'flex-end', marginTop:'1rem' }}>
        <button onClick={onClose} style={btnCancel}>Close</button>
      </div>
    </Modal>
  )
}

function Stat({ label, value }) {
  return (
    <div style={{ background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, padding:'.625rem .75rem' }}>
      <div style={{ fontSize:'.6875rem', color:'#6B7280', textTransform:'uppercase', letterSpacing:'.03em', marginBottom:2 }}>{label}</div>
      <div style={{ fontSize:'1.125rem', fontWeight:700, color:NAVY }}>{value}</div>
    </div>
  )
}

// Compact card for the three columns. Action set varies by status.
function CampaignCard({ c, onEdit, onPreview, onApprove, onFire, onPause, onResume, onArchive, onOpen }) {
  const typeMeta = CAMPAIGN_TYPES.find(([v]) => v === c.campaign_type)
  return (
    <div style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:8, padding:'.75rem .875rem', marginBottom:'.5rem' }}>
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', gap:'.5rem', marginBottom:4 }}>
        <div style={{ fontWeight:700, color:NAVY, fontSize:'.875rem', lineHeight:1.3 }}>{c.name}</div>
        {statusPill(c.status)}
      </div>
      <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:6 }}>
        {typeMeta?.[1] || c.campaign_type} · via {c.contact_method} · {fmtDate(c.created_at)}
      </div>
      <div style={{ fontSize:'.75rem', color:'#374151', marginBottom:8 }}>
        Sent {c.stats_sent || 0} · Responded {c.stats_responded || 0} · Booked {c.stats_booked || 0}
      </div>
      <div style={{ display:'flex', flexWrap:'wrap', gap:'.25rem' }}>
        <button onClick={() => onOpen(c)} style={{ background:'#EEF2FF', color:'#3730A3', border:'none', padding:'4px 10px', borderRadius:4, cursor:'pointer', fontSize:'.6875rem', fontWeight:600 }}>Drilldown</button>
        <button onClick={() => onPreview(c)} style={{ background:'#F0F9FA', color:TEAL, border:'none', padding:'4px 10px', borderRadius:4, cursor:'pointer', fontSize:'.6875rem', fontWeight:600 }}>Preview</button>
        {c.status === 'draft' && (
          <>
            <button onClick={() => onEdit(c)} style={{ background:'#F0F9FA', color:TEAL, border:'none', padding:'4px 10px', borderRadius:4, cursor:'pointer', fontSize:'.6875rem', fontWeight:600 }}>Edit</button>
            <button onClick={() => onApprove(c)} style={{ ...btnWarn, fontSize:'.6875rem', padding:'4px 10px' }}>Approve</button>
          </>
        )}
        {c.status === 'approved' && (
          <>
            <button onClick={() => onFire(c)} style={{ ...btnDanger, fontSize:'.6875rem', padding:'4px 10px' }}>Fire now</button>
            <button onClick={() => onPause(c)} style={{ background:'#F3F4F6', color:'#374151', border:'none', padding:'4px 10px', borderRadius:4, cursor:'pointer', fontSize:'.6875rem', fontWeight:600 }}>Pause</button>
          </>
        )}
        {c.status === 'firing' && (
          <button onClick={() => onPause(c)} style={{ background:'#F3F4F6', color:'#374151', border:'none', padding:'4px 10px', borderRadius:4, cursor:'pointer', fontSize:'.6875rem', fontWeight:600 }}>Pause</button>
        )}
        {c.status === 'paused' && (
          <button onClick={() => onResume(c)} style={{ ...btnWarn, fontSize:'.6875rem', padding:'4px 10px' }}>Resume</button>
        )}
        {!['archived','completed'].includes(c.status) && (
          <button onClick={() => onArchive(c)} style={{ background:'white', color:'#6B7280', border:'1px solid #D1D5DB', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.6875rem', fontWeight:600 }}>Archive</button>
        )}
      </div>
    </div>
  )
}

export default function RecallCampaignsPanel() {
  const [list, setList] = useState([])
  const [buckets, setBuckets] = useState({ draft:[], approved:[], firing:[], paused:[], completed:[], archived:[] })
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [phos, setPhos] = useState([])

  const [showNew, setShowNew] = useState(false)
  const [editing, setEditing] = useState(null)
  const [previewFor, setPreviewFor] = useState(null)
  const [drilldown, setDrilldown] = useState(null)
  const [confirmAction, setConfirmAction] = useState(null)  // { campaign, kind }

  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState('')

  const load = useCallback(async () => {
    setLoading(true); setErr('')
    try {
      const r = await apiFetch('/api/recall-campaigns?action=list')
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setList(data.campaigns || [])
      setBuckets(data.buckets || { draft:[], approved:[], firing:[], paused:[], completed:[], archived:[] })
    } catch (e) {
      setErr(e.message); setList([])
    }
    setLoading(false)
  }, [])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    ;(async () => {
      try {
        const r = await apiFetch('/api/admin-enrolment?action=list_pho_contracts')
        if (r.ok) {
          const d = await r.json()
          setPhos(d.pho_contracts || d.contracts || [])
        }
      } catch {}
    })()
  }, [])

  async function save(payload) {
    setSaving(true); setSaveErr('')
    try {
      const isEdit = !!editing?.id
      const url = isEdit ? `/api/recall-campaigns?action=patch&id=${encodeURIComponent(editing.id)}` : '/api/recall-campaigns'
      const r = await apiFetch(url, {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setShowNew(false)
      setEditing(null)
      await load()
    } catch (e) { setSaveErr(e.message) }
    setSaving(false)
  }

  async function runAction(kind, campaignId) {
    const r = await apiFetch(`/api/recall-campaigns?action=${kind}&id=${encodeURIComponent(campaignId)}`, {
      method:'POST', body: JSON.stringify({}),
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
    return data
  }

  async function cancelRun(run_id) {
    const r = await apiFetch(`/api/recall-campaigns?action=cancel_run&run_id=${encodeURIComponent(run_id)}`, {
      method:'POST', body: JSON.stringify({}),
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
    return data
  }

  const [confirmErr, setConfirmErr] = useState('')
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [fireResult, setFireResult] = useState(null)

  async function doConfirm() {
    if (!confirmAction) return
    setConfirmBusy(true); setConfirmErr('')
    try {
      const result = await runAction(confirmAction.kind, confirmAction.campaign.id)
      if (confirmAction.kind === 'fire') {
        setFireResult(result)
      } else {
        setConfirmAction(null)
      }
      await load()
    } catch (e) { setConfirmErr(e.message) }
    setConfirmBusy(false)
  }

  const activeAndApproved = useMemo(
    () => [...(buckets.approved || []), ...(buckets.firing || []), ...(buckets.paused || [])],
    [buckets]
  )
  const archivedBucket = useMemo(
    () => [...(buckets.completed || []), ...(buckets.archived || [])],
    [buckets]
  )

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1.25rem', flexWrap:'wrap', gap:'.75rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:NAVY, marginBottom:'.25rem' }}>Recall campaigns</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Population-level outreach — flu, cervical, HbA1c, chronic reviews. Capitation completion rates feed off this.</div>
        </div>
        <div style={{ display:'flex', gap:'.5rem', flexWrap:'wrap' }}>
          <button onClick={() => { setSaveErr(''); setShowNew(true) }} style={btn}>+ New campaign</button>
          <button onClick={load} style={btnGhost}>↻</button>
        </div>
      </div>

      {err && <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', color:'#991B1B', padding:'.625rem .875rem', borderRadius:6, marginBottom:'1rem', fontSize:'.8125rem' }}>{err}</div>}

      {loading ? (
        <div style={{ textAlign:'center', color:'#9CA3AF', padding:'2rem' }}>Loading campaigns…</div>
      ) : list.length === 0 ? (
        <div style={{ textAlign:'center', color:'#9CA3AF', padding:'2rem', background:'#F8FAFC', borderRadius:8, border:'1px dashed #E2E8F0' }}>
          No campaigns yet. Click "+ New campaign" to create a draft.
        </div>
      ) : (
        <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(300px, 1fr))', gap:'1rem' }}>
          <Column title="📝 Draft" subtitle="Editable, not yet approved" count={buckets.draft.length}>
            {buckets.draft.map(c => (
              <CampaignCard key={c.id} c={c}
                onEdit={cam => { setSaveErr(''); setEditing(cam) }}
                onPreview={cam => setPreviewFor(cam)}
                onApprove={cam => { setConfirmErr(''); setConfirmAction({ campaign:cam, kind:'approve' }) }}
                onFire={() => {}}
                onPause={() => {}}
                onResume={() => {}}
                onArchive={cam => { setConfirmErr(''); setConfirmAction({ campaign:cam, kind:'archive' }) }}
                onOpen={cam => setDrilldown(cam)}
              />
            ))}
            {buckets.draft.length === 0 && <EmptyCol label="No drafts" />}
          </Column>

          <Column title="🚀 Active" subtitle="Approved, firing, or paused" count={activeAndApproved.length}>
            {activeAndApproved.map(c => (
              <CampaignCard key={c.id} c={c}
                onEdit={() => {}}
                onPreview={cam => setPreviewFor(cam)}
                onApprove={() => {}}
                onFire={cam => { setConfirmErr(''); setFireResult(null); setConfirmAction({ campaign:cam, kind:'fire' }) }}
                onPause={cam => { setConfirmErr(''); setConfirmAction({ campaign:cam, kind:'pause' }) }}
                onResume={cam => { setConfirmErr(''); setConfirmAction({ campaign:cam, kind:'resume' }) }}
                onArchive={cam => { setConfirmErr(''); setConfirmAction({ campaign:cam, kind:'archive' }) }}
                onOpen={cam => setDrilldown(cam)}
              />
            ))}
            {activeAndApproved.length === 0 && <EmptyCol label="Nothing active" />}
          </Column>

          <Column title="📦 Archive" subtitle="Completed + archived" count={archivedBucket.length}>
            {archivedBucket.map(c => (
              <CampaignCard key={c.id} c={c}
                onEdit={() => {}}
                onPreview={cam => setPreviewFor(cam)}
                onApprove={() => {}}
                onFire={() => {}}
                onPause={() => {}}
                onResume={() => {}}
                onArchive={() => {}}
                onOpen={cam => setDrilldown(cam)}
              />
            ))}
            {archivedBucket.length === 0 && <EmptyCol label="Empty" />}
          </Column>
        </div>
      )}

      {showNew && (
        <Modal onClose={() => !saving && setShowNew(false)} disabled={saving}>
          <ModalHeader title="New recall campaign" onClose={() => setShowNew(false)} disabled={saving} />
          <CampaignForm initial={null} phos={phos} saving={saving} error={saveErr} onCancel={() => setShowNew(false)} onSave={save} />
        </Modal>
      )}
      {editing && (
        <Modal onClose={() => !saving && setEditing(null)} disabled={saving}>
          <ModalHeader title={`Edit draft · ${editing.name}`} onClose={() => setEditing(null)} disabled={saving} />
          <CampaignForm initial={editing} phos={phos} saving={saving} error={saveErr} onCancel={() => setEditing(null)} onSave={save} />
        </Modal>
      )}
      {previewFor && <PreviewModal campaign={previewFor} onClose={() => setPreviewFor(null)} />}
      {drilldown && <DrilldownModal campaign={drilldown} onClose={() => setDrilldown(null)} onCancelRun={cancelRun} />}

      {confirmAction && confirmAction.kind === 'approve' && (
        <ConfirmModal
          title={`Approve campaign?`}
          body={<>
            <div style={{ marginBottom:'.5rem' }}>Approving <b>{confirmAction.campaign.name}</b> flips it from draft to approved. Approved campaigns can be fired by an admin and are no longer editable.</div>
            <div style={{ color:'#92400E' }}>This action cannot be undone (though you can archive after approving).</div>
          </>}
          confirmLabel="Approve" confirmStyle={btnWarn}
          onConfirm={doConfirm} onClose={() => setConfirmAction(null)}
          busy={confirmBusy} err={confirmErr}
        />
      )}
      {confirmAction && confirmAction.kind === 'fire' && (
        <ConfirmModal
          title="REALLY fire this campaign?"
          body={fireResult ? (
            <>
              <div style={{ fontSize:'1.125rem', fontWeight:700, color:'#065F46', marginBottom:'.5rem' }}>Queued {fireResult.queued_count} recall{fireResult.queued_count === 1 ? '' : 's'}.</div>
              <div style={{ color:'#6B7280' }}>The send cron will dequeue pending rows and send them over the next few minutes. {fireResult.note || ''}</div>
            </>
          ) : (
            <>
              <div style={{ marginBottom:'.5rem' }}>About to fire <b>{confirmAction.campaign.name}</b> ({confirmAction.campaign.contact_method}).</div>
              <div style={{ color:'#B91C1C', fontWeight:600 }}>This will enqueue one recall_runs row per matched patient. The send cron picks them up and sends shortly after.</div>
              <div style={{ color:'#6B7280', marginTop:'.5rem', fontSize:'.75rem' }}>Tip: hit "Preview" first to confirm the match count before firing.</div>
            </>
          )}
          confirmLabel={fireResult ? 'Done' : 'Fire now'} confirmStyle={fireResult ? btnCancel : btnDanger}
          onConfirm={fireResult ? () => { setFireResult(null); setConfirmAction(null) } : doConfirm}
          onClose={() => { setFireResult(null); setConfirmAction(null) }}
          busy={confirmBusy} err={confirmErr}
        />
      )}
      {confirmAction && ['pause','resume','archive'].includes(confirmAction.kind) && (
        <ConfirmModal
          title={`${confirmAction.kind[0].toUpperCase()}${confirmAction.kind.slice(1)} campaign?`}
          body={`${confirmAction.kind === 'pause' ? 'Pause' : confirmAction.kind === 'resume' ? 'Resume' : 'Archive'} ${confirmAction.campaign.name}?`}
          confirmLabel={`Yes, ${confirmAction.kind}`}
          confirmStyle={confirmAction.kind === 'archive' ? btnCancel : btnWarn}
          onConfirm={doConfirm} onClose={() => setConfirmAction(null)}
          busy={confirmBusy} err={confirmErr}
        />
      )}
    </div>
  )
}

function Column({ title, subtitle, count, children }) {
  return (
    <div style={{ background:'#F8FAFC', borderRadius:10, padding:'.875rem', border:'1px solid #E2E8F0' }}>
      <div style={{ marginBottom:'.75rem' }}>
        <div style={{ fontSize:'.875rem', fontWeight:700, color:NAVY }}>{title} <span style={{ ...pillBase, background:'white', color:'#6B7280', border:'1px solid #E2E8F0', marginLeft:4 }}>{count}</span></div>
        <div style={{ fontSize:'.6875rem', color:'#6B7280' }}>{subtitle}</div>
      </div>
      {children}
    </div>
  )
}
function EmptyCol({ label }) {
  return <div style={{ textAlign:'center', color:'#9CA3AF', fontSize:'.75rem', padding:'1rem' }}>{label}</div>
}
