// FlowsheetView — Epic-style time-series grid of vitals + labs.
//
// Rows = measurement types (HR, BP, SpO2, HbA1c, eGFR, etc). Columns =
// dates (consultations or lab-collection days), newest left. Built for
// chronic-disease monitoring in the GP PMS surface: HbA1c every 3 months
// in diabetes, BP every visit in hypertension, eGFR over years in CKD.
//
// Pure component: consumes consultations, labResults, validationReadings
// as props. No data fetching, no side effects beyond React state for the
// filter toggles. Integrator (ClinicianPatient.jsx) is expected to feed
// `history` already loaded on the chart.
//
// Visualisation is pure inline SVG — no new dependencies. Each row carries
// a ~80px sparkline at the far right showing trend over the visible range.

import React, { useMemo, useState } from 'react'

const NAVY      = '#0D2B45'
const TEAL      = '#0B6E76'
const TEAL_LITE = '#D4EEF0'
const FF        = 'Plus Jakarta Sans, sans-serif'
const RED       = '#DC2626'
const AMBER     = '#B45309'
const MUTED     = '#9CA3AF'
const BORDER    = '#E2E8F0'
const SOFT      = '#F8FAFC'

// Range options for the date filter. Values in days; null = no cap.
const RANGES = [
  { key: '12m', label: 'Last 12m', days: 365 },
  { key: '2y',  label: 'Last 2y',  days: 365 * 2 },
  { key: '5y',  label: 'Last 5y',  days: 365 * 5 },
  { key: 'all', label: 'All',      days: null },
]

// Lab-name synonyms. Keyed by canonical row id. The matcher lowercases
// + strips non-alphanumerics on both sides before comparing, so entries
// here are already normalised. Add synonyms liberally — labs in NZ go out
// under a dozen different HL7 observation names.
const LAB_SYNONYMS = {
  hba1c:        ['hba1c', 'glycatedhaemoglobin', 'glycatedhemoglobin', 'a1c', 'haemoglobina1c', 'hemoglobina1c', 'hgba1c'],
  glucose:      ['fastingglucose', 'glucose', 'fastingbloodglucose', 'fbg', 'bsl', 'bloodsugar'],
  cholesterol:  ['cholesterol', 'totalcholesterol', 'cholesteroltotal', 'tc'],
  ldl:          ['ldl', 'ldlcholesterol', 'ldlc'],
  hdl:          ['hdl', 'hdlcholesterol', 'hdlc'],
  trig:         ['triglycerides', 'trig', 'triglyceride', 'tg'],
  egfr:         ['egfr', 'estimatedgfr', 'estimatedglomerularfiltrationrate', 'gfr'],
  creatinine:   ['creatinine', 'serumcreatinine', 'creat'],
  potassium:    ['potassium', 'serumpotassium', 'k'],
  sodium:       ['sodium', 'serumsodium', 'na'],
  haemoglobin:  ['haemoglobin', 'hemoglobin', 'hb', 'hgb'],
  wcc:          ['whitecells', 'whitecellcount', 'whitebloodcells', 'wcc', 'wbc', 'leukocytes'],
  platelets:    ['platelets', 'platelet', 'plt'],
  ferritin:     ['ferritin', 'serumferritin'],
  crp:          ['crp', 'creactiveprotein'],
  tsh:          ['tsh', 'thyroidstimulatinghormone', 'thyrotropin'],
  vitd:         ['vitamind', 'vitd', '25hydroxyvitamind', '25ohd', 'vitamind25oh'],
  acr:          ['urineacr', 'acr', 'albumincreatinineratio', 'microalbumin', 'urinealbumincreatinineratio'],
}

