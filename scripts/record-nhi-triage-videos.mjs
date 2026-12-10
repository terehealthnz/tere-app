#!/usr/bin/env node
// scripts/record-nhi-triage-videos.mjs
//
// Video-recording companion to tests/e2e/nhi-compliance-screenshots.spec.ts
// Pass 2 (patient triage). Instead of a single frozen screenshot at the NHI
// result moment, each scenario is recorded end-to-end so reviewer Noel Babu
// (IN-3589) can watch the whole patient journey (consent -> chief complaint
// -> name -> DOB -> ... -> NHI result).
//
// One fresh browser context per scenario (no shared state). Each context is
// recorded via Playwright's built-in recordVideo option; closing the context
// flushes the .webm file. We then rename it to triage-{id}.webm.
//
// Important safety constraint: we stop at the NHI lookup result bubble. The
// patient flow is NOT taken past NHI (no pharmacy pick, no payment, no
// consult reaches 'waiting'), so no money is charged and no provider is
// paged.
//
// Scenarios mirror TRIAGE_SCENARIOS in nhi-compliance-screenshots.spec.ts.
// Run:
//   node scripts/record-nhi-triage-videos.mjs
//
// Deps: @playwright/test is already a devDep; its bundled `playwright`
// package provides chromium. No extra install step needed.

import { chromium } from 'playwright'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const PROD = 'https://terehealth.co.nz'
const OUT_DIR = path.join(os.homedir(), 'Downloads', 'nhi-shots', 'videos')
const LOG_PATH = path.join(os.homedir(), 'Downloads', 'nhi-shots', 'triage-log.txt')

fs.mkdirSync(OUT_DIR, { recursive: true })

const VIEWPORT = { width: 1280, height: 900 }

// Same 7 scenarios as spec Pass 2.
const TRIAGE_SCENARIOS = [
  { id: 'match-1',     given: 'Noah',           family: 'Owen',      dob: '1949-10-30', note: 'Match-1 Noah Owen (unique demographic match)' },
  { id: 'match-2',     given: 'Summer Barbara', family: 'MacKenzie', dob: '',           note: 'Match-2 Summer MacKenzie (HNZ 422 - missing DOB)' },
  { id: 'match-3',     given: 'Compliance',     family: 'Thebook',   dob: '2003-07-03', note: 'Match-3 Compliance Thebook (9-result bundle)' },
  { id: 'match-err-1', given: 'Rhetoric',       family: '',          dob: '',           note: 'Match-Err-1 missing family name (NamePicker halt)' },
  { id: 'match-err-2', given: '',               family: '',          dob: '1954-09-28', note: 'Match-Err-2 missing name (NamePicker halt)' },
  { id: 'validate-1',  given: 'Jamie',          family: 'Maraka',    dob: '1977-08-25', note: 'Validate-1 Jamie Maraka (certain match)' },
  { id: 'validate-3',  given: 'Jaime',          family: 'Jones',     dob: '1979-06-10', note: 'Validate-3 Jaime Jones (server auto-confirms, anomaly)' },
]

// Pacing: Noel is watching this video, so artificial 1s pauses make the flow
// legible rather than a blur.
const PACE_MS = 1000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitForText(page, re, timeout = 25000) {
  await page.locator(`text=${re instanceof RegExp ? re.source : re}`).first().waitFor({ state: 'visible', timeout })
}

async function completeConsent(page) {
  await page.locator('text=Before we begin').first().waitFor({ state: 'visible', timeout: 20000 })
  await sleep(PACE_MS)
  await page.click('[data-testid="hdc-consent-checkbox"]')
  await sleep(400)
  await page.click('[data-testid="prescribing-acknowledge"]')
  await sleep(400)
  const yes = page.locator('[data-testid="research-yes"]')
  const no  = page.locator('[data-testid="research-no"]')
  if (await yes.isVisible({ timeout: 1000 }).catch(() => false)) {
    await yes.click()
  } else if (await no.isVisible({ timeout: 1000 }).catch(() => false)) {
    await no.click()
  }
  await sleep(500)
  await page.click('[data-testid="consent-continue"]')
}

