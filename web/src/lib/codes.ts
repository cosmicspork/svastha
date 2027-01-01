// Terminology tables for quick-log. These Code objects go into signed events,
// and `display` is part of the canonical content (see core's `put_opt_code`),
// so every string here is id-affecting: changing one later makes "the same"
// reading hash to a new event id. Treat entries as append-only.
//
// SNOMED entries deliberately carry no `display`: their names come from the
// offline dictionary at render time (see dictionary.ts, code-names.ts), which
// ships the Global Patient Set under its own license rather than embedding
// terminology text here. A code with no display can never drift, so the
// append-only rule above binds only what still carries one.

export interface Code {
  system: string
  code: string
  display?: string
}

export const LOINC = 'http://loinc.org'
export const SNOMED = 'http://snomed.info/sct'
export const UCUM = 'http://unitsofmeasure.org'
export const RXNORM = 'http://www.nlm.nih.gov/research/umls/rxnorm'
/** App-local concepts with no LOINC/SNOMED equivalent worth forcing (mood,
 * gratitude, cycle tracking). Never leaves this app, so there's no external
 * terminology to defer to. */
export const SVASTHA = 'urn:svastha:codes'

/** Well-known terminology system URIs -> the short label a clinician reads
 * ("LOINC 4548-4"). Imported events carry the full system URI; this is the only
 * place that maps one to its familiar acronym, so the spine hint and the
 * provenance stub agree. Unknown systems fall back to the raw URI. */
const ICD9 = 'http://hl7.org/fhir/sid/icd-9-cm'
const NDC = 'http://hl7.org/fhir/sid/ndc'

const SYSTEM_LABELS: Record<string, string> = {
  [LOINC]: 'LOINC',
  [SNOMED]: 'SNOMED',
  [RXNORM]: 'RxNorm',
  'http://hl7.org/fhir/sid/icd-10-cm': 'ICD-10-CM',
  [ICD9]: 'ICD-9-CM',
  [NDC]: 'NDC',
  'http://www.ama-assn.org/go/cpt': 'CPT',
  'http://hl7.org/fhir/sid/cvx': 'CVX',
  'http://terminology.hl7.org/CodeSystem/v3-ActCode': 'ActCode',
}

/** HL7 OID → canonical system URI. C-CDA (and some FHIR) sources carry a
 * terminology by its registered OID (`urn:oid:2.16.840.1.113883.6.88`) rather
 * than its canonical URL, so an otherwise-known system falls through every
 * label/dictionary lookup and renders as a raw `urn:oid:…`. These are the OIDs
 * that map back to a system this app already understands. */
const OID_TO_SYSTEM: Record<string, string> = {
  '2.16.840.1.113883.6.1': LOINC,
  '2.16.840.1.113883.6.96': SNOMED,
  '2.16.840.1.113883.6.88': RXNORM,
  '2.16.840.1.113883.6.90': 'http://hl7.org/fhir/sid/icd-10-cm',
  '2.16.840.1.113883.6.103': ICD9,
  '2.16.840.1.113883.6.104': ICD9,
  '2.16.840.1.113883.6.12': 'http://www.ama-assn.org/go/cpt',
  '2.16.840.1.113883.12.292': 'http://hl7.org/fhir/sid/cvx',
  '2.16.840.1.113883.6.69': NDC,
}

/** Fold an OID-form system URI to its canonical URL so display and
 * dictionary/vault-index lookup behave the same as a natively URL-coded event.
 * A bare or `urn:oid:`-prefixed OID that maps to a known system is rewritten;
 * anything else is returned unchanged. Render-time only — stored (signed) events
 * are never rewritten (see code-names.ts). */
export function canonicalSystem(system: string): string {
  const oid = system.replace(/^urn:oid:/, '')
  return OID_TO_SYSTEM[oid] ?? system
}

export function shortenSystem(system: string): string {
  const canonical = canonicalSystem(system)
  const known = SYSTEM_LABELS[canonical]
  if (known) return known
  // A full system URI is provenance, not reading material — an unknown one
  // (e.g. a terminology.hl7.org CodeSystem) shortens to its last path segment
  // so the row hint stays scannable; the raw URI stays in the export.
  if (/^https?:\/\//.test(canonical)) {
    const tail = canonical.replace(/\/+$/, '').split('/').pop()
    if (tail) return tail
  }
  return canonical
}

