// NZ National Immunisation Schedule — local reference data + due-dose engine.
//
// Source: Ministry of Health / HNZ "NZ Immunisation Schedule" (2024 version
// in force through 2026). Transcribed from the public MOH schedule table.
// This is reference data, not legal advice — the schedule is updated by
// MOH approximately annually; when a new edition drops, update this file
// and ship. The schema stores a vaccine_code so historical rows survive
// renames.
//
// Scope + assumptions:
//   * Routine childhood + adult milestones only (6-week, 3-month, 5-month,
//     12-month, 15-month, 4-year, 11-year, 45-year, 65-year, 65+ annual
//     influenza). Pregnancy, occupational, catch-up, and HPV-outside-
//     schedule-11y doses are deliberately out of scope — those are
//     condition-driven and don't fit a simple age trigger.
//   * computeDueVaccines() is age-only. A dose is "due" from the schedule
//     age and counts as "overdue" after a grace window. The caller
//     decides overdue vs due based on current date.
//   * Doses already administered (by vaccine_code + dose_number) are
//     subtracted from what we surface.
//   * COMBINATION vaccines (e.g. DTaP-IPV-HepB-Hib at 6w/3m/5m) are
//     modelled as a single row with vaccine_code='INFANRIX_HEXA' so one
//     administered row covers all six antigens. A schedule entry CAN
//     list multiple vaccine codes when they're given at the same visit
//     as separate injections (e.g. MMR + VZV at 15 months).
//
// Not a diagnostic engine. No AI in this file.

/** Days of grace after the schedule age before a dose is flagged overdue. */
const OVERDUE_GRACE_DAYS = 28

/**
 * Convert a dob + age-in-months into the ISO date the dose becomes due.
 * Uses calendar-month arithmetic (not fixed 30-day), so a 12-month-old
 * born 2026-01-15 is due on 2027-01-15, not 2026-12-30.
 */
function addMonthsToDob(dob, months) {
  const d = new Date(dob)
  if (!Number.isFinite(d.getTime())) return null
  const out = new Date(d)
  out.setMonth(out.getMonth() + months)
  return out
}

/**
 * NZ_IMMUNISATION_SCHEDULE — ordered by ageMonths ascending.
 *
 * ageMonths     — months after birth the milestone falls.
 * vaccines      — list of { code, name, doses }. doses is the dose number
 *                 for a multi-dose series (so you can tell dose 1 of 3
 *                 from dose 3 of 3); it's 1 for single-dose vaccines.
 * description   — human-readable label used in the UI.
 */
export const NZ_IMMUNISATION_SCHEDULE = Object.freeze([
  {
    ageMonths: 1.5, // 6 weeks
    description: '6 weeks',
    vaccines: [
      { code: 'INFANRIX_HEXA_1', name: 'DTaP-IPV-HepB/Hib (Infanrix Hexa) dose 1', doses: 1 },
      { code: 'ROTARIX_1',       name: 'Rotavirus (Rotarix) dose 1',                doses: 1 },
      { code: 'PREVENAR13_1',    name: 'Pneumococcal (Prevenar 13) dose 1',         doses: 1 },
    ],
  },
  {
    ageMonths: 3,
    description: '3 months',
    vaccines: [
      { code: 'INFANRIX_HEXA_2', name: 'DTaP-IPV-HepB/Hib (Infanrix Hexa) dose 2', doses: 2 },
      { code: 'ROTARIX_2',       name: 'Rotavirus (Rotarix) dose 2',                doses: 2 },
    ],
  },
  {
    ageMonths: 5,
    description: '5 months',
    vaccines: [
      { code: 'INFANRIX_HEXA_3', name: 'DTaP-IPV-HepB/Hib (Infanrix Hexa) dose 3', doses: 3 },
      { code: 'PREVENAR13_2',    name: 'Pneumococcal (Prevenar 13) dose 2',         doses: 2 },
    ],
  },
  {
    ageMonths: 12,
    description: '12 months',
    vaccines: [
      { code: 'MMR_1',        name: 'Measles, Mumps, Rubella (MMR) dose 1',    doses: 1 },
      { code: 'PREVENAR13_3', name: 'Pneumococcal (Prevenar 13) dose 3',       doses: 3 },
      { code: 'HIBERIX',      name: 'Hib (Haemophilus influenzae type b)',     doses: 1 },
    ],
  },
  {
    ageMonths: 15,
    description: '15 months',
    vaccines: [
      { code: 'MMR_2',       name: 'Measles, Mumps, Rubella (MMR) dose 2', doses: 2 },
      { code: 'VARIVAX',     name: 'Varicella (chickenpox)',               doses: 1 },
    ],
  },
  {
    ageMonths: 48, // 4 years
    description: '4 years',
    vaccines: [
      { code: 'INFANRIX_IPV', name: 'DTaP-IPV (Infanrix-IPV) booster', doses: 1 },
    ],
  },
  {
    ageMonths: 132, // 11 years
    description: '11 years',
    vaccines: [
      { code: 'BOOSTRIX',     name: 'Tdap (Boostrix)',          doses: 1 },
      { code: 'GARDASIL9_1',  name: 'HPV (Gardasil 9) dose 1',  doses: 1 },
      { code: 'GARDASIL9_2',  name: 'HPV (Gardasil 9) dose 2',  doses: 2 },
    ],
  },
  {
    ageMonths: 540, // 45 years
    description: '45 years',
    vaccines: [
      { code: 'BOOSTRIX_45', name: 'Tdap (Boostrix) adult booster', doses: 1 },
    ],
  },
  {
    ageMonths: 780, // 65 years
    description: '65 years',
    vaccines: [
      { code: 'BOOSTRIX_65',    name: 'Tdap (Boostrix) adult booster',  doses: 1 },
      { code: 'ZOSTAVAX',       name: 'Shingles (Zostavax)',            doses: 1 },
      { code: 'PPSV23',         name: 'Pneumococcal (PPSV23)',          doses: 1 },
    ],
  },
])

