import { describe, expect, it } from 'vitest'
import { searchCodes, type PickerKind } from '../code-picker'
import { SNOMED } from '../codes'

const ICD = 'http://hl7.org/fhir/sid/icd-10-cm'
const CVX = 'http://hl7.org/fhir/sid/cvx'
const CPT = 'http://www.ama-assn.org/go/cpt'
const LOINC = 'http://loinc.org'

const dictionary = (rows: [string, string, string][]) => new Map(rows.map(([s, c, n]) => [`${s}|${c}`, n]))
const names = (kind: PickerKind, rows: [string, string, string][], query: string) =>
  searchCodes(kind, dictionary(rows), query).map((c) => c.display)

describe('searchCodes: conditions', () => {
  it('returns the code with the dictionary name it will be recorded under', () => {
    const rows: [string, string, string][] = [[SNOMED, '195967001', 'Asthma']]
    expect(searchCodes('condition', dictionary(rows), 'asth')).toEqual([
      { system: SNOMED, code: '195967001', display: 'Asthma' },
    ])
  })

  it('needs every word to start a word of the name, in any order and case', () => {
    const rows: [string, string, string][] = [
      [SNOMED, '1', 'Diabetic peripheral neuropathy'],
      [SNOMED, '2', 'Autonomic neuropathy'],
      [SNOMED, '3', "Meat-wrappers' asthma"],
    ]
    expect(names('condition', rows, 'NEURO diab')).toEqual(['Diabetic peripheral neuropathy'])
    expect(names('condition', rows, 'wrappers')).toEqual(["Meat-wrappers' asthma"])
    expect(names('condition', rows, 'pathy')).toEqual([])
  })

  it('leads with the plainest name, and sooner with one both code sets use', () => {
    const rows: [string, string, string][] = [
      [SNOMED, '1', 'Bronze diabetes'],
      [SNOMED, '2', 'Type 2 diabetes mellitus'],
      [ICD, 'E11', 'Type 2 diabetes mellitus'],
      [SNOMED, '3', 'Diabetes mellitus due to pancreatic injury'],
    ]
    // One entry for the shared name, not two.
    expect(names('condition', rows, 'diabetes')).toEqual([
      'Type 2 diabetes mellitus',
      'Bronze diabetes',
      'Diabetes mellitus due to pancreatic injury',
    ])
    expect(searchCodes('condition', dictionary(rows), 'type 2')[0].system).toBe(SNOMED)
  })

  it('leads with the heading of an ICD-10-CM category', () => {
    const rows: [string, string, string][] = [
      [SNOMED, '1', 'Ocular hypertension'],
      [ICD, 'I10', 'Essential (primary) hypertension'],
    ]
    expect(names('condition', rows, 'hypertension')[0]).toBe('Essential (primary) hypertension')
  })

  it('leads with the exact name, and trails with a catch-all', () => {
    const rows: [string, string, string][] = [
      [ICD, 'D64', 'Other anemias'],
      [SNOMED, '1', 'Fetal anemia'],
      [SNOMED, '2', 'Anemia of prematurity'],
      [ICD, 'P61.2', 'Anemia of prematurity'],
      [SNOMED, '3', 'Anemia'],
    ]
    expect(names('condition', rows, 'Anemia')).toEqual(['Anemia', 'Anemia of prematurity', 'Fetal anemia', 'Other anemias'])
  })

  // The dictionary carries all of SNOMED's shared set, with nothing saying
  // which entries are diagnoses. Each of these reads like one at a glance.
  it.each([
    'FH: Asthma',
    'No FH: Asthma',
    'H/O: asthma',
    'O/E - asthma',
    'History of asthma',
    'Family history of asthma',
    'Suspected asthma',
    'Asthma clinic',
    'Asthma screening',
    'Asthma nurse specialist',
    'Asthma control test',
    'Asthma resolved',
    'At risk of asthma',
    'No asthma',
  ])('never offers %s as a diagnosis', (name) => {
    expect(names('condition', [[SNOMED, '1', name]], 'asthma')).toEqual([])
  })

  it('leaves out ICD-10-CM codes for circumstances and history', () => {
    const rows: [string, string, string][] = [
      [ICD, 'Z82.5', 'Asthma in a relative'],
      [ICD, 'Y93.0', 'Asthma while walking'],
      [ICD, 'J45', 'Asthma'],
    ]
    expect(names('condition', rows, 'asthma')).toEqual(['Asthma'])
  })

  it('never offers a code from another set, CPT least of all', () => {
    const rows: [string, string, string][] = [
      [CPT, '94010', 'Asthma'],
      [LOINC, '1', 'Asthma'],
      [CVX, '1', 'Asthma'],
    ]
    expect(names('condition', rows, 'asthma')).toEqual([])
  })

  it('offers nothing for a blank or one-letter query, or with no dictionary', () => {
    const rows: [string, string, string][] = [[SNOMED, '1', 'Asthma']]
    for (const q of ['', '  ', 'a', '--']) expect(names('condition', rows, q)).toEqual([])
    expect(names('condition', [], 'asthma')).toEqual([])
  })

  it('keeps the list short', () => {
    const rows = Array.from({ length: 50 }, (_, i): [string, string, string] => [SNOMED, `${i}`, `Asthma ${i}`])
    expect(names('condition', rows, 'asthma')).toHaveLength(8)
  })
})

describe('searchCodes: immunizations', () => {
  const rows: [string, string, string][] = [
    [CVX, '88', 'influenza, unspecified formulation'],
    [CVX, '21', 'varicella'],
    [CVX, '115', 'Tdap'],
    [SNOMED, '1', 'Influenza'],
  ]

  it('searches vaccines only, by the words people use', () => {
    expect(names('immunization', rows, 'flu shot')).toEqual(['influenza, unspecified formulation'])
    expect(names('immunization', rows, 'chickenpox vaccine')).toEqual(['varicella'])
    expect(names('immunization', rows, 'tdap')).toEqual(['Tdap'])
  })

  it('leads with the entry that names no product', () => {
    const flu: [string, string, string][] = [[CVX, '16', 'influenza, whole'], ...rows]
    expect(names('immunization', flu, 'flu')[0]).toBe('influenza, unspecified formulation')
  })

  it('does not match everything when only "vaccine" is typed', () => {
    expect(names('immunization', rows, 'vaccine')).toEqual([])
  })
})
