import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeReminder, reminderMapFrom, statusMapFrom, type CurationRecord, type Reminder } from '../curation'
import { curationForBundle } from '../doctorShare'
import * as drafts from '../drafts'
import type { Draft } from '../drafts'
import { LOINC, UCUM } from '../codes'
import type { StoredEvent } from '../events'
import { LOG_KINDS } from '../log-kinds'
import { toLocalIso } from '../time'
import {
  addDays,
  answers,
  askedMeasure,
  dueList,
  firstDay,
  lastOccurrence,
  logHref,
  logKindOf,
  nextOccurrence,
  occursOn,
  reminderName,
  scheduleText,
} from '../reminders'

let n = 0
function stored(draft: Draft): StoredEvent {
  return {
    event: { id: `e${n++}`, provenance: { source: 'self', source_doc: null }, ...draft } as StoredEvent['event'],
    author: 'a',
    signature: 's',
  }
}
const bp = (at: string) => drafts.bpDrafts('120', '80', at).map(stored)
const loinc = (code: string, unit: string, at = '2026-07-06T08:00:00+00:00') =>
  stored(drafts.vitalDraft({ system: LOINC, code }, '100', { system: UCUM, code: unit }, at))

const base: Reminder = { log: 'vitals', measure: 'bp', repeat: 'daily', start: '2026-07-01', at: '08:00' }
const days = (r: Reminder, from: string, count: number) =>
  Array.from({ length: count }, (_, i) => addDays(from, i)).filter((d) => occursOn(r, d))

afterEach(() => vi.unstubAllEnvs())

describe('the schedule', () => {
  it('daily: every day from its first', () => {
    expect(days(base, '2026-06-29', 5)).toEqual(['2026-07-01', '2026-07-02', '2026-07-03'])
  })

  it('weekdays: only the days chosen', () => {
    // 2026-07-06 is a Monday.
    const r: Reminder = { ...base, repeat: 'weekdays', days: [1, 3, 7] }
    expect(days(r, '2026-07-06', 8)).toEqual(['2026-07-06', '2026-07-08', '2026-07-12', '2026-07-13'])
  })

  it('every N days: counted from the first, across a month and a leap day', () => {
    const r: Reminder = { ...base, repeat: 'interval', every: 3, start: '2028-02-26' }
    expect(days(r, '2028-02-26', 9)).toEqual(['2028-02-26', '2028-02-29', '2028-03-03'])
  })

  it('weekly: on the weekday of its first day', () => {
    const r: Reminder = { ...base, repeat: 'weekly', start: '2026-07-05' }
    expect(days(r, '2026-07-01', 15)).toEqual(['2026-07-05', '2026-07-12'])
  })

  it('monthly: on its day, or the last one of a shorter month', () => {
    const r: Reminder = { ...base, repeat: 'monthly', start: '2026-12-31' }
    expect(days(r, '2026-12-01', 130)).toEqual(['2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31'])
  })

  it('finds the occurrence before and after a day, and none before the first', () => {
    const r: Reminder = { ...base, repeat: 'weekly', start: '2026-07-05' }
    expect(lastOccurrence(r, '2026-07-04')).toBeNull()
    expect(lastOccurrence(r, '2026-07-05')).toBe('2026-07-05')
    expect(lastOccurrence(r, '2026-07-11')).toBe('2026-07-05')
    expect(nextOccurrence(r, '2026-07-05')).toBe('2026-07-12')
    expect(nextOccurrence({ ...r, start: '2030-01-01' }, '2026-07-05')).toBe('2030-01-01')
    const rare: Reminder = { ...base, repeat: 'interval', every: 365 }
    expect(lastOccurrence(rare, '2027-06-30')).toBe('2026-07-01')
    expect(nextOccurrence(rare, '2026-07-01')).toBe('2027-07-01')
  })

  it.each([
    // The clocks go forward on 8 March and back on 1 November 2026.
    ['America/New_York', '2026-03-06', 5],
    ['America/New_York', '2026-10-30', 5],
    // Midnight itself is skipped on 6 September 2026.
    ['America/Santiago', '2026-09-04', 5],
    // Half an hour, and the other way round.
    ['Australia/Lord_Howe', '2026-10-02', 5],
  ])('in %s, no day is lost or doubled from %s', (zone, from, count) => {
    vi.stubEnv('TZ', zone)
    // The clocks really do change in here, or this proves nothing.
    const offsets = [0, count].map((i) => new Date(`${addDays(from, i)}T12:00:00`).getTimezoneOffset())
    expect(offsets[0]).not.toBe(offsets[1])
    const r: Reminder = { ...base, start: from }
    const [y, m, d] = from.split('-').map(Number)
    for (let i = 0; i < count; i++) {
      // Just after midnight and just before it, by the clock on the wall.
      for (const [h, min] of [[0, 1], [23, 58]]) {
        const now = new Date(y, m - 1, d + i, h, min)
        // Midnight does not exist on a day that starts at 1 AM.
        const today = toLocalIso(now).slice(0, 10)
        expect(today).toBe(addDays(from, i))
        expect(dueList(new Map([['r', r]]), [], new Set(), now)).toMatchObject([{ day: today, state: 'due' }])
      }
    }
  })
})

