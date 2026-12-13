// SnapshotSummary — Epic "Patient Summary" equivalent for Tere GP-PMS.
//
// One-screen, print-ready one-pager: active problems, meds, allergies,
// last five encounters, overdue recalls, latest vitals. Lives on the
// ClinicianPatient chart; the integrator wires data in + the Download
// handler out. All data loading stays with the parent — this component
// is a pure render surface so ClinicianPatient.jsx owns the Supabase
// apiFetch cycle (it already loads most of these fields on mount).
//
// Server-side PDF export matches the on-screen bento layout 1:1 via
// api/_patient-snapshot-pdf.js (pdfkit, A4, watermarked per task #375).
//
// Design rules:
//   - Dense, Epic-style: small padding, readable at a glance
//   - Bento cards grouped by clinical domain (3 columns on desktop)
//   - "None recorded" rather than hiding empty sections — provider needs
//     to see absence as a clinical datum
//   - Deceased patients get a prominent red banner but chart stays visible
//   - No em-dashes anywhere (strict project rule)

import React from 'react'
import { formatDob, calculateAge } from '../../lib/dob'

const NAVY        = '#0D2B45'
const TEAL        = '#0B6E76'
const TEAL_LIGHT  = '#D4EEF0'
const SLATE_600   = '#4B5563'
const SLATE_500   = '#6B7280'
const SLATE_400   = '#9CA3AF'
const SLATE_200   = '#E5E7EB'
const SLATE_50    = '#F9FAFB'
const RED_600     = '#DC2626'
const RED_50      = '#FEF2F2'
const AMBER_700   = '#B45309'
const AMBER_50    = '#FFFBEB'
const FF          = 'Plus Jakarta Sans, sans-serif'

// NHI standardises as ABC-DEF-G (3-3-1). Tolerates missing / short input.
function formatNhi(nhi) {
  if (!nhi) return 'No NHI'
  const s = String(nhi).toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (s.length !== 7) return s || 'No NHI'
  return `${s.slice(0, 3)} ${s.slice(3, 6)} ${s.slice(6, 7)}`
}

function sexLabel(sex) {
  if (!sex) return ''
  const s = String(sex).toUpperCase()
  if (s === 'M' || s === 'MALE')   return 'M'
  if (s === 'F' || s === 'FEMALE') return 'F'
  return s
}

// Relative time in a provider-friendly short form. Falls back to the
// locale date when the delta is beyond the "N weeks ago" window.
function relativeTime(iso) {
  if (!iso) return ''
  const t = new Date(iso).getTime()
  if (isNaN(t)) return ''
  const ms = Date.now() - t
  const min = Math.round(ms / 60000)
  if (min < 1)   return 'just now'
  if (min < 60)  return `${min} min ago`
  const hr = Math.round(min / 60)
  if (hr < 24)   return `${hr} hr ago`
  const d = Math.round(hr / 24)
  if (d < 14)    return `${d} day${d === 1 ? '' : 's'} ago`
  const w = Math.round(d / 7)
  if (w < 9)     return `${w} wk${w === 1 ? '' : 's'} ago`
  return new Date(iso).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })
}

