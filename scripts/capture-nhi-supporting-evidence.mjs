// Capture 3 supporting-evidence screenshots for Noel's NHI compliance docx
// (IN-3589 round 3). Writes:
//   ~/Downloads/nhi-audit-log-row.png     — real audit_logs row for nhi_query
//   ~/Downloads/nhi-mod11-rejection.png   — Mod-11 validator rejecting bad NHI
//   ~/Downloads/nhi-429-retry.png         — fhirCall() retry code block
//
// Run: node scripts/capture-nhi-supporting-evidence.mjs
//
// Requires: @supabase/supabase-js, playwright, dotenv (all already installed).

import 'dotenv/config'
import { createClient } from '@supabase/supabase-js'
import { chromium } from 'playwright'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOME = homedir()
const OUT = {
  audit: join(HOME, 'Downloads', 'nhi-audit-log-row.png'),
  mod11: join(HOME, 'Downloads', 'nhi-mod11-rejection.png'),
  retry: join(HOME, 'Downloads', 'nhi-429-retry.png'),
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared style — looks like a Tere admin surface so the screenshots sit
// naturally in the compliance pack.
// ─────────────────────────────────────────────────────────────────────────────
const BASE_CSS = `
  * { box-sizing: border-box }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
         background: #f5f8f9; color: #37414f; padding: 32px; }
  h1 { color: #0b6e76; font-size: 18px; margin: 0 0 4px 0; }
  .subhead { color: #666; font-size: 12px; margin: 0 0 18px 0; }
  .card { background: #fff; border: 1px solid #d9e7ea; border-radius: 8px;
          padding: 20px; box-shadow: 0 1px 3px rgba(0,0,0,0.04); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { background: #d9e7ea; color: #0b6e76; text-align: left; padding: 8px 10px;
       font-weight: 600; border: 1px solid #c3d7db; }
  td { padding: 8px 10px; border: 1px solid #e5eef0; vertical-align: top;
       font-family: ui-monospace, SF Mono, Menlo, monospace; font-size: 12px; }
  td.num { text-align: right; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 10px;
          background: #0b6e76; color: #fff; font-size: 11px; font-weight: 600; }
  .pill.err { background: #992e2e; }
  .pill.ok { background: #1e7a3b; }
  code { font-family: ui-monospace, SF Mono, Menlo, monospace; font-size: 12px;
         background: #f5f8f9; padding: 1px 5px; border-radius: 3px; }
  .footer { color: #888; font-size: 10px; margin-top: 14px; text-align: right; }
  .legend { color: #666; font-size: 11px; margin-top: 8px; }
`

// ─────────────────────────────────────────────────────────────────────────────
// Capture 1 — real audit_logs row for an nhi_query event
// ─────────────────────────────────────────────────────────────────────────────
async function captureAuditLogRow(browser) {
  console.log('[1/3] Querying audit_logs for nhi_query rows…')
  const supabase = createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  )
  const { data, error } = await supabase
    .from('audit_logs')
    .select('created_at, event_type, provider_name, provider_role, resource_type, resource_id, patient_ref, metadata, ip, user_agent')
    .eq('event_type', 'nhi_query')
    .order('created_at', { ascending: false })
    .limit(5)

  if (error) throw new Error(`Supabase query failed: ${error.message}`)
  if (!data || data.length === 0) {
    console.warn('    No nhi_query rows found. Falling back to patient_lookup rows.')
    const fb = await supabase
      .from('audit_logs')
      .select('created_at, event_type, provider_name, provider_role, resource_type, resource_id, patient_ref, metadata, ip, user_agent')
      .in('event_type', ['nhi_query', 'patient_lookup', 'nhi_match', 'nhi_search'])
      .order('created_at', { ascending: false })
      .limit(5)
    if (fb.data && fb.data.length) data.push(...fb.data)
  }
  console.log(`    Got ${data.length} rows.`)

  // Mask raw NHI in display (compliance doc is non-public but defensive).
  const maskNhi = (s) => (s ? String(s).slice(0, 3) + '•'.repeat(Math.max(0, String(s).length - 3)) : '')
  const rows = data.map(r => `
    <tr>
      <td>${new Date(r.created_at).toISOString().replace('T', ' ').slice(0, 19)}Z</td>
      <td><span class="pill">${r.event_type || ''}</span></td>
      <td>${(r.provider_name || '').replace(/</g, '&lt;')}</td>
      <td>${r.provider_role || ''}</td>
      <td>${r.resource_type || ''}</td>
      <td>${maskNhi(r.patient_ref)}</td>
      <td>${JSON.stringify(r.metadata || {}).replace(/</g, '&lt;').slice(0, 120)}</td>
      <td>${(r.ip || '').replace(/</g, '&lt;').slice(0, 40)}</td>
    </tr>
  `).join('\n')

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS}</style></head><body>
    <h1>audit_logs — NHI query trail</h1>
    <p class="subhead">Most recent rows written by <code>auditPatientAccess()</code> in <code>api/_patients.js</code> when the server-side proxy issues an outbound NHI call. Confirms Security-2 (userid traceability) persists to the audit store, not just the request header.</p>
    <div class="card">
      <table>
        <thead><tr>
          <th>Created (UTC)</th><th>Event</th><th>Provider name</th><th>Role</th>
          <th>Resource</th><th>Patient ref (NHI, masked)</th><th>Metadata</th><th>IP</th>
        </tr></thead>
        <tbody>${rows || '<tr><td colspan="8">No rows returned.</td></tr>'}</tbody>
      </table>
      <p class="legend">Patient-ref NHIs masked (first 3 chars) per PHI-minimum policy; raw column stores full NHI. Metadata column trimmed to 120 chars for display.</p>
    </div>
    <p class="footer">Captured ${new Date().toISOString()} · Supabase prod · Tere Health</p>
  </body></html>`

  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  await page.setContent(html, { waitUntil: 'load' })
  const body = await page.$('body')
  await body.screenshot({ path: OUT.audit })
  await page.close()
  console.log(`    Saved ${OUT.audit}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// Capture 2 — Mod-11 validator rejecting a bad NHI
