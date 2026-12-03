// tests/e2e/nhi-compliance-screenshots.spec.ts
//
// Three independent HNZ NHI compliance screenshot passes for reviewer Noel
// Babu (IN-3589). All passes target production (https://terehealth.co.nz).
//
//   Pass 1 - Admin NHI Lookup panel
//     Walks all 22 scenario buttons; output filenames match SCREENSHOT_PATHS
//     in scripts/fill_nhi_compliance_docx.py. Captures land in ~/Downloads/
//     nhi-shots/ at the top level (unchanged; the fill script hardcodes
//     those filenames and relocating them would break the docx build).
//
//   Pass 2 - Patient Triage NHI auto-lookup
//     Drives the public AI triage chat (/consent → /triage) with demographic
//     answers for 7 Match/Validate scenarios and screenshots the chat stream
//     at the moment the NHI auto-lookup result bubble appears. Fresh
//     incognito context, NO LOGIN. Captures land in ~/Downloads/nhi-shots/
//     triage/<id>.png.
//
//     IMPORTANT FLAG (surface to Noel in the fill docx):
//     the patient triage UI does NOT render a distinct "NHI card" - the
//     auto-lookup result is a single chat bubble e.g.
//       "✓ Identity confirmed with Health New Zealand (matched: name, dob).
//        NHI on file: ZJS7596."
//     or for the IN-3589 fix with nhi_hidden:
//       "✓ Identity confirmed with Health New Zealand."
//     We capture the full-page chat stream at that moment so the screenshot
//     contains the entire conversation leading up to it (demographic inputs,
//     NHI ToU acceptance, lookup result). Match-Err-1 / Match-Err-2 the UI
//     refuses to submit the DobPicker / NamePicker; we capture that validation
//     state instead (the Match-Error scenarios are only reachable from the
//     admin pass anyway).
//
//     If Noel asks for a labelled "NHI card" render on the patient side the
//     right surface is likely WaitingRoom or TriageReview - neither renders
//     the auto-match card per current prod. Recommend capturing from the
//     ClinicianPatient chart (Pass 3) for NHI-labelled renders, and the
//     triage chat bubble for the auto-lookup moment itself.
//
//   Pass 3 - Provider ClinicianPatient chart
//     For each known test NHI (14 GETs + 2 Validate matches), calls the
//     admin seed endpoint /api/admin-nhi-sandbox-seed?nhi=<NHI> to create
//     a sandbox consultation and opens the returned chart_url. Screenshots
//     the full chart which renders the NHI as a labelled InfoRow and any
//     active NHI banner (deceased / mismatch / stale). Captures land in
//     ~/Downloads/nhi-shots/chart/<id>.png. The 5 Match scenarios
//     (Match-1/2/3/Err-1/Err-2) don't resolve to a single known NHI from
//     demographics alone, so they're skipped here with a logged N/A note
//     (Match-1 would return ZAT4626 but that's a lookup result, not a known
//     test NHI; keeping it out of the chart pass).
//
// Quality knobs (per Patrick, 2026-12-01):
//   viewport 1440x900, deviceScaleFactor 2 (retina), fullPage: true on every
//   screenshot. Explicit element waits + network idle before capture; scroll
//   to top between scenarios to avoid cropped renders.
//
// Capture hardening (added 2026-12-03 after Patrick flagged clipped admin
// screenshots on the first run):
//   Every screenshot now goes through captureHardened() which:
//     1. opens every closed <details>
//     2. clicks every visible "Show raw/source/HPI/full/all ..." toggle
//        (admin "Show raw FHIR JSON response" lives on NhiResultCard's
//        Request-evidence panel; without this it stays collapsed)
//     3. forces every element with its own overflow:auto|scroll to scroll
//        to max then back to 0 (triggers any virtualised row render; Tere
//        has a maxHeight:200 doc list on ClinicianPatient and maxHeight:400
//        pre blocks on the admin raw-JSON viewer)
//     4. injects a style block setting max-height:none and overflow:visible
//        on everything except fixed/sticky nav - this is the "unclamp"
//        fix for the root cause of the clipping (fullPage captures BODY
//        scroll but not inner overflow regions)
//     5. scrolls body to top, takes fullPage screenshot
//     6. removes the injected style block so next scenario renders normally
//     7. reads back file size and warns if < 50KB (signals a tiny/clipped
//        capture that reviewer needs to recheck)
//   For Match-3 (9-result Bundle, previously clipped) there's also an
//   explicit wait for the "Compliance Thebook" row to appear >= 5 times
//   before capture.
//
// Run (requires manual admin login + MFA at the first + third pause gates):
//   npx playwright test tests/e2e/nhi-compliance-screenshots.spec.ts --headed
//
// To run just one of the three passes:
//   npx playwright test tests/e2e/nhi-compliance-screenshots.spec.ts --headed -g "admin panel"
//   npx playwright test tests/e2e/nhi-compliance-screenshots.spec.ts --headed -g "patient triage"
//   npx playwright test tests/e2e/nhi-compliance-screenshots.spec.ts --headed -g "provider chart"
//
// PREREQUISITE for NHI-GET-8 drift banner (admin pass): seed a stored-patient
// row with NHI=ZCX7065 and intentionally different demographics BEFORE
// running:
//   INSERT INTO patients (nhi, first_name, last_name, dob, address,
//     created_at, updated_at)
//   VALUES ('ZCX7065', 'DifferentFirst', 'OverriddenSurname', '1900-01-01',
//     '99 Wrong Street, Wrongville 0000', NOW(), NOW());
// After capture is complete, delete it:
//   DELETE FROM patients WHERE nhi = 'ZCX7065' AND first_name = 'DifferentFirst';

