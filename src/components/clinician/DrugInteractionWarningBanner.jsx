// Drug interaction + allergy warning banner. Rendered inside PrescribeModal
// after /api/drug-interaction-check returns anything non-empty. Severity
// buckets drive both colour and behaviour:
//
//   contraindicated + allergy_alerts  — red card, blocks proceed by
//                                       default (Review required button
//                                       stays disabled unless the
//                                       prescriber ticks "I acknowledge"
//                                       on EACH entry).
//   major                             — amber card, same acknowledgement
//                                       requirement before Proceed enables.
//   moderate                          — yellow card, informational, does
//                                       not block.
//   minor                             — grey card, informational only.
//
// Props:
//   warnings        [{severity, drug_a, drug_b, description, management}]
//   allergy_alerts  [{allergen, cross_react_reason}]
//   onDismiss       — Cancel button handler (closes modal, abandons rx)
//   onProceed       — Proceed button handler (only invoked once gated
//                     acknowledgements are ticked)

import React, { useMemo, useState } from 'react'

const NAVY   = '#0D2B45'
const TEAL   = '#0B6E76'
const RED    = '#B91C1C'
const AMBER  = '#D97706'
const YELLOW = '#B45309'
const GREY   = '#6B7280'
const FF     = 'Plus Jakarta Sans, sans-serif'

const SEVERITY_META = {
  contraindicated: { bg: '#FEE2E2', border: '#FCA5A5', fg: RED,    label: 'CONTRAINDICATED', blocks: true  },
  major:           { bg: '#FEF3C7', border: '#FDE68A', fg: AMBER,  label: 'MAJOR',           blocks: true  },
  moderate:        { bg: '#FEFCE8', border: '#FEF08A', fg: YELLOW, label: 'MODERATE',        blocks: false },
  minor:           { bg: '#F3F4F6', border: '#E5E7EB', fg: GREY,   label: 'MINOR',           blocks: false },
}

// Allergy alerts always treated as contraindicated — allergen cross-react
// is a safety floor and cannot be downgraded.
const ALLERGY_META = SEVERITY_META.contraindicated

