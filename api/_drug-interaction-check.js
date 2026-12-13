// /api/drug-interaction-check — per-prescription safety check.
//
// Called by PrescribeModal (integration pass) at the moment a provider
// picks a drug. Takes the drug they are about to prescribe, the patient's
// current medication list, and the patient's recorded allergies. Returns a
// list of interaction warnings + allergy alerts for the
// DrugInteractionWarningBanner component to render.
//
// Auth: guardProvider — any authenticated clinician can call. Writes
// nothing: this is a pure read-and-compare against the drug_interactions
// + allergen_classes tables.
//
// Normalisation rules:
//   - All drug names lowercased + trimmed + internal whitespace collapsed.
//     Matches the normalisation /api/_drug-interactions.js applies on
//     insert, so a row seeded "warfarin" matches a clinician typing
//     "Warfarin " verbatim.
//   - Interaction lookup is bidirectional (row where drug_a/drug_b are
//     swapped is still found).
//   - Allergy match fires on BOTH a direct drug-name hit AND a class-level
//     hit via allergen_classes.cross_react_classes. Example: patient
//     allergic to "penicillin" → recorded as drug_name=penicillin, which
//     maps to drug_class=beta-lactam. When amoxicillin is the new_drug,
//     it looks up amoxicillin → class beta-lactam → intersects with any
//     cross_react_classes array containing "beta-lactam" → alert fires.
//
// Request:
//   POST {
//     new_drug: string,                 // required
//     current_medications: [string],    // optional
//     patient_allergies: [string],      // optional
//   }
//
// Response:
//   { warnings: [{severity, drug_a, drug_b, description, management}],
//     allergy_alerts: [{allergen, cross_react_reason}] }

import { createClient } from '@supabase/supabase-js'
import { guardProvider } from './_auth.js'

function admin() {
  return createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

function normName(v) {
  return String(v || '').toLowerCase().trim().replace(/\s+/g, ' ')
}

// Strip trailing punctuation + drop any non-letter/hyphen chars so a med
// entry like "warfarin 5mg daily" → "warfarin". Keeps hyphens because
// drug names like "co-trimoxazole" use them. Falls back to first token
// when the full string is not a single-word name.
function canonicalDrug(raw) {
  const low = normName(raw)
  if (!low) return ''
  // Take the first whitespace-separated token; strip non-letter/hyphen chars.
  const firstToken = low.split(/\s+/)[0]
  return firstToken.replace(/[^a-z-]/g, '')
}

export default async function handler(req, res) {
  const auth = await guardProvider(req, res)
  if (!auth) return
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const supabase = admin()

  try {
    const body = req.body || {}
    const newDrugRaw = body.new_drug
    const currentMeds = Array.isArray(body.current_medications) ? body.current_medications : []
    const patientAllergies = Array.isArray(body.patient_allergies) ? body.patient_allergies : []

    const newDrug = canonicalDrug(newDrugRaw)
    if (!newDrug) {
      return res.status(400).json({ error: 'new_drug required' })
    }

    // Canonicalise current meds → deduped list, drop the new_drug itself
    // if the patient is already on it (prevents a self-pair hit).
    const currentCanon = Array.from(new Set(currentMeds.map(canonicalDrug).filter(Boolean)))
      .filter(d => d !== newDrug)
    const allergiesCanon = Array.from(new Set(patientAllergies.map(canonicalDrug).filter(Boolean)))

    // ── Interaction lookup ────────────────────────────────────────────────
    // One query — fetch every row where drug_a OR drug_b equals the new
    // drug, filter in JS by whether the other side is in the patient's
    // current meds. The table is small (~hundreds of rows at most) so this
    // is cheap and keeps the query surface simple.
    let warnings = []
    if (currentCanon.length) {
      const { data: rows, error } = await supabase
        .from('drug_interactions')
        .select('drug_a, drug_b, severity, description, management')
        .or(`drug_a.eq.${newDrug},drug_b.eq.${newDrug}`)
      if (error) {
        console.error('[drug-interaction-check] interaction lookup failed:', error.message)
        return res.status(500).json({ error: 'Server error' })
      }
      const currentSet = new Set(currentCanon)
      for (const r of (rows || [])) {
        const other = r.drug_a === newDrug ? r.drug_b : r.drug_a
        if (currentSet.has(other)) {
          warnings.push({
            severity:    r.severity,
            drug_a:      newDrug,
            drug_b:      other,
            description: r.description,
            management:  r.management || '',
          })
        }
      }
      // Rank: contraindicated > major > moderate > minor so the banner's
      // top entry is the most actionable.
      const sevOrder = { contraindicated: 0, major: 1, moderate: 2, minor: 3 }
      warnings.sort((a, b) => (sevOrder[a.severity] ?? 99) - (sevOrder[b.severity] ?? 99))
    }

    // ── Allergen class lookup ─────────────────────────────────────────────
    // Fetch the class of the new_drug once. If it is not in allergen_classes
    // we can only do direct-name allergy matches.
    let allergyAlerts = []
    const { data: newDrugRow, error: ndErr } = await supabase
      .from('allergen_classes')
      .select('drug_class, cross_react_classes')
      .eq('drug_name', newDrug)
      .maybeSingle()
    if (ndErr) {
      console.error('[drug-interaction-check] new-drug class lookup failed:', ndErr.message)
    }
    const newDrugClass = newDrugRow?.drug_class || null

    // 1) Direct name hit — patient allergy string canonicalises to exactly
    //    the drug being prescribed (or a known alias of it).
    for (const a of allergiesCanon) {
      if (a === newDrug) {
        allergyAlerts.push({
          allergen: a,
          cross_react_reason: `Patient is allergic to ${a}. This is a direct match to the drug being prescribed.`,
        })
      }
    }

    // 2) Class-level hit — look up each allergen → its class(es) → fire if
    //    the new drug's class or any class it cross-reacts with is in the
    //    allergen's cross_react_classes list.
    if (allergiesCanon.length) {
      const { data: allergenRows, error: aErr } = await supabase
        .from('allergen_classes')
        .select('drug_name, drug_class, cross_react_classes')
        .in('drug_name', allergiesCanon)
      if (aErr) {
        console.error('[drug-interaction-check] allergen class lookup failed:', aErr.message)
      }
      const newDrugCrossSet = new Set(newDrugRow?.cross_react_classes || [])
      if (newDrugClass) newDrugCrossSet.add(newDrugClass)

      for (const row of (allergenRows || [])) {
        const crossList = row.cross_react_classes || []
        // Trigger if any class shared between the allergen's cross-react
        // list and the new drug's own class/cross-react list.
        const shared = crossList.find(c => newDrugCrossSet.has(c))
        if (shared && row.drug_name !== newDrug) {
          allergyAlerts.push({
            allergen: row.drug_name,
            cross_react_reason: `Patient is allergic to ${row.drug_name} (${row.drug_class}). ${newDrug} is in the ${shared} class with known cross-reactivity.`,
          })
        }
      }
    }

    // Dedupe allergy alerts by allergen name — a direct hit + a class hit
    // on the same entry shouldn't render twice.
    const seenAllergens = new Set()
    allergyAlerts = allergyAlerts.filter(a => {
      if (seenAllergens.has(a.allergen)) return false
      seenAllergens.add(a.allergen)
      return true
    })

    return res.status(200).json({
      warnings,
      allergy_alerts: allergyAlerts,
    })
  } catch (e) {
    console.error('[drug-interaction-check] handler error:', e)
    return res.status(500).json({ error: 'Server error' })
  }
}