import { test, expect, Page } from '@playwright/test'
import path from 'path'
import os from 'os'
import fs from 'fs'

const PROD = 'https://terehealth.co.nz'
const OUT          = path.join(os.homedir(), 'Downloads', 'nhi-shots')
const OUT_TRIAGE   = path.join(OUT, 'triage')
const OUT_CHART    = path.join(OUT, 'chart')

for (const d of [OUT, OUT_TRIAGE, OUT_CHART]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true })
}

// Retina + wide-desktop capture settings shared by all three passes.
// deviceScaleFactor: 2 matches a MacBook display; viewport width 1440 is
// what Noel's reviewer screenshots were taken on for the HPI compliance
// pack, keeps rendering consistent between passes.
const HIDPI_VIEWPORT = { width: 1440, height: 900 }
const HIDPI_DSF      = 2

interface Scenario {
  // Button-text prefix (anchored at start). Regex metacharacters escaped at
  // match time; the middle-dot that follows the scenario id (e.g. 'NHI-GET-1 ·')
  // is sufficient to disambiguate from similarly-prefixed labels.
  button: string
  // Output basename. Matches the SCREENSHOT_PATHS dict in fill_nhi_compliance_docx.py.
  file: string
  // Optional distinctive substring to wait for post-click before screenshot
  // (deceased banner, dormant notice, etc). Not required for every scenario.
  waitFor?: string
  note: string
}

const SCENARIOS: Scenario[] = [
  { button: 'NHI-GET-1 ·',       file: '01-nhi-get-1.png',         note: 'GET-1 ZJS7596 positive' },
  { button: 'NHI-GET-2 ·',       file: '02-nhi-get-2.png',         waitFor: 'DECEASED',  note: 'GET-2 ZAT2348 deceased' },
  { button: 'NHI-GET-3 ·',       file: '14-nhi-get-3.png',         note: 'GET-3 ZAT2364 full positive' },
  { button: 'NHI-GET-4 ·',       file: '03-nhi-get-4.png',         note: 'GET-4 ZAT2496 partial DOB' },
  { button: 'NHI-GET-5 ·',       file: '04-nhi-get-5.png',         waitFor: 'Dormant',   note: 'GET-5 ZAT2518 dormant redirect' },
  { button: 'NHI-GET-6 ·',       file: '15-nhi-get-6.png',         note: 'GET-6 ZBE4905 max-length names (name-wrap fix)' },
  { button: 'NHI-GET-7 ·',       file: '16-nhi-get-7.png',         note: 'GET-7 ZUA48EH new 7-char format' },
  { button: 'NHI-GET-8 ·',       file: '17-nhi-get-8.png',         note: 'GET-8 ZCX7065 drift banner (SEED REQUIRED)' },
  { button: 'NHI-GET-9 ·',       file: '18-nhi-get-9.png',         note: 'GET-9 ZJM9567 postal address split' },
  { button: 'NHI-GET-10a ·',     file: '19-nhi-get-10a.png',       note: 'GET-10a ZAU8023 surname only' },
  { button: 'NHI-GET-10b ·',     file: '20-nhi-get-10b.png',       note: 'GET-10b ZAV8657 surname only' },
  { button: 'NHI-GET-10c ·',     file: '21-nhi-get-10c.png',       note: 'GET-10c ZHS7524 multi given names' },
  { button: 'NHI-GET-Neg ·',     file: '05-nhi-get-negative.png',  note: 'GET-Neg ZAA0044 404' },
  { button: 'NHI-GET-Mal ·',     file: '06-nhi-get-malformed.png', note: 'GET-Mal malformed' },
  { button: 'NHI-Match-1 ·',     file: '07-nhi-match-1.png',       note: 'Match-1 Noah Owen (with address)' },
  { button: 'NHI-Match-2 ·',     file: '22-nhi-match-2.png',       note: 'Match-2 Summer MacKenzie (HNZ 422)' },
  { button: 'NHI-Match-3 ·',     file: '23-nhi-match-3.png',       note: 'Match-3 Compliance Thebook (9 results, descending)' },
  { button: 'NHI-Match-Err-1 ·', file: '08-nhi-match-err-1.png',   note: 'Match-Err-1 missing DOB' },
  { button: 'NHI-Match-Err-2 ·', file: '09-nhi-match-err-2.png',   note: 'Match-Err-2 missing name' },
  { button: 'NHI-Validate-1 ·',  file: '10-nhi-validate-1.png',    note: 'Validate-1 Jamie Maraka' },
  { button: 'NHI-Validate-3 ·',  file: '11-nhi-validate-3.png',    note: 'Validate-3 Jaime Jones (negative)' },
  { button: 'NHI-Extra-1 ·',     file: '12-nhi-extra-1.png',       note: 'Extra-1 ZXE24NV new-format' },
]

