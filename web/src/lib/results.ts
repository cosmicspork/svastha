// A test result typed in by hand: which tests the picker offers, the units each
// can be reported in, and the draft a typed value becomes. Pure, so it unit
// tests without storage; ResultForm.svelte loads the inputs.
//
// A typed result is the same observation an import writes (LOINC code, exact
// decimal quantity), so the two are one series. Its `display` is signed, so a
// built-in test carries LOINC's own name for the code, never a friendlier one.
import type { Draft } from './drafts'
import { quantity } from './drafts'
import { LOINC, UCUM, VITAL_LOINC_CODES, canonicalSystem, type Code } from './codes'
import type { StoredEvent } from './events'
import type { ConceptPriority } from './curation'
import { dayKey, isoToMillis } from './time'
import { categorize } from './category'

export interface ResultUnit {
  unit: Code
  /** As printed on a report, where UCUM spells it in a way nobody reads. */
  label: string
  /** What the number can plausibly be. Absent when the test has no known range. */
  range?: { min: number; max: number }
  /** The code for a result in this unit, when it is not the test's own (LOINC
   * codes moles and mass apart). */
  code?: Code
}

export interface ResultTest {
  code: Code
  label: string
  units: ResultUnit[]
  /** Other words a person searches for it by. */
  aliases?: string
}

export interface LastResult {
  value: string
  unit: string
  date: string | null
}

/** A test as the picker shows it. */
export interface TestChoice extends ResultTest {
  pinned: boolean
  last?: LastResult
}

const ucum = (code: string): Code => ({ system: UCUM, code })
const loinc = (code: string, display: string): Code => ({ system: LOINC, code, display })

const UNIT_LABELS: Record<string, string> = {
  'm[IU]/L': 'mIU/L',
  'u[IU]/mL': 'µIU/mL',
  '[IU]/L': 'IU/L',
  '[IU]/mL': 'IU/mL',
  'umol/L': 'µmol/L',
  'ug/L': 'µg/L',
  'ug/dL': 'µg/dL',
  '10*3/uL': '×10³/µL',
  '10*6/uL': '×10⁶/µL',
  '10*9/L': '×10⁹/L',
  '10*12/L': '×10¹²/L',
  '/uL': 'per µL',
  'mL/min/{1.73_m2}': 'mL/min/1.73 m²',
  'mm[Hg]': 'mmHg',
  '{INR}': 'INR',
  '{ratio}': 'ratio',
  'mg/(24.h)': 'mg per 24 h',
  'g/(24.h)': 'g per 24 h',
  'ug/(24.h)': 'µg per 24 h',
}

function unit(code: string, min?: number, max?: number, own?: Code): ResultUnit {
  const entry: ResultUnit = { unit: ucum(code), label: UNIT_LABELS[code] ?? code }
  if (min !== undefined && max !== undefined) entry.range = { min, max }
  if (own) entry.code = own
  return entry
}

/** The tests offered without the dictionary. Ranges are the edge of what a lab
 * could print, not what is healthy: a value outside one is refused, so it has to
 * be a wrong number or a wrong unit, never an alarming result. */
export const COMMON_TESTS: ResultTest[] = [
  {
    code: loinc('4548-4', 'Hemoglobin A1c/Hemoglobin.total in Blood'),
    label: 'HbA1c',
    aliases: 'a1c glycated haemoglobin',
    units: [
      unit('%', 2, 25),
      unit(
        'mmol/mol',
        5,
        250,
        loinc('59261-8', 'Hemoglobin A1c/Hemoglobin.total standardized per IFCC-RMP for CDT in Blood'),
      ),
    ],
  },
  {
    code: loinc('62292-8', '25-Hydroxyvitamin D3+25-Hydroxyvitamin D2 [Mass/volume] in Serum or Plasma'),
    label: 'Vitamin D, 25-hydroxy',
    units: [
      unit('ng/mL', 1, 1000),
      unit(
        'nmol/L',
        2,
        2500,
        loinc('68438-1', '25-Hydroxyvitamin D3+25-Hydroxyvitamin D2 [Moles/volume] in Serum or Plasma'),
      ),
    ],
  },
  {
    code: loinc('2132-9', 'Cobalamin (Vitamin B12) [Mass/volume] in Serum or Plasma'),
    label: 'Vitamin B12',
    units: [
      unit('pg/mL', 20, 50000),
      unit('pmol/L', 15, 40000, loinc('14685-2', 'Cobalamin (Vitamin B12) [Moles/volume] in Serum or Plasma')),
    ],
  },
  {
    code: loinc('2160-0', 'Creatinine [Mass/volume] in Serum or Plasma'),
    label: 'Creatinine',
    aliases: 'kidney',
    units: [
      unit('mg/dL', 0.05, 60),
      unit('umol/L', 5, 5500, loinc('14682-9', 'Creatinine [Moles/volume] in Serum or Plasma')),
    ],
  },
  {
    code: loinc(
      '98979-8',
      'Glomerular filtration rate [Volume Rate/Area] in Serum, Plasma or Blood by Creatinine-based formula (CKD-EPI 2021)/1.73 sq M',
    ),
    label: 'eGFR',
    aliases: 'kidney gfr',
    units: [unit('mL/min/{1.73_m2}', 1, 250)],
  },
  {
    code: loinc('2093-3', 'Cholesterol [Mass/volume] in Serum or Plasma'),
    label: 'Total cholesterol',
    aliases: 'lipid',
    units: [
      unit('mg/dL', 20, 2500),
      unit('mmol/L', 0.5, 65, loinc('14647-2', 'Cholesterol [Moles/volume] in Serum or Plasma')),
    ],
  },
  {
    code: loinc('2089-1', 'Cholesterol in LDL [Mass/volume] in Serum or Plasma'),
    label: 'LDL cholesterol',
    aliases: 'lipid',
    units: [
      unit('mg/dL', 1, 1500),
      unit('mmol/L', 0.02, 40, loinc('22748-8', 'Cholesterol in LDL [Moles/volume] in Serum or Plasma')),
    ],
  },
  {
    code: loinc('2085-9', 'Cholesterol in HDL [Mass/volume] in Serum or Plasma'),
    label: 'HDL cholesterol',
    aliases: 'lipid',
    units: [
      unit('mg/dL', 1, 300),
      unit('mmol/L', 0.02, 8, loinc('14646-4', 'Cholesterol in HDL [Moles/volume] in Serum or Plasma')),
    ],
  },
  {
    code: loinc('2571-8', 'Triglyceride [Mass/volume] in Serum or Plasma'),
    label: 'Triglycerides',
    aliases: 'lipid',
    units: [
      unit('mg/dL', 5, 30000),
      unit('mmol/L', 0.05, 340, loinc('14927-8', 'Triglyceride [Moles/volume] in Serum or Plasma')),
    ],
  },
  {
    code: loinc('3016-3', 'Thyrotropin [Units/volume] in Serum or Plasma'),
    label: 'TSH',
    aliases: 'thyroid stimulating hormone',
    units: [unit('m[IU]/L', 0, 2000), unit('u[IU]/mL', 0, 2000)],
  },
  {
    code: loinc('718-7', 'Hemoglobin [Mass/volume] in Blood'),
    label: 'Hemoglobin',
    aliases: 'haemoglobin hb',
    units: [unit('g/dL', 1, 30), unit('g/L', 10, 300)],
  },
  {
    code: loinc('2276-4', 'Ferritin [Mass/volume] in Serum or Plasma'),
    label: 'Ferritin',
    aliases: 'iron',
    units: [unit('ng/mL', 0.1, 200000), unit('ug/L', 0.1, 200000)],
  },
  {
    code: loinc('2823-3', 'Potassium [Moles/volume] in Serum or Plasma'),
    label: 'Potassium',
    units: [unit('mmol/L', 0.5, 20), unit('meq/L', 0.5, 20)],
  },
  {
    code: loinc('2951-2', 'Sodium [Moles/volume] in Serum or Plasma'),
    label: 'Sodium',
    units: [unit('mmol/L', 70, 250), unit('meq/L', 70, 250)],
  },
  {
    code: loinc('1742-6', 'Alanine aminotransferase [Enzymatic activity/volume] in Serum or Plasma'),
    label: 'ALT',
    aliases: 'liver sgpt',
    units: [unit('U/L', 0, 50000)],
  },
  {
    code: loinc('6301-6', 'INR in Platelet poor plasma by Coagulation assay'),
    label: 'INR',
    aliases: 'clotting warfarin',
    units: [unit('{INR}', 0.3, 30)],
  },
]

/** Units a LOINC test can be reported in, by the kind of quantity in its name's
 * brackets. A property that is missing here is one a typed number cannot
 * answer ("[Presence]", "[Titer]", a survey), so the picker leaves it out. */
