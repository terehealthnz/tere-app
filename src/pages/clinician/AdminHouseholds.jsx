// Admin → Households — family/household grouping management.
// Backend: /api/households. Schema: supabase/2026-12-12_households.sql.
//
// Covers: searchable list of households, click-through to detail view with
// members (add/remove/relationship tag), create new household, search
// patients to add as members. 30-day consult count surfaces at detail view
// so provider can ask "has this family been using us a lot lately?"
//
// Shell + SubPageNavMenu patterns mirror AdminPractices.jsx — inlined here
// because the parent Shell is not exported and our hard constraints forbid
// cross-edits.

import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'
import {
  listHouseholds, getHousehold, createHousehold, updateHousehold, deleteHousehold,
  addMember, removeMember,
  RELATIONSHIP_LABELS, RELATIONSHIP_OPTIONS,
} from '../../lib/households'

const NAVY  = '#0D2B45'
const TEAL  = '#0B6E76'
const RED   = '#992E2E'
const GREEN = '#065F46'
const GREY  = '#64748B'
const FF    = 'Plus Jakarta Sans, sans-serif'

// ── Nav shell (parity with AdminPractices) ───────────────────────────────

function SubPageNavMenu({ navigate }) {
  const [open, setOpen] = useState(false)
  const menuRef = useRef(null)

  useEffect(() => {
    if (!open) return
    const onDoc = e => { if (!menuRef.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  const go = (path) => { setOpen(false); navigate(path) }
  const signOut = () => { setOpen(false); providerLogout(); navigate('/clinician') }

  const items = [
    { label: '← Admin panel',    onClick: () => go('/admin') },
    { label: '← Queue',          onClick: () => go('/provider') },
    { label: '← Dashboard',      onClick: () => go('/clinician/dashboard') },
    { label: '🏥 Practices',     onClick: () => go('/clinician/admin/practices') },
    { label: '👪 Households',    onClick: () => go('/clinician/admin/households') },
    { label: 'Sign out',         onClick: signOut, danger: true },
  ]

  return (
    <div ref={menuRef} style={{ position:'relative' }}>
      <button onClick={() => setOpen(o => !o)} aria-label="Open navigation menu" aria-expanded={open}
        style={{ background:'rgba(255,255,255,.1)', border:'none', color:'rgba(255,255,255,.9)', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.9rem', display:'flex', alignItems:'center', gap:'.4rem', fontWeight:500 }}>
        <span aria-hidden="true" style={{ fontSize:'1rem', lineHeight:1 }}>☰</span>
        <span>Menu</span>
      </button>
      {open && (
        <div style={{ position:'absolute', top:'calc(100% + 8px)', right:0, minWidth:200, background:'white', borderRadius:10, boxShadow:'0 8px 24px rgba(0,0,0,.18)', border:'1px solid #E2E8F0', overflow:'hidden', zIndex:1000 }}>
          {items.map((it, i) => (
            <button key={i} onClick={it.onClick}
              style={{ width:'100%', textAlign:'left', background:'none', border:'none', padding:'.75rem 1rem', cursor:'pointer', fontFamily:FF, fontSize:'.9rem', color: it.danger ? '#B91C1C' : NAVY, fontWeight:500, borderTop: i === 0 ? 'none' : '1px solid #F1F5F9' }}
              onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function Shell({ title, subtitle, children }) {
  const navigate = useNavigate()
  return (
    <div style={{ minHeight:'100dvh', background:'#F0F2F5', fontFamily:FF }}>
      <nav style={{ background:NAVY, padding:'.875rem 1.5rem', paddingTop:'calc(.875rem + env(safe-area-inset-top, 0px))', display:'flex', alignItems:'center', justifyContent:'space-between', position:'sticky', top:0, zIndex:10 }}>
        <div style={{ display:'flex', alignItems:'center', gap:'1.5rem' }}>
          <span onClick={() => navigate('/admin')} style={{ fontFamily:'Cormorant Garamond, serif', fontStyle:'italic', color:'#D4EEF0', fontSize:'1.3rem', cursor:'pointer', userSelect:'none' }} role="link" aria-label="Tere Health, back to admin">Tere</span>
          <span style={{ color:'rgba(255,255,255,.4)', fontSize:'.8125rem' }}>Admin · {title}</span>
        </div>
        <SubPageNavMenu navigate={navigate} />
      </nav>
      <div style={{ maxWidth:1280, margin:'0 auto', padding:'2rem 1.5rem 3rem' }}>
        {subtitle && <p style={{ fontSize:'.875rem', color:GREY, marginBottom:'1rem' }}>{subtitle}</p>}
        {children}
      </div>
    </div>
  )
}

// ── Patient search (reuses /api/patients?action=search; falls back to
// /api/patient-search). Both endpoints exist in the repo; we try both so
// this component doesn't need to know which the current environment ships.
async function searchPatients(q) {
  const needle = String(q || '').trim()
  if (!needle) return []
  // Try the GP-PMS search endpoint first; if 404 fall back to the legacy one.
  for (const path of [
    `/api/patients?action=search&q=${encodeURIComponent(needle)}`,
    `/api/patient-search?q=${encodeURIComponent(needle)}`,
  ]) {
    try {
      const res = await apiFetch(path)
      if (!res.ok) continue
      const j = await res.json()
      const patients = j.patients || j.results || j.data || []
      if (Array.isArray(patients)) return patients
    } catch { /* try next */ }
  }
  return []
}

// ── Main page ────────────────────────────────────────────────────────────

export default function AdminHouseholds() {
  const navigate = useNavigate()
  const [households, setHouseholds] = useState([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError]   = useState(null)
  const [toast, setToast]   = useState(null)

  const [search, setSearch]     = useState('')
  const [editing, setEditing]   = useState(null)  // household id to open in detail
  const [creating, setCreating] = useState(false)

  // Redirect to login if no clinician session. (Matches AdminPractices.)
  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/admin/households')
    }
  }, [navigate])

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const j = await listHouseholds({ search })
      setHouseholds(j.households || [])
      setTotal(j.total || 0)
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [search])

  useEffect(() => { load() }, [load])

  function showToast(kind, text, ms = 2500) {
    setToast({ kind, text })
    setTimeout(() => setToast(null), ms)
  }

  return (
    <Shell title="Households" subtitle="Family / household grouping. Link patients sharing an address or guardianship so siblings' context, bulk recall, and parent/guardian consent land on the same record.">
      {/* Top bar */}
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'1rem', gap:'1rem', flexWrap:'wrap' }}>
        <div style={{ display:'flex', alignItems:'center', gap:'.75rem' }}>
          <h1 style={{ color:TEAL, margin:0, fontSize:'1.5rem' }}>Households</h1>
          <span style={{ color:GREY, fontSize:'.875rem' }}>
            {loading ? 'loading…' : `${households.length} of ${total}`}
          </span>
        </div>
        <div style={{ display:'flex', gap:'.5rem', alignItems:'center' }}>
          <input
            type="text" value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search name, address, phone…"
            style={{ padding:'.5rem .75rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.875rem', minWidth:220 }}
          />
          <button onClick={load} disabled={loading}
            style={{ background: loading ? '#CBD5E1' : 'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: loading ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
          <button onClick={() => setCreating(true)}
            style={{ background:TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            + Create household
          </button>
        </div>
      </div>

      {error && (
        <div style={{ background:'#FEE2E2', border:'1px solid #FCA5A5', color:RED, padding:'.75rem 1rem', borderRadius:8, marginBottom:'1rem', fontSize:'.875rem' }}>
          {error}
        </div>
      )}

      {toast && (
        <div style={{ position:'fixed', top:16, right:16, zIndex:9999, background: toast.kind === 'ok' ? '#D1FAE5' : '#FEE2E2', color: toast.kind === 'ok' ? GREEN : RED, padding:'.5rem 1rem', borderRadius:8, fontSize:'.875rem', fontWeight:600 }}>
          {toast.text}
        </div>
      )}

      {/* Table */}
      <div style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:8, overflow:'hidden' }}>
        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
          <thead>
            <tr style={{ background:'#D9E7EA', color:TEAL, textAlign:'left' }}>
              <th style={th}>Name</th>
              <th style={th}>Address</th>
              <th style={th}>Phone</th>
              <th style={th}>Members</th>
              <th style={th}>Updated</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={5} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>Loading households…</td></tr>
            )}
            {!loading && households.length === 0 && (
              <tr><td colSpan={5} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>
                No households yet. Click “Create household” to add the first one.
              </td></tr>
            )}
            {!loading && households.map(h => (
              <tr key={h.id} onClick={() => setEditing(h.id)}
                style={{ borderTop:'1px solid #E2E8F0', cursor:'pointer' }}
                onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
                onMouseLeave={e => e.currentTarget.style.background = 'white'}>
                <td style={td}><div style={{ fontWeight:600 }}>{h.name}</div></td>
                <td style={td}>{h.primary_address || '—'}</td>
                <td style={td}>{h.primary_phone || '—'}</td>
                <td style={td}>{h.member_count ?? 0}</td>
                <td style={td}>{h.updated_at ? new Date(h.updated_at).toLocaleDateString('en-NZ') : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {editing && (
        <HouseholdDetailModal
          householdId={editing}
          onClose={() => setEditing(null)}
          onMutation={() => load()}
          onToast={showToast}
        />
      )}
      {creating && (
        <CreateHouseholdModal
          onClose={() => setCreating(false)}
          onCreated={() => { setCreating(false); load(); showToast('ok', 'Household created.') }}
          onToast={showToast}
        />
      )}
    </Shell>
  )
}

// ── Detail modal (members + edit + delete) ───────────────────────────────

function HouseholdDetailModal({ householdId, onClose, onMutation, onToast }) {
  const [data, setData]   = useState(null)
  const [err, setErr]     = useState(null)
  const [loading, setLoading] = useState(true)
  const [showAdd, setShowAdd] = useState(false)
  const [editFields, setEditFields] = useState(false)

  const load = useCallback(async () => {
    setLoading(true); setErr(null)
    try {
      const r = await getHousehold(householdId)
      setData(r)
    } catch (e) {
      setErr(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [householdId])

  useEffect(() => { load() }, [load])

  const members = data?.members || []
  const h = data?.household

  async function handleRemove(patient_id) {
    if (!confirm('Remove this member from the household?')) return
    try {
      await removeMember({ household_id: householdId, patient_id })
      onToast('ok', 'Member removed.')
      load(); onMutation()
    } catch (e) { onToast('err', e.message, 4000) }
  }

  async function handleDeleteHousehold() {
    if (!confirm('Delete this household? (members must be removed first)')) return
    try {
      await deleteHousehold(householdId)
      onToast('ok', 'Household deleted.')
      onMutation(); onClose()
    } catch (e) { onToast('err', e.message, 4000) }
  }

  return (
    <ModalShell title={h ? `Household · ${h.name}` : 'Household'} onClose={onClose} width={720}>
      {loading && <div style={{ color:GREY, fontSize:'.875rem' }}>Loading…</div>}
      {err && <div style={{ color:RED, fontSize:'.875rem' }}>{err}</div>}

      {!loading && h && (
        <>
          {editFields ? (
            <EditFieldsForm
              household={h}
              onSave={async (patch) => {
                try {
                  await updateHousehold(h.id, patch)
                  onToast('ok', 'Household updated.')
                  setEditFields(false); load(); onMutation()
                } catch (e) { onToast('err', e.message, 4000) }
              }}
              onCancel={() => setEditFields(false)}
            />
          ) : (
            <div style={{ color:GREY, fontSize:'.8125rem', marginBottom:'.75rem' }}>
              <div><strong style={{ color:NAVY }}>{h.primary_address || '— no address —'}</strong></div>
              <div>{h.primary_phone || '— no phone —'}</div>
              {h.notes && <div style={{ marginTop:4 }}>{h.notes}</div>}
              <button onClick={() => setEditFields(true)}
                style={{ marginTop:8, background:'none', border:'none', color:TEAL, cursor:'pointer', padding:0, fontSize:'.75rem', fontWeight:600 }}>
                Edit household details
              </button>
            </div>
          )}

          <div style={{ marginTop:'1rem', fontSize:'.6875rem', color:GREY, textTransform:'uppercase', fontWeight:700, letterSpacing:'.03em', marginBottom:'.5rem' }}>
            Members ({members.length}) · {data.related_consult_count_90d || 0} household consult{data.related_consult_count_90d === 1 ? '' : 's'} / 90 days
          </div>

          <div style={{ border:'1px solid #E2E8F0', borderRadius:8, overflow:'hidden' }}>
            {members.length === 0 && (
              <div style={{ padding:'1rem', textAlign:'center', color:GREY, fontSize:'.8125rem' }}>No members yet.</div>
            )}
            {members.map(m => {
              const p = m.patients || {}
              return (
                <div key={m.id} style={{ display:'flex', alignItems:'center', justifyContent:'space-between', padding:'.5rem .75rem', borderTop:'1px solid #F1F5F9', background:'white' }}>
                  <div>
                    <div style={{ fontWeight:600, fontSize:'.875rem', color:NAVY }}>
                      {`${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Unknown'}
                    </div>
                    <div style={{ fontSize:'.6875rem', color:GREY }}>
                      {p.dob ? `DOB ${new Date(p.dob).toLocaleDateString('en-NZ')} · ` : ''}
                      {p.phone || 'no phone'} {p.nhi ? ` · NHI ${p.nhi}` : ''}
                    </div>
                  </div>
                  <div style={{ display:'flex', alignItems:'center', gap:'.4rem' }}>
                    <span style={pill('#E0E7FF', '#3730A3')}>{RELATIONSHIP_LABELS[m.relationship] || m.relationship}</span>
                    {m.is_guardian && <span style={pill('#FEF3C7', '#92400E')}>Guardian</span>}
                    {m.is_primary_contact && <span style={pill('#D1FAE5', GREEN)}>Primary</span>}
                    <button onClick={() => handleRemove(m.patient_id)}
                      style={{ background:'none', border:'none', color:RED, cursor:'pointer', fontSize:'.75rem', fontWeight:600 }}>
                      Remove
                    </button>
                  </div>
                </div>
              )
            })}
          </div>

          <div style={{ marginTop:'1rem', display:'flex', gap:'.5rem', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap' }}>
            <button onClick={() => setShowAdd(true)}
              style={{ background:TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
              + Add member
            </button>
            <button onClick={handleDeleteHousehold}
              style={{ background:'white', color:RED, border:'1px solid #FCA5A5', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.75rem' }}>
              Delete household
            </button>
          </div>

          {showAdd && (
            <AddMemberPanel
              householdId={householdId}
              onClose={() => setShowAdd(false)}
              onAdded={() => { setShowAdd(false); load(); onMutation(); onToast('ok', 'Member added.') }}
              onToast={onToast}
            />
          )}
        </>
      )}
    </ModalShell>
  )
}

function EditFieldsForm({ household, onSave, onCancel }) {
  const [form, setForm] = useState({
    name: household.name || '',
    primary_address: household.primary_address || '',
    primary_phone: household.primary_phone || '',
    notes: household.notes || '',
  })
  const [saving, setSaving] = useState(false)

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  async function submit() {
    setSaving(true)
    try {
      await onSave({
        name: form.name,
        primary_address: form.primary_address,
        primary_phone: form.primary_phone,
        notes: form.notes,
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div style={{ background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, padding:'1rem', marginBottom:'.5rem' }}>
      <Field label="Name"><input value={form.name} onChange={e => set('name', e.target.value)} style={input} /></Field>
      <Field label="Primary address"><input value={form.primary_address} onChange={e => set('primary_address', e.target.value)} style={input} /></Field>
      <Field label="Primary phone"><input value={form.primary_phone} onChange={e => set('primary_phone', e.target.value)} style={input} /></Field>
      <Field label="Notes"><textarea rows={2} value={form.notes} onChange={e => set('notes', e.target.value)} style={{ ...input, resize:'vertical' }} /></Field>
      <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end' }}>
        <button onClick={onCancel} style={btnCancel}>Cancel</button>
        <button onClick={submit} disabled={saving || !form.name.trim()}
          style={{ background: (saving || !form.name.trim()) ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </div>
  )
}

function AddMemberPanel({ householdId, onClose, onAdded, onToast }) {
  const [q, setQ] = useState('')
  const [results, setResults] = useState([])
  const [searching, setSearching] = useState(false)
  const [picked, setPicked] = useState(null)
  const [relationship, setRelationship] = useState('other')
  const [isGuardian, setIsGuardian] = useState(false)
  const [isPrimary, setIsPrimary] = useState(false)
  const [adding, setAdding] = useState(false)

  async function runSearch() {
    if (!q.trim()) return
    setSearching(true); setResults([])
    try {
      const patients = await searchPatients(q)
      setResults(patients.slice(0, 20))
    } catch (e) {
      onToast('err', e.message, 4000)
    } finally {
      setSearching(false)
    }
  }

  async function doAdd() {
    if (!picked) return
    setAdding(true)
    try {
      await addMember({
        household_id: householdId,
        patient_id: picked.id,
        relationship, is_guardian: isGuardian, is_primary_contact: isPrimary,
      })
      onAdded()
    } catch (e) {
      onToast('err', e.message, 4000)
    } finally {
      setAdding(false)
    }
  }

  return (
    <div style={{ background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, padding:'1rem', marginTop:'1rem' }}>
      <div style={{ fontWeight:700, fontSize:'.875rem', color:TEAL, marginBottom:'.5rem' }}>Add member</div>

      <div style={{ display:'flex', gap:'.5rem', marginBottom:'.75rem' }}>
        <input value={q} onChange={e => setQ(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); runSearch() } }}
          placeholder="Search patient by name, phone, NHI…"
          style={{ ...input, flex:1 }} />
        <button onClick={runSearch} disabled={searching || !q.trim()}
          style={{ background: searching ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontSize:'.8125rem' }}>
          {searching ? 'Searching…' : 'Search'}
        </button>
      </div>

      {results.length > 0 && (
        <div style={{ maxHeight:220, overflowY:'auto', border:'1px solid #E2E8F0', borderRadius:6, background:'white', marginBottom:'.75rem' }}>
          {results.map(p => (
            <div key={p.id} onClick={() => setPicked(p)}
              style={{ padding:'.4rem .6rem', fontSize:'.8125rem', cursor:'pointer', background: picked?.id === p.id ? '#D9E7EA' : 'white', borderTop:'1px solid #F1F5F9' }}>
              <strong>{`${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Unknown'}</strong>
              {p.dob && <span style={{ color:GREY }}> · DOB {new Date(p.dob).toLocaleDateString('en-NZ')}</span>}
              {p.phone && <span style={{ color:GREY }}> · {p.phone}</span>}
              {p.nhi && <span style={{ color:GREY }}> · NHI {p.nhi}</span>}
            </div>
          ))}
        </div>
      )}

      {picked && (
        <>
          <Field label={`Relationship (for ${picked.first_name || 'patient'})`}>
            <select value={relationship} onChange={e => setRelationship(e.target.value)} style={input}>
              {RELATIONSHIP_OPTIONS.map(r => (
                <option key={r} value={r}>{RELATIONSHIP_LABELS[r]}</option>
              ))}
            </select>
          </Field>
          <label style={{ display:'flex', alignItems:'center', gap:'.4rem', fontSize:'.8125rem', marginBottom:'.4rem' }}>
            <input type="checkbox" checked={isGuardian} onChange={e => setIsGuardian(e.target.checked)} />
            Guardian (will carry over for child-consent linkage — separate pass)
          </label>
          <label style={{ display:'flex', alignItems:'center', gap:'.4rem', fontSize:'.8125rem', marginBottom:'.75rem' }}>
            <input type="checkbox" checked={isPrimary} onChange={e => setIsPrimary(e.target.checked)} />
            Primary household contact
          </label>
        </>
      )}

      <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end' }}>
        <button onClick={onClose} style={btnCancel}>Cancel</button>
        <button onClick={doAdd} disabled={!picked || adding}
          style={{ background: (!picked || adding) ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: adding ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
          {adding ? 'Adding…' : 'Add to household'}
        </button>
      </div>
    </div>
  )
}

// ── Create household modal ───────────────────────────────────────────────

function CreateHouseholdModal({ onClose, onCreated, onToast }) {
  const [form, setForm] = useState({
    name: '', primary_address: '', primary_phone: '', notes: '',
  })
  const [saving, setSaving] = useState(false)

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  async function submit() {
    if (!form.name.trim()) return
    setSaving(true)
    try {
      await createHousehold({
        name: form.name.trim(),
        primary_address: form.primary_address.trim() || null,
        primary_phone: form.primary_phone.trim() || null,
        notes: form.notes.trim() || null,
      })
      onCreated()
    } catch (e) {
      onToast('err', e.message, 4000)
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalShell title="Create household" onClose={onClose}>
      <Field label="Name (e.g. The Smith family)">
        <input value={form.name} onChange={e => set('name', e.target.value)} style={input} autoFocus />
      </Field>
      <Field label="Primary address (optional)">
        <input value={form.primary_address} onChange={e => set('primary_address', e.target.value)} style={input} />
      </Field>
      <Field label="Primary phone (optional)">
        <input value={form.primary_phone} onChange={e => set('primary_phone', e.target.value)} style={input} />
      </Field>
      <Field label="Notes (optional)">
        <textarea rows={3} value={form.notes} onChange={e => set('notes', e.target.value)} style={{ ...input, resize:'vertical' }} />
      </Field>
      <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end' }}>
        <button onClick={onClose} style={btnCancel}>Cancel</button>
        <button onClick={submit} disabled={saving || !form.name.trim()}
          style={{ background: (saving || !form.name.trim()) ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
          {saving ? 'Creating…' : 'Create household'}
        </button>
      </div>
    </ModalShell>
  )
}

// ── Shared presentational bits ───────────────────────────────────────────

function ModalShell({ title, onClose, width = 560, children }) {
  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  return (
    <div onClick={onClose}
      style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.4)', zIndex:9000, display:'flex', alignItems:'flex-start', justifyContent:'center', padding:'3rem 1rem', overflowY:'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background:'white', borderRadius:12, boxShadow:'0 24px 48px rgba(0,0,0,.2)', width:'100%', maxWidth:width, padding:'1.25rem 1.5rem', fontFamily:FF, color:NAVY }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'.75rem' }}>
          <h2 style={{ margin:0, fontSize:'1.125rem', color:TEAL }}>{title}</h2>
          <button onClick={onClose} aria-label="Close"
            style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:GREY, lineHeight:1 }}>×</button>
        </div>
        {children}
      </div>
    </div>
  )
}

function Field({ label, children }) {
  return (
    <div style={{ marginBottom:'.75rem' }}>
      <label style={{ display:'block', fontSize:'.75rem', fontWeight:600, color:GREY, textTransform:'uppercase', marginBottom:'.25rem', letterSpacing:'.02em' }}>
        {label}
      </label>
      {children}
    </div>
  )
}

function pill(bg, color) {
  return { fontSize:'.6875rem', fontWeight:700, padding:'2px 8px', borderRadius:99, background:bg, color, whiteSpace:'nowrap' }
}

const th = { padding:'.5rem .75rem', fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.02em' }
const td = { padding:'.625rem .75rem', verticalAlign:'top' }
const input = { width:'100%', padding:'.5rem .625rem', fontSize:'.875rem', border:'1px solid #CBD5E1', borderRadius:6, fontFamily:FF, boxSizing:'border-box', color:NAVY, background:'white' }
const btnCancel = { background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }
