#!/usr/bin/env node
// scripts/record-nhi-round3-provider-verify.mjs
//
// IN-3589 Round 3 (Noel Babu 2026-12-20) provider-side evidence capture.
//
// For each of the 3 HNZ test personas we seeded in Supabase
// (supabase/one-shot/2026-12-20_nhi_round3_test_consults.sql), this script:
//
//   1. Opens Chromium headed so Patrick can log in once + pass MFA.
//   2. Pauses for stdin ENTER (Patrick completes login).
//   3. For each consult ID (passed via env var ROUND3_CONSULT_IDS):
//        a. Navigates to /clinician/patient/<id>.
//        b. Waits for the yellow "Unverified NHI candidate from Health NZ"
//           card to render — this proves the provider-initiated server-side
//           $match fired, got a candidate, and the UI displays it.
//        c. Screenshots `provider-verify-<persona>-01-candidate.png`.
//        d. Clicks the "✓ Verify NHI" button.
//        e. Waits for the green "NHI verified against HNZ" banner.
//        f. Screenshots `provider-verify-<persona>-02-verified.png`.
//        g. Flushes the per-context .webm video to disk, renames to
//           `provider-verify-<persona>.webm`.
//
// Usage:
//   # After running supabase/one-shot/2026-12-20_nhi_round3_test_consults.sql,
//   # paste the three consult UUIDs from the RAISE NOTICE output:
//   ROUND3_CONSULT_IDS="noah=<uuid>,jamie=<uuid>,compliance=<uuid>" \
//     node scripts/record-nhi-round3-provider-verify.mjs
//
// Output:
//   ~/Downloads/nhi-round3/  (webm videos + PNG screenshots + log)
//
// Deps: @playwright/test is already a devDep; its bundled `playwright`
// package provides chromium.

import { chromium } from 'playwright'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import readline from 'node:readline'

const PROD = 'https://terehealth.co.nz'
const OUT_DIR = path.join(os.homedir(), 'Downloads', 'nhi-round3')
const LOG_PATH = path.join(OUT_DIR, 'provider-verify-log.txt')
fs.mkdirSync(OUT_DIR, { recursive: true })

const VIEWPORT = { width: 1440, height: 900 }
const PACE_MS = 1000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function parseIds(raw) {
  // "noah=<uuid>,jamie=<uuid>,compliance=<uuid>" → ordered scenarios.
  // Falls back to reading from ROUND3_NOAH / ROUND3_JAMIE /
  // ROUND3_COMPLIANCE env vars if the combined format isn't supplied.
  const map = {}
  if (raw) {
    for (const part of raw.split(',')) {
      const [k, v] = part.split('=').map(x => x.trim())
      if (k && v) map[k.toLowerCase()] = v
    }
  }
  map.noah       ||= process.env.ROUND3_NOAH || ''
  map.jamie      ||= process.env.ROUND3_JAMIE || ''
  map.compliance ||= process.env.ROUND3_COMPLIANCE || ''
  return map
}

function promptEnter(message) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(`\n${message}\nPress ENTER to continue...`, () => { rl.close(); resolve() })
  })
}

const IDS = parseIds(process.env.ROUND3_CONSULT_IDS || '')
const SCENARIOS = [
  { key: 'noah',       label: 'Noah Owen (Match-1)',           consult: IDS.noah,       hnzNameLike: /Noah\s+Owen/i },
  { key: 'jamie',      label: 'Jamie Maraka (Validate-1)',     consult: IDS.jamie,      hnzNameLike: /Jamie\s+.*Maraka/i },
  { key: 'compliance', label: 'Compliance Thebook (Match-3)',  consult: IDS.compliance, hnzNameLike: /Compliance\s+.*Thebook/i },
]

const missing = SCENARIOS.filter(s => !s.consult)
if (missing.length) {
  console.error('Missing consult IDs. Pass via ROUND3_CONSULT_IDS="noah=<uuid>,jamie=<uuid>,compliance=<uuid>"')
  console.error('Missing:', missing.map(s => s.key).join(', '))
  process.exit(2)
}

async function runScenario(browser, sc) {
  const t0 = Date.now()
  const out = { ...sc, status: 'ok', durationMs: 0, videoPath: null, sizeKb: 0, notes: [] }

  const context = await browser.newContext({
    viewport: VIEWPORT,
    recordVideo: { dir: OUT_DIR, size: VIEWPORT },
    // Keep the auth state from the pause-gate login by sharing the
    // storage context across contexts in the same browser session. We
    // pre-grab storage after login and pass it in here.
    storageState: sc._storageState,
  })
  const page = await context.newPage()
  page.on('console', m => { if (m.type() === 'error') out.notes.push(`console.error: ${m.text().slice(0, 200)}`) })
  page.on('pageerror', e => { out.notes.push(`pageerror: ${String(e.message || e).slice(0, 200)}`) })

  try {
    await page.goto(`${PROD}/clinician/patient/${encodeURIComponent(sc.consult)}`, { waitUntil: 'networkidle', timeout: 60000 })

    // Wait for the chart shell to settle. Depends on the "Patient information"
    // header rendering — that's always present once the consult + nhiCheck
    // first fetches have landed.
    await page.locator('text=Patient information').first().waitFor({ state: 'visible', timeout: 45000 })
    await sleep(PACE_MS)

    // Wait for the Verify card. The server-initiated $match can take 3-8s
    // on the first open (HNZ round-trip + patient row write). We give it
    // up to 30s, then screenshot the card state.
    await page.locator('text=/Unverified NHI candidate from Health NZ/i').first()
      .waitFor({ state: 'visible', timeout: 30000 })
    // Let the 4-field compare table fully render before the first screenshot.
    await sleep(1500)

    const shot1 = path.join(OUT_DIR, `provider-verify-${sc.key}-01-candidate.png`)
    await page.screenshot({ path: shot1, fullPage: true })
    out.notes.push(`candidate shot: ${shot1}`)

    // Click Verify NHI.
    const verifyBtn = page.locator('button', { hasText: /Verify NHI/i }).first()
    await verifyBtn.waitFor({ state: 'visible', timeout: 10000 })
    await sleep(PACE_MS)
    await verifyBtn.click()

    // Wait for the green verified banner.
    await page.locator('text=/NHI verified against HNZ/i').first()
      .waitFor({ state: 'visible', timeout: 20000 })
    await sleep(1500)

    const shot2 = path.join(OUT_DIR, `provider-verify-${sc.key}-02-verified.png`)
    await page.screenshot({ path: shot2, fullPage: true })
    out.notes.push(`verified shot: ${shot2}`)

    // Scroll through demographics so the video shows Gender (NHI) + Sex
    // (self-reported) + Preferred name rows, plus the green banner replacing
    // the yellow card. Natural final frame for Noel.
    await page.evaluate(() => window.scrollBy({ top: 200, behavior: 'smooth' }))
    await sleep(2000)
  } catch (err) {
    out.status = 'error'
    out.notes.push(`FAIL: ${String(err.message || err).slice(0, 240)}`)
    try {
      const errPath = path.join(OUT_DIR, `provider-verify-${sc.key}-ERROR.png`)
      await page.screenshot({ path: errPath, fullPage: true })
      out.notes.push(`error shot: ${errPath}`)
    } catch {}
  } finally {
    await context.close()
    out.durationMs = Date.now() - t0

    try {
      const files = fs.readdirSync(OUT_DIR)
        .filter(f => f.endsWith('.webm') && !f.startsWith('provider-verify-'))
        .map(f => ({ f, t: fs.statSync(path.join(OUT_DIR, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
      if (files.length) {
        const src = path.join(OUT_DIR, files[0].f)
        const dst = path.join(OUT_DIR, `provider-verify-${sc.key}.webm`)
        if (fs.existsSync(dst)) fs.unlinkSync(dst)
        fs.renameSync(src, dst)
        out.videoPath = dst
        out.sizeKb = Math.round(fs.statSync(dst).size / 1024)
      }
    } catch (e) {
      out.notes.push(`video rename failed: ${e.message}`)
    }
  }
  return out
}

async function main() {
  console.log(`[round3 provider verify] launching Chromium headed...`)
  const browser = await chromium.launch({ headless: false, args: ['--window-size=1440,900'] })
  const loginContext = await browser.newContext({ viewport: VIEWPORT })
  const loginPage = await loginContext.newPage()
  await loginPage.goto(`${PROD}/clinician/login`, { waitUntil: 'networkidle' })

  await promptEnter(`Log in as Patrick on the opened browser window (email + PIN + MFA). The script will reuse your session for all 3 scenarios.`)

  // Grab the authenticated cookies + localStorage for reuse across the
  // per-scenario contexts (so each gets its own video but the same auth).
  const storageState = await loginContext.storageState()
  await loginContext.close()

  const results = []
  for (const sc of SCENARIOS) {
    console.log(`\n[${sc.key}] ${sc.label} — consult ${sc.consult}`)
    sc._storageState = storageState
    const r = await runScenario(browser, sc)
    console.log(`  status=${r.status} duration=${(r.durationMs / 1000).toFixed(1)}s video=${r.videoPath || '(missing)'} size=${r.sizeKb}KB`)
    for (const n of r.notes) console.log(`  · ${n}`)
    results.push(r)
  }

  await browser.close()

  const lines = []
  lines.push(`IN-3589 Round 3 provider verify capture — ${new Date().toISOString()}`)
  lines.push(`Target: ${PROD}`)
  lines.push(`Viewport: ${VIEWPORT.width}x${VIEWPORT.height}`)
  lines.push('')
  for (const r of results) {
    lines.push(`[${r.key}] ${r.label}`)
    lines.push(`  consult: ${r.consult}`)
    lines.push(`  status:  ${r.status}`)
    lines.push(`  video:   ${r.videoPath || '(missing)'} (${r.sizeKb} KB)`)
    for (const n of r.notes) lines.push(`    · ${n}`)
    lines.push('')
  }
  fs.writeFileSync(LOG_PATH, lines.join('\n') + '\n')
  console.log(`\nLog written: ${LOG_PATH}`)

  const errored = results.filter(r => r.status !== 'ok')
  if (errored.length) {
    console.error(`${errored.length}/${results.length} scenarios errored.`)
    process.exit(1)
  }
  console.log(`\nAll ${results.length} scenarios captured.`)
}

main().catch(err => { console.error(err); process.exit(2) })