function loinc(code: string, display: string): Code {
  return { system: LOINC, code, display }
}

function snomed(code: string): Code {
  return { system: SNOMED, code }
}

function ucum(code: string): Code {
  return { system: UCUM, code }
}

function svastha(code: string, display: string): Code {
  return { system: SVASTHA, code, display }
}

// --- medication doses ---

/** The amounts the dose form offers. UCUM spells several of these in ways
 * nobody reads ("ug", "[IU]", "{puff}"), so each carries the word a person
 * would write; {@link unitLabel} renders it. */
export const DOSE_UNITS: { label: string; unit: Code }[] = [
  { label: 'mg', unit: ucum('mg') },
  { label: 'mcg', unit: ucum('ug') },
  { label: 'g', unit: ucum('g') },
  { label: 'mL', unit: ucum('mL') },
  { label: 'IU', unit: ucum('[IU]') },
  { label: 'puffs', unit: ucum('{puff}') },
  { label: 'tablets', unit: ucum('{tbl}') },
]

const UNIT_WORDS = new Map(DOSE_UNITS.map((d) => [d.unit.code, d.label]))

/** A quantity's unit as a person reads it: a dose-form UCUM code by its word
 * ("2 puffs", not "2 {puff}"), anything else by its code, as before. */
export function unitLabel(unit: Code | null | undefined): string {
  if (!unit) return ''
  return (unit.system === UCUM && UNIT_WORDS.get(unit.code)) || unit.code
}

// --- vitals ---

/** What was going on when a reading was taken, for a vital whose number means
 * little without it. Carried by the reading's LOINC code, so it needs no slot
 * of its own on the event. */
export type VitalContext = 'fasting' | 'after-meal'

/** The contexts an entry form offers, in order. */
export const VITAL_CONTEXTS: { key: VitalContext; label: string }[] = [
  { key: 'fasting', label: 'Fasting' },
  { key: 'after-meal', label: '2 hours after a meal' },
]

/** A selectable unit plus its soft plausibility range (used for warnings only,
 * never to block a save — real readings can be extreme). */
export interface VitalUnit {
  unit: Code
  min: number
  max: number
  /** The code a reading in this unit is stored under, when the vital's own
   * `loinc` names a different kind of quantity (moles against mass). */
  loinc?: Code
  /** The codes that also say when the reading was taken. */
  contexts?: Record<VitalContext, Code>
}

export interface VitalDef {
  key: string
  label: string
  loinc: Code
  /** Index 0 is the default; more than one means the user picks (persisted in
   * prefs as `vital-unit-<key>`). */
  units: VitalUnit[]
  /** Input hint: 0 renders an integer field (`inputmode=numeric`). */
  decimals: number
}

export const BP_SYSTOLIC = loinc('8480-6', 'Systolic blood pressure')
export const BP_DIASTOLIC = loinc('8462-4', 'Diastolic blood pressure')
export const MMHG = ucum('mm[Hg]')
export const BP_SYSTOLIC_RANGE = { min: 40, max: 260 }
export const BP_DIASTOLIC_RANGE = { min: 20, max: 160 }

/** The vitals picker, in display order. `bp` is the paired special case: its
 * `loinc` is the systolic code and the form emits a second diastolic event. */
