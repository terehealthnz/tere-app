import React, { useState, useEffect, useCallback } from 'react'
import { getPatients, getPatient, getPatientConsultations, updatePatient, mergePatients } from '../../lib/supabase'
import { apiFetch } from '../../lib/api'
import { formatDob, calculateAge } from '../../lib/dob'
import CreateProviderTaskModal from '../../components/clinician/CreateProviderTaskModal.jsx'
import SendBackToQueueModal from '../../components/clinician/SendBackToQueueModal.jsx'
import AdminPatientBreakGlassPrompt from '../../components/clinician/AdminPatientBreakGlassPrompt.jsx'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const FF   = 'Plus Jakarta Sans, sans-serif'

function Badge({ children, color = '#6B7280', bg = '#F3F4F6' }) {
  return (
    <span style={{ background: bg, color, fontSize: '.6875rem', fontWeight: 700, padding: '2px 7px', borderRadius: 99, flexShrink: 0 }}>
      {children}
    </span>
  )
}

// Epic-style storyboard cell. Two-line stacked label + value, tight
// spacing, inline with the banner. `mono` formats the value as monospace
// (for IDs like NHI).
function StoryboardField({ label, value, mono }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: '0 1 auto' }}>
      <div style={{ fontSize: '.625rem', color: '#9CA3AF', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', lineHeight: 1 }}>{label}</div>
      <div style={{ fontSize: '.8125rem', color: NAVY, fontWeight: 600, marginTop: 2, fontFamily: mono ? 'ui-monospace, SFMono-Regular, Menlo, monospace' : FF, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 220 }}>
        {value}
      </div>
    </div>
  )
}

// Builds the ordered list of phases a visit passed through, using the
// timestamps that _are_ set (created_at, patient_joined_at, started_at,
// notes_finalised_at, completed_at) plus the current status to infer
// milestones that don't have their own column (e.g. "paid" only exists
// as a status transition from payment_pending → waiting). If the current
// status is one of the terminal-abandonment values (`payment_pending`,
// `abandoned`, `no_show`, `expired`) we tag the last-reached phase as
// where the patient dropped off.
function buildJourney(c) {
  const fmt = (t) => t ? new Date(t).toLocaleString('en-NZ', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : null
  const status = String(c.status || '').toLowerCase()
  const paid = !!(c.payment_amount && c.payment_amount > 0) || ['waiting','vitals_requested','vitals_complete','ready','in_progress','completed'].includes(status)
  const steps = [
    { key: 'triage',    label: 'Triage',    at: fmt(c.created_at) },
    { key: 'payment',   label: 'Payment',   at: paid ? '✓' : null },
    { key: 'waiting',   label: 'Waiting',   at: fmt(c.patient_joined_at) || (['waiting','vitals_requested','vitals_complete','ready','in_progress','completed'].includes(status) ? '✓' : null) },
    { key: 'consult',   label: 'In consult', at: fmt(c.started_at) || (status === 'in_progress' || status === 'completed' ? '✓' : null) },
    { key: 'completed', label: 'Completed', at: fmt(c.completed_at) || fmt(c.notes_finalised_at) },
  ]
  const reached = steps.map(s => !!s.at)
  const lastReachedIdx = reached.lastIndexOf(true)
  const isAbandoned = !reached[reached.length - 1] && ['draft','payment_pending','abandoned','no_show','expired'].includes(status)
  return { steps, lastReachedIdx, isAbandoned, status }
}

function JourneyTimeline({ consult }) {
  const { steps, lastReachedIdx, isAbandoned } = buildJourney(consult)
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 0, flexWrap: 'wrap', margin: '.25rem 0 .5rem' }}>
      {steps.map((s, i) => {
        const reached = !!s.at
        const isStuck = isAbandoned && i === lastReachedIdx
        const dotColor = reached ? (isStuck ? '#DC2626' : '#0B6E76') : '#E2E8F0'
        return (
          <React.Fragment key={s.key}>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', minWidth: 64 }}>
              <div style={{ width: 10, height: 10, borderRadius: '50%', background: dotColor, marginBottom: 4 }} />
              <div style={{ fontSize: '.6875rem', fontWeight: 700, color: reached ? '#374151' : '#9CA3AF', textTransform: 'uppercase', letterSpacing: '.03em' }}>{s.label}</div>
              <div style={{ fontSize: '.6875rem', color: '#6B7280', marginTop: 1 }}>{s.at || '—'}</div>
            </div>
            {i < steps.length - 1 && (
              <div style={{ flex: '0 0 24px', height: 2, background: reached && steps[i + 1].at ? '#0B6E76' : '#E2E8F0', marginTop: 4 }} />
            )}
          </React.Fragment>
        )
      })}
      {isAbandoned && (
        <div style={{ fontSize: '.6875rem', fontWeight: 700, color: '#991B1B', background: '#FEE2E2', padding: '2px 7px', borderRadius: 99, alignSelf: 'center', marginLeft: '.5rem' }}>
          Abandoned at {steps[lastReachedIdx]?.label?.toLowerCase() || 'triage'}
        </div>
      )}
    </div>
  )
}