const UNITS_BY_PROPERTY: Record<string, string[]> = {
  'Mass/volume': ['mg/dL', 'g/dL', 'g/L', 'mg/L', 'ug/dL', 'ug/L', 'ng/mL', 'ng/dL', 'pg/mL'],
  'Moles/volume': ['mmol/L', 'umol/L', 'nmol/L', 'pmol/L', 'meq/L'],
  'Mass or Moles/volume': ['mg/dL', 'ng/mL', 'mmol/L', 'umol/L', 'nmol/L'],
  'Units/volume': ['[IU]/L', 'm[IU]/L', '[IU]/mL', 'u[IU]/mL', 'U/mL', 'U/L'],
  'Enzymatic activity/volume': ['U/L', '[IU]/L', 'ukat/L'],
  '#/volume': ['10*3/uL', '10*9/L', '10*6/uL', '10*12/L', '/uL'],
  'Mass Ratio': ['{ratio}', 'mg/g', 'ug/mg'],
  'Molar ratio': ['{ratio}', 'mg/mmol', 'mmol/mol'],
  Ratio: ['{ratio}', 'mg/g', 'mg/mmol'],
  'Mass/mass': ['mg/g', 'ug/g'],
  'Mass/time': ['mg/(24.h)', 'g/(24.h)', 'ug/(24.h)'],
  'Volume Fraction': ['%', 'L/L'],
  'Mass Fraction': ['%'],
  'Molar fraction': ['%'],
  'Pure mass fraction': ['%'],
  'Pure number fraction': ['%'],
  'Pure volume fraction': ['%'],
  'Volume Rate/Area': ['mL/min/{1.73_m2}'],
  'Partial pressure': ['mm[Hg]', 'kPa'],
  'Entitic mean volume': ['fL'],
  'Entitic volume': ['fL'],
  'Entitic mass': ['pg'],
  Time: ['s', 'min'],
}

const ANY_UNIT = ['mg/dL', 'g/dL', 'ng/mL', 'pg/mL', 'mmol/L', 'umol/L', 'nmol/L', 'U/L', '%']

/** "Neutrophils/Leukocytes in Blood": LOINC names a share of a whole with no
 * bracket at all. */
const SHARE_OF_WHOLE = /^[^[\]]+\/[^[\]]+ in [A-Z]/

function unitsForName(name: string): string[] | null {
  const property = /\[([^\]]+)\]/.exec(name)?.[1]
  if (property) return UNITS_BY_PROPERTY[property] ?? null
  return SHARE_OF_WHOLE.test(name) && !/panel|goal|ratio/i.test(name) ? ['%'] : null
}

/** Every code a built-in test stores under -> that test. */
const COMMON_BY_CODE = new Map(
  COMMON_TESTS.flatMap((t) =>
    [t.code, ...t.units.flatMap((u) => (u.code ? [u.code] : []))].map((c) => [c.code, t] as const),
  ),
)

interface Earlier {
  display?: string
  units: Code[]
  last: LastResult
}

/** What the record already says about each LOINC test: the units it was reported
 * in (newest first) and the latest result. */
function earlierResults(events: StoredEvent[]): Map<string, Earlier> {
  const dated = events
    .map(({ event }) => event)
    .filter((e) => e.kind === 'observation' && e.code && canonicalSystem(e.code.system) === LOINC)
    .filter((e) => categorize(e) === 'clinical')
    .sort((a, b) => millis(b.effective_at) - millis(a.effective_at))
  const out = new Map<string, Earlier>()
  for (const e of dated) {
    if (!e.value || !('quantity' in e.value)) continue
    const { value, unit } = e.value.quantity
    const entry = out.get(e.code!.code) ?? {
      units: [],
      last: { value, unit: unit ? (UNIT_LABELS[unit.code] ?? unit.code) : '', date: e.effective_at },
    }
    entry.display ??= e.code!.display
    if (unit && !entry.units.some((u) => u.code === unit.code)) entry.units.push(unit)
    out.set(e.code!.code, entry)
  }
  return out
}

const millis = (iso: string | null): number => (iso ? isoToMillis(iso) : -Infinity)

export interface PickerInputs {
  events: StoredEvent[]
  priorities: Map<string, ConceptPriority>
  names: Map<string, string>
  /** `${system}|${code}` -> name (dictionary.ts); empty when not downloaded. */
  dictionary: Map<string, string>
}

/** Every test the picker can offer, in the order it offers them: pinned, then
 * the common ones, then any other the record already holds, then the rest of the
 * dictionary. */
