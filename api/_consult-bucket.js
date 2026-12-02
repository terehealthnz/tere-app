// Derive the routing "bucket" for a consultation.
//
// Keep in sync with supabase/2026-12-01_provider_consult_bucket_routing.sql.
// A provider's allowed_consult_buckets allowlist filters the queue response
// against the string returned here.
//
// Buckets are derived, not stored on the row — they're a function of
// (employer org_type, NZT hour of created_at, fee_tier, employer_paid).
// Keeping derivation in one place prevents drift between the queue filter,
// the on-call SMS pager, and any future routing surface.

const NZT_HOUR_FMT = new Intl.DateTimeFormat('en-NZ', {
  hour: 'numeric', hour12: false, timeZone: 'Pacific/Auckland',
})

function nztHour(iso) {
  try { return Number(NZT_HOUR_FMT.format(new Date(iso))) }
  catch { return null }
}

// Mirrors the isArcOvernight branch in api/_notify-on-call.js — 20:00..07:59 NZT.
function isOvernightNzt(iso) {
  const h = nztHour(iso)
  return h != null && (h >= 20 || h < 8)
}

/**
 * Compute the bucket for one consult.
 *
 * @param {object} consult  consultation row (needs: created_at, employer_id, fee_tier, employer_paid)
 * @param {Map<string,string>|null} employerOrgTypeById  map of employer_id -> org_type
 *                                                      (null = assume non-aged_care)
 * @returns {string} one of 'aged_care_overnight', 'aged_care_day', 'pho_rural', 'employer', 'public'
 */
export function getConsultBucket(consult, employerOrgTypeById) {
  if (!consult) return 'public'
  const orgType = consult.employer_id && employerOrgTypeById
    ? (employerOrgTypeById.get(consult.employer_id) || null)
    : null

  if (orgType === 'aged_care') {
    return isOvernightNzt(consult.created_at) ? 'aged_care_overnight' : 'aged_care_day'
  }
  if (consult.fee_tier === 'pho_rural') return 'pho_rural'
  if (consult.employer_paid === true)   return 'employer'
  return 'public'
}

// Canonical list of buckets (admin UI uses this to render checkboxes).
export const CONSULT_BUCKETS = [
  {
    value: 'aged_care_overnight',
    label: 'Aged-care overnight',
    hint: '$125 flat • 8pm-8am NZT • facility-paid',
  },
  {
    value: 'aged_care_day',
    label: 'Aged-care daytime',
    hint: '$65 / $25 ACC • 8am-8pm NZT • facility-paid',
  },
  {
    value: 'pho_rural',
    label: 'PHO enrolled (rural GP)',
    hint: 'Capitation-funded, no per-consult charge',
  },
  {
    value: 'employer',
    label: 'Employer-paid',
    hint: 'Workplace/B2B consults (MFA, Seafood NZ, etc.)',
  },
  {
    value: 'public',
    label: 'Public self-pay retail',
    hint: '$65 standard • includes self-pay ACC',
  },
]

export function isKnownBucket(v) {
  return CONSULT_BUCKETS.some(b => b.value === v)
}
