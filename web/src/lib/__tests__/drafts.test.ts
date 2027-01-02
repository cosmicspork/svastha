import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  workDrafts,
  freeJobStart,
  bpDrafts,
  vitalDraft,
  recodeVitalTemplate,
  symptomDraft,
  freeTextSymptomDraft,
  medDraft,
  foodDrafts,
  exerciseDrafts,
  noteDraft,
  encounterDraft,
  conditionDraft,
  procedureDraft,
  immunizationDraft,
  allergyDraft,
  visitVitalsDrafts,
  visitMedsDrafts,
  visitConditionsDrafts,
  visitProceduresDrafts,
  visitImmunizationsDrafts,
  visitAllergiesDrafts,
  moodDraft,
  gratitudeDrafts,
  paperRecordDrafts,
  cycleStartDraft,
  cycleFlowDraft,
  cycleEndDraft,
  fromTemplates,
  toTemplate,
  type VisitVitalRow,
} from '../drafts'
import {
  BP_SYSTOLIC,
  BP_DIASTOLIC,
  MMHG,
  MINUTES,
  EXERCISE_ACTIVITY,
  EXERCISE_DURATION,
  SYMPTOMS,
  VITALS,
  vitalCode,
  vitalContext,
  MOOD,
  MOOD_NOTE,
  GRATITUDE,
  CYCLE_START,
  CYCLE_END,
  CYCLE_FLOW,
  CYCLE_CLOTS,
} from '../codes'

const AT = '2026-07-04T08:30:00-05:00'

describe('bpDrafts', () => {
  it('emits two observations sharing one effective_at', () => {
    const drafts = bpDrafts('118', '76', AT)
    expect(drafts).toHaveLength(2)
    expect(drafts.every((d) => d.kind === 'observation')).toBe(true)
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
    expect(drafts[0].code).toEqual(BP_SYSTOLIC)
    expect(drafts[0].value).toEqual({ quantity: { value: '118', unit: MMHG } })
    expect(drafts[1].code).toEqual(BP_DIASTOLIC)
    expect(drafts[1].value).toEqual({ quantity: { value: '76', unit: MMHG } })
  })
})

describe('vitalDraft', () => {
  it('builds a coded quantity observation', () => {
    const weight = VITALS.find((v) => v.key === 'weight')!
    const draft = vitalDraft(weight.loinc, '82.5', weight.units[0].unit, AT)
    expect(draft.kind).toBe('observation')
    expect(draft.code).toEqual(weight.loinc)
    expect(draft.value).toEqual({ quantity: { value: '82.5', unit: weight.units[0].unit } })
  })
})

describe('symptom drafts', () => {
  it('carries severity as a unitless quantity on coded symptoms', () => {
    const headache = SYMPTOMS[0]
    const draft = symptomDraft(headache.snomed, 8, AT)
    expect(draft.code).toEqual(headache.snomed)
    expect(draft.value).toEqual({ quantity: { value: '8', unit: null } })
  })

  it('free text is one code-less observation whose text is the name', () => {
    const draft = freeTextSymptomDraft('weird tingling', AT)
    expect(draft.code).toBeUndefined()
    expect(draft.value).toEqual({ text: 'weird tingling' })
  })
})

describe('medDraft', () => {
  it('folds an optional dose into the text value', () => {
    expect(medDraft('ibuprofen', AT).value).toEqual({ text: 'ibuprofen' })
    expect(medDraft('ibuprofen', AT, '400', 'mg').value).toEqual({ text: 'ibuprofen — 400 mg' })
  })
})

describe('foodDrafts', () => {
  it('emits one nutrition_intake per item, sharing effective_at', () => {
    const drafts = foodDrafts(['oatmeal', 'coffee', 'toast'], AT)
    expect(drafts).toHaveLength(3)
    expect(drafts.every((d) => d.kind === 'nutrition_intake')).toBe(true)
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
    expect(drafts.map((d) => d.value)).toEqual([
      { text: 'oatmeal' },
      { text: 'coffee' },
      { text: 'toast' },
    ])
  })
})

