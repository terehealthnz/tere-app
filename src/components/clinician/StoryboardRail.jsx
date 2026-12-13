// StoryboardRail — Epic-style persistent patient-context sidebar for
// ClinicianPatient.jsx. Keeps patient identity + critical clinical flags
// visible while the provider scrolls notes / meds / history. Mirrors the
// Epic "Storyboard" rail but tuned for Tere's data shapes
// (patient_allergens / patient_medications / patient_conditions) and NZ
// conventions (NHI block, DOB in local NZ format, teal/navy palette).
//
// This file is standalone + reusable — the integrator wires it into
// ClinicianPatient.jsx. Never touches other components. Never crashes on
// null/undefined props: every section degrades to an empty-state line.
//
// Mobile: on < 768px the rail flattens to a horizontal top bar with a
// collapse toggle. Parent owns the `collapsed` flag so route changes don't
// re-collapse mid-consult.

import React from 'react'
import { formatDob, calculateAge } from '../../lib/dob'

const NAVY        = '#0D2B45'
const TEAL        = '#0B6E76'
const TEAL_LIGHT  = '#D4EEF0'
const GREY        = '#64748B'
const GREY_LIGHT  = '#9CA3AF'
const BORDER      = '#E2E8F0'
const DIVIDER     = '#F1F5F9'
const RED         = '#991B1B'
const RED_BG      = '#FEF2F2'
const RED_BORDER  = '#FECACA'
const AMBER       = '#92400E'
const AMBER_BG    = '#FEF3C7'
const FF          = 'Plus Jakarta Sans, sans-serif'

// ─── helpers ────────────────────────────────────────────────────────────

function safeString(v) {
  if (v == null) return ''
  return String(v).trim()
}

function initialsOf(first, last) {
  const f = safeString(first)
  const l = safeString(last)
  const a = f ? f[0].toUpperCase() : ''
  const b = l ? l[0].toUpperCase() : ''
  return (a + b) || '?'
}

// Age calc with guards. calculateAge already returns null for unparseable
// strings — here we also clamp future / implausible DOBs so the rail never
// shows "-3 yr" or "214 yr" when triage data is malformed.
function safeAge(dob) {
  const age = calculateAge(dob)
  if (age == null) return null
  if (age < 0) return null
  if (age > 120) return null
  return age
}

function formatRelative(iso) {
  if (!iso) return null
  const d = new Date(iso)
  if (isNaN(d)) return null
  const now = Date.now()
  const diffMs = now - d.getTime()
  if (diffMs < 0) return 'just now'
  const sec = Math.floor(diffMs / 1000)
  if (sec < 60)       return `${sec}s ago`
  const min = Math.floor(sec / 60)
  if (min < 60)       return `${min} min ago`
  const hr = Math.floor(min / 60)
  if (hr < 24)        return `${hr}h ago`
  const day = Math.floor(hr / 24)
  if (day < 7)        return `${day}d ago`
  if (day < 30)       return `${Math.floor(day / 7)}w ago`
  if (day < 365)      return `${Math.floor(day / 30)} mo ago`
  return `${Math.floor(day / 365)}y ago`
}

// Severity bucket → pill colours. Accepts the patient_allergens enum
// (mild / moderate / severe / life_threatening) AND a looser free-text
// 'anaphylaxis' / 'major' shape in case the caller is passing data from
// legacy free-text allergies column. Falls through to grey.
function severityPalette(sev) {
  const s = safeString(sev).toLowerCase()
  if (['life_threatening', 'life-threatening', 'anaphylaxis', 'severe', 'major'].includes(s)) {
    return { bg: RED_BG, fg: RED, border: RED_BORDER }
  }
  if (['moderate', 'mod'].includes(s)) {
    return { bg: AMBER_BG, fg: AMBER, border: '#FCD34D' }
  }
  return { bg: '#F3F4F6', fg: '#4B5563', border: '#E5E7EB' }
}

// ─── primitives ─────────────────────────────────────────────────────────

const sectionHeadingStyle = {
  margin: 0,
  fontSize: '.6875rem',
  fontWeight: 800,
  color: TEAL,
  textTransform: 'uppercase',
  letterSpacing: '.06em',
  marginBottom: 6,
}