describe('what answers a reminder', () => {
  const at = '2026-07-06T08:00:00+00:00'
  const made: Record<string, Draft[]> = {
    vitals: drafts.bpDrafts('120', '80', at),
    med: [{ kind: 'medication_dose', effective_at: at, value: { text: 'Vitamin D3' } }],
    food: drafts.foodDrafts(['oatmeal'], at),
    mind: drafts.moodDraft(4, '', at),
    symptom: [drafts.freeTextSymptomDraft('Tingling', at)],
    exercise: drafts.exerciseDrafts('Walk', at, '30'),
    note: [drafts.noteDraft('Slept well', at)],
    paper: drafts.paperRecordDrafts([{ sha256: 'ab', mime: 'image/png' } as never], '', at),
    cycle: drafts.cycleFlowDraft(2, false, at),
    visit: [drafts.encounterDraft('Dr. Example', '', at)],
    result: [drafts.vitalDraft({ system: LOINC, code: '4548-4' }, '6.1', { system: UCUM, code: '%' }, at)],
    work: drafts.workDrafts('Nurse', [], at)!,
  }

  it('has an entry here for every kind the Log sheet offers', () => {
    expect(Object.keys(made).sort()).toEqual(LOG_KINDS.map((k) => k.kind).sort())
  })

  it.each(Object.keys(made))('an entry made with %s answers only that kind', (kind) => {
    for (const d of made[kind]) expect(logKindOf(stored(d).event)).toBe(kind)
  })

  it('writing down a medication is not taking it', () => {
    expect(logKindOf(stored(drafts.standingMedDraft('Lisinopril', at)).event)).toBeNull()
  })

  it('one measure is answered by that measure, in any unit and context', () => {
    const glucose: Reminder = { ...base, measure: 'glucose' }
    const fasting: Reminder = { ...base, measure: 'glucose#fasting' }
    const plain = loinc('2339-0', 'mg/dL').event
    const fastingMmol = loinc('14770-2', 'mmol/L').event
    const afterMeal = loinc('6689-4', 'mg/dL').event
    expect([plain, fastingMmol, afterMeal].map((e) => answers(glucose, e))).toEqual([true, true, true])
    expect([plain, fastingMmol, afterMeal].map((e) => answers(fasting, e))).toEqual([false, true, false])
    expect(answers(fasting, stored(drafts.bpDrafts('1', '1', at)[0]).event)).toBe(false)
    expect(answers({ ...base, measure: undefined }, plain)).toBe(true)
  })

  it('HbA1c is one test, whichever unit the lab printed', () => {
    const r: Reminder = { ...base, log: 'result', measure: `${LOINC}|4548-4` }
    expect(answers(r, loinc('4548-4', '%').event)).toBe(true)
    expect(answers(r, loinc('59261-8', 'mmol/mol').event)).toBe(true)
    expect(answers(r, loinc('62292-8', 'ng/mL').event)).toBe(false)
  })
})

