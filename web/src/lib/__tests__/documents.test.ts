import { beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteDb } from '../db'
import { allCurationByPrefix, type CurationRecord, type CurationSigner } from '../curation'
import type { StoredEvent } from '../events'
import { paperRecordDrafts } from '../drafts'
import { providerNamesFrom } from '../providers'
import { buildTimeline } from '../timeline'
import { TRANSCRIPT_SOURCE } from '../transcripts'
import {
  captureTime,
  dateRanges,
  filterDocuments,
  typesPresent,
  visitsWith,
  capturedDocuments,
  describeTimeline,
  descriptionMapFrom,
  descriptionText,
  documentTitle,
  normalizeDescription,
  writeDescription,
  type Description,
} from '../documents'

vi.mock('../svastha', () => ({ verify_event: vi.fn(() => true), verify_curation: vi.fn(() => true) }))

beforeEach(() => deleteDb())

const rec = (key: string, value: unknown, updated_at = 1): CurationRecord => ({ key, value, updated_at, author: 'a' })

/** What the capture form logs, with readable ids. */
function capture(name: string, pages: number, at: string, caption = '', mime = 'image/jpeg'): StoredEvent[] {
  const photos = Array.from({ length: pages }, (_, i) => ({ sha256: `${name}-sha-${i}`, mime, size: 1 }))
  return paperRecordDrafts(photos, caption, at).map((d, i) => ({
    event: {
      id: `${name}-${i}`,
      kind: d.kind,
      code: null,
      effective_at: d.effective_at,
      value: d.value,
      provenance: { source: 'self', source_doc: null },
    },
    author: '',
    signature: '',
  }))
}

const RX: Description = { type: 'prescription', provider: 'Dr Rao', date: '2026-03-14' }
const names = providerNamesFrom([rec('provider:a', { name: 'Dr Rao', display: 'Dr. Rao' })])
const MARCH = '2026-03-20T09:00:00+05:30'
const MAY = '2026-05-02T09:00:00+05:30'

describe('normalizeDescription', () => {
  it('keeps each field on its own', () => {
    expect(normalizeDescription(RX)).toEqual(RX)
    expect(normalizeDescription({ type: 'PRESCRIPTION', provider: ' Dr Rao ', date: '2026-02-31' })).toEqual({
      provider: 'Dr Rao',
    })
    expect(normalizeDescription({ type: 'bill', date: '2026-03-14T10:00:00Z' })).toEqual({ type: 'bill' })
  })

  it.each([null, undefined, 'bill', [], {}, { type: '', provider: '  ', date: '' }, { provider: 7 }])(
    'reads %j as no description',
    (value) => expect(normalizeDescription(value)).toBeUndefined(),
  )
})

describe('writeDescription', () => {
  const sign: CurationSigner = (key, value, updated_at) => ({ key, value, updated_at, author: 'a', signature: 's' })

  it('writes one record a page, all the same write, and an empty one clears it', async () => {
    await writeDescription(['p1', 'p2'], RX, sign)
    const records = await allCurationByPrefix('doc:')
    expect(records.map((r) => [r.key, r.value])).toEqual([['doc:p1', RX], ['doc:p2', RX]])
    // One clock for all of them: two devices describing a document at once must
    // not leave it with pages from each.
    expect(new Set(records.map((r) => r.updated_at)).size).toBe(1)

    await writeDescription(['p1', 'p2'], {}, sign)
    expect(descriptionMapFrom(await allCurationByPrefix('doc:')).size).toBe(0)
  })
})

describe('capturedDocuments', () => {
  const events = [
    ...capture('rx', 2, MARCH, 'From the clinic'),
    ...capture('lab', 1, MAY, '', 'application/pdf'),
  ]

  it('makes one document of a capture, newest first, with its caption apart from its pages', () => {
    const docs = capturedDocuments(events, new Map(), new Set())
    expect(docs.map((d) => [d.id, d.pages.length, d.caption, d.description])).toEqual([
      ['lab-0', 1, '', undefined],
      ['rx-0', 2, 'From the clinic', undefined],
    ])
    expect(docs[1].pageIds).toEqual(['rx-0', 'rx-1'])
  })

  it('reads the description off whichever page has one', () => {
    const described = descriptionMapFrom([rec('doc:rx-1', RX), rec('doc:lab-0', {})])
    const [lab, rx] = capturedDocuments(events, described, new Set())
    expect(rx.description).toEqual(RX)
    expect(lab.description).toBeUndefined()
  })

  it('leaves out a document the owner hid, and anything with no page', () => {
    const note = capture('note', 0, MAY, 'Just a note')
    expect(capturedDocuments([...events, ...note], new Map(), new Set(['rx-1'])).map((d) => d.id)).toEqual(['lab-0'])
  })

  it('keeps a document whose transcript was corrected, and does not take the text for a caption', () => {
    const transcript = (id: string): StoredEvent => ({
      event: {
        id,
        kind: 'document',
        code: null,
        effective_at: MAY,
        value: { text: 'Hb 13.2' },
        provenance: { source: TRANSCRIPT_SOURCE, source_doc: 'lab-sha-0' },
      },
      author: '',
      signature: '',
    })
    const all = [transcript('old'), ...capture('lab', 1, MAY), transcript('new')]
    const docs = capturedDocuments(all, new Map(), new Set(['old']))
    expect(docs.map((d) => [d.id, d.pageIds, d.caption])).toEqual([['lab-0', ['lab-0'], '']])
  })
})

