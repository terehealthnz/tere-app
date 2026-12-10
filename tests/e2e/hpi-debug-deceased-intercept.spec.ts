// Patrick logs in to the Playwright Chrome (one time). I then fetch all 5
// Get-12 CPNs from inside that browser via page.evaluate — session cookies
// come along, no navigation games. Writes each raw FHIR to disk + hunts
// for deceased signals.

import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'os'

const PROD = 'https://terehealth.co.nz'
const OUT_DIR = path.join(os.homedir(), 'Downloads')
const CPNS = ['90ZZLP', '90ZZMG', '92ZZSJ', '92ZZRR', '99ZZRT']

test.use({ viewport: { width: 1400, height: 900 } })
test.setTimeout(900_000)

function hunt(obj: any, prefix = '', lines: string[] = []): string[] {
  if (!obj || typeof obj !== 'object') return lines
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k
    if (/death|deceased|die|life.?status|record.?status/i.test(k)) {
      lines.push(`  🎯 ${p} = ${JSON.stringify(v).slice(0, 300)}`)
    }
    if (typeof v === 'string' && /deceased|^dead$|died/i.test(v)) {
      lines.push(`  💡 ${p} = ${JSON.stringify(v)}`)
    }
    if (typeof v === 'object') hunt(v, p, lines)
  }
  return lines
}

test('Post-login fetch all Get-12 CPNs via browser session', async ({ page }) => {
  await page.goto(`${PROD}/clinician/login`)
  console.log('\n  ⏸  PAUSED — please log in fully in this Playwright window:')
  console.log('     1. Email + PIN on /clinician/login')
  console.log('     2. MFA code if prompted')
  console.log('     3. Any Cloudflare Access challenge if hit')
  console.log('     4. Navigate to Admin (don\'t need to open HPI Lookup)')
  console.log('     5. Click ▶ Resume in the Inspector window.\n')
  await page.pause()

  console.log('  ✓ Resumed — firing 5 /api/hpi?action=get_practitioner calls from inside the page…\n')

  const results = await page.evaluate(async (cpns: string[]) => {
    const out: Array<{ cpn: string; status: number; text: string }> = []
    for (const cpn of cpns) {
      try {
        const r = await fetch(`/api/hpi?action=get_practitioner&cpn=${encodeURIComponent(cpn)}`, {
          credentials: 'include',
          headers: { 'Accept': 'application/json' },
        })
        const text = await r.text()
        out.push({ cpn, status: r.status, text })
      } catch (e: any) {
        out.push({ cpn, status: 0, text: `(fetch failed: ${e?.message || e})` })
      }
    }
    return out
  }, CPNS)

  console.log('════════════════ DIAGNOSTIC REPORT ════════════════\n')

  for (const r of results) {
    console.log(`\n━━━ ${r.cpn} ━━━`)
    console.log(`  HTTP ${r.status}, ${r.text.length} bytes`)
    // dump every body regardless
    const rawPath = path.join(OUT_DIR, `hpi-raw-${r.cpn}.txt`)
    fs.writeFileSync(rawPath, r.text)
    console.log(`  💾 raw text → ${rawPath}`)
    let j: any = null
    try { j = JSON.parse(r.text) } catch (e: any) {
      console.log(`  (not JSON: ${e?.message || e}; first 300 chars: ${r.text.slice(0, 300)})`)
      continue
    }
    const raw = j?.raw || j?.body || (j?.resourceType === 'Practitioner' ? j : null)
    if (!raw) {
      console.log(`  (parsed JSON but no raw FHIR — top keys: ${Object.keys(j).join(', ')})`)
      console.log(`  first 400 chars: ${r.text.slice(0, 400)}`)
      continue
    }
    fs.writeFileSync(path.join(OUT_DIR, `hpi-raw-${r.cpn}.json`), JSON.stringify(raw, null, 2))
    console.log(`  name: ${raw.name?.[0]?.text || (raw.name?.[0]?.given?.join(' ') + ' ' + raw.name?.[0]?.family)}`)
    console.log(`  active: ${raw.active}`)
    console.log(`  deceasedBoolean: ${raw.deceasedBoolean}`)
    console.log(`  deceasedDateTime: ${raw.deceasedDateTime}`)
    console.log(`  deceased (polymorphic): ${JSON.stringify(raw.deceased)}`)
    console.log(`  meta.security: ${JSON.stringify(raw.meta?.security || [])}`)
    console.log(`  meta.tag: ${JSON.stringify(raw.meta?.tag || [])}`)
    console.log(`  top-level ext URLs:`)
    for (const e of (raw.extension || [])) console.log(`    - ${e.url}`)
    console.log(`  qualification[].extension URLs:`)
    for (const q of (raw.qualification || [])) {
      for (const e of (q.extension || [])) console.log(`    - ${e.url}`)
    }
    console.log('  🔍 hunt:')
    const lines = hunt(raw)
    if (lines.length) lines.forEach(l => console.log(l))
    else console.log('    (nothing matched death/deceased/die patterns)')
  }

  expect(results.length).toBe(5)
})