describe('dueList', () => {
  const now = new Date(2026, 6, 8, 12, 0) // a Wednesday
  const local = (day: number, hour: number) => toLocalIso(new Date(2026, 6, day, hour))
  const list = (r: Reminder, events: StoredEvent[] = [], hidden: string[] = []) =>
    dueList(new Map([['r', r]]), events, new Set(hidden), now).map((i) => [i.day, i.state])

  it('is cleared by the thing asked for, and by nothing else', () => {
    expect(list(base)).toEqual([['2026-07-08', 'due']])
    expect(list(base, [loinc('8867-4', '/min', local(8, 9))])).toEqual([['2026-07-08', 'due']])
    expect(list(base, bp(local(8, 7)))).toEqual([['2026-07-08', 'logged']])
  })

  it('is not cleared by yesterday, by an entry dated ahead, without a date, or hidden', () => {
    const today = bp(local(8, 7))
    expect(list(base, bp(local(7, 23)))).toEqual([['2026-07-08', 'due']])
    expect(list(base, bp(local(9, 1)))).toEqual([['2026-07-08', 'due']])
    expect(list(base, bp(null as unknown as string))).toEqual([['2026-07-08', 'due']])
    expect(list(base, today, today.map((e) => e.event.id))).toEqual([['2026-07-08', 'due']])
  })

  it('a missed weekly one waits, until it is logged or the next one comes', () => {
    const r: Reminder = { ...base, repeat: 'weekly', start: '2026-07-06' }
    expect(list(r)).toEqual([['2026-07-06', 'due']])
    expect(list(r, bp(local(8, 9)))).toEqual([['2026-07-06', 'logged']])
    // Logged on a day gone by, so there is nothing to say about it today.
    expect(list(r, bp(local(7, 9)))).toEqual([])
  })

  it('a skip clears its own occurrence and not the next', () => {
    expect(list({ ...base, skipped: '2026-07-08' })).toEqual([['2026-07-08', 'skipped']])
    expect(list({ ...base, skipped: '2026-07-07' })).toEqual([['2026-07-08', 'due']])
  })

  it('a paused one is never there, logged or not', () => {
    expect(list({ ...base, paused: true })).toEqual([])
    expect(list({ ...base, paused: true }, bp(local(8, 7)))).toEqual([])
  })

  it('counts an entry on the day it was made, wherever that was', () => {
    // Logged at 11 PM on the 7th in Auckland, which is 11 AM on the 7th in UTC.
    expect(list(base, bp('2026-07-07T23:00:00+12:00'))).toEqual([['2026-07-08', 'due']])
    expect(list(base, bp('2026-07-08T00:30:00+12:00'))).toEqual([['2026-07-08', 'logged']])
  })

  it('puts what is waiting first, the longest waiting at the top', () => {
    const order = dueList(
      new Map<string, Reminder>([
        ['done', { ...base, at: '06:00' }],
        ['evening', { ...base, measure: 'weight', at: '20:00' }],
        ['morning', { ...base, measure: 'weight', at: '07:00' }],
        ['missed', { ...base, measure: 'weight', repeat: 'weekly', start: '2026-07-06', at: '21:00' }],
      ]),
      bp(local(8, 7)),
      new Set(),
      now,
    )
    expect(order.map((i) => i.id)).toEqual(['missed', 'morning', 'evening', 'done'])
  })

  it('a new reminder whose time has gone by starts tomorrow', () => {
    expect(firstDay('12:01', now)).toBe('2026-07-08')
    expect(firstDay('12:00', now)).toBe('2026-07-09')
  })
})