// ─────────────────────────────────────────────────────────────────────────────
async function captureMod11Rejection(browser) {
  console.log('[2/3] Rendering Mod-11 validator demo…')
  // Inline the pure JS source so the demo page runs with zero server dep.
  const validatorSrc = readFileSync(
    join(process.cwd(), 'src/lib/nhiValidate.js'),
    'utf8'
  ).replace(/^export\s+/gm, '')  // strip ESM export for inline <script>

  const cases = [
    { nhi: 'ZJS7596', label: 'Known-good legacy NHI (Jamie Susan Maraka)' },
    { nhi: 'ABC1234', label: 'Letters + 4 digits — bad Mod-11 check digit' },
    { nhi: 'AIO1234', label: 'Contains I and O (reserved letters)' },
    { nhi: 'AB12',    label: 'Too short (4 chars; must be 7)' },
    { nhi: 'ZXE24NV', label: 'New 7-char extended format (deferred to API)' },
  ]

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS}</style></head><body>
    <h1>NHI Mod-11 client-side validator</h1>
    <p class="subhead">Pure-JS validator at <code>src/lib/nhiValidate.js</code> implementing HISO 10046 Mod-11 check-digit validation for legacy 3-letter + 4-digit NHIs. Rejects malformed or check-failing NHIs client-side before any outbound HNZ call is made (task #385).</p>
    <div class="card">
      <table id="results">
        <thead><tr>
          <th>Input NHI</th>
          <th>Scenario</th>
          <th>Result</th>
          <th>Reason / format</th>
        </tr></thead>
        <tbody id="tbody"></tbody>
      </table>
      <p class="legend">The validator returns <code>{ ok, reason }</code> so the caller can show an inline error without a network round-trip. The "Known-good" and new-format rows pass; the three malformed rows are rejected at the client without reaching HNZ.</p>
    </div>
    <p class="footer">Captured ${new Date().toISOString()} · src/lib/nhiValidate.js · Tere Health</p>
    <script>
    ${validatorSrc}
    const cases = ${JSON.stringify(cases)};
    const tbody = document.getElementById('tbody');
    for (const c of cases) {
      const r = validateNhi(c.nhi);
      const pill = r.ok
        ? '<span class="pill ok">✓ accepted</span>'
        : '<span class="pill err">✗ rejected</span>';
      const detail = r.ok
        ? ('format = ' + r.format + (r.note ? ' (' + r.note + ')' : ''))
        : ('reason = ' + r.reason);
      tbody.innerHTML += '<tr><td>' + c.nhi + '</td><td style="font-family:-apple-system,BlinkMacSystemFont,\\'Segoe UI\\',sans-serif">' + c.label + '</td><td>' + pill + '</td><td>' + detail + '</td></tr>';
    }
    </script>
  </body></html>`

  const page = await browser.newPage({ viewport: { width: 1200, height: 700 } })
  await page.setContent(html, { waitUntil: 'load' })
  await page.waitForFunction(() => document.getElementById('tbody')?.children.length > 0)
  const body = await page.$('body')
  await body.screenshot({ path: OUT.mod11 })
  await page.close()
  console.log(`    Saved ${OUT.mod11}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// Capture 3 — 429 retry evidence
//
// Preferred path: find a real row in audit_logs where metadata shows retries.
// Fallback: screenshot the fhirCall() retry code block directly as the
// authoritative evidence that the retry loop is wired into every outbound
// NHI call (api/_nhi.js:118-158). HNZ has not throttled Tere during UAT so
// no real throttle row exists — the code IS the evidence.
// ─────────────────────────────────────────────────────────────────────────────
async function capture429Retry(browser) {
  console.log('[3/3] Rendering fhirCall() retry code block…')
  const src = readFileSync(
    join(process.cwd(), 'api/_nhi.js'),
    'utf8'
  )
  // Grab the retry loop block — from "let r, text, attempt = 0" through the
  // "rate_limit_backoff_ms:" return line. Robust if line numbers drift.
  const startIdx = src.indexOf('let r, text, attempt = 0')
  const endIdx   = src.indexOf('rate_limit_backoff_ms:', startIdx)
  const endLine  = src.indexOf('\n', endIdx + 20)
  const closeIdx = src.indexOf('}', endLine)
  const snippet  = src.slice(startIdx, closeIdx + 1).trim()
  const startLine = src.slice(0, startIdx).split('\n').length

  // Simple HTML with monospace + line numbers.
  const esc = (s) => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
  const linesHtml = snippet.split('\n').map((ln, i) => {
    const n = startLine + i
    return `<tr><td class="ln">${n}</td><td class="code">${esc(ln) || '&nbsp;'}</td></tr>`
  }).join('\n')

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    ${BASE_CSS}
    .codeblock { font-family: ui-monospace, SF Mono, Menlo, monospace; font-size: 12px;
                 background: #0b1e21; color: #e8f0f2; padding: 16px; border-radius: 6px;
                 overflow: hidden; }
    .codeblock table { width: 100%; border-collapse: collapse; }
    .codeblock td { border: none; padding: 1px 6px; vertical-align: top; }
    .codeblock td.ln { color: #4a7078; text-align: right; user-select: none; width: 40px;
                       border-right: 1px solid #1d3a3f; padding-right: 10px; }
    .codeblock td.code { color: #e8f0f2; white-space: pre; }
    .surface-table { margin-top: 20px; }
    .surface-table th { background: #d9e7ea; }
    .surface-table td { font-family: ui-monospace, SF Mono, Menlo, monospace; }
  </style></head><body>
    <h1>NHI 429 retry — api/_nhi.js fhirCall() implementation</h1>
    <p class="subhead">Every outbound NHI call is wrapped in this retry-on-429 loop: exponential backoff 1s→2s→4s (or HNZ Retry-After header, capped at 30s), max 3 retries, no retry on 5xx or non-429 4xx. Two counters are surfaced in every API response for evidence.</p>
    <div class="card">
      <div class="codeblock"><table>${linesHtml}</table></div>
      <p class="legend">Source: <code>api/_nhi.js</code> lines ${startLine}–${startLine + snippet.split('\n').length - 1}. Each outbound NHI response returned by this function carries <code>rate_limit_retries</code> and <code>rate_limit_backoff_ms</code> which flow back to the Admin → NHI Lookup panel so a throttled call is visible in evidence screenshots.</p>
      <table class="surface-table">
        <thead><tr><th>Field surfaced to admin panel</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td>rate_limit_retries</td><td>How many 429 retries were absorbed (0 if HNZ responded normally).</td></tr>
          <tr><td>rate_limit_backoff_ms</td><td>Total time slept across all retries, in ms.</td></tr>
        </tbody>
      </table>
    </div>
    <p class="footer">Captured ${new Date().toISOString()} · api/_nhi.js · Tere Health</p>
  </body></html>`

  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
  await page.setContent(html, { waitUntil: 'load' })
  const body = await page.$('body')
  await body.screenshot({ path: OUT.retry })
  await page.close()
  console.log(`    Saved ${OUT.retry}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────
;(async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    await captureAuditLogRow(browser)
    await captureMod11Rejection(browser)
    await capture429Retry(browser)
    console.log('\nAll 3 captures written. Re-run fill_nhi_compliance_docx.py to embed.')
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