describe('exerciseDrafts', () => {
  it('emits activity only when no duration is given', () => {
    const drafts = exerciseDrafts('walk', AT)
    expect(drafts).toHaveLength(1)
    expect(drafts[0].code).toEqual(EXERCISE_ACTIVITY)
    expect(drafts[0].value).toEqual({ text: 'walk' })
  })

  it('adds a duration observation sharing effective_at when minutes are given', () => {
    const drafts = exerciseDrafts('walk', AT, '30')
    expect(drafts).toHaveLength(2)
    expect(drafts[1].code).toEqual(EXERCISE_DURATION)
    expect(drafts[1].value).toEqual({ quantity: { value: '30', unit: MINUTES } })
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
  })
})

describe('noteDraft', () => {
  it('builds a text document', () => {
    const draft = noteDraft('slept badly', AT)
    expect(draft.kind).toBe('document')
    expect(draft.value).toEqual({ text: 'slept badly' })
  })
})

describe('paperRecordDrafts', () => {
  const photos = [
    { sha256: 'aa', mime: 'image/jpeg', size: 100 },
    { sha256: 'bb', mime: 'image/jpeg', size: 200 },
  ]

  it('emits one attachment document per photo plus a caption note, all sharing effective_at', () => {
    const drafts = paperRecordDrafts(photos, 'GI consult — Dr. Rao', AT)
    expect(drafts).toHaveLength(3)
    expect(drafts.every((d) => d.kind === 'document')).toBe(true)
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
    expect(drafts[0].value).toEqual({ attachment: { sha256: 'aa', mime: 'image/jpeg', size: 100 } })
    expect(drafts[1].value).toEqual({ attachment: { sha256: 'bb', mime: 'image/jpeg', size: 200 } })
    // The caption is a plain text document (a note), not a field on the attachment.
    expect(drafts[2].value).toEqual({ text: 'GI consult — Dr. Rao' })
  })

  it('omits the caption sibling when the caption is blank', () => {
    const drafts = paperRecordDrafts(photos, '   ', AT)
    expect(drafts).toHaveLength(2)
    expect(drafts.every((d) => d.value && 'attachment' in d.value)).toBe(true)
  })

  it('carries each item mime through to its attachment value (mixed jpeg + pdf)', () => {
    const mixed = [
      { sha256: 'aa', mime: 'image/jpeg', size: 100 },
      { sha256: 'cc', mime: 'application/pdf', size: 4096 },
    ]
    const drafts = paperRecordDrafts(mixed, '', AT)
    expect(drafts).toHaveLength(2)
    expect(drafts[0].value).toEqual({ attachment: { sha256: 'aa', mime: 'image/jpeg', size: 100 } })
    expect(drafts[1].value).toEqual({ attachment: { sha256: 'cc', mime: 'application/pdf', size: 4096 } })
  })
})

describe('encounterDraft', () => {
  it('folds the reason into the text of one encounter', () => {
    const draft = encounterDraft('Dr. Sharma', 'cardiology follow-up', AT)
    expect(draft.kind).toBe('encounter')
    expect(draft.effective_at).toBe(AT)
    expect(draft.value).toEqual({ text: 'Dr. Sharma — cardiology follow-up' })
  })

  it('carries the provider alone when no reason is given', () => {
    expect(encounterDraft('Dr. Sharma', '', AT).value).toEqual({ text: 'Dr. Sharma' })
    expect(encounterDraft('Dr. Sharma', '   ', AT).value).toEqual({ text: 'Dr. Sharma' })
  })

  it('trims both inputs', () => {
    expect(encounterDraft('  Dr. Sharma  ', '  annual physical  ', AT).value).toEqual({
      text: 'Dr. Sharma — annual physical',
    })
  })

  // A manual visit records what the user typed and nothing more; any code here
  // would be invented, so there must never be one.
  it('never invents a code', () => {
    expect(encounterDraft('Dr. Sharma', 'cardiology follow-up', AT).code).toBeUndefined()
    expect(encounterDraft('Dr. Sharma', '', AT).code).toBeUndefined()
  })
})

describe('conditionDraft', () => {
  it('emits an uncoded condition with the trimmed name', () => {
    const draft = conditionDraft('  sinus infection  ', AT)
    expect(draft.kind).toBe('condition')
    expect(draft.effective_at).toBe(AT)
    expect(draft.value).toEqual({ text: 'sinus infection' })
    expect(draft.code).toBeUndefined()
  })
})

describe('procedureDraft', () => {
  it('emits an uncoded procedure with the trimmed name', () => {
    const draft = procedureDraft('  mole removal  ', AT)
    expect(draft.kind).toBe('procedure')
    expect(draft.effective_at).toBe(AT)
    expect(draft.value).toEqual({ text: 'mole removal' })
    expect(draft.code).toBeUndefined()
  })
})

