#!/usr/bin/env node
// scripts/record-nhi-round3-provider-verify.mjs
//
// IN-3589 Round 3 (Noel Babu 2026-12-20) provider-side evidence capture.
//
// For each of the 5 HNZ test personas seeded via
// supabase/one-shot/2026-12-20_nhi_round3_test_consults.sql, this script:
//
//   1. Opens Chromium headed so Patrick can log in once + pass MFA.
//   2. Pauses for stdin ENTER (Patrick completes login).
//   3. For each consult ID (passed via env var ROUND3_CONSULT_IDS):
//        a. Navigates to /clinician/patient/<id>.
//        b. Waits up to 30s for either:
//             - the yellow "Unverified NHI candidate" card (happy path)
//             - OR the InfoRow with NHI "— not provided —" (no-match path)
//        c. Screenshots `provider-verify-<persona>-01-state.png`.
//        d. If the Verify card is present, clicks "✓ Verify NHI", waits
//           for the green "NHI verified against HNZ" banner, and
//           screenshots `provider-verify-<persona>-02-verified.png`.
//        e. Flushes the per-context .webm to disk.
//
// Expected per-persona outcome (documented, not enforced):
//   noah       → Verify card (Match-1 unique certain)
//   summer     → No candidate (Match-2: missing DOB blocks $match)
//   compliance → Verify card (Match-3 disambiguated by address) OR
//                ambiguous banner
//   jamie      → Verify card (Validate-1 demographic certain)
//   jaime      → No candidate (Validate-3: no certain match)
//
// Usage:
//   ROUND3_CONSULT_IDS="noah=<uuid>,summer=<uuid>,compliance=<uuid>,jamie=<uuid>,jaime=<uuid>" \
//     node scripts/record-nhi-round3-provider-verify.mjs
//
// Output: ~/Downloads/nhi-round3/ (.webm + .png + log)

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
  const map = {}
  if (raw) {
    for (const part of raw.split(',')) {
      const [k, v] = part.split('=').map(x => x.trim())
      if (k && v) map[k.toLowerCase()] = v
    }
  }
  map.noah       ||= process.env.ROUND3_NOAH || ''
  map.compliance ||= process.env.ROUND3_COMPLIANCE || ''
  map.jamie      ||= process.env.ROUND3_JAMIE || ''
  map.jaime      ||= process.env.ROUND3_JAIME || ''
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
  { key: 'noah',       label: 'Noah Owen (Match-1 — certain demographic match)',           consult: IDS.noah,       expect: 'card' },
  { key: 'compliance', label: 'Compliance Thebook (Match-3 — 9-result bundle)',            consult: IDS.compliance, expect: 'card_or_ambiguous' },
  { key: 'jamie',      label: 'Jamie Maraka (Validate-1 — demographic certain)',           consult: IDS.jamie,      expect: 'card' },
  { key: 'jaime',      label: 'Jaime Jones (Validate-3 — no certain match)',               consult: IDS.jaime,      expect: 'no_match' },
].filter(s => s.consult)

if (SCENARIOS.length === 0) {
  console.error('No consult IDs supplied. Pass via ROUND3_CONSULT_IDS="noah=<uuid>,summer=<uuid>,compliance=<uuid>,jamie=<uuid>,jaime=<uuid>"')
  process.exit(2)
}

