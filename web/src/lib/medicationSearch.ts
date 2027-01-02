// Search-as-you-type over the offline dictionary's RxNorm names, for naming a
// medication by its code instead of free text. Pure: the caller passes the
// hydrated dictionary (dictionary.ts) in, and nothing here goes online.
import { RXNORM, type Code } from './codes'

export interface MedicationName extends Code {
  display: string
  /** `display` as {@link plain} reads it, spaced at both ends so a word can be
   * found by its start and a number whole. */
  text: string
}

export interface MedicationMatch {
  system: string
  code: string
  display: string
  /** The name that was typed, where the dictionary lists it under another. */
  also?: string
}

/** More than a phone shows at once; a longer list is scrolled past, not read. */
export const MATCH_LIMIT = 8

/** Names people use that RxNorm, a US vocabulary, lists under another. Each pair
 * is one substance with two names, never a substitute for it. */
export const OTHER_NAMES: Record<string, string> = {
  paracetamol: 'acetaminophen',
  salbutamol: 'albuterol',
  glibenclamide: 'glyburide',
  frusemide: 'furosemide',
  lignocaine: 'lidocaine',
  adrenaline: 'epinephrine',
  rifampicin: 'rifampin',
  ciclosporin: 'cyclosporine',
  cefalexin: 'cephalexin',
  amoxycillin: 'amoxicillin',
  methylcobalamin: 'mecobalamin',
  'coenzyme q10': 'ubidecarenone',
  'vitamin d3': 'cholecalciferol',
  'vitamin d2': 'ergocalciferol',
  'vitamin c': 'ascorbic acid',
  'vitamin b2': 'riboflavin',
  'vitamin b9': 'folic acid',
}

/** Lowercase words, spelled the way RxNorm spells an amount: "500mg" is
 * "500 mg", IU is UNT, and micrograms are always written as MG. */
function plain(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}.]+/gu, ' ')
    .replace(/(\d)(mg|mcg|ug|ml|iu|unt|meq)\b/g, '$1 $2')
    .replace(/\biu\b/g, 'unt')
    .replace(/(\d+(?:\.\d+)?) (?:mcg|ug)\b/g, (_, n) => `${Number((Number(n) / 1000).toFixed(7))} mg`)
    .trim()
}

/** RxNorm also names the groupings it files a medication under: "ibuprofen
 * Pill", "ibuprofen Oral Product", and a strength of no particular form,
 * "ibuprofen 200 MG". Nobody takes one of those. */
const GROUPING = /( (Pill|Product)|\d (MG|UNT|MEQ|ML|ACTUAT|HR|CELLS|BAU|AMB|PNU|MCI|%)(\/[A-Z0-9.]+)?)( \[[^\]]*\])?$/i

/** Every medication the dictionary can name, in the order matches lead with. */
export function medicationNames(dictionary: Map<string, string>): MedicationName[] {
  const prefix = `${RXNORM}|`
  const names: MedicationName[] = []
  for (const [key, display] of dictionary) {
    if (!key.startsWith(prefix) || GROUPING.test(display)) continue
    names.push({ system: RXNORM, code: key.slice(prefix.length), display, text: ` ${plain(display)} ` })
  }
  return names
}

/** What a query may mean: itself, and itself under the dictionary's name for the
 * same substance. */
function readings(query: string): { text: string; also?: string }[] {
  const out: { text: string; also?: string }[] = [{ text: query }]
  for (const [name, listed] of Object.entries(OTHER_NAMES)) {
    if (` ${query} `.includes(` ${name} `)) {
      out.push({ text: ` ${query} `.replace(` ${name} `, ` ${listed} `).trim(), also: name })
    } else if (query.length >= 4 && !name.includes(' ') && name.startsWith(query)) {
      out.push({ text: listed, also: name })
    }
  }
  return out
}

const NUMBER = /^\d+(\.\d+)?\.?$/

/** Names where every word typed starts a word, except that a number has to be
 * the whole number: "50" must not offer a 500 MG tablet. The one that starts with what was
 * typed leads, a single medication comes before a combination, an unbranded one
 * before a brand of it, then the shortest. */
export function searchMedications(names: MedicationName[], query: string): MedicationMatch[] {
  const typed = plain(query)
  if (typed.length < 2) return []
  const found = new Map<string, { name: MedicationName; also?: string; rank: number }>()
  for (const { text, also } of readings(typed)) {
    const words = text.split(' ').map((w) => (NUMBER.test(w) ? ` ${w.replace(/\.$/, '')} ` : ` ${w}`))
    for (const name of names) {
      if (found.has(name.code) || !words.every((w) => name.text.includes(w))) continue
      const rank =
        (name.text.startsWith(words[0]) ? 0 : 4) +
        (name.display.includes(' / ') ? 2 : 0) +
        (name.display.includes('[') ? 1 : 0)
      found.set(name.code, { name, also, rank })
    }
  }
  return [...found.values()]
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.name.display.length - b.name.display.length ||
        a.name.display.localeCompare(b.name.display, 'en', { numeric: true }),
    )
    .slice(0, MATCH_LIMIT)
    .map(({ name: { system, code, display }, also }) => ({ system, code, display, ...(also ? { also } : {}) }))
}