function absTime(iso) {
  if (!iso) return ''
  try { return new Date(iso).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland' }) } catch { return '' }
}

const severityBadgeStyle = (sev) => {
  const s = String(sev || '').toLowerCase()
  if (s === 'severe' || s === 'anaphylaxis' || s === 'life-threatening') {
    return { background: RED_50, color: RED_600, border: `1px solid ${RED_600}` }
  }
  if (s === 'moderate') {
    return { background: AMBER_50, color: AMBER_700, border: `1px solid ${AMBER_700}` }
  }
  return { background: SLATE_50, color: SLATE_600, border: `1px solid ${SLATE_200}` }
}

// ── primitives ────────────────────────────────────────────────────────

function BentoCard({ title, count, children, tone = 'default' }) {
  const headerBg = tone === 'warn' ? RED_600 : TEAL
  return (
    <div style={{
      background: 'white',
      borderRadius: 10,
      border: `1px solid ${SLATE_200}`,
      overflow: 'hidden',
      display: 'flex',
      flexDirection: 'column',
      fontFamily: FF,
    }}>
      <div style={{
        background: headerBg,
        color: 'white',
        padding: '6px 12px',
        fontSize: '.6875rem',
        fontWeight: 700,
        letterSpacing: '.06em',
        textTransform: 'uppercase',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
      }}>
        <span>{title}</span>
        {typeof count === 'number' && (
          <span style={{
            background: 'rgba(255,255,255,.22)',
            borderRadius: 10,
            padding: '0 8px',
            fontSize: '.6875rem',
            fontWeight: 700,
          }}>{count}</span>
        )}
      </div>
      <div style={{ padding: '10px 12px', fontSize: '.8125rem', color: NAVY }}>
        {children}
      </div>
    </div>
  )
}

function EmptyLine({ text = 'None recorded' }) {
  return <div style={{ color: SLATE_500, fontStyle: 'italic', fontSize: '.8125rem' }}>{text}</div>
}

function Row({ children, dense = false }) {
  return (
    <div style={{
      padding: dense ? '4px 0' : '6px 0',
      borderBottom: `1px solid ${SLATE_200}`,
      display: 'flex',
      flexDirection: 'column',
      gap: 2,
    }}>
      {children}
    </div>
  )
}

// ── sections ──────────────────────────────────────────────────────────

function ProblemsCard({ conditions }) {
  if (!conditions?.length) {
    return <BentoCard title="Active Problems" count={0}><EmptyLine /></BentoCard>
  }
  return (
    <BentoCard title="Active Problems" count={conditions.length}>
      {conditions.map((c, i) => (
        <Row key={c.code || c.name || i} dense>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
            <strong style={{ color: NAVY, fontWeight: 600 }}>{c.name || c.condition || 'Unknown'}</strong>
            {c.code && <span style={{ color: SLATE_500, fontSize: '.6875rem' }}>{c.code}</span>}
          </div>
          {(c.onset_date || c.severity) && (
            <div style={{ color: SLATE_500, fontSize: '.6875rem' }}>
              {c.onset_date ? `Onset ${formatDob(c.onset_date)}` : ''}
              {c.onset_date && c.severity ? ' · ' : ''}
              {c.severity || ''}
            </div>
          )}
        </Row>
      ))}
    </BentoCard>
  )
}

function MedicationsCard({ medications }) {
  if (!medications?.length) {
    return <BentoCard title="Active Medications" count={0}><EmptyLine /></BentoCard>
  }
  return (
    <BentoCard title="Active Medications" count={medications.length}>
      {medications.map((m, i) => (
        <Row key={m.name || m.drug || i} dense>
          <strong style={{ color: NAVY, fontWeight: 600 }}>{m.name || m.drug || 'Unknown'}</strong>
          <div style={{ color: SLATE_600, fontSize: '.6875rem' }}>
            {[m.dose, m.frequency].filter(Boolean).join(' · ') || 'No dose recorded'}
          </div>
          {m.started_at && (
            <div style={{ color: SLATE_500, fontSize: '.6875rem' }}>Started {formatDob(m.started_at)}</div>
          )}
        </Row>
      ))}
    </BentoCard>
  )
}

function AllergiesCard({ allergies }) {
  if (!allergies?.length) {
    return <BentoCard title="Allergies" count={0}><EmptyLine text="No known allergies recorded" /></BentoCard>
  }
  // Promote any severe allergy to a warn-toned header so it reads at a glance.
  const hasSevere = allergies.some(a => /severe|anaphylaxis|life/i.test(String(a.severity || '')))
  return (
    <BentoCard title="Allergies" count={allergies.length} tone={hasSevere ? 'warn' : 'default'}>
      {allergies.map((a, i) => (
        <Row key={a.name || a.allergen || i} dense>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' }}>
            <strong style={{ color: NAVY, fontWeight: 600 }}>{a.name || a.allergen || 'Unknown'}</strong>
            {a.severity && (
              <span style={{
                ...severityBadgeStyle(a.severity),
                borderRadius: 10,
                padding: '1px 8px',
                fontSize: '.625rem',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '.04em',
              }}>{a.severity}</span>
            )}
          </div>
          {a.reaction && <div style={{ color: SLATE_600, fontSize: '.6875rem' }}>{a.reaction}</div>}
        </Row>
      ))}
    </BentoCard>
  )
}

function VitalsCard({ vitals }) {
  if (!vitals || !vitals.captured_at) {
    return <BentoCard title="Latest Vitals"><EmptyLine text="No vitals recorded" /></BentoCard>
  }
  const bp = (vitals.bp_sys && vitals.bp_dia) ? `${vitals.bp_sys}/${vitals.bp_dia}` : null
  const cells = [
    { k: 'HR',   v: vitals.hr != null   ? `${vitals.hr} bpm` : null },
    { k: 'BP',   v: bp ? `${bp} mmHg` : null },
    { k: 'SpO2', v: vitals.spo2 != null ? `${vitals.spo2}%`  : null },
    { k: 'Temp', v: vitals.temp != null ? `${vitals.temp} °C`: null },
    { k: 'BMI',  v: vitals.bmi  != null ? String(vitals.bmi) : null },
  ].filter(c => c.v)
  return (
    <BentoCard title="Latest Vitals">
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '6px 10px' }}>
        {cells.length === 0 && <EmptyLine text="No vitals recorded" />}
        {cells.map(c => (
          <div key={c.k}>
            <div style={{ color: SLATE_500, fontSize: '.625rem', textTransform: 'uppercase', letterSpacing: '.04em' }}>{c.k}</div>
            <div style={{ color: NAVY, fontWeight: 600, fontSize: '.9375rem' }}>{c.v}</div>
          </div>
        ))}
      </div>
      <div
        style={{ color: SLATE_500, fontSize: '.6875rem', marginTop: 8, borderTop: `1px solid ${SLATE_200}`, paddingTop: 6 }}
        title={absTime(vitals.captured_at)}
      >
        {relativeTime(vitals.captured_at)}
      </div>
    </BentoCard>
  )
}

