// Epic-style admin navigation sidebar (2026-12-13). Replaces the hamburger
// AdminNavMenu + the inner <select> tab picker that together totalled 43
// navigation targets. Groups into 8 collapsible sections on a 240px left
// rail. On mobile (<768px) the rail collapses to a sticky hamburger strip.
//
// Mixed-target design: some items setAdminTab (local tab state inside
// Admin.jsx), others navigate() to React Router routes. The sidebar
// unifies both kinds without the caller caring which is which.
//
// Props:
//   adminTab          - currently selected tab key (string)
//   setAdminTab       - setter for tab state
//   navigate          - react-router useNavigate() instance
//   pendingCounts     - {support, testimonials, gp_letters} for badges
//   onSignOut         - callback to log out
//   currentRoutePath  - from useLocation().pathname, to highlight route items
import React, { useState, useEffect } from 'react'

const NAVY        = '#0D2B45'
const NAVY_SOFT   = '#334A5F'
const TEAL        = '#0B6E76'
const TEAL_LIGHT  = '#D4EEF0'
const BORDER      = '#E2E8F0'
const SUBTLE      = '#6B7280'
const BG          = '#FAFBFC'
const DANGER      = '#B91C1C'
const FF          = 'Plus Jakarta Sans, sans-serif'

const SIDEBAR_WIDTH = 240

const GROUPS = [
  {
    key: 'today',
    label: 'TODAY',
    icon: '📊',
    items: [
      { label: 'Overview',       type: 'tab',   value: 'overview' },
      { label: 'Operations',     type: 'tab',   value: 'operations' },
      { label: 'Messages',       type: 'route', value: '/admin/messages' },
      { label: 'Tere Chat',      type: 'route', value: '/admin/chat' },
      { label: 'Patient support', type: 'tab',  value: 'support', badgeKey: 'support' },
      { label: 'Ops drafts',     type: 'route', value: '/clinician/admin/ops-drafts' },
    ],
  },
  {
    key: 'schedule',
    label: 'SCHEDULE',
    icon: '📅',
    items: [
      { label: 'Bookings',       type: 'route', value: '/admin/bookings' },
      { label: 'Appointments',   type: 'route', value: '/clinician/admin/appointments' },
      { label: 'Meetings',       type: 'tab',   value: 'meetings' },
      { label: 'Triage runs',    type: 'route', value: '/clinician/admin/triage-runs' },
    ],
  },
  {
    key: 'patients',
    label: 'PATIENTS',
    icon: '👥',
    items: [
      { label: 'Patients',          type: 'tab',   value: 'patients' },
      { label: 'Enrolment',         type: 'tab',   value: 'enrolment' },
      { label: 'Households',        type: 'route', value: '/clinician/admin/households' },
      { label: 'Campaigns',         type: 'tab',   value: 'recalls_campaigns' },
      { label: 'Recall templates',  type: 'route', value: '/clinician/admin/recall-templates' },
      { label: 'Immunisations',     type: 'route', value: '/clinician/admin/immunisations' },
    ],
  },
  {
    key: 'clinical',
    label: 'CLINICAL',
    icon: '💊',
    items: [
      { label: 'Drug interactions',    type: 'route', value: '/clinician/admin/drug-interactions' },
      { label: 'PSOs & Standing Orders', type: 'route', value: '/clinician/pso' },
      { label: 'HPI Lookup',           type: 'tab',   value: 'hpi' },
      { label: 'NHI Lookup',           type: 'tab',   value: 'nhi' },
      { label: 'MO Directory',         type: 'tab',   value: 'mo_directory' },
      { label: 'GP letters',           type: 'tab',   value: 'gp_letters', badgeKey: 'gp_letters' },
      { label: 'PHO QI',               type: 'route', value: '/clinician/admin/pho-qi' },
    ],
  },
  {
    key: 'finance',
    label: 'FINANCE',
    icon: '💰',
    items: [
      { label: 'Finance & Payroll', type: 'tab', value: 'finance' },
      { label: 'Capitation',        type: 'tab', value: 'capitation_claims' },
      { label: 'PHO Reporting',     type: 'tab', value: 'pho_reporting' },
      { label: 'ACC',               type: 'tab', value: 'acc' },
      { label: 'Employers',         type: 'tab', value: 'employers' },
      { label: 'Promo codes',       type: 'tab', value: 'promo_codes' },
    ],
  },
  {
    key: 'networks',
    label: 'NETWORKS',
    icon: '🏥',
    items: [
      { label: 'Partner Networks',  type: 'route', value: '/clinician/admin/partner-networks' },
      { label: 'Practice staff',    type: 'route', value: '/clinician/admin/practice-staff' },
      { label: 'Practices',         type: 'route', value: '/clinician/admin/practices' },
      { label: 'ARC / Rest homes',  type: 'tab',   value: 'arc' },
      { label: 'Partner Clinics',   type: 'tab',   value: 'partner_clinics' },
    ],
  },
  {
    key: 'team',
    label: 'TEAM',
    icon: '👤',
    items: [
      { label: 'Team',       type: 'tab', value: 'team' },
      { label: 'Careers',    type: 'tab', value: 'careers' },
      { label: 'Compliance', type: 'tab', value: 'compliance' },
      { label: 'Quality',    type: 'tab', value: 'quality' },
    ],
  },
  {
    key: 'system',
    label: 'SYSTEM',
    icon: '🔬',
    items: [
      { label: 'Validation',    type: 'route', value: '/vitals-validate/dashboard' },
      { label: 'Research',      type: 'tab',   value: 'research' },
      { label: 'Testimonials',  type: 'tab',   value: 'testimonials', badgeKey: 'testimonials' },
      { label: 'Feature flags', type: 'route', value: '/clinician/admin/flags' },
      { label: 'GP Config',     type: 'tab',   value: 'gp_config' },
      { label: 'Analytics',     type: 'route', value: '/admin/analytics' },
    ],
  },
]

