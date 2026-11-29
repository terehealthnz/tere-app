// Admin panel: Quarterly PHO capitation claims (GP-PMS Phase 5).
// Backs /api/capitation-claims.
//
// Workflow: pick PHO contract + quarter → Preview → Generate (draft) →
// Approve → Mark invoiced → Mark paid. Each line row preserves the
// per-enrollee snapshot (NHI, concession, days-in-period, pro-rata fraction,
// line amount) so the PHO can't later dispute the enrolled count.
//
// Role model (money movement):
//   read              — admin OR billing_admin
//   generate/approve/
//     invoice/paid/
//     cancel          — admin only (server enforces; this UI is gated by the
//                       outer Admin.jsx `providerIsAdmin` guard already)
//
// NZ financial year: Apr-Jun (Q1), Jul-Sep (Q2), Oct-Dec (Q3), Jan-Mar (Q4).
// Labels follow "Q{n} FY{YY}" where FY{YY} is the year the period ENDS in.
// e.g. Oct-Dec 2026 = Q3 FY27 (fiscal year ends March 2027).

import React, { useEffect, useMemo, useState, useCallback } from 'react'
import { apiFetch } from '../../lib/api'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'

const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
const inp  = { border:'1.5px solid #E2E8F0', borderRadius:6, padding:'7px 10px', fontSize:'.875rem', fontFamily:'Plus Jakarta Sans, sans-serif', outline:'none', width:'100%', boxSizing:'border-box' }
const btn  = { background:TEAL, color:'white', border:'none', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700, fontFamily:'Plus Jakarta Sans, sans-serif' }
const btnGhost = { background:'#F0F9FA', color:TEAL, border:'none', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600, fontFamily:'Plus Jakarta Sans, sans-serif' }
const btnDanger = { background:'#B91C1C', color:'white', border:'none', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700 }
const btnCancel = { background:'white', color:'#374151', border:'1px solid #D1D5DB', padding:'8px 16px', borderRadius:6, cursor:'pointer', fontSize:'.875rem', fontWeight:600 }
const label = { fontSize:'.75rem', color:'#6B7280', display:'block', marginBottom:2 }
const errBox = { color:'#DC2626', fontSize:'.8125rem', padding:'.5rem .75rem', background:'#FEF2F2', borderRadius:6 }

// Status pill colours per spec: draft=grey, approved=blue, invoiced=amber,
// paid=green, cancelled=red-dim.
const STATUS_MAP = {
  draft:     ['Draft',     '#F3F4F6', '#374151'],
  approved:  ['Approved',  '#DBEAFE', '#1E40AF'],
  invoiced:  ['Invoiced',  '#FEF3C7', '#92400E'],
  paid:      ['Paid',      '#D1FAE5', '#065F46'],
  cancelled: ['Cancelled', '#FEE2E2', '#B91C1C'],
}
const pillBase = { fontSize:'.6875rem', fontWeight:700, padding:'2px 8px', borderRadius:99, whiteSpace:'nowrap', display:'inline-block' }
const statusPill = (s) => {
  const [lbl, bg, fg] = STATUS_MAP[s] || [s || '—', '#F3F4F6', '#374151']
  return <span style={{ ...pillBase, background:bg, color:fg }}>{lbl}</span>
}

const fmtDate = (v) => { if (!v) return '—'; try { return new Date(v).toLocaleDateString('en-NZ') } catch { return v } }
const fmtMoney = (v) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return '—'
  return new Intl.NumberFormat('en-NZ', { style:'currency', currency:'NZD', maximumFractionDigits: 2 }).format(n)
}