export const VITALS: VitalDef[] = [
  {
    key: 'bp',
    label: 'Blood pressure',
    loinc: BP_SYSTOLIC,
    units: [{ unit: MMHG, ...BP_SYSTOLIC_RANGE }],
    decimals: 0,
  },
  {
    key: 'hr',
    label: 'Heart rate',
    loinc: loinc('8867-4', 'Heart rate'),
    units: [{ unit: ucum('/min'), min: 20, max: 260 }],
    decimals: 0,
  },
  {
    key: 'weight',
    label: 'Weight',
    loinc: loinc('29463-7', 'Body weight'),
    units: [
      { unit: ucum('kg'), min: 1, max: 400 },
      { unit: ucum('[lb_av]'), min: 2, max: 880 },
    ],
    decimals: 1,
  },
  {
    key: 'temp',
    label: 'Temperature',
    loinc: loinc('8310-5', 'Body temperature'),
    units: [
      { unit: ucum('Cel'), min: 30, max: 45 },
      { unit: ucum('[degF]'), min: 86, max: 113 },
    ],
    decimals: 1,
  },
  {
    key: 'spo2',
    label: 'SpO2',
    loinc: loinc('59408-5', 'Oxygen saturation in Arterial blood by Pulse oximetry'),
    units: [{ unit: ucum('%'), min: 50, max: 100 }],
    decimals: 0,
  },
  {
    key: 'height',
    label: 'Height',
    loinc: loinc('8302-2', 'Body height'),
    units: [{ unit: ucum('cm'), min: 30, max: 250 }],
    decimals: 1,
  },
  {
    key: 'glucose',
    label: 'Glucose',
    loinc: loinc('15074-8', 'Glucose [Moles/volume] in Blood'),
    units: [
      // LOINC has no matched set across units and specimens: these are the
      // closest pairs, so the specimen differs from row to row.
      {
        unit: ucum('mmol/L'),
        min: 1,
        max: 35,
        contexts: {
          fasting: loinc('14770-2', 'Fasting glucose [Moles/volume] in Capillary blood by Glucometer'),
          'after-meal': loinc('14760-3', 'Glucose [Moles/volume] in Capillary blood --2 hours post meal'),
        },
      },
      {
        unit: ucum('mg/dL'),
        min: 20,
        max: 630,
        loinc: loinc('2339-0', 'Glucose [Mass/volume] in Blood'),
        contexts: {
          fasting: loinc('41604-0', 'Fasting glucose [Mass/volume] in Capillary blood by Glucometer'),
          'after-meal': loinc('6689-4', 'Glucose [Mass/volume] in Blood --2 hours post meal'),
        },
      },
    ],
    decimals: 1,
  },
]

/** The code to store a new reading under, by the unit it was entered in and,
 * where the vital has them, the context it was taken in. */
export function vitalCode(vital: VitalDef, unit: Code, context: VitalContext | null = null): Code {
  const entry = vital.units.find((u) => u.unit.code === unit.code)
  return (context && entry?.contexts?.[context]) || entry?.loinc || vital.loinc
}

const CONTEXT_BY_CODE = new Map(
  VITALS.flatMap((v) => v.units).flatMap((u) =>
    VITAL_CONTEXTS.flatMap(({ key }) => (u.contexts ? [[u.contexts[key].code, key] as const] : [])),
  ),
)

/** The context a reading's code records, or null when it records none. */
export function vitalContext(code: Code | null | undefined): VitalContext | null {
  if (!code || canonicalSystem(code.system) !== LOINC) return null
  return CONTEXT_BY_CODE.get(code.code) ?? null
}

/** {@link vitalContext} in the words the entry form uses, or ''. */
export function vitalContextLabel(code: Code | null | undefined): string {
  const context = vitalContext(code)
  return VITAL_CONTEXTS.find((c) => c.key === context)?.label ?? ''
}

/** A vital's name with its context: "Fasting glucose". */
export function vitalLabel(vital: VitalDef, context: VitalContext | null): string {
  if (context === 'fasting') return `Fasting ${vital.label.toLowerCase()}`
  if (context === 'after-meal') return `${vital.label} 2 hours after a meal`
  return vital.label
}

/** Every LOINC code one vital's readings are found under. Read by code alone,
 * never by code and unit together: mg/dL glucose was once stored under the
 * moles code, and signed events are never rewritten. */
export function vitalCodes(vital: VitalDef): string[] {
  const codes = vital.units.flatMap((u) => [u.loinc, ...Object.values(u.contexts ?? {})])
  return [vital.loinc.code, ...codes.flatMap((c) => (c ? [c.code] : []))]
}

/** Every LOINC code that classifies an observation as a vital — includes the
 * diastolic code, which has no VITALS entry of its own. */
export const VITAL_LOINC_CODES: ReadonlySet<string> = new Set([
  BP_DIASTOLIC.code,
  ...VITALS.flatMap(vitalCodes),
])

// --- symptoms ---