describe('captureTime', () => {
  it('keeps two documents captured in one minute apart', () => {
    const first = capture('a', 2, captureTime(MAY, []))
    const second = capture('b', 1, captureTime(MAY, first))
    const third = capture('c', 1, captureTime(MAY, [...first, ...second]))
    const all = [...first, ...second, ...third]
    expect(capturedDocuments(all, new Map(), new Set())).toHaveLength(3)
    expect(all.every(({ event }) => event.effective_at!.slice(0, 16) === MAY.slice(0, 16))).toBe(true)
  })

  it('leaves the time alone when only something else was logged then', () => {
    expect(captureTime(MAY, capture('note', 0, MAY, 'Just a note'))).toBe(MAY)
  })
})

describe('what a description says', () => {
  it('titles a document by its type, or by what it is when the type says nothing', () => {
    expect(documentTitle(RX)).toBe('Prescription')
    expect(documentTitle({ type: 'other' })).toBe('Paper record')
    expect(documentTitle(undefined)).toBe('Paper record')
  })

  it('names the provider as renamed, and gives the year of its date', () => {
    expect(descriptionText(RX, names)).toMatch(/^Dr\. Rao · Dated .*2026/)
    expect(descriptionText({ type: 'bill' }, names)).toBe('')
  })
})

describe('describeTimeline', () => {
  const entries = (events: StoredEvent[], described: Map<string, Description>) =>
    describeTimeline(buildTimeline(events, 'all'), described, names).flatMap((d) => d.entries)

  it('says what the document is, and leaves it on the day it was captured', () => {
    const events = capture('rx', 1, MAY)
    const days = describeTimeline(buildTimeline(events, 'all'), new Map([['rx-0', RX]]), names)
    expect(days.map((d) => d.day)).toEqual(['2026-05-02'])
    expect(days[0].entries[0].label).toBe('Prescription')
    expect(days[0].entries[0].value).toBe(descriptionText(RX, names))
  })

  it('keeps a caption as the title and puts the type after it', () => {
    const [entry] = entries(capture('rx', 1, MAY, 'GI consult'), new Map([['rx-0', RX]]))
    expect(entry.label).toBe('GI consult')
    expect(entry.value).toMatch(/^Prescription · Dr\. Rao · Dated/)
  })

  it('changes nothing it was not given a description for', () => {
    const [entry] = entries(capture('rx', 1, MAY), new Map())
    expect([entry.label, entry.value]).toEqual(['Paper record', ''])
  })
})

describe('filtering one provider\'s documents', () => {
  const TODAY = '2026-05-31'
  const doc = (id: string, capturedAt: string, description?: Description) => ({
    id, pageIds: [id], eventIds: [id], pages: [], caption: '', capturedAt, description,
  })
  const docs = [
    // Captured together, dated years apart.
    doc('old', MAY, { type: 'prescription', provider: 'Dr Rao', date: '2024-02-10' }),
    doc('recent', MAY, { type: 'lab_report', provider: 'Dr. Rao', date: '2026-02-28' }),
    doc('undated', MARCH, { type: 'prescription', provider: 'Dr. Rao' }),
    doc('other', MAY, { type: 'bill', provider: 'Clearline' }),
    doc('untyped', MAY),
  ]
  const ids = (filter: Parameters<typeof filterDocuments>[1]) =>
    filterDocuments(docs, filter, names, TODAY).map((d) => d.id)

  it('takes every name that shows as the provider, newest document date first', () => {
    // An undated one goes by the day it was captured.
    expect(ids({ provider: 'Dr. Rao' })).toEqual(['undated', 'recent', 'old'])
    expect(ids({ provider: 'Dr Rao' })).toEqual([])
    expect(ids({})).toHaveLength(5)
  })

  it('narrows by type and by date together', () => {
    expect(ids({ provider: 'Dr. Rao', type: 'prescription' })).toEqual(['undated', 'old'])
    expect(ids({ provider: 'Dr. Rao', type: 'prescription', range: '2024' })).toEqual(['old'])
    expect(ids({ provider: 'Dr. Rao', range: '3m' })).toEqual(['undated', 'recent'])
    expect(ids({ provider: 'Dr. Rao', range: '12m' })).toEqual(['undated', 'recent'])
  })

  it('counts three months back to the last day of a shorter month', () => {
    const on = (date: string) => doc(date, MAY, { date })
    const range = (date: string) => filterDocuments([on(date)], { range: '3m' }, names, TODAY).length
    expect(range('2026-02-28')).toBe(1)
    expect(range('2026-02-27')).toBe(0)
  })

  it('offers the years there are, newest first, and only the types there are', () => {
    expect(dateRanges(['2024-02-10', '2026-05-02', '2024-11-01']).map((r) => r.key)).toEqual(['all', '3m', '12m', '2026', '2024'])
    expect(typesPresent(docs)).toEqual([
      { type: 'prescription', count: 2 },
      { type: 'lab_report', count: 1 },
      { type: 'bill', count: 1 },
    ])
  })
})

describe('visitsWith', () => {
  const visit = (id: string, text: string, at: string): StoredEvent => ({
    event: { id, kind: 'encounter', code: null, effective_at: at, value: { text }, provenance: { source: 'self', source_doc: null } },
    author: '',
    signature: '',
  })

  it('lists the visits under any of the provider\'s names, with the reason, newest first', () => {
    const events = [
      visit('a', 'Dr Rao — knee', MARCH),
      visit('b', 'Dr. Rao', MAY),
      visit('c', 'Dr. Rao — hidden', MAY),
      visit('d', 'Dr. Sen — saw Dr. Rao', MAY),
    ]
    expect(visitsWith('Dr. Rao', events, new Set(['c']), names)).toEqual([
      { id: 'b', reason: '', at: MAY },
      { id: 'a', reason: 'knee', at: MARCH },
    ])
  })
})