// ── NZ financial-year quarter maths ─────────────────────────────────────────
// Fiscal year runs Apr 1 → Mar 31. Quarter definitions (fiscal year ends in
// the second calendar year for Q1-Q3, and in the same year for Q4):
//   Q1  Apr-Jun of year Y     — fiscal year FY(Y+1)
//   Q2  Jul-Sep of year Y     — fiscal year FY(Y+1)
//   Q3  Oct-Dec of year Y     — fiscal year FY(Y+1)
//   Q4  Jan-Mar of year Y     — fiscal year FY(Y)     (ends March of Y)
//
// period_end is EXCLUSIVE (schema convention): first day of the next quarter.
function fyLabel(year, quarter) {
  // Return "Q{n} FY{YY}" using the YEAR the fiscal period ENDS in.
  // Q1-Q3 Y → FY(Y+1); Q4 Y → FY(Y).
  const endYear = quarter === 4 ? year : year + 1
  const yy = String(endYear).slice(-2)
  return `Q${quarter} FY${yy}`
}
function quarterBounds(year, quarter) {
  // Returns { period_start (inclusive, ISO date), period_end (exclusive, ISO date) }
  const pad = (n) => String(n).padStart(2, '0')
  if (quarter === 1) return { period_start: `${year}-04-01`, period_end: `${year}-07-01` }
  if (quarter === 2) return { period_start: `${year}-07-01`, period_end: `${year}-10-01` }
  if (quarter === 3) return { period_start: `${year}-10-01`, period_end: `${year + 1}-01-01` }
  // Q4 — Jan-Mar of the SAME calendar year.
  return { period_start: `${year}-01-01`, period_end: `${year}-04-01` }
}
function currentNzFiscalQuarter(d = new Date()) {
  const month = d.getUTCMonth() + 1 // 1-12
  const yr = d.getUTCFullYear()
  if (month >= 4 && month <= 6)  return { year: yr, quarter: 1 }
  if (month >= 7 && month <= 9)  return { year: yr, quarter: 2 }
  if (month >= 10 && month <= 12) return { year: yr, quarter: 3 }
  // Jan-Mar — Q4 of the same calendar year under our FY(Y) convention.
  return { year: yr, quarter: 4 }
}
function offsetQuarter({ year, quarter }, delta) {
  // Walk the quarter sequence. Q1(2026) → Q2(2026) → Q3(2026) → Q4(2026) → Q1(2027).
  // delta can be negative. Quarter arithmetic is modulo 4 in the Q1..Q4 cycle.
  let total = year * 4 + (quarter - 1) + delta
  const y = Math.floor(total / 4)
  const q = (total % 4 + 4) % 4 + 1
  return { year: y, quarter: q }
}
function buildQuarterOptions() {
  // 4 past + current + 2 future (newest first). Spec says "last 4 quarters +
  // next 2 quarters"; current quarter is included in the list.
  const cur = currentNzFiscalQuarter()
  const opts = []
  for (let d = 2; d >= -4; d--) {
    const q = offsetQuarter(cur, d)
    const bounds = quarterBounds(q.year, q.quarter)
    opts.push({
      key: `${q.year}-${q.quarter}`,
      label: `${fyLabel(q.year, q.quarter)} · ${bounds.period_start} to ${bounds.period_end}`,
      year: q.year,
      quarter: q.quarter,
      ...bounds,
      is_current: d === 0,
    })
  }
  return opts
}

// ── Modal primitives ────────────────────────────────────────────────────────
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