function Section({ title, onClick, children, danger = false }) {
  const [hover, setHover] = React.useState(false)
  const clickable = typeof onClick === 'function'
  return (
    <div
      onClick={clickable ? onClick : undefined}
      onMouseEnter={clickable ? () => setHover(true) : undefined}
      onMouseLeave={clickable ? () => setHover(false) : undefined}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick() } } : undefined}
      style={{
        padding: '.75rem .875rem',
        borderTop: `1px solid ${DIVIDER}`,
        cursor: clickable ? 'pointer' : 'default',
        background: danger
          ? RED_BG
          : (clickable && hover ? TEAL_LIGHT : 'transparent'),
        transition: 'background 120ms ease',
        outline: 'none',
      }}
    >
      {title && (
        <h4 style={{ ...sectionHeadingStyle, color: danger ? RED : TEAL }}>{title}</h4>
      )}
      {children}
    </div>
  )
}

function EmptyLine({ children }) {
  return (
    <div style={{ fontSize: '.75rem', color: GREY_LIGHT, fontStyle: 'italic' }}>
      {children}
    </div>
  )
}

// ─── header ─────────────────────────────────────────────────────────────

function Header({ patient, onToggleCollapsed, collapsed, isMobile }) {
  const first = safeString(patient?.first_name)
  const last  = safeString(patient?.last_name)
  const name  = [first, last].filter(Boolean).join(' ') || 'Unknown patient'
  const initials = initialsOf(first, last)
  const age  = safeAge(patient?.dob)
  const sex  = safeString(patient?.sex)
  const sub  = [age != null ? `${age} yr` : null, sex || null].filter(Boolean).join(' · ')

  return (
    <div style={{
      padding: '.875rem .875rem .75rem .875rem',
      display: 'flex',
      alignItems: 'center',
      gap: 12,
      background: NAVY,
      color: 'white',
    }}>
      <div style={{
        flexShrink: 0,
        width: 42, height: 42, borderRadius: '50%',
        background: TEAL,
        color: 'white',
        fontWeight: 800,
        fontSize: '.9375rem',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        letterSpacing: '.02em',
      }}>
        {initials}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{
          fontSize: '.9375rem',
          fontWeight: 700,
          lineHeight: 1.2,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}>
          {name}
        </div>
        {sub && (
          <div style={{
            fontSize: '.75rem',
            color: 'rgba(255,255,255,.75)',
            marginTop: 2,
          }}>
            {sub}
          </div>
        )}
      </div>
      {isMobile && typeof onToggleCollapsed === 'function' && (
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label={collapsed ? 'Expand patient context' : 'Collapse patient context'}
          aria-expanded={!collapsed}
          style={{
            background: 'rgba(255,255,255,.1)',
            border: 'none',
            color: 'white',
            width: 32, height: 32,
            borderRadius: 6,
            cursor: 'pointer',
            fontSize: '1rem',
            lineHeight: 1,
            flexShrink: 0,
          }}
        >
          {collapsed ? '☰' : '×'}
        </button>
      )}
    </div>
  )
}

// ─── sections ───────────────────────────────────────────────────────────

function Identifiers({ patient }) {
  const nhi   = safeString(patient?.nhi).toUpperCase()
  const dob   = patient?.dob ? formatDob(patient.dob) : ''
  const phone = safeString(patient?.phone)
  const email = safeString(patient?.email)
  return (
    <Section title="Identifiers">
      {nhi ? (
        <div style={{
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: '1.0625rem',
          fontWeight: 700,
          color: NAVY,
          letterSpacing: '.04em',
          marginBottom: 6,
        }}>
          {nhi}
        </div>
      ) : (
        <EmptyLine>No NHI on file</EmptyLine>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: '.75rem', color: NAVY }}>
        {dob && <div><span style={{ color: GREY_LIGHT }}>DOB </span>{dob}</div>}
        {phone && <div><span style={{ color: GREY_LIGHT }}>Ph </span>{phone}</div>}
        {email && (
          <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            <span style={{ color: GREY_LIGHT }}>Email </span>{email}
          </div>
        )}
      </div>
    </Section>
  )
}

