// The fixed question set for search by meaning: one invented record and the
// entries each question should find. Written before the ranker was tuned. Do not
// edit a question to make a number better; add new ones instead.
import type { EventKind, EventValue } from '../../drafts'
import type { StoredEvent } from '../../events'

const LOINC = 'http://loinc.org'
const SNOMED = 'http://snomed.info/sct'
const RXNORM = 'http://www.nlm.nih.gov/research/umls/rxnorm'

type Row = [id: string, kind: EventKind, date: string, system: string | null, name: string, value?: string, unit?: string]

const ROWS: Row[] = [
  // Symptoms, named the way the log's picker names them.
  ['tingling', 'observation', '2026-12-24', SNOMED, 'Tingling in feet', '5'],
  ['fatigue', 'observation', '2026-12-20', SNOMED, 'Fatigue', '3'],
  ['headache', 'observation', '2026-12-12', SNOMED, 'Headache', '7'],
  ['nausea', 'observation', '2026-11-02', SNOMED, 'Nausea', '4'],
  ['dyspnea', 'observation', '2026-10-18', SNOMED, 'Dyspnea', '4'],
  ['insomnia', 'observation', '2026-10-11', SNOMED, 'Insomnia', '6'],
  ['dizziness', 'observation', '2026-09-30', SNOMED, 'Dizziness', '5'],
  ['constipation', 'observation', '2026-08-15', SNOMED, 'Constipation', '3'],
  ['palpitations', 'observation', '2026-07-09', SNOMED, 'Palpitations', '4'],
  // Measures and results.
  ['a1c', 'observation', '2026-07-21', LOINC, 'Hemoglobin A1c', '5.6', '%'],
  ['ldl', 'observation', '2026-07-21', LOINC, 'LDL cholesterol', '131', 'mg/dL'],
  ['vitd', 'observation', '2026-07-21', LOINC, 'Vitamin D, 25-hydroxy', '31', 'ng/mL'],
  ['creatinine', 'observation', '2026-07-21', LOINC, 'Creatinine', '0.9', 'mg/dL'],
  ['alt', 'observation', '2026-07-21', LOINC, 'Alanine aminotransferase (ALT)', '28', 'U/L'],
  ['tsh', 'observation', '2026-07-21', LOINC, 'Thyrotropin (TSH)', '2.1', 'mIU/L'],
  ['ferritin', 'observation', '2026-07-21', LOINC, 'Ferritin', '18', 'ng/mL'],
  ['systolic', 'observation', '2026-12-28', LOINC, 'Systolic blood pressure', '126', 'mm[Hg]'],
  ['diastolic', 'observation', '2026-12-28', LOINC, 'Diastolic blood pressure', '82', 'mm[Hg]'],
  ['pulse', 'observation', '2026-12-28', LOINC, 'Heart rate', '68', '/min'],
  ['weight', 'observation', '2026-12-01', LOINC, 'Body weight', '71.4', 'kg'],
  ['temperature', 'observation', '2026-01-14', LOINC, 'Body temperature', '38.4', 'Cel'],
  ['spo2', 'observation', '2026-01-14', LOINC, 'Oxygen saturation', '97', '%'],
  // Medications.
  ['lisinopril', 'medication_statement', '2024-03-02', RXNORM, 'Lisinopril 10 MG Oral Tablet'],
  ['metformin', 'medication_statement', '2025-02-11', RXNORM, 'Metformin 500 MG Oral Tablet'],
  ['atorvastatin', 'medication_statement', '2025-08-01', RXNORM, 'Atorvastatin 20 MG Oral Tablet'],
  ['albuterol', 'medication_statement', '2023-05-19', RXNORM, 'Albuterol inhaler'],
  ['ibuprofen', 'medication_dose', '2026-12-12', RXNORM, 'Ibuprofen 200 MG', '2', '{tbl}'],
  ['loratadine', 'medication_dose', '2026-05-03', RXNORM, 'Loratadine 10 MG', '1', '{tbl}'],
  // Conditions, allergies, vaccines, procedures.
  ['hypertension', 'condition', '2024-03-02', SNOMED, 'Hypertension'],
  ['diabetes', 'condition', '2025-02-11', SNOMED, 'Prediabetes'],
  ['asthma', 'condition', '2009-06-01', SNOMED, 'Asthma'],
  ['eczema', 'condition', '2016-04-20', SNOMED, 'Atopic dermatitis'],
  ['peanut', 'allergy_intolerance', '2012-01-01', SNOMED, 'Peanut'],
  ['penicillin', 'allergy_intolerance', '2001-01-01', RXNORM, 'Penicillin'],
  ['flu', 'immunization', '2026-10-05', 'http://hl7.org/fhir/sid/cvx', 'Influenza, seasonal, injectable'],
  ['tdap', 'immunization', '2021-06-14', 'http://hl7.org/fhir/sid/cvx', 'Tdap'],
  ['appendectomy', 'procedure', '2008-09-17', SNOMED, 'Appendectomy'],
  ['colonoscopy', 'procedure', '2022-11-08', SNOMED, 'Colonoscopy'],
  // Free text: notes, food, a visit.
  ['note-walk', 'document', '2026-12-29', null, 'Felt steadier after the walk. Ask about the morning headaches.'],
  ['note-knee', 'document', '2026-09-14', null, 'Knee swollen again after the stairs. Iced it for twenty minutes and kept the leg up.'],
  ['note-stress', 'document', '2026-11-19', null, 'Rough week at work, heart racing before the presentation and could not settle at night.'],
  ['note-rash', 'document', '2026-04-22', null, 'Itchy red patches inside both elbows after switching laundry soap.'],
  [
    'note-visit', 'document', '2026-07-22', null,
    'Visit with Dr. Rivera. Blood pressure fine today. We talked through the lab results and agreed there is no need to change any tablets for now. ' +
      'The referral to the eye clinic was sent and they should call within two weeks to arrange a retina check. ' +
      'She asked me to keep a log of meals for a month and to cut down on salt. ' +
      'If the pins and needles come back I should book a nerve conduction test rather than wait for the next annual visit. ' +
      'Next appointment in six months, bring the home readings and the list of supplements.',
  ],
  ['food-oats', 'nutrition_intake', '2026-12-29', null, 'oatmeal'],
  ['food-coffee', 'nutrition_intake', '2026-12-29', null, 'coffee'],
  ['food-curry', 'nutrition_intake', '2026-12-27', null, 'chickpea curry with rice'],
  ['food-salmon', 'nutrition_intake', '2026-12-26', null, 'grilled salmon and broccoli'],
]

