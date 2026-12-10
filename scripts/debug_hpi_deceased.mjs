#!/usr/bin/env node
// Diagnostic — hit HPI UAT directly and dump what we actually receive for
// Noel's Get-12 deceased personas. Shows which FHIR field (if any) carries
// the deceased signal so we can patch shapePractitioner precisely.

import fs from 'node:fs'
import path from 'node:path'

// Load .env.vercel manually (no dotenv dep needed)
const env = {}
for (const line of fs.readFileSync('.env.vercel', 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
  if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1')
}

const TOKEN_URL  = env.HPI_TOKEN_URL
const BASE_URL   = env.HPI_BASE_URL
const CLIENT_ID  = env.HPI_CLIENT_ID
const CLIENT_SEC = env.HPI_CLIENT_SECRET
const SCOPES     = env.HPI_SCOPES || ''
if (!TOKEN_URL || !BASE_URL || !CLIENT_ID || !CLIENT_SEC) {
  console.error('Missing HPI env — expected HPI_TOKEN_URL / HPI_BASE_URL / HPI_CLIENT_ID / HPI_CLIENT_SECRET')
  console.error('Loaded keys:', Object.keys(env).filter(k => k.startsWith('HPI_')))
  process.exit(1)
}

async function bearer() {
  const form = new URLSearchParams()
  form.set('grant_type', 'client_credentials')
  form.set('client_id', CLIENT_ID)
  form.set('client_secret', CLIENT_SEC)
  if (SCOPES) form.set('scope', SCOPES)
  const r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form })
  if (!r.ok) {
    const t = await r.text()
    throw new Error(`token ${r.status}: ${t.slice(0, 400)}`)
  }
  return (await r.json()).access_token
}

async function getPractitioner(token, cpn) {
  const url = BASE_URL.replace(/\/+$/, '') + '/Practitioner/' + encodeURIComponent(cpn)
  const r = await fetch(url, {
    headers: {
      Authorization:      `Bearer ${token}`,
      Accept:             'application/fhir+json',
      'x-api-key':        CLIENT_ID,
      userid:             'cpn:24NSES',
      'User-Agent':       'TereHealth/1.0 (debug-deceased)',
      'X-Correlation-Id': crypto.randomUUID(),
    },
  })
  const text = await r.text()
  let body; try { body = JSON.parse(text) } catch { body = { raw: text.slice(0, 400) } }
  return { status: r.status, body }
}

function hunt(obj, prefix = '') {
  // Walk any object and print paths whose key or value contains death/deceased signals
  if (!obj || typeof obj !== 'object') return
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k
    if (/death|deceased|die|life.?status|record.?status/i.test(k)) {
      console.log(`  🎯 ${p} = ${JSON.stringify(v).slice(0, 200)}`)
    }
    if (typeof v === 'string' && /deceased|^dead$|died/i.test(v)) {
      console.log(`  💡 ${p} = ${JSON.stringify(v)}  (value matches deceased pattern)`)
    }
    if (typeof v === 'object') hunt(v, p)
  }
}

const CPNS = ['90ZZLP', '90ZZMG', '92ZZSJ', '92ZZRR', '99ZZRT']

console.log(`Fetching bearer…`)
const token = await bearer()
console.log(`Got bearer, hitting HPI for ${CPNS.length} CPNs\n`)

for (const cpn of CPNS) {
  console.log(`━━━ ${cpn} ━━━`)
  const r = await getPractitioner(token, cpn)
  console.log(`  HTTP ${r.status}`)
  if (r.status === 200 && r.body && r.body.resourceType) {
    const name = (r.body.name?.[0]?.text) || (r.body.name?.[0]?.given?.join(' ') + ' ' + r.body.name?.[0]?.family) || '(no name)'
    console.log(`  name: ${name}`)
    console.log(`  active: ${r.body.active}`)
    console.log(`  deceasedBoolean: ${r.body.deceasedBoolean}`)
    console.log(`  deceasedDateTime: ${r.body.deceasedDateTime}`)
    console.log(`  meta.security: ${JSON.stringify(r.body.meta?.security || [])}`)
    console.log(`  meta.tag: ${JSON.stringify(r.body.meta?.tag || [])}`)
    console.log(`  extension URLs: ${(r.body.extension || []).map(e => e.url).join(' | ') || '(none)'}`)
    console.log(`  qualification[0] status-code ext: ${JSON.stringify((r.body.qualification?.[0]?.extension || []).map(e => ({ url: e.url, v: e.valueCode || e.valueString || e.valueDateTime })))}`)
    console.log(`\n  🔍 Hunting for death/deceased signals in the full payload:`)
    hunt(r.body)
    // Dump full body to disk for forensic inspection
    const outPath = path.join(process.env.HOME || '.', 'Downloads', `hpi-raw-${cpn}.json`)
    fs.writeFileSync(outPath, JSON.stringify(r.body, null, 2))
    console.log(`  💾 full payload → ${outPath}`)
  } else {
    console.log(`  body: ${JSON.stringify(r.body).slice(0, 500)}`)
  }
  console.log('')
}