function EncountersCard({ encounters }) {
  if (!encounters?.length) {
    return <BentoCard title="Recent Encounters" count={0}><EmptyLine /></BentoCard>
  }
  return (
    <BentoCard title="Recent Encounters" count={encounters.length}>
      {encounters.slice(0, 5).map((e, i) => (
        <Row key={e.id || i} dense>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
            <strong style={{ color: NAVY, fontWeight: 600 }}>
              {e.chief_complaint || 'Encounter'}
            </strong>
            <span style={{ color: SLATE_500, fontSize: '.6875rem', whiteSpace: 'nowrap' }} title={absTime(e.created_at)}>
              {relativeTime(e.created_at)}
            </span>
          </div>
          <div style={{ color: SLATE_500, fontSize: '.6875rem' }}>
            {[e.provider_name, e.disposition].filter(Boolean).join(' · ')}
          </div>
        </Row>
      ))}
    </BentoCard>
  )
}

function RecallsCard({ recalls }) {
  if (!recalls?.length) {
    return <BentoCard title="Overdue Recalls" count={0}><EmptyLine text="No overdue recalls" /></BentoCard>
  }
  return (
    <BentoCard title="Overdue Recalls" count={recalls.length} tone="warn">
      {recalls.map((r, i) => (
        <Row key={(r.template_name || '') + i} dense>
          <strong style={{ color: NAVY, fontWeight: 600 }}>{r.template_name || 'Recall'}</strong>
          <div style={{ color: AMBER_700, fontSize: '.6875rem', fontWeight: 600 }}>
            {typeof r.days_overdue === 'number'
              ? `${r.days_overdue} day${r.days_overdue === 1 ? '' : 's'} overdue`
              : (r.due_at ? `Due ${formatDob(r.due_at)}` : 'Overdue')}
          </div>
        </Row>
      ))}
    </BentoCard>
  )
}

// ── main ──────────────────────────────────────────────────────────────