export interface SymptomDef {
  key: string
  label: string
  snomed: Code
  /** Surfaced in the cycle log alongside the flow/clots fields, in addition to
   * the general symptom picker — not a different category, just a hint for
   * where else this entry is worth showing. */
  cycleRelevant?: boolean
}

/** Starter set of common self-reported symptoms; free text covers the rest. */
export const SYMPTOMS: SymptomDef[] = [
  { key: 'headache', label: 'Headache', snomed: snomed('25064002') },
  { key: 'fatigue', label: 'Fatigue', snomed: snomed('84229001') },
  { key: 'nausea', label: 'Nausea', snomed: snomed('422587007') },
  { key: 'dizziness', label: 'Dizziness', snomed: snomed('404640003') },
  { key: 'abdominal-pain', label: 'Abdominal pain', snomed: snomed('21522001') },
  { key: 'joint-pain', label: 'Joint pain', snomed: snomed('57676002') },
  { key: 'back-pain', label: 'Back pain', snomed: snomed('22253000') },
  { key: 'anxiety', label: 'Anxiety', snomed: snomed('48694002') },
  { key: 'insomnia', label: 'Insomnia', snomed: snomed('193462001') },
  { key: 'bloating', label: 'Bloating', snomed: snomed('116289008') },
  { key: 'itching', label: 'Itching', snomed: snomed('418290006') },
  { key: 'palpitations', label: 'Palpitations', snomed: snomed('80313002') },
  { key: 'short-of-breath', label: 'Shortness of breath', snomed: snomed('267036007') },
  { key: 'muscle-cramp', label: 'Muscle cramp', snomed: snomed('55300003') },
  { key: 'rash', label: 'Rash', snomed: snomed('271807003') },
  {
    key: 'menstrual-cramps',
    label: 'Menstrual cramps',
    snomed: snomed('266599000'),
    cycleRelevant: true,
  },
  {
    key: 'breast-tenderness',
    label: 'Breast tenderness',
    snomed: snomed('55222007'),
    cycleRelevant: true,
  },
]

// --- exercise ---

export const EXERCISE_ACTIVITY = loinc('73985-4', 'Exercise activity')
export const EXERCISE_DURATION = loinc('55411-3', 'Exercise duration')
export const MINUTES = ucum('min')

// --- work ---

export const OCCUPATION = loinc('11341-5', 'History of Occupation')
export const OCCUPATIONAL_HAZARD = loinc('87729-0', 'History of Occupational hazard')

/** Written by import only (the Work log form has no industry field). The
 * display string matches `crates/import/src/work.rs`, so an imported industry
 * is recognised by system and code alone. */
export const OCCUPATION_INDUSTRY = loinc('86188-0', 'History of Occupation industry')

/** LOINC codes that classify an observation as work history. */
export const WORK_LOINC_CODES: ReadonlySet<string> = new Set([
  OCCUPATION.code,
  OCCUPATIONAL_HAZARD.code,
  OCCUPATION_INDUSTRY.code,
])

/** The work codes whose concept key carries the value (see `conceptKey` in
 * summary.ts): every job shares one code, so the code alone would fold all
 * jobs, and all hazards, into a single row. */
export const VALUE_KEYED_LOINC_CODES: ReadonlySet<string> = new Set([
  OCCUPATION.code,
  OCCUPATIONAL_HAZARD.code,
])

// --- mindfulness ---

export const MOOD = svastha('mood', 'Mood')
export const MOOD_NOTE = svastha('mood-note', 'Mood note')
export const GRATITUDE = svastha('gratitude', 'Gratitude')

// --- cycle ---

export const CYCLE_START = svastha('cycle-start', 'Period start')
export const CYCLE_END = svastha('cycle-end', 'Period end')
export const CYCLE_FLOW = svastha('menstrual-flow', 'Menstrual flow')
export const CYCLE_CLOTS = svastha('menstrual-clots', 'Clots')

/** Every SVASTHA code that belongs to cycle tracking, not mindfulness — the
 * two share one system (there's no separate namespace per app-local feature),
 * so `categorize` needs this set to split them. */
export const CYCLE_CODES: ReadonlySet<string> = new Set([
  CYCLE_START.code,
  CYCLE_END.code,
  CYCLE_FLOW.code,
  CYCLE_CLOTS.code,
])
