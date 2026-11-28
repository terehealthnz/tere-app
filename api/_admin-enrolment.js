// Admin surface for GP-PMS patient enrolment management.
//
// Backs the EnrolmentPanel admin UI. Enrolment is the foundational
// relationship for GP PMS — one active row per patient points at a PHO
// contract + nominated Tere clinician + concession, which downstream
// capitation claims, recall campaigns, repeat Rx workflow and PHO
// quarterly reporting all join against.
//
// Actions:
//   GET  ?action=list[&status=&pho_contract_id=&nominated_provider_id=&search=&page=1&per_page=50]
//   GET  ?action=get&patient_id=X[&history=1]
//   POST                                → create new enrolment (closes prior active)
//   PATCH ?id=X                         → partial update with CHECK validation
//   POST ?action=bulk_import            → CSV upsert by NHI
//   GET  ?action=export&format=csv      → CSV export for PHO quarterly submission
//
// All actions require is_admin or is_billing_admin.

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

function requireAdmin(auth) {
  const p = auth?.provider
  return !!(p && (p.is_admin || p.is_billing_admin))
}

const STATUS_VALUES = ['active', 'pending', 'transferred_out', 'deceased', 'inactive']
const CONCESSION_VALUES = ['none', 'csc', 'huhc', 'csc_huhc', 'under_14_free', 'under_6_free', 'youth_18_free', 'quintile5_vlca']

// Shape a single enrolment row with joined patient / pho / provider for UI.
async function hydrate(supabase, rows) {
  if (!rows?.length) return []
  const patientIds  = Array.from(new Set(rows.map(r => r.patient_id).filter(Boolean)))
  const phoIds      = Array.from(new Set(rows.map(r => r.pho_contract_id).filter(Boolean)))
  const providerIds = Array.from(new Set(rows.map(r => r.nominated_provider_id).filter(Boolean)))
  const [pts, phos, provs] = await Promise.all([
    patientIds.length
      ? supabase.from('patients').select('id, first_name, last_name, date_of_birth, nhi, phone, email').in('id', patientIds)
      : Promise.resolve({ data: [] }),
    phoIds.length
      ? supabase.from('pho_contracts').select('id, name, slug').in('id', phoIds)
      : Promise.resolve({ data: [] }),
    providerIds.length
      ? supabase.from('providers').select('id, first_name, last_name, credential').in('id', providerIds)
      : Promise.resolve({ data: [] }),
  ])
  const ptMap   = new Map((pts.data   || []).map(r => [r.id, r]))
  const phoMap  = new Map((phos.data  || []).map(r => [r.id, r]))
  const provMap = new Map((provs.data || []).map(r => [r.id, r]))
  return rows.map(r => ({
    ...r,
    patient:            ptMap.get(r.patient_id)             || null,
    pho_contract:       phoMap.get(r.pho_contract_id)       || null,
    nominated_provider: provMap.get(r.nominated_provider_id) || null,
  }))
}

// Parse a simple CSV. NO quoted-comma support — keep it dumb; admin
// pastes a clean sheet and we tell them to fix any weird rows.
function parseCsv(csv) {
  const lines = String(csv || '').split(/\r?\n/).filter(l => l.trim())
  if (lines.length === 0) return { header: [], rows: [] }
  const header = lines[0].split(',').map(s => s.trim().toLowerCase())
  const rows = lines.slice(1).map(l => {
    const cells = l.split(',').map(s => s.trim())
    const o = {}
    header.forEach((h, i) => { o[h] = cells[i] ?? '' })
    return o
  })
  return { header, rows }
}

