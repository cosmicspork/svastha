import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import init, { code_from_lines, event_id } from '../../wasm/svastha'
import { LOINC, UCUM } from '../codes'
import {
  COMMON_TESTS,
  reportDate,
  resultDraft,
  resultTests,
  searchTests,
  valueProblem,
  type PickerInputs,
} from '../results'
import { buildSummary } from '../summary'
import type { StoredEvent } from '../events'

const here = dirname(fileURLToPath(import.meta.url))
const LOINC_NAMES = JSON.parse(
  new TextDecoder().decode(readFileSync(join(here, '../../../public/dict/loinc.json'))),
) as Record<string, string>
const dictionary = new Map(Object.entries(LOINC_NAMES).map(([code, name]) => [`${LOINC}|${code}`, name]))

beforeAll(async () => {
  await init({ module_or_path: readFileSync(join(here, '../../wasm/svastha_bg.wasm')) })
})

let nextId = 0
function lab(code: string, value: string, unit: string, at: string, display?: string): StoredEvent {
  return {
    event: {
      id: `evt-${nextId++}`,
      kind: 'observation',
      code: { system: LOINC, code, ...(display ? { display } : {}) },
      effective_at: at,
      value: { quantity: { value, unit: { system: UCUM, code: unit } } },
      provenance: { source: 'import:x', source_doc: null },
    },
    author: 'a',
    signature: 's',
  }
}

const inputs = (over: Partial<PickerInputs> = {}): PickerInputs => ({
  events: [],
  priorities: new Map(),
  names: new Map(),
  dictionary: new Map(),
  ...over,
})
const pin = (...codes: string[]) => new Map(codes.map((c) => [`observation|${LOINC}|${c}`, 'pinned' as const]))
const a1c = COMMON_TESTS.find((t) => t.label === 'HbA1c')!

describe('the built-in tests', () => {
  it('sign the name LOINC gives each code', () => {
    for (const t of COMMON_TESTS) {
      for (const code of [t.code, ...t.units.flatMap((u) => (u.code ? [u.code] : []))]) {
        expect(code.display, code.code).toBe(LOINC_NAMES[code.code])
      }
    }
  })

  it('build a draft for every unit, under that unit’s code', () => {
    for (const t of COMMON_TESTS) {
      for (const u of t.units) {
        const value = String(u.range!.max)
        expect(resultDraft(t, u, value, '2026-12-12')).toEqual({
          kind: 'observation',
          code: u.code ?? t.code,
          effective_at: '2026-12-12',
          value: { quantity: { value, unit: u.unit } },
        })
      }
    }
  })
})

describe('resultDraft', () => {
  it('keeps the decimals exactly as typed', () => {
    const draft = resultDraft(a1c, a1c.units[0], ' 7.40 ', '2026-12-12')
    expect(draft?.value).toEqual({ quantity: { value: '7.40', unit: { system: UCUM, code: '%' } } })
  })

  it('lands in the same summary row as an imported result', () => {
    const imported = lab('4548-4', '7.0', '%', '2026-09-12T08:00:00+00:00', 'Hemoglobin A1c')
    const typed = { ...lab('', '', '', ''), event: { ...lab('', '', '', '').event, ...resultDraft(a1c, a1c.units[0], '7.4', '2026-12-12')! } }
    const rows = buildSummary([imported, typed as StoredEvent], { now: Date.parse('2026-12-30') }).recentResults.recent
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ detail: '7.4 %', count: 2 })
  })
})

describe('valueProblem', () => {
  const percent = a1c.units[0]
  it.each(['', 'high', '7,4', '<5', '7.4 %', '07.4', '7.', '.4', '1e2', '٧'])('refuses %j as not a number', (raw) => {
    expect(valueProblem(a1c, percent, raw)).toContain('Enter the number on its own')
    expect(resultDraft(a1c, percent, raw, '2026-12-12')).toBeNull()
  })

  it('refuses a value outside the range, and names the unit it would fit', () => {
    expect(valueProblem(a1c, percent, '57')).toBe(
      'HbA1c in % should be between 2 and 25. Check the number, or change the unit to mmol/mol.',
    )
    expect(resultDraft(a1c, percent, '57', '2026-12-12')).toBeNull()
    expect(valueProblem(a1c, percent, '9999')).toContain('Check the number and the unit.')
    expect(valueProblem(a1c, percent, '-7.4')).toContain('between')
  })

  it('accepts both edges', () => {
    expect(valueProblem(a1c, percent, '2')).toBe('')
    expect(valueProblem(a1c, percent, '25')).toBe('')
  })

  it('accepts any number for a test with no known range', () => {
    const [crp] = searchTests(resultTests(inputs({ dictionary })), 'C reactive protein mass/volume serum')
    expect(valueProblem(crp, crp.units[0], '98765')).toBe('')
  })
})