describe('what is stored', () => {
  const rec = (key: string, value: unknown, updated_at = 1, author = 'a'): CurationRecord => ({ key, value, updated_at, author })

  it.each([
    ['nothing', null],
    ['a deleted one', {}],
    ['a list', [base]],
    ['no kind', { ...base, log: '' }],
    ['a kind that is not text', { ...base, log: 3 }],
    ['a measure that is not text', { ...base, measure: 3 }],
    ['an unknown repeat', { ...base, repeat: 'hourly' }],
    ['a repeat from the prototype', { ...base, repeat: 'toString' }],
    ['weekdays without days', { ...base, repeat: 'weekdays' }],
    ['no day chosen', { ...base, repeat: 'weekdays', days: [] }],
    ['a day 0', { ...base, repeat: 'weekdays', days: [0, 1] }],
    ['a day 8', { ...base, repeat: 'weekdays', days: [8] }],
    ['a day in words', { ...base, repeat: 'weekdays', days: ['1'] }],
    ['an interval of nothing', { ...base, repeat: 'interval' }],
    ['an interval of 0', { ...base, repeat: 'interval', every: 0 }],
    ['half a day', { ...base, repeat: 'interval', every: 1.5 }],
    ['an endless interval', { ...base, repeat: 'interval', every: 1e9 }],
    ['a day that does not exist', { ...base, start: '2026-02-30' }],
    ['a start with a time', { ...base, start: '2026-07-01T00:00:00Z' }],
    ['no start', { ...base, start: undefined }],
    ['24:00', { ...base, at: '24:00' }],
    ['8:00', { ...base, at: '8:00' }],
    ['paused in words', { ...base, paused: 'yes' }],
    ['a skip that is no day', { ...base, skipped: 'today' }],
  ])('%s is no reminder', (_, value) => {
    expect(normalizeReminder(value)).toBeUndefined()
  })

  it('ignores a field it does not know, and fields of another repeat', () => {
    expect(normalizeReminder({ ...base, tone: 'chime', days: 'x', every: -1, paused: false })).toEqual(base)
    expect(normalizeReminder({ ...base, repeat: 'weekdays', days: [5, 1, 5] })?.days).toEqual([1, 5])
  })

  it('the last write wins, and a deletion is a write', () => {
    const records = [rec('reminder:a', {}, 2), rec('reminder:a', base, 1), rec('reminder:b', base, 1), rec('target:bp', base, 9)]
    expect([...reminderMapFrom(records).keys()]).toEqual(['b'])
  })

  it('a reader of another namespace is not disturbed by one', () => {
    expect(statusMapFrom([rec('reminder:a', base)]).size).toBe(0)
  })

  it('never goes into a doctor share, even one holding the measure', () => {
    const records = [{ ...rec('reminder:a', base), signature: 's' }]
    expect(curationForBundle(bp('2026-07-06T08:00:00+00:00'), records)).toEqual([])
  })
})

describe('in words', () => {
  it.each<[Partial<Reminder>, string]>([
    [{}, 'Every day at 8:00 AM'],
    [{ repeat: 'weekdays', days: [1, 2, 3, 4, 5], at: '07:00' }, 'Weekdays at 7:00 AM'],
    [{ repeat: 'weekdays', days: [6, 7] }, 'Weekends at 8:00 AM'],
    [{ repeat: 'weekdays', days: [1, 3, 5], at: '20:00' }, 'Mon, Wed, Fri at 8:00 PM'],
    [{ repeat: 'interval', every: 3 }, 'Every 3 days at 8:00 AM'],
    [{ repeat: 'weekly', start: '2026-07-05' }, 'Every Sunday at 8:00 AM'],
    [{ repeat: 'monthly', start: '2026-07-05' }, 'Day 5 of each month at 8:00 AM'],
    [{ repeat: 'monthly', start: '2026-07-31' }, 'Day 31 of each month, or its last day, at 8:00 AM'],
  ])('%j', (change, words) => expect(scheduleText({ ...base, ...change })).toBe(words))

  it('names what to log', () => {
    const name = (log: string, measure?: string) => reminderName({ log, measure }, new Map())
    expect(name('vitals', 'glucose#fasting')).toBe('Fasting glucose')
    expect(name('result', `${LOINC}|4548-4`)).toBe('HbA1c')
    expect(name('med')).toBe('Meds')
    expect(name('from-a-newer-version')).not.toBe('')
  })

  it('opens the form on a measure whatever is in its key', () => {
    for (const measure of ['glucose#fasting', `${LOINC}|4548-4`, 'urn:x?a=1&b|50%']) {
      expect(askedMeasure(logHref({ log: 'vitals', measure }))).toBe(measure)
    }
    expect(askedMeasure(logHref({ log: 'med' }))).toBeNull()
  })
})
