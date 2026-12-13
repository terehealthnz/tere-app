// Admin → Recall Templates — the curated clinical template LIBRARY that
// recall campaigns clone from. Separate surface from AdminRecallCampaigns
// (the firing instances live on RecallCampaignsPanel + /clinician/recalls).
//
// Backend: /api/recall-templates. Base schema: supabase/2026-12-12_recall_templates.sql
//
// Shell pattern mirrors AdminPractices.jsx (nav bar + SubPageNavMenu).
// Inlined here because Shell is not exported from AdminSubPage.jsx and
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

const CATEGORIES = [
  { value: 'screening',       label: 'Screening',       color: '#1D4ED8', bg: '#DBEAFE' },
  { value: 'immunisation',    label: 'Immunisation',    color: '#047857', bg: '#D1FAE5' },
  { value: 'chronic_disease', label: 'Chronic disease', color: '#92400E', bg: '#FEF3C7' },
  { value: 'assessment',      label: 'Assessment',      color: '#6D28D9', bg: '#EDE9FE' },
  { value: 'medical',         label: 'Medical',         color: '#9D174D', bg: '#FCE7F3' },
]

function categoryPill(category) {
  const match = CATEGORIES.find(c => c.value === category)
  if (!match) return { bg: '#F1F5F9', color: GREY, label: category || '—' }
  return match
}

function intervalLabel(months) {
  if (months == null) return 'One-shot'
  if (months === 12) return '12 months'
  if (months % 12 === 0) return `${months / 12} years`
  return `${months} months`
}

// ── Menu matching the AdminPractices SubPageNavMenu. ───────────────────────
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
    { label: '📣 Recall campaigns', onClick: () => go('/clinician/recalls') },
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
        <div style={{ position:'absolute', top:'calc(100% + 8px)', right:0, minWidth:220, background:'white', borderRadius:10, boxShadow:'0 8px 24px rgba(0,0,0,.18)', border:'1px solid #E2E8F0', overflow:'hidden', zIndex:1000 }}>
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