describe('immunizationDraft', () => {
  it('emits an uncoded immunization with the trimmed name', () => {
    const draft = immunizationDraft('  flu shot  ', AT)
    expect(draft.kind).toBe('immunization')
    expect(draft.effective_at).toBe(AT)
    expect(draft.value).toEqual({ text: 'flu shot' })
    expect(draft.code).toBeUndefined()
  })
})

describe('allergyDraft', () => {
  it('folds the reaction into the text of one allergy_intolerance', () => {
    const draft = allergyDraft('peanuts', 'hives', AT)
    expect(draft.kind).toBe('allergy_intolerance')
    expect(draft.effective_at).toBe(AT)
    expect(draft.value).toEqual({ text: 'peanuts — hives' })
  })

  it('carries the substance alone when no reaction is given', () => {
    expect(allergyDraft('peanuts', '', AT).value).toEqual({ text: 'peanuts' })
    expect(allergyDraft('peanuts', '   ', AT).value).toEqual({ text: 'peanuts' })
  })

  it('trims both inputs', () => {
    expect(allergyDraft('  peanuts  ', '  hives  ', AT).value).toEqual({ text: 'peanuts — hives' })
  })

  it('never invents a code', () => {
    expect(allergyDraft('peanuts', 'hives', AT).code).toBeUndefined()
    expect(allergyDraft('peanuts', '', AT).code).toBeUndefined()
  })
})

describe('visitConditionsDrafts', () => {
  it('emits nothing for an untouched row', () => {
    expect(visitConditionsDrafts([{ name: '' }], AT)).toEqual([])
  })

  it('emits a condition for a named row', () => {
    expect(visitConditionsDrafts([{ name: 'sinus infection' }], AT)).toEqual([
      conditionDraft('sinus infection', AT),
    ])
  })

  it('combines multiple rows sharing effective_at and drops blank ones', () => {
    const drafts = visitConditionsDrafts([{ name: 'sinus infection' }, { name: '' }, { name: 'flu' }], AT)
    expect(drafts).toHaveLength(2)
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
  })
})

describe('visitProceduresDrafts', () => {
  it('emits nothing for an untouched row', () => {
    expect(visitProceduresDrafts([{ name: '' }], AT)).toEqual([])
  })

  it('emits a procedure for a named row', () => {
    expect(visitProceduresDrafts([{ name: 'mole removal' }], AT)).toEqual([
      procedureDraft('mole removal', AT),
    ])
  })
})

describe('coded visit rows', () => {
  const asthma = { system: 'http://snomed.info/sct', code: '195967001', display: 'Asthma' }

  it('records the picked code with its name, and no free text beside it', () => {
    expect(visitConditionsDrafts([{ name: 'Asthma', code: asthma }], AT)).toEqual([
      { kind: 'condition', code: asthma, effective_at: AT, value: null },
    ])
    expect(visitImmunizationsDrafts([{ name: 'Asthma', code: asthma }], AT)).toEqual([
      { kind: 'immunization', code: asthma, effective_at: AT, value: null },
    ])
  })

  it('drops a code the typed name no longer matches', () => {
    expect(visitConditionsDrafts([{ name: 'Asthma, mild', code: asthma }], AT)).toEqual([
      conditionDraft('Asthma, mild', AT),
    ])
  })
})

describe('visitImmunizationsDrafts', () => {
  it('emits nothing for an untouched row', () => {
    expect(visitImmunizationsDrafts([{ name: '' }], AT)).toEqual([])
  })

  it('emits an immunization for a named row', () => {
    expect(visitImmunizationsDrafts([{ name: 'flu shot' }], AT)).toEqual([
      immunizationDraft('flu shot', AT),
    ])
  })
})

describe('visitAllergiesDrafts', () => {
  it('emits nothing for an untouched row', () => {
    expect(visitAllergiesDrafts([{ substance: '', reaction: '' }], AT)).toEqual([])
  })

  it('emits nothing when only the reaction is filled without a substance', () => {
    expect(visitAllergiesDrafts([{ substance: '', reaction: 'hives' }], AT)).toEqual([])
  })

  it('emits an allergy_intolerance for a substance, folding an optional reaction', () => {
    const drafts = visitAllergiesDrafts([{ substance: 'peanuts', reaction: 'hives' }], AT)
    expect(drafts).toEqual([allergyDraft('peanuts', 'hives', AT)])
  })

  it('combines multiple rows sharing effective_at and drops blank ones', () => {
    const drafts = visitAllergiesDrafts(
      [
        { substance: 'peanuts', reaction: 'hives' },
        { substance: '', reaction: '' },
        { substance: 'penicillin', reaction: '' },
      ],
      AT,
    )
    expect(drafts).toHaveLength(2)
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
  })
})