export default function SnapshotSummary({
  patient,
  activeAllergies,
  activeConditions,
  activeMedications,
  recentEncounters,
  overdueRecalls,
  latestVitals,
  onDownloadPdf,
}) {
  const p = patient || {}
  const age = p.dob ? calculateAge(p.dob) : null
  const fullName = [p.first_name, p.last_name].filter(Boolean).join(' ') || 'Unknown patient'
  const now = new Date()

  return (
    <div style={{ fontFamily: FF, color: NAVY }}>
      {/* Deceased banner — prominent, but chart content still renders */}
      {p.deceased && (
        <div style={{
          background: RED_50,
          border: `2px solid ${RED_600}`,
          color: RED_600,
          borderRadius: 10,
          padding: '10px 14px',
          marginBottom: 10,
          fontWeight: 700,
          fontSize: '.875rem',
          letterSpacing: '.02em',
        }}>
          DECEASED — do not attempt contact. Snapshot provided for records continuity only.
        </div>
      )}

      {/* Header bar: identity + Snapshot label + Download */}
      <div style={{
        background: 'linear-gradient(90deg, ' + TEAL + ' 0%, ' + NAVY + ' 100%)',
        color: 'white',
        padding: '12px 16px',
        borderRadius: 10,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 12,
        marginBottom: 12,
      }}>
        <div>
          <div style={{ fontSize: '.6875rem', textTransform: 'uppercase', letterSpacing: '.08em', opacity: .85 }}>
            Snapshot · Patient Summary
          </div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: 2 }}>
            {fullName}
            {age != null && <span style={{ fontWeight: 400, opacity: .9 }}> · {age} y</span>}
            {sexLabel(p.sex) && <span style={{ fontWeight: 400, opacity: .9 }}> · {sexLabel(p.sex)}</span>}
          </div>
          <div style={{ fontSize: '.75rem', opacity: .85, marginTop: 2 }}>
            NHI {formatNhi(p.nhi)}
            {p.dob && <span> · DOB {formatDob(p.dob)}</span>}
          </div>
        </div>
        <button
          type="button"
          onClick={onDownloadPdf}
          style={{
            background: 'white',
            color: TEAL,
            border: 'none',
            borderRadius: 8,
            padding: '8px 16px',
            fontWeight: 700,
            fontSize: '.8125rem',
            cursor: 'pointer',
            fontFamily: FF,
            boxShadow: '0 1px 2px rgba(0,0,0,.08)',
          }}
          aria-label="Download Snapshot PDF"
        >
          Download PDF
        </button>
      </div>

      {/* Secondary identity row — contact + GP + pharmacy (small type) */}
      <div style={{
        background: TEAL_LIGHT,
        borderRadius: 8,
        padding: '8px 12px',
        marginBottom: 12,
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
        gap: 8,
        fontSize: '.75rem',
      }}>
        <div>
          <div style={{ color: SLATE_500, fontSize: '.625rem', textTransform: 'uppercase' }}>Contact</div>
          <div>{p.phone || 'No phone'}</div>
          <div style={{ color: SLATE_600 }}>{p.email || 'No email'}</div>
        </div>
        <div>
          <div style={{ color: SLATE_500, fontSize: '.625rem', textTransform: 'uppercase' }}>Location</div>
          <div>{p.patient_location || 'Unknown'}</div>
        </div>
        <div>
          <div style={{ color: SLATE_500, fontSize: '.625rem', textTransform: 'uppercase' }}>GP</div>
          <div>{p.gp_name || 'Not enrolled'}</div>
          <div style={{ color: SLATE_600 }}>{p.gp_email || ''}</div>
        </div>
        <div>
          <div style={{ color: SLATE_500, fontSize: '.625rem', textTransform: 'uppercase' }}>Pharmacy</div>
          <div>{p.pharmacy || 'Not nominated'}</div>
        </div>
      </div>

      {/* Three bento columns */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
        gap: 10,
      }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <ProblemsCard conditions={activeConditions} />
          <MedicationsCard medications={activeMedications} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <AllergiesCard allergies={activeAllergies} />
          <VitalsCard vitals={latestVitals} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <EncountersCard encounters={recentEncounters} />
          <RecallsCard recalls={overdueRecalls} />
        </div>
      </div>

      {/* Footer */}
      <div style={{
        marginTop: 12,
        paddingTop: 8,
        borderTop: `1px solid ${SLATE_200}`,
        display: 'flex',
        justifyContent: 'space-between',
        gap: 8,
        flexWrap: 'wrap',
        color: SLATE_400,
        fontSize: '.6875rem',
      }}>
        <span>Tere Health · Snapshot generated {now.toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland' })}</span>
        <span>For clinical handover and pre-consult review. Not a complete record.</span>
      </div>
    </div>
  )
}