function value([, , , system, name, v, unit]: Row): EventValue | null {
  if (!system) return { text: name }
  if (!v) return null
  return { quantity: { value: v, unit: unit ? { system: 'http://unitsofmeasure.org', code: unit } : null } }
}

/** A stable 64-hex id per row, so ties order the same way every run. */
const idOf = (index: number) => (index + 1).toString(16).padStart(64, '0')

export const RECORD: StoredEvent[] = ROWS.map((row, i) => {
  const [, kind, date, system, name] = row
  return {
    event: {
      id: idOf(i),
      kind,
      code: system ? { system, code: `x-${row[0]}`, display: name } : null,
      effective_at: `${date}T09:00:00Z`,
      value: value(row),
      provenance: { source: 'self', source_doc: null },
    },
    author: '',
    signature: '',
  }
})

const KEY_BY_ID = new Map(ROWS.map((row, i) => [idOf(i), row[0]]))
export const keyOf = (eventId: string) => KEY_BY_ID.get(eventId) ?? eventId

/** A question and every entry that answers it. An empty list means the record
 * has nothing to say, and nothing should come back. */
export const QUESTIONS: { q: string; want: string[] }[] = [
  // The words differ from what was logged.
  { q: 'numbness', want: ['tingling', 'note-visit'] },
  { q: 'pins and needles in my toes', want: ['tingling', 'note-visit'] },
  { q: 'feeling tired all the time', want: ['fatigue'] },
  { q: 'trouble sleeping', want: ['insomnia', 'note-stress'] },
  { q: 'short of breath', want: ['dyspnea'] },
  { q: 'upset stomach', want: ['nausea'] },
  { q: 'light-headed', want: ['dizziness'] },
  { q: 'migraine', want: ['headache', 'note-walk'] },
  { q: 'racing heartbeat', want: ['palpitations', 'note-stress'] },
  { q: 'high blood pressure', want: ['hypertension', 'systolic', 'diastolic'] },
  { q: 'blood sugar', want: ['a1c', 'diabetes', 'metformin'] },
  { q: 'kidney function', want: ['creatinine'] },
  { q: 'liver test', want: ['alt'] },
  { q: 'thyroid', want: ['tsh'] },
  { q: 'iron levels', want: ['ferritin'] },
  { q: 'itchy skin', want: ['note-rash', 'eczema'] },
  { q: 'fever', want: ['temperature'] },
  { q: 'painkiller', want: ['ibuprofen'] },
  { q: 'joint pain', want: ['note-knee'] },
  { q: 'flu shot', want: ['flu'] },
  { q: 'what operations have I had', want: ['appendectomy', 'colonoscopy'] },
  { q: 'eye exam', want: ['note-visit'] },
  { q: 'anxiety', want: ['note-stress'] },
  { q: 'did I eat fish', want: ['food-salmon'] },
  // The words match, and keyword search already does well.
  { q: 'metformin', want: ['metformin'] },
  { q: 'am I taking lisinopril', want: ['lisinopril'] },
  { q: 'peanut allergy', want: ['peanut'] },
  { q: 'blood pressure', want: ['systolic', 'diastolic', 'note-visit', 'hypertension'] },
  { q: 'vitamin d', want: ['vitd'] },
  { q: 'cholesterol', want: ['ldl', 'atorvastatin'] },
  { q: 'headache', want: ['headache', 'note-walk'] },
  { q: 'what did Dr. Rivera say about salt', want: ['note-visit'] },
  // Nothing in the record answers these.
  { q: 'broken arm', want: [] },
  { q: 'pregnancy test', want: [] },
  { q: 'hearing aid', want: [] },
  { q: 'chemotherapy', want: [] },
  { q: 'passport number', want: [] },
]