// ── Generate modal ──────────────────────────────────────────────────────────
function GenerateModal({ contracts, onClose, onCreated }) {
  const qOpts = useMemo(() => buildQuarterOptions(), [])
  const [contractId, setContractId] = useState(contracts[0]?.id || '')
  const [qKey, setQKey] = useState(qOpts.find(o => o.is_current)?.key || qOpts[0]?.key)
  const selectedQ = qOpts.find(o => o.key === qKey) || qOpts[0]

  const [preview, setPreview] = useState(null)  // { enrolled_count, total_amount, sample_lines, ... }
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const selectedContract = contracts.find(c => c.id === contractId)
  const capEnabled = !!selectedContract?.capitation_enabled && Number(selectedContract?.capitation_rate_per_quarter) > 0

  async function doPreview() {
    if (!contractId || !selectedQ) return
    setBusy(true); setErr(''); setPreview(null)
    try {
      const r = await apiFetch('/api/capitation-claims?action=preview_generate', {
        method:'POST',
        body: JSON.stringify({
          pho_contract_id: contractId,
          period_start: selectedQ.period_start,
          period_end:   selectedQ.period_end,
        }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setPreview(data)
    } catch (e) { setErr(e.message) }
    setBusy(false)
  }

  async function doGenerate() {
    if (!preview) return
    setBusy(true); setErr('')
    try {
      const r = await apiFetch('/api/capitation-claims?action=generate', {
        method:'POST',
        body: JSON.stringify({
          pho_contract_id: contractId,
          period_start: selectedQ.period_start,
          period_end:   selectedQ.period_end,
          period_label: fyLabel(selectedQ.year, selectedQ.quarter),
        }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      onCreated?.(data.claim)
      onClose?.()
    } catch (e) { setErr(e.message) }
    setBusy(false)
  }

  return (
    <Modal onClose={onClose} width={760} disabled={busy}>
      <ModalHeader title="Generate capitation claim" onClose={onClose} disabled={busy} />
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.75rem', marginBottom:'1rem' }}>
        <div>
          <label style={label}>PHO contract</label>
          <select style={inp} value={contractId} onChange={e => { setContractId(e.target.value); setPreview(null) }}>
            <option value="">— select —</option>
            {contracts.map(c => (
              <option key={c.id} value={c.id} disabled={!c.capitation_enabled || !c.capitation_rate_per_quarter}>
                {c.name}{(!c.capitation_enabled || !c.capitation_rate_per_quarter) ? ' (capitation not enabled)' : ''}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label style={label}>Quarter</label>
          <select style={inp} value={qKey} onChange={e => { setQKey(e.target.value); setPreview(null) }}>
            {qOpts.map(o => (
              <option key={o.key} value={o.key}>{o.label}{o.is_current ? ' · current' : ''}</option>
            ))}
          </select>
        </div>
      </div>
      {selectedContract && (
        <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'.75rem' }}>
          Rate per quarter: <b style={{ color:NAVY }}>{fmtMoney(selectedContract.capitation_rate_per_quarter)}</b>
          {!capEnabled && <span style={{ color:'#B91C1C', marginLeft:8 }}>⚠ capitation disabled on this contract</span>}
        </div>
      )}
      {err && <div style={errBox}>{err}</div>}

      {!preview && (
        <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'1rem' }}>
          <button onClick={onClose} disabled={busy} style={btnCancel}>Cancel</button>
          <button onClick={doPreview} disabled={busy || !contractId || !capEnabled} style={{ ...btn, opacity:(busy || !contractId || !capEnabled) ? 0.6 : 1 }}>{busy ? 'Previewing…' : 'Preview'}</button>
        </div>
      )}

      {preview && (
        <>
          <div style={{ background:'#F0F9FA', border:'1px solid #D4EEF0', borderRadius:8, padding:'.75rem 1rem', marginBottom:'.75rem', display:'grid', gridTemplateColumns:'repeat(3, 1fr)', gap:'.5rem' }}>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', textTransform:'uppercase', fontWeight:700 }}>Enrolled</div>
              <div style={{ fontSize:'1.25rem', fontWeight:700, color:NAVY }}>{preview.enrolled_count}</div>
            </div>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', textTransform:'uppercase', fontWeight:700 }}>Days in quarter</div>
              <div style={{ fontSize:'1.25rem', fontWeight:700, color:NAVY }}>{preview.days_in_quarter}</div>
            </div>
            <div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', textTransform:'uppercase', fontWeight:700 }}>Total amount</div>
              <div style={{ fontSize:'1.25rem', fontWeight:700, color:TEAL }}>{fmtMoney(preview.total_amount)}</div>
            </div>
          </div>
          <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:4 }}>First {preview.sample_lines.length} enrollees (of {preview.enrolled_count})</div>
          <div style={{ border:'1px solid #E2E8F0', borderRadius:8, overflow:'auto', maxHeight:260 }}>
            <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.75rem' }}>
              <thead>
                <tr style={{ background:'#F8FAFC' }}>
                  {['Patient','NHI','Concession','Days','Pro-rata','Amount'].map(h =>
                    <th key={h} style={{ textAlign:'left', padding:'6px 10px', color:NAVY, fontWeight:700, whiteSpace:'nowrap', borderBottom:'1px solid #E2E8F0' }}>{h}</th>
                  )}
                </tr>
              </thead>
              <tbody>
                {preview.sample_lines.map((l, i) => (
                  <tr key={i} style={{ borderBottom:'1px solid #F3F4F6' }}>
                    <td style={{ padding:'6px 10px', color:NAVY, fontWeight:600 }}>{l.patient ? `${l.patient.first_name} ${l.patient.last_name}` : '—'}</td>
                    <td style={{ padding:'6px 10px', fontFamily:'monospace', color:'#374151' }}>{l.patient?.nhi || '—'}</td>
                    <td style={{ padding:'6px 10px', color:'#374151' }}>{l.concession_type || '—'}</td>
                    <td style={{ padding:'6px 10px', color:'#374151' }}>{l.days_in_period}</td>
                    <td style={{ padding:'6px 10px', color:'#374151' }}>{l.pro_rata_fraction}</td>
                    <td style={{ padding:'6px 10px', color:NAVY, fontWeight:600 }}>{fmtMoney(l.line_amount)}</td>
                  </tr>
                ))}
                {preview.sample_lines.length === 0 && (
                  <tr><td colSpan={6} style={{ padding:'1rem', textAlign:'center', color:'#9CA3AF' }}>No enrollees match this period</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'1rem' }}>
            <button onClick={onClose} disabled={busy} style={btnCancel}>Cancel</button>
            <button onClick={() => setPreview(null)} disabled={busy} style={btnGhost}>← Change period</button>
            <button onClick={doGenerate} disabled={busy || preview.enrolled_count === 0} style={{ ...btn, opacity:(busy || preview.enrolled_count === 0) ? 0.6 : 1 }}>
              {busy ? 'Generating…' : `Generate draft claim (${preview.enrolled_count} enrollees)`}
            </button>
          </div>
        </>
      )}
    </Modal>
  )
}

// ── Invoice modal ───────────────────────────────────────────────────────────
function InvoiceModal({ claim, onClose, onSaved }) {
  const [invoiceNumber, setInvoiceNumber] = useState(claim.invoice_number || '')
  const [pdfUrl, setPdfUrl] = useState(claim.invoice_pdf_url || '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function submit() {
    setBusy(true); setErr('')
    try {
      const r = await apiFetch('/api/capitation-claims?action=mark_invoiced', {
        method:'POST',
        body: JSON.stringify({ id: claim.id, invoice_number: invoiceNumber.trim(), invoice_pdf_url: pdfUrl.trim() || null }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      onSaved?.(data.claim); onClose?.()
    } catch (e) { setErr(e.message) }
    setBusy(false)
  }

  return (
    <Modal onClose={onClose} width={520} disabled={busy}>
      <ModalHeader title="Mark invoiced" onClose={onClose} disabled={busy} />
      <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'.75rem' }}>
        Record the invoice sent to <b>{claim.pho_contract?.name}</b> for <b>{claim.period_label || `${claim.period_start} → ${claim.period_end}`}</b>.
      </div>
      <div style={{ marginBottom:'.75rem' }}>
        <label style={label}>Invoice number *</label>
        <input autoFocus style={inp} value={invoiceNumber} onChange={e => setInvoiceNumber(e.target.value)} placeholder="e.g. TERE-CAP-2027Q1" />
      </div>
      <div style={{ marginBottom:'.75rem' }}>
        <label style={label}>Invoice PDF URL (optional)</label>
        <input style={inp} value={pdfUrl} onChange={e => setPdfUrl(e.target.value)} placeholder="https://..." />
        <div style={{ fontSize:'.6875rem', color:'#9CA3AF', marginTop:4 }}>Paste from Tere's invoicing system. Upload UI is future work.</div>
      </div>
      {err && <div style={errBox}>{err}</div>}
      <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'1rem' }}>
        <button onClick={onClose} disabled={busy} style={btnCancel}>Cancel</button>
        <button onClick={submit} disabled={busy || !invoiceNumber.trim()} style={{ ...btn, opacity:(busy || !invoiceNumber.trim()) ? 0.6 : 1 }}>{busy ? 'Saving…' : 'Confirm invoiced'}</button>
      </div>
    </Modal>
  )
}

// ── Paid modal ──────────────────────────────────────────────────────────────
function PaidModal({ claim, onClose, onSaved }) {
  const [paidAmount, setPaidAmount] = useState(String(claim.computed_amount ?? ''))
  const [paidAt, setPaidAt] = useState(new Date().toISOString().slice(0, 10))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function submit() {
    setBusy(true); setErr('')
    try {
      const amt = Number(paidAmount)
      if (!Number.isFinite(amt) || amt < 0) throw new Error('Enter a non-negative amount')
      const r = await apiFetch('/api/capitation-claims?action=mark_paid', {
        method:'POST',
        body: JSON.stringify({ id: claim.id, paid_amount: amt, paid_at: paidAt ? new Date(paidAt).toISOString() : undefined }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      onSaved?.(data.claim); onClose?.()
    } catch (e) { setErr(e.message) }
    setBusy(false)
  }

  return (
    <Modal onClose={onClose} width={480} disabled={busy}>
      <ModalHeader title="Mark paid" onClose={onClose} disabled={busy} />
      <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'.75rem' }}>
        Record PHO payment for <b>{claim.pho_contract?.name}</b> — <b>{claim.period_label || `${claim.period_start} → ${claim.period_end}`}</b>.
      </div>
      <div style={{ marginBottom:'.75rem' }}>
        <label style={label}>Paid amount (NZD) *</label>
        <input autoFocus type="number" step="0.01" min="0" style={inp} value={paidAmount} onChange={e => setPaidAmount(e.target.value)} />
        <div style={{ fontSize:'.6875rem', color:'#9CA3AF', marginTop:4 }}>Computed amount: {fmtMoney(claim.computed_amount)}. May differ if PHO adjusted the roll.</div>
      </div>
      <div style={{ marginBottom:'.75rem' }}>
        <label style={label}>Paid on</label>
        <input type="date" style={inp} value={paidAt} onChange={e => setPaidAt(e.target.value)} />
      </div>
      {err && <div style={errBox}>{err}</div>}
      <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'1rem' }}>
        <button onClick={onClose} disabled={busy} style={btnCancel}>Cancel</button>
        <button onClick={submit} disabled={busy || !paidAmount} style={{ ...btn, opacity:(busy || !paidAmount) ? 0.6 : 1 }}>{busy ? 'Saving…' : 'Confirm paid'}</button>
      </div>
    </Modal>
  )
}

// ── Cancel modal ────────────────────────────────────────────────────────────
function CancelModal({ claim, onClose, onSaved }) {
  const [confirmText, setConfirmText] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function submit() {
    setBusy(true); setErr('')
    try {
      const r = await apiFetch(`/api/capitation-claims?action=cancel&id=${encodeURIComponent(claim.id)}`, {
        method:'POST',
        body: JSON.stringify({ reason: reason.trim() || null }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      onSaved?.(data.claim); onClose?.()
    } catch (e) { setErr(e.message) }
    setBusy(false)
  }

  return (
    <Modal onClose={onClose} width={480} disabled={busy}>
      <ModalHeader title="Cancel claim" onClose={onClose} disabled={busy} />
      <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', color:'#991B1B', padding:'.625rem .875rem', borderRadius:6, marginBottom:'.75rem', fontSize:'.8125rem' }}>
        ⚠ Cancellation is a terminal transition. A new draft claim can be generated for the same period afterward.
      </div>
      <div style={{ marginBottom:'.75rem' }}>
        <label style={label}>Reason (optional, logged to audit trail)</label>
        <textarea style={{ ...inp, minHeight:60, fontFamily:'inherit' }} value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. Incorrect PHO contract selected" />
      </div>
      <div style={{ marginBottom:'.75rem' }}>
        <label style={label}>Type <code style={{ background:'#F3F4F6', padding:'1px 6px', borderRadius:4 }}>cancel</code> to confirm</label>
        <input autoFocus style={inp} value={confirmText} onChange={e => setConfirmText(e.target.value)} />
      </div>
      {err && <div style={errBox}>{err}</div>}
      <div style={{ display:'flex', justifyContent:'flex-end', gap:'.5rem', marginTop:'1rem' }}>
        <button onClick={onClose} disabled={busy} style={btnCancel}>Back</button>
        <button onClick={submit} disabled={busy || confirmText !== 'cancel'} style={{ ...btnDanger, opacity:(busy || confirmText !== 'cancel') ? 0.6 : 1 }}>{busy ? 'Cancelling…' : 'Cancel claim'}</button>
      </div>
    </Modal>
  )
}

// ── Detail modal (all claim_lines + CSV export) ────────────────────────────
function DetailModal({ claim, onClose, onChanged }) {
  const [state, setState] = useState({ loading:true, err:'', lines:[], lineCount:0 })

  const load = useCallback(async () => {
    setState(s => ({ ...s, loading:true, err:'' }))
    try {
      const r = await apiFetch(`/api/capitation-claims?action=get&id=${encodeURIComponent(claim.id)}`)
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setState({ loading:false, err:'', lines: data.lines || [], lineCount: data.line_count || 0 })
    } catch (e) { setState({ loading:false, err: e.message, lines: [], lineCount: 0 }) }
  }, [claim.id])

  useEffect(() => { load() }, [load])

  function exportCsv() {
    // Full-page nav so the browser handles the streamed download natively;
    // apiFetch is unused here because the response is a text/csv attachment.
    const a = document.createElement('a')
    a.href = `/api/capitation-claims?action=export_csv&id=${encodeURIComponent(claim.id)}`
    a.download = `tere-capitation-${claim.pho_contract?.slug || 'claim'}-${claim.period_start}.csv`
    document.body.appendChild(a); a.click(); a.remove()
  }

  return (
    <Modal onClose={onClose} width={960}>
      <ModalHeader title={`Claim · ${claim.pho_contract?.name || '—'} · ${claim.period_label || `${claim.period_start} → ${claim.period_end}`}`} onClose={onClose} />
      <div style={{ display:'grid', gridTemplateColumns:'repeat(4, 1fr)', gap:'.5rem', marginBottom:'1rem', background:'#F8FAFC', padding:'.75rem', borderRadius:8, border:'1px solid #E2E8F0' }}>
        <div>
          <div style={{ fontSize:'.6875rem', color:'#6B7280', textTransform:'uppercase', fontWeight:700 }}>Status</div>
          <div style={{ marginTop:4 }}>{statusPill(claim.status)}</div>
        </div>
        <div>
          <div style={{ fontSize:'.6875rem', color:'#6B7280', textTransform:'uppercase', fontWeight:700 }}>Enrolled</div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:NAVY }}>{claim.enrolled_count}</div>
        </div>
        <div>
          <div style={{ fontSize:'.6875rem', color:'#6B7280', textTransform:'uppercase', fontWeight:700 }}>Rate / quarter</div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:NAVY }}>{fmtMoney(claim.rate_per_quarter)}</div>
        </div>
        <div>
          <div style={{ fontSize:'.6875rem', color:'#6B7280', textTransform:'uppercase', fontWeight:700 }}>Computed</div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:TEAL }}>{fmtMoney(claim.computed_amount)}</div>
        </div>
      </div>
      {(claim.invoice_number || claim.paid_amount) && (
        <div style={{ display:'grid', gridTemplateColumns:'repeat(3, 1fr)', gap:'.5rem', marginBottom:'1rem', fontSize:'.8125rem' }}>
          {claim.invoice_number && <div><span style={{ color:'#6B7280' }}>Invoice #</span> <b style={{ color:NAVY }}>{claim.invoice_number}</b></div>}
          {claim.invoiced_at && <div><span style={{ color:'#6B7280' }}>Invoiced</span> <b style={{ color:NAVY }}>{fmtDate(claim.invoiced_at)}</b></div>}
          {claim.paid_amount != null && <div><span style={{ color:'#6B7280' }}>Paid</span> <b style={{ color:NAVY }}>{fmtMoney(claim.paid_amount)}</b> {claim.paid_at && <span style={{ color:'#6B7280' }}>on {fmtDate(claim.paid_at)}</span>}</div>}
          {claim.invoice_pdf_url && <div style={{ gridColumn:'span 3' }}><a href={claim.invoice_pdf_url} target="_blank" rel="noopener noreferrer" style={{ color:TEAL, fontWeight:700, textDecoration:'none' }}>📄 View invoice PDF ↗</a></div>}
        </div>
      )}

      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'.5rem' }}>
        <div style={{ fontSize:'.875rem', fontWeight:700, color:NAVY }}>Enrollee roll · {state.lineCount}</div>
        <button onClick={exportCsv} style={btnGhost}>⬇ Export CSV (watermarked)</button>
      </div>
      {state.err && <div style={errBox}>{state.err}</div>}
      <div style={{ border:'1px solid #E2E8F0', borderRadius:8, overflow:'auto', maxHeight:420 }}>
        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.75rem', minWidth:760 }}>
          <thead>
            <tr style={{ background:'#F8FAFC', position:'sticky', top:0 }}>
              {['Patient','NHI','Concession','Enrolled','Ended','Days','Pro-rata','Amount'].map(h =>
                <th key={h} style={{ textAlign:'left', padding:'6px 10px', color:NAVY, fontWeight:700, whiteSpace:'nowrap', borderBottom:'1px solid #E2E8F0' }}>{h}</th>
              )}
            </tr>
          </thead>
          <tbody>
            {state.loading && <tr><td colSpan={8} style={{ padding:'1.5rem', textAlign:'center', color:'#9CA3AF' }}>Loading…</td></tr>}
            {!state.loading && state.lines.length === 0 && (
              <tr><td colSpan={8} style={{ padding:'1.5rem', textAlign:'center', color:'#9CA3AF' }}>No lines on this claim</td></tr>
            )}
            {!state.loading && state.lines.map(l => (
              <tr key={l.id} style={{ borderBottom:'1px solid #F3F4F6' }}>
                <td style={{ padding:'6px 10px', color:NAVY, fontWeight:600, whiteSpace:'nowrap' }}>{l.patient ? `${l.patient.first_name} ${l.patient.last_name}` : '—'}</td>
                <td style={{ padding:'6px 10px', fontFamily:'monospace', color:'#374151' }}>{l.patient_nhi || l.patient?.nhi || '—'}</td>
                <td style={{ padding:'6px 10px', color:'#374151' }}>{l.concession_type || '—'}</td>
                <td style={{ padding:'6px 10px', color:'#374151', whiteSpace:'nowrap' }}>{fmtDate(l.enrolment_start_date)}</td>
                <td style={{ padding:'6px 10px', color:'#374151', whiteSpace:'nowrap' }}>{l.enrolment_end_date ? fmtDate(l.enrolment_end_date) : <span style={{ color:'#9CA3AF' }}>active</span>}</td>
                <td style={{ padding:'6px 10px', color:'#374151' }}>{l.days_in_period}</td>
                <td style={{ padding:'6px 10px', color:'#374151' }}>{l.pro_rata_fraction}</td>
                <td style={{ padding:'6px 10px', color:NAVY, fontWeight:600, whiteSpace:'nowrap' }}>{fmtMoney(l.line_amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Modal>
  )
}

// ── Main panel ──────────────────────────────────────────────────────────────
export default function CapitationPanel() {
  const [claims, setClaims] = useState([])
  const [totals, setTotals] = useState(null)
  const [contracts, setContracts] = useState([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  const [contractFilter, setContractFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')

  const [showGen, setShowGen] = useState(false)
  const [detailFor, setDetailFor] = useState(null)
  const [invoiceFor, setInvoiceFor] = useState(null)
  const [paidFor, setPaidFor] = useState(null)
  const [cancelFor, setCancelFor] = useState(null)
  const [rowBusy, setRowBusy] = useState(null)  // id of row that's processing

  const load = useCallback(async () => {
    setLoading(true); setErr('')
    try {
      const qs = new URLSearchParams({ action:'list' })
      if (contractFilter) qs.set('pho_contract_id', contractFilter)
      if (statusFilter)   qs.set('status', statusFilter)
      const r = await apiFetch(`/api/capitation-claims?${qs.toString()}`)
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setClaims(data.claims || [])
      setTotals(data.totals || null)
    } catch (e) { setErr(e.message); setClaims([]); setTotals(null) }
    setLoading(false)
  }, [contractFilter, statusFilter])

  useEffect(() => {
    const t = setTimeout(() => load(), 100)
    return () => clearTimeout(t)
  }, [load])

  useEffect(() => {
    ;(async () => {
      try {
        const r = await apiFetch('/api/capitation-claims?action=list_contracts')
        const data = await r.json().catch(() => ({}))
        if (r.ok) setContracts(data.contracts || [])
      } catch {/* non-fatal */}
    })()
  }, [])

  async function doApprove(claim) {
    if (!window.confirm(`Approve this claim? Status will move to "approved" and lock the enrolment roll.`)) return
    setRowBusy(claim.id); setErr('')
    try {
      const r = await apiFetch(`/api/capitation-claims?action=approve&id=${encodeURIComponent(claim.id)}`, { method:'POST', body: JSON.stringify({}) })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
      setClaims(cs => cs.map(c => c.id === claim.id ? data.claim : c))
    } catch (e) { setErr(e.message) }
    setRowBusy(null)
  }

  function replaceClaim(updated) {
    setClaims(cs => cs.map(c => c.id === updated.id ? updated : c))
  }
  function addClaim(created) {
    load()  // simplest — refresh so grouping + totals + ordering are consistent.
    // (keeps "created" arg as explicit seam if we later want an optimistic insert)
    void created
  }

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1.25rem', flexWrap:'wrap', gap:'.75rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:NAVY, marginBottom:'.25rem' }}>💰 Capitation claims</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Quarterly PHO payment ledger — audit trail for the enrolled roll</div>
        </div>
        <div style={{ display:'flex', gap:'.5rem', flexWrap:'wrap' }}>
          <button onClick={() => setShowGen(true)} style={btn}>+ Generate claim</button>
          <button onClick={load} style={btnGhost}>↻</button>
        </div>
      </div>

      {totals && (
        <div style={{ display:'grid', gridTemplateColumns:'repeat(4, 1fr)', gap:'.5rem', marginBottom:'1rem' }}>
          {[
            ['Draft',     totals.draft_amount,     '#F3F4F6', '#374151'],
            ['Approved',  totals.approved_amount,  '#DBEAFE', '#1E40AF'],
            ['Invoiced',  totals.invoiced_amount,  '#FEF3C7', '#92400E'],
            ['Paid',      totals.paid_amount,      '#D1FAE5', '#065F46'],
          ].map(([lbl, v, bg, fg]) => (
            <div key={lbl} style={{ background:bg, borderRadius:8, padding:'.625rem .75rem' }}>
              <div style={{ fontSize:'.6875rem', color:fg, textTransform:'uppercase', fontWeight:700, opacity:.75 }}>{lbl} {totals.year}</div>
              <div style={{ fontSize:'1.125rem', fontWeight:700, color:fg }}>{fmtMoney(v)}</div>
            </div>
          ))}
        </div>
      )}
      {totals && (
        <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'1rem' }}>
          Outstanding (approved + invoiced, unpaid): <b style={{ color:NAVY }}>{fmtMoney(totals.outstanding_amount)}</b>
        </div>
      )}

      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.625rem', marginBottom:'1rem' }}>
        <select style={inp} value={contractFilter} onChange={e => setContractFilter(e.target.value)}>
          <option value="">All PHO contracts</option>
          {contracts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select style={inp} value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
          <option value="">All statuses</option>
          {Object.entries(STATUS_MAP).map(([v, [lbl]]) => <option key={v} value={v}>{lbl}</option>)}
        </select>
      </div>

      {err && <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', color:'#991B1B', padding:'.625rem .875rem', borderRadius:6, marginBottom:'1rem', fontSize:'.8125rem' }}>⚠ {err}</div>}

      <div style={{ overflow:'auto', border:'1px solid #E2E8F0', borderRadius:8 }}>
        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem', minWidth:1000 }}>
          <thead>
            <tr style={{ background:'#F8FAFC' }}>
              {['PHO contract','Period','Enrolled','Amount','Status','Invoiced','Paid','Actions'].map(h =>
                <th key={h} style={{ textAlign:'left', padding:'8px 10px', color:NAVY, fontWeight:700, whiteSpace:'nowrap', borderBottom:'1px solid #E2E8F0' }}>{h}</th>
              )}
            </tr>
          </thead>
          <tbody>
            {loading && Array.from({ length:4 }).map((_, i) => (
              <tr key={`sk${i}`}>{Array.from({ length:8 }).map((__, j) =>
                <td key={j} style={{ padding:'10px' }}><div style={{ background:'#F3F4F6', height:14, borderRadius:4 }} /></td>
              )}</tr>
            ))}
            {!loading && claims.length === 0 && (
              <tr><td colSpan={8} style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>No claims yet. Click "+ Generate claim" to create the first one.</td></tr>
            )}
            {!loading && claims.map(c => {
              const td = { padding:'8px 10px', whiteSpace:'nowrap' }
              const busy = rowBusy === c.id
              return (
                <tr key={c.id} style={{ borderBottom:'1px solid #F3F4F6', opacity: busy ? 0.6 : 1 }}>
                  <td style={{ ...td, fontWeight:600, color:NAVY, whiteSpace:'normal' }}>{c.pho_contract?.name || '—'}</td>
                  <td style={td}>{c.period_label || `${c.period_start} → ${c.period_end}`}</td>
                  <td style={td}>{c.enrolled_count}</td>
                  <td style={{ ...td, fontWeight:600, color:NAVY }}>{fmtMoney(c.computed_amount)}</td>
                  <td style={td}>{statusPill(c.status)}</td>
                  <td style={td}>{c.invoice_number ? <span style={{ fontFamily:'monospace', color:'#374151' }}>{c.invoice_number}</span> : <span style={{ color:'#9CA3AF' }}>—</span>}</td>
                  <td style={td}>{c.paid_amount != null ? fmtMoney(c.paid_amount) : <span style={{ color:'#9CA3AF' }}>—</span>}</td>
                  <td style={td}>
                    <button onClick={() => setDetailFor(c)} style={{ background:'#F0F9FA', color:TEAL, border:'none', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.75rem', fontWeight:600, marginRight:4 }}>Details</button>
                    {c.status === 'draft' && <button disabled={busy} onClick={() => doApprove(c)} style={{ background:'#DBEAFE', color:'#1E40AF', border:'none', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.75rem', fontWeight:700, marginRight:4 }}>Approve</button>}
                    {c.status === 'approved' && <button disabled={busy} onClick={() => setInvoiceFor(c)} style={{ background:'#FEF3C7', color:'#92400E', border:'none', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.75rem', fontWeight:700, marginRight:4 }}>Mark invoiced</button>}
                    {c.status === 'invoiced' && <button disabled={busy} onClick={() => setPaidFor(c)} style={{ background:'#D1FAE5', color:'#065F46', border:'none', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.75rem', fontWeight:700, marginRight:4 }}>Mark paid</button>}
                    {!['paid','cancelled'].includes(c.status) && <button disabled={busy} onClick={() => setCancelFor(c)} style={{ background:'#FEE2E2', color:'#B91C1C', border:'none', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.75rem', fontWeight:600 }}>Cancel</button>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {showGen     && <GenerateModal contracts={contracts} onClose={() => setShowGen(false)} onCreated={addClaim} />}
      {detailFor   && <DetailModal   claim={detailFor}  onClose={() => setDetailFor(null)} onChanged={replaceClaim} />}
      {invoiceFor  && <InvoiceModal  claim={invoiceFor} onClose={() => setInvoiceFor(null)} onSaved={replaceClaim} />}
      {paidFor     && <PaidModal     claim={paidFor}    onClose={() => setPaidFor(null)}    onSaved={replaceClaim} />}
      {cancelFor   && <CancelModal   claim={cancelFor}  onClose={() => setCancelFor(null)}  onSaved={replaceClaim} />}
    </div>
  )
}
