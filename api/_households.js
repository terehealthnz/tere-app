// Family / household grouping — all server logic.
//
// Covers household CRUD, member management, and auto-detect candidates
// (patients at the same address / with the same surname who aren't yet
// linked). Backs AdminHouseholds + HouseholdCard in src/.
//
// Schema reference: supabase/2026-12-12_households.sql
// Auth model: guardProvider on every action. All writes emit an audit_logs
// row (append-only, enforced by trigger — see
// supabase/2026-08-04_audit_logs_schema_reconcile.sql).

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

const UPDATABLE_FIELDS = new Set([
  'name',
  'primary_address',
  'primary_phone',
  'primary_contact_patient_id',
  'notes',
])

const VALID_RELATIONSHIPS = new Set([
  'self','spouse','partner','child','parent',
  'guardian','sibling','grandparent','grandchild','other',
])

// Normalise a free-text address for fuzzy equality — strip punctuation,
// collapse whitespace, lowercase. This is best-effort; real GP PMS does a
// deliberate address-match workflow and we're not shipping that here.
function normAddr(s) {
  if (!s) return ''
  return String(s)
    .toLowerCase()
    .replace(/[,.;]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normPhone(s) {
  if (!s) return ''
  return String(s).replace(/\D+/g, '')
}

async function auditWrite(supabase, { eventType, providerId, resourceId, metadata }) {
  try {
    await supabase.from('audit_logs').insert({
      event_type: eventType,
      provider_id: providerId,
      resource_type: 'household',
      resource_id: resourceId,
      metadata: metadata || {},
    })
  } catch (e) {
    // Best-effort — audit trigger will still surface true failures to logs.
    console.warn('[households] audit write failed:', e?.message)
  }
}

// ── Action handlers ─────────────────────────────────────────────────────

async function handleList(req, res, supabase) {
  const search = String(req.query.search || '').trim()
  const limit  = Math.min(parseInt(req.query.limit || '50', 10) || 50, 200)
  const offset = Math.max(parseInt(req.query.offset || '0', 10) || 0, 0)

  let query = supabase.from('households')
    .select('id,name,primary_address,primary_phone,primary_contact_patient_id,notes,created_at,updated_at', { count: 'exact' })
    .order('name', { ascending: true })
    .range(offset, offset + limit - 1)

  if (search) {
    const needle = search.replace(/[%_]/g, '\\$&')
    query = query.or(`name.ilike.%${needle}%,primary_address.ilike.%${needle}%,primary_phone.ilike.%${needle}%`)
  }

  const { data, error, count } = await query
  if (error) {
    console.error('[households] list failed:', error.message)
    return res.status(500).json({ error: 'Could not list households' })
  }

  // Attach a lightweight member count without round-tripping per row.
  // One extra query, groups in JS.
  const ids = (data || []).map(h => h.id)
  let countsByHousehold = {}
  if (ids.length) {
    const { data: members } = await supabase
      .from('household_members')
      .select('household_id')
      .in('household_id', ids)
    for (const m of (members || [])) {
      countsByHousehold[m.household_id] = (countsByHousehold[m.household_id] || 0) + 1
    }
  }

  const households = (data || []).map(h => ({
    ...h,
    member_count: countsByHousehold[h.id] || 0,
  }))

  return res.status(200).json({ households, total: count ?? households.length, limit, offset })
}

async function handleGet(req, res, supabase) {
  const id = req.query.id
  if (!id) return res.status(400).json({ error: 'id required' })

  const { data: household, error: hErr } = await supabase
    .from('households')
    .select('id,name,primary_address,primary_phone,primary_contact_patient_id,notes,created_at,updated_at')
    .eq('id', id)
    .maybeSingle()
  if (hErr) {
    console.error('[households] get failed:', hErr.message)
    return res.status(500).json({ error: 'Lookup failed' })
  }
  if (!household) return res.status(404).json({ error: 'Household not found' })

  const { data: members, error: mErr } = await supabase
    .from('household_members')
    .select('id,patient_id,relationship,is_primary_contact,is_guardian,created_at,patients(id,first_name,last_name,dob,phone,nhi,address)')
    .eq('household_id', id)
    .order('created_at', { ascending: true })
  if (mErr) {
    console.error('[households] get members failed:', mErr.message)
    return res.status(500).json({ error: 'Member lookup failed' })
  }

  // Related-consult count: count consultations across all member patients
  // in the last 90 days. Cheap aggregate for the admin card header.
  let relatedConsultCount = 0
  const memberPatientIds = (members || []).map(m => m.patient_id)
  if (memberPatientIds.length) {
    const since = new Date(Date.now() - 90 * 86400 * 1000).toISOString()
    const { count } = await supabase
      .from('consultations')
      .select('id', { count: 'exact', head: true })
      .in('patient_id', memberPatientIds)
      .gte('created_at', since)
    relatedConsultCount = count || 0
  }

  return res.status(200).json({
    household,
    members: members || [],
    related_consult_count_90d: relatedConsultCount,
  })
}

async function handleCreate(req, res, supabase, auth, body) {
  const h = body?.household || {}
  const name = (h.name || '').toString().trim()
  if (!name) return res.status(400).json({ error: 'household.name required' })

  const row = { name }
  for (const key of UPDATABLE_FIELDS) {
    if (key === 'name') continue
    if (key in h) {
      let v = h[key]
      if (typeof v === 'string') {
        const trimmed = v.trim()
        v = trimmed === '' ? null : trimmed
      }
      row[key] = v
    }
  }

  const { data: inserted, error: insErr } = await supabase
    .from('households')
    .insert(row)
    .select('id,name,primary_address,primary_phone,primary_contact_patient_id,notes,created_at')
    .single()
  if (insErr) {
    console.error('[households] create failed:', insErr.message)
    return res.status(500).json({ error: 'Could not create household' })
  }

  await auditWrite(supabase, {
    eventType: 'household_created',
    providerId: auth.provider.id,
    resourceId: inserted.id,
    metadata: { name: inserted.name },
  })

  return res.status(200).json({ ok: true, household: inserted })
}

async function handleUpdate(req, res, supabase, auth, body) {
  const id = body?.id
  const patch = body?.patch || {}
  if (!id) return res.status(400).json({ error: 'id required' })

  const { data: before, error: beErr } = await supabase
    .from('households')
    .select('id,name,primary_address,primary_phone,primary_contact_patient_id,notes')
    .eq('id', id)
    .maybeSingle()
  if (beErr) {
    console.error('[households] update pre-read failed:', beErr.message)
    return res.status(500).json({ error: 'Lookup failed' })
  }
  if (!before) return res.status(404).json({ error: 'Household not found' })

  const row = {}
  for (const key of Object.keys(patch)) {
    if (!UPDATABLE_FIELDS.has(key)) continue
    let v = patch[key]
    if (typeof v === 'string') {
      const trimmed = v.trim()
      v = trimmed === '' ? null : trimmed
    }
    row[key] = v
  }
  if (!Object.keys(row).length) {
    return res.status(400).json({ error: 'No updatable fields in patch' })
  }
  if ('name' in row && !row.name) {
    return res.status(400).json({ error: 'name cannot be blank' })
  }

  const { error: upErr } = await supabase
    .from('households')
    .update(row)
    .eq('id', id)
  if (upErr) {
    console.error('[households] update failed:', upErr.message)
    return res.status(500).json({ error: 'Could not update household' })
  }

  const diff = {}
  for (const key of Object.keys(row)) {
    if (before[key] !== row[key]) diff[key] = { from: before[key] ?? null, to: row[key] ?? null }
  }
  await auditWrite(supabase, {
    eventType: 'household_updated',
    providerId: auth.provider.id,
    resourceId: id,
    metadata: { name: before.name, diff },
  })

  return res.status(200).json({ ok: true, id, fields_changed: Object.keys(diff) })
}

async function handleDelete(req, res, supabase, auth, body) {
  const id = body?.id
  if (!id) return res.status(400).json({ error: 'id required' })

  // Cascade protection — refuse if any members still attached. Admin must
  // remove members explicitly first (keeps accidental "nuke the family"
  // one-click off the table).
  const { count, error: countErr } = await supabase
    .from('household_members')
    .select('id', { count: 'exact', head: true })
    .eq('household_id', id)
  if (countErr) {
    console.error('[households] delete count failed:', countErr.message)
    return res.status(500).json({ error: 'Lookup failed' })
  }
  if ((count || 0) > 0) {
    return res.status(409).json({
      error: `Household has ${count} member(s). Remove members before deleting.`,
      member_count: count,
    })
  }

  const { data: before } = await supabase
    .from('households')
    .select('id,name')
    .eq('id', id)
    .maybeSingle()
  if (!before) return res.status(404).json({ error: 'Household not found' })

  const { error: delErr } = await supabase
    .from('households')
    .delete()
    .eq('id', id)
  if (delErr) {
    console.error('[households] delete failed:', delErr.message)
    return res.status(500).json({ error: 'Could not delete household' })
  }

  await auditWrite(supabase, {
    eventType: 'household_deleted',
    providerId: auth.provider.id,
    resourceId: id,
    metadata: { name: before.name },
  })

  return res.status(200).json({ ok: true, id })
}

async function handleAddMember(req, res, supabase, auth, body) {
  const household_id = body?.household_id
  const patient_id   = body?.patient_id
  const relationship = (body?.relationship || 'other').toString().toLowerCase()
  const is_guardian  = !!body?.is_guardian
  const is_primary_contact = !!body?.is_primary_contact

  if (!household_id) return res.status(400).json({ error: 'household_id required' })
  if (!patient_id)   return res.status(400).json({ error: 'patient_id required' })
  if (!VALID_RELATIONSHIPS.has(relationship)) {
    return res.status(400).json({ error: `relationship must be one of ${[...VALID_RELATIONSHIPS].join(', ')}` })
  }

  // Validate both foreign keys up-front so we 400 cleanly on bad IDs.
  const [{ data: household }, { data: patient }] = await Promise.all([
    supabase.from('households').select('id,name').eq('id', household_id).maybeSingle(),
    supabase.from('patients').select('id,first_name,last_name').eq('id', patient_id).maybeSingle(),
  ])
  if (!household) return res.status(404).json({ error: 'Household not found' })
  if (!patient)   return res.status(404).json({ error: 'Patient not found' })

  const { data: inserted, error: insErr } = await supabase
    .from('household_members')
    .insert({ household_id, patient_id, relationship, is_guardian, is_primary_contact })
    .select('id,household_id,patient_id,relationship,is_guardian,is_primary_contact,created_at')
    .single()
  if (insErr) {
    if (String(insErr.code) === '23505' || /duplicate|unique/i.test(insErr.message || '')) {
      return res.status(409).json({ error: 'Patient is already a member of this household' })
    }
    console.error('[households] add_member failed:', insErr.message)
    return res.status(500).json({ error: 'Could not add member' })
  }

  // Keep patients.household_id in sync (denormalised lookup for chart reads).
  // Best-effort: failure here is non-fatal because household_members is the
  // join-of-truth.
  try {
    await supabase.from('patients').update({ household_id }).eq('id', patient_id)
  } catch (e) {
    console.warn('[households] patients.household_id sync failed:', e?.message)
  }

  await auditWrite(supabase, {
    eventType: 'household_member_added',
    providerId: auth.provider.id,
    resourceId: household_id,
    metadata: {
      household_name: household.name,
      patient_id,
      patient_name: `${patient.first_name || ''} ${patient.last_name || ''}`.trim(),
      relationship,
      is_guardian,
    },
  })

  return res.status(200).json({ ok: true, member: inserted })
}

async function handleRemoveMember(req, res, supabase, auth, body) {
  const household_id = body?.household_id
  const patient_id   = body?.patient_id
  if (!household_id) return res.status(400).json({ error: 'household_id required' })
  if (!patient_id)   return res.status(400).json({ error: 'patient_id required' })

  const { data: existing } = await supabase
    .from('household_members')
    .select('id,relationship,is_guardian')
    .eq('household_id', household_id)
    .eq('patient_id', patient_id)
    .maybeSingle()
  if (!existing) return res.status(404).json({ error: 'Member not found' })

  const { error: delErr } = await supabase
    .from('household_members')
    .delete()
    .eq('household_id', household_id)
    .eq('patient_id', patient_id)
  if (delErr) {
    console.error('[households] remove_member failed:', delErr.message)
    return res.status(500).json({ error: 'Could not remove member' })
  }

  // Clear the denormalised lookup only if it still points at this household.
  // A patient who's since been moved to a different household keeps the new
  // pointer — this guards against races on move-between-households flows.
  try {
    await supabase.from('patients')
      .update({ household_id: null })
      .eq('id', patient_id)
      .eq('household_id', household_id)
  } catch (e) {
    console.warn('[households] patients.household_id unsync failed:', e?.message)
  }

  await auditWrite(supabase, {
    eventType: 'household_member_removed',
    providerId: auth.provider.id,
    resourceId: household_id,
    metadata: { patient_id, relationship: existing.relationship, is_guardian: existing.is_guardian },
  })

  return res.status(200).json({ ok: true })
}

async function handleAutoDetect(req, res, supabase, body) {
  // Scan existing patients for likely household members of the given seed:
  // same last_name + (same normalised address OR same normalised phone),
  // excluding the seed itself and anyone already in a household.
  const patient_id = body?.patient_id
  if (!patient_id) return res.status(400).json({ error: 'patient_id required' })

  const { data: seed, error: seedErr } = await supabase
    .from('patients')
    .select('id,first_name,last_name,address,phone,household_id')
    .eq('id', patient_id)
    .maybeSingle()
  if (seedErr) {
    console.error('[households] auto_detect seed read failed:', seedErr.message)
    return res.status(500).json({ error: 'Lookup failed' })
  }
  if (!seed) return res.status(404).json({ error: 'Patient not found' })

  const lastName = (seed.last_name || '').trim()
  const seedAddr = normAddr(seed.address)
  const seedPhone = normPhone(seed.phone)

  if (!lastName && !seedAddr && !seedPhone) {
    return res.status(200).json({ candidates: [], seed })
  }

  // Pull a conservative candidate pool with a cheap filter first, then
  // match in JS so normalisation is deterministic. We cap at 100 to keep
  // this responsive — any clinic needing more should be using the admin
  // search flow.
  let query = supabase.from('patients')
    .select('id,first_name,last_name,dob,address,phone,household_id')
    .neq('id', patient_id)
    .is('household_id', null)
    .limit(100)

  // Match on last_name case-insensitive when present, otherwise fall back
  // to address/phone-only scan.
  if (lastName) {
    query = query.ilike('last_name', lastName)
  }

  const { data: pool, error: poolErr } = await query
  if (poolErr) {
    console.error('[households] auto_detect pool read failed:', poolErr.message)
    return res.status(500).json({ error: 'Lookup failed' })
  }

  const candidates = []
  for (const p of (pool || [])) {
    const addrHit  = seedAddr && normAddr(p.address) === seedAddr
    const phoneHit = seedPhone && normPhone(p.phone) === seedPhone
    if (!addrHit && !phoneHit) continue
    candidates.push({
      ...p,
      match_reason: [addrHit && 'address', phoneHit && 'phone'].filter(Boolean),
    })
  }

  return res.status(200).json({ seed, candidates })
}

// ── Router ──────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return  // guardProvider wrote the response

  const supabase = admin()
  const method   = req.method
  const action   = req.query.action || req.body?.action
  const body     = req.body || {}

  try {
    if (method === 'GET' && action === 'list')        return await handleList(req, res, supabase)
    if (method === 'GET' && action === 'get')         return await handleGet(req, res, supabase)

    if (method === 'POST' && action === 'create')         return await handleCreate(req, res, supabase, auth, body)
    if (method === 'POST' && action === 'update')         return await handleUpdate(req, res, supabase, auth, body)
    if (method === 'POST' && action === 'delete')         return await handleDelete(req, res, supabase, auth, body)
    if (method === 'POST' && action === 'add_member')     return await handleAddMember(req, res, supabase, auth, body)
    if (method === 'POST' && action === 'remove_member')  return await handleRemoveMember(req, res, supabase, auth, body)
    if (method === 'POST' && action === 'auto_detect')    return await handleAutoDetect(req, res, supabase, body)

    return res.status(400).json({ error: `Unknown action "${action}" for method ${method}` })
  } catch (e) {
    console.error('[households] handler error:', e)
    return res.status(500).json({ error: 'Server error' })
  }
}