// inputType: 'textarea' (default) | 'text' | 'date'. Date renders a native
// <input type="date"> and formats the saved ISO yyyy-MM-dd on display.
// PharmacyPickerField — mirrors the search picker from ClinicianPatient so
// the admin can set a patient's preferred pharmacy from the Medsafe register
// (not just free-text). Writes patient.pharmacy_name + patient.pharmacy_id
// together so downstream delivery (fax/email) resolves against pharmacy_contacts.
function PharmacyPickerField({ patient, onSave }) {
  const [editing, setEditing] = useState(false)
  const [list, setList] = useState(null)
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!editing || list !== null) return
    ;(async () => {
      try {
        const [registerRes, { fetchEmailablePharmacyIds }] = await Promise.all([
          fetch('/pharmacies.json'),
          import('../../lib/supabase'),
        ])
        const raw = registerRes.ok ? await registerRes.json() : []
        if (!Array.isArray(raw)) { setList([]); return }
        const emailable = await fetchEmailablePharmacyIds()
        setList(emailable && emailable.size > 0 ? raw.filter(p => emailable.has(p.id)) : raw)
      } catch { setList([]) }
    })()
  }, [editing, list])

  const filtered = (() => {
    if (!list) return []
    const q = query.trim().toLowerCase()
    if (q.length < 2) return []
    const nameHits = [], otherHits = []
    for (const p of list) {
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

  async function pick(p) {
    setSaving(true)
    try {
      await onSave({ pharmacy_name: p.premises_name || '', pharmacy_id: p.id || null })
      setEditing(false)
      setQuery('')
    } finally { setSaving(false) }
  }

  async function clear() {
    setSaving(true)
    try {
      await onSave({ pharmacy_name: null, pharmacy_id: null })
      setEditing(false)
      setQuery('')
    } finally { setSaving(false) }
  }

  return (
    <div style={{ marginBottom: '1rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '.25rem' }}>
        <div style={{ fontSize: '.625rem', fontWeight: 700, color: '#9CA3AF', textTransform: 'uppercase', letterSpacing: '.04em' }}>Pharmacy</div>
        <button onClick={() => { setEditing(!editing); setQuery('') }}
          style={{ background: 'none', border: 'none', color: TEAL, fontSize: '.75rem', fontWeight: 600, cursor: 'pointer', fontFamily: FF }}>
          {editing ? 'Cancel' : (patient.pharmacy_name ? 'Change' : 'Set')}
        </button>
      </div>
      {!editing ? (
        <div style={{ fontSize: '.9375rem', color: patient.pharmacy_name ? NAVY : '#9CA3AF', fontStyle: patient.pharmacy_name ? 'normal' : 'italic' }}>
          {patient.pharmacy_name || '—'}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <input
            autoFocus
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search name, suburb, or postcode…"
            disabled={saving}
            style={{ width: '100%', padding: '.5rem .625rem', border: '1.5px solid #D1D5DB', borderRadius: 7, fontFamily: FF, fontSize: '.875rem', boxSizing: 'border-box' }}
          />
          {list === null && query.length >= 2 && (
            <div style={{ fontSize: '.75rem', color: '#6B7280' }}>Loading pharmacies…</div>
          )}
          {filtered.length > 0 && (
            <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid #E2E8F0', borderRadius: 8 }}>
              {filtered.map(p => (
                <button key={p.id} type="button" onClick={() => pick(p)} disabled={saving}
                  style={{ display: 'block', width: '100%', textAlign: 'left', padding: '.5rem .75rem', background: 'white', border: 'none', borderBottom: '1px solid #F1F5F9', cursor: saving ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem', color: NAVY }}>
                  <div style={{ fontWeight: 600 }}>{p.premises_name}</div>
                  <div style={{ fontSize: '.6875rem', color: '#6B7280' }}>{[p.town, p.region].filter(Boolean).join(', ')}</div>
                </button>
              ))}
            </div>
          )}
          {list && query.length >= 2 && filtered.length === 0 && (
            <div style={{ fontSize: '.75rem', color: '#6B7280' }}>No matches — try a different search.</div>
          )}
          {patient.pharmacy_name && (
            <button type="button" onClick={clear} disabled={saving}
              style={{ alignSelf: 'flex-start', background: 'none', border: 'none', color: '#DC2626', fontSize: '.75rem', fontWeight: 600, cursor: saving ? 'wait' : 'pointer', fontFamily: FF, padding: 0 }}>
              Clear pharmacy
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function EditableField({ label, value, onSave, inputType = 'textarea' }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft]     = useState(value || '')
  const [saving, setSaving]   = useState(false)

  async function save() {
    setSaving(true)
    await onSave(draft)
    setSaving(false)
    setEditing(false)
  }

  const display = (() => {
    if (!value) return <span style={{ color: '#9CA3AF', fontStyle: 'italic' }}>—</span>
    if (inputType === 'date') {
      // IN-3589 Round 3 item #5 (Noel Babu 2026-12-20): the previous
      // `new Date(value)` parsed 'YYYY-MM-DD' strings as UTC midnight,
      // which rendered a day earlier in NZT host timezones (Noel saw
      // "20 Sept 1934" on the Identity card vs "21 Sept 1934" in the
      // chart header). formatDob parses the Y-M-D segments itself and
      // builds a local-midnight Date, so every formatter is timezone-safe.
      const formatted = formatDob(value, { day: 'numeric', month: 'long', year: 'numeric' })
      if (formatted) return formatted
    }
    return value
  })()

  return (
    <div style={{ marginBottom: '1rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '.25rem' }}>
        <div style={{ fontSize: '.625rem', fontWeight: 700, color: '#9CA3AF', textTransform: 'uppercase', letterSpacing: '.04em' }}>{label}</div>
        <button onClick={() => { setEditing(!editing); setDraft(value || '') }}
          style={{ background: 'none', border: 'none', color: TEAL, fontSize: '.75rem', fontWeight: 600, cursor: 'pointer', fontFamily: FF }}>
          {editing ? 'Cancel' : 'Edit'}
        </button>
      </div>
      {editing ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {inputType === 'textarea' ? (
            <textarea value={draft} onChange={e => setDraft(e.target.value)} rows={3}
              style={{ width: '100%', padding: '.5rem .625rem', border: '1.5px solid #D1D5DB', borderRadius: 7, fontFamily: FF, fontSize: '.875rem', resize: 'vertical', boxSizing: 'border-box' }} />
          ) : (
            <input type={inputType} value={draft} onChange={e => setDraft(e.target.value)}
              style={{ width: '100%', padding: '.5rem .625rem', border: '1.5px solid #D1D5DB', borderRadius: 7, fontFamily: FF, fontSize: '.875rem', boxSizing: 'border-box' }} />
          )}
          <button onClick={save} disabled={saving}
            style={{ alignSelf: 'flex-end', background: TEAL, color: 'white', border: 'none', borderRadius: 7, padding: '6px 14px', fontWeight: 700, fontSize: '.8125rem', cursor: 'pointer', fontFamily: FF, opacity: saving ? .6 : 1 }}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      ) : (
        <div style={{ fontSize: '.9375rem', color: NAVY, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
          {display}
        </div>
      )}
    </div>
  )
}

// Epic-style section navigator across the top of the chart. Keeps the
// sticky storyboard + allergy alert visible, swaps the main panel below.
function ChartSectionTabs({ active, onChange, counts = {} }) {
  const TABS = [
    { id: 'snapshot',   label: 'Snapshot' },
    { id: 'notes',      label: 'Notes',      count: counts.notes },
    { id: 'labs',       label: 'Labs',       count: counts.labs },
    { id: 'imaging',    label: 'Imaging',    count: counts.imaging },
    { id: 'encounters', label: 'Encounters', count: counts.encounters },
    { id: 'documents',  label: 'Documents',  count: counts.documents },
    { id: 'admin',      label: 'Identity + admin' },
  ]
  return (
    <div style={{ display: 'flex', gap: 2, borderBottom: '2px solid #E2E8F0', marginBottom: '1rem', overflowX: 'auto' }}>
      {TABS.map(t => {
        const on = active === t.id
        return (
          <button key={t.id} onClick={() => onChange(t.id)}
            style={{
              background: 'none', border: 'none',
              padding: '.625rem 1rem',
              fontSize: '.8125rem', fontWeight: 700,
              color: on ? NAVY : '#6B7280',
              borderBottom: `3px solid ${on ? NAVY : 'transparent'}`,
              marginBottom: '-2px',
              cursor: 'pointer', fontFamily: FF,
              display: 'inline-flex', alignItems: 'center', gap: 6,
              whiteSpace: 'nowrap',
            }}>
            {t.label}
            {typeof t.count === 'number' && t.count > 0 && (
              <span style={{ background: on ? NAVY : '#E2E8F0', color: on ? 'white' : '#6B7280', fontSize: '.625rem', padding: '1px 6px', borderRadius: 99 }}>
                {t.count}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

// Inline SVG sparkline for lab trends. Dumb renderer — pass values[]
// and it autoscales. No deps. Works for 2+ points.
function Sparkline({ values, refLow, refHigh, width = 110, height = 28, abnormalLast }) {
  const nums = values.filter(v => Number.isFinite(v))
  if (nums.length < 2) return <span style={{ fontSize: '.6875rem', color: '#9CA3AF' }}>—</span>
  const min = Math.min(...nums, refLow ?? Infinity)
  const max = Math.max(...nums, refHigh ?? -Infinity)
  const span = max - min || 1
  const pad = 2
  const stepX = (width - pad * 2) / (nums.length - 1)
  const pts = nums.map((v, i) => [pad + i * stepX, height - pad - ((v - min) / span) * (height - pad * 2)])
  const path = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')
  const lastX = pts[pts.length - 1][0]
  const lastY = pts[pts.length - 1][1]
  // Reference-range shaded band if refLow/refHigh provided.
  let bandY = null, bandH = null
  if (Number.isFinite(refLow) && Number.isFinite(refHigh) && refLow < refHigh) {
    const yTop    = height - pad - ((refHigh - min) / span) * (height - pad * 2)
    const yBottom = height - pad - ((refLow  - min) / span) * (height - pad * 2)
    bandY = Math.max(0, yTop); bandH = Math.min(height, yBottom) - bandY
  }
  return (
    <svg width={width} height={height} style={{ display: 'block' }}>
      {bandY != null && bandH > 0 && (
        <rect x={0} y={bandY} width={width} height={bandH} fill="#DCFCE7" opacity="0.5" />
      )}
      <path d={path} fill="none" stroke={abnormalLast ? '#DC2626' : '#0B6E76'} strokeWidth={1.5} />
      <circle cx={lastX} cy={lastY} r={2.5} fill={abnormalLast ? '#DC2626' : '#0B6E76'} />
    </svg>
  )
}

// Larger trend chart shown when a lab row is expanded. Full axes, point
// dots, hover value labels, reference-range shading if available.
function TrendChart({ series, unit, refLow, refHigh }) {
  const W = 600, H = 180, L = 46, R = 16, T = 12, B = 32
  const nums = series.map(s => s.value).filter(v => Number.isFinite(v))
  if (nums.length < 2) return <div style={{ fontSize: '.75rem', color: '#9CA3AF', padding: '1rem' }}>Not enough data points for a trend.</div>
  const ts = series.map(s => new Date(s.collected_at).getTime())
  const tMin = Math.min(...ts), tMax = Math.max(...ts)
  const tSpan = tMax - tMin || 1
  const vLow = Math.min(...nums, refLow ?? Infinity)
  const vHigh = Math.max(...nums, refHigh ?? -Infinity)
  const vSpan = vHigh - vLow || 1
  const xOf = t => L + ((t - tMin) / tSpan) * (W - L - R)
  const yOf = v => T + (1 - (v - vLow) / vSpan) * (H - T - B)
  const pts = series.map(s => ({ x: xOf(new Date(s.collected_at).getTime()), y: yOf(s.value), s }))
  const path = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  const ticks = 4
  const vTicks = Array.from({ length: ticks + 1 }, (_, i) => vLow + (vSpan * i / ticks))
  let bandY = null, bandH = null
  if (Number.isFinite(refLow) && Number.isFinite(refHigh) && refLow < refHigh) {
    bandY = yOf(refHigh); bandH = yOf(refLow) - bandY
  }
  return (
    <svg width={W} height={H} style={{ display: 'block', maxWidth: '100%' }}>
      {bandY != null && bandH > 0 && (
        <rect x={L} y={bandY} width={W - L - R} height={bandH} fill="#DCFCE7" opacity="0.5" />
      )}
      {vTicks.map((v, i) => (
        <g key={i}>
          <line x1={L} y1={yOf(v)} x2={W - R} y2={yOf(v)} stroke="#F3F4F6" strokeDasharray="2 2" />
          <text x={L - 6} y={yOf(v) + 3} fontSize="9" fill="#6B7280" textAnchor="end">
            {Number.isInteger(v) ? v : v.toFixed(1)}
          </text>
        </g>
      ))}
      <path d={path} fill="none" stroke="#0B6E76" strokeWidth={1.75} />
      {pts.map((p, i) => {
        const abnormal = p.s.abnormal_flag && p.s.abnormal_flag !== 'N'
        return (
          <g key={i}>
            <circle cx={p.x} cy={p.y} r={3} fill={abnormal ? '#DC2626' : '#0B6E76'} />
            <title>{`${new Date(p.s.collected_at).toLocaleDateString('en-NZ')}: ${p.s.value}${unit ? ' ' + unit : ''}${abnormal ? ' (' + p.s.abnormal_flag + ')' : ''}`}</title>
          </g>
        )
      })}
      <text x={L} y={H - 4} fontSize="9" fill="#6B7280">
        {new Date(tMin).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: '2-digit' })}
      </text>
      <text x={W - R} y={H - 4} fontSize="9" fill="#6B7280" textAnchor="end">
        {new Date(tMax).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: '2-digit' })}
      </text>
      {unit && <text x={L - 38} y={T + 6} fontSize="9" fill="#9CA3AF" transform={`rotate(-90 ${L - 38} ${T + 6})`}>{unit}</text>}
    </svg>
  )
}

// Labs flowsheet: rows=test name, columns=collection dates (newest left).
// Each cell shows the value with abnormal highlight; the right-most column
// is an inline sparkline. Clicking a row expands a full trend chart below.
// Numbers are coerced from string result_value; non-numeric tests (e.g.
// culture results) are still shown but the sparkline falls back to "—".
function LabsFlowsheet({ results }) {
  const [expanded, setExpanded] = useState(null)
  if (!results || results.length === 0) {
    return (
      <div style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '2rem', textAlign: 'center', color: '#9CA3AF', fontSize: '.875rem' }}>
        No lab results on file. Results auto-file from Medical Objects HL7 as inbound ORU messages.
      </div>
    )
  }
  // Group by test name. Also parse reference range "3.5-5.1" → {low, high}.
  const byTest = new Map()
  for (const r of results) {
    const key = r.test_name
    if (!byTest.has(key)) byTest.set(key, [])
    byTest.get(key).push(r)
  }
  // Sort each group by collected_at desc.
  for (const arr of byTest.values()) {
    arr.sort((a, b) => new Date(b.collected_at) - new Date(a.collected_at))
  }
  // Collect unique dates (desc) across all tests, cap at 8 columns for
  // horizontal fit — older dates reachable via click-to-expand trend.
  const allDates = Array.from(new Set(results.map(r => r.collected_at))).sort((a, b) => new Date(b) - new Date(a)).slice(0, 8)
  const parseRange = (s) => {
    if (!s) return { low: null, high: null }
    const m = String(s).match(/^\s*([\d.]+)\s*[-–]\s*([\d.]+)/)
    if (!m) return { low: null, high: null }
    return { low: parseFloat(m[1]), high: parseFloat(m[2]) }
  }
  const sortedTests = Array.from(byTest.keys()).sort()
  return (
    <div style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, overflow: 'hidden' }}>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.75rem' }}>
          <thead>
            <tr style={{ background: '#F8FAFC', borderBottom: '1px solid #E2E8F0' }}>
              <th style={{ textAlign: 'left', padding: '.5rem .75rem', fontWeight: 700, color: '#374151', minWidth: 160, position: 'sticky', left: 0, background: '#F8FAFC' }}>Test</th>
              {allDates.map(d => (
                <th key={d} style={{ textAlign: 'right', padding: '.5rem .5rem', fontWeight: 700, color: '#6B7280', minWidth: 72, whiteSpace: 'nowrap' }}>
                  {new Date(d).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}
                  <div style={{ fontSize: '.625rem', color: '#9CA3AF', fontWeight: 500 }}>
                    {new Date(d).getFullYear()}
                  </div>
                </th>
              ))}
              <th style={{ textAlign: 'left', padding: '.5rem .75rem', fontWeight: 700, color: '#6B7280', minWidth: 120 }}>Trend</th>
            </tr>
          </thead>
          <tbody>
            {sortedTests.map(test => {
              const rows = byTest.get(test)
              const firstRow = rows[0]
              const unit = firstRow.result_unit
              const range = parseRange(firstRow.reference_range)
              // Build value lookup by date for row cells
              const byDate = new Map(rows.map(r => [r.collected_at, r]))
              // Trend series (all points, oldest first, numeric only)
              const sparkSeries = [...rows].reverse().filter(r => Number.isFinite(parseFloat(r.result_value))).map(r => parseFloat(r.result_value))
              const lastRow = rows[0]
              const lastAbnormal = lastRow.abnormal_flag && lastRow.abnormal_flag !== 'N'
              const isOpen = expanded === test
              return (
                <React.Fragment key={test}>
                  <tr onClick={() => setExpanded(isOpen ? null : test)}
                    style={{ borderBottom: '1px solid #F1F5F9', cursor: 'pointer', background: isOpen ? '#F8FAFC' : 'white' }}>
                    <td style={{ padding: '.5rem .75rem', fontWeight: 600, color: NAVY, position: 'sticky', left: 0, background: isOpen ? '#F8FAFC' : 'white' }}>
                      {test}
                      {unit && <span style={{ color: '#9CA3AF', fontWeight: 400, fontSize: '.6875rem' }}> ({unit})</span>}
                      {range.low != null && <div style={{ fontSize: '.625rem', color: '#9CA3AF', fontWeight: 400 }}>Ref {range.low}-{range.high}</div>}
                    </td>
                    {allDates.map(d => {
                      const r = byDate.get(d)
                      if (!r) return <td key={d} style={{ textAlign: 'right', padding: '.5rem .5rem', color: '#D1D5DB' }}>—</td>
                      const abnormal = r.abnormal_flag && r.abnormal_flag !== 'N'
                      return (
                        <td key={d} style={{ textAlign: 'right', padding: '.5rem .5rem', fontWeight: abnormal ? 700 : 500, color: abnormal ? '#DC2626' : NAVY, whiteSpace: 'nowrap' }}>
                          {r.result_value}
                          {abnormal && <span style={{ fontSize: '.625rem', marginLeft: 3 }}>{r.abnormal_flag}</span>}
                        </td>
                      )
                    })}
                    <td style={{ padding: '.25rem .75rem' }}>
                      <Sparkline values={sparkSeries} refLow={range.low} refHigh={range.high} abnormalLast={lastAbnormal} />
                    </td>
                  </tr>
                  {isOpen && (
                    <tr>
                      <td colSpan={allDates.length + 2} style={{ background: '#F8FAFC', padding: '.75rem 1rem', borderBottom: '1px solid #E2E8F0' }}>
                        <div style={{ fontSize: '.75rem', color: '#6B7280', marginBottom: 6 }}>
                          <strong style={{ color: NAVY }}>{test}</strong> over time{unit ? ` (${unit})` : ''}{range.low != null ? ` · ref ${range.low}-${range.high}` : ''}
                        </div>
                        <TrendChart
                          series={[...rows].reverse().filter(r => Number.isFinite(parseFloat(r.result_value))).map(r => ({
                            collected_at: r.collected_at,
                            value: parseFloat(r.result_value),
                            abnormal_flag: r.abnormal_flag,
                          }))}
                          unit={unit}
                          refLow={range.low}
                          refHigh={range.high}
                        />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// Document / radiology-report preview modal. Replaces the old "open in a
// new tab" behaviour so admin stays inside the chart instead of losing
// context to another browser tab. For images (image/*) renders an <img>;
// for PDFs an <iframe>; everything else shows a download link. Supabase
// serves our documents bucket private + signed, so the iframe is fine.
function DocumentPreviewModal({ item, onClose }) {
  if (!item) return null
  const url = item.file_url
  const name = item.title || item.file_name || 'Document'
  const mime = String(item.mime_type || '').toLowerCase()
  const looksImage = mime.startsWith('image/') || /\.(jpe?g|png|webp|heic|gif)(\?|$)/i.test(url || '')
  const looksPdf   = mime === 'application/pdf' || /\.pdf(\?|$)/i.test(url || '')
  // iOS Safari + Chrome don't render HEIC in <img>. Flag so admin
  // still sees a usable download link instead of a broken-image icon.
  const isHeic = /heic|heif/i.test(mime) || /\.heic(\?|$)/i.test(url || '')

  return (
    <div onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(13,43,69,.78)', zIndex: 600, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, fontFamily: FF }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: 'white', borderRadius: 14, width: '100%', maxWidth: 900, maxHeight: '92vh', display: 'flex', flexDirection: 'column', boxShadow: '0 20px 60px rgba(0,0,0,.35)', overflow: 'hidden' }}>
        <div style={{ padding: '1rem 1.25rem', borderBottom: '1px solid #E2E8F0', display: 'flex', alignItems: 'center', gap: '.75rem' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 800, color: NAVY, fontSize: '1rem', marginBottom: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
            <div style={{ fontSize: '.75rem', color: '#6B7280' }}>
              {item.uploaded_by_name ? `${item.uploaded_by_name} · ` : ''}
              {item.created_at ? new Date(item.created_at).toLocaleString('en-NZ') : (item.received_at ? new Date(item.received_at).toLocaleString('en-NZ') : '')}
              {item.source ? ` · ${String(item.source).replace(/_/g, ' ')}` : ''}
            </div>
          </div>
          {url && (
            <a href={url} target="_blank" rel="noreferrer"
              style={{ background: '#F0F9FA', color: TEAL, border: `1px solid ${TEAL}`, borderRadius: 6, padding: '6px 10px', fontSize: '.75rem', fontWeight: 700, textDecoration: 'none' }}>
              Open in new tab ↗
            </a>
          )}
          <button onClick={onClose}
            style={{ background: 'none', border: 'none', fontSize: '1.5rem', color: '#6B7280', cursor: 'pointer', lineHeight: 1 }}>×</button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', background: '#F8FAFC', padding: looksImage ? 0 : (looksPdf ? 0 : '1.25rem'), display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          {url && looksImage && !isHeic && (
            <img src={url} alt={name} style={{ maxWidth: '100%', maxHeight: '82vh', objectFit: 'contain', display: 'block' }} />
          )}
          {url && looksPdf && (
            <iframe src={url} title={name} style={{ width: '100%', height: '82vh', border: 'none', background: 'white' }} />
          )}
          {url && !looksImage && !looksPdf && !isHeic && (
            <div style={{ textAlign: 'center' }}>
              <div style={{ fontSize: '.875rem', color: '#374151', marginBottom: 12 }}>Preview not available for this file type.</div>
              <a href={url} target="_blank" rel="noreferrer"
                style={{ background: TEAL, color: 'white', borderRadius: 6, padding: '8px 14px', fontSize: '.8125rem', fontWeight: 700, textDecoration: 'none' }}>
                Download / open file
              </a>
            </div>
          )}
          {isHeic && (
            <div style={{ textAlign: 'center' }}>
              <div style={{ fontSize: '.875rem', color: '#374151', marginBottom: 6 }}>HEIC images don&apos;t preview in browsers.</div>
              <div style={{ fontSize: '.75rem', color: '#6B7280', marginBottom: 12 }}>Open in a new tab to download — macOS Preview / iOS Photos / Windows HEIF extension will show it.</div>
              {url && (
                <a href={url} target="_blank" rel="noreferrer"
                  style={{ background: TEAL, color: 'white', borderRadius: 6, padding: '8px 14px', fontSize: '.8125rem', fontWeight: 700, textDecoration: 'none' }}>
                  Download HEIC ↗
                </a>
              )}
            </div>
          )}
          {!url && (
            <div style={{ color: '#9CA3AF', fontSize: '.8125rem' }}>No file attached to this record.</div>
          )}
        </div>
      </div>
    </div>
  )
}

// Imaging tab split (task #776 / Patrick 2026-12-29). Two cards inside the
// Imaging tab:
//   1. Radiology Results — HL7 reports we actually receive today via MO.
//   2. Imaging — the admin-upload path + the "ERMS integration pending"
//      placeholder so clinicians know the roadmap.
// Clicking any row opens DocumentPreviewModal, not a new tab.
function ImagingSection({ reports, imagingDocs, patientId, onReportsChanged, onDocsChanged }) {
  const [preview, setPreview] = useState(null)
  return (
    <>
      <DocumentPreviewModal item={preview} onClose={() => setPreview(null)} />

      {/* Radiology results — HL7 via Medical Objects. */}
      <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }}>
        <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.25rem' }}>
          🩻 Radiology results{reports.length > 0 ? ` (${reports.length})` : ''}
        </div>
        <div style={{ fontSize: '.6875rem', color: '#6B7280', marginBottom: '.75rem' }}>
          Reports received via Medical Objects (HL7).
        </div>
        {reports.length === 0 ? (
          <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic' }}>No HL7 reports on file.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '.625rem' }}>
            {reports.map(r => <ImagingRow key={r.id} report={r} onChanged={onReportsChanged} onOpen={setPreview} />)}
          </div>
        )}
      </div>

      {/* Imaging — admin uploads + ERMS integration placeholder. */}
      <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }}>
        <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.25rem' }}>
          📸 Imaging{imagingDocs.length > 0 ? ` (${imagingDocs.length})` : ''}
        </div>
        <div style={{ background: '#F0F9FA', border: '1px solid #BAE6E8', color: '#0B6E76', borderRadius: 6, padding: '.5rem .75rem', fontSize: '.6875rem', fontWeight: 600, marginBottom: '.75rem' }}>
          ERMS / RHCNZ image integration coming — manual upload for now.
        </div>
        <InlineUpload patientId={patientId} category="imaging"
          placeholder="e.g. R shoulder US 29 Dec 2026"
          onUploaded={onDocsChanged} />
        {imagingDocs.length === 0 ? (
          <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic', marginTop: '.75rem' }}>No imaging uploads on file.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '.625rem', marginTop: '.75rem' }}>
            {imagingDocs.map(d => <DocumentRow key={d.id} doc={d} onChanged={onDocsChanged} onOpen={setPreview} />)}
          </div>
        )}
      </div>
    </>
  )
}

// Compact upload widget reused inside category cards. Auto-populates title
// from filename when picked. Button activates as soon as a file is chosen;
// title falls back to filename stem if admin leaves it blank.
function InlineUpload({ patientId, category, placeholder, onUploaded }) {
  const [title, setTitle] = useState('')
  const [file, setFile] = useState(null)
  const [uploading, setUploading] = useState(false)
  const [err, setErr] = useState('')
  const inputId = `inline-upload-${category}-${patientId}`

  function pickFile(f) {
    setFile(f || null)
    if (f && !title.trim()) {
      const base = f.name.replace(/\.[^.]+$/, '').replace(/[._-]+/g, ' ').trim()
      if (base) setTitle(base)
    }
  }

  async function upload() {
    if (!file) { setErr('Pick a file first'); return }
    const finalTitle = (title.trim() || file.name.replace(/\.[^.]+$/, '') || 'Document').slice(0, 200)
    setUploading(true); setErr('')
    try {
      const buf = await file.arrayBuffer()
      const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)))
      const res = await apiFetch('/api/patient-documents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          patientId, title: finalTitle,
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          fileBase64: b64,
          category,
        }),
      })
      if (!res.ok) {
        const d = await res.json().catch(() => ({}))
        throw new Error(d.error || `Upload failed (${res.status})`)
      }
      setTitle(''); setFile(null)
      const input = document.getElementById(inputId)
      if (input) input.value = ''
      onUploaded?.()
    } catch (e) { setErr(e.message || 'Upload failed') }
    setUploading(false)
  }

  return (
    <div style={{ background: '#F8FAFC', border: '1px dashed #CBD5E1', borderRadius: 8, padding: '.625rem .75rem' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <input type="text" value={title} onChange={e => setTitle(e.target.value)}
          placeholder={placeholder || 'Document title'}
          style={{ padding: '6px 8px', border: '1px solid #D1D5DB', borderRadius: 6, fontSize: '.8125rem', fontFamily: FF, boxSizing: 'border-box', width: '100%' }} />
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <input id={inputId} type="file" onChange={e => pickFile(e.target.files?.[0])}
            accept=".pdf,.jpg,.jpeg,.png,.heic,.webp,.doc,.docx,.txt"
            style={{ fontSize: '.75rem', fontFamily: FF, flex: 1, minWidth: 0 }} />
          <button onClick={upload} disabled={uploading || !file}
            style={{ background: TEAL, color: 'white', border: 'none', padding: '6px 12px', borderRadius: 6, fontWeight: 700, fontSize: '.75rem', cursor: 'pointer', fontFamily: FF, opacity: (uploading || !file) ? .6 : 1 }}>
            {uploading ? 'Uploading…' : 'Upload'}
          </button>
        </div>
        {err && <div style={{ color: '#991B1B', fontSize: '.6875rem' }}>{err}</div>}
      </div>
    </div>
  )
}

// Compact row for a patient_documents row inside a category card (imaging,
// acc_form, etc). Simpler than the generic Documents list — no category
// context needed since the parent card already tells the admin what
// section they're in.
function DocumentRow({ doc: d, onChanged, onOpen }) {
  async function del(e) {
    e?.stopPropagation?.()
    if (!window.confirm('Delete this document? This cannot be undone.')) return
    try {
      const res = await apiFetch(`/api/patient-documents?id=${encodeURIComponent(d.id)}`, { method: 'DELETE' })
      if (!res.ok) throw new Error(`Delete failed (${res.status})`)
      onChanged?.()
    } catch (e) { alert(e.message || 'Delete failed') }
  }
  const clickable = !!d.file_url && !!onOpen
  return (
    <div onClick={clickable ? () => onOpen(d) : undefined}
      style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, padding: '.625rem .75rem', display: 'flex', alignItems: 'center', gap: '.5rem', cursor: clickable ? 'pointer' : 'default' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: '.8125rem', fontWeight: 700, color: NAVY, marginBottom: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          📎 {d.title || d.file_name}
        </div>
        <div style={{ fontSize: '.6875rem', color: '#6B7280' }}>
          {d.uploaded_by_name ? `${d.uploaded_by_name} · ` : ''}
          {d.created_at ? new Date(d.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' }) : ''}
          {d.source ? ` · ${d.source.replace('_', ' ')}` : ''}
        </div>
      </div>
      <button onClick={del}
        style={{ background: 'none', border: 'none', color: '#DC2626', fontSize: '.75rem', fontWeight: 600, cursor: 'pointer', fontFamily: FF }}>
        Delete
      </button>
    </div>
  )
}

function ImagingRow({ report: r, onChanged, onOpen }) {
  const [open, setOpen] = useState(false)
  const [method, setMethod] = useState('phone')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const alreadyNotified = !!r.patient_notified_at
  const urgent = r.urgency === 'critical' || r.urgency === 'urgent'

  async function markNotified() {
    setSaving(true); setErr('')
    try {
      const res = await apiFetch('/api/radiology-reports', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: r.id,
          action: 'mark_patient_notified',
          notification_method: method,
          notification_notes: notes.trim() || null,
        }),
      })
      if (!res.ok) {
        const d = await res.json().catch(() => ({}))
        throw new Error(d.error || `Save failed (${res.status})`)
      }
      setOpen(false); setNotes('')
      onChanged?.()
    } catch (e) { setErr(e.message || 'Save failed') }
    setSaving(false)
  }

  return (
    <div style={{ background: urgent ? '#FEF2F2' : '#F8FAFC', border: `1px solid ${urgent ? '#FECACA' : '#E2E8F0'}`, borderRadius: 8, padding: '.75rem .875rem' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '.5rem' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div onClick={onOpen ? () => onOpen({ title: `${r.study_type || 'Radiology report'}${r.body_part ? ' — ' + r.body_part : ''}`, file_url: r.pdf_url, file_name: r.study_type, mime_type: 'application/pdf', created_at: r.received_at, uploaded_by_name: r.sender_name, source: 'medical_objects' }) : undefined}
            style={{ fontSize: '.875rem', fontWeight: 700, color: NAVY, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 2, cursor: (onOpen && r.pdf_url) ? 'pointer' : 'default' }}>
            <span style={{ textDecoration: (onOpen && r.pdf_url) ? 'underline' : 'none' }}>{r.study_type || 'Radiology report'}{r.body_part ? ` — ${r.body_part}` : ''}</span>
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
            {r.received_at ? new Date(r.received_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'}
            {r.sender_name ? ` · ${r.sender_name}` : ''}
          </div>
        </div>
        {alreadyNotified && (
          <span title={`Notified ${new Date(r.patient_notified_at).toLocaleString('en-NZ')}${r.patient_notified_method ? ` via ${r.patient_notified_method.replace('_', ' ')}` : ''}`}
            style={{ background: '#E0F2FE', color: '#075985', fontSize: '.625rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99, flexShrink: 0 }}>
            ✓ NOTIFIED
          </span>
        )}
      </div>
      {!alreadyNotified && (
        <div style={{ marginTop: '.625rem' }}>
          {!open ? (
            <button onClick={() => setOpen(true)}
              style={{ background: '#059669', color: 'white', border: 'none', padding: '6px 12px', borderRadius: 6, fontWeight: 700, fontSize: '.75rem', cursor: 'pointer', fontFamily: FF }}>
              Mark patient notified
            </button>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
              <select value={method} onChange={e => setMethod(e.target.value)}
                style={{ padding: '6px 8px', border: '1px solid #D1D5DB', borderRadius: 6, fontSize: '.75rem', fontFamily: FF, background: 'white' }}>
                <option value="phone">Phone call</option>
                <option value="sms">SMS</option>
                <option value="email">Email</option>
                <option value="in_person">In person</option>
                <option value="portal">Patient portal</option>
                <option value="other">Other</option>
              </select>
              <input type="text" value={notes} onChange={e => setNotes(e.target.value)}
                placeholder="Optional notes (voicemail left, what was discussed)"
                style={{ flex: 1, minWidth: 160, padding: '6px 8px', border: '1px solid #D1D5DB', borderRadius: 6, fontSize: '.75rem', fontFamily: FF }} />
              <button onClick={markNotified} disabled={saving}
                style={{ background: '#059669', color: 'white', border: 'none', padding: '6px 12px', borderRadius: 6, fontWeight: 700, fontSize: '.75rem', cursor: 'pointer', fontFamily: FF, opacity: saving ? .6 : 1 }}>
                {saving ? 'Saving…' : 'Save'}
              </button>
              <button onClick={() => { setOpen(false); setNotes(''); setErr('') }}
                style={{ background: 'none', border: 'none', color: '#6B7280', cursor: 'pointer', fontSize: '.75rem', fontFamily: FF }}>Cancel</button>
            </div>
          )}
          {err && <div style={{ color: '#991B1B', fontSize: '.6875rem', marginTop: 4 }}>{err}</div>}
        </div>
      )}
    </div>
  )
}

// Documents tab. Renders two cards:
//   1. Patient photos — anything with category='patient_photo' OR a
//      legacy row where mime_type starts with image/ (so HEIC/JPEG/PNG
//      uploads land here without needing to recategorise old rows).
//      Thumbnail grid for images that browsers can render (not HEIC).
//   2. Other documents — everything else that isn't Imaging/ACC/Labs.
// Both lists open DocumentPreviewModal rather than target=_blank, per
// Patrick 2026-12-29 feedback (new tabs break chart context).
function DocumentsSection({ documents, patientId, onChanged }) {
  const [preview, setPreview] = useState(null)

  const isPhoto = (d) => d.category === 'patient_photo'
    || (!d.category && /^image\//i.test(String(d.mime_type || '')))
  const photos = documents.filter(isPhoto)
  const others = documents.filter(d => !isPhoto(d))

  return (
    <>
      <DocumentPreviewModal item={preview} onClose={() => setPreview(null)} />

      {/* Patient photos — phone-camera uploads, ID photos, etc. */}
      <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }}>
        <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.25rem' }}>
          📷 Patient photos{photos.length > 0 ? ` (${photos.length})` : ''}
        </div>
        <div style={{ fontSize: '.6875rem', color: '#6B7280', marginBottom: '.75rem' }}>
          Photos the patient has sent in (rash shots, injury pics, ID, etc). HEIC uploads need macOS Preview or iOS to view.
        </div>
        <InlineUpload patientId={patientId} category="patient_photo"
          placeholder="e.g. Right thigh rash, 28 Dec"
          onUploaded={onChanged} />
        {photos.length === 0 ? (
          <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic', marginTop: '.75rem' }}>No photos on file.</div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: '.625rem', marginTop: '.75rem' }}>
            {photos.map(d => {
              const isHeic = /heic|heif/i.test(d.mime_type || '') || /\.heic(\?|$)/i.test(d.file_url || '')
              const thumb = d.file_url && !isHeic ? d.file_url : null
              return (
                <div key={d.id} onClick={() => setPreview(d)}
                  style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, overflow: 'hidden', cursor: 'pointer' }}>
                  <div style={{ width: '100%', aspectRatio: '1 / 1', background: '#E2E8F0', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
                    {thumb ? (
                      <img src={thumb} alt={d.title || d.file_name || 'photo'}
                        loading="lazy"
                        style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    ) : (
                      <div style={{ color: '#6B7280', fontSize: '.6875rem', textAlign: 'center', padding: 4 }}>
                        {isHeic ? '📱 HEIC' : '📎 file'}<br />
                        <span style={{ fontSize: '.625rem' }}>click to open</span>
                      </div>
                    )}
                  </div>
                  <div style={{ padding: '.375rem .5rem' }}>
                    <div style={{ fontSize: '.6875rem', fontWeight: 700, color: NAVY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.title || d.file_name || 'Photo'}</div>
                    <div style={{ fontSize: '.625rem', color: '#6B7280' }}>
                      {d.created_at ? new Date(d.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }) : ''}
                      {d.source === 'patient_upload' ? ' · patient' : ''}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Other documents — everything not Imaging/ACC/Lab/Photo. */}
      <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }}>
        <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.75rem' }}>
          📎 Other documents{others.length > 0 ? ` (${others.length})` : ''}
        </div>
        <InlineUpload patientId={patientId} category="other"
          placeholder="e.g. ID photo, consent form"
          onUploaded={onChanged} />
        {others.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '.375rem', marginTop: '.75rem' }}>
            {others.map(d => <DocumentRow key={d.id} doc={d} onChanged={onChanged} onOpen={setPreview} />)}
          </div>
        )}
      </div>
    </>
  )
}

// Notes tab — per-patient chart-level notes. Two separate free-text
// fields on the patients table: doctor_notes (clinical reasoning that
// isn't tied to a single encounter) and admin_notes (admin/billing/
// communication log). Both already live in the patients table (added
// task #118 era) and are allowlisted on _patients.js PATCH.
function NotesPanel({ patient, onSave }) {
  const [doctor, setDoctor] = useState(patient.doctor_notes || '')
  const [adminN, setAdminN] = useState(patient.admin_notes || '')
  const [savingD, setSavingD] = useState(false)
  const [savingA, setSavingA] = useState(false)
  const [flashD, setFlashD] = useState('')
  const [flashA, setFlashA] = useState('')

  // Reset local state if admin switches patient while the tab is mounted.
  React.useEffect(() => { setDoctor(patient.doctor_notes || '') ; setAdminN(patient.admin_notes || '') }, [patient.id])

  async function saveDoctor() {
    setSavingD(true); setFlashD('')
    try { await onSave('doctor_notes', doctor); setFlashD('Saved'); setTimeout(() => setFlashD(''), 2000) }
    catch (e) { setFlashD(e.message || 'Save failed') }
    setSavingD(false)
  }
  async function saveAdmin() {
    setSavingA(true); setFlashA('')
    try { await onSave('admin_notes', adminN); setFlashA('Saved'); setTimeout(() => setFlashA(''), 2000) }
    catch (e) { setFlashA(e.message || 'Save failed') }
    setSavingA(false)
  }

  const card = { background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }
  const label = { fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '.25rem' }
  const hint  = { fontSize: '.6875rem', color: '#6B7280', marginBottom: '.5rem' }
  const area  = { width: '100%', minHeight: 180, padding: '.625rem .75rem', border: '1px solid #D1D5DB', borderRadius: 8, fontFamily: FF, fontSize: '.875rem', lineHeight: 1.5, boxSizing: 'border-box', resize: 'vertical' }
  const btn   = { background: TEAL, color: 'white', border: 'none', borderRadius: 6, padding: '6px 14px', fontWeight: 700, fontSize: '.75rem', cursor: 'pointer', fontFamily: FF }

  return (
    <>
      <div style={card}>
        <div style={label}>🩺 Clinical notes</div>
        <div style={hint}>Running clinical notes, ongoing issues, context for future consults. Visible to all clinicians who open this chart.</div>
        <textarea value={doctor} onChange={e => setDoctor(e.target.value)} style={area} placeholder="e.g. On nortriptyline 25mg nocte for chronic L-sided migraines — prescribed by Patrick 12/Oct; patient re-presenting for refills every 2-3 months without escalation. Last GP visit July 2026." />
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: '.5rem' }}>
          <button onClick={saveDoctor} disabled={savingD || doctor === (patient.doctor_notes || '')} style={{ ...btn, opacity: (savingD || doctor === (patient.doctor_notes || '')) ? .5 : 1 }}>
            {savingD ? 'Saving…' : 'Save clinical note'}
          </button>
          {flashD && <span style={{ fontSize: '.75rem', color: flashD === 'Saved' ? '#059669' : '#DC2626', fontWeight: 600 }}>{flashD}</span>}
        </div>
      </div>

      <div style={card}>
        <div style={label}>📝 Admin notes</div>
        <div style={hint}>Non-clinical: billing queries, phone-call history, who left a voicemail, ticket refs. Not surfaced to patients.</div>
        <textarea value={adminN} onChange={e => setAdminN(e.target.value)} style={area} placeholder="e.g. 29/Dec called re invoice — confirmed card on file, re-sent receipt. 15/Dec left voicemail about result follow-up, patient called back same evening." />
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: '.5rem' }}>
          <button onClick={saveAdmin} disabled={savingA || adminN === (patient.admin_notes || '')} style={{ ...btn, opacity: (savingA || adminN === (patient.admin_notes || '')) ? .5 : 1 }}>
            {savingA ? 'Saving…' : 'Save admin note'}
          </button>
          {flashA && <span style={{ fontSize: '.75rem', color: flashA === 'Saved' ? '#059669' : '#DC2626', fontWeight: 600 }}>{flashA}</span>}
        </div>
      </div>
    </>
  )
}

// Snapshot: Epic-style one-screen summary. Compact cards for active meds,
// allergies, problem list (medical_history), recent labs (3 latest),
// recent imaging (3 latest), and the last 3 encounters. Each card is
// clickable (via onJump) to deep-link into the dedicated tab for detail.
function SnapshotPanel({ patient, history, imaging, imagingDocs, labResults, onJump, onSave }) {
  const recentLabs = (() => {
    if (!labResults || labResults.length === 0) return []
    // Group by test, take newest per test, then sort by date desc, top 6.
    const byTest = new Map()
    for (const r of labResults) {
      const prev = byTest.get(r.test_name)
      if (!prev || new Date(r.collected_at) > new Date(prev.collected_at)) byTest.set(r.test_name, r)
    }
    return Array.from(byTest.values())
      .sort((a, b) => new Date(b.collected_at) - new Date(a.collected_at))
      .slice(0, 6)
  })()
  const recentImaging = [...imaging, ...imagingDocs.map(d => ({ id: d.id, received_at: d.created_at, study_type: d.title || d.file_name, _doc: d }))]
    .sort((a, b) => new Date(b.received_at) - new Date(a.received_at))
    .slice(0, 4)
  const recentEncounters = history.slice(0, 3)

  const card = { background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '.875rem 1rem', marginBottom: '.75rem' }
  const header = { fontSize: '.75rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: '.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }
  const jumpLink = { background: 'none', border: 'none', color: TEAL, fontSize: '.6875rem', fontWeight: 600, cursor: 'pointer', fontFamily: FF, textDecoration: 'underline' }
  const empty = { fontSize: '.75rem', color: '#9CA3AF', fontStyle: 'italic' }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '.75rem' }}>
      {/* Active medications */}
      <div style={card}>
        <div style={header}><span>💊 Current medications</span></div>
        {patient.current_medications
          ? <div style={{ fontSize: '.8125rem', color: NAVY, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>{patient.current_medications}</div>
          : <div style={empty}>None recorded</div>}
      </div>

      {/* Problem list / medical history */}
      <div style={card}>
        <div style={header}><span>📋 Problem list / history</span></div>
        {patient.medical_history
          ? <div style={{ fontSize: '.8125rem', color: NAVY, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>{patient.medical_history}</div>
          : <div style={empty}>No history recorded</div>}
      </div>

      {/* Recent labs */}
      <div style={card}>
        <div style={header}>
          <span>🧪 Recent labs</span>
          {labResults.length > 0 && <button onClick={() => onJump('labs')} style={jumpLink}>Flowsheet →</button>}
        </div>
        {recentLabs.length === 0 ? (
          <div style={empty}>No results on file</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {recentLabs.map(r => {
              const abnormal = r.abnormal_flag && r.abnormal_flag !== 'N'
              return (
                <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: '.75rem', borderBottom: '1px dotted #F1F5F9', paddingBottom: 3 }}>
                  <span style={{ color: NAVY, fontWeight: 600 }}>{r.test_name}</span>
                  <span style={{ color: abnormal ? '#DC2626' : '#374151', fontWeight: abnormal ? 700 : 500 }}>
                    {r.result_value}{r.result_unit ? ` ${r.result_unit}` : ''}
                    {abnormal && <span style={{ fontSize: '.625rem', marginLeft: 4 }}>{r.abnormal_flag}</span>}
                    <span style={{ color: '#9CA3AF', fontWeight: 400, marginLeft: 6, fontSize: '.6875rem' }}>
                      {new Date(r.collected_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}
                    </span>
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Recent imaging */}
      <div style={card}>
        <div style={header}>
          <span>🩻 Recent imaging</span>
          {(imaging.length + imagingDocs.length) > 0 && <button onClick={() => onJump('imaging')} style={jumpLink}>All →</button>}
        </div>
        {recentImaging.length === 0 ? (
          <div style={empty}>No imaging on file</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {recentImaging.map(r => (
              <div key={r.id} style={{ fontSize: '.75rem', borderBottom: '1px dotted #F1F5F9', paddingBottom: 3 }}>
                <div style={{ color: NAVY, fontWeight: 600 }}>{r.study_type || 'Report'}{r.body_part ? ` · ${r.body_part}` : ''}</div>
                <div style={{ color: '#9CA3AF', fontSize: '.6875rem' }}>
                  {new Date(r.received_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                  {r.sender_name ? ` · ${r.sender_name}` : ''}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Recent encounters */}
      <div style={{ ...card, gridColumn: '1 / -1' }}>
        <div style={header}>
          <span>📅 Recent encounters</span>
          {history.length > 0 && <button onClick={() => onJump('encounters')} style={jumpLink}>All {history.length} →</button>}
        </div>
        {recentEncounters.length === 0 ? (
          <div style={empty}>No prior consults</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '.375rem' }}>
            {recentEncounters.map(c => {
              const dx = extractDiagnosis(c)
              return (
              <div key={c.id} style={{ display: 'flex', alignItems: 'baseline', gap: '.75rem', fontSize: '.8125rem', borderBottom: '1px dotted #F1F5F9', paddingBottom: '.375rem' }}>
                <span style={{ color: '#9CA3AF', fontSize: '.6875rem', minWidth: 90, whiteSpace: 'nowrap' }}>
                  {new Date(c.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                </span>
                <span style={{ color: NAVY, flex: 1, minWidth: 0, fontWeight: dx ? 600 : 400 }}>
                  {dx || c.chief_complaint || <em style={{ color: '#9CA3AF' }}>(no diagnosis)</em>}
                </span>
                <span style={{ color: '#6B7280', fontSize: '.6875rem' }}>
                  {c.provider_display_name || ''}
                </span>
              </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

// Extract a short "diagnosis" string from a consultation row. Prefers
// ACC Read Code (coded dx), then parsed Assessment from notes_final
// SOAP, then free-text diagnosis field, then chief_complaint as a last
// resort. Returns null if nothing is available.
function extractDiagnosis(c) {
  if (c.acc_read_code) return c.acc_read_code
  // notes_final is a JSON blob when the finaliser ran — it may carry
  // a diagnosis field or a SOAP-structured assessment.
  if (c.notes_final) {
    try {
      const parsed = typeof c.notes_final === 'string' ? JSON.parse(c.notes_final) : c.notes_final
      if (parsed?.diagnosis) return String(parsed.diagnosis).slice(0, 160)
      if (parsed?.assessment) return String(parsed.assessment).slice(0, 160)
      if (parsed?.soap?.assessment) return String(parsed.soap.assessment).slice(0, 160)
      // Some finalisers push the Dx into noteText prefixed with "A: "
      const m = parsed?.noteText && String(parsed.noteText).match(/(?:^|\n)\s*A(?:ssessment)?\s*[:\-]\s*([^\n]+)/i)
      if (m) return m[1].trim().slice(0, 160)
    } catch { /* not JSON — fall through */ }
  }
  return null
}

// Encounters: date / diagnosis / provider columns (Patrick 2026-12-29 —
// prior layout buried the diagnosis under a bold chief-complaint line).
// Click a row to expand finalised notes + actions.
function EncountersPanel({ history, expandedId, setExpandedId, onTaskFromConsult }) {
  if (history.length === 0) return (
    <div style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '2rem', textAlign: 'center', color: '#9CA3AF', fontSize: '.875rem' }}>
      No consults on file for this patient.
    </div>
  )
  return (
    <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem' }}>
      <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '1rem' }}>
        Consultation history ({history.length})
      </div>
      {/* Column header — 3 cols. Date / Diagnosis / Provider. */}
      <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr 180px auto', gap: '.75rem', alignItems: 'center', padding: '.375rem .75rem', fontSize: '.625rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.05em', borderBottom: '1px solid #E2E8F0', marginBottom: '.5rem' }}>
        <span>Date</span>
        <span>Diagnosis</span>
        <span>Provider</span>
        <span />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '.375rem' }}>
        {history.map(c => {
          const dx = extractDiagnosis(c)
          const chief = c.chief_complaint
          return (
          <div key={c.id} style={{ background: '#F8FAFC', borderRadius: 8, border: '1px solid #E2E8F0', overflow: 'hidden' }}>
            <button onClick={() => setExpandedId(expandedId === c.id ? null : c.id)}
              style={{ width: '100%', background: 'none', border: 'none', padding: '.625rem .75rem', cursor: 'pointer', textAlign: 'left', fontFamily: FF }}>
              <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr 180px auto', gap: '.75rem', alignItems: 'center' }}>
                <div style={{ fontSize: '.75rem', color: NAVY, fontWeight: 600 }}>
                  {new Date(c.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                  <div style={{ fontSize: '.625rem', color: '#6B7280', fontWeight: 400 }}>
                    {new Date(c.created_at).toLocaleTimeString('en-NZ', { hour: 'numeric', minute: '2-digit' })}
                  </div>
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '.8125rem', color: NAVY, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {dx || <span style={{ fontStyle: 'italic', color: '#9CA3AF', fontWeight: 500 }}>(no diagnosis)</span>}
                  </div>
                  {chief && chief !== dx && (
                    <div style={{ fontSize: '.6875rem', color: '#6B7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      CC: {chief}
                    </div>
                  )}
                </div>
                <div style={{ fontSize: '.75rem', color: '#374151', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {c.provider_display_name || <span style={{ color: '#9CA3AF' }}>—</span>}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  {c.prescription_issued && <Badge color={TEAL} bg="#EFF9F9">Rx</Badge>}
                  {c.referral_issued && <Badge color="#7C3AED" bg="#F5F3FF">Ref</Badge>}
                  {c.gp_letter_sent_at && <Badge color="#065F46" bg="#D1FAE5">GP</Badge>}
                  <span style={{ color: '#9CA3AF', fontSize: '.75rem', marginLeft: 4 }}>{expandedId === c.id ? '▲' : '▼'}</span>
                </div>
              </div>
              <div style={{ marginTop: '.375rem' }}>
                <JourneyTimeline consult={c} />
              </div>
            </button>
            <div style={{ padding: '0 1rem .75rem', display: 'flex', justifyContent: 'flex-end' }}>
              <button
                onClick={(e) => { e.stopPropagation(); onTaskFromConsult(c.id) }}
                style={{ background: 'none', border: `1px solid ${TEAL}`, color: TEAL, borderRadius: 6, padding: '4px 10px', fontSize: '.75rem', fontWeight: 700, cursor: 'pointer', fontFamily: FF }}>
                ➕ Task from this consult
              </button>
            </div>
            {expandedId === c.id && c.notes_final && (() => {
              let parsed = null
              try { parsed = JSON.parse(c.notes_final) } catch {}
              const noteText = parsed?.noteText || (typeof c.notes_final === 'string' && !c.notes_final.startsWith('{') ? c.notes_final : null)
              const actions = Array.isArray(parsed?.actions) ? parsed.actions : []
              const safety = parsed?.safetyNet?.text || null
              return (
                <div style={{ padding: '0 1rem 1rem', borderTop: '1px solid #E2E8F0' }}>
                  <div style={{ fontSize: '.75rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.04em', margin: '.5rem 0 .25rem' }}>Finalised notes</div>
                  {noteText ? (
                    <div style={{ fontSize: '.875rem', color: '#374151', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{noteText}</div>
                  ) : (
                    <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic' }}>No narrative — see actions below.</div>
                  )}
                  {actions.length > 0 && (
                    <div style={{ marginTop: '.75rem' }}>
                      <div style={{ fontSize: '.6875rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: '.25rem' }}>Actions</div>
                      {actions.map((a, i) => (
                        <div key={i} style={{ fontSize: '.8125rem', color: '#374151', marginBottom: 2 }}>
                          {a.type === 'prescription'
                            ? `💊 ${a.drug || 'Rx'}${a.directions ? ' — ' + a.directions : ''}${a.pharmacy ? ' → ' + a.pharmacy : ''}`
                            : a.type === 'referral'
                              ? `🩻 ${a.scan_type || a.body_part || 'Referral'}${a.clinic ? ' → ' + a.clinic : ''}`
                              : `• ${a.type || 'action'}${a.drug ? ': ' + a.drug : ''}`}
                        </div>
                      ))}
                    </div>
                  )}
                  {safety && (
                    <div style={{ marginTop: '.75rem', padding: '.5rem .75rem', background: '#FFFBEB', borderRadius: 6, borderLeft: '3px solid #F59E0B' }}>
                      <div style={{ fontSize: '.6875rem', fontWeight: 700, color: '#92400E', textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: '.25rem' }}>Safety-netting</div>
                      <div style={{ fontSize: '.8125rem', color: '#78350F', whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>{safety}</div>
                    </div>
                  )}
                </div>
              )
            })()}
          </div>
        )})}
      </div>
    </div>
  )
}

function PatientProfile({ patientId, onClose, onMerge }) {
  const [patient, setPatient]   = useState(null)
  const [history, setHistory]   = useState([])
  const [loading, setLoading]   = useState(true)
  const [expandedId, setExpandedId] = useState(null)
  const [mergeMode, setMergeMode]   = useState(false)
  const [mergeTarget, setMergeTarget] = useState('')
  const [merging, setMerging]   = useState(false)
  const [taskModalOpen, setTaskModalOpen] = useState(false)
  const [taskParentId, setTaskParentId]   = useState(null)  // null = admin picks; set = pre-filled from a consult row
  const [taskFlash, setTaskFlash]         = useState(null)
  const [sendBackOpen, setSendBackOpen]   = useState(false)
  // Epic-style chart section navigation. Snapshot is the default landing.
  const [activeTab, setActiveTab] = useState('snapshot')
  // Break-glass gate (task #777). HDC accountability requires a documented
  // reason when admin opens a patient chart outside a scheduled consult.
  // Cached per-session in sessionStorage so admin isn't re-prompted on
  // every nav; cleared on browser close or sign-out.
  const [bgGranted, setBgGranted] = useState(() => {
    try { return !!sessionStorage.getItem(`tere_admin_bg_${patientId}`) } catch { return false }
  })
  // Imaging + documents + lab results loaded independently so panels
  // refresh after Mark Notified / upload actions without reloading
  // the whole chart.
  const [imaging, setImaging]   = useState([])
  const [documents, setDocuments] = useState([])
  const [labResults, setLabResults] = useState([])

  const loadImaging = useCallback(async () => {
    try {
      const r = await apiFetch(`/api/radiology-reports?patient_id=${encodeURIComponent(patientId)}`)
      const d = await r.json()
      setImaging(Array.isArray(d.reports) ? d.reports : [])
    } catch { setImaging([]) }
  }, [patientId])

  const loadDocuments = useCallback(async () => {
    try {
      const r = await apiFetch(`/api/patient-documents?patientId=${encodeURIComponent(patientId)}`)
      const d = await r.json()
      setDocuments(Array.isArray(d.documents) ? d.documents : [])
    } catch { setDocuments([]) }
  }, [patientId])

  const loadLabs = useCallback(async () => {
    try {
      const r = await apiFetch(`/api/lab-results?patient_id=${encodeURIComponent(patientId)}`)
      const d = await r.json()
      setLabResults(Array.isArray(d.results) ? d.results : [])
    } catch { setLabResults([]) }
  }, [patientId])

  useEffect(() => {
    // Only fetch PHI after break-glass has been recorded. If the admin
    // dismisses the gate (onCancel), they are routed back to the list
    // before any patient data hits the client.
    if (!bgGranted) return
    async function load() {
      try {
        const [pt, hist] = await Promise.all([
          getPatient(patientId),
          getPatientConsultations(patientId, 20),
        ])
        setPatient(pt)
        setHistory(hist)
      } catch {} finally { setLoading(false) }
    }
    load()
    loadImaging()
    loadDocuments()
    loadLabs()
  }, [patientId, bgGranted, loadImaging, loadDocuments, loadLabs])

  async function save(field, value) {
    await updatePatient(patientId, { [field]: value })
    setPatient(p => ({ ...p, [field]: value }))
  }

  async function savePatch(patch) {
    await updatePatient(patientId, patch)
    setPatient(p => ({ ...p, ...patch }))
  }

  async function doMerge() {
    if (!mergeTarget.trim()) return
    setMerging(true)
    try {
      await mergePatients(patientId, mergeTarget.trim())
      onMerge()
    } catch(e) { alert('Merge failed: ' + (e?.message || e)) }
    setMerging(false)
  }

  if (!bgGranted) return (
    <AdminPatientBreakGlassPrompt
      patientId={patientId}
      // Patient name is intentionally NOT passed here — we haven't fetched
      // the patient row yet, by design. Admin sees only the id until they
      // justify access.
      patientName={null}
      onGranted={() => setBgGranted(true)}
      onCancel={onClose}
    />
  )
  if (loading) return (
    <div style={{ padding: '3rem', textAlign: 'center', color: '#9CA3AF' }}>Loading…</div>
  )
  if (!patient) return (
    <div style={{ padding: '3rem', textAlign: 'center', color: '#9CA3AF' }}>Patient not found</div>
  )

  const dob = patient.date_of_birth
    ? formatDob(patient.date_of_birth, { day: 'numeric', month: 'long', year: 'numeric' })
    : '—'

  // Age for the storyboard banner. Falls back to raw DOB if parse fails.
  const age = patient.date_of_birth ? calculateAge(patient.date_of_birth) : null
  const hasAllergies = patient.allergies && String(patient.allergies).trim().length > 0

  return (
    <div style={{ fontFamily: FF }}>
      {/* Back button */}
      <button onClick={onClose}
        style={{ background: 'none', border: 'none', color: TEAL, fontSize: '.8125rem', fontWeight: 600, cursor: 'pointer', fontFamily: FF, padding: '.25rem 0', marginBottom: '.5rem', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        ← Back to patients
      </button>

      {/* Storyboard banner. Epic-style dense horizontal strip showing the
          whole patient context at a glance: name, DOB + age, NHI, GP,
          pharmacy, visit count, last seen. Keeps all the re-queue + task
          actions on the right so admin workflow stays one click away. */}
      <div style={{ background: 'white', border: '1px solid #E2E8F0', borderLeft: `4px solid ${NAVY}`, borderRadius: 8, padding: '.75rem 1rem', marginBottom: '.5rem', display: 'flex', alignItems: 'center', gap: '1.25rem', flexWrap: 'wrap' }}>
        <div style={{ flex: '0 1 auto', minWidth: 220 }}>
          <div style={{ fontSize: '1.125rem', fontWeight: 800, color: NAVY, lineHeight: 1.2 }}>
            {patient.last_name?.toUpperCase()}, {patient.first_name}
          </div>
          <div style={{ fontSize: '.75rem', color: '#6B7280', marginTop: 2 }}>
            {age != null ? `${age}y · ` : ''}{dob}
          </div>
        </div>
        <StoryboardField label="NHI" value={patient.nhi || '—'} mono />
        <StoryboardField label="GP"  value={patient.gp_name || '—'} />
        <StoryboardField label="GP clinic" value={patient.gp_clinic || '—'} />
        <StoryboardField label="Pharmacy" value={patient.pharmacy_name || '—'} />
        <StoryboardField label="Visits" value={patient.total_consultations || 0} />
        <StoryboardField label="Last seen" value={patient.last_consultation_at
          ? new Date(patient.last_consultation_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })
          : '—'} />
        <div style={{ flex: 1 }} />
        <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
          <button
            onClick={() => setSendBackOpen(true)}
            title="Admin: re-queue patient and choose billing treatment (reopen vs new consult + fee waiver). NOT a 'go back' button."
            style={{ background: 'white', color: NAVY, border: `1.5px solid ${NAVY}`, borderRadius: 6, padding: '.375rem .75rem', fontWeight: 700, fontSize: '.75rem', cursor: 'pointer', fontFamily: FF, whiteSpace: 'nowrap' }}>
            🔁 Re-queue
          </button>
          <button
            onClick={() => { setTaskParentId(null); setTaskModalOpen(true) }}
            disabled={history.length === 0}
            title={history.length === 0 ? 'Patient has no prior consults — a task must attach to a completed consult' : 'Create a provider task (represcribe, callback, review result, etc.)'}
            style={{ background: history.length === 0 ? '#E2E8F0' : TEAL, color: history.length === 0 ? '#9CA3AF' : 'white', border: 'none', borderRadius: 6, padding: '.375rem .75rem', fontWeight: 700, fontSize: '.75rem', cursor: history.length === 0 ? 'not-allowed' : 'pointer', fontFamily: FF, whiteSpace: 'nowrap' }}>
            ➕ Task
          </button>
        </div>
      </div>

      {/* Allergy alert. Epic shows allergies as a red strip at the top of
          every chart screen; same posture here. Expandable if admin wants
          to edit (jumps to the edit field below). */}
      {hasAllergies ? (
        <div style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderLeft: '4px solid #DC2626', borderRadius: 6, padding: '.625rem .875rem', marginBottom: '.5rem', display: 'flex', alignItems: 'center', gap: '.625rem' }}>
          <div style={{ fontSize: '1rem' }}>⚠️</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: '.6875rem', fontWeight: 700, color: '#991B1B', textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: 1 }}>Allergies</div>
            <div style={{ fontSize: '.875rem', color: '#991B1B', fontWeight: 600, whiteSpace: 'pre-wrap', lineHeight: 1.35 }}>{patient.allergies}</div>
          </div>
        </div>
      ) : (
        <div style={{ background: '#F0FDF4', border: '1px solid #BBF7D0', borderLeft: '4px solid #059669', borderRadius: 6, padding: '.5rem .875rem', marginBottom: '.5rem', display: 'flex', alignItems: 'center', gap: '.625rem' }}>
          <div style={{ fontSize: '.875rem' }}>✓</div>
          <div style={{ fontSize: '.75rem', color: '#065F46', fontWeight: 700 }}>NKDA · No known drug allergies on file</div>
        </div>
      )}

      {/* Chips row — research consent, non-English language. Kept subtle. */}
      {(patient.research_consent || (patient.preferred_language && patient.preferred_language !== 'en')) && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: '.75rem' }}>
          {patient.research_consent && <Badge color="#065F46" bg="#D1FAE5">Research consent ✓</Badge>}
          {patient.preferred_language && patient.preferred_language !== 'en' && <Badge color={TEAL} bg="#EFF9F9">{patient.preferred_language.toUpperCase()}</Badge>}
        </div>
      )}

      {sendBackOpen && (
        <SendBackToQueueModal
          patient={patient}
          onClose={() => setSendBackOpen(false)}
          onDone={() => { setTaskFlash('Patient re-queued.') ; setTimeout(() => setTaskFlash(null), 3000) }}
        />
      )}

      {taskFlash && (
        <div style={{ background: '#D1FAE5', color: '#065F46', padding: '.5rem .875rem', borderRadius: 6, marginBottom: '.75rem', fontSize: '.8125rem', fontWeight: 600 }}>
          {taskFlash}
        </div>
      )}

      <ChartSectionTabs
        active={activeTab}
        onChange={setActiveTab}
        counts={{
          labs: new Set(labResults.map(r => r.test_name)).size,
          imaging: imaging.length + documents.filter(d => d.category === 'imaging').length,
          encounters: history.length,
          documents: documents.filter(d => d.category !== 'imaging').length,
          notes: (patient.doctor_notes ? 1 : 0) + (patient.admin_notes ? 1 : 0),
        }}
      />

      {activeTab === 'snapshot' && (
        <SnapshotPanel
          patient={patient}
          history={history}
          imaging={imaging}
          imagingDocs={documents.filter(d => d.category === 'imaging')}
          labResults={labResults}
          onJump={setActiveTab}
          onSave={save}
        />
      )}

      {activeTab === 'notes' && <NotesPanel patient={patient} onSave={save} />}

      {activeTab === 'labs' && <LabsFlowsheet results={labResults} />}

      {activeTab === 'imaging' && (
        <ImagingSection
          reports={imaging}
          imagingDocs={documents.filter(d => d.category === 'imaging')}
          patientId={patientId}
          onReportsChanged={loadImaging}
          onDocsChanged={loadDocuments}
        />
      )}

      {activeTab === 'encounters' && (
        <EncountersPanel
          history={history}
          expandedId={expandedId}
          setExpandedId={setExpandedId}
          onTaskFromConsult={(cId) => { setTaskParentId(cId); setTaskModalOpen(true) }}
        />
      )}

      {activeTab === 'documents' && (
        <DocumentsSection
          documents={documents.filter(d => d.category !== 'imaging')}
          patientId={patientId}
          onChanged={loadDocuments}
        />
      )}

      {activeTab === 'admin' && (
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1.5rem' }}>
        {/* Left column */}
        <div>
          <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }}>
            <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '1rem' }}>Identity</div>
            <EditableField label="First name" value={patient.first_name} inputType="text" onSave={v => save('first_name', v.trim())} />
            <EditableField label="Last name"  value={patient.last_name}  inputType="text" onSave={v => save('last_name', v.trim())} />
            <EditableField label="Date of birth" value={patient.date_of_birth} inputType="date" onSave={v => save('date_of_birth', v || null)} />
          </div>

          <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }}>
            <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '1rem' }}>Contact</div>
            <EditableField label="Phone"  value={patient.phone}  onSave={v => save('phone', v)} />
            <EditableField label="Email"  value={patient.email}  onSave={v => save('email', v)} />
            <EditableField label="NHI"    value={patient.nhi}    onSave={v => save('nhi', v)} />
            {/* Street address — rendered on prescription PDFs per Medicines
                Regulations content requirements. Captured at triage via
                AITriage but WorkIntake makes it optional, so edit here is
                the escape hatch when a pharmacy needs it added. */}
            <EditableField label="Address" value={patient.address} onSave={v => save('address', v)} />
          </div>

          <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }}>
            <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '1rem' }}>Healthcare</div>
            <EditableField label="GP"       value={patient.gp_name}     onSave={v => save('gp_name', v)} />
            <EditableField label="GP clinic" value={patient.gp_clinic}  onSave={v => save('gp_clinic', v)} />
            <PharmacyPickerField patient={patient} onSave={savePatch} />
          </div>

          <div style={{ background: '#FEF2F2', borderRadius: 12, border: '1px solid #FECACA', padding: '1.25rem', marginBottom: '1rem' }}>
            <div style={{ fontWeight: 700, color: '#991B1B', fontSize: '.9375rem', marginBottom: '1rem' }}>⚠ Allergies</div>
            <EditableField label="" value={patient.allergies} onSave={v => save('allergies', v)} />
          </div>
        </div>

        {/* Right column */}
        <div>
          <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }}>
            <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '1rem' }}>Current medications</div>
            <EditableField label="" value={patient.current_medications} onSave={v => save('current_medications', v)} />
          </div>

          <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }}>
            <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '1rem' }}>Medical history</div>
            <EditableField label="" value={patient.medical_history} onSave={v => save('medical_history', v)} />
          </div>
        </div>
      </div>
      )}

      {/* Past consultations — rendered inside Encounters tab via
          EncountersPanel; kept here only as legacy scaffolding to mark
          where the old inline block used to live. */}
      {false && history.length > 0 && (
        <div style={{ background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', padding: '1.25rem', marginBottom: '1rem' }}>
          <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem', marginBottom: '1rem' }}>
            Consultation history ({history.length})
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
            {history.map(c => (
              <div key={c.id} style={{ background: '#F8FAFC', borderRadius: 8, border: '1px solid #E2E8F0', overflow: 'hidden' }}>
                <button onClick={() => setExpandedId(expandedId === c.id ? null : c.id)}
                  style={{ width: '100%', background: 'none', border: 'none', padding: '.75rem 1rem', cursor: 'pointer', textAlign: 'left', fontFamily: FF }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: '.75rem', marginBottom: '.5rem' }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: '.875rem', fontWeight: 600, color: NAVY, marginBottom: 2 }}>{c.chief_complaint || <span style={{ fontStyle: 'italic', color: '#9CA3AF' }}>No chief complaint captured</span>}</div>
                      <div style={{ fontSize: '.75rem', color: '#6B7280' }}>
                        {new Date(c.created_at).toLocaleString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })}
                        {c.provider_display_name ? ` · ${c.provider_display_name}` : ''}
                        {c.acc_read_code ? ` · ${c.acc_read_code}` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 4 }}>
                      {c.prescription_issued && <Badge color={TEAL} bg="#EFF9F9">Rx</Badge>}
                      {c.referral_issued && <Badge color="#7C3AED" bg="#F5F3FF">Ref</Badge>}
                      {c.gp_letter_sent_at && <Badge color="#065F46" bg="#D1FAE5">GP letter</Badge>}
                    </div>
                    <span style={{ color: '#9CA3AF', fontSize: '.75rem' }}>{expandedId === c.id ? '▲' : '▼'}</span>
                  </div>
                  <JourneyTimeline consult={c} />
                </button>
                {/* Per-consult inline task launcher. Pre-fills parent_consult_id
                    so admin can represcribe against this specific past consult. */}
                <div style={{ padding: '0 1rem .75rem', display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    onClick={(e) => { e.stopPropagation(); setTaskParentId(c.id); setTaskModalOpen(true) }}
                    style={{
                      background: 'none', border: `1px solid ${TEAL}`, color: TEAL,
                      borderRadius: 6, padding: '4px 10px', fontSize: '.75rem',
                      fontWeight: 700, cursor: 'pointer', fontFamily: FF,
                    }}>
                    ➕ Task from this consult
                  </button>
                </div>
                {expandedId === c.id && c.notes_final && (() => {
                  // notes_final is a JSON string carrying { noteText, actions,
                  // safetyNet, workCapacity, ... }. Dumping it raw leaked
                  // the whole blob (JSON braces, escaped \n, trailing
                  // workCapacity fields) into the chart. Parse → render
                  // noteText + a short structured summary; fall back to raw
                  // only if parse fails (legacy plain-text notes).
                  let parsed = null
                  try { parsed = JSON.parse(c.notes_final) } catch {}
                  const noteText = parsed?.noteText || (typeof c.notes_final === 'string' && !c.notes_final.startsWith('{') ? c.notes_final : null)
                  const actions = Array.isArray(parsed?.actions) ? parsed.actions : []
                  const safety = parsed?.safetyNet?.text || null
                  return (
                    <div style={{ padding: '0 1rem 1rem', borderTop: '1px solid #E2E8F0' }}>
                      <div style={{ fontSize: '.75rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.04em', margin: '.5rem 0 .25rem' }}>Finalised notes</div>
                      {noteText ? (
                        <div style={{ fontSize: '.875rem', color: '#374151', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{noteText}</div>
                      ) : (
                        <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic' }}>No narrative — see actions below.</div>
                      )}
                      {actions.length > 0 && (
                        <div style={{ marginTop: '.75rem' }}>
                          <div style={{ fontSize: '.6875rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: '.25rem' }}>Actions</div>
                          {actions.map((a, i) => (
                            <div key={i} style={{ fontSize: '.8125rem', color: '#374151', marginBottom: 2 }}>
                              {a.type === 'prescription'
                                ? `💊 ${a.drug || 'Rx'}${a.directions ? ' — ' + a.directions : ''}${a.pharmacy ? ' → ' + a.pharmacy : ''}`
                                : a.type === 'referral'
                                  ? `🩻 ${a.scan_type || a.body_part || 'Referral'}${a.clinic ? ' → ' + a.clinic : ''}`
                                  : `• ${a.type || 'action'}${a.drug ? ': ' + a.drug : ''}`}
                            </div>
                          ))}
                        </div>
                      )}
                      {safety && (
                        <div style={{ marginTop: '.75rem', padding: '.5rem .75rem', background: '#FFFBEB', borderRadius: 6, borderLeft: '3px solid #F59E0B' }}>
                          <div style={{ fontSize: '.6875rem', fontWeight: 700, color: '#92400E', textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: '.25rem' }}>Safety-netting</div>
                          <div style={{ fontSize: '.8125rem', color: '#78350F', whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>{safety}</div>
                        </div>
                      )}
                    </div>
                  )
                })()}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Merge duplicates — admin tab only. */}
      {activeTab === 'admin' && (
      <div style={{ background: '#FFFBEB', borderRadius: 12, border: '1px solid #FDE68A', padding: '1.25rem', marginBottom: '1rem' }}>
        <div style={{ fontWeight: 700, color: '#92400E', fontSize: '.9375rem', marginBottom: '.5rem' }}>Merge duplicate records</div>
        <div style={{ fontSize: '.8125rem', color: '#78350F', marginBottom: '.75rem' }}>
          Merge another patient ID into this record. All their consultations will be reassigned here and the duplicate deleted.
        </div>
        {!mergeMode ? (
          <button onClick={() => setMergeMode(true)}
            style={{ background: '#F59E0B', color: 'white', border: 'none', borderRadius: 7, padding: '7px 14px', fontWeight: 700, fontSize: '.8125rem', cursor: 'pointer', fontFamily: FF }}>
            Merge patients…
          </button>
        ) : (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              value={mergeTarget}
              onChange={e => setMergeTarget(e.target.value)}
              placeholder="Secondary patient UUID to merge in"
              style={{ flex: 1, minWidth: 200, padding: '.5rem .75rem', border: '1.5px solid #FDE68A', borderRadius: 7, fontFamily: FF, fontSize: '.875rem' }}
            />
            <button onClick={doMerge} disabled={merging || !mergeTarget.trim()}
              style={{ background: '#DC2626', color: 'white', border: 'none', borderRadius: 7, padding: '7px 14px', fontWeight: 700, fontSize: '.8125rem', cursor: 'pointer', fontFamily: FF, opacity: merging ? .6 : 1 }}>
              {merging ? 'Merging…' : 'Confirm merge'}
            </button>
            <button onClick={() => { setMergeMode(false); setMergeTarget('') }}
              style={{ background: 'none', border: 'none', color: '#6B7280', cursor: 'pointer', fontFamily: FF, fontSize: '.875rem' }}>Cancel</button>
          </div>
        )}
      </div>
      )}

      {taskModalOpen && (
        <CreateProviderTaskModal
          patient={patient}
          defaultParentConsultId={taskParentId}
          onClose={() => setTaskModalOpen(false)}
          onDone={(task) => {
            setTaskModalOpen(false)
            const where = task?.assigned_to ? "to the assigned provider's inbox" : 'to the open pool'
            setTaskFlash(`Task created — sent ${where}. SMS notification fired.`)
            setTimeout(() => setTaskFlash(null), 4000)
          }}
        />
      )}
    </div>
  )
}

export default function AdminPatients({ embedded }) {
  const [patients, setPatients]   = useState([])
  const [total, setTotal]         = useState(0)
  const [loading, setLoading]     = useState(true)
  const [search, setSearch]       = useState('')
  const [offset, setOffset]       = useState(0)
  const [selected, setSelected]   = useState(null) // patient id
  const LIMIT = 25

  const load = useCallback(async (q = search, off = offset) => {
    setLoading(true)
    try {
      const { data, count } = await getPatients({ search: q, limit: LIMIT, offset: off })
      setPatients(data)
      setTotal(count)
    } catch {} finally { setLoading(false) }
  }, [search, offset])

  useEffect(() => { load() }, [])

  function handleSearch(e) {
    setSearch(e.target.value)
    setOffset(0)
    load(e.target.value, 0)
  }

  const card = { background: 'white', borderRadius: 12, border: '1px solid #E2E8F0', overflow: 'hidden' }

  if (selected) return (
    <div style={{ ...(embedded ? {} : { padding: '1.5rem', maxWidth: 1100, margin: '0 auto' }) }}>
      <PatientProfile
        patientId={selected}
        onClose={() => setSelected(null)}
        onMerge={() => { setSelected(null); load() }}
      />
    </div>
  )

  return (
    <div style={{ ...(embedded ? {} : { padding: '1.5rem', maxWidth: 1100, margin: '0 auto' }) }}>
      {/* Search + count */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
        <input
          value={search}
          onChange={handleSearch}
          placeholder="Search by name, DOB, address, phone, email or NHI…"
          style={{ flex: 1, minWidth: 220, padding: '.625rem .875rem', border: '1.5px solid #E2E8F0', borderRadius: 8, fontFamily: FF, fontSize: '.9rem', outline: 'none' }}
        />
        <div style={{ fontSize: '.875rem', color: '#6B7280', whiteSpace: 'nowrap' }}>
          {total.toLocaleString()} patient{total !== 1 ? 's' : ''}
        </div>
      </div>

      {/* Table */}
      <div style={card}>
        {loading ? (
          <div style={{ padding: '3rem', textAlign: 'center', color: '#9CA3AF' }}>Loading…</div>
        ) : patients.length === 0 ? (
          <div style={{ padding: '3rem', textAlign: 'center', color: '#9CA3AF' }}>
            {search ? 'No patients match that search.' : 'No patient records yet. Run supabase-patients-migration.sql to back-fill from existing consultations.'}
          </div>
        ) : (
          <>
            {/* Desktop table header */}
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1.1fr) minmax(0, .9fr) minmax(0, 1.1fr) minmax(0, .8fr) minmax(0, 1fr) minmax(0, .7fr)', columnGap: '1rem', padding: '.75rem 1.25rem', borderBottom: '1px solid #F1F5F9', background: '#F8FAFC' }}>
              {['Name', 'DOB', 'NHI', 'Phone', 'Total visits', 'Last visit', 'Research'].map(h => (
                <div key={h} style={{ fontSize: '.6875rem', fontWeight: 700, color: '#9CA3AF', textTransform: 'uppercase', letterSpacing: '.04em' }}>{h}</div>
              ))}
            </div>
            {patients.map(p => (
              <button key={p.id} onClick={() => setSelected(p.id)}
                style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1.1fr) minmax(0, .9fr) minmax(0, 1.1fr) minmax(0, .8fr) minmax(0, 1fr) minmax(0, .7fr)', columnGap: '1rem', padding: '1rem 1.25rem', borderBottom: '1px solid #F1F5F9', width: '100%', background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left', fontFamily: FF, transition: 'background .1s' }}
                onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
                onMouseLeave={e => e.currentTarget.style.background = 'none'}>
                <div style={{ minWidth: 0 }}>
                  {/* IN-3589 Round 3 item #9 (Noel Babu 2026-12-20): the
                      previous ellipsis + native-title tooltip clipped the
                      family name of long-name HNZ test personas. Wrap on
                      space instead — the row gets a hair taller for long
                      names but the clinician never loses the back half of
                      the family name. No tooltip needed when the full name
                      is on-screen. */}
                  <div style={{ fontWeight: 600, color: NAVY, fontSize: '.9375rem', lineHeight: 1.25, wordBreak: 'break-word' }}>
                    {p.first_name} {p.last_name}
                  </div>
                  <div
                    title={p.email || ''}
                    style={{ fontSize: '.75rem', color: '#9CA3AF', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                  >{p.email || '—'}</div>
                </div>
                <div style={{ fontSize: '.875rem', color: '#374151', alignSelf: 'center', whiteSpace: 'nowrap' }}>
                  {p.date_of_birth ? formatDob(p.date_of_birth) : '—'}
                </div>
                <div style={{ fontSize: '.875rem', color: '#374151', alignSelf: 'center', whiteSpace: 'nowrap' }}>{p.nhi || '—'}</div>
                <div style={{ fontSize: '.875rem', color: '#374151', alignSelf: 'center', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.phone || '—'}</div>
                <div style={{ fontSize: '.875rem', color: '#374151', alignSelf: 'center', whiteSpace: 'nowrap' }}>{p.total_consultations || 0}</div>
                <div style={{ fontSize: '.875rem', color: '#374151', alignSelf: 'center', whiteSpace: 'nowrap' }}>
                  {p.last_consultation_at
                    ? new Date(p.last_consultation_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })
                    : '—'}
                </div>
                <div style={{ alignSelf: 'center' }}>
                  {p.research_consent
                    ? <span style={{ background: '#D1FAE5', color: '#065F46', fontSize: '.6875rem', fontWeight: 700, padding: '2px 7px', borderRadius: 99 }}>Yes</span>
                    : <span style={{ background: '#F3F4F6', color: '#9CA3AF', fontSize: '.6875rem', fontWeight: 600, padding: '2px 7px', borderRadius: 99 }}>No</span>}
                </div>
              </button>
            ))}

            {/* Pagination */}
            {total > LIMIT && (
              <div style={{ padding: '1rem 1.25rem', display: 'flex', gap: '.5rem', alignItems: 'center', justifyContent: 'flex-end', borderTop: '1px solid #F1F5F9' }}>
                <span style={{ fontSize: '.875rem', color: '#6B7280' }}>
                  {offset + 1}–{Math.min(offset + LIMIT, total)} of {total}
                </span>
                <button onClick={() => { const o = Math.max(0, offset - LIMIT); setOffset(o); load(search, o) }}
                  disabled={offset === 0}
                  style={{ background: 'none', border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '5px 10px', cursor: 'pointer', fontFamily: FF, fontSize: '.875rem', opacity: offset === 0 ? .4 : 1 }}>
                  ← Prev
                </button>
                <button onClick={() => { const o = offset + LIMIT; setOffset(o); load(search, o) }}
                  disabled={offset + LIMIT >= total}
                  style={{ background: 'none', border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '5px 10px', cursor: 'pointer', fontFamily: FF, fontSize: '.875rem', opacity: offset + LIMIT >= total ? .4 : 1 }}>
                  Next →
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
