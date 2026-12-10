// Re-capture Get-12 deceased personas after the shapePractitioner broader
// extraction fix (commit ca3ea92). Mirrors the practitioner-capture loop
// from hpi-compliance-screenshots-round2.spec.ts but only for Get-12 CPNs.

import { test, expect, Page, Locator } from '@playwright/test'
import path from 'path'
import os from 'os'

const PROD = 'https://terehealth.co.nz'
const OUT = path.join(os.homedir(), 'Downloads')

// 90ZZLP / 90ZZMG / 92ZZSJ are the three CPNs that actually carry a death-date
// extension on the HPI UAT Practitioner payload. 92ZZRR + 99ZZRT (also on Noel's
// Get-12 list) do NOT have a death-date in UAT — confirmed by inspecting the raw
// FHIR response — so the banner correctly does not fire for them.
const GET12_CPNS = ['90ZZLP', '90ZZMG', '92ZZSJ']

test.use({
  viewport: { width: 1600, height: 1200 },
  deviceScaleFactor: 3,
})

async function captureTightCrop(page: Page, panelHeading: string, resultAnchor: string, out: string) {
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {})
  await page.evaluate(() => (document as any).fonts?.ready).catch(() => {})
  const headingLoc = page.locator(`text=${panelHeading}`).first()
  const resultText = page.locator(`text=${resultAnchor}`).first()
  const resultCard: Locator = resultText.locator('xpath=ancestor::div[contains(@style, "border-radius") or contains(@style, "padding")][1]')
  try {
    await headingLoc.waitFor({ state: 'visible', timeout: 10000 })
    await headingLoc.scrollIntoViewIfNeeded()
    await page.waitForTimeout(250)
    const headBox = await headingLoc.boundingBox()
    if (!headBox) throw new Error('heading box missing')
    let bottomY = headBox.y + 1200
    try {
      await resultCard.waitFor({ state: 'visible', timeout: 5000 })
      await resultCard.scrollIntoViewIfNeeded()
      await page.waitForTimeout(200)
      const headBox2 = await headingLoc.boundingBox()
      const cardBox  = await resultCard.boundingBox()
      if (headBox2 && cardBox) {
        headBox.x = headBox2.x; headBox.y = headBox2.y
        headBox.width = headBox2.width; headBox.height = headBox2.height
        bottomY = cardBox.y + cardBox.height
      }
    } catch {}
    const clipY = Math.max(0, headBox.y - 80)
    const clipHeight = Math.min(3400, Math.max(300, (bottomY - headBox.y) + 80 + 32))
    await page.screenshot({
      path: out, type: 'png',
      clip: { x: Math.max(0, headBox.x - 12), y: clipY, width: Math.min(1600, headBox.width + 24 + 1200), height: clipHeight },
    })
    return
  } catch {}
  await page.screenshot({ path: out, fullPage: true, type: 'png' })
}

async function lookupCpn(page: Page, cpn: string) {
  const input = page.locator('input[placeholder*="99ZZRT"]').first()
  await input.waitFor({ state: 'visible', timeout: 15000 })
  await input.fill('')
  await input.type(cpn)
  await page.locator('button', { hasText: /^\s*Get\s*$/ }).first().click()
  try {
    await Promise.race([
      page.locator('text=HPI Practitioner resource').first().waitFor({ state: 'visible', timeout: 25000 }),
      page.locator('text=No practitioner found').first().waitFor({ state: 'visible', timeout: 25000 }),
    ])
  } catch {}
  await page.waitForTimeout(1500)
}

test.describe('IN-3502 R2 — Get-12 recapture after deceased-extraction fix', () => {
  test.setTimeout(600_000)

  test('Re-capture all Get-12 deceased CPNs', async ({ page }) => {
    await page.goto(`${PROD}/clinician/login`)
    console.log('\n  ⏸  PAUSED — log in as admin + MFA, then open Admin → HPI Lookup.')
    console.log('       Click ▶ Resume in the Playwright Inspector when you see the lookup panel.')
    await page.pause()

    await page.locator('text=HPI Practitioner Lookup').first().waitFor({ state: 'visible', timeout: 30000 })

    for (const cpn of GET12_CPNS) {
      console.log(`\n  → Get-12 · ${cpn}`)
      await lookupCpn(page, cpn)
      const out = path.join(OUT, `hpi-r2-practitioner-Get-12_deceased-${cpn}.png`)
      await captureTightCrop(page, 'HPI Practitioner Lookup', 'HPI Practitioner resource', out)
      console.log(`    ✓ ${out}`)
      await page.evaluate(() => window.scrollTo(0, 0))
      await page.waitForTimeout(300)
    }

    expect(true).toBe(true)
  })
})