export default function AdminRecallTemplates() {
  const navigate = useNavigate()
  const [templates, setTemplates] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [toast, setToast] = useState(null)
  const [filter, setFilter] = useState('all')

  const [editing, setEditing] = useState(null)   // template row (edit modal)
  const [creating, setCreating] = useState(null) // either null, 'blank', or a template row to clone
  const [previewing, setPreviewing] = useState(null) // { template, result | null, loading }

  // Match AdminPractices auth gate — redirect to login if no clinician session.
  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/admin/recall-templates')
    }
  }, [navigate])

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const res = await apiFetch('/api/recall-templates?action=list')
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      const j = await res.json()
      setTemplates(j.templates || [])
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const filteredTemplates = useMemo(() => {
    if (filter === 'all') return templates
    if (filter === 'active') return templates.filter(t => t.is_active)
    if (filter === 'inactive') return templates.filter(t => !t.is_active)
    return templates.filter(t => t.category === filter)
  }, [templates, filter])

  function showToast(kind, text, ms = 2500) {
    setToast({ kind, text })
    setTimeout(() => setToast(null), ms)
  }

  async function handleUpdate(id, patch) {
    const res = await apiFetch('/api/recall-templates', {
      method: 'POST',
      body: JSON.stringify({ action: 'update', id, patch }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    return res.json()
  }

  async function handleCreate(payload) {
    const res = await apiFetch('/api/recall-templates', {
      method: 'POST',
      body: JSON.stringify({ action: 'create', ...payload }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    return res.json()
  }

  async function handleToggle(id) {
    const res = await apiFetch('/api/recall-templates', {
      method: 'POST',
      body: JSON.stringify({ action: 'toggle_active', id }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    return res.json()
  }

  async function handlePreview(template) {
    setPreviewing({ template, result: null, loading: true })
    try {
      const res = await apiFetch('/api/recall-templates', {
        method: 'POST',
        body: JSON.stringify({ action: 'preview_eligible_patients', template_id: template.id }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      const j = await res.json()
      setPreviewing({ template, result: j, loading: false })
    } catch (e) {
      setPreviewing({ template, result: null, loading: false, error: e.message || String(e) })
    }
  }

  return (
    <Shell title="Recall templates" subtitle="Curated library of standard NZ GP-practice recalls (CVD, diabetes, cervical, bowel, breast, flu, childhood imms, LTC reviews, driver medicals). Campaigns clone from here.">
      {/* Top bar */}
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'1rem', gap:'1rem', flexWrap:'wrap' }}>
        <div style={{ display:'flex', alignItems:'center', gap:'.75rem' }}>
          <h1 style={{ color:TEAL, margin:0, fontSize:'1.5rem' }}>Recall templates</h1>
          <span style={{ color:GREY, fontSize:'.875rem' }}>
            {loading ? 'loading…' : `${filteredTemplates.length} of ${templates.length}`}
          </span>
        </div>
        <div style={{ display:'flex', gap:'.5rem', alignItems:'center' }}>
          <select value={filter} onChange={e => setFilter(e.target.value)}
            style={{ padding:'.5rem .75rem', border:'1px solid #CBD5E1', borderRadius:8, fontFamily:FF, fontSize:'.875rem' }}>
            <option value="all">All templates</option>
            <option value="active">Active only</option>
            <option value="inactive">Inactive only</option>
            <option disabled>──────────</option>
            {CATEGORIES.map(c => (
              <option key={c.value} value={c.value}>{c.label}</option>
            ))}
          </select>
          <button onClick={load} disabled={loading}
            style={{ background: loading ? '#CBD5E1' : 'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: loading ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
          <button onClick={() => setCreating('blank')}
            style={{ background:TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            + Create template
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
              <th style={th}>Category</th>
              <th style={th}>Interval</th>
              <th style={th}>Age / Sex</th>
              <th style={th}>Status</th>
              <th style={th}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={6} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>Loading templates…</td></tr>
            )}
            {!loading && filteredTemplates.length === 0 && (
              <tr><td colSpan={6} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>
                No templates match this filter.
              </td></tr>
            )}
            {!loading && filteredTemplates.map(t => {
              const cat = categoryPill(t.category)
              const rules = t.eligibility_rules || {}
              const minA = rules.min_age_years, maxA = rules.max_age_years
              const ageLabel = (minA != null || maxA != null)
                ? `${minA ?? '0'}-${maxA ?? '∞'}`
                : 'any age'
              const sexLabel = (!rules.sex || rules.sex === 'any') ? '' : ` · ${rules.sex}`
              return (
                <tr key={t.id}
                  style={{ borderTop:'1px solid #E2E8F0', cursor:'pointer', background: t.is_active ? 'white' : '#FAFAFA' }}
                  onClick={() => setEditing(t)}
                  onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
                  onMouseLeave={e => e.currentTarget.style.background = t.is_active ? 'white' : '#FAFAFA'}>
                  <td style={td}>
                    <div style={{ fontWeight:600 }}>{t.name}</div>
                    <div style={{ color:GREY, fontSize:'.75rem', fontFamily:'ui-monospace, Menlo, monospace' }}>{t.slug}</div>
                  </td>
                  <td style={td}>
                    <span style={{ background:cat.bg, color:cat.color, padding:'2px 8px', borderRadius:999, fontSize:'.6875rem', fontWeight:600 }}>
                      {cat.label}
                    </span>
                  </td>
                  <td style={td}>{intervalLabel(t.interval_months)}</td>
                  <td style={td}>
                    <span style={{ fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.75rem' }}>
                      {ageLabel}{sexLabel}
                    </span>
                  </td>
                  <td style={td}>
                    <span style={{ background: t.is_active ? '#D1FAE5' : '#F1F5F9', color: t.is_active ? GREEN : GREY, padding:'2px 8px', borderRadius:999, fontSize:'.6875rem', fontWeight:600 }}>
                      {t.is_active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td style={{ ...td, whiteSpace:'nowrap' }} onClick={e => e.stopPropagation()}>
                    <button onClick={() => handlePreview(t)}
                      style={actionBtn}>
                      Preview
                    </button>
                    <button onClick={() => setCreating(t)}
                      style={{ ...actionBtn, marginLeft:'.25rem' }}>
                      Clone
                    </button>
                    <button onClick={async () => {
                      try { await handleToggle(t.id); showToast('ok', `${t.name}: ${!t.is_active ? 'activated' : 'deactivated'}`); load() }
                      catch (e) { showToast('err', e.message, 4000) }
                    }}
                      style={{ ...actionBtn, marginLeft:'.25rem' }}>
                      {t.is_active ? 'Deactivate' : 'Activate'}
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
          template={editing}
          onClose={() => setEditing(null)}
          onSave={async (patch) => {
            try {
              await handleUpdate(editing.id, patch)
              showToast('ok', 'Template updated.')
              setEditing(null)
              load()
            } catch (e) {
              showToast('err', e.message, 4000)
            }
          }}
        />
      )}

      {creating && (
        <CreateModal
          cloneFrom={creating === 'blank' ? null : creating}
          onClose={() => setCreating(null)}
          onSave={async (payload) => {
            try {
              await handleCreate(payload)
              showToast('ok', 'Template created.')
              setCreating(null)
              load()
            } catch (e) {
              showToast('err', e.message, 4000)
            }
          }}
        />
      )}

      {previewing && (
        <PreviewModal
          state={previewing}
          onClose={() => setPreviewing(null)}
        />
      )}
    </Shell>
  )
}

// ── Edit modal ────────────────────────────────────────────────────────────
function EditModal({ template, onClose, onSave }) {
  return (
    <TemplateForm
      initial={template}
      title={`Edit · ${template.name}`}
      submitLabel="Save changes"
      lockSlug
      onClose={onClose}
      onSave={onSave}
    />
  )
}

// ── Create modal (blank or cloned) ────────────────────────────────────────
function CreateModal({ cloneFrom, onClose, onSave }) {
  // Suffix the slug on clone to avoid uniqueness collisions. Admin can edit
  // the slug in the form before saving.
  const seed = cloneFrom
    ? { ...cloneFrom, id: undefined, slug: `${cloneFrom.slug}-copy`, name: `${cloneFrom.name} (copy)`, is_active: false }
    : {
        slug: '', name: '', category: 'screening',
        eligibility_rules: {},
        interval_months: 12,
        message_sms: '',
        message_email_subject: '',
        message_email_body: '',
        action_required: '',
        pho_qi_metric_name: '',
        is_active: true,
      }

  return (
    <TemplateForm
      initial={seed}
      title={cloneFrom ? `Clone · ${cloneFrom.name}` : 'Create template'}
      submitLabel={cloneFrom ? 'Create cloned template' : 'Create template'}
      lockSlug={false}
      onClose={onClose}
      onSave={onSave}
    />
  )
}

// ── Shared form for create + edit ─────────────────────────────────────────
function TemplateForm({ initial, title, submitLabel, lockSlug, onClose, onSave }) {
  const rules = initial.eligibility_rules || {}
  const [form, setForm] = useState({
    slug: initial.slug || '',
    name: initial.name || '',
    category: initial.category || 'screening',
    min_age_years: rules.min_age_years ?? '',
    max_age_years: rules.max_age_years ?? '',
    sex: rules.sex || 'any',
    required_diagnoses: Array.isArray(rules.required_diagnoses) ? rules.required_diagnoses.join(', ') : '',
    exclusion_diagnoses: Array.isArray(rules.exclusion_diagnoses) ? rules.exclusion_diagnoses.join(', ') : '',
    rule_notes: rules.notes || '',
    interval_months: initial.interval_months ?? '',
    one_shot: initial.interval_months == null,
    message_sms: initial.message_sms || '',
    message_email_subject: initial.message_email_subject || '',
    message_email_body: initial.message_email_body || '',
    action_required: initial.action_required || '',
    pho_qi_metric_name: initial.pho_qi_metric_name || '',
    is_active: !!initial.is_active,
  })
  const [saving, setSaving] = useState(false)

  function set(key, val) { setForm(f => ({ ...f, [key]: val })) }

  function parseList(csv) {
    return String(csv || '').split(',').map(s => s.trim()).filter(Boolean)
  }

  async function submit() {
    if (!form.slug.trim() || !form.name.trim() || !form.action_required.trim() || !form.message_sms.trim()) {
      return
    }
    setSaving(true)
    try {
      const eligibility_rules = {}
      if (form.min_age_years !== '' && form.min_age_years != null) eligibility_rules.min_age_years = Number(form.min_age_years)
      if (form.max_age_years !== '' && form.max_age_years != null) eligibility_rules.max_age_years = Number(form.max_age_years)
      if (form.sex && form.sex !== 'any') eligibility_rules.sex = form.sex
      const req = parseList(form.required_diagnoses)
      const exc = parseList(form.exclusion_diagnoses)
      if (req.length) eligibility_rules.required_diagnoses = req
      if (exc.length) eligibility_rules.exclusion_diagnoses = exc
      if (form.rule_notes.trim()) eligibility_rules.notes = form.rule_notes.trim()

      const payload = {
        slug: form.slug.trim().toLowerCase(),
        name: form.name.trim(),
        category: form.category,
        eligibility_rules,
        interval_months: form.one_shot ? null : (form.interval_months === '' ? null : Number(form.interval_months)),
        message_sms: form.message_sms.trim(),
        message_email_subject: form.message_email_subject.trim(),
        message_email_body: form.message_email_body,
        action_required: form.action_required.trim(),
        pho_qi_metric_name: form.pho_qi_metric_name.trim() || null,
        is_active: form.is_active,
      }
      // On edit, lockSlug=true — skip sending slug to avoid rename races.
      if (lockSlug) delete payload.slug
      await onSave(payload)
    } finally {
      setSaving(false)
    }
  }

  const smsOver = form.message_sms.length > 140
  const smsHard = form.message_sms.length > 160
  const canSubmit = form.slug.trim() && form.name.trim() && form.action_required.trim() && form.message_sms.trim() && !smsHard

  return (
    <ModalShell title={title} onClose={onClose}>
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.75rem' }}>
        <Field label="Slug (lowercase, hyphens)">
          <input type="text" value={form.slug} disabled={lockSlug}
            onChange={e => set('slug', e.target.value.toLowerCase())}
            style={{ ...input, ...(lockSlug ? { background:'#F1F5F9', color:GREY } : {}) }}
            placeholder="e.g. cvd-risk-35-74" />
        </Field>
        <Field label="Category">
          <select value={form.category} onChange={e => set('category', e.target.value)} style={input}>
            {CATEGORIES.map(c => (
              <option key={c.value} value={c.value}>{c.label}</option>
            ))}
          </select>
        </Field>
      </div>

      <Field label="Display name">
        <input type="text" value={form.name} onChange={e => set('name', e.target.value)} style={input}
          placeholder="e.g. Cardiovascular (CVD) risk assessment" />
      </Field>

      <SectionLabel>Eligibility</SectionLabel>
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr', gap:'.75rem' }}>
        <Field label="Min age (yrs)">
          <input type="number" min={0} max={120} value={form.min_age_years}
            onChange={e => set('min_age_years', e.target.value)} style={input} placeholder="e.g. 35" />
        </Field>
        <Field label="Max age (yrs)">
          <input type="number" min={0} max={120} value={form.max_age_years}
            onChange={e => set('max_age_years', e.target.value)} style={input} placeholder="e.g. 74" />
        </Field>
        <Field label="Sex">
          <select value={form.sex} onChange={e => set('sex', e.target.value)} style={input}>
            <option value="any">Any</option>
            <option value="F">Female</option>
            <option value="M">Male</option>
          </select>
        </Field>
      </div>
      <Field label="Required diagnoses (ltc_care_plans.condition_code, comma-separated)">
        <input type="text" value={form.required_diagnoses}
          onChange={e => set('required_diagnoses', e.target.value)}
          style={input} placeholder="e.g. diabetes_t2, diabetes_t1" />
      </Field>
      <Field label="Exclusion diagnoses (comma-separated)">
        <input type="text" value={form.exclusion_diagnoses}
          onChange={e => set('exclusion_diagnoses', e.target.value)}
          style={input} placeholder="e.g. ckd_stage_5" />
      </Field>
      <Field label="Eligibility notes (clinician-facing context)">
        <textarea value={form.rule_notes} onChange={e => set('rule_notes', e.target.value)}
          style={{ ...input, minHeight:'3rem', resize:'vertical' }}
          placeholder="e.g. NCSP HPV primary screen. 5-yearly if normal + low risk; 3-yearly if recent abnormal." />
      </Field>

      <SectionLabel>Cadence</SectionLabel>
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.75rem', alignItems:'start' }}>
        <Field label="Interval (months)">
          <input type="number" min={0} max={240} value={form.interval_months}
            disabled={form.one_shot}
            onChange={e => set('interval_months', e.target.value)}
            style={{ ...input, ...(form.one_shot ? { background:'#F1F5F9', color:GREY } : {}) }}
            placeholder="e.g. 12 (annual), 24, 36, 60" />
        </Field>
        <Field label="One-shot (childhood imms etc.)">
          <label style={{ display:'flex', alignItems:'center', gap:'.5rem', fontSize:'.875rem' }}>
            <input type="checkbox" checked={form.one_shot}
              onChange={e => set('one_shot', e.target.checked)} />
            One-shot recall (no recurring interval)
          </label>
        </Field>
      </div>

      <SectionLabel>Messaging</SectionLabel>
      <Field label={`SMS body (plain text; ${form.message_sms.length}/140 chars${smsOver ? ' ⚠️' : ''})`}>
        <textarea value={form.message_sms} onChange={e => set('message_sms', e.target.value)}
          style={{ ...input, minHeight:'4rem', resize:'vertical', borderColor: smsHard ? RED : smsOver ? AMBER : '#CBD5E1' }}
          placeholder="Kia ora {first_name}, your CVD risk check is due. Book here: {booking_link}" />
        {smsHard && (
          <div style={{ color: RED, fontSize:'.6875rem', marginTop:'.25rem' }}>
            SMS over 160 chars — carriers may reject. Trim before saving.
          </div>
        )}
      </Field>
      <Field label="Email subject">
        <input type="text" value={form.message_email_subject}
          onChange={e => set('message_email_subject', e.target.value)}
          style={input} placeholder="e.g. Time for your free heart-health check" />
      </Field>
      <Field label="Email body">
        <textarea value={form.message_email_body} onChange={e => set('message_email_body', e.target.value)}
          style={{ ...input, minHeight:'6rem', resize:'vertical' }}
          placeholder="Kia ora {first_name}, ..." />
      </Field>

      <SectionLabel>Practice action</SectionLabel>
      <Field label="Action required (shown to practice staff)">
        <input type="text" value={form.action_required}
          onChange={e => set('action_required', e.target.value)}
          style={input} placeholder="e.g. Book a 15-min nurse appointment for CVDRA" />
      </Field>
      <Field label="PHO QI metric name (optional, for quarterly reporting)">
        <input type="text" value={form.pho_qi_metric_name}
          onChange={e => set('pho_qi_metric_name', e.target.value)}
          style={input} placeholder="e.g. pho_qi_cvdra" />
      </Field>

      <Field label="Status">
        <label style={{ display:'flex', alignItems:'center', gap:'.5rem', fontSize:'.875rem' }}>
          <input type="checkbox" checked={form.is_active}
            onChange={e => set('is_active', e.target.checked)} />
          Active (available for campaigns to clone)
        </label>
      </Field>

      <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end', marginTop:'1rem' }}>
        <button type="button" onClick={onClose}
          style={{ background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
          Cancel
        </button>
        <button type="button" onClick={submit} disabled={saving || !canSubmit}
          style={{ background: (saving || !canSubmit) ? '#CBD5E1' : TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: (saving || !canSubmit) ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
          {saving ? 'Saving…' : submitLabel}
        </button>
      </div>
    </ModalShell>
  )
}

// ── Preview modal ─────────────────────────────────────────────────────────
function PreviewModal({ state, onClose }) {
  const { template, result, loading, error } = state
  return (
    <ModalShell title={`Preview · ${template.name}`} onClose={onClose}>
      <div style={{ fontSize:'.8125rem', color:GREY, marginBottom:'.75rem' }}>
        Running the eligibility predicate against the live (non-sandbox) patient roll. This is read-only — no SMS, no email, no audit of individual patients beyond the aggregate preview event.
      </div>
      {loading && <div style={{ padding:'1rem', textAlign:'center', color:GREY }}>Matching patients…</div>}
      {error && (
        <div style={{ background:'#FEE2E2', border:'1px solid #FCA5A5', color:RED, padding:'.5rem .75rem', borderRadius:8, fontSize:'.8125rem' }}>
          {error}
        </div>
      )}
      {!loading && !error && result && (
        <>
          <div style={{ fontSize:'1.5rem', fontWeight:700, color:TEAL }}>
            {result.total} {result.total === 1 ? 'patient' : 'patients'} would match
          </div>
          <div style={{ fontSize:'.75rem', color:GREY, marginBottom:'1rem' }}>
            Sample (first {Math.min(result.total, 20)}):
          </div>
          {result.sample?.length > 0 ? (
            <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
              <thead>
                <tr style={{ background:'#F8FAFC', color:GREY, textAlign:'left' }}>
                  <th style={{ padding:'.4rem .5rem', fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase' }}>Name</th>
                  <th style={{ padding:'.4rem .5rem', fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase' }}>NHI</th>
                  <th style={{ padding:'.4rem .5rem', fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase' }}>Age</th>
                </tr>
              </thead>
              <tbody>
                {result.sample.map((p, i) => (
                  <tr key={p.patient_id || i} style={{ borderTop:'1px solid #F1F5F9' }}>
                    <td style={{ padding:'.4rem .5rem' }}>{[p.first_name, p.last_name].filter(Boolean).join(' ')}</td>
                    <td style={{ padding:'.4rem .5rem', fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.75rem' }}>{p.nhi || '—'}</td>
                    <td style={{ padding:'.4rem .5rem' }}>{p.age != null ? p.age : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div style={{ padding:'1rem', textAlign:'center', color:GREY, fontSize:'.8125rem' }}>
              No matches.
            </div>
          )}
        </>
      )}
      <div style={{ display:'flex', gap:'.5rem', justifyContent:'flex-end', marginTop:'1rem' }}>
        <button type="button" onClick={onClose}
          style={{ background:TEAL, color:'white', border:'none', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor:'pointer', fontFamily:FF, fontSize:'.8125rem' }}>
          Close
        </button>
      </div>
    </ModalShell>
  )
}

// ── Modal shell + form field primitives (mirror of AdminPractices) ────────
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
        style={{ background:'white', borderRadius:12, boxShadow:'0 24px 48px rgba(0,0,0,.2)', width:'100%', maxWidth:640, padding:'1.25rem 1.5rem', fontFamily:FF, color:NAVY }}>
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

function SectionLabel({ children }) {
  return (
    <div style={{ marginTop:'1rem', marginBottom:'.5rem', paddingTop:'.75rem', borderTop:'1px solid #E2E8F0', fontSize:'.6875rem', fontWeight:700, color:TEAL, textTransform:'uppercase', letterSpacing:'.02em' }}>
      {children}
    </div>
  )
}

const th = { padding:'.5rem .75rem', fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.02em' }
const td = { padding:'.625rem .75rem', verticalAlign:'top' }
const input = { width:'100%', padding:'.5rem .625rem', fontSize:'.875rem', border:'1px solid #CBD5E1', borderRadius:6, fontFamily:FF, boxSizing:'border-box', color:NAVY, background:'white' }
const actionBtn = { background:'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.3rem .6rem', borderRadius:6, fontSize:'.75rem', fontWeight:600, cursor:'pointer', fontFamily:FF }