function normLab(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

// Row definitions. `kind`:
//   'vital' — reads from consultations[].vitals + biometrics columns
//   'lab'   — reads from labResults filtered by synonym match
// `extract(v, c)` pulls a numeric value from the vitals obj (and consult)
// or returns null. `fmt` formats the cell display. `check(n)` returns
// 'hi' / 'lo' / null for a value — used when labResults.abnormal_flag is
// missing, or always for vitals.
const ROWS = [
  // Vitals
  { id: 'hr',      group: 'Observations', label: 'Heart rate',      unit: 'bpm',             range: '60-100',   kind: 'vital',
    extract: v => num(v?.hr),
    check:   n => n == null ? null : (n < 60 ? 'lo' : n > 100 ? 'hi' : null),
    fmt:     n => n == null ? null : String(Math.round(n)),
  },
  { id: 'bp',      group: 'Observations', label: 'Blood pressure',  unit: 'mmHg',            range: '90/60 - 140/90', kind: 'vital',
    extract: v => {
      const s = num(v?.bp_sys), d = num(v?.bp_dia)
      if (s == null || d == null) return null
      // We stash two values in one cell. Use the systolic as the sparkline
      // y-value (BP trend conventionally tracks systolic) and attach the
      // paired diastolic for display + abnormal logic.
      return { sys: s, dia: d, _spark: s }
    },
    check: n => {
      if (!n || typeof n !== 'object') return null
      if (n.sys > 140 || n.dia > 90) return 'hi'
      if (n.sys < 90  || n.dia < 60) return 'lo'
      return null
    },
    fmt: n => (n && typeof n === 'object') ? `${Math.round(n.sys)}/${Math.round(n.dia)}` : null,
    reason: n => {
      if (!n || typeof n !== 'object') return null
      if (n.sys > 140) return `Systolic ${Math.round(n.sys)} above 140`
      if (n.dia > 90)  return `Diastolic ${Math.round(n.dia)} above 90`
      if (n.sys < 90)  return `Systolic ${Math.round(n.sys)} below 90`
      if (n.dia < 60)  return `Diastolic ${Math.round(n.dia)} below 60`
      return null
    },
  },
  { id: 'spo2',    group: 'Observations', label: 'SpO2',            unit: '%',               range: '95-100',   kind: 'vital',
    extract: v => num(v?.spo2),
    check:   n => n == null ? null : (n < 95 ? 'lo' : null),
    fmt:     n => n == null ? null : `${Math.round(n)}%`,
  },
  { id: 'rr',      group: 'Observations', label: 'Respiratory rate',unit: 'bpm',             range: '12-20',    kind: 'vital',
    extract: v => num(v?.rr),
    check:   n => n == null ? null : (n < 12 ? 'lo' : n > 20 ? 'hi' : null),
    fmt:     n => n == null ? null : String(Math.round(n)),
  },
  { id: 'temp',    group: 'Observations', label: 'Temperature',     unit: '°C',              range: '36.1-37.2', kind: 'vital',
    extract: v => num(v?.temp ?? v?.temperature),
    check:   n => n == null ? null : (n < 36.1 ? 'lo' : n > 37.2 ? 'hi' : null),
    fmt:     n => n == null ? null : `${n.toFixed(1)}°`,
  },
  { id: 'weight',  group: 'Observations', label: 'Weight',          unit: 'kg',              range: '',         kind: 'vital',
    extract: (v, c) => num(v?.weight_kg ?? c?.patient_weight_kg),
    check:   () => null,
    fmt:     n => n == null ? null : `${n.toFixed(1)}`,
  },
  { id: 'height',  group: 'Observations', label: 'Height',          unit: 'cm',              range: '',         kind: 'vital',
    extract: (v, c) => num(v?.height_cm ?? c?.patient_height_cm),
    check:   () => null,
    fmt:     n => n == null ? null : String(Math.round(n)),
  },
  { id: 'bmi',     group: 'Observations', label: 'BMI',             unit: 'kg/m²',           range: '18.5-24.9', kind: 'vital',
    extract: (v, c) => {
      if (num(c?.bmi) != null) return num(c.bmi)
      const w = num(v?.weight_kg ?? c?.patient_weight_kg)
      const h = num(v?.height_cm ?? c?.patient_height_cm)
      if (w == null || h == null || h < 50) return null
      return w / Math.pow(h / 100, 2)
    },
    check: n => n == null ? null : (n < 18.5 ? 'lo' : n > 24.9 ? 'hi' : null),
    fmt:   n => n == null ? null : n.toFixed(1),
  },
  // Blood work
  { id: 'hba1c',       group: 'Blood work', label: 'HbA1c',             unit: 'mmol/mol',         range: '<53',       kind: 'lab', check: n => n == null ? null : (n >= 53 ? 'hi' : null) },
  { id: 'glucose',     group: 'Blood work', label: 'Fasting glucose',   unit: 'mmol/L',           range: '3.9-5.5',   kind: 'lab', check: n => n == null ? null : (n < 3.9 ? 'lo' : n > 5.5 ? 'hi' : null) },
  { id: 'cholesterol', group: 'Blood work', label: 'Cholesterol',       unit: 'mmol/L',           range: '<5.0',      kind: 'lab', check: n => n == null ? null : (n >= 5.0 ? 'hi' : null) },
  { id: 'ldl',         group: 'Blood work', label: 'LDL',               unit: 'mmol/L',           range: '<2.0',      kind: 'lab', check: n => n == null ? null : (n >= 2.0 ? 'hi' : null) },
  { id: 'hdl',         group: 'Blood work', label: 'HDL',               unit: 'mmol/L',           range: '>1.0',      kind: 'lab', check: n => n == null ? null : (n < 1.0 ? 'lo' : null) },
  { id: 'trig',        group: 'Blood work', label: 'Triglycerides',     unit: 'mmol/L',           range: '<1.7',      kind: 'lab', check: n => n == null ? null : (n >= 1.7 ? 'hi' : null) },
  { id: 'egfr',        group: 'Blood work', label: 'eGFR',              unit: 'mL/min/1.73m²',    range: '>90',       kind: 'lab', check: n => n == null ? null : (n < 90 ? 'lo' : null) },
  { id: 'creatinine',  group: 'Blood work', label: 'Creatinine',        unit: 'umol/L',           range: '60-110',    kind: 'lab', check: n => n == null ? null : (n < 60 ? 'lo' : n > 110 ? 'hi' : null) },
  { id: 'potassium',   group: 'Blood work', label: 'Potassium',         unit: 'mmol/L',           range: '3.5-5.2',   kind: 'lab', check: n => n == null ? null : (n < 3.5 ? 'lo' : n > 5.2 ? 'hi' : null) },
  { id: 'sodium',      group: 'Blood work', label: 'Sodium',            unit: 'mmol/L',           range: '135-145',   kind: 'lab', check: n => n == null ? null : (n < 135 ? 'lo' : n > 145 ? 'hi' : null) },
  { id: 'haemoglobin', group: 'Blood work', label: 'Haemoglobin',       unit: 'g/L',              range: '115-180',   kind: 'lab', check: n => n == null ? null : (n < 115 ? 'lo' : n > 180 ? 'hi' : null) },
  { id: 'wcc',         group: 'Blood work', label: 'White cells',       unit: 'x10⁹/L',           range: '4-11',      kind: 'lab', check: n => n == null ? null : (n < 4 ? 'lo' : n > 11 ? 'hi' : null) },
  { id: 'platelets',   group: 'Blood work', label: 'Platelets',         unit: 'x10⁹/L',           range: '150-400',   kind: 'lab', check: n => n == null ? null : (n < 150 ? 'lo' : n > 400 ? 'hi' : null) },
  { id: 'ferritin',    group: 'Blood work', label: 'Ferritin',          unit: 'ug/L',             range: '20-250',    kind: 'lab', check: n => n == null ? null : (n < 20 ? 'lo' : n > 250 ? 'hi' : null) },
  { id: 'crp',         group: 'Blood work', label: 'CRP',               unit: 'mg/L',             range: '<5',        kind: 'lab', check: n => n == null ? null : (n >= 5 ? 'hi' : null) },
  { id: 'tsh',         group: 'Blood work', label: 'TSH',               unit: 'mIU/L',            range: '0.4-4.0',   kind: 'lab', check: n => n == null ? null : (n < 0.4 ? 'lo' : n > 4.0 ? 'hi' : null) },
  { id: 'vitd',        group: 'Blood work', label: 'Vitamin D',         unit: 'nmol/L',           range: '50-150',    kind: 'lab', check: n => n == null ? null : (n < 50 ? 'lo' : n > 150 ? 'hi' : null) },
  { id: 'acr',         group: 'Blood work', label: 'Urine ACR',         unit: 'mg/mmol',          range: '<3.0',      kind: 'lab', check: n => n == null ? null : (n >= 3.0 ? 'hi' : null) },
]

function num(x) {
  if (x == null || x === '') return null
  const n = typeof x === 'number' ? x : parseFloat(String(x).replace(/[^\d.\-]/g, ''))
  return Number.isFinite(n) ? n : null
}

// Build an index from normalised test_name → row id. Used to bucket
// labResults rows into their matching flowsheet row in one pass.
const LAB_LOOKUP = (() => {
  const m = new Map()
  for (const [rowId, syns] of Object.entries(LAB_SYNONYMS)) {
    for (const s of syns) m.set(s, rowId)
  }
  return m
})()

function matchLabRow(testName) {
  const n = normLab(testName)
  if (!n) return null
  if (LAB_LOOKUP.has(n)) return LAB_LOOKUP.get(n)
  // Fallback: substring match (handles "HbA1c (IFCC)" style free-text).
  for (const [key, rowId] of LAB_LOOKUP.entries()) {
    if (n.includes(key) || key.includes(n)) return rowId
  }
  return null
}

function sameDayKey(d) {
  const dt = new Date(d)
  if (isNaN(dt)) return null
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

function fmtHeaderDate(iso, showYear) {
  const d = new Date(iso)
  if (isNaN(d)) return { line1: '—', line2: '' }
  const line1 = d.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })
  const line2 = showYear ? String(d.getFullYear()) : ''
  return { line1, line2 }
}

