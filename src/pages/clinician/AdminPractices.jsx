// Admin → Practices — fleet view of all rural_practices across every PHO.
// Backend: /api/admin-practices. Base schema: supabase/2026-11-11_pho_rural_gp.sql
// + 2026-12-09_southlink_extensions.sql.
//
// Covers Kimi Hauora Wairau (2 practices, per_consult billing) + SouthLink
// Health (27 practices, practice_platform_saas + overflow). Shows 30-day
// consult + overflow volume and the last platform_invoice at a glance; edit
// modal exposes the billing + MO + overflow fields plus a rotate-code button.
//
// Shell pattern mirrors src/pages/clinician/AdminSubPage.jsx (nav bar +
// SubPageNavMenu). Inlined because Shell is not exported from that file and
// the hard constraints forbid modifying it.

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const RED  = '#992E2E'
const AMBER = '#B45309'
const GREEN = '#065F46'
const GREY = '#64748B'
const FF   = 'Plus Jakarta Sans, sans-serif'

function nzd(cents) {
  if (cents == null) return '—'
  const dollars = Number(cents) / 100
  return new Intl.NumberFormat('en-NZ', { style: 'currency', currency: 'NZD' }).format(dollars)
}

function statusPill(status) {
  if (!status) return { bg: '#F1F5F9', color: GREY, label: '—' }
  const map = {
    draft:     { bg: '#F1F5F9', color: GREY,  label: 'Draft' },
    sent:      { bg: '#DBEAFE', color: '#1D4ED8', label: 'Sent' },
    paid:      { bg: '#D1FAE5', color: GREEN, label: 'Paid' },
    overdue:   { bg: '#FEE2E2', color: RED,   label: 'Overdue' },
    cancelled: { bg: '#F1F5F9', color: GREY,  label: 'Cancelled' },
  }
  return map[status] || { bg: '#F1F5F9', color: GREY, label: status }
}

// Menu matching AdminSubPage SubPageNavMenu.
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
    { label: '← Admin panel',     onClick: () => go('/admin') },
    { label: '← Queue',           onClick: () => go('/provider') },
    { label: '← Dashboard',       onClick: () => go('/clinician/dashboard') },
    { label: '✉️ Messages',       onClick: () => go('/admin/messages') },
    { label: '💬 Tere Chat',      onClick: () => go('/admin/chat') },
    { label: '📊 Analytics',      onClick: () => go('/admin/analytics') },
    { label: '📆 Bookings',       onClick: () => go('/admin/bookings') },
    { label: '🔬 Validation',     onClick: () => go('/vitals-validate/dashboard') },
    { label: '🚩 Feature flags',  onClick: () => go('/clinician/admin/flags') },
    { label: '🤖 Triage runs',    onClick: () => go('/clinician/admin/triage-runs') },
    { label: '✍️  Ops drafts',     onClick: () => go('/clinician/admin/ops-drafts') },
    { label: '🏥 Practices',      onClick: () => go('/clinician/admin/practices') },
    { label: 'Sign out',          onClick: signOut, danger: true },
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

