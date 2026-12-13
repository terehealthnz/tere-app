// Admin viewer + editor for the drug_interactions table. Backs the
// PrescribeModal safety banner — this page is where changes to the
// clinical-safety catalogue happen.
//
// Filters:
//   - Severity dropdown (all / contraindicated / major / moderate / minor)
//   - Free-text drug search (matches drug_a or drug_b substring)
//
// CRUD:
//   - Add new row via inline form at the top
//   - Inline edit on any row (toggles between read + edit mode)
//   - Delete with confirmation

import React, { useEffect, useMemo, useState } from 'react'
import {
  listDrugInteractions,
  createDrugInteraction,
  updateDrugInteraction,
  deleteDrugInteraction,
} from '../../lib/drug-interactions'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const FF   = 'Plus Jakarta Sans, sans-serif'

const SEVERITY_OPTIONS = [
  { value: 'contraindicated', label: 'Contraindicated', colour: '#B91C1C' },
  { value: 'major',           label: 'Major',           colour: '#D97706' },
  { value: 'moderate',        label: 'Moderate',        colour: '#B45309' },
  { value: 'minor',           label: 'Minor',           colour: '#6B7280' },
]

const EMPTY_FORM = {
  drug_a: '',
  drug_b: '',
  severity: 'moderate',
  description: '',
  management: '',
  source: 'manual',
}

