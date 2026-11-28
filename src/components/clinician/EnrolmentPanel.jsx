// Admin panel: Patient GP enrolments. Backs /api/admin-enrolment.
// Endpoints: GET ?action=list|get|export, POST (create) / ?action=bulk_import,
// PATCH ?id=X. Guarded server-side with guardProvider + is_admin|is_billing_admin.
// PHO list hits /api/admin-enrolment?action=list_pho_contracts — no existing
// list_contracts action on /api/pho-rural, so a sibling admin action is the
// most RESTful fit. If the parallel endpoint uses another path, change
// PHO_LIST_PATH only.
import React, { useEffect, useState, useCallback, useRef } from 'react'
import { apiFetch } from '../../lib/api'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const PHO_LIST_PATH = '/api/admin-enrolment?action=list_pho_contracts'

const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
const inp  = { border:'1.5px solid #E2E8F0', borderRadius:6, padding:'7px 10px', fontSize:'.875rem', fontFamily:'Plus Jakarta Sans, sans-serif', outline:'none', width:'100%', boxSizing:'border-box' }
const btn  = { background:TEAL, color:'white', border:'none', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700, fontFamily:'Plus Jakarta Sans, sans-serif' }
const btnGhost = { background:'#F0F9FA', color:TEAL, border:'none', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600, fontFamily:'Plus Jakarta Sans, sans-serif' }
const btnCancel = { background:'white', color:'#374151', border:'1px solid #D1D5DB', padding:'8px 16px', borderRadius:6, cursor:'pointer', fontSize:'.875rem', fontWeight:600 }
const label = { fontSize:'.75rem', color:'#6B7280', display:'block', marginBottom:2 }
const errBox = { color:'#DC2626', fontSize:'.8125rem', padding:'.5rem .75rem', background:'#FEF2F2', borderRadius:6 }

// value → [label, bg, fg]. Drives dropdowns + pill colours.
const STATUS_MAP = {
  active:          ['Active',          '#D1FAE5','#065F46'],
  pending:         ['Pending',         '#FEF3C7','#92400E'],
  transferred_out: ['Transferred out', '#E0E7FF','#3730A3'],
  deceased:        ['Deceased',        '#F3F4F6','#374151'],
  inactive:        ['Inactive',        '#FEE2E2','#991B1B'],
}
const STATUS_OPTS = Object.entries(STATUS_MAP).map(([v, [label]]) => ({ v, label }))
const CONCESSION_OPTS = [
  ['', '— none —'], ['none','None'], ['csc','CSC'], ['huhc','HUHC'], ['csc_huhc','CSC + HUHC'],
  ['under_14_free','Under 14 (free)'], ['under_6_free','Under 6 (free)'],
  ['youth_18_free','Youth <18 (free)'], ['quintile5_vlca','Quintile 5 VLCA'],
].map(([v, label]) => ({ v, label }))
const pillBase = { fontSize:'.6875rem', fontWeight:700, padding:'2px 8px', borderRadius:99, whiteSpace:'nowrap' }
const statusPill = (s) => {
  const [label, bg, fg] = STATUS_MAP[s] || [s || '—', '#F3F4F6', '#374151']
  return <span style={{ ...pillBase, background:bg, color:fg }}>{label}</span>
}
const concessionPill = (c) => {
  if (!c || c === 'none') return <span style={{ color:'#9CA3AF', fontSize:'.75rem' }}>—</span>
  return <span style={{ ...pillBase, background:'#EDE9FE', color:'#5B21B6' }}>{CONCESSION_OPTS.find(o => o.v === c)?.label || c}</span>
}
const fmtDate = (v) => { if (!v) return '—'; try { return new Date(v).toLocaleDateString('en-NZ') } catch { return v } }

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

