// Client helpers for the household / family grouping endpoints.
//
// Server: api/_households.js
// Schema: supabase/2026-12-12_households.sql
//
// All calls go through apiFetch so the provider session cookie + JWT +
// elevation token are attached automatically.

import { apiFetch } from './api'

async function parseOrThrow(res) {
  if (!res.ok) {
    let body = {}
    try { body = await res.json() } catch { /* non-JSON body */ }
    const err = new Error(body.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return res.json()
}

export async function listHouseholds({ search = '', limit = 50, offset = 0 } = {}) {
  const params = new URLSearchParams({ action: 'list', limit: String(limit), offset: String(offset) })
  if (search) params.set('search', search)
  const res = await apiFetch(`/api/households?${params.toString()}`)
  return parseOrThrow(res)
}

export async function getHousehold(id) {
  if (!id) throw new Error('getHousehold: id required')
  const res = await apiFetch(`/api/households?action=get&id=${encodeURIComponent(id)}`)
  return parseOrThrow(res)
}

export async function createHousehold(household) {
  const res = await apiFetch('/api/households', {
    method: 'POST',
    body: JSON.stringify({ action: 'create', household }),
  })
  return parseOrThrow(res)
}

export async function updateHousehold(id, patch) {
  if (!id) throw new Error('updateHousehold: id required')
  const res = await apiFetch('/api/households', {
    method: 'POST',
    body: JSON.stringify({ action: 'update', id, patch }),
  })
  return parseOrThrow(res)
}

export async function deleteHousehold(id) {
  if (!id) throw new Error('deleteHousehold: id required')
  const res = await apiFetch('/api/households', {
    method: 'POST',
    body: JSON.stringify({ action: 'delete', id }),
  })
  return parseOrThrow(res)
}

export async function addMember({ household_id, patient_id, relationship = 'other', is_guardian = false, is_primary_contact = false }) {
  if (!household_id || !patient_id) throw new Error('addMember: household_id + patient_id required')
  const res = await apiFetch('/api/households', {
    method: 'POST',
    body: JSON.stringify({
      action: 'add_member',
      household_id, patient_id, relationship, is_guardian, is_primary_contact,
    }),
  })
  return parseOrThrow(res)
}

export async function removeMember({ household_id, patient_id }) {
  if (!household_id || !patient_id) throw new Error('removeMember: household_id + patient_id required')
  const res = await apiFetch('/api/households', {
    method: 'POST',
    body: JSON.stringify({ action: 'remove_member', household_id, patient_id }),
  })
  return parseOrThrow(res)
}

export async function autoDetectHousehold(patient_id) {
  if (!patient_id) throw new Error('autoDetectHousehold: patient_id required')
  const res = await apiFetch('/api/households', {
    method: 'POST',
    body: JSON.stringify({ action: 'auto_detect', patient_id }),
  })
  return parseOrThrow(res)
}

// UI label for a relationship enum value.
export const RELATIONSHIP_LABELS = {
  self:        'Self',
  spouse:      'Spouse',
  partner:     'Partner',
  child:       'Child',
  parent:      'Parent',
  guardian:    'Guardian',
  sibling:     'Sibling',
  grandparent: 'Grandparent',
  grandchild:  'Grandchild',
  other:       'Other',
}

export const RELATIONSHIP_OPTIONS = Object.keys(RELATIONSHIP_LABELS)
