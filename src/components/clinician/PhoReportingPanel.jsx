// Admin panel: GP-PMS PHO quarterly reporting (Phase 5).
//
// Backs /api/pho-quarterly-reports. Admin + billing_admin can preview +
// export; only is_admin can generate (snapshot). The snapshot is the
// auditable artefact — numbers freeze into JSONB so a PHO query 3 weeks
// later reproduces exactly what was submitted.
//
// Layout mirrors EnrolmentPanel + RecallCampaignsPanel conventions:
// top-of-card picker row, collapsible preview sections, past-reports
// table below.

import React, { useEffect, useState, useCallback, useMemo } from 'react'
import { apiFetch } from '../../lib/api'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'

const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
const inp  = { border:'1.5px solid #E2E8F0', borderRadius:6, padding:'7px 10px', fontSize:'.875rem', fontFamily:'Plus Jakarta Sans, sans-serif', outline:'none', width:'100%', boxSizing:'border-box' }
const btn  = { background:TEAL, color:'white', border:'none', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700, fontFamily:'Plus Jakarta Sans, sans-serif' }
const btnGhost = { background:'#F0F9FA', color:TEAL, border:'none', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600, fontFamily:'Plus Jakarta Sans, sans-serif' }
const btnPrimary = { background:'#065F46', color:'white', border:'none', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700 }
const label = { fontSize:'.75rem', color:'#6B7280', display:'block', marginBottom:2 }
const errBox = { color:'#DC2626', fontSize:'.8125rem', padding:'.5rem .75rem', background:'#FEF2F2', borderRadius:6 }
const successBox = { color:'#065F46', fontSize:'.8125rem', padding:'.5rem .75rem', background:'#D1FAE5', borderRadius:6 }

const CONCESSION_LABEL = {
  none: 'None',
  csc: 'CSC',
  huhc: 'HUHC',
  csc_huhc: 'CSC + HUHC',
  under_14_free: 'Under 14 (free)',
  under_6_free: 'Under 6 (free)',
  youth_18_free: 'Youth <18 (free)',
  quintile5_vlca: 'Quintile 5 VLCA',
}
const CAMPAIGN_TYPE_LABEL = {
  immunisation: 'Immunisation',
  screening: 'Screening',
  chronic_review: 'Chronic review',
  medication_review: 'Medication review',
  follow_up: 'Follow-up',
  other: 'Other',
}
const CONDITION_LABEL = {
  diabetes_t2: 'Diabetes T2',
  diabetes_t1: 'Diabetes T1',
  hypertension: 'Hypertension',
  cvd: 'CVD',
  copd: 'COPD',
  asthma: 'Asthma',
  ckd: 'CKD',
  warfarin: 'Warfarin',
  mental_health: 'Mental health',
  gout: 'Gout',
  heart_failure: 'Heart failure',
  atrial_fib: 'Atrial fibrillation',
  chronic_pain: 'Chronic pain',
  other: 'Other',
}

function fmtDate(v) { if (!v) return '—'; try { return new Date(v).toLocaleDateString('en-NZ') } catch { return v } }
function fmtDateTime(v) { if (!v) return '—'; try { return new Date(v).toLocaleString('en-NZ') } catch { return v } }
function pct(v) { if (v == null) return '—'; return `${(v * 100).toFixed(1)}%` }

