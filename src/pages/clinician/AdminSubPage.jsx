// AdminSubPage — thin wrapper that renders the desktop Admin nav bar
// (the same one in src/components/clinician/Admin.jsx) plus one of the
// legacy AdminApp tabs (Messages, Tere Chat, Analytics, Bookings).
//
// Rationale: /admin now points at the desktop Admin panel (commit 0b2e09e).
// Those 4 tabs still live inside AdminApp.jsx but nothing routes there
// anymore. This wrapper lets the desktop Admin dropdown link each tab at
// its own URL without rebuilding the whole mobile AdminApp shell.

import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { providerLogout } from '../../lib/providerLogout'
import { AdminMessagesTab, AnalyticsTab, BookingsTab } from './AdminApp.jsx'
import TereChatTab from '../../components/clinician/TereChatTab.jsx'

// Minimal nav mirror of src/components/clinician/Admin.jsx AdminNavMenu.
// Kept inline here so the sub-pages don't pull the full 9000-line Admin
// component just to render a header.
function SubPageNavMenu({ navigate }) {
  const [open, setOpen] = useState(false)
  const menuRef = React.useRef(null)

  React.useEffect(() => {
    if (!open) return
    const onDoc = e => { if (!menuRef.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  const go = (path) => { setOpen(false); navigate(path) }
  const signOut = () => { setOpen(false); providerLogout(); navigate('/clinician') }

  const items = [
    { label: '← Admin panel',     onClick: () => go('/admin') },
    { label: '← Queue',           onClick: () => go('/provider') },
    { label: '← Dashboard',       onClick: () => go('/clinician/dashboard') },
    { label: '✉️ Messages',       onClick: () => go('/admin/messages') },
    { label: '💬 Tere Chat',      onClick: () => go('/admin/chat') },
    { label: '📊 Analytics',      onClick: () => go('/admin/analytics') },
    { label: '📆 Bookings',       onClick: () => go('/admin/bookings') },
    { label: '🔬 Validation',     onClick: () => go('/vitals-validate/dashboard') },
    { label: '🚩 Feature flags',  onClick: () => go('/clinician/admin/flags') },
    { label: '🤖 Triage runs',    onClick: () => go('/clinician/admin/triage-runs') },
    { label: '✍️  Ops drafts',     onClick: () => go('/clinician/admin/ops-drafts') },
    { label: '🏥 Practices',      onClick: () => go('/clinician/admin/practices') },
    { label: 'Sign out',          onClick: signOut, danger: true },
  ]

  return (
    <div ref={menuRef} style={{ position:'relative' }}>
      <button onClick={() => setOpen(o => !o)} aria-label="Open navigation menu" aria-expanded={open}
        style={{ background:'rgba(255,255,255,.1)', border:'none', color:'rgba(255,255,255,.9)', padding:'8px 14px', borderRadius:6, cursor:'pointer', fontSize:'.9rem', display:'flex', alignItems:'center', gap:'.4rem', fontWeight:500 }}>
        <span aria-hidden="true" style={{ fontSize:'1rem', lineHeight:1 }}>☰</span>
        <span>Menu</span>
      </button>
      {open && (
        <div style={{ position:'absolute', top:'calc(100% + 8px)', right:0, minWidth:200, background:'white', borderRadius:10, boxShadow:'0 8px 24px rgba(0,0,0,.18)', border:'1px solid #E2E8F0', overflow:'hidden', zIndex:1000 }}>
          {items.map((it, i) => (
            <button key={i} onClick={it.onClick}
              style={{ width:'100%', textAlign:'left', background:'none', border:'none', padding:'.75rem 1rem', cursor:'pointer', fontFamily:'Plus Jakarta Sans, sans-serif', fontSize:'.9rem', color: it.danger ? '#B91C1C' : '#0D2B45', fontWeight:500, borderTop: i === 0 ? 'none' : '1px solid #F1F5F9' }}
              onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function Shell({ title, subtitle, children }) {
  const navigate = useNavigate()
  return (
    <div style={{ minHeight:'100dvh', background:'#F0F2F5', fontFamily:'Plus Jakarta Sans, sans-serif' }}>
      <nav style={{ background:'#0D2B45', padding:'.875rem 1.5rem', paddingTop:'calc(.875rem + env(safe-area-inset-top, 0px))', display:'flex', alignItems:'center', justifyContent:'space-between', position:'sticky', top:0, zIndex:10 }}>
        <div style={{ display:'flex', alignItems:'center', gap:'1.5rem' }}>
          <span onClick={() => navigate('/admin')} style={{ fontFamily:'Cormorant Garamond, serif', fontStyle:'italic', color:'#D4EEF0', fontSize:'1.3rem', cursor:'pointer', userSelect:'none' }} role="link" aria-label="Tere Health — back to admin">Tere</span>
          <span style={{ color:'rgba(255,255,255,.4)', fontSize:'.8125rem' }}>Admin · {title}</span>
        </div>
        <SubPageNavMenu navigate={navigate} />
      </nav>
      <div style={{ maxWidth:1120, margin:'0 auto', padding:'2rem 1.5rem 3rem' }}>
        {subtitle && <p style={{ fontSize:'.875rem', color:'#6B7280', marginBottom:'1rem' }}>{subtitle}</p>}
        {children}
      </div>
    </div>
  )
}

export function AdminMessagesPage()  { return <Shell title="Messages"><AdminMessagesTab /></Shell> }
export function AdminChatPage()      { return <Shell title="Tere Chat"><TereChatTab /></Shell> }
export function AdminAnalyticsPage() { return <Shell title="Analytics"><AnalyticsTab /></Shell> }
export function AdminBookingsPage()  { return <Shell title="Bookings"><BookingsTab /></Shell> }
