import { beforeEach, describe, expect, it } from 'vitest'
import { deleteDb, put } from '../db'
import {
  mimeForDocName,
  prettyTextForDoc,
  getProvenance,
  provenanceBytes,
  friendlyDocName,
  friendlySource,
  MAX_RENDERED_TEXT_BYTES,
} from '../provenance'
import type { ProvenanceRecord } from '../provenance'

// deleteDb() between tests so the module's memoized connection is closed and
// cleared — same pattern as db.test.ts / attachments.test.ts.
beforeEach(deleteDb)

describe('mimeForDocName', () => {
  it('maps .xml to application/xml', () => {
    expect(mimeForDocName('CCD.xml')).toBe('application/xml')
  })

  it('maps .json to application/json', () => {
    expect(mimeForDocName('bundle-minimal.json')).toBe('application/json')
  })

  it('falls back to text/plain for anything else', () => {
    expect(mimeForDocName('notes.txt')).toBe('text/plain')
    expect(mimeForDocName('no-extension')).toBe('text/plain')
  })

  it('matches extensions case-insensitively', () => {
    expect(mimeForDocName('CCD.XML')).toBe('application/xml')
    expect(mimeForDocName('Bundle.JSON')).toBe('application/json')
  })
})

describe('prettyTextForDoc', () => {
  it('pretty-prints valid JSON', () => {
    const bytes = new TextEncoder().encode('{"a":1,"b":[2,3]}')
    const { text, truncated } = prettyTextForDoc(bytes, 'application/json')
    expect(text).toBe(JSON.stringify({ a: 1, b: [2, 3] }, null, 2))
    expect(truncated).toBe(false)
  })

  it('falls back to the raw decoded text when JSON parsing fails', () => {
    const raw = '{not valid json'
    const bytes = new TextEncoder().encode(raw)
    const { text, truncated } = prettyTextForDoc(bytes, 'application/json')
    expect(text).toBe(raw)
    expect(truncated).toBe(false)
  })

  it('renders XML as-is, without attempting to reformat it', () => {
    const raw = '<ClinicalDocument><title>CCD</title></ClinicalDocument>'
    const bytes = new TextEncoder().encode(raw)
    const { text, truncated } = prettyTextForDoc(bytes, 'application/xml')
    expect(text).toBe(raw)
    expect(truncated).toBe(false)
  })

  it('flags truncation and caps rendered text around the size threshold when the document is large', () => {
    const line = 'x'.repeat(80) + '\n'
    const raw = line.repeat(Math.ceil((MAX_RENDERED_TEXT_BYTES + 10_000) / line.length))
    const bytes = new TextEncoder().encode(raw)
    const { text, truncated } = prettyTextForDoc(bytes, 'text/plain')
    expect(truncated).toBe(true)
    expect(text.length).toBeLessThan(raw.length)
    expect(text.length).toBeLessThanOrEqual(MAX_RENDERED_TEXT_BYTES)
  })
})

describe('getProvenance / provenanceBytes', () => {
  it('returns the stored record and its bytes on a hit', async () => {
    const record: ProvenanceRecord = {
      sha256: 'a'.repeat(64),
      name: 'CCD.xml',
      bytes: new TextEncoder().encode('<xml/>'),
      importedAt: '2026-07-01T00:00:00Z',
    }
    await put('provenance', record)

    expect(await getProvenance(record.sha256)).toEqual(record)
    expect(await provenanceBytes(record.sha256)).toEqual(record.bytes)
  })

  it('returns undefined/null on a miss (never synced to this device)', async () => {
    expect(await getProvenance('b'.repeat(64))).toBeUndefined()
    expect(await provenanceBytes('b'.repeat(64))).toBeNull()
  })
})

describe('friendlySource', () => {
  it('names self-logged events', () => {
    expect(friendlySource('self')).toBe('Entered by hand')
  })

  it('names imports by their document, dropping the extension', () => {
    expect(friendlySource('import:Mercy Health.xml')).toBe('Imported from Mercy Health')
    expect(friendlySource('import:bundle.json')).toBe('Imported from bundle')
  })

  it('names a reading taken off a page', () => {
    expect(friendlySource('ocr')).toBe('Read from a page')
  })

  it('handles an import with no name', () => {
    expect(friendlySource('import:')).toBe('Imported')
  })

  it('falls back for empty or unknown sources', () => {
    expect(friendlySource('')).toBe('Unknown source')
    expect(friendlySource(null)).toBe('Unknown source')
    expect(friendlySource(undefined)).toBe('Unknown source')
  })

  it('never shows an unrecognised token', () => {
    for (const token of ['node:abc', 'toString', 'ev-9f2c', 'IMPORT:x.xml']) {
      expect(friendlySource(token)).toBe('From another source')
    }
  })

  it('calls a file a hospital system named a hospital export', () => {
    for (const name of [
      'IHE_XDM/SUBSET01/DOC0001.XML',
      'My export/IHE_XDM/JOSH1/DOC0012.xml',
      'DOC0001.XML',
      '550e8400-e29b-41d4-a716-446655440000.json',
      `${'a1'.repeat(32)}.xml`,
      '20260104113000.xml',
    ]) {
      expect(friendlySource(`import:${name}`)).toBe('Imported from a hospital export')
    }
  })

  it('keeps a name a person gave, even one that resembles a generated one', () => {
    expect(friendlySource('import:Doctor visits.xml')).toBe('Imported from Doctor visits')
    expect(friendlySource('import:records/Mercy 2026.xml')).toBe('Imported from Mercy 2026')
    expect(friendlySource('import:facade.xml')).toBe('Imported from facade')
  })
})

describe('friendlyDocName', () => {
  it('numbers the documents of a hospital export so they stay distinct', () => {
    expect(friendlyDocName('IHE_XDM/SUBSET01/DOC0001.XML')).toBe('Hospital export, document 1')
    expect(friendlyDocName('IHE_XDM/SUBSET01/DOC0012.XML')).toBe('Hospital export, document 12')
  })

  it('drops a generated name that carries no number worth showing', () => {
    expect(friendlyDocName('550e8400-e29b-41d4-a716-446655440000.json')).toBe('Hospital export')
  })

  it("keeps the person's own file name, without its folders", () => {
    expect(friendlyDocName('Mercy Health.xml')).toBe('Mercy Health.xml')
    expect(friendlyDocName('records/Mercy Health.xml')).toBe('Mercy Health.xml')
  })
})