// ── NZ financial quarter helpers ────────────────────────────────────────────
// NZ FY runs Apr-Mar. Each quarter is a half-open interval [start, end)
// so `enrolment_date < period_end` captures the full final day.
//   Q1 = Apr-Jun · Q2 = Jul-Sep · Q3 = Oct-Dec · Q4 = Jan-Mar
// Quarter label embeds the FY by calendar-year-of-FY-end, matching the
// server's periodLabel() in _pho-quarterly-reports.js.
function buildQuarterOptions() {
  const out = []
  const today = new Date()
  // Figure out current NZ FY (FY end = next 31 March from today).
  const fyEnd = today.getUTCMonth() >= 3 ? today.getUTCFullYear() + 1 : today.getUTCFullYear()
  // Emit the previous 8 quarters + current + 1 upcoming, newest first.
  for (let offsetFY = 1; offsetFY >= -1; offsetFY--) {
    const thisFyEnd = fyEnd - offsetFY
    const fyStartYear = thisFyEnd - 1
    const quarters = [
      { label:`FY${String(thisFyEnd).slice(-2)} Q1`, startMonth: 3, startYear: fyStartYear,  endMonth: 6, endYear: fyStartYear  },
      { label:`FY${String(thisFyEnd).slice(-2)} Q2`, startMonth: 6, startYear: fyStartYear,  endMonth: 9, endYear: fyStartYear  },
      { label:`FY${String(thisFyEnd).slice(-2)} Q3`, startMonth: 9, startYear: fyStartYear,  endMonth: 0, endYear: fyStartYear + 1 },
      { label:`FY${String(thisFyEnd).slice(-2)} Q4`, startMonth: 0, startYear: fyStartYear + 1, endMonth: 3, endYear: fyStartYear + 1 },
    ]
    for (const q of quarters) {
      const periodStart = `${q.startYear}-${String(q.startMonth + 1).padStart(2, '0')}-01`
      const periodEnd   = `${q.endYear}-${String(q.endMonth + 1).padStart(2, '0')}-01`
      out.push({ value: `${periodStart}|${periodEnd}`, label: q.label, periodStart, periodEnd })
    }
  }
  return out.reverse() // newest first
}

const Section = ({ title, defaultOpen = true, children, right = null }) => {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div style={{ background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, marginBottom:'.75rem' }}>
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', padding:'.625rem .875rem', cursor:'pointer' }}
           onClick={() => setOpen(o => !o)}>
        <div style={{ fontSize:'.9375rem', fontWeight:700, color:NAVY }}>{open ? '▾' : '▸'} {title}</div>
        <div onClick={e => e.stopPropagation()}>{right}</div>
      </div>
      {open && <div style={{ padding:'.25rem .875rem 1rem' }}>{children}</div>}
    </div>
  )
}

const StatCard = ({ label, value, sub }) => (
  <div style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:8, padding:'.75rem 1rem', minWidth:120, flex:'1 1 150px' }}>
    <div style={{ fontSize:'.6875rem', color:'#6B7280', textTransform:'uppercase', fontWeight:700, letterSpacing:.4, marginBottom:4 }}>{label}</div>
    <div style={{ fontSize:'1.5rem', fontWeight:700, color:NAVY }}>{value ?? '—'}</div>
    {sub && <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:2 }}>{sub}</div>}
  </div>
)

