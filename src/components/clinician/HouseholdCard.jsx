// HouseholdCard — compact mini-card for embedding on ClinicianPatient.
// Shows the patient's household name + member list with relationship
// badges + a link to the full admin household view.
//
// Props:
//   patient — the full patient object. Must at least have .id; we re-read
//             household_id off it, then fetch the household detail.
//
// Backend: /api/households?action=get&id=<household_id>
// Client helpers: src/lib/households.js

import React, { useEffect, useState, useCallback } from 'react'
import { getHousehold, autoDetectHousehold, RELATIONSHIP_LABELS } from '../../lib/households'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const GREY = '#64748B'
const FF   = 'Plus Jakarta Sans, sans-serif'

const card = {
  background: 'white',
  borderRadius: 12,
  padding: '1rem 1.25rem',
  marginBottom: '1rem',
  border: '1px solid #E2E8F0',
  fontFamily: FF,
  color: NAVY,
}
const headerRow = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
  gap: '.5rem', marginBottom: '.75rem',
}
const h = { margin: 0, fontSize: '.875rem', fontWeight: 700, color: TEAL, textTransform: 'uppercase', letterSpacing: '.03em' }
const linkStyle = { color: TEAL, textDecoration: 'none', fontSize: '.75rem', fontWeight: 600 }
const memberRow = {
  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
  gap: '.5rem', padding: '.4rem 0', borderTop: '1px solid #F1F5F9',
}
const pill = {
  fontSize: '.6875rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99,
  background: '#E0E7FF', color: '#3730A3', whiteSpace: 'nowrap',
}
const guardianPill = { ...pill, background: '#FEF3C7', color: '#92400E' }
const primaryPill  = { ...pill, background: '#D1FAE5', color: '#065F46' }

function MemberLine({ member }) {
  const p = member.patients || {}
  const name = `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Unknown'
  const relLabel = RELATIONSHIP_LABELS[member.relationship] || member.relationship
  return (
    <div style={memberRow}>
      <div style={{ fontSize: '.8125rem', fontWeight: 600, color: NAVY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {name}
      </div>
      <div style={{ display: 'flex', gap: '.25rem', flexShrink: 0 }}>
        <span style={pill}>{relLabel}</span>
        {member.is_guardian && <span style={guardianPill}>Guardian</span>}
        {member.is_primary_contact && <span style={primaryPill}>Primary</span>}
      </div>
    </div>
  )
}

export default function HouseholdCard({ patient }) {
  const householdId = patient?.household_id || null
  const patientId   = patient?.id || null

  const [loading, setLoading] = useState(false)
  const [data, setData] = useState(null)        // { household, members, related_consult_count_90d }
  const [candidates, setCandidates] = useState(null) // auto-detect result (unlinked patients)
  const [err, setErr] = useState(null)

  const load = useCallback(async () => {
    if (!householdId) return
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

  const detect = useCallback(async () => {
    if (!patientId) return
    setLoading(true); setErr(null)
    try {
      const r = await autoDetectHousehold(patientId)
      setCandidates(r.candidates || [])
    } catch (e) {
      setErr(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [patientId])

  useEffect(() => { load() }, [load])

  // ── Not in a household: offer auto-detect + Create link ────────────────
  if (!householdId) {
    return (
      <div style={card}>
        <div style={headerRow}>
          <h3 style={h}>Household</h3>
          <a href="/clinician/admin/households" style={linkStyle}>Manage households →</a>
        </div>
        <div style={{ fontSize: '.8125rem', color: GREY, marginBottom: '.5rem' }}>
          This patient isn&apos;t linked to a household yet.
        </div>
        {!candidates && (
          <button onClick={detect} disabled={loading || !patientId}
            style={{ background:'#F0F9FA', color:TEAL, border:'none', padding:'6px 12px', borderRadius:6, cursor: loading ? 'wait' : 'pointer', fontSize:'.8125rem', fontWeight:600, fontFamily:FF }}>
            {loading ? 'Scanning…' : 'Scan for family members'}
          </button>
        )}
        {candidates && candidates.length === 0 && (
          <div style={{ fontSize: '.75rem', color: GREY }}>
            No unlinked patients match on surname + address/phone. Create the household from the admin page.
          </div>
        )}
        {candidates && candidates.length > 0 && (
          <div style={{ fontSize: '.75rem', color: GREY }}>
            Found {candidates.length} candidate{candidates.length === 1 ? '' : 's'} with matching surname + address/phone. Open{' '}
            <a href="/clinician/admin/households" style={linkStyle}>Households</a> to review + link.
          </div>
        )}
        {err && <div style={{ color: '#DC2626', fontSize: '.75rem', marginTop: '.5rem' }}>{err}</div>}
      </div>
    )
  }

  // ── In a household: show the mini roster ──────────────────────────────
  return (
    <div style={card}>
      <div style={headerRow}>
        <h3 style={h}>Household{data?.household?.name ? ` · ${data.household.name}` : ''}</h3>
        <a href="/clinician/admin/households" style={linkStyle}>View full household →</a>
      </div>

      {loading && <div style={{ fontSize: '.8125rem', color: GREY }}>Loading…</div>}
      {err && <div style={{ color: '#DC2626', fontSize: '.75rem' }}>{err}</div>}

      {!loading && data && (
        <>
          {data.household?.primary_address && (
            <div style={{ fontSize: '.75rem', color: GREY, marginBottom: '.5rem' }}>
              {data.household.primary_address}
            </div>
          )}

          <div style={{ marginTop: '.25rem' }}>
            {(data.members || []).length === 0 && (
              <div style={{ fontSize: '.8125rem', color: GREY }}>No members yet.</div>
            )}
            {(data.members || []).map(m => <MemberLine key={m.id} member={m} />)}
          </div>

          <div style={{ marginTop: '.5rem', fontSize: '.6875rem', color: GREY }}>
            {data.related_consult_count_90d || 0} household consult{data.related_consult_count_90d === 1 ? '' : 's'} in last 90 days
          </div>
        </>
      )}
    </div>
  )
}