// Sparkline. Values array in chronological order (oldest → newest).
// Paints a teal polyline with red dots on abnormal points.
function Sparkline({ values, width = 80, height = 24 }) {
  const pts = (values || []).filter(v => v && v.n != null)
  if (pts.length < 2) {
    return (
      <svg width={width} height={height} aria-hidden="true">
        <line x1="0" y1={height / 2} x2={width} y2={height / 2} stroke={BORDER} strokeWidth="1" strokeDasharray="2,2" />
      </svg>
    )
  }
  const ns = pts.map(p => p.n)
  const min = Math.min(...ns)
  const max = Math.max(...ns)
  const span = max - min
  const pad = span === 0 ? Math.max(1, Math.abs(max) * 0.1) : span * 0.1
  const yMin = min - pad
  const yMax = max + pad
  const yRange = yMax - yMin || 1
  const w = width - 4
  const h = height - 4
  const coords = pts.map((p, i) => {
    const x = 2 + (pts.length === 1 ? w / 2 : (i / (pts.length - 1)) * w)
    const y = 2 + h - ((p.n - yMin) / yRange) * h
    return { x, y, abnormal: !!p.abnormal }
  })
  const path = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ')
  return (
    <svg width={width} height={height} aria-hidden="true">
      <path d={path} fill="none" stroke={TEAL} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      {coords.map((c, i) => (
        <circle key={i} cx={c.x} cy={c.y} r={c.abnormal ? 2.4 : 1.4} fill={c.abnormal ? RED : TEAL} />
      ))}
    </svg>
  )
}