async function fillNamePicker(page, given, family) {
  // NamePicker only renders when AITriage reaches step.type==='name_picker'
  // AND tereTyping is false. On first mount the greeting message "types" in
  // first (simulated typing animation), then the picker appears. On prod this
  // can take 5-12s depending on message length + network, so give it 45s.
  await page.locator('input[aria-label="First name"]').waitFor({ state: 'visible', timeout: 45000 })
  await sleep(PACE_MS)
  await page.locator('input[aria-label="First name"]').fill(given)
  await sleep(400)
  await page.locator('input[aria-label="Last name"]').fill(family)
  await sleep(600)
  if (!given.trim() || !family.trim()) {
    // Pickers block submission. Let the UI dwell so Continue stays visibly
    // disabled in the capture.
    await sleep(2500)
    return 'blocked'
  }
  const cont = page.locator('button', { hasText: /^Continue$/ }).last()
  await cont.click()
  return 'submitted'
}

async function fillDobPicker(page, dobYmd) {
  await page.locator('input[aria-label="Day of birth"]').waitFor({ state: 'visible', timeout: 15000 })
  await sleep(PACE_MS)
  if (!dobYmd || !/^\d{4}-\d{2}-\d{2}$/.test(dobYmd)) {
    // DobPicker blocked state.
    await sleep(2500)
    return 'blocked'
  }
  const [y, m, d] = dobYmd.split('-')
  await page.locator('input[aria-label="Day of birth"]').fill(String(parseInt(d, 10)))
  await sleep(300)
  try {
    await page.locator('select[aria-label="Month of birth"]').selectOption({ value: String(parseInt(m, 10)) })
  } catch {
    await page.locator('select[aria-label="Month of birth"]').selectOption({ index: parseInt(m, 10) })
  }
  await sleep(300)
  await page.locator('input[aria-label="Year of birth"]').fill(y)
  await sleep(500)
  const cont = page.locator('button', { hasText: /^Continue$/ }).last()
  await cont.click()
  return 'submitted'
}

async function fillPhonePicker(page) {
  // PhonePicker starts with a blank country dial (Rebecca Au 2026-11-10 fix
  // — no silent +64 default). Phone input is disabled until a country is
  // picked (PhonePicker.jsx:205). We pick NZ, wait for the disabled
  // attribute to clear, then type the LOCAL number only (picker joins the
  // +64 itself; typing "+64..." would double-stamp the prefix).
  const countrySelect = page.locator('select[aria-label="Country dial code"]').first()
  await countrySelect.waitFor({ state: 'visible', timeout: 20000 })
  await sleep(PACE_MS)
  await countrySelect.selectOption('+64')
  await sleep(500)

  const phoneInput = page.locator('input[aria-label="Phone number"]').first()
  await phoneInput.waitFor({ state: 'visible', timeout: 5000 })
  // Wait for the disabled attribute to clear after country pick (React re-render).
  await page.waitForFunction(
    () => {
      const el = document.querySelector('input[aria-label="Phone number"]')
      return el && !el.disabled
    },
    { timeout: 5000 }
  ).catch(() => {})
  await phoneInput.fill('211234567')
  await sleep(600)

  const continueBtn = page.locator('button', { hasText: /^Continue$/ }).last()
  if (await continueBtn.isEnabled({ timeout: 1000 }).catch(() => false)) {
    await continueBtn.click()
  } else {
    await page.keyboard.press('Enter')
  }
}

async function sendChat(page, text) {
  const input = page.locator('[data-testid="triage-input"]')
  await input.waitFor({ state: 'visible', timeout: 15000 })
  await sleep(PACE_MS)
  await input.click()
  await input.fill(text)
  await sleep(400)
  await page.keyboard.press('Enter')
}

async function fillAddressPicker(page) {
  const addr = '12 Test Street, Picton 7220'
  // AddressAutocomplete has its own text input with the "Start typing your
  // address…" placeholder (AITriage.jsx:1962). It does NOT render the shared
  // triage-input testid during address_picker steps.
  const input = page.locator('input[placeholder*="your address"]').first()
  await input.waitFor({ state: 'visible', timeout: 30000 })
  await sleep(PACE_MS)
  await input.fill(addr)
  await sleep(800)
  const useTyped = page.locator('button', { hasText: /^Continue$/ }).last()
  if (await useTyped.isVisible({ timeout: 1500 }).catch(() => false)) {
    await useTyped.click()
  } else {
    await page.keyboard.press('Enter')
  }
}