export default function AdminDrugInteractions() {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState(null)
  const [msg, setMsg] = useState('')
  const [search, setSearch] = useState('')
  const [sevFilter, setSevFilter] = useState('all')
  const [newRow, setNewRow] = useState(EMPTY_FORM)
  const [editingId, setEditingId] = useState(null)
  const [editForm, setEditForm] = useState(EMPTY_FORM)
  const [busy, setBusy] = useState(false)

  async function load() {
    setLoading(true); setErr(null)
    try {
      const data = await listDrugInteractions()
      setRows(data)
    } catch (e) {
      setErr(e.message || 'Could not load interactions')
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { load() }, [])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter(r => {
      if (sevFilter !== 'all' && r.severity !== sevFilter) return false
      if (!q) return true
      return (r.drug_a || '').toLowerCase().includes(q) ||
             (r.drug_b || '').toLowerCase().includes(q)
    })
  }, [rows, search, sevFilter])

  async function handleCreate() {
    if (!newRow.drug_a.trim() || !newRow.drug_b.trim() || !newRow.description.trim()) {
      setMsg('Both drugs + a description are required.'); return
    }
    setBusy(true); setMsg('')
    try {
      await createDrugInteraction(newRow)
      setNewRow(EMPTY_FORM)
      setMsg('Interaction added.')
      await load()
    } catch (e) {
      setMsg(e.message || 'Could not add interaction')
    } finally {
      setBusy(false)
    }
  }

  function startEdit(row) {
    setEditingId(row.id)
    setEditForm({
      drug_a:      row.drug_a || '',
      drug_b:      row.drug_b || '',
      severity:    row.severity || 'moderate',
      description: row.description || '',
      management:  row.management || '',
      source:      row.source || 'manual',
    })
  }

  async function saveEdit(id) {
    setBusy(true); setMsg('')
    try {
      await updateDrugInteraction(id, editForm)
      setEditingId(null)
      setMsg('Saved.')
      await load()
    } catch (e) {
      setMsg(e.message || 'Could not save')
    } finally {
      setBusy(false)
    }
  }

  async function confirmDelete(id, label) {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Delete interaction: ${label}? This cannot be undone.`)) return
    setBusy(true); setMsg('')
    try {
      await deleteDrugInteraction(id)
      setMsg('Deleted.')
      await load()
    } catch (e) {
      setMsg(e.message || 'Could not delete')
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return <div style={{ padding: '2rem', color: '#6B7280', fontFamily: FF }}>Loading drug interactions...</div>
  }
  if (err) {
    return <div style={{ padding: '2rem', color: '#B91C1C', fontFamily: FF }}>Error: {err}</div>
  }

  const sectionStyle = { background: 'white', borderRadius: 12, padding: '1.25rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }
  const headingStyle = { fontSize: '1rem', fontWeight: 700, color: NAVY, marginBottom: '.75rem', fontFamily: FF }
  const inputStyle   = { padding: '.5rem .625rem', border: '1.5px solid #E2E8F0', borderRadius: 6, fontFamily: FF, fontSize: '.875rem', width: '100%', boxSizing: 'border-box' }
  const btnStyle     = { background: TEAL, color: 'white', border: 'none', padding: '.5rem 1rem', borderRadius: 8, fontWeight: 700, cursor: busy ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.875rem' }
  const secondaryBtn = { background: 'white', color: NAVY, border: `1.5px solid ${NAVY}`, padding: '.4rem .75rem', borderRadius: 8, fontWeight: 700, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }
  const dangerBtn    = { background: 'white', color: '#B91C1C', border: '1.5px solid #B91C1C', padding: '.4rem .75rem', borderRadius: 8, fontWeight: 700, cursor: 'pointer', fontFamily: FF, fontSize: '.8125rem' }

  function sevPill(severity) {
    const opt = SEVERITY_OPTIONS.find(o => o.value === severity)
    const colour = opt?.colour || '#6B7280'
    return (
      <span style={{ display: 'inline-block', background: colour, color: 'white', fontSize: '.6875rem', fontWeight: 800, letterSpacing: '.05em', padding: '.125rem .375rem', borderRadius: 4 }}>
        {(opt?.label || severity).toUpperCase()}
      </span>
    )
  }

  return (
    <div style={{ fontFamily: FF }}>
      {msg && (
        <div style={{ padding: '.625rem', marginBottom: '1rem', background: '#F0FDF4', border: '1px solid #86EFAC', borderRadius: 8, color: '#166534', fontSize: '.875rem' }}>
          {msg}
        </div>
      )}

      <div style={sectionStyle}>
        <div style={headingStyle}>Add new interaction</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '.5rem', marginBottom: '.5rem' }}>
          <input style={inputStyle} placeholder="Drug A (e.g. warfarin)" value={newRow.drug_a}
            onChange={e => setNewRow(r => ({ ...r, drug_a: e.target.value }))} />
          <input style={inputStyle} placeholder="Drug B (e.g. ibuprofen)" value={newRow.drug_b}
            onChange={e => setNewRow(r => ({ ...r, drug_b: e.target.value }))} />
          <select style={inputStyle} value={newRow.severity}
            onChange={e => setNewRow(r => ({ ...r, severity: e.target.value }))}>
            {SEVERITY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
        <textarea style={{ ...inputStyle, minHeight: 60, resize: 'vertical' }} placeholder="Description (clinical effect)"
          value={newRow.description}
          onChange={e => setNewRow(r => ({ ...r, description: e.target.value }))} />
        <div style={{ height: '.5rem' }} />
        <textarea style={{ ...inputStyle, minHeight: 50, resize: 'vertical' }} placeholder="Management (optional)"
          value={newRow.management}
          onChange={e => setNewRow(r => ({ ...r, management: e.target.value }))} />
        <div style={{ height: '.5rem' }} />
        <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center' }}>
          <input style={{ ...inputStyle, flex: 1 }} placeholder="Source (e.g. NIH DailyMed, MedSafe)"
            value={newRow.source}
            onChange={e => setNewRow(r => ({ ...r, source: e.target.value }))} />
          <button type="button" style={btnStyle} disabled={busy} onClick={handleCreate}>Add interaction</button>
        </div>
      </div>

      <div style={sectionStyle}>
        <div style={headingStyle}>Interactions database ({filtered.length} of {rows.length})</div>
        <div style={{ display: 'flex', gap: '.5rem', marginBottom: '.75rem', flexWrap: 'wrap' }}>
          <input style={{ ...inputStyle, maxWidth: 260 }} placeholder="Search drug name..."
            value={search} onChange={e => setSearch(e.target.value)} />
          <select style={{ ...inputStyle, maxWidth: 200 }} value={sevFilter}
            onChange={e => setSevFilter(e.target.value)}>
            <option value="all">All severities</option>
            {SEVERITY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>

        {filtered.length === 0 && (
          <div style={{ color: '#6B7280', fontSize: '.875rem', padding: '.75rem 0' }}>
            No interactions match these filters.
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
          {filtered.map(row => {
            const isEditing = editingId === row.id
            if (isEditing) {
              return (
                <div key={row.id} style={{ border: '1.5px solid #FDE68A', background: '#FFFBEB', borderRadius: 10, padding: '.75rem' }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '.5rem', marginBottom: '.5rem' }}>
                    <input style={inputStyle} value={editForm.drug_a}
                      onChange={e => setEditForm(f => ({ ...f, drug_a: e.target.value }))} />
                    <input style={inputStyle} value={editForm.drug_b}
                      onChange={e => setEditForm(f => ({ ...f, drug_b: e.target.value }))} />
                    <select style={inputStyle} value={editForm.severity}
                      onChange={e => setEditForm(f => ({ ...f, severity: e.target.value }))}>
                      {SEVERITY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  </div>
                  <textarea style={{ ...inputStyle, minHeight: 50, resize: 'vertical' }} value={editForm.description}
                    onChange={e => setEditForm(f => ({ ...f, description: e.target.value }))} />
                  <div style={{ height: '.5rem' }} />
                  <textarea style={{ ...inputStyle, minHeight: 50, resize: 'vertical' }} value={editForm.management}
                    onChange={e => setEditForm(f => ({ ...f, management: e.target.value }))} />
                  <div style={{ height: '.5rem' }} />
                  <input style={inputStyle} value={editForm.source}
                    onChange={e => setEditForm(f => ({ ...f, source: e.target.value }))} />
                  <div style={{ display: 'flex', gap: '.5rem', marginTop: '.75rem' }}>
                    <button type="button" style={btnStyle} disabled={busy} onClick={() => saveEdit(row.id)}>Save</button>
                    <button type="button" style={secondaryBtn} onClick={() => setEditingId(null)}>Cancel</button>
                  </div>
                </div>
              )
            }
            return (
              <div key={row.id} style={{ border: '1px solid #E2E8F0', borderRadius: 10, padding: '.75rem', display: 'flex', flexDirection: 'column', gap: '.375rem' }}>
                <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                  {sevPill(row.severity)}
                  <span style={{ fontWeight: 700, color: NAVY, fontSize: '.875rem' }}>
                    {row.drug_a} + {row.drug_b}
                  </span>
                  <span style={{ marginLeft: 'auto', fontSize: '.75rem', color: '#6B7280' }}>
                    {row.source}
                  </span>
                </div>
                <div style={{ fontSize: '.8125rem', color: '#374151', lineHeight: 1.5 }}>
                  {row.description}
                </div>
                {row.management && (
                  <div style={{ fontSize: '.75rem', color: '#4B5563', background: '#F8FAFC', borderRadius: 6, padding: '.375rem .5rem' }}>
                    <strong>Management:</strong> {row.management}
                  </div>
                )}
                <div style={{ display: 'flex', gap: '.5rem', marginTop: '.25rem' }}>
                  <button type="button" style={secondaryBtn} onClick={() => startEdit(row)}>Edit</button>
                  <button type="button" style={dangerBtn}
                    onClick={() => confirmDelete(row.id, `${row.drug_a} + ${row.drug_b}`)}>
                    Delete
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
