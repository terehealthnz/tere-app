// ImmunisationsSection — per-patient chart section for immunisations.
//
// Mounts inside ClinicianPatient.jsx (Patrick wires it). Pure component,
// accepts { patient } prop and loads its own data from /api/immunisations.
//
// Three stacked blocks:
//   1. Overdue vaccines (red pill, due_at in the past) — surfaced at top.
//   2. Due vaccines (coming up within 60 days) — amber pill.
//   3. Given — table of what's already been administered.
// A "Record immunisation" button opens the inline modal; on save it
// POSTs to /api/immunisations and refreshes.
//
// Schema: supabase/2026-12-12_immunisations.sql
// Engine: src/lib/immunisation-schedule.js (computeDueVaccines)

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { apiFetch } from '../../lib/api'
import { NZ_IMMUNISATION_SCHEDULE } from '../../lib/immunisation-schedule'

const NAVY  = '#0D2B45'
const TEAL  = '#0B6E76'
const RED   = '#991B1B'
const AMBER = '#B45309'
const GREY  = '#64748B'
const FF    = 'Plus Jakarta Sans, sans-serif'

const card    = { background:'white', borderRadius:12, border:'1px solid #E2E8F0', padding:'1rem 1.125rem', marginBottom:'.75rem' }
const btn     = { background:TEAL, color:'white', border:'none', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700, fontFamily:FF }
const btnGhost = { background:'#F0F9FA', color:TEAL, border:'none', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontWeight:600, fontFamily:FF }
const btnCancel = { background:'white', color:'#374151', border:'1px solid #D1D5DB', padding:'8px 16px', borderRadius:6, cursor:'pointer', fontSize:'.875rem', fontWeight:600, fontFamily:FF }
const inp     = { border:'1.5px solid #E2E8F0', borderRadius:6, padding:'7px 10px', fontSize:'.875rem', fontFamily:FF, outline:'none', width:'100%', boxSizing:'border-box' }
const labelS  = { fontSize:'.75rem', color:'#6B7280', display:'block', marginBottom:2, fontWeight:600 }
const pillBase = { fontSize:'.6875rem', fontWeight:700, padding:'2px 10px', borderRadius:99, whiteSpace:'nowrap', display:'inline-flex', alignItems:'center', gap:4 }

// Flat vaccine picker for the Record modal, derived from the schedule.
const ALL_VACCINES = (() => {
  const seen = new Map()
  for (const m of NZ_IMMUNISATION_SCHEDULE) {
    for (const v of m.vaccines) seen.set(v.code, v)
  }
  return Array.from(seen.values())
})()

function fmtDate(v) {
  if (!v) return '-'
  try { return new Date(v).toLocaleDateString('en-NZ', { day:'2-digit', month:'short', year:'numeric' }) }
  catch { return String(v) }
}

function fmtRelative(iso) {
  const ms = new Date(iso).getTime() - Date.now()
  const days = Math.round(ms / 86400 / 1000)
  if (days === 0) return 'today'
  if (days > 0)   return `in ${days} day${days === 1 ? '' : 's'}`
  const abs = Math.abs(days)
  return `${abs} day${abs === 1 ? '' : 's'} ago`
}