async function runScenario(browser, sc) {
  const t0 = Date.now()
  const out = { ...sc, status: 'ok', durationMs: 0, videoPath: null, sizeKb: 0, actual: null, notes: [] }

  const context = await browser.newContext({
    viewport: VIEWPORT,
    recordVideo: { dir: OUT_DIR, size: VIEWPORT },
    storageState: sc._storageState,
  })
  const page = await context.newPage()
  page.on('console', m => { if (m.type() === 'error') out.notes.push(`console.error: ${m.text().slice(0, 200)}`) })
  page.on('pageerror', e => { out.notes.push(`pageerror: ${String(e.message || e).slice(0, 200)}`) })

  try {
    // Set practice_mode=1 BEFORE navigating — sandbox consults
    // (is_practice=TRUE) are filtered out of the normal queue and
    // /api/consultations returns 404 unless the session sees itself in
    // practice mode. We land once on any /clinician path, inject the flag,
    // then navigate to the chart. See src/components/clinician/
    // PracticeModeBanner.jsx for how the UI toggle does the same thing.
    await page.goto(`${PROD}/clinician`, { waitUntil: 'networkidle', timeout: 60000 })
    await page.evaluate(() => {
      try { sessionStorage.setItem('practice_mode', '1') } catch {}
    })
    await page.goto(`${PROD}/clinician/patient/${encodeURIComponent(sc.consult)}`, { waitUntil: 'networkidle', timeout: 60000 })
    await page.locator('text=Patient information').first().waitFor({ state: 'visible', timeout: 45000 })
    await sleep(PACE_MS)

    // Race: Verify card vs chart settled state. Give the server-side
    // $match + GET Patient call up to 30s to complete.
    const verifyCard = page.locator('text=/Unverified NHI candidate from Health NZ/i').first()
    const infoRow    = page.locator('text=/NHI.*not provided|NHI \\(unverified\\)|NHI \\(verified/i').first()
    const deceased   = page.locator('text=/Patient marked deceased in NHI/i').first()

    let seen = null
    try {
      await Promise.race([
        verifyCard.waitFor({ state: 'visible', timeout: 30000 }).then(() => (seen = 'card')),
        deceased.waitFor({ state: 'visible', timeout: 30000 }).then(() => (seen = 'deceased')),
        infoRow.waitFor({ state: 'visible', timeout: 30000 }).then(() => (seen = 'inforow')),
      ])
    } catch {
      seen = 'timeout'
    }
    out.actual = seen
    out.notes.push(`observed state: ${seen}`)
    await sleep(1500)

    const shot1 = path.join(OUT_DIR, `provider-verify-${sc.key}-01-state.png`)
    await page.screenshot({ path: shot1, fullPage: true })
    out.notes.push(`state shot: ${shot1}`)

    if (seen === 'card') {
      const verifyBtn = page.locator('button', { hasText: /Verify NHI/i }).first()
      await verifyBtn.waitFor({ state: 'visible', timeout: 10000 })
      await sleep(PACE_MS)
      await verifyBtn.click()
      await page.locator('text=/NHI verified against HNZ/i').first().waitFor({ state: 'visible', timeout: 20000 })
      await sleep(1500)
      const shot2 = path.join(OUT_DIR, `provider-verify-${sc.key}-02-verified.png`)
      await page.screenshot({ path: shot2, fullPage: true })
      out.notes.push(`verified shot: ${shot2}`)
    } else {
      out.notes.push(`no Verify card rendered — expected for ${sc.expect} persona, captured chart state instead`)
    }

    await page.evaluate(() => window.scrollBy({ top: 250, behavior: 'smooth' }))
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
  console.log(`[round3 provider verify] launching Chromium headed (${SCENARIOS.length} scenarios)`)
  const browser = await chromium.launch({ headless: false, args: ['--window-size=1440,900'] })
  const loginContext = await browser.newContext({ viewport: VIEWPORT })
  const loginPage = await loginContext.newPage()
  await loginPage.goto(`${PROD}/clinician/login`, { waitUntil: 'networkidle' })

  await promptEnter(`Log in on the browser window (email + PIN + MFA). The script reuses your session for all ${SCENARIOS.length} scenarios.`)

  const storageState = await loginContext.storageState()
  await loginContext.close()

  const results = []
  for (const sc of SCENARIOS) {
    console.log(`\n[${sc.key}] ${sc.label}`)
    sc._storageState = storageState
    const r = await runScenario(browser, sc)
    console.log(`  status=${r.status} observed=${r.actual} expected=${r.expect} duration=${(r.durationMs / 1000).toFixed(1)}s video=${r.videoPath || '(none)'} size=${r.sizeKb}KB`)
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
    lines.push(`  consult:  ${r.consult}`)
    lines.push(`  expected: ${r.expect}`)
    lines.push(`  observed: ${r.actual}`)
    lines.push(`  status:   ${r.status}`)
    lines.push(`  video:    ${r.videoPath || '(missing)'} (${r.sizeKb} KB)`)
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
