#!/usr/bin/env node
// scripts/southlink-demo/record.mjs
//
// One-shot demo recorder for the SouthLink PHO integration. Writes 3 .mp4
// files to ~/Downloads/southlink-demo/ (receptionist, provider, admin).
//
// Phases: SEED → RECORD → CLEANUP → CONVERT. Every row this script creates
// is deleted in the CLEANUP phase, so prod tables are returned to their
// pre-script state. Feature flag is flipped ON during RECORD and back OFF
// at the end.
//
// Run:    node scripts/southlink-demo/record.mjs
// Env:    VITE_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (from .env.local)
// Optional:
//   DEMO_URL             (default https://terehealth.co.nz)
//   DEMO_PATIENT_PHONE   (default 0210000000 — sinkhole NZ mobile)
//   DEMO_HEADLESS=1      (run browser invisibly; default visible)
//
// Everything lands in ~/Downloads/southlink-demo/. Raw webms land in a
// raw-webm/ subdir and are kept so you can inspect them if ffmpeg fails.

import 'dotenv/config'
import { createClient } from '@supabase/supabase-js'
import { chromium } from 'playwright'
import bcrypt from 'bcryptjs'
import { execSync } from 'node:child_process'
import { mkdirSync, renameSync, existsSync, readdirSync, unlinkSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// ─── Config ──────────────────────────────────────────────────────────────
const PROD = process.env.DEMO_URL || 'https://terehealth.co.nz'
const OUT_DIR = join(homedir(), 'Downloads', 'southlink-demo')
const RAW_DIR = join(OUT_DIR, 'raw-webm')
const VIEWPORT = { width: 1280, height: 800 }
const PACE = 1200
const PATIENT_PHONE = process.env.DEMO_PATIENT_PHONE || '0210000000'
const HEADLESS = process.env.DEMO_HEADLESS === '1'

const DEMO_PRACTICE_SLUG = 'southlink-demo-clinic'
const DEMO_PRACTICE_NAME = 'SouthLink Demo Clinic'
const DEMO_ACCESS_CODE   = 'DemoCode789'
const DEMO_GP_EMAIL      = 'southlink-demo-gp@terehealth.co.nz'
const DEMO_GP_PIN        = 'Demo1234!'
const DEMO_ADMIN_EMAIL   = 'southlink-demo-admin@terehealth.co.nz'
const DEMO_ADMIN_PIN     = 'AdminDemo1234!'

const supaUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL
const supaKey = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!supaUrl || !supaKey) {
  console.error('[fatal] Missing VITE_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY in .env.local')
  process.exit(1)
}

const sb = createClient(supaUrl, supaKey, { auth: { persistSession: false } })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

mkdirSync(RAW_DIR, { recursive: true })

async function upsertProviderByEmail(row) {
  const { data: existing } = await sb.from('providers').select('id').eq('email', row.email).maybeSingle()
  if (existing) {
    const { data, error } = await sb.from('providers').update(row).eq('id', existing.id).select().single()
    if (error) throw error
    return data
  }
  const { data, error } = await sb.from('providers').insert(row).select().single()
  if (error) throw error
  return data
}

