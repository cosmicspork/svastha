// Search-as-you-type over the RxNorm names the app ships, run against the real
// file: the ranking only means something next to its real neighbours.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { medicationNames, searchMedications, OTHER_NAMES } from '../medicationSearch'
import { LOINC, RXNORM } from '../codes'

const shipped: Record<string, string> = JSON.parse(
  new TextDecoder().decode(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../public/dict/rxnorm.json'))),
)
const dictionary = new Map(Object.entries(shipped).map(([code, name]) => [`${RXNORM}|${code}`, name]))
const names = medicationNames(dictionary)
const search = (query: string) => searchMedications(names, query).map((m) => m.display)

describe('searchMedications', () => {
  it('gives back a code with the name it was found by', () => {
    const [first] = searchMedications(names, 'ibuprofen')
    expect(first.display).toBe('ibuprofen')
    expect(first.system).toBe(RXNORM)
    expect(shipped[first.code]).toBe('ibuprofen')
  })

  it.each([
    ['aspirin 81', 'aspirin 81 MG Oral Tablet'],
    ['aspirin 81mg tab', 'aspirin 81 MG Oral Tablet'],
    ['tablet 500 acetaminophen', 'acetaminophen 500 MG Oral Tablet'],
    ['VITAMIN B12 1 mg', 'vitamin B12 1 MG Oral Tablet'],
    ['paracetamol 500', 'acetaminophen 500 MG Oral Tablet'],
    ['levothyroxine 50 mcg', 'levothyroxine sodium 0.05 MG Oral Tablet'],
    ['salbutamol inhaler', 'albuterol Metered Dose Inhaler'],
    ['tylenol', 'Tylenol'],
  ])('finds "%s"', (query, expected) => {
    expect(search(query)).toContain(expected)
  })

  // The strengths are ten times apart and a letter's width away from each other.
  it.each([
    ['ibuprofen 20', /\b200\b/],
    ['warfarin 1', /\b10\b/],
    ['levothyroxine 5 mcg', /\b0\.05\b/],
    ['vitamin d3 1000 iu', /\b10000\b/],
  ])('never answers "%s" with a different strength', (query, other) => {
    for (const name of search(query)) expect(name).not.toMatch(other)
  })

  it('offers things a person takes, not the groupings RxNorm files them under', () => {
    for (const query of ['ibuprofen', 'magnesium', 'vitamin b12', 'metformin']) {
      for (const name of search(query)) expect(name).not.toMatch(/(Pill|Product|\d MG)( \[.*\])?$/)
    }
  })

  it('leads with the plain name, and single medications before combinations', () => {
    expect(search('metformin')[0]).toBe('metformin')
    const firstCombination = search('metformin').findIndex((n) => n.includes(' / '))
    expect(firstCombination === -1 || firstCombination > 4).toBe(true)
  })

  it.each(['', '  ', 'a', '!!', '.*', 'zzzz'])('offers nothing for "%s"', (query) => {
    expect(search(query)).toEqual([])
  })

  it('has every name it swaps in', () => {
    for (const [typed, listed] of Object.entries(OTHER_NAMES)) {
      expect(search(listed), typed).not.toEqual([])
      expect(search(typed), typed).toEqual(expect.arrayContaining([search(listed)[0]]))
    }
  })

  it('reads only RxNorm, and is empty without it', () => {
    expect(medicationNames(new Map([[`${LOINC}|4548-4`, 'ibuprofen level']]))).toEqual([])
  })
})