describe('glucose codes', () => {
  // The display is signed, so it has to be the name LOINC gives the code.
  const LOINC_NAMES = JSON.parse(
    new TextDecoder().decode(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../public/dict/loinc.json'))),
  ) as Record<string, string>
  const glucose = VITALS.find((v) => v.key === 'glucose')!
  const [mmol, mgdl] = glucose.units.map((u) => u.unit)

  it('picks the code from the unit', () => {
    expect(mmol.code).toBe('mmol/L')
    expect(mgdl.code).toBe('mg/dL')
    expect(vitalCode(glucose, mmol).code).toBe('15074-8')
    expect(vitalCode(glucose, mgdl)).toMatchObject({
      code: '2339-0',
      display: 'Glucose [Mass/volume] in Blood',
    })
  })

  it('leaves a vital whose units share one code alone', () => {
    const weight = VITALS.find((v) => v.key === 'weight')!
    for (const u of weight.units) expect(vitalCode(weight, u.unit)).toEqual(weight.loinc)
  })

  it('follows the same rule in a visit', () => {
    const row = { vital: glucose, systolic: '', diastolic: '', single: '105', unit: mgdl, context: null }
    expect(visitVitalsDrafts([row], AT)![0].code!.code).toBe('2339-0')
    expect(visitVitalsDrafts([{ ...row, single: '5.8', unit: mmol }], AT)![0].code!.code).toBe('15074-8')
    expect(visitVitalsDrafts([{ ...row, context: 'fasting' }], AT)![0].code!.code).toBe('41604-0')
  })

  it.each([
    ['mmol/L', null, '15074-8'],
    ['mmol/L', 'fasting', '14770-2'],
    ['mmol/L', 'after-meal', '14760-3'],
    ['mg/dL', null, '2339-0'],
    ['mg/dL', 'fasting', '41604-0'],
    ['mg/dL', 'after-meal', '6689-4'],
  ] as const)('%s, %s: picks %s, and reads the context back from it', (unit, context, code) => {
    const picked = vitalCode(glucose, unit === 'mmol/L' ? mmol : mgdl, context)
    expect(picked.code).toBe(code)
    expect(vitalContext(picked)).toBe(context)
    expect(LOINC_NAMES[code]).toBe(picked.display)
  })

  it('reads no context from another system or another vital', () => {
    expect(vitalContext({ system: 'http://snomed.info/sct', code: '41604-0' })).toBeNull()
    expect(vitalContext(null)).toBeNull()
    const weight = VITALS.find((v) => v.key === 'weight')!
    expect(vitalCode(weight, weight.units[0].unit, 'fasting')).toEqual(weight.loinc)
  })

  it('keeps the context of a favorite it recodes', () => {
    const fasting = toTemplate(vitalDraft(vitalCode(glucose, mgdl, 'fasting'), '98', mgdl, AT))
    expect(recodeVitalTemplate(fasting)).toEqual(fasting)
  })

  it('recodes an old mg/dL favorite, and only that', () => {
    const old = toTemplate(vitalDraft(glucose.loinc, '105', mgdl, AT))
    expect(recodeVitalTemplate(old)).toEqual({ ...old, code: vitalCode(glucose, mgdl) })
    expect(old.code!.code).toBe('15074-8')
    const untouched = [vitalDraft(glucose.loinc, '5.8', mmol, AT), ...bpDrafts('118', '76', AT)].map(toTemplate)
    expect(untouched.map(recodeVitalTemplate)).toEqual(untouched)
  })
})

describe('visitVitalsDrafts', () => {
  const bp = VITALS.find((v) => v.key === 'bp')!
  const hr = VITALS.find((v) => v.key === 'hr')!
  const weight = VITALS.find((v) => v.key === 'weight')!

  function blankRow(vital = bp): VisitVitalRow {
    return { vital, systolic: '', diastolic: '', single: '', unit: vital.units[0].unit, context: null }
  }

  it('emits nothing for an untouched row', () => {
    expect(visitVitalsDrafts([blankRow()], AT)).toEqual([])
  })

  it('emits a BP pair for a filled bp row', () => {
    const row: VisitVitalRow = { ...blankRow(), systolic: '118', diastolic: '76' }
    const drafts = visitVitalsDrafts([row], AT)
    expect(drafts).toEqual(bpDrafts('118', '76', AT))
  })

  it('emits one coded observation for a filled non-bp row', () => {
    const row: VisitVitalRow = { ...blankRow(weight), single: '82.5' }
    const drafts = visitVitalsDrafts([row], AT)
    expect(drafts).toEqual([vitalDraft(weight.loinc, '82.5', weight.units[0].unit, AT)])
  })

  // A malformed row must block the whole visit save rather than silently
  // dropping the bad reading — never a partial write.
  it('returns null for a half-filled bp row', () => {
    const row: VisitVitalRow = { ...blankRow(), systolic: '118' }
    expect(visitVitalsDrafts([row], AT)).toBeNull()
  })

  it('returns null when a non-bp value does not parse as a number', () => {
    const row: VisitVitalRow = { ...blankRow(hr), single: 'fast' }
    expect(visitVitalsDrafts([row], AT)).toBeNull()
  })

  it('combines multiple rows sharing effective_at and drops untouched rows', () => {
    const rows: VisitVitalRow[] = [
      { ...blankRow(), systolic: '118', diastolic: '76' },
      blankRow(hr),
      { ...blankRow(weight), single: '150', unit: weight.units[1].unit },
    ]
    const drafts = visitVitalsDrafts(rows, AT)
    expect(drafts).toHaveLength(3)
    expect(drafts!.every((d) => d.effective_at === AT)).toBe(true)
  })
})

describe('visitMedsDrafts', () => {
  it('emits nothing for an untouched row', () => {
    expect(visitMedsDrafts([{ name: '', dose: '', doseUnit: 'mg' }], AT)).toEqual([])
  })

  it('emits a medication_statement for a named row, folding an optional dose', () => {
    const drafts = visitMedsDrafts([{ name: 'ibuprofen', dose: '400', doseUnit: 'mg' }], AT)
    expect(drafts).toEqual([medDraft('ibuprofen', AT, '400', 'mg')])
  })

  // Same "malformed blocks the whole save" rule as visitVitalsDrafts.
  it('returns null when a named row has an unparseable dose', () => {
    expect(visitMedsDrafts([{ name: 'ibuprofen', dose: 'lots', doseUnit: 'mg' }], AT)).toBeNull()
  })

  it('combines multiple rows sharing effective_at', () => {
    const drafts = visitMedsDrafts(
      [
        { name: 'ibuprofen', dose: '400', doseUnit: 'mg' },
        { name: 'metformin', dose: '', doseUnit: 'mg' },
      ],
      AT,
    )
    expect(drafts).toHaveLength(2)
    expect(drafts!.every((d) => d.effective_at === AT)).toBe(true)
  })
})

describe('moodDraft', () => {
  it('emits a decimal-string mood quantity and no note observation when note is blank', () => {
    const drafts = moodDraft(4, '', AT)
    expect(drafts).toHaveLength(1)
    expect(drafts[0].code).toEqual(MOOD)
    expect(drafts[0].value).toEqual({ quantity: { value: '4', unit: null } })
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
  })

  it('adds a mood-note observation sharing effective_at when a note is given', () => {
    const drafts = moodDraft(4, '  calm morning  ', AT)
    expect(drafts).toHaveLength(2)
    expect(drafts[1].code).toEqual(MOOD_NOTE)
    expect(drafts[1].value).toEqual({ text: 'calm morning' })
    expect(drafts[1].effective_at).toBe(AT)
  })
})

describe('gratitudeDrafts', () => {
  it('emits one observation per trimmed nonempty item, sharing effective_at', () => {
    const drafts = gratitudeDrafts([' slow morning ', '', '  ', 'call with mom'], AT)
    expect(drafts).toHaveLength(2)
    expect(drafts.every((d) => d.code && d.code.system === GRATITUDE.system && d.code.code === GRATITUDE.code)).toBe(
      true,
    )
    expect(drafts.map((d) => d.value)).toEqual([{ text: 'slow morning' }, { text: 'call with mom' }])
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
  })

  it('returns no drafts when every item is empty', () => {
    expect(gratitudeDrafts(['', '   '], AT)).toEqual([])
  })
})

describe('cycleStartDraft', () => {
  it('emits a value-less marker observation when flow and clots are both omitted', () => {
    const drafts = cycleStartDraft(null, false, AT)
    expect(drafts).toHaveLength(1)
    expect(drafts[0].kind).toBe('observation')
    expect(drafts[0].code).toEqual(CYCLE_START)
    expect(drafts[0].value).toBeNull()
    expect(drafts[0].effective_at).toBe(AT)
  })

  it('adds a flow sibling as an ordinal decimal-string quantity, sharing effective_at', () => {
    const drafts = cycleStartDraft(3, false, AT)
    expect(drafts).toHaveLength(2)
    expect(drafts[1].code).toEqual(CYCLE_FLOW)
    expect(drafts[1].value).toEqual({ quantity: { value: '3', unit: null } })
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
  })

  it('adds a clots sibling (also value-less) only when clots is true', () => {
    const drafts = cycleStartDraft(2, true, AT)
    expect(drafts).toHaveLength(3)
    expect(drafts[2].code).toEqual(CYCLE_CLOTS)
    expect(drafts[2].value).toBeNull()
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
  })
})

describe('cycleFlowDraft', () => {
  it('emits just the flow observation when clots is false', () => {
    const drafts = cycleFlowDraft(1, false, AT)
    expect(drafts).toHaveLength(1)
    expect(drafts[0].code).toEqual(CYCLE_FLOW)
    expect(drafts[0].value).toEqual({ quantity: { value: '1', unit: null } })
  })

  it('adds the clots sibling sharing effective_at when clots is true', () => {
    const drafts = cycleFlowDraft(4, true, AT)
    expect(drafts).toHaveLength(2)
    expect(drafts[0].value).toEqual({ quantity: { value: '4', unit: null } })
    expect(drafts[1].code).toEqual(CYCLE_CLOTS)
    expect(drafts[1].value).toBeNull()
    expect(drafts.every((d) => d.effective_at === AT)).toBe(true)
  })
})

describe('cycleEndDraft', () => {
  it('is a single value-less marker observation', () => {
    const draft = cycleEndDraft(AT)
    expect(draft.kind).toBe('observation')
    expect(draft.code).toEqual(CYCLE_END)
    expect(draft.value).toBeNull()
    expect(draft.effective_at).toBe(AT)
  })
})

describe('templates', () => {
  it('round-trips drafts through templates with a new timestamp', () => {
    const templates = bpDrafts('118', '76', AT).map(toTemplate)
    expect(templates.every((t) => !('effective_at' in t))).toBe(true)

    const later = '2026-07-05T09:00:00-05:00'
    const drafts = fromTemplates(templates, later)
    expect(drafts).toEqual(bpDrafts('118', '76', later))
  })
})

describe('workDrafts', () => {
  const at = '2019-01-01T00:00:00+00:00'

  it('writes one occupation event plus one hazard event per exposure, all sharing effective_at', () => {
    const drafts = workDrafts('  welder ', ['asbestos', 'noise'], at)!
    expect(drafts.map((d) => [d.code?.code, d.value])).toEqual([
      ['11341-5', { text: 'welder' }],
      ['87729-0', { text: 'asbestos' }],
      ['87729-0', { text: 'noise' }],
    ])
    expect(new Set(drafts.map((d) => d.effective_at))).toEqual(new Set([at]))
    expect(drafts.every((d) => d.kind === 'observation')).toBe(true)
  })

  it('needs a job title, and drops blank and case-duplicate exposures', () => {
    expect(workDrafts('   ', ['noise'], at)).toBeNull()
    const drafts = workDrafts('welder', ['Noise', ' noise ', '', 'dust'], at)!
    expect(drafts.slice(1).map((d) => d.value)).toEqual([{ text: 'Noise' }, { text: 'dust' }])
  })
})

describe('freeJobStart', () => {
  const fmt = (d: Date) => d.toISOString()
  const base = new Date('2019-01-01T00:00:00Z')

  it('returns the base when free and steps a minute past each taken instant', () => {
    expect(freeJobStart(base, new Set(), fmt)).toBe('2019-01-01T00:00:00.000Z')
    const taken = new Set(['2019-01-01T00:00:00.000Z', '2019-01-01T00:01:00.000Z'])
    expect(freeJobStart(base, taken, fmt)).toBe('2019-01-01T00:02:00.000Z')
  })
})