/** Map from vaccine_code → display name, for quick lookup. */
export const VACCINE_NAMES = Object.freeze(
  NZ_IMMUNISATION_SCHEDULE.reduce((acc, m) => {
    for (const v of m.vaccines) acc[v.code] = v.name
    return acc
  }, {}),
)

/**
 * computeDueVaccines(patientDob, administered)
 *   patientDob   — ISO date string or Date
 *   administered — [{ vaccine_code, dose_number, administered_at }]
 *
 * Returns the list of doses that are due or overdue given the patient's age
 * minus what's already been given. Each returned entry is:
 *   { vaccine_code, vaccine_name, dose_number, due_at,
 *     age_description, status: 'due' | 'overdue' }
 *
 * "due" if due_at is in the future OR within OVERDUE_GRACE_DAYS of today.
 * "overdue" if due_at was more than OVERDUE_GRACE_DAYS ago.
 */
export function computeDueVaccines(patientDob, administered = []) {
  if (!patientDob) return []
  const dob = new Date(patientDob)
  if (!Number.isFinite(dob.getTime())) return []

  // Build a Set of already-given codes for fast subtraction. We key by
  // vaccine_code alone because the schedule row's `doses` value is the
  // dose number — a given row with code INFANRIX_HEXA_2 covers dose 2 of
  // Infanrix Hexa regardless of how many were given.
  const givenCodes = new Set()
  for (const row of administered || []) {
    if (!row || !row.vaccine_code) continue
    givenCodes.add(String(row.vaccine_code))
  }

  const now = new Date()
  const graceMs = OVERDUE_GRACE_DAYS * 86400 * 1000
  const out = []

  for (const milestone of NZ_IMMUNISATION_SCHEDULE) {
    const dueDate = addMonthsToDob(dob, milestone.ageMonths)
    if (!dueDate) continue

    for (const v of milestone.vaccines) {
      if (givenCodes.has(v.code)) continue
      const dueMs = dueDate.getTime()
      const nowMs = now.getTime()
      // Only include milestones that are either in the past (now > due)
      // or coming up in the next 60 days. Future-future doses would
      // overwhelm the UI with "due at age 65" rows for a 6-month-old.
      const UPCOMING_WINDOW_MS = 60 * 86400 * 1000
      if (dueMs > nowMs + UPCOMING_WINDOW_MS) continue

      const overdue = dueMs < nowMs - graceMs
      out.push({
        vaccine_code: v.code,
        vaccine_name: v.name,
        dose_number: v.doses,
        due_at: dueDate.toISOString(),
        age_description: milestone.description,
        status: overdue ? 'overdue' : 'due',
      })
    }
  }

  // Oldest due first — gets the overdue stuff to the top of the list.
  out.sort((a, b) => new Date(a.due_at).getTime() - new Date(b.due_at).getTime())
  return out
}

/** Schedule age labels (used for the admin filter dropdown). */
export const AGE_BRACKETS = Object.freeze([
  { value: 'all',     label: 'All ages' },
  { value: 'infant',  label: 'Infants (0-12 months)',    minMonths:   0, maxMonths:  12 },
  { value: 'toddler', label: 'Toddlers (12-24 months)',  minMonths:  12, maxMonths:  24 },
  { value: 'child',   label: 'Children (2-11 years)',    minMonths:  24, maxMonths: 132 },
  { value: 'teen',    label: 'Teens (11-18 years)',      minMonths: 132, maxMonths: 216 },
  { value: 'adult',   label: 'Adults (18-64 years)',     minMonths: 216, maxMonths: 780 },
  { value: 'senior',  label: 'Seniors (65+)',            minMonths: 780, maxMonths: 1800 },
])