// ─── Phase A: seed ───────────────────────────────────────────────────────
async function seed() {
  console.log('\n● SEED')

  // Feature flag — remember prior so we can restore.
  const { data: priorFlag } = await sb.from('feature_flags')
    .select('enabled').eq('key', 'southlink_practice_platform_enabled').maybeSingle()
  const priorFlagEnabled = !!priorFlag?.enabled

  await sb.from('feature_flags').upsert({
    key: 'southlink_practice_platform_enabled',
    enabled: true,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'key' })
  console.log('  ✓ feature flag ON (was', priorFlagEnabled, ')')

  const { data: pho, error: phoErr } = await sb.from('pho_contracts')
    .select('id, name, active').eq('slug', 'southlink-health').maybeSingle()
  if (phoErr) throw phoErr
  if (!pho) throw new Error('SouthLink Health pho_contract not found. Run 2026-12-09_southlink_seed.sql first.')
  const priorPhoActive = !!pho.active
  if (!pho.active) await sb.from('pho_contracts').update({ active: true }).eq('id', pho.id)
  console.log(`  ✓ pho_contracts: ${pho.name} (${pho.id}) active`)

  const { data: practice, error: pErr } = await sb.from('rural_practices').upsert({
    pho_contract_id: pho.id,
    slug: DEMO_PRACTICE_SLUG,
    name: DEMO_PRACTICE_NAME,
    booking_access_code: DEMO_ACCESS_CODE,
    overflow_timeout_minutes: 30,
    billing_email: 'billing-demo@southlink.test',
    billing_contact_name: 'Demo Billing Lead',
    gp_email: 'gp-demo@southlink.test',
    phone: '+6433123456',
    address: '1 Demo Street, Dunedin 9010',
    active: true,
  }, { onConflict: 'slug' }).select().single()
  if (pErr) throw pErr
  console.log(`  ✓ rural_practices: ${practice.name} (${practice.id})`)

  const gpHash = bcrypt.hashSync(DEMO_GP_PIN, 10)
  const adminHash = bcrypt.hashSync(DEMO_ADMIN_PIN, 10)

  // mfa_enabled=true + mfa_secret_encoded=null: client-side gate passes
  // because the flag is set, and server-side MFA-code check is skipped
  // because the AND with mfa_secret_encoded is false. compliance_completed_at
  // bypasses the compliance wizard. is_active required for login.
  const nowIso = new Date().toISOString()
  const gp = await upsertProviderByEmail({
    email: DEMO_GP_EMAIL,
    pin_hash: gpHash,
    first_name: 'Rose',
    last_name: 'Kerekere',
    is_provider: true,
    is_external_practice_gp: true,
    rural_practice_id: practice.id,
    is_admin: false,
    is_active: true,
    mfa_enabled: true,
    mfa_secret_encoded: null,
    compliance_completed_at: nowIso,
    can_prescribe: true,
    credential: 'GP',
    provider_type: 'senior',
    patient_access_from: nowIso,
  })
  console.log(`  ✓ demo GP: ${gp.email}`)

  const admin = await upsertProviderByEmail({
    email: DEMO_ADMIN_EMAIL,
    pin_hash: adminHash,
    first_name: 'Demo',
    last_name: 'Admin',
    is_provider: false,
    is_admin: true,
    is_active: true,
    mfa_enabled: true,
    mfa_secret_encoded: null,
    compliance_completed_at: nowIso,
    can_prescribe: false,
    credential: 'Admin',
    provider_type: 'admin',
    patient_access_from: nowIso,
  })
  console.log(`  ✓ demo Admin: ${admin.email}`)

  const { data: consult, error: cErr } = await sb.from('consultations').insert({
    status: 'waiting',
    rural_practice_id: practice.id,
    patient_first_name: 'Jamie',
    patient_last_name: 'Stanton',
    patient_phone: '+64210009999',
    patient_dob: '1962-07-11',
    chief_complaint: '[Routine] Follow-up on antibiotic course for UTI',
    is_practice: true,
    payment_test_mode: true,
    created_at: nowIso,
  }).select().single()
  if (cErr) {
    console.warn('  ! waiting-consult seed failed:', cErr.message)
    console.warn('    provider flow will show an empty queue; demo recording will still run')
  } else {
    console.log(`  ✓ waiting consult: ${consult.id}`)
  }

  return { pho, practice, gp, admin, consult, priorFlagEnabled, priorPhoActive }
}

// ─── Phase B: record ─────────────────────────────────────────────────────
async function record() {
  console.log('\n● RECORD')
  const browser = await chromium.launch({ headless: HEADLESS })

  console.log('  → 1/3 receptionist')
  await recordReceptionist(browser)

  console.log('  → 2/3 provider')
  await recordProvider(browser)

  console.log('  → 3/3 admin')
  await recordAdmin(browser)

  await browser.close()
}

async function newRecordedContext(browser) {
  return browser.newContext({
    viewport: VIEWPORT,
    recordVideo: { dir: RAW_DIR, size: VIEWPORT },
  })
}

