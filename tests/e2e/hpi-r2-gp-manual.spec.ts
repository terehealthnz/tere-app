// One-pause fallback — you drive triage to the gp_clinic step
// in the headed browser, then click ▶ Resume in the Playwright Inspector
// and the screenshot is captured.

import { test, expect } from '@playwright/test'
import path from 'path'
import os from 'os'

const PROD = 'https://terehealth.co.nz'
const OUT = path.join(os.homedir(), 'Downloads')

test.use({
  viewport: { width: 1200, height: 900 },
  deviceScaleFactor: 2,
})
test.setTimeout(900_000)

test('manual drive to gp_clinic, then capture', async ({ page }) => {
  await page.goto(`${PROD}/triage`)
  console.log('\n  ⏸  Walk the triage to the "What\'s the name of their clinic or practice?" step.')
  console.log('     Then click ▶ Resume in the Playwright Inspector.')
  await page.pause()

  await page.waitForTimeout(600)
  const out = path.join(OUT, 'hpi-r2-stripped-patient-gp-clinic-REAL.png')
  await page.screenshot({ path: out, fullPage: true, type: 'png' })
  console.log(`  ✓ ${out}`)
  expect(true).toBe(true)
})
