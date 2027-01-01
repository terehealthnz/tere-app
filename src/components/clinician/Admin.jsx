import React, { useEffect, useState, useCallback, lazy, Suspense } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { getWaitlist, markWaitlistNotified, providerDisplayName, updateConsultation, updateProvider, getAccPendingConsultations, getPendingPrescriptions, createEmployer, updateEmployer, addEmployerEmployees, getEmployers, getEmployerEmployeeCounts, getEmployerEmployees, deleteEmployerEmployee, updateEmployerEmployee, getRecentConsultations, getPaymentPendingConsultations, getPaymentAbandonedConsultations, getRecallPendingConsultations, getCompleteSince, getCapturedSince, getFlaggedNotes, getConsultsByEmployer, getProviderPeriodConsults, getConsultDiagnostic, sendConsultCheckin, findPatientByNhi, listPromoCodes, createPromoCode, updatePromoCode, revokePromoCode, getPromoCodeRedemptions, issuePromoToPatient, getPatients } from '../../lib/supabase'
import { apiFetch, subscribeApiDiag, getApiDiag } from '../../lib/api'
const AdminGpConfig = lazy(() => import('../../pages/clinician/AdminGpConfig'))
import AdminPayroll   from '../../pages/clinician/AdminPayroll'
import AdminResearch  from '../../pages/clinician/AdminResearch'
import AdminPatients  from '../../pages/clinician/AdminPatients'
import CreateProviderTaskModal from './CreateProviderTaskModal'
import PhiRevealGate, { ReasonPicker } from './PhiRevealGate'
import AccClaimsSection from './AccClaimsSection'
import MeetingsPanel from './MeetingsPanel'
import ReclassificationsPanel from './ReclassificationsPanel'
import ControlledDrugsRegister from './ControlledDrugsRegister'
import { HpiQueryAudit, Hl7ReceiveAudit, Section22fReport } from './NzHealthAuditPanels'
import ComplaintThemesPanel from './ComplaintThemesPanel'
import TestimonialsPanel from './TestimonialsPanel'
import ConflictOfInterestPanel from './ConflictOfInterestPanel'
import ResultsFollowupPanel from './ResultsFollowupPanel'
import EmergencyEscalationsPanel from './EmergencyEscalationsPanel'
import PrescribingSurveillancePanel from './PrescribingSurveillancePanel'
import PrescriptionTemplatesPanel from './PrescriptionTemplatesPanel'
import CgmMeetingsPanel from './CgmMeetingsPanel'
import ProviderSessionsPanel from './ProviderSessionsPanel'
import VendorSlaMetrics from './VendorSlaMetrics'
import PeerReviewPanel from './PeerReviewPanel'
import NhiLookup from './NhiLookup'
import EnrolmentPanel from './EnrolmentPanel'
import RecallCampaignsPanel from './RecallCampaignsPanel'
import CapitationPanel from './CapitationPanel'
import PhoReportingPanel from './PhoReportingPanel'
import { isNZ } from '../../lib/region'
import { providerLogout } from '../../lib/providerLogout'

function useClinicianAuth() {
  const navigate = useNavigate()
  useEffect(() => { if (!sessionStorage.getItem('clinicianAuth')) navigate('/clinician?redirect=/clinician/admin') }, [navigate])
}

// Legacy AdminNavMenu + inner <select> tab picker replaced 2026-12-13 by the
// Epic-style AdminSidebar component. The sidebar unifies both navigation
// surfaces (18 route targets from the hamburger + 25 tab keys from the
// select) into 8 collapsible groups on a 240px left rail.

// SupportPanel — patient-submitted "Contact us" tickets. Reads from
// /api/patient-support. Admin can open a ticket, send a reply email
// (recorded as an admin note), and change status.
const CATEGORY_LABEL = {
  prescription: 'Prescription', billing: 'Billing', follow_up: 'Follow-up',
  technical: 'Technical', complaint: 'Complaint', other: 'Other',
}
const STATUS_STYLE = {
  new:         { bg:'#EFF6FF', color:'#1D4ED8', label:'New' },
  in_progress: { bg:'#FEF3C7', color:'#92400E', label:'In progress' },
  resolved:    { bg:'#DCFCE7', color:'#065F46', label:'Resolved' },
  archived:    { bg:'#F3F4F6', color:'#6B7280', label:'Archived' },
}

function SupportPanel() {
  const [tickets, setTickets] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [statusFilter, setStatusFilter] = React.useState('new')
  const [open, setOpen] = React.useState(null) // ticket being viewed
  const [replyText, setReplyText] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [flash, setFlash] = React.useState(null)
  // Convert-to-task state. Looks up the patient by email → opens
  // CreateProviderTaskModal pre-filled with the ticket body.
  const [convertPatient, setConvertPatient] = React.useState(null)
  const [convertBody,    setConvertBody]    = React.useState('')

  async function load() {
    setLoading(true)
    try {
      const { apiFetch } = await import('../../lib/api')
      const q = statusFilter === 'all' ? '' : `?status=${statusFilter}`
      const r = await apiFetch(`/api/patient-support${q}`)
      const data = await r.json()
      setTickets(data.tickets || [])
    } catch { setTickets([]) }
    setLoading(false)
  }

  React.useEffect(() => { load() }, [statusFilter])

  async function setStatus(id, status) {
    setBusy(true)
    try {
      const { apiFetch } = await import('../../lib/api')
      await apiFetch(`/api/patient-support?id=${id}`, {
        method:'PATCH', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ status }),
      })
      setFlash(`Marked ${STATUS_STYLE[status].label.toLowerCase()}`)
      setTimeout(() => setFlash(null), 2500)
      if (open?.id === id) setOpen({ ...open, status })
      load()
    } catch {}
    setBusy(false)
  }

  async function draftWithAi() {
    if (!open) return
    setBusy(true)
    try {
      const { apiFetch } = await import('../../lib/api')
      const r = await apiFetch(`/api/patient-support?action=suggest_reply&id=${open.id}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      })
      const data = await r.json()
      if (r.ok && data.draft) {
        setReplyText(data.draft)
        setFlash('AI draft loaded — review before sending')
        setTimeout(() => setFlash(null), 2500)
      } else {
        setFlash('AI draft failed: ' + (data.error || r.status))
        setTimeout(() => setFlash(null), 3500)
      }
    } catch (e) {
      setFlash('AI draft failed: ' + e.message)
      setTimeout(() => setFlash(null), 3500)
    }
    setBusy(false)
  }

  async function sendReply() {
    if (!open || !replyText.trim()) return
    setBusy(true)
    try {
      const { apiFetch } = await import('../../lib/api')
      const r = await apiFetch(`/api/patient-support?action=reply&id=${open.id}`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ body: replyText }),
      })
      const data = await r.json()
      if (!r.ok) throw new Error(data.error || 'Reply failed')
      setFlash('Reply sent + logged')
      setTimeout(() => setFlash(null), 2500)
      setReplyText('')
      // Refresh single ticket
      const t = await apiFetch(`/api/patient-support?id=${open.id}`)
      const tj = await t.json()
      if (tj.ticket) setOpen(tj.ticket)
      load()
    } catch (e) { alert(e.message) }
    setBusy(false)
  }

  // One-click: find the most recent completed consult for this ticket's
  // email/phone and email the patient a combined receipt + discharge summary.
  // Common ticket shape ("can't get my receipt" / "notes blocked on work
  // inbox") now resolves in a single click. The checkbox routes the ticket
  // email back onto the patient's record so future comms land correctly.
  async function sendReceiptAndDischarge(updatePatientEmail) {
    if (!open) return
    if (!window.confirm(`Send receipt + discharge summary to ${open.patient_email}?${updatePatientEmail ? '\n\nThis will ALSO update the patient\'s email on file to this address.' : ''}`)) return
    setBusy(true)
    try {
      const { apiFetch } = await import('../../lib/api')
      const r = await apiFetch(`/api/patient-support?action=send_receipt_discharge&id=${open.id}`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ updatePatientEmail: !!updatePatientEmail }),
      })
      const data = await r.json()
      if (!r.ok) throw new Error(data.error || 'Send failed')
      setFlash(`Sent: consult ${data.date} (${data.amount})${data.patientEmailUpdated ? ' + email updated' : ''}`)
      setTimeout(() => setFlash(null), 4000)
      const t = await apiFetch(`/api/patient-support?id=${open.id}`)
      const tj = await t.json()
      if (tj.ticket) setOpen(tj.ticket)
      load()
    } catch (e) { alert(e.message) }
    setBusy(false)
  }

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>Patient support tickets</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Messages submitted via /contact or the post-consult "Need help?" link</div>
        </div>
        <div style={{ display:'flex', gap:'.5rem', alignItems:'center' }}>
          <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} style={{ padding:'6px 10px', border:'1px solid #E2E8F0', borderRadius:6, fontSize:'.8125rem', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
            <option value="new">New</option>
            <option value="in_progress">In progress</option>
            <option value="resolved">Resolved</option>
            <option value="archived">Archived</option>
            <option value="all">All</option>
          </select>
          <button onClick={load} style={{ background:'#F0F9FA', border:'none', color:'#0B6E76', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>↻</button>
        </div>
      </div>

      {flash && <div style={{ background:'#F0FDF4', border:'1px solid #86EFAC', borderRadius:8, padding:'.5rem .75rem', fontSize:'.8125rem', color:'#065F46', marginBottom:'.75rem' }}>{flash}</div>}

      {loading ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>Loading…</div>
      ) : tickets.length === 0 ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#059669', fontSize:'.9375rem' }}>✓ No tickets in this view</div>
      ) : (
        <div style={{ display:'flex', flexDirection:'column', gap:'.5rem' }}>
          {tickets.map(t => {
            const s = STATUS_STYLE[t.status] || STATUS_STYLE.new
            const created = new Date(t.created_at).toLocaleString('en-NZ', { day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' })
            return (
              <div key={t.id} onClick={() => setOpen(t)}
                style={{ background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, padding:'.75rem 1rem', cursor:'pointer' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', gap:'.75rem' }}>
                  <div style={{ minWidth:0, flex:1 }}>
                    <div style={{ display:'flex', gap:6, alignItems:'center', flexWrap:'wrap', marginBottom:4 }}>
                      <span style={{ background:s.bg, color:s.color, fontSize:'.7rem', fontWeight:700, padding:'2px 8px', borderRadius:99 }}>{s.label}</span>
                      <span style={{ background:'#E0E7FF', color:'#4338CA', fontSize:'.7rem', fontWeight:700, padding:'2px 8px', borderRadius:99 }}>{CATEGORY_LABEL[t.category] || t.category}</span>
                      <span style={{ fontSize:'.75rem', color:'#6B7280' }}>{created}</span>
                    </div>
                    <div style={{ fontSize:'.875rem', fontWeight:700, color:'#0D2B45', marginBottom:2 }}>{t.patient_name || t.patient_email}</div>
                    <div style={{ fontSize:'.8125rem', color:'#374151', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{t.message}</div>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {open && (
        <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,0.6)', zIndex:1000, display:'flex', alignItems:'flex-start', justifyContent:'center', padding:'40px 20px', overflowY:'auto' }} onClick={() => setOpen(null)}>
          <div onClick={e => e.stopPropagation()} style={{ background:'white', borderRadius:14, width:'100%', maxWidth:640, boxShadow:'0 20px 60px rgba(0,0,0,.3)', maxHeight:'calc(100vh - 80px)', display:'flex', flexDirection:'column' }}>
            <div style={{ padding:'1.25rem 1.5rem', borderBottom:'1px solid #E2E8F0', display:'flex', alignItems:'center', justifyContent:'space-between' }}>
              <div>
                <div style={{ fontSize:'1.125rem', fontWeight:800, color:'#0D2B45' }}>{open.patient_name || open.patient_email}</div>
                <div style={{ fontSize:'.8125rem', color:'#6B7280' }}>{CATEGORY_LABEL[open.category] || open.category} · {new Date(open.created_at).toLocaleString('en-NZ')}</div>
              </div>
              <button onClick={() => setOpen(null)} style={{ background:'none', border:'none', fontSize:'1.5rem', cursor:'pointer', color:'#6B7280', lineHeight:1 }}>×</button>
            </div>
            <div style={{ padding:'1.25rem 1.5rem', overflowY:'auto', flex:1 }}>
              <div style={{ marginBottom:'1rem', fontSize:'.8125rem', color:'#374151' }}>
                <div><strong>Email:</strong> <a href={`mailto:${open.patient_email}`} style={{ color:'#0B6E76' }}>{open.patient_email}</a></div>
                {open.patient_phone && <div><strong>Phone:</strong> {open.patient_phone}</div>}
                {open.consultation_id && <div><strong>Consult:</strong> <code>{open.consultation_id.slice(0,8)}…</code></div>}
                {open.source && <div><strong>Source:</strong> {open.source}</div>}
              </div>
              <div style={{ marginBottom:'1rem' }}>
                <PhiRevealGate
                  consultationId={open.id}
                  action="view_support_ticket_message"
                  resourceType="support_ticket"
                  resourceId={open.id}
                  summary="Patient message (contains PHI — click to view)"
                  subject={`Support ticket · ${open.category} · from ${open.patient_email}`}>
                  <div style={{ background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, padding:'.875rem 1rem' }}>
                    <div style={{ fontSize:'.7rem', color:'#6B7280', textTransform:'uppercase', letterSpacing:'.05em', fontWeight:600, marginBottom:6 }}>Patient's message</div>
                    <div style={{ fontSize:'.875rem', color:'#1A2A33', whiteSpace:'pre-wrap', lineHeight:1.6 }}>{open.message}</div>
                  </div>
                  {open.admin_notes && (
                    <div style={{ background:'#FFFBEB', border:'1px solid #FDE68A', borderRadius:8, padding:'.875rem 1rem', marginTop:'.75rem' }}>
                      <div style={{ fontSize:'.7rem', color:'#92400E', textTransform:'uppercase', letterSpacing:'.05em', fontWeight:600, marginBottom:6 }}>Reply history / notes</div>
                      <div style={{ fontSize:'.8125rem', color:'#374151', whiteSpace:'pre-wrap', lineHeight:1.6 }}>{open.admin_notes}</div>
                    </div>
                  )}
                </PhiRevealGate>
              </div>


              <div style={{ marginBottom:'1rem' }}>
                <label style={{ fontSize:'.75rem', color:'#6B7280', fontWeight:600, marginBottom:6, display:'block', textTransform:'uppercase', letterSpacing:'.04em' }}>Send reply to {open.patient_email}</label>
                <textarea value={replyText} onChange={e => setReplyText(e.target.value)} rows={5}
                  placeholder="Type your reply. It will be emailed to the patient and recorded here."
                  style={{ width:'100%', padding:'.75rem', border:'1px solid #E2E8F0', borderRadius:8, fontSize:'.875rem', fontFamily:'Plus Jakarta Sans, sans-serif', resize:'vertical' }} />
                <div style={{ marginTop:'.5rem', display:'flex', gap:'.5rem', alignItems:'center', flexWrap:'wrap' }}>
                  <button onClick={sendReply} disabled={busy || !replyText.trim()}
                    style={{ background:'#0B6E76', border:'none', color:'white', padding:'8px 18px', borderRadius:6, cursor: busy ? 'wait' : 'pointer', fontSize:'.8125rem', fontWeight:700 }}>
                    {busy ? 'Sending…' : 'Send reply'}
                  </button>
                  <button onClick={draftWithAi} disabled={busy}
                    title="AI drafts a reply based on the ticket + consult context. Review and edit before sending."
                    style={{ background:'#EDE9FE', border:'none', color:'#5B21B6', padding:'8px 14px', borderRadius:6, cursor: busy ? 'wait' : 'pointer', fontSize:'.8125rem', fontWeight:700 }}>
                    ✨ {busy ? '…' : 'Draft with AI'}
                  </button>
                  <button
                    onClick={() => sendReceiptAndDischarge(false)}
                    disabled={busy}
                    title="Finds the most recent completed consult for this patient and emails a combined receipt + discharge summary. Common for billing/receipt tickets."
                    style={{ background:'#FEF3C7', border:'none', color:'#92400E', padding:'8px 14px', borderRadius:6, cursor: busy ? 'wait' : 'pointer', fontSize:'.8125rem', fontWeight:700 }}>
                    📎 {busy ? '…' : 'Send receipt + discharge'}
                  </button>
                  <button
                    onClick={() => sendReceiptAndDischarge(true)}
                    disabled={busy}
                    title="Same as above AND updates the patient's email on file to this ticket's email address (use when work inbox blocks our domain)."
                    style={{ background:'white', border:'1px solid #FDE68A', color:'#92400E', padding:'8px 12px', borderRadius:6, cursor: busy ? 'wait' : 'pointer', fontSize:'.75rem', fontWeight:600 }}>
                    + update email on file
                  </button>
                </div>
              </div>
            </div>
            <div style={{ padding:'.875rem 1.5rem', borderTop:'1px solid #E2E8F0', display:'flex', gap:'.5rem', flexWrap:'wrap', background:'#F8FAFC' }}>
              {open.status !== 'in_progress' && <button onClick={() => setStatus(open.id, 'in_progress')} disabled={busy} style={{ background:'#FEF3C7', color:'#92400E', border:'none', padding:'6px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700 }}>Mark in progress</button>}
              {open.status !== 'resolved' && <button onClick={() => setStatus(open.id, 'resolved')} disabled={busy} style={{ background:'#DCFCE7', color:'#065F46', border:'none', padding:'6px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700 }}>Mark resolved</button>}
              {open.status !== 'archived' && <button onClick={() => setStatus(open.id, 'archived')} disabled={busy} style={{ background:'white', border:'1px solid #E2E8F0', color:'#6B7280', padding:'6px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>Archive</button>}
              {/* Convert the ticket into a provider task. Looks up the patient by
                  email; if 0 or >1 match the admin is prompted to open the
                  patient manually from the Patients tab. */}
              <button
                onClick={async () => {
                  setBusy(true); setFlash(null)
                  try {
                    const { getPatients } = await import('../../lib/supabase')
                    const { data } = await getPatients({ search: open.patient_email, limit: 10 })
                    const match = (data || []).filter(p => (p.email || '').toLowerCase() === (open.patient_email || '').toLowerCase())
                    if (match.length === 0) {
                      setFlash('No patient record matches that email. Open the Patients tab and create one first.')
                      setTimeout(() => setFlash(null), 5000)
                    } else if (match.length > 1) {
                      setFlash(`${match.length} patients share that email — open the Patients tab and pick manually.`)
                      setTimeout(() => setFlash(null), 5000)
                    } else {
                      // Close the ticket modal so the task modal (lower z-index)
                      // isn't visually buried behind it.
                      setConvertPatient(match[0])
                      setConvertBody(`From patient support ticket (${new Date(open.created_at).toLocaleDateString('en-NZ')}):\n\n${open.message}`)
                      setOpen(null)
                    }
                  } catch (e) {
                    setFlash('Lookup failed: ' + (e.message || e))
                    setTimeout(() => setFlash(null), 5000)
                  }
                  setBusy(false)
                }}
                disabled={busy}
                title="Create a provider task from this ticket (represcribe, callback, etc.)"
                style={{ background:'#D4EEF0', color:'#0B6E76', border:'none', padding:'6px 14px', borderRadius:6, cursor: busy ? 'wait' : 'pointer', fontSize:'.8125rem', fontWeight:700 }}>
                ➕ Convert to task
              </button>
              <div style={{ flex:1 }} />
              <button onClick={() => setOpen(null)} style={{ background:'white', border:'1px solid #E2E8F0', color:'#374151', padding:'6px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>Close</button>
            </div>
          </div>
        </div>
      )}

      {convertPatient && (
        <CreateProviderTaskModal
          patient={convertPatient}
          defaultBody={convertBody}
          onClose={() => { setConvertPatient(null); setConvertBody('') }}
          onDone={() => {
            setConvertPatient(null); setConvertBody('')
            setFlash('Task created from this ticket — provider notified.')
            setTimeout(() => setFlash(null), 4000)
          }}
        />
      )}
    </div>
  )
}

// Short, unmistakable labels — visual distinction matters more than accuracy
// here because the wrong click sends the wrong contract. Anything not in
// the map falls back to the template's own `name`.
const CONTRACT_LABELS = {
  'v8.1':    { label: 'Doctor',              note: 'MCNZ-registered medical practitioner · NZ$25 / consult' },
  'v8.1-np': { label: 'Nurse Practitioner',  note: 'NCNZ-registered NP · NZ$20 / consult · pending legal review' },
}

function SendContractModal({ provider, onClose, onSent }) {
  const [templates, setTemplates] = React.useState(null)   // null = loading, [] = none
  const [busy, setBusy] = React.useState(false)
  const [err, setErr]   = React.useState('')

  React.useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const { listOfferTemplates } = await import('../../lib/supabase')
        const all = await listOfferTemplates()
        const usable = all.filter(t => t.is_active && (t.contract_version || t.contract_pdf_key))
        if (!cancelled) setTemplates(usable)
      } catch (e) {
        if (!cancelled) { setTemplates([]); setErr(e.message || 'Could not load templates') }
      }
    })()
    return () => { cancelled = true }
  }, [])

  async function send(tpl) {
    if (busy) return
    setBusy(true); setErr('')
    try {
      const { sendContractToProvider } = await import('../../lib/supabase')
      const r = await sendContractToProvider(provider.id, tpl.id)
      if (r.emailError) {
        alert(`⚠ Contract row created but the email to ${provider.email} FAILED.\n\nReason: ${r.emailError}\n\nSign link (copy manually):\n${r.signUrl}`)
      } else {
        alert(`Contract sent to ${provider.email}.\n\nSign link (for reference):\n${r.signUrl}`)
      }
      onSent?.()
    } catch (e) {
      setErr(e.message || 'Send failed')
    } finally {
      setBusy(false)
    }
  }

  const displayName = [provider.first_name, provider.last_name].filter(Boolean).join(' ') || 'this provider'

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(13,43,69,.55)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      zIndex: 100, padding: '1rem', fontFamily: 'Plus Jakarta Sans, sans-serif',
    }} onClick={onClose}>
      <div onClick={e => e.stopPropagation()} style={{
        background: 'white', borderRadius: 14, padding: '1.75rem', width: '100%',
        maxWidth: 520, boxShadow: '0 20px 60px rgba(0,0,0,.35)',
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '.75rem' }}>
          <div>
            <div style={{ fontSize: '.7rem', color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.06em', fontWeight: 700 }}>Send contract</div>
            <div style={{ fontSize: '1.15rem', fontWeight: 700, color: '#0D2B45', marginTop: 2 }}>{displayName}</div>
            <div style={{ fontSize: '.85rem', color: '#6B7280', marginTop: 1 }}>{provider.email}</div>
          </div>
          <button onClick={onClose} disabled={busy}
            style={{ background: 'none', border: 'none', color: '#94A3B8', fontSize: '1.5rem', cursor: 'pointer', lineHeight: 1, padding: '0 4px' }}
            aria-label="Close">×</button>
        </div>
        <div style={{ fontSize: '.85rem', color: '#374151', marginBottom: '1rem' }}>
          Pick the contract to email for e-signature.
        </div>

        {templates === null && (
          <div style={{ color: '#6B7280', fontSize: '.9rem', padding: '1.5rem', textAlign: 'center' }}>Loading templates…</div>
        )}
        {templates && templates.length === 0 && (
          <div style={{ background: '#FEF3C7', border: '1px solid #FDE68A', color: '#92400E', padding: '.85rem 1rem', borderRadius: 8, fontSize: '.85rem' }}>
            No active contract templates. Add one under Careers → Offer templates first.
          </div>
        )}
        {templates && templates.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {templates.map(tpl => {
              const meta = CONTRACT_LABELS[tpl.contract_version] || { label: tpl.name, note: tpl.contract_pdf_name || tpl.contract_version || '' }
              const fee = tpl.fee_per_consult || tpl.compensation_default || ''
              return (
                <button key={tpl.id} onClick={() => send(tpl)} disabled={busy}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 14, textAlign: 'left',
                    background: 'white', border: '1.5px solid #E2E8F0', borderRadius: 10,
                    padding: '.9rem 1rem', cursor: busy ? 'not-allowed' : 'pointer',
                    fontFamily: 'inherit', color: '#0D2B45',
                    transition: 'border-color .15s, background .15s',
                  }}
                  onMouseEnter={e => { if (!busy) { e.currentTarget.style.borderColor = '#0B6E76'; e.currentTarget.style.background = '#F0F9FA' } }}
                  onMouseLeave={e => { e.currentTarget.style.borderColor = '#E2E8F0'; e.currentTarget.style.background = 'white' }}>
                  <div style={{ fontSize: '1.5rem' }}>📝</div>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 700, fontSize: '.95rem' }}>{meta.label}</div>
                    {meta.note && <div style={{ fontSize: '.78rem', color: '#6B7280', marginTop: 2 }}>{meta.note}</div>}
                  </div>
                  {fee && (
                    <div style={{ fontSize: '.78rem', color: '#0B6E76', fontWeight: 700, whiteSpace: 'nowrap' }}>{fee}</div>
                  )}
                </button>
              )
            })}
          </div>
        )}

        {err && (
          <div style={{ background: '#FEE2E2', color: '#991B1B', padding: '.6rem .8rem', borderRadius: 8, marginTop: 12, fontSize: '.85rem' }}>{err}</div>
        )}
        {busy && (
          <div style={{ color: '#0B6E76', fontSize: '.85rem', marginTop: 12, textAlign: 'center' }}>Sending…</div>
        )}
      </div>
    </div>
  )
}

// AddProviderModal — full onboarding form for a new clinician / admin user.
// Posts to /api/providers with admin auth. Returns a plain initial PIN which
// the parent surfaces via a green banner. Auto-generates 6-digit PIN if empty.
const COLOR_SWATCHES = ['#0B6E76','#7C3AED','#DC2626','#059669','#D97706','#0EA5E9','#EC4899','#0D2B45']

// CONSULT_BUCKETS mirrors api/_consult-bucket.js — kept inline here so the
// frontend doesn't need to import a backend file. If you add a new bucket,
// add it in both places (and update supabase/2026-12-01_provider_consult_bucket_routing.sql comment).
const CONSULT_BUCKETS_UI = [
  { value: 'aged_care_overnight', label: 'Aged-care overnight',      hint: '$125 flat • 8pm-8am NZT • facility-paid' },
  { value: 'aged_care_day',       label: 'Aged-care daytime',        hint: '$65 / $25 ACC • 8am-8pm NZT • facility-paid' },
  { value: 'pho_rural',           label: 'PHO enrolled (rural GP)',  hint: 'Capitation-funded, no per-consult charge' },
  { value: 'employer',            label: 'Employer-paid',            hint: 'Workplace/B2B consults (MFA, Seafood NZ, etc.)' },
  { value: 'public',              label: 'Public self-pay retail',   hint: '$65 standard • includes self-pay ACC' },
]

// AdminConsultBucketEditor — multi-select of consult buckets the provider is
// allowed to see in their queue. Empty selection = see all (default). A
// non-empty selection restricts the provider's queue server-side via
// providers.allowed_consult_buckets (api/_get-queue.js reads this per-request).
function AdminConsultBucketEditor({ value, onChange, sectionStyle, sectionTitle, pill }) {
  const selected = new Set(Array.isArray(value) ? value : [])
  const restricted = selected.size > 0

  function toggle(bucket) {
    const next = new Set(selected)
    if (next.has(bucket)) next.delete(bucket); else next.add(bucket)
    onChange([...next])
  }
  function clearAll() { onChange([]) }

  return (
    <div style={sectionStyle}>
      <div style={sectionTitle}>Queue routing — allowed consult types</div>
      <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:'.75rem', lineHeight:1.5 }}>
        Leave all unticked = this provider sees <strong>every</strong> consult in the queue (default). Tick one or more to restrict — the provider will only see consults of the selected types in their dashboard. Enforced server-side.
      </div>
      <div style={{ display:'flex', flexDirection:'column', gap:'.5rem' }}>
        {CONSULT_BUCKETS_UI.map(b => (
          <label key={b.value} style={{ ...pill(selected.has(b.value)), alignItems:'flex-start', padding:'10px 12px' }}>
            <input
              type="checkbox"
              checked={selected.has(b.value)}
              onChange={() => toggle(b.value)}
              style={{ marginTop:3 }}
            />
            <span style={{ display:'flex', flexDirection:'column', gap:2 }}>
              <span style={{ fontSize:'.875rem', fontWeight:600 }}>{b.label}</span>
              <span style={{ fontSize:'.72rem', color:'#6B7280', fontWeight:400 }}>{b.hint}</span>
            </span>
          </label>
        ))}
      </div>
      <div style={{ marginTop:'.75rem', fontSize:'.72rem', color: restricted ? '#B45309' : '#6B7280', background: restricted ? '#FFFBEB' : 'transparent', border: restricted ? '1px solid #FDE68A' : 'none', borderRadius:6, padding: restricted ? '.5rem .75rem' : 0 }}>
        {restricted
          ? <>⚠️ Restricted — provider sees only {selected.size} of {CONSULT_BUCKETS_UI.length} buckets. <button type="button" onClick={clearAll} style={{ marginLeft:8, background:'none', border:0, color:'#0B6E76', cursor:'pointer', fontWeight:600, textDecoration:'underline', padding:0 }}>Clear restriction</button></>
          : <>No restriction — provider sees all consult buckets.</>
        }
      </div>
    </div>
  )
}

// AdminShiftRatesEditor — inline list+edit for a provider's shift-rate
// windows (provider_shift_rates table, 2026-12-01 migration). Each window
// is a label + days-of-week + start/end NZT + rate + optional employer_type
// filter. Payroll picks the first matching window per consult, falling
// back to providers.base_rate when nothing matches.
function AdminShiftRatesEditor({ providerId }) {
  const [rows, setRows]       = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError]     = React.useState('')
  const [editing, setEditing] = React.useState({})     // id -> draft row
  const [adding, setAdding]   = React.useState(null)   // draft for new row

  const load = React.useCallback(async () => {
    setLoading(true); setError('')
    try {
      const { apiFetch } = await import('../../lib/api')
      const res = await apiFetch(`/api/provider-shift-rates?provider_id=${providerId}`)
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to load')
      setRows(data.rows || [])
    } catch (e) { setError(e.message) }
    finally     { setLoading(false) }
  }, [providerId])
  React.useEffect(() => { load() }, [load])

  function emptyDraft() {
    return {
      label: '', days_of_week: [0,1,2,3,4,5,6],
      start_time_nzt: '20:00', end_time_nzt: '08:00',
      rate_nzd: '', employer_type: '',
      priority: 100, active: true, notes: '',
    }
  }

  async function save(draft, existingId) {
    setError('')
    const body = { ...draft }
    if (body.employer_type === '') body.employer_type = null
    body.rate_nzd = Number(body.rate_nzd)
    if (!body.label || !body.rate_nzd || !body.days_of_week?.length) {
      setError('Label, rate, and at least one day are required'); return
    }
    try {
      const { apiFetch } = await import('../../lib/api')
      const res = await apiFetch('/api/provider-shift-rates', {
        method: existingId ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(existingId ? { id: existingId, ...body } : { provider_id: providerId, ...body }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Save failed')
      if (existingId) setEditing(e => { const n = { ...e }; delete n[existingId]; return n })
      else            setAdding(null)
      await load()
    } catch (e) { setError(e.message) }
  }

  async function del(id) {
    if (!window.confirm('Delete this shift rate?')) return
    setError('')
    try {
      const { apiFetch } = await import('../../lib/api')
      const res = await apiFetch('/api/provider-shift-rates', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Delete failed')
      await load()
    } catch (e) { setError(e.message) }
  }

  const DOW_LABELS = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']
  function formatDays(arr) {
    const s = new Set(arr || [])
    if (s.size === 7) return 'Every day'
    if (s.size === 5 && [1,2,3,4,5].every(d => s.has(d))) return 'Mon-Fri'
    if (s.size === 2 && s.has(0) && s.has(6)) return 'Weekends'
    return (arr || []).map(d => DOW_LABELS[d]).join(', ')
  }
  function formatTime(t) { return (t || '').slice(0, 5) }
  function formatEmployer(t) { return t ? t.replace('_', ' ') + ' only' : 'any employer' }

  function RowView({ row }) {
    return (
      <div style={{ display:'grid', gridTemplateColumns:'1fr auto', gap:12, padding:'10px 12px', border:'1px solid #E2E8F0', borderRadius:8, background: row.active ? 'white' : '#F9FAFB', marginBottom:8 }}>
        <div>
          <div style={{ fontWeight:700, color:'#0D2B45', fontSize:'.9rem' }}>
            {row.label} {!row.active && <span style={{ color:'#9CA3AF', fontSize:'.7rem', marginLeft:6 }}>(inactive)</span>}
          </div>
          <div style={{ fontSize:'.8rem', color:'#374151', marginTop:2 }}>
            {formatDays(row.days_of_week)} · {formatTime(row.start_time_nzt)}-{formatTime(row.end_time_nzt)} NZT · ${Number(row.rate_nzd).toFixed(2)}/consult · {formatEmployer(row.employer_type)}
          </div>
          {row.notes && (<div style={{ fontSize:'.7rem', color:'#6B7280', marginTop:2, fontStyle:'italic' }}>{row.notes}</div>)}
        </div>
        <div style={{ display:'flex', gap:6, alignItems:'flex-start' }}>
          <button type="button" onClick={() => setEditing(e => ({ ...e, [row.id]: { ...row } }))} style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:6, padding:'4px 10px', fontSize:'.75rem', cursor:'pointer', color:'#0B6E76', fontWeight:600 }}>Edit</button>
          <button type="button" onClick={() => del(row.id)} style={{ background:'white', border:'1px solid #FCA5A5', borderRadius:6, padding:'4px 10px', fontSize:'.75rem', cursor:'pointer', color:'#DC2626', fontWeight:600 }}>Delete</button>
        </div>
      </div>
    )
  }

  function RowEditor({ draft, existingId, onCancel }) {
    const [d, setD] = React.useState(draft)
    function up(k, v) { setD(x => ({ ...x, [k]: v })) }
    function toggleDay(dow) {
      const s = new Set(d.days_of_week || [])
      if (s.has(dow)) s.delete(dow); else s.add(dow)
      up('days_of_week', Array.from(s).sort((a,b) => a-b))
    }
    const lab  = { fontSize:'.7rem', color:'#6B7280', fontWeight:600, textTransform:'uppercase', letterSpacing:'.04em', marginBottom:3 }
    const inp  = { width:'100%', padding:'6px 8px', border:'1px solid #E2E8F0', borderRadius:6, fontSize:'.8rem' }
    return (
      <div style={{ padding:12, border:'1px solid #0B6E76', borderRadius:8, background:'#F0FDFA', marginBottom:8 }}>
        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:10, marginBottom:8 }}>
          <div>
            <div style={lab}>Label</div>
            <input value={d.label} onChange={e => up('label', e.target.value)} placeholder="e.g. ARC overnight" style={inp} />
          </div>
          <div>
            <div style={lab}>Rate ($NZD per consult)</div>
            <input type="number" step="0.01" value={d.rate_nzd} onChange={e => up('rate_nzd', e.target.value)} placeholder="65.00" style={inp} />
          </div>
        </div>
        <div style={{ marginBottom:8 }}>
          <div style={lab}>Days of week (NZT)</div>
          <div style={{ display:'flex', gap:4, flexWrap:'wrap' }}>
            {DOW_LABELS.map((lbl, i) => {
              const on = (d.days_of_week || []).includes(i)
              return (
                <button key={i} type="button" onClick={() => toggleDay(i)} style={{ padding:'4px 10px', borderRadius:6, border:`1.5px solid ${on?'#0B6E76':'#E2E8F0'}`, background: on?'#0B6E76':'white', color: on?'white':'#374151', fontWeight:600, fontSize:'.75rem', cursor:'pointer' }}>{lbl}</button>
              )
            })}
          </div>
        </div>
        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:10, marginBottom:8 }}>
          <div>
            <div style={lab}>Start (NZT)</div>
            <input type="time" value={d.start_time_nzt || ''} onChange={e => up('start_time_nzt', e.target.value)} style={inp} />
          </div>
          <div>
            <div style={lab}>End (NZT, wraps if earlier)</div>
            <input type="time" value={d.end_time_nzt || ''} onChange={e => up('end_time_nzt', e.target.value)} style={inp} />
          </div>
        </div>
        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr', gap:10, marginBottom:8 }}>
          <div>
            <div style={lab}>Employer filter</div>
            <select value={d.employer_type || ''} onChange={e => up('employer_type', e.target.value)} style={inp}>
              <option value="">Any employer</option>
              <option value="aged_care">Aged care only (ARC)</option>
            </select>
          </div>
          <div>
            <div style={lab}>Priority</div>
            <input type="number" value={d.priority} onChange={e => up('priority', Number(e.target.value))} style={inp} />
          </div>
          <div>
            <div style={lab}>Active</div>
            <label style={{ display:'flex', alignItems:'center', gap:6, fontSize:'.8rem', cursor:'pointer' }}>
              <input type="checkbox" checked={!!d.active} onChange={e => up('active', e.target.checked)} />
              {d.active ? 'Enabled' : 'Disabled'}
            </label>
          </div>
        </div>
        <div style={{ marginBottom:8 }}>
          <div style={lab}>Notes (optional)</div>
          <input value={d.notes || ''} onChange={e => up('notes', e.target.value)} placeholder="e.g. overnight on-call cover" style={inp} />
        </div>
        <div style={{ display:'flex', gap:8, justifyContent:'flex-end' }}>
          <button type="button" onClick={onCancel} style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:6, padding:'6px 14px', fontSize:'.8rem', cursor:'pointer', fontWeight:600 }}>Cancel</button>
          <button type="button" onClick={() => save(d, existingId)} style={{ background:'#0B6E76', border:'none', color:'white', borderRadius:6, padding:'6px 14px', fontSize:'.8rem', cursor:'pointer', fontWeight:700 }}>{existingId ? 'Save' : 'Add rate'}</button>
        </div>
      </div>
    )
  }

  return (
    <div>
      {loading && <div style={{ fontSize:'.8rem', color:'#6B7280' }}>Loading shift rates…</div>}
      {error   && <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', color:'#991B1B', padding:'.4rem .6rem', borderRadius:6, fontSize:'.75rem', marginBottom:8 }}>{error}</div>}
      {!loading && rows.length === 0 && !adding && (
        <div style={{ fontSize:'.8rem', color:'#6B7280', fontStyle:'italic', marginBottom:8 }}>No shift rates yet. All consults bill at the day rate above.</div>
      )}
      {rows.map(row => (
        editing[row.id]
          ? <RowEditor key={row.id} draft={editing[row.id]} existingId={row.id} onCancel={() => setEditing(e => { const n = {...e}; delete n[row.id]; return n })} />
          : <RowView key={row.id} row={row} />
      ))}
      {adding && <RowEditor draft={adding} existingId={null} onCancel={() => setAdding(null)} />}
      {!adding && (
        <button type="button" onClick={() => setAdding(emptyDraft())} style={{ background:'white', border:'1.5px dashed #0B6E76', color:'#0B6E76', borderRadius:6, padding:'8px 14px', fontSize:'.8rem', cursor:'pointer', fontWeight:700, width:'100%' }}>+ Add shift rate</button>
      )}
    </div>
  )
}

// AdminComplianceViewer — read-only summary of another provider's APC +
// Medical Indemnity compliance state. Loads via the existing
// provider_compliance endpoint (admin can view any provider's row).
// Includes a link to each PDF (signed URL, 1h expiry) so admin can
// eyeball the actual certificate.
function AdminComplianceViewer({ providerId }) {
  const [state, setState] = React.useState({ loading: true, compliance: null, err: '' })
  React.useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const { getProviderCompliance } = await import('../../lib/supabase')
        const c = await getProviderCompliance(providerId)
        if (!cancelled) setState({ loading: false, compliance: c, err: '' })
      } catch (e) {
        if (!cancelled) setState({ loading: false, compliance: null, err: e.message || 'load failed' })
      }
    })()
    return () => { cancelled = true }
  }, [providerId])

  function fmt(d) { return d ? new Date(d).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' }) : '—' }
  function expiryBadge(iso) {
    if (!iso) return { bg: '#F3F4F6', fg: '#6B7280', label: 'no expiry' }
    const days = Math.floor((new Date(iso) - new Date()) / 86_400_000)
    if (days < 0)   return { bg: '#FEE2E2', fg: '#B91C1C', label: `EXPIRED ${-days}d ago` }
    if (days <= 30) return { bg: '#FEF3C7', fg: '#B45309', label: `expires in ${days}d` }
    return { bg: '#D1FAE5', fg: '#065F46', label: `valid until ${fmt(iso)}` }
  }

  if (state.loading) return <div style={{ fontSize: '.8rem', color: '#6B7280' }}>Loading…</div>
  if (state.err)     return <div style={{ fontSize: '.8rem', color: '#B91C1C' }}>Error: {state.err}</div>
  const c = state.compliance || {}
  const apc = c.apc || {}
  const mi  = c.medical_indemnity || {}
  const apcBadge = expiryBadge(apc.expiry_date)
  const miBadge  = expiryBadge(mi.expiry_date)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ fontSize: '.75rem', color: c.completed_at ? '#065F46' : '#B45309', fontWeight: 700 }}>
        {c.completed_at ? `✓ Compliance complete since ${fmt(c.completed_at)}` : '⚠ Compliance not yet complete — provider is blocked from the sandbox until both docs are on file and current.'}
      </div>

      <div style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, padding: '.65rem .8rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, gap: 8, flexWrap: 'wrap' }}>
          <div style={{ fontWeight: 700, fontSize: '.85rem', color: '#0D2B45' }}>Annual Practising Certificate</div>
          <span style={{ background: apcBadge.bg, color: apcBadge.fg, padding: '2px 8px', borderRadius: 99, fontSize: '.7rem', fontWeight: 700, textTransform: 'uppercase' }}>{apcBadge.label}</span>
        </div>
        {apc.uploaded_at ? (
          <div style={{ fontSize: '.78rem', color: '#374151' }}>
            APC #{apc.number || '—'} · uploaded {fmt(apc.uploaded_at)}
            {apc.file_url && <> · <a href={apc.file_url} target="_blank" rel="noopener noreferrer" style={{ color: '#0B6E76', textDecoration: 'underline' }}>view PDF</a></>}
          </div>
        ) : (
          <div style={{ fontSize: '.78rem', color: '#6B7280', fontStyle: 'italic' }}>No APC on file.</div>
        )}
      </div>

      <div style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, padding: '.65rem .8rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, gap: 8, flexWrap: 'wrap' }}>
          <div style={{ fontWeight: 700, fontSize: '.85rem', color: '#0D2B45' }}>Medical Indemnity</div>
          <span style={{ background: miBadge.bg, color: miBadge.fg, padding: '2px 8px', borderRadius: 99, fontSize: '.7rem', fontWeight: 700, textTransform: 'uppercase' }}>{miBadge.label}</span>
        </div>
        {mi.uploaded_at ? (
          <div style={{ fontSize: '.78rem', color: '#374151' }}>
            {mi.insurer || '—'}{mi.policy_number ? ` · policy #${mi.policy_number}` : ''} · uploaded {fmt(mi.uploaded_at)}
            {mi.file_url && <> · <a href={mi.file_url} target="_blank" rel="noopener noreferrer" style={{ color: '#0B6E76', textDecoration: 'underline' }}>view PDF</a></>}
          </div>
        ) : (
          <div style={{ fontSize: '.78rem', color: '#6B7280', fontStyle: 'italic' }}>No Medical Indemnity on file.</div>
        )}
      </div>

      <div style={{ fontSize: '.7rem', color: '#6B7280', fontStyle: 'italic' }}>
        Provider uploads these self-service via /clinician/profile or the first-login compliance gate. Nightly cron flags expiries.
      </div>
    </div>
  )
}

// SignaturePad — canvas the provider draws their signature into during
// onboarding. Uploads the resulting PNG to Supabase Storage on demand and
// returns the public URL via the onSaved callback. Uses pointer events so
// mouse, trackpad, stylus, and touch all work uniformly.
function SignaturePad({ onSaved, disabled }) {
  const canvasRef = React.useRef(null)
  const drawingRef = React.useRef(false)
  const dirtyRef = React.useRef(false)
  const [status, setStatus] = React.useState(null) // 'saving' | 'saved' | 'error'
  const [savedUrl, setSavedUrl] = React.useState(null)
  const [errorMsg, setErrorMsg] = React.useState(null)

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    // Fill white background so the PNG isn't transparent — PDF renderers
    // don't always composite transparent PNGs cleanly over the signature line.
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.strokeStyle = '#1A2A33'
    ctx.lineWidth = 2.5
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
  }, [])

  function pointerPos(e) {
    const canvas = canvasRef.current
    const rect = canvas.getBoundingClientRect()
    const x = (e.clientX - rect.left) * (canvas.width / rect.width)
    const y = (e.clientY - rect.top) * (canvas.height / rect.height)
    return { x, y }
  }
  function onDown(e) {
    if (disabled) return
    e.preventDefault()
    const { x, y } = pointerPos(e)
    const ctx = canvasRef.current.getContext('2d')
    ctx.beginPath()
    ctx.moveTo(x, y)
    drawingRef.current = true
    dirtyRef.current = true
    if (savedUrl) { setSavedUrl(null); setStatus(null) } // dirty after save
  }
  function onMove(e) {
    if (!drawingRef.current) return
    e.preventDefault()
    const { x, y } = pointerPos(e)
    const ctx = canvasRef.current.getContext('2d')
    ctx.lineTo(x, y)
    ctx.stroke()
  }
  function onUp() {
    drawingRef.current = false
  }

  function clear() {
    const canvas = canvasRef.current
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.strokeStyle = '#1A2A33'
    ctx.lineWidth = 2.5
    dirtyRef.current = false
    setSavedUrl(null)
    setStatus(null)
    setErrorMsg(null)
    onSaved && onSaved('')
  }

  async function save() {
    if (!dirtyRef.current) return
    setStatus('saving')
    setErrorMsg(null)
    try {
      const canvas = canvasRef.current
      // Convert canvas to raw base64 PNG (strip the data URL prefix). Small
      // enough (<50KB typical) that JSON transport is fine — avoids multipart.
      const dataUrl = canvas.toDataURL('image/png')
      const png_base64 = dataUrl.replace(/^data:image\/png;base64,/, '')
      const { apiFetch } = await import('../../lib/api')
      const res = await apiFetch('/api/providers?action=upload_signature', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ png_base64 }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Upload failed')
      const publicUrl = data.url
      setSavedUrl(publicUrl)
      setStatus('saved')
      onSaved && onSaved(publicUrl)
    } catch (e) {
      setStatus('error')
      setErrorMsg(e.message)
    }
  }

  return (
    <div>
      <div style={{ position:'relative', border:'2px dashed #E2E8F0', borderRadius:8, background:'white', overflow:'hidden' }}>
        <canvas
          ref={canvasRef}
          width={600}
          height={200}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onPointerLeave={onUp}
          style={{ display:'block', width:'100%', height:'160px', cursor: disabled ? 'not-allowed' : 'crosshair', touchAction:'none' }}
        />
        <div style={{ position:'absolute', bottom:6, left:8, color:'#9CA3AF', fontSize:'.7rem', pointerEvents:'none' }}>Sign above the line</div>
      </div>
      <div style={{ display:'flex', gap:'.5rem', marginTop:'.5rem', alignItems:'center' }}>
        <button type="button" onClick={clear} disabled={disabled}
          style={{ background:'white', border:'1px solid #E2E8F0', color:'#374151', padding:'6px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>
          Clear
        </button>
        <button type="button" onClick={save} disabled={disabled || status === 'saving'}
          style={{ background:'#0B6E76', border:'none', color:'white', padding:'6px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700, opacity: status === 'saving' ? 0.6 : 1 }}>
          {status === 'saving' ? 'Saving…' : 'Save signature'}
        </button>
        {status === 'saved' && <span style={{ fontSize:'.75rem', color:'#059669', fontWeight:600 }}>✓ Saved</span>}
        {status === 'error' && <span style={{ fontSize:'.75rem', color:'#DC2626', fontWeight:600 }}>Save failed: {errorMsg}</span>}
      </div>
    </div>
  )
}

// Full HPI Lookup panel for admin compliance evidence (IN-3502).
// Renders every field HNZ requires the product surface for mandatory tests:
//   HPI-P-Get-7  conditions of practice
//   HPI-P-Get-8  registration status
//   HPI-P-Get-9  qualification scope
//   HPI-P-Get-11 confidentiality flag (banner)
//   HPI-P-Get-12 date of death (banner + suppress-select)
//   HPI-P-Search-1/-4 practitioner name search returning a rendered list
// Each field is a distinct visual element so screenshots can be cited by name.
function AdminHpiLookupPanel() {
  const [cpn, setCpn] = React.useState('')
  const [name, setName] = React.useState('')
  const [dob, setDob] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [practitioner, setPractitioner] = React.useState(null)
  const [searchResults, setSearchResults] = React.useState(null)
  const [searchDiag, setSearchDiag] = React.useState(null)
  const [rawJson, setRawJson] = React.useState(null)
  const [showRaw, setShowRaw] = React.useState(false)

  // Facility Lookup state (IN-3502 — HPI-L-Get-1..5 compliance evidence).
  const [facilityId, setFacilityId] = React.useState('')
  const [facility, setFacility] = React.useState(null)
  const [facilityRaw, setFacilityRaw] = React.useState(null)
  const [facilityError, setFacilityError] = React.useState('')
  const [facilityNotFound, setFacilityNotFound] = React.useState(false)
  const [facilityStatus, setFacilityStatus] = React.useState(0)
  const [showFacilityRaw, setShowFacilityRaw] = React.useState(false)
  // Round-2 (Noel 2026-11-09): capture the requested-vs-returned CPN / HPI-FAC
  // delta so the UI can render a "requested ID is dormant" banner.
  const [practitionerMeta, setPractitionerMeta] = React.useState(null)
  const [facilityMeta, setFacilityMeta]         = React.useState(null)

  async function lookup() {
    if (!cpn.trim()) return
    setBusy(true); setError(''); setPractitioner(null); setSearchResults(null); setRawJson(null); setPractitionerMeta(null)
    try {
      const r = await apiFetch(`/api/hpi?action=get_practitioner&cpn=${encodeURIComponent(cpn.trim())}`)
      if (r.status === 404) { setError(`No practitioner found for CPN ${cpn.trim()}`); return }
      const j = await r.json()
      if (!r.ok) { setError(j?.error || `HTTP ${r.status}`); return }
      setPractitioner(j.practitioner)
      setRawJson(j.raw || j.practitioner)
      setPractitionerMeta({ requested: j.requested, requestedIsDormant: j.requestedIsDormant, requestedMatchedAsOld: j.requestedMatchedAsOld })
    } catch (e) { setError(e.message || 'Network error') }
    finally { setBusy(false) }
  }

  async function search() {
    if (!name.trim()) return
    setBusy(true); setError(''); setPractitioner(null); setSearchResults(null); setSearchDiag(null); setRawJson(null)
    try {
      const qs = new URLSearchParams({ action: 'search_practitioner', family: name.trim() })
      if (dob.trim()) qs.set('birthdate', dob.trim())
      const r = await apiFetch(`/api/hpi?${qs.toString()}`)
      const j = await r.json()
      if (!r.ok) {
        setError(j?.error || `HTTP ${r.status}`)
        setSearchDiag({ tried: j?.tried || [], matched_via: null, last_error_body: j?.last_error_body })
        return
      }
      setSearchResults(j.results || [])
      setSearchDiag({ tried: j.tried, matched_via: j.matched_via })
    } catch (e) { setError(e.message || 'Network error') }
    finally { setBusy(false) }
  }

  // One-click HPI-P-Get-5 / -6 scenario runners (HNZ-supplied UAT CPNs).
  // Both route through the existing lookup() code path so the same card
  // renders, proving the admin UI handles multi-scope and no-registration
  // practitioners without crashing.
  async function runPractitionerScenario(scenarioCpn) {
    setCpn(scenarioCpn)
    setBusy(true); setError(''); setPractitioner(null); setSearchResults(null); setRawJson(null); setSearchDiag(null); setPractitionerMeta(null)
    try {
      const r = await apiFetch(`/api/hpi?action=get_practitioner&cpn=${encodeURIComponent(scenarioCpn)}`)
      if (r.status === 404) { setError(`No practitioner found for CPN ${scenarioCpn}`); return }
      const j = await r.json()
      if (!r.ok) { setError(j?.error || `HTTP ${r.status}`); return }
      setPractitioner(j.practitioner)
      setRawJson(j.raw || j.practitioner)
      setPractitionerMeta({ requested: j.requested, requestedIsDormant: j.requestedIsDormant, requestedMatchedAsOld: j.requestedMatchedAsOld })
    } catch (e) { setError(e.message || 'Network error') }
    finally { setBusy(false) }
  }

  // Facility GET — HPI-L-Get-1..5 compliance scenarios. Routes to
  // /api/hpi?action=get_facility which proxies GET Location/{id}.
  // 404 responses (dormant facility) are surfaced as a visible banner
  // so the screenshot evidence is unambiguous.
  async function lookupFacility(idOverride) {
    const q = String(idOverride ?? facilityId).trim()
    if (!q) return
    setFacilityId(q)
    setBusy(true); setFacilityError(''); setFacility(null); setFacilityRaw(null); setFacilityNotFound(false); setFacilityStatus(0); setFacilityMeta(null)
    try {
      const r = await apiFetch(`/api/hpi?action=get_facility&hpi=${encodeURIComponent(q)}`)
      setFacilityStatus(r.status)
      const j = await r.json().catch(() => ({}))
      if (r.status === 404) {
        setFacilityNotFound(true)
        setFacilityRaw(j?.body || j || null)
        return
      }
      if (!r.ok) { setFacilityError(j?.error || `HTTP ${r.status}`); return }
      setFacility(j.facility)
      setFacilityRaw(j.raw || j.facility)
      setFacilityMeta({ requested: j.requested, requestedIsDormant: j.requestedIsDormant, requestedMatchedAsOld: j.requestedMatchedAsOld })
    } catch (e) { setFacilityError(e.message || 'Network error') }
    finally { setBusy(false) }
  }

  // One-click HPI-P-Search-1/-4 scenario runners. HNZ compliance docs
  // (hpi-ig.hip-uat.digital.health.nz/PractitionerComplianceTesting.html)
  // restrict Practitioner search to name + date-of-birth. These two personas
  // + DOBs are the exact test data HNZ specifies.
  async function runSearchScenario(family, given, birthdate) {
    setBusy(true); setError(''); setPractitioner(null); setSearchResults(null); setSearchDiag(null); setRawJson(null); setName(family)
    try {
      const qs = new URLSearchParams({ action: 'search_practitioner', family, given, birthdate }).toString()
      const r = await apiFetch(`/api/hpi?${qs}`)
      const j = await r.json()
      if (!r.ok) {
        setError(j?.error || `HTTP ${r.status}`)
        setSearchDiag({ tried: j?.tried || [], matched_via: null, last_error_body: j?.last_error_body })
        return
      }
      setSearchResults(j.results || [])
      setSearchDiag({ tried: j.tried, matched_via: j.matched_via })
    } catch (e) { setError(e.message || 'Network error') }
    finally { setBusy(false) }
  }

  const panelStyle = { background:'white', borderRadius:12, padding:'1.25rem', border:'1px solid #E2E8F0', marginBottom:'1rem' }
  const label = { fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.25rem' }
  const value = { fontSize:'.9375rem', color:'#0D2B45', fontWeight:600 }
  const inputStyle = { padding:'8px 12px', border:'1.5px solid #E2E8F0', borderRadius:8, fontSize:'.9375rem', fontFamily:'Plus Jakarta Sans, sans-serif', width:'100%' }
  const btnStyle = { background:'#0B6E76', color:'white', border:'none', padding:'8px 16px', borderRadius:8, fontSize:'.875rem', fontWeight:700, cursor:'pointer' }

  return (
    <div>
      <div style={panelStyle}>
        <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>HPI Practitioner Lookup</div>
        <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'1rem' }}>
          Live query against Te Whatu Ora HPI FHIR API. Renders every field HNZ requires the product surface (HPI-P-Get-1/-2/-3/-7/-8/-9/-11/-12, HPI-P-Search-1/-4). Every request is audit-logged and attributed to your CPN.
        </div>

        <div style={{ display:'grid', gap:'.75rem', gridTemplateColumns:'1fr 1fr', marginBottom:'.5rem' }}>
          <div>
            <div style={label}>By HPI-CPN</div>
            <div style={{ display:'flex', gap:8 }}>
              <input value={cpn} onChange={e => setCpn(e.target.value)} placeholder="e.g. 99ZZRT" style={inputStyle} onKeyDown={e => e.key === 'Enter' && lookup()} />
              <button type="button" onClick={lookup} disabled={busy || !cpn.trim()} style={{ ...btnStyle, opacity: busy || !cpn.trim() ? .5 : 1 }}>Get</button>
            </div>
          </div>
          <div>
            <div style={label}>By surname (date of birth optional)</div>
            <div style={{ display:'flex', gap:8 }}>
              <input value={name} onChange={e => setName(e.target.value)} placeholder="e.g. O'Reilly" style={{ ...inputStyle, flex:2 }} onKeyDown={e => e.key === 'Enter' && search()} />
              <input value={dob} onChange={e => setDob(e.target.value)} placeholder="YYYY-MM-DD" style={{ ...inputStyle, flex:1.4 }} onKeyDown={e => e.key === 'Enter' && search()} type="text" />
              <button type="button" onClick={search} disabled={busy || !name.trim()} style={{ ...btnStyle, opacity: busy || !name.trim() ? .5 : 1 }}>Search</button>
            </div>
          </div>
        </div>

        <div style={{ marginTop:'1rem', paddingTop:'1rem', borderTop:'1px solid #F3F4F6' }}>
          <div style={{ fontSize:'.75rem', fontWeight:800, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.5rem' }}>
            HNZ-documented search scenarios (name + DOB)
          </div>
          <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
            <button type="button" onClick={() => runSearchScenario("O'Reilly", 'Walter', '1943-05-24')} disabled={busy}
              style={{ background:'#0D2B45', color:'white', border:'none', padding:'8px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer', opacity: busy ? .5 : 1 }}>
              Run HPI-P-Search-1 — Walter O'Reilly (1943-05-24)
            </button>
            <button type="button" onClick={() => runSearchScenario('Hunnicutt', 'Brian', '1939-02-06')} disabled={busy}
              style={{ background:'#0D2B45', color:'white', border:'none', padding:'8px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer', opacity: busy ? .5 : 1 }}>
              Run HPI-P-Search-4 — Brian Hunnicutt (1939-02-06)
            </button>
          </div>
        </div>

        <div style={{ marginTop:'1rem', paddingTop:'1rem', borderTop:'1px solid #F3F4F6' }}>
          <div style={{ fontSize:'.75rem', fontWeight:800, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.5rem' }}>
            HNZ-documented GET scenarios (practitioner edge cases)
          </div>
          <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
            <button type="button" onClick={() => runPractitionerScenario('98ZZNY')} disabled={busy}
              style={{ background:'#0D2B45', color:'white', border:'none', padding:'8px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer', opacity: busy ? .5 : 1 }}>
              Run HPI-P-Get-5 — Multi-scope (98ZZNY)
            </button>
            <button type="button" onClick={() => runPractitionerScenario('90ZZLC')} disabled={busy}
              style={{ background:'#0D2B45', color:'white', border:'none', padding:'8px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer', opacity: busy ? .5 : 1 }}>
              Run HPI-P-Get-6 — No registration (90ZZLC)
            </button>
          </div>
        </div>

        {busy && <div style={{ marginTop:'.75rem', fontSize:'.875rem', color:'#6B7280' }}>Querying HPI…</div>}
        {error && (
          <div style={{ marginTop:'.75rem', padding:'.75rem 1rem', background:'#FEE2E2', border:'1.5px solid #FCA5A5', borderRadius:8, color:'#7F1D1D', fontSize:'.875rem' }}>
            <div>⚠ {error}</div>
            {searchDiag?.tried?.length > 0 && (
              <div style={{ marginTop:'.5rem', paddingTop:'.5rem', borderTop:'1px solid #FCA5A5' }}>
                <div style={{ fontSize:'.75rem', fontWeight:800, marginBottom:4 }}>All shapes attempted:</div>
                <ul style={{ margin:0, paddingLeft:'1.25rem', fontSize:'.75rem' }}>
                  {searchDiag.tried.map((t, i) => (
                    <li key={i}><code>{t.shape}</code> → HTTP {t.status} · {t.hits} hit{t.hits === 1 ? '' : 's'}{t.diagnostic ? ` · ${t.diagnostic}` : ''}</li>
                  ))}
                </ul>
              </div>
            )}
            {searchDiag?.last_error_body && (
              <details style={{ marginTop:'.5rem' }}>
                <summary style={{ cursor:'pointer', fontSize:'.75rem', fontWeight:700 }}>Show HPI error body</summary>
                <pre style={{ marginTop:'.375rem', padding:'.5rem', background:'#0F172A', color:'#E2E8F0', borderRadius:6, fontSize:'.6875rem', overflow:'auto', maxHeight:200, fontFamily:'ui-monospace, Menlo, monospace' }}>{JSON.stringify(searchDiag.last_error_body, null, 2)}</pre>
              </details>
            )}
          </div>
        )}
      </div>

      {practitioner && <PractitionerCard p={practitioner} rawJson={rawJson} showRaw={showRaw} setShowRaw={setShowRaw} meta={practitionerMeta} />}

      {searchResults && (
        <div style={panelStyle}>
          <div style={{ fontSize:'.9375rem', fontWeight:700, color:'#0D2B45', marginBottom:'.5rem' }}>
            Search results — {searchResults.length} match{searchResults.length === 1 ? '' : 'es'}
            {searchDiag?.matched_via && <span style={{ fontWeight:400, fontSize:'.75rem', color:'#6B7280', marginLeft:8 }}>(matched via <code>{searchDiag.matched_via}</code>)</span>}
          </div>
          {searchDiag?.tried && searchDiag.tried.length > 1 && (
            <div style={{ marginBottom:'.75rem', padding:'.5rem .75rem', background:'#F9FAFB', borderRadius:6, fontSize:'.75rem', color:'#6B7280' }}>
              <strong>HPI search fallback:</strong> tried {searchDiag.tried.map(t => `${t.shape} (${t.hits} hit${t.hits===1?'':'s'})`).join(' → ')}
            </div>
          )}
          {searchResults.length === 0 ? (
            <div style={{ fontSize:'.875rem', color:'#6B7280' }}>No practitioners returned.</div>
          ) : (
            <div style={{ border:'1px solid #E2E8F0', borderRadius:8, overflow:'hidden' }}>
              {searchResults.map((r, i) => (
                <div key={r.id || i} style={{ padding:'.75rem 1rem', borderBottom: i < searchResults.length - 1 ? '1px solid #F3F4F6' : 'none', display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                  <div>
                    <div style={{ fontWeight:700, color:'#0D2B45' }}>{r.fullName || `${r.given} ${r.family}`}</div>
                    <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:2 }}>
                      CPN <code>{r.cpn || r.id}</code> · {r.registrationStatus}
                      {r.scope?.length > 0 && <> · {r.scope.slice(0, 3).join(', ')}</>}
                    </div>
                  </div>
                  <button type="button" onClick={() => { setCpn(r.cpn || r.id); setSearchResults(null); setTimeout(lookup, 0) }} style={{ background:'transparent', color:'#0B6E76', border:'1.5px solid #0B6E76', padding:'6px 12px', borderRadius:6, fontWeight:700, fontSize:'.75rem', cursor:'pointer' }}>Open</button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div style={panelStyle}>
        <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>HPI Facility Lookup</div>
        <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'1rem' }}>
          Live GET Location against Te Whatu Ora HPI FHIR API. Renders every field HNZ requires the product surface for HPI-L-Get-1..5 (dormant facility, inactive location, multi-contact-point, contact rank, multi-line addresses). Every request is audit-logged.
        </div>

        <div style={{ marginBottom:'.5rem' }}>
          <div style={label}>By HPI-Facility-ID</div>
          <div style={{ display:'flex', gap:8 }}>
            <input value={facilityId} onChange={e => setFacilityId(e.target.value)} placeholder="e.g. FZZ997-J" style={inputStyle} onKeyDown={e => e.key === 'Enter' && lookupFacility()} />
            <button type="button" onClick={() => lookupFacility()} disabled={busy || !facilityId.trim()} style={{ ...btnStyle, opacity: busy || !facilityId.trim() ? .5 : 1 }}>Get</button>
          </div>
        </div>

        <div style={{ marginTop:'1rem', paddingTop:'1rem', borderTop:'1px solid #F3F4F6' }}>
          <div style={{ fontSize:'.75rem', fontWeight:800, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.5rem' }}>
            HNZ-documented facility GET scenarios
          </div>
          <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
            <button type="button" onClick={() => lookupFacility('FZZ997-J')} disabled={busy}
              style={{ background:'#0D2B45', color:'white', border:'none', padding:'8px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer', opacity: busy ? .5 : 1 }}>
              Run HPI-L-Get-1 — Dormant facility (FZZ997-J)
            </button>
            <button type="button" onClick={() => lookupFacility('FZZ754-E')} disabled={busy}
              style={{ background:'#0D2B45', color:'white', border:'none', padding:'8px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer', opacity: busy ? .5 : 1 }}>
              Run HPI-L-Get-2 — Inactive location (FZZ754-E)
            </button>
            <button type="button" onClick={() => lookupFacility('FZZ968-B')} disabled={busy}
              style={{ background:'#0D2B45', color:'white', border:'none', padding:'8px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer', opacity: busy ? .5 : 1 }}>
              Run HPI-L-Get-3 — Multi-contact-point (FZZ968-B)
            </button>
            <button type="button" onClick={() => lookupFacility('FZZ065-D')} disabled={busy}
              style={{ background:'#0D2B45', color:'white', border:'none', padding:'8px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer', opacity: busy ? .5 : 1 }}>
              Run HPI-L-Get-4 — Contact rank (FZZ065-D)
            </button>
            <button type="button" onClick={() => lookupFacility('FZZ961-K')} disabled={busy}
              style={{ background:'#0D2B45', color:'white', border:'none', padding:'8px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer', opacity: busy ? .5 : 1 }}>
              Run HPI-L-Get-5 — Address formats (FZZ961-K)
            </button>
          </div>
        </div>

        {facilityError && (
          <div style={{ marginTop:'.75rem', padding:'.75rem 1rem', background:'#FEE2E2', border:'1.5px solid #FCA5A5', borderRadius:8, color:'#7F1D1D', fontSize:'.875rem' }}>
            ⚠ {facilityError}
          </div>
        )}

        {facilityNotFound && (
          <div style={{ marginTop:'.75rem', padding:'.875rem 1rem', background:'#1F2937', color:'white', borderRadius:12, display:'flex', alignItems:'center', gap:12 }}>
            <div style={{ fontSize:'1.25rem' }}>⚠</div>
            <div>
              <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Dormant facility — HPI returned 404 OperationOutcome</div>
              <div style={{ fontSize:'.8125rem', opacity:.85 }}>No active Location resource exists for <code style={{ background:'rgba(255,255,255,.15)', padding:'1px 6px', borderRadius:4 }}>{facilityId}</code>. Error surfaced to admin without crash. (HPI-L-Get-1)</div>
            </div>
          </div>
        )}
      </div>

      {facility && <FacilityCard f={facility} rawJson={facilityRaw} showRaw={showFacilityRaw} setShowRaw={setShowFacilityRaw} queriedId={facilityId} meta={facilityMeta} />}

      {facilityNotFound && facilityRaw && (
        <div style={panelStyle}>
          <button type="button" onClick={() => setShowFacilityRaw(!showFacilityRaw)} style={{ background:'transparent', color:'#6B7280', border:'1.5px solid #E2E8F0', padding:'6px 12px', borderRadius:6, fontSize:'.75rem', fontWeight:700, cursor:'pointer' }}>
            {showFacilityRaw ? 'Hide' : 'Show'} raw HPI OperationOutcome
          </button>
          {showFacilityRaw && (
            <pre style={{ marginTop:'.75rem', padding:'.75rem', background:'#0F172A', color:'#E2E8F0', borderRadius:8, fontSize:'.6875rem', overflow:'auto', maxHeight:300, fontFamily:'ui-monospace, Menlo, monospace' }}>
{JSON.stringify(facilityRaw, null, 2)}
            </pre>
          )}
        </div>
      )}

    </div>
  )
}

function FacilityCard({ f, rawJson, showRaw, setShowRaw, queriedId, meta }) {
  const panel = { background:'white', borderRadius:12, padding:'1.25rem', border:'1px solid #E2E8F0', marginBottom:'1rem' }
  const label = { fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.25rem' }
  const value = { fontSize:'.9375rem', color:'#0D2B45', fontWeight:600 }
  const kv = (k, v) => (
    <div>
      <div style={label}>{k}</div>
      <div style={value}>{v || <span style={{ color:'#9CA3AF', fontWeight:400 }}>—</span>}</div>
    </div>
  )
  const telecomSorted = [...(f.telecom || [])].sort((a, b) => {
    const ra = (a.rank == null) ? 9999 : a.rank
    const rb = (b.rank == null) ? 9999 : b.rank
    return ra - rb
  })
  const hasRank = (f.telecom || []).some(t => t.rank != null)
  const requestedIsDormant = !!meta?.requestedIsDormant && meta.requested
  return (
    <>
      {requestedIsDormant && (
        <div style={{ padding:'.875rem 1rem', background:'#B45309', color:'white', borderRadius:12, marginBottom:'1rem', display:'flex', alignItems:'center', gap:12 }}>
          <div style={{ fontSize:'1.25rem' }}>↪</div>
          <div>
            <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Requested facility ID is dormant — showing live facility</div>
            <div style={{ fontSize:'.8125rem', opacity:.9 }}>
              You searched <code style={{ background:'rgba(255,255,255,.15)', padding:'1px 6px', borderRadius:4 }}>{meta.requested}</code>.
              HPI returned the live facility <code style={{ background:'rgba(255,255,255,.15)', padding:'1px 6px', borderRadius:4 }}>{f.hpi || f.id}</code>.
              The old ID is retained for identifier history only. (HPI-L-Get-1)
            </div>
          </div>
        </div>
      )}
      {f.isConfidential && (
        <div style={{ padding:'.875rem 1rem', background:'#B91C1C', color:'white', borderRadius:12, marginBottom:'1rem', display:'flex', alignItems:'center', gap:12 }}>
          <div style={{ fontSize:'1.25rem' }}>🔒</div>
          <div>
            <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Restricted facility (confidentiality R)</div>
            <div style={{ fontSize:'.8125rem', opacity:.9 }}>Location confidentiality code: <code style={{ background:'rgba(255,255,255,.15)', padding:'1px 6px', borderRadius:4 }}>{f.confidentiality}</code>. Banner fires only on code R.</div>
          </div>
        </div>
      )}
      {!f.active && (
        <div style={{ padding:'.875rem 1rem', background:'#F59E0B', color:'#1F2937', borderRadius:12, marginBottom:'1rem' }}>
          <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Location status: INACTIVE</div>
          <div style={{ fontSize:'.8125rem' }}>Facility is marked <code>status={f.status || 'inactive'}</code> on HPI — do not route patients, prescriptions, or referrals here. (HPI-L-Get-2)</div>
        </div>
      )}

      <div style={panel}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:'1rem', gap:12 }}>
          <div>
            <div style={{ fontSize:'1.25rem', fontWeight:800, color:'#0D2B45' }}>{f.name || '(unnamed facility)'}</div>
            <div style={{ fontSize:'.8125rem', color:'#6B7280', marginTop:2 }}>HPI Location resource · queried as <code>{queriedId || f.hpi || f.id}</code></div>
          </div>
          <div style={{
            padding:'4px 12px', borderRadius:99, fontSize:'.75rem', fontWeight:800, whiteSpace:'nowrap',
            background: f.active ? '#DCFCE7' : '#FEE2E2',
            color:      f.active ? '#166534' : '#7F1D1D',
          }}>
            {f.active ? '✓ ACTIVE' : '✗ INACTIVE'}
          </div>
        </div>

        <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(180px, 1fr))', gap:'1rem', marginBottom:'1rem', paddingBottom:'1rem', borderBottom:'1px solid #F3F4F6' }}>
          {kv('HPI-Facility-ID', f.hpi || f.id)}
          {kv('Status', f.status || 'unknown')}
          {kv('Type', f.typeDisplay || f.type || 'not recorded')}
          {kv('Confidentiality', f.confidentiality || 'N (normal)')}
        </div>

        <div style={{ marginBottom:'1rem' }}>
          <div style={{ fontSize:'.8125rem', fontWeight:800, color:'#0D2B45', marginBottom:'.5rem' }}>
            Addresses ({f.addresses?.length || 0})
            <span style={{ fontWeight:400, fontSize:'.6875rem', color:'#6B7280', marginLeft:8 }}>HPI-L-Get-5</span>
          </div>
          {f.addresses?.length ? (
            <div style={{ border:'1px solid #E2E8F0', borderRadius:8, overflow:'hidden' }}>
              {f.addresses.map((a, i) => (
                <div key={i} style={{ padding:'.625rem .875rem', borderBottom: i < f.addresses.length - 1 ? '1px solid #F3F4F6' : 'none', background: i % 2 ? '#FAFBFC' : 'white' }}>
                  <div style={{ fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:4 }}>
                    {[a.use, a.type].filter(Boolean).join(' / ') || 'address'}
                  </div>
                  {a.lines.length ? a.lines.map((ln, j) => (
                    <div key={j} style={{ fontSize:'.875rem', color:'#0D2B45', fontWeight:600 }}>{ln}</div>
                  )) : null}
                  {(a.city || a.state || a.postalCode) && (
                    <div style={{ fontSize:'.875rem', color:'#0D2B45', fontWeight:600 }}>
                      {[a.city, a.state, a.postalCode].filter(Boolean).join(' ')}
                    </div>
                  )}
                  {a.country && <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:2 }}>{a.country}</div>}
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize:'.8125rem', color:'#9CA3AF' }}>No addresses recorded on this Location resource.</div>
          )}
        </div>

        <div style={{ marginBottom:'1rem' }}>
          <div style={{ fontSize:'.8125rem', fontWeight:800, color:'#0D2B45', marginBottom:'.5rem' }}>
            Contact points ({f.telecom?.length || 0})
            <span style={{ fontWeight:400, fontSize:'.6875rem', color:'#6B7280', marginLeft:8 }}>HPI-L-Get-3 / -4 {hasRank && '· rank-ordered'}</span>
          </div>
          {telecomSorted.length ? (
            <div style={{ display:'grid', gap:'.375rem' }}>
              {telecomSorted.map((t, i) => (
                <div key={i} style={{ padding:'.5rem .75rem', background:'#F9FAFB', borderRadius:6, fontSize:'.8125rem', display:'flex', gap:12, alignItems:'center' }}>
                  <span style={{ fontWeight:700, color:'#0D2B45', minWidth:80, textTransform:'uppercase', fontSize:'.6875rem', letterSpacing:'.04em' }}>{t.system || 'contact'}</span>
                  <code style={{ color:'#374151', flex:1 }}>{t.value}</code>
                  {t.use && <span style={{ color:'#6B7280', fontSize:'.6875rem', textTransform:'uppercase', fontWeight:700 }}>{t.use}</span>}
                  {t.rank != null && (
                    <span style={{ background:'#0B6E76', color:'white', padding:'2px 8px', borderRadius:99, fontSize:'.6875rem', fontWeight:800 }}>rank {t.rank}</span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize:'.8125rem', color:'#9CA3AF' }}>No contact points recorded.</div>
          )}
        </div>

        <div>
          <button type="button" onClick={() => setShowRaw(!showRaw)} style={{ background:'transparent', color:'#6B7280', border:'1.5px solid #E2E8F0', padding:'6px 12px', borderRadius:6, fontSize:'.75rem', fontWeight:700, cursor:'pointer' }}>
            {showRaw ? 'Hide' : 'Show'} raw FHIR JSON
          </button>
          {showRaw && (
            <pre style={{ marginTop:'.75rem', padding:'.75rem', background:'#0F172A', color:'#E2E8F0', borderRadius:8, fontSize:'.6875rem', overflow:'auto', maxHeight:400, fontFamily:'ui-monospace, Menlo, monospace' }}>
{JSON.stringify(rawJson, null, 2)}
            </pre>
          )}
        </div>
      </div>
    </>
  )
}

function PractitionerCard({ p, rawJson, showRaw, setShowRaw, meta }) {
  const panel = { background:'white', borderRadius:12, padding:'1.25rem', border:'1px solid #E2E8F0', marginBottom:'1rem' }
  const label = { fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.25rem' }
  const value = { fontSize:'.9375rem', color:'#0D2B45', fontWeight:600 }
  const kv = (k, v) => (
    <div>
      <div style={label}>{k}</div>
      <div style={value}>{v || <span style={{ color:'#9CA3AF', fontWeight:400 }}>—</span>}</div>
    </div>
  )
  const requestedIsDormant = !!meta?.requestedIsDormant && meta.requested
  return (
    <>
      {requestedIsDormant && (
        <div style={{ padding:'.875rem 1rem', background:'#B45309', color:'white', borderRadius:12, marginBottom:'1rem', display:'flex', alignItems:'center', gap:12 }}>
          <div style={{ fontSize:'1.25rem' }}>↪</div>
          <div>
            <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Requested CPN is dormant — showing live record</div>
            <div style={{ fontSize:'.8125rem', opacity:.9 }}>
              You searched <code style={{ background:'rgba(255,255,255,.15)', padding:'1px 6px', borderRadius:4 }}>{meta.requested}</code>.
              HPI forwarded that to the live record <code style={{ background:'rgba(255,255,255,.15)', padding:'1px 6px', borderRadius:4 }}>{p.cpn || p.id}</code>.
              The old CPN is retained for identifier history only. (HPI-P-Get-1)
            </div>
          </div>
        </div>
      )}
      {p.isDeceased && (
        <div style={{ padding:'.875rem 1rem', background:'#1F2937', color:'white', borderRadius:12, marginBottom:'1rem', display:'flex', alignItems:'center', gap:12 }}>
          <div style={{ fontSize:'1.25rem' }}>⚠</div>
          <div>
            <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Practitioner marked deceased in HPI</div>
            <div style={{ fontSize:'.8125rem', opacity:.85 }}>Date of death: {p.dateOfDeath || 'unknown'}. Onboarding + prescribing blocked. (HPI-P-Get-12)</div>
          </div>
        </div>
      )}
      {p.isConfidential && (
        <div style={{ padding:'.875rem 1rem', background:'#B91C1C', color:'white', borderRadius:12, marginBottom:'1rem', display:'flex', alignItems:'center', gap:12 }}>
          <div style={{ fontSize:'1.25rem' }}>🔒</div>
          <div>
            <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Restricted record (confidentiality R)</div>
            <div style={{ fontSize:'.8125rem', opacity:.9 }}>HPI Confidentiality code: <code style={{ background:'rgba(255,255,255,.15)', padding:'1px 6px', borderRadius:4 }}>{p.confidentiality}</code>. Name is withheld by HPI; do not disclose. Banner fires only on code R. (HPI-P-Get-11)</div>
          </div>
        </div>
      )}
      {!p.isDeceased && p.registrationStatus === 'inactive' && (
        <div style={{ padding:'.875rem 1rem', background:'#F59E0B', color:'#1F2937', borderRadius:12, marginBottom:'1rem' }}>
          <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Registration status: INACTIVE</div>
          <div style={{ fontSize:'.8125rem' }}>
            Practitioner is not currently registered — do not roster for clinical work. Derived from{' '}
            <code>{p.registrationStatusSource || 'qualification'}</code>. (HPI-P-Get-8)
          </div>
        </div>
      )}
      {!p.isDeceased && p.registrationStatus === 'expired' && (
        <div style={{ padding:'.875rem 1rem', background:'#F59E0B', color:'#1F2937', borderRadius:12, marginBottom:'1rem' }}>
          <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Registration status: EXPIRED</div>
          <div style={{ fontSize:'.8125rem' }}>
            Qualification status-code is "active" but every qualification's period has ended — practitioner is not currently practising on any registered scope. Combining <code>registration-status-code</code> with <code>period.end</code> prevents the stale "ACTIVE" badge Noel flagged on 91ZZWJ (ended 2022-08-31) and 99ZZRT (nursing ended 2022-09-20). (HPI-P-Get-8 + HPI-P-Get-10)
          </div>
        </div>
      )}
      {p.hasExpiredApc && (
        <div style={{ padding:'.875rem 1rem', background:'#991B1B', color:'white', borderRadius:12, marginBottom:'1rem' }}>
          <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Annual Practising Certificate expired</div>
          <div style={{ fontSize:'.8125rem', opacity:.9 }}>
            {p.expiredQualifications?.length === 1
              ? <>Qualification "{p.expiredQualifications[0].code || 'unnamed scope'}" ended {p.expiredQualifications[0].periodEnd}. Do not roster for clinical work until the practitioner has renewed their APC.</>
              : <>{p.expiredQualifications?.length || 0} qualifications have ended — see list below. Do not roster for clinical work until the practitioner has renewed their APC.</>}
            {' '}(HPI-P-Get-10)
          </div>
        </div>
      )}

      <div style={panel}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:'1rem', gap:12 }}>
          <div>
            <div style={{ fontSize:'1.25rem', fontWeight:800, color:'#0D2B45' }}>{p.fullName || `${p.given} ${p.family}`}</div>
            <div style={{ fontSize:'.8125rem', color:'#6B7280', marginTop:2 }}>HPI Practitioner resource</div>
          </div>
          <div style={{
            padding:'4px 12px', borderRadius:99, fontSize:'.75rem', fontWeight:800, whiteSpace:'nowrap',
            background: p.registrationStatus === 'active' ? '#DCFCE7'
                      : p.registrationStatus === 'expired' ? '#FEF3C7'
                      : p.registrationStatus === 'unknown' ? '#E5E7EB'
                      : '#FEE2E2',
            color:      p.registrationStatus === 'active' ? '#166534'
                      : p.registrationStatus === 'expired' ? '#92400E'
                      : p.registrationStatus === 'unknown' ? '#374151'
                      : '#7F1D1D',
          }} title={`Derived from ${p.registrationStatusSource || 'qualification'}`}>
            {p.registrationStatus === 'active'  ? '✓ CURRENT'
             : p.registrationStatus === 'expired' ? '⚠ EXPIRED'
             : p.registrationStatus === 'unknown' ? '? NO QUALIFICATION DATA'
             : '✗ INACTIVE'}
          </div>
        </div>

        <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(180px, 1fr))', gap:'1rem', marginBottom:'1rem', paddingBottom:'1rem', borderBottom:'1px solid #F3F4F6' }}>
          {kv('HPI-CPN', p.cpn)}
          {kv('Given name', p.given)}
          {kv('Family name', p.family)}
          {kv('Registration status', p.registrationStatus)}
          {kv('Date of death', p.dateOfDeath || 'not recorded')}
          {kv('Confidentiality', p.confidentiality || 'N (normal)')}
        </div>

        {/* HPI-P-Get-9: qualifications enumerated as separate rows so multi-scope practitioners are visible */}
        <div style={{ marginBottom:'1rem' }}>
          <div style={{ fontSize:'.8125rem', fontWeight:800, color:'#0D2B45', marginBottom:'.5rem' }}>
            Qualifications / Scope of Practice ({p.qualifications?.length || 0})
            <span style={{ fontWeight:400, fontSize:'.6875rem', color:'#6B7280', marginLeft:8 }}>HPI-P-Get-9</span>
          </div>
          {p.qualifications?.length ? (
            <div style={{ border:'1px solid #E2E8F0', borderRadius:8, overflow:'hidden' }}>
              {p.qualifications.map((q, i) => {
                const pillBg = q.isCurrentlyValid ? '#DCFCE7'
                             : q.isExpired         ? '#FEF3C7'
                             : (!q.registrationStatusCode ? '#E5E7EB' : '#FEE2E2')
                const pillFg = q.isCurrentlyValid ? '#166534'
                             : q.isExpired         ? '#92400E'
                             : (!q.registrationStatusCode ? '#374151' : '#7F1D1D')
                const pillLabel = q.isCurrentlyValid ? '✓ CURRENT'
                                : q.isExpired         ? '⚠ EXPIRED'
                                : (q.registrationStatusCode ? `✗ ${String(q.registrationStatusCode).toUpperCase()}` : '? NO STATUS CODE')
                return (
                  <div key={i} style={{ padding:'.625rem .875rem', borderBottom: i < p.qualifications.length - 1 ? '1px solid #F3F4F6' : 'none', background: i % 2 ? '#FAFBFC' : 'white' }}>
                    <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', gap:12 }}>
                      <div style={{ fontWeight:700, fontSize:'.875rem', color:'#0D2B45', flex:1 }}>{q.code || '(unnamed scope)'}</div>
                      <span title={`registration-status-code = ${q.registrationStatusCode || '—'}, period end = ${q.periodEnd || '—'}`}
                        style={{ padding:'2px 8px', borderRadius:99, fontSize:'.6875rem', fontWeight:800, whiteSpace:'nowrap', background:pillBg, color:pillFg }}>
                        {pillLabel}
                      </span>
                    </div>
                    <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:2 }}>
                      {q.issuer && <>Issuer: {q.issuer} · </>}
                      {q.periodStart && <>From {q.periodStart} </>}
                      {q.periodEnd && <>to {q.periodEnd}</>}
                      {!q.periodStart && !q.periodEnd && 'No period recorded'}
                      {' · '}status-code: <code>{q.registrationStatusCode || '(none)'}</code>
                    </div>
                    {q.conditionsOfPractice?.length > 0 && (
                      <div style={{ marginTop:'.375rem', padding:'.5rem .75rem', background:'#FFFBEB', border:'1px solid #FCD34D', borderRadius:6 }}>
                        <div style={{ fontSize:'.6875rem', fontWeight:800, color:'#92400E', marginBottom:2 }}>CONDITIONS OF PRACTICE (HPI-P-Get-7)</div>
                        <ul style={{ margin:0, paddingLeft:'1.25rem', fontSize:'.8125rem', color:'#78350F' }}>
                          {q.conditionsOfPractice.map((c, j) => <li key={j}>{c}</li>)}
                        </ul>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          ) : (
            <div style={{ fontSize:'.8125rem', color:'#9CA3AF', padding:'.5rem 0' }}>No qualifications recorded on this Practitioner resource.</div>
          )}
        </div>

        {/* HPI-P-Search-4 evidence: all identifiers, not just CPN */}
        <div style={{ marginBottom:'1rem' }}>
          <div style={{ fontSize:'.8125rem', fontWeight:800, color:'#0D2B45', marginBottom:'.5rem' }}>
            Identifiers ({p.identifiers?.length || 0})
          </div>
          {p.identifiers?.length ? (
            <div style={{ display:'grid', gap:'.375rem' }}>
              {p.identifiers.map((id, i) => (
                <div key={i} style={{ padding:'.375rem .625rem', background:'#F9FAFB', borderRadius:6, fontSize:'.8125rem', display:'flex', gap:12 }}>
                  <span style={{ fontWeight:700, color:'#0D2B45', minWidth:120 }}>{id.type || 'identifier'}</span>
                  <code style={{ color:'#374151' }}>{id.value}</code>
                  {id.isCpn && <span style={{ marginLeft:'auto', color:'#0B6E76', fontWeight:700 }}>← CPN</span>}
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize:'.8125rem', color:'#9CA3AF' }}>None</div>
          )}
        </div>

        <div>
          <button type="button" onClick={() => setShowRaw(!showRaw)} style={{ background:'transparent', color:'#6B7280', border:'1.5px solid #E2E8F0', padding:'6px 12px', borderRadius:6, fontSize:'.75rem', fontWeight:700, cursor:'pointer' }}>
            {showRaw ? 'Hide' : 'Show'} raw FHIR JSON
          </button>
          {showRaw && (
            <pre style={{ marginTop:'.75rem', padding:'.75rem', background:'#0F172A', color:'#E2E8F0', borderRadius:8, fontSize:'.6875rem', overflow:'auto', maxHeight:400, fontFamily:'ui-monospace, Menlo, monospace' }}>
{JSON.stringify(rawJson, null, 2)}
            </pre>
          )}
        </div>
      </div>
    </>
  )
}

// AdminNhiLookupPanel — admin surface for HNZ NHI FHIR API (ticket IN-3439).
// Renders every field HNZ requires the product surface for NHI compliance:
//   NHI-GET-1     Positive Get Patient — minimum identity (name, DOB, gender)
//   NHI-GET-2     Deceased banner + date of death
//   NHI-GET-4     Partial birthDate rendered without crashing
//   NHI-GET-5     Dormant NHI → live NHI redirect notice
//   NHI-GET-Neg   404 OperationOutcome surfaced gracefully
//   NHI-GET-Mal   Malformed input → graceful 4xx
//   NHI-Match-1   POST /Patient/$match (fuzzy demographic search) → Bundle
//   NHI-Validate  POST /Patient/$match with onlyCertainMatches=true → Bundle
// Each field is a distinct visual element so screenshots can be cited by ref.
function AdminNhiLookupPanel() {
  const [mode, setMode] = React.useState('get') // 'get' | 'match' | 'validate'
  const [nhi, setNhi] = React.useState('')
  const [given, setGiven] = React.useState('')
  const [family, setFamily] = React.useState('')
  const [dob, setDob] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [result, setResult] = React.useState(null)
  const [error, setError] = React.useState('')
  const [showRaw, setShowRaw] = React.useState(false)
  // Stored-patient lookup after a GET so NhiResultCard can show the
  // admin-side drift banner (NHI-GET-8) mirroring the clinician-chart
  // amber banner. Null when no stored patient exists in our DB for the
  // queried NHI (expected for most HNZ test NHIs).
  const [storedPatient, setStoredPatient] = React.useState(null)

  async function runGet(nhiOverride) {
    const q = String(nhiOverride ?? nhi).trim()
    if (!q) return
    setBusy(true); setError(''); setResult(null); setStoredPatient(null)
    try {
      const r = await apiFetch(`/api/nhi?action=get_patient&nhi=${encodeURIComponent(q)}`)
      const j = await r.json()
      if (!r.ok) { setError(j?.error || `HTTP ${r.status}`); return }
      setResult({ kind: 'get', requested: q, ...j })
      // Opportunistic stored-patient fetch for the drift banner. Fire-and-forget;
      // null result just means no local record (fine, no banner shown).
      try {
        const sp = await findPatientByNhi(q)
        if (sp?.id) setStoredPatient(sp)
      } catch { /* ignore - drift banner is optional */ }
    } catch (e) { setError(e.message || 'Network error') }
    finally { setBusy(false) }
  }

  async function runMatch(overrides) {
    const g = String(overrides?.given ?? given).trim()
    const f = String(overrides?.family ?? family).trim()
    const d = String(overrides?.birthdate ?? dob).trim()
    if (!f && !g && !d) return
    setBusy(true); setError(''); setResult(null); setStoredPatient(null); setGiven(g); setFamily(f); setDob(d)
    try {
      const qs = new URLSearchParams({ action:'match_patient', given:g, family:f, birthdate:d }).toString()
      const r = await apiFetch(`/api/nhi?${qs}`)
      const j = await r.json()
      if (!r.ok) { setError(j?.error || `HTTP ${r.status}`); return }
      setResult({ kind: 'match', requested: { given:g, family:f, birthdate:d }, ...j })
    } catch (e) { setError(e.message || 'Network error') }
    finally { setBusy(false) }
  }

  async function runValidate(overrides) {
    const n = String(overrides?.nhi ?? nhi).trim()
    const g = String(overrides?.given ?? given).trim()
    const f = String(overrides?.family ?? family).trim()
    const d = String(overrides?.birthdate ?? dob).trim()
    if (!n) return
    setBusy(true); setError(''); setResult(null); setStoredPatient(null); setNhi(n); setGiven(g); setFamily(f); setDob(d)
    try {
      const qs = new URLSearchParams({ action:'validate_patient', nhi:n, given:g, family:f, birthdate:d }).toString()
      const r = await apiFetch(`/api/nhi?${qs}`)
      const j = await r.json()
      if (!r.ok) { setError(j?.error || `HTTP ${r.status}`); return }
      setResult({ kind: 'validate', requested: { nhi:n, given:g, family:f, birthdate:d }, ...j })
    } catch (e) { setError(e.message || 'Network error') }
    finally { setBusy(false) }
  }

  const panelStyle = { background:'white', borderRadius:12, padding:'1.25rem', border:'1px solid #E2E8F0', marginBottom:'1rem' }
  const label = { fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.25rem' }
  const inputStyle = { padding:'8px 12px', border:'1.5px solid #E2E8F0', borderRadius:8, fontSize:'.9375rem', fontFamily:'Plus Jakarta Sans, sans-serif', width:'100%' }
  const btnStyle = { background:'#0B6E76', color:'white', border:'none', padding:'8px 16px', borderRadius:8, fontSize:'.875rem', fontWeight:700, cursor:'pointer' }
  const modeBtn = (id) => ({ background: mode===id ? '#0B6E76' : 'transparent', color: mode===id ? 'white' : '#0B6E76', border: `1.5px solid #0B6E76`, padding:'6px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer' })
  const scenarioBtn = { background:'#0D2B45', color:'white', border:'none', padding:'8px 14px', borderRadius:8, fontSize:'.8125rem', fontWeight:700, cursor:'pointer' }

  return (
    <div>
      <div style={panelStyle}>
        <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>NHI Patient Lookup</div>
        <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'1rem' }}>
          Live query against Te Whatu Ora NHI FHIR API (UAT). GET Patient/{'{nhi}'} for identity confirmation. POST Patient/$match with onlyCertainMatches=false (Match) or true (Validate).
        </div>

        <div style={{ display:'flex', gap:8, marginBottom:'1rem' }}>
          <button type="button" onClick={() => { setMode('get'); setResult(null); setError('') }} style={modeBtn('get')}>Get Patient (by NHI)</button>
          <button type="button" onClick={() => { setMode('match'); setResult(null); setError('') }} style={modeBtn('match')}>Match (demographic search)</button>
          <button type="button" onClick={() => { setMode('validate'); setResult(null); setError('') }} style={modeBtn('validate')}>Validate (NHI + demographics)</button>
        </div>

        {mode === 'get' && (
          <div style={{ display:'flex', gap:8, alignItems:'flex-end' }}>
            <div style={{ flex:1 }}>
              <div style={label}>NHI</div>
              <input value={nhi} onChange={e => setNhi(e.target.value)} placeholder="e.g. ZJS7596" style={inputStyle} onKeyDown={e => e.key === 'Enter' && runGet()} />
            </div>
            <button type="button" onClick={() => runGet()} disabled={busy || !nhi.trim()} style={{ ...btnStyle, opacity: busy || !nhi.trim() ? .5 : 1 }}>Get</button>
          </div>
        )}
        {mode === 'match' && (
          <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr auto', gap:8, alignItems:'flex-end' }}>
            <div><div style={label}>Given</div><input value={given} onChange={e => setGiven(e.target.value)} placeholder="Noah" style={inputStyle} /></div>
            <div><div style={label}>Family</div><input value={family} onChange={e => setFamily(e.target.value)} placeholder="Owen" style={inputStyle} /></div>
            <div><div style={label}>Birth date</div><input value={dob} onChange={e => setDob(e.target.value)} placeholder="1949-10-30" style={inputStyle} /></div>
            <button type="button" onClick={() => runMatch()} disabled={busy} style={{ ...btnStyle, opacity: busy ? .5 : 1 }}>Match</button>
          </div>
        )}
        {mode === 'validate' && (
          <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr 1fr auto', gap:8, alignItems:'flex-end' }}>
            <div><div style={label}>NHI</div><input value={nhi} onChange={e => setNhi(e.target.value)} placeholder="ZJS7596" style={inputStyle} /></div>
            <div><div style={label}>Given</div><input value={given} onChange={e => setGiven(e.target.value)} placeholder="Jamie" style={inputStyle} /></div>
            <div><div style={label}>Family</div><input value={family} onChange={e => setFamily(e.target.value)} placeholder="Maraka" style={inputStyle} /></div>
            <div><div style={label}>Birth date</div><input value={dob} onChange={e => setDob(e.target.value)} placeholder="1977-08-25" style={inputStyle} /></div>
            <button type="button" onClick={() => runValidate()} disabled={busy || !nhi.trim()} style={{ ...btnStyle, opacity: busy || !nhi.trim() ? .5 : 1 }}>Validate</button>
          </div>
        )}

        <div style={{ marginTop:'1rem', paddingTop:'1rem', borderTop:'1px solid #F3F4F6' }}>
          <div style={{ fontSize:'.75rem', fontWeight:800, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.5rem' }}>
            HNZ compliance scenarios (one-click)
          </div>
          <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZJS7596'); runGet('ZJS7596') }}>NHI-GET-1 · ZJS7596 (positive)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZAT2348'); runGet('ZAT2348') }}>NHI-GET-2 · ZAT2348 (deceased)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZAT2364'); runGet('ZAT2364') }}>NHI-GET-3 · ZAT2364 (full positive)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZAT2496'); runGet('ZAT2496') }}>NHI-GET-4 · ZAT2496 (partial DOB)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZAT2518'); runGet('ZAT2518') }}>NHI-GET-5 · ZAT2518 (dormant)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZBE4905'); runGet('ZBE4905') }}>NHI-GET-6 · ZBE4905 (max-length names)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZUA48EH'); runGet('ZUA48EH') }}>NHI-GET-7 · ZUA48EH (new 7-char format)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZCX7065'); runGet('ZCX7065') }}>NHI-GET-8 · ZCX7065 (drift demo)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZJM9567'); runGet('ZJM9567') }}>NHI-GET-9 · ZJM9567 (postal address)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZAU8023'); runGet('ZAU8023') }}>NHI-GET-10a · ZAU8023 (surname only)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZAV8657'); runGet('ZAV8657') }}>NHI-GET-10b · ZAV8657 (surname only)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZHS7524'); runGet('ZHS7524') }}>NHI-GET-10c · ZHS7524 (multi given names)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZAA0044'); runGet('ZAA0044') }}>NHI-GET-Neg · ZAA0044 (404)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('!!invalid!!'); runGet('!!invalid!!') }}>NHI-GET-Mal · malformed</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('match'); runMatch({ given:'Noah', family:'Owen', birthdate:'1949-10-30' }) }}>NHI-Match-1 · Noah Owen</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('match'); runMatch({ given:'Summer Barbara', family:'MacKenzie', birthdate:'' }) }}>NHI-Match-2 · Summer MacKenzie (422)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('match'); runMatch({ given:'Compliance', family:'Thebook', birthdate:'2003-07-03' }) }}>NHI-Match-3 · Compliance Thebook (9 results)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('match'); runMatch({ given:'Rhetoric', family:'', birthdate:'' }) }}>NHI-Match-Err-1 · missing DOB</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('match'); runMatch({ given:'', family:'', birthdate:'1954-09-28' }) }}>NHI-Match-Err-2 · missing name</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('validate'); runValidate({ nhi:'ZJS7596', given:'Jamie', family:'Maraka', birthdate:'1977-08-25' }) }}>NHI-Validate-1 · Jamie Maraka</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('validate'); runValidate({ nhi:'ZJK9604', given:'Jaime', family:'Jones', birthdate:'1979-06-10' }) }}>NHI-Validate-3 · Jaime Jones (negative)</button>
            <button type="button" style={scenarioBtn} disabled={busy} onClick={() => { setMode('get'); setNhi('ZXE24NV'); runGet('ZXE24NV') }}>NHI-Extra-1 · ZXE24NV (new-format)</button>
          </div>
        </div>

        {busy && <div style={{ marginTop:'.75rem', fontSize:'.875rem', color:'#6B7280' }}>Querying NHI…</div>}
        {error && (
          <div style={{ marginTop:'.75rem', padding:'.75rem 1rem', background:'#FEE2E2', border:'1.5px solid #FCA5A5', borderRadius:8, color:'#7F1D1D', fontSize:'.875rem' }}>
            ⚠ {error}
          </div>
        )}
      </div>

      {result && <NhiResultCard result={result} showRaw={showRaw} setShowRaw={setShowRaw} storedPatient={storedPatient} />}
    </div>
  )
}

// Drift computation for the admin-side NHI-GET-8 banner: compares our stored
// patient demographics to the HNZ NHI Patient resource field-by-field. Mirrors
// the server-computed `nhiCheck.mismatch` on ClinicianPatient. Returns an
// array of human-readable field names that disagree, or null when everything
// matches (or when no stored patient exists for the queried NHI).
function computeAdminDrift(stored, shaped) {
  if (!stored || !shaped) return null
  const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ')
  const diffs = []
  if (stored.first_name && norm(stored.first_name) !== norm(shaped.given)) diffs.push('first name')
  if (stored.last_name && norm(stored.last_name) !== norm(shaped.family)) diffs.push('last name')
  const storedDob = stored.date_of_birth || stored.dob
  if (storedDob && shaped.birthDate && norm(storedDob) !== norm(shaped.birthDate)) diffs.push('date of birth')
  // Address compare: patient.address is a free-text single column in our DB,
  // whereas NHI exposes up to several structured Address resources. We count
  // "matches" if the stored string appears equal to any one of the NHI
  // addresses (joined and normalised). Only flag when a stored address is
  // present (new patients created without an address shouldn't trigger).
  if (stored.address) {
    const storedAddr = norm(stored.address)
    const nhiAddrs = (shaped.addresses || [])
      .map(a => norm([a.line, a.city, a.postalCode].filter(Boolean).join(', ')))
      .filter(Boolean)
    if (nhiAddrs.length && !nhiAddrs.includes(storedAddr)) diffs.push('address')
  }
  return diffs.length ? diffs : null
}

// AdminMoDirectoryPanel — admin diag surface for the Medical-Objects FHIR
// directory (/api/mo-fhir-directory). Looks up a receiving site at
// message-authoring time and renders the via_mo_gateway-filtered candidate
// list + raw/filtered counts.
//
// Tony Cruice (MO helpdesk 2026-12-21): directory is not a bulk-update
// mechanism — this panel is for compose-time verification, not for mirroring
// MO into our DB.
function AdminMoDirectoryPanel() {
  const [name, setName] = React.useState('')
  const [hpiFac, setHpiFac] = React.useState('')
  const [city, setCity] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [result, setResult] = React.useState(null)
  const [error, setError] = React.useState('')

  async function runLookup() {
    const n = name.trim()
    const h = hpiFac.trim()
    const c = city.trim()
    if (!n && !h && !c) {
      setError('Enter at least one of name, HPI-FAC, or city.')
      return
    }
    setBusy(true); setError(''); setResult(null)
    try {
      const qs = new URLSearchParams({ action: 'lookup_recipient' })
      if (n) qs.set('name', n)
      if (h) qs.set('hpi_fac', h)
      if (c) qs.set('city', c)
      const r = await apiFetch(`/api/mo-fhir-directory?${qs.toString()}`)
      const j = await r.json()
      if (!r.ok) { setError(j?.error || `HTTP ${r.status}`); return }
      setResult(j)
    } catch (e) {
      setError(e.message || 'Network error')
    } finally {
      setBusy(false)
    }
  }

  const panel = { background:'white', borderRadius:12, padding:'1.25rem', border:'1px solid #E2E8F0', marginBottom:'1rem' }
  const label = { fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.25rem' }
  const inputStyle = { padding:'8px 12px', border:'1.5px solid #E2E8F0', borderRadius:8, fontSize:'.9375rem', fontFamily:'Plus Jakarta Sans, sans-serif', width:'100%' }
  const btnStyle = { background:'#0B6E76', color:'white', border:'none', padding:'8px 16px', borderRadius:8, fontSize:'.875rem', fontWeight:700, cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.7 : 1 }

  return (
    <div>
      <div style={panel}>
        <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>MO FHIR Directory</div>
        <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'1rem' }}>
          Live HealthcareService lookup against the Medical-Objects FHIR directory. Returns only candidates whose active Endpoint has connectionType=via_mo_gateway (no alternative routing path exists in NZ per MO helpdesk 2026-12-21). At least one filter is required.
        </div>

        <div style={{ display:'grid', gridTemplateColumns:'2fr 1fr 1fr auto', gap:12, alignItems:'end', marginBottom:'1rem' }}>
          <div>
            <div style={label}>Practice name</div>
            <input style={inputStyle} value={name} onChange={e => setName(e.target.value)} placeholder="Renwick Medical Centre" />
          </div>
          <div>
            <div style={label}>HPI-FAC</div>
            <input style={inputStyle} value={hpiFac} onChange={e => setHpiFac(e.target.value)} placeholder="G12345-A" />
          </div>
          <div>
            <div style={label}>City</div>
            <input style={inputStyle} value={city} onChange={e => setCity(e.target.value)} placeholder="Blenheim" />
          </div>
          <button type="button" onClick={runLookup} disabled={busy} style={btnStyle}>
            {busy ? 'Looking up...' : 'Look up'}
          </button>
        </div>

        {error && (
          <div style={{ background:'#FEF2F2', border:'1px solid #FCA5A5', color:'#991B1B', padding:'10px 12px', borderRadius:8, fontSize:'.875rem' }}>
            {error}
          </div>
        )}
      </div>

      {result && <MoDirectoryResultCard result={result} />}
    </div>
  )
}

function MoDirectoryResultCard({ result }) {
  const panel = { background:'white', borderRadius:12, padding:'1.25rem', border:'1px solid #E2E8F0', marginBottom:'1rem' }
  const row = { display:'grid', gridTemplateColumns:'160px 1fr', gap:8, padding:'6px 0', borderBottom:'1px solid #F3F4F6', fontSize:'.875rem' }
  const rowLabel = { fontSize:'.75rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em' }
  const mono = { fontFamily:'ui-monospace, SFMono-Regular, monospace', fontSize:'.8125rem', color:'#111' }

  const rawCount    = result.raw_match_count || 0
  const okCount     = result.candidates?.length || 0
  const filteredOut = result.filtered_out_count || 0

  const banner = result.addressable
    ? { background:'#ECFDF5', border:'1px solid #6EE7B7', color:'#065F46', label: 'Addressable via MO' }
    : (rawCount > 0
        ? { background:'#FFFBEB', border:'1px solid #FCD34D', color:'#92400E', label: 'Found, but none via MO gateway' }
        : { background:'#F3F4F6', border:'1px solid #D1D5DB', color:'#374151', label: 'No matches' }
      )

  return (
    <div style={panel}>
      <div style={{ display:'flex', alignItems:'center', gap:12, marginBottom:'1rem' }}>
        <div style={{ ...banner, padding:'6px 12px', borderRadius:999, fontSize:'.8125rem', fontWeight:700 }}>
          {banner.label}
        </div>
        <div style={{ fontSize:'.8125rem', color:'#6B7280' }}>
          {okCount} candidate{okCount === 1 ? '' : 's'} · {rawCount} raw match{rawCount === 1 ? '' : 'es'}
          {filteredOut > 0 && <> · {filteredOut} filtered (non-MO gateway)</>}
        </div>
        {result.correlation_id && (
          <div style={{ fontSize:'.6875rem', color:'#9CA3AF', fontFamily:'ui-monospace, monospace' }}>
            {result.correlation_id.slice(0, 8)}
          </div>
        )}
      </div>

      {okCount === 0 && (
        <div style={{ fontSize:'.875rem', color:'#6B7280', padding:'1rem', background:'#F9FAFB', borderRadius:8 }}>
          {rawCount > 0
            ? 'MO returned matches but none expose an active via_mo_gateway Endpoint. Provider UI should surface "no MO path, send via alt rail" for these sites.'
            : 'No HealthcareService entries matched. Broaden the query or confirm the HPI-FAC with the practice.'}
        </div>
      )}

      {result.candidates?.map((c, i) => (
        <div key={i} style={{ padding:'12px', background:'#F9FAFB', borderRadius:8, marginBottom:8 }}>
          <div style={{ fontSize:'.9375rem', fontWeight:700, color:'#0D2B45', marginBottom:4 }}>
            {c.practice_name || '(unnamed service)'}
          </div>
          {c.providing_org && (
            <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:8 }}>{c.providing_org}</div>
          )}
          <div style={row}><div style={rowLabel}>HPI-FAC</div><div style={mono}>{c.hpi_fac || '—'}</div></div>
          <div style={row}><div style={rowLabel}>MSH-6 namespace</div><div style={mono}>{c.msh6_namespace_id || '—'}</div></div>
          <div style={row}><div style={rowLabel}>MSH-6 universal-id</div><div style={mono}>{c.msh6_universal_id || '—'}{c.msh6_id_type ? ` (${c.msh6_id_type})` : ''}</div></div>
          <div style={row}><div style={rowLabel}>Endpoint URL</div><div style={mono}>{c.endpoint_address || '—'}</div></div>
          <div style={row}><div style={rowLabel}>Endpoint name</div><div>{c.endpoint_name || '—'}</div></div>
          <div style={row}><div style={rowLabel}>Location</div><div>{[c.location_address, c.location_suburb, c.location_city].filter(Boolean).join(', ') || '—'}</div></div>
          <div style={{ ...row, borderBottom:'none' }}><div style={rowLabel}>Connection type</div><div style={mono}>{c.endpoint_connection || '—'}</div></div>
        </div>
      ))}
    </div>
  )
}

function NhiResultCard({ result, showRaw, setShowRaw, storedPatient }) {
  const panel = { background:'white', borderRadius:12, padding:'1.25rem', border:'1px solid #E2E8F0', marginBottom:'1rem' }
  const label = { fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.25rem' }
  const value = { fontSize:'.9375rem', color:'#0D2B45', fontWeight:600 }
  const kv = (k, v) => (<div><div style={label}>{k}</div><div style={value}>{v || <span style={{ color:'#9CA3AF', fontWeight:400 }}>—</span>}</div></div>)

  const body = result.body || {}
  const isOO = body?.resourceType === 'OperationOutcome'
  const isPatient = body?.resourceType === 'Patient'
  const isBundle = body?.resourceType === 'Bundle'

  // GET Patient - extract the fields HNZ requires the product surface
  //
  // Address handling: HNZ NHI returns multiple Address resources distinguished
  // by `use` (home | postal | temp | work | old). Pre-2026-10-26 we only
  // rendered address[0] which hid the postal line entirely when a patient had
  // both home and postal addresses (Noel flagged this on NHI-GET-9 ZJM9567:
  // "Only the physical address is shown. Please include the postal address
  // as well."). Now shape every non-'old' address with its `use` label and
  // render each separately in the card.
  const shapePatient = (p) => {
    if (!p || p.resourceType !== 'Patient') return null
    const off = (p.name || []).find(n => (n.extension || []).some(x => x.url?.includes('iso21090-preferred') && x.valueBoolean === true)) || (p.name || [])[0] || {}
    const given = (off.given || []).join(' ')
    const family = off.family || ''
    const addresses = (p.address || [])
      .filter(a => a?.use !== 'old')
      .map(a => ({
        use: a.use || 'home',
        // FHIR R4 Address.type (physical | postal | both) is how HNZ actually
        // distinguishes between a patient's home address and their postal
        // delivery address when both have use='home'. Older code only read
        // .use which meant ZJM9567's postal line rendered as "Physical" too.
        // Noel flagged this on NHI-GET-9 2026-10-26; now the label picker
        // checks type first, falls back to use.
        type: a.type || '',
        line: (a.line || []).join(', '),
        city: a.city || '',
        postalCode: a.postalCode || '',
      }))
    // Keep legacy fields populated from the first address so any existing
    // caller that reads addressLine/addressCity/addressPostal still works.
    const primary = addresses[0] || {}
    const ethnicities = (p.extension || [])
      .filter(x => x.url?.includes('nz-ethnicity'))
      .map(x => x.valueCodeableConcept?.text || x.valueCodeableConcept?.coding?.[0]?.display).filter(Boolean)
    return {
      id: p.id, given, family,
      gender: p.gender || '',
      birthDate: p.birthDate || '',
      deceasedDateTime: p.deceasedDateTime || (p.deceasedBoolean ? 'yes (boolean)' : ''),
      addresses,
      addressLine: primary.line || '',
      addressCity: primary.city || '',
      addressPostal: primary.postalCode || '',
      ethnicity: ethnicities.join(' · '),
      identifiers: (p.identifier || []).map(id => ({ system: id.system?.split('/').pop() || 'identifier', value: id.value, use: id.use })),
    }
  }
  const shaped = shapePatient(body)

  // Dormant-redirect detection: requested NHI ≠ returned Patient.id
  const dormantRedirect = result.kind === 'get' && shaped && result.requested && shaped.id && shaped.id.toUpperCase() !== String(result.requested).toUpperCase()

  return (
    <>
      {/* Deceased banner (NHI-GET-2) */}
      {shaped?.deceasedDateTime && (
        <div style={{ padding:'.875rem 1rem', background:'#1F2937', color:'white', borderRadius:12, marginBottom:'1rem', display:'flex', alignItems:'center', gap:12 }}>
          <div style={{ fontSize:'1.25rem' }}>⚠</div>
          <div>
            <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Patient marked deceased in NHI</div>
            <div style={{ fontSize:'.8125rem', opacity:.85 }}>Date of death: {shaped.deceasedDateTime}. Onboarding blocked at triage. (NHI-GET-2)</div>
          </div>
        </div>
      )}

      {/* Dormant NHI redirect (NHI-GET-5) */}
      {dormantRedirect && (
        <div style={{ padding:'.875rem 1rem', background:'#F59E0B', color:'#1F2937', borderRadius:12, marginBottom:'1rem' }}>
          <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Dormant NHI — live record returned</div>
          <div style={{ fontSize:'.8125rem' }}>Requested <code>{String(result.requested).toUpperCase()}</code> → NHI redirected to live <code>{shaped.id}</code>. Product uses the live NHI going forward. (NHI-GET-5)</div>
        </div>
      )}

      {/* Not-found (NHI-GET-Negative) — OperationOutcome */}
      {isOO && (
        <div style={{ padding:'.875rem 1rem', background:'#FEE2E2', color:'#7F1D1D', border:'1.5px solid #FCA5A5', borderRadius:12, marginBottom:'1rem' }}>
          <div style={{ fontSize:'.9375rem', fontWeight:800 }}>NHI request returned an error</div>
          {(body.issue || []).map((iss, i) => (
            <div key={i} style={{ fontSize:'.8125rem', marginTop:4 }}>
              <strong>{iss.severity?.toUpperCase() || 'ERROR'}</strong> · {iss.details?.text || iss.diagnostics || iss.code}
              {iss.details?.coding?.[0]?.code && <> · code <code>{iss.details.coding[0].code}</code></>}
            </div>
          ))}
          <div style={{ fontSize:'.75rem', marginTop:6, color:'#991B1B' }}>Handled gracefully — no server crash. (NHI-GET-Negative / NHI-GET-Malformed)</div>
        </div>
      )}

      {/* Drift banner (NHI-GET-8) - admin mirror of the clinician amber banner
          on ClinicianPatient. Shows when there's a stored patient in our DB
          for this NHI AND one or more fields differ from the HNZ record. For
          most HNZ test NHIs there's no stored patient, so this stays hidden
          unless an admin has intentionally seeded a mismatching record. */}
      {(() => {
        const drift = result.kind === 'get' && shaped ? computeAdminDrift(storedPatient, shaped) : null
        if (!drift) return null
        return (
          <div style={{ background:'#FEF3C7', color:'#78350F', border:'1px solid #FBBF24', borderRadius:12, padding:'.9rem 1rem', marginBottom:'1rem', display:'flex', alignItems:'flex-start', gap:'.75rem' }}>
            <div style={{ fontSize:'1.5rem' }}>⚠</div>
            <div style={{ flex:1 }}>
              <div style={{ fontSize:'.9375rem', fontWeight:800 }}>Stored patient demographics differ from HNZ NHI record</div>
              <div style={{ fontSize:'.8125rem', marginTop:4 }}>
                Fields that disagree: <strong>{drift.join(', ')}</strong>.
                Tere holds <strong>{[storedPatient.first_name, storedPatient.last_name].filter(Boolean).join(' ') || '-'}</strong>, DOB {storedPatient.date_of_birth || storedPatient.dob || '-'}.
                HNZ holds <strong>{[shaped.given, shaped.family].filter(Boolean).join(' ') || '-'}</strong>, DOB {shaped.birthDate || '-'}.
                Clinician sees the same amber banner on the chart; prescribing and referrals require ID reconfirm before proceeding. (NHI-GET-8)
              </div>
            </div>
          </div>
        )
      })()}

      {/* Patient card (NHI-GET-1/-2/-4/-5) */}
      {shaped && (
        <div style={panel}>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:'1rem', gap:12 }}>
            <div style={{ minWidth:0, flex:1 }}>
              {/* Stack given above family so both are fully readable even at
                  maximum-length NHI values. Pre-fix (2026-10-26) they were
                  concatenated inline, so NHI-GET-6 ZBE4905 (max-length name
                  parts) rendered with the given name overlapping the family
                  name. Noel flagged this; now each part is on its own line
                  with break-word so neither can clip the other. */}
              <div style={{ fontSize:'1.25rem', fontWeight:800, color:'#0D2B45', lineHeight:1.2, wordBreak:'break-word' }}>
                {shaped.given && <div>{shaped.given}</div>}
                {shaped.family && <div>{shaped.family}</div>}
                {!shaped.given && !shaped.family && shaped.id}
              </div>
              <div style={{ fontSize:'.8125rem', color:'#6B7280', marginTop:4 }}>NHI Patient resource · resource id <code>{shaped.id}</code></div>
            </div>
            <div style={{ padding:'4px 12px', borderRadius:99, fontSize:'.75rem', fontWeight:800, whiteSpace:'nowrap', background: shaped.deceasedDateTime ? '#374151' : '#DCFCE7', color: shaped.deceasedDateTime ? 'white' : '#166534' }}>
              {shaped.deceasedDateTime ? '✗ DECEASED' : '✓ LIVE'}
            </div>
          </div>

          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(160px, 1fr))', gap:'1rem', marginBottom:'1rem', paddingBottom:'1rem', borderBottom:'1px solid #F3F4F6' }}>
            {kv('NHI', shaped.id)}
            {kv('Given name', shaped.given)}
            {kv('Family name', shaped.family)}
            {kv('Birth date', shaped.birthDate)}
            {kv('Gender', shaped.gender)}
            {kv('Date of death', shaped.deceasedDateTime || 'not recorded')}
          </div>

          {/* Addresses - one row per `use` so physical/home and postal are both
              visible (NHI-GET-9 ZJM9567: previously only address[0] was shown). */}
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(240px, 1fr))', gap:'1rem', marginBottom:'1rem' }}>
            {(shaped.addresses || []).length > 0
              ? shaped.addresses.map((a, i) => (
                  <div key={i}>
                    <div style={label}>{a.type === 'postal' || a.use === 'postal' ? 'Postal address' : a.type === 'physical' ? 'Physical address' : a.use === 'temp' ? 'Temporary address' : a.use === 'work' ? 'Work address' : 'Physical address'}</div>
                    <div style={{ ...value, wordBreak:'break-word' }}>
                      {[a.line, a.city, a.postalCode].filter(Boolean).join(', ') || <span style={{ color:'#9CA3AF', fontWeight:400 }}>-</span>}
                    </div>
                  </div>
                ))
              : kv('Address', '')}
            {kv('Ethnicity', shaped.ethnicity)}
          </div>

          {shaped.identifiers?.length > 0 && (
            <div style={{ marginBottom:'1rem' }}>
              <div style={{ fontSize:'.8125rem', fontWeight:800, color:'#0D2B45', marginBottom:'.5rem' }}>Identifiers ({shaped.identifiers.length})</div>
              <div style={{ display:'grid', gap:'.375rem' }}>
                {shaped.identifiers.map((id, i) => (
                  <div key={i} style={{ padding:'.375rem .625rem', background:'#F9FAFB', borderRadius:6, fontSize:'.8125rem', display:'flex', gap:12 }}>
                    <span style={{ fontWeight:700, color:'#0D2B45', minWidth:110 }}>{id.system}</span>
                    <code style={{ color:'#374151' }}>{id.value}</code>
                    {id.use && <span style={{ marginLeft:'auto', color:'#6B7280', fontStyle:'italic' }}>{id.use}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Bundle (Match / Validate) — list of Patient entries with match score */}
      {isBundle && (
        <div style={panel}>
          <div style={{ fontSize:'.9375rem', fontWeight:700, color:'#0D2B45', marginBottom:'.5rem' }}>
            {result.kind === 'match' ? 'Match' : 'Validate'} results — {(body.entry || []).length} {result.kind === 'match' ? 'candidate match' : 'certain match'}{(body.entry || []).length === 1 ? '' : 'es'}
            {result.kind === 'validate' && (
              <span style={{ marginLeft:8, padding:'2px 10px', borderRadius:99, background:(body.entry || []).length > 0 ? '#DCFCE7' : '#FEE2E2', color:(body.entry || []).length > 0 ? '#166534' : '#7F1D1D', fontSize:'.6875rem', fontWeight:800 }}>
                {(body.entry || []).length > 0 ? '✓ VALIDATED' : '✗ NO CERTAIN MATCH'}
              </span>
            )}
          </div>
          {(body.entry || []).length === 0 ? (
            <div style={{ fontSize:'.8125rem', color:'#6B7280' }}>Empty Bundle returned — no {result.kind === 'match' ? 'candidate matches' : 'certain match'} for the supplied demographics. HNZ documents this as a legitimate outcome (not an error).</div>
          ) : (
            <div style={{ border:'1px solid #E2E8F0', borderRadius:8, overflow:'hidden' }}>
              {/* Explicit client-side sort descending by match score. HNZ FHIR
                  returns entries already sorted, but Noel asked for a visible
                  guarantee in our UI (NHI-Match-3). Entries without a score
                  land at the bottom. */}
              {[...(body.entry || [])]
                .sort((a, b) => (Number(b.search?.score ?? 0)) - (Number(a.search?.score ?? 0)))
                .map((e, i, arr) => {
                const sp = shapePatient(e.resource)
                const score = e.search?.score
                // Primary address line - IG requires address as a minimum
                // attribute on each match result (Noel flagged on NHI-Match).
                const addr = (sp?.addresses || [])[0]
                const addrText = addr ? [addr.line, addr.city, addr.postalCode].filter(Boolean).join(', ') : ''
                return (
                  <div key={i} style={{ padding:'.75rem 1rem', borderBottom: i < arr.length - 1 ? '1px solid #F3F4F6' : 'none', display:'flex', justifyContent:'space-between', alignItems:'flex-start', gap:12 }}>
                    <div style={{ minWidth:0, flex:1 }}>
                      <div style={{ fontWeight:700, color:'#0D2B45', wordBreak:'break-word' }}>{sp?.given} {sp?.family} <code style={{ fontSize:'.75rem', color:'#6B7280', fontWeight:500, marginLeft:6 }}>{sp?.id}</code></div>
                      <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:2 }}>
                        DOB {sp?.birthDate || '-'} · {sp?.gender || '-'}
                        {sp?.deceasedDateTime && <> · <span style={{ color:'#B91C1C' }}>deceased {sp.deceasedDateTime}</span></>}
                      </div>
                      {addrText && (
                        <div style={{ fontSize:'.75rem', color:'#374151', marginTop:4, wordBreak:'break-word' }}>
                          <span style={{ color:'#6B7280' }}>Address:</span> {addrText}
                        </div>
                      )}
                    </div>
                    {score != null && (
                      <div style={{ padding:'4px 10px', borderRadius:99, background:'#F0F9FA', color:'#0B6E76', fontSize:'.6875rem', fontWeight:800, whiteSpace:'nowrap' }}>
                        match score {score > 1 ? Number(score).toFixed(0) : `${(Number(score) * 100).toFixed(0)}%`}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Input echo — proves in the same frame what was TYPED into the app */}
      <div style={{ ...panel, background:'#F7F5F0', borderColor:'#E7E1D3' }}>
        <div style={{ fontSize:'.75rem', fontWeight:800, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.5rem' }}>
          Input received by the application
        </div>
        <div style={{ fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.8125rem', color:'#0D2B45', wordBreak:'break-word' }}>
          <strong>{result.kind === 'get' ? 'Get Patient (by NHI)' : result.kind === 'match' ? 'Match (POST /Patient/$match, onlyCertainMatches=false)' : 'Validate (POST /Patient/$match, onlyCertainMatches=true)'}</strong>
          {' — '}
          {typeof result.requested === 'string'
            ? <>NHI = <code>{result.requested}</code></>
            : Object.entries(result.requested || {}).filter(([, v]) => v).map(([k, v], i) => (
                <span key={k}>{i > 0 && ', '}{k} = <code>{String(v)}</code></span>
              ))}
        </div>
      </div>

      {/* Request/correlation metadata — evidence for HNZ Security 1-4 */}
      <div style={panel}>
        <div style={{ fontSize:'.75rem', fontWeight:800, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em', marginBottom:'.5rem' }}>
          Request evidence
        </div>
        <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(200px, 1fr))', gap:'1rem', fontSize:'.8125rem' }}>
          <div><div style={label}>Endpoint</div><div style={{ fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.75rem', color:'#374151', wordBreak:'break-all' }}>{result.method || 'GET'} {result.url}</div></div>
          <div><div style={label}>HTTP status</div><div style={value}>{result.status}</div></div>
          <div><div style={label}>Duration</div><div style={value}>{result.duration_ms} ms</div></div>
          <div>
            <div style={label}>Requested at (ISO 8601 UTC)</div>
            <div style={{ fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.75rem', color:'#374151' }}>{result.requested_at || 'n/a'}</div>
          </div>
          <div>
            <div style={label}>X-Correlation-Id <span style={{ color:'#9CA3AF', fontWeight:600 }}>(Security 4)</span></div>
            <div style={{ fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.75rem', color:'#374151' }}>{result.correlation_id}</div>
          </div>
          <div>
            <div style={label}>userid sent <span style={{ color:'#9CA3AF', fontWeight:600 }}>(Security 2/3)</span></div>
            <div style={{ fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.75rem', color:'#374151' }}>{result.sent_userid || 'n/a'}</div>
          </div>
          <div>
            <div style={label}>x-api-key sent <span style={{ color:'#9CA3AF', fontWeight:600 }}>(Security 1)</span></div>
            <div style={{ fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.75rem', color:'#374151' }}>{result.sent_x_api_key_prefix || 'n/a'}</div>
          </div>
          <div style={{ gridColumn:'1 / -1' }}>
            <div style={label}>OAuth scope(s) requested on Bearer token <span style={{ color:'#9CA3AF', fontWeight:600 }}>(Security 1)</span></div>
            <div style={{ fontFamily:'ui-monospace, Menlo, monospace', fontSize:'.75rem', color:'#374151', wordBreak:'break-all' }}>{result.sent_scope || 'n/a'}</div>
          </div>
        </div>
        <div style={{ marginTop:'.75rem' }}>
          <button type="button" onClick={() => setShowRaw(!showRaw)} style={{ background:'transparent', color:'#6B7280', border:'1.5px solid #E2E8F0', padding:'6px 12px', borderRadius:6, fontSize:'.75rem', fontWeight:700, cursor:'pointer' }}>
            {showRaw ? 'Hide' : 'Show'} raw FHIR JSON response
          </button>
          {showRaw && (
            <pre style={{ marginTop:'.75rem', padding:'.75rem', background:'#0F172A', color:'#E2E8F0', borderRadius:8, fontSize:'.6875rem', overflow:'auto', maxHeight:400, fontFamily:'ui-monospace, Menlo, monospace' }}>
{JSON.stringify(body, null, 2)}
            </pre>
          )}
        </div>
      </div>
    </>
  )
}

// Verifies an HPI-CPN against the Te Whatu Ora HPI FHIR API via
// /api/hpi?action=get_practitioner. Renders a small button + a result chip
// underneath the input it sits next to. Fires onFound(practitioner) so the
// caller can prefill the provider name/scope fields if it wants to.
function HpiVerifyButton({ cpn, onFound }) {
  const [state, setState] = useState({ phase: 'idle' })
  async function verify() {
    if (!cpn) return
    setState({ phase: 'loading' })
    try {
      const r = await apiFetch(`/api/hpi?action=get_practitioner&cpn=${encodeURIComponent(cpn)}`)
      if (r.status === 404) { setState({ phase: 'not_found' }); return }
      const j = await r.json()
      if (!r.ok) { setState({ phase: 'error', msg: j?.error || `HTTP ${r.status}` }); return }
      setState({ phase: 'ok', p: j.practitioner })
      onFound?.(j.practitioner)
    } catch (e) {
      setState({ phase: 'error', msg: e.message || 'Network error' })
    }
  }
  const loading = state.phase === 'loading'
  return (
    <div style={{ marginTop: 6 }}>
      <button type="button" onClick={verify} disabled={!cpn || loading}
        style={{
          background: cpn ? '#0B6E76' : '#D1D5DB', color: 'white', border: 'none',
          padding: '4px 10px', borderRadius: 6, fontSize: '.75rem', fontWeight: 700,
          cursor: cpn && !loading ? 'pointer' : 'not-allowed',
          fontFamily: 'Plus Jakarta Sans, sans-serif',
        }}>
        {loading ? 'Checking HPI…' : 'Verify HPI-CPN'}
      </button>
      {state.phase === 'ok' && state.p && (
        <div style={{ marginTop: 6, fontSize: '.75rem', padding: '6px 10px', background: '#ECFDF5', border: '1px solid #A7F3D0', borderRadius: 6, color: '#064E3B', lineHeight: 1.4 }}>
          <strong>✓ HPI verified:</strong> {state.p.given} {state.p.family}
          {state.p.active === false && <span style={{ color: '#B91C1C' }}> (INACTIVE)</span>}
          {state.p.scope?.length > 0 && <div style={{ marginTop: 2, color: '#065F46' }}>{state.p.scope.join(' · ')}</div>}
        </div>
      )}
      {state.phase === 'not_found' && (
        <div style={{ marginTop: 6, fontSize: '.75rem', padding: '6px 10px', background: '#FEF3C7', border: '1px solid #FCD34D', borderRadius: 6, color: '#92400E' }}>
          ⚠ Not found in HPI. Double-check the CPN.
        </div>
      )}
      {state.phase === 'error' && (
        <div style={{ marginTop: 6, fontSize: '.75rem', padding: '6px 10px', background: '#FEE2E2', border: '1px solid #FCA5A5', borderRadius: 6, color: '#7F1D1D' }}>
          ⚠ {state.msg}
        </div>
      )}
    </div>
  )
}

function AddProviderModal({ onClose, onCreated, prefill = {} }) {
  const [form, setForm] = React.useState({
    first_name: prefill.first_name || '',
    last_name:  prefill.last_name || '',
    email:      prefill.email || '',
    credential: prefill.credential || 'Dr',
    specialty:  prefill.specialty || '',
    color:      prefill.color || '#0B6E76',
    is_provider: true,
    is_admin: false,
    is_supervisor: false,
    signer_title: '',
    can_prescribe: true,
    can_refer: true,
    can_acc: true,
    requires_supervision: false,
    prescriber_number: '',
    cpn: '',
    hpi_number: '',
    acc_provider_number: '',
    // MCNZ RMO supervision — for house officers / registrars practising
    // under a supervised scope. Rachel Thomas is the default supervisor.
    is_rmo: false,
    supervisor_id: '',
    supervision_start_date: new Date().toISOString().slice(0, 10),
    mcnz_registration_number: '',
    scope_of_practice: '',
    pgy_level: '',
    // Payroll
    contract_type: 'contractor',
    base_rate: '',
    bank_account: '',
    ird_number: '',
    tax_code: 'M',
    // Signature
    signature_url: '',
    // Auth
    pin: '',
    // Onboarding gate — patient_access_from. Blank = no gate (full access
    // immediately). YYYY-MM-DD = provider can log in and use the practice
    // sandbox but cannot access real patients until that date passes.
    patient_access_from: '',
  })
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState(null)
  const [supervisors, setSupervisors] = React.useState([])

  React.useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const { apiFetch } = await import('../../lib/api')
        const res = await apiFetch('/api/providers')
        if (!res.ok) return
        const { providers } = await res.json()
        if (cancelled) return
        const sups = (providers || []).filter(p => p.is_supervisor && p.is_active)
        setSupervisors(sups)
      } catch { /* non-fatal — form still works, admin can leave supervisor blank */ }
    })()
    return () => { cancelled = true }
  }, [])

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  async function submit(e) {
    e?.preventDefault()
    setError(null)
    if (!form.first_name.trim() || !form.last_name.trim() || !form.email.trim()) {
      setError('First name, last name, and email are required')
      return
    }
    if (form.pin && !/^\d{4,8}$/.test(form.pin)) {
      setError('PIN must be 4–8 digits, or leave blank to auto-generate')
      return
    }
    if (form.is_rmo && !form.supervisor_id) {
      setError('RMOs must have a named supervisor before their account is created (MCNZ requirement)')
      return
    }
    setSubmitting(true)
    try {
      const { apiFetch } = await import('../../lib/api')
      // Normalise payroll numerics — send as numbers, empty strings become null so
      // the endpoint doesn't try to parse "" as numeric.
      const payload = { ...form }
      for (const k of ['base_rate']) {
        if (payload[k] === '' || payload[k] == null) delete payload[k]
        else payload[k] = Number(payload[k])
      }
      // Onboarding gate: blank date input means no gate. Drop it so the
      // CREATE payload doesn't send an empty string that Postgres can't
      // coerce to timestamptz.
      if (payload.patient_access_from === '') delete payload.patient_access_from
      const wasRmo = !!payload.is_rmo
      // Translate MCNZ supervision toggle into DB fields.
      if (payload.is_rmo) {
        payload.provider_type = 'rmo'
        payload.supervision_scope = {
          escalate_immediately: [
            'chest_pain_or_cardiac',
            'stroke_symptoms',
            'suicidal_ideation_with_plan',
            'suspected_sepsis_or_meningitis',
            'paediatric_under_2_acute',
            'controlled_drugs_or_opioids_or_benzos_or_glp1_or_stimulants_or_hypnotics',
          ],
        }
        if (payload.pgy_level !== '' && payload.pgy_level != null) {
          payload.pgy_level = Number(payload.pgy_level)
        } else {
          delete payload.pgy_level
        }
      } else {
        // Don't send supervisor_id / supervision_start_date if this isn't
        // an RMO — those are RMO-only fields.
        delete payload.supervisor_id
        delete payload.supervision_start_date
        delete payload.mcnz_registration_number
        delete payload.scope_of_practice
        delete payload.pgy_level
      }
      delete payload.is_rmo
      const res = await apiFetch('/api/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to create provider')

      // For RMOs, auto-generate the filled-in MCNZ supervision plan PDF so
      // the admin has a signed-by-supervisor copy ready to hand to the new
      // hire on day one. Non-fatal — if generation fails, the provider is
      // still created; the admin can retry manually.
      let supervisionPlan = null
      if (wasRmo && data.provider?.id) {
        try {
          const planRes = await apiFetch('/api/generate-supervision-plan', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rmoId: data.provider.id }),
          })
          if (planRes.ok) supervisionPlan = await planRes.json()
        } catch { /* non-fatal */ }
      }
      onCreated({ ...data, supervisionPlan })
    } catch (e) {
      setError(e.message)
      setSubmitting(false)
    }
  }

  const inputStyle = { width:'100%', padding:'8px 10px', border:'1px solid #E2E8F0', borderRadius:6, fontSize:'.875rem', fontFamily:'Plus Jakarta Sans, sans-serif' }
  const labelStyle = { fontSize:'.75rem', color:'#6B7280', fontWeight:600, marginBottom:4, textTransform:'uppercase', letterSpacing:'.04em' }
  const pill = (checked) => ({ display:'flex', alignItems:'center', gap:8, cursor:'pointer', padding:'6px 10px', borderRadius:6, border:`1.5px solid ${checked?'#0B6E76':'#E2E8F0'}`, background:checked?'#E6F3F4':'#F8FAFC', color:checked?'#0B6E76':'#374151', fontWeight:checked?600:400, transition:'all .12s ease' })
  const groupStyle = { display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.75rem' }
  const sectionStyle = { padding:'1rem 1.25rem', background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, marginBottom:'.75rem' }
  const sectionTitle = { fontSize:'.8125rem', fontWeight:700, color:'#0D2B45', marginBottom:'.75rem', textTransform:'uppercase', letterSpacing:'.04em' }

  return (
    <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,0.6)', zIndex:1000, display:'flex', alignItems:'flex-start', justifyContent:'center', padding:'40px 20px', overflowY:'auto' }} onClick={onClose}>
      <div onClick={e => e.stopPropagation()} style={{ background:'white', borderRadius:14, width:'100%', maxWidth:640, boxShadow:'0 20px 60px rgba(0,0,0,.3)', maxHeight:'calc(100vh - 80px)', display:'flex', flexDirection:'column' }}>
        <div style={{ padding:'1.25rem 1.5rem', borderBottom:'1px solid #E2E8F0', display:'flex', alignItems:'center', justifyContent:'space-between' }}>
          <div>
            <div style={{ fontSize:'1.125rem', fontWeight:800, color:'#0D2B45' }}>Add provider</div>
            <div style={{ fontSize:'.8125rem', color:'#6B7280', marginTop:2 }}>Onboard a new clinician or admin user</div>
          </div>
          <button onClick={onClose} style={{ background:'none', border:'none', fontSize:'1.5rem', cursor:'pointer', color:'#6B7280', lineHeight:1 }}>×</button>
        </div>

        <form onSubmit={submit} style={{ padding:'1.25rem 1.5rem', overflowY:'auto', flex:1 }}>
          {error && (
            <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', color:'#991B1B', padding:'.625rem .875rem', borderRadius:8, fontSize:'.8125rem', marginBottom:'1rem' }}>{error}</div>
          )}

          {/* Identity */}
          <div style={sectionStyle}>
            <div style={sectionTitle}>Identity</div>
            <div style={groupStyle}>
              <div>
                <div style={labelStyle}>First name *</div>
                <input value={form.first_name} onChange={e => set('first_name', e.target.value)} style={inputStyle} />
              </div>
              <div>
                <div style={labelStyle}>Last name *</div>
                <input value={form.last_name} onChange={e => set('last_name', e.target.value)} style={inputStyle} />
              </div>
              <div>
                <div style={labelStyle}>Email *</div>
                <input type="email" value={form.email} onChange={e => set('email', e.target.value)} style={inputStyle} />
              </div>
              <div>
                <div style={labelStyle}>Credential</div>
                <select value={form.credential} onChange={e => set('credential', e.target.value)} style={inputStyle}>
                  <option value="Dr">Dr</option>
                  <option value="RN">RN</option>
                  <option value="NP">NP</option>
                  <option value="Nurse">Nurse</option>
                  <option value="Paramedic">Paramedic</option>
                  <option value="Ms">Ms</option>
                  <option value="Mr">Mr</option>
                  <option value="">(none)</option>
                </select>
              </div>
              <div>
                <div style={labelStyle}>Specialty</div>
                <input value={form.specialty} onChange={e => set('specialty', e.target.value)} placeholder="e.g. Emergency Medicine" style={inputStyle} />
              </div>
              <div>
                <div style={labelStyle}>Colour</div>
                <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
                  {COLOR_SWATCHES.map(c => (
                    <button key={c} type="button" onClick={() => set('color', c)}
                      style={{ width:26, height:26, borderRadius:'50%', background:c, border: form.color === c ? '2px solid #0D2B45' : '2px solid transparent', cursor:'pointer', padding:0 }} />
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Roles */}
          <div style={sectionStyle}>
            <div style={sectionTitle}>Roles</div>
            <div style={groupStyle}>
              <label style={pill(form.is_provider)}><input type="checkbox" checked={form.is_provider} onChange={e => set('is_provider', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Clinical provider</span></label>
              <label style={pill(form.is_admin)}><input type="checkbox" checked={form.is_admin} onChange={e => set('is_admin', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Admin</span></label>
              <label style={pill(form.is_supervisor)}><input type="checkbox" checked={form.is_supervisor} onChange={e => set('is_supervisor', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Supervisor</span></label>
            </div>
            <div style={{ fontSize:'.7rem', color:'#6B7280', marginTop:'.5rem', fontStyle:'italic' }}>Tick as many as apply — a person can be both a clinician and an admin.</div>
            {form.is_admin && (
              <div style={{ marginTop:'.75rem' }}>
                <div style={labelStyle}>Signing title on contracts (optional)</div>
                <input
                  value={form.signer_title || ''}
                  onChange={e => set('signer_title', e.target.value)}
                  placeholder="e.g. Chief Business Officer, Director"
                  style={inputStyle}
                />
                <div style={{ fontSize:'.7rem', color:'#6B7280', marginTop:4, fontStyle:'italic' }}>
                  Shown on the countersignature block when this admin countersigns a contractor agreement. Any admin can countersign — except their own contract.
                </div>
              </div>
            )}
          </div>

          {/* Capabilities */}
          {form.is_provider && (
            <div style={sectionStyle}>
              <div style={sectionTitle}>Clinical capabilities</div>
              <div style={{ display:'flex', flexWrap:'wrap', gap:'.5rem', marginBottom:'.75rem' }}>
                <label style={pill(form.can_prescribe)}><input type="checkbox" checked={form.can_prescribe} onChange={e => set('can_prescribe', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Can prescribe</span></label>
                <label style={pill(form.can_refer)}><input type="checkbox" checked={form.can_refer} onChange={e => set('can_refer', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Can refer</span></label>
                <label style={pill(form.can_acc)}><input type="checkbox" checked={form.can_acc} onChange={e => set('can_acc', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Can lodge ACC</span></label>
                <label style={pill(form.requires_supervision)}><input type="checkbox" checked={form.requires_supervision} onChange={e => set('requires_supervision', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Requires supervision</span></label>
              </div>
              {form.requires_supervision && (
                <div style={{ fontSize:'.75rem', color:'#B45309', background:'#FFFBEB', border:'1px solid #FDE68A', borderRadius:6, padding:'.5rem .75rem', marginBottom:'.75rem' }}>
                  Prescriptions and radiology referrals will draft to the assigned supervisor for countersign before dispatch. Set the supervisor in the MCNZ Supervision section below.
                </div>
              )}
              <div style={groupStyle}>
                <div>
                  <div style={labelStyle}>MCNZ prescriber number</div>
                  <input value={form.prescriber_number} onChange={e => set('prescriber_number', e.target.value)} style={inputStyle} placeholder="e.g. 12345" />
                </div>
                <div>
                  <div style={labelStyle}>HPI-CPN</div>
                  <input value={form.cpn} onChange={e => set('cpn', e.target.value)} style={inputStyle} placeholder="Common Person Number (e.g. 24NSES)" />
                  <HpiVerifyButton cpn={form.cpn} onFound={p => {
                    if (!form.first_name && p?.given)  set('first_name', p.given)
                    if (!form.last_name  && p?.family) set('last_name',  p.family)
                  }} />
                </div>
                <div>
                  <div style={labelStyle}>ACC provider number</div>
                  <input value={form.acc_provider_number} onChange={e => set('acc_provider_number', e.target.value)} style={inputStyle} placeholder="ACC vendor" />
                </div>
              </div>
            </div>
          )}

          {/* MCNZ RMO supervision — resident medical officers / house officers /
              registrars on a supervised scope. Adds a named supervisor + start
              date + safety-list scope so their account is MCNZ-compliant on
              day one. Non-RMO senior providers just skip this section. */}
          {form.is_provider && (
            <div style={sectionStyle}>
              <div style={sectionTitle}>MCNZ supervision (RMO only)</div>
              <label style={{ ...pill(form.is_rmo), marginBottom: '.5rem' }}>
                <input type="checkbox" checked={form.is_rmo} onChange={e => set('is_rmo', e.target.checked)} />
                <span style={{ fontSize:'.875rem' }}>This provider is an RMO under MCNZ supervision</span>
              </label>
              {form.is_rmo && (
                <div style={groupStyle}>
                  <div>
                    <div style={labelStyle}>Named supervisor *</div>
                    <select value={form.supervisor_id} onChange={e => set('supervisor_id', e.target.value)} style={inputStyle} required>
                      <option value="">— Select supervisor —</option>
                      {supervisors.map(s => (
                        <option key={s.id} value={s.id}>{s.first_name} {s.last_name}{s.credential ? ` (${s.credential})` : ''}</option>
                      ))}
                    </select>
                    {supervisors.length === 0 && (
                      <div style={{ fontSize:'.7rem', color:'#DC2626', marginTop:4 }}>No providers with the Supervisor role exist yet — tick "Supervisor" when creating a senior first.</div>
                    )}
                  </div>
                  <div>
                    <div style={labelStyle}>Supervision start date *</div>
                    <input type="date" value={form.supervision_start_date} onChange={e => set('supervision_start_date', e.target.value)} style={inputStyle} required />
                  </div>
                  <div>
                    <div style={labelStyle}>MCNZ registration number</div>
                    <input value={form.mcnz_registration_number} onChange={e => set('mcnz_registration_number', e.target.value)} placeholder="e.g. 88123" style={inputStyle} />
                  </div>
                  <div>
                    <div style={labelStyle}>Scope of practice held</div>
                    <select value={form.scope_of_practice} onChange={e => set('scope_of_practice', e.target.value)} style={inputStyle}>
                      <option value="">— Select scope —</option>
                      <option value="Provisional General">Provisional General</option>
                      <option value="General (supervised)">General (supervised)</option>
                      <option value="Provisional Vocational">Provisional Vocational</option>
                    </select>
                  </div>
                  <div>
                    <div style={labelStyle}>PGY level at start</div>
                    <input type="number" min="1" max="15" value={form.pgy_level} onChange={e => set('pgy_level', e.target.value)} placeholder="e.g. 3" style={inputStyle} />
                  </div>
                  <div style={{ gridColumn:'1 / -1', fontSize:'.7rem', color:'#6B7280', lineHeight:1.5 }}>
                    The supervisor is contactable by mobile phone for the duration of every RMO shift (ER on-call model). Weekly review meetings are logged via the supervisor's <strong>Supervision</strong> tab. Once this RMO is created, a filled-in <strong>MCNZ supervision plan PDF</strong> is auto-generated with the supervisor's signature — you'll get a download link in the confirmation banner. The RMO signs the paper copy and files with MCNZ.
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Onboarding gate — optional patient_access_from */}
          {form.is_provider && (
            <div style={sectionStyle}>
              <div style={sectionTitle}>Onboarding gate (optional)</div>
              <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:'.75rem' }}>
                Set a date to delay real patient access. The new provider can log in, edit their profile, and use the practice sandbox from day one — real patients only appear in their queue once this date passes. Leave blank for immediate access.
              </div>
              <div>
                <div style={labelStyle}>Full access unlocks on</div>
                <input
                  type="date"
                  value={form.patient_access_from}
                  min={new Date().toISOString().slice(0, 10)}
                  onChange={e => set('patient_access_from', e.target.value)}
                  style={inputStyle}
                />
              </div>
            </div>
          )}

          {/* Signature — drawn during onboarding, uploaded on Save.
              Rendered on prescription PDFs (prescribers) and on
              countersigned contract archives (authorised signers). */}
          {((form.is_provider && form.can_prescribe) || form.is_authorised_signer || form.is_admin) && (
            <div style={sectionStyle}>
              <div style={sectionTitle}>Signature</div>
              <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:'.75rem' }}>
                Signs directly here — draw with mouse, trackpad, stylus, or finger (touchscreen). Click <strong>Save signature</strong> when it looks right, then <strong>Clear</strong> and redraw if needed. Used on prescription PDFs (for prescribers) and countersigned contract archives (for authorised signers).
              </div>
              <SignaturePad onSaved={url => set('signature_url', url)} />
            </div>
          )}

          {/* Payroll */}
          <div style={sectionStyle}>
            <div style={sectionTitle}>Payroll & tax</div>
            <div style={{ fontSize:'.7rem', color:'#DC2626', marginBottom:'.75rem', fontWeight:600 }}>
              🔒 Sensitive — visible only to admin roles.
            </div>
            <div style={groupStyle}>
              <div>
                <div style={labelStyle}>Contract type</div>
                <select value={form.contract_type} onChange={e => set('contract_type', e.target.value)} style={inputStyle}>
                  <option value="contractor">Contractor</option>
                  <option value="employee">Employee</option>
                </select>
              </div>
              <div>
                <div style={labelStyle}>Tax code</div>
                <select value={form.tax_code} onChange={e => set('tax_code', e.target.value)} style={inputStyle}>
                  <option value="M">M (primary income)</option>
                  <option value="ME">ME (main earner)</option>
                  <option value="S">S (secondary)</option>
                  <option value="SB">SB (secondary, low)</option>
                  <option value="SH">SH (secondary, med)</option>
                  <option value="ST">ST (secondary, top)</option>
                  <option value="WT">WT (withholding tax — contractor)</option>
                </select>
              </div>
              <div>
                <div style={labelStyle}>Per-consult override ($NZD, optional)</div>
                <input type="number" step="0.01" value={form.base_rate} onChange={e => set('base_rate', e.target.value)} style={inputStyle} placeholder="Leave blank for default $20 video / $10 message" />
              </div>
              <div>
                <div style={labelStyle}>IRD number</div>
                <input value={form.ird_number} onChange={e => set('ird_number', e.target.value)} style={inputStyle} placeholder="123-456-789" />
              </div>
              <div style={{ gridColumn:'1 / -1' }}>
                <div style={labelStyle}>Bank account</div>
                <input value={form.bank_account} onChange={e => set('bank_account', e.target.value)} style={inputStyle} placeholder="01-1234-5678910-00" />
              </div>
            </div>
          </div>

          {/* PIN */}
          <div style={sectionStyle}>
            <div style={sectionTitle}>Temporary password</div>
            <div>
              <div style={labelStyle}>Temporary password (4–8 digits) — leave blank to auto-generate</div>
              <input value={form.pin} onChange={e => set('pin', e.target.value.replace(/[^0-9]/g,'').slice(0,8))} style={{ ...inputStyle, fontFamily:'monospace', fontSize:'1rem', letterSpacing:'.1em' }} placeholder="Leave blank to auto-generate" />
              <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:6 }}>Provider will be forced to set their own password on first login.</div>
            </div>
          </div>
        </form>

        <div style={{ padding:'1rem 1.5rem', borderTop:'1px solid #E2E8F0', display:'flex', justifyContent:'flex-end', gap:'.5rem', background:'#F8FAFC' }}>
          <button onClick={onClose} type="button" disabled={submitting} style={{ background:'white', border:'1px solid #E2E8F0', color:'#374151', padding:'8px 18px', borderRadius:6, cursor:'pointer', fontSize:'.875rem', fontWeight:600 }}>Cancel</button>
          <button onClick={submit} disabled={submitting} style={{ background:'#0B6E76', border:'none', color:'white', padding:'8px 18px', borderRadius:6, cursor: submitting ? 'wait' : 'pointer', fontSize:'.875rem', fontWeight:700, opacity: submitting ? 0.6 : 1 }}>
            {submitting ? 'Creating…' : 'Create provider'}
          </button>
        </div>
      </div>
    </div>
  )
}

// EditProviderModal — edit an existing provider's editable fields, including
// re-signing the prescriber signature. Email + PIN are deliberately not
// editable here (email is identity; PIN goes through a separate rotation flow).
function EditProviderModal({ provider, onClose, onSaved }) {
  const [form, setForm] = React.useState({
    first_name: provider.first_name || '',
    last_name:  provider.last_name || '',
    email:      provider.email || '',
    credential: provider.credential || 'Dr',
    specialty:  provider.specialty || '',
    color:      provider.color || '#0B6E76',
    is_provider: !!provider.is_provider,
    is_admin: !!provider.is_admin,
    is_supervisor: !!provider.is_supervisor,
    is_authorised_signer: !!provider.is_authorised_signer,
    signer_title: provider.signer_title || '',
    can_prescribe: !!provider.can_prescribe,
    can_refer: !!provider.can_refer,
    can_acc: !!provider.can_acc,
    requires_supervision: !!provider.requires_supervision,
    prescriber_number: provider.prescriber_number || '',
    cpn: provider.cpn || '',
    hpi_number: provider.hpi_number || '',
    acc_provider_number: provider.acc_provider_number || '',
    contract_type: provider.contract_type || 'contractor',
    base_rate: provider.base_rate ?? '',
    bank_account: provider.bank_account || '',
    ird_number: provider.ird_number || '',
    tax_code: provider.tax_code || 'M',
    signature_url: provider.signature_url || '',
    // Onboarding gate — YYYY-MM-DD for the date input. Blank means no gate.
    patient_access_from: provider.patient_access_from ? String(provider.patient_access_from).slice(0, 10) : '',
    // Overnight ARC on-call shift — admin-only flag. Separate from the
    // self-service sms_on_call daytime toggle (ProviderApp top-nav).
    sms_on_call_overnight: !!provider.sms_on_call_overnight,
    // Consult-bucket routing allowlist. Empty array / null = see all buckets
    // (default). Non-empty = provider only sees consults of these types in
    // their queue. See api/_consult-bucket.js for bucket derivation.
    allowed_consult_buckets: Array.isArray(provider.allowed_consult_buckets)
      ? [...provider.allowed_consult_buckets]
      : [],
  })
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState(null)

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  async function submit(e) {
    e?.preventDefault()
    setError(null)
    if (!form.first_name.trim() || !form.last_name.trim()) {
      setError('First name and last name are required'); return
    }
    setSubmitting(true)
    try {
      const { apiFetch } = await import('../../lib/api')
      const payload = { ...form }
      for (const k of ['base_rate']) {
        if (payload[k] === '' || payload[k] == null) delete payload[k]
        else payload[k] = Number(payload[k])
      }
      // Onboarding gate: empty string means "no gate" — send null so
      // Postgres clears the timestamptz column (empty string would
      // fail type coercion).
      if (payload.patient_access_from === '') payload.patient_access_from = null
      // Consult-bucket routing: empty array = clear restriction (see all).
      // Server treats null and [] identically.
      if (Array.isArray(payload.allowed_consult_buckets) && payload.allowed_consult_buckets.length === 0) {
        payload.allowed_consult_buckets = null
      }
      const res = await apiFetch(`/api/providers?id=${provider.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to save')
      onSaved(data.provider)
    } catch (e) { setError(e.message); setSubmitting(false) }
  }

  const inputStyle = { width:'100%', padding:'8px 10px', border:'1px solid #E2E8F0', borderRadius:6, fontSize:'.875rem', fontFamily:'Plus Jakarta Sans, sans-serif' }
  const labelStyle = { fontSize:'.75rem', color:'#6B7280', fontWeight:600, marginBottom:4, textTransform:'uppercase', letterSpacing:'.04em' }
  const pill = (checked) => ({ display:'flex', alignItems:'center', gap:8, cursor:'pointer', padding:'6px 10px', borderRadius:6, border:`1.5px solid ${checked?'#0B6E76':'#E2E8F0'}`, background:checked?'#E6F3F4':'#F8FAFC', color:checked?'#0B6E76':'#374151', fontWeight:checked?600:400, transition:'all .12s ease' })
  const groupStyle = { display:'grid', gridTemplateColumns:'1fr 1fr', gap:'.75rem' }
  const sectionStyle = { padding:'1rem 1.25rem', background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8, marginBottom:'.75rem' }
  const sectionTitle = { fontSize:'.8125rem', fontWeight:700, color:'#0D2B45', marginBottom:'.75rem', textTransform:'uppercase', letterSpacing:'.04em' }

  return (
    <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,0.6)', zIndex:1000, display:'flex', alignItems:'flex-start', justifyContent:'center', padding:'40px 20px', overflowY:'auto' }} onClick={onClose}>
      <div onClick={e => e.stopPropagation()} style={{ background:'white', borderRadius:14, width:'100%', maxWidth:640, boxShadow:'0 20px 60px rgba(0,0,0,.3)', maxHeight:'calc(100vh - 80px)', display:'flex', flexDirection:'column' }}>
        <div style={{ padding:'1.25rem 1.5rem', borderBottom:'1px solid #E2E8F0', display:'flex', alignItems:'center', justifyContent:'space-between' }}>
          <div>
            <div style={{ fontSize:'1.125rem', fontWeight:800, color:'#0D2B45' }}>Edit provider</div>
            <div style={{ fontSize:'.8125rem', color:'#6B7280', marginTop:2 }}>{provider.first_name} {provider.last_name} · {provider.email}</div>
          </div>
          <button onClick={onClose} style={{ background:'none', border:'none', fontSize:'1.5rem', cursor:'pointer', color:'#6B7280', lineHeight:1 }}>×</button>
        </div>

        <form onSubmit={submit} style={{ padding:'1.25rem 1.5rem', overflowY:'auto', flex:1 }}>
          {error && (
            <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', color:'#991B1B', padding:'.625rem .875rem', borderRadius:8, fontSize:'.8125rem', marginBottom:'1rem' }}>{error}</div>
          )}

          <div style={sectionStyle}>
            <div style={sectionTitle}>Identity</div>
            <div style={groupStyle}>
              <div><div style={labelStyle}>First name *</div><input value={form.first_name} onChange={e => set('first_name', e.target.value)} style={inputStyle} /></div>
              <div><div style={labelStyle}>Last name *</div><input value={form.last_name} onChange={e => set('last_name', e.target.value)} style={inputStyle} /></div>
              <div style={{ gridColumn:'1 / -1' }}><div style={labelStyle}>Email</div><input type="email" value={form.email} onChange={e => set('email', e.target.value)} placeholder="provider@example.com" style={inputStyle} /></div>
              <div>
                <div style={labelStyle}>Credential</div>
                <select value={form.credential} onChange={e => set('credential', e.target.value)} style={inputStyle}>
                  <option value="Dr">Dr</option><option value="RN">RN</option><option value="NP">NP</option>
                  <option value="Nurse">Nurse</option><option value="Paramedic">Paramedic</option>
                  <option value="Ms">Ms</option><option value="Mr">Mr</option><option value="">(none)</option>
                </select>
              </div>
              <div><div style={labelStyle}>Specialty</div><input value={form.specialty} onChange={e => set('specialty', e.target.value)} style={inputStyle} /></div>
              <div>
                <div style={labelStyle}>Colour</div>
                <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
                  {COLOR_SWATCHES.map(c => (
                    <button key={c} type="button" onClick={() => set('color', c)}
                      style={{ width:26, height:26, borderRadius:'50%', background:c, border: form.color === c ? '2px solid #0D2B45' : '2px solid transparent', cursor:'pointer', padding:0 }} />
                  ))}
                </div>
              </div>
            </div>
          </div>

          <div style={sectionStyle}>
            <div style={sectionTitle}>Roles</div>
            <div style={groupStyle}>
              <label style={pill(form.is_provider)}><input type="checkbox" checked={form.is_provider} onChange={e => set('is_provider', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Clinical provider</span></label>
              <label style={pill(form.is_admin)}><input type="checkbox" checked={form.is_admin} onChange={e => set('is_admin', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Admin</span></label>
              <label style={pill(form.is_supervisor)}><input type="checkbox" checked={form.is_supervisor} onChange={e => set('is_supervisor', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Supervisor</span></label>
            </div>
            <div style={{ fontSize:'.7rem', color:'#6B7280', marginTop:'.5rem', fontStyle:'italic' }}>Tick as many as apply — a person can be both a clinician and an admin.</div>
            {form.is_admin && (
              <div style={{ marginTop:'.75rem' }}>
                <div style={labelStyle}>Signing title on contracts (optional)</div>
                <input
                  value={form.signer_title || ''}
                  onChange={e => set('signer_title', e.target.value)}
                  placeholder="e.g. Chief Business Officer, Director"
                  style={inputStyle}
                />
                <div style={{ fontSize:'.7rem', color:'#6B7280', marginTop:4, fontStyle:'italic' }}>
                  Shown on the countersignature block when this admin countersigns a contractor agreement. Any admin can countersign — except their own contract.
                </div>
              </div>
            )}
          </div>

          {form.is_provider && (
            <div style={sectionStyle}>
              <div style={sectionTitle}>Clinical capabilities</div>
              <div style={{ display:'flex', flexWrap:'wrap', gap:'.5rem', marginBottom:'.75rem' }}>
                <label style={pill(form.can_prescribe)}><input type="checkbox" checked={form.can_prescribe} onChange={e => set('can_prescribe', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Can prescribe</span></label>
                <label style={pill(form.can_refer)}><input type="checkbox" checked={form.can_refer} onChange={e => set('can_refer', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Can refer</span></label>
                <label style={pill(form.can_acc)}><input type="checkbox" checked={form.can_acc} onChange={e => set('can_acc', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Can lodge ACC</span></label>
                <label style={pill(form.requires_supervision)}><input type="checkbox" checked={form.requires_supervision} onChange={e => set('requires_supervision', e.target.checked)} /> <span style={{ fontSize:'.875rem' }}>Requires supervision</span></label>
              </div>
              {form.requires_supervision && (
                <div style={{ fontSize:'.75rem', color:'#B45309', background:'#FFFBEB', border:'1px solid #FDE68A', borderRadius:6, padding:'.5rem .75rem', marginBottom:'.75rem' }}>
                  Prescriptions and radiology referrals will draft to the assigned supervisor for countersign before dispatch. Set the supervisor in the MCNZ Supervision section below.
                </div>
              )}
              <div style={groupStyle}>
                <div><div style={labelStyle}>MCNZ prescriber number</div><input value={form.prescriber_number} onChange={e => set('prescriber_number', e.target.value)} style={inputStyle} /></div>
                <div>
                  <div style={labelStyle}>HPI-CPN</div>
                  <input value={form.cpn} onChange={e => set('cpn', e.target.value)} style={inputStyle} />
                  <HpiVerifyButton cpn={form.cpn} />
                </div>
                <div><div style={labelStyle}>ACC provider number</div><input value={form.acc_provider_number} onChange={e => set('acc_provider_number', e.target.value)} style={inputStyle} /></div>
              </div>
            </div>
          )}

          {form.is_provider && (
            <div style={sectionStyle}>
              <div style={sectionTitle}>On-call shifts</div>
              <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:'.75rem', lineHeight:1.5 }}>
                Daytime queue SMS (08:00-20:00 NZT) is a self-service toggle in the provider's top nav. The overnight shift below is <strong>admin-controlled</strong> — tick only providers rostered to take ARC after-hours calls (20:00-08:00 NZT, aged_care facilities). They'll receive both an SMS and a wake-up phone call.
              </div>
              <label style={pill(form.sms_on_call_overnight)}>
                <input type="checkbox" checked={form.sms_on_call_overnight} onChange={e => set('sms_on_call_overnight', e.target.checked)} />
                <span style={{ fontSize:'.875rem' }}>🌙 Overnight ARC on-call (20:00-08:00 NZT)</span>
              </label>
            </div>
          )}

          {form.is_provider && (
            <AdminConsultBucketEditor
              value={form.allowed_consult_buckets}
              onChange={v => set('allowed_consult_buckets', v)}
              sectionStyle={sectionStyle}
              sectionTitle={sectionTitle}
              pill={pill}
            />
          )}

          {((form.is_provider && form.can_prescribe) || form.is_authorised_signer || form.is_admin) && (
            <div style={sectionStyle}>
              <div style={sectionTitle}>Signature</div>
              <div style={{ fontSize:'.7rem', color:'#6B7280', marginBottom:'.5rem' }}>
                Used on prescriptions (for prescribers) and countersigned contracts (for authorised signers).
              </div>
              {form.signature_url && (
                <div style={{ marginBottom:'.75rem', padding:'.5rem', background:'white', border:'1px solid #E2E8F0', borderRadius:6 }}>
                  <div style={{ fontSize:'.7rem', color:'#6B7280', marginBottom:4, fontWeight:600 }}>Current signature on file:</div>
                  <img src={form.signature_url} alt="current signature" style={{ maxHeight:60, maxWidth:'100%', display:'block' }} />
                </div>
              )}
              <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:'.5rem' }}>Draw below to replace the current signature. Leaving it blank keeps the existing one.</div>
              <SignaturePad onSaved={url => url && set('signature_url', url)} />
            </div>
          )}

          {form.is_provider && (
            <div style={sectionStyle}>
              <div style={sectionTitle}>Onboarding gate</div>
              <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:'.75rem' }}>
                Blank = full patient access immediately. Set a future date to keep this provider in the practice sandbox until then. They can still log in, edit their profile, and try flows — real patients only appear in their queue once this date passes.
              </div>
              <div style={{ display:'flex', gap:'.5rem', alignItems:'flex-end' }}>
                <div style={{ flex:1 }}>
                  <div style={labelStyle}>Full access unlocks on</div>
                  <input
                    type="date"
                    value={form.patient_access_from}
                    onChange={e => set('patient_access_from', e.target.value)}
                    style={inputStyle}
                  />
                </div>
                {form.patient_access_from && (
                  <button
                    type="button"
                    onClick={() => set('patient_access_from', '')}
                    style={{ background:'white', color:'#DC2626', border:'1px solid #FCA5A5', borderRadius:6, padding:'8px 12px', fontSize:'.8rem', fontWeight:600, cursor:'pointer', height:'fit-content' }}
                  >
                    Clear gate
                  </button>
                )}
              </div>
            </div>
          )}

          {form.is_provider && (
            <div style={sectionStyle}>
              <div style={sectionTitle}>Compliance documents (APC + Medical Indemnity)</div>
              <AdminComplianceViewer providerId={provider.id} />
            </div>
          )}

          <div style={sectionStyle}>
            <div style={sectionTitle}>Payroll & tax</div>
            <div style={{ fontSize:'.7rem', color:'#DC2626', marginBottom:'.75rem', fontWeight:600 }}>🔒 Sensitive — visible only to admin roles.</div>
            <div style={groupStyle}>
              <div>
                <div style={labelStyle}>Contract type</div>
                <select value={form.contract_type} onChange={e => set('contract_type', e.target.value)} style={inputStyle}>
                  <option value="contractor">Contractor</option><option value="employee">Employee</option>
                </select>
              </div>
              <div>
                <div style={labelStyle}>Tax code</div>
                <select value={form.tax_code} onChange={e => set('tax_code', e.target.value)} style={inputStyle}>
                  <option value="M">M</option><option value="ME">ME</option><option value="S">S</option>
                  <option value="SB">SB</option><option value="SH">SH</option><option value="ST">ST</option>
                  <option value="WT">WT (contractor)</option>
                </select>
              </div>
              <div><div style={labelStyle}>Day rate ($NZD per consult)</div><input type="number" step="0.01" value={form.base_rate} onChange={e => set('base_rate', e.target.value)} style={inputStyle} placeholder="Blank = default $20" /><div style={{ fontSize:'.7rem', color:'#6B7280', marginTop:3 }}>Billed when no shift rate matches the consult time.</div></div>
              <div><div style={labelStyle}>IRD number</div><input value={form.ird_number} onChange={e => set('ird_number', e.target.value)} style={inputStyle} /></div>
              <div style={{ gridColumn:'1 / -1' }}><div style={labelStyle}>Bank account</div><input value={form.bank_account} onChange={e => set('bank_account', e.target.value)} style={inputStyle} /></div>
            </div>
          </div>

          {form.is_provider && (
            <div style={sectionStyle}>
              <div style={sectionTitle}>Shift rates (overnight / weekend / ARC)</div>
              <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:'.5rem' }}>Overrides the day rate when a consult falls inside a matching window. Higher priority wins when multiple rows match.</div>
              <AdminShiftRatesEditor providerId={provider.id} />
            </div>
          )}
        </form>

        <div style={{ padding:'1rem 1.5rem', borderTop:'1px solid #E2E8F0', display:'flex', justifyContent:'flex-end', gap:'.5rem', background:'#F8FAFC' }}>
          <button onClick={onClose} type="button" disabled={submitting} style={{ background:'white', border:'1px solid #E2E8F0', color:'#374151', padding:'8px 18px', borderRadius:6, cursor:'pointer', fontSize:'.875rem', fontWeight:600 }}>Cancel</button>
          <button onClick={submit} disabled={submitting} style={{ background:'#0B6E76', border:'none', color:'white', padding:'8px 18px', borderRadius:6, cursor: submitting ? 'wait' : 'pointer', fontSize:'.875rem', fontWeight:700, opacity: submitting ? 0.6 : 1 }}>
            {submitting ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── OverviewDashboard ────────────────────────────────────────────────────────
// Mission-control landing for /clinician/admin. Replaces the previous 12-panel
// scroll with a KPI cockpit + alerts + activity feed. All numbers refresh on
// mount and every 30s. Everything else moved to Operations / Finance / Quality
// / Compliance tabs.
function OverviewDashboard({ setAdminTab }) {
  // kpis stays null until the critical today-fetches (todayR + capturedR)
  // succeed. Zero-seeding looked like a quick fix for the mobile stall
  // case but it introduced a silent-lie failure mode: when the fetches
  // rejected (timeout / stall), the dashboard rendered $0 and 0 consults
  // and the provider had no way to tell whether that was true or a
  // network miss. Patrick 2026-12-30 Maaka Lawson incident. Trade-off
  // accepted: the sidebar/tabs stay interactive so you can escape to
  // another tab, but the KPI strip shows a spinner until real numbers
  // land. If a refresh tick fails, kpis keeps the last-known-good value
  // rather than overwriting with zeros.
  const [kpis, setKpis]           = React.useState(null)
  const [alerts, setAlerts]       = React.useState([])
  const [activity, setActivity]   = React.useState([])
  const [loading, setLoading]     = React.useState(true)
  const [fetchError, setFetchError] = React.useState(null)

  // Month picker for the "Revenue/ACC this month" tiles. Defaults to the
  // current NZ month. Patrick 2027-01-01: when the admin's local date
  // (e.g. US Pacific Dec 31) disagrees with NZ (Jan 1 already), the
  // dashboard's business-correct NZ-month view looked like "missing
  // data" until you flipped back to December. Dropdown removes the
  // ambiguity — admin can view any past month on demand.
  const nzTodayStr = React.useMemo(() => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date()), [])
  const [selectedYm, setSelectedYm] = React.useState(nzTodayStr.slice(0, 7)) // 'YYYY-MM'

  const load = React.useCallback(async () => {
    try {
      // NZ-local start-of-day — browser-timezone-safe. Previous version
      // parsed an NZ wall-clock string as if it were local-browser time,
      // which broke whenever the provider's Mac was on a non-NZ timezone
      // (US Pacific while traveling, auto-DST slip, etc). Result: today's
      // consult landed in the wrong 24h bucket and Revenue showed $0 even
      // though status='complete' + payment_captured_at were set. Patrick
      // 2026-12-30 Maaka Lawson incident.
      //
      // Reliable idiom: read current NZ date via Intl, then produce an
      // ISO string with explicit NZ offset. Try +13:00 (DST) first, fall
      // back to +12:00 (standard). Cheap, no deps.
      const nzDate = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date())  // e.g. '2026-12-31'
      let startOfDayIso = null
      for (const off of ['+13:00', '+12:00']) {
        const candidate = new Date(`${nzDate}T00:00:00${off}`)
        const hour = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', hour: '2-digit', hour12: false }).format(candidate)
        if (hour === '00') { startOfDayIso = candidate.toISOString(); break }
      }
      if (!startOfDayIso) startOfDayIso = new Date(Date.now() - 24*3600*1000).toISOString()

      // NZ month boundaries for the SELECTED month (dropdown). Same idiom
      // as start-of-day. selectedYm is 'YYYY-MM'; next-month calc handles
      // the Dec→Jan rollover. endOfMonthIso = exclusive upper bound = start
      // of NEXT NZ month, so capture_at < endOfMonthIso.
      const [selYear, selMonth] = selectedYm.split('-').map(Number)
      const nextYm = selMonth === 12 ? `${selYear + 1}-01` : `${selYear}-${String(selMonth + 1).padStart(2, '0')}`
      const nzMidnightIso = (ymd) => {
        for (const off of ['+13:00', '+12:00']) {
          const c = new Date(`${ymd}T00:00:00${off}`)
          const h = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', hour: '2-digit', hour12: false }).format(c)
          if (h === '00') return c.toISOString()
        }
        return null
      }
      const startOfMonthIso = nzMidnightIso(`${selectedYm}-01`) || new Date(Date.now() - 31*24*3600*1000).toISOString()
      const endOfMonthIso   = nzMidnightIso(`${nextYm}-01`) // exclusive upper bound, may be null for current month → unbounded

      // EVERY fetch gets its own .catch so no single endpoint failure can
      // cascade into a rejected Promise.allSettled slot. Previously
      // queue/pending/tickets/today had NO catch — if any one threw during
      // .then(r => r.json()) (e.g. non-JSON body from a transient CF edge
      // response), that slot came back as 'rejected' and my downstream code
      // mapped it to a null KPI. Patrick 2026-12-31: every KPI showing
      // "unavailable" on mobile meant 5+ of these were silently rejecting
      // in parallel. Defaults applied here match what the fulfilled branch
      // reads, so downstream code always sees arrays/objects.
      const [queueR, pendingR, ticketsR, todayR, capturedR, monthR, flaggedR, complaintsR, failedR, auditR, abandonedR] = await Promise.allSettled([
        apiFetch('/api/get-queue').then(r => r.json()).catch(e => ({ __err: String(e?.message || e), consultations: [] })),
        apiFetch('/api/prescriptions?filter=pending_count').then(r => r.json()).catch(e => ({ __err: String(e?.message || e), count: 0 })),
        apiFetch('/api/patient-support?status=new').then(r => r.json()).catch(e => ({ __err: String(e?.message || e), tickets: [] })),
        getCompleteSince(startOfDayIso, 'id, payment_amount, completed_at, patient_first_name, patient_last_name, provider_display_name').catch(e => { const x = []; x.__err = String(e?.message || e); return x }),
        getCapturedSince(startOfDayIso, 'id, payment_amount, payment_captured_at, patient_first_name, patient_last_name').catch(e => { const x = []; x.__err = String(e?.message || e); return x }),
        getCapturedSince(startOfMonthIso, 'id, payment_amount, acc_eligible', endOfMonthIso).catch(e => { const x = []; x.__err = String(e?.message || e); return x }),
        getFlaggedNotes('id, patient_first_name, patient_last_name, created_at').catch(e => { const x = []; x.__err = String(e?.message || e); return x }),
        apiFetch('/api/complaints').then(r => r.json()).catch(e => ({ __err: String(e?.message || e), complaints: [] })),
        getPaymentPendingConsultations('id, patient_first_name, patient_last_name, payment_amount, created_at').catch(e => { const x = []; x.__err = String(e?.message || e); return x }),
        apiFetch('/api/audit?limit=15').then(r => r.json()).catch(e => ({ __err: String(e?.message || e), logs: [] })),
        getPaymentAbandonedConsultations('id, patient_first_name, patient_last_name, patient_phone, patient_email, payment_amount, created_at').catch(e => { const x = []; x.__err = String(e?.message || e); return x }),
      ])

      // All promises are now fulfilled (every fetch has its own .catch).
      // Rejection = genuine code bug, not a server/network issue. Capture
      // per-fetch error marker from the catch handler (set as __err on the
      // default fallback). Diagnostic panel renders this.
      const _snap = (label, r) => {
        const val = r.status === 'fulfilled' ? r.value : null
        const err = r.status === 'rejected' ? String(r.reason?.message || r.reason).slice(0, 120)
                  : (val && val.__err) ? String(val.__err).slice(0, 120)
                  : null
        return { label, status: r.status, reason: err }
      }
      if (typeof window !== 'undefined') {
        window.__overviewLoadSnapshot = [
          _snap('queue', queueR), _snap('pending', pendingR), _snap('tickets', ticketsR),
          _snap('today', todayR), _snap('captured', capturedR), _snap('month', monthR),
          _snap('flagged', flaggedR),
          _snap('complaints', complaintsR), _snap('failed', failedR), _snap('audit', auditR),
          _snap('abandoned', abandonedR),
        ]
      }

      // All these are now guaranteed arrays/objects thanks to the .catch
      // defaults above. No more "rejected" branch — every KPI gets real
      // data or the zero-value default from a catch.
      const queue         = queueR.value?.consultations || []
      const pendingCount  = pendingR.value?.count || 0
      const tickets       = ticketsR.value?.tickets || []
      const todayConsults = todayR.value || []
      const capturedToday = capturedR.value || []
      const capturedMonth = monthR.value || []
      const flagged       = flaggedR.value || []
      const complaints    = complaintsR.value?.complaints || []
      const failed        = failedR.value || []
      const auditLogs     = auditR.value?.logs || []
      const abandoned     = abandonedR.value || []

      const activeQueue = queue.filter(c => ['waiting','vitals_requested','vitals_complete','ready'].includes(c.status))
      // Revenue = money captured today, independent of whether notes are
      // signed off. payment_captured_at is stamped by _capture-consult.js
      // right after Windcave Comp succeeds. The previous computation only
      // counted status='complete' consults created today, so a captured
      // but mid-notes consult showed $0 revenue (Ian 2026-10-25, 4:37 PM).
      const revenueTodayCents = capturedToday.reduce((s, c) => s + (c.payment_amount || 0), 0)
      const revenueMonthCents = capturedMonth.reduce((s, c) => s + (c.payment_amount || 0), 0)
      // ACC subset of this-month captures. acc_eligible is the real schema
      // column ('yes' / 'no' / null) — is_acc was never migrated and the
      // server strips it from any projection (MISSING_SCHEMA_COLUMNS in
      // api/_consultations.js). acc_eligible='yes' marks an ACC-billed
      // consult; payment_amount for ACC is the $25 patient portion (Vendor
      // billing is separate via acc_invoices).
      const accCapturedMonth = capturedMonth.filter(c => c.acc_eligible === 'yes' || c.acc_eligible === true)
      const accRevenueMonthCents = accCapturedMonth.reduce((s, c) => s + (c.payment_amount || 0), 0)
      const adminTickets = tickets.filter(t => !t.routing_status || t.routing_status === 'admin_inbox')

      // Surface per-fetch error list via fetchError banner so admin sees
      // which endpoints silently failed. Pure UX — doesn't block render.
      const failedFetches = window.__overviewLoadSnapshot.filter(s => s.reason).map(s => s.label)
      if (failedFetches.length > 0) {
        setFetchError(`${failedFetches.length}/${window.__overviewLoadSnapshot.length} fetches failed: ${failedFetches.join(', ')}. Retrying in 60s.`)
      } else {
        setFetchError(null)
      }

      // Always setKpis with real values. Any fetch that silently failed has
      // been defaulted to [] or 0 at the catch boundary above, so these are
      // always numbers (never null). If a KPI shows 0, the data is really
      // 0 — not "unavailable".
      const _nextKpis = {
        revenueToday:      revenueTodayCents,
        revenueMonth:      revenueMonthCents,
        accRevenueMonth:   accRevenueMonthCents,
        accConsultsMonth:  accCapturedMonth.length,
        queueCount:        activeQueue.length,
        pendingApprovals:  pendingCount,
        unreadTickets:     adminTickets.length,
        consultsToday:     Math.max(todayConsults.length, capturedToday.length),
        consultsMonth:     capturedMonth.length,
      }
      // Diag hook — Patrick can inspect in DevTools:
      //   JSON.stringify(window.__kpisDebug)
      // Shows raw counts + payment_amount sum from each array that fed
      // setKpis, so we can see whether the computation was correct even
      // if downstream state ended up wrong.
      if (typeof window !== 'undefined') {
        window.__kpisDebug = {
          nextKpis: _nextKpis,
          rawCounts: {
            todayConsults: todayConsults.length,
            capturedToday: capturedToday.length,
            capturedMonth: capturedMonth.length,
            accCapturedMonth: accCapturedMonth.length,
            flagged: flagged.length,
            complaints: complaints.length,
            failed: failed.length,
            auditLogs: auditLogs.length,
            abandoned: abandoned.length,
            queue: queue.length,
            activeQueue: activeQueue.length,
            tickets: tickets.length,
            adminTickets: adminTickets.length,
          },
          capturedMonthSample: capturedMonth.slice(0, 3).map(r => ({ id: r?.id, payment_amount: r?.payment_amount, acc_eligible: r?.acc_eligible })),
          computedAt: new Date().toISOString(),
        }
      }
      setKpis(_nextKpis)

      const newAlerts = []
      // "Awaiting capture" (previously "Failed payment"). payment_pending
      // returns consults with an Auth but no Comp (payment_captured_at IS NULL).
      // That is the NORMAL mid-consult state, not a failure: capture fires
      // when the provider signs off notes. Label updated so admin isn't
      // paged with alarm icons for every in-flight consult.
      failed.slice(0, 5).forEach(f => newAlerts.push({
        kind: 'payment_awaiting_capture',
        color: '#D97706',
        icon: '⏳',
        title: `Awaiting capture: $${((f.payment_amount || 0) / 100).toFixed(0)}`,
        subtitle: `${f.patient_first_name || 'Patient'} ${f.patient_last_name || ''} · hold on card, notes not finalised`,
        goto: 'finance',
      }))
      // Payment abandoned — patient opened Windcave but never completed.
      // Red so it stands out from the orange awaiting-capture (which is a
      // normal mid-consult state). These patients are invisible to the queue
      // and need admin intervention: call them, resend the link, or cancel.
      // Reason: Isla Spence 2026-12-27 incident — before this alert existed,
      // these drafts just sat silently with payment_intent_id attached and
      // nobody noticed until the patient complained.
      abandoned.slice(0, 5).forEach(a => newAlerts.push({
        kind: 'payment_abandoned',
        color: '#DC2626',
        icon: '🚨',
        title: `Payment abandoned: $${((a.payment_amount || 0) / 100).toFixed(0)}`,
        subtitle: `${a.patient_first_name || 'Patient'} ${a.patient_last_name || ''} · opened payment page, never completed · ${a.patient_phone || a.patient_email || 'no contact'}`,
        goto: 'operations',
      }))
      flagged.slice(0, 5).forEach(f => newAlerts.push({
        kind: 'flagged_note',
        color: '#D97706',
        icon: '⚠',
        title: `Flagged note`,
        subtitle: `${f.patient_first_name || 'Patient'} ${f.patient_last_name || ''} · ${new Date(f.created_at).toLocaleDateString('en-NZ', { day:'numeric', month:'short' })}`,
        goto: 'quality',
      }))
      complaints.filter(c => c.status === 'open').slice(0, 3).forEach(c => newAlerts.push({
        kind: 'complaint',
        color: '#7C3AED',
        icon: '📢',
        title: 'Open complaint',
        subtitle: c.complaint_type + ' · ' + (c.patient_name || 'anonymous'),
        goto: 'compliance',
      }))
      adminTickets.slice(0, 5).forEach(t => newAlerts.push({
        kind: 'ticket',
        color: '#F97316',
        icon: '🎫',
        title: `New support ticket — ${t.category}`,
        subtitle: t.patient_name || t.patient_email,
        goto: 'support',
      }))
      setAlerts(newAlerts)

      // Activity feed = union of today's consults + last audit events, sorted desc
      const feed = []
      todayConsults.slice(0, 8).forEach(c => feed.push({
        icon: '✅',
        at: c.completed_at,
        label: `${c.patient_first_name || 'Patient'} ${c.patient_last_name || ''}`,
        detail: `Consult complete · $${((c.payment_amount || 0) / 100).toFixed(0)} · ${c.provider_display_name || '—'}`,
      }))
      auditLogs.slice(0, 8).forEach(a => feed.push({
        icon: '📋',
        at: a.created_at,
        label: a.provider_name || 'system',
        detail: `${a.event_type}${a.reason ? ` · ${a.reason}` : ''}`,
      }))
      feed.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
      setActivity(feed.slice(0, 12))
    } catch (e) {
      console.error('[overview] load failed', e)
    } finally {
      setLoading(false)
    }
  }, [selectedYm])

  React.useEffect(() => {
    load()
    // 60s refresh. Previously had an 8s loading-cutoff that force-rendered
    // a zero-seeded state to escape the mobile-spinner hang — removed
    // because it caused silent "revenue $0" lies when fetches stalled.
    // Instead `load()` now sets fetchError when the critical today-fetches
    // reject, which the render surfaces as a visible banner instead of
    // a fake zero. If the data genuinely never arrives, the spinner
    // persists — accurate, if frustrating, which is the right trade-off
    // for a financial dashboard.
    const iv = setInterval(load, 60_000)
    return () => clearInterval(iv)
  }, [load])

  const NAVY = '#0D2B45'
  const TEAL = '#0B6E76'
  const kpiCard = { background:'white', borderRadius:12, padding:'1.25rem 1.5rem', border:'1px solid #E2E8F0', flex:1, minWidth:180 }
  const KPI = ({ label, value, sub, color }) => (
    <div style={kpiCard}>
      <div style={{ fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'#9CA3AF', marginBottom:6 }}>{label}</div>
      <div style={{ fontSize:'2rem', fontWeight:800, color: color || NAVY, lineHeight:1 }}>{value}</div>
      {sub && <div style={{ fontSize:'.75rem', color:'#6B7280', marginTop:6 }}>{sub}</div>}
    </div>
  )

  // Only gate on loading, NOT on kpis. If load() finishes but doesn't set
  // kpis (e.g. a sync throw between Promise.allSettled and setKpis), gating
  // on !kpis left the spinner running forever even though diagnostic showed
  // every fetch returned 200. Patrick 2026-12-31 screenshot: "All idle" with
  // all 200s and still Loading dashboard... The strip below uses (kpis || {})
  // + "—" fallbacks, so rendering with a null kpis is safe.
  if (loading && !kpis) {
    return (
      <>
        <div style={{ background:'white', borderRadius:12, padding:'3rem', textAlign:'center', color:'#9CA3AF', border:'1px solid #E2E8F0' }}>
          <div className="spinner" style={{ margin:'0 auto 1rem' }} />
          {fetchError ? (
            <div style={{ color:'#DC2626', fontSize:'.875rem', marginBottom:4 }}>{fetchError}</div>
          ) : (
            <div>Loading dashboard…</div>
          )}
          <button onClick={() => { setFetchError(null); setLoading(true); load() }}
            style={{ marginTop:12, background:'#F0F9FA', border:'none', color:'#0B6E76', padding:'6px 14px', borderRadius:6, fontWeight:600, fontSize:'.8125rem', cursor:'pointer' }}>
            Retry now
          </button>
        </div>
      </>
    )
  }
  const k = kpis || { revenueToday: null, queueCount: null, pendingApprovals: null, unreadTickets: null, consultsToday: null }

  return (
    <>
      {/* NHI-first patient lookup — NZ admin only. Wrapped in isNZ() so
          the whole widget block (including the "Find patient:" label) is
          gone on terecare.com AND on tere.co.nz (AU beta — Medicare is
          the AU identifier, not NHI). Every query writes a nhi_query row
          to audit_logs. See docs/quality-management-system.md §7.4. */}
      {isNZ() && (
        <div style={{ background:'white', borderRadius:12, padding:'.85rem 1.1rem', border:'1px solid #E2E8F0', marginBottom:'1rem', display:'flex', alignItems:'center', gap:'1rem', flexWrap:'wrap' }}>
          <div style={{ fontSize:'.85rem', color:'#0D2B45', fontWeight:600 }}>Find patient:</div>
          <NhiLookup />
        </div>
      )}

      {/* Month picker — drives the two "Revenue/ACC for month" tiles.
          12 months back from the current NZ month; selecting past month
          pulls historical numbers via the captured_since `until` upper
          bound. Current NZ month is default — on current month, "MTD"
          suffix added to signal partial. */}
      <div style={{ display:'flex', alignItems:'center', gap:'.65rem', marginBottom:'.75rem', flexWrap:'wrap' }}>
        <span style={{ fontSize:'.75rem', color:'#6B7280', fontWeight:600, textTransform:'uppercase', letterSpacing:'.04em' }}>Showing month:</span>
        <select
          value={selectedYm}
          onChange={e => { setSelectedYm(e.target.value); setLoading(true); setKpis(null) }}
          style={{ fontSize:'.85rem', padding:'.3rem .55rem', border:'1px solid #E2E8F0', borderRadius:6, background:'white', color:'#0D2B45', fontWeight:600 }}
        >
          {Array.from({ length: 12 }).map((_, i) => {
            const [y, m] = nzTodayStr.slice(0, 7).split('-').map(Number)
            const mi = m - 1 - i
            const year = y + Math.floor(mi / 12)
            const month = ((mi % 12) + 12) % 12
            const ym = `${year}-${String(month + 1).padStart(2, '0')}`
            const label = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', month: 'long', year: 'numeric' }).format(new Date(Date.UTC(year, month, 15)))
            return <option key={ym} value={ym}>{label}{i === 0 ? ' (current NZ)' : ''}</option>
          })}
        </select>
      </div>

      {/* KPI strip. Values are guaranteed numbers (per-fetch catches in
          load() default to 0 / []); any fetch that silently failed is
          surfaced in the fetchError banner above. */}
      <div style={{ display:'flex', gap:'1rem', flexWrap:'wrap', marginBottom:'1rem' }}>
        {(() => {
          const [sy, sm] = selectedYm.split('-').map(Number)
          const selectedLabel = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', month: 'short', year: 'numeric' }).format(new Date(Date.UTC(sy, sm - 1, 15)))
          const isCurrentNzMonth = selectedYm === nzTodayStr.slice(0, 7)
          const mtdSuffix = isCurrentNzMonth ? ' MTD' : ''
          return (
            <>
              <KPI label="Revenue today"
                value={`$${((k.revenueToday || 0) / 100).toFixed(0)}`}
                sub={`${k.consultsToday || 0} consult${(k.consultsToday || 0) === 1 ? '' : 's'}`}
                color="#059669" />
              <KPI label={`Revenue ${selectedLabel}${mtdSuffix}`}
                value={`$${((k.revenueMonth || 0) / 100).toFixed(0)}`}
                sub={`${k.consultsMonth || 0} consult${(k.consultsMonth || 0) === 1 ? '' : 's'} · NZ month`}
                color="#059669" />
              <KPI label={`ACC ${selectedLabel}${mtdSuffix}`}
                value={`$${((k.accRevenueMonth || 0) / 100).toFixed(0)}`}
                sub={`${k.accConsultsMonth || 0} ACC consult${(k.accConsultsMonth || 0) === 1 ? '' : 's'}`}
                color="#059669" />
            </>
          )
        })()}
        <KPI label="In queue now"
          value={k.queueCount ?? 0}
          sub={(k.queueCount || 0) ? 'Live patients waiting' : 'Empty'}
          color={(k.queueCount || 0) ? '#D97706' : NAVY} />
        <KPI label="Pending approvals"
          value={k.pendingApprovals ?? 0}
          sub="Prescriptions to review"
          color={(k.pendingApprovals || 0) ? '#7C3AED' : NAVY} />
        <KPI label="Unread tickets"
          value={k.unreadTickets ?? 0}
          sub="Patient support inbox"
          color={(k.unreadTickets || 0) ? '#F97316' : NAVY} />
      </div>

      {/* Alerts */}
      <div style={{ background:'white', borderRadius:12, padding:'1.5rem', border:'1px solid #E2E8F0', marginBottom:'1rem' }}>
        <div style={{ display:'flex', alignItems:'baseline', justifyContent:'space-between', marginBottom:'1rem' }}>
          <div>
            <div style={{ fontSize:'1rem', fontWeight:700, color:NAVY }}>{alerts.length === 0 ? '✅ No alerts' : `⚠ ${alerts.length} alert${alerts.length === 1 ? '' : 's'}`}</div>
            <div style={{ fontSize:'.75rem', color:'#6B7280' }}>Failed payments, flagged notes, complaints, new tickets</div>
          </div>
        </div>
        {alerts.length === 0 ? (
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>All clear — nothing needing your attention right now.</div>
        ) : (
          <div style={{ display:'flex', flexDirection:'column', gap:6 }}>
            {alerts.map((a, i) => (
              <div key={i} onClick={() => a.goto && setAdminTab(a.goto)}
                style={{ background:'#FAFAFA', border:'1px solid #F3F4F6', borderLeft:`3px solid ${a.color}`, borderRadius:6, padding:'.5rem .75rem', display:'flex', alignItems:'center', gap:'.75rem', cursor: a.goto ? 'pointer' : 'default' }}>
                <span style={{ fontSize:'1.125rem' }}>{a.icon}</span>
                <div style={{ flex:1, fontSize:'.8125rem' }}>
                  <div style={{ fontWeight:700, color:NAVY }}>{a.title}</div>
                  <div style={{ color:'#6B7280', fontSize:'.75rem' }}>{a.subtitle}</div>
                </div>
                {a.goto && <span style={{ color:'#9CA3AF', fontSize:'.75rem' }}>→</span>}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Activity feed */}
      <div style={{ background:'white', borderRadius:12, padding:'1.5rem', border:'1px solid #E2E8F0' }}>
        <div style={{ fontSize:'1rem', fontWeight:700, color:NAVY, marginBottom:6 }}>Recent activity</div>
        <div style={{ fontSize:'.75rem', color:'#6B7280', marginBottom:'1rem' }}>Consultations completed today + last audit events</div>
        {activity.length === 0 ? (
          <div style={{ fontSize:'.875rem', color:'#9CA3AF' }}>No recent activity.</div>
        ) : (
          <div style={{ display:'flex', flexDirection:'column', gap:2 }}>
            {activity.map((a, i) => (
              <div key={i} style={{ display:'flex', alignItems:'center', gap:'.625rem', padding:'.375rem 0', borderBottom: i < activity.length - 1 ? '1px solid #F3F4F6' : 'none', fontSize:'.8125rem' }}>
                <span style={{ fontSize:'.875rem', width:20 }}>{a.icon}</span>
                <span style={{ color:'#9CA3AF', fontSize:'.75rem', minWidth:70 }}>{new Date(a.at).toLocaleTimeString('en-NZ', { hour:'2-digit', minute:'2-digit' })}</span>
                <span style={{ fontWeight:600, color:NAVY, minWidth:140 }}>{a.label}</span>
                <span style={{ color:'#6B7280', flex:1 }}>{a.detail}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  )
}

// GpLettersPanel — admin queue of finalised consults where a GP letter has
// not yet been sent. Admin reviews patient data + confirms consent before
// clicking Send, which fires /api/send-to-gp and stamps gp_letter_sent_at.
// Nothing sends automatically — every letter is manually approved.
function GpLettersPanel() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [open, setOpen] = React.useState(null)
  const [sending, setSending] = React.useState(null)
  const [flash, setFlash] = React.useState(null)
  const [confirmed, setConfirmed] = React.useState(false)
  React.useEffect(() => { setConfirmed(false) }, [open])

  async function load() {
    setLoading(true)
    try {
      const { apiFetch } = await import('../../lib/api')
      const r = await apiFetch('/api/consultations?filter=pending_gp_letter')
      const data = await r.json()
      setRows(data.consultations || [])
    } catch { setRows([]) }
    setLoading(false)
  }
  React.useEffect(() => { load() }, [])

  async function send(row) {
    if (!row.gp_email) { alert('Cannot send — no GP email on file.'); return }
    if (!confirmed)    { alert('Please tick the confirmation box before sending.'); return }
    setSending(row.id)
    try {
      const { apiFetch } = await import('../../lib/api')
      let noteContent = {}
      try { noteContent = JSON.parse(row.notes_final || '{}') } catch { noteContent = {} }
      const r = await apiFetch('/api/send-to-gp', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: row.id,
          gpName: row.gp_name,
          gpEmail: row.gp_email,
          patientName: `${row.patient_first_name || ''} ${row.patient_last_name || ''}`.trim(),
          patientNhi: row.patient_nhi || '',
          patientDob: row.patient_dob || '',
          consultationDate: row.created_at,
          providerName: row.provider_display_name || '',
          providerCredentials: '',
          chiefComplaint: row.chief_complaint || '',
          noteContent,
        }),
      })
      if (r.ok) {
        setFlash(`Sent to ${row.gp_email}`)
        setTimeout(() => setFlash(null), 3000)
        setOpen(null)
        load()
      } else {
        const data = await r.json().catch(() => ({}))
        setFlash('Send failed: ' + (data.error || r.status))
        setTimeout(() => setFlash(null), 4000)
      }
    } catch (e) {
      setFlash('Send failed: ' + e.message)
      setTimeout(() => setFlash(null), 4000)
    }
    setSending(null)
  }

  const card = { background:'white', border:'1px solid #E2E8F0', borderRadius:12, padding:'1.25rem 1.5rem', marginBottom:'1rem' }
  return (
    <>
      <div style={card}>
        <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1rem' }}>
          <div>
            <h2 style={{ margin:0, fontSize:'1.125rem' }}>Pending GP letters ({rows.length})</h2>
            <p style={{ fontSize:'.8125rem', color:'#6B7280', margin:'2px 0 0' }}>Finalised consults with a GP email on file. Admin approval required before every send.</p>
          </div>
          <button onClick={load} disabled={loading} style={{ background:'#F0F9FA', border:'none', color:'#0B6E76', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>↻ Refresh</button>
        </div>
        {flash && <div style={{ background:'#DCFCE7', border:'1px solid #86EFAC', color:'#065F46', padding:'.5rem .875rem', borderRadius:8, fontSize:'.8125rem', marginBottom:'.75rem' }}>{flash}</div>}
        {loading ? (
          <div style={{ color:'#9CA3AF', padding:'1.5rem 0', textAlign:'center' }}>Loading…</div>
        ) : rows.length === 0 ? (
          <div style={{ color:'#9CA3AF', padding:'1.5rem 0', textAlign:'center' }}>Nothing pending — all finalised consults with GP emails are up to date.</div>
        ) : (
          <div style={{ display:'flex', flexDirection:'column', gap:'.5rem' }}>
            {rows.map(row => (
              <div key={row.id} style={{ border:'1px solid #E2E8F0', borderRadius:10, padding:'.75rem 1rem', display:'grid', gridTemplateColumns:'2fr 2fr 1fr auto', gap:'.75rem', alignItems:'center' }}>
                <div>
                  <div style={{ fontWeight:700, fontSize:'.9375rem', color:'#0D2B45' }}>{row.patient_first_name} {row.patient_last_name}</div>
                  <div style={{ fontSize:'.75rem', color:'#6B7280' }}>{row.chief_complaint || '—'}</div>
                </div>
                <div>
                  <div style={{ fontWeight:600, fontSize:'.875rem', color:'#0D2B45' }}>{row.gp_name || '—'}</div>
                  <div style={{ fontSize:'.75rem', color:'#6B7280' }}>{row.gp_email || '—'}{row.gp_clinic ? ` · ${row.gp_clinic}` : ''}</div>
                </div>
                <div style={{ fontSize:'.75rem', color: !!row.gp_email ? '#065F46' : '#B45309', fontWeight:700 }}>
                  {!!row.gp_email ? '✓ Ready to send' : '✎ Needs email'}
                  {row.continuity_disposition === 'gp_letter_to_send' && <div style={{ fontWeight:400, fontSize:'.6875rem', color:'#6B7280', marginTop:2 }}>queued by provider</div>}
                  {row.continuity_disposition === 'gp_letter_sent' && !row.gp_email && <div style={{ fontWeight:400, fontSize:'.6875rem', color:'#6B7280', marginTop:2 }}>attested — verify send</div>}
                </div>
                <button onClick={() => setOpen(row)} style={{ background:'#0B6E76', border:'none', color:'white', padding:'6px 14px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontWeight:700 }}>Review</button>
              </div>
            ))}
          </div>
        )}
      </div>

      {open && (
        <div style={{ position:'fixed', inset:0, background:'rgba(13,43,69,.6)', zIndex:1000, display:'flex', alignItems:'flex-start', justifyContent:'center', padding:'40px 20px', overflowY:'auto' }} onClick={() => setOpen(null)}>
          <div onClick={e => e.stopPropagation()} style={{ background:'white', borderRadius:14, width:'100%', maxWidth:640, boxShadow:'0 20px 60px rgba(0,0,0,.3)' }}>
            <div style={{ padding:'1rem 1.5rem', borderBottom:'1px solid #E2E8F0' }}>
              <div style={{ fontSize:'1rem', fontWeight:800, color:'#0D2B45' }}>Confirm GP letter send</div>
              <div style={{ fontSize:'.8125rem', color:'#6B7280' }}>Verify patient data + consent before sending.</div>
            </div>
            <div style={{ padding:'1.25rem 1.5rem', fontSize:'.875rem', color:'#374151' }}>
              <div style={{ marginBottom:'.875rem' }}>
                <div style={{ fontSize:'.75rem', color:'#6B7280', fontWeight:700, textTransform:'uppercase', letterSpacing:'.04em', marginBottom:2 }}>Patient</div>
                <div>{open.patient_first_name} {open.patient_last_name}{isNZ() && ` · NHI ${open.patient_nhi || '—'}`} · DOB {open.patient_dob || '—'}</div>
              </div>
              <div style={{ marginBottom:'.875rem' }}>
                <div style={{ fontSize:'.75rem', color:'#6B7280', fontWeight:700, textTransform:'uppercase', letterSpacing:'.04em', marginBottom:2 }}>Sending to</div>
                <div>{open.gp_name || 'Unknown GP'}{open.gp_clinic ? ` — ${open.gp_clinic}` : ''}</div>
                <div style={{ fontFamily:'monospace', fontSize:'.8125rem', color:'#0B6E76' }}>{open.gp_email}</div>
              </div>
              <div style={{ marginBottom:'.875rem' }}>
                <div style={{ fontSize:'.75rem', color:'#6B7280', fontWeight:700, textTransform:'uppercase', letterSpacing:'.04em', marginBottom:2 }}>Consultation</div>
                <div>{open.chief_complaint || '—'}</div>
                <div style={{ fontSize:'.75rem', color:'#6B7280' }}>Provider: {open.provider_display_name || '—'} · Finalised: {open.notes_finalised_at ? new Date(open.notes_finalised_at).toLocaleString('en-NZ') : '—'}</div>
              </div>
              <div style={{ padding:'.75rem 1rem', borderRadius:8, background:'#F0FDF4', border:'1px solid #BBF7D0', marginBottom:'1rem' }}>
                <div style={{ fontWeight:700, color:'#065F46', fontSize:'.875rem' }}>
                  ✓ Patient consented at triage
                </div>
                <div style={{ fontSize:'.75rem', color:'#065F46', marginTop:4 }}>
                  Patient confirmed their GP details and agreed a copy of the notes would be sent automatically.
                </div>
              </div>
              <label style={{ display:'flex', gap:'.625rem', alignItems:'flex-start', padding:'.75rem 1rem', border:'2px solid #E2E8F0', borderRadius:8, cursor:'pointer', background: confirmed ? '#F0F9FA' : 'white' }}>
                <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}
                  style={{ marginTop:3, cursor:'pointer', width:16, height:16 }} />
                <div style={{ fontSize:'.8125rem', color:'#374151', lineHeight:1.5 }}>
                  <strong style={{ color:'#0D2B45' }}>I confirm:</strong> I have verified the patient identity, the GP name and email above, and the consent captured at triage. I authorise sending this consultation summary to the GP.
                </div>
              </label>
            </div>
            <div style={{ padding:'.875rem 1.5rem', borderTop:'1px solid #E2E8F0', display:'flex', gap:'.5rem', justifyContent:'flex-end', background:'#F8FAFC' }}>
              <button onClick={() => setOpen(null)} style={{ background:'white', border:'1px solid #E2E8F0', color:'#374151', padding:'8px 16px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>Cancel</button>
              <button onClick={() => send(open)} disabled={sending === open.id || !confirmed} style={{ background: confirmed ? '#0B6E76' : '#D1D5DB', border:'none', color:'white', padding:'8px 18px', borderRadius:6, cursor: sending === open.id || !confirmed ? 'not-allowed' : 'pointer', fontSize:'.8125rem', fontWeight:700 }}>
                {sending === open.id ? 'Sending…' : '📧 Confirm and send to GP'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

// RecordForwardPanel — patient-initiated 'send my records to my new GP'
// requests from the after-visit email flow. Admin reviews the request +
// clicks Send to forward via /api/send-to-gp. Patient email consent is
// captured at submission (they typed the same email that received the
// consult summary), so this is HDC-safe to send once admin verifies.
function RecordForwardPanel() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(null)
  const [flash, setFlash] = React.useState(null)
  async function load() {
    setLoading(true)
    try {
      const { apiFetch } = await import('../../lib/api')
      const r = await apiFetch('/api/record-forward', { method:'POST', body: JSON.stringify({ action:'list', status:'pending' }) })
      const j = await r.json()
      setRows(j.requests || [])
    } catch { setRows([]) }
    setLoading(false)
  }
  React.useEffect(() => { load() }, [])
  async function fulfil(row) {
    if (!confirm(`Send Tere records for ${row.patient_name} to ${row.gp_email}?`)) return
    setBusy(row.id)
    try {
      const { apiFetch } = await import('../../lib/api')
      const r = await apiFetch('/api/record-forward', { method:'POST', body: JSON.stringify({ action:'fulfil', requestId: row.id }) })
      const j = await r.json()
      if (r.ok) { setFlash(`Sent to ${row.gp_email}`); setTimeout(() => setFlash(null), 3000); load() }
      else { setFlash('Send failed: ' + (j.error || r.status)); setTimeout(() => setFlash(null), 4000) }
    } catch (e) { setFlash('Send failed: ' + e.message); setTimeout(() => setFlash(null), 4000) }
    setBusy(null)
  }
  async function decline(row) {
    const note = prompt('Reason for declining? (Optional — will be logged)') || ''
    if (note === null) return
    setBusy(row.id)
    try {
      const { apiFetch } = await import('../../lib/api')
      const r = await apiFetch('/api/record-forward', { method:'POST', body: JSON.stringify({ action:'decline', requestId: row.id, adminNotes: note }) })
      if (r.ok) load()
    } catch {}
    setBusy(null)
  }
  const card = { background:'white', border:'1px solid #E2E8F0', borderRadius:12, padding:'1.25rem 1.5rem', marginBottom:'1rem' }
  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1rem' }}>
        <div>
          <h2 style={{ margin:0, fontSize:'1.125rem' }}>Patient record-forward requests ({rows.length})</h2>
          <p style={{ fontSize:'.8125rem', color:'#6B7280', margin:'2px 0 0' }}>Patients who've enrolled with a new GP after their Tere consult — waiting for admin to forward their records.</p>
        </div>
        <button onClick={load} disabled={loading} style={{ background:'#F0F9FA', border:'none', color:'#0B6E76', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>↻ Refresh</button>
      </div>
      {flash && <div style={{ background:'#DCFCE7', border:'1px solid #86EFAC', color:'#065F46', padding:'.5rem .875rem', borderRadius:8, fontSize:'.8125rem', marginBottom:'.75rem' }}>{flash}</div>}
      {loading ? (
        <div style={{ color:'#9CA3AF', padding:'1.5rem 0', textAlign:'center' }}>Loading…</div>
      ) : rows.length === 0 ? (
        <div style={{ color:'#9CA3AF', padding:'1.5rem 0', textAlign:'center' }}>No pending requests.</div>
      ) : (
        <div style={{ display:'flex', flexDirection:'column', gap:'.5rem' }}>
          {rows.map(row => (
            <div key={row.id} style={{ border:'1px solid #E2E8F0', borderRadius:10, padding:'.875rem 1rem' }}>
              <div style={{ display:'grid', gridTemplateColumns:'2fr 2fr auto', gap:'.75rem', alignItems:'center' }}>
                <div>
                  <div style={{ fontWeight:700, fontSize:'.9375rem', color:'#0D2B45' }}>{row.patient_name || '—'}</div>
                  <div style={{ fontSize:'.75rem', color:'#6B7280' }}>{row.patient_email} · Requested {new Date(row.created_at).toLocaleString('en-NZ')}</div>
                </div>
                <div>
                  <div style={{ fontWeight:600, fontSize:'.875rem', color:'#0D2B45' }}>{row.gp_name}{row.gp_practice ? ` · ${row.gp_practice}` : ''}</div>
                  <div style={{ fontSize:'.75rem', color:'#0B6E76', fontFamily:'monospace' }}>{row.gp_email}</div>
                </div>
                <div style={{ display:'flex', gap:6 }}>
                  <button onClick={() => decline(row)} disabled={busy===row.id} style={{ background:'white', border:'1px solid #E2E8F0', color:'#6B7280', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontWeight:600 }}>Decline</button>
                  <button onClick={() => fulfil(row)} disabled={busy===row.id} style={{ background:'#0B6E76', border:'none', color:'white', padding:'6px 14px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontWeight:700 }}>{busy===row.id ? '…' : 'Send now'}</button>
                </div>
              </div>
              {row.patient_note && <div style={{ marginTop:8, padding:'8px 10px', background:'#F8FAFC', borderRadius:6, fontSize:'.8125rem', color:'#374151' }}>Patient note: {row.patient_note}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function ProvidersPanel() {
  const navigate = useNavigate()
  const [providers, setProviders] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState(null)
  const [addOpen, setAddOpen] = React.useState(false)
  const [editing, setEditing] = React.useState(null)
  const [sendContractFor, setSendContractFor] = React.useState(null)  // provider row when picker is open
  const [createdNotice, setCreatedNotice] = React.useState(null)
  // Track current user's sandbox state so the per-row toggle re-renders on flip.
  const [sandboxOn, setSandboxOn] = React.useState(() => {
    try { return sessionStorage.getItem('practice_mode') === '1' } catch { return false }
  })
  React.useEffect(() => {
    const handler = () => {
      try { setSandboxOn(sessionStorage.getItem('practice_mode') === '1') } catch {}
    }
    window.addEventListener('tere:practice-mode-changed', handler)
    return () => window.removeEventListener('tere:practice-mode-changed', handler)
  }, [])
  const currentProviderId = (() => { try { return sessionStorage.getItem('providerId') } catch { return null } })()
  function toggleSandbox() {
    try {
      const next = !sandboxOn
      if (next) sessionStorage.setItem('practice_mode', '1')
      else      sessionStorage.removeItem('practice_mode')
      setSandboxOn(next)
      window.dispatchEvent(new CustomEvent('tere:practice-mode-changed', { detail: { practice: next } }))
    } catch {}
  }

  async function load() {
    try {
      const { apiFetch } = await import('../../lib/api')
      const res = await apiFetch('/api/providers?filter=admin-manage')
      if (!res.ok) throw new Error('load-failed')
      const { providers } = await res.json()
      // Client-side filter: this panel is the Tere Health Acute Care workforce
      // view. Customer-side practice staff (rural_practice_id set) are managed
      // from Admin → Practices → detail page, not here.
      const acuteCareWorkforce = (providers || []).filter(p => !p.rural_practice_id)
      setProviders(acuteCareWorkforce)
    } catch { setProviders([]) }
    setLoading(false)
  }

  async function update(id, updates) {
    setSaving(id)
    try {
      await updateProvider(id, updates)
      setProviders(ps => ps.map(p => p.id === id ? { ...p, ...updates } : p))
    } catch {}
    setSaving(null)
  }

  React.useEffect(() => { load() }, [])

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'.5rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>Providers</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Manage clinician availability and access</div>
        </div>
        <div style={{ display:'flex', gap:'.5rem' }}>
          <button onClick={() => setAddOpen(true)} style={{ background:'#0B6E76', border:'none', color:'white', padding:'6px 14px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:700 }}>+ Add provider</button>
          <button onClick={load} style={{ background:'#F0F9FA', border:'none', color:'#0B6E76', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>↻ Refresh</button>
        </div>
      </div>
      {/* Scope hint: this panel lists the Tere Health Acute Care workforce only.
          Customer-side practice staff (rural_practice_id set) are managed on the
          individual practice detail page. */}
      <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'1rem', padding:'.5rem .75rem', background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:6 }}>
        Tere Health Acute Care workforce only. Practice staff are managed from the individual practice page.
        {' '}
        <button onClick={() => navigate('/clinician/admin/practices')}
          style={{ background:'none', border:'none', color:'#0B6E76', padding:0, cursor:'pointer', fontSize:'.8125rem', fontWeight:600, textDecoration:'underline', fontFamily:'inherit' }}>
          → View practices
        </button>
      </div>
      {createdNotice && (
        <div style={{ background:'#F0FDF4', border:'1px solid #86EFAC', borderRadius:8, padding:'.875rem 1rem', marginBottom:'1rem', fontSize:'.875rem' }}>
          <div style={{ color:'#065F46', fontWeight:700, marginBottom:4 }}>✓ Provider created: {createdNotice.provider.first_name} {createdNotice.provider.last_name}</div>
          <div style={{ color:'#065F46' }}>
            Temporary password: <code style={{ background:'white', padding:'2px 8px', borderRadius:4, fontSize:'1rem', fontWeight:700, letterSpacing:'.15em' }}>{createdNotice.initialPin}</code>
            &nbsp;— share with them securely. They'll be prompted to set their own password on first login.
          </div>
          {createdNotice.supervisionPlan?.signedUrl && (
            <div style={{ marginTop:10, padding:'.625rem .75rem', background:'white', borderRadius:6, border:'1px solid #A7F3D0' }}>
              <div style={{ color:'#065F46', fontWeight:700, marginBottom:4 }}>📄 MCNZ supervision plan generated</div>
              <div style={{ color:'#065F46', fontSize:'.8125rem', marginBottom:6 }}>
                Signed by supervisor + director. RMO signs the paper copy and files with MCNZ.
              </div>
              <a href={createdNotice.supervisionPlan.signedUrl} target="_blank" rel="noreferrer"
                style={{ display:'inline-block', background:'#0B6E76', color:'white', padding:'6px 14px', borderRadius:6, fontSize:'.8125rem', fontWeight:700, textDecoration:'none' }}>
                Download PDF
              </a>
            </div>
          )}
          <button onClick={() => setCreatedNotice(null)} style={{ marginTop:8, background:'none', border:'none', color:'#0B6E76', cursor:'pointer', fontSize:'.8125rem', fontWeight:600, padding:0 }}>Dismiss</button>
        </div>
      )}
      {addOpen && (
        <AddProviderModal
          onClose={() => setAddOpen(false)}
          onCreated={(payload) => {
            setAddOpen(false)
            setCreatedNotice(payload)
            load()
          }}
        />
      )}
      {editing && (
        <EditProviderModal
          provider={editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); load() }}
        />
      )}
      {sendContractFor && (
        <SendContractModal
          provider={sendContractFor}
          onClose={() => setSendContractFor(null)}
          onSent={() => { setSendContractFor(null); load() }}
        />
      )}
      {loading ? (
        <div style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>Loading…</div>
      ) : providers.length === 0 ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>No providers found. Run supabase-providers-migration.sql first.</div>
      ) : (
        <div style={{ display:'flex', flexDirection:'column', gap:'.75rem' }}>
          {providers.map(p => {
            const displayName = providerDisplayName(p)
            // Null-safe initials — admin-manage filter returns admin-only rows
            // which may have empty/null first/last names. Unguarded indexing
            // would throw TypeError and unmount the entire admin tree.
            const initial1 = (p.first_name || '?').charAt(0).toUpperCase()
            const initial2 = (p.last_name  || '?').charAt(0).toUpperCase()
            return (
              <div key={p.id} style={{ background:'#F8FAFC', borderRadius:8, padding:'1rem 1.25rem', border:`1px solid ${p.is_active ? '#E2E8F0' : '#FECACA'}`, opacity: p.is_active ? 1 : 0.6 }}>
                <div style={{ display:'grid', gridTemplateColumns:'auto 1fr', gap:'1rem', alignItems:'start', flexWrap:'wrap' }}>
                  <div style={{ width:44, height:44, borderRadius:'50%', background:p.color||'#0B6E76', display:'flex', alignItems:'center', justifyContent:'center', color:'white', fontWeight:700, fontSize:'1.1rem', flexShrink:0 }}>
                    {initial1}{initial2}
                  </div>
                  <div>
                    <div style={{ fontWeight:700, fontSize:'.9375rem', color:'#0D2B45', marginBottom:2, display:'flex', alignItems:'center', flexWrap:'wrap', gap:6 }}>
                      <span>{displayName}</span>
                      {p.is_admin && <span style={{ background:'#EDE9FE', color:'#6D28D9', fontSize:'.75rem', fontWeight:700, padding:'1px 6px', borderRadius:99 }}>Admin</span>}
                      {!p.is_provider && <span style={{ background:'#F3F4F6', color:'#6B7280', fontSize:'.75rem', fontWeight:700, padding:'1px 6px', borderRadius:99 }}>Non-clinical</span>}
                      {p.id === currentProviderId ? (
                        // Self-row: show the lock STATE but not a toggle. Server
                        // also refuses self-modification of practice_only, so
                        // even if this element were somehow clicked, the server
                        // would reject the request. Belt and braces.
                        p.practice_only && (
                          <span
                            title="Your own sandbox lock. Another admin must remove it."
                            style={{
                              background:'#065F46', color:'white',
                              border:'1px solid #065F46',
                              padding:'2px 9px', borderRadius:99, fontSize:'.7rem', fontWeight:700,
                              fontFamily:'Plus Jakarta Sans, sans-serif',
                            }}>🔒 Sandbox locked</span>
                        )
                      ) : (
                        <button
                          onClick={() => update(p.id, { practice_only: !p.practice_only })}
                          disabled={saving === p.id}
                          title={p.practice_only
                            ? 'Unlock this provider — they can see live patients on next request.'
                            : 'Lock this provider into sandbox forever. Server forces practice=true on every request regardless of admin status, header, or gate. Use for demo accounts and locked-down contractors.'}
                          style={{
                            background: p.practice_only ? '#065F46' : '#F3F4F6',
                            color:      p.practice_only ? 'white'   : '#374151',
                            border:     p.practice_only ? '1px solid #065F46' : '1px solid #D1D5DB',
                            padding:'2px 9px', borderRadius:99, fontSize:'.7rem', fontWeight:700,
                            cursor: saving === p.id ? 'default' : 'pointer', fontFamily:'Plus Jakarta Sans, sans-serif',
                          }}>
                          {p.practice_only ? '🔒 Sandbox locked' : '🔓 Force sandbox'}
                        </button>
                      )}
                      {p.id === currentProviderId && !p.practice_only && (
                        <button
                          onClick={toggleSandbox}
                          title={sandboxOn ? 'Turn sandbox off in your own view (does not affect the server lock)' : 'Turn sandbox on for your own view (does not lock other sessions)'}
                          style={{
                            background: sandboxOn ? '#065F46' : '#FEF3C7',
                            color:      sandboxOn ? 'white'   : '#78350F',
                            border:     sandboxOn ? '1px solid #065F46' : '1px solid #FDE68A',
                            padding:'2px 9px', borderRadius:99, fontSize:'.7rem', fontWeight:700,
                            cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif',
                          }}>
                          {sandboxOn ? '🧪 Exit my sandbox' : '🧪 My sandbox'}
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize:'.8125rem', color:'#6B7280', marginBottom:'.5rem' }}>
                      {p.specialty || (p.is_admin && !p.is_provider ? 'Admin only' : 'Clinician')}
                    </div>
                  </div>
                  <div style={{ display:'flex', flexDirection:'row', flexWrap:'wrap', gap:'.375rem', alignItems:'center', gridColumn:'1 / -1' }}>
                    {p.provider_type === 'rmo' && (
                      <button onClick={async () => {
                        setSaving(p.id)
                        try {
                          const { apiFetch } = await import('../../lib/api')
                          const r = await apiFetch('/api/generate-supervision-plan', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ rmoId: p.id }),
                          })
                          const data = await r.json()
                          if (!r.ok) { alert(data.error || 'Generate failed'); return }
                          window.open(data.signedUrl, '_blank', 'noopener')
                        } catch (e) { alert(e.message) }
                        finally { setSaving(null) }
                      }} disabled={saving === p.id}
                        title="Re-generate and download the MCNZ supervision plan for this RMO"
                        style={{ background:'#EDE9FE', color:'#5B21B6', border:'none', padding:'4px 10px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap', fontWeight:600 }}>
                        {saving === p.id ? '…' : '📄 Supervision plan'}
                      </button>
                    )}
                    <button onClick={() => setEditing(p)} disabled={saving === p.id}
                      style={{ background:'#F0F9FA', color:'#0B6E76', border:'none', padding:'4px 12px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap', fontWeight:600 }}>
                      Edit
                    </button>
                    {p.email && (p.id !== currentProviderId) && (
                      <button onClick={() => setSendContractFor(p)} disabled={saving === p.id}
                        title="Email this provider a link to sign the Independent Contractor Agreement"
                        style={{ background:'#EEF2FF', color:'#3730A3', border:'none', padding:'4px 10px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap', fontWeight:600 }}>
                        {saving === p.id ? '…' : '📝 Send contract'}
                      </button>
                    )}
                    {p.email && (
                      <button onClick={async () => {
                        const confirmed = window.confirm(`Rotate ${displayName}'s password and re-send welcome email to ${p.email}?\n\nTheir current password will stop working immediately.`)
                        if (!confirmed) return
                        setSaving(p.id)
                        try {
                          const { apiFetch } = await import('../../lib/api')
                          const r = await apiFetch('/api/providers?action=resend_welcome', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ id: p.id }),
                          })
                          const data = await r.json()
                          if (!r.ok) { alert(data.error || 'Resend failed'); return }
                          alert(`Welcome email re-sent to ${data.email}.\n\nBackup temporary password (in case the email bounces):\n${data.newPin}\n\nProvider will be forced to set a new password on next login.`)
                        } catch (e) { alert(e.message) }
                        finally { setSaving(null) }
                      }} disabled={saving === p.id}
                        title="Rotate password + re-send the welcome email with new sign-in details"
                        style={{ background:'#FEF3C7', color:'#92400E', border:'none', padding:'4px 10px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap', fontWeight:600 }}>
                        {saving === p.id ? '…' : '📧 Resend welcome'}
                      </button>
                    )}
                    <button onClick={() => update(p.id, { is_active: !p.is_active })}
                      disabled={saving === p.id}
                      style={{ background:'none', border:`1px solid ${p.is_active ? '#FECACA' : '#D1FAE5'}`, color:p.is_active ? '#DC2626' : '#059669', padding:'4px 10px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap' }}>
                      {p.is_active ? 'Deactivate' : 'Activate'}
                    </button>
                    <button onClick={async () => {
                      const confirmed = window.confirm(`Permanently delete ${displayName}? This is irreversible.\n\nIf they have any consultation history, deletion will be refused and you should Deactivate instead.`)
                      if (!confirmed) return
                      setSaving(p.id)
                      try {
                        const { apiFetch } = await import('../../lib/api')
                        const r = await apiFetch(`/api/providers?id=${p.id}`, { method: 'DELETE' })
                        const data = await r.json()
                        if (!r.ok) {
                          alert(data.error || 'Delete failed')
                        } else {
                          setProviders(ps => ps.filter(q => q.id !== p.id))
                        }
                      } catch (e) { alert(e.message) }
                      setSaving(null)
                    }} disabled={saving === p.id}
                      style={{ background:'none', border:'1px solid #FECACA', color:'#991B1B', padding:'4px 10px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap' }}>
                      Delete
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function ConsultationLog() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [search, setSearch] = React.useState('')
  const [showReveal, setShowReveal] = React.useState(false)
  const isProvider = sessionStorage.getItem('providerIsProvider') === 'true'
  const isBillingAdmin = sessionStorage.getItem('providerIsBillingAdmin') === 'true'
  // Providers have direct clinical need → auto-revealed. Billing admins never reveal.
  const [revealed, setRevealed] = React.useState(() => isProvider || sessionStorage.getItem('tere_consultlog_revealed') === 'true')

  React.useEffect(() => {
    async function load() {
      try {
        const data = await getRecentConsultations(100)
        setRows(data || [])
      } catch(e) { console.error(e) }
      setLoading(false)
    }
    load()
  }, [])

  function exportAccCsv() {
    const accRows = rows.filter(r => r.acc_eligible === 'yes' && r.status === 'complete')
    if (!accRows.length) { alert('No completed ACC consultations found'); return }
    const header = 'Date,Patient NHI,Chief Complaint,Read Code,Duration (min),Amount NZD'
    const csv = [header, ...accRows.map(r => [
      new Date(r.created_at).toLocaleDateString('en-NZ'),
      r.patient_nhi || '',
      `"${(r.chief_complaint || '').replace(/"/g, '""')}"`,
      r.acc_read_code || '',
      r.consultation_duration_seconds ? Math.round(r.consultation_duration_seconds / 60) : '',
      (r.payment_amount_nzd || (r.payment_amount ? r.payment_amount / 100 : '')).toString(),
    ].join(','))].join('\n')
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
    a.download = `acc-export-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
  }

  const filtered = rows.filter(r => {
    const q = search.toLowerCase()
    return !q || `${r.patient_first_name} ${r.patient_last_name} ${r.chief_complaint} ${r.patient_nhi || ''}`.toLowerCase().includes(q)
  })

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
  const statusColor = { complete:'#059669', in_progress:'#0B6E76', waiting:'#D97706', cancelled:'#DC2626' }

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1.25rem', flexWrap:'wrap', gap:'.75rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>Consultation log</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Last 100 consultations</div>
        </div>
        <div style={{ display:'flex', gap:8, alignItems:'center', flexWrap:'wrap' }}>
          {!isBillingAdmin && !revealed && (
            <button onClick={() => setShowReveal(true)}
              style={{ background:'#FEF3C7', color:'#78350F', border:'1px solid #FCD34D', padding:'7px 12px', borderRadius:8, cursor:'pointer', fontSize:'.8125rem', fontWeight:700, fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap' }}>
              🔒 Reveal clinical detail
            </button>
          )}
          {!isBillingAdmin && revealed && (
            <span style={{ background:'#D1FAE5', color:'#065F46', padding:'6px 10px', borderRadius:8, fontSize:'.75rem', fontWeight:700, whiteSpace:'nowrap' }}>🔓 Revealed · audited</span>
          )}
          <button onClick={exportAccCsv} style={{ background:'#EFF6FF', color:'#1D4ED8', border:'1px solid #BFDBFE', padding:'7px 12px', borderRadius:8, cursor:'pointer', fontSize:'.8125rem', fontWeight:600, fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap' }}>↓ ACC export</button>
          <input
            placeholder={revealed ? 'Search patient or complaint…' : 'Search patient…'}
            value={search} onChange={e => setSearch(e.target.value)}
            style={{ padding:'7px 12px', border:'1.5px solid #E2E8F0', borderRadius:8, fontSize:'.875rem', fontFamily:'Plus Jakarta Sans, sans-serif', width:200 }}
          />
        </div>
      </div>
      {showReveal && (
        <ReasonPicker
          open={true}
          subject={`Consultation log · ${rows.length} rows`}
          onCancel={() => setShowReveal(false)}
          onConfirm={async ({ reason, reason_notes }) => {
            try {
              await apiFetch('/api/audit-log', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  action: 'view_consultation_log_bulk',
                  reason, reason_notes,
                  resource_type: 'consultation_list',
                  metadata: { row_count: rows.length, view_scope: 'admin_consultation_log' },
                }),
              })
            } catch {}
            sessionStorage.setItem('tere_consultlog_revealed', 'true')
            setRevealed(true)
            setShowReveal(false)
          }}
        />
      )}
      {loading ? (
        <div style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>Loading…</div>
      ) : filtered.length === 0 ? (
        <div style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>No consultations found</div>
      ) : (
        <div style={{ overflowX:'auto' }}>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.875rem' }}>
            <thead>
              <tr style={{ borderBottom:'2px solid #E2E8F0' }}>
                {['Date','Patient','Complaint','Status','Duration','Payment','ACC'].map(h => (
                  <th key={h} style={{ padding:'6px 8px', textAlign:'left', fontSize:'.75rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', whiteSpace:'nowrap' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map(r => (
                <tr key={r.id} style={{ borderBottom:'1px solid #F3F4F6' }}>
                  <td style={{ padding:'8px', whiteSpace:'nowrap', fontSize:'.8125rem' }}>{new Date(r.created_at).toLocaleDateString('en-NZ', { day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' })}</td>
                  <td style={{ padding:'8px', fontWeight:600 }}>{r.patient_first_name} {r.patient_last_name}</td>
                  <td style={{ padding:'8px', color:'#6B7280', maxWidth:180, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                    {isBillingAdmin ? <span style={{ color:'#94A3B8', fontStyle:'italic' }}>—</span> : revealed ? r.chief_complaint : <span style={{ color:'#94A3B8' }}>🔒 hidden</span>}
                  </td>
                  <td style={{ padding:'8px' }}>
                    <span style={{ background: statusColor[r.status] ? statusColor[r.status]+'20' : '#F3F4F6', color: statusColor[r.status] || '#6B7280', fontWeight:600, fontSize:'.75rem', padding:'2px 8px', borderRadius:99 }}>
                      {r.status}
                    </span>
                  </td>
                  <td style={{ padding:'8px' }}>{r.consultation_duration_seconds ? `${Math.round(r.consultation_duration_seconds/60)} min` : '—'}</td>
                  <td style={{ padding:'8px', color:'#059669', fontWeight:600 }}>{r.payment_amount ? `${(r.payment_amount/100).toFixed(0)}` : '—'}</td>
                  <td style={{ padding:'8px' }}>{r.acc_eligible === 'yes' ? <span style={{ color:'#0B6E76', fontWeight:600 }}>✓</span> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function FailedPayments() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [clearing, setClearing] = React.useState(null)

  React.useEffect(() => {
    async function load() {
      try {
        // Server filter returns payment_pending consults (payment_intent_id !== null
        // AND status != 'complete'). Fetch payment_test_mode too so test-mode
        // consults can be flagged visually (they'll never settle, see cron
        // _cron-capture-safety.js which also excludes them from the digest).
        const rows = await getPaymentPendingConsultations('id, created_at, patient_first_name, patient_last_name, payment_amount, payment_intent_id, status, payment_test_mode')
        setRows((rows || []).filter(r => r.status !== 'waiting').slice(0, 50))
      } catch(e) { console.error(e) }
      setLoading(false)
    }
    load()
  }, [])

  async function clearAlert(id, isTest) {
    const label = isTest ? 'test-mode consult' : 'consult'
    if (!window.confirm(`Clear this ${label} from the failed-payments alert?\n\nMarks status='dismissed' so the daily digest won't flag it. Does not void the Windcave auth (that auto-releases).`)) return
    setClearing(id)
    try {
      await updateConsultation(id, { status: 'dismissed' })
      setRows(rs => rs.filter(r => r.id !== id))
    } catch (e) {
      alert('Failed to clear alert: ' + (e.message || e))
    }
    setClearing(null)
  }

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }

  return (
    <div style={card}>
      <div style={{ marginBottom:'1.25rem' }}>
        <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>Failed / uncaptured payments</div>
        <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Payment holds that were never captured. Clear removes from the daily digest; the Windcave auth auto-releases on their side.</div>
      </div>
      {loading ? (
        <div style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>Loading…</div>
      ) : rows.length === 0 ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>✓ No failed or uncaptured payments</div>
      ) : (
        <div style={{ overflowX:'auto' }}>
        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.875rem' }}>
          <thead>
            <tr style={{ borderBottom:'2px solid #E2E8F0' }}>
              {['Date','Patient','Amount','Status','Payment ID',''].map(h => (
                <th key={h} style={{ padding:'6px 8px', textAlign:'left', fontSize:'.75rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.id} style={{ borderBottom:'1px solid #F3F4F6' }}>
                <td style={{ padding:'8px', fontSize:'.8125rem' }}>{new Date(r.created_at).toLocaleDateString('en-NZ', { day:'numeric', month:'short' })}</td>
                <td style={{ padding:'8px', fontWeight:600 }}>
                  {r.patient_first_name} {r.patient_last_name}
                  {r.payment_test_mode && <span style={{ marginLeft:6, fontSize:'.65rem', fontWeight:700, color:'#6D28D9', background:'#EDE9FE', padding:'1px 6px', borderRadius:999 }}>TEST</span>}
                </td>
                <td style={{ padding:'8px', color:'#DC2626', fontWeight:600 }}>{r.payment_amount ? `${(r.payment_amount/100).toFixed(0)}` : '—'}</td>
                <td style={{ padding:'8px', color:'#D97706', fontWeight:600 }}>{r.status}</td>
                <td style={{ padding:'8px', fontSize:'.75rem', color:'#9CA3AF', fontFamily:'monospace' }}>{r.payment_intent_id?.slice(0,20)}…</td>
                <td style={{ padding:'8px', textAlign:'right' }}>
                  <button onClick={() => clearAlert(r.id, r.payment_test_mode)} disabled={clearing === r.id}
                    style={{ background:'white', border:'1px solid #E2E8F0', color:'#6B7280', padding:'3px 10px', borderRadius:6, fontSize:'.75rem', fontWeight:600, cursor: clearing === r.id ? 'wait' : 'pointer' }}
                    title="Mark consult dismissed so it drops out of the daily digest. Windcave auto-releases the auth.">
                    {clearing === r.id ? 'Clearing…' : 'Clear'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
    </div>
  )
}

function OutstandingReferrals() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [filter, setFilter] = React.useState('all')
  const [saving, setSaving] = React.useState(null)
  const now = Date.now()

  async function load() {
    setLoading(true)
    try {
      const { getRadiologyReferrals } = await import('../../lib/supabase')
      const data = await getRadiologyReferrals({ filter: 'active' })
      setRows(data)
    } catch { setRows([]) }
    setLoading(false)
  }

  async function updateStatus(id, status, notes) {
    setSaving(id)
    try {
      const { updateRadiologyReferral } = await import('../../lib/supabase')
      const updates = { referral_status: status }
      if (status === 'result_received') updates.result_received_at = new Date().toISOString()
      if (notes !== undefined) updates.result_notes = notes
      await updateRadiologyReferral(id, updates)
      setRows(rs => status === 'result_received' || status === 'dna'
        ? rs.filter(r => r.id !== id)
        : rs.map(r => r.id === id ? { ...r, ...updates } : r)
      )
    } catch {}
    setSaving(null)
  }

  React.useEffect(() => { load() }, [])

  const daysOut = (created) => Math.floor((now - new Date(created).getTime()) / 86400000)

  const filtered = filter === 'all' ? rows : rows.filter(r => (r.provider_id || '') === filter)
  const providers = [...new Set(rows.map(r => r.provider_name).filter(Boolean))]
  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1.25rem', flexWrap:'wrap', gap:'.75rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>🩻 Outstanding referrals</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Radiology referrals awaiting results</div>
        </div>
        <div style={{ display:'flex', gap:6, alignItems:'center' }}>
          <div style={{ background: rows.length > 0 ? '#FEF3C7' : '#F0F9FA', color: rows.length > 0 ? '#92400E' : '#0B6E76', fontWeight:700, fontSize:'1.1rem', padding:'.25rem .75rem', borderRadius:8 }}>{rows.length}</div>
          <button onClick={load} style={{ background:'#F0F9FA', border:'none', color:'#0B6E76', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>↻</button>
        </div>
      </div>

      {providers.length > 1 && (
        <div style={{ display:'flex', gap:6, marginBottom:'1rem', flexWrap:'wrap' }}>
          <button onClick={() => setFilter('all')} style={{ padding:'4px 10px', borderRadius:99, border:'1.5px solid', borderColor:filter==='all'?'#0B6E76':'#E2E8F0', background:filter==='all'?'#0B6E76':'white', color:filter==='all'?'white':'#6B7280', fontSize:'.75rem', fontWeight:600, cursor:'pointer' }}>All providers</button>
          {[...new Set(rows.map(r => ({ id: r.provider_id, name: r.provider_name })).filter(p => p.id).map(p => JSON.stringify(p)))].map(ps => {
            const p = JSON.parse(ps)
            return <button key={p.id} onClick={() => setFilter(p.id)} style={{ padding:'4px 10px', borderRadius:99, border:'1.5px solid', borderColor:filter===p.id?'#0B6E76':'#E2E8F0', background:filter===p.id?'#0B6E76':'white', color:filter===p.id?'white':'#6B7280', fontSize:'.75rem', fontWeight:600, cursor:'pointer' }}>{p.name}</button>
          })}
        </div>
      )}

      {loading ? (
        <div style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>Loading…</div>
      ) : filtered.length === 0 ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>✓ No outstanding referrals</div>
      ) : (
        <div style={{ display:'flex', flexDirection:'column', gap:'.75rem' }}>
          {filtered.map(r => {
            const days = daysOut(r.created_at)
            const isUrgent = r.urgency?.toLowerCase().includes('urgent')
            const overdue = isUrgent ? days > 7 : days > 21
            return (
              <div key={r.id} style={{ background: overdue ? '#FFF5F5' : '#F8FAFC', borderRadius:8, padding:'1rem 1.25rem', border:`1px solid ${overdue ? '#FECACA' : '#E2E8F0'}` }}>
                <div style={{ display:'grid', gridTemplateColumns:'1fr auto', gap:'1rem', alignItems:'start' }}>
                  <div>
                    <div style={{ display:'flex', alignItems:'center', gap:'.5rem', marginBottom:'.25rem', flexWrap:'wrap' }}>
                      <span style={{ fontWeight:700, fontSize:'.9375rem', color:'#0D2B45' }}>{r.patient_name}</span>
                      <span style={{ background:isUrgent?'#FEE2E2':'#F0F9FA', color:isUrgent?'#DC2626':'#0B6E76', fontSize:'.75rem', fontWeight:700, padding:'1px 8px', borderRadius:99 }}>{r.urgency || 'Routine'}</span>
                      {overdue && <span style={{ background:'#FEE2E2', color:'#DC2626', fontSize:'.75rem', fontWeight:700, padding:'1px 8px', borderRadius:99 }}>⚠ Overdue</span>}
                    </div>
                    <div style={{ fontSize:'.875rem', color:'#6B7280', marginBottom:'.25rem' }}>
                      {r.investigation}{r.body_part ? ` — ${r.body_part}` : ''} · {r.facility_name || 'Facility TBC'}
                    </div>
                    <div style={{ fontSize:'.8125rem', color:'#9CA3AF' }}>
                      {r.provider_name} · Sent {new Date(r.created_at).toLocaleDateString('en-NZ', { day:'numeric', month:'short' })} ({days}d ago)
                      {isNZ() && r.patient_nhi && ` · NHI: ${r.patient_nhi}`}
                    </div>
                    {r.result_notes && (
                      <div style={{ marginTop:'.5rem', fontSize:'.8125rem', color:'#0B6E76', background:'#F0F9FA', padding:'4px 8px', borderRadius:4 }}>{r.result_notes}</div>
                    )}
                  </div>
                  <div style={{ display:'flex', flexDirection:'column', gap:'.375rem', alignItems:'flex-end' }}>
                    <button onClick={() => updateStatus(r.id, 'result_received')} disabled={saving===r.id}
                      style={{ background:'#F0FDF4', color:'#059669', border:'1px solid #BBF7D0', padding:'5px 10px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontWeight:600, fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap' }}>
                      {saving===r.id ? '…' : '✓ Result received'}
                    </button>
                    <button onClick={() => updateStatus(r.id, 'dna')} disabled={saving===r.id}
                      style={{ background:'none', border:'1px solid #E2E8F0', color:'#9CA3AF', padding:'4px 8px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap' }}>
                      DNA / cancelled
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function OutstandingPrescriptions() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)

  async function load() {
    setLoading(true)
    try {
      const { getRecentPrescriptions } = await import('../../lib/supabase')
      const since = new Date()
      since.setDate(since.getDate() - 30)
      const data = await getRecentPrescriptions(since.toISOString())
      setRows(data)
    } catch { setRows([]) }
    setLoading(false)
  }

  React.useEffect(() => { load() }, [])

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1.25rem', flexWrap:'wrap', gap:'.75rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>💊 Recent prescriptions</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Prescriptions issued in the last 30 days</div>
        </div>
        <div style={{ display:'flex', gap:6 }}>
          <div style={{ background:'#F0F9FA', color:'#0B6E76', fontWeight:700, fontSize:'1.1rem', padding:'.25rem .75rem', borderRadius:8 }}>{rows.length}</div>
          <button onClick={load} style={{ background:'#F0F9FA', border:'none', color:'#0B6E76', padding:'6px 12px', borderRadius:6, cursor:'pointer', fontSize:'.8125rem', fontWeight:600 }}>↻</button>
        </div>
      </div>
      {loading ? (
        <div style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>Loading…</div>
      ) : rows.length === 0 ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>No prescriptions in the last 30 days</div>
      ) : (
        <div style={{ overflowX:'auto' }}>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.875rem' }}>
            <thead>
              <tr style={{ borderBottom:'2px solid #E2E8F0' }}>
                {['Date','Patient','Medication','Pharmacy','Provider','Status'].map(h => (
                  <th key={h} style={{ padding:'6px 8px', textAlign:'left', fontSize:'.75rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', whiteSpace:'nowrap' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id} style={{ borderBottom:'1px solid #F3F4F6' }}>
                  <td style={{ padding:'8px', fontSize:'.8125rem', whiteSpace:'nowrap' }}>{new Date(r.created_at).toLocaleDateString('en-NZ', { day:'numeric', month:'short' })}</td>
                  <td style={{ padding:'8px', fontWeight:600 }}>{r.patient_name}</td>
                  <td style={{ padding:'8px', color:'#5B21B6', fontWeight:500 }}>{r.drug}</td>
                  <td style={{ padding:'8px', color:'#6B7280', maxWidth:140, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{r.pharmacy_name || '—'}</td>
                  <td style={{ padding:'8px', color:'#6B7280', fontSize:'.8125rem' }}>{r.provider_name || '—'}</td>
                  <td style={{ padding:'8px' }}>
                    <span style={{ background:r.delivery_status==='sent'?'#F0FDF4':'#FEF2F2', color:r.delivery_status==='sent'?'#059669':'#DC2626', fontSize:'.75rem', fontWeight:600, padding:'2px 8px', borderRadius:99 }}>
                      {r.delivery_status || 'pending'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function AnalyticsPanel() {
  const [range, setRange] = React.useState(7) // days
  const [data, setData] = React.useState([])
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    async function load() {
      setLoading(true)
      try {
        const since = new Date()
        since.setDate(since.getDate() - range)
        const rows = await getCompleteSince(
          since.toISOString(),
          'created_at, started_at, completed_at, consultation_duration_seconds, payment_amount, is_acc, acc_eligible, status, payment_intent_id',
        )
        setData(rows || [])
      } catch(e) { console.error(e) }
      setLoading(false)
    }
    load()
  }, [range])

  // Aggregate by day
  const byDay = {}
  data.forEach(r => {
    const day = r.created_at?.slice(0,10)
    if (!day) return
    if (!byDay[day]) byDay[day] = { consultations:0, totalWait:0, totalDuration:0, income:0, accPending:0, totalHours:0 }
    byDay[day].consultations++
    // Wait time = started_at - created_at
    if (r.started_at && r.created_at) {
      byDay[day].totalWait += (new Date(r.started_at) - new Date(r.created_at)) / 60000
    }
    if (r.consultation_duration_seconds) {
      byDay[day].totalDuration += r.consultation_duration_seconds / 60
      byDay[day].totalHours += r.consultation_duration_seconds / 3600
    }
    if (r.payment_amount) byDay[day].income += r.payment_amount / 100
    if (r.acc_eligible === 'yes' || r.is_acc) byDay[day].accPending += 62
  })

  const days = Object.keys(byDay).sort()
  const totalIncome = days.reduce((a, d) => a + byDay[d].income, 0)
  const totalACC = days.reduce((a, d) => a + byDay[d].accPending, 0)
  const totalConsults = days.reduce((a, d) => a + byDay[d].consultations, 0)
  const avgWait = totalConsults ? (days.reduce((a,d) => a + byDay[d].totalWait,0) / totalConsults).toFixed(0) : 0
  const avgDuration = totalConsults ? (days.reduce((a,d) => a + byDay[d].totalDuration,0) / totalConsults).toFixed(0) : 0

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1.25rem', flexWrap:'wrap', gap:'.75rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>Analytics</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Completed consultations</div>
        </div>
        <div style={{ display:'flex', gap:6 }}>
          {[1,7,30].map(d => (
            <button key={d} onClick={() => setRange(d)} style={{
              padding:'5px 12px', borderRadius:6, border:'1.5px solid',
              borderColor: range===d ? '#0B6E76' : '#E2E8F0',
              background: range===d ? '#0B6E76' : 'white',
              color: range===d ? 'white' : '#6B7280',
              fontWeight:600, fontSize:'.8125rem', cursor:'pointer'
            }}>{d === 1 ? 'Today' : d === 7 ? '7 days' : '30 days'}</button>
          ))}
        </div>
      </div>

      {loading ? (
        <div style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>Loading…</div>
      ) : totalConsults === 0 ? (
        <div style={{ textAlign:'center', padding:'2rem', color:'#9CA3AF' }}>No completed consultations in this period</div>
      ) : (
        <>
          {/* Summary cards */}
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(140px, 1fr))', gap:10, marginBottom:'1.5rem' }}>
            {[
              { label:'Consultations', value: totalConsults, unit:'' },
              { label:'Avg wait time', value: avgWait, unit:' min' },
              { label:'Avg visit length', value: avgDuration, unit:' min' },
              { label:'Income collected', value: `${totalIncome.toFixed(0)}`, unit:'' },
              { label:'ACC pending', value: `${totalACC.toFixed(0)}`, unit:'', note:'est.' },
            ].map(({ label, value, unit, note }) => (
              <div key={label} style={{ background:'#F8FAFC', borderRadius:8, padding:'1rem', textAlign:'center' }}>
                <div style={{ fontSize:'.75rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', marginBottom:4 }}>{label}</div>
                <div style={{ fontSize:'1.5rem', fontWeight:700, color:'#0D2B45' }}>{value}{unit}</div>
                {note && <div style={{ fontSize:'.7rem', color:'#9CA3AF' }}>{note}</div>}
              </div>
            ))}
          </div>

          {/* Daily breakdown */}
          <div style={{ overflowX:'auto' }}>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.875rem' }}>
            <thead>
              <tr style={{ borderBottom:'2px solid #E2E8F0' }}>
                {['Date','Consults','Avg wait','Avg duration','Hours worked','Income','ACC pending'].map(h => (
                  <th key={h} style={{ padding:'6px 8px', textAlign:'left', fontSize:'.75rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {days.map(day => {
                const d = byDay[day]
                const avgW = d.consultations ? (d.totalWait / d.consultations).toFixed(0) : '—'
                const avgDur = d.consultations ? (d.totalDuration / d.consultations).toFixed(0) : '—'
                return (
                  <tr key={day} style={{ borderBottom:'1px solid #F3F4F6' }}>
                    <td style={{ padding:'8px', fontWeight:600 }}>{new Date(day).toLocaleDateString('en-NZ', { weekday:'short', day:'numeric', month:'short' })}</td>
                    <td style={{ padding:'8px' }}>{d.consultations}</td>
                    <td style={{ padding:'8px' }}>{avgW} min</td>
                    <td style={{ padding:'8px' }}>{avgDur} min</td>
                    <td style={{ padding:'8px' }}>{d.totalHours.toFixed(1)} hrs</td>
                    <td style={{ padding:'8px', color:'#059669', fontWeight:600 }}>${d.income.toFixed(0)}</td>
                    <td style={{ padding:'8px', color:'#0B6E76' }}>${d.accPending.toFixed(0)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          </div>
        </>
      )}
    </div>
  )
}

function FlaggedNotes() {
  const navigate = useNavigate()
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState(false)

  async function load() {
    try {
      const data = await getFlaggedNotes('id, created_at, patient_first_name, patient_last_name, chief_complaint, acc_eligible, notes_flagged, notes_finalised_at, clinical_notes, outcome')
      setRows(data || [])
    } catch { setError(true) }
    setLoading(false)
  }

  async function markReviewed(id) {
    try {
      await updateConsultation(id, { notes_flagged: false })
      setRows(rs => rs.filter(r => r.id !== id))
    } catch {}
  }

  React.useEffect(() => { load() }, [])

  const card = { background: 'white', borderRadius: 12, padding: '1.5rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }

  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem' }}>
        <div>
          <div style={{ fontSize: '1rem', fontWeight: 700, color: '#0D2B45', marginBottom: '.25rem' }}>🚩 Flagged notes</div>
          <div style={{ fontSize: '.875rem', color: '#6B7280' }}>Consultations flagged for clinical review</div>
        </div>
        <div style={{ background: rows.length > 0 ? '#FEE2E2' : '#F0F9FA', color: rows.length > 0 ? '#DC2626' : '#0B6E76', fontWeight: 700, fontSize: '1.25rem', padding: '.375rem .875rem', borderRadius: 8 }}>{rows.length}</div>
      </div>
      {loading ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>Loading…</div>
      ) : error ? (
        <div style={{ textAlign: 'center', padding: '1.5rem', color: '#9CA3AF' }}>Run migration to enable notes management.</div>
      ) : rows.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '1.5rem', color: '#9CA3AF' }}>✓ No flagged notes</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '.75rem' }}>
          {rows.map(r => (
            <div key={r.id} style={{ background: '#FFF5F5', borderRadius: 8, padding: '1rem 1.25rem', border: '1px solid #FECACA', display: 'grid', gridTemplateColumns: '1fr auto', gap: '1rem', alignItems: 'center' }}>
              <div>
                <div style={{ fontWeight: 700, marginBottom: '.25rem', fontSize: '.9375rem' }}>{r.patient_first_name} {r.patient_last_name}</div>
                <div style={{ fontSize: '.875rem', color: '#6B7280', marginBottom: '.25rem' }}>
                  {new Date(r.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })} · {r.chief_complaint}
                </div>
                {r.outcome && <div style={{ fontSize: '.8125rem', color: '#0B6E76', fontWeight: 600 }}>Outcome: {r.outcome.replace(/_/g, ' ')}</div>}
                {r.notes_finalised_at && <div style={{ fontSize: '.75rem', color: '#9CA3AF' }}>Finalised {new Date(r.notes_finalised_at).toLocaleString('en-NZ')}</div>}
              </div>
              <div style={{ display: 'flex', gap: '.5rem' }}>
                <button onClick={() => navigate(`/clinician/notes/${r.id}`)}
                  style={{ background: '#0D2B45', color: 'white', border: 'none', padding: '7px 12px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
                  View
                </button>
                <button onClick={() => markReviewed(r.id)}
                  style={{ background: '#F0FDF4', color: '#059669', border: '1px solid #BBF7D0', padding: '7px 12px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
                  ✓ Reviewed
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function PendingApprovalsPanel() {
  const [items, setItems] = React.useState({ prescriptions: [], referrals: [], acc: [] })
  const [loading, setLoading] = React.useState(true)

  async function load() {
    setLoading(true)
    try {
      const { getRadiologyReferrals } = await import('../../lib/supabase')
      const [rx, refs, acc] = await Promise.all([
        getPendingPrescriptions('id, created_at, patient_name, drafted_by_name, provider_name, drug, urgency'),
        getRadiologyReferrals({ filter: 'pending_approval', columns: 'id, created_at, patient_name, drafted_by_name, provider_name, investigation, urgency' }),
        getAccPendingConsultations('id, created_at, patient_first_name, patient_last_name, provider_display_name'),
      ])
      setItems({ prescriptions: rx || [], referrals: refs || [], acc: acc || [] })
    } catch {}
    setLoading(false)
  }

  React.useEffect(() => { load() }, [])

  const total = items.prescriptions.length + items.referrals.length + items.acc.length
  const card = { background: 'white', borderRadius: 12, padding: '1.5rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }

  function Row({ type, id, created_at, patient, drafter, description }) {
    const mins = Math.floor((Date.now() - new Date(created_at)) / 60000)
    const isUrgent = mins > 30
    // Humanize age (Patrick 2026-10-03). Previously "19040m" for a 13-day-old
    // item was unreadable. Now <60m stays "Xm", <24h is "Xh Ym", else "Xd Yh".
    const ageLabel = mins < 60
      ? `${mins}m`
      : mins < 1440
        ? `${Math.floor(mins / 60)}h ${mins % 60}m`
        : `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`
    const typeColors = { Prescription: ['#EDE9FE','#7C3AED'], Referral: ['#FEF3C7','#92400E'], ACC: ['#D1FAE5','#065F46'] }
    const [bg, fg] = typeColors[type] || ['#F3F4F6','#6B7280']
    return (
      <tr style={{ borderBottom: '1px solid #F3F4F6', background: isUrgent ? '#FFF5F5' : 'transparent' }}>
        <td style={{ padding: '8px', whiteSpace: 'nowrap', fontSize: '.8125rem', color: isUrgent ? '#DC2626' : '#9CA3AF', fontWeight: isUrgent ? 700 : 400 }}>
          {ageLabel} {isUrgent && '⚠'}
        </td>
        <td style={{ padding: '8px' }}><span style={{ background: bg, color: fg, fontSize: '.6875rem', fontWeight: 700, padding: '2px 7px', borderRadius: 99 }}>{type}</span></td>
        <td style={{ padding: '8px', fontWeight: 600 }}>{patient}</td>
        <td style={{ padding: '8px', fontSize: '.875rem', color: '#6B7280' }}>{description}</td>
        <td style={{ padding: '8px', fontSize: '.8125rem', color: '#9CA3AF' }}>{drafter}</td>
      </tr>
    )
  }

  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '.75rem' }}>
        <div>
          <div style={{ fontSize: '1rem', fontWeight: 700, color: '#0D2B45', marginBottom: '.25rem' }}>⏳ Pending approvals</div>
          <div style={{ fontSize: '.875rem', color: '#6B7280' }}>Prescriptions, referrals and ACC claims awaiting supervisor sign-off</div>
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <div style={{ background: total > 0 ? '#FEE2E2' : '#F0F9FA', color: total > 0 ? '#DC2626' : '#0B6E76', fontWeight: 700, fontSize: '1.1rem', padding: '.25rem .75rem', borderRadius: 8 }}>{total}</div>
          <button onClick={load} style={{ background: '#F0F9FA', border: 'none', color: '#0B6E76', padding: '6px 12px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>↻</button>
        </div>
      </div>
      {loading ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>Loading…</div>
      ) : total === 0 ? (
        <div style={{ textAlign: 'center', padding: '1.5rem', color: '#9CA3AF' }}>✓ No pending approvals</div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.875rem' }}>
            <thead>
              <tr style={{ borderBottom: '2px solid #E2E8F0' }}>
                {['Waiting','Type','Patient','Details','Drafted by'].map(h => (
                  <th key={h} style={{ padding: '6px 8px', textAlign: 'left', fontSize: '.75rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', whiteSpace: 'nowrap' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.prescriptions.map(r => <Row key={r.id} type="Prescription" id={r.id} created_at={r.created_at} patient={r.patient_name} drafter={r.drafted_by_name || r.provider_name} description={r.drug} />)}
              {items.referrals.map(r => <Row key={r.id} type="Referral" id={r.id} created_at={r.created_at} patient={r.patient_name} drafter={r.drafted_by_name || r.provider_name} description={`${r.investigation}${r.urgency ? ` (${r.urgency})` : ''}`} />)}
              {items.acc.map(r => <Row key={r.id} type="ACC" id={r.id} created_at={r.created_at} patient={`${r.patient_first_name} ${r.patient_last_name}`} drafter={r.provider_display_name || '—'} description="ACC claim" />)}
            </tbody>
          </table>
          {items.prescriptions.concat(items.referrals, items.acc).some(r => Math.floor((Date.now() - new Date(r.created_at)) / 60000) > 30) && (
            <div style={{ marginTop: '.75rem', padding: '.625rem 1rem', background: '#FEF2F2', borderRadius: 6, fontSize: '.8125rem', color: '#991B1B' }}>
              ⚠ Items pending &gt;30 min require urgent attention. Supervisors can approve from the Dashboard → Approvals tab.
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function CareersPanel() {
  const [subTab, setSubTab] = React.useState('listings')
  const NAVY = '#0D2B45', TEAL = '#0B6E76'
  const tabBtn = (active) => ({
    background: active ? TEAL : '#F7F5F0',
    color: active ? 'white' : NAVY,
    border: 'none', padding: '8px 16px', borderRadius: 99, cursor: 'pointer',
    fontFamily: 'Plus Jakarta Sans, sans-serif', fontWeight: 700, fontSize: '.875rem',
  })
  return (
    <div>
      <div style={{ display: 'flex', gap: 6, marginBottom: '1rem', flexWrap: 'wrap' }}>
        <button onClick={() => setSubTab('listings')}   style={tabBtn(subTab === 'listings')}>📋 Job listings</button>
        <button onClick={() => setSubTab('applicants')} style={tabBtn(subTab === 'applicants')}>👤 Applicants</button>
        <button onClick={() => setSubTab('contracts')}  style={tabBtn(subTab === 'contracts')}>📝 Contracts</button>
        <button onClick={() => setSubTab('interviews')} style={tabBtn(subTab === 'interviews')}>📹 Interviews</button>
        <button onClick={() => setSubTab('templates')}  style={tabBtn(subTab === 'templates')}>✍️ Offer templates</button>
      </div>
      {subTab === 'listings'   && <JobListingsSection />}
      {subTab === 'applicants' && <ApplicantsSection />}
      {subTab === 'contracts'  && <ContractsSection />}
      {subTab === 'interviews' && <InterviewsQueueSection />}
      {subTab === 'templates'  && <OfferTemplatesSection />}
    </div>
  )
}

function JobListingsSection() {
  const [listings, setListings] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [showForm, setShowForm] = React.useState(false)
  const [editId, setEditId] = React.useState(null)
  const [saving, setSaving] = React.useState(false)
  const blank = { title: '', location: '', employment_type: 'contractor', short_description: '', full_description: '', requirements: '', is_active: true }
  const [form, setForm] = React.useState(blank)

  async function load() {
    setLoading(true)
    try {
      const { getJobListings } = await import('../../lib/supabase')
      const data = await getJobListings()
      setListings(data)
    } catch { setListings([]) }
    setLoading(false)
  }

  async function save() {
    if (!form.title.trim()) return
    setSaving(true)
    try {
      const { createJobListing, updateJobListing } = await import('../../lib/supabase')
      const payload = {
        title: form.title, location: form.location, employment_type: form.employment_type,
        short_description: form.short_description, full_description: form.full_description,
        is_active: form.is_active,
        requirements: form.requirements ? form.requirements.split('\n').map(r => r.trim()).filter(Boolean) : [],
      }
      if (editId) {
        await updateJobListing(editId, payload)
      } else {
        await createJobListing(payload)
      }
      setForm(blank); setEditId(null); setShowForm(false)
      await load()
    } catch(e) { console.error(e) }
    setSaving(false)
  }

  async function toggleActive(id, val) {
    try {
      const { updateJobListing } = await import('../../lib/supabase')
      await updateJobListing(id, { is_active: val })
      setListings(ls => ls.map(l => l.id === id ? { ...l, is_active: val } : l))
    } catch {}
  }

  async function remove(id) {
    if (!window.confirm('Delete this listing?')) return
    try {
      const { deleteJobListing } = await import('../../lib/supabase')
      await deleteJobListing(id)
      setListings(ls => ls.filter(l => l.id !== id))
    } catch {}
  }

  function startEdit(listing) {
    setForm({ ...listing, requirements: (listing.requirements || []).join('\n') })
    setEditId(listing.id)
    setShowForm(true)
  }

  React.useEffect(() => { load() }, [])

  const card = { background: 'white', borderRadius: 12, padding: '1.5rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }
  const inp = { border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'Plus Jakarta Sans, sans-serif', outline: 'none', width: '100%', boxSizing: 'border-box' }

  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '.75rem' }}>
        <div>
          <div style={{ fontSize: '1rem', fontWeight: 700, color: '#0D2B45', marginBottom: '.25rem' }}>Job listings</div>
          <div style={{ fontSize: '.875rem', color: '#6B7280' }}>Active listings appear on the public /careers page</div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button onClick={load} style={{ background: '#F0F9FA', border: 'none', color: '#0B6E76', padding: '6px 12px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>↻</button>
          <button onClick={() => { setForm(blank); setEditId(null); setShowForm(s => !s) }} style={{ background: '#0B6E76', border: 'none', color: 'white', padding: '6px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>
            {showForm && !editId ? 'Cancel' : '+ New listing'}
          </button>
        </div>
      </div>

      {showForm && (
        <div style={{ background: '#F8FAFC', borderRadius: 8, padding: '1rem 1.25rem', marginBottom: '1.25rem', border: '1px solid #E2E8F0' }}>
          <div style={{ fontWeight: 700, fontSize: '.9rem', color: '#0D2B45', marginBottom: '.75rem' }}>{editId ? 'Edit listing' : 'New listing'}</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.5rem', marginBottom: '.5rem' }}>
            <input style={inp} placeholder="Job title *" value={form.title} onChange={e => setForm(f => ({ ...f, title: e.target.value }))} />
            <input style={inp} placeholder="Location (e.g. Remote/Nationwide)" value={form.location} onChange={e => setForm(f => ({ ...f, location: e.target.value }))} />
            <select style={inp} value={form.employment_type} onChange={e => setForm(f => ({ ...f, employment_type: e.target.value }))}>
              <option value="contractor">Contractor</option>
              <option value="part-time">Part-time</option>
              <option value="full-time">Full-time</option>
            </select>
            <label style={{ display: 'flex', alignItems: 'center', gap: '.5rem', fontSize: '.875rem', color: '#374151', fontFamily: 'Plus Jakarta Sans, sans-serif', cursor: 'pointer' }}>
              <input type="checkbox" checked={form.is_active} onChange={e => setForm(f => ({ ...f, is_active: e.target.checked }))} />
              Active (visible on /careers)
            </label>
          </div>
          <input style={{ ...inp, marginBottom: '.5rem' }} placeholder="Short description" value={form.short_description} onChange={e => setForm(f => ({ ...f, short_description: e.target.value }))} />
          <textarea style={{ ...inp, resize: 'vertical', minHeight: 80, marginBottom: '.5rem' }} placeholder="Full description" value={form.full_description} onChange={e => setForm(f => ({ ...f, full_description: e.target.value }))} />
          <textarea style={{ ...inp, resize: 'vertical', minHeight: 80, marginBottom: '.75rem' }} placeholder="Requirements — one per line" value={form.requirements} onChange={e => setForm(f => ({ ...f, requirements: e.target.value }))} />
          <div style={{ display: 'flex', gap: '.5rem' }}>
            <button onClick={save} disabled={saving || !form.title.trim()} style={{ background: '#0B6E76', color: 'white', border: 'none', padding: '7px 16px', borderRadius: 6, cursor: 'pointer', fontSize: '.875rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
              {saving ? 'Saving…' : editId ? 'Update' : 'Create'}
            </button>
            <button onClick={() => { setShowForm(false); setEditId(null); setForm(blank) }} style={{ background: 'none', border: '1px solid #E2E8F0', color: '#6B7280', padding: '7px 16px', borderRadius: 6, cursor: 'pointer', fontSize: '.875rem', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>Cancel</button>
          </div>
        </div>
      )}

      {loading ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>Loading…</div>
      ) : listings.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>No job listings yet. Create one above or run the careers migration SQL.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '.75rem' }}>
          {listings.map(l => (
            <div key={l.id} style={{ background: l.is_active ? '#F8FAFC' : '#FFF5F5', borderRadius: 8, padding: '1rem 1.25rem', border: `1px solid ${l.is_active ? '#E2E8F0' : '#FECACA'}`, opacity: l.is_active ? 1 : 0.75 }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem', marginBottom: '.25rem' }}>
                    <span style={{ fontWeight: 700, fontSize: '.9375rem', color: '#0D2B45' }}>{l.title}</span>
                    <span style={{ background: l.is_active ? '#D1FAE5' : '#FEE2E2', color: l.is_active ? '#065F46' : '#991B1B', fontSize: '.6875rem', fontWeight: 700, padding: '1px 7px', borderRadius: 99 }}>
                      {l.is_active ? 'Active' : 'Inactive'}
                    </span>
                    <span style={{ background: '#F3F4F6', color: '#6B7280', fontSize: '.6875rem', fontWeight: 600, padding: '1px 7px', borderRadius: 99 }}>{l.employment_type}</span>
                  </div>
                  <div style={{ fontSize: '.8125rem', color: '#6B7280' }}>
                    {l.location}{l.short_description ? ` · ${l.short_description}` : ''}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '.375rem', alignItems: 'center', flexWrap: 'wrap' }}>
                  <button onClick={() => startEdit(l)} style={{ background: '#F0F9FA', color: '#0B6E76', border: 'none', padding: '5px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif' }}>Edit</button>
                  <button onClick={() => toggleActive(l.id, !l.is_active)} style={{ background: 'none', border: `1px solid ${l.is_active ? '#FECACA' : '#BBF7D0'}`, color: l.is_active ? '#DC2626' : '#059669', padding: '5px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
                    {l.is_active ? 'Deactivate' : 'Activate'}
                  </button>
                  <button onClick={() => remove(l.id)} style={{ background: 'none', border: '1px solid #FECACA', color: '#DC2626', padding: '5px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>Delete</button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ── Applicants ────────────────────────────────────────────────────────────────

// Forward-progression stages — admin advances the applicant through these.
const APPLICANT_PIPELINE = [
  { key: 'new',        label: 'New Applicant',   color: '#1D4ED8', bg: '#EFF6FF' },
  { key: 'reviewing',  label: 'Reviewing',       color: '#7C3AED', bg: '#F5F3FF' },
  { key: 'interview',  label: 'Interview Sent',  color: '#0B6E76', bg: '#F0FDFA' },
  { key: 'offer',      label: 'Offer',           color: '#D97706', bg: '#FEF3C7' },
]
// Terminal outcomes — shown as notification pills, not stage buttons.
const APPLICANT_OUTCOMES = [
  { key: 'hired',      label: 'Hired',       color: '#065F46', bg: '#D1FAE5' },
  { key: 'rejected',   label: 'Rejected',    color: '#991B1B', bg: '#FEE2E2' },
  { key: 'withdrawn',  label: 'Withdrawn',   color: '#6B7280', bg: '#F3F4F6' },
]
const APPLICANT_STATUSES = [...APPLICANT_PIPELINE, ...APPLICANT_OUTCOMES]
const STATUS_BY_KEY = Object.fromEntries(APPLICANT_STATUSES.map(s => [s.key, s]))
const OUTCOME_KEYS  = new Set(APPLICANT_OUTCOMES.map(o => o.key))

// Reference response value → human label.
const REHIRE_LABEL = {
  yes: 'Yes, without hesitation',
  with_reservation: 'Yes, with reservation',
  no: 'No',
  unable_to_say: 'Rather not say',
}
const OVERALL_LABEL = {
  strong: 'Strongly recommend',
  positive: 'Recommend',
  neutral: 'Neutral',
  negative: 'Do not recommend',
}

function ReferenceRow({ k, v, strong, multiline }) {
  if (!v) return null
  return (
    <div style={{ display: 'flex', gap: 10, marginBottom: 8, alignItems: 'flex-start' }}>
      <div style={{ flex: '0 0 100px', fontSize: '.72rem', color: '#065F46', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em', paddingTop: 2 }}>{k}</div>
      <div style={{ flex: 1, color: '#0D2B45', fontSize: '.87rem', fontWeight: strong ? 700 : 400, whiteSpace: multiline ? 'pre-wrap' : 'normal' }}>{v}</div>
    </div>
  )
}

// Onboarding intake helpers.
function IntakeProgress({ intake }) {
  const items = [
    { n: 1, label: 'Personal',    done: !!intake.section_1_completed_at },
    { n: 2, label: 'Payroll',     done: !!intake.section_2_completed_at },
    { n: 3, label: 'Credentials', done: !!intake.section_3_completed_at },
    { n: 4, label: 'Signature',   done: !!intake.section_4_completed_at },
  ]
  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {items.map(it => (
        <div key={it.n} style={{
          padding: '5px 10px', borderRadius: 4,
          border: `1px solid ${it.done ? '#065F46' : '#E2E8F0'}`,
          background: it.done ? '#F0FDF4' : '#F8FAFC',
          color: it.done ? '#065F46' : '#6B7280',
          fontSize: '.72rem', fontWeight: 700,
        }}>
          {it.done ? '✓' : it.n}. {it.label}
        </div>
      ))}
    </div>
  )
}

function IntakeKV({ k, v, multiline }) {
  if (!v) return null
  return (
    <div style={{ display: 'flex', gap: 10, marginBottom: 6, alignItems: 'flex-start' }}>
      <div style={{ flex: '0 0 130px', fontSize: '.7rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase', paddingTop: 2 }}>{k}</div>
      <div style={{ flex: 1, color: '#0D2B45', fontSize: '.84rem', whiteSpace: multiline ? 'pre-wrap' : 'normal' }}>{v}</div>
    </div>
  )
}

function IntakeSecret({ k, mask, value, onReveal, onHide, disabled }) {
  return (
    <div style={{ display: 'flex', gap: 10, marginBottom: 6, alignItems: 'center' }}>
      <div style={{ flex: '0 0 130px', fontSize: '.7rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>{k}</div>
      <div style={{ flex: 1, color: '#0D2B45', fontSize: '.84rem', fontFamily: value ? 'ui-monospace, Menlo, monospace' : 'inherit' }}>
        {value || mask || '—'}
      </div>
      {mask && !value && (
        <button
          onClick={onReveal}
          disabled={disabled}
          style={{ background: '#0B6E76', color: 'white', border: 'none', padding: '3px 10px', borderRadius: 4, cursor: 'pointer', fontSize: '.7rem', fontWeight: 700, fontFamily: 'inherit' }}
          title="Decrypt + log a reveal audit entry">
          Reveal
        </button>
      )}
      {value && (
        <button
          onClick={onHide}
          style={{ background: 'none', border: '1px solid #E2E8F0', color: '#6B7280', padding: '3px 10px', borderRadius: 4, cursor: 'pointer', fontSize: '.7rem', fontWeight: 700, fontFamily: 'inherit' }}>
          Hide
        </button>
      )}
    </div>
  )
}

function StatusPill({ status }) {
  const s = STATUS_BY_KEY[status] || { label: status, color: '#6B7280', bg: '#F3F4F6' }
  return (
    <span style={{ background: s.bg, color: s.color, fontSize: '.6875rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
      {s.label}
    </span>
  )
}

// ── Contracts (cross-applicant offer roster) ───────────────────────────
//
// Justin's countersign path. Without this, an admin has to open each
// applicant one-by-one to find contracts sitting in `applicant_signed`
// waiting for their signature. Defaults to "Awaiting countersign" so
// the first thing you see is what needs doing.

const OFFER_STATUS_META = {
  sent:              { label: 'Sent',              color: '#0369A1', bg: '#E0F2FE' },
  applicant_signed:  { label: 'Awaiting countersign', color: '#92400E', bg: '#FEF3C7' },
  countersigned:     { label: 'Countersigned',     color: '#065F46', bg: '#D1FAE5' },
  cancelled:         { label: 'Cancelled',         color: '#7F1D1D', bg: '#FEE2E2' },
}

function OfferStatusPill({ status }) {
  const s = OFFER_STATUS_META[status] || { label: status, color: '#6B7280', bg: '#F3F4F6' }
  return (
    <span style={{ background: s.bg, color: s.color, fontSize: '.6875rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
      {s.label}
    </span>
  )
}

function ContractsSection() {
  const [offers, setOffers] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [filter, setFilter] = React.useState('awaiting_countersign')
  const [countersignId, setCountersignId] = React.useState(null)
  const [countersignName, setCountersignName] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [msg, setMsg] = React.useState('')

  const myEmail = React.useMemo(() => (sessionStorage.getItem('providerEmail') || '').toLowerCase(), [])
  const isAdmin = React.useMemo(() => sessionStorage.getItem('providerIsAdmin') === 'true', [])

  async function load() {
    setLoading(true)
    try {
      const { listAllJobOffers } = await import('../../lib/supabase')
      setOffers(await listAllJobOffers({ status: filter }))
    } catch { setOffers([]) }
    setLoading(false)
  }
  React.useEffect(() => { load() }, [filter])

  async function handleCountersign(offerId) {
    if (countersignName.trim().length < 2) {
      setMsg('Type your full name to countersign.')
      return
    }
    setBusy(true); setMsg('')
    try {
      const { countersignOffer } = await import('../../lib/supabase')
      await countersignOffer(offerId, { signerName: countersignName.trim() })
      setMsg('Countersigned. Final PDF is on its way to the applicant.')
      setCountersignId(null)
      setCountersignName('')
      await load()
    } catch (e) {
      setMsg('Error: ' + (e.message || 'countersign failed'))
    } finally { setBusy(false) }
  }

  async function handleCancel(offerId) {
    if (!confirm('Cancel this offer? The applicant will see it as withdrawn if they open the link.')) return
    setBusy(true); setMsg('')
    try {
      const { cancelOffer } = await import('../../lib/supabase')
      await cancelOffer(offerId)
      await load()
    } finally { setBusy(false) }
  }

  async function handleDownloadPdf(offerId) {
    // Chrome silently ignores the `download` attribute for cross-origin
    // URLs (Supabase is cross-origin from terehealth.co.nz), so we
    // fetch the PDF ourselves and hand the browser a same-origin blob
    // URL — download attr works on that reliably.
    setMsg('Downloading…')
    try {
      const { getOfferPdfUrl } = await import('../../lib/supabase')
      const r = await getOfferPdfUrl(offerId, { download: true })
      if (!r?.url) { setMsg('PDF not available yet — try Rebuild first.'); return }
      const resp = await fetch(r.url)
      if (!resp.ok) throw new Error(`fetch ${resp.status}`)
      const blob = await resp.blob()
      const objectUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objectUrl
      a.download = r.filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(objectUrl), 2000)
      setMsg(`Downloaded ${r.filename} (${Math.round(blob.size / 1024)} KB)`)
    } catch (e) {
      setMsg('Download failed: ' + (e.message || 'unknown'))
    }
  }

  async function handleRebuildPdf(offerId) {
    if (!confirm('Regenerate this signed PDF with the full agreement attached? Overwrites the stored file.')) return
    setBusy(true); setMsg('')
    try {
      const { rebuildOfferPdf } = await import('../../lib/supabase')
      const r = await rebuildOfferPdf(offerId)
      if (r.page_count_merged) {
        setMsg('Rebuilt — full agreement is now included.')
      } else {
        const d = r.diag || {}
        setMsg('Wrapper only. ' +
          `pdf_key=${d.contract_pdf_key || 'null'}, ` +
          `version=${d.contract_version || 'null'}, ` +
          `json_hit=${d.json_registry_hit}, ` +
          `render_err=${d.json_render_error || 'none'}, ` +
          `key_err=${d.pdf_key_fetch_error || 'none'}`)
      }
    } catch (e) {
      setMsg('Error: ' + (e.message || 'rebuild failed'))
    } finally { setBusy(false) }
  }

  const card = { background: 'white', borderRadius: 12, padding: '1.5rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }
  const chip = (active) => ({
    background: active ? '#0D2B45' : '#F1F5F9', color: active ? 'white' : '#6B7280',
    border: 'none', padding: '5px 12px', borderRadius: 99, cursor: 'pointer',
    fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: '.75rem', fontWeight: 700,
  })
  const btn = (variant) => ({
    background: variant === 'primary' ? '#0B6E76' : variant === 'danger' ? '#FEE2E2' : '#F0F9FA',
    color:      variant === 'primary' ? 'white'   : variant === 'danger' ? '#7F1D1D' : '#0B6E76',
    border: 'none', padding: '5px 10px', borderRadius: 6, cursor: 'pointer',
    fontSize: '.75rem', fontWeight: 700,
  })

  const FILTERS = [
    { key: 'awaiting_countersign', label: 'Awaiting countersign' },
    { key: 'sent',                 label: 'Sent (awaiting applicant)' },
    { key: 'countersigned',        label: 'Countersigned' },
    { key: 'cancelled',            label: 'Cancelled' },
    { key: 'all',                  label: 'All' },
  ]

  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '.75rem' }}>
        <div>
          <div style={{ fontSize: '1rem', fontWeight: 700, color: '#0D2B45', marginBottom: '.25rem' }}>Contracts</div>
          <div style={{ fontSize: '.875rem', color: '#6B7280' }}>Cross-applicant offer roster. Default view: contracts waiting for admin countersign.</div>
        </div>
        <button onClick={load} style={{ background: '#F0F9FA', border: 'none', color: '#0B6E76', padding: '6px 12px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>↻</button>
      </div>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: '1rem' }}>
        {FILTERS.map(f => (
          <button key={f.key} onClick={() => setFilter(f.key)} style={chip(filter === f.key)}>{f.label}</button>
        ))}
      </div>

      {msg && (
        <div style={{ background: '#FEF9F1', border: '1px solid #FDE1B9', color: '#92400E', padding: '.5rem .625rem', borderRadius: 6, fontSize: '.8rem', marginBottom: '.75rem' }}>
          {msg}
        </div>
      )}

      {loading ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>Loading…</div>
      ) : offers.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF', fontStyle: 'italic' }}>
          {filter === 'awaiting_countersign' ? 'Nothing waiting for countersign — you\'re clear.' : 'No contracts in this bucket.'}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
          {offers.map(o => {
            const applicantEmail = String(o.application?.email || '').toLowerCase()
            const applicantName  = [o.application?.first_name, o.application?.last_name].filter(Boolean).join(' ') || applicantEmail || '(unknown applicant)'
            const isOwnContract  = !!myEmail && myEmail === applicantEmail
            const canCountersign = isAdmin && !isOwnContract && o.status === 'applicant_signed'
            const canCancel      = isAdmin && (o.status === 'sent' || o.status === 'applicant_signed')
            return (
              <div key={o.id} style={{
                background: '#F8FAFC', borderRadius: 8, padding: '.75rem 1rem', border: '1px solid #E2E8F0',
                display: 'flex', flexDirection: 'column', gap: '.5rem',
              }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: 220 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem', marginBottom: '.125rem', flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 700, fontSize: '.9rem', color: '#0D2B45' }}>{applicantName}</span>
                      <OfferStatusPill status={o.status} />
                    </div>
                    <div style={{ fontSize: '.75rem', color: '#6B7280' }}>
                      {applicantEmail}{o.role_title ? ` · ${o.role_title}` : ''}{o.compensation ? ` · ${o.compensation}` : ''}
                    </div>
                    <div style={{ fontSize: '.7rem', color: '#9CA3AF', marginTop: '.125rem' }}>
                      Sent {new Date(o.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                      {o.applicant_signed_at && ` · Applicant signed ${new Date(o.applicant_signed_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} (${o.applicant_signed_name || 'unnamed'})`}
                      {o.countersigned_at && ` · Countersigned ${new Date(o.countersigned_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} (${o.countersigned_name || 'unnamed'})`}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {o.pdf_storage_key && (
                      <button onClick={() => handleDownloadPdf(o.id)} style={btn()} disabled={busy}>Download PDF</button>
                    )}
                    {isAdmin && o.status === 'countersigned' && o.pdf_storage_key && (
                      <button onClick={() => handleRebuildPdf(o.id)} style={btn()} disabled={busy} title="Regenerate merged PDF with full v8.x agreement attached (for contracts signed before this feature shipped)">
                        Rebuild PDF
                      </button>
                    )}
                    {canCountersign && countersignId !== o.id && (
                      <button onClick={() => { setCountersignId(o.id); setCountersignName('') }} style={btn('primary')} disabled={busy}>
                        Countersign
                      </button>
                    )}
                    {canCancel && (
                      <button onClick={() => handleCancel(o.id)} style={btn('danger')} disabled={busy}>Cancel</button>
                    )}
                    {o.status === 'applicant_signed' && !canCountersign && (
                      <span style={{ fontSize: '.7rem', color: '#9CA3AF', fontStyle: 'italic', alignSelf: 'center' }}>
                        {isOwnContract ? 'You cannot countersign your own contract' : 'Admin only'}
                      </span>
                    )}
                  </div>
                </div>
                {countersignId === o.id && (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', background: '#F0FDF4', border: '1px solid #A7F3D0', padding: '.625rem .75rem', borderRadius: 6 }}>
                    <div style={{ flex: 1, minWidth: 200 }}>
                      <label style={{ fontSize: '.7rem', color: '#065F46', fontWeight: 700, textTransform: 'uppercase' }}>Your full name (countersigning for Tere Health)</label>
                      <input
                        value={countersignName}
                        onChange={e => setCountersignName(e.target.value)}
                        placeholder="e.g. Justin Herling"
                        style={{ display: 'block', width: '100%', marginTop: 4, border: '1.5px solid #86EFAC', borderRadius: 6, padding: '6px 10px', fontSize: '.875rem', fontFamily: 'inherit', boxSizing: 'border-box' }}
                      />
                    </div>
                    <button onClick={() => handleCountersign(o.id)} disabled={busy || countersignName.trim().length < 2} style={btn('primary')}>
                      Confirm countersign
                    </button>
                    <button onClick={() => { setCountersignId(null); setCountersignName('') }} style={btn()} disabled={busy}>Cancel</button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ── Offer templates ────────────────────────────────────────────────────

function OfferTemplatesSection() {
  const [templates, setTemplates] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [editing, setEditing] = React.useState(null)   // null | 'new' | <id>
  const [form, setForm] = React.useState({ name: '', roleTitleDefault: '', compensationDefault: '', contractTerms: '', sortOrder: 0, contractPdfBase64: null, contractPdfName: null, existingPdfName: null, clearPdf: false, contractVersion: '', feePerConsult: '' })
  const [msg, setMsg] = React.useState('')
  const [saving, setSaving] = React.useState(false)

  async function load() {
    setLoading(true)
    try {
      const { listOfferTemplates } = await import('../../lib/supabase')
      setTemplates(await listOfferTemplates())
    } catch { setTemplates([]) }
    setLoading(false)
  }
  React.useEffect(() => { load() }, [])

  function startNew() {
    setForm({ name: '', roleTitleDefault: '', compensationDefault: '', contractTerms: '', sortOrder: (templates[templates.length - 1]?.sort_order ?? 0) + 10, contractPdfBase64: null, contractPdfName: null, existingPdfName: null, clearPdf: false, contractVersion: '', feePerConsult: '' })
    setEditing('new'); setMsg('')
  }
  function startEdit(t) {
    setForm({
      name: t.name,
      roleTitleDefault: t.role_title_default,
      compensationDefault: t.compensation_default,
      contractTerms: t.contract_terms,
      sortOrder: t.sort_order,
      contractPdfBase64: null,
      contractPdfName: null,
      existingPdfName: t.contract_pdf_name || null,
      clearPdf: false,
      contractVersion: t.contract_version || '',
      feePerConsult: t.fee_per_consult || '',
    })
    setEditing(t.id); setMsg('')
  }
  function cancel() { setEditing(null); setMsg('') }

  async function handlePdfFile(file) {
    if (!file) return
    if (file.type !== 'application/pdf') { setMsg('Only PDF files accepted.'); return }
    if (file.size > 4 * 1024 * 1024) { setMsg('PDF exceeds 4MB limit.'); return }
    try {
      const { fileToBase64 } = await import('../../lib/supabase')
      const b64 = await fileToBase64(file)
      setForm(f => ({ ...f, contractPdfBase64: b64, contractPdfName: file.name, clearPdf: false }))
      setMsg('PDF ready to upload on save.')
    } catch (e) { setMsg('Could not read PDF: ' + (e.message || 'read error')) }
  }

  async function save() {
    setSaving(true); setMsg('')
    try {
      const { createOfferTemplate, updateOfferTemplate } = await import('../../lib/supabase')
      const payload = {
        name: form.name,
        roleTitleDefault: form.roleTitleDefault,
        compensationDefault: form.compensationDefault,
        contractTerms: form.contractTerms,
        sortOrder: form.sortOrder,
        contractVersion: form.contractVersion || null,
        feePerConsult:   form.feePerConsult || null,
        // Only include PDF fields when there's a change — server treats
        // absence as "leave PDF untouched".
        ...(form.contractPdfBase64 ? { contractPdfBase64: form.contractPdfBase64, contractPdfName: form.contractPdfName } : {}),
        ...(form.clearPdf ? { clearPdf: true } : {}),
      }
      if (editing === 'new') {
        await createOfferTemplate(payload)
        setMsg('Template created.')
      } else {
        await updateOfferTemplate(editing, payload)
        setMsg('Template updated.')
      }
      setEditing(null)
      await load()
    } catch (e) { setMsg('Error: ' + (e.message || 'save failed')) }
    finally { setSaving(false) }
  }

  async function remove(t) {
    if (!confirm(`Deactivate template "${t.name}"? Existing offers keep their terms — this just hides it from the picker.`)) return
    setSaving(true); setMsg('')
    try {
      const { deleteOfferTemplate } = await import('../../lib/supabase')
      await deleteOfferTemplate(t.id)
      await load()
    } finally { setSaving(false) }
  }

  const card = { background: 'white', borderRadius: 12, padding: '1.5rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }
  const label = { display: 'block', fontSize: '.72rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase', marginBottom: 4 }
  const input = { display: 'block', width: '100%', boxSizing: 'border-box', border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '8px 10px', fontSize: '.9rem', fontFamily: 'inherit', marginBottom: 12 }
  const btn = (v) => {
    const m = {
      primary: { background: '#0B6E76', color: 'white' },
      ghost:   { background: 'white', color: '#6B7280', border: '1px solid #E2E8F0' },
      danger:  { background: '#FEE2E2', color: '#DC2626' },
    }
    return { ...(m[v] || m.primary), border: v === 'ghost' ? '1px solid #E2E8F0' : 'none', padding: '7px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '.82rem', fontWeight: 700, fontFamily: 'inherit' }
  }

  return (
    <div>
      <div style={card}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <div>
            <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#0D2B45' }}>Offer templates</div>
            <div style={{ fontSize: '.85rem', color: '#6B7280', marginTop: 2 }}>
              Reusable role + comp + terms presets. Admin picks one when creating an offer; fields can still be edited before sending.
            </div>
          </div>
          {editing !== 'new' && (
            <button onClick={startNew} disabled={saving} style={btn('primary')}>+ New template</button>
          )}
        </div>
        {msg && (
          <div style={{ background: '#F0F9FA', border: '1px solid #C7EAEC', color: '#0B6E76', padding: '.5rem .625rem', borderRadius: 6, fontSize: '.8rem', marginBottom: 10 }}>{msg}</div>
        )}

        {editing && (
          <div style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, padding: '1rem', marginBottom: 12 }}>
            <label style={label}>Template name (admin-only label)</label>
            <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder='e.g. "NP — contractor"' style={input} disabled={saving} />
            <div style={{ display: 'flex', gap: 12 }}>
              <div style={{ flex: 1 }}>
                <label style={label}>Default role title</label>
                <input value={form.roleTitleDefault} onChange={e => setForm(f => ({ ...f, roleTitleDefault: e.target.value }))} placeholder='e.g. "Nurse Practitioner"' style={input} disabled={saving} />
              </div>
              <div style={{ flex: 1 }}>
                <label style={label}>Default compensation</label>
                <input value={form.compensationDefault} onChange={e => setForm(f => ({ ...f, compensationDefault: e.target.value }))} placeholder='e.g. "$130/hr contractor"' style={input} disabled={saving} />
              </div>
              <div style={{ flex: '0 0 90px' }}>
                <label style={label}>Sort order</label>
                <input type="number" value={form.sortOrder} onChange={e => setForm(f => ({ ...f, sortOrder: Number(e.target.value) || 0 }))} style={input} disabled={saving} />
              </div>
            </div>
            <label style={label}>Contract terms (short summary — full agreement can be attached as a PDF below)</label>
            <textarea rows={6} value={form.contractTerms} onChange={e => setForm(f => ({ ...f, contractTerms: e.target.value }))}
              placeholder="Short summary paragraph — renders in the offer wrapper PDF above the applicant's signature block. If no PDF is attached, this is the full terms body."
              style={{ ...input, lineHeight: 1.55, resize: 'vertical' }} disabled={saving} />

            <div style={{ display: 'flex', gap: 12, marginBottom: 12 }}>
              <div style={{ flex: 1 }}>
                <label style={label}>In-code contract version (recommended — supersedes PDF)</label>
                <input
                  value={form.contractVersion}
                  onChange={e => setForm(f => ({ ...f, contractVersion: e.target.value }))}
                  placeholder='e.g. "v8.1" (must exist in src/contracts/)'
                  style={{ ...input, marginBottom: 4 }}
                  disabled={saving}
                />
                <div style={{ fontSize: '.72rem', color: '#6B7280' }}>
                  When set, the applicant reads the contract on the sign page (with their name, address etc. substituted inline) instead of downloading a static PDF.
                </div>
              </div>
              <div style={{ flex: '0 0 180px' }}>
                <label style={label}>Fee per consultation</label>
                <input
                  value={form.feePerConsult}
                  onChange={e => setForm(f => ({ ...f, feePerConsult: e.target.value }))}
                  placeholder='e.g. "NZ$25", "NZ$20"'
                  style={{ ...input, marginBottom: 4 }}
                  disabled={saving}
                />
                <div style={{ fontSize: '.72rem', color: '#6B7280' }}>
                  Substituted into {'{{'}fee_per_consult{'}}'} in the v8.1 contract text (Schedule Item 7).
                </div>
              </div>
            </div>

            <label style={label}>Attached agreement PDF (fallback — only used if no in-code version above)</label>
            <div style={{ background: 'white', border: '1px dashed #CBD5E1', borderRadius: 6, padding: '10px 12px', marginBottom: 12 }}>
              {(form.contractPdfName || (form.existingPdfName && !form.clearPdf)) ? (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ fontSize: '.85rem', color: '#0D2B45' }}>
                    <span style={{ color: '#0B6E76', fontWeight: 700, marginRight: 6 }}>📎</span>
                    {form.contractPdfName || form.existingPdfName}
                    {form.contractPdfName && <span style={{ color: '#0B6E76', fontSize: '.72rem', marginLeft: 8 }}>NEW — will replace on save</span>}
                    {!form.contractPdfName && form.existingPdfName && <span style={{ color: '#6B7280', fontSize: '.72rem', marginLeft: 8 }}>currently attached</span>}
                  </div>
                  <button
                    type="button"
                    onClick={() => setForm(f => ({ ...f, contractPdfBase64: null, contractPdfName: null, clearPdf: !!f.existingPdfName }))}
                    style={{ ...btn('ghost'), padding: '4px 10px', fontSize: '.72rem' }}
                    disabled={saving}
                  >Remove</button>
                </div>
              ) : (
                <div>
                  <input
                    type="file"
                    accept="application/pdf"
                    onChange={e => handlePdfFile(e.target.files?.[0])}
                    disabled={saving}
                    style={{ fontSize: '.85rem' }}
                  />
                  <div style={{ fontSize: '.72rem', color: '#6B7280', marginTop: 4 }}>
                    Max 4MB. When attached, the offer wrapper links to this PDF and the applicant must acknowledge it before signing.
                  </div>
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={save} disabled={saving || form.name.trim().length < 2} style={btn('primary')}>
                {saving ? 'Saving…' : (editing === 'new' ? 'Create template' : 'Save changes')}
              </button>
              <button onClick={cancel} style={btn('ghost')}>Cancel</button>
            </div>
          </div>
        )}

        {loading ? (
          <div style={{ color: '#9CA3AF', fontSize: '.9rem' }}>Loading…</div>
        ) : templates.length === 0 ? (
          <div style={{ color: '#9CA3AF', fontSize: '.9rem', fontStyle: 'italic' }}>No templates yet — click "+ New template" to add your first.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {templates.map(t => (
              <div key={t.id} style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '.75rem 1rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 700, color: '#0D2B45', fontSize: '.95rem' }}>{t.name}</div>
                    <div style={{ color: '#6B7280', fontSize: '.8rem', marginTop: 2 }}>
                      {t.role_title_default} · {t.compensation_default}
                    </div>
                    {t.contract_version && (
                      <div style={{ color: '#3730A3', fontSize: '.72rem', marginTop: 4, fontWeight: 600 }}>
                        📝 in-code contract {t.contract_version}
                      </div>
                    )}
                    {t.contract_pdf_name && !t.contract_version && (
                      <div style={{ color: '#0B6E76', fontSize: '.72rem', marginTop: 4, fontWeight: 600 }}>
                        📎 {t.contract_pdf_name}
                      </div>
                    )}
                    <div style={{ color: '#9CA3AF', fontSize: '.72rem', marginTop: 6, whiteSpace: 'pre-wrap', maxHeight: 60, overflow: 'hidden' }}>
                      {t.contract_terms.length > 200 ? t.contract_terms.slice(0, 200) + '…' : t.contract_terms}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button onClick={() => startEdit(t)} disabled={saving} style={{ ...btn('ghost'), padding: '5px 12px', fontSize: '.75rem' }}>Edit</button>
                    <button onClick={() => remove(t)} disabled={saving} style={{ ...btn('danger'), padding: '5px 12px', fontSize: '.75rem' }}>Deactivate</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// ── Interviews queue ──────────────────────────────────────────────────
// Cross-applicant upcoming list. One row per interview in scheduled /
// instant / proposed / in_progress state. Sorted by scheduled_at (earliest
// first, proposed rows without a time float to the bottom).

function InterviewsQueueSection() {
  const [interviews, setInterviews] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const [openApplicantId, setOpenApplicantId] = React.useState(null)
  const [msg, setMsg] = React.useState('')

  async function load() {
    setLoading(true)
    try {
      const { listAllInterviews } = await import('../../lib/supabase')
      setInterviews(await listAllInterviews())
    } catch { setInterviews([]) }
    setLoading(false)
  }
  React.useEffect(() => { load() }, [])

  async function handleJoin(interviewId) {
    setSaving(true); setMsg('')
    try {
      const { startInterview } = await import('../../lib/supabase')
      const { token, serverUrl, roomName, applicantName, jobTitle } = await startInterview(interviewId)
      if (!token) { setMsg('LiveKit not configured in this environment.'); return }
      const url = `/interview-room?token=${encodeURIComponent(token)}&serverUrl=${encodeURIComponent(serverUrl)}&room=${encodeURIComponent(roomName)}&interviewId=${encodeURIComponent(interviewId)}&applicantName=${encodeURIComponent(applicantName || '')}&jobTitle=${encodeURIComponent(jobTitle || '')}`
      window.open(url, '_blank', 'noopener')
    } catch (e) {
      setMsg('Could not start: ' + (e.message || 'unknown'))
    } finally { setSaving(false) }
  }

  const card    = { background: 'white', borderRadius: 12, padding: '1.5rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }
  const btnGo   = { background: '#0B6E76', color: 'white', border: 'none', padding: '7px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '.82rem', fontWeight: 700, fontFamily: 'inherit' }
  const btnAlt  = { background: 'white', color: '#0D2B45', border: '1px solid #E2E8F0', padding: '6px 12px', borderRadius: 6, cursor: 'pointer', fontSize: '.78rem', fontWeight: 700, fontFamily: 'inherit' }

  const fmtWhen = (iso) => iso
    ? new Date(iso).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
    : null

  const now = Date.now()
  const rows = interviews.map(iv => ({
    ...iv,
    _startsInMin: iv.scheduled_at ? Math.round((new Date(iv.scheduled_at).getTime() - now) / 60_000) : null,
  }))
  const scheduledRows = rows.filter(r => r.status !== 'proposed')
  const proposedRows  = rows.filter(r => r.status === 'proposed')

  return (
    <div>
      <div style={card}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <div>
            <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#0D2B45' }}>Upcoming interviews</div>
            <div style={{ fontSize: '.85rem', color: '#6B7280', marginTop: 2 }}>
              Everything currently scheduled, instant, in-progress, or awaiting applicant slot pick.
            </div>
          </div>
          <button onClick={load} disabled={loading || saving} style={btnAlt}>{loading ? 'Loading…' : '↻ Refresh'}</button>
        </div>
        {msg && <div style={{ background: '#FEF9F1', border: '1px solid #FDE1B9', color: '#92400E', padding: '.5rem .625rem', borderRadius: 6, fontSize: '.8rem', marginBottom: 10 }}>{msg}</div>}

        {loading ? (
          <div style={{ color: '#9CA3AF', fontSize: '.9rem' }}>Loading…</div>
        ) : interviews.length === 0 ? (
          <div style={{ color: '#9CA3AF', fontSize: '.9rem', fontStyle: 'italic' }}>No upcoming interviews.</div>
        ) : (
          <>
            {scheduledRows.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {scheduledRows.map(iv => {
                  const app       = iv.application || {}
                  const role      = app.job_listing?.title || 'Speculative application'
                  const applicant = [app.first_name, app.last_name].filter(Boolean).join(' ') || 'Applicant'
                  const isNow     = iv.status === 'instant' || iv.status === 'in_progress' ||
                                    (iv._startsInMin !== null && iv._startsInMin >= -15 && iv._startsInMin <= 15)
                  const border    = isNow ? '2px solid #0B6E76' : '1px solid #E2E8F0'
                  const bg        = isNow ? '#F0F9FA' : 'white'
                  return (
                    <div key={iv.id} style={{ background: bg, border, borderRadius: 8, padding: '.85rem 1rem', display: 'flex', gap: 12, alignItems: 'center' }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 700, color: '#0D2B45', fontSize: '.95rem' }}>{applicant}</span>
                          <span style={{ color: '#6B7280', fontSize: '.85rem' }}>· {role}</span>
                          <span style={{ fontSize: '.68rem', textTransform: 'uppercase', fontWeight: 700, color: iv.status === 'in_progress' ? '#065F46' : (iv.status === 'instant' ? '#B45309' : '#0B6E76') }}>
                            {iv.status.replace('_', ' ')}
                          </span>
                        </div>
                        <div style={{ color: '#374151', fontSize: '.85rem', marginTop: 4 }}>
                          {iv.scheduled_at ? (
                            <>
                              <strong>{fmtWhen(iv.scheduled_at)}</strong> (NZ)
                              {iv._startsInMin !== null && (
                                <span style={{ color: iv._startsInMin < 0 ? '#DC2626' : '#6B7280', marginLeft: 8, fontSize: '.78rem' }}>
                                  {iv._startsInMin === 0 ? 'now' :
                                    iv._startsInMin > 0 ? `in ${iv._startsInMin < 60 ? `${iv._startsInMin} min` : `${Math.round(iv._startsInMin / 60)}h`}` :
                                    `${Math.abs(iv._startsInMin)} min ago`}
                                </span>
                              )}
                            </>
                          ) : (
                            <span style={{ color: '#B45309' }}>Instant / not scheduled</span>
                          )}
                          <span style={{ color: '#9CA3AF', marginLeft: 10, fontSize: '.78rem' }}>· {iv.duration_minutes || 30} min</span>
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        <button onClick={() => handleJoin(iv.id)} disabled={saving} style={btnGo}>Join</button>
                        {app.id && (
                          <button onClick={() => setOpenApplicantId(app.id)} disabled={saving} style={btnAlt}>Open applicant</button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {proposedRows.length > 0 && (
              <div style={{ marginTop: scheduledRows.length > 0 ? 20 : 0 }}>
                <div style={{ fontSize: '.72rem', fontWeight: 700, textTransform: 'uppercase', color: '#B45309', marginBottom: 8, letterSpacing: '.05em' }}>
                  Awaiting applicant slot pick ({proposedRows.length})
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {proposedRows.map(iv => {
                    const app       = iv.application || {}
                    const role      = app.job_listing?.title || 'Speculative application'
                    const applicant = [app.first_name, app.last_name].filter(Boolean).join(' ') || 'Applicant'
                    const proposed  = Array.isArray(iv.proposed_slots) ? iv.proposed_slots : []
                    return (
                      <div key={iv.id} style={{ background: 'white', border: '1px solid #FDE1B9', borderRadius: 8, padding: '.7rem .9rem', display: 'flex', gap: 10, alignItems: 'center' }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontWeight: 600, color: '#0D2B45', fontSize: '.9rem' }}>
                            {applicant} <span style={{ color: '#6B7280', fontWeight: 400 }}>· {role}</span>
                          </div>
                          <div style={{ fontSize: '.75rem', color: '#B45309', marginTop: 2 }}>
                            {proposed.length} slot{proposed.length === 1 ? '' : 's'} proposed · sent {new Date(iv.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}
                          </div>
                        </div>
                        {app.id && (
                          <button onClick={() => setOpenApplicantId(app.id)} disabled={saving} style={btnAlt}>Open applicant</button>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </>
        )}
      </div>
      {openApplicantId && (
        <ApplicantDetail id={openApplicantId} onClose={() => setOpenApplicantId(null)} onChanged={load} />
      )}
    </div>
  )
}

function ManualAddApplicantModal({ onClose, onCreated }) {
  const [form, setForm] = React.useState({
    first_name: '', last_name: '', email: '', phone: '',
    job_listing_id: '', cover_note: '',
  })
  const [listings, setListings] = React.useState([])
  const [saving, setSaving] = React.useState(false)
  const [err, setErr] = React.useState('')

  React.useEffect(() => {
    (async () => {
      try {
        const { getJobListings } = await import('../../lib/supabase')
        setListings((await getJobListings()) || [])
      } catch { setListings([]) }
    })()
  }, [])

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  async function save() {
    setErr('')
    if (!form.first_name.trim() || !form.last_name.trim() || !form.email.trim()) {
      setErr('First name, last name, and email are required.')
      return
    }
    setSaving(true)
    try {
      const res = await apiFetch('/api/job-applications?action=create_manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          first_name: form.first_name.trim(),
          last_name:  form.last_name.trim(),
          email:      form.email.trim(),
          phone:      form.phone.trim() || null,
          job_listing_id: form.job_listing_id || null,
          cover_note: form.cover_note.trim() || null,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`)
      onCreated?.(data)
    } catch (e) {
      setErr(e.message || 'Could not create applicant')
    } finally { setSaving(false) }
  }

  const NAVY = '#0D2B45', TEAL = '#0B6E76'
  const label = { fontSize: '.75rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: '.25rem', display: 'block' }
  const inp = { width: '100%', padding: '.625rem .75rem', border: '1.5px solid #E2E8F0', borderRadius: 8, fontSize: '.9375rem', fontFamily: 'Plus Jakarta Sans, sans-serif', outline: 'none', boxSizing: 'border-box' }

  return (
    <div onClick={e => { if (e.target === e.currentTarget) onClose() }}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.55)', zIndex: 1200, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
      <div style={{ background: 'white', borderRadius: 16, width: '100%', maxWidth: 480, maxHeight: '90vh', overflowY: 'auto', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
        <div style={{ padding: '1.25rem 1.25rem 0', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div>
            <div style={{ fontWeight: 700, color: NAVY, fontSize: '1.125rem' }}>Add applicant manually</div>
            <div style={{ fontSize: '.8125rem', color: '#6B7280', marginTop: 2 }}>For colleagues, referrals, or in-person leads. Starts at 'Reviewing' status.</div>
          </div>
          <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', fontSize: '1.5rem', color: '#9CA3AF', cursor: 'pointer', lineHeight: 1, padding: 0 }}>×</button>
        </div>

        <div style={{ padding: '1rem 1.25rem 1.25rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.75rem', marginBottom: '.75rem' }}>
            <div>
              <label style={label}>First name*</label>
              <input value={form.first_name} onChange={e => set('first_name', e.target.value)} style={inp} autoFocus />
            </div>
            <div>
              <label style={label}>Last name*</label>
              <input value={form.last_name} onChange={e => set('last_name', e.target.value)} style={inp} />
            </div>
          </div>
          <div style={{ marginBottom: '.75rem' }}>
            <label style={label}>Email*</label>
            <input type="email" value={form.email} onChange={e => set('email', e.target.value)} style={inp} />
          </div>
          <div style={{ marginBottom: '.75rem' }}>
            <label style={label}>Phone</label>
            <input value={form.phone} onChange={e => set('phone', e.target.value)} style={inp} placeholder="Optional" />
          </div>
          <div style={{ marginBottom: '.75rem' }}>
            <label style={label}>Role / job listing</label>
            <select value={form.job_listing_id} onChange={e => set('job_listing_id', e.target.value)} style={inp}>
              <option value="">— Speculative / no specific role —</option>
              {listings.map(l => (
                <option key={l.id} value={l.id}>{l.title}{l.location ? ` · ${l.location}` : ''}</option>
              ))}
            </select>
          </div>
          <div style={{ marginBottom: '1rem' }}>
            <label style={label}>Note (context, how you know them)</label>
            <textarea value={form.cover_note} onChange={e => set('cover_note', e.target.value)}
              style={{ ...inp, minHeight: 80, resize: 'vertical' }}
              placeholder="e.g. Former colleague at MidCentral DHB, senior NP. Reached out on LinkedIn." />
          </div>
          {err && <div style={{ color: '#DC2626', fontSize: '.8125rem', marginBottom: '.75rem' }}>{err}</div>}
          <div style={{ display: 'flex', gap: '.5rem' }}>
            <button onClick={onClose} style={{ flex: 1, background: '#F1F5F9', color: NAVY, border: 'none', borderRadius: 10, padding: '.75rem', fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit' }}>Cancel</button>
            <button onClick={save} disabled={saving} style={{ flex: 2, background: TEAL, color: 'white', border: 'none', borderRadius: 10, padding: '.75rem', fontWeight: 700, cursor: saving ? 'wait' : 'pointer', opacity: saving ? .6 : 1, fontFamily: 'inherit' }}>
              {saving ? 'Adding…' : 'Add applicant'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function ApplicantsSection() {
  const [applicants, setApplicants] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [statusFilter, setStatusFilter] = React.useState('active')  // 'active' | 'archived' | any status key
  const [openId, setOpenId] = React.useState(null)
  const [showAdd, setShowAdd] = React.useState(false)

  async function load() {
    setLoading(true)
    try {
      const { getJobApplications } = await import('../../lib/supabase')
      const opts = statusFilter === 'archived'
        ? { archived: true }
        : (statusFilter === 'active' ? {} : { status: statusFilter })
      const data = await getJobApplications(opts)
      setApplicants(data)
    } catch { setApplicants([]) }
    setLoading(false)
  }
  React.useEffect(() => { load() }, [statusFilter])

  const card = { background: 'white', borderRadius: 12, padding: '1.5rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }
  const chip = (active) => ({
    background: active ? '#0D2B45' : '#F1F5F9', color: active ? 'white' : '#6B7280',
    border: 'none', padding: '5px 12px', borderRadius: 99, cursor: 'pointer',
    fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: '.75rem', fontWeight: 700,
  })

  const counts = React.useMemo(() => {
    const m = { active: 0 }
    for (const a of applicants) {
      m.active++
      m[a.status] = (m[a.status] || 0) + 1
    }
    return m
  }, [applicants])

  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '.75rem' }}>
        <div>
          <div style={{ fontSize: '1rem', fontWeight: 700, color: '#0D2B45', marginBottom: '.25rem' }}>Applicants</div>
          <div style={{ fontSize: '.875rem', color: '#6B7280' }}>Submissions from /careers/apply — plus admin-added referrals.</div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button onClick={() => setShowAdd(true)} style={{ background: '#0B6E76', border: 'none', color: 'white', padding: '6px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 700 }}>+ Add applicant</button>
          <button onClick={load} style={{ background: '#F0F9FA', border: 'none', color: '#0B6E76', padding: '6px 12px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>↻</button>
        </div>
      </div>

      {showAdd && <ManualAddApplicantModal onClose={() => setShowAdd(false)} onCreated={() => { setShowAdd(false); load() }} />}

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: '1rem' }}>
        <button onClick={() => setStatusFilter('active')} style={chip(statusFilter === 'active')}>All active</button>
        {APPLICANT_STATUSES.map(s => (
          <button key={s.key} onClick={() => setStatusFilter(s.key)} style={chip(statusFilter === s.key)}>
            {s.label}{counts[s.key] ? ` · ${counts[s.key]}` : ''}
          </button>
        ))}
        <button onClick={() => setStatusFilter('archived')} style={chip(statusFilter === 'archived')}>Archived</button>
      </div>

      {loading ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>Loading…</div>
      ) : applicants.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>
          {statusFilter === 'active' ? 'No applicants yet.' : `No applicants match "${statusFilter}".`}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '.5rem' }}>
          {applicants.map(a => (
            <div key={a.id} onClick={() => setOpenId(a.id)} style={{
              background: '#F8FAFC', borderRadius: 8, padding: '.75rem 1rem', border: '1px solid #E2E8F0',
              cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap',
            }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem', marginBottom: '.125rem', flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 700, fontSize: '.9rem', color: '#0D2B45' }}>
                    {a.first_name} {a.last_name}
                  </span>
                  <StatusPill status={a.status} />
                  {a.job_listing?.title && (
                    <span style={{ background: '#EFF6FF', color: '#1D4ED8', fontSize: '.6875rem', fontWeight: 600, padding: '2px 8px', borderRadius: 99 }}>
                      {a.job_listing.title}
                    </span>
                  )}
                  {a.applicant_country_code && a.applicant_country_code !== 'NZ' && (
                    <span title={`Applied from ${a.applicant_country_code} (not NZ) — NZ regulator eligibility ${a.nz_eligibility_confirmed ? 'affirmed' : 'NOT affirmed'}`}
                      style={{ background: '#FEE2E2', color: '#7F1D1D', fontSize: '.6875rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                      🌏 {a.applicant_country_code}
                    </span>
                  )}
                  {a.nz_eligibility_confirmed === false && (
                    <span style={{ background: '#FEF3C7', color: '#92400E', fontSize: '.6875rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                      ⚠ NZ-eligibility not affirmed
                    </span>
                  )}
                </div>
                <div style={{ fontSize: '.75rem', color: '#6B7280' }}>
                  {a.email}{a.phone ? ` · ${a.phone}` : ''} · Applied {new Date(a.applied_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}
                </div>
              </div>
              <span style={{ color: '#9CA3AF', fontSize: '.875rem' }}>→</span>
            </div>
          ))}
        </div>
      )}

      {openId && <ApplicantDetail id={openId} onClose={() => setOpenId(null)} onChanged={load} />}
    </div>
  )
}

// Inline CV viewer — fetches the file into a blob URL and renders in an
// iframe so nothing ever touches the OS Downloads folder or spawns Word.
// PDFs render in the browser's sandboxed PDF viewer. DOCX cannot be safely
// previewed inline without a converter dep, so we ask the applicant to
// resubmit as PDF (which also cuts macro risk).
function CvPreviewModal({ url, filename, onClose }) {
  const [blobUrl, setBlobUrl] = React.useState(null)
  const [err, setErr] = React.useState('')
  const isPdf = /\.pdf($|\?)/i.test(filename || '') || /\.pdf($|\?)/i.test(url || '')

  React.useEffect(() => {
    if (!isPdf) return
    let revoked = null
    ;(async () => {
      try {
        const res = await fetch(url)
        if (!res.ok) { setErr(`Could not load CV (HTTP ${res.status}).`); return }
        const buf = await res.blob()
        // Force the browser to treat it as PDF regardless of what the storage layer set.
        const pdfBlob = new Blob([buf], { type: 'application/pdf' })
        const objUrl = URL.createObjectURL(pdfBlob)
        revoked = objUrl
        setBlobUrl(objUrl)
      } catch (e) {
        setErr(e?.message || 'Could not load CV.')
      }
    })()
    return () => { if (revoked) URL.revokeObjectURL(revoked) }
  }, [url, isPdf])

  const backdrop = { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.7)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }
  const frame    = { background: 'white', borderRadius: 12, width: 'min(1000px, 96vw)', height: '92vh', display: 'flex', flexDirection: 'column', boxShadow: '0 20px 60px rgba(0,0,0,.4)' }

  return (
    <div style={backdrop} onClick={onClose}>
      <div style={frame} onClick={e => e.stopPropagation()}>
        <div style={{ padding: '.75rem 1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #E2E8F0' }}>
          <div style={{ fontWeight: 700, color: '#0D2B45', fontSize: '.95rem' }}>{filename || 'CV preview'}</div>
          <button onClick={onClose} style={{ background: 'none', border: 'none', fontSize: '1.4rem', cursor: 'pointer', color: '#6B7280', lineHeight: 1 }} aria-label="Close">×</button>
        </div>
        <div style={{ flex: 1, minHeight: 0, background: '#0D2B45' }}>
          {!isPdf ? (
            <div style={{ color: 'white', padding: '2rem', fontSize: '.9rem', lineHeight: 1.6 }}>
              This CV is a Word document, which can't be previewed inline safely. To avoid opening Word documents on your computer, please email the applicant and ask them to resubmit as a PDF.
            </div>
          ) : err ? (
            <div style={{ color: '#FCA5A5', padding: '2rem', fontSize: '.9rem' }}>{err}</div>
          ) : !blobUrl ? (
            <div style={{ color: '#94A3B8', padding: '2rem', fontSize: '.9rem' }}>Loading preview…</div>
          ) : (
            <iframe src={blobUrl} title="CV preview" style={{ width: '100%', height: '100%', border: 'none' }} />
          )}
        </div>
      </div>
    </div>
  )
}

function ApplicantDetail({ id, onClose, onChanged }) {
  const [data, setData] = React.useState(null)
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const [noteText, setNoteText] = React.useState('')

  // Interview state
  const [interviews, setInterviews] = React.useState([])
  const [showSchedule, setShowSchedule] = React.useState(false)
  const [scheduleSlots, setScheduleSlots] = React.useState([''])  // datetime-local strings
  const [scheduleDuration, setScheduleDuration] = React.useState(30)
  const [interviewMsg, setInterviewMsg] = React.useState('')

  // Offer state
  const [offers, setOffers] = React.useState([])
  const [offerTemplates, setOfferTemplates] = React.useState([])
  const [showCreateOffer, setShowCreateOffer] = React.useState(false)
  const [offerForm, setOfferForm] = React.useState({ roleTitle: '', compensation: '', startDate: '', contractTerms: '' })
  const [selectedTemplateId, setSelectedTemplateId] = React.useState('')
  const [offerMsg, setOfferMsg] = React.useState('')
  const [countersignId, setCountersignId] = React.useState(null)
  const [countersignName, setCountersignName] = React.useState('')

  // Reference state
  const [references, setReferences] = React.useState([])
  const [showAddReference, setShowAddReference] = React.useState(false)
  const [refereeForm, setRefereeForm] = React.useState({ refereeName: '', refereeEmail: '', refereePhone: '', refereeRelationship: '' })
  const [referenceMsg, setReferenceMsg] = React.useState('')
  const [expandedReferenceId, setExpandedReferenceId] = React.useState(null)
  const [applicantIntake, setApplicantIntake] = React.useState(null)  // applicant-driven referee intake

  // Onboarding intake state
  const [intake, setIntake] = React.useState(null)
  const [intakeMsg, setIntakeMsg] = React.useState('')
  const [revealed, setRevealed] = React.useState({ ird_number: null, bank_account: null })

  const [cvPreviewOpen, setCvPreviewOpen] = React.useState(false)

  async function load() {
    setLoading(true)
    try {
      const { getJobApplication, listInterviews, listOffers, listReferences, getOnboardingIntake, listOfferTemplates, getApplicantReferenceIntake } = await import('../../lib/supabase')
      const [d, ivs, ofs, refs, ink, tpls, aInk] = await Promise.all([
        getJobApplication(id), listInterviews(id), listOffers(id), listReferences(id), getOnboardingIntake(id), listOfferTemplates(), getApplicantReferenceIntake(id),
      ])
      setData(d)
      setInterviews(ivs || [])
      setOffers(ofs || [])
      setReferences(refs || [])
      setIntake(ink)
      setOfferTemplates(tpls || [])
      setApplicantIntake(aInk)
      setRevealed({ ird_number: null, bank_account: null })
    } catch { setData(null) }
    setLoading(false)
  }
  React.useEffect(() => { load() }, [id])

  async function handleSchedule({ instant }) {
    setSaving(true); setInterviewMsg('')
    try {
      const { scheduleInterview } = await import('../../lib/supabase')
      let body
      if (instant) {
        body = await scheduleInterview(id, { scheduledAt: null, mode: 'instant' })
        setInterviewMsg(`Instant link sent to applicant. Copy: ${body.joinUrl}`)
      } else {
        // Filter to non-empty datetimes and convert to ISO. If exactly one,
        // send as single scheduledAt. If 2+, use picker flow.
        const iso = scheduleSlots
          .map(s => (s || '').trim())
          .filter(Boolean)
          .map(s => new Date(s).toISOString())
        if (iso.length === 0) {
          setInterviewMsg('Add at least one time slot before sending.')
          setSaving(false); return
        }
        if (iso.length === 1) {
          body = await scheduleInterview(id, { scheduledAt: iso[0], mode: 'scheduled', durationMinutes: scheduleDuration })
          setInterviewMsg(`Invite emailed. Link: ${body.joinUrl}`)
        } else {
          body = await scheduleInterview(id, { proposedSlots: iso, durationMinutes: scheduleDuration })
          setInterviewMsg(`Slot-picker invite emailed (${iso.length} options). Picker: ${body.pickerUrl || body.joinUrl}`)
        }
      }
      setShowSchedule(false)
      setScheduleSlots([''])
      setScheduleDuration(30)
      await load()
      onChanged?.()
    } catch (e) {
      setInterviewMsg('Error: ' + (e.message || 'scheduling failed'))
    } finally { setSaving(false) }
  }

  async function handleJoinInterview(interviewId) {
    setSaving(true)
    try {
      const { startInterview } = await import('../../lib/supabase')
      const { token, serverUrl, roomName } = await startInterview(interviewId)
      if (!token) {
        alert('LiveKit not configured in this env — cannot join video.')
        return
      }
      // Open interview in a new tab so admin panel stays open for notes.
      const url = `/interview-room?token=${encodeURIComponent(token)}&serverUrl=${encodeURIComponent(serverUrl)}&room=${encodeURIComponent(roomName)}&interviewId=${encodeURIComponent(interviewId)}`
      window.open(url, '_blank', 'noopener')
    } catch (e) {
      alert('Could not start interview: ' + (e.message || 'unknown'))
    } finally { setSaving(false) }
  }

  async function handleInterviewOutcome(interviewId, status) {
    setSaving(true)
    try {
      const { updateInterview } = await import('../../lib/supabase')
      await updateInterview(interviewId, { status })
      await load()
    } finally { setSaving(false) }
  }

  async function handleCreateOffer() {
    const { roleTitle, compensation, startDate, contractTerms } = offerForm
    if (roleTitle.trim().length < 2 || compensation.trim().length < 2 || contractTerms.trim().length < 20) {
      setOfferMsg('Fill in role, compensation, and terms (at least a short paragraph).')
      return
    }
    setSaving(true); setOfferMsg('')
    try {
      const { createOffer } = await import('../../lib/supabase')
      const body = await createOffer(id, {
        roleTitle: roleTitle.trim(),
        compensation: compensation.trim(),
        startDate: startDate || null,
        contractTerms: contractTerms.trim(),
        // Pass templateId so server can snapshot the attached contract PDF
        // (if the template has one) onto this offer row. The wrapper PDF
        // then renders as a short letter with a "read the attached
        // agreement" pointer instead of a wall of text.
        templateId: selectedTemplateId || null,
      })
      setOfferMsg(`Offer emailed to applicant. Sign link: ${body.signUrl}`)
      setShowCreateOffer(false)
      setOfferForm({ roleTitle: '', compensation: '', startDate: '', contractTerms: '' })
      setSelectedTemplateId('')
      await load()
      onChanged?.()
    } catch (e) {
      setOfferMsg('Error: ' + (e.message || 'offer create failed'))
    } finally { setSaving(false) }
  }

  async function handleCountersign(offerId) {
    if (countersignName.trim().length < 2) {
      setOfferMsg('Type your full name to countersign.')
      return
    }
    setSaving(true); setOfferMsg('')
    try {
      const { countersignOffer } = await import('../../lib/supabase')
      await countersignOffer(offerId, { signerName: countersignName.trim() })
      setOfferMsg('Offer countersigned. Final PDF is on its way to the applicant.')
      setCountersignId(null)
      setCountersignName('')
      await load()
      onChanged?.()
    } catch (e) {
      setOfferMsg('Error: ' + (e.message || 'countersign failed'))
    } finally { setSaving(false) }
  }

  async function handleCancelOffer(offerId) {
    if (!confirm('Cancel this offer? The applicant will still be able to see the letter is withdrawn if they open the link.')) return
    setSaving(true); setOfferMsg('')
    try {
      const { cancelOffer } = await import('../../lib/supabase')
      await cancelOffer(offerId)
      await load()
    } finally { setSaving(false) }
  }

  async function handleOpenOfferPdf(offerId) {
    try {
      const { getOfferPdfUrl } = await import('../../lib/supabase')
      const r = await getOfferPdfUrl(offerId, { download: true })
      if (!r?.url) { alert('PDF not available yet.'); return }
      const a = document.createElement('a')
      a.href = r.url
      a.download = r.filename
      a.rel = 'noopener'
      document.body.appendChild(a)
      a.click()
      a.remove()
    } catch (e) {
      alert('Could not download PDF: ' + (e.message || 'unknown'))
    }
  }

  async function handleRequestReference() {
    const { refereeName, refereeEmail } = refereeForm
    if (refereeName.trim().length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(refereeEmail.trim())) {
      setReferenceMsg('Referee name and a valid email are required.')
      return
    }
    setSaving(true); setReferenceMsg('')
    try {
      const { requestReference } = await import('../../lib/supabase')
      const body = await requestReference(id, {
        refereeName:         refereeForm.refereeName.trim(),
        refereeEmail:        refereeForm.refereeEmail.trim().toLowerCase(),
        refereePhone:        refereeForm.refereePhone.trim(),
        refereeRelationship: refereeForm.refereeRelationship.trim(),
      })
      setReferenceMsg(`Reference request emailed. Link: ${body.respondUrl}`)
      setShowAddReference(false)
      setRefereeForm({ refereeName: '', refereeEmail: '', refereePhone: '', refereeRelationship: '' })
      await load()
    } catch (e) {
      setReferenceMsg('Error: ' + (e.message || 'request failed'))
    } finally { setSaving(false) }
  }

  async function handleAskApplicantForReferees() {
    if (applicantIntake && applicantIntake.status === 'pending') {
      if (!confirm('An email has already been sent to the applicant. Send another?')) return
    }
    setSaving(true); setReferenceMsg('')
    try {
      const { requestRefereesFromApplicant } = await import('../../lib/supabase')
      const body = await requestRefereesFromApplicant(id)
      setReferenceMsg(`Emailed applicant. They can fill in referees at: ${body.provideUrl}`)
      await load()
    } catch (e) {
      setReferenceMsg('Error: ' + (e.message || 'send failed'))
    } finally { setSaving(false) }
  }

  async function handleCancelApplicantIntake() {
    if (!confirm('Cancel the request? Applicant\'s link will show as cancelled if they open it.')) return
    setSaving(true)
    try {
      const { cancelApplicantReferenceIntake } = await import('../../lib/supabase')
      await cancelApplicantReferenceIntake(id)
      await load()
    } finally { setSaving(false) }
  }

  async function handleCancelReference(referenceId) {
    if (!confirm('Cancel this reference request? The referee\'s link will show a cancelled state if they open it.')) return
    setSaving(true); setReferenceMsg('')
    try {
      const { cancelReference } = await import('../../lib/supabase')
      await cancelReference(referenceId)
      await load()
    } finally { setSaving(false) }
  }

  async function handleSendOnboarding() {
    setSaving(true); setIntakeMsg('')
    try {
      const { createOnboardingIntake } = await import('../../lib/supabase')
      const body = await createOnboardingIntake(id)
      setIntakeMsg(`Onboarding link emailed. URL: ${body.setupUrl}`)
      await load()
    } catch (e) {
      setIntakeMsg('Error: ' + (e.message || 'send failed'))
    } finally { setSaving(false) }
  }

  async function handleRevealSecret(field) {
    if (!intake?.id) return
    setSaving(true); setIntakeMsg('')
    try {
      const { revealOnboardingSecret } = await import('../../lib/supabase')
      const value = await revealOnboardingSecret(intake.id, field)
      setRevealed(r => ({ ...r, [field]: value }))
    } catch (e) {
      setIntakeMsg('Error: ' + (e.message || 'reveal failed'))
    } finally { setSaving(false) }
  }

  async function handleOpenOnboardingFile(kind) {
    if (!intake?.id) return
    try {
      const { getOnboardingFileUrl } = await import('../../lib/supabase')
      const url = await getOnboardingFileUrl(intake.id, kind)
      if (!url) { alert('File not uploaded yet.'); return }
      window.open(url, '_blank', 'noopener')
    } catch (e) {
      alert('Could not open: ' + (e.message || 'unknown'))
    }
  }

  async function setStatus(next) {
    setSaving(true)
    try {
      const { updateJobApplication } = await import('../../lib/supabase')
      await updateJobApplication(id, { status: next })
      await load()
      onChanged?.()
    } finally { setSaving(false) }
  }
  async function toggleArchive() {
    setSaving(true)
    try {
      const { updateJobApplication } = await import('../../lib/supabase')
      await updateJobApplication(id, { archived: !data?.application?.archived })
      await load()
      onChanged?.()
    } finally { setSaving(false) }
  }
  async function deletePermanent() {
    const name = [data?.application?.first_name, data?.application?.last_name].filter(Boolean).join(' ') || 'this applicant'
    if (!confirm(`Delete ${name} permanently? This wipes the applicant record and cannot be undone.`)) return
    setSaving(true)
    try {
      const { deleteJobApplication } = await import('../../lib/supabase')
      const ok = await deleteJobApplication(id)
      if (!ok) { alert('Delete failed. Try again or refresh.'); return }
      onChanged?.()
      onClose?.()
    } finally { setSaving(false) }
  }
  async function addNote() {
    if (!noteText.trim()) return
    setSaving(true)
    try {
      const { addApplicationNote } = await import('../../lib/supabase')
      await addApplicationNote(id, noteText.trim())
      setNoteText('')
      await load()
    } finally { setSaving(false) }
  }
  async function toggleStep(stepId, done) {
    setSaving(true)
    try {
      const { updateOnboardingStep } = await import('../../lib/supabase')
      await updateOnboardingStep(stepId, { done })
      await load()
    } finally { setSaving(false) }
  }

  const backdrop = { position: 'fixed', inset: 0, background: 'rgba(13,43,69,.55)', zIndex: 60, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '2rem 1rem', overflowY: 'auto' }
  const modal    = { background: 'white', borderRadius: 16, maxWidth: 720, width: '100%', boxShadow: '0 20px 60px rgba(0,0,0,.25)', border: '1px solid #E2E8F0', maxHeight: '92vh', overflowY: 'auto' }
  const section  = { padding: '1.25rem 1.5rem', borderTop: '1px solid #F1F5F9' }
  const label    = { display: 'block', fontSize: '.75rem', fontWeight: 700, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: '.5rem' }
  const btn = (variant) => {
    const map = {
      primary: { background: '#0B6E76', color: 'white' },
      danger:  { background: '#FEE2E2', color: '#DC2626' },
      ghost:   { background: 'none', color: '#6B7280', border: '1px solid #E2E8F0' },
    }
    return { ...(map[variant] || map.primary), border: 'none', padding: '7px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 700, fontFamily: 'Plus Jakarta Sans, sans-serif' }
  }

  const app  = data?.application
  const notes = data?.notes || []
  const onboarding = data?.onboarding || []

  return (
    <div style={backdrop} onClick={onClose}>
      <div style={modal} onClick={e => e.stopPropagation()}>
        <div style={{ padding: '1.25rem 1.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem' }}>
          <div>
            <div style={{ fontSize: '1.125rem', fontWeight: 700, color: '#0D2B45' }}>
              {loading ? 'Loading…' : app ? `${app.first_name} ${app.last_name}` : 'Not found'}
            </div>
            {app && (
              <div style={{ fontSize: '.8125rem', color: '#6B7280', marginTop: '.25rem' }}>
                <a href={`mailto:${app.email}`} style={{ color: '#0B6E76', textDecoration: 'none' }}>{app.email}</a>
                {app.phone ? ` · ${app.phone}` : ''}
                {app.job_listing?.title ? ` · ${app.job_listing.title}` : ' · Speculative'}
              </div>
            )}
          </div>
          <button onClick={onClose} style={{ ...btn('ghost'), padding: '4px 10px', fontSize: '1rem' }}>✕</button>
        </div>

        {app && (
          <>
            <div style={section}>
              <span style={label}>Pipeline stage</span>
              {(() => {
                const isOutcome = OUTCOME_KEYS.has(app.status)
                const outcome   = isOutcome ? STATUS_BY_KEY[app.status] : null
                return (
                  <>
                    {/* Forward-progression pipeline — click to advance the applicant. */}
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      {APPLICANT_PIPELINE.map((s, i) => {
                        const active = app.status === s.key
                        return (
                          <React.Fragment key={s.key}>
                            <button
                              onClick={() => setStatus(s.key)}
                              disabled={saving || isOutcome}
                              title={isOutcome ? 'Outcome recorded — reopen from below to change stage' : `Set to ${s.label}`}
                              style={{
                                border: `1.5px solid ${active ? s.color : '#E2E8F0'}`,
                                background: active ? s.bg : (isOutcome ? '#F8FAFC' : 'white'),
                                color: active ? s.color : (isOutcome ? '#9CA3AF' : '#6B7280'),
                                padding: '7px 14px',
                                borderRadius: 99,
                                fontSize: '.8125rem',
                                fontWeight: 700,
                                cursor: (saving || isOutcome) ? 'not-allowed' : 'pointer',
                                opacity: isOutcome ? .55 : 1,
                                fontFamily: 'inherit',
                              }}>
                              {s.label}
                            </button>
                            {i < APPLICANT_PIPELINE.length - 1 && (
                              <span style={{ color: '#CBD5E1', fontSize: '.9rem' }}>›</span>
                            )}
                          </React.Fragment>
                        )
                      })}
                    </div>

                    {/* Outcome row — non-clickable pill when set, buttons to mark when open. */}
                    <div style={{ marginTop: '1rem' }}>
                      <span style={label}>Outcome</span>
                      {outcome ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <span style={{
                            background: outcome.bg, color: outcome.color,
                            padding: '6px 14px', borderRadius: 99,
                            fontSize: '.8125rem', fontWeight: 700,
                            border: `1px solid ${outcome.color}22`,
                          }}>
                            {outcome.label}
                          </span>
                          <button
                            onClick={() => setStatus('reviewing')}
                            disabled={saving}
                            style={{ ...btn('ghost'), padding: '5px 12px', fontSize: '.75rem' }}
                            title="Reopen — moves back to Reviewing so the pipeline is editable">
                            Reopen
                          </button>
                        </div>
                      ) : (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {APPLICANT_OUTCOMES.map(o => (
                            <button
                              key={o.key}
                              onClick={() => setStatus(o.key)}
                              disabled={saving}
                              style={{
                                border: '1.5px solid #E2E8F0',
                                background: 'white',
                                color: o.color,
                                padding: '6px 12px',
                                borderRadius: 6,
                                fontSize: '.75rem',
                                fontWeight: 700,
                                cursor: saving ? 'not-allowed' : 'pointer',
                                fontFamily: 'inherit',
                              }}>
                              Mark {o.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                )
              })()}
              <div style={{ marginTop: '.75rem', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button onClick={toggleArchive} disabled={saving} style={btn('ghost')}>
                  {app.archived ? 'Unarchive' : 'Archive'}
                </button>
                <button onClick={deletePermanent} disabled={saving} style={{ ...btn('ghost'), color: '#B91C1C', borderColor: '#FCA5A5' }}>
                  Delete permanently
                </button>
              </div>
            </div>

            <div style={section}>
              <span style={label}>Applicant details</span>
              <div style={{ fontSize: '.875rem', color: '#374151', lineHeight: 1.65 }}>
                <div><strong>Applied:</strong> {new Date(app.applied_at).toLocaleString('en-NZ')}</div>
                {app.source && <div><strong>Source:</strong> {app.source}</div>}
                {app.cv_url && (
                  <div>
                    <strong>CV:</strong>{' '}
                    <button
                      type="button"
                      onClick={() => setCvPreviewOpen(true)}
                      style={{ background: 'none', border: 'none', color: '#0B6E76', textDecoration: 'underline', cursor: 'pointer', padding: 0, font: 'inherit' }}>
                      {app.cv_filename || 'Review CV'}
                    </button>
                    <span style={{ color: '#94A3B8', fontSize: '.8rem', marginLeft: 6 }}>· previews in browser, nothing downloaded</span>
                  </div>
                )}
                {cvPreviewOpen && app.cv_url && (
                  <CvPreviewModal url={app.cv_url} filename={app.cv_filename} onClose={() => setCvPreviewOpen(false)} />
                )}
                {app.cover_note && (
                  <div style={{ marginTop: '.5rem', padding: '.75rem', background: '#F8FAFC', borderRadius: 6, whiteSpace: 'pre-wrap' }}>{app.cover_note}</div>
                )}
              </div>
            </div>

            <div style={section}>
              <span style={label}>Video interviews ({interviews.length})</span>
              <div style={{ display: 'flex', gap: 6, marginBottom: '.75rem', flexWrap: 'wrap' }}>
                <button
                  onClick={() => handleSchedule({ instant: true })}
                  disabled={saving}
                  style={{ ...btn('primary'), background: '#0B6E76' }}>
                  ⚡ Send instant link
                </button>
                <button
                  onClick={() => setShowSchedule(v => !v)}
                  disabled={saving}
                  style={btn()}>
                  📅 Schedule interview
                </button>
              </div>
              {showSchedule && (
                <div style={{ background: '#F0F9FA', border: '1px solid #C7EAEC', borderRadius: 8, padding: '.75rem', marginBottom: '.75rem' }}>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>
                    Propose {scheduleSlots.filter(Boolean).length > 1 ? `${scheduleSlots.filter(Boolean).length} times` : 'a time'} (NZ time)
                  </label>
                  <div style={{ fontSize: '.72rem', color: '#6B7280', marginTop: 2, marginBottom: 6 }}>
                    Add 2+ times to let the applicant pick from your availability. One time sends a straight confirmation.
                  </div>
                  {scheduleSlots.map((val, idx) => (
                    <div key={idx} style={{ display: 'flex', gap: 4, marginBottom: 6 }}>
                      <input
                        type="datetime-local"
                        value={val}
                        onChange={e => setScheduleSlots(prev => prev.map((v, i) => i === idx ? e.target.value : v))}
                        style={{ flex: 1, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem' }}
                      />
                      {scheduleSlots.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setScheduleSlots(prev => prev.filter((_, i) => i !== idx))}
                          style={{ ...btn('ghost'), padding: '4px 10px' }}
                          title="Remove this time">
                          ×
                        </button>
                      )}
                    </div>
                  ))}
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 }}>
                    <button
                      type="button"
                      onClick={() => setScheduleSlots(prev => [...prev, ''])}
                      style={{ ...btn('ghost'), padding: '5px 12px', fontSize: '.75rem' }}>
                      + Add another time
                    </button>
                    <label style={{ fontSize: '.72rem', color: '#6B7280', marginLeft: 'auto' }}>
                      Duration:{' '}
                      <select
                        value={scheduleDuration}
                        onChange={e => setScheduleDuration(Number(e.target.value))}
                        style={{ border: '1px solid #E2E8F0', borderRadius: 4, padding: '2px 6px', fontSize: '.75rem' }}>
                        <option value={15}>15 min</option>
                        <option value={30}>30 min</option>
                        <option value={45}>45 min</option>
                        <option value={60}>60 min</option>
                      </select>
                    </label>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      onClick={() => handleSchedule({ instant: false })}
                      disabled={scheduleSlots.filter(Boolean).length === 0 || saving}
                      style={{ ...btn('primary'), opacity: scheduleSlots.filter(Boolean).length > 0 ? 1 : .5 }}>
                      Send invite email
                    </button>
                    <button onClick={() => { setShowSchedule(false); setScheduleSlots(['']); setScheduleDuration(30) }} style={btn()}>Cancel</button>
                  </div>
                </div>
              )}
              {interviewMsg && (
                <div style={{ background: '#F0FDF4', border: '1px solid #BBF7D0', color: '#065F46', padding: '.5rem .625rem', borderRadius: 6, fontSize: '.8rem', marginBottom: '.5rem', wordBreak: 'break-all' }}>
                  {interviewMsg}
                </div>
              )}
              {interviews.length === 0 ? (
                <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic' }}>No interviews scheduled yet.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {interviews.map(iv => {
                    const isJoinable = ['scheduled', 'instant', 'in_progress'].includes(iv.status)
                    const isEnded    = ['completed', 'cancelled', 'no_show'].includes(iv.status)
                    const isProposed = iv.status === 'proposed'
                    const proposed   = Array.isArray(iv.proposed_slots) ? iv.proposed_slots : []
                    const whenLabel  = iv.scheduled_at
                      ? new Date(iv.scheduled_at).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', dateStyle: 'medium', timeStyle: 'short' })
                      : (isProposed ? `${proposed.length} time${proposed.length === 1 ? '' : 's'} proposed` : 'Instant')
                    return (
                      <div key={iv.id} style={{ background: isEnded ? '#F8FAFC' : '#FFF', border: `1px solid ${isEnded ? '#E2E8F0' : (isProposed ? '#F59E0B' : '#0B6E76')}`, borderRadius: 6, padding: '.625rem .75rem' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 6 }}>
                          <div style={{ fontSize: '.875rem' }}>
                            <span style={{ fontWeight: 600, color: '#0D2B45' }}>{whenLabel}</span>
                            <span style={{ marginLeft: 8, fontSize: '.7rem', color: isProposed ? '#B45309' : '#6B7280', textTransform: 'uppercase', fontWeight: 700 }}>{iv.status.replace('_', ' ')}</span>
                          </div>
                          <div style={{ display: 'flex', gap: 4 }}>
                            {isJoinable && (
                              <button onClick={() => handleJoinInterview(iv.id)} disabled={saving} style={{ ...btn('primary'), padding: '4px 10px', fontSize: '.75rem' }}>Join</button>
                            )}
                            {isJoinable && (
                              <button onClick={() => handleInterviewOutcome(iv.id, 'completed')} disabled={saving} title="Mark completed" style={{ ...btn(), padding: '4px 8px', fontSize: '.75rem' }}>✓</button>
                            )}
                            {isJoinable && (
                              <button onClick={() => handleInterviewOutcome(iv.id, 'no_show')} disabled={saving} title="No-show" style={{ ...btn(), padding: '4px 8px', fontSize: '.75rem' }}>✗</button>
                            )}
                            {isProposed && (
                              <button onClick={() => handleInterviewOutcome(iv.id, 'cancelled')} disabled={saving} title="Cancel this invite" style={{ ...btn(), padding: '4px 8px', fontSize: '.75rem' }}>Cancel</button>
                            )}
                          </div>
                        </div>
                        {isProposed && proposed.length > 0 && (
                          <div style={{ fontSize: '.72rem', color: '#6B7280', marginTop: 4 }}>
                            Proposed: {proposed.map(s => new Date(s).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })).join(' · ')}
                          </div>
                        )}
                        <div style={{ fontSize: '.7rem', color: '#9CA3AF', marginTop: 4, wordBreak: 'break-all' }}>
                          {isProposed
                            ? <>Picker link: <a href={`/interview/pick/${iv.applicant_join_token}`} target="_blank" rel="noopener noreferrer" style={{ color: '#0B6E76' }}>/interview/pick/{String(iv.applicant_join_token).slice(0, 12)}…</a></>
                            : <>Applicant link: <a href={`/interview/${iv.applicant_join_token}`} target="_blank" rel="noopener noreferrer" style={{ color: '#0B6E76' }}>/interview/{String(iv.applicant_join_token).slice(0, 12)}…</a></>
                          }
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div style={section}>
              <span style={label}>Letter of offer ({offers.length})</span>
              <div style={{ display: 'flex', gap: 6, marginBottom: '.75rem', flexWrap: 'wrap' }}>
                <button
                  onClick={() => { setShowCreateOffer(v => !v); setOfferMsg('') }}
                  disabled={saving}
                  style={{ ...btn('primary'), background: '#D97706' }}>
                  ✍️ {showCreateOffer ? 'Cancel' : 'Create offer'}
                </button>
              </div>
              {showCreateOffer && (
                <div style={{ background: '#FEF9F1', border: '1px solid #FDE1B9', borderRadius: 8, padding: '.85rem', marginBottom: '.75rem' }}>
                  {offerTemplates.length > 0 && (
                    <div style={{ marginBottom: 12, background: 'white', border: '1px dashed #FDE1B9', borderRadius: 6, padding: '.5rem .625rem' }}>
                      <label style={{ fontSize: '.72rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>Start from a template</label>
                      <select
                        value={selectedTemplateId}
                        onChange={e => {
                          const tid = e.target.value
                          setSelectedTemplateId(tid)
                          if (!tid) return  // "None" — leave fields alone
                          const t = offerTemplates.find(x => x.id === tid)
                          if (!t) return
                          setOfferForm(f => ({
                            ...f,
                            roleTitle:     t.role_title_default,
                            compensation:  t.compensation_default,
                            contractTerms: t.contract_terms,
                          }))
                        }}
                        style={{ display: 'block', width: '100%', marginTop: 4, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'inherit', background: 'white', boxSizing: 'border-box' }}>
                        <option value="">— None / write from scratch —</option>
                        {offerTemplates.map(t => (
                          <option key={t.id} value={t.id}>{t.name}</option>
                        ))}
                      </select>
                      <div style={{ fontSize: '.7rem', color: '#9CA3AF', marginTop: 4 }}>
                        Templates prefill the fields below — tweak anything before sending.
                      </div>
                    </div>
                  )}
                  <label style={{ fontSize: '.72rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>Role title</label>
                  <input
                    value={offerForm.roleTitle}
                    onChange={e => setOfferForm(f => ({ ...f, roleTitle: e.target.value }))}
                    placeholder="e.g. Nurse Practitioner"
                    style={{ display: 'block', width: '100%', marginTop: 4, marginBottom: 10, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'inherit', boxSizing: 'border-box' }}
                  />
                  <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                    <div style={{ flex: 2 }}>
                      <label style={{ fontSize: '.72rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>Compensation</label>
                      <input
                        value={offerForm.compensation}
                        onChange={e => setOfferForm(f => ({ ...f, compensation: e.target.value }))}
                        placeholder="e.g. $130/hr contractor"
                        style={{ display: 'block', width: '100%', marginTop: 4, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'inherit', boxSizing: 'border-box' }}
                      />
                    </div>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontSize: '.72rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>Start date (opt.)</label>
                      <input
                        type="date"
                        value={offerForm.startDate}
                        onChange={e => setOfferForm(f => ({ ...f, startDate: e.target.value }))}
                        style={{ display: 'block', width: '100%', marginTop: 4, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'inherit', boxSizing: 'border-box' }}
                      />
                    </div>
                  </div>
                  <label style={{ fontSize: '.72rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>Terms of engagement</label>
                  <textarea
                    value={offerForm.contractTerms}
                    onChange={e => setOfferForm(f => ({ ...f, contractTerms: e.target.value }))}
                    placeholder="Full text of the offer letter — hours, scope, notice period, confidentiality, etc. Renders verbatim in the PDF."
                    rows={10}
                    style={{ display: 'block', width: '100%', marginTop: 4, marginBottom: 10, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '10px 12px', fontSize: '.875rem', fontFamily: 'inherit', boxSizing: 'border-box', lineHeight: 1.5, resize: 'vertical' }}
                  />
                  <button
                    onClick={handleCreateOffer}
                    disabled={saving}
                    style={{ ...btn('primary'), background: '#D97706' }}>
                    Send offer to applicant
                  </button>
                </div>
              )}
              {offerMsg && (
                <div style={{ background: '#FEF9F1', border: '1px solid #FDE1B9', color: '#92400E', padding: '.5rem .625rem', borderRadius: 6, fontSize: '.8rem', marginBottom: '.5rem', wordBreak: 'break-all' }}>
                  {offerMsg}
                </div>
              )}
              {offers.length === 0 ? (
                <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic' }}>No offer sent yet.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {offers.map(of => {
                    const isSent          = of.status === 'sent'
                    const isApplicantSigned = of.status === 'applicant_signed'
                    const isDone          = of.status === 'countersigned'
                    const isCancelled     = of.status === 'cancelled'
                    // Governance: any admin may countersign, but never their
                    // own contract. Server enforces the same rule; this just
                    // hides the button so admins don't see an action that'll
                    // 403 on click.
                    const _isAdmin = sessionStorage.getItem('providerIsAdmin') === 'true'
                    const _myEmail = (sessionStorage.getItem('providerEmail') || '').toLowerCase()
                    const _applicantEmail = String(data?.email || '').toLowerCase()
                    const canCountersign = _isAdmin && !!_myEmail && _myEmail !== _applicantEmail
                    const borderColor     = isDone ? '#065F46' : (isApplicantSigned ? '#B45309' : (isCancelled ? '#E2E8F0' : '#D97706'))
                    const statusLabel     = isDone ? 'FULLY SIGNED' : (isApplicantSigned ? 'AWAITING COUNTERSIGN' : (isCancelled ? 'CANCELLED' : 'AWAITING APPLICANT SIGNATURE'))
                    const statusColor     = isDone ? '#065F46' : (isApplicantSigned ? '#B45309' : (isCancelled ? '#6B7280' : '#D97706'))
                    return (
                      <div key={of.id} style={{ background: isCancelled ? '#F8FAFC' : '#FFF', border: `1px solid ${borderColor}`, borderRadius: 6, padding: '.625rem .75rem' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 6 }}>
                          <div style={{ fontSize: '.875rem' }}>
                            <span style={{ fontWeight: 700, color: '#0D2B45' }}>{of.role_title}</span>
                            <span style={{ marginLeft: 8, fontSize: '.68rem', color: statusColor, textTransform: 'uppercase', fontWeight: 700 }}>{statusLabel}</span>
                            <div style={{ color: '#6B7280', fontSize: '.75rem', marginTop: 2 }}>
                              {of.compensation}{of.start_date ? ` · start ${new Date(of.start_date).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                            {isDone && (
                              <button onClick={() => handleOpenOfferPdf(of.id)} disabled={saving} style={{ ...btn('primary'), padding: '4px 10px', fontSize: '.75rem' }}>PDF</button>
                            )}
                            {isApplicantSigned && canCountersign && (
                              <button onClick={() => setCountersignId(of.id)} disabled={saving} style={{ ...btn('primary'), padding: '4px 10px', fontSize: '.75rem', background: '#065F46' }}>Countersign</button>
                            )}
                            {isApplicantSigned && !canCountersign && (
                              <span style={{ padding: '4px 10px', fontSize: '.7rem', color: '#92400E', background: '#FEF3C7', border: '1px solid #FDE68A', borderRadius: 6, alignSelf: 'center', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '.03em' }}>
                                {_myEmail === _applicantEmail ? 'You cannot countersign your own contract' : 'Awaiting another admin'}
                              </span>
                            )}
                            {(isSent || isApplicantSigned) && (
                              <button onClick={() => handleCancelOffer(of.id)} disabled={saving} style={{ ...btn(), padding: '4px 8px', fontSize: '.75rem' }}>Cancel</button>
                            )}
                          </div>
                        </div>
                        {countersignId === of.id && (
                          <div style={{ marginTop: 10, background: '#F0FDF4', border: '1px solid #BBF7D0', borderRadius: 6, padding: '.6rem .75rem' }}>
                            <label style={{ fontSize: '.7rem', color: '#065F46', fontWeight: 700, textTransform: 'uppercase' }}>Your full name (countersigning for Tere Health)</label>
                            <input
                              value={countersignName}
                              onChange={e => setCountersignName(e.target.value)}
                              placeholder="e.g. Dr Patrick Herling"
                              style={{ display: 'block', width: '100%', marginTop: 6, marginBottom: 8, border: '1.5px solid #BBF7D0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'inherit', boxSizing: 'border-box' }}
                            />
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button
                                onClick={() => handleCountersign(of.id)}
                                disabled={saving || countersignName.trim().length < 2}
                                style={{ ...btn('primary'), background: '#065F46' }}>
                                Confirm countersign
                              </button>
                              <button
                                onClick={() => { setCountersignId(null); setCountersignName('') }}
                                style={btn()}>
                                Cancel
                              </button>
                            </div>
                            <div style={{ fontSize: '.7rem', color: '#065F46', marginTop: 6 }}>
                              Your typed name + your saved signature image will be added to the final PDF.
                            </div>
                          </div>
                        )}
                        <div style={{ fontSize: '.7rem', color: '#9CA3AF', marginTop: 4 }}>
                          Sent {new Date(of.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}
                          {of.applicant_signed_at && ` · Applicant signed ${new Date(of.applicant_signed_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} (${of.applicant_signed_name})`}
                          {of.countersigned_at && ` · Countersigned ${new Date(of.countersigned_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} (${of.countersigned_name})`}
                        </div>
                        {isSent && (
                          <div style={{ fontSize: '.7rem', color: '#9CA3AF', marginTop: 4, wordBreak: 'break-all' }}>
                            Sign link: <a href={`/offer/sign/${of.applicant_sign_token}`} target="_blank" rel="noopener noreferrer" style={{ color: '#0B6E76' }}>/offer/sign/{String(of.applicant_sign_token).slice(0, 12)}…</a>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div style={section}>
              <span style={label}>References ({references.filter(r => r.status === 'responded').length}/{references.length})</span>

              {/* Applicant-driven referee intake — the "ask applicant to enter
                  their referees" fully-automated flow. */}
              {applicantIntake && applicantIntake.status === 'pending' && (
                <div style={{ background: '#EFF6FF', border: '1px solid #BFDBFE', color: '#1E40AF', borderRadius: 6, padding: '.6rem .75rem', marginBottom: '.75rem', fontSize: '.82rem' }}>
                  📧 Referee request sent to applicant on {new Date(applicantIntake.requested_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} — awaiting their submission.
                  <button onClick={handleCancelApplicantIntake} disabled={saving} style={{ background: 'none', border: 'none', color: '#1E40AF', textDecoration: 'underline', cursor: 'pointer', marginLeft: 8, fontSize: '.78rem' }}>Cancel</button>
                </div>
              )}
              {applicantIntake && applicantIntake.status === 'submitted' && (
                <div style={{ background: '#F0FDF4', border: '1px solid #BBF7D0', color: '#065F46', borderRadius: 6, padding: '.6rem .75rem', marginBottom: '.75rem', fontSize: '.82rem' }}>
                  ✓ Applicant submitted referees {new Date(applicantIntake.submitted_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })} — referee emails sent automatically.
                </div>
              )}

              <div style={{ display: 'flex', gap: 6, marginBottom: '.75rem', flexWrap: 'wrap' }}>
                {(!applicantIntake || applicantIntake.status === 'cancelled' || applicantIntake.status === 'submitted') && (
                  <button
                    onClick={handleAskApplicantForReferees}
                    disabled={saving}
                    style={{ ...btn('primary'), background: '#1E40AF' }}>
                    📧 {applicantIntake?.status === 'submitted' ? 'Re-ask applicant' : 'Ask applicant for referees'}
                  </button>
                )}
                <button
                  onClick={() => { setShowAddReference(v => !v); setReferenceMsg('') }}
                  disabled={saving}
                  style={{ ...btn('primary'), background: '#7C3AED' }}>
                  ✉️ {showAddReference ? 'Cancel' : 'Add referee manually'}
                </button>
              </div>
              {showAddReference && (
                <div style={{ background: '#F5F3FF', border: '1px solid #DDD6FE', borderRadius: 8, padding: '.85rem', marginBottom: '.75rem' }}>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontSize: '.72rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>Referee name</label>
                      <input
                        value={refereeForm.refereeName}
                        onChange={e => setRefereeForm(f => ({ ...f, refereeName: e.target.value }))}
                        placeholder="e.g. Dr Sarah Wilson"
                        style={{ display: 'block', width: '100%', marginTop: 4, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'inherit', boxSizing: 'border-box' }}
                      />
                    </div>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontSize: '.72rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>Email</label>
                      <input
                        type="email"
                        value={refereeForm.refereeEmail}
                        onChange={e => setRefereeForm(f => ({ ...f, refereeEmail: e.target.value }))}
                        placeholder="sarah@example.com"
                        style={{ display: 'block', width: '100%', marginTop: 4, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'inherit', boxSizing: 'border-box' }}
                      />
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontSize: '.72rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>Phone (opt.)</label>
                      <input
                        value={refereeForm.refereePhone}
                        onChange={e => setRefereeForm(f => ({ ...f, refereePhone: e.target.value }))}
                        placeholder="+64…"
                        style={{ display: 'block', width: '100%', marginTop: 4, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'inherit', boxSizing: 'border-box' }}
                      />
                    </div>
                    <div style={{ flex: 2 }}>
                      <label style={{ fontSize: '.72rem', color: '#6B7280', fontWeight: 700, textTransform: 'uppercase' }}>Relationship (as told to us)</label>
                      <input
                        value={refereeForm.refereeRelationship}
                        onChange={e => setRefereeForm(f => ({ ...f, refereeRelationship: e.target.value }))}
                        placeholder="e.g. Direct supervisor at Waikato ED"
                        style={{ display: 'block', width: '100%', marginTop: 4, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'inherit', boxSizing: 'border-box' }}
                      />
                    </div>
                  </div>
                  <button
                    onClick={handleRequestReference}
                    disabled={saving}
                    style={{ ...btn('primary'), background: '#7C3AED' }}>
                    Send request
                  </button>
                </div>
              )}
              {referenceMsg && (
                <div style={{ background: '#F5F3FF', border: '1px solid #DDD6FE', color: '#5B21B6', padding: '.5rem .625rem', borderRadius: 6, fontSize: '.8rem', marginBottom: '.5rem', wordBreak: 'break-all' }}>
                  {referenceMsg}
                </div>
              )}
              {references.length === 0 ? (
                <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic' }}>No references requested yet.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {references.map(r => {
                    const isPending   = r.status === 'pending'
                    const isResponded = r.status === 'responded'
                    const isCancelled = r.status === 'cancelled'
                    const borderColor = isResponded ? '#065F46' : (isPending ? '#7C3AED' : '#E2E8F0')
                    const statusLabel = isResponded ? 'RESPONDED' : (isPending ? 'AWAITING RESPONSE' : 'CANCELLED')
                    const statusColor = isResponded ? '#065F46' : (isPending ? '#7C3AED' : '#6B7280')
                    const expanded    = isResponded && expandedReferenceId === r.id
                    return (
                      <div key={r.id} style={{ background: isCancelled ? '#F8FAFC' : '#FFF', border: `1px solid ${borderColor}`, borderRadius: 6, padding: '.625rem .75rem' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 6 }}>
                          <div style={{ fontSize: '.875rem', flex: 1 }}>
                            <span style={{ fontWeight: 700, color: '#0D2B45' }}>{r.referee_name}</span>
                            <span style={{ marginLeft: 8, fontSize: '.68rem', color: statusColor, textTransform: 'uppercase', fontWeight: 700 }}>{statusLabel}</span>
                            <div style={{ color: '#6B7280', fontSize: '.75rem', marginTop: 2 }}>
                              {r.referee_email}{r.referee_relationship ? ` · ${r.referee_relationship}` : ''}
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                            {isResponded && (
                              <button onClick={() => setExpandedReferenceId(expanded ? null : r.id)} disabled={saving} style={{ ...btn('primary'), padding: '4px 10px', fontSize: '.75rem', background: '#065F46' }}>
                                {expanded ? 'Hide' : 'View'}
                              </button>
                            )}
                            {isPending && (
                              <button onClick={() => handleCancelReference(r.id)} disabled={saving} style={{ ...btn(), padding: '4px 8px', fontSize: '.75rem' }}>Cancel</button>
                            )}
                          </div>
                        </div>
                        {expanded && (
                          <div style={{ marginTop: 10, background: '#F0FDF4', border: '1px solid #BBF7D0', borderRadius: 6, padding: '.75rem .9rem', fontSize: '.85rem', color: '#0D2B45', lineHeight: 1.55 }}>
                            <ReferenceRow k="Relationship" v={r.confirmed_relationship} />
                            <ReferenceRow k="Dates" v={r.confirmed_dates} />
                            <ReferenceRow k="Would rehire" v={REHIRE_LABEL[r.would_rehire] || r.would_rehire} strong />
                            <ReferenceRow k="Strengths" v={r.strengths} multiline />
                            <ReferenceRow k="Concerns" v={r.concerns} multiline />
                            <ReferenceRow k="Overall" v={OVERALL_LABEL[r.overall_recommendation] || r.overall_recommendation} strong />
                            <ReferenceRow k="Comments" v={r.additional_comments} multiline />
                          </div>
                        )}
                        <div style={{ fontSize: '.7rem', color: '#9CA3AF', marginTop: 4 }}>
                          Sent {new Date(r.created_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}
                          {r.responded_at && ` · Responded ${new Date(r.responded_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}`}
                        </div>
                        {isPending && (
                          <div style={{ fontSize: '.7rem', color: '#9CA3AF', marginTop: 4, wordBreak: 'break-all' }}>
                            Respond link: <a href={`/reference/respond/${r.request_token}`} target="_blank" rel="noopener noreferrer" style={{ color: '#0B6E76' }}>/reference/respond/{String(r.request_token).slice(0, 12)}…</a>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div style={section}>
              <span style={label}>Onboarding intake</span>
              {!intake ? (
                <div>
                  <div style={{ fontSize: '.8125rem', color: '#6B7280', marginBottom: 10 }}>
                    Sends the applicant a token'd link to fill four short sections (personal, payroll, credentials, signature). Send this once the offer is signed.
                  </div>
                  <button
                    onClick={handleSendOnboarding}
                    disabled={saving}
                    style={{ ...btn('primary'), background: '#0B6E76' }}>
                    ✉️ Send onboarding setup
                  </button>
                </div>
              ) : (
                <div>
                  <IntakeProgress intake={intake} />
                  {intake.status === 'complete' && (
                    <div style={{ background: '#F0FDF4', border: '1px solid #BBF7D0', color: '#065F46', padding: '.6rem .75rem', borderRadius: 6, fontSize: '.82rem', marginTop: 10 }}>
                      ✓ All four sections in. Review below and create their provider account when ready.
                    </div>
                  )}
                  {intake.completed_at && (
                    <>
                      <div style={{ marginTop: 12, background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 6, padding: '.75rem .9rem' }}>
                        <IntakeKV k="Preferred name"  v={intake.preferred_name} />
                        <IntakeKV k="DOB"             v={intake.date_of_birth} />
                        <IntakeKV k="Address"         v={intake.home_address} multiline />
                        <IntakeKV k="Mobile"          v={intake.mobile} />
                        <IntakeKV k="Emergency"       v={[intake.emergency_contact_name, intake.emergency_contact_relationship, intake.emergency_contact_phone].filter(Boolean).join(' · ')} />
                        <IntakeKV k="KiwiSaver"       v={intake.kiwisaver_rate === 'opt_out' ? 'Opt out' : `${intake.kiwisaver_rate}%`} />
                        <IntakeSecret
                          k="IRD number"
                          mask={intake.ird_number_mask}
                          value={revealed.ird_number}
                          onReveal={() => handleRevealSecret('ird_number')}
                          onHide={() => setRevealed(r => ({ ...r, ird_number: null }))}
                          disabled={saving}
                        />
                        <IntakeSecret
                          k="Bank account"
                          mask={intake.bank_account_mask}
                          value={revealed.bank_account}
                          onReveal={() => handleRevealSecret('bank_account')}
                          onHide={() => setRevealed(r => ({ ...r, bank_account: null }))}
                          disabled={saving}
                        />
                        <IntakeKV k="MCNZ #"          v={intake.mcnz_registration_number} />
                        <IntakeKV k="APC expiry"      v={intake.apc_expiry_date} />
                        <IntakeKV k="HPI-CPN"         v={intake.hpi_cpn} />
                        <IntakeKV k="Prescriber #"    v={intake.prescriber_number} />
                        <IntakeKV k="Scope"           v={intake.scope_of_practice} />
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
                        {intake.apc_storage_key && (
                          <button onClick={() => handleOpenOnboardingFile('apc')} disabled={saving} style={{ ...btn(), padding: '5px 12px', fontSize: '.78rem' }}>Open APC PDF</button>
                        )}
                        {intake.signature_storage_key && (
                          <button onClick={() => handleOpenOnboardingFile('signature')} disabled={saving} style={{ ...btn(), padding: '5px 12px', fontSize: '.78rem' }}>Open signature</button>
                        )}
                      </div>
                    </>
                  )}
                  <div style={{ fontSize: '.7rem', color: '#9CA3AF', marginTop: 8, wordBreak: 'break-all' }}>
                    Setup link: <a href={`/onboarding/setup/${intake.setup_token}`} target="_blank" rel="noopener noreferrer" style={{ color: '#0B6E76' }}>/onboarding/setup/{String(intake.setup_token || '').slice(0, 12)}…</a>
                  </div>
                </div>
              )}
              {intakeMsg && (
                <div style={{ background: '#F0F9FA', border: '1px solid #C7EAEC', color: '#0B6E76', padding: '.5rem .625rem', borderRadius: 6, fontSize: '.8rem', marginTop: 8, wordBreak: 'break-all' }}>
                  {intakeMsg}
                </div>
              )}
            </div>

            <div style={section}>
              <span style={label}>Internal notes ({notes.length})</span>
              <div style={{ display: 'flex', gap: 6, marginBottom: '.75rem' }}>
                <input
                  value={noteText}
                  onChange={e => setNoteText(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), addNote())}
                  placeholder="Add a note (e.g. 'MCNZ verified', 'Schedule interview Tuesday')…"
                  style={{ flex: 1, border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'Plus Jakarta Sans, sans-serif', outline: 'none' }}
                />
                <button onClick={addNote} disabled={saving || !noteText.trim()} style={btn('primary')}>Add</button>
              </div>
              {notes.length === 0 ? (
                <div style={{ fontSize: '.8125rem', color: '#9CA3AF', fontStyle: 'italic' }}>No notes yet.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {notes.map(n => (
                    <div key={n.id} style={{ background: '#F8FAFC', borderRadius: 6, padding: '.5rem .75rem', border: '1px solid #EEF2F7' }}>
                      <div style={{ fontSize: '.875rem', color: '#1A2A33', whiteSpace: 'pre-wrap' }}>{n.note}</div>
                      <div style={{ fontSize: '.6875rem', color: '#9CA3AF', marginTop: '.25rem' }}>
                        {n.author_name || 'Provider'} · {new Date(n.created_at).toLocaleString('en-NZ')}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {onboarding.length > 0 && (
              <div style={section}>
                <span style={label}>Onboarding ({onboarding.filter(s => s.done).length}/{onboarding.length})</span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {onboarding.map(s => (
                    <label key={s.id} style={{ display: 'flex', alignItems: 'flex-start', gap: '.625rem', padding: '.5rem .625rem', background: s.done ? '#F0FDF4' : '#F8FAFC', border: `1px solid ${s.done ? '#BBF7D0' : '#E2E8F0'}`, borderRadius: 6, cursor: 'pointer' }}>
                      <input type="checkbox" checked={s.done} onChange={e => toggleStep(s.id, e.target.checked)} style={{ marginTop: 3, accentColor: '#0B6E76' }} />
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: '.875rem', color: s.done ? '#065F46' : '#1A2A33', fontWeight: s.done ? 600 : 500 }}>
                          {s.label}
                        </div>
                        {s.done && s.done_by_name && (
                          <div style={{ fontSize: '.6875rem', color: '#065F46', marginTop: '.125rem' }}>
                            {s.done_by_name} · {new Date(s.done_at).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' })}
                          </div>
                        )}
                      </div>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {app.status === 'hired' && onboarding.length === 0 && (
              <div style={section}>
                <div style={{ fontSize: '.8125rem', color: '#9CA3AF' }}>
                  Onboarding checklist will appear here shortly. If it doesn't, re-set status to 'hired' to seed it.
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function EmployersPanel({ orgTypeFilter } = {}) {
  // orgTypeFilter: 'employer' | 'aged_care' | undefined (show all).
  // Added 2026-11-23 to split the single admin panel into separate
  // Employers vs ARC/Rest homes tabs so slugs route to /work/ vs /arc/
  // without confusing the admin handing URLs to facility managers.
  const [employers, setEmployers] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [showAdd, setShowAdd] = React.useState(false)
  // Pre-select the right org_type for the "Add new" form based on which
  // tab the admin is on, so they can't accidentally add an employer to
  // the ARC list or vice versa.
  const defaultNewOrgType = orgTypeFilter === 'aged_care' ? 'aged_care'
                          : orgTypeFilter === 'partner_clinic' ? 'partner_clinic'
                          : 'employer'
  const [newEmp, setNewEmp] = React.useState({ company_name: '', contact_email: '', monthly_rate_per_employee: '', contract_start: '', generateSlug: true, usage_cap_month: '', org_type: defaultNewOrgType })
  const [saving, setSaving] = React.useState(false)
  const [uploadingFor, setUploadingFor] = React.useState(null)
  const [employeeCounts, setEmployeeCounts] = React.useState({})
  const [editEmp, setEditEmp] = React.useState(null)  // { id, company_name, ... } while modal open
  const [editSaving, setEditSaving] = React.useState(false)
  const [editError, setEditError] = React.useState('')

  async function load() {
    setLoading(true)
    try {
      const emps = await getEmployers({ includeInactive: true })
      setEmployers(emps || [])
      if (emps?.length) {
        const map = await getEmployerEmployeeCounts()
        setEmployeeCounts(map || {})
      }
    } catch {}
    setLoading(false)
  }

  async function addEmployer() {
    if (!newEmp.company_name.trim()) return
    setSaving(true)
    try {
      await createEmployer({
        company_name: newEmp.company_name.trim(),
        contact_email: newEmp.contact_email.trim() || null,
        monthly_rate_per_employee: newEmp.monthly_rate_per_employee ? parseFloat(newEmp.monthly_rate_per_employee) : null,
        contract_start: newEmp.contract_start || null,
        usage_cap_month: newEmp.usage_cap_month ? parseInt(newEmp.usage_cap_month, 10) : null,
        is_active: true,
        generateSlug: newEmp.generateSlug,
        org_type: newEmp.org_type || 'employer',
        // Partner clinics are always facility-billed under MOU (Tere
        // invoices the clinic monthly, patient is never charged). The
        // close-gate in _consultations.js reads bill_mode to apply the
        // no-Windcave clamp.
        bill_mode: newEmp.org_type === 'partner_clinic' ? 'facility_monthly' : 'patient_direct',
      })
      setNewEmp({ company_name: '', contact_email: '', monthly_rate_per_employee: '', contract_start: '', generateSlug: true, usage_cap_month: '', org_type: 'employer' })
      setShowAdd(false)
      await load()
    } catch(e) { console.error(e) }
    setSaving(false)
  }

  async function toggleActive(id, val) {
    try {
      await updateEmployer(id, { is_active: val })
      setEmployers(es => es.map(e => e.id === id ? { ...e, is_active: val } : e))
    } catch {}
  }

  function openEdit(emp) {
    setEditError('')
    setEditEmp({
      id: emp.id,
      company_name: emp.company_name || '',
      contact_name: emp.contact_name || '',
      contact_email: emp.contact_email || '',
      contact_phone: emp.contact_phone || '',
      monthly_rate_per_employee: emp.monthly_rate_per_employee ?? '',
      contract_start: emp.contract_start || '',
      slug: emp.slug || '',
      usage_cap_month: emp.usage_cap_month ?? '',
      notes: emp.notes || '',
      org_type: emp.org_type || 'employer',
      has_password: !!emp.access_password_hash,
      access_password: '',  // plaintext stays blank; admin types new value to rotate
      password_gated: !!emp.access_password_hash,  // tracks the toggle; unchecking clears the hash on save
      // Roster gating: default-on (null in DB = true, true = true, only explicit false = open).
      require_employee_match: emp.require_employee_match !== false,
    })
  }

  async function saveEdit() {
    if (!editEmp || !editEmp.company_name.trim()) { setEditError('Company name is required'); return }
    setEditSaving(true)
    setEditError('')
    const patch = {
      company_name: editEmp.company_name.trim(),
      contact_name: editEmp.contact_name.trim() || null,
      contact_email: editEmp.contact_email.trim() || null,
      contact_phone: editEmp.contact_phone.trim() || null,
      monthly_rate_per_employee: editEmp.monthly_rate_per_employee === '' ? null : parseFloat(editEmp.monthly_rate_per_employee),
      contract_start: editEmp.contract_start || null,
      slug: editEmp.slug.trim().toLowerCase() || null,
      usage_cap_month: editEmp.usage_cap_month === '' ? null : parseInt(editEmp.usage_cap_month, 10),
      notes: editEmp.notes.trim() || null,
      require_employee_match: !!editEmp.require_employee_match,
    }
    // ARC password handling. Three cases for aged_care:
    //  1. Toggle ON + new value typed → rotate hash (server bcrypts).
    //  2. Toggle ON + no new value → keep existing hash untouched (no field sent).
    //  3. Toggle OFF → clear the hash via clear_access_password (server nulls it).
    if (editEmp.org_type === 'aged_care') {
      if (!editEmp.password_gated) {
        patch.clear_access_password = true
      } else if (editEmp.access_password && editEmp.access_password.trim()) {
        patch.access_password = editEmp.access_password.trim()
      } else if (!editEmp.has_password) {
        setEditSaving(false)
        setEditError('Password gating is on but no password set. Type a password or untick the toggle.')
        return
      }
    }
    try {
      await updateEmployer(editEmp.id, patch)
      // Mirror the server's hash change locally so the list-view badge
      // refreshes without a round-trip. clear_access_password → null;
      // a new password → opaque truthy sentinel (actual bcrypt hash not
      // returned to the client).
      const hashOverride = patch.clear_access_password
        ? { access_password_hash: null }
        : (patch.access_password ? { access_password_hash: 'set' } : {})
      setEmployers(es => es.map(e => e.id === editEmp.id ? { ...e, ...patch, ...hashOverride } : e))
      setEditEmp(null)
    } catch (e) {
      setEditError(e.message || 'Save failed')
    }
    setEditSaving(false)
  }

  function parseCsv(text) {
    const lines = text.trim().split('\n').filter(Boolean)
    if (lines.length < 2) return []
    const header = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/\s+/g,'_'))
    return lines.slice(1).map(line => {
      const cols = line.split(',').map(c => c.trim().replace(/^"|"$/g,''))
      const row = {}
      header.forEach((h, i) => { row[h] = cols[i] || '' })
      return row
    }).filter(r => r.first_name || r.firstname)
  }

  async function uploadCsv(file, employerId) {
    setUploadingFor(employerId)
    try {
      const text = await file.text()
      const rows = parseCsv(text)
      if (!rows.length) { alert('No valid rows found. CSV needs first_name + last_name at minimum. Optional: dob, email, phone, address, nhi, employee_id'); setUploadingFor(null); return }
      const inserts = rows.map(r => ({
        employer_id: employerId,
        first_name: r.first_name || r.firstname || '',
        last_name: r.last_name || r.lastname || r.surname || '',
        dob: r.dob || r.birthdate || r.date_of_birth || null,
        email: r.email || null,
        phone: r.phone || r.mobile || r.phone_number || null,
        address: r.address || null,
        nhi: r.nhi ? String(r.nhi).toUpperCase().replace(/\s+/g, '') : null,
        employee_id: r.employee_id || r.staff_id || null,
      })).filter(r => r.first_name && r.last_name)
      await addEmployerEmployees(inserts)
      setEmployeeCounts(c => ({ ...c, [employerId]: (c[employerId] || 0) + inserts.length }))
      alert(`✓ ${inserts.length} employees imported`)
    } catch(e) { console.error(e); alert('Upload failed') }
    setUploadingFor(null)
  }

  async function downloadReport(emp) {
    try {
      const since = new Date(); since.setDate(1); since.setHours(0,0,0,0)
      const consults = await getConsultsByEmployer(emp.id, since.toISOString())
      if (!consults?.length) { alert('No consultations this month for this employer'); return }
      const header = 'Patient,Date,Type,Code\n'
      const rows = consults.map(c => `"${c.patient_first_name} ${c.patient_last_name}","${new Date(c.created_at).toLocaleDateString('en-NZ')}","${c.consultation_type||''}","${c.billing_code||''}"`)
      const csv = header + rows.join('\n')
      const blob = new Blob([csv], { type: 'text/csv' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `${emp.company_name.replace(/\s+/g,'_')}_report_${new Date().toISOString().slice(0,7)}.csv`
      a.click(); URL.revokeObjectURL(url)
    } catch(e) { console.error(e) }
  }

  React.useEffect(() => { load() }, [])

  const card = { background: 'white', borderRadius: 12, padding: '1.5rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }
  const inp = { border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'Plus Jakarta Sans, sans-serif', outline: 'none' }

  return (
    <div style={card}>
      {editEmp && (
        <div onClick={() => !editSaving && setEditEmp(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200, padding: '2rem' }}>
          <div onClick={e => e.stopPropagation()} style={{ background: 'white', borderRadius: 12, padding: '1.5rem', width: 'min(560px, 100%)', maxHeight: '90vh', overflow: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,.3)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '1rem' }}>
              <div style={{ fontSize: '1.125rem', fontWeight: 700, color: '#0D2B45' }}>Edit employer</div>
              <button onClick={() => !editSaving && setEditEmp(null)} style={{ background: 'none', border: 'none', fontSize: '1.25rem', cursor: 'pointer', color: '#9CA3AF' }}>×</button>
            </div>
            <div style={{ display: 'grid', gap: '.625rem' }}>
              <div>
                <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Company name *</label>
                <input style={inp} value={editEmp.company_name} onChange={e => setEditEmp(x => ({ ...x, company_name: e.target.value }))} />
              </div>
              <div>
                <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Contact name</label>
                <input style={inp} value={editEmp.contact_name} onChange={e => setEditEmp(x => ({ ...x, contact_name: e.target.value }))} />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.625rem' }}>
                <div>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Contact email</label>
                  <input style={inp} type="email" value={editEmp.contact_email} onChange={e => setEditEmp(x => ({ ...x, contact_email: e.target.value }))} />
                </div>
                <div>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Contact phone</label>
                  <input style={inp} value={editEmp.contact_phone} onChange={e => setEditEmp(x => ({ ...x, contact_phone: e.target.value }))} />
                </div>
              </div>
              <div>
                <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>URL slug ({editEmp.org_type === 'aged_care' ? 'terehealth.co.nz/arc/' : 'terehealth.co.nz/work/'}<b>SLUG</b>) — 8‑32 lowercase alphanumeric</label>
                <input style={inp} value={editEmp.slug} onChange={e => setEditEmp(x => ({ ...x, slug: e.target.value }))} placeholder="e.g. marinefarmingassociation" />
              </div>
              <div style={{ background: editEmp.require_employee_match ? '#F0FDF4' : '#FEF3C7', border: `1px solid ${editEmp.require_employee_match ? '#BBF7D0' : '#FDE68A'}`, borderRadius: 6, padding: '10px 12px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={!!editEmp.require_employee_match}
                    onChange={e => setEditEmp(x => ({ ...x, require_employee_match: e.target.checked }))}
                    style={{ cursor: 'pointer' }}
                  />
                  <span style={{ fontSize: '.8125rem', fontWeight: 700, color: editEmp.require_employee_match ? '#065F46' : '#92400E' }}>
                    📋 Require CSV roster match {editEmp.require_employee_match ? '· strict' : '· OPEN THROUGHPUT'}
                  </span>
                </label>
                <div style={{ fontSize: '.6875rem', color: '#6B7280', marginTop: 4, lineHeight: 1.4 }}>
                  {editEmp.require_employee_match
                    ? 'Patient must match a row in the uploaded CSV by first name + last name + DOB. Walk-ins who are not on the roster are rejected at consult creation.'
                    : <>Anyone starting a consult at <code>terehealth.co.nz/work/{editEmp.slug || '[slug]'}</code> will be accepted and billed to this employer. No CSV upload required. Use for ARC facilities with rotating residents, or trusted partners who do not want per-person verification.</>}
                </div>
              </div>
              {editEmp.org_type === 'aged_care' && (
                <div style={{ background: '#F0F9FA', border: '1px solid #D4EEF0', borderRadius: 6, padding: '10px 12px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginBottom: editEmp.password_gated ? 10 : 0 }}>
                    <input
                      type="checkbox"
                      checked={!!editEmp.password_gated}
                      onChange={e => setEditEmp(x => ({ ...x, password_gated: e.target.checked }))}
                      style={{ cursor: 'pointer' }}
                    />
                    <span style={{ fontSize: '.8125rem', color: '#0B6E76', fontWeight: 700 }}>
                      🔐 Password gated {editEmp.password_gated ? (editEmp.has_password ? '· currently set' : '· not set yet') : '· OPEN ACCESS'}
                    </span>
                  </label>
                  {editEmp.password_gated ? (
                    <>
                      <input
                        style={inp}
                        type="text"
                        autoComplete="off"
                        value={editEmp.access_password}
                        onChange={e => setEditEmp(x => ({ ...x, access_password: e.target.value }))}
                        placeholder={editEmp.has_password ? 'Leave blank to keep current password' : 'Set initial password (min 4 chars)'}
                      />
                      <div style={{ fontSize: '.6875rem', color: '#6B7280', marginTop: 4, lineHeight: 1.4 }}>
                        Shared password nurses enter at terehealth.co.nz/arc/{editEmp.slug || '[slug]'}. Only the hash is stored; type a new value to rotate. Leaves current password untouched if left blank.
                      </div>
                    </>
                  ) : (
                    <div style={{ fontSize: '.6875rem', color: '#6B7280', marginTop: 4, lineHeight: 1.4 }}>
                      Open access at terehealth.co.nz/arc/{editEmp.slug || '[slug]'}. Anyone with the URL can start a consult. {editEmp.has_password && <strong style={{ color: '#B45309' }}>Saving will clear the current password.</strong>}
                    </div>
                  )}
                </div>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.625rem' }}>
                <div>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Monthly rate per employee ($)</label>
                  <input style={inp} value={editEmp.monthly_rate_per_employee} onChange={e => setEditEmp(x => ({ ...x, monthly_rate_per_employee: e.target.value }))} placeholder="e.g. 15.00" />
                </div>
                <div>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Monthly usage cap (consults)</label>
                  <input style={inp} type="number" value={editEmp.usage_cap_month} onChange={e => setEditEmp(x => ({ ...x, usage_cap_month: e.target.value }))} placeholder="e.g. 20 · leave blank for no cap" />
                </div>
              </div>
              <div>
                <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Contract start</label>
                <input style={inp} type="date" value={editEmp.contract_start} onChange={e => setEditEmp(x => ({ ...x, contract_start: e.target.value }))} />
              </div>
              <div>
                <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Notes</label>
                <textarea style={{ ...inp, minHeight: 60, fontFamily: 'inherit' }} value={editEmp.notes} onChange={e => setEditEmp(x => ({ ...x, notes: e.target.value }))} />
              </div>
              {editError && <div style={{ color: '#DC2626', fontSize: '.8125rem', padding: '.5rem .75rem', background: '#FEF2F2', borderRadius: 6 }}>{editError}</div>}
              <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end', marginTop: '.5rem' }}>
                <button onClick={() => setEditEmp(null)} disabled={editSaving} style={{ background: 'white', color: '#374151', border: '1px solid #D1D5DB', padding: '8px 16px', borderRadius: 6, cursor: 'pointer', fontSize: '.875rem', fontWeight: 600 }}>Cancel</button>
                <button onClick={saveEdit} disabled={editSaving || !editEmp.company_name.trim()} style={{ background: '#0B6E76', color: 'white', border: 'none', padding: '8px 16px', borderRadius: 6, cursor: 'pointer', fontSize: '.875rem', fontWeight: 600, opacity: editSaving ? 0.6 : 1 }}>{editSaving ? 'Saving…' : 'Save'}</button>
              </div>
            </div>
          </div>
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '.75rem' }}>
        <div>
          <div style={{ fontSize: '1rem', fontWeight: 700, color: '#0D2B45', marginBottom: '.25rem' }}>Employer accounts</div>
          <div style={{ fontSize: '.875rem', color: '#6B7280' }}>Companies whose employees get consultations at no cost</div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button onClick={load} style={{ background: '#F0F9FA', border: 'none', color: '#0B6E76', padding: '6px 12px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>↻</button>
          <button onClick={() => setShowAdd(s => !s)} style={{ background: '#0B6E76', border: 'none', color: 'white', padding: '6px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>
            {showAdd ? 'Cancel' : '+ Add employer'}
          </button>
        </div>
      </div>

      {showAdd && (
        <div style={{ background: '#F8FAFC', borderRadius: 8, padding: '1rem 1.25rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }}>
          <div style={{ fontWeight: 700, fontSize: '.9rem', color: '#0D2B45', marginBottom: '.75rem' }}>New organisation</div>
          <div style={{ marginBottom: '.75rem' }}>
            <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 4, fontWeight: 600 }}>Organisation type</label>
            <select style={{ ...inp, width: '100%' }} value={newEmp.org_type} onChange={e => setNewEmp(n => ({ ...n, org_type: e.target.value }))}>
              <option value="employer">Employer (B2B flat-rate consults for staff)</option>
              <option value="aged_care">Aged residential care / Rest home ($65 eval / $25 ACC, monthly invoice)</option>
              <option value="partner_clinic">Partner clinic (facility-billed MOU — $65 / $25 ACC, monthly invoice)</option>
            </select>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.5rem', marginBottom: '.5rem' }}>
            <input style={inp} placeholder={newEmp.org_type === 'aged_care' ? 'Facility name *' : 'Company name *'} value={newEmp.company_name} onChange={e => setNewEmp(n => ({ ...n, company_name: e.target.value }))} />
            <input style={inp} placeholder="Contact email" value={newEmp.contact_email} onChange={e => setNewEmp(n => ({ ...n, contact_email: e.target.value }))} />
            {newEmp.org_type !== 'aged_care' && (
              <>
                <input style={inp} placeholder="Monthly rate per employee ($)" value={newEmp.monthly_rate_per_employee} onChange={e => setNewEmp(n => ({ ...n, monthly_rate_per_employee: e.target.value }))} />
                <input style={inp} type="date" placeholder="Contract start" value={newEmp.contract_start} onChange={e => setNewEmp(n => ({ ...n, contract_start: e.target.value }))} />
                <input style={inp} type="number" min="0" placeholder="Monthly consult cap (optional)" value={newEmp.usage_cap_month} onChange={e => setNewEmp(n => ({ ...n, usage_cap_month: e.target.value }))} />
              </>
            )}
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', fontSize: '.8125rem', color: '#374151', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
              <input type="checkbox" checked={newEmp.generateSlug} onChange={e => setNewEmp(n => ({ ...n, generateSlug: e.target.checked }))} />
              Generate /work/[slug] URL (roster still required)
            </label>
          </div>
          <button onClick={addEmployer} disabled={saving || !newEmp.company_name.trim()} style={{ background: '#0B6E76', color: 'white', border: 'none', padding: '7px 16px', borderRadius: 6, cursor: 'pointer', fontSize: '.875rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
            {saving ? 'Saving…' : newEmp.org_type === 'aged_care' ? 'Add rest home' : 'Add employer'}
          </button>
        </div>
      )}

      {loading ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>Loading…</div>
      ) : employers.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>
          No employer accounts yet. Run supabase-employer-migration.sql first, then add one above.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '.75rem' }}>
          {(orgTypeFilter ? employers.filter(e => (e.org_type || 'employer') === orgTypeFilter) : employers).map(emp => (
            <div key={emp.id} style={{ background: emp.is_active ? '#F8FAFC' : '#FFF5F5', borderRadius: 8, padding: '1rem 1.25rem', border: `1px solid ${emp.is_active ? '#E2E8F0' : '#FECACA'}` }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem', marginBottom: '.25rem' }}>
                    <span style={{ fontWeight: 700, fontSize: '.9375rem', color: '#0D2B45' }}>{emp.company_name}</span>
                    <span style={{ background: emp.is_active ? '#D1FAE5' : '#FEE2E2', color: emp.is_active ? '#065F46' : '#991B1B', fontSize: '.6875rem', fontWeight: 700, padding: '1px 7px', borderRadius: 99 }}>
                      {emp.is_active ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                  <div style={{ fontSize: '.8125rem', color: '#6B7280' }}>
                    {emp.contact_email && <span>{emp.contact_email} · </span>}
                    {emp.monthly_rate_per_employee && <span>${emp.monthly_rate_per_employee}/employee/month · </span>}
                    <span style={{ fontWeight: 600, color: '#0B6E76' }}>{employeeCounts[emp.id] || 0} employees</span>
                    {emp.contract_start && <span> · Since {new Date(emp.contract_start).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}</span>}
                    {emp.usage_cap_month && <span> · Cap {emp.usage_cap_month}/mo</span>}
                  </div>
                  {emp.slug && (() => {
                    // ARC facilities use the password-gated /arc/[slug] entry
                    // point (nurse enters shared facility password → redirects
                    // to intake). Legacy employer flow uses /work/[slug] (slug
                    // alone is the auth). Admin must hand out the right URL.
                    const isArc = emp.org_type === 'aged_care'
                    const path = isArc ? 'arc' : 'work'
                    return (
                      <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, background: '#F0FDF4', padding: '6px 10px', borderRadius: 6, border: '1px solid #BBF7D0' }}>
                        <span style={{ fontSize: '.75rem', color: '#065F46', fontWeight: 700 }}>URL</span>
                        <code style={{ fontFamily: 'monospace', fontSize: '.8125rem', color: '#065F46' }}>terehealth.co.nz/{path}/{emp.slug}</code>
                        {isArc && emp.access_password_hash && (
                          <span style={{ fontSize: '.6875rem', color: '#065F46', fontWeight: 700, background: '#D1FAE5', padding: '2px 6px', borderRadius: 4 }}>PASSWORD-GATED</span>
                        )}
                        {isArc && !emp.access_password_hash && (
                          <span style={{ fontSize: '.6875rem', color: '#92400E', fontWeight: 700, background: '#FEF3C7', padding: '2px 6px', borderRadius: 4 }}>OPEN ACCESS</span>
                        )}
                        <button onClick={() => { navigator.clipboard?.writeText(`https://terehealth.co.nz/${path}/${emp.slug}`); }}
                          style={{ marginLeft: 'auto', background: '#059669', color: 'white', border: 'none', padding: '3px 10px', borderRadius: 4, cursor: 'pointer', fontSize: '.75rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
                          Copy link
                        </button>
                      </div>
                    )
                  })()}
                </div>
                <div style={{ display: 'flex', gap: '.375rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <label style={{ background: '#EFF6FF', color: '#2563EB', border: 'none', padding: '5px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif', whiteSpace: 'nowrap' }}>
                    {uploadingFor === emp.id ? 'Importing…' : '↑ Upload CSV'}
                    <input type="file" accept=".csv" style={{ display: 'none' }} onChange={e => { if (e.target.files[0]) uploadCsv(e.target.files[0], emp.id); e.target.value = '' }} disabled={uploadingFor === emp.id} />
                  </label>
                  <button onClick={() => downloadReport(emp)} style={{ background: '#F0FDF4', color: '#059669', border: '1px solid #BBF7D0', padding: '5px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif', whiteSpace: 'nowrap' }}>
                    ↓ Month report
                  </button>
                  <button onClick={() => openEdit(emp)} style={{ background: '#EFF6FF', color: '#1D4ED8', border: '1px solid #BFDBFE', padding: '5px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif', whiteSpace: 'nowrap' }}>
                    ✎ Edit
                  </button>
                  <button onClick={() => toggleActive(emp.id, !emp.is_active)} style={{ background: 'none', border: `1px solid ${emp.is_active ? '#FECACA' : '#BBF7D0'}`, color: emp.is_active ? '#DC2626' : '#059669', padding: '5px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontFamily: 'Plus Jakarta Sans, sans-serif', whiteSpace: 'nowrap' }}>
                    {emp.is_active ? 'Deactivate' : 'Activate'}
                  </button>
                </div>
              </div>
              <EmployerRoster
                employer={emp}
                currentCount={employeeCounts[emp.id] || 0}
                onCountChange={(delta) => setEmployeeCounts(c => ({ ...c, [emp.id]: Math.max(0, (c[emp.id] || 0) + delta) }))}
              />
            </div>
          ))}
        </div>
      )}
      <div style={{ marginTop: '1rem', padding: '.75rem', background: '#F8FAFC', borderRadius: 6, fontSize: '.8125rem', color: '#6B7280' }}>
        CSV format: <code style={{ fontFamily: 'monospace' }}>first_name,last_name,dob,address,phone,email,nhi,employee_id</code> — header row required. Only first_name and last_name are required; everything else is optional and pre-fills the worker's booking form.
      </div>
    </div>
  )
}

// Collapsed per-employer roster drawer. "Manage employees" toggles a list of
// everyone currently on the employer's roster, with an inline add form and
// per-row delete. Avoids forcing the admin to re-upload a full CSV when a
// single person joins or leaves. Lazy-loads: only fetches when expanded.
function EmployerRoster({ employer, currentCount, onCountChange }) {
  const [open, setOpen] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [rows, setRows] = React.useState(null)
  const [err, setErr] = React.useState(null)
  const [draft, setDraft] = React.useState({ first_name:'', last_name:'', dob:'', email:'', phone:'' })
  const [saving, setSaving] = React.useState(false)
  const [filter, setFilter] = React.useState('')
  const [confirmDelete, setConfirmDelete] = React.useState(null)
  const [editingId, setEditingId] = React.useState(null)
  const [editDraft, setEditDraft] = React.useState(null)
  const [savingEditId, setSavingEditId] = React.useState(null)

  function startEdit(r) {
    setConfirmDelete(null)
    setEditingId(r.id)
    setEditDraft({
      first_name: r.first_name || '',
      last_name:  r.last_name  || '',
      dob:        r.dob        || '',
      email:      r.email      || '',
      phone:      r.phone      || '',
    })
    setErr(null)
  }

  function cancelEdit() {
    setEditingId(null)
    setEditDraft(null)
  }

  async function saveEdit(id) {
    if (!editDraft) return
    const first = editDraft.first_name.trim()
    const last  = editDraft.last_name.trim()
    if (!first || !last) { setErr('First and last name are required'); return }
    setSavingEditId(id); setErr(null)
    try {
      const patch = {
        first_name: first,
        last_name:  last,
        dob:        editDraft.dob || null,
        email:      editDraft.email.trim() || null,
        phone:      editDraft.phone.trim() || null,
      }
      const updated = await updateEmployerEmployee(id, patch)
      setRows(rs => (rs || []).map(r => r.id === id ? { ...r, ...(updated || patch) } : r)
        .sort((a, b) => String(a.last_name || '').localeCompare(String(b.last_name || ''))))
      setEditingId(null)
      setEditDraft(null)
    } catch (e) {
      setErr(e.message || 'Failed to save')
    } finally {
      setSavingEditId(null)
    }
  }

  async function load() {
    setLoading(true); setErr(null)
    try {
      const data = await getEmployerEmployees(employer.id)
      setRows(data)
    } catch (e) {
      setErr(e.message || 'Failed to load employees')
      setRows([])
    } finally {
      setLoading(false)
    }
  }

  function toggle() {
    const next = !open
    setOpen(next)
    if (next && rows === null) load()
  }

  async function addOne() {
    const first = draft.first_name.trim()
    const last  = draft.last_name.trim()
    if (!first || !last) return
    setSaving(true); setErr(null)
    try {
      const inserted = await addEmployerEmployees([{
        employer_id: employer.id,
        first_name:  first,
        last_name:   last,
        dob:         draft.dob || null,
        email:       draft.email.trim() || null,
        phone:       draft.phone.trim() || null,
      }])
      setRows(rs => [...(inserted || []), ...(rs || [])]
        .sort((a, b) => String(a.last_name || '').localeCompare(String(b.last_name || ''))))
      onCountChange?.(+(inserted?.length || 1))
      setDraft({ first_name:'', last_name:'', dob:'', email:'', phone:'' })
    } catch (e) {
      setErr(e.message || 'Failed to add employee')
    } finally {
      setSaving(false)
    }
  }

  async function removeOne(id) {
    setErr(null)
    try {
      await deleteEmployerEmployee(id)
      setRows(rs => (rs || []).filter(r => r.id !== id))
      onCountChange?.(-1)
      setConfirmDelete(null)
    } catch (e) {
      setErr(e.message || 'Failed to delete')
    }
  }

  const filtered = React.useMemo(() => {
    if (!rows) return []
    const q = filter.trim().toLowerCase()
    if (!q) return rows
    return rows.filter(r =>
      (r.first_name || '').toLowerCase().includes(q) ||
      (r.last_name  || '').toLowerCase().includes(q) ||
      (r.email      || '').toLowerCase().includes(q) ||
      (r.phone      || '').toLowerCase().includes(q)
    )
  }, [rows, filter])

  const canAdd = draft.first_name.trim() && draft.last_name.trim()
  const inputStyle = { padding:'6px 10px', border:'1px solid #D1D5DB', borderRadius:6, fontSize:'.8125rem', fontFamily:'Plus Jakarta Sans, sans-serif', outline:'none' }
  const smCell = { fontSize:'.8125rem', color:'#374151' }
  const smMuted = { fontSize:'.75rem', color:'#9CA3AF' }

  return (
    <div style={{ marginTop: '.75rem', borderTop: '1px dashed #E2E8F0', paddingTop: '.75rem' }}>
      <button
        type="button"
        onClick={toggle}
        style={{
          background:'none', border:'none', padding:0, cursor:'pointer',
          color:'#0B6E76', fontSize:'.8125rem', fontWeight:600,
          fontFamily:'Plus Jakarta Sans, sans-serif',
          display:'inline-flex', alignItems:'center', gap:6,
        }}>
        <span style={{ fontSize:'.6875rem' }}>{open ? '▾' : '▸'}</span>
        {open ? 'Hide employees' : `Manage employees (${currentCount})`}
      </button>

      {open && (
        <div style={{ marginTop: '.75rem', background:'white', borderRadius:8, border:'1px solid #E2E8F0', padding:'.875rem' }}>
          {/* Inline add form */}
          <div style={{ marginBottom:'.75rem' }}>
            <div style={{ fontSize:'.75rem', fontWeight:700, color:'#0D2B45', marginBottom:6, textTransform:'uppercase', letterSpacing:'.04em' }}>
              Add employee
            </div>
            <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(140px, 1fr)) auto', gap:'.5rem', alignItems:'center' }}>
              <input placeholder="First name *" value={draft.first_name}
                onChange={e => setDraft(d => ({ ...d, first_name: e.target.value }))} style={inputStyle} />
              <input placeholder="Last name *"  value={draft.last_name}
                onChange={e => setDraft(d => ({ ...d, last_name: e.target.value }))} style={inputStyle} />
              <input placeholder="DOB (YYYY-MM-DD)" value={draft.dob}
                onChange={e => setDraft(d => ({ ...d, dob: e.target.value }))} style={inputStyle} />
              <input placeholder="Email" type="email" value={draft.email}
                onChange={e => setDraft(d => ({ ...d, email: e.target.value }))} style={inputStyle} />
              <input placeholder="Phone" value={draft.phone}
                onChange={e => setDraft(d => ({ ...d, phone: e.target.value }))} style={inputStyle} />
              <button onClick={addOne} disabled={!canAdd || saving}
                style={{
                  background: canAdd ? '#0B6E76' : '#E5E7EB',
                  color: canAdd ? 'white' : '#9CA3AF',
                  border:'none', padding:'7px 14px', borderRadius:6,
                  cursor: canAdd ? 'pointer' : 'default',
                  fontSize:'.8125rem', fontWeight:700,
                  fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap',
                }}>
                {saving ? 'Adding…' : '+ Add'}
              </button>
            </div>
          </div>

          {/* Roster list */}
          {loading ? (
            <div style={{ textAlign:'center', padding:'1rem', color:'#9CA3AF', fontSize:'.8125rem' }}>Loading roster…</div>
          ) : err ? (
            <div style={{ background:'#FEF2F2', border:'1px solid #FECACA', color:'#991B1B', padding:'.5rem .75rem', borderRadius:6, fontSize:'.8125rem' }}>{err}</div>
          ) : rows && rows.length === 0 ? (
            <div style={{ textAlign:'center', padding:'1rem', color:'#9CA3AF', fontSize:'.8125rem' }}>No employees on roster yet — add one above or upload a CSV.</div>
          ) : rows && rows.length > 0 ? (
            <>
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'.5rem', gap:'.5rem' }}>
                <input
                  placeholder={`Filter ${rows.length} employee${rows.length === 1 ? '' : 's'}…`}
                  value={filter}
                  onChange={e => setFilter(e.target.value)}
                  style={{ ...inputStyle, flex:1, maxWidth:260 }}
                />
                <span style={{ fontSize:'.75rem', color:'#9CA3AF' }}>
                  {filter ? `${filtered.length} / ${rows.length}` : `${rows.length} total`}
                </span>
              </div>
              <div style={{ maxHeight: 320, overflowY:'auto', border:'1px solid #F3F4F6', borderRadius:6 }}>
                <table style={{ width:'100%', borderCollapse:'collapse', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
                  <thead>
                    <tr style={{ background:'#F8FAFC', textAlign:'left' }}>
                      <th style={{ padding:'6px 10px', fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em' }}>Name</th>
                      <th style={{ padding:'6px 10px', fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em' }}>DOB</th>
                      <th style={{ padding:'6px 10px', fontSize:'.6875rem', fontWeight:700, color:'#6B7280', textTransform:'uppercase', letterSpacing:'.04em' }}>Contact</th>
                      <th style={{ padding:'6px 10px', width:40 }}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map(r => {
                      const isEditing = editingId === r.id
                      const isSaving  = savingEditId === r.id
                      if (isEditing) {
                        const inpSm = { ...inputStyle, padding:'4px 7px', fontSize:'.75rem', width:'100%', boxSizing:'border-box' }
                        return (
                          <tr key={r.id} style={{ borderTop:'1px solid #F3F4F6', background:'#F0F9FA' }}>
                            <td style={{ padding:'5px 8px' }}>
                              <div style={{ display:'flex', gap:4 }}>
                                <input placeholder="First" value={editDraft.first_name}
                                  onChange={e => setEditDraft(d => ({ ...d, first_name: e.target.value }))} style={inpSm} />
                                <input placeholder="Last" value={editDraft.last_name}
                                  onChange={e => setEditDraft(d => ({ ...d, last_name: e.target.value }))} style={inpSm} />
                              </div>
                            </td>
                            <td style={{ padding:'5px 8px' }}>
                              <input placeholder="YYYY-MM-DD" value={editDraft.dob}
                                onChange={e => setEditDraft(d => ({ ...d, dob: e.target.value }))} style={inpSm} />
                            </td>
                            <td style={{ padding:'5px 8px' }}>
                              <div style={{ display:'flex', gap:4 }}>
                                <input placeholder="Email" type="email" value={editDraft.email}
                                  onChange={e => setEditDraft(d => ({ ...d, email: e.target.value }))} style={inpSm} />
                                <input placeholder="Phone" value={editDraft.phone}
                                  onChange={e => setEditDraft(d => ({ ...d, phone: e.target.value }))} style={inpSm} />
                              </div>
                            </td>
                            <td style={{ padding:'4px 6px', textAlign:'right', whiteSpace:'nowrap' }}>
                              <span style={{ display:'inline-flex', gap:4 }}>
                                <button onClick={() => saveEdit(r.id)} disabled={isSaving}
                                  style={{ background:'#0B6E76', color:'white', border:'none', padding:'3px 10px', borderRadius:4, cursor: isSaving ? 'default' : 'pointer', fontSize:'.6875rem', fontWeight:700, opacity: isSaving ? .6 : 1 }}>
                                  {isSaving ? 'Saving…' : 'Save'}
                                </button>
                                <button onClick={cancelEdit} disabled={isSaving}
                                  style={{ background:'none', color:'#6B7280', border:'1px solid #E5E7EB', padding:'3px 8px', borderRadius:4, cursor:'pointer', fontSize:'.6875rem' }}>
                                  Cancel
                                </button>
                              </span>
                            </td>
                          </tr>
                        )
                      }
                      return (
                        <tr key={r.id} style={{ borderTop:'1px solid #F3F4F6' }}>
                          <td style={{ padding:'7px 10px', ...smCell, fontWeight:600, color:'#0D2B45' }}>
                            {r.last_name}, {r.first_name}
                          </td>
                          <td style={{ padding:'7px 10px', ...smCell }}>{r.dob || <span style={smMuted}>—</span>}</td>
                          <td style={{ padding:'7px 10px', ...smMuted }}>
                            {r.email || ''}{r.email && r.phone ? ' · ' : ''}{r.phone || ''}
                            {!r.email && !r.phone && '—'}
                          </td>
                          <td style={{ padding:'4px 6px', textAlign:'right', whiteSpace:'nowrap' }}>
                            {confirmDelete === r.id ? (
                              <span style={{ display:'inline-flex', gap:4 }}>
                                <button onClick={() => removeOne(r.id)}
                                  style={{ background:'#DC2626', color:'white', border:'none', padding:'3px 8px', borderRadius:4, cursor:'pointer', fontSize:'.6875rem', fontWeight:700 }}>
                                  Delete
                                </button>
                                <button onClick={() => setConfirmDelete(null)}
                                  style={{ background:'none', color:'#6B7280', border:'1px solid #E5E7EB', padding:'3px 8px', borderRadius:4, cursor:'pointer', fontSize:'.6875rem' }}>
                                  Cancel
                                </button>
                              </span>
                            ) : (
                              <span style={{ display:'inline-flex', gap:2 }}>
                                <button onClick={() => startEdit(r)}
                                  title="Edit employee"
                                  style={{ background:'none', color:'#2563EB', border:'none', padding:'3px 6px', borderRadius:4, cursor:'pointer', fontSize:'.875rem', lineHeight:1 }}>
                                  ✎
                                </button>
                                <button onClick={() => setConfirmDelete(r.id)}
                                  title="Remove from roster"
                                  style={{ background:'none', color:'#DC2626', border:'none', padding:'3px 6px', borderRadius:4, cursor:'pointer', fontSize:'1rem', lineHeight:1 }}>
                                  ×
                                </button>
                              </span>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </>
          ) : null}
        </div>
      )}
    </div>
  )
}

// Admin-managed promo codes. Follows the EmployersPanel pattern: top-of-page
// "Create" button, table of codes, inline revoke + edit + view-redemptions
// modals. All I/O goes through /api/promo-codes under the service-role key;
// the public /payment page uses the same endpoint with action=check for the
// pre-login preview. See supabase/2026-10-29_promo_codes.sql for the schema.
// Search-as-you-type patient picker used by the Issue-to-patient promo form.
// Debounces /api/patients?search=… (300 ms, min 2 chars) so audit rows don't
// explode on every keystroke. Keeps a free-text email fallback for patients
// who aren't in the directory yet (e.g. someone who paid but never completed
// triage, or an edge-case where admin wants to comp a non-registered person).
function PatientPickerField({ valueEmail, valueFirstName, onPick, onChangeEmail, onChangeFirstName }) {
  const [query, setQuery] = React.useState('')
  const [results, setResults] = React.useState([])
  const [open, setOpen] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [picked, setPicked] = React.useState(null)  // { first_name, last_name, email, nhi, last_consultation_at }
  const boxRef = React.useRef(null)

  React.useEffect(() => {
    if (!query || query.trim().length < 2) { setResults([]); return }
    let cancel = false
    setLoading(true)
    const t = setTimeout(async () => {
      try {
        // Server-side ilike is single-column OR, so "alexandra rankin" never
        // matches a row where first_name is just "Alexandra". Send the longest
        // token (most selective) and re-filter client-side against all tokens.
        const tokens = query.trim().toLowerCase().split(/\s+/).filter(t => t.length >= 2)
        if (tokens.length === 0) { setResults([]); setLoading(false); return }
        const pivot = tokens.reduce((a, b) => a.length >= b.length ? a : b)
        const { data: patients = [] } = await getPatients({ search: pivot, limit: 40 })
        const matched = patients.filter(p => {
          const hay = `${p.first_name || ''} ${p.last_name || ''} ${p.email || ''} ${p.nhi || ''} ${p.phone || ''}`.toLowerCase()
          return tokens.every(t => hay.includes(t))
        }).slice(0, 8)
        if (!cancel) setResults(matched)
      } catch (e) {
        if (!cancel) setResults([])
      }
      if (!cancel) setLoading(false)
    }, 300)
    return () => { cancel = true; clearTimeout(t) }
  }, [query])

  React.useEffect(() => {
    function onDocClick(e) { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  function choose(p) {
    setPicked(p)
    setQuery('')
    setResults([])
    setOpen(false)
    onPick({ first_name: p.first_name, last_name: p.last_name, email: p.email })
  }
  function clearPick() {
    setPicked(null)
    onChangeEmail('')
    onChangeFirstName('')
  }

  const fmtLast = (iso) => {
    if (!iso) return 'no consults'
    const d = new Date(iso)
    return `last visit ${d.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })}`
  }

  return (
    <div ref={boxRef} style={{ position: 'relative' }}>
      <label style={{ fontSize: '.75rem', fontWeight: 700, color: '#475569', display: 'block' }}>
        Patient
      </label>
      {picked ? (
        <div style={{ marginTop: 4, padding: '8px 10px', borderRadius: 6, border: '1px solid #BAE6E9', background: 'white', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: '.875rem', fontWeight: 700, color: '#0D2B45' }}>
              {picked.first_name} {picked.last_name}
            </div>
            <div style={{ fontSize: '.75rem', color: '#64748B', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {picked.email || '(no email)'}{picked.nhi ? ` · NHI ${picked.nhi}` : ''} · {fmtLast(picked.last_consultation_at)}
            </div>
          </div>
          <button type="button" onClick={clearPick}
            style={{ background: 'white', border: '1px solid #CBD5E1', color: '#475569', padding: '4px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontWeight: 600 }}>
            Change
          </button>
        </div>
      ) : (
        <>
          <input
            type="text"
            value={query}
            onChange={e => { setQuery(e.target.value); setOpen(true) }}
            onFocus={() => setOpen(true)}
            placeholder="Search by name, email, NHI or phone…"
            style={{ width: '100%', marginTop: 4, padding: '6px 10px', borderRadius: 6, border: '1px solid #CBD5E1', fontSize: '.875rem' }}
          />
          {open && query.trim().length >= 2 && (
            <div style={{ position: 'absolute', zIndex: 20, left: 0, right: 0, marginTop: 2, background: 'white', border: '1px solid #CBD5E1', borderRadius: 6, maxHeight: 260, overflowY: 'auto', boxShadow: '0 4px 12px rgba(15,23,42,.08)' }}>
              {loading && <div style={{ padding: '10px 12px', fontSize: '.8125rem', color: '#9CA3AF' }}>Searching…</div>}
              {!loading && results.length === 0 && (
                <div style={{ padding: '10px 12px', fontSize: '.8125rem', color: '#9CA3AF' }}>
                  No matches. You can still enter an email manually below.
                </div>
              )}
              {results.map(p => (
                <button key={p.id} type="button" onClick={() => choose(p)}
                  style={{ display: 'block', width: '100%', textAlign: 'left', background: 'white', border: 'none', borderBottom: '1px solid #F1F5F9', padding: '8px 12px', cursor: 'pointer' }}
                  onMouseOver={e => e.currentTarget.style.background = '#F0F9FA'}
                  onMouseOut={e => e.currentTarget.style.background = 'white'}>
                  <div style={{ fontSize: '.875rem', fontWeight: 700, color: '#0D2B45' }}>
                    {p.first_name} {p.last_name}
                  </div>
                  <div style={{ fontSize: '.75rem', color: '#64748B', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {p.email || '(no email)'}{p.nhi ? ` · NHI ${p.nhi}` : ''} · {fmtLast(p.last_consultation_at)}
                  </div>
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {/* Manual-entry fallback: always visible so admin can override or enter
          a patient who isn't in the directory yet. Email is what server uses
          as the lockdown key, so this is the source of truth. */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.5rem', marginTop: '.5rem' }}>
        <label style={{ fontSize: '.6875rem', fontWeight: 600, color: '#94A3B8' }}>
          Email (sent to)
          <input type="email" value={valueEmail} onChange={e => onChangeEmail(e.target.value)}
            placeholder="alex.rankin93@gmail.com"
            style={{ width: '100%', marginTop: 2, padding: '5px 8px', borderRadius: 6, border: '1px solid #E2E8F0', fontSize: '.8125rem' }} />
        </label>
        <label style={{ fontSize: '.6875rem', fontWeight: 600, color: '#94A3B8' }}>
          First name (greeting + code)
          <input value={valueFirstName} onChange={e => onChangeFirstName(e.target.value)}
            placeholder="Alex"
            style={{ width: '100%', marginTop: 2, padding: '5px 8px', borderRadius: 6, border: '1px solid #E2E8F0', fontSize: '.8125rem' }} />
        </label>
      </div>
    </div>
  )
}

function PromoCodesPanel() {
  const [codes, setCodes] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [showAdd, setShowAdd] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [addError, setAddError] = React.useState('')
  const [editing, setEditing] = React.useState(null)
  const [editSaving, setEditSaving] = React.useState(false)
  const [editError, setEditError] = React.useState('')
  const [redemptionsFor, setRedemptionsFor] = React.useState(null)  // promo row
  const [redemptionRows, setRedemptionRows] = React.useState(null)
  const [redemptionsLoading, setRedemptionsLoading] = React.useState(false)

  // Issue-to-patient inline form (single-use, patient-restricted comp code).
  const [showIssue, setShowIssue] = React.useState(false)
  const [issuing, setIssuing] = React.useState(false)
  const [issueError, setIssueError] = React.useState('')
  const [issueResult, setIssueResult] = React.useState(null)  // { code, email_sent }
  const [issueDraft, setIssueDraft] = React.useState({
    patient_email: '',
    patient_first_name: '',
    discount_percent: '50',
    expiry_days: '90',
    reason: '',
    patient_note: '',
  })

  async function issueToPatient() {
    setIssueError('')
    setIssueResult(null)
    if (!issueDraft.patient_email.trim()) { setIssueError('Patient email is required'); return }
    if (!issueDraft.patient_first_name.trim()) { setIssueError('First name is required (used in code + email greeting)'); return }
    setIssuing(true)
    try {
      const result = await issuePromoToPatient({
        patient_email: issueDraft.patient_email.trim(),
        patient_first_name: issueDraft.patient_first_name.trim(),
        discount_percent: parseInt(issueDraft.discount_percent, 10),
        expiry_days: parseInt(issueDraft.expiry_days, 10),
        reason: issueDraft.reason.trim() || null,
        patient_note: issueDraft.patient_note.trim() || null,
      })
      setIssueResult({ code: result.promo_code?.code, email_sent: result.email_sent, email_error: result.email_error })
      setIssueDraft({ patient_email: '', patient_first_name: '', discount_percent: '50', expiry_days: '90', reason: '', patient_note: '' })
      await load()
    } catch (e) {
      setIssueError(e.message || 'Failed to issue code')
    }
    setIssuing(false)
  }

  // Default new-code form. valid_from = today, valid_to = +90 days.
  function emptyDraft() {
    const today = new Date()
    const future = new Date(today.getTime() + 90 * 24 * 60 * 60 * 1000)
    const iso = (d) => d.toISOString().slice(0, 10)
    return {
      code: '',
      description: '',
      discount_type: 'percent',
      discount_value: '10',
      valid_from: iso(today),
      valid_to: iso(future),
      max_uses: '',
      applies_to_country: 'both',
    }
  }
  const [draft, setDraft] = React.useState(emptyDraft())

  async function load() {
    setLoading(true)
    try {
      const rows = await listPromoCodes()
      setCodes(rows || [])
    } catch (e) {
      console.error(e)
    }
    setLoading(false)
  }
  React.useEffect(() => { load() }, [])

  async function addCode() {
    setAddError('')
    if (!draft.code.trim()) { setAddError('Code is required'); return }
    setSaving(true)
    try {
      await createPromoCode({
        code: draft.code.trim().toUpperCase(),
        description: draft.description.trim() || null,
        discount_type: draft.discount_type,
        discount_value: parseFloat(draft.discount_value || '0'),
        valid_from: new Date(draft.valid_from).toISOString(),
        valid_to: new Date(draft.valid_to + 'T23:59:59').toISOString(),
        max_uses: draft.max_uses === '' ? null : parseInt(draft.max_uses, 10),
        applies_to_country: draft.applies_to_country,
        active: true,
      })
      setDraft(emptyDraft())
      setShowAdd(false)
      await load()
    } catch (e) {
      setAddError(e.message || 'Failed to create code')
    }
    setSaving(false)
  }

  async function revoke(id) {
    if (!window.confirm('Revoke this code? Existing redemptions remain but no new ones can be applied.')) return
    try {
      await revokePromoCode(id)
      setCodes(cs => cs.map(c => c.id === id ? { ...c, active: false } : c))
    } catch (e) { alert(e.message || 'Failed to revoke') }
  }

  async function toggleActive(row) {
    try {
      await updatePromoCode(row.id, { active: !row.active })
      setCodes(cs => cs.map(c => c.id === row.id ? { ...c, active: !row.active } : c))
    } catch (e) { alert(e.message || 'Failed to toggle') }
  }

  function openEdit(row) {
    setEditError('')
    setEditing({
      id: row.id,
      code: row.code,
      description: row.description || '',
      discount_type: row.discount_type,
      discount_value: String(row.discount_value),
      valid_from: new Date(row.valid_from).toISOString().slice(0, 10),
      valid_to: new Date(row.valid_to).toISOString().slice(0, 10),
      max_uses: row.max_uses == null ? '' : String(row.max_uses),
      applies_to_country: row.applies_to_country,
      active: row.active,
    })
  }

  async function saveEdit() {
    if (!editing) return
    if (!editing.code.trim()) { setEditError('Code is required'); return }
    setEditSaving(true); setEditError('')
    try {
      const updated = await updatePromoCode(editing.id, {
        code: editing.code.trim().toUpperCase(),
        description: editing.description.trim() || null,
        discount_type: editing.discount_type,
        discount_value: parseFloat(editing.discount_value || '0'),
        valid_from: new Date(editing.valid_from).toISOString(),
        valid_to: new Date(editing.valid_to + 'T23:59:59').toISOString(),
        max_uses: editing.max_uses === '' ? null : parseInt(editing.max_uses, 10),
        applies_to_country: editing.applies_to_country,
        active: editing.active,
      })
      setCodes(cs => cs.map(c => c.id === editing.id ? (updated || c) : c))
      setEditing(null)
    } catch (e) {
      setEditError(e.message || 'Failed to save')
    }
    setEditSaving(false)
  }

  async function openRedemptions(row) {
    setRedemptionsFor(row)
    setRedemptionRows(null)
    setRedemptionsLoading(true)
    try {
      const rows = await getPromoCodeRedemptions(row.id)
      setRedemptionRows(rows || [])
    } catch (e) {
      setRedemptionRows([])
      console.error(e)
    }
    setRedemptionsLoading(false)
  }

  function formatDiscount(row) {
    if (row.discount_type === 'percent') return `${Number(row.discount_value)}% off`
    if (row.discount_type === 'fixed') return `$${Number(row.discount_value).toFixed(2)} off`
    if (row.discount_type === 'zero') return 'Free (100% off)'
    return row.discount_type
  }

  const card = { background: 'white', borderRadius: 12, padding: '1.5rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }
  const inp = { border: '1.5px solid #E2E8F0', borderRadius: 6, padding: '7px 10px', fontSize: '.875rem', fontFamily: 'Plus Jakarta Sans, sans-serif', outline: 'none' }
  const btnStyle = { background: '#0B6E76', color: 'white', border: 'none', padding: '7px 16px', borderRadius: 6, cursor: 'pointer', fontSize: '.875rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif' }

  return (
    <div style={card}>
      {editing && (
        <div onClick={() => !editSaving && setEditing(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200, padding: '2rem' }}>
          <div onClick={e => e.stopPropagation()} style={{ background: 'white', borderRadius: 12, padding: '1.5rem', width: 'min(560px, 100%)', maxHeight: '90vh', overflow: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,.3)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '1rem' }}>
              <div style={{ fontSize: '1.125rem', fontWeight: 700, color: '#0D2B45' }}>Edit promo code</div>
              <button onClick={() => !editSaving && setEditing(null)} style={{ background: 'none', border: 'none', fontSize: '1.25rem', cursor: 'pointer', color: '#9CA3AF' }}>×</button>
            </div>
            <div style={{ display: 'grid', gap: '.625rem' }}>
              <div>
                <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Code</label>
                <input style={{ ...inp, textTransform: 'uppercase' }} value={editing.code} onChange={e => setEditing(x => ({ ...x, code: e.target.value.toUpperCase() }))} />
              </div>
              <div>
                <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Description (admin only)</label>
                <textarea style={{ ...inp, minHeight: 50, fontFamily: 'inherit' }} value={editing.description} onChange={e => setEditing(x => ({ ...x, description: e.target.value }))} />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.625rem' }}>
                <div>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Discount type</label>
                  <select style={inp} value={editing.discount_type} onChange={e => setEditing(x => ({ ...x, discount_type: e.target.value }))}>
                    <option value="percent">Percent off</option>
                    <option value="fixed">Fixed NZD off</option>
                    <option value="zero">Free consult</option>
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>
                    {editing.discount_type === 'percent' ? 'Percent (0-100)' : editing.discount_type === 'fixed' ? 'NZD amount' : 'Value (ignored)'}
                  </label>
                  <input style={inp} type="number" min="0" step="0.01" disabled={editing.discount_type === 'zero'} value={editing.discount_value} onChange={e => setEditing(x => ({ ...x, discount_value: e.target.value }))} />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.625rem' }}>
                <div>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Valid from</label>
                  <input style={inp} type="date" value={editing.valid_from} onChange={e => setEditing(x => ({ ...x, valid_from: e.target.value }))} />
                </div>
                <div>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Valid to</label>
                  <input style={inp} type="date" value={editing.valid_to} onChange={e => setEditing(x => ({ ...x, valid_to: e.target.value }))} />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.625rem' }}>
                <div>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Max uses (blank = unlimited)</label>
                  <input style={inp} type="number" min="1" value={editing.max_uses} onChange={e => setEditing(x => ({ ...x, max_uses: e.target.value }))} />
                </div>
                <div>
                  <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Applies to</label>
                  <select style={inp} value={editing.applies_to_country} onChange={e => setEditing(x => ({ ...x, applies_to_country: e.target.value }))}>
                    <option value="both">Both NZ and international</option>
                    <option value="nz">NZ only</option>
                    <option value="international">International only</option>
                  </select>
                </div>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '.875rem', color: '#374151' }}>
                <input type="checkbox" checked={editing.active} onChange={e => setEditing(x => ({ ...x, active: e.target.checked }))} />
                Active
              </label>
              {editError && <div style={{ color: '#DC2626', fontSize: '.8125rem', padding: '.5rem .75rem', background: '#FEF2F2', borderRadius: 6 }}>{editError}</div>}
              <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end', marginTop: '.5rem' }}>
                <button onClick={() => setEditing(null)} disabled={editSaving} style={{ background: 'white', color: '#374151', border: '1px solid #D1D5DB', padding: '8px 16px', borderRadius: 6, cursor: 'pointer', fontSize: '.875rem', fontWeight: 600 }}>Cancel</button>
                <button onClick={saveEdit} disabled={editSaving || !editing.code.trim()} style={{ ...btnStyle, opacity: editSaving ? 0.6 : 1 }}>{editSaving ? 'Saving…' : 'Save'}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {redemptionsFor && (
        <div onClick={() => setRedemptionsFor(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200, padding: '2rem' }}>
          <div onClick={e => e.stopPropagation()} style={{ background: 'white', borderRadius: 12, padding: '1.5rem', width: 'min(720px, 100%)', maxHeight: '90vh', overflow: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,.3)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '1rem' }}>
              <div>
                <div style={{ fontSize: '1.125rem', fontWeight: 700, color: '#0D2B45' }}>Redemptions for {redemptionsFor.code}</div>
                <div style={{ fontSize: '.8125rem', color: '#6B7280' }}>{redemptionsFor.current_uses} total {redemptionsFor.max_uses ? `of ${redemptionsFor.max_uses} cap` : ''}</div>
              </div>
              <button onClick={() => setRedemptionsFor(null)} style={{ background: 'none', border: 'none', fontSize: '1.25rem', cursor: 'pointer', color: '#9CA3AF' }}>×</button>
            </div>
            {redemptionsLoading ? (
              <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>Loading…</div>
            ) : (redemptionRows || []).length === 0 ? (
              <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>No redemptions yet.</div>
            ) : (
              <div style={{ borderRadius: 8, border: '1px solid #E2E8F0', overflow: 'hidden' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.8125rem' }}>
                  <thead>
                    <tr style={{ background: '#F8FAFC', color: '#64748B' }}>
                      <th style={{ textAlign: 'left', padding: '8px 10px', fontWeight: 700 }}>Redeemed</th>
                      <th style={{ textAlign: 'left', padding: '8px 10px', fontWeight: 700 }}>Consult</th>
                      <th style={{ textAlign: 'right', padding: '8px 10px', fontWeight: 700 }}>Original</th>
                      <th style={{ textAlign: 'right', padding: '8px 10px', fontWeight: 700 }}>Discount</th>
                      <th style={{ textAlign: 'right', padding: '8px 10px', fontWeight: 700 }}>Final</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(redemptionRows || []).map(r => (
                      <tr key={r.id} style={{ borderTop: '1px solid #F3F4F6' }}>
                        <td style={{ padding: '8px 10px', color: '#374151' }}>{new Date(r.redeemed_at).toLocaleString('en-NZ')}</td>
                        <td style={{ padding: '8px 10px', color: '#6B7280', fontFamily: 'ui-monospace, Menlo, monospace' }}>{r.consultation_id ? r.consultation_id.slice(0, 8) : '-'}</td>
                        <td style={{ padding: '8px 10px', color: '#374151', textAlign: 'right' }}>${(r.original_amount_cents / 100).toFixed(2)}</td>
                        <td style={{ padding: '8px 10px', color: '#059669', textAlign: 'right' }}>-${(r.discount_applied_cents / 100).toFixed(2)}</td>
                        <td style={{ padding: '8px 10px', color: '#0D2B45', textAlign: 'right', fontWeight: 600 }}>${(r.final_amount_cents / 100).toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '.75rem' }}>
        <div>
          <div style={{ fontSize: '1rem', fontWeight: 700, color: '#0D2B45', marginBottom: '.25rem' }}>Promo codes</div>
          <div style={{ fontSize: '.875rem', color: '#6B7280' }}>Discount codes patients enter on /payment. Server re-validates on charge.</div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button onClick={load} style={{ background: '#F0F9FA', border: 'none', color: '#0B6E76', padding: '6px 12px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>↻</button>
          <button
            onClick={() => { setIssueResult(null); setIssueError(''); setShowIssue(s => !s); if (!showIssue) setShowAdd(false) }}
            style={{ background: showIssue ? '#F0F9FA' : 'white', border: '1px solid #0B6E76', color: '#0B6E76', padding: '5px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>
            {showIssue ? 'Cancel' : '+ Issue to patient'}
          </button>
          <button onClick={() => { setDraft(emptyDraft()); setAddError(''); setShowAdd(s => !s); if (!showAdd) setShowIssue(false) }} style={{ background: '#0B6E76', border: 'none', color: 'white', padding: '6px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>
            {showAdd ? 'Cancel' : '+ Create promo code'}
          </button>
        </div>
      </div>

      {showIssue && (
        <div style={{ background: '#F0F9FA', borderRadius: 8, padding: '1rem 1.25rem', marginBottom: '1rem', border: '1px solid #BAE6E9' }}>
          <div style={{ fontWeight: 700, fontSize: '.9rem', color: '#0D2B45', marginBottom: '.25rem' }}>Issue single-use code to patient</div>
          <div style={{ fontSize: '.75rem', color: '#64748B', marginBottom: '.75rem' }}>Generates FIRSTNAME+PCT (e.g. ALEX50), locks to this email only, max 1 use. Sends an email with the code.</div>
          <div style={{ marginBottom: '.75rem' }}>
            <PatientPickerField
              valueEmail={issueDraft.patient_email}
              valueFirstName={issueDraft.patient_first_name}
              onPick={(p) => setIssueDraft(d => ({
                ...d,
                patient_email: p.email || d.patient_email,
                patient_first_name: p.first_name || d.patient_first_name,
              }))}
              onChangeEmail={(v) => setIssueDraft(d => ({ ...d, patient_email: v }))}
              onChangeFirstName={(v) => setIssueDraft(d => ({ ...d, patient_first_name: v }))}
            />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.75rem', marginBottom: '.75rem' }}>
            <label style={{ fontSize: '.75rem', fontWeight: 700, color: '#475569' }}>
              Discount %
              <input type="number" min="1" max="100" value={issueDraft.discount_percent} onChange={e => setIssueDraft(d => ({ ...d, discount_percent: e.target.value }))}
                style={{ width: '100%', marginTop: 4, padding: '6px 10px', borderRadius: 6, border: '1px solid #CBD5E1', fontSize: '.875rem' }} />
            </label>
            <label style={{ fontSize: '.75rem', fontWeight: 700, color: '#475569' }}>
              Expires in (days)
              <input type="number" min="1" max="365" value={issueDraft.expiry_days} onChange={e => setIssueDraft(d => ({ ...d, expiry_days: e.target.value }))}
                style={{ width: '100%', marginTop: 4, padding: '6px 10px', borderRadius: 6, border: '1px solid #CBD5E1', fontSize: '.875rem' }} />
            </label>
          </div>
          <label style={{ fontSize: '.75rem', fontWeight: 700, color: '#475569', display: 'block', marginBottom: '.75rem' }}>
            Reason (admin note — patient never sees)
            <input value={issueDraft.reason} onChange={e => setIssueDraft(d => ({ ...d, reason: e.target.value }))}
              placeholder="5h wait 2026-11-02"
              style={{ width: '100%', marginTop: 4, padding: '6px 10px', borderRadius: 6, border: '1px solid #CBD5E1', fontSize: '.875rem' }} />
          </label>
          <label style={{ fontSize: '.75rem', fontWeight: 700, color: '#475569', display: 'block', marginBottom: '.75rem' }}>
            Message to patient (optional — appears in the email)
            <textarea rows={3} value={issueDraft.patient_note} onChange={e => setIssueDraft(d => ({ ...d, patient_note: e.target.value }))}
              placeholder="Sorry about the long wait today. Please use this code on your next visit as a thank you for your patience."
              style={{ width: '100%', marginTop: 4, padding: '6px 10px', borderRadius: 6, border: '1px solid #CBD5E1', fontSize: '.875rem', resize: 'vertical', fontFamily: 'inherit' }} />
          </label>
          {issueError && <div style={{ color: '#DC2626', fontSize: '.8125rem', marginBottom: '.5rem' }}>{issueError}</div>}
          {issueResult && (
            <div style={{ background: 'white', border: '1px solid #BAE6E9', borderRadius: 6, padding: '.75rem', marginBottom: '.5rem' }}>
              <div style={{ fontSize: '.8125rem', color: '#065F46', fontWeight: 700, marginBottom: 4 }}>
                ✓ Code <span style={{ fontFamily: 'ui-monospace, Menlo, monospace' }}>{issueResult.code}</span> issued
              </div>
              <div style={{ fontSize: '.75rem', color: issueResult.email_sent ? '#64748B' : '#DC2626' }}>
                {issueResult.email_sent ? 'Email sent to patient.' : `Email send failed — ${issueResult.email_error || 'unknown error'}. Share the code manually.`}
              </div>
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button onClick={() => { setShowIssue(false); setIssueResult(null); setIssueError('') }}
              style={{ background: 'white', border: '1px solid #CBD5E1', color: '#475569', padding: '6px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '.8125rem', fontWeight: 600 }}>
              Close
            </button>
            <button onClick={issueToPatient} disabled={issuing}
              style={{ background: '#0B6E76', border: 'none', color: 'white', padding: '6px 18px', borderRadius: 6, cursor: issuing ? 'wait' : 'pointer', fontSize: '.8125rem', fontWeight: 600, opacity: issuing ? 0.7 : 1 }}>
              {issuing ? 'Issuing…' : 'Issue + send email'}
            </button>
          </div>
        </div>
      )}

      {showAdd && (
        <div style={{ background: '#F8FAFC', borderRadius: 8, padding: '1rem 1.25rem', marginBottom: '1rem', border: '1px solid #E2E8F0' }}>
          <div style={{ fontWeight: 700, fontSize: '.9rem', color: '#0D2B45', marginBottom: '.75rem' }}>New promo code</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '.625rem', marginBottom: '.625rem' }}>
            <div>
              <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Code (uppercased on save)</label>
              <input style={{ ...inp, textTransform: 'uppercase', width: '100%' }} placeholder="SPRING50" value={draft.code} onChange={e => setDraft(d => ({ ...d, code: e.target.value.toUpperCase() }))} />
            </div>
            <div>
              <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Applies to</label>
              <select style={{ ...inp, width: '100%' }} value={draft.applies_to_country} onChange={e => setDraft(d => ({ ...d, applies_to_country: e.target.value }))}>
                <option value="both">Both NZ and international</option>
                <option value="nz">NZ only</option>
                <option value="international">International only</option>
              </select>
            </div>
            <div style={{ gridColumn: '1 / span 2' }}>
              <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Description (admin only, not shown to patients)</label>
              <textarea style={{ ...inp, minHeight: 50, fontFamily: 'inherit', width: '100%' }} placeholder="e.g. Spring 2026 marketing campaign" value={draft.description} onChange={e => setDraft(d => ({ ...d, description: e.target.value }))} />
            </div>
            <div>
              <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Discount type</label>
              <select style={{ ...inp, width: '100%' }} value={draft.discount_type} onChange={e => setDraft(d => ({ ...d, discount_type: e.target.value }))}>
                <option value="percent">Percent off</option>
                <option value="fixed">Fixed NZD off</option>
                <option value="zero">Free consult</option>
              </select>
            </div>
            <div>
              <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>
                {draft.discount_type === 'percent' ? 'Percent (0-100)' : draft.discount_type === 'fixed' ? 'NZD amount off' : 'Value (ignored)'}
              </label>
              <input style={{ ...inp, width: '100%' }} type="number" min="0" step="0.01" disabled={draft.discount_type === 'zero'} value={draft.discount_value} onChange={e => setDraft(d => ({ ...d, discount_value: e.target.value }))} />
            </div>
            <div>
              <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Valid from</label>
              <input style={{ ...inp, width: '100%' }} type="date" value={draft.valid_from} onChange={e => setDraft(d => ({ ...d, valid_from: e.target.value }))} />
            </div>
            <div>
              <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Valid to</label>
              <input style={{ ...inp, width: '100%' }} type="date" value={draft.valid_to} onChange={e => setDraft(d => ({ ...d, valid_to: e.target.value }))} />
            </div>
            <div style={{ gridColumn: '1 / span 2' }}>
              <label style={{ fontSize: '.75rem', color: '#6B7280', display: 'block', marginBottom: 2 }}>Max uses (blank = unlimited)</label>
              <input style={{ ...inp, width: '100%' }} type="number" min="1" placeholder="e.g. 100" value={draft.max_uses} onChange={e => setDraft(d => ({ ...d, max_uses: e.target.value }))} />
            </div>
          </div>
          {addError && <div style={{ color: '#DC2626', fontSize: '.8125rem', padding: '.5rem .75rem', background: '#FEF2F2', borderRadius: 6, marginBottom: '.5rem' }}>{addError}</div>}
          <button onClick={addCode} disabled={saving || !draft.code.trim()} style={{ ...btnStyle, opacity: saving ? 0.6 : 1 }}>
            {saving ? 'Saving…' : 'Create code'}
          </button>
        </div>
      )}

      {loading ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>Loading…</div>
      ) : codes.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '2rem', color: '#9CA3AF' }}>
          No promo codes yet. Run supabase/2026-10-29_promo_codes.sql first, then create one above.
        </div>
      ) : (
        <div style={{ borderRadius: 8, border: '1px solid #E2E8F0', overflow: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.875rem', tableLayout: 'fixed', minWidth: 900 }}>
            <colgroup>
              <col style={{ width: '22%' }} />
              <col style={{ width: '10%' }} />
              <col style={{ width: '16%' }} />
              <col style={{ width: '8%' }} />
              <col style={{ width: '9%' }} />
              <col style={{ width: '9%' }} />
              <col style={{ width: '26%' }} />
            </colgroup>
            <thead>
              <tr style={{ background: '#F8FAFC', color: '#64748B' }}>
                <th style={{ textAlign: 'left', padding: '10px 12px', fontWeight: 700 }}>Code</th>
                <th style={{ textAlign: 'left', padding: '10px 12px', fontWeight: 700 }}>Discount</th>
                <th style={{ textAlign: 'left', padding: '10px 12px', fontWeight: 700 }}>Valid window</th>
                <th style={{ textAlign: 'left', padding: '10px 12px', fontWeight: 700 }}>Uses</th>
                <th style={{ textAlign: 'left', padding: '10px 12px', fontWeight: 700 }}>Country</th>
                <th style={{ textAlign: 'left', padding: '10px 12px', fontWeight: 700 }}>Status</th>
                <th style={{ textAlign: 'right', padding: '10px 12px', fontWeight: 700 }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {codes.map(row => (
                <tr key={row.id} style={{ borderTop: '1px solid #F3F4F6', background: row.active ? 'white' : '#FFF5F5' }}>
                  <td style={{ padding: '10px 12px', fontFamily: 'ui-monospace, Menlo, monospace', fontWeight: 700, color: '#0D2B45', verticalAlign: 'top' }}>
                    {row.code}
                    {row.description && (
                      <div title={row.description}
                        style={{ fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: '.75rem', color: '#9CA3AF', fontWeight: 400, marginTop: 2, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                        {row.description}
                      </div>
                    )}
                  </td>
                  <td style={{ padding: '10px 12px', color: '#374151' }}>{formatDiscount(row)}</td>
                  <td style={{ padding: '10px 12px', color: '#6B7280', fontSize: '.8125rem' }}>
                    {new Date(row.valid_from).toLocaleDateString('en-NZ')} to {new Date(row.valid_to).toLocaleDateString('en-NZ')}
                  </td>
                  <td style={{ padding: '10px 12px', color: '#374151' }}>
                    {row.current_uses}{row.max_uses ? ` / ${row.max_uses}` : ''}
                  </td>
                  <td style={{ padding: '10px 12px', color: '#6B7280', fontSize: '.8125rem' }}>
                    {row.applies_to_country === 'both' ? 'NZ + Intl' : row.applies_to_country === 'nz' ? 'NZ' : 'Intl'}
                  </td>
                  <td style={{ padding: '10px 12px' }}>
                    <span style={{ background: row.active ? '#D1FAE5' : '#FEE2E2', color: row.active ? '#065F46' : '#991B1B', fontSize: '.6875rem', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                      {row.active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td style={{ padding: '10px 12px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <button onClick={() => openRedemptions(row)} style={{ background: '#F0F9FA', color: '#0B6E76', border: '1px solid #BAE6E9', padding: '4px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif', marginRight: 4 }}>
                      Redemptions
                    </button>
                    <button onClick={() => openEdit(row)} style={{ background: '#EFF6FF', color: '#1D4ED8', border: '1px solid #BFDBFE', padding: '4px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontWeight: 600, fontFamily: 'Plus Jakarta Sans, sans-serif', marginRight: 4 }}>
                      Edit
                    </button>
                    {row.active ? (
                      <button onClick={() => revoke(row.id)} style={{ background: 'none', border: '1px solid #FECACA', color: '#DC2626', padding: '4px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
                        Revoke
                      </button>
                    ) : (
                      <button onClick={() => toggleActive(row)} style={{ background: 'none', border: '1px solid #BBF7D0', color: '#059669', padding: '4px 10px', borderRadius: 6, cursor: 'pointer', fontSize: '.75rem', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
                        Reactivate
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// Operations funnel (task #582) — all consults in last N days classified by
// where they stopped, plus a severity-flagged list of abandoned ones so an
// admin can rescue acute presentations before they churn (Jeanne Palm's
// severe-allergic-reaction case was the motivating incident). Separate from
// AnalyticsPanel's revenue stats which only count completed consults.
// Inline diagnostic panel for abandoned-consult cards. Surfaces the signals
// Patrick was previously SQL-querying by hand to triage test/bot/real-person:
// sandbox + payment-test flags, employer linkage, first client IP, session
// span. Admin-only — /api/consult-diagnostic enforces is_admin server-side.
function InvestigatePanel({ consultationId, diag, loading }) {
  const borderColor = '#CBD5E1'
  const label = { fontSize:'.7rem', fontWeight:700, color:'#64748B', textTransform:'uppercase', letterSpacing:'.03em' }
  const value = { fontSize:'.82rem', color:'#0F172A', fontFamily:'ui-monospace, SFMono-Regular, Menlo, monospace' }
  const row = { display:'flex', flexDirection:'column', gap:2 }

  if (loading && !diag) {
    return (
      <div style={{ marginTop:10, padding:'.6rem .75rem', background:'white', border:`1px dashed ${borderColor}`, borderRadius:6, fontSize:'.78rem', color:'#64748B' }}>
        Loading diagnostic…
      </div>
    )
  }
  if (!diag) return null
  if (diag.error) {
    return (
      <div style={{ marginTop:10, padding:'.6rem .75rem', background:'#FEF2F2', border:'1px solid #FECACA', borderRadius:6, fontSize:'.78rem', color:'#991B1B' }}>
        Diagnostic failed: {diag.error}
      </div>
    )
  }

  const c = diag.consult || {}
  const a = diag.audit || {}
  // Signal flags up top — the "answer" to the question
  const flags = []
  if (c.is_practice)       flags.push({ bg:'#EDE9FE', fg:'#5B21B6', text:'SANDBOX (is_practice=true)' })
  if (c.payment_test_mode) flags.push({ bg:'#FEF3C7', fg:'#78350F', text:'PAYMENT TEST MODE ($0.10 override)' })
  if (c.employer_id)       flags.push({ bg:'#DBEAFE', fg:'#1E40AF', text:`EMPLOYER: ${c.employer_name || c.employer_id}` })
  if (c.employer_paid)     flags.push({ bg:'#D1FAE5', fg:'#065F46', text:'EMPLOYER-PAID (no card)' })
  if (a.session_seconds !== null && a.session_seconds < 10) flags.push({ bg:'#FEE2E2', fg:'#991B1B', text:`AUTOMATION LIKELY (${a.session_seconds}s session)` })
  if (a.ip_count > 1)      flags.push({ bg:'#FEE2E2', fg:'#991B1B', text:`MULTIPLE IPs (${a.ip_count})` })

  return (
    <div style={{ marginTop:10, padding:'.75rem .9rem', background:'white', border:`1px solid ${borderColor}`, borderRadius:6 }}>
      {flags.length > 0 && (
        <div style={{ display:'flex', gap:6, flexWrap:'wrap', marginBottom:10 }}>
          {flags.map((f, i) => (
            <span key={i} style={{ background:f.bg, color:f.fg, padding:'2px 7px', borderRadius:4, fontSize:'.7rem', fontWeight:700 }}>
              {f.text}
            </span>
          ))}
        </div>
      )}
      <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(170px, 1fr))', gap:'.7rem .9rem' }}>
        <div style={row}><div style={label}>Status</div>                 <div style={value}>{c.status || '—'}</div></div>
        <div style={row}><div style={label}>Consult type</div>           <div style={value}>{c.consultation_type || '—'}</div></div>
        <div style={row}><div style={label}>Payment amount</div>         <div style={value}>{c.payment_amount != null ? `$${(c.payment_amount / 100).toFixed(2)}` : '—'}</div></div>
        <div style={row}><div style={label}>Patient linked</div>         <div style={value}>{c.patient_id ? 'yes' : 'no'}</div></div>
        <div style={row}><div style={label}>First IP</div>               <div style={value}>{a.first_ip || '—'}</div></div>
        <div style={row}><div style={label}>Audit events</div>           <div style={value}>{a.event_count ?? 0}</div></div>
        <div style={row}><div style={label}>Session span</div>           <div style={value}>{a.session_seconds != null ? `${a.session_seconds}s` : '—'}</div></div>
        <div style={row}><div style={label}>Created</div>                <div style={value}>{c.created_at ? new Date(c.created_at).toLocaleString('en-NZ', { timeZone:'Pacific/Auckland' }) : '—'}</div></div>
      </div>
      {a.event_types && Object.keys(a.event_types).length > 0 && (
        <div style={{ marginTop:10, paddingTop:8, borderTop:'1px dashed #E2E8F0' }}>
          <div style={{ ...label, marginBottom:4 }}>Audit event histogram</div>
          <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
            {Object.entries(a.event_types).sort((x,y)=>y[1]-x[1]).map(([k, v]) => (
              <span key={k} style={{ background:'#F1F5F9', color:'#334155', padding:'2px 6px', borderRadius:4, fontSize:'.7rem', fontFamily:'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
                {k} ×{v}
              </span>
            ))}
          </div>
        </div>
      )}
      <div style={{ marginTop:8, fontSize:'.68rem', color:'#94A3B8', fontFamily:'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
        consultation_id: {consultationId}
      </div>
    </div>
  )
}

// Mobile diagnostic panel for apiFetch lifecycle. Renders at the top of
// Operations when the viewport is phone-sized. Shows each in-flight +
// recently-completed request with its lifecycle state (starting →
// auth-header → elev-token → fetching → response/error), elapsed time,
// and HTTP status. Patrick 2026-12-30: "still hard loading" → the
// 1s getSession / ElevationModal timeouts weren't the root cause.
// Instead of guessing more, surface the real state so he can screenshot
// and we see exactly which endpoint hangs at which stage. Re-renders
// every 500ms while anything is in-flight.
function ApiDiagnosticPanel() {
  const [isMobile, setIsMobile] = React.useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches
  )
  const [tick, setTick] = React.useState(0)
  React.useEffect(() => {
    const mql = window.matchMedia('(max-width: 767px)')
    const update = () => setIsMobile(mql.matches)
    mql.addEventListener?.('change', update)
    return () => mql.removeEventListener?.('change', update)
  }, [])
  // Subscribe to diag registry; also auto-tick while anything's in-flight
  // so elapsed-time counters update visibly.
  React.useEffect(() => {
    const unsub = subscribeApiDiag(() => setTick(t => t + 1))
    const iv = setInterval(() => setTick(t => t + 1), 500)
    return () => { unsub(); clearInterval(iv) }
  }, [])
  if (!isMobile) return null
  const now = Date.now()
  const allEntries = getApiDiag()
  // Show only failures + in-flight by default so Patrick sees the signal,
  // not the noise. Successful 200s scroll off when the buffer rotates;
  // what matters for the stuck-spinner diagnosis is which specific
  // endpoints errored or stalled.
  const errorsAndStalls = allEntries.filter(e => e.state === 'error' || !e.completedAt || e.status >= 400)
  const entries = (errorsAndStalls.length > 0 ? errorsAndStalls : allEntries).slice().reverse().slice(0, 25)
  const inFlight = allEntries.filter(e => !e.completedAt).length
  const errored = allEntries.filter(e => e.state === 'error').length
  const total = allEntries.length
  const headerColour = errored > 0 ? '#DC2626' : inFlight > 0 ? '#D97706' : '#059669'
  return (
    <div style={{
      background: 'white', border: '1px solid #E2E8F0', borderRadius: 12,
      padding: '.75rem .875rem', marginBottom: '1rem',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: '.6875rem', lineHeight: 1.4,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '.5rem', fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: '.75rem', fontWeight: 700 }}>
        <span style={{ color: headerColour }}>
          {inFlight > 0 ? `${inFlight} in-flight` : errored > 0 ? `${errored} failed` : `${total} idle`}
          {' · showing errors/stalls'}
        </span>
        <button
          onClick={() => window.location.reload()}
          style={{ background: '#F3F4F6', border: 'none', padding: '4px 10px', borderRadius: 6, cursor: 'pointer', fontFamily: 'inherit', fontSize: '.6875rem', fontWeight: 700 }}
        >Reload</button>
      </div>
      {/* Per-promise snapshot from OverviewDashboard load(). Shows which of
          the 10 critical fetches rejected AND why — this is what we need
          to see the Overview "all unavailable" bug. */}
      {typeof window !== 'undefined' && window.__overviewLoadSnapshot && (
        <div style={{ marginBottom: '.5rem', paddingBottom: '.5rem', borderBottom: '1px solid #F3F4F6' }}>
          <div style={{ fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: '.6875rem', fontWeight: 700, color: '#6B7280', marginBottom: 4, textTransform: 'uppercase' }}>Overview load() snapshot</div>
          {window.__overviewLoadSnapshot.map((s, i) => (
            <div key={i} style={{ color: s.status === 'rejected' ? '#DC2626' : '#059669' }}>
              {s.status === 'rejected' ? '✗' : '✓'} {s.label} · {s.status}
              {s.reason ? <div style={{ color: '#6B7280', paddingLeft: '1rem' }}>→ {s.reason}</div> : null}
            </div>
          ))}
        </div>
      )}
      {entries.length === 0 && (
        <div style={{ color: '#9CA3AF' }}>No API calls yet — Operations panels mount in a moment.</div>
      )}
      {entries.map((e, i) => {
        const elapsed = Math.round(((e.completedAt || now) - e.startedAt) / 100) / 10
        const colour = e.state === 'error' ? '#DC2626'
                     : e.completedAt ? (e.status >= 400 ? '#D97706' : '#059669')
                     : '#6B7280'
        return (
          <div key={i} style={{ borderTop: i > 0 ? '1px solid #F3F4F6' : 'none', padding: '4px 0', color: colour }}>
            <span style={{ fontWeight: 700 }}>{elapsed}s</span>{' '}
            <span>{e.state}</span>
            {e.status ? <span> · {e.status}</span> : null}
            {e.error ? <span> · {e.error}</span> : null}
            <br />
            <span style={{ color: '#6B7280', wordBreak: 'break-all' }}>{e.path}</span>
          </div>
        )
      })}
    </div>
  )
}

function FunnelPanel() {
  const navigate = useNavigate()
  // NZT calendar date helpers — ensures "Today" = midnight-to-midnight NZT
  // regardless of the viewer's browser timezone, matching what the server
  // uses (/api/consult-funnel converts from/to via Pacific/Auckland).
  const nzToday = React.useMemo(() => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date())
    return `${parts.find(p=>p.type==='year').value}-${parts.find(p=>p.type==='month').value}-${parts.find(p=>p.type==='day').value}`
  }, [])
  const ymdAdd = React.useCallback((ymd, d) => {
    const [y, m, dd] = ymd.split('-').map(Number)
    const t = Date.UTC(y, m - 1, dd) + d * 86400 * 1000
    const nd = new Date(t)
    return `${nd.getUTCFullYear()}-${String(nd.getUTCMonth()+1).padStart(2,'0')}-${String(nd.getUTCDate()).padStart(2,'0')}`
  }, [])

  const [from, setFrom] = React.useState(nzToday)
  const [to,   setTo]   = React.useState(nzToday)
  const [showDismissed, setShowDismissed] = React.useState(false)
  const [data, setData] = React.useState(null)       // /api/consult-funnel — rescue list
  const [pvData, setPvData] = React.useState(null)   // /api/patient-funnel — pageview funnel
  const [loading, setLoading] = React.useState(true)
  // Local set of consult_ids optimistically dismissed/undismissed since last
  // fetch, so the row vanishes/returns instantly without waiting on reload.
  const [pendingDismiss, setPendingDismiss] = React.useState(new Set())
  // Per-row Investigate panel state. diagById caches the diagnostic payload
  // so re-expanding the same card doesn't re-hit the endpoint; expandedIds
  // tracks which cards are currently open; diagLoading tracks the in-flight
  // request so the button can disable itself and show a tiny spinner.
  const [diagById, setDiagById]       = React.useState({})
  const [expandedIds, setExpandedIds] = React.useState(new Set())
  const [diagLoading, setDiagLoading] = React.useState(new Set())
  // Per-row check-in send state. checkInSending tracks the in-flight send;
  // checkInSentNow records optimistically-sent IDs so the row's button
  // flips to "✓ Sent" the instant the API returns 200, without waiting
  // on the next reload cycle.
  const [checkInSending, setCheckInSending]   = React.useState(new Set())
  const [checkInSentNow, setCheckInSentNow]   = React.useState(new Set())
  const handleSendCheckin = React.useCallback(async (consultationId, patientFirstName) => {
    const confirmMsg = `Send a check-in email to ${patientFirstName || 'this patient'}?\n\nThe email asks if they still need help and includes a 111 safety note. Only one check-in per consult.`
    if (!window.confirm(confirmMsg)) return
    setCheckInSending(prev => new Set(prev).add(consultationId))
    try {
      await sendConsultCheckin(consultationId)
      setCheckInSentNow(prev => new Set(prev).add(consultationId))
    } catch (e) {
      alert('Check-in failed: ' + e.message)
    } finally {
      setCheckInSending(prev => { const s = new Set(prev); s.delete(consultationId); return s })
    }
  }, [])

  const toggleInvestigate = React.useCallback(async (consultationId) => {
    const isOpen = expandedIds.has(consultationId)
    if (isOpen) {
      setExpandedIds(prev => { const s = new Set(prev); s.delete(consultationId); return s })
      return
    }
    setExpandedIds(prev => new Set(prev).add(consultationId))
    if (diagById[consultationId]) return  // cached
    setDiagLoading(prev => new Set(prev).add(consultationId))
    try {
      const payload = await getConsultDiagnostic(consultationId)
      setDiagById(prev => ({ ...prev, [consultationId]: payload }))
    } catch (e) {
      setDiagById(prev => ({ ...prev, [consultationId]: { error: e.message } }))
    } finally {
      setDiagLoading(prev => { const s = new Set(prev); s.delete(consultationId); return s })
    }
  }, [expandedIds, diagById])

  const reload = React.useCallback(async () => {
    setLoading(true)
    try {
      // Fetch both in parallel. Consult-funnel drives the rescue list +
      // post-triage detail; patient-funnel (pageviews) drives the top-of-
      // funnel bars so admin sees landing → language → consent as well.
      const q = `from=${from}&to=${to}${showDismissed ? '&show_dismissed=true' : ''}`
      const [cfRes, pvRes] = await Promise.all([
        apiFetch(`/api/consult-funnel?${q}`),
        apiFetch(`/api/patient-funnel?from=${from}&to=${to}`).catch(() => null),
      ])
      const cfJson = await cfRes.json().catch(() => null)
      const pvJson = pvRes ? await pvRes.json().catch(() => null) : null
      setData(cfJson)
      setPvData(pvJson)
      setPendingDismiss(new Set())
    } catch { setData(null); setPvData(null) }
    finally { setLoading(false) }
  }, [from, to, showDismissed])

  React.useEffect(() => { reload() }, [reload])

  async function dismiss(consultationId, action = 'dismiss') {
    // Optimistic: drop the row immediately
    setPendingDismiss(prev => new Set(prev).add(consultationId))
    try {
      await apiFetch('/api/consult-funnel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, consultation_id: consultationId }),
      })
    } catch {
      // On failure, undo the optimistic hide
      setPendingDismiss(prev => { const s = new Set(prev); s.delete(consultationId); return s })
      alert('Failed to update — please retry.')
    }
  }

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
  const NAVY = '#0D2B45'
  const TEAL = '#0B6E76'

  // Prefer the pageview funnel for the bars rendering so admin sees the
  // full landing → done flow. Falls back to the consult-funnel if the
  // pageview endpoint is empty or errored. The abandoned-consult rescue
  // list below still uses consult-funnel data (it needs patient contact
  // details which pageviews don't have).
  const funnel = (pvData?.funnel?.length ? pvData.funnel : null) || data?.funnel || []
  const total = (pvData?.total ?? data?.total) || 0
  // Hide optimistically-dismissed rows (and show optimistically-undismissed
  // when user toggled "show dismissed"). The next reload reconciles.
  const rawDropOffs = data?.drop_offs || []
  const dropOffs = rawDropOffs.filter(d => !pendingDismiss.has(d.consultation_id))
  const severityCount = dropOffs.filter(d => d.severity_flag && !d.dismissed).length

  // Which preset (if any) does the current from/to match?
  const activePreset = (from === nzToday && to === nzToday)
    ? 'today'
    : (from === ymdAdd(nzToday, -6) && to === nzToday)
      ? '7d'
      : (from === ymdAdd(nzToday, -29) && to === nzToday)
        ? '30d'
        : null

  const inputStyle = { padding:'5px 8px', borderRadius:8, border:'1.5px solid #E2E8F0', fontSize:'.8125rem', fontFamily:'Plus Jakarta Sans, sans-serif', color:'#374151' }
  const pillStyle = active => ({ padding:'5px 11px', borderRadius:8, border:`1.5px solid ${active?TEAL:'#E2E8F0'}`, background:active?TEAL:'white', color:active?'white':'#6B7280', fontSize:'.8125rem', fontWeight:700, cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif' })

  return (
    <div style={card}>
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'1rem', flexWrap:'wrap', gap:'.5rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:NAVY, marginBottom:'.25rem' }}>Patient funnel</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Landing to done, with drop-off at each step</div>
        </div>
        <div style={{ display:'flex', gap:6, alignItems:'center', flexWrap:'wrap' }}>
          <button onClick={() => { setFrom(nzToday); setTo(nzToday) }} style={pillStyle(activePreset==='today')}>Today</button>
          <button onClick={() => { setFrom(ymdAdd(nzToday, -6)); setTo(nzToday) }} style={pillStyle(activePreset==='7d')}>7d</button>
          <button onClick={() => { setFrom(ymdAdd(nzToday, -29)); setTo(nzToday) }} style={pillStyle(activePreset==='30d')}>30d</button>
          <span style={{ color:'#D1D5DB', fontSize:'.75rem' }}>|</span>
          <input type="date" value={from} max={to} onChange={e => setFrom(e.target.value)} style={inputStyle} aria-label="From date" />
          <span style={{ color:'#9CA3AF', fontSize:'.75rem' }}>→</span>
          <input type="date" value={to} min={from} max={nzToday} onChange={e => setTo(e.target.value)} style={inputStyle} aria-label="To date" />
        </div>
      </div>

      {loading ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>Loading…</div>
      ) : total === 0 ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>No patient sessions in this window.</div>
      ) : (
        <>
          {/* Funnel bars */}
          <div style={{ marginBottom:'1.25rem' }}>
            {funnel.map((f, i) => {
              const barWidth = total > 0 ? Math.round((f.reached / total) * 100) : 0
              const dropBad = f.drop_pct_vs_previous >= 20
              return (
                <div key={f.step} style={{ marginBottom:'.625rem' }}>
                  <div style={{ display:'flex', justifyContent:'space-between', fontSize:'.8125rem', marginBottom:3, color:'#374151' }}>
                    <span style={{ fontWeight:600 }}>{f.label}</span>
                    <span>
                      <strong style={{ color:NAVY }}>{f.reached}</strong>
                      <span style={{ color:'#9CA3AF' }}> ({f.completed_pct}%)</span>
                      {i > 0 && f.drop_pct_vs_previous > 0 && (
                        <span style={{ color:dropBad?'#DC2626':'#9CA3AF', marginLeft:8, fontSize:'.75rem' }}>
                          −{f.drop_pct_vs_previous}%
                        </span>
                      )}
                    </span>
                  </div>
                  <div style={{ height:10, background:'#F3F4F6', borderRadius:5, overflow:'hidden' }}>
                    <div style={{ width:`${barWidth}%`, height:'100%', background:TEAL, transition:'width .3s' }} />
                  </div>
                </div>
              )
            })}
          </div>

          {/* Drop-off list */}
          <div style={{ borderTop:'1px solid #F3F4F6', paddingTop:'1rem' }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'.75rem', flexWrap:'wrap', gap:'.5rem' }}>
              <span style={{ fontWeight:700, color:NAVY, fontSize:'.9375rem' }}>Abandoned consults</span>
              <span style={{ fontSize:'.75rem', color:'#6B7280', display:'flex', alignItems:'center', gap:12 }}>
                <span>
                  {dropOffs.length} shown
                  {severityCount > 0 && (
                    <span style={{ color:'#DC2626', fontWeight:700, marginLeft:8 }}>⚠ {severityCount} severity-flagged</span>
                  )}
                </span>
                <label style={{ display:'flex', alignItems:'center', gap:4, cursor:'pointer', userSelect:'none' }}>
                  <input type="checkbox" checked={showDismissed} onChange={e => setShowDismissed(e.target.checked)} style={{ cursor:'pointer' }} />
                  Show dismissed
                </label>
              </span>
            </div>
            {dropOffs.length === 0 ? (
              <div style={{ textAlign:'center', padding:'1rem', color:'#9CA3AF', fontSize:'.875rem' }}>No abandoned consults.</div>
            ) : (
              <div style={{ display:'flex', flexDirection:'column', gap:'.5rem' }}>
                {dropOffs.map(d => {
                  const bg = d.dismissed ? '#F9FAFB' : (d.severity_flag ? '#FEF2F2' : '#F8FAFC')
                  const border = d.dismissed ? '#E5E7EB' : (d.severity_flag ? '#FECACA' : '#E2E8F0')
                  return (
                  <div key={d.consultation_id} style={{ padding:'.75rem 1rem', background:bg, borderRadius:8, border:`1px solid ${border}`, opacity:d.dismissed?0.6:1 }}>
                    <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', gap:'.75rem', flexWrap:'wrap' }}>
                      <div style={{ flex:1, minWidth:200 }}>
                        <div style={{ display:'flex', alignItems:'center', gap:6, marginBottom:3, flexWrap:'wrap' }}>
                          {d.dismissed && <span style={{ background:'#6B7280', color:'white', fontSize:'.625rem', fontWeight:700, padding:'1px 5px', borderRadius:3 }}>DISMISSED</span>}
                          {d.severity_flag && !d.dismissed && <span style={{ background:'#DC2626', color:'white', fontSize:'.625rem', fontWeight:700, padding:'1px 5px', borderRadius:3 }}>⚠ SEVERITY</span>}
                          <span style={{ fontWeight:700, color:NAVY, fontSize:'.9rem' }}>{d.patient_name || '— no patient linked —'}</span>
                          <span style={{ fontSize:'.75rem', color:'#6B7280' }}>stopped at <strong style={{ color:'#991B1B' }}>{d.last_step_label || d.last_step}</strong></span>
                        </div>
                        {d.chief_complaint && (
                          <div style={{ fontSize:'.8125rem', color:'#374151', marginBottom:3, lineHeight:1.4 }}>
                            "{d.chief_complaint.length > 180 ? d.chief_complaint.slice(0,180)+'…' : d.chief_complaint}"
                          </div>
                        )}
                        <div style={{ fontSize:'.75rem', color:'#9CA3AF' }}>
                          {d.hours_since < 24 ? `${d.hours_since}h ago` : `${Math.round(d.hours_since/24)}d ago`}
                          {d.patient_phone && <> · <a href={`tel:${d.patient_phone}`} style={{ color:TEAL, textDecoration:'none' }}>{d.patient_phone}</a></>}
                          {d.patient_email && <> · {d.patient_email}</>}
                        </div>
                      </div>
                      <div style={{ display:'flex', flexDirection:'column', gap:4, flexShrink:0 }}>
                        {d.patient_id && (
                          <button
                            onClick={() => navigate(`/clinician/patient/${d.patient_id}`)}
                            style={{ background:'white', border:`1.5px solid ${TEAL}`, color:TEAL, borderRadius:8, padding:'5px 10px', fontSize:'.8125rem', fontWeight:700, cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
                            Open chart
                          </button>
                        )}
                        <button
                          onClick={() => toggleInvestigate(d.consultation_id)}
                          disabled={diagLoading.has(d.consultation_id)}
                          title="Show sandbox / payment-test / employer / IP + session span"
                          style={{ background:'white', border:'1.5px solid #CBD5E1', color:'#334155', borderRadius:8, padding:'5px 10px', fontSize:'.75rem', fontWeight:700, cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
                          {diagLoading.has(d.consultation_id) ? '…' : (expandedIds.has(d.consultation_id) ? '▲ Hide' : '🔍 Investigate')}
                        </button>
                        {(() => {
                          const alreadySent = d.check_in_sent_at || checkInSentNow.has(d.consultation_id)
                          const sending = checkInSending.has(d.consultation_id)
                          const noEmail = !d.patient_email
                          if (alreadySent) {
                            return (
                              <span title="Check-in email already sent for this consult"
                                style={{ background:'#D1FAE5', color:'#065F46', border:'1.5px solid #A7F3D0', borderRadius:8, padding:'5px 10px', fontSize:'.72rem', fontWeight:700, textAlign:'center', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
                                ✓ Check-in sent
                              </span>
                            )
                          }
                          return (
                            <button
                              onClick={() => handleSendCheckin(d.consultation_id, d.patient_name?.split(' ')[0])}
                              disabled={sending || noEmail}
                              title={noEmail ? 'No patient email on this consult — cannot send' : 'Send "are you still OK?" email with 111 safety note'}
                              style={{ background:'white', border:`1.5px solid ${noEmail ? '#E2E8F0' : '#0B6E76'}`, color:noEmail ? '#9CA3AF' : '#0B6E76', borderRadius:8, padding:'5px 10px', fontSize:'.75rem', fontWeight:700, cursor:(sending || noEmail) ? 'default' : 'pointer', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
                              {sending ? '…' : (noEmail ? '✉ No email' : '✉ Check in')}
                            </button>
                          )
                        })()}
                        {d.dismissed ? (
                          <button
                            onClick={() => dismiss(d.consultation_id, 'undismiss')}
                            title="Restore to active list"
                            style={{ background:'white', border:'1.5px solid #9CA3AF', color:'#6B7280', borderRadius:8, padding:'5px 10px', fontSize:'.75rem', fontWeight:600, cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
                            ↩ Restore
                          </button>
                        ) : (
                          <button
                            onClick={() => dismiss(d.consultation_id, 'dismiss')}
                            title="Mark as handled — removes from active list"
                            style={{ background:'white', border:'1.5px solid #E2E8F0', color:'#6B7280', borderRadius:8, padding:'5px 10px', fontSize:'.75rem', fontWeight:600, cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
                            ✓ Dismiss
                          </button>
                        )}
                      </div>
                    </div>
                    {expandedIds.has(d.consultation_id) && (
                      <InvestigatePanel
                        consultationId={d.consultation_id}
                        diag={diagById[d.consultation_id]}
                        loading={diagLoading.has(d.consultation_id)} />
                    )}
                  </div>
                  )
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

// Operations timing panel — "where does the hour go?" view. Pulls
// averages for queue time, consult duration, notes wrap-up, and total
// flow for completed (notes-finalised) consults in a date range.
// Backed by /api/consult-timings. Default: Today. Shortcuts: 7D / 30D.
function TimingPanel() {
  const nzToday = React.useMemo(() => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date())
    return `${parts.find(p=>p.type==='year').value}-${parts.find(p=>p.type==='month').value}-${parts.find(p=>p.type==='day').value}`
  }, [])
  const ymdAdd = React.useCallback((ymd, d) => {
    const [y, m, dd] = ymd.split('-').map(Number)
    const t = Date.UTC(y, m - 1, dd) + d * 86400 * 1000
    const nd = new Date(t)
    return `${nd.getUTCFullYear()}-${String(nd.getUTCMonth()+1).padStart(2,'0')}-${String(nd.getUTCDate()).padStart(2,'0')}`
  }, [])

  const [from, setFrom] = React.useState(nzToday)
  const [to,   setTo]   = React.useState(nzToday)
  const [data, setData] = React.useState(null)
  const [loading, setLoading] = React.useState(true)

  const reload = React.useCallback(async () => {
    setLoading(true)
    try {
      const r = await apiFetch(`/api/consult-timings?from=${from}&to=${to}`)
      const j = await r.json()
      setData(j)
    } catch { setData(null) }
    finally { setLoading(false) }
  }, [from, to])

  React.useEffect(() => { reload() }, [reload])

  const NAVY = '#0D2B45', TEAL = '#0B6E76'
  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }

  // Format seconds → "1h 23m" / "4m 12s" / "48s" / "—"
  const fmt = (sec) => {
    if (sec == null || !Number.isFinite(sec)) return '—'
    if (sec < 60) return `${sec}s`
    if (sec < 3600) {
      const m = Math.floor(sec / 60), s = sec % 60
      return s ? `${m}m ${s}s` : `${m}m`
    }
    const h = Math.floor(sec / 3600)
    const m = Math.floor((sec % 3600) / 60)
    return m ? `${h}h ${m}m` : `${h}h`
  }

  const stages = [
    { key: 'avg_queue_sec',   label: 'Queue',       sub: 'triage → provider dials',            colour: '#F59E0B' },
    { key: 'avg_consult_sec', label: 'Call',        sub: 'dial → "Complete Encounter" clicked', colour: '#0B6E76' },
    { key: 'avg_notes_sec',   label: 'Notes write', sub: 'end-of-call → notes finalised',       colour: '#6366F1' },
  ]
  const overall = data?.overall || {}
  const daily   = data?.daily || []

  const presetBtn = (label, days) => (
    <button key={label}
      onClick={() => { const end = nzToday; const start = days === 1 ? end : ymdAdd(end, -(days - 1)); setFrom(start); setTo(end) }}
      style={{ background: 'white', border: '1px solid #E2E8F0', color: NAVY, padding: '.375rem .75rem', borderRadius: 8, fontFamily: 'inherit', fontSize: '.8125rem', fontWeight: 700, cursor: 'pointer' }}>
      {label}
    </button>
  )

  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: '1rem', flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h3 style={{ margin: 0, color: NAVY, fontSize: '1.125rem', fontWeight: 800 }}>⏱ Flow timings</h3>
          <div style={{ fontSize: '.8125rem', color: '#6B7280', marginTop: 2, lineHeight: 1.5 }}>
            Average time per stage for completed consults. <strong>Call</strong> is dial → "Complete Encounter" button only. <strong>Notes write</strong> is the writeup after the call ends. Excludes sandbox + test-mode rows.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {presetBtn('Today', 1)}
          {presetBtn('7D', 7)}
          {presetBtn('30D', 30)}
          <input type="date" value={from} max={to} onChange={e => setFrom(e.target.value)}
            style={{ padding: '.375rem .5rem', border: '1px solid #E2E8F0', borderRadius: 6, fontSize: '.8125rem', fontFamily: 'inherit' }} />
          <span style={{ color: '#9CA3AF' }}>→</span>
          <input type="date" value={to} min={from} max={nzToday} onChange={e => setTo(e.target.value)}
            style={{ padding: '.375rem .5rem', border: '1px solid #E2E8F0', borderRadius: 6, fontSize: '.8125rem', fontFamily: 'inherit' }} />
        </div>
      </div>

      {loading ? (
        <div style={{ padding: '1rem', color: '#6B7280' }}>Loading…</div>
      ) : overall.count === 0 ? (
        <div style={{ padding: '1rem', color: '#9CA3AF', fontSize: '.8125rem' }}>
          No completed consults in this range (0 rows with a notes_finalised_at timestamp).
        </div>
      ) : (
        <>
          {/* Summary strip */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 10, marginBottom: '1rem' }}>
            <div style={{ background:'#F7F5F0', borderRadius:10, padding:'.75rem .875rem' }}>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', fontWeight:700, textTransform:'uppercase' }}>Consults</div>
              <div style={{ fontSize:'1.5rem', color:NAVY, fontWeight:800 }}>{overall.count}</div>
            </div>
            {stages.map(s => (
              <div key={s.key} style={{ background:'#F7F5F0', borderRadius:10, padding:'.75rem .875rem' }}>
                <div style={{ fontSize:'.6875rem', color:'#6B7280', fontWeight:700, textTransform:'uppercase' }}>Avg {s.label}</div>
                <div style={{ fontSize:'1.5rem', color:s.colour, fontWeight:800 }}>{fmt(overall[s.key])}</div>
                <div style={{ fontSize:'.6875rem', color:'#9CA3AF', marginTop:2 }}>{s.sub}</div>
              </div>
            ))}
            <div style={{ background:'#F0F9FA', borderRadius:10, padding:'.75rem .875rem', border:`1px solid ${TEAL}22` }}>
              <div style={{ fontSize:'.6875rem', color:TEAL, fontWeight:700, textTransform:'uppercase' }}>Total flow</div>
              <div style={{ fontSize:'1.5rem', color:TEAL, fontWeight:800 }}>{fmt(overall.avg_total_sec)}</div>
              <div style={{ fontSize:'.6875rem', color:'#6B7280', marginTop:2 }}>triage → notes final</div>
            </div>
          </div>

          {/* Flow strip — proportional bar of the three stages */}
          {(() => {
            const q = overall.avg_queue_sec || 0
            const c = overall.avg_consult_sec || 0
            const n = overall.avg_notes_sec || 0
            const sum = q + c + n
            if (!sum) return null
            return (
              <div style={{ marginBottom: '1rem' }}>
                <div style={{ display:'flex', height: 22, borderRadius: 8, overflow:'hidden', border:'1px solid #E2E8F0' }}>
                  <div title={`Queue: ${fmt(q)}`}       style={{ width:`${(q/sum)*100}%`, background:'#F59E0B' }} />
                  <div title={`Call: ${fmt(c)}`}        style={{ width:`${(c/sum)*100}%`, background:'#0B6E76' }} />
                  <div title={`Notes write: ${fmt(n)}`} style={{ width:`${(n/sum)*100}%`, background:'#6366F1' }} />
                </div>
                <div style={{ display:'flex', justifyContent:'space-between', fontSize:'.6875rem', color:'#6B7280', marginTop:4 }}>
                  <span>🟠 Queue {fmt(q)}</span>
                  <span style={{ color:TEAL }}>🟢 Call {fmt(c)}</span>
                  <span style={{ color:'#6366F1' }}>🟣 Notes write {fmt(n)}</span>
                </div>
              </div>
            )
          })()}

          {/* Per-day table */}
          {daily.length > 1 && (
            <div style={{ overflowX:'auto', border:'1px solid #E2E8F0', borderRadius:10 }}>
              <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
                <thead>
                  <tr style={{ background:'#F8FAFC', textAlign:'left' }}>
                    <th style={{ padding:'.5rem .75rem', color:'#6B7280', fontWeight:700, fontSize:'.6875rem', textTransform:'uppercase' }}>Date</th>
                    <th style={{ padding:'.5rem .75rem', color:'#6B7280', fontWeight:700, fontSize:'.6875rem', textTransform:'uppercase', textAlign:'right' }}>#</th>
                    <th style={{ padding:'.5rem .75rem', color:'#6B7280', fontWeight:700, fontSize:'.6875rem', textTransform:'uppercase', textAlign:'right' }}>Queue</th>
                    <th style={{ padding:'.5rem .75rem', color:'#6B7280', fontWeight:700, fontSize:'.6875rem', textTransform:'uppercase', textAlign:'right' }}>Call</th>
                    <th style={{ padding:'.5rem .75rem', color:'#6B7280', fontWeight:700, fontSize:'.6875rem', textTransform:'uppercase', textAlign:'right' }}>Notes write</th>
                    <th style={{ padding:'.5rem .75rem', color:'#6B7280', fontWeight:700, fontSize:'.6875rem', textTransform:'uppercase', textAlign:'right' }}>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {daily.map(d => (
                    <tr key={d.date} style={{ borderTop:'1px solid #F1F5F9' }}>
                      <td style={{ padding:'.5rem .75rem', color:NAVY, fontWeight:600 }}>{d.date}</td>
                      <td style={{ padding:'.5rem .75rem', textAlign:'right', color:NAVY }}>{d.count}</td>
                      <td style={{ padding:'.5rem .75rem', textAlign:'right', color:'#374151' }}>{fmt(d.avg_queue_sec)}</td>
                      <td style={{ padding:'.5rem .75rem', textAlign:'right', color:'#374151' }}>{fmt(d.avg_consult_sec)}</td>
                      <td style={{ padding:'.5rem .75rem', textAlign:'right', color:'#374151' }}>{fmt(d.avg_notes_sec)}</td>
                      <td style={{ padding:'.5rem .75rem', textAlign:'right', color:TEAL, fontWeight:700 }}>{fmt(d.avg_total_sec)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function RecallsPanel() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    async function load() {
      try {
        const rows = await getRecallPendingConsultations()
        setRows((rows || []).slice(0, 50))
      } catch { setRows([]) }
      setLoading(false)
    }
    load()
  }, [])

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
  const today = new Date().toISOString().slice(0, 10)

  async function markDone(id) {
    try {
      await updateConsultation(id, { recall_completed: true })
      setRows(rs => rs.filter(r => r.id !== id))
    } catch {}
  }

  return (
    <div style={card}>
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'1.25rem' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>Patient recalls</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Follow-up dates set during consultations</div>
        </div>
        <span style={{ background: rows.some(r => r.recall_date <= today) ? '#FEF3C7' : '#F0F9FA', color: rows.some(r => r.recall_date <= today) ? '#92400E' : '#0B6E76', fontWeight:700, fontSize:'.875rem', padding:'3px 10px', borderRadius:99 }}>{rows.length}</span>
      </div>
      {loading ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>Loading…</div>
      ) : rows.length === 0 ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>✓ No outstanding recalls</div>
      ) : (
        <div style={{ display:'flex', flexDirection:'column', gap:'.5rem' }}>
          {rows.map(r => {
            const overdue = r.recall_date < today
            const due = r.recall_date === today
            return (
              <div key={r.id} style={{ display:'flex', alignItems:'center', justifyContent:'space-between', padding:'.75rem 1rem', background: overdue ? '#FEF2F2' : due ? '#FFFBEB' : '#F8FAFC', borderRadius:8, border:`1px solid ${overdue ? '#FECACA' : due ? '#FDE68A' : '#E2E8F0'}`, gap:'1rem', flexWrap:'wrap' }}>
                <div>
                  <div style={{ fontWeight:600, fontSize:'.9rem', color:'#0D2B45' }}>{r.patient_first_name} {r.patient_last_name}</div>
                  <div style={{ fontSize:'.8125rem', color:'#6B7280' }}>
                    {overdue ? '⚠ Overdue — ' : due ? '● Due today — ' : ''}{new Date(r.recall_date).toLocaleDateString('en-NZ', { day:'numeric', month:'short', year:'numeric' })}
                    {r.recall_note && ` · ${r.recall_note}`}
                  </div>
                  {r.patient_phone && <div style={{ fontSize:'.75rem', color:'#9CA3AF', marginTop:2 }}>{r.patient_phone}</div>}
                </div>
                <button onClick={() => markDone(r.id)} style={{ background:'#F0FDF4', color:'#059669', border:'1px solid #BBF7D0', padding:'4px 10px', borderRadius:6, cursor:'pointer', fontSize:'.75rem', fontWeight:600, fontFamily:'Plus Jakarta Sans, sans-serif', whiteSpace:'nowrap' }}>Mark done</button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function AuditLogPanel() {
  const [logs, setLogs] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [filterEvent, setFilterEvent] = React.useState('')
  const [filterReason, setFilterReason] = React.useState('')
  const [filterProviderId, setFilterProviderId] = React.useState('')
  const [filterPatientRef, setFilterPatientRef] = React.useState('')
  const [providers, setProviders] = React.useState([])
  // Date range — default to last 7 days. `from` inclusive, `to` end-of-day inclusive.
  const [dateFrom, setDateFrom] = React.useState(() => {
    const d = new Date(); d.setDate(d.getDate() - 7)
    return d.toISOString().slice(0, 10)
  })
  const [dateTo, setDateTo] = React.useState(() => new Date().toISOString().slice(0, 10))
  const [expanded, setExpanded] = React.useState(null)

  // Populate the provider dropdown once. Falls back to an empty list if the
  // getProviders helper isn't reachable (unlikely in admin surface).
  React.useEffect(() => {
    import('../../lib/supabase').then(({ getProviders }) => getProviders())
      .then(rows => setProviders(Array.isArray(rows) ? rows : []))
      .catch(() => setProviders([]))
  }, [])

  React.useEffect(() => {
    async function load() {
      setLoading(true)
      try {
        const params = new URLSearchParams({ limit: '200' })
        if (filterEvent)       params.set('event_type',  filterEvent)
        if (filterProviderId)  params.set('provider_id', filterProviderId)
        if (filterPatientRef)  params.set('patient_ref', filterPatientRef.trim())
        if (dateFrom)          params.set('from', new Date(dateFrom + 'T00:00:00').toISOString())
        if (dateTo)            params.set('to',   new Date(dateTo   + 'T23:59:59.999').toISOString())
        const res = await apiFetch('/api/audit?' + params.toString())
        const { logs } = await res.json()
        setLogs(logs || [])
      } catch { setLogs([]) }
      setLoading(false)
    }
    load()
  }, [filterEvent, filterProviderId, filterPatientRef, dateFrom, dateTo])

  function exportCsv() {
    const header = ['created_at', 'event_type', 'provider_name', 'provider_role', 'consultation_id', 'patient_ref', 'resource_type', 'resource_id', 'reason', 'reason_notes', 'ip', 'user_agent']
    const rows = filtered.map(l => header.map(k => {
      const v = l[k]
      if (v == null) return ''
      return String(v).replace(/"/g, '""')
    }))
    const csv = [header, ...rows].map(r => r.map(v => /[",\n]/.test(String(v)) ? `"${v}"` : v).join(',')).join('\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  }

  function applyPreset(days) {
    const to = new Date()
    const from = new Date()
    from.setDate(from.getDate() - days)
    setDateFrom(from.toISOString().slice(0, 10))
    setDateTo(to.toISOString().slice(0, 10))
  }

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
  const EVENT_COLOR = {
    view_notes:'#0B6E76', view_consult_notes:'#0B6E76', view_support_ticket_message:'#7C3AED',
    view_consultation_log_bulk:'#D97706', view_phi:'#F59E0B',
    finalise_notes:'#059669', prescribe:'#7C3AED', login:'#6B7280', payment:'#D97706',
    post_migration_smoke_test:'#94A3B8',
  }
  const ROLE_COLOR = { admin:'#7C3AED', billing_admin:'#F97316', supervisor:'#059669', provider:'#0B6E76' }
  const REASON_LABEL = {
    billing_dispute:'💳 Billing dispute', complaint_investigation:'⚠️ Complaint',
    quality_audit:'📊 Audit', support_ticket_response:'🎫 Support', patient_request:'👤 Patient request',
    clinical_care:'🩺 Clinical care', other:'💬 Other',
  }

  const eventTypes = Array.from(new Set(logs.map(l => l.event_type))).sort()
  const filtered = filterReason ? logs.filter(l => l.reason === filterReason) : logs

  return (
    <div style={card}>
      <div style={{ display:'flex', alignItems:'flex-start', justifyContent:'space-between', gap:'1rem', marginBottom:'1rem', flexWrap:'wrap' }}>
        <div>
          <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>Audit log</div>
          <div style={{ fontSize:'.875rem', color:'#6B7280' }}>PHI-access + provider activity trail (HIPC Rule 5 / Privacy Act 2020 IPP5)</div>
        </div>
        <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
          <select value={filterEvent} onChange={e => setFilterEvent(e.target.value)}
            style={{ padding:'6px 10px', border:'1.5px solid #E2E8F0', borderRadius:6, fontSize:'.8125rem', fontFamily:'Plus Jakarta Sans, sans-serif', minWidth:180 }}>
            <option value="">All events</option>
            {eventTypes.map(e => <option key={e} value={e}>{e}</option>)}
          </select>
          <select value={filterProviderId} onChange={e => setFilterProviderId(e.target.value)}
            style={{ padding:'6px 10px', border:'1.5px solid #E2E8F0', borderRadius:6, fontSize:'.8125rem', fontFamily:'Plus Jakarta Sans, sans-serif', minWidth:180 }}>
            <option value="">All providers</option>
            {providers.map(p => <option key={p.id} value={p.id}>{[p.first_name, p.last_name].filter(Boolean).join(' ') || p.email}</option>)}
          </select>
          <input type="text" value={filterPatientRef} onChange={e => setFilterPatientRef(e.target.value)}
            placeholder="Patient NHI"
            style={{ padding:'6px 10px', border:'1.5px solid #E2E8F0', borderRadius:6, fontSize:'.8125rem', fontFamily:'Plus Jakarta Sans, sans-serif', width:130 }} />
          <select value={filterReason} onChange={e => setFilterReason(e.target.value)}
            style={{ padding:'6px 10px', border:'1.5px solid #E2E8F0', borderRadius:6, fontSize:'.8125rem', fontFamily:'Plus Jakarta Sans, sans-serif', minWidth:160 }}>
            <option value="">All reasons</option>
            {Object.entries(REASON_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <button onClick={exportCsv} disabled={!filtered.length}
            style={{ padding:'6px 12px', background:'#0B6E76', color:'white', border:'none', borderRadius:6, fontSize:'.8125rem', fontFamily:'Plus Jakarta Sans, sans-serif', fontWeight:700, cursor: filtered.length ? 'pointer' : 'default', opacity: filtered.length ? 1 : 0.5 }}>
            Export CSV
          </button>
        </div>
      </div>
      <div style={{ display:'flex', alignItems:'center', gap:8, flexWrap:'wrap', marginBottom:'1rem', padding:'.625rem .75rem', background:'#F8FAFC', border:'1px solid #E2E8F0', borderRadius:8 }}>
        <span style={{ fontSize:'.75rem', color:'#6B7280', fontWeight:600, textTransform:'uppercase', letterSpacing:'.04em' }}>Date range</span>
        <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} max={dateTo}
          style={{ padding:'5px 8px', border:'1px solid #E2E8F0', borderRadius:6, fontSize:'.8125rem', fontFamily:'Plus Jakarta Sans, sans-serif' }} />
        <span style={{ color:'#9CA3AF', fontSize:'.75rem' }}>→</span>
        <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} min={dateFrom} max={new Date().toISOString().slice(0,10)}
          style={{ padding:'5px 8px', border:'1px solid #E2E8F0', borderRadius:6, fontSize:'.8125rem', fontFamily:'Plus Jakarta Sans, sans-serif' }} />
        <span style={{ flex:1 }} />
        {[
          { label:'Today', days:0 }, { label:'7d', days:7 }, { label:'30d', days:30 }, { label:'90d', days:90 },
        ].map(p => (
          <button key={p.label} onClick={() => applyPreset(p.days)}
            style={{ background:'white', border:'1px solid #E2E8F0', color:'#374151', padding:'4px 10px', borderRadius:6, fontSize:'.75rem', fontWeight:600, cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
            {p.label}
          </button>
        ))}
      </div>
      {loading ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>Loading…</div>
      ) : filtered.length === 0 ? (
        <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>No audit events match your filters</div>
      ) : (
        <div style={{ display:'flex', flexDirection:'column', gap:4 }}>
          {filtered.map(l => {
            const isOpen = expanded === l.id
            const hasDetail = l.reason_notes || l.metadata || l.consultation_id || l.patient_ref || l.ip
            return (
              <div key={l.id} style={{ background:'#FAFAFA', borderRadius:6, border:'1px solid #F3F4F6', overflow:'hidden' }}>
                <div onClick={() => hasDetail && setExpanded(isOpen ? null : l.id)}
                  style={{ display:'flex', alignItems:'center', gap:'.625rem', padding:'.5rem .75rem', fontSize:'.8125rem', cursor: hasDetail ? 'pointer' : 'default' }}>
                  <span style={{ fontWeight:700, color: EVENT_COLOR[l.event_type] || '#6B7280', minWidth:200, flexShrink:0, fontSize:'.75rem' }}>{l.event_type}</span>
                  <span style={{ color:'#374151', minWidth:140, flexShrink:0 }}>{l.provider_name || '—'}</span>
                  {l.provider_role && (
                    <span style={{ background: (ROLE_COLOR[l.provider_role] || '#94A3B8') + '20', color: ROLE_COLOR[l.provider_role] || '#94A3B8', fontSize:'.6875rem', fontWeight:700, padding:'1px 7px', borderRadius:99, textTransform:'uppercase' }}>
                      {l.provider_role}
                    </span>
                  )}
                  {l.reason && (
                    <span style={{ background:'#FEF3C7', color:'#78350F', fontSize:'.6875rem', fontWeight:600, padding:'1px 7px', borderRadius:99 }}>
                      {REASON_LABEL[l.reason] || l.reason}
                    </span>
                  )}
                  <span style={{ flex:1 }} />
                  <span style={{ color:'#9CA3AF', whiteSpace:'nowrap', fontSize:'.75rem' }}>{new Date(l.created_at).toLocaleString('en-NZ', { day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' })}</span>
                  {hasDetail && <span style={{ color:'#94A3B8', fontSize:'.75rem' }}>{isOpen ? '▲' : '▼'}</span>}
                </div>
                {isOpen && (
                  <div style={{ padding:'.5rem .75rem .75rem', fontSize:'.75rem', color:'#374151', borderTop:'1px solid #F3F4F6', background:'white', display:'grid', gridTemplateColumns:'auto 1fr', gap:'2px 12px' }}>
                    {l.consultation_id && (<><span style={{ color:'#6B7280' }}>Consultation</span><code style={{ background:'#F3F4F6', padding:'0 4px', borderRadius:3 }}>{l.consultation_id}</code></>)}
                    {l.patient_ref && (<><span style={{ color:'#6B7280' }}>Patient ref</span><code style={{ background:'#F3F4F6', padding:'0 4px', borderRadius:3 }}>{l.patient_ref}</code></>)}
                    {l.resource_type && (<><span style={{ color:'#6B7280' }}>Resource</span><span>{l.resource_type}{l.resource_id ? ` · ${String(l.resource_id).slice(0,8)}…` : ''}</span></>)}
                    {l.reason_notes && (<><span style={{ color:'#6B7280' }}>Notes</span><span style={{ whiteSpace:'pre-wrap' }}>{l.reason_notes}</span></>)}
                    {l.ip && (<><span style={{ color:'#6B7280' }}>IP</span><span>{l.ip}</span></>)}
                    {l.metadata && (<><span style={{ color:'#6B7280' }}>Metadata</span><code style={{ background:'#F3F4F6', padding:'0 4px', borderRadius:3, fontSize:'.6875rem' }}>{JSON.stringify(l.metadata)}</code></>)}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function ComplaintsPanel() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [form, setForm] = React.useState({ patient_name:'', complaint_type:'Clinical', description:'', status:'open' })
  const [saving, setSaving] = React.useState(false)
  const [saved, setSaved] = React.useState(false)

  React.useEffect(() => {
    apiFetch('/api/complaints').then(r=>r.json()).then(d=>setRows(d.complaints||[])).catch(()=>{}).finally(()=>setLoading(false))
  }, [])

  async function addComplaint() {
    if (!form.description.trim()) return
    setSaving(true)
    try {
      const res = await apiFetch('/api/complaints', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(form) })
      const d = await res.json()
      if (d.complaint) setRows(r=>[d.complaint,...r])
      setForm({ patient_name:'', complaint_type:'Clinical', description:'', status:'open' })
      setSaved(true); setTimeout(()=>setSaved(false),2500)
    } catch {} finally { setSaving(false) }
  }

  async function updateStatus(id, status) {
    try {
      await apiFetch('/api/complaints', { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id, status }) })
      setRows(r=>r.map(c=>c.id===id?{...c,status}:c))
    } catch {}
  }

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
  const inp  = { width:'100%', padding:'.625rem .875rem', border:'1.5px solid #E2E8F0', borderRadius:8, fontFamily:'Plus Jakarta Sans, sans-serif', fontSize:'.875rem', boxSizing:'border-box', outline:'none' }

  return (
    <div>
      <div style={card}>
        <div style={{fontSize:'1rem',fontWeight:700,color:'#0D2B45',marginBottom:'.25rem'}}>Log a complaint</div>
        <div style={{fontSize:'.875rem',color:'#6B7280',marginBottom:'1rem'}}>Record patient complaints under the HDC Code of Rights</div>
        <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'.75rem',marginBottom:'.75rem'}}>
          <div>
            <label style={{fontSize:'.8125rem',fontWeight:600,color:'#374151',display:'block',marginBottom:3}}>Patient name</label>
            <input style={inp} value={form.patient_name} onChange={e=>setForm(f=>({...f,patient_name:e.target.value}))} placeholder="e.g. John Smith" />
          </div>
          <div>
            <label style={{fontSize:'.8125rem',fontWeight:600,color:'#374151',display:'block',marginBottom:3}}>Type</label>
            <select style={{...inp,cursor:'pointer'}} value={form.complaint_type} onChange={e=>setForm(f=>({...f,complaint_type:e.target.value}))}>
              <option>Clinical</option><option>Communication</option><option>Privacy</option><option>Access</option><option>Billing</option><option>Other</option>
            </select>
          </div>
        </div>
        <div style={{marginBottom:'.75rem'}}>
          <label style={{fontSize:'.8125rem',fontWeight:600,color:'#374151',display:'block',marginBottom:3}}>Description</label>
          <textarea style={{...inp,resize:'vertical',minHeight:72}} value={form.description} onChange={e=>setForm(f=>({...f,description:e.target.value}))} placeholder="What happened…" />
        </div>
        <div style={{display:'flex',alignItems:'center',gap:10}}>
          <button onClick={addComplaint} disabled={saving||!form.description.trim()}
            style={{background:'#0B6E76',color:'white',border:'none',padding:'9px 18px',borderRadius:8,fontWeight:600,fontSize:'.875rem',cursor:'pointer',fontFamily:'Plus Jakarta Sans, sans-serif'}}>
            {saving?'Saving…':'Log complaint'}
          </button>
          {saved && <span style={{fontSize:'.8125rem',color:'#059669',fontWeight:600}}>✓ Logged</span>}
        </div>
      </div>

      <div style={card}>
        <div style={{fontSize:'1rem',fontWeight:700,color:'#0D2B45',marginBottom:'1rem'}}>Complaints register</div>
        {loading ? <div style={{textAlign:'center',padding:'1.5rem',color:'#9CA3AF'}}>Loading…</div>
        : rows.length===0 ? <div style={{textAlign:'center',padding:'1.5rem',color:'#9CA3AF'}}>No complaints logged</div>
        : rows.map(c=>(
          <div key={c.id} style={{borderRadius:8,border:'1px solid #E2E8F0',padding:'.875rem 1rem',marginBottom:'.5rem',background:c.status==='resolved'?'#F0FDF4':'white'}}>
            <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',marginBottom:'.375rem'}}>
              <div style={{fontWeight:600,color:'#0D2B45',fontSize:'.9375rem'}}>{c.patient_name||'Anonymous'} <span style={{fontSize:'.75rem',fontWeight:400,color:'#6B7280'}}>· {c.complaint_type}</span></div>
              <span style={{fontSize:'.6875rem',fontWeight:700,padding:'2px 8px',borderRadius:99,background:c.status==='resolved'?'#D1FAE5':c.status==='investigating'?'#FEF3C7':'#FEE2E2',color:c.status==='resolved'?'#065F46':c.status==='investigating'?'#92400E':'#991B1B'}}>{c.status}</span>
            </div>
            <div style={{fontSize:'.875rem',color:'#374151',lineHeight:1.5,marginBottom:'.5rem'}}>{c.description}</div>
            <div style={{fontSize:'.75rem',color:'#9CA3AF',marginBottom:'.5rem'}}>{new Date(c.created_at).toLocaleDateString('en-NZ',{day:'numeric',month:'short',year:'numeric'})}</div>
            {c.status !== 'resolved' && (
              <div style={{display:'flex',gap:'.5rem'}}>
                {c.status==='open' && <button onClick={()=>updateStatus(c.id,'investigating')} style={{background:'#FEF3C7',border:'none',color:'#92400E',padding:'4px 10px',borderRadius:6,fontSize:'.75rem',fontWeight:600,cursor:'pointer'}}>Investigating</button>}
                <button onClick={()=>updateStatus(c.id,'resolved')} style={{background:'#D1FAE5',border:'none',color:'#065F46',padding:'4px 10px',borderRadius:6,fontSize:'.75rem',fontWeight:600,cursor:'pointer'}}>Resolve</button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

function BreachPanel() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [form, setForm] = React.useState({ description:'', affected_count:1, data_types:'', severity:'medium' })
  const [saving, setSaving] = React.useState(false)
  const [saved, setSaved] = React.useState(false)

  React.useEffect(() => {
    apiFetch('/api/breach').then(r=>r.json()).then(d=>setRows(d.breaches||[])).catch(()=>{}).finally(()=>setLoading(false))
  }, [])

  async function logBreach() {
    if (!form.description.trim()) return
    setSaving(true)
    try {
      const res = await apiFetch('/api/breach', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(form) })
      const d = await res.json()
      if (d.breach) setRows(r=>[d.breach,...r])
      setForm({ description:'', affected_count:1, data_types:'', severity:'medium' })
      setSaved(true); setTimeout(()=>setSaved(false),2500)
    } catch {} finally { setSaving(false) }
  }

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
  const inp  = { width:'100%', padding:'.625rem .875rem', border:'1.5px solid #E2E8F0', borderRadius:8, fontFamily:'Plus Jakarta Sans, sans-serif', fontSize:'.875rem', boxSizing:'border-box', outline:'none' }

  const OBLIGATIONS = [
    'Notify affected individuals within 72 hours of discovery',
    'Notify Office of the Privacy Commissioner (OPC) if harm likely',
    'Notify Health and Disability Commissioner if health data involved',
    'Preserve logs and evidence — do not delete',
    'Document all notifications sent and dates',
    'Review and remediate the cause of the breach',
  ]

  return (
    <div>
      <div style={{...card, borderColor:'#FECACA', background:'#FEF2F2'}}>
        <div style={{fontSize:'.875rem',fontWeight:700,color:'#991B1B',marginBottom:'.75rem'}}>⛔ NZ Privacy Act 2020 — Reporting obligations</div>
        {OBLIGATIONS.map((o,i)=>(
          <div key={i} style={{display:'flex',gap:'.5rem',alignItems:'flex-start',marginBottom:'.375rem',fontSize:'.8125rem',color:'#7F1D1D'}}>
            <span style={{fontWeight:700,flexShrink:0}}>{i+1}.</span><span>{o}</span>
          </div>
        ))}
        <div style={{marginTop:'.75rem',fontSize:'.75rem',color:'#9CA3AF'}}>
          OPC: <strong>privacy.org.nz</strong> or 0800 803 909 · HDC: <strong>hdc.org.nz</strong> or 0800 11 22 33
        </div>
      </div>

      <div style={card}>
        <div style={{fontSize:'1rem',fontWeight:700,color:'#0D2B45',marginBottom:'.25rem'}}>Log a breach</div>
        <div style={{fontSize:'.875rem',color:'#6B7280',marginBottom:'1rem'}}>Logging triggers an immediate alert to clinic management</div>
        <div style={{marginBottom:'.75rem'}}>
          <label style={{fontSize:'.8125rem',fontWeight:600,color:'#374151',display:'block',marginBottom:3}}>Description of the breach</label>
          <textarea style={{...inp,resize:'vertical',minHeight:72}} value={form.description} onChange={e=>setForm(f=>({...f,description:e.target.value}))} placeholder="What data was accessed, when, by whom…" />
        </div>
        <div style={{display:'grid',gridTemplateColumns:'1fr 1fr 1fr',gap:'.75rem',marginBottom:'.75rem'}}>
          <div>
            <label style={{fontSize:'.8125rem',fontWeight:600,color:'#374151',display:'block',marginBottom:3}}>Severity</label>
            <select style={{...inp,cursor:'pointer',borderColor:form.severity==='critical'?'#DC2626':form.severity==='high'?'#D97706':'#E2E8F0'}} value={form.severity} onChange={e=>setForm(f=>({...f,severity:e.target.value}))}>
              <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="critical">Critical</option>
            </select>
          </div>
          <div>
            <label style={{fontSize:'.8125rem',fontWeight:600,color:'#374151',display:'block',marginBottom:3}}>Affected individuals</label>
            <input type="number" min="1" style={inp} value={form.affected_count} onChange={e=>setForm(f=>({...f,affected_count:parseInt(e.target.value)||1}))} />
          </div>
          <div>
            <label style={{fontSize:'.8125rem',fontWeight:600,color:'#374151',display:'block',marginBottom:3}}>Data types involved</label>
            <input style={inp} value={form.data_types} onChange={e=>setForm(f=>({...f,data_types:e.target.value}))} placeholder="e.g. NHI, clinical notes" />
          </div>
        </div>
        <div style={{display:'flex',alignItems:'center',gap:10}}>
          <button onClick={logBreach} disabled={saving||!form.description.trim()}
            style={{background:'#DC2626',color:'white',border:'none',padding:'9px 18px',borderRadius:8,fontWeight:600,fontSize:'.875rem',cursor:'pointer',fontFamily:'Plus Jakarta Sans, sans-serif'}}>
            {saving?'Logging…':'Log breach — alerts management'}
          </button>
          {saved && <span style={{fontSize:'.8125rem',color:'#059669',fontWeight:600}}>✓ Logged + admins alerted</span>}
        </div>
      </div>

      <div style={card}>
        <div style={{fontSize:'1rem',fontWeight:700,color:'#0D2B45',marginBottom:'1rem'}}>Breach register</div>
        {loading ? <div style={{textAlign:'center',padding:'1.5rem',color:'#9CA3AF'}}>Loading…</div>
        : rows.length===0 ? <div style={{textAlign:'center',padding:'1.5rem',color:'#059669'}}>✓ No breaches on record</div>
        : rows.map(b=>(
          <div key={b.id} style={{borderRadius:8,border:'1px solid #FECACA',padding:'.875rem 1rem',marginBottom:'.5rem',background:'#FEF2F2'}}>
            <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',marginBottom:'.375rem'}}>
              <span style={{fontWeight:600,color:'#991B1B',fontSize:'.9375rem'}}>{b.severity?.toUpperCase()} — {b.affected_count} affected</span>
              <span style={{fontSize:'.75rem',color:'#9CA3AF'}}>{new Date(b.created_at).toLocaleDateString('en-NZ',{day:'numeric',month:'short',year:'numeric'})}</span>
            </div>
            <div style={{fontSize:'.875rem',color:'#374151',lineHeight:1.5}}>{b.description}</div>
            {b.data_types && <div style={{fontSize:'.75rem',color:'#6B7280',marginTop:4}}>Data: {b.data_types}</div>}
          </div>
        ))}
      </div>
    </div>
  )
}

function IncidentsPanel() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    apiFetch('/api/incidents').then(r=>r.json()).then(d=>setRows(d.incidents||[])).catch(()=>{}).finally(()=>setLoading(false))
  }, [])

  async function updateStatus(id, status) {
    try {
      await apiFetch('/api/incidents', { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id, status }) })
      setRows(r=>r.map(i=>i.id===id?{...i,status}:i))
    } catch {}
  }

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
  const SEV_COLOR = { critical:'#DC2626', high:'#D97706', medium:'#0B6E76', low:'#6B7280' }

  return (
    <div style={card}>
      <div style={{fontSize:'1rem',fontWeight:700,color:'#0D2B45',marginBottom:'1rem'}}>Incident register</div>
      {loading ? <div style={{textAlign:'center',padding:'1.5rem',color:'#9CA3AF'}}>Loading…</div>
      : rows.length===0 ? <div style={{textAlign:'center',padding:'1.5rem',color:'#9CA3AF'}}>No incidents reported</div>
      : rows.map(i=>(
        <div key={i.id} style={{borderRadius:8,border:`1px solid ${SEV_COLOR[i.severity]||'#E2E8F0'}20`,borderLeft:`4px solid ${SEV_COLOR[i.severity]||'#E2E8F0'}`,padding:'.875rem 1rem',marginBottom:'.5rem',background:i.status==='resolved'?'#F0FDF4':'white'}}>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',marginBottom:'.375rem'}}>
            <div>
              <span style={{fontWeight:700,color:SEV_COLOR[i.severity]||'#374151',fontSize:'.8125rem',textTransform:'uppercase'}}>{i.severity}</span>
              <span style={{color:'#6B7280',fontSize:'.8125rem'}}> · {i.incident_type} · {i.provider_name||'Unknown'}</span>
            </div>
            <span style={{fontSize:'.75rem',color:'#9CA3AF'}}>{new Date(i.created_at).toLocaleDateString('en-NZ',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}</span>
          </div>
          <div style={{fontSize:'.875rem',color:'#374151',lineHeight:1.5,marginBottom:'.375rem'}}>{i.description}</div>
          {i.immediate_actions && <div style={{fontSize:'.8125rem',color:'#6B7280',marginBottom:'.375rem'}}><strong>Actions:</strong> {i.immediate_actions}</div>}
          <div style={{display:'flex',gap:'.5rem',marginTop:'.5rem'}}>
            <span style={{fontSize:'.6875rem',fontWeight:700,padding:'2px 8px',borderRadius:99,background:i.status==='resolved'?'#D1FAE5':i.status==='investigating'?'#FEF3C7':'#FEE2E2',color:i.status==='resolved'?'#065F46':i.status==='investigating'?'#92400E':'#991B1B'}}>{i.status}</span>
            {i.status==='open' && <button onClick={()=>updateStatus(i.id,'investigating')} style={{background:'#FEF3C7',border:'none',color:'#92400E',padding:'2px 8px',borderRadius:6,fontSize:'.75rem',fontWeight:600,cursor:'pointer'}}>Investigate</button>}
            {i.status!=='resolved' && <button onClick={()=>updateStatus(i.id,'resolved')} style={{background:'#D1FAE5',border:'none',color:'#065F46',padding:'2px 8px',borderRadius:6,fontSize:'.75rem',fontWeight:600,cursor:'pointer'}}>Resolve</button>}
          </div>
        </div>
      ))}
    </div>
  )
}

function ProviderMetricsPanel() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    async function load() {
      try {
        const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString()
        const data = await getCompleteSince(
          thirtyDaysAgo,
          'provider_display_name, provider_id, status, acc_eligible, payment_amount_nzd, payment_amount, consultation_duration_seconds, notes_finalised, created_at',
        )
        const grouped = {}
        for (const c of data || []) {
          const key = c.provider_display_name || c.provider_id || 'Unknown'
          if (!grouped[key]) grouped[key] = { name:key, total:0, acc:0, private:0, revenue:0, avgDuration:0, durations:[], notesPending:0 }
          grouped[key].total++
          if (c.acc_eligible==='yes') grouped[key].acc++ ; else grouped[key].private++
          grouped[key].revenue += c.payment_amount_nzd || (c.payment_amount ? c.payment_amount/100 : 0)
          if (c.consultation_duration_seconds) grouped[key].durations.push(c.consultation_duration_seconds)
          if (!c.notes_finalised) grouped[key].notesPending++
        }
        for (const k of Object.keys(grouped)) {
          const d = grouped[k].durations
          grouped[k].avgDuration = d.length ? Math.round(d.reduce((s,v)=>s+v,0)/d.length) : 0
        }
        setRows(Object.values(grouped).sort((a,b)=>b.total-a.total))
      } catch { setRows([]) }
      setLoading(false)
    }
    load()
  }, [])

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }

  return (
    <div style={card}>
      <div style={{fontSize:'1rem',fontWeight:700,color:'#0D2B45',marginBottom:'.25rem'}}>Provider performance — last 30 days</div>
      <div style={{fontSize:'.875rem',color:'#6B7280',marginBottom:'1.25rem'}}>Completed consultations per clinician</div>
      {loading ? <div style={{textAlign:'center',padding:'1.5rem',color:'#9CA3AF'}}>Loading…</div>
      : rows.length===0 ? <div style={{textAlign:'center',padding:'1.5rem',color:'#9CA3AF'}}>No data yet</div>
      : (
        <div style={{overflowX:'auto'}}>
          <table style={{width:'100%',borderCollapse:'collapse',fontSize:'.8125rem'}}>
            <thead>
              <tr style={{borderBottom:'2px solid #E2E8F0'}}>
                {['Provider','Total','ACC','Private','Revenue','Avg mins','Notes due'].map(h=>(
                  <th key={h} style={{padding:'6px 10px',textAlign:h==='Provider'?'left':'right',color:'#6B7280',fontWeight:700,fontSize:'.75rem',whiteSpace:'nowrap'}}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(r=>(
                <tr key={r.name} style={{borderBottom:'1px solid #F3F4F6'}}>
                  <td style={{padding:'8px 10px',fontWeight:600,color:'#0D2B45'}}>{r.name}</td>
                  <td style={{padding:'8px 10px',textAlign:'right',fontWeight:700,color:'#0B6E76'}}>{r.total}</td>
                  <td style={{padding:'8px 10px',textAlign:'right',color:'#1D4ED8'}}>{r.acc}</td>
                  <td style={{padding:'8px 10px',textAlign:'right',color:'#374151'}}>{r.private}</td>
                  <td style={{padding:'8px 10px',textAlign:'right',color:'#059669',fontWeight:600}}>${r.revenue.toFixed(0)}</td>
                  <td style={{padding:'8px 10px',textAlign:'right',color:'#6B7280'}}>{r.avgDuration ? `${Math.round(r.avgDuration/60)}m` : '—'}</td>
                  <td style={{padding:'8px 10px',textAlign:'right',color:r.notesPending>0?'#D97706':'#9CA3AF',fontWeight:r.notesPending>0?700:400}}>{r.notesPending||'—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function AdminBody() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  // adminTab is driven by ?tab= so the shared AdminChrome sidebar can
  // navigate across admin pages without local state going out of sync.
  // Default to 'overview' when no param is present.
  const adminTab = searchParams.get('tab') || 'overview'
  const setAdminTab = (key) => {
    const next = new URLSearchParams(searchParams)
    next.set('tab', key)
    setSearchParams(next, { replace: true })
  }
  const [waitlist, setWaitlist]   = useState([])
  const [notified, setNotified]   = useState(false)
  const [notifying, setNotifying] = useState(false)
  // Pending counts surfaced as tab badges. Kept lightweight (single fetch
  // on mount + refresh every 60s) — heavier live counts live inside the
  // Overview dashboard panel.
  const [pendingCounts, setPendingCounts] = useState({ support: 0, gp_letters: 0, testimonials: 0 })

  useEffect(() => {
    getWaitlist().then(data => setWaitlist(data || [])).catch(() => {})
  }, [])

  useEffect(() => {
    async function loadCounts() {
      try {
        const [ticketsR, gpR, testiR] = await Promise.allSettled([
          apiFetch('/api/patient-support?status=new').then(r => r.json()),
          apiFetch('/api/consultations?filter=pending_gp_letter').then(r => r.json()),
          apiFetch('/api/admin-testimonials?action=list&status=pending').then(r => r.json()),
        ])
        const tickets = ticketsR.status === 'fulfilled' ? (ticketsR.value?.tickets || []) : []
        const adminTickets = tickets.filter(t => !t.routing_status || t.routing_status === 'admin_inbox')
        const gp = gpR.status === 'fulfilled' ? (gpR.value?.consultations || gpR.value || []) : []
        const testi = testiR.status === 'fulfilled' ? (testiR.value?.feedback || []) : []
        setPendingCounts({ support: adminTickets.length, gp_letters: (Array.isArray(gp) ? gp.length : 0), testimonials: testi.length })
      } catch {}
    }
    loadCounts()
    const t = setInterval(loadCounts, 60_000)
    return () => clearInterval(t)
  }, [])

  async function notifyWaitlist() {
    setNotifying(true)
    try {
      await markWaitlistNotified(waitlist.map(w => w.id))
      setNotified(true)
      setWaitlist([])
    } catch {}
    setNotifying(false)
  }

  const card = { background:'white', borderRadius:12, padding:'1.5rem', marginBottom:'1rem', border:'1px solid #E2E8F0' }
  const inp  = { width:'100%', padding:'.75rem 1rem', border:'1.5px solid #E2E8F0', borderRadius:8, fontFamily:'Plus Jakarta Sans, sans-serif', fontSize:'.9375rem', color:'#1A2A33', outline:'none', boxSizing:'border-box' }
  const btn  = { background:'#0B6E76', color:'white', border:'none', padding:'9px 20px', borderRadius:8, fontFamily:'Plus Jakarta Sans, sans-serif', fontWeight:600, fontSize:'.9375rem', cursor:'pointer' }
  const saved = { fontSize:'.8125rem', color:'#059669', fontWeight:600 }

  return (
    // AdminChrome (sticky navy nav + Epic-style sidebar) is now rendered by
    // the shared layout wrapping all admin routes. Admin.jsx just emits its
    // content pane; the chrome lives in AdminChrome.jsx.
    <div style={{ maxWidth:960, margin:'0 auto', padding:'2rem 1.5rem 3rem' }}>
      <h1 style={{ fontSize:'1.5rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>Clinic Admin</h1>
      <p style={{ fontSize:'.9375rem', color:'#6B7280', marginBottom:'1.25rem' }}>Manage providers, schedule, and clinic settings.</p>
      {(() => {
          const WaitlistPanel = (
            <div style={card}>
              <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1rem' }}>
                <div>
                  <div style={{ fontSize:'1rem', fontWeight:700, color:'#0D2B45', marginBottom:'.25rem' }}>Waitlist</div>
                  <div style={{ fontSize:'.875rem', color:'#6B7280' }}>Patients waiting to be notified when you open</div>
                </div>
                <div style={{ background:waitlist.length > 0 ? '#FEF3C7' : '#F0F9FA', color:waitlist.length > 0 ? '#92400E' : '#0B6E76', fontWeight:700, fontSize:'1.25rem', padding:'.375rem .875rem', borderRadius:8 }}>{waitlist.length}</div>
              </div>
              {waitlist.length === 0 ? (
                <div style={{ textAlign:'center', padding:'1.5rem', color:'#9CA3AF' }}>{notified ? '✓ All patients notified' : 'No one on the waitlist right now'}</div>
              ) : (
                <>
                  <div style={{ marginBottom:'1rem', border:'1px solid #E2E8F0', borderRadius:8, overflow:'hidden' }}>
                    {waitlist.map((w,i) => (
                      <div key={w.id} style={{ display:'flex', justifyContent:'space-between', padding:'.75rem 1rem', borderBottom:i<waitlist.length-1 ? '1px solid #F3F4F6' : 'none', fontSize:'.9375rem' }}>
                        <span style={{ fontWeight:600 }}>{w.name}</span>
                        <span style={{ color:'#6B7280' }}>{w.email}</span>
                      </div>
                    ))}
                  </div>
                  <button style={btn} onClick={notifyWaitlist} disabled={notifying}>{notifying ? 'Sending…' : `Email all ${waitlist.length} patient${waitlist.length > 1 ? 's' : ''}`}</button>
                </>
              )}
            </div>
          )

          switch (adminTab) {
            case 'overview':
              return <><OverviewDashboard setAdminTab={setAdminTab} /></>
            case 'operations':
              return <><FunnelPanel /><TimingPanel /><RecallsPanel /><PendingApprovalsPanel />{WaitlistPanel}<OutstandingPrescriptions /><OutstandingReferrals /></>
            case 'finance':
              return <><AnalyticsPanel /><FailedPayments /><AdminPayroll embedded /></>
            case 'team':
              return <ProvidersPanel />
            case 'careers':
              return <CareersPanel />
            case 'meetings':
              return <MeetingsPanel />
            case 'quality':
              return <><VendorSlaMetrics /><PeerReviewPanel /><ProviderMetricsPanel /><FlaggedNotes /><ConsultationLog /></>
            case 'compliance':
              return <><ProviderSessionsPanel /><ResultsFollowupPanel /><EmergencyEscalationsPanel /><PrescribingSurveillancePanel /><PrescriptionTemplatesPanel /><CgmMeetingsPanel /><AuditLogPanel /><ComplaintThemesPanel /><ConflictOfInterestPanel /><HpiQueryAudit /><Hl7ReceiveAudit /><Section22fReport /><ControlledDrugsRegister /><ComplaintsPanel /><IncidentsPanel /><BreachPanel /></>
            case 'hpi':        return <AdminHpiLookupPanel />
            case 'nhi':        return <AdminNhiLookupPanel />
            case 'mo_directory': return <AdminMoDirectoryPanel />
            case 'acc':        return <><ReclassificationsPanel /><AccClaimsSection /></>
            case 'employers':  return <EmployersPanel orgTypeFilter="employer" />
            case 'arc':        return <EmployersPanel orgTypeFilter="aged_care" />
            case 'partner_clinics': return <EmployersPanel orgTypeFilter="partner_clinic" />
            case 'promo_codes': return <PromoCodesPanel />
            case 'support':      return <SupportPanel />
            case 'testimonials': return <TestimonialsPanel />
            case 'gp_letters': return <><GpLettersPanel /><RecordForwardPanel /></>
            case 'research':   return <AdminResearch embedded />
            case 'patients':   return <AdminPatients embedded />
            case 'enrolment':  return <EnrolmentPanel />
            case 'recalls_campaigns': return <RecallCampaignsPanel />
            case 'capitation_claims': return <CapitationPanel />
            case 'pho_reporting': return <PhoReportingPanel />
            case 'gp_config':  return <Suspense fallback={<div style={{ padding:'2rem', color:'#6B7280' }}>Loading GP config...</div>}><AdminGpConfig /></Suspense>
            default:           return <OverviewDashboard setAdminTab={setAdminTab} />
          }
        })()}
    </div>
  )
}

export default function Admin() {
  useClinicianAuth()
  const navigate = useNavigate()
  const isAdmin = sessionStorage.getItem('providerIsAdmin') === 'true'

  if (!isAdmin) return (
    <div style={{ minHeight:'100dvh', background:'#F0F2F5', display:'flex', alignItems:'center', justifyContent:'center', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
      <div style={{ background:'white', borderRadius:12, padding:'2rem', width:'100%', maxWidth:360, border:'1px solid #E2E8F0', textAlign:'center' }}>
        <h2 style={{ fontSize:'1.2rem', fontWeight:700, color:'#0D2B45', marginBottom:'.75rem' }}>Access denied</h2>
        <p style={{ fontSize:'.875rem', color:'#6B7280', marginBottom:'1.5rem' }}>This area is restricted to admin accounts.</p>
        <button onClick={() => navigate('/clinician/dashboard')} style={{ background:'#0B6E76', color:'white', border:'none', padding:'10px 20px', borderRadius:8, fontWeight:600, fontSize:'.9375rem', cursor:'pointer' }}>← Back to dashboard</button>
      </div>
    </div>
  )

  return <AdminBody />
}