// Red "critical flags" card — only rendered when something exists.
function CriticalFlags({ patient, activeAllergies, activeConditions, flags, onNavigate }) {
  const items = []
  if (patient?.deceased || flags?.deceased) {
    items.push({ key: 'deceased', label: 'DECEASED', tone: 'strong' })
  }
  const highRiskConditions = (activeConditions || []).filter(c => {
    const s = safeString(c?.severity).toLowerCase()
    return s === 'severe' || s === 'high' || s === 'critical'
  })
  if (highRiskConditions.length > 0) {
    items.push({ key: 'high_risk', label: `${highRiskConditions.length} high-risk condition${highRiskConditions.length === 1 ? '' : 's'}`, tone: 'normal' })
  }
  const severeAllergies = (activeAllergies || []).filter(a => {
    const s = safeString(a?.severity).toLowerCase()
    return ['severe', 'life_threatening', 'life-threatening', 'anaphylaxis', 'major'].includes(s)
  })
  if (severeAllergies.length > 0) {
    items.push({ key: 'severe_allergy', label: `${severeAllergies.length} severe allerg${severeAllergies.length === 1 ? 'y' : 'ies'}`, tone: 'normal' })
  }
  if (flags?.high_risk) {
    items.push({ key: 'flag_high_risk', label: 'High-risk patient', tone: 'normal' })
  }
  if (flags?.no_show_risk) {
    items.push({ key: 'no_show', label: 'No-show risk', tone: 'normal' })
  }
  // Allow arbitrary truthy flags to surface so callers can light up new
  // signals without touching this file.
  if (flags) {
    for (const [k, v] of Object.entries(flags)) {
      if (['deceased', 'high_risk', 'no_show_risk'].includes(k)) continue
      if (!v) continue
      items.push({ key: k, label: String(k).replace(/_/g, ' '), tone: 'normal' })
    }
  }

  if (items.length === 0) return null

  return (
    <Section title="Critical flags" danger onClick={onNavigate ? () => onNavigate('allergies') : undefined}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {items.map(it => (
          <div
            key={it.key}
            style={{
              fontSize: it.tone === 'strong' ? '.8125rem' : '.75rem',
              fontWeight: it.tone === 'strong' ? 800 : 700,
              color: RED,
              textTransform: it.tone === 'strong' ? 'uppercase' : 'none',
              letterSpacing: it.tone === 'strong' ? '.04em' : 'normal',
            }}
          >
            {it.label}
          </div>
        ))}
      </div>
    </Section>
  )
}

function Allergies({ allergies, onNavigate }) {
  const list = allergies || []
  return (
    <Section title="Allergies" onClick={onNavigate ? () => onNavigate('allergies') : undefined}>
      {list.length === 0 ? (
        <EmptyLine>No known allergies</EmptyLine>
      ) : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {list.map((a, i) => {
            const pal = severityPalette(a?.severity)
            const name = safeString(a?.name) || 'Unspecified'
            return (
              <span
                key={`${name}-${i}`}
                title={a?.severity ? `${name} · ${a.severity}` : name}
                style={{
                  background: pal.bg,
                  color: pal.fg,
                  border: `1px solid ${pal.border}`,
                  borderRadius: 999,
                  padding: '2px 8px',
                  fontSize: '.6875rem',
                  fontWeight: 700,
                  whiteSpace: 'nowrap',
                }}
              >
                {name}
              </span>
            )
          })}
        </div>
      )}
    </Section>
  )
}

function Conditions({ conditions, onNavigate }) {
  const list = conditions || []
  return (
    <Section title="Active conditions" onClick={onNavigate ? () => onNavigate('conditions') : undefined}>
      {list.length === 0 ? (
        <EmptyLine>No active conditions</EmptyLine>
      ) : (
        <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 4 }}>
          {list.slice(0, 6).map((c, i) => {
            const code = safeString(c?.code)
            const name = safeString(c?.name) || 'Unspecified'
            return (
              <li key={`${code}-${name}-${i}`} style={{ fontSize: '.75rem', color: NAVY, lineHeight: 1.35, display: 'flex', gap: 6 }}>
                {code && (
                  <span style={{
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    color: GREY,
                    fontSize: '.6875rem',
                    flexShrink: 0,
                  }}>{code}</span>
                )}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</span>
              </li>
            )
          })}
          {list.length > 6 && (
            <li style={{ fontSize: '.6875rem', color: GREY, fontStyle: 'italic' }}>+ {list.length - 6} more</li>
          )}
        </ul>
      )}
    </Section>
  )
}

function Medications({ medications, onNavigate }) {
  const list = medications || []
  return (
    <Section title="Active medications" onClick={onNavigate ? () => onNavigate('medications') : undefined}>
      {list.length === 0 ? (
        <EmptyLine>No active medications</EmptyLine>
      ) : (
        <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 4 }}>
          {list.slice(0, 6).map((m, i) => {
            const name = safeString(m?.name) || 'Unspecified'
            const dose = safeString(m?.dose)
            const freq = safeString(m?.frequency)
            const detail = [dose, freq].filter(Boolean).join(' · ')
            return (
              <li key={`${name}-${i}`} style={{ fontSize: '.75rem', color: NAVY, lineHeight: 1.35 }}>
                <span style={{ fontWeight: 600 }}>{name}</span>
                {detail && <span style={{ color: GREY }}> {detail}</span>}
              </li>
            )
          })}
          {list.length > 6 && (
            <li style={{ fontSize: '.6875rem', color: GREY, fontStyle: 'italic' }}>+ {list.length - 6} more</li>
          )}
        </ul>
      )}
    </Section>
  )
}