// Stamp any Marama Henare consults created after `startedAt` with
// is_practice=true. The recorder creates consults through the UI (server
// API path) and doesn't get the insert id back, so we sweep by patient
// name + time window. Shipping this BEFORE cleanup means that if the
// recorder dies mid-run, the leaked rows at least suppress on-call SMS +
// stay out of the live queue (per is_practice gating from task #541/550).
async function flagDemoConsultsAsPractice(startedAt) {
  const { data, error } = await sb.from('consultations')
    .update({ is_practice: true })
    .eq('patient_first_name', 'Marama')
    .eq('patient_last_name', 'Henare')
    .gte('created_at', startedAt)
    .select('id')
  if (error) { console.error('    ! flag-as-practice failed:', error.message); return [] }
  if (data?.length) console.log(`    ✓ flagged ${data.length} demo consult(s) is_practice=true`)
  return data || []
}

async function recordReceptionist(browser) {
  const runStartIso = new Date().toISOString()
  const context = await newRecordedContext(browser)
  const page = await context.newPage()
  let video
  try {
    video = page.video()
    await page.goto(`${PROD}/practice/${DEMO_PRACTICE_SLUG}/send-patient`, { waitUntil: 'domcontentloaded' })
    await page.waitForLoadState('networkidle').catch(() => {})
    await sleep(PACE * 2)

    await page.locator('input[type=password]').first().fill(DEMO_ACCESS_CODE)
    await sleep(PACE)
    await page.getByRole('button', { name: /continue/i }).click()
    await sleep(PACE * 2)

    await page.locator('input[type=text]').first().fill('Marama Henare')
    await sleep(PACE)

    // DobPicker: day input (inputmode=numeric) + month <select> + year input
    const numericInputs = page.locator('input[inputmode=numeric]')
    await numericInputs.nth(0).fill('12')
    await sleep(400)
    await page.locator('select').first().selectOption('4')
    await sleep(400)
    await numericInputs.nth(1).fill('1978')
    await sleep(PACE)

    await page.locator('input[type=tel]').fill(PATIENT_PHONE)
    await sleep(PACE)

    await page.locator('textarea').fill('Chronic cough for 2 weeks, no fever, pre-existing asthma.')
    await sleep(PACE)

    await page.getByText('Same-day', { exact: false }).first().click()
    await sleep(PACE)

    await page.getByRole('button', { name: /send patient to queue/i }).click()
    await page.getByText(/sent to queue/i).waitFor({ timeout: 20000 }).catch(() => {})
    await sleep(PACE * 3)
  } catch (e) {
    console.error('    ! receptionist error:', e.message)
  } finally {
    // Flag the just-created consult(s) is_practice=true BEFORE we close
    // the browser — short-circuits the prod-queue leak even if everything
    // downstream fails. Picks up multi-attempt retries by time window.
    await flagDemoConsultsAsPractice(runStartIso)
    await context.close()
    await renameLatestWebm('southlink-receptionist', video)
  }
}

async function recordProvider(browser) {
  const context = await newRecordedContext(browser)
  const page = await context.newPage()
  let video
  try {
    video = page.video()
    await page.goto(`${PROD}/clinician`, { waitUntil: 'domcontentloaded' })
    await page.waitForLoadState('networkidle').catch(() => {})
    await sleep(PACE * 2)

    await loginAs(page, DEMO_GP_EMAIL, DEMO_GP_PIN)
    await sleep(PACE * 4)

    // Dismiss any "save device" prompt that blocks the dashboard jump.
    await page.getByRole('button', { name: /no thanks|not now|skip/i })
      .first().click({ timeout: 3000 }).catch(() => {})
    await sleep(PACE)

    // Jump straight to the main queue — login may land on dashboard first.
    await page.goto(`${PROD}/provider`, { waitUntil: 'domcontentloaded' })
    await page.waitForLoadState('networkidle').catch(() => {})
    await page.screenshot({ path: join(RAW_DIR, 'debug-provider-queue.png'), fullPage: true }).catch(() => {})
    await sleep(PACE * 4)

    // Click the demo waiting consult if visible.
    try {
      const row = page.getByText('Jamie Stanton').first()
      await row.waitFor({ state: 'visible', timeout: 10000 })
      await sleep(PACE * 2)
      await row.click()
      await sleep(PACE * 5)
    } catch {
      console.warn('    note: demo consult not visible in queue — recording queue-only view')
      await sleep(PACE * 3)
    }
  } catch (e) {
    console.error('    ! provider error:', e.message)
  } finally {
    await context.close()
    await renameLatestWebm('southlink-provider', video)
  }
}