// Live patient lookup — NHI exact match first, falls back to name search.
// Used inside new/edit modal. Debounced 300ms so admins typing an NHI don't
// fire one request per keystroke.
function PatientPicker({ value, onPick }) {
  const [q, setQ] = useState('')
  const [results, setResults] = useState([])
  const [busy, setBusy] = useState(false)
  const timer = useRef(null)

  useEffect(() => {
    if (!q || q.length < 2) { setResults([]); return }
    clearTimeout(timer.current)
    timer.current = setTimeout(async () => {
      setBusy(true)
      try {
        const qs = new URLSearchParams({ search: q, limit:'10' })
        const r = await apiFetch(`/api/patients?${qs.toString()}`)
        if (r.ok) {
          const { patients } = await r.json()
          setResults(patients || [])
        }
      } catch {}
      setBusy(false)
    }, 300)
    return () => clearTimeout(timer.current)
  }, [q])

  if (value) {
    return (
      <div style={{ background:'#F0F9FA', border:'1px solid #D4EEF0', borderRadius:6, padding:'.5rem .75rem', display:'flex', justifyContent:'space-between', alignItems:'center' }}>
        <div>
          <div style={{ fontWeight:700, color:NAVY, fontSize:'.875rem' }}>{value.first_name} {value.last_name}</div>
          <div style={{ fontSize:'.75rem', color:'#6B7280' }}>NHI: {value.nhi || '—'} · DOB {fmtDate(value.dob || value.date_of_birth)}</div>
        </div>
        <button onClick={() => onPick(null)} style={{ background:'none', border:'none', color:TEAL, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>Change</button>
      </div>
    )
  }

  return (
    <div>
      <input style={inp} placeholder="Search by name or NHI…" value={q} onChange={e => setQ(e.target.value)} autoFocus />
      {busy && <div style={{ fontSize:'.75rem', color:'#9CA3AF', marginTop:4 }}>Searching…</div>}
      {results.length > 0 && (
        <div style={{ border:'1px solid #E2E8F0', borderRadius:6, marginTop:6, maxHeight:220, overflow:'auto' }}>
          {results.map(p => (
            <button key={p.id} onClick={() => onPick(p)} style={{ display:'block', width:'100%', textAlign:'left', background:'white', border:'none', padding:'.5rem .75rem', cursor:'pointer', borderBottom:'1px solid #F3F4F6', fontSize:'.8125rem' }}
              onMouseEnter={e => e.currentTarget.style.background='#F8FAFC'}
              onMouseLeave={e => e.currentTarget.style.background='white'}>
              <div style={{ fontWeight:700, color:NAVY }}>{p.first_name} {p.last_name}</div>
              <div style={{ color:'#6B7280' }}>NHI {p.nhi || '—'} · DOB {fmtDate(p.dob || p.date_of_birth)}</div>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function EnrolmentForm({ initial, phos, providers, onCancel, onSave, saving, error }) {
  const [form, setForm] = useState(() => ({
    patient:              initial?.patient || null,
    patient_id:           initial?.patient_id || null,
    pho_contract_id:      initial?.pho_contract_id || '',
    nominated_provider_id: initial?.nominated_provider_id || '',
    enrolment_date:       initial?.enrolment_date || new Date().toISOString().slice(0,10),
    enrolment_status:     initial?.enrolment_status || 'active',
    concession_type:      initial?.concession_type || '',
    last_cert_date:       initial?.last_cert_date || '',
    next_review_date:     initial?.next_review_date || '',
    notes:                initial?.notes || '',
  }))
  const isEdit = !!initial?.id
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))

  function submit() {
    const payload = {
      patient_id:            form.patient?.id || form.patient_id,
      pho_contract_id:       form.pho_contract_id || null,
      nominated_provider_id: form.nominated_provider_id || null,
      enrolment_date:        form.enrolment_date || null,
      enrolment_status:      form.enrolment_status,
      concession_type:       form.concession_type || null,
      last_cert_date:        form.last_cert_date || null,
      next_review_date:      form.next_review_date || null,
      notes:                 form.notes?.trim() || null,
    }
    onSave(payload)
  }

  return (
    <div style={{ display:'grid', gap:'.625rem' }}>
      {!isEdit && (
        <div>
          <label style={label}>Patient *</label>
          <PatientPicker value={form.patient} onPick={p => setForm(f => ({ ...f, patient: p, patient_id: p?.id || null }))} />
        </div>
      )}
      {isEdit && initial?.patient && (
        <div style={{ background:'#F8FAFC', padding:'.5rem .75rem', borderRadius:6, border:'1px solid #E2E8F0' }}>
          <div style={{ fontWeight:700, color:NAVY, fontSize:'.875rem' }}>{initial.patient.first_name} {initial.patient.last_name}</div>
          <div style={{ fontSize:'.75rem', color:'#6B7280' }}>NHI {initial.patient.nhi || '—'} · DOB {fmtDate(initial.patient.dob)}</div>
        </div>
      )}
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.625rem' }}>
        <div>
          <label style={label}>PHO contract</label>
          <select style={inp} value={form.pho_contract_id} onChange={e => set('pho_contract_id', e.target.value)}>
            <option value="">— private-pay (no PHO) —</option>
            {phos.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        <div>
          <label style={label}>Nominated GP</label>
          <select style={inp} value={form.nominated_provider_id} onChange={e => set('nominated_provider_id', e.target.value)}>
            <option value="">— assign later —</option>
            {providers.map(p => <option key={p.id} value={p.id}>{p.first_name} {p.last_name}{p.credential ? ` · ${p.credential}` : ''}</option>)}
          </select>
        </div>
      </div>
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr', gap:'.625rem' }}>
        <div>
          <label style={label}>Enrolment date</label>
          <input type="date" style={inp} value={form.enrolment_date} onChange={e => set('enrolment_date', e.target.value)} />
        </div>
        <div>
          <label style={label}>Status</label>
          <select style={inp} value={form.enrolment_status} onChange={e => set('enrolment_status', e.target.value)}>
            {STATUS_OPTS.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
          </select>
        </div>
        <div>
          <label style={label}>Concession</label>
          <select style={inp} value={form.concession_type} onChange={e => set('concession_type', e.target.value)}>
            {CONCESSION_OPTS.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
          </select>
        </div>
      </div>
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.625rem' }}>
        <div>
          <label style={label}>Last cert date</label>
          <input type="date" style={inp} value={form.last_cert_date} onChange={e => set('last_cert_date', e.target.value)} />
        </div>
        <div>
          <label style={label}>Next review date</label>
          <input type="date" style={inp} value={form.next_review_date} onChange={e => set('next_review_date', e.target.value)} />
        </div>
      </div>
      <div>
        <label style={label}>Notes</label>
        <textarea style={{ ...inp, minHeight:70, fontFamily:'inherit' }} value={form.notes} onChange={e => set('notes', e.target.value)} />
      </div>
      {error && <div style={errBox}>{error}</div>}
      <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end', marginTop:'.5rem' }}>
        <button onClick={onCancel} disabled={saving} style={btnCancel}>Cancel</button>
        <button onClick={submit} disabled={saving || (!isEdit && !form.patient_id)} style={{ ...btn, padding:'8px 16px', fontSize:'.875rem', opacity:saving ? 0.6 : 1 }}>{saving ? 'Saving…' : (isEdit ? 'Save changes' : 'Create enrolment')}</button>
      </div>
    </div>
  )
}

function HistoryModal({ patient, onClose }) {
  const [rows, setRows] = useState(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const r = await apiFetch(`/api/admin-enrolment?action=get&patient_id=${encodeURIComponent(patient.id)}&history=1`)
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const data = await r.json()
        if (!cancelled) setRows(data.enrolments || data.history || [])
      } catch (e) { if (!cancelled) setErr(e.message) }
    })()
    return () => { cancelled = true }
  }, [patient.id])

  const row = (k, v) => v ? <><span style={{ color:'#6B7280' }}>{k}</span><span>{v}</span></> : null
  return (
    <Modal onClose={onClose} width={720}>
      <ModalHeader title={`Enrolment history · ${patient.first_name} ${patient.last_name}`} onClose={onClose} />
      {err && <div style={errBox}>{err}</div>}
      {!rows && !err && <div style={{ textAlign:'center', color:'#9CA3AF', padding:'1.5rem' }}>Loading…</div>}
      {rows?.length === 0 && <div style={{ textAlign:'center', color:'#9CA3AF', padding:'1.5rem' }}>No enrolment history</div>}
      {rows?.length > 0 && (
        <div style={{ display:'flex', flexDirection:'column', gap:'.5rem' }}>
          {rows.map(r => (
            <div key={r.id} style={{ background:'#F8FAFC', borderRadius:8, padding:'.75rem 1rem', border:'1px solid #E2E8F0' }}>
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:4, gap:'.5rem', flexWrap:'wrap' }}>
                <div style={{ fontWeight:700, color:NAVY, fontSize:'.875rem' }}>{fmtDate(r.enrolment_date)}</div>
                {statusPill(r.enrolment_status)}
              </div>
              <div style={{ fontSize:'.8125rem', color:'#374151', display:'grid', gridTemplateColumns:'auto 1fr', gap:'.25rem .75rem' }}>
                {row('PHO', r.pho_contract?.name)}
                {row('GP', r.nominated_provider && `${r.nominated_provider.first_name} ${r.nominated_provider.last_name}`)}
                {row('Concession', r.concession_type && (CONCESSION_OPTS.find(o => o.v === r.concession_type)?.label || r.concession_type))}
                {row('From', r.transferred_from_practice)}
                {row('To', r.transferred_to_practice)}
                {row('Notes', r.notes)}
              </div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  )
}

function BulkImportModal({ onClose, onImported }) {
  const [file, setFile] = useState(null)
  const [preview, setPreview] = useState(null)   // { header, rows }
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null)
  const [err, setErr] = useState('')

  async function pick(ev) {
    const f = ev.target.files?.[0]
    if (!f) return
    setFile(f)
    setErr('')
    try {
      const text = await f.text()
      const lines = text.trim().split(/\r?\n/).filter(Boolean)
      if (lines.length < 2) { setErr('CSV needs a header row + at least one data row'); return }
      const header = lines[0].split(',').map(h => h.trim())
      const rows = lines.slice(1, 11).map(line => line.split(',').map(c => c.trim().replace(/^"|"$/g,'')))
      setPreview({ header, rows, total: lines.length - 1, raw: text })
    } catch (e) { setErr(e.message) }
  }

  async function doImport() {
    if (!preview?.raw) return
    setBusy(true); setErr('')
    try {
      const r = await apiFetch('/api/admin-enrolment?action=bulk_import', {
        method:'POST',
        body: JSON.stringify({ csv: preview.raw }),
      })
      const data = await r.json()
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setResult(data)
      onImported?.()
    } catch (e) { setErr(e.message) }
    setBusy(false)
  }

  return (
    <Modal onClose={onClose} width={720} disabled={busy}>
      <ModalHeader title="Bulk import enrolments (CSV)" onClose={onClose} disabled={busy} />
      <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'1rem', lineHeight:1.5 }}>
        Columns required: <code style={{ background:'#F3F4F6', padding:'1px 6px', borderRadius:4 }}>NHI, concession_type, enrolment_date, pho_contract_slug, nominated_provider_email</code>.
        Patients are matched by NHI; any prior active enrolment is auto-closed.
      </div>
      <input type="file" accept=".csv,text/csv" onChange={pick} disabled={busy} style={{ marginBottom:'1rem' }} />
      {preview && (
        <div style={{ background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:6, padding:'.75rem', marginBottom:'1rem', overflow:'auto' }}>
          <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:6 }}>Preview · first {preview.rows.length} of {preview.total} rows</div>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.75rem' }}>
            <thead>
              <tr>{preview.header.map((h,i) => <th key={i} style={{ textAlign:'left', padding:'4px 8px', borderBottom:'1px solid #E2E8F0', color:NAVY, whiteSpace:'nowrap' }}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {preview.rows.map((row, i) => (
                <tr key={i}>{row.map((c, j) => <td key={j} style={{ padding:'4px 8px', borderBottom:'1px solid #F3F4F6', whiteSpace:'nowrap' }}>{c}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {err && <div style={{ color:'#DC2626', fontSize:'.8125rem', padding:'.5rem .75rem', background:'#FEF2F2', borderRadius:6, marginBottom:'.75rem' }}>{err}</div>}
      {result && (
        <div style={{ background:'#F0FDF4', border:'1px solid #86EFAC', borderRadius:6, padding:'.75rem 1rem', marginBottom:'.75rem', fontSize:'.8125rem' }}>
          <div style={{ color:'#065F46', fontWeight:700 }}>✓ Imported {result.imported ?? 0} · skipped {result.skipped ?? 0}</div>
          {result.errors?.length > 0 && (
            <ul style={{ marginTop:6, marginLeft:'1rem', color:'#92400E' }}>
              {result.errors.slice(0, 20).map((e, i) => <li key={i}>Row {e.row}: {e.reason}</li>)}
              {result.errors.length > 20 && <li>…and {result.errors.length - 20} more</li>}
            </ul>
          )}
        </div>
      )}
      <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem' }}>
        <button onClick={onClose} disabled={busy} style={btnCancel}>{result ? 'Close' : 'Cancel'}</button>
        {!result && <button onClick={doImport} disabled={busy || !preview} style={{ ...btn, padding:'8px 16px', fontSize:'.875rem', opacity:busy ? 0.6 : 1 }}>{busy ? 'Importing…' : 'Import'}</button>}
      </div>
    </Modal>
  )
}

export default function EnrolmentPanel() {
  const [list, setList] = useState([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const perPage = 50
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('active')
  const [phoFilter, setPhoFilter] = useState('')

  const [phos, setPhos] = useState([])
  const [providers, setProviders] = useState([])

  const [showNew, setShowNew] = useState(false)
  const [editing, setEditing] = useState(null)       // enrolment row
  const [transferFor, setTransferFor] = useState(null) // { enrolment, destination }
  const [historyFor, setHistoryFor] = useState(null) // patient object
  const [showImport, setShowImport] = useState(false)

  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState('')

  const load = useCallback(async () => {
    setLoading(true); setErr('')
    try {
      const qs = new URLSearchParams({ action:'list', page:String(page), per_page:String(perPage) })
      if (statusFilter)             qs.set('status', statusFilter)
      if (phoFilter)                qs.set('pho_contract_id', phoFilter)
      if (search.trim())            qs.set('search', search.trim())
      const r = await apiFetch(`/api/admin-enrolment?${qs.toString()}`)
      if (!r.ok) {
        const body = await r.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${r.status}`)
      }
      const data = await r.json()
      setList(data.enrolments || [])
      setTotal(data.total ?? (data.enrolments?.length || 0))
    } catch (e) {
      setErr(e.message)
      setList([])
    }
    setLoading(false)
  }, [search, statusFilter, phoFilter, page])

  // Debounce search → single refresh, not one per keystroke.
  useEffect(() => {
    const t = setTimeout(() => load(), 250)
    return () => clearTimeout(t)
  }, [load])

  // One-shot load of PHO contracts + active providers for dropdowns.
  useEffect(() => {
    ;(async () => {
      try {
        const [phoR, provR] = await Promise.all([
          apiFetch(PHO_LIST_PATH),
          apiFetch('/api/providers?filter=admin-manage'),
        ])
        if (phoR.ok) {
          const d = await phoR.json()
          setPhos(d.pho_contracts || d.contracts || [])
        }
        if (provR.ok) {
          const d = await provR.json()
          setProviders((d.providers || []).filter(p => p.is_active && p.is_provider))
        }
      } catch {/* non-fatal; selects just empty */}
    })()
  }, [])

  async function save(payload) {
    setSaving(true); setSaveErr('')
    try {
      const isEdit = !!editing?.id
      const url = isEdit ? `/api/admin-enrolment?id=${encodeURIComponent(editing.id)}` : '/api/admin-enrolment'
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

  async function doTransfer() {
    if (!transferFor) return
    const dest = (transferFor.destination || '').trim()
    if (!dest) { alert('Enter the practice this patient is transferring to.'); return }
    setSaving(true); setSaveErr('')
    try {
      const r = await apiFetch(`/api/admin-enrolment?id=${encodeURIComponent(transferFor.enrolment.id)}`, {
        method:'PATCH',
        body: JSON.stringify({ enrolment_status:'transferred_out', transferred_to_practice: dest }),
      })
      if (!r.ok) {
        const d = await r.json().catch(() => ({}))
        throw new Error(d.error || `HTTP ${r.status}`)
      }
      setTransferFor(null)
      await load()
    } catch (e) { setSaveErr(e.message) }
    setSaving(false)
  }

  function exportCsv() {
    const qs = new URLSearchParams({ action:'export', format:'csv' })
    if (statusFilter)  qs.set('status', statusFilter)
    if (phoFilter)     qs.set('pho_contract_id', phoFilter)
    if (search.trim()) qs.set('search', search.trim())
    // Full-page nav so the browser handles the streamed download natively;
    // apiFetch returns a Response but a CSV download is cleaner via <a>.
    const a = document.createElement('a')
    a.href = `/api/admin-enrolment?${qs.toString()}`
    a.download = `tere-enrolments-${new Date().toISOString().slice(0,10)}.csv`
    document.body.appendChild(a); a.click(); a.remove()
  }

  const totalPages = Math.max(1, Math.ceil(total / perPage))
  const showingFrom = total === 0 ? 0 : (page - 1) * perPage + 1
  const showingTo = Math.min(page * perPage, total)

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1.25rem', flexWrap:'wrap', gap:'.75rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:NAVY, marginBottom:'.25rem' }}>Patient enrolments</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>GP enrolees, PHO contracts, CSC/HUHC concessions</div>
        </div>
        <div style={{ display:'flex', gap:'.5rem', flexWrap:'wrap' }}>
          <button onClick={() => { setSaveErr(''); setShowNew(true) }} style={btn}>+ New enrolment</button>
          <button onClick={() => setShowImport(true)} style={btnGhost}>⬆ Bulk import CSV</button>
          <button onClick={exportCsv} style={btnGhost}>⬇ Export CSV</button>
          <button onClick={load} style={btnGhost}>↻</button>
        </div>
      </div>

      <div style={{ display:'grid', gridTemplateColumns:'2fr 1fr 1fr', gap:'.625rem', marginBottom:'1rem' }}>
        <input placeholder="Search name or NHI…" style={inp} value={search} onChange={e => { setPage(1); setSearch(e.target.value) }} />
        <select style={inp} value={statusFilter} onChange={e => { setPage(1); setStatusFilter(e.target.value) }}>
          <option value="">All statuses</option>
          {STATUS_OPTS.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
        </select>
        <select style={inp} value={phoFilter} onChange={e => { setPage(1); setPhoFilter(e.target.value) }}>
          <option value="">All PHOs</option>
          <option value="__private__">Private-pay (no PHO)</option>
          {phos.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>

      {err && <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', color:'#991B1B', padding:'.625rem .875rem', borderRadius:6, marginBottom:'1rem', fontSize:'.8125rem' }}>⚠ {err}</div>}

      <div style={{ overflow:'auto', border:'1px solid #E2E8F0', borderRadius:8 }}>
        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem', minWidth:900 }}>
          <thead>
            <tr style={{ background:'#F8FAFC' }}>
              {['Patient','NHI','DOB','Enrolled','Status','Concession','PHO','Nominated GP','Last cert','Actions'].map(h =>
                <th key={h} style={{ textAlign:'left', padding:'8px 10px', color:NAVY, fontWeight:700, whiteSpace:'nowrap', borderBottom:'1px solid #E2E8F0' }}>{h}</th>
              )}
            </tr>
          </thead>
          <tbody>
            {loading && Array.from({ length:5 }).map((_, i) => (
              <tr key={`sk${i}`}>{Array.from({ length:10 }).map((__, j) =>
                <td key={j} style={{ padding:'10px' }}><div style={{ background:'#F3F4F6', height:14, borderRadius:4 }} /></td>
              )}</tr>
            ))}
            {!loading && list.length === 0 && (
              <tr><td colSpan={10} style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>No enrolments yet. Click "+ New enrolment" to begin.</td></tr>
            )}
            {!loading && list.map(r => {
              const td = { padding:'8px 10px', whiteSpace:'nowrap' }
              return (
                <tr key={r.id} style={{ borderBottom:'1px solid #F3F4F6' }}>
                  <td style={{ ...td, fontWeight:600, color:NAVY }}>{r.patient?.first_name} {r.patient?.last_name}</td>
                  <td style={{ ...td, fontFamily:'monospace', color:'#374151' }}>{r.patient?.nhi || '—'}</td>
                  <td style={td}>{fmtDate(r.patient?.dob)}</td>
                  <td style={td}>{fmtDate(r.enrolment_date)}</td>
                  <td style={td}>{statusPill(r.enrolment_status)}</td>
                  <td style={td}>{concessionPill(r.concession_type)}</td>
                  <td style={{ ...td, whiteSpace:'normal', color:'#374151' }}>{r.pho_contract?.name || <span style={{ color:'#9CA3AF' }}>Private</span>}</td>
                  <td style={{ ...td, color:'#374151' }}>{r.nominated_provider ? `${r.nominated_provider.first_name} ${r.nominated_provider.last_name}` : <span style={{ color:'#9CA3AF' }}>Unassigned</span>}</td>
                  <td style={td}>{fmtDate(r.last_cert_date)}</td>
                  <td style={td}>
                    <button onClick={() => { setSaveErr(''); setEditing(r) }} style={{ background:'#F0F9FA', color:TEAL, border:'none', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.75rem', fontWeight:600, marginRight:4 }}>Edit</button>
                    <button onClick={() => setHistoryFor(r.patient)} disabled={!r.patient} style={{ background:'#EEF2FF', color:'#3730A3', border:'none', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.75rem', fontWeight:600 }}>History</button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {total > perPage && (
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginTop:'.75rem', fontSize:'.8125rem', color:'#6B7280' }}>
          <div>Showing {showingFrom}–{showingTo} of {total}</div>
          <div style={{ display:'flex', gap:'.375rem' }}>
            <button onClick={() => setPage(p => Math.max(1, p-1))} disabled={page <= 1} style={{ ...btnGhost, opacity: page <= 1 ? 0.5 : 1 }}>‹ Prev</button>
            <span style={{ padding:'6px 10px' }}>Page {page} of {totalPages}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p+1))} disabled={page >= totalPages} style={{ ...btnGhost, opacity: page >= totalPages ? 0.5 : 1 }}>Next ›</button>
          </div>
        </div>
      )}

      {showNew && (
        <Modal onClose={() => !saving && setShowNew(false)} disabled={saving}>
          <ModalHeader title="New enrolment" onClose={() => setShowNew(false)} disabled={saving} />
          <EnrolmentForm initial={null} phos={phos} providers={providers} saving={saving} error={saveErr} onCancel={() => setShowNew(false)} onSave={save} />
        </Modal>
      )}

      {editing && (
        <Modal onClose={() => !saving && setEditing(null)} disabled={saving}>
          <ModalHeader title={`Edit enrolment · ${editing.patient?.first_name} ${editing.patient?.last_name}`} onClose={() => setEditing(null)} disabled={saving} />
          <EnrolmentForm initial={editing} phos={phos} providers={providers} saving={saving} error={saveErr} onCancel={() => setEditing(null)} onSave={save} />
          <div style={{ marginTop:'1rem', paddingTop:'1rem', borderTop:'1px solid #E2E8F0' }}>
            <button onClick={() => setTransferFor({ enrolment: editing, destination:'' })} disabled={saving || editing.enrolment_status === 'transferred_out'}
              style={{ background:'#FEF3C7', color:'#92400E', border:'none', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700 }}>
              → Transfer out to another practice
            </button>
          </div>
        </Modal>
      )}

      {transferFor && (
        <Modal onClose={() => !saving && setTransferFor(null)} width={460} disabled={saving}>
          <ModalHeader title="Transfer out" onClose={() => setTransferFor(null)} disabled={saving} />
          <div style={{ fontSize:'.875rem', color:'#374151', marginBottom:'.75rem' }}>
            Record where <b>{transferFor.enrolment.patient?.first_name} {transferFor.enrolment.patient?.last_name}</b> is transferring to. Status will be set to <code>transferred_out</code>.
          </div>
          <label style={label}>Destination practice (free text)</label>
          <input autoFocus style={inp} placeholder="e.g. Renwick Medical Centre" value={transferFor.destination} onChange={e => setTransferFor(t => ({ ...t, destination: e.target.value }))} />
          {saveErr && <div style={{ color:'#DC2626', fontSize:'.8125rem', marginTop:'.5rem' }}>{saveErr}</div>}
          <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'1rem' }}>
            <button onClick={() => setTransferFor(null)} disabled={saving} style={btnCancel}>Cancel</button>
            <button onClick={doTransfer} disabled={saving || !transferFor.destination.trim()} style={{ ...btn, padding:'8px 16px', fontSize:'.875rem', opacity:saving ? 0.6 : 1 }}>{saving ? 'Saving…' : 'Confirm transfer'}</button>
          </div>
        </Modal>
      )}

      {historyFor && <HistoryModal patient={historyFor} onClose={() => setHistoryFor(null)} />}
      {showImport && <BulkImportModal onClose={() => setShowImport(false)} onImported={load} />}
    </div>
  )
}