function VitalCell({ label, value, unit }) {
  return (
    <div style={{
      background: '#F8FAFC',
      border: `1px solid ${BORDER}`,
      borderRadius: 8,
      padding: '.4rem .5rem',
      minWidth: 0,
    }}>
      <div style={{ fontSize: '.5625rem', fontWeight: 700, color: GREY_LIGHT, textTransform: 'uppercase', letterSpacing: '.06em' }}>{label}</div>
      <div style={{
        fontSize: '.875rem',
        fontWeight: 700,
        color: value == null ? GREY_LIGHT : NAVY,
        fontVariantNumeric: 'tabular-nums',
        lineHeight: 1.1,
        marginTop: 2,
      }}>
        {value == null ? '—' : <>{value}<span style={{ fontSize: '.625rem', fontWeight: 500, color: GREY, marginLeft: 2 }}>{unit}</span></>}
      </div>
    </div>
  )
}

function Vitals({ vitals, onNavigate }) {
  const v = vitals || {}
  const hr    = v.hr != null ? Math.round(v.hr) : null
  const spo2  = v.spo2 != null ? Math.round(v.spo2) : null
  const temp  = v.temp != null ? (Math.round(v.temp * 10) / 10).toFixed(1) : null
  const bp    = (v.bp_sys != null && v.bp_dia != null) ? `${Math.round(v.bp_sys)}/${Math.round(v.bp_dia)}` : null
  const captured = formatRelative(v.captured_at)
  const anyValue = hr != null || spo2 != null || temp != null || bp != null
  return (
    <Section title="Latest vitals" onClick={onNavigate ? () => onNavigate('vitals') : undefined}>
      {!anyValue ? (
        <EmptyLine>No vitals captured yet</EmptyLine>
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
            <VitalCell label="HR"   value={hr}   unit="bpm" />
            <VitalCell label="BP"   value={bp}   unit="mmHg" />
            <VitalCell label="SpO2" value={spo2} unit="%" />
            <VitalCell label="Temp" value={temp} unit="°C" />
          </div>
          <div style={{ marginTop: 6, fontSize: '.625rem', color: GREY_LIGHT }}>
            as of {captured || 'unknown'}
          </div>
        </>
      )}
    </Section>
  )
}

function GpPharmacy({ patient }) {
  const gp       = safeString(patient?.gp_name)
  const gpEmail  = safeString(patient?.gp_email)
  const pharmacy = safeString(patient?.pharmacy)
  return (
    <Section title="GP & pharmacy">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: '.75rem', color: NAVY }}>
        <div>
          <span style={{ color: GREY_LIGHT }}>GP </span>
          {gp ? gp : <span style={{ fontStyle: 'italic', color: GREY_LIGHT }}>Not enrolled</span>}
          {gpEmail && (
            <div style={{
              fontSize: '.6875rem',
              color: GREY,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}>
              {gpEmail}
            </div>
          )}
        </div>
        <div>
          <span style={{ color: GREY_LIGHT }}>Pharmacy </span>
          {pharmacy ? pharmacy : <span style={{ fontStyle: 'italic', color: GREY_LIGHT }}>Not set</span>}
        </div>
      </div>
    </Section>
  )
}

function Recalls({ recallsOverdue, onNavigate }) {
  const n = Number(recallsOverdue) || 0
  return (
    <Section title="Recalls" onClick={onNavigate ? () => onNavigate('recalls') : undefined}>
      {n === 0 ? (
        <EmptyLine>No overdue recalls</EmptyLine>
      ) : (
        <div style={{
          fontSize: '.8125rem',
          fontWeight: 700,
          color: AMBER,
        }}>
          {n} overdue recall{n === 1 ? '' : 's'}
        </div>
      )}
    </Section>
  )
}

function LastSeen({ latestConsultationAt, onNavigate }) {
  const rel = formatRelative(latestConsultationAt)
  return (
    <Section title="Last consult" onClick={onNavigate ? () => onNavigate('encounters') : undefined}>
      {!rel ? (
        <EmptyLine>No prior consults on file</EmptyLine>
      ) : (
        <div style={{ fontSize: '.75rem', color: NAVY }}>{rel}</div>
      )}
    </Section>
  )
}

// ─── layout ─────────────────────────────────────────────────────────────

