// Admin → Ops drafts — the clinical-ops AI agent's draft queue.
//
// Lists pending drafts side-by-side with the source support ticket.
// Admin reviews, edits if needed, and either:
//   - "Copy & mark approved" → copies body to clipboard, marks approved.
//   - "Reject" → flags back to the Messages tab for human handling.
//
// Tier 1 by design: no autonomous send. Human in the loop for every reply.

import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'

const NAVY = '#0D2B45'
const TEAL = '#0B6E76'
const RED  = '#992E2E'
const AMBER = '#B45309'
const GREEN = '#065F46'
const GREY = '#64748B'
const FF   = 'Plus Jakarta Sans, sans-serif'

const STATUS_OPTIONS = [
  { value: 'pending',  label: 'Pending review' },
  { value: 'approved', label: 'Approved (recent)' },
  { value: 'edited',   label: 'Edited (recent)' },
  { value: 'rejected', label: 'Rejected (recent)' },
]

export default function AdminOpsDrafts() {
  const navigate = useNavigate()
  const [drafts, setDrafts] = useState([])
  const [tickets, setTickets] = useState({})
  const [counts, setCounts] = useState({ by_status: {}, by_sop: {} })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [statusFilter, setStatusFilter] = useState('pending')

  // Per-draft local state (edits + review note before submit).
  const [edits, setEdits] = useState({})  // { [draftId]: { subject, body } }
  const [notes, setNotes] = useState({})  // { [draftId]: '...' }
  const [savingId, setSavingId] = useState(null)
  const [toast, setToast] = useState(null)

  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/admin/ops-drafts')
    }
  }, [navigate])

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const res = await apiFetch(`/api/admin-ops-drafts?status=${statusFilter}`)
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      const j = await res.json()
      setDrafts(j.drafts || [])
      setTickets(j.tickets_by_id || {})
      setCounts(j.counts || { by_status: {}, by_sop: {} })
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [statusFilter])

  useEffect(() => { load() }, [load])

  async function submit(draftId, status) {
    const edit = edits[draftId] || {}
    const note = notes[draftId] || ''
    setSavingId(draftId)
    try {
      const res = await apiFetch(`/api/admin-ops-drafts?id=${draftId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status,
          final_subject: edit.subject,
          final_body: edit.body,
          reviewer_note: note,
        }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      setToast({ kind: 'ok', text: `Marked ${status}.` })
      // Remove from the current list (optimistic).
      setDrafts(ds => ds.filter(d => d.id !== draftId))
      setTimeout(() => setToast(null), 2500)
    } catch (e) {
      setToast({ kind: 'err', text: e.message })
      setTimeout(() => setToast(null), 4000)
    } finally {
      setSavingId(null)
    }
  }

  async function approveWithClipboard(draft) {
    const text = (edits[draft.id]?.body) || draft.final_body || draft.draft_body || ''
    try {
      await navigator.clipboard.writeText(text)
    } catch { /* clipboard may fail, we continue */ }
    await submit(draft.id, (edits[draft.id] ? 'edited' : 'approved'))
  }

  const topSops = useMemo(() => {
    return Object.entries(counts.by_sop)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
  }, [counts])

  return (
    <div style={{ fontFamily: FF, padding: '1.5rem', maxWidth: 1400, margin: '0 auto', color: NAVY }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '1.5rem' }}>
        <div>
          <h1 style={{ color: TEAL, margin: 0, fontSize: '1.5rem' }}>Ops drafts (AI clinical-ops agent)</h1>
          <p style={{ color: GREY, margin: '.25rem 0 0 0', fontSize: '.875rem' }}>
            Tier 1 draft mode. The AI classifies each inbound support ticket to an SOP and drafts a reply. You review, edit, and copy-to-clipboard to send. Nothing goes out without a human click.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '.5rem' }}>
          <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}
                  style={{ padding: '.5rem .75rem', border: '1px solid #CBD5E1', borderRadius: 8, fontFamily: FF }}>
            {STATUS_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <button onClick={load} disabled={loading}
            style={{ background: loading ? '#CBD5E1' : TEAL, color: 'white', border: 'none', padding: '.5rem 1rem',
                     borderRadius: 8, fontWeight: 600, cursor: loading ? 'wait' : 'pointer', fontFamily: FF }}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Tiles */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                    gap: '.75rem', marginBottom: '1rem' }}>
        <Tile label="Pending"   value={counts.by_status.pending   || 0} color={AMBER} />
        <Tile label="Approved"  value={counts.by_status.approved  || 0} color={GREEN} />
        <Tile label="Edited"    value={counts.by_status.edited    || 0} color={TEAL} />
        <Tile label="Rejected"  value={counts.by_status.rejected  || 0} color={RED} />
      </div>

      {topSops.length > 0 && (
        <div style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '.75rem 1rem', marginBottom: '1rem' }}>
          <div style={{ fontSize: '.75rem', fontWeight: 600, color: GREY, textTransform: 'uppercase', marginBottom: '.5rem' }}>
            SOPs matched in window
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '.5rem' }}>
            {topSops.map(([sop, n]) => (
              <span key={sop} style={{ background: '#D9E7EA', color: NAVY, padding: '.25rem .625rem',
                                       borderRadius: 999, fontSize: '.75rem', fontWeight: 600 }}>
                {sop} · {n}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Error + toast */}
      {error && (
        <div style={{ background: '#FEE2E2', border: '1px solid #FCA5A5', color: RED, padding: '.75rem 1rem',
                      borderRadius: 8, marginBottom: '1rem', fontSize: '.875rem' }}>
          {error}
        </div>
      )}
      {toast && (
        <div style={{ position: 'fixed', top: 16, right: 16, zIndex: 9999,
                      background: toast.kind === 'ok' ? '#D1FAE5' : '#FEE2E2',
                      color: toast.kind === 'ok' ? GREEN : RED,
                      padding: '.5rem 1rem', borderRadius: 8, fontSize: '.875rem', fontWeight: 600 }}>
          {toast.text}
        </div>
      )}

      {/* Draft list */}
      {drafts.length === 0 && !loading && (
        <div style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '2rem', textAlign: 'center', color: GREY }}>
          No {statusFilter} drafts.
        </div>
      )}

      {drafts.map(d => {
        const ticket = tickets[d.source_ticket_id] || {}
        const edit = edits[d.id] || { subject: d.draft_subject || '', body: d.draft_body || '' }
        const note = notes[d.id] || ''
        const isHumanOnly = d.sop_match === 'HUMAN-ONLY' || !d.sop_match
        const isSaving = savingId === d.id
        return (
          <div key={d.id} style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8,
                                   padding: '1rem', marginBottom: '1rem' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
              {/* Left: source ticket */}
              <div style={{ borderRight: '1px solid #E2E8F0', paddingRight: '1rem' }}>
                <div style={{ fontSize: '.6875rem', fontWeight: 600, color: GREY, textTransform: 'uppercase', marginBottom: '.25rem' }}>
                  Ticket · {new Date(ticket.created_at || d.created_at).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland' })}
                </div>
                <div style={{ fontSize: '.875rem', marginBottom: '.25rem' }}>
                  <strong>{ticket.patient_name || '(unnamed)'}</strong>
                  <span style={{ color: GREY, marginLeft: '.5rem' }}>{ticket.patient_email || ''}</span>
                </div>
                {ticket.patient_phone && (
                  <div style={{ fontSize: '.75rem', color: GREY, marginBottom: '.25rem' }}>Phone: {ticket.patient_phone}</div>
                )}
                {ticket.category && (
                  <div style={{ fontSize: '.75rem', color: GREY, marginBottom: '.5rem' }}>Category: {ticket.category}</div>
                )}
                <div style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 6,
                              padding: '.5rem .75rem', whiteSpace: 'pre-wrap', fontSize: '.8125rem', maxHeight: 200, overflowY: 'auto' }}>
                  {ticket.message || '(no message body)'}
                </div>
                {d.context_snapshot?.context && Object.keys(d.context_snapshot.context).length > 0 && (
                  <details style={{ marginTop: '.5rem', fontSize: '.75rem', color: GREY }}>
                    <summary style={{ cursor: 'pointer' }}>Context the agent saw</summary>
                    <pre style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 6,
                                  padding: '.5rem', margin: '.25rem 0 0 0', fontSize: '.6875rem',
                                  whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                      {JSON.stringify(d.context_snapshot.context, null, 2)}
                    </pre>
                  </details>
                )}
              </div>

              {/* Right: AI draft */}
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem', marginBottom: '.5rem' }}>
                  <span style={{ background: isHumanOnly ? '#FEE2E2' : '#D1FAE5',
                                 color: isHumanOnly ? RED : GREEN,
                                 padding: '2px 8px', borderRadius: 999, fontSize: '.6875rem', fontWeight: 600 }}>
                    {d.sop_match || 'NO MATCH'}
                  </span>
                  {d.confidence != null && (
                    <span style={{ fontSize: '.75rem', color: GREY }}>
                      confidence {d.confidence.toFixed(2)}
                    </span>
                  )}
                  {d.context_snapshot?.reviewer_hint && (
                    <span style={{ fontSize: '.75rem', color: GREY, fontStyle: 'italic' }}>
                      · {d.context_snapshot.reviewer_hint}
                    </span>
                  )}
                </div>

                {isHumanOnly ? (
                  <div style={{ background: '#FEF3C7', border: '1px solid #FBBF24', color: AMBER,
                                padding: '.75rem', borderRadius: 6, fontSize: '.8125rem', marginBottom: '.5rem' }}>
                    The agent flagged this as human-only. No draft was produced. Reject this entry, and reply via the Messages tab directly.
                  </div>
                ) : (
                  <>
                    <input type="text" value={edit.subject}
                      onChange={e => setEdits({ ...edits, [d.id]: { ...edit, subject: e.target.value } })}
                      placeholder="Subject"
                      style={{ width: '100%', padding: '.5rem .625rem', fontSize: '.8125rem',
                               border: '1px solid #CBD5E1', borderRadius: 6, marginBottom: '.375rem',
                               fontFamily: FF, boxSizing: 'border-box' }} />
                    <textarea value={edit.body}
                      onChange={e => setEdits({ ...edits, [d.id]: { ...edit, body: e.target.value } })}
                      placeholder="Draft body"
                      style={{ width: '100%', minHeight: 220, padding: '.5rem .625rem', fontSize: '.8125rem',
                               border: '1px solid #CBD5E1', borderRadius: 6, fontFamily: FF, boxSizing: 'border-box',
                               resize: 'vertical' }} />
                  </>
                )}

                <input type="text" value={note}
                  onChange={e => setNotes({ ...notes, [d.id]: e.target.value })}
                  placeholder="Review note (optional, 500 chars)"
                  style={{ width: '100%', padding: '.375rem .625rem', fontSize: '.75rem',
                           border: '1px solid #CBD5E1', borderRadius: 6, marginTop: '.5rem',
                           fontFamily: FF, boxSizing: 'border-box' }} />

                <div style={{ display: 'flex', gap: '.5rem', marginTop: '.75rem', flexWrap: 'wrap' }}>
                  {!isHumanOnly && (
                    <button onClick={() => approveWithClipboard(d)} disabled={isSaving}
                      style={{ background: TEAL, color: 'white', border: 'none', padding: '.5rem 1rem',
                               borderRadius: 6, fontWeight: 600, cursor: isSaving ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
                      Copy + mark {edits[d.id] ? 'edited' : 'approved'}
                    </button>
                  )}
                  <button onClick={() => submit(d.id, 'rejected')} disabled={isSaving}
                    style={{ background: 'white', color: RED, border: `1px solid ${RED}`, padding: '.5rem 1rem',
                             borderRadius: 6, fontWeight: 600, cursor: isSaving ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
                    Reject
                  </button>
                  <button onClick={() => submit(d.id, 'stale')} disabled={isSaving}
                    style={{ background: 'white', color: GREY, border: `1px solid #CBD5E1`, padding: '.5rem 1rem',
                             borderRadius: 6, fontWeight: 600, cursor: isSaving ? 'wait' : 'pointer', fontFamily: FF, fontSize: '.8125rem' }}>
                    Stale
                  </button>
                </div>
              </div>
            </div>
          </div>
        )
      })}

      <p style={{ marginTop: '1rem', fontSize: '.75rem', color: GREY }}>
        Tier 1 is draft-only. A tier 2 build will add autonomous execution for safe SOPs (push to queue, resend Rx, generate ACC bundle) with approve-to-execute buttons for medium-risk SOPs. See <code>docs/clinical-ops-sop.md</code> for the full procedure catalog.
      </p>
    </div>
  )
}

function Tile({ label, value, color = TEAL }) {
  return (
    <div style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '.75rem 1rem' }}>
      <div style={{ fontSize: '.6875rem', fontWeight: 600, color: GREY, textTransform: 'uppercase' }}>{label}</div>
      <div style={{ fontSize: '1.5rem', fontWeight: 700, color, marginTop: 2 }}>{value}</div>
    </div>
  )
}
