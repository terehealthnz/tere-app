import { useEffect, useState } from 'react'
import { apiFetch } from '../../lib/api'

const NAVY = '#0D2B45'
const TEAL = '#0F766E'
const FF = 'system-ui, -apple-system, sans-serif'

function outcomeChip(outcome) {
  switch (outcome) {
    case 'connected':         return { bg: '#ECFDF5', fg: '#065F46', label: 'Connected' }
    case 'no_answer':         return { bg: '#FEF3C7', fg: '#92400E', label: 'No answer' }
    case 'dismissed_no_show': return { bg: '#FEE2E2', fg: '#991B1B', label: 'No-show (dismissed)' }
    case 'failed':            return { bg: '#FEE2E2', fg: '#991B1B', label: 'Call failed' }
    case 'attempted':
    default:                  return { bg: '#E0E7FF', fg: '#3730A3', label: 'Attempted' }
  }
}

function fmtWhen(iso) {
  if (!iso) return '-'
  const d = new Date(iso)
  return d.toLocaleString('en-NZ', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })
}

export default function CallAttemptsSection({ consultationId, refreshKey = 0 }) {
  const [attempts, setAttempts] = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!consultationId) return
    let cancelled = false
    setLoading(true)
    apiFetch(`/api/call-attempts?consultation_id=${encodeURIComponent(consultationId)}`)
      .then(r => r.ok ? r.json() : { attempts: [] })
      .then(j => { if (!cancelled) { setAttempts(Array.isArray(j.attempts) ? j.attempts : []); setLoading(false) } })
      .catch(() => { if (!cancelled) { setAttempts([]); setLoading(false) } })
    return () => { cancelled = true }
  }, [consultationId, refreshKey])

  if (loading) return null
  if (!attempts.length) return null

  return (
    <div style={{ background:'#F8FAFC', borderRadius:10, padding:'1rem', borderLeft:`3px solid ${TEAL}`, fontFamily:FF }}>
      <div style={{ fontSize:'.625rem', fontWeight:700, color:TEAL, textTransform:'uppercase', letterSpacing:'.05em', marginBottom:'.5rem' }}>
        Call attempts ({attempts.length})
      </div>
      <div style={{ display:'flex', flexDirection:'column', gap:'.375rem' }}>
        {attempts.map(a => {
          const chip = outcomeChip(a.outcome)
          return (
            <div key={a.id} style={{ display:'flex', alignItems:'center', gap:'.625rem', fontSize:'.8125rem', color:NAVY }}>
              <span style={{ background:chip.bg, color:chip.fg, fontWeight:700, fontSize:'.6875rem', padding:'2px 8px', borderRadius:99, whiteSpace:'nowrap' }}>{chip.label}</span>
              <span style={{ color:'#6B7280', fontVariantNumeric:'tabular-nums', whiteSpace:'nowrap' }}>{fmtWhen(a.attempted_at)}</span>
              <span style={{ color:'#6B7280' }}>·</span>
              <span style={{ textTransform:'capitalize' }}>{a.channel}</span>
              <span style={{ color:'#6B7280' }}>·</span>
              <span style={{ color:'#374151', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{a.provider_display_name || 'Unknown provider'}</span>
              {a.duration_sec != null && (
                <>
                  <span style={{ color:'#6B7280' }}>·</span>
                  <span style={{ color:'#374151', fontVariantNumeric:'tabular-nums' }}>{Math.round(a.duration_sec / 60)}m</span>
                </>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