// Small hook to detect mobile without pulling in external libs. Listens on
// a single matchMedia subscription and tears down on unmount.
function useIsMobile() {
  const [mobile, setMobile] = React.useState(() => {
    if (typeof window === 'undefined') return false
    return window.matchMedia('(max-width: 767px)').matches
  })
  React.useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const mq = window.matchMedia('(max-width: 767px)')
    const handler = (e) => setMobile(e.matches)
    if (mq.addEventListener) mq.addEventListener('change', handler)
    else mq.addListener(handler)
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', handler)
      else mq.removeListener(handler)
    }
  }, [])
  return mobile
}

export default function StoryboardRail({
  patient = null,
  activeAllergies = [],
  activeMedications = [],
  activeConditions = [],
  latestVitals = null,
  latestConsultationAt = null,
  recallsOverdue = 0,
  flags = null,
  onNavigate = null,
  collapsed = false,
  onToggleCollapsed = null,
}) {
  const isMobile = useIsMobile()

  // On mobile when collapsed, render just a compact strip with the
  // patient's name + an expand toggle. The provider taps to re-open the
  // full rail. Desktop ignores the collapsed flag entirely.
  if (isMobile && collapsed) {
    const name = [safeString(patient?.first_name), safeString(patient?.last_name)].filter(Boolean).join(' ') || 'Patient'
    const nhi  = safeString(patient?.nhi).toUpperCase()
    return (
      <div style={{
        position: 'sticky',
        top: 0,
        zIndex: 20,
        width: '100%',
        background: NAVY,
        color: 'white',
        fontFamily: FF,
        padding: '.5rem .75rem',
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        borderBottom: `1px solid ${BORDER}`,
      }}>
        <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
          <div style={{ fontWeight: 700, fontSize: '.875rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {name}
          </div>
          {nhi && (
            <div style={{
              fontSize: '.6875rem',
              color: 'rgba(255,255,255,.7)',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              letterSpacing: '.04em',
            }}>
              {nhi}
            </div>
          )}
        </div>
        {typeof onToggleCollapsed === 'function' && (
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-label="Expand patient context"
            aria-expanded={false}
            style={{
              background: 'rgba(255,255,255,.1)',
              border: 'none',
              color: 'white',
              padding: '6px 10px',
              borderRadius: 6,
              cursor: 'pointer',
              fontSize: '.75rem',
              fontWeight: 600,
            }}
          >
            ☰ Context
          </button>
        )}
      </div>
    )
  }

  // Layout shell. Desktop: fixed 280px left rail that follows scroll.
  // Mobile: full-width horizontal top bar (sticky). The sections render
  // the same regardless of layout — only the outer container differs.
  const containerStyle = isMobile ? {
    position: 'sticky',
    top: 0,
    zIndex: 20,
    width: '100%',
    background: 'white',
    borderBottom: `1px solid ${BORDER}`,
    boxShadow: '0 2px 10px rgba(13,43,69,.04)',
    fontFamily: FF,
    color: NAVY,
    maxHeight: '60vh',
    overflowY: 'auto',
  } : {
    position: 'sticky',
    top: 0,
    alignSelf: 'flex-start',
    width: 280,
    flexShrink: 0,
    background: 'white',
    border: `1px solid ${BORDER}`,
    borderRadius: 12,
    boxShadow: '0 1px 2px rgba(13,43,69,.04)',
    fontFamily: FF,
    color: NAVY,
    overflow: 'hidden',
    maxHeight: 'calc(100vh - 1rem)',
    overflowY: 'auto',
  }

  return (
    <aside style={containerStyle} aria-label="Patient context">
      <Header
        patient={patient}
        onToggleCollapsed={onToggleCollapsed}
        collapsed={collapsed}
        isMobile={isMobile}
      />
      <Identifiers patient={patient} />
      <CriticalFlags
        patient={patient}
        activeAllergies={activeAllergies}
        activeConditions={activeConditions}
        flags={flags}
        onNavigate={onNavigate}
      />
      <Allergies allergies={activeAllergies} onNavigate={onNavigate} />
      <Conditions conditions={activeConditions} onNavigate={onNavigate} />
      <Medications medications={activeMedications} onNavigate={onNavigate} />
      <Vitals vitals={latestVitals} onNavigate={onNavigate} />
      <GpPharmacy patient={patient} />
      <Recalls recallsOverdue={recallsOverdue} onNavigate={onNavigate} />
      <LastSeen latestConsultationAt={latestConsultationAt} onNavigate={onNavigate} />
    </aside>
  )
}
