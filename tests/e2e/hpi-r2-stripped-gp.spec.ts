// Fake patient walks triage with REAL answers (no 'skip' keywords, no
// chip-skip shortcuts) end-to-end to the gp_clinic step and screenshots.

import { test, expect, Page } from '@playwright/test'
import path from 'path'
import os from 'os'

const PROD = 'https://terehealth.co.nz'
const OUT = path.join(os.homedir(), 'Downloads')

test.use({
  viewport: { width: 1200, height: 900 },
  deviceScaleFactor: 2,
})
test.setTimeout(600_000)

async function expectPrompt(page: Page, label: string, expectRe: RegExp, timeoutMs = 25000) {
  try {
    await page.getByText(expectRe).first().waitFor({ state: 'visible', timeout: timeoutMs })
    await page.waitForTimeout(500)
  } catch (e) {
    const diag = path.join(OUT, `walker-FAIL-${label}.png`)
    await page.screenshot({ path: diag, fullPage: true })
    throw new Error(`Step "${label}": prompt matching ${expectRe} did not appear within ${timeoutMs}ms — diag ${diag}`)
  }
}

test('fake patient walks triage with real answers to gp_clinic', async ({ page }) => {
  await page.goto(`${PROD}/triage`)
  await page.waitForLoadState('domcontentloaded')

  // 1. Name
  await expectPrompt(page, 'name', /What's your full name/i, 30000)
  await page.locator('input[placeholder="First name"]').fill('Jane')
  await page.locator('input[placeholder="Last name"]').fill('Doe')
  await page.getByRole('button', { name: /^Continue$/ }).first().click()

  // 2. DOB
  await expectPrompt(page, 'dob', /date of birth/i)
  await page.locator('input[placeholder="DD"]').fill('15')
  await page.locator('select[aria-label="Month of birth"]').selectOption('1')
  await page.locator('input[placeholder="YYYY"]').fill('1990')
  await page.getByRole('button', { name: /^Continue$/ }).first().click()

  // 3. Phone
  await expectPrompt(page, 'phone', /mobile number/i)
  await page.locator('select').first().selectOption('+64')
  await page.waitForTimeout(400)
  await page.locator('input[placeholder*="234"], input[placeholder*="21 "]').first().fill('211234567')
  await page.getByRole('button', { name: /^Continue$/ }).first().click()

  // 4. Email
  await expectPrompt(page, 'email', /your email/i)
  await page.locator('textarea:visible, input[type="text"]:visible').last().fill('jane.doe+evidence@example.com')
  await page.keyboard.press('Enter')

  // 5. Address
  await expectPrompt(page, 'address', /home address/i)
  await page.locator('input[placeholder*="typing"]').first().fill('1 Scott Street, Blenheim 7201')
  await page.waitForTimeout(600)
  await page.getByRole('button', { name: /^Continue$/ }).first().click()

  // 6. Complaint (real, > 5 chars)
  await expectPrompt(page, 'complaint', /brought you in today/i)
  await page.locator('textarea:visible, input[type="text"]:visible').last()
    .fill('Minor skin rash on right forearm, started 2 days ago, mild itching')
  await page.keyboard.press('Enter')

  // 7. ACC No
  await expectPrompt(page, 'acc', /accident or injury/i)
  await page.getByRole('button', { name: /^No\b/ }).first().click()

  // 8. History — type real condition into free-text + Continue
  await expectPrompt(page, 'history', /medical conditions/i)
  await page.locator('input[type="text"]:visible').last().fill('Hypertension')
  await page.waitForTimeout(300)
  await page.getByRole('button', { name: /continue/i }).first().click()

  // 9. Medications
  await expectPrompt(page, 'medications', /regular medications/i)
  await page.locator('input[type="text"]:visible').last().fill('Paracetamol')
  await page.waitForTimeout(300)
  await page.getByRole('button', { name: /continue/i }).first().click()

  // 10. Allergies
  await expectPrompt(page, 'allergies', /allergies/i)
  await page.locator('input[type="text"]:visible').last().fill('No known allergies')
  await page.waitForTimeout(300)
  await page.getByRole('button', { name: /continue/i }).first().click()

  // 11. NHI Terms of Use — answer No. This skips both the NHI number input
  // AND the NHI-auto-match-confirm branch, going direct to pharmacy.
  await expectPrompt(page, 'nhi_tou', /NHI.*Terms of Use|Health New Zealand/i)
  await page.getByRole('button', { name: /^No\b/ }).first().click()

  // 13. Pharmacy — type real pharmacy + Enter (DO NOT click search result,
  //     otherwise selectPharmacy auto-advances differently)
  await expectPrompt(page, 'pharmacy', /preferred pharmacy/i, 30000)
  await page.locator('input[placeholder*="Name, suburb"]').first().fill('Unichem Blenheim')
  await page.waitForTimeout(500)
  await page.keyboard.press('Enter')

  // 14. GP name — type real GP name + press Enter (DO NOT click suggestion,
  //     otherwise selectGp advances to gp_confirm instead of gp_clinic)
  await expectPrompt(page, 'gp_name', /regular GP|family doctor/i)
  await page.locator('input[placeholder="GP name"]').fill('Dr Thomas Bongaerts')
  await page.waitForTimeout(500)
  await page.keyboard.press('Enter')

  // 15. gp_clinic TARGET
  await expectPrompt(page, 'gp_clinic', /clinic or practice/i, 20000)
  await page.locator('input[placeholder*="Springlands"]').first().waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForTimeout(800)

  const out = path.join(OUT, 'hpi-r2-stripped-patient-gp-clinic-REAL.png')
  await page.screenshot({ path: out, fullPage: true, type: 'png' })
  console.log(`\n  ✓ ${out}`)
  expect(true).toBe(true)
})