const EXITS = [
  { label: 'Queue',     path: '/provider' },
  { label: 'Dashboard', path: '/clinician/dashboard' },
]

function useIsMobile() {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches
  )
  useEffect(() => {
    if (typeof window === 'undefined') return
    const mql = window.matchMedia('(max-width: 767px)')
    const handler = e => setIsMobile(e.matches)
    if (mql.addEventListener) mql.addEventListener('change', handler)
    else mql.addListener(handler)
    return () => {
      if (mql.removeEventListener) mql.removeEventListener('change', handler)
      else mql.removeListener(handler)
    }
  }, [])
  return isMobile
}

export default function AdminSidebar({ adminTab, setAdminTab, navigate, pendingCounts = {}, onSignOut, currentRoutePath }) {
  const isMobile = useIsMobile()
  const [mobileOpen, setMobileOpen] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState(() => new Set())

  const toggleGroup = (key) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const handleItem = (item) => {
    if (item.type === 'tab') {
      setAdminTab(item.value)
      if (isMobile) setMobileOpen(false)
    } else if (item.type === 'route') {
      navigate(item.value)
      if (isMobile) setMobileOpen(false)
    }
  }

  const isItemActive = (item) => {
    if (item.type === 'tab') return adminTab === item.value
    if (item.type === 'route') {
      if (!currentRoutePath) return false
      if (currentRoutePath === item.value) return true
      // Prefix match so detail routes like /clinician/admin/partner-networks/:id
      // still highlight the parent sidebar entry. The "/" boundary prevents
      // /clinician/admin/practices from lighting up on /clinician/admin/practices-foo.
      return currentRoutePath.startsWith(`${item.value}/`)
    }
    return false
  }

  const itemButtonStyle = (active) => ({
    width: '100%',
    textAlign: 'left',
    background: active ? TEAL_LIGHT : 'transparent',
    border: 'none',
    borderLeft: active ? `3px solid ${TEAL}` : '3px solid transparent',
    color: active ? TEAL : NAVY_SOFT,
    padding: '7px 12px 7px 20px',
    fontFamily: FF,
    fontSize: '.8125rem',
    fontWeight: active ? 700 : 500,
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    borderRadius: 0,
    transition: 'background .12s, color .12s',
  })

  const badgeStyle = {
    background: '#FEF3C7',
    color: '#92400E',
    fontSize: '.6875rem',
    fontWeight: 700,
    padding: '1px 7px',
    borderRadius: 999,
    minWidth: 20,
    textAlign: 'center',
  }

  const renderItem = (item, idx) => {
    const active = isItemActive(item)
    const badge = item.badgeKey ? pendingCounts[item.badgeKey] : null
    return (
      <button
        key={`${item.type}:${item.value}:${idx}`}
        onClick={() => handleItem(item)}
        style={itemButtonStyle(active)}
        onMouseEnter={e => { if (!active) e.currentTarget.style.background = '#F3F4F6' }}
        onMouseLeave={e => { if (!active) e.currentTarget.style.background = 'transparent' }}
        aria-current={active ? 'page' : undefined}
      >
        <span>{item.label}</span>
        {badge > 0 ? <span style={badgeStyle}>{badge}</span> : null}
      </button>
    )
  }

  const renderGroup = (group) => {
    const collapsed = collapsedGroups.has(group.key)
    return (
      <div key={group.key} style={{ marginBottom: 4 }}>
        <button
          onClick={() => toggleGroup(group.key)}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            background: 'transparent',
            border: 'none',
            padding: '10px 16px 6px',
            color: SUBTLE,
            fontFamily: FF,
            fontSize: '.6875rem',
            fontWeight: 700,
            letterSpacing: '.08em',
            cursor: 'pointer',
            textTransform: 'uppercase',
          }}
          aria-expanded={!collapsed}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: '.875rem' }} aria-hidden="true">{group.icon}</span>
            {group.label}
          </span>
          <span style={{ fontSize: '.75rem', opacity: .6 }}>{collapsed ? '▸' : '▾'}</span>
        </button>
        {!collapsed && (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {group.items.map(renderItem)}
          </div>
        )}
      </div>
    )
  }

  const sidebarInner = (
    <>
      <div style={{ padding: '14px 16px 10px', borderBottom: `1px solid ${BORDER}` }}>
        {EXITS.map((e) => (
          <button
            key={e.path}
            onClick={() => { navigate(e.path); if (isMobile) setMobileOpen(false) }}
            style={{
              width: '100%',
              textAlign: 'left',
              background: 'transparent',
              border: 'none',
              padding: '6px 4px',
              color: TEAL,
              fontFamily: FF,
              fontSize: '.8125rem',
              fontWeight: 600,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
            onMouseEnter={e2 => e2.currentTarget.style.textDecoration = 'underline'}
            onMouseLeave={e2 => e2.currentTarget.style.textDecoration = 'none'}
          >
            <span aria-hidden="true">←</span> {e.label}
          </button>
        ))}
      </div>
      <nav style={{ flex: 1, overflowY: 'auto', padding: '8px 0 12px' }} aria-label="Admin sections">
        {GROUPS.map(renderGroup)}
      </nav>
      <div style={{ padding: '10px 16px 14px', borderTop: `1px solid ${BORDER}` }}>
        <button
          onClick={() => { onSignOut(); if (isMobile) setMobileOpen(false) }}
          style={{
            width: '100%',
            background: 'transparent',
            border: `1px solid ${BORDER}`,
            color: DANGER,
            padding: '8px 12px',
            borderRadius: 6,
            fontFamily: FF,
            fontSize: '.8125rem',
            fontWeight: 600,
            cursor: 'pointer',
          }}
          onMouseEnter={e => { e.currentTarget.style.background = '#FEF2F2' }}
          onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
        >
          Sign out
        </button>
      </div>
    </>
  )

  if (isMobile) {
    return (
      <>
        {/* Floating Menu button — position:fixed overlays the content instead
            of eating ~40px of vertical space in the flow (which was blunting
            the main page even when the drawer was closed, 2026-12-17). */}
        <button
          onClick={() => setMobileOpen(true)}
          aria-label="Open admin menu"
          style={{
            position: 'fixed',
            top: 'calc(env(safe-area-inset-top, 0px) + 3.6rem + 8px)',
            left: 8,
            zIndex: 15,
            background: 'white', border: `1px solid ${BORDER}`, color: NAVY,
            padding: '6px 12px', borderRadius: 999, cursor: 'pointer',
            fontFamily: FF, fontSize: '.875rem', fontWeight: 600,
            display: 'flex', alignItems: 'center', gap: 6,
            boxShadow: '0 2px 8px rgba(13,43,69,.12)',
          }}
        >
          <span aria-hidden="true">☰</span> Menu
        </button>
        {mobileOpen && (
          <div
            role="dialog"
            aria-modal="true"
            onClick={() => setMobileOpen(false)}
            style={{
              position: 'fixed', inset: 0, zIndex: 100,
              background: 'rgba(13,43,69,.45)',
              display: 'flex',
            }}
          >
            <div
              onClick={e => e.stopPropagation()}
              style={{
                width: 280, maxWidth: '85vw', height: '100%',
                background: BG, boxShadow: '2px 0 18px rgba(0,0,0,.2)',
                display: 'flex', flexDirection: 'column',
                fontFamily: FF, color: NAVY,
                // Clear the iOS status bar / notch so the top links aren't
                // hidden behind it, and allow the inner content to scroll
                // when the nav tree is taller than the viewport (previously
                // the "Dashboard" link up top was unreachable on long lists).
                paddingTop: 'env(safe-area-inset-top, 0px)',
                paddingBottom: 'env(safe-area-inset-bottom, 0px)',
                overflowY: 'auto',
                WebkitOverflowScrolling: 'touch',
              }}
            >
              {sidebarInner}
            </div>
          </div>
        )}
      </>
    )
  }

  return (
    <aside style={{
      width: SIDEBAR_WIDTH, flexShrink: 0,
      position: 'sticky', top: 'calc(3.5rem + env(safe-area-inset-top, 0px))',
      alignSelf: 'flex-start',
      maxHeight: 'calc(100vh - 3.5rem - env(safe-area-inset-top, 0px))',
      display: 'flex', flexDirection: 'column',
      background: BG, borderRight: `1px solid ${BORDER}`,
      fontFamily: FF, color: NAVY,
    }} aria-label="Admin navigation">
      {sidebarInner}
    </aside>
  )
}
