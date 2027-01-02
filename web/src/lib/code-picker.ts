// Search-as-you-type over the offline dictionary, for a diagnosis or a vaccine
// entered by hand. Pure over the dictionary Map, so nothing typed leaves the
// device. Procedures have no picker: CPT, the set they are coded in, is
// excluded on licensing grounds.
import { SNOMED, type Code } from './codes'

const ICD10 = 'http://hl7.org/fhir/sid/icd-10-cm'
const CVX = 'http://hl7.org/fhir/sid/cvx'

export type PickerKind = 'condition' | 'immunization'
/** A dictionary entry: always named. */
export type CodeChoice = Required<Code>

const LIMIT = 8

/** The dictionary's SNOMED set mixes diagnoses with history, findings of their
 * absence, clinics, tests and so on, and carries nothing that tells them apart.
 * "H/O: asthma" recorded as a condition would say the person has asthma, so
 * names shaped like these are left out. It cannot catch every non-diagnosis; the
 * person still sees the full name they pick. */
const NOT_A_DIAGNOSIS = [
  /^[a-z]{1,3}\/[a-z]{1,3}\b/, // H/O, O/E, C/O
  /^(no\s+)?(fh|ph|pmh|h o)\b/,
  /\bhistory of\b/,
  /^(no|not|non|suspected|possible|query|absence of|at risk|risk of|fear of|exposure to|on)\s/,
  /\b(resolved|excluded|not present|absent|negative|declined|refused|invited?)\b/,
  /\b(at risk|risk|screening|clinic|service|department|unit|ward|team|nurse|specialist|physician|dietitian|educator)\b/,
  /\b(test|testing|assay|score|scale|questionnaire|assessment|review|monitoring|management|study|status|analysis|education|leaflet|plan|program|programme)\b/,
  /\b(vaccine|vaccination|immunization|therapy|treatment|procedure|operation|drug|medication|agent|antibody|antigen|device)\b/,
  /(ectomy|otomy|ostomy|plasty|oscopy|ography|ology|ologist)\b/,
]

/** ICD-10-CM's V to Z chapters: accidents, places and reasons for contact. */
const ICD_CIRCUMSTANCE = /^[V-Z]/

/** What people call a vaccine, where CVX calls it something else. */
const VACCINE_WORDS: Record<string, string> = { flu: 'influenza', chickenpox: 'varicella', shingles: 'zoster' }
const VACCINE_FILLER = new Set(['shot', 'jab', 'vaccine', 'vaccination', 'booster'])

interface Entry {
  choice: CodeChoice
  lower: string
  /** As good a sign as the dictionary gives of an everyday diagnosis: the name
   * is in both SNOMED and ICD-10-CM, or heads an ICD-10-CM category (I10,
   * "Essential (primary) hypertension"). */
  everyday: boolean
}

// One index per dictionary, built on first use: lowercasing half a million
// names is worth doing once, not on every keystroke.
const indexes = new WeakMap<Map<string, string>, Partial<Record<PickerKind, Entry[]>>>()

function buildIndex(kind: PickerKind, dictionary: Map<string, string>): Entry[] {
  const of = (system: string, keep: (code: string, lower: string) => boolean): Entry[] => {
    const found: Entry[] = []
    const prefix = `${system}|`
    for (const [key, display] of dictionary) {
      if (!key.startsWith(prefix)) continue
      const code = key.slice(prefix.length)
      const lower = display.toLowerCase()
      if (keep(code, lower)) found.push({ choice: { system, code, display }, lower, everyday: system === ICD10 && !code.includes('.') })
    }
    return found
  }
  if (kind === 'immunization') return of(CVX, () => true)
  const icd = of(ICD10, (code) => !ICD_CIRCUMSTANCE.test(code))
  const icdNames = new Set(icd.map((e) => e.lower))
  const snomed = of(SNOMED, () => true)
  const snomedNames = new Set(snomed.map((e) => e.lower))
  for (const e of snomed) e.everyday = icdNames.has(e.lower)
  return [...snomed, ...icd.filter((e) => !snomedNames.has(e.lower))]
}

function indexFor(kind: PickerKind, dictionary: Map<string, string>): Entry[] {
  const built = indexes.get(dictionary) ?? {}
  indexes.set(dictionary, built)
  return (built[kind] ??= buildIndex(kind, dictionary))
}

const plain = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/** Lower is better. The exact name leads, then the plainest, since the long ones are the
 * specialised variants, with a head start for an everyday diagnosis and for the
 * vaccine entry that names no product: few people know which one they had. */
function rank(e: Entry, query: string): number {
  if (e.lower === query) return -Infinity
  const everyday = e.everyday ? (e.choice.system === ICD10 ? 30 : 20) : 0
  const catchAll = e.choice.system === ICD10 && /^other\b/.test(e.lower) ? 40 : 0
  const anyProduct = e.choice.system === CVX && /\bunspecified( formulation)?$/.test(e.lower) ? 100 : 0
  return e.lower.length - everyday + catchAll - anyProduct
}

/** Build the index ahead of the first keystroke. */
export function warmCodes(kind: PickerKind, dictionary: Map<string, string>): void {
  indexFor(kind, dictionary)
}

/** The entries every typed word starts a word of, best first. */
export function searchCodes(kind: PickerKind, dictionary: Map<string, string>, query: string): CodeChoice[] {
  let words = plain(query).split(' ').filter(Boolean)
  if (kind === 'immunization') {
    words = words.filter((w) => !VACCINE_FILLER.has(w)).map((w) => VACCINE_WORDS[w] ?? w)
  }
  if (words.join('').length < 2) return []
  const hits = indexFor(kind, dictionary).filter((e) => {
    if (!words.every((w) => e.lower.includes(w))) return false
    const text = ` ${plain(e.lower)}`
    if (!words.every((w) => text.includes(` ${w}`))) return false
    return kind !== 'condition' || e.everyday || !NOT_A_DIAGNOSIS.some((r) => r.test(e.lower))
  })
  const typed = query.trim().toLowerCase()
  const seen = new Set<string>()
  return hits
    .sort((a, b) => rank(a, typed) - rank(b, typed) || (a.lower < b.lower ? -1 : 1))
    .filter((e) => !seen.has(e.lower) && seen.add(e.lower))
    .slice(0, LIMIT)
    .map((e) => e.choice)
}