export default function ImmunisationsSection({ patient }) {
  const [state, setState] = useState({ loading: true, error: null, administered: [], due: [], note: null })
  const [showModal, setShowModal] = useState(false)
  const [prefill, setPrefill] = useState(null)

  const load = useCallback(async () => {
    if (!patient?.id) {
      setState({ loading: false, error: null, administered: [], due: [], note: null })
      return
    }
    setState(s => ({ ...s, loading: true, error: null }))
    try {
      const res = await apiFetch(`/api/immunisations?action=overdue&patient_id=${encodeURIComponent(patient.id)}`)
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      const j = await res.json()
      setState({ loading: false, error: null, administered: j.administered || [], due: j.due || [], note: j.note || null })
    } catch (e) {
      setState({ loading: false, error: e.message || String(e), administered: [], due: [], note: null })
    }
  }, [patient?.id])

  useEffect(() => { load() }, [load])

  const { overdueList, dueList } = useMemo(() => {
    const overdueList = (state.due || []).filter(d => d.status === 'overdue')
    const dueList     = (state.due || []).filter(d => d.status === 'due')
    return { overdueList, dueList }
  }, [state.due])

  function openRecord(prefillPayload) {
    setPrefill(prefillPayload || null)
    setShowModal(true)
  }

  async function handleSave(payload) {
    const res = await apiFetch('/api/immunisations', {
      method: 'POST',
      body: JSON.stringify({ action: 'record', immunisation: { ...payload, patient_id: patient.id } }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    await load()
  }

  if (!patient?.id) return null

  return (
    <section style={{ marginTop:'1rem' }}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'.5rem' }}>
        <h3 style={{ margin:0, color:NAVY, fontSize:'1rem', fontWeight:700 }}>Immunisations</h3>
        <button type="button" style={btn} onClick={() => openRecord(null)}>+ Record immunisation</button>
      </div>

      {state.loading && <div style={{ ...card, color:GREY, fontSize:'.875rem' }}>Loading immunisations.</div>}
      {state.error && <div style={{ ...card, color:RED, fontSize:'.875rem' }}>{state.error}</div>}
      {state.note && <div style={{ ...card, color:AMBER, fontSize:'.8125rem' }}>{state.note}</div>}

      {!state.loading && !state.error && (
        <>
          {overdueList.length > 0 && (
            <div style={{ ...card, borderColor:'#FCA5A5', background:'#FEF2F2' }}>
              <div style={{ color:RED, fontWeight:700, fontSize:'.875rem', marginBottom:'.5rem', display:'flex', alignItems:'center', gap:6 }}>
                Overdue
                <span style={{ ...pillBase, background:'#FEE2E2', color:RED }}>{overdueList.length}</span>
              </div>
              {overdueList.map(v => (
                <div key={v.vaccine_code} style={{ display:'flex', justifyContent:'space-between', alignItems:'center', padding:'.4rem 0', borderTop:'1px solid #FECACA' }}>
                  <div>
                    <div style={{ fontWeight:600, fontSize:'.875rem', color:NAVY }}>{v.vaccine_name}</div>
                    <div style={{ fontSize:'.75rem', color:GREY }}>
                      Scheduled at {v.age_description} - {fmtRelative(v.due_at)}
                    </div>
                  </div>
                  <button type="button" style={btnGhost} onClick={() => openRecord({ vaccine_code: v.vaccine_code, vaccine_name: v.vaccine_name, dose_number: v.dose_number })}>
                    Record
                  </button>
                </div>
              ))}
            </div>
          )}

          {dueList.length > 0 && (
            <div style={card}>
              <div style={{ color:AMBER, fontWeight:700, fontSize:'.875rem', marginBottom:'.5rem', display:'flex', alignItems:'center', gap:6 }}>
                Due soon
                <span style={{ ...pillBase, background:'#FEF3C7', color:AMBER }}>{dueList.length}</span>
              </div>
              {dueList.map(v => (
                <div key={v.vaccine_code} style={{ display:'flex', justifyContent:'space-between', alignItems:'center', padding:'.4rem 0', borderTop:'1px solid #F3F4F6' }}>
                  <div>
                    <div style={{ fontWeight:600, fontSize:'.875rem', color:NAVY }}>{v.vaccine_name}</div>
                    <div style={{ fontSize:'.75rem', color:GREY }}>
                      Scheduled at {v.age_description} - {fmtRelative(v.due_at)}
                    </div>
                  </div>
                  <button type="button" style={btnGhost} onClick={() => openRecord({ vaccine_code: v.vaccine_code, vaccine_name: v.vaccine_name, dose_number: v.dose_number })}>
                    Record
                  </button>
                </div>
              ))}
            </div>
          )}

          <div style={card}>
            <div style={{ color:TEAL, fontWeight:700, fontSize:'.875rem', marginBottom:'.5rem' }}>
              Given ({state.administered.length})
            </div>
            {state.administered.length === 0 && (
              <div style={{ color:GREY, fontSize:'.8125rem' }}>No immunisations recorded.</div>
            )}
            {state.administered.length > 0 && (
              <div style={{ overflowX:'auto' }}>
                <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
                  <thead>
                    <tr style={{ textAlign:'left', color:GREY }}>
                      <th style={{ padding:'.3rem .5rem', fontWeight:600 }}>Vaccine</th>
                      <th style={{ padding:'.3rem .5rem', fontWeight:600 }}>Dose</th>
                      <th style={{ padding:'.3rem .5rem', fontWeight:600 }}>Given</th>
                      <th style={{ padding:'.3rem .5rem', fontWeight:600 }}>Batch</th>
                      <th style={{ padding:'.3rem .5rem', fontWeight:600 }}>Source</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.administered.map(row => (
                      <tr key={row.id} style={{ borderTop:'1px solid #F1F5F9' }}>
                        <td style={{ padding:'.4rem .5rem', color:NAVY, fontWeight:600 }}>{row.vaccine_name}</td>
                        <td style={{ padding:'.4rem .5rem' }}>{row.dose_number || '-'}</td>
                        <td style={{ padding:'.4rem .5rem' }}>{fmtDate(row.administered_at)}</td>
                        <td style={{ padding:'.4rem .5rem', color:GREY }}>{row.batch_number || '-'}</td>
                        <td style={{ padding:'.4rem .5rem', color:GREY }}>{row.source}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {showModal && (
        <RecordModal
          prefill={prefill}
          onClose={() => { setShowModal(false); setPrefill(null) }}
          onSave={async (payload) => {
            await handleSave(payload)
            setShowModal(false); setPrefill(null)
          }}
        />
      )}
    </section>
  )
}

function RecordModal({ prefill, onClose, onSave }) {
  const [form, setForm] = useState(() => {
    const today = new Date().toISOString().slice(0, 10)
    return {
      vaccine_code: prefill?.vaccine_code || '',
      vaccine_name: prefill?.vaccine_name || '',
      dose_number: prefill?.dose_number ?? 1,
      administered_at: today,
      site: '',
      batch_number: '',
      expiry_date: '',
      route: 'IM',
      consent_recorded: true,
      adverse_event: false,
      source: 'tere',
      notes: '',
    }
  })
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState(null)

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  function pickCode(code) {
    const v = ALL_VACCINES.find(x => x.code === code)
    if (!v) { set('vaccine_code', code); set('vaccine_name', ''); return }
    setForm(f => ({ ...f, vaccine_code: code, vaccine_name: v.name, dose_number: v.doses }))
  }

  async function submit() {
    setErr(null)
    if (!form.vaccine_code) { setErr('Pick a vaccine'); return }
    if (!form.vaccine_name) { setErr('Vaccine name is required'); return }
    if (!form.administered_at) { setErr('Date given is required'); return }
    setSaving(true)
    try {
      const payload = {
        vaccine_code: form.vaccine_code,
        vaccine_name: form.vaccine_name,
        dose_number: form.dose_number ? Number(form.dose_number) : null,
        administered_at: new Date(form.administered_at).toISOString(),
        site: form.site || null,
        batch_number: form.batch_number || null,
        expiry_date: form.expiry_date || null,
        route: form.route || null,
        consent_recorded: !!form.consent_recorded,
        adverse_event: !!form.adverse_event,
        source: form.source,
        notes: form.notes || null,
      }
      await onSave(payload)
    } catch (e) {
      setErr(e.message || String(e))
      setSaving(false)
    }
  }

  return (
    <div role="dialog" aria-modal="true" style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.45)', zIndex:9999, display:'flex', alignItems:'center', justifyContent:'center', padding:'1rem' }}>
      <div style={{ background:'white', borderRadius:12, width:'min(560px, 100%)', maxHeight:'90vh', overflow:'auto', padding:'1.25rem', fontFamily:FF }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'.75rem' }}>
          <h2 style={{ margin:0, color:TEAL, fontSize:'1.125rem' }}>Record immunisation</h2>
          <button type="button" onClick={onClose} style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:GREY }} aria-label="Close">x</button>
        </div>

        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.75rem' }}>
          <div style={{ gridColumn:'1 / -1' }}>
            <label style={labelS}>Vaccine</label>
            <select value={form.vaccine_code} onChange={e => pickCode(e.target.value)} style={inp}>
              <option value="">Pick from NZ schedule.</option>
              {ALL_VACCINES.map(v => (
                <option key={v.code} value={v.code}>{v.name}</option>
              ))}
              <option value="OTHER">Other (enter manually)</option>
            </select>
          </div>
          {form.vaccine_code === 'OTHER' && (
            <div style={{ gridColumn:'1 / -1' }}>
              <label style={labelS}>Vaccine name</label>
              <input type="text" value={form.vaccine_name} onChange={e => set('vaccine_name', e.target.value)} style={inp} />
            </div>
          )}
          <div>
            <label style={labelS}>Dose number</label>
            <input type="number" min="1" value={form.dose_number} onChange={e => set('dose_number', e.target.value)} style={inp} />
          </div>
          <div>
            <label style={labelS}>Date given</label>
            <input type="date" value={form.administered_at} onChange={e => set('administered_at', e.target.value)} style={inp} />
          </div>
          <div>
            <label style={labelS}>Site</label>
            <input type="text" value={form.site} onChange={e => set('site', e.target.value)} placeholder="Left deltoid" style={inp} />
          </div>
          <div>
            <label style={labelS}>Route</label>
            <select value={form.route} onChange={e => set('route', e.target.value)} style={inp}>
              <option value="IM">IM (intramuscular)</option>
              <option value="SC">SC (subcutaneous)</option>
              <option value="PO">PO (oral)</option>
              <option value="IN">IN (intranasal)</option>
            </select>
          </div>
          <div>
            <label style={labelS}>Batch number</label>
            <input type="text" value={form.batch_number} onChange={e => set('batch_number', e.target.value)} style={inp} />
          </div>
          <div>
            <label style={labelS}>Expiry</label>
            <input type="date" value={form.expiry_date} onChange={e => set('expiry_date', e.target.value)} style={inp} />
          </div>
          <div style={{ gridColumn:'1 / -1' }}>
            <label style={labelS}>Source</label>
            <select value={form.source} onChange={e => set('source', e.target.value)} style={inp}>
              <option value="tere">Administered now (tere)</option>
              <option value="gp_history">GP record (historical import)</option>
              <option value="patient_reported">Patient reported</option>
              <option value="nir">NIR</option>
            </select>
          </div>
          <div style={{ gridColumn:'1 / -1', display:'flex', gap:'1rem', alignItems:'center' }}>
            <label style={{ fontSize:'.8125rem', display:'flex', alignItems:'center', gap:6 }}>
              <input type="checkbox" checked={!!form.consent_recorded} onChange={e => set('consent_recorded', e.target.checked)} />
              Consent recorded
            </label>
            <label style={{ fontSize:'.8125rem', display:'flex', alignItems:'center', gap:6 }}>
              <input type="checkbox" checked={!!form.adverse_event} onChange={e => set('adverse_event', e.target.checked)} />
              Adverse event
            </label>
          </div>
          <div style={{ gridColumn:'1 / -1' }}>
            <label style={labelS}>Notes</label>
            <textarea value={form.notes} onChange={e => set('notes', e.target.value)} rows={2} style={{ ...inp, resize:'vertical' }} />
          </div>
        </div>

        {err && <div style={{ color:RED, fontSize:'.8125rem', marginTop:'.75rem' }}>{err}</div>}

        <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'1rem' }}>
          <button type="button" style={btnCancel} onClick={onClose} disabled={saving}>Cancel</button>
          <button type="button" style={btn} onClick={submit} disabled={saving}>{saving ? 'Saving.' : 'Save'}</button>
        </div>
      </div>
    </div>
  )
}