function MiniTable({ rows, cols }) {
  return (
    <div style={{ overflow:'auto', border:'1px solid #E2E8F0', borderRadius:6, background:'white' }}>
      <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
        <thead>
          <tr style={{ background:'#F8FAFC' }}>
            {cols.map(c => <th key={c.k} style={{ textAlign:c.align || 'left', padding:'8px 10px', color:NAVY, fontWeight:700, borderBottom:'1px solid #E2E8F0', whiteSpace:'nowrap' }}>{c.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && <tr><td colSpan={cols.length} style={{ textAlign:'center', padding:'1rem', color:'#9CA3AF' }}>—</td></tr>}
          {rows.map((r, i) => (
            <tr key={i} style={{ borderBottom:'1px solid #F3F4F6' }}>
              {cols.map(c => <td key={c.k} style={{ padding:'8px 10px', textAlign:c.align || 'left', whiteSpace:'nowrap' }}>{c.render ? c.render(r[c.k], r) : (r[c.k] ?? '—')}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function PreviewSections({ payload }) {
  if (!payload) return null
  const er   = payload.enrolment_roll   || {}
  const ltc  = payload.ltc_reviews      || {}
  const recs = payload.recall_campaigns || []

  const concessionRows = Object.entries(er.concession_mix || {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => ({ concession: CONCESSION_LABEL[k] || k, count: v }))
  const ageRows = Object.entries(er.age_bands || {})
    .map(([k, v]) => ({ band: k, count: v }))
  const conditionRows = Object.entries(ltc.by_condition || {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => ({ condition: CONDITION_LABEL[k] || k, count: v }))
  const recallRows = recs.map(c => ({
    name: c.name,
    campaign_type: CAMPAIGN_TYPE_LABEL[c.campaign_type] || c.campaign_type,
    fired_at: fmtDateTime(c.fired_at),
    sent_count: c.sent_count,
    responded_count: c.responded_count,
    booked_count: c.booked_count,
    response_rate: pct(c.response_rate),
    booking_rate: pct(c.booking_rate),
  }))

  return (
    <div>
      <Section title={`Enrolment roll · ${payload.pho_contract?.name || ''}`}>
        <div style={{ display:'flex', gap:'.5rem', flexWrap:'wrap', marginBottom:'.75rem' }}>
          <StatCard label="Active at period end" value={er.active_at_period_end} />
          <StatCard label="Joined during period" value={er.joined_during_period} />
          <StatCard label="Left during period"  value={er.left_during_period} />
          <StatCard label="Net change"          value={er.net_change} sub={er.net_change >= 0 ? '↑ growing' : '↓ shrinking'} />
        </div>
      </Section>

      <Section title="Recall campaigns" defaultOpen={false}>
        <MiniTable
          rows={recallRows}
          cols={[
            { k:'name',            label:'Campaign' },
            { k:'campaign_type',   label:'Type' },
            { k:'fired_at',        label:'Fired' },
            { k:'sent_count',      label:'Sent',      align:'right' },
            { k:'responded_count', label:'Responded', align:'right' },
            { k:'booked_count',    label:'Booked',    align:'right' },
            { k:'response_rate',   label:'Response %', align:'right' },
            { k:'booking_rate',    label:'Booking %',  align:'right' },
          ]}
        />
      </Section>

      <Section title="LTC reviews" defaultOpen={false}>
        <div style={{ display:'flex', gap:'.5rem', flexWrap:'wrap', marginBottom:'.75rem' }}>
          <StatCard label="Active plans at period end"     value={ltc.active_plans_at_period_end} />
          <StatCard label="Reviews completed in period"    value={ltc.reviews_completed_during_period} />
          <StatCard label="Overdue at period end"          value={ltc.overdue_at_period_end} />
          <StatCard label="Completion rate"                value={pct(ltc.completion_rate)} sub="completed / (completed + overdue)" />
        </div>
        <MiniTable
          rows={conditionRows}
          cols={[
            { k:'condition', label:'Condition (top 10 active)' },
            { k:'count',     label:'Patients', align:'right' },
          ]}
        />
      </Section>

      <Section title="Demographics (at period end)" defaultOpen={false}>
        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'1rem' }}>
          <div>
            <div style={{ fontSize:'.75rem', color:'#6B7280', fontWeight:700, marginBottom:4 }}>CONCESSION MIX</div>
            <MiniTable
              rows={concessionRows}
              cols={[
                { k:'concession', label:'Concession' },
                { k:'count',      label:'Patients', align:'right' },
              ]}
            />
          </div>
          <div>
            <div style={{ fontSize:'.75rem', color:'#6B7280', fontWeight:700, marginBottom:4 }}>AGE BANDS</div>
            <MiniTable
              rows={ageRows}
              cols={[
                { k:'band',  label:'Band' },
                { k:'count', label:'Patients', align:'right' },
              ]}
            />
          </div>
        </div>
      </Section>
    </div>
  )
}

export default function PhoReportingPanel() {
  const quarterOptions = useMemo(() => buildQuarterOptions(), [])
  const [phos, setPhos] = useState([])
  const [phoId, setPhoId] = useState('')
  // Default to the most recent fully-completed quarter (second entry — first is upcoming/current).
  const [quarterKey, setQuarterKey] = useState(quarterOptions[1]?.value || quarterOptions[0]?.value || '')

  const [preview, setPreview] = useState(null)        // { payload }
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [previewErr, setPreviewErr] = useState('')

  const [generating, setGenerating] = useState(false)
  const [generated, setGenerated] = useState(null)    // { id, period_label, generated_at }
  const [generateErr, setGenerateErr] = useState('')

  const [reports, setReports] = useState([])
  const [reportsErr, setReportsErr] = useState('')
  const [viewing, setViewing] = useState(null)        // { payload, meta }
  const [viewingErr, setViewingErr] = useState('')

  const isAdmin = sessionStorage.getItem('providerIsAdmin') === 'true'

  const loadPhos = useCallback(async () => {
    try {
      const r = await apiFetch('/api/pho-quarterly-reports?action=list_pho_contracts')
      if (r.ok) {
        const d = await r.json()
        setPhos(d.pho_contracts || [])
        if (!phoId && (d.pho_contracts || []).length) setPhoId(d.pho_contracts[0].id)
      }
    } catch {}
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const loadReports = useCallback(async () => {
    setReportsErr('')
    try {
      const r = await apiFetch('/api/pho-quarterly-reports?action=list')
      if (!r.ok) {
        const b = await r.json().catch(() => ({}))
        throw new Error(b.error || `HTTP ${r.status}`)
      }
      const d = await r.json()
      setReports(d.reports || [])
    } catch (e) { setReportsErr(e.message) }
  }, [])

  useEffect(() => { loadPhos(); loadReports() }, [loadPhos, loadReports])

  const currentQuarter = useMemo(
    () => quarterOptions.find(q => q.value === quarterKey) || null,
    [quarterKey, quarterOptions]
  )

  async function doPreview() {
    if (!phoId || !currentQuarter) return
    setLoadingPreview(true); setPreviewErr(''); setPreview(null); setGenerated(null)
    try {
      const r = await apiFetch('/api/pho-quarterly-reports?action=preview', {
        method: 'POST',
        body: JSON.stringify({
          pho_contract_id: phoId,
          period_start: currentQuarter.periodStart,
          period_end:   currentQuarter.periodEnd,
        }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`)
      setPreview({ payload: d.payload })
    } catch (e) { setPreviewErr(e.message) }
    setLoadingPreview(false)
  }

  async function doGenerate() {
    if (!phoId || !currentQuarter) return
    setGenerating(true); setGenerateErr('')
    try {
      const r = await apiFetch('/api/pho-quarterly-reports?action=generate', {
        method: 'POST',
        body: JSON.stringify({
          pho_contract_id: phoId,
          period_start: currentQuarter.periodStart,
          period_end:   currentQuarter.periodEnd,
        }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`)
      setGenerated({ id: d.id, period_label: d.period_label, generated_at: d.generated_at })
      setPreview({ payload: d.payload })
      await loadReports()
    } catch (e) { setGenerateErr(e.message) }
    setGenerating(false)
  }

  function exportCsv(reportId) {
    const a = document.createElement('a')
    a.href = `/api/pho-quarterly-reports?action=export_csv&id=${encodeURIComponent(reportId)}`
    document.body.appendChild(a); a.click(); a.remove()
  }

  async function viewSnapshot(reportId) {
    setViewingErr('')
    try {
      const r = await apiFetch(`/api/pho-quarterly-reports?action=get&id=${encodeURIComponent(reportId)}`)
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`)
      setViewing({
        payload: d.payload,
        meta: {
          id: d.id,
          period_label: d.period_label,
          generated_at: d.generated_at,
          generated_by_name: d.generated_by_name,
        },
      })
    } catch (e) { setViewingErr(e.message) }
  }

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1rem', flexWrap:'wrap', gap:'.75rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:NAVY, marginBottom:'.25rem' }}>PHO quarterly reporting</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Enrolment · recall completion · LTC reviews · demographics — frozen snapshots for PHO submission</div>
        </div>
      </div>

      {/* Picker row */}
      <div style={{ display:'grid', gridTemplateColumns:'2fr 1.5fr auto auto', gap:'.625rem', marginBottom:'1rem' }}>
        <div>
          <label style={label}>PHO contract</label>
          <select style={inp} value={phoId} onChange={e => setPhoId(e.target.value)}>
            <option value="">— select —</option>
            {phos.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        <div>
          <label style={label}>Quarter</label>
          <select style={inp} value={quarterKey} onChange={e => setQuarterKey(e.target.value)}>
            {quarterOptions.map(q => <option key={q.value} value={q.value}>{q.label} · {q.periodStart} → {q.periodEnd}</option>)}
          </select>
        </div>
        <div style={{ alignSelf:'end' }}>
          <button onClick={doPreview} disabled={!phoId || !currentQuarter || loadingPreview} style={{ ...btn, opacity: (!phoId || loadingPreview) ? 0.5 : 1 }}>
            {loadingPreview ? 'Loading…' : 'Preview report'}
          </button>
        </div>
        <div style={{ alignSelf:'end' }}>
          {isAdmin && (
            <button onClick={doGenerate} disabled={!phoId || !currentQuarter || generating || !preview} title={!preview ? 'Run preview first' : ''}
              style={{ ...btnPrimary, opacity: (!phoId || !preview || generating) ? 0.5 : 1 }}>
              {generating ? 'Saving…' : '✓ Generate + Save'}
            </button>
          )}
        </div>
      </div>

      {previewErr  && <div style={{ ...errBox, marginBottom:'.75rem' }}>⚠ {previewErr}</div>}
      {generateErr && <div style={{ ...errBox, marginBottom:'.75rem' }}>⚠ {generateErr}</div>}
      {generated && (
        <div style={{ ...successBox, marginBottom:'.75rem', display:'flex', justifyContent:'space-between', alignItems:'center', gap:'.75rem', flexWrap:'wrap' }}>
          <span>✓ Saved as report <code style={{ background:'rgba(0,0,0,.05)', padding:'1px 6px', borderRadius:4 }}>{generated.id?.slice(0, 8)}</code> · Generated {fmtDateTime(generated.generated_at)}</span>
          <button onClick={() => exportCsv(generated.id)} style={btnGhost}>⬇ Export CSV</button>
        </div>
      )}

      {preview && <PreviewSections payload={preview.payload} />}

      {/* Past reports table */}
      <div style={{ marginTop:'1.5rem', paddingTop:'1.5rem', borderTop:'1px solid #E2E8F0' }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'baseline', marginBottom:'.5rem' }}>
          <div style={{ fontSize:'.9375rem', fontWeight:700, color:NAVY }}>Past generated reports</div>
          <button onClick={loadReports} style={btnGhost}>↻ Refresh</button>
        </div>
        {reportsErr && <div style={errBox}>⚠ {reportsErr}</div>}
        <div style={{ overflow:'auto', border:'1px solid #E2E8F0', borderRadius:8 }}>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem', minWidth:720 }}>
            <thead>
              <tr style={{ background:'#F8FAFC' }}>
                {['PHO','Period','Period dates','Generated','By','Actions'].map(h =>
                  <th key={h} style={{ textAlign:'left', padding:'8px 10px', color:NAVY, fontWeight:700, borderBottom:'1px solid #E2E8F0', whiteSpace:'nowrap' }}>{h}</th>
                )}
              </tr>
            </thead>
            <tbody>
              {reports.length === 0 && (
                <tr><td colSpan={6} style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>No reports generated yet.</td></tr>
              )}
              {reports.map(r => {
                const td = { padding:'8px 10px', whiteSpace:'nowrap' }
                return (
                  <tr key={r.id} style={{ borderBottom:'1px solid #F3F4F6' }}>
                    <td style={{ ...td, fontWeight:600, color:NAVY }}>{r.pho_contract?.name || '—'}</td>
                    <td style={td}>{r.period_label || '—'}</td>
                    <td style={td}>{fmtDate(r.period_start)} → {fmtDate(r.period_end)}</td>
                    <td style={td}>{fmtDateTime(r.generated_at)}</td>
                    <td style={td}>{r.generated_by_name || '—'}</td>
                    <td style={td}>
                      <button onClick={() => viewSnapshot(r.id)} style={{ background:'#F0F9FA', color:TEAL, border:'none', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.75rem', fontWeight:600, marginRight:4 }}>View</button>
                      <button onClick={() => exportCsv(r.id)}    style={{ background:'#EEF2FF', color:'#3730A3', border:'none', padding:'3px 10px', borderRadius:4, cursor:'pointer', fontSize:'.75rem', fontWeight:600 }}>⬇ CSV</button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      {viewingErr && <div style={{ ...errBox, marginTop:'.75rem' }}>⚠ {viewingErr}</div>}

      {viewing && (
        <div onClick={() => setViewing(null)} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,.45)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:200, padding:'2rem' }}>
          <div onClick={e => e.stopPropagation()} style={{ background:'white', borderRadius:12, padding:'1.5rem', width:'min(960px, 100%)', maxHeight:'90vh', overflow:'auto', boxShadow:'0 20px 60px rgba(0,0,0,.3)' }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'baseline', marginBottom:'1rem' }}>
              <div>
                <div style={{ fontSize:'1.125rem', fontWeight:700, color:NAVY }}>Snapshot · {viewing.meta?.period_label || 'Report'}</div>
                <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:2 }}>
                  Generated {fmtDateTime(viewing.meta?.generated_at)} by {viewing.meta?.generated_by_name || '—'}
                </div>
              </div>
              <div style={{ display:'flex', gap:'.5rem' }}>
                <button onClick={() => exportCsv(viewing.meta?.id)} style={btnGhost}>⬇ Export CSV</button>
                <button onClick={() => setViewing(null)} style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:'#9CA3AF' }}>×</button>
              </div>
            </div>
            <PreviewSections payload={viewing.payload} />
          </div>
        </div>
      )}
    </div>
  )
}