export function resultTests({ events, priorities, names, dictionary }: PickerInputs): TestChoice[] {
  const earlier = earlierResults(events)
  const taken = new Set<string>()
  const keyOf = (code: string) => `observation|${LOINC}|${code}`
  const codesOf = (t: ResultTest) => [t.code, ...t.units.flatMap((u) => (u.code ? [u.code] : []))]

  const choose = (code: string, pinned: boolean): TestChoice | null => {
    if (taken.has(code) || VITAL_LOINC_CODES.has(code)) return null
    const common = COMMON_BY_CODE.get(code)
    const seen = earlier.get(code)
    const name = dictionary.get(`${LOINC}|${code}`) ?? seen?.display
    const test: ResultTest = common ?? {
      code: name ? { system: LOINC, code, display: name } : { system: LOINC, code },
      label: names.get(keyOf(code)) || name || `LOINC ${code}`,
      units: unitsFor(name, seen?.units ?? []),
    }
    const codes = codesOf(test)
    for (const c of codes) taken.add(c.code)
    const last = codes
      .flatMap((c) => earlier.get(c.code)?.last ?? [])
      .sort((a, b) => millis(b.date) - millis(a.date))[0]
    const renamed = codes.map((c) => names.get(keyOf(c.code))).find(Boolean)
    return { ...test, label: renamed ?? test.label, pinned, ...(last ? { last } : {}) }
  }

  const pinnedCodes = [...priorities]
    .filter(([key, priority]) => priority === 'pinned' && key.startsWith(keyOf('')))
    .map(([key]) => key.slice(keyOf('').length))
    // Any observation can be pinned, and not every one is a test with a number.
    .filter(
      (code) =>
        COMMON_BY_CODE.has(code) ||
        earlier.has(code) ||
        unitsForName(dictionary.get(`${LOINC}|${code}`) ?? '') !== null,
    )

  const out: TestChoice[] = []
  const add = (code: string, pinned = false) => {
    const choice = choose(code, pinned)
    if (choice) out.push(choice)
  }
  for (const code of pinnedCodes) add(code, true)
  for (const t of COMMON_TESTS) add(t.code.code)
  for (const code of earlier.keys()) add(code)
  const prefix = `${LOINC}|`
  for (const [key, name] of dictionary) {
    if (key.startsWith(prefix) && unitsForName(name)) add(key.slice(prefix.length))
  }
  return out
}

/** Units the record already uses for the test lead, so the next result defaults
 * to the one the last report was printed in. */
function unitsFor(name: string | undefined, used: Code[]): ResultUnit[] {
  const known = (name && unitsForName(name)) || (used.length ? [] : ANY_UNIT)
  return [
    ...used.map((u) => ({ unit: u, label: UNIT_LABELS[u.code] ?? u.code })),
    ...known.filter((k) => !used.some((u) => u.code === k)).map((k) => unit(k)),
  ]
}

export const SEARCH_LIMIT = 30

const plain = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, ' ')

/** The choices for a query, every word of which has to start a word of the
 * test's name. {@link resultTests}' order holds, so a pinned or common test
 * leads; among the rest of the dictionary the plainest name does, because the
 * long ones are the specialised variants. */
export function searchTests(tests: TestChoice[], query: string): TestChoice[] {
  const words = plain(query).split(' ').filter(Boolean)
  if (words.length === 0) return []
  const hits = tests.filter((t) => {
    const text = plain(` ${t.label} ${t.code.display ?? ''} ${t.aliases ?? ''}`)
    return words.every((w) => text.includes(` ${w}`))
  })
  const known = (t: TestChoice) => t.pinned || t.last !== undefined || COMMON_BY_CODE.has(t.code.code)
  return [
    ...hits.filter(known),
    ...hits.filter((t) => !known(t)).sort((a, b) => a.label.length - b.label.length),
  ].slice(0, SEARCH_LIMIT)
}

/** The spelling core signs for a quantity stays exactly as typed, so only one
 * spelling of a number is accepted: no leading zero, no bare point. */
const DECIMAL = /^-?(0|[1-9]\d*)(\.\d+)?$/

/** What is wrong with a typed value, in words that say what to fix, or ''. */
export function valueProblem(test: ResultTest, unit: ResultUnit, raw: string): string {
  const value = raw.trim()
  if (!DECIMAL.test(value)) return 'Enter the number on its own, like 7.4, with a point for decimals.'
  const { range } = unit
  const n = Number(value)
  if (!range || (n >= range.min && n <= range.max)) return ''
  const other = test.units.find((u) => u !== unit && u.range && n >= u.range.min && n <= u.range.max)
  return (
    `${test.label} in ${unit.label} should be between ${range.min} and ${range.max}. ` +
    (other ? `Check the number, or change the unit to ${other.label}.` : 'Check the number and the unit.')
  )
}

/** The date on a report, as it is stored: a day with no time, because a report
 * does not print the time its number was true. Null when it is not a real day or
 * is still to come. */
export function reportDate(raw: string, today: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || raw > today) return null
  const parsed = new Date(`${raw}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && dayKey(parsed.toISOString()) === raw ? raw : null
}

/** One observation, or null while the value is refused. */
export function resultDraft(test: ResultTest, unit: ResultUnit, raw: string, date: string): Draft | null {
  if (valueProblem(test, unit, raw)) return null
  return {
    kind: 'observation',
    code: unit.code ?? test.code,
    effective_at: date,
    value: quantity(raw.trim(), unit.unit),
  }
}
