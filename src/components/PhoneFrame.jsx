// Reusable phone-mockup device frame with a doctor portrait inside + LIVE badge.
// Matches the design language Patrick signed off on in the Alpine Media
// chairlift poster (2026-12-06): dark bezel, rounded corners, green LIVE pill
// top-left, doctor name + credential strap at the bottom.
//
// Props:
//   imageSrc  — portrait crop (recommended 3:4 aspect, min 600x800)
//   name      — e.g. "Dr Rachel Thomas"
//   credential— e.g. "FACEM · Emergency medicine"
//   status    — badge text, default "LIVE"
//
// Notes:
// - Pure CSS bezel (no image dependency). Scales with parent width.
// - imageSrc should live under public/doctors/ so Vite serves it at
//   /doctors/<file>. If the file is missing the frame still renders with a
//   soft grey placeholder.
// - Not a stand-in for an actual video call UI; it's a static visual device
//   used in the landing hero.

import React from 'react'

const BRAND = {
  navy: '#0D2B45',
  teal: '#0B6E76',
  green: '#10B981',
  bezel: '#0F172A',
  slate: '#1E293B',
}

export default function PhoneFrame({
  imageSrc,
  name,
  credential,
  status = 'LIVE',
  // Allow callers to resize (e.g. a smaller secondary frame). Default is
  // the hero size; width stays fluid via maxWidth.
  maxWidth = 320,
}) {
  return (
    <div style={{
      width: '100%',
      maxWidth,
      margin: '0 auto',
      // Device frame: dark rounded rectangle with a subtle shadow so it
      // reads as an actual phone sitting on the page, not a flat tile.
      background: BRAND.bezel,
      borderRadius: 42,
      padding: 10,
      boxShadow: '0 40px 80px rgba(13,43,69,.25), 0 10px 30px rgba(13,43,69,.15)',
      position: 'relative',
    }}>
      <div style={{
        // Screen: slightly lighter so the bezel reads as material thickness.
        background: BRAND.slate,
        borderRadius: 34,
        aspectRatio: '9 / 16',
        overflow: 'hidden',
        position: 'relative',
      }}>
        {/* Portrait (fills the screen). Falls back to a muted gradient if the
            image file hasn't been added yet, so the hero still renders. */}
        {imageSrc ? (
          <img
            src={imageSrc}
            alt={name}
            style={{
              position: 'absolute', inset: 0,
              width: '100%', height: '100%',
              objectFit: 'cover',
              objectPosition: 'center top',
            }}
          />
        ) : (
          // Placeholder when no portrait is supplied: a soft navy gradient so
          // the LIVE badge + name strap still read as a "phone on a call"
          // instead of showing a broken-image glyph or the developer-only
          // "Add portrait" hint that used to live here. 2026-12-17.
          <div style={{
            position: 'absolute', inset: 0,
            background: 'linear-gradient(135deg, #1E293B 0%, #0D2B45 100%)',
          }} />
        )}

        {/* LIVE badge — top left, dark pill with a green dot. Mirrors the
            Alpine Media chairlift poster treatment. */}
        <div style={{
          position: 'absolute', top: 16, left: 16,
          display: 'inline-flex', alignItems: 'center', gap: 6,
          background: 'rgba(15,23,42,.72)',
          color: 'white',
          padding: '6px 11px', borderRadius: 99,
          fontFamily: 'Plus Jakarta Sans, sans-serif',
          fontSize: '.6875rem', fontWeight: 700, letterSpacing: '.1em',
          backdropFilter: 'blur(8px)',
        }}>
          <span style={{
            width: 7, height: 7, borderRadius: '50%',
            background: BRAND.green,
            boxShadow: `0 0 8px ${BRAND.green}`,
          }} />
          {status}
        </div>

        {/* Name + credential strap at the bottom. Dark gradient fade from
            the image so text stays legible regardless of what's behind it. */}
        {(name || credential) && (
          <div style={{
            position: 'absolute', left: 0, right: 0, bottom: 0,
            padding: '2.5rem 1rem 1rem',
            background: 'linear-gradient(to top, rgba(13,43,69,.85), transparent)',
            color: 'white',
            fontFamily: 'Plus Jakarta Sans, sans-serif',
          }}>
            {name && (
              <div style={{ fontWeight: 700, fontSize: '1rem', lineHeight: 1.2 }}>
                {name}
              </div>
            )}
            {credential && (
              <div style={{ fontSize: '.75rem', opacity: .85, marginTop: 2 }}>
                {credential}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
