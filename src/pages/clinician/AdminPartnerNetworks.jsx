// Admin → Partner Networks — fleet view of every pho_contracts row.
// Backend: /api/partner-networks. Sits above AdminPractices: each network
// contracts with Tere for SaaS access (PHO / practice-services org / corporate
// GP chain) and has one or more rural_practices underneath.
//
// Shell mirrors AdminPractices.jsx: SubPageNavMenu + providerLogout + colour
// constants + Shell wrapper. Inlined because AdminSubPage's Shell is not
// exported.

import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { providerLogout } from '../../lib/providerLogout'

const NAVY  = '#0D2B45'
const TEAL  = '#0B6E76'
const RED   = '#992E2E'
const AMBER = '#B45309'
const GREEN = '#065F46'
const GREY  = '#64748B'
const FF    = 'Plus Jakarta Sans, sans-serif'

function billingModelLabel(model) {
  if (!model) return '—'
  const map = {
    per_consult:            'Per consult',
    practice_platform_saas: 'Practice Platform SaaS',
    hybrid:                 'Hybrid',
    capitation:             'Capitation',
  }
  return map[model] || model
}

function SubPageNavMenu({ navigate }) {
  const [open, setOpen] = useState(false)
  const menuRef = useRef(null)

  useEffect(() => {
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
              style={{ width:'100%', textAlign:'left', background:'none', border:'none', padding:'.75rem 1rem', cursor:'pointer', fontFamily:FF, fontSize:'.9rem', color: it.danger ? '#B91C1C' : NAVY, fontWeight:500, borderTop: i === 0 ? 'none' : '1px solid #F1F5F9' }}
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

function Shell({ title, children }) {
  const navigate = useNavigate()
  return (
    <div style={{ minHeight:'100dvh', background:'#F0F2F5', fontFamily:FF }}>
      <nav style={{ background:NAVY, padding:'.875rem 1.5rem', paddingTop:'calc(.875rem + env(safe-area-inset-top, 0px))', display:'flex', alignItems:'center', justifyContent:'space-between', position:'sticky', top:0, zIndex:10 }}>
        <div style={{ display:'flex', alignItems:'center', gap:'1.5rem' }}>
          <span onClick={() => navigate('/admin')} style={{ fontFamily:'Cormorant Garamond, serif', fontStyle:'italic', color:'#D4EEF0', fontSize:'1.3rem', cursor:'pointer', userSelect:'none' }} role="link" aria-label="Tere Health, back to admin">Tere</span>
          <span style={{ color:'rgba(255,255,255,.4)', fontSize:'.8125rem' }}>Admin · {title}</span>
        </div>
        <SubPageNavMenu navigate={navigate} />
      </nav>
      <div style={{ maxWidth:1280, margin:'0 auto', padding:'2rem 1.5rem 3rem' }}>
        {children}
      </div>
    </div>
  )
}

export default function AdminPartnerNetworks() {
  const navigate = useNavigate()
  const [networks, setNetworks] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  useEffect(() => {
    if (!sessionStorage.getItem('clinicianAuth')) {
      navigate('/clinician?redirect=/clinician/admin/partner-networks')
    }
  }, [navigate])

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const res = await apiFetch('/api/partner-networks?action=list')
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${res.status}`)
      }
      const j = await res.json()
      setNetworks(j.networks || [])
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  return (
    <Shell title="Partner Networks">
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'1rem', gap:'1rem', flexWrap:'wrap' }}>
        <div style={{ display:'flex', alignItems:'center', gap:'.75rem' }}>
          <h1 style={{ color:TEAL, margin:0, fontSize:'1.5rem' }}>Partner Networks</h1>
          <span style={{ color:GREY, fontSize:'.875rem' }}>
            {loading ? 'loading…' : `${networks.length} network${networks.length === 1 ? '' : 's'}`}
          </span>
        </div>
        <div style={{ display:'flex', gap:'.5rem', alignItems:'center' }}>
          <button onClick={load} disabled={loading}
            style={{ background: loading ? '#CBD5E1' : 'white', color:NAVY, border:'1px solid #CBD5E1', padding:'.5rem 1rem', borderRadius:8, fontWeight:600, cursor: loading ? 'wait' : 'pointer', fontFamily:FF, fontSize:'.875rem' }}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Explainer — keeps the mental model ("networks sit above practices")
          in reach for any admin who lands here before the docs do. */}
      <div style={{ background:'#F0F9FA', border:'1px solid #C7EAEC', color:NAVY, padding:'.75rem 1rem', borderRadius:8, marginBottom:'1rem', fontSize:'.8125rem', lineHeight:1.5 }}>
        Partner Networks are the organisations that contract with Tere for SaaS access — PHOs, practice-services orgs, corporate GP chains. Each network has one or more practices underneath.
      </div>

      {error && (
        <div style={{ background:'#FEE2E2', border:'1px solid #FCA5A5', color:RED, padding:'.75rem 1rem', borderRadius:8, marginBottom:'1rem', fontSize:'.875rem' }}>
          {error}
        </div>
      )}

      <div style={{ background:'white', border:'1px solid #E2E8F0', borderRadius:8, overflow:'hidden' }}>
        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'.8125rem' }}>
          <thead>
            <tr style={{ background:'#D9E7EA', color:TEAL, textAlign:'left' }}>
              <th style={th}>Name</th>
              <th style={th}>Billing model</th>
              <th style={th}>Practices</th>
              <th style={th}>Consults (30d)</th>
              <th style={th}>Coordinators</th>
              <th style={th}>Status</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={6} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>Loading networks…</td></tr>
            )}
            {!loading && networks.length === 0 && (
              <tr><td colSpan={6} style={{ padding:'1.5rem', textAlign:'center', color:GREY }}>
                No partner networks seeded yet.
              </td></tr>
            )}
            {!loading && networks.map(n => (
              <tr key={n.id} onClick={() => navigate(`/clinician/admin/partner-networks/${n.id}`)}
                style={{ borderTop:'1px solid #E2E8F0', cursor:'pointer', background: n.active ? 'white' : '#FAFAFA' }}
                onMouseEnter={e => e.currentTarget.style.background = '#F8FAFC'}
                onMouseLeave={e => e.currentTarget.style.background = n.active ? 'white' : '#FAFAFA'}>
                <td style={td}>
                  <div style={{ fontWeight:600 }}>{n.name}</div>
                  <div style={{ color:GREY, fontSize:'.75rem', fontFamily:'ui-monospace, Menlo, monospace' }}>{n.slug}</div>
                </td>
                <td style={td}>{billingModelLabel(n.billing_model)}</td>
                <td style={td}>{n.practice_count}</td>
                <td style={{ ...td, color: n.consults_last_30d > 0 ? NAVY : GREY }}>
                  {n.consults_last_30d}
                </td>
                <td style={{ ...td, color: n.coordinator_count === 0 ? AMBER : NAVY }}>
                  {n.coordinator_count}
                </td>
                <td style={td}>
                  <span style={{ background: n.active ? '#D1FAE5' : '#F1F5F9', color: n.active ? GREEN : GREY, padding:'2px 8px', borderRadius:999, fontSize:'.6875rem', fontWeight:600 }}>
                    {n.active ? 'Active' : 'Inactive'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Shell>
  )
}

const th = { padding:'.5rem .75rem', fontSize:'.6875rem', fontWeight:700, textTransform:'uppercase', letterSpacing:'.02em' }
const td = { padding:'.625rem .75rem', verticalAlign:'top' }
