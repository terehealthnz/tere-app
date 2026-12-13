// Patient Snapshot client helper.
//
// Wraps POST /api/patient-snapshot-pdf, which returns a single-page A4 PDF
// one-pager for GP handovers / pre-consult review (Epic Patient Summary
// equivalent). Server is responsible for pulling all history tables from
// Supabase under guardProvider auth and watermarking the output with the
// exporter's name + timestamp (task #375).
//
// Component owner: SnapshotSummary.jsx on ClinicianPatient chart.

import { apiFetch } from './api'

// Build a filename like tere-snapshot-jdoe-2026-12-13.pdf.
// Patient name is split so we take the first initial + last word as the
// "lastname" to match the server's Content-Disposition and keep the two
// paths consistent even if the server header gets stripped by a proxy.
function slugFilename(patientName) {
  const today = new Date().toISOString().slice(0, 10) // YYYY-MM-DD, UTC-safe for filename
  const safe = String(patientName || '').trim().toLowerCase().replace(/[^a-z0-9\s-]/g, '')
  const parts = safe.split(/\s+/).filter(Boolean)
  if (parts.length === 0) return `tere-snapshot-${today}.pdf`
  const first = parts[0]
  const last  = parts[parts.length - 1]
  const firstInitial = first.slice(0, 1)
  return `tere-snapshot-${firstInitial}${last}-${today}.pdf`
}

/**
 * POST /api/patient-snapshot-pdf, download the resulting PDF.
 *
 * @param {string} patientId  — patient UUID
 * @param {string} patientName — used only to build the download filename
 * @returns {Promise<void>} resolves once the browser has been handed the blob
 * @throws Error on non-2xx (server body error surfaced to the caller)
 */
export async function downloadSnapshotPdf(patientId, patientName) {
  if (!patientId) throw new Error('downloadSnapshotPdf: patientId required')
  const res = await apiFetch('/api/patient-snapshot-pdf', {
    method: 'POST',
    body: JSON.stringify({ patient_id: patientId }),
  })
  if (!res.ok) {
    let body = {}
    try { body = await res.json() } catch {}
    throw new Error(body.error || `HTTP ${res.status}`)
  }
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  try {
    const a = document.createElement('a')
    a.href = url
    a.download = slugFilename(patientName)
    document.body.appendChild(a)
    a.click()
    a.remove()
  } finally {
    // Browsers will revoke on next GC but be explicit so we don't leak the blob.
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  }
}