// Small down/up arrow glyph. Red for both high + low — matches the Epic
// convention of "something out of range, look here" regardless of
// direction. Keeping two separate glyphs so hover tooltip can still
// disambiguate.
function AbnormalMark({ dir }) {
  if (!dir) return null
  const ch = dir === 'hi' ? '↑' : '↓'
  return (
    <span style={{ color: RED, fontWeight: 800, marginLeft: 4, fontSize: '.75rem' }} aria-label={dir === 'hi' ? 'High' : 'Low'}>
      {ch}
    </span>
  )
}

export default function FlowsheetView({
  patientId,
  consultations,
  labResults,
  validationReadings,
  onNavigateToConsult,
}) {
  // Defaults so the component can't crash on undefined props.
  const consults = Array.isArray(consultations) ? consultations : []
  const labs     = Array.isArray(labResults) ? labResults : []
  const valReads = Array.isArray(validationReadings) ? validationReadings : []

  const [rangeKey, setRangeKey]       = useState('2y')
  const [showOnlyAbnormal, setShowOA] = useState(false)
  const [collapseEmpty, setCollapseE] = useState(true)

  const range = RANGES.find(r => r.key === rangeKey) || RANGES[1]
  const cutoff = range.days ? Date.now() - range.days * 86400000 : null

  // Build the column set. Each column is a date (day granularity) that
  // carried at least one measurement. Columns are keyed by YYYY-MM-DD so
  // multi-source same-day data (vitals + labs + validation) collapses
  // into one column, which is what GPs expect visually.
  //
  // Each column tracks which consultation it maps back to (for the
  // click-to-navigate behaviour). If the column was built from a lab or
  // validation reading only, consultId is null and the header isn't
  // clickable.
  const { columns, cellsByRow } = useMemo(() => {
    const colMap = new Map() // dayKey → { dayKey, iso, consultId }
    const addCol = (iso, consultId) => {
      const key = sameDayKey(iso)
      if (!key) return
      if (cutoff && new Date(iso).getTime() < cutoff) return
      const existing = colMap.get(key)
      if (!existing) {
        colMap.set(key, { dayKey: key, iso, consultId: consultId || null })
      } else {
        // Prefer the earliest ISO on that day for the header label, and
        // keep the first non-null consultId.
        if (new Date(iso) < new Date(existing.iso)) existing.iso = iso
        if (!existing.consultId && consultId) existing.consultId = consultId
      }
    }

    // Seed vitals-day columns from consultations.
    for (const c of consults) {
      if (!c?.created_at) continue
      if (c.vitals || c.bmi != null || c.patient_weight_kg != null || c.patient_height_cm != null) {
        addCol(c.created_at, c.id)
      }
    }
    // Seed from validation readings (rPPG).
    for (const r of valReads) {
      if (!r?.created_at) continue
      addCol(r.created_at, null)
    }
    // Seed from lab results.
    for (const l of labs) {
      if (!l?.collected_at) continue
      addCol(l.collected_at, null)
    }

    // Order columns newest-first.
    const columns = [...colMap.values()].sort((a, b) => new Date(b.iso) - new Date(a.iso))

    // Fill cells. Shape: cellsByRow[rowId][dayKey] = { value, abnormal, fmt, raw }
    // For same-day duplicates we take the latest by timestamp (for labs,
    // collected_at; for vitals, created_at).
    const cellsByRow = {}
    for (const row of ROWS) cellsByRow[row.id] = {}

    // Collect latest-per-day candidates in a helper before resolving.
    const stage = {} // rowId → dayKey → { ts, raw }
    for (const row of ROWS) stage[row.id] = {}

    const stageWrite = (rowId, iso, raw) => {
      const key = sameDayKey(iso)
      if (!key) return
      const slot = stage[rowId][key]
      const ts = new Date(iso).getTime()
      if (!slot || ts >= slot.ts) stage[rowId][key] = { ts, raw }
    }

    // Vitals rows from consultations.
    for (const c of consults) {
      if (!c?.created_at) continue
      const v = c.vitals || {}
      for (const row of ROWS) {
        if (row.kind !== 'vital') continue
        const raw = row.extract(v, c)
        if (raw == null) continue
        stageWrite(row.id, c.created_at, raw)
      }
    }

    // Validation readings also feed the observation rows (they're
    // rPPG-derived HR / BP / SpO2; useful for trends when the patient
    // ran a verification outside a consultation).
    for (const r of valReads) {
      if (!r?.created_at) continue
      // HR
      if (num(r.hr) != null)  stageWrite('hr',   r.created_at, num(r.hr))
      if (num(r.spo2) != null) stageWrite('spo2', r.created_at, num(r.spo2))
      const s = num(r.bp_sys), d = num(r.bp_dia)
      if (s != null && d != null) stageWrite('bp', r.created_at, { sys: s, dia: d, _spark: s })
    }

    // Lab rows.
    for (const l of labs) {
      if (!l?.collected_at) continue
      const rowId = matchLabRow(l.test_name)
      if (!rowId) continue
      const n = num(l.result_value)
      if (n == null) continue
      stageWrite(rowId, l.collected_at, { n, unit: l.result_unit, flag: l.abnormal_flag || null })
    }

    // Resolve stage → cellsByRow, computing abnormal flag.
    for (const row of ROWS) {
      const bucket = stage[row.id]
      for (const [dayKey, { raw }] of Object.entries(bucket)) {
        if (row.kind === 'vital') {
          const dir = row.check ? row.check(raw) : null
          const sparkN = (raw && typeof raw === 'object') ? raw._spark : raw
          cellsByRow[row.id][dayKey] = {
            fmt:      row.fmt ? row.fmt(raw) : (raw == null ? null : String(raw)),
            abnormal: dir,
            spark:    sparkN,
            reason:   row.reason ? row.reason(raw) : null,
            unit:     row.unit,
          }
        } else {
          // lab
          const n = raw.n
          const flagFromRow = row.check ? row.check(n) : null
          const flagFromRaw = (raw.flag || '').toUpperCase()
          let dir = null
          if (flagFromRaw === 'H' || flagFromRaw === 'HH' || flagFromRaw === 'HI' || flagFromRaw === 'HIGH') dir = 'hi'
          else if (flagFromRaw === 'L' || flagFromRaw === 'LL' || flagFromRaw === 'LO' || flagFromRaw === 'LOW') dir = 'lo'
          else dir = flagFromRow
          cellsByRow[row.id][dayKey] = {
            fmt:      n != null ? String(n) : null,
            abnormal: dir,
            spark:    n,
            reason:   null,
            unit:     raw.unit || row.unit,
          }
        }
      }
    }

    return { columns, cellsByRow }
  }, [consults, labs, valReads, cutoff])

  // Build the per-row sparkline inputs (last 10 points, oldest → newest
  // for the sparkline's left-to-right rendering).
  const sparklinesByRow = useMemo(() => {
    const out = {}
    const columnsOldestFirst = [...columns].slice().reverse()
    for (const row of ROWS) {
      const series = []
      for (const col of columnsOldestFirst) {
        const cell = cellsByRow[row.id]?.[col.dayKey]
        if (cell && cell.spark != null && Number.isFinite(cell.spark)) {
          series.push({ n: cell.spark, abnormal: !!cell.abnormal })
        }
      }
      out[row.id] = series.slice(-10)
    }
    return out
  }, [columns, cellsByRow])

  // Row visibility filters.
  const visibleRows = useMemo(() => {
    return ROWS.filter(row => {
      const rowCells = cellsByRow[row.id] || {}
      const anyData = Object.keys(rowCells).length > 0
      if (collapseEmpty && !anyData) return false
      if (showOnlyAbnormal) {
        const anyAbnormal = Object.values(rowCells).some(c => c.abnormal)
        if (!anyAbnormal) return false
      }
      return true
    })
  }, [cellsByRow, collapseEmpty, showOnlyAbnormal])

  // Build group headers (Observations, Blood work) only for visible rows.
  const groupedRows = useMemo(() => {
    const out = []
    let currentGroup = null
    for (const row of visibleRows) {
      if (row.group !== currentGroup) {
        out.push({ _group: row.group })
        currentGroup = row.group
      }
      out.push(row)
    }
    return out
  }, [visibleRows])

  // Decide which column headers show the year on line 2. Rule: show on
  // the newest column, and whenever the adjacent (older) column differs
  // in year. Keeps the header row visually quiet when a block of dates
  // sits inside one calendar year.
  const yearFlags = useMemo(() => {
    return columns.map((col, i) => {
      if (i === 0) return true
      const thisYr = new Date(col.iso).getFullYear()
      const prevYr = new Date(columns[i - 1].iso).getFullYear()
      return thisYr !== prevYr
    })
  }, [columns])

  const hasAnyData = columns.length > 0

  return (
    <div style={{ background: 'white', borderRadius: 16, border: `1px solid ${BORDER}`, padding: '1.25rem', marginBottom: '.875rem', fontFamily: FF }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '.75rem', marginBottom: '.75rem' }}>
        <div>
          <div style={{ fontWeight: 700, color: NAVY, fontSize: '.9375rem' }}>Flowsheet</div>
          <div style={{ fontSize: '.6875rem', color: '#6B7280', marginTop: 2 }}>
            Trend of vitals + labs over time. Newest on the left. Click a date to open that encounter.
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem', flexWrap: 'wrap' }}>
          <div role="radiogroup" aria-label="Date range"
               style={{ display: 'inline-flex', background: SOFT, borderRadius: 999, padding: 3, border: `1px solid ${BORDER}` }}>
            {RANGES.map(r => (
              <button key={r.key}
                type="button"
                role="radio"
                aria-checked={rangeKey === r.key}
                onClick={() => setRangeKey(r.key)}
                style={{
                  background:   rangeKey === r.key ? TEAL : 'transparent',
                  color:        rangeKey === r.key ? 'white' : NAVY,
                  border:       'none',
                  borderRadius: 999,
                  fontFamily:   FF,
                  fontWeight:   700,
                  fontSize:     '.6875rem',
                  padding:      '.3125rem .625rem',
                  cursor:       'pointer',
                  transition:   'background .12s',
                }}>
                {r.label}
              </button>
            ))}
          </div>
          <label style={toggleLabel(showOnlyAbnormal)}>
            <input type="checkbox" checked={showOnlyAbnormal} onChange={e => setShowOA(e.target.checked)} style={{ marginRight: 4 }} />
            Only abnormal
          </label>
          <label style={toggleLabel(collapseEmpty)}>
            <input type="checkbox" checked={collapseEmpty} onChange={e => setCollapseE(e.target.checked)} style={{ marginRight: 4 }} />
            Hide empty rows
          </label>
        </div>
      </div>

      {!hasAnyData ? (
        <div style={{ padding: '2rem 1rem', textAlign: 'center', background: SOFT, borderRadius: 10, color: '#6B7280', fontSize: '.875rem' }}>
          No measurements recorded yet.
          <div style={{ fontSize: '.75rem', color: MUTED, marginTop: 4 }}>
            Flowsheet populates once vitals or lab results are on file for this patient.
          </div>
        </div>
      ) : (
        <div style={{ overflowX: 'auto', border: `1px solid ${BORDER}`, borderRadius: 10 }}>
          <table style={{
            width: 'max-content',
            minWidth: '100%',
            borderCollapse: 'separate',
            borderSpacing: 0,
            fontFamily: FF,
            fontSize: '.8125rem',
          }}>
            <thead>
              <tr>
                <th style={headCellFixed}>
                  <div style={{ fontSize: '.625rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.04em' }}>Measurement</div>
                </th>
                {columns.map((col, i) => {
                  const h = fmtHeaderDate(col.iso, yearFlags[i])
                  const clickable = !!(col.consultId && onNavigateToConsult)
                  return (
                    <th key={col.dayKey}
                        onClick={clickable ? () => onNavigateToConsult(col.consultId) : undefined}
                        title={clickable ? 'Open this encounter' : undefined}
                        style={{
                          ...headCellDate,
                          cursor: clickable ? 'pointer' : 'default',
                        }}>
                      <div style={{ fontSize: '.75rem', fontWeight: 700, color: clickable ? TEAL : NAVY }}>{h.line1}</div>
                      {h.line2 && <div style={{ fontSize: '.625rem', color: '#6B7280', marginTop: 1 }}>{h.line2}</div>}
                    </th>
                  )
                })}
                <th style={headCellSpark}>
                  <div style={{ fontSize: '.625rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.04em' }}>Trend</div>
                </th>
              </tr>
            </thead>
            <tbody>
              {groupedRows.map((row, idx) => {
                if (row._group) {
                  return (
                    <tr key={`g-${row._group}-${idx}`}>
                      <td colSpan={columns.length + 2} style={{
                        background: TEAL_LITE,
                        padding: '.375rem .75rem',
                        fontSize: '.6875rem',
                        fontWeight: 800,
                        color: NAVY,
                        textTransform: 'uppercase',
                        letterSpacing: '.06em',
                        borderTop: `1px solid ${BORDER}`,
                        borderBottom: `1px solid ${BORDER}`,
                        position: 'sticky',
                        left: 0,
                      }}>
                        {row._group}
                      </td>
                    </tr>
                  )
                }
                const cells = cellsByRow[row.id] || {}
                return (
                  <tr key={row.id}>
                    <td style={rowLabelCell}>
                      <div style={{ fontWeight: 700, color: NAVY, fontSize: '.8125rem', lineHeight: 1.25 }}>{row.label}</div>
                      <div style={{ fontSize: '.6875rem', color: '#6B7280', lineHeight: 1.3, marginTop: 1 }}>
                        {row.unit}{row.range ? ` · ref ${row.range}` : ''}
                      </div>
                    </td>
                    {columns.map(col => {
                      const cell = cells[col.dayKey]
                      if (!cell || cell.fmt == null) {
                        return (
                          <td key={col.dayKey} style={valueCell}>
                            <span style={{ color: '#D1D5DB' }}>—</span>
                          </td>
                        )
                      }
                      const dir = cell.abnormal
                      const color = dir ? RED : NAVY
                      const tip = `${cell.fmt}${cell.unit ? ' ' + cell.unit : ''}` +
                        (dir ? ` · ${dir === 'hi' ? 'High' : 'Low'}${row.range ? ` (ref ${row.range})` : ''}` : '') +
                        (cell.reason ? ` · ${cell.reason}` : '')
                      return (
                        <td key={col.dayKey} style={valueCell} title={tip}>
                          <span style={{ color, fontWeight: dir ? 700 : 500 }}>{cell.fmt}</span>
                          <AbnormalMark dir={dir} />
                        </td>
                      )
                    })}
                    <td style={sparkCell}>
                      <Sparkline values={sparklinesByRow[row.id]} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <div style={{ fontSize: '.6875rem', color: MUTED, marginTop: '.5rem', lineHeight: 1.5 }}>
        Reference ranges are adult defaults and should be interpreted alongside the patient's clinical context.
        {' '}Abnormal flag uses the lab's own flag where present, otherwise a hardcoded range.
      </div>
    </div>
  )
}

// Styles pulled out to keep the JSX legible. Sticky left column is the
// one trick worth noting: it keeps the measurement name visible while
// the date columns scroll horizontally on narrow screens.
const headCellFixed = {
  position: 'sticky',
  left: 0,
  zIndex: 2,
  background: SOFT,
  textAlign: 'left',
  padding: '.5rem .75rem',
  borderBottom: `1px solid ${BORDER}`,
  borderRight: `1px solid ${BORDER}`,
  minWidth: 180,
  maxWidth: 220,
}

const headCellDate = {
  background: SOFT,
  textAlign: 'center',
  padding: '.5rem .625rem',
  borderBottom: `1px solid ${BORDER}`,
  borderRight: `1px solid ${BORDER}`,
  minWidth: 72,
  verticalAlign: 'top',
}

const headCellSpark = {
  background: SOFT,
  textAlign: 'center',
  padding: '.5rem .625rem',
  borderBottom: `1px solid ${BORDER}`,
  minWidth: 96,
  position: 'sticky',
  right: 0,
  zIndex: 1,
}

const rowLabelCell = {
  position: 'sticky',
  left: 0,
  zIndex: 1,
  background: 'white',
  padding: '.5rem .75rem',
  borderBottom: `1px solid #F1F5F9`,
  borderRight: `1px solid ${BORDER}`,
  verticalAlign: 'top',
  minWidth: 180,
  maxWidth: 220,
}

const valueCell = {
  padding: '.5rem .625rem',
  textAlign: 'center',
  borderBottom: `1px solid #F1F5F9`,
  borderRight: `1px solid #F1F5F9`,
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
}

const sparkCell = {
  padding: '.375rem .5rem',
  textAlign: 'center',
  borderBottom: `1px solid #F1F5F9`,
  background: 'white',
  position: 'sticky',
  right: 0,
  zIndex: 1,
}

function toggleLabel(active) {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    fontSize: '.6875rem',
    color: active ? NAVY : '#6B7280',
    fontWeight: active ? 700 : 500,
    cursor: 'pointer',
    background: active ? TEAL_LITE : SOFT,
    border: `1px solid ${BORDER}`,
    borderRadius: 999,
    padding: '.3125rem .625rem',
  }
}