// ─── Pass 2: Patient Triage scenarios ────────────────────────────────────────
// Only Search / Match scenarios are reachable from patient triage; the
// patient never has to type an NHI to drive the demographic $match path.
// Match-Err-1 (name only, no DOB) and Match-Err-2 (DOB only, no name) will
// not submit through the DobPicker / NamePicker client-side validation;
// we capture whatever the UI shows at that halt (usually the picker in its
// "missing field" amber state), which is the correct evidence that the
// client enforces IG General-1 inputs before any outbound call.
interface TriageScenario {
  id:     string
  given:  string
  family: string
  dob:    string   // YYYY-MM-DD, '' = leave blank (expected to halt at picker)
  addr:   string
  note:   string
}
const TRIAGE_SCENARIOS: TriageScenario[] = [
  { id: 'match-1',     given: 'Noah',           family: 'Owen',      dob: '1949-10-30', addr: '', note: 'Match-1 Noah Owen (unique demographic match)' },
  { id: 'match-2',     given: 'Summer Barbara', family: 'MacKenzie', dob: '',           addr: '', note: 'Match-2 Summer MacKenzie (HNZ 422 - missing DOB)' },
  { id: 'match-3',     given: 'Compliance',     family: 'Thebook',   dob: '2003-07-03', addr: '', note: 'Match-3 Compliance Thebook (9-result bundle)' },
  { id: 'match-err-1', given: 'Rhetoric',       family: '',          dob: '',           addr: '', note: 'Match-Err-1 missing DOB (client-side halt)' },
  { id: 'match-err-2', given: '',               family: '',          dob: '1954-09-28', addr: '', note: 'Match-Err-2 missing name (client-side halt)' },
  { id: 'validate-1',  given: 'Jamie',          family: 'Maraka',    dob: '1977-08-25', addr: '', note: 'Validate-1 Jamie Maraka (certain match)' },
  { id: 'validate-3',  given: 'Jaime',          family: 'Jones',     dob: '1979-06-10', addr: '', note: 'Validate-3 Jaime Jones (no certain match)' },
]

// ─── Pass 3: Provider ClinicianPatient chart scenarios ───────────────────────
// Each entry maps to a known test NHI on HNZ UAT that returns a deterministic
// Patient resource. The seed endpoint takes the NHI and creates a sandbox
// consult pre-populated with HNZ's returned demographics. We then screenshot
// the chart which shows the NHI as a labelled InfoRow + any active banner
// (deceased / mismatch / stale).
interface ChartScenario {
  id:      string
  nhi:     string
  note:    string
  waitFor?: string
}
const CHART_SCENARIOS: ChartScenario[] = [
  // GET positive (14 scenarios)
  { id: 'get-1',   nhi: 'ZJS7596', note: 'GET-1 positive - Jamie Maraka' },
  { id: 'get-2',   nhi: 'ZAT2348', note: 'GET-2 deceased - dark banner',  waitFor: 'deceased' },
  { id: 'get-3',   nhi: 'ZAT2364', note: 'GET-3 full positive' },
  { id: 'get-4',   nhi: 'ZAT2496', note: 'GET-4 partial DOB' },
  { id: 'get-5',   nhi: 'ZAT2518', note: 'GET-5 dormant → redirects to live NHI' },
  { id: 'get-6',   nhi: 'ZBE4905', note: 'GET-6 max-length names (name-wrap fix)' },
  { id: 'get-7',   nhi: 'ZUA48EH', note: 'GET-7 new 7-char format' },
  { id: 'get-8',   nhi: 'ZCX7065', note: 'GET-8 drift - amber banner (needs SEED)',    waitFor: 'differ' },
  { id: 'get-9',   nhi: 'ZJM9567', note: 'GET-9 postal address split' },
  { id: 'get-10a', nhi: 'ZAU8023', note: 'GET-10a surname only' },
  { id: 'get-10b', nhi: 'ZAV8657', note: 'GET-10b surname only' },
  { id: 'get-10c', nhi: 'ZHS7524', note: 'GET-10c multi given names' },
  { id: 'get-neg', nhi: 'ZAA0044', note: 'GET-Neg 404 - chart still loads with manual demos' },
  { id: 'extra-1', nhi: 'ZXE24NV', note: 'Extra-1 new-format NHI' },
  // Validate (2 scenarios with known NHIs)
  { id: 'validate-1', nhi: 'ZJS7596', note: 'Validate-1 Jamie Maraka (same NHI as GET-1; ✓ verified state)' },
  { id: 'validate-3', nhi: 'ZJK9604', note: 'Validate-3 Jaime Jones (negative match)' },
]

// Escape regex metacharacters in the button-prefix string so a trailing
// hyphen in e.g. 'NHI-GET-1' doesn't blow up the RegExp constructor.
function anchorRegex(prefix: string): RegExp {
  const esc = prefix.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')
  return new RegExp('^\\s*' + esc)
}