export default function DrugInteractionWarningBanner({
  warnings = [],
  allergy_alerts = [],
  onDismiss,
  onProceed,
}) {
  // Any entry in the "blocks" severity buckets needs an individual tick.
  // We key acknowledgements by stable identifiers so re-renders don't
  // reset state.
  const blockingItems = useMemo(() => {
    const items = []
    for (let i = 0; i < allergy_alerts.length; i++) {
      items.push({ key: `allergy:${allergy_alerts[i].allergen}:${i}` })
    }
    for (let i = 0; i < warnings.length; i++) {
      const w = warnings[i]
      const meta = SEVERITY_META[w.severity]
      if (meta?.blocks) items.push({ key: `warn:${w.severity}:${w.drug_a}:${w.drug_b}:${i}` })
    }
    return items
  }, [warnings, allergy_alerts])

  const [acks, setAcks] = useState({})
  const allAcknowledged = blockingItems.every(it => acks[it.key])

  const hasAnything = warnings.length > 0 || allergy_alerts.length > 0
  if (!hasAnything) return null

  function toggleAck(key) {
    setAcks(prev => ({ ...prev, [key]: !prev[key] }))
  }

  const headerLabel = allergy_alerts.length
    ? 'Allergy + interaction check'
    : 'Interaction check'

  return (
    <div style={{
      border: `1.5px solid ${allergy_alerts.length || warnings.some(w => SEVERITY_META[w.severity]?.blocks) ? '#FCA5A5' : '#E2E8F0'}`,
      borderRadius: 12, padding: '1rem', marginBottom: '1rem',
      background: '#FFFFFF', fontFamily: FF,
    }}>
      <div style={{ fontWeight: 800, color: NAVY, fontSize: '.9375rem', marginBottom: '.5rem' }}>
        {headerLabel}
      </div>

      {/* Allergy alerts first — hardest stop */}
      {allergy_alerts.map((a, i) => {
        const key = `allergy:${a.allergen}:${i}`
        const meta = ALLERGY_META
        return (
          <div key={key} style={cardStyle(meta)}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem', marginBottom: '.375rem' }}>
              <span style={badgeStyle(meta)}>ALLERGY</span>
              <span style={{ fontWeight: 700, color: NAVY, fontSize: '.875rem' }}>
                Allergen: {a.allergen}
              </span>
            </div>
            <div style={{ fontSize: '.8125rem', color: '#374151', lineHeight: 1.5 }}>
              {a.cross_react_reason}
            </div>
            <label style={ackLabelStyle}>
              <input type="checkbox" checked={!!acks[key]} onChange={() => toggleAck(key)} />
              <span>I acknowledge this allergy and have clinically justified proceeding.</span>
            </label>
          </div>
        )
      })}

      {/* Interaction warnings */}
      {warnings.map((w, i) => {
        const meta = SEVERITY_META[w.severity] || SEVERITY_META.minor
        const key = `warn:${w.severity}:${w.drug_a}:${w.drug_b}:${i}`
        return (
          <div key={key} style={cardStyle(meta)}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem', marginBottom: '.375rem' }}>
              <span style={badgeStyle(meta)}>{meta.label}</span>
              <span style={{ fontWeight: 700, color: NAVY, fontSize: '.875rem' }}>
                {w.drug_a} + {w.drug_b}
              </span>
            </div>
            <div style={{ fontSize: '.8125rem', color: '#374151', lineHeight: 1.5, marginBottom: '.375rem' }}>
              {w.description}
            </div>
            {w.management && (
              <div style={{ fontSize: '.75rem', color: '#4B5563', lineHeight: 1.5, background: 'rgba(255,255,255,.6)', borderRadius: 6, padding: '.375rem .5rem' }}>
                <strong>Management:</strong> {w.management}
              </div>
            )}
            {meta.blocks && (
              <label style={ackLabelStyle}>
                <input type="checkbox" checked={!!acks[key]} onChange={() => toggleAck(key)} />
                <span>I acknowledge this {meta.label.toLowerCase()} interaction.</span>
              </label>
            )}
          </div>
        )
      })}

      <div style={{ display: 'flex', gap: '.5rem', justifyContent: 'flex-end', marginTop: '.75rem' }}>
        <button
          type="button"
          onClick={onDismiss}
          style={{
            background: 'white', color: NAVY,
            border: `1.5px solid ${NAVY}`,
            borderRadius: 8, padding: '.5rem 1rem',
            fontWeight: 700, fontFamily: FF, fontSize: '.875rem',
            cursor: 'pointer',
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!allAcknowledged}
          onClick={() => allAcknowledged && onProceed?.()}
          style={{
            background: allAcknowledged ? TEAL : '#CBD5E1',
            color: 'white', border: 'none',
            borderRadius: 8, padding: '.5rem 1rem',
            fontWeight: 700, fontFamily: FF, fontSize: '.875rem',
            cursor: allAcknowledged ? 'pointer' : 'not-allowed',
          }}
        >
          {blockingItems.length ? 'Review required' : 'Proceed'}
        </button>
      </div>
    </div>
  )
}

function cardStyle(meta) {
  return {
    background:  meta.bg,
    border:      `1px solid ${meta.border}`,
    borderRadius: 10,
    padding:     '.625rem .75rem',
    marginBottom: '.5rem',
  }
}

function badgeStyle(meta) {
  return {
    display: 'inline-block',
    background: meta.fg, color: 'white',
    fontSize: '.6875rem', fontWeight: 800,
    letterSpacing: '.05em',
    padding: '.125rem .375rem', borderRadius: 4,
  }
}

const ackLabelStyle = {
  display: 'flex', alignItems: 'flex-start', gap: '.5rem',
  marginTop: '.5rem', fontSize: '.75rem', color: '#374151',
  cursor: 'pointer',
}
