// Pinned to a zone with a known change, before any import reads a clock (see
// dst.test.ts): America/Chicago springs forward on 8 March 2026.
declare const process: { env: Record<string, string | undefined> }
process.env.TZ = 'America/Chicago'

import { describe, expect, it } from 'vitest'
import { MOOD, SNOMED, CYCLE_FLOW } from '../codes'
import type { StoredEvent } from '../events'
import {
  symptomCounts,
  symptomDays,
  symptomEntries,
  SYMPTOM_WINDOWS,
  withinWindow,
  type SymptomWindow,
} from '../symptoms'
import { windowStart } from '../time'
import { buildTimeline } from '../timeline'

let nextId = 0
function ev(partial: Partial<StoredEvent['event']>): StoredEvent {
  return {
    event: {
      id: `evt-${nextId++}`,
      kind: 'observation',
      code: null,
      effective_at: null,
      value: null,
      provenance: { source: 'self', source_doc: null },
      ...partial,
    },
    author: 'a',
    signature: 's',
  }
}
const HEADACHE = { system: SNOMED, code: '25064002' }
const coded = (at: string | null, severity: string, code = HEADACHE) =>
  ev({ code, effective_at: at, value: { quantity: { value: severity, unit: null } } })
const words = (at: string | null, text: string) => ev({ effective_at: at, value: { text } })
const note = (at: string, text: string) => ev({ kind: 'document', effective_at: at, value: { text } })

const NONE = { events: new Set<string>(), concepts: new Set<string>() }
const NOW = new Date('2026-03-14T12:00:00-05:00')

describe('symptomEntries', () => {
  it('lists coded and free-text symptoms, newest first and undated last', () => {
    const entries = symptomEntries(
      [words(null, 'Hives'), coded('2026-03-01T09:00:00-06:00', '6'), words('2026-03-02T09:00:00-06:00', 'Tingling')],
      NONE,
    )
    expect(entries.map((e) => [e.name, e.severity])).toEqual([
      ['Tingling', null],
      ['Headache', 6],
      ['Hives', null],
    ])
  })

  it('keeps a severity of zero', () => {
    expect(symptomEntries([coded('2026-03-01T09:00:00-06:00', '0')], NONE)[0].severity).toBe(0)
  })

  it('names a symptom the way the timeline does', () => {
    const events = [
      coded('2026-03-01T09:00:00-06:00', '4', { system: SNOMED, code: '999' }),
      // Another event in the record names the code.
      ev({ code: { system: SNOMED, code: '999', display: 'Aura' }, effective_at: '2026-02-01T09:00:00-06:00' }),
      coded('2026-03-02T09:00:00-06:00', '4'),
    ]
    const labels = buildTimeline(events, 'symptom').flatMap((d) => d.entries.map((e) => e.label))
    expect(symptomEntries(events, NONE).map((e) => e.name)).toEqual(labels)
    expect(labels).toEqual(['Headache', 'Aura', 'Aura'])
  })

  it('carries the note written at the same moment, and no other', () => {
    const at = '2026-03-01T09:00:00-06:00'
    const entries = symptomEntries(
      [coded(at, '6'), note(at, 'After a long drive'), note('2026-03-01T09:01:00-06:00', 'Groceries')],
      NONE,
    )
    expect(entries).toHaveLength(1)
    expect(entries[0].note).toBe('After a long drive')
  })

  it('leaves out hidden events, hidden concepts and hidden notes', () => {
    const at = '2026-03-01T09:00:00-06:00'
    const one = coded(at, '6')
    const other = coded('2026-03-02T09:00:00-06:00', '3')
    const rash = words(at, 'Rash')
    const written = note(at, 'private')
    const events = [one, other, rash, written]
    const entries = symptomEntries(events, {
      events: new Set([other.event.id, written.event.id]),
      concepts: new Set(['observation||Rash']),
    })
    expect(entries.map((e) => e.id)).toEqual([one.event.id])
    expect(entries[0].note).toBe('')
    expect(
      symptomEntries(events, { ...NONE, concepts: new Set([`observation|${SNOMED}|25064002`]) }).map((e) => e.name),
    ).toEqual(['Rash'])
  })

  it('never carries a cycle or mood entry, even beside a symptom', () => {
    const at = '2026-03-01T09:00:00-06:00'
    const entries = symptomEntries(
      [coded(at, '6'), ev({ code: MOOD, effective_at: at }), ev({ code: CYCLE_FLOW, effective_at: at })],
      NONE,
    )
    expect(entries.map((e) => e.name)).toEqual(['Headache'])
  })
})

describe('symptomDays', () => {
  it('groups by the local day written on the entry across a clock change', () => {
    const entries = symptomEntries(
      [
        coded('2026-03-07T23:30:00-06:00', '1'),
        coded('2026-03-08T01:30:00-06:00', '2'), // before the change
        coded('2026-03-08T03:30:00-05:00', '3'), // an hour later, after it
        coded('2026-03-08T23:30:00-05:00', '4'), // already the 9th in UTC
      ],
      NONE,
    )
    expect(symptomDays(entries).map((d) => [d.day, d.entries.map((e) => e.severity)])).toEqual([
      ['2026-03-08', [4, 3, 2]],
      ['2026-03-07', [1]],
    ])
  })

  it('puts undated entries under a last group of their own', () => {
    const days = symptomDays(symptomEntries([words(null, 'Hives'), coded('2026-03-07T09:00:00-06:00', '1')], NONE))
    expect(days.map((d) => d.day)).toEqual(['2026-03-07', ''])
  })
})

describe('windows', () => {
  it('count whole local days, today included, across a clock change', () => {
    expect(windowStart(14, NOW)).toBe('2026-03-01')
    // Just after midnight, where subtracting 13 x 24 hours lands a day early.
    expect(windowStart(14, new Date('2026-03-14T00:30:00-05:00'))).toBe('2026-03-01')
  })

  it('include the first day and leave out the one before', () => {
    const entries = symptomEntries(
      [coded('2026-03-01T00:00:00-06:00', '1'), coded('2026-02-28T23:59:00-06:00', '2'), words(null, 'Hives')],
      NONE,
    )
    expect(withinWindow(entries, '14d', NOW).map((e) => e.severity)).toEqual([1])
    expect(withinWindow(entries, '3m', NOW).map((e) => e.severity)).toEqual([1, 2])
    expect(withinWindow(entries, 'all', NOW)).toHaveLength(3)
  })
})

describe('symptomCounts', () => {
  const entries = symptomEntries(
    [
      ...['2026-03-13', '2026-03-10', '2026-02-10', '2025-06-01'].map((d) => coded(`${d}T09:00:00-06:00`, '5')),
      words('2026-03-12T09:00:00-05:00', 'Tingling in feet'),
      words('2026-03-11T09:00:00-05:00', 'tingling in feet '),
      words(null, 'Hives'),
    ],
    NONE,
  )

  it.each(SYMPTOM_WINDOWS.map((w) => w.key))('match the entries shown for each filter (%s)', (window: SymptomWindow) => {
    const inWindow = withinWindow(entries, window, NOW)
    const counts = symptomCounts(inWindow)
    for (const c of counts) expect(inWindow.filter((e) => e.key === c.key)).toHaveLength(c.count)
    expect(counts.reduce((n, c) => n + c.count, 0)).toBe(inWindow.length)
  })

  it('fold one symptom typed two ways, most often first', () => {
    expect(symptomCounts(entries).map((c) => [c.name, c.count])).toEqual([
      ['Headache', 4],
      ['Tingling in feet', 2],
      ['Hives', 1],
    ])
  })
})
