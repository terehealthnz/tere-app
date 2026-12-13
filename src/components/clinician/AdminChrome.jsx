// Persistent admin layout (2026-12-13). Renders the top navy nav + the
// Epic-style AdminSidebar + an <Outlet /> for the current admin route.
// Wrapping every admin-prefixed route in this layout makes the sidebar
// visible across all admin pages, not just the tab-based /admin surface.
//
// Tab-vs-route handling via URL: sidebar tab items navigate to
// '/admin?tab=<key>'. Admin.jsx reads ?tab= from useSearchParams and
// drives its content switch off that. Route items navigate directly to
// their own route. The sidebar transparently dispatches both.
//
// Not an auth gate. Individual admin pages keep their own
// useClinicianAuth + isAdmin checks. If a non-admin lands here, their
// page component still renders the access-denied screen inside the
// Outlet — cosmetically shows the sidebar above the denial but doesn't
// leak data (no API hits happen).

import React, { useEffect, useState } from 'react'
import { Outlet, useNavigate, useLocation } from 'react-router-dom'
import AdminSidebar from './AdminSidebar'
import { providerLogout } from '../../lib/providerLogout'
import { apiFetch } from '../../lib/api'

export default function AdminChrome() {
  const navigate = useNavigate()
  const location = useLocation()
  const [pendingCounts, setPendingCounts] = useState({ support: 0, gp_letters: 0, testimonials: 0 })

  // Derive adminTab from ?tab= so the sidebar highlights the right item
  // when the user is on /admin. Defaults to overview so the Overview
  // chip is always selected on cold /admin loads.
  const searchParams = new URLSearchParams(location.search)
  const adminTabFromUrl = searchParams.get('tab') || 'overview'
  const onAdminHome = location.pathname === '/admin' || location.pathname === '/clinician/admin'
  const adminTab = onAdminHome ? adminTabFromUrl : null

  // setAdminTab from the sidebar: push ?tab= onto /admin. Works from any
  // admin page (navigates to /admin on first click) and in-place on /admin
  // itself (replaces the search, does not push a history entry).
  const setAdminTab = (key) => {
    if (onAdminHome) {
      // in-place URL swap so back-button jumps across pages, not tabs
      const next = new URL(window.location.href)
      next.searchParams.set('tab', key)
      navigate({ pathname: location.pathname, search: next.searchParams.toString() }, { replace: true })
    } else {
      navigate(`/admin?tab=${encodeURIComponent(key)}`)
    }
  }

  // Load pending counts for the sidebar badges (Support / GP letters /
  // Testimonials). Fire-and-forget on mount; failures leave the badges
  // at 0 silently — these are soft nudges, not safety-critical surfaces.
  useEffect(() => {
    let cancelled = false
    Promise.all([
      apiFetch('/api/patient-support?admin=1').then(r => r.ok ? r.json() : []).catch(() => []),
      apiFetch('/api/gp-letters?status=pending').then(r => r.ok ? r.json() : []).catch(() => []),
      apiFetch('/api/testimonials?status=pending').then(r => r.ok ? r.json() : []).catch(() => []),
    ]).then(([support, gp, testi]) => {
      if (cancelled) return
      const supportList = Array.isArray(support) ? support : (Array.isArray(support?.tickets) ? support.tickets : [])
      // Count only open tickets routed to admin (or unrouted). Resolved and
      // closed tickets are historical — showing them on the badge was giving
      // false "unread" signal (noticed 2026-12-13 with 2 resolved tickets
      // still throwing a badge). Badge auto-hides when count is 0.
      const adminTickets = supportList.filter(t =>
        (t.routed_to === 'admin' || !t.routed_to) &&
        t.status !== 'resolved' && t.status !== 'closed'
      )
      setPendingCounts({
        support: adminTickets.length,
        gp_letters: Array.isArray(gp) ? gp.length : 0,
        testimonials: Array.isArray(testi) ? testi.length : 0,
      })
    })
    return () => { cancelled = true }
  }, [location.pathname])

  return (
    <div style={{ minHeight: '100dvh', background: '#F0F2F5', fontFamily: 'Plus Jakarta Sans, sans-serif' }}>
      <nav style={{
        background: '#0D2B45',
        padding: '.875rem 1.5rem',
        paddingTop: 'calc(.875rem + env(safe-area-inset-top, 0px))',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        position: 'sticky', top: 0, zIndex: 10,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1.5rem' }}>
          <span
            onClick={() => navigate('/admin')}
            style={{
              fontFamily: 'Cormorant Garamond, serif', fontStyle: 'italic',
              color: '#D4EEF0', fontSize: '1.3rem',
              cursor: 'pointer', userSelect: 'none', transition: 'opacity .15s',
            }}
            onMouseEnter={e => e.currentTarget.style.opacity = '.8'}
            onMouseLeave={e => e.currentTarget.style.opacity = '1'}
            role="link" aria-label="Tere Health — go to admin"
          >Tere</span>
          <span style={{ color: 'rgba(255,255,255,.4)', fontSize: '.8125rem' }}>Admin</span>
        </div>
      </nav>

      <div style={{ display: 'flex', alignItems: 'flex-start', minHeight: 'calc(100dvh - 3.5rem)' }}>
        <AdminSidebar
          adminTab={adminTab}
          setAdminTab={setAdminTab}
          navigate={navigate}
          pendingCounts={pendingCounts}
          onSignOut={() => { providerLogout(); navigate('/clinician') }}
          currentRoutePath={location.pathname}
        />
        <div style={{ flex: 1, minWidth: 0 }}>
          <Outlet />
        </div>
      </div>
    </div>
  )
}
