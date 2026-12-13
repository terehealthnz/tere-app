// Client wrapper around /api/drug-interaction-check + /api/drug-interactions.
//
// The PrescribeModal integration pass will call checkDrugInteractions()
// at drug-pick time and pass the response into
// <DrugInteractionWarningBanner />. The admin viewer (AdminDrugInteractions)
// uses the CRUD helpers below.
//
// Normalisation note: the server canonicalises drug names (lowercase, trim,
// first-token, drop non-letter/hyphen). Clients can send raw strings as the
// provider typed them; the server will tokenise.

import { apiFetch } from './api'

/**
 * Check a drug-to-prescribe against the patient's current meds + allergies.
 *
 * @param {{
 *   newDrug: string,
 *   currentMedications?: string[],
 *   patientAllergies?: string[],
 * }} args
 * @returns {Promise<{ warnings: Array<{severity:string,drug_a:string,drug_b:string,description:string,management:string}>,
 *                     allergy_alerts: Array<{allergen:string, cross_react_reason:string}> }>}
 */
export async function checkDrugInteractions({ newDrug, currentMedications = [], patientAllergies = [] }) {
  if (!newDrug) return { warnings: [], allergy_alerts: [] }
  const res = await apiFetch('/api/drug-interaction-check', {
    method: 'POST',
    body: JSON.stringify({
      new_drug: newDrug,
      current_medications: currentMedications,
      patient_allergies: patientAllergies,
    }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error || `Drug-interaction check failed (${res.status})`)
  }
  const data = await res.json()
  return {
    warnings: Array.isArray(data.warnings) ? data.warnings : [],
    allergy_alerts: Array.isArray(data.allergy_alerts) ? data.allergy_alerts : [],
  }
}

// ── Admin CRUD wrappers ───────────────────────────────────────────────────

export async function listDrugInteractions() {
  const res = await apiFetch('/api/drug-interactions?action=list')
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error || `Failed to load interactions (${res.status})`)
  }
  const data = await res.json()
  return Array.isArray(data.interactions) ? data.interactions : []
}

export async function createDrugInteraction(row) {
  const res = await apiFetch('/api/drug-interactions', {
    method: 'POST',
    body: JSON.stringify({ action: 'create', ...row }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `Create failed (${res.status})`)
  return data.interaction
}

export async function updateDrugInteraction(id, patch) {
  const res = await apiFetch('/api/drug-interactions', {
    method: 'POST',
    body: JSON.stringify({ action: 'update', id, ...patch }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `Update failed (${res.status})`)
  return data.interaction
}

export async function deleteDrugInteraction(id) {
  const res = await apiFetch('/api/drug-interactions', {
    method: 'POST',
    body: JSON.stringify({ action: 'delete', id }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `Delete failed (${res.status})`)
  return true
}