describe('reportDate', () => {
  it.each([
    ['2026-12-30', '2026-12-30'],
    ['2026-12-31', null],
    ['2026-02-30', null],
    ['', null],
    ['12/12/2026', null],
  ])('%j -> %j', (raw, expected) => {
    expect(reportDate(raw, '2026-12-30')).toBe(expected)
  })

  it('is a date core signs', () => {
    const draft = resultDraft(a1c, a1c.units[0], '7.4', reportDate('2026-12-12', '2026-12-30')!)
    const content = { ...draft, provenance: { source: 'self', source_doc: null } }
    expect(event_id(JSON.stringify(content))).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('resultTests', () => {
  it('puts pinned tests first, then the common ones, then others on record', () => {
    const tests = resultTests(
      inputs({
        events: [lab('1988-5', '3', 'mg/L', '2026-01-01', 'C reactive protein')],
        priorities: pin('3016-3', '2777-1'),
        dictionary,
      }),
    )
    expect(tests.slice(0, 3).map((t) => [t.label, t.pinned])).toEqual([
      ['TSH', true],
      [LOINC_NAMES['2777-1'], true],
      ['HbA1c', false],
    ])
    const labels = tests.map((t) => t.code.code)
    expect(labels.indexOf('1988-5')).toBe(2 + COMMON_TESTS.length - 1)
    expect(new Set(labels).size).toBe(labels.length)
  })

  it('offers pinned and common tests with no dictionary', () => {
    const tests = resultTests(
      inputs({ events: [lab('1988-5', '3', 'mg/L', '2026-01-01', 'C reactive protein')], priorities: pin('1988-5') }),
    )
    expect(tests[0]).toMatchObject({ label: 'C reactive protein', pinned: true, last: { value: '3', unit: 'mg/L' } })
    expect(tests).toHaveLength(1 + COMMON_TESTS.length)
  })

  it('offers one entry for a test whose units have separate codes, with its latest result', () => {
    const tests = resultTests(
      inputs({
        events: [lab('14682-9', '80', 'umol/L', '2026-06-01'), lab('2160-0', '1.1', 'mg/dL', '2025-06-01')],
        dictionary,
      }),
    )
    const creatinine = tests.filter((t) => ['2160-0', '14682-9'].includes(t.code.code))
    expect(creatinine).toHaveLength(1)
    expect(creatinine[0].last).toEqual({ value: '80', unit: 'µmol/L', date: '2026-06-01' })
  })

  it('leads with the unit the record already uses', () => {
    const tests = resultTests(inputs({ events: [lab('1988-5', '3', 'mg/L', '2026-01-01')], dictionary }))
    const units = tests.find((t) => t.code.code === '1988-5')!.units.map((u) => u.unit.code)
    expect(units[0]).toBe('mg/L')
    expect(units.filter((u) => u === 'mg/L')).toHaveLength(1)
  })

  it('leaves out what a number cannot answer, and what the vitals form logs', () => {
    const codes = new Set(resultTests(inputs({ dictionary, priorities: pin('8480-6', '11039-5') })).map((t) => t.code.code))
    expect(codes.has('11039-5')).toBe(false) // C reactive protein [Presence]
    expect(codes.has('8480-6')).toBe(false)
    expect(codes.has('2339-0')).toBe(false)
    expect(codes.has('26511-6')).toBe(true) // Neutrophils/Leukocytes in Blood
  })

  it('offers only units UCUM knows', () => {
    // The page reader drops a finding whose unit is not UCUM, so it is the check.
    const isUcum = (unit: string): boolean => {
      const finding = { kind: 'observation', source_line: 1, display: 'Glucose', value_quantity: '105', unit }
      const answer = JSON.stringify({ findings: [finding] })
      return JSON.parse(code_from_lines(answer, JSON.stringify([`Glucose 105 ${unit}`]))).drafts.length === 1
    }
    expect(isUcum('mmHg')).toBe(false)
    const units = new Set(resultTests(inputs({ dictionary })).flatMap((t) => t.units.map((u) => u.unit.code)))
    expect([...units].filter((u) => !isUcum(u))).toEqual([])
  })
})

describe('searchTests', () => {
  const tests = resultTests(inputs({ dictionary, priorities: pin('2132-9') }))
  const labels = (q: string) => searchTests(tests, q).map((t) => t.label)

  it('puts pinned, then common, above the rest of the dictionary', () => {
    expect(labels('vit').slice(0, 2)).toEqual(['Vitamin B12', 'Vitamin D, 25-hydroxy'])
    expect(labels('vit').length).toBeGreaterThan(2)
  })

  it('finds a test by the words people use for it', () => {
    expect(labels('a1c')[0]).toBe('HbA1c')
    expect(labels('b12')[0]).toBe('Vitamin B12')
    expect(labels('thyroid')[0]).toBe('TSH')
  })

  it('needs every word, and offers nothing for no words', () => {
    expect(labels('ferritin zebra')).toEqual([])
    expect(labels('  ')).toEqual([])
  })
})