export default function AdminPractices() {
  const navigate = useNavigate()
  const [practices, setPractices] = useState([])
  const [phoContracts, setPhoContracts] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [toast, setToast] = useState(null)

  const [filter, setFilter] = useState('all')  // 'all' | 'active' | 'inactive' | pho_contract_id
  const [editing, setEditing] = useState(null) // practice row or null
  const [creating, setCreating] = useState(false)

  // Redirect to login if no clinician session (matches AdminTriageRuns pattern).
  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/admin/practices')
    }
  }, [navigate])

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const res = await apiFetch('/api/admin-practices?action=list')
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      const j = await res.json()
      setPractices(j.practices || [])
      setPhoContracts(j.pho_contracts || [])
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const filteredPractices = useMemo(() => {
    if (filter === 'all') return practices
    if (filter === 'active') return practices.filter(p => p.active)
    if (filter === 'inactive') return practices.filter(p => !p.active)
    return practices.filter(p => p.pho_contract_id === filter)
  }, [practices, filter])

  function showToast(kind, text, ms = 2500) {
    setToast({ kind, text })
    setTimeout(() => setToast(null), ms)
  }

  async function handleUpdate(practiceId, patch) {
    const res = await apiFetch('/api/admin-practices', {
      method: 'POST',
      body: JSON.stringify({ action: 'update', practice_id: practiceId, patch }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    return res.json()
  }

  async function handleCreate(payload) {
    const res = await apiFetch('/api/admin-practices', {
      method: 'POST',
      body: JSON.stringify({ action: 'create', ...payload }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    return res.json()
  }

  async function handleRotateCode(practiceId) {
    const res = await apiFetch('/api/admin-practices', {
      method: 'POST',
      body: JSON.stringify({ action: 'rotate_access_code', practice_id: practiceId }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    return res.json()
  }

  return (
    <Shell title="Practices" subtitle="Fleet view of every rural practice under a PHO contract. Edit billing, overflow timeout, Medical-Objects endpoint, and rotate the practice front-desk access code.">
      {/* Top bar */}
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'1rem', gap:'1rem', flexWrap:'wrap' }}>
        <div style={{ display:'flex', alignItems:'center', gap:'.75rem' }}>
          <h1 style={{ color:TEAL, margin:0, fontSize:'1.5rem' }}>Practices</h1>
          <span style={{ color:GREY, fontSize:'.875rem' }}>
            {loading ? 'loading…' : `${filteredPractices.length} of ${practices.length}`}
          </span>
        </div>
        <div style={{ display:'flex', gap:'.5rem', alignItems:'center' }}>
          <select value={filter} onChange={e => setFilter(e.target.value)}
            style={{ padding:'.5rem .75rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.875rem' }}>
            <option value="all">All practices</option>
            <option value="active">Active only</option>
            <option value="inactive">Inactive only</option>
            {phoContracts.length > 0 && <option disabled>──────────</option>}
            {phoContracts.map(pho => (
              <option key={pho.id} value={pho.id}>{pho.name}</option>
            ))}
          </select>
          <button onClick={load} disabled={loading}
            style={{ background: loading ? '#CBD5E1' : 'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: loading ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
          <button onClick={() => setCreating(true)}
            style={{ background:TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            + Create practice
          </button>
        </div>
      </div>

      {/* Error */}
      {error && (
        <div style={{ background:'#FEE2E2', border:'1px solid #FCA5A5', color:RED, padding:'.75rem 1rem', borderRadius:8, marginBottom:'1rem', fontSize:'.875rem' }}>
          {error}
        </div>
      )}

      {/* Toast */}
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
              <th style={th}>Network</th>
              <th style={th}>Billing model</th>
              <th style={th}>Overflow timeout</th>
              <th style={th}>Consults 30d</th>
              <th style={th}>Overflow 30d</th>
              <th style={th}>Last invoice</th>
              <th style={th}>Status</th>
              <th style={{ ...th, width:50 }}></th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={9} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>Loading practices…</td></tr>
            )}
            {!loading && filteredPractices.length === 0 && (
              <tr><td colSpan={9} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>
                No practices match this filter.
              </td></tr>
            )}
            {!loading && filteredPractices.map(p => {
              const pill = statusPill(p.last_invoice_status)
              // Row click → detail drill-down. The explicit pencil button on
              // the right still opens the inline edit modal for one-off
              // config tweaks without losing context.
              return (
                <tr key={p.practice_id} onClick={() => navigate(`/clinician/admin/practices/${p.practice_id}`)}
                  style={{ borderTop:'1px solid #E2E8F0', cursor:'pointer', background: p.active ? 'white' : '#FAFAFA' }}
                  onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
                  onMouseLeave={e => e.currentTarget.style.background = p.active ? 'white' : '#FAFAFA'}>
                  <td style={td}>
                    <div style={{ fontWeight:600 }}>{p.name}</div>
                    <div style={{ color:GREY, fontSize:'.75rem', fontFamily:'ui-monospace, Menlo, monospace' }}>{p.slug}</div>
                  </td>
                  <td style={td}>{p.pho_name || '—'}</td>
                  <td style={{ ...td, fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.75rem' }}>
                    {p.pho_billing_model || '—'}
                  </td>
                  <td style={td}>{p.overflow_timeout_minutes} min</td>
                  <td style={td}>{p.consults_last_30d}</td>
                  <td style={{ ...td, color: p.overflow_consults_last_30d > 0 ? AMBER : GREY }}>
                    {p.overflow_consults_last_30d}
                  </td>
                  <td style={td}>
                    {p.last_invoice_total_cents != null ? (
                      <div>
                        <div style={{ fontWeight:600 }}>{nzd(p.last_invoice_total_cents)}</div>
                        <span style={{ background:pill.bg, color:pill.color, padding:'2px 8px', borderRadius:999, fontSize:'.6875rem', fontWeight:600 }}>
                          {pill.label}
                        </span>
                      </div>
                    ) : '—'}
                  </td>
                  <td style={td}>
                    <span style={{ background: p.active ? '#D1FAE5' : '#F1F5F9', color: p.active ? GREEN : GREY, padding:'2px 8px', borderRadius:999, fontSize:'.6875rem', fontWeight:600 }}>
                      {p.active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td style={{ ...td, textAlign:'right' }}>
                    <button
                      onClick={e => { e.stopPropagation(); setEditing(p) }}
                      aria-label={`Edit ${p.name} config`}
                      title="Edit practice config"
                      style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.25rem .5rem', borderRadius:6, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.75rem' }}>
                      Edit
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {editing && (
        <EditModal
          practice={editing}
          onClose={() => setEditing(null)}
          onSave={async (patch) => {
            try {
              await handleUpdate(editing.practice_id, patch)
              showToast('ok', 'Practice updated.')
              setEditing(null)
              load()
            } catch (e) {
              showToast('err', e.message, 4000)
            }
          }}
          onRotate={async () => {
            try {
              const r = await handleRotateCode(editing.practice_id)
              const code = r.booking_access_code
              try { await navigator.clipboard.writeText(code) } catch { /* clipboard may fail */ }
              showToast('ok', `New code: ${code} (copied to clipboard)`, 6000)
            } catch (e) {
              showToast('err', e.message, 4000)
            }
          }}
          onDeleted={(id) => {
            showToast('ok', `${editing.name} deleted.`, 3500)
            setEditing(null)
            load()
          }}
        />
      )}

      {creating && (
        <CreateModal
          phoContracts={phoContracts}
          onClose={() => setCreating(false)}
          onSave={async (payload) => {
            try {
              await handleCreate(payload)
              showToast('ok', 'Practice created.')
              setCreating(false)
              load()
            } catch (e) {
              showToast('err', e.message, 4000)
            }
          }}
        />
      )}
    </Shell>
  )
}

function EditModal({ practice, onClose, onSave, onRotate, onDeleted }) {
  const [form, setForm] = useState({
    billing_email: practice.billing_email || '',
    billing_contact_name: practice.billing_contact_name || '',
    overflow_timeout_minutes: practice.overflow_timeout_minutes ?? 30,
    mo_endpoint_url: practice.mo_endpoint_url || '',
    mo_endpoint_identifier: practice.mo_endpoint_identifier || '',
    nzbn: practice.nzbn || '',
    hpi_fac_id: practice.hpi_fac_id || '',
    active: !!practice.active,
  })
  const [saving, setSaving] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [deleting, setDeleting] = useState(false)

  async function doDelete() {
    const typed = prompt(`Delete ${practice.name} permanently?\n\nThis hard-deletes the rural_practices row. Blocked if any consults / providers / invoices are attached (deactivate instead in that case).\n\nType the practice name to confirm:`)
    if (typed !== practice.name) {
      if (typed !== null) alert('Name did not match. Delete cancelled.')
      return
    }
    setDeleting(true)
    try {
      const res = await apiFetch('/api/admin-practices', {
        method: 'POST',
        body: JSON.stringify({ action: 'delete_practice', practice_id: practice.id }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) {
        if (res.status === 409 && j.counts) {
          alert(`Cannot delete — practice has:\n  • ${j.counts.consultations} consult(s)\n  • ${j.counts.providers} attached provider(s)\n  • ${j.counts.invoices} invoice(s)\n\n${j.suggestion || 'Deactivate instead.'}`)
          return
        }
        throw new Error(j.error || `HTTP ${res.status}`)
      }
      if (onDeleted) onDeleted(practice.id)
    } catch (e) {
      alert(`Delete failed: ${e.message}`)
    } finally {
      setDeleting(false)
    }
  }

  function set(key, val) { setForm(f => ({ ...f, [key]: val })) }

  async function submit() {
    setSaving(true)
    try {
      const patch = {
        billing_email: form.billing_email,
        billing_contact_name: form.billing_contact_name,
        overflow_timeout_minutes: Number(form.overflow_timeout_minutes),
        mo_endpoint_url: form.mo_endpoint_url,
        mo_endpoint_identifier: form.mo_endpoint_identifier,
        nzbn: form.nzbn,
        hpi_fac_id: form.hpi_fac_id,
        active: form.active,
      }
      await onSave(patch)
    } finally {
      setSaving(false)
    }
  }

  async function doRotate() {
    setRotating(true)
    try {
      await onRotate()
    } finally {
      setRotating(false)
    }
  }

  return (
    <ModalShell title={`Edit · ${practice.name}`} onClose={onClose}>
      <div style={{ color:GREY, fontSize:'.75rem', marginBottom:'.75rem' }}>
        {practice.pho_name} · {practice.pho_billing_model} · slug <code>{practice.slug}</code>
      </div>

      <Field label="Billing email">
        <input type="email" value={form.billing_email} onChange={e => set('billing_email', e.target.value)} style={input} />
      </Field>
      <Field label="Billing contact name">
        <input type="text" value={form.billing_contact_name} onChange={e => set('billing_contact_name', e.target.value)} style={input} />
      </Field>
      <Field label="Overflow timeout (minutes, 0-240)">
        <input type="number" min={0} max={240} value={form.overflow_timeout_minutes}
          onChange={e => set('overflow_timeout_minutes', e.target.value)} style={input} />
        <div style={{ fontSize:'.6875rem', color:GREY, marginTop:'.25rem' }}>
          0 = always share with full Tere pool. Very large = disable overflow.
        </div>
      </Field>
      <Field label="Medical-Objects endpoint URL">
        <input type="text" value={form.mo_endpoint_url} onChange={e => set('mo_endpoint_url', e.target.value)} style={input} />
      </Field>
      <Field label="MO endpoint identifier (MSH-6)">
        <input type="text" value={form.mo_endpoint_identifier} onChange={e => set('mo_endpoint_identifier', e.target.value)} style={input} />
      </Field>
      <Field label="NZBN">
        <input type="text" value={form.nzbn} onChange={e => set('nzbn', e.target.value)} style={input} />
      </Field>
      <Field label="HPI-FAC ID (F-prefix)">
        <input type="text" value={form.hpi_fac_id} onChange={e => set('hpi_fac_id', e.target.value)} style={input} />
      </Field>
      <Field label="Status">
        <label style={{ display:'flex', alignItems:'center', gap:'.5rem', fontSize:'.875rem' }}>
          <input type="checkbox" checked={form.active} onChange={e => set('active', e.target.checked)} />
          Active (visible in queues + bookable)
        </label>
      </Field>

      <div style={{ borderTop:'1px solid #E2E8F0', margin:'1rem 0 .75rem', paddingTop:'.75rem' }}>
        <div style={{ fontSize:'.75rem', fontWeight:600, color:GREY, textTransform:'uppercase', marginBottom:'.5rem' }}>
          Booking access code
        </div>
        <div style={{ fontSize:'.75rem', color:GREY, marginBottom:'.5rem' }}>
          Rotating issues a new 10-char code, saves it, and copies it to your clipboard. Existing codes are never displayed.
        </div>
        <button type="button" onClick={doRotate} disabled={rotating}
          style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: rotating ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
          {rotating ? 'Rotating…' : 'Rotate access code'}
        </button>
      </div>

      <div style={{ display:'flex', gap:'.5rem', justifyContent:'space-between', alignItems:'center', marginTop:'1rem' }}>
        <button type="button" onClick={doDelete} disabled={deleting || saving}
          style={{ background:'white', color:'#B91C1C', border:'1px solid #FCA5A5', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: deleting ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
          {deleting ? 'Deleting…' : 'Delete practice'}
        </button>
        <div style={{ display:'flex', gap:'.5rem' }}>
          <button type="button" onClick={onClose}
            style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
            Cancel
          </button>
          <button type="button" onClick={submit} disabled={saving}
            style={{ background: saving ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: saving ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </div>
    </ModalShell>
  )
}

function CreateModal({ phoContracts, onClose, onSave }) {
  const [form, setForm] = useState({
    pho_contract_id: phoContracts[0]?.id || '',
    name: '',
    slug: '',
    billing_email: '',
    billing_contact_name: '',
    overflow_timeout_minutes: 30,
    mo_endpoint_url: '',
    mo_endpoint_identifier: '',
    nzbn: '',
    hpi_fac_id: '',
    gp_email: '',
    active: true,
  })
  const [saving, setSaving] = useState(false)

  function set(key, val) { setForm(f => ({ ...f, [key]: val })) }

  async function submit() {
    if (!form.pho_contract_id) return
    if (!form.name.trim() || !form.slug.trim()) return
    setSaving(true)
    try {
      await onSave({
        ...form,
        overflow_timeout_minutes: Number(form.overflow_timeout_minutes),
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalShell title="Create practice" onClose={onClose}>
      <Field label="PHO contract">
        <select value={form.pho_contract_id} onChange={e => set('pho_contract_id', e.target.value)} style={input}>
          <option value="">Select PHO…</option>
          {phoContracts.map(pho => (
            <option key={pho.id} value={pho.id}>{pho.name} ({pho.billing_model})</option>
          ))}
        </select>
      </Field>
      <Field label="Practice name">
        <input type="text" value={form.name} onChange={e => set('name', e.target.value)} style={input}
          placeholder="e.g. Renwick Medical Centre" />
      </Field>
      <Field label="Slug (lowercase, hyphens)">
        <input type="text" value={form.slug} onChange={e => set('slug', e.target.value.toLowerCase())} style={input}
          placeholder="e.g. renwick" pattern="[a-z0-9-]+" />
      </Field>
      <Field label="GP letter destination email">
        <input type="email" value={form.gp_email} onChange={e => set('gp_email', e.target.value)} style={input} />
      </Field>
      <Field label="Billing email">
        <input type="email" value={form.billing_email} onChange={e => set('billing_email', e.target.value)} style={input} />
      </Field>
      <Field label="Billing contact name">
        <input type="text" value={form.billing_contact_name} onChange={e => set('billing_contact_name', e.target.value)} style={input} />
      </Field>
      <Field label="Overflow timeout (minutes, 0-240)">
        <input type="number" min={0} max={240} value={form.overflow_timeout_minutes}
          onChange={e => set('overflow_timeout_minutes', e.target.value)} style={input} />
      </Field>
      <Field label="Medical-Objects endpoint URL">
        <input type="text" value={form.mo_endpoint_url} onChange={e => set('mo_endpoint_url', e.target.value)} style={input} />
      </Field>
      <Field label="MO endpoint identifier (MSH-6)">
        <input type="text" value={form.mo_endpoint_identifier} onChange={e => set('mo_endpoint_identifier', e.target.value)} style={input} />
      </Field>
      <Field label="NZBN">
        <input type="text" value={form.nzbn} onChange={e => set('nzbn', e.target.value)} style={input} />
      </Field>
      <Field label="HPI-FAC ID">
        <input type="text" value={form.hpi_fac_id} onChange={e => set('hpi_fac_id', e.target.value)} style={input} />
      </Field>
      <Field label="Status">
        <label style={{ display:'flex', alignItems:'center', gap:'.5rem', fontSize:'.875rem' }}>
          <input type="checkbox" checked={form.active} onChange={e => set('active', e.target.checked)} />
          Active immediately
        </label>
      </Field>

      <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end', marginTop:'1rem' }}>
        <button type="button" onClick={onClose}
          style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
          Cancel
        </button>
        <button type="button" onClick={submit} disabled={saving || !form.pho_contract_id || !form.name.trim() || !form.slug.trim()}
          style={{ background: (saving || !form.pho_contract_id || !form.name.trim() || !form.slug.trim()) ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: saving ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
          {saving ? 'Creating…' : 'Create'}
        </button>
      </div>
    </ModalShell>
  )
}

function ModalShell({ title, onClose, children }) {
  useEffect(() => {
    function onEsc(e) { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [onClose])

  return (
    <div onClick={onClose}
      style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.4)', zIndex:9000, display:'flex', alignItems:'flex-start', justifyContent:'center', padding:'3rem 1rem', overflowY:'auto' }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background:'white', borderRadius:12, boxShadow:'0 24px 48px rgba(0,0,0,.2)', width:'100%', maxWidth:560, padding:'1.25rem 1.5rem', fontFamily:FF, color:NAVY }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'.75rem' }}>
          <h2 style={{ margin:0, fontSize:'1.125rem', color:TEAL }}>{title}</h2>
          <button onClick={onClose} aria-label="Close"
            style={{ background:'none', border:'none', fontSize:'1.25rem', cursor:'pointer', color:GREY, lineHeight:1 }}>
            ×
          </button>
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

const th = { padding:'.5rem .75rem', fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.02em' }
const td = { padding:'.625rem .75rem', verticalAlign:'top' }
const input = { width:'100%', padding:'.5rem .625rem', fontSize:'.875rem', border:'1px solid #CBD5E1', borderRadius:6, fontFamily:FF, boxSizing:'border-box', color:NAVY, background:'white' }