// ─── Capture hardening helpers ───────────────────────────────────────────────
// Patrick flagged on 2026-12-01 that the previous run clipped scrolled content
// below the fold even with fullPage: true. Root cause: `fullPage: true` only
// captures the body scroll; inner elements with overflow:auto / overflow:hidden
// + maxHeight get clipped to their visible box. Admin has at least two such
// regions (the raw-FHIR <pre> with maxHeight:400 inside NhiResultCard, and the
// HPI raw <pre>s at maxHeight 300/400). ClinicianPatient has a documents list
// with maxHeight:200 overflowY:auto. The chat on patient triage has its own
// scroll container too.
//
// Strategy (Option A - "unclamp then fullPage"): before page.screenshot, inject
// a <style> block that strips maxHeight + overflow constraints on everything
// except fixed/sticky positioned elements (so the admin side-nav / top bar
// stays in place rather than inflating to full height). After capture, remove
// the injected style so the next scenario renders normally.
//
// We also:
//   - open every closed <details>
//   - click every button whose text starts "Show raw" / "Show source" (to
//     expand the raw-FHIR panel on admin so Noel sees the full JSON response)
//   - scroll each individual overflow:auto container to its max and back to 0
//     to force any virtualised rows to render before the full-page capture
//   - scroll the body to the bottom and back to 0 to trigger any lazy-render
//
// We keep the surrounding chrome (nav bars, sticky headers) because Noel
// reviews with context in mind. If a future run shows the unclamp inflating
// the nav, switch that specific pass to Option B (element.screenshot() on
// the result wrapper only) by setting ELEMENT_SCREENSHOT_SELECTOR below.

async function unclampScrollContainers(page: Page): Promise<void> {
  await page.evaluate(() => {
    const STYLE_ID = '__tere_screenshot_unclamp__'
    if (document.getElementById(STYLE_ID)) return
    const style = document.createElement('style')
    style.id = STYLE_ID
    // Remove height/scroll caps on every normal-flow element. We EXCLUDE
    // position:fixed / position:sticky so top-nav / floating widgets stay put
    // instead of ballooning into the content area. maxHeight on modals is
    // handled by targeting non-fixed only.
    style.textContent = `
      *:not([data-tere-keep-clamped]) {
        max-height: none !important;
      }
      *:not([style*="position: fixed"]):not([style*="position:fixed"]):not([style*="position: sticky"]):not([style*="position:sticky"]) {
        overflow: visible !important;
      }
      /* pre blocks and code viewers often cap themselves - unlock them */
      pre, code, textarea {
        max-height: none !important;
        overflow: visible !important;
      }
    `
    document.head.appendChild(style)
  })
  // Give the browser a tick to re-layout against the new rules.
  await page.waitForTimeout(250)
}

async function reclampScrollContainers(page: Page): Promise<void> {
  await page.evaluate(() => {
    const style = document.getElementById('__tere_screenshot_unclamp__')
    if (style) style.remove()
  })
}

// Click every "Show raw ..." / "Show source ..." / "Show HPI error body" style
// expand button, and open every <details> element. Safe to call on any pass;
// no-ops when nothing matches. Admin Patient-card has "Show raw FHIR JSON
// response" that we explicitly want expanded before the screenshot.
async function expandAllCollapsed(page: Page): Promise<void> {
  // Open <details> elements.
  await page.evaluate(() => {
    document.querySelectorAll('details:not([open])').forEach(d => {
      try { (d as HTMLDetailsElement).open = true } catch { /* no-op */ }
    })
  })
  // Click every button whose text matches an "expand/show" pattern. We only
  // click if the button is currently in a Show (not Hide) state so a double
  // pass doesn't toggle it back.
  const expandButtons = page.locator('button', { hasText: /^Show (raw|source|HPI|full|all)\b/i })
  const count = await expandButtons.count().catch(() => 0)
  for (let i = 0; i < count; i++) {
    const b = expandButtons.nth(i)
    try {
      if (await b.isVisible({ timeout: 300 })) {
        await b.click({ timeout: 1000 })
      }
    } catch { /* non-fatal */ }
  }
  await page.waitForTimeout(200)
}

// Walk every element that has its own overflow:auto|scroll region and force
// it to scroll to max (triggering any virtualised / lazy-rendered rows) then
// back to zero. Safe on pages with no such regions.
async function forceAllScrollContainers(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const els = Array.from(document.querySelectorAll<HTMLElement>('*')).filter(el => {
      const cs = window.getComputedStyle(el)
      const o = cs.overflow + cs.overflowY + cs.overflowX
      return /auto|scroll/.test(o) && el.scrollHeight > el.clientHeight + 4
    })
    for (const el of els) {
      try {
        el.scrollTop = el.scrollHeight
        await new Promise(r => setTimeout(r, 40))
        el.scrollTop = 0
        await new Promise(r => setTimeout(r, 20))
      } catch { /* no-op */ }
    }
    // Page-level body scroll - do the same in case the content region is the
    // document scroller.
    try {
      window.scrollTo(0, document.body.scrollHeight)
      await new Promise(r => setTimeout(r, 60))
      window.scrollTo(0, 0)
    } catch { /* no-op */ }
  })
  await page.waitForTimeout(250)
}

// Full capture-prep pipeline: expand collapsibles -> force every scroll
// container -> unclamp heights -> screenshot -> reclamp. Caller supplies the
// output path and (optionally) a per-scenario pre-shot hook.
async function captureHardened(
  page: Page,
  outPath: string,
  opts: { preShot?: () => Promise<void> } = {},
): Promise<void> {
  await expandAllCollapsed(page)
  await forceAllScrollContainers(page)
  if (opts.preShot) await opts.preShot()
  await unclampScrollContainers(page)
  // After unclamp, body height may have grown. Scroll to top so the full-page
  // capture starts from the top of the newly laid-out content.
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(300)
  await page.screenshot({ path: outPath, fullPage: true })
  await reclampScrollContainers(page)

  // Verification: a retina full-page capture should never be under 50KB. If
  // it is, flag it loudly so Patrick notices mid-run. (A chat-only "Match-Err"
  // halted screenshot can be small, so we only warn, never throw.)
  try {
    const { size } = fs.statSync(outPath)
    if (size < 50 * 1024) {
      console.log(`    ! WARNING tiny capture (${(size/1024).toFixed(1)}KB) - content may be clipped: ${outPath}`)
    }
  } catch { /* stat failure is non-fatal */ }
}