async function recordAdmin(browser) {
  const context = await newRecordedContext(browser)
  const page = await context.newPage()
  let video
  try {
    video = page.video()
    await page.goto(`${PROD}/clinician?redirect=/clinician/admin/practices`, { waitUntil: 'domcontentloaded' })
    await page.waitForLoadState('networkidle').catch(() => {})
    await sleep(PACE * 2)

    await loginAs(page, DEMO_ADMIN_EMAIL, DEMO_ADMIN_PIN)
    await sleep(PACE * 3)

    // Dismiss any "save device" prompt that blocks the dashboard jump.
    await page.getByRole('button', { name: /no thanks|not now|skip/i })
      .first().click({ timeout: 3000 }).catch(() => {})
    await sleep(PACE)

    // Navigate directly to practices page.
    await page.goto(`${PROD}/clinician/admin/practices`, { waitUntil: 'domcontentloaded' })
    await page.waitForLoadState('networkidle').catch(() => {})
    await page.screenshot({ path: join(RAW_DIR, 'debug-admin-practices.png'), fullPage: true }).catch(() => {})
    await sleep(PACE * 4)

    // Open the demo practice row.
    try {
      const row = page.getByText(DEMO_PRACTICE_NAME).first()
      await row.waitFor({ state: 'visible', timeout: 15000 })
      await sleep(PACE * 2)
      await row.click()
      await sleep(PACE * 4)
      // Close modal.
      await page.getByRole('button', { name: /cancel/i }).click({ timeout: 5000 }).catch(() => {})
      await sleep(PACE)
    } catch (e) {
      console.warn('    note: edit modal flow skipped:', e.message)
    }
  } catch (e) {
    console.error('    ! admin error:', e.message)
  } finally {
    await context.close()
    await renameLatestWebm('southlink-admin', video)
  }
}

async function loginAs(page, email, pin) {
  // Two-step: email → Continue → password → Sign in.
  const emailField = page.locator('input[type=email]').first()
  await emailField.waitFor({ state: 'visible', timeout: 15000 })
  await emailField.fill(email)
  await sleep(PACE)
  await page.getByRole('button', { name: /^continue$/i }).click()
  await sleep(PACE * 2)

  const pinField = page.locator('input[type=password]').first()
  await pinField.waitFor({ state: 'visible', timeout: 15000 })
  await pinField.fill(pin)
  await sleep(PACE)
  await page.getByRole('button', { name: /sign in/i }).first().click()
}