async function skipChipMulti(page) {
  // ChipMultiSelect offers two submit paths: a one-tap "No ..." button
  // (ChipMultiSelect.jsx:77-83) which auto-fires onSubmit, OR a Continue
  // button labelled "Continue →" (not "Continue") that's disabled while
  // the selection is empty. The None button is the cleaner path and more
  // legible in the video. The English labels are "No medical conditions",
  // "No regular medications", "No known allergies" (i18n chip_none_*).
  const none = page.locator('button', { hasText: /^No (medical conditions|regular medications|known allergies)$/ }).first()
  try {
    await none.waitFor({ state: 'visible', timeout: 20000 })
    await sleep(PACE_MS)
    await none.click()
    return
  } catch {
    // Fallback: click Continue →. The arrow is a literal glyph in the label
    // so the old /^Continue$/ regex would never match.
    const cont = page.locator('button', { hasText: /Continue/ }).last()
    await cont.waitFor({ state: 'visible', timeout: 5000 })
    await cont.click()
  }
}

async function clickYes(page) {
  const re = /^Yes$/i
  await page.locator('button', { hasText: re }).first().waitFor({ state: 'visible', timeout: 15000 })
  await sleep(PACE_MS)
  await page.locator('button', { hasText: re }).first().click()
}

async function runScenario(browser, sc) {
  const t0 = Date.now()
  const outcome = { id: sc.id, note: sc.note, status: 'ok', durationMs: 0, videoPath: null, sizeKb: 0, resultText: '' }

  const context = await browser.newContext({
    viewport: VIEWPORT,
    recordVideo: {
      dir: OUT_DIR,
      size: VIEWPORT,
    },
    // No persisted auth; fresh "incognito" state per scenario.
    storageState: undefined,
  })
  const page = await context.newPage()

  // Capture console + network errors so we can see what the chat page is
  // actually doing if a wait fails. Printed to stdout with the scenario id.
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log(`  [${sc.id}] console.error: ${msg.text().slice(0, 200)}`)
  })
  page.on('pageerror', (err) => {
    console.log(`  [${sc.id}] pageerror: ${String(err.message || err).slice(0, 200)}`)
  })

  try {
    // 1. Consent.
    await page.goto(`${PROD}/consent`, { waitUntil: 'networkidle', timeout: 45000 })
    await completeConsent(page)

    // 2. Chat page landing. First step is 'greeting' with type='name_picker',
    //    so [data-testid="triage-input"] is NOT rendered (AITriage.jsx:2106
    //    hides it for picker steps). Wait for the Kia ora greeting bubble
    //    instead, which is always rendered regardless of step type. Then
    //    fillNamePicker handles its own wait for the First name input.
    await page.locator('text=/Kia ora|What.?s your full name/i').first()
      .waitFor({ state: 'visible', timeout: 30000 })
    await sleep(PACE_MS)

    // 3. Name.
    const nameResult = await fillNamePicker(page, sc.given, sc.family)
    if (nameResult === 'blocked') {
      outcome.status = 'blocked_at_name'
      outcome.resultText = 'NamePicker blocked (missing given or family)'
      await sleep(2500)
      return outcome
    }

    // 4. DOB.
    const dobResult = await fillDobPicker(page, sc.dob)
    if (dobResult === 'blocked') {
      outcome.status = 'blocked_at_dob'
      outcome.resultText = 'DobPicker blocked (no DOB entered)'
      await sleep(2500)
      return outcome
    }

    // 5. Phone -> Email -> Address -> Complaint.
    await fillPhonePicker(page)
    await sendChat(page, 'playwright+nhi@example.com')
    await fillAddressPicker(page)
    await sendChat(page, 'Routine general check-up for HNZ NHI compliance review. No clinical issue.')

    // 6. Chip steps: history, medications, allergies (submit "None" via empty Continue).
    await skipChipMulti(page)
    await skipChipMulti(page)
    await skipChipMulti(page)

    // 7. NHI ToU.
    await page.locator('text=NHI Terms of Use').first().waitFor({ state: 'visible', timeout: 25000 })
    await sleep(PACE_MS)
    await clickYes(page)

    // 8. Wait for NHI result bubble.
    const resultRe = /Identity confirmed|Found .*? born|We couldn.t auto-match/i
    try {
      await page.locator(`text=${resultRe.source}`).last().waitFor({ state: 'visible', timeout: 30000 })
      // Capture the exact text so we can log it next to the file.
      const matches = await page.locator(`text=${resultRe.source}`).allTextContents()
      outcome.resultText = (matches[matches.length - 1] || '').slice(0, 240)
    } catch {
      outcome.resultText = '(no NHI result bubble seen in 30s)'
    }
    outcome.status = 'ok'

    // 9. Let the final frame dwell ~2.5s so Noel can pause on it.
    await page.waitForLoadState('networkidle').catch(() => {})
    await sleep(2500)
  } catch (err) {
    outcome.status = 'error'
    outcome.resultText = String(err && err.message || err).slice(0, 240)
    // Screenshot the page state at failure so we can see what the browser
    // actually had on screen when the wait died. Saved next to the video.
    try {
      const shotPath = path.join(OUT_DIR, `triage-${sc.id}-ERROR.png`)
      await page.screenshot({ path: shotPath, fullPage: true })
      outcome.resultText = `${outcome.resultText} [screenshot: ${shotPath}]`
    } catch { /* screenshot best-effort */ }
  } finally {
    // Closing the context flushes the video to disk.
    await context.close()
    outcome.durationMs = Date.now() - t0

    // Playwright writes a random-id .webm; find the newest file and rename.
    try {
      const files = fs.readdirSync(OUT_DIR)
        .filter((f) => f.endsWith('.webm') && !f.startsWith('triage-'))
        .map((f) => ({ f, t: fs.statSync(path.join(OUT_DIR, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
      if (files.length) {
        const src = path.join(OUT_DIR, files[0].f)
        const dst = path.join(OUT_DIR, `triage-${sc.id}.webm`)
        if (fs.existsSync(dst)) fs.unlinkSync(dst)
        fs.renameSync(src, dst)
        outcome.videoPath = dst
        outcome.sizeKb = Math.round(fs.statSync(dst).size / 1024)
      }
    } catch (renameErr) {
      outcome.resultText = `${outcome.resultText} [rename failed: ${renameErr.message}]`
    }
  }

  return outcome
}

async function main() {
  console.log(`[record-nhi-triage-videos] Launching Chromium ...`)
  // Headed so Noel's video has the real patient-visible render; also lets us
  // see progress live if run locally. Can be flipped to headless if needed.
  const browser = await chromium.launch({ headless: true })

  const results = []
  for (const sc of TRIAGE_SCENARIOS) {
    console.log(`\n[${sc.id}] ${sc.note}`)
    const r = await runScenario(browser, sc)
    console.log(`  status=${r.status} duration=${(r.durationMs / 1000).toFixed(1)}s size=${r.sizeKb}KB`)
    console.log(`  video=${r.videoPath || '(none)'} result="${r.resultText}"`)
    results.push(r)
  }

  await browser.close()

  // Write triage-log.txt.
  const lines = []
  lines.push(`NHI triage video recording run - ${new Date().toISOString()}`)
  lines.push(`Target: ${PROD}`)
  lines.push(`Viewport: ${VIEWPORT.width}x${VIEWPORT.height}`)
  lines.push('')
  lines.push('scenario_id | video_path | duration_s | size_kb | outcome | result_text')
  lines.push('------------+------------+------------+---------+---------+------------')
  for (const r of results) {
    lines.push(
      `${r.id} | ${r.videoPath || '(missing)'} | ${(r.durationMs / 1000).toFixed(1)} | ${r.sizeKb} | ${r.status} | ${r.resultText}`
    )
  }
  lines.push('')
  const totalSec = results.reduce((a, r) => a + r.durationMs, 0) / 1000
  lines.push(`Total: ${results.length} scenarios, ${totalSec.toFixed(1)}s elapsed`)
  fs.writeFileSync(LOG_PATH, lines.join('\n') + '\n')
  console.log(`\nLog written: ${LOG_PATH}`)

  // Non-zero exit if any scenario errored outright. Blocked-at-picker is
  // expected behaviour for Match-Err-* and does NOT fail the run.
  const errored = results.filter((r) => r.status === 'error')
  if (errored.length) {
    console.error(`\n${errored.length} scenario(s) errored:`)
    for (const e of errored) console.error(`  ${e.id}: ${e.resultText}`)
    process.exit(1)
  }
  console.log('\nAll scenarios completed.')
}

main().catch((err) => {
  console.error(err)
  process.exit(2)
})