// ═════════════════════════════════════════════════════════════════════════════
// PASS 1 - Admin NHI Lookup panel (existing coverage, unchanged behaviour).
// ═════════════════════════════════════════════════════════════════════════════
test.describe('NHI compliance screenshot capture - admin panel', () => {
  test.use({ viewport: HIDPI_VIEWPORT, deviceScaleFactor: HIDPI_DSF })
  test.setTimeout(900_000) // 15 min total; 22 scenarios * ~15s each + login

  test('capture all NHI scenarios (admin)', async ({ page }) => {
    console.log('\n[NHI compliance / admin] Open prod and sign in as admin')
    await page.goto(`${PROD}/clinician/login`)

    console.log('  ⏸  PAUSED - log in as an admin (email + PIN + MFA), then')
    console.log('       navigate to the Admin area and click the "🩺 NHI Lookup" tab.')
    console.log('       You should see the NHI Patient Lookup panel with the row')
    console.log('       of scenario buttons. Then click ▶ Resume in the Playwright')
    console.log('       Inspector.')
    console.log('')
    console.log('       NOTE: For NHI-GET-8 to show the admin drift banner, you must')
    console.log('       first run the seed SQL in Supabase (ZCX7065 with intentionally')
    console.log('       different stored demographics). See spec header for the exact')
    console.log('       INSERT statement.')
    await page.pause()

    // Verify we actually landed on the NHI panel before iterating.
    await page.locator('text=NHI Patient Lookup').first().waitFor({ state: 'visible', timeout: 20000 })

    for (const sc of SCENARIOS) {
      console.log(`\n  → ${sc.note}`)
      const btn = page.locator('button', { hasText: anchorRegex(sc.button) }).first()
      await btn.scrollIntoViewIfNeeded()
      await btn.click()

      // "Input received by the application" is a stable footer that renders in
      // every result-card variant (Patient card, Bundle, OperationOutcome). Wait
      // for it so we know the result finished rendering before screenshotting.
      await page.locator('text=Input received by the application').first().waitFor({ state: 'visible', timeout: 30000 })
      // Settle any async re-renders (drift lookup for GET-8, Bundle sort for Match-3).
      await page.waitForLoadState('networkidle').catch(() => {})
      await page.waitForTimeout(1500)
      if (sc.waitFor) {
        try { await page.locator(`text=${sc.waitFor}`).first().waitFor({ state: 'visible', timeout: 5000 }) } catch { /* non-fatal */ }
      }

      // Match-3 (9-result Bundle): previous runs clipped the bottom of the
      // bundle. Explicitly wait for the result name to appear 5+ times before
      // capturing - that's the single row Patrick called out as missing.
      // (Bundle contains 9 copies of "Compliance Thebook"; 5 is a soft floor
      // that still catches a half-rendered list.)
      if (sc.button.startsWith('NHI-Match-3')) {
        try {
          await page.locator('text=Compliance Thebook').nth(4).waitFor({ state: 'visible', timeout: 10000 })
          console.log('    ✓ Match-3 bundle fully rendered (>=5 Compliance Thebook rows)')
        } catch {
          console.log('    ! WARNING Match-3 bundle did not show 5 rows within 10s - capture may be partial')
        }
      }

      // Capture pipeline: expand "Show raw FHIR JSON response" toggle, force
      // every inner scroll container to realise its content, unclamp heights,
      // then full-page screenshot. See captureHardened() comment for rationale.
      const out = path.join(OUT, sc.file)
      await captureHardened(page, out)
      console.log(`    ✓ ${out}`)

      // Scroll back to the top so the next scenario button is visible.
      await page.evaluate(() => window.scrollTo(0, 0))
    }

    console.log('\n[NHI compliance / admin] All scenarios captured → ~/Downloads/nhi-shots/')
    console.log('    Next: run scripts/fill_nhi_compliance_docx.py to regenerate the docx.')
    expect(true).toBe(true)
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// PASS 2 - Patient Triage (public /consent → /triage chat).
//
// Flow:
//   1. open /consent in a fresh incognito context (no login)
//   2. tick HDC / prescribing / research consent and Continue
//   3. drive AITriage to the nhi_tou step by answering:
//        name → DOB → phone → email → address → chief complaint → medical
//        history (chip 'None') → medications (chip 'None') → allergies
//        (chip 'None') → "yes" to NHI ToU
//   4. the frontend fires /api/nhi-lookup silently; a chat bubble appears
//      ("✓ Identity confirmed..." / "Found X, born Y - is that you?" / the
//      manual 'nhi' step fallback). Screenshot the full page there.
//
// We do NOT need to complete the whole chat - only drive to the NHI moment.
// For Match-Err scenarios the pickers will refuse to continue; we capture
// that UI halt state as evidence of client-side validation.
// ═════════════════════════════════════════════════════════════════════════════

// Helper: tick the three consent gates and click Continue. Mirrors the
// pattern used in tests/e2e/demo-walkthrough.spec.ts.
async function completeConsent(page: Page) {
  await expect(page.locator('text=Before we begin')).toBeVisible({ timeout: 20000 })
  await page.click('[data-testid="hdc-consent-checkbox"]')
  await page.waitForTimeout(250)
  await page.click('[data-testid="prescribing-acknowledge"]')
  await page.waitForTimeout(250)
  // Opt out of research is fine for compliance capture; pick whichever is clickable first.
  const yes = page.locator('[data-testid="research-yes"]')
  const no  = page.locator('[data-testid="research-no"]')
  if (await yes.isVisible({ timeout: 1000 }).catch(() => false)) await yes.click()
  else if (await no.isVisible({ timeout: 1000 }).catch(() => false)) await no.click()
  await page.waitForTimeout(250)
  await page.click('[data-testid="consent-continue"]')
}

// Helper: type into the generic chat textarea and press Enter. Used for
// steps whose picker falls through to the default textarea (email, complaint).
async function sendChat(page: Page, text: string) {
  const input = page.locator('[data-testid="triage-input"]')
  await input.waitFor({ state: 'visible', timeout: 10000 })
  await input.click()
  await input.fill(text)
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
}

// Helper: type given + family into the NamePicker and click Continue. If
// either half is intentionally blank (Match-Err cases), we skip the Continue
// click - the Continue button is disabled client-side which is the exact
// evidence we need.
async function fillNamePicker(page: Page, given: string, family: string): Promise<'submitted' | 'blocked'> {
  await page.locator('input[aria-label="First name"]').waitFor({ state: 'visible', timeout: 10000 })
  await page.locator('input[aria-label="First name"]').fill(given)
  await page.locator('input[aria-label="Last name"]').fill(family)
  await page.waitForTimeout(300)
  if (!given.trim() || !family.trim()) {
    // Belt-and-braces: NamePicker emits '' when either side is blank, so the
    // AITriage Continue button stays disabled. Confirm that and surface a
    // breadcrumb; caller is expected to screenshot and move on.
    console.log('       (NamePicker blocked - missing given/family)')
    return 'blocked'
  }
  const cont = page.locator('button', { hasText: /^Continue$/ }).last()
  await cont.click()
  return 'submitted'
}

// Helper: fill the DobPicker day + month + year. The DobPicker uses aria-
// labelled fields; month is a <select>. Returns 'blocked' if DOB is blank
// (that's the Match-Err-1 / Err-2 case - the Continue button stays disabled).
async function fillDobPicker(page: Page, dobYmd: string): Promise<'submitted' | 'blocked'> {
  await page.locator('input[aria-label="Day of birth"]').waitFor({ state: 'visible', timeout: 10000 })
  if (!dobYmd || !/^\d{4}-\d{2}-\d{2}$/.test(dobYmd)) {
    console.log('       (DobPicker blocked - DOB left blank intentionally)')
    return 'blocked'
  }
  const [y, m, d] = dobYmd.split('-')
  await page.locator('input[aria-label="Day of birth"]').fill(String(parseInt(d, 10)))
  await page.locator('select[aria-label="Month of birth"]').selectOption({ value: String(parseInt(m, 10)) }).catch(async () => {
    // Fallback: some month selects use the numeric index as label, not value.
    await page.locator('select[aria-label="Month of birth"]').selectOption({ index: parseInt(m, 10) })
  })
  await page.locator('input[aria-label="Year of birth"]').fill(y)
  await page.waitForTimeout(300)
  const cont = page.locator('button', { hasText: /^Continue$/ }).last()
  await cont.click()
  return 'submitted'
}

// Helper: phone picker takes +64… format. We feed the standard NZ sample.
async function fillPhonePicker(page: Page) {
  const input = page.locator('[data-testid="triage-input"]').or(page.locator('input[type="tel"]'))
  // The PhonePicker renders an input and a Continue button; Enter also works.
  const continueBtn = page.locator('button', { hasText: /^Continue$/ }).last()
  // Just type into whatever input is focused when the step mounts. PhonePicker
  // owns its own input; the simplest path is to look for any visible input
  // inside the chat input area and type.
  // We send a stable NZ mobile with +64 prefix.
  const phoneInput = page.locator('input[type="tel"]').first()
  await phoneInput.waitFor({ state: 'visible', timeout: 10000 })
  await phoneInput.fill('+64211234567')
  await page.waitForTimeout(200)
  if (await continueBtn.isEnabled({ timeout: 500 }).catch(() => false)) {
    await continueBtn.click()
  } else {
    await page.keyboard.press('Enter')
  }
}

// Helper: address picker. We DO NOT want to wait on the async geocoder
// (variable latency / doesn't block submission). Type the address string
// and press the explicit "Use what I typed" style Continue button, which
// accepts raw free-text ≥ 5 chars.
async function fillAddressPicker(page: Page, addr: string) {
  const freeText = addr && addr.trim().length > 4 ? addr : '12 Test Street, Picton 7220'
  const input = page.locator('[data-testid="triage-input"]')
  await input.waitFor({ state: 'visible', timeout: 10000 })
  await input.fill(freeText)
  await page.waitForTimeout(500)
  // Click the "Continue" button rendered inside the address picker (last one
  // on the page at this step; the chat send button is a separate ↑ affordance).
  const useTyped = page.locator('button', { hasText: /^Continue$/ }).last()
  if (await useTyped.isVisible({ timeout: 1500 }).catch(() => false)) {
    await useTyped.click()
  } else {
    await page.keyboard.press('Enter')
  }
}

// Helper: for the 3 chip_multi steps (history / medications / allergies),
// just submit an empty "None" by clicking the chip picker's continue button
// which emits 'None' when nothing is selected (per AITriage onSubmit
// `const v = String(input || '').trim() || 'None'`).
async function skipChipMulti(page: Page) {
  // Chip picker renders its own Continue button; the labels come from t()
  // but they're always the last visible Continue on the step.
  const cont = page.locator('button', { hasText: /^Continue$/ }).last()
  await cont.waitFor({ state: 'visible', timeout: 10000 })
  await cont.click()
}

// Helper: click a yes/no choice bubble by label.
async function clickChoice(page: Page, label: 'Yes' | 'No') {
  const re = new RegExp('^' + label + '$', 'i')
  await page.locator('button', { hasText: re }).first().click()
}

test.describe('NHI compliance screenshot capture - patient triage', () => {
  test.use({
    viewport: HIDPI_VIEWPORT,
    deviceScaleFactor: HIDPI_DSF,
    // Fresh incognito-ish context; no auth state.
    storageState: undefined,
  })
  test.setTimeout(600_000) // 10 min total; 7 scenarios * ~1 min each

  for (const sc of TRIAGE_SCENARIOS) {
    test(`triage: ${sc.id} - ${sc.note}`, async ({ page }) => {
      console.log(`\n[NHI compliance / triage] ${sc.note}`)

      // 1. Consent gate.
      await page.goto(`${PROD}/consent`, { waitUntil: 'networkidle' })
      await completeConsent(page)

      // 2. AITriage chat.
      await page.locator('[data-testid="triage-input"]').first().waitFor({ state: 'visible', timeout: 20000 })

      // Name (NamePicker). Err-1 / Err-2 will halt here.
      const nameResult = await fillNamePicker(page, sc.given, sc.family)
      if (nameResult === 'blocked') {
        // Match-Err-2 ("", "", 1954-09-28): we cannot proceed past name.
        // Screenshot the halted picker and bail cleanly.
        await page.waitForTimeout(400)
        const out = path.join(OUT_TRIAGE, `${sc.id}.png`)
        await captureHardened(page, out)
        console.log(`    ⚠ N/A - NamePicker halted on blank name; captured anyway → ${out}`)
        return
      }

      // DOB (DobPicker). Err-1 (Rhetoric, '', '') will halt here.
      const dobResult = await fillDobPicker(page, sc.dob)
      if (dobResult === 'blocked') {
        // Match-Err-1 ("Rhetoric", "", ""): name went through but DOB is blank.
        // Screenshot the halted picker + whatever chat state is visible.
        await page.waitForTimeout(400)
        const out = path.join(OUT_TRIAGE, `${sc.id}.png`)
        await captureHardened(page, out)
        console.log(`    ⚠ N/A - DobPicker halted on blank DOB; captured anyway → ${out}`)
        return
      }

      // Phone, Email, Address, Chief complaint - anything plausible is fine.
      await fillPhonePicker(page)
      await sendChat(page, 'playwright+nhi@example.com')
      await fillAddressPicker(page, sc.addr)
      await sendChat(page, 'Routine compliance capture for HNZ NHI review. No clinical issue.')

      // Chip steps (history, medications, allergies) - just continue with 'None'.
      await skipChipMulti(page)
      await skipChipMulti(page)
      await skipChipMulti(page)

      // NHI Terms of Use - click Yes. This fires /api/nhi-lookup with the
      // demographics we just entered. The response determines which chat
      // bubble appears next.
      await page.locator('text=NHI Terms of Use').first().waitFor({ state: 'visible', timeout: 20000 })
      await clickChoice(page, 'Yes')

      // Wait for the lookup result to land. The server either produces:
      //   - a confirmation bubble ("✓ Identity confirmed with Health New Zealand...")
      //   - a confirmation question ("Found X, born Y - is that you?")
      //   - the manual 'nhi' fallback step prompt ("We couldn't auto-match you...")
      // Any one of those is the capture moment; wait on a regex OR.
      const afterNhi = page.locator('text=/Identity confirmed|Found .*? born|We couldn.t auto-match|Terms of Use/i')
      try {
        await afterNhi.last().waitFor({ state: 'visible', timeout: 25000 })
      } catch {
        console.log('    (did not see a specific NHI result bubble - capturing anyway)')
      }
      // Settle the chat scroll + any typing indicator.
      await page.waitForLoadState('networkidle').catch(() => {})
      await page.waitForTimeout(1500)
      // Scroll the chat view so the latest bubble is in-frame. The AITriage
      // messages container auto-scrolls, but a fullPage screenshot captures
      // everything anyway; this is defence-in-depth. captureHardened also
      // walks every overflow:auto container with forceAllScrollContainers;
      // this explicit scroll is extra insurance against the chat's own
      // scroll-to-bottom effect losing the race.
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid="triage-input"]')?.closest('div')?.parentElement
        if (el && typeof el.scrollTo === 'function') el.scrollTo(0, el.scrollHeight)
        window.scrollTo(0, document.body.scrollHeight)
      }).catch(() => {})

      // Hardened capture: unclamp chat scroll region so Noel sees the full
      // flow (greeting -> demographic inputs -> NHI ToU -> lookup bubble) in
      // one screenshot. After unclamp, scroll back to top so the capture
      // starts at the greeting rather than mid-chat.
      const out = path.join(OUT_TRIAGE, `${sc.id}.png`)
      await captureHardened(page, out)
      console.log(`    ✓ ${out}`)
    })
  }
})

// ═════════════════════════════════════════════════════════════════════════════
// PASS 3 - Provider ClinicianPatient chart.
//
// Requires an admin seed endpoint built in parallel:
//   POST /api/admin-nhi-sandbox-seed?nhi=<NHI>
//   → { consultation_id, chart_url }
// The endpoint creates a sandbox consult pre-populated with HNZ's returned
// demographics (or a stub if HNZ 404s). We then open chart_url (expected:
// /clinician/patient/<consultation_id>) and screenshot the full chart.
// ═════════════════════════════════════════════════════════════════════════════
test.describe('NHI compliance screenshot capture - provider chart', () => {
  test.use({ viewport: HIDPI_VIEWPORT, deviceScaleFactor: HIDPI_DSF })
  test.setTimeout(900_000) // 15 min total; 16 scenarios * ~15s each + login

  test('capture all chart scenarios (provider)', async ({ page }) => {
    console.log('\n[NHI compliance / chart] Open prod and sign in as Patrick (provider)')
    await page.goto(`${PROD}/clinician/login`)

    console.log('  ⏸  PAUSED - log in as PATRICK (patrick@terehealth.co.nz) with PIN + MFA.')
    console.log('       Then switch to SANDBOX / practice mode via the top-nav toggle')
    console.log('       (the chart banner should read "Sandbox" or similar before you')
    console.log('       resume). You do NOT need to navigate anywhere else - just land')
    console.log('       on /clinician/queue and press ▶ Resume.')
    console.log('')
    console.log('       Sandbox mode matters because the seed endpoint creates real-')
    console.log('       looking consults; we do not want them to page on-call or fire')
    console.log('       outbound emails. All seeded consults are flagged practice_mode=true.')
    await page.pause()

    // ── Match scenarios aren't in this pass; log the N/A up front so the
    //    reviewer sees why there are no chart/match-*.png files.
    console.log('\n  ⓘ Match-1/2/3/Err-1/Err-2 are N/A for the chart pass - those are')
    console.log('    demographic-$match scenarios that do NOT resolve to a single known')
    console.log('    NHI from demographics alone. The chart pass only covers scenarios')
    console.log('    where we already know the test NHI (14 GETs + 2 Validate matches).')

    for (const sc of CHART_SCENARIOS) {
      console.log(`\n  → ${sc.note}`)

      // 1. Seed the sandbox consult via the admin endpoint. We use page.request
      //    which inherits the admin session cookies from the browser context
      //    (pause-gate login already happened on this `page`).
      const seedUrl = `${PROD}/api/admin-nhi-sandbox-seed?nhi=${encodeURIComponent(sc.nhi)}`
      const res = await page.request.post(seedUrl, { data: {} })
      if (!res.ok()) {
        console.log(`    ✗ seed failed (${res.status()}); skipping`)
        continue
      }
      const body = await res.json().catch(() => ({} as any))
      const chartPath = body.chart_url || (body.consultation_id ? `/clinician/patient/${body.consultation_id}` : null)
      if (!chartPath) {
        console.log('    ✗ seed returned no chart_url / consultation_id; skipping')
        continue
      }

      // 2. Open the chart. Accept either an absolute URL (chart_url starting
      //    with https://) or a path (prepend PROD).
      const fullUrl = chartPath.startsWith('http') ? chartPath : `${PROD}${chartPath}`
      await page.goto(fullUrl, { waitUntil: 'networkidle' })

      // 3. Wait for the chart to render. The NHI InfoRow label 'NHI' is a
      //    stable anchor; so is 'Edit patient' and 'Access history'. We also
      //    wait for the nhi-refresh request to finish - it fires on mount
      //    and populates the deceased / mismatch / stale banners.
      await page.locator('text=NHI').first().waitFor({ state: 'visible', timeout: 25000 })
      // Give the nhi-refresh roundtrip + banner render a settle window.
      await page.waitForLoadState('networkidle').catch(() => {})
      await page.waitForTimeout(2500)
      if (sc.waitFor) {
        try { await page.locator(`text=/${sc.waitFor}/i`).first().waitFor({ state: 'visible', timeout: 5000 }) } catch { /* non-fatal */ }
      }

      // Hardened capture: ClinicianPatient has a maxHeight:200 overflowY:auto
      // documents list + potentially collapsed Allergies / Meds / History
      // sections. captureHardened expands collapsibles, forces every inner
      // scroll container to its max, unclamps max-heights, then screenshots.
      // Noel needs the NHI InfoRow + banners + chief_complaint at minimum;
      // the unclamp makes the whole chart body render inline in the fullPage
      // shot so nothing below the fold gets clipped.
      const out = path.join(OUT_CHART, `${sc.id}.png`)
      await captureHardened(page, out)
      console.log(`    ✓ ${out}`)
    }

    console.log('\n[NHI compliance / chart] All chart scenarios captured → ~/Downloads/nhi-shots/chart/')
    expect(true).toBe(true)
  })
})