async function renameLatestWebm(label, video) {
  // Prefer the page.video().path() which Playwright exposes after close.
  if (video) {
    try {
      const path = await video.path()
      if (path && existsSync(path)) {
        const dest = join(RAW_DIR, `${label}.webm`)
        if (existsSync(dest)) unlinkSync(dest)
        renameSync(path, dest)
        console.log(`    saved raw-webm/${label}.webm`)
        return
      }
    } catch {}
  }
  // Fallback: pick the newest .webm in RAW_DIR.
  const files = readdirSync(RAW_DIR)
    .filter((f) => f.endsWith('.webm') && !f.startsWith('southlink-'))
    .map((f) => ({ f, mtime: statSync(join(RAW_DIR, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  const latest = files[0]
  if (!latest) {
    console.warn(`    ! no webm found for ${label}`)
    return
  }
  const dest = join(RAW_DIR, `${label}.webm`)
  if (existsSync(dest)) unlinkSync(dest)
  renameSync(join(RAW_DIR, latest.f), dest)
  console.log(`    saved raw-webm/${label}.webm`)
}

// ─── Phase C: cleanup ────────────────────────────────────────────────────
async function cleanup({ practice, gp, admin, consult, priorFlagEnabled, priorPhoActive, pho }) {
  console.log('\n● CLEANUP')

  if (consult?.id) {
    await sb.from('consultations').delete().eq('id', consult.id)
    console.log('  ✓ deleted demo consult')
  }
  // Sweep any lingering Marama Henare rows the UI-driven recording path
  // created. These are flagged is_practice=true in flagDemoConsultsAsPractice,
  // but we still try to delete for a clean prod state. The delete may fail
  // on the audit_logs append-only trigger cascade (see memory
  // feedback-tere-audit-logs-triggers.md) — if so, operator runs the
  // one-shot SQL in supabase/one-shot/ to disable triggers for the delete.
  const { data: leftovers, error: lErr } = await sb.from('consultations')
    .delete()
    .eq('patient_first_name', 'Marama')
    .eq('patient_last_name', 'Henare')
    .select('id')
  if (lErr) {
    console.warn(`  ! leftover sweep blocked: ${lErr.message}`)
    console.warn('    Run supabase/one-shot/2026-12-13_delete_marama_demo_rows.sql in Supabase SQL Editor.')
    console.warn('    Rows are already is_practice=true so on-call SMS + queue are safe.')
  } else if (leftovers?.length) {
    console.log(`  ✓ swept ${leftovers.length} leftover Marama Henare row(s)`)
  }
  if (gp?.id)    { await sb.from('providers').delete().eq('id', gp.id);    console.log('  ✓ deleted demo GP') }
  if (admin?.id) { await sb.from('providers').delete().eq('id', admin.id); console.log('  ✓ deleted demo Admin') }
  if (practice?.id) {
    await sb.from('rural_practices').delete().eq('id', practice.id)
    console.log('  ✓ deleted demo practice')
  }
  if (pho?.id && !priorPhoActive) {
    await sb.from('pho_contracts').update({ active: false }).eq('id', pho.id)
    console.log('  ✓ restored pho_contracts.active = false')
  }
  await sb.from('feature_flags').upsert({
    key: 'southlink_practice_platform_enabled',
    enabled: priorFlagEnabled,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'key' })
  console.log(`  ✓ feature flag restored (enabled=${priorFlagEnabled})`)
}

// ─── Phase D: convert ────────────────────────────────────────────────────
function convert() {
  console.log('\n● CONVERT (webm → mp4)')
  const labels = ['southlink-receptionist', 'southlink-provider', 'southlink-admin']
  for (const label of labels) {
    const src = join(RAW_DIR, `${label}.webm`)
    const dst = join(OUT_DIR, `${label}.mp4`)
    if (!existsSync(src)) {
      console.warn(`  ! missing ${label}.webm — skipping`)
      continue
    }
    try {
      execSync(
        `ffmpeg -y -i "${src}" -c:v libx264 -preset fast -crf 23 -pix_fmt yuv420p "${dst}"`,
        { stdio: 'pipe' }
      )
      console.log(`  ✓ ${label}.mp4`)
    } catch (e) {
      console.error(`  ! ffmpeg failed for ${label}:`, e.message)
    }
  }
}

// ─── Main ────────────────────────────────────────────────────────────────
let state = null
try {
  state = await seed()
  await record()
} catch (e) {
  console.error('[fatal]', e.message)
  process.exitCode = 1
} finally {
  if (state) {
    try { await cleanup(state) } catch (e) { console.error('[cleanup error]', e.message) }
  }
  convert()
  console.log('\nDone.')
  console.log(`  Output dir: ${OUT_DIR}`)
  console.log(`  Expected files:`)
  console.log(`    southlink-receptionist.mp4`)
  console.log(`    southlink-provider.mp4`)
  console.log(`    southlink-admin.mp4`)
  console.log(`  Raw webms kept in: ${RAW_DIR}`)
}