function csvEscape(v) {
  if (v == null) return ''
  const s = String(v)
  if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`
  return s
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (!requireAdmin(auth)) return res.status(403).json({ error: 'Admin only' })

  const supabase = admin()
  const action = req.method === 'GET' ? req.query?.action : (req.body?.action || req.query?.action)
  const actorId = auth.provider?.id || null

  // ── LIST PHO CONTRACTS (lookup for picker dropdowns) ────────────────────
  if (req.method === 'GET' && action === 'list_pho_contracts') {
    const { data, error } = await supabase
      .from('pho_contracts')
      .select('id, name, slug, active')
      .order('name', { ascending: true })
    if (error) { console.error('[admin-enrolment] pho list failed:', error); return res.status(500).json({ error: 'Server error' }) }
    return res.status(200).json({ pho_contracts: (data || []).filter(r => r.active !== false) })
  }

  // ── LIST ────────────────────────────────────────────────────────────────
  if (req.method === 'GET' && (action === 'list' || !action)) {
    const page     = Math.max(1, parseInt(req.query.page || '1', 10))
    const per_page = Math.min(200, Math.max(1, parseInt(req.query.per_page || '50', 10)))
    const from = (page - 1) * per_page
    const to   = from + per_page - 1

    let q = supabase.from('patient_enrolments').select('*', { count: 'exact' })
      .order('enrolment_date', { ascending: false })
      .range(from, to)

    if (req.query.status && STATUS_VALUES.includes(req.query.status)) {
      q = q.eq('enrolment_status', req.query.status)
    }
    if (req.query.pho_contract_id) q = q.eq('pho_contract_id', String(req.query.pho_contract_id))
    if (req.query.nominated_provider_id) q = q.eq('nominated_provider_id', String(req.query.nominated_provider_id))

    const { data, error, count } = await q
    if (error) { console.error('[admin-enrolment] list failed:', error); return res.status(500).json({ error: 'Server error' }) }
    let rows = data || []

    // Search applied post-hydrate — avoids complex server-side joins for
    // small-to-mid patient volumes. If the enrolment count crosses 10k we
    // should move this to a Postgres view or add trigram indexes.
    const hydrated = await hydrate(supabase, rows)
    if (req.query.search) {
      const needle = String(req.query.search).toLowerCase().trim()
      const filtered = hydrated.filter(r => {
        const p = r.patient
        if (!p) return false
        const hay = `${p.first_name || ''} ${p.last_name || ''} ${p.nhi || ''}`.toLowerCase()
        return hay.includes(needle)
      })
      return res.status(200).json({ enrolments: filtered, total: filtered.length, page, per_page })
    }

    return res.status(200).json({ enrolments: hydrated, total: count ?? hydrated.length, page, per_page })
  }

  // ── GET one patient's enrolment (active + optional history) ────────────
  if (req.method === 'GET' && action === 'get') {
    const patient_id = req.query.patient_id
    if (!patient_id) return res.status(400).json({ error: 'patient_id required' })
    const history = req.query.history === '1'
    let q = supabase.from('patient_enrolments').select('*').eq('patient_id', patient_id).order('enrolment_date', { ascending: false })
    if (!history) q = q.eq('enrolment_status', 'active').limit(1)
    const { data, error } = await q
    if (error) { console.error('[admin-enrolment] get failed:', error); return res.status(500).json({ error: 'Server error' }) }
    const hydrated = await hydrate(supabase, data || [])
    return res.status(200).json(history ? { enrolments: hydrated } : { enrolment: hydrated[0] || null })
  }

  // ── EXPORT (CSV for PHO quarterly submission) ──────────────────────────
  if (req.method === 'GET' && action === 'export') {
    let q = supabase.from('patient_enrolments').select('*').order('enrolment_date', { ascending: false })
    if (req.query.status && STATUS_VALUES.includes(req.query.status)) {
      q = q.eq('enrolment_status', req.query.status)
    } else {
      q = q.eq('enrolment_status', 'active')  // default export = active only
    }
    if (req.query.pho_contract_id) q = q.eq('pho_contract_id', String(req.query.pho_contract_id))

    const { data, error } = await q
    if (error) { console.error('[admin-enrolment] export failed:', error); return res.status(500).json({ error: 'Server error' }) }
    const hydrated = await hydrate(supabase, data || [])
    const header = ['nhi','first_name','last_name','date_of_birth','enrolment_date','enrolment_status','concession_type','pho_contract','nominated_provider','last_cert_date','next_review_date']
    const lines = [header.join(',')]
    for (const r of hydrated) {
      lines.push([
        csvEscape(r.patient?.nhi),
        csvEscape(r.patient?.first_name),
        csvEscape(r.patient?.last_name),
        csvEscape(r.patient?.date_of_birth),
        csvEscape(r.enrolment_date),
        csvEscape(r.enrolment_status),
        csvEscape(r.concession_type),
        csvEscape(r.pho_contract?.name),
        csvEscape(r.nominated_provider ? `${r.nominated_provider.first_name} ${r.nominated_provider.last_name}` : ''),
        csvEscape(r.last_cert_date),
        csvEscape(r.next_review_date),
      ].join(','))
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="tere-enrolments-${new Date().toISOString().slice(0, 10)}.csv"`)
    return res.status(200).send(lines.join('\n'))
  }

  // ── CREATE ─────────────────────────────────────────────────────────────
  if (req.method === 'POST' && !action) {
    const b = req.body || {}
    if (!b.patient_id) return res.status(400).json({ error: 'patient_id required' })
    if (b.enrolment_status && !STATUS_VALUES.includes(b.enrolment_status)) return res.status(400).json({ error: 'invalid enrolment_status' })
    if (b.concession_type && !CONCESSION_VALUES.includes(b.concession_type)) return res.status(400).json({ error: 'invalid concession_type' })

    const newStatus = b.enrolment_status || 'active'

    // If making a new active enrolment, auto-close any existing active one
    // for this patient to transferred_out (preserves history + avoids the
    // partial-unique-index collision at insert time).
    if (newStatus === 'active') {
      await supabase.from('patient_enrolments')
        .update({
          enrolment_status: 'transferred_out',
          transferred_to_practice: 'Tere Health (re-enrolled)',
          updated_by: actorId,
        })
        .eq('patient_id', b.patient_id)
        .eq('enrolment_status', 'active')
    }

    const row = {
      patient_id: b.patient_id,
      pho_contract_id: b.pho_contract_id || null,
      nominated_provider_id: b.nominated_provider_id || null,
      enrolment_date: b.enrolment_date || new Date().toISOString().slice(0, 10),
      enrolment_status: newStatus,
      concession_type: b.concession_type || null,
      last_cert_date: b.last_cert_date || null,
      next_review_date: b.next_review_date || null,
      transferred_from_practice: b.transferred_from_practice || null,
      transferred_to_practice: b.transferred_to_practice || null,
      notes: b.notes || null,
      created_by: actorId,
      updated_by: actorId,
    }
    const { data, error } = await supabase.from('patient_enrolments').insert(row).select().single()
    if (error) { console.error('[admin-enrolment] create failed:', error); return res.status(500).json({ error: error.message || 'Server error' }) }
    const [hydrated] = await hydrate(supabase, [data])
    return res.status(201).json({ enrolment: hydrated })
  }

  // ── PATCH ──────────────────────────────────────────────────────────────
  if (req.method === 'PATCH') {
    const id = req.query.id
    if (!id) return res.status(400).json({ error: 'id query param required' })
    const b = req.body || {}
    const patch = { updated_by: actorId }
    const fields = ['pho_contract_id', 'nominated_provider_id', 'enrolment_date', 'enrolment_status',
                    'concession_type', 'last_cert_date', 'next_review_date',
                    'transferred_from_practice', 'transferred_to_practice', 'notes']
    for (const f of fields) if (f in b) patch[f] = b[f] === '' ? null : b[f]

    if (patch.enrolment_status && !STATUS_VALUES.includes(patch.enrolment_status)) return res.status(400).json({ error: 'invalid enrolment_status' })
    if (patch.concession_type && !CONCESSION_VALUES.includes(patch.concession_type)) return res.status(400).json({ error: 'invalid concession_type' })

    const { data, error } = await supabase.from('patient_enrolments').update(patch).eq('id', id).select().single()
    if (error) { console.error('[admin-enrolment] patch failed:', error); return res.status(500).json({ error: error.message || 'Server error' }) }
    const [hydrated] = await hydrate(supabase, [data])
    return res.status(200).json({ enrolment: hydrated })
  }

  // ── BULK IMPORT (CSV) ──────────────────────────────────────────────────
  if (req.method === 'POST' && action === 'bulk_import') {
    const csv = req.body?.csv
    if (!csv) return res.status(400).json({ error: 'csv body field required' })
    const { header, rows } = parseCsv(csv)
    if (!header.includes('nhi')) return res.status(400).json({ error: 'csv must have an "nhi" column' })

    const results = { imported: 0, skipped: 0, errors: [] }

    // Resolve PHO contracts + providers by slug/email once up-front to avoid N queries.
    const [phoRows, providerRows] = await Promise.all([
      supabase.from('pho_contracts').select('id, slug, name'),
      supabase.from('providers').select('id, email'),
    ])
    const phoBySlug = new Map((phoRows.data || []).map(r => [String(r.slug).toLowerCase(), r.id]))
    const provByEmail = new Map((providerRows.data || []).map(r => [String(r.email || '').toLowerCase(), r.id]))

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      const nhi = String(r.nhi || '').toUpperCase().trim()
      if (!nhi) { results.skipped++; results.errors.push({ row: i + 2, reason: 'missing nhi' }); continue }

      const { data: patient } = await supabase.from('patients').select('id').eq('nhi', nhi).maybeSingle()
      if (!patient) { results.skipped++; results.errors.push({ row: i + 2, reason: `no patient with NHI ${nhi}` }); continue }

      const concession = r.concession_type || null
      if (concession && !CONCESSION_VALUES.includes(concession)) {
        results.skipped++; results.errors.push({ row: i + 2, reason: `invalid concession ${concession}` }); continue
      }
      const phoId = r.pho_contract_slug ? phoBySlug.get(String(r.pho_contract_slug).toLowerCase()) : null
      const provId = r.nominated_provider_email ? provByEmail.get(String(r.nominated_provider_email).toLowerCase()) : null

      // Close any existing active enrolment (same logic as single create).
      await supabase.from('patient_enrolments')
        .update({ enrolment_status: 'transferred_out', updated_by: actorId })
        .eq('patient_id', patient.id).eq('enrolment_status', 'active')

      const { error: insErr } = await supabase.from('patient_enrolments').insert({
        patient_id: patient.id,
        pho_contract_id: phoId || null,
        nominated_provider_id: provId || null,
        enrolment_date: r.enrolment_date || new Date().toISOString().slice(0, 10),
        enrolment_status: 'active',
        concession_type: concession,
        notes: `Bulk imported ${new Date().toISOString().slice(0, 10)} by admin ${actorId || 'unknown'}`,
        created_by: actorId,
        updated_by: actorId,
      })
      if (insErr) { results.skipped++; results.errors.push({ row: i + 2, reason: insErr.message }); continue }
      results.imported++
    }
    return res.status(200).json(results)
  }

  return res.status(405).json({ error: 'Method / action not allowed' })
}
