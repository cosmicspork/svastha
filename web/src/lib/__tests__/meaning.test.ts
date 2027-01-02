// The index and the download, over a real IndexedDB and the real passage
// builder. Only the worker is replaced (node has none), by one that answers with
// a recognisable vector; the model itself is covered by meaning-recall.test.ts.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import init from '../../wasm/svastha'

vi.mock('../session.svelte', () => ({ session: { vaultKey: null } }))
vi.mock('../svastha', async () => ({
  ...(await vi.importActual<typeof import('../svastha')>('../svastha')),
  initSvastha: async () => {},
}))

import { askLocally, indexCandidates } from '../ask'
import { MOOD_NOTE } from '../codes'
import { deleteDb, getAll, put, putAll } from '../db'
import type { StoredEvent } from '../events'
import { wipe } from '../keyvault'
import manifest from '../meaning-manifest.json'
import { downloadModel, meaningScores, modelState, removeModel, updateIndex } from '../meaning'
import { DIMENSIONS } from '../meaning-similarity'
import { indexRows, OWN } from '../meaning-store'
import { putShare, removeShare } from '../shared'

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url).href))

/** Every text the stand-in worker was asked to embed, and a hook it waits for
 * before answering each. */
let embedded: string[] = []
let onEmbed: () => unknown = () => {}

/** One axis for text about feeling low, another for everything else. */
function vectorFor(text: string): Int8Array {
  const v = new Int8Array(DIMENSIONS)
  if (/low|hopeless/i.test(text)) v[0] = 127
  else if (/tired/i.test(text)) v.set([76, 102])
  else v[2] = 127
  return v
}

class StandInWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null
  async postMessage(ask: { id?: number; text?: string }) {
    if (ask.text === undefined) return
    embedded.push(ask.text)
    await onEmbed()
    this.onmessage?.({ data: { id: ask.id, vector: vectorFor(ask.text) } })
  }
  terminate() {}
}

let nextId = 1
function event(kind: StoredEvent['event']['kind'], text: string | null, code: StoredEvent['event']['code'] = null): StoredEvent {
  return {
    event: {
      id: (nextId++).toString(16).padStart(64, '0'),
      kind,
      code,
      effective_at: '2026-12-01T09:00:00Z',
      value: text === null ? null : { text },
      provenance: { source: 'self', source_doc: null },
    },
    author: '',
    signature: '',
  }
}

const plain = (events: StoredEvent[]) => indexCandidates(events, new Map(), new Map(), new Map())
const haveModel = () => put('prefs', manifest.revision, 'meaning-model')

beforeAll(async () => {
  await init({ module_or_path: read('../../wasm/svastha_bg.wasm') })
})
beforeEach(async () => {
  await deleteDb()
  embedded = []
  onEmbed = () => {}
  vi.stubGlobal('Worker', StandInWorker)
})
afterEach(async () => {
  await removeModel()
  vi.unstubAllGlobals()
})

describe('the download', () => {
  const serve = (spoil?: string) =>
    vi.stubGlobal('fetch', async (url: string) => {
      const bytes = new Uint8Array(read(`../../../public${url}`))
      if (spoil && url.endsWith(spoil)) bytes[bytes.length - 1] ^= 1
      return new Response(bytes)
    })

  it('is ready only once every committed file matches the manifest in the app', async () => {
    serve()
    expect(await modelState()).toBe('off')
    await downloadModel()
    expect(await modelState()).toBe('ready')
    expect(await getAll('meaning_model')).toHaveLength(manifest.files.length)
  })

  it.each(manifest.files.map((f) => f.path))('keeps nothing when one byte of %s is wrong', async (path) => {
    serve(path)
    await expect(downloadModel()).rejects.toThrow('checksum')
    expect(await modelState()).toBe('off')
    expect(await getAll('meaning_model')).toEqual([])
  })

  it('does not run a model another version of the app downloaded', async () => {
    await put('prefs', 'another-revision', 'meaning-model')
    expect(await modelState()).toBe('stale')
    await updateIndex(OWN, plain([event('document', 'tired')]))
    expect(embedded).toEqual([])
  })
})

describe('the index', () => {
  it('is not built, and gives no scores, while the model is not downloaded', async () => {
    const note = event('document', 'tired')
    await updateIndex(OWN, plain([note]))
    expect(await indexRows(OWN)).toEqual([])
    expect(await meaningScores(OWN, 'tired', new Set([note.event.id]))).toEqual(new Map())
    expect(embedded).toEqual([])
  })

  it('embeds only what is new or renamed, and drops what has gone', async () => {
    await haveModel()
    const [a, b, c] = ['one', 'two', 'three'].map((t) => event('document', t))
    await updateIndex(OWN, plain([a, b]))
    expect(embedded).toHaveLength(2)

    embedded = []
    await updateIndex(OWN, plain([a, b, c]))
    expect(embedded).toEqual(['three 2026-12-01 note'])

    embedded = []
    const renamed = plain([a, c])
    renamed[0].name = 'renamed'
    await updateIndex(OWN, renamed)
    expect(embedded).toEqual(['renamed one 2026-12-01 note'])
    expect((await indexRows(OWN)).map((r) => r.id)).toEqual([a.event.id, c.event.id])
  })

  it('ignores vectors built by another model', async () => {
    await haveModel()
    const note = event('document', 'tired')
    await updateIndex(OWN, plain([note]))
    const [row] = await indexRows(OWN)
    await put('meaning_index', { ...row, revision: 'older' })
    expect((await meaningScores(OWN, 'tired', new Set([note.event.id]))).size).toBe(0)
  })

  it('goes when the record it was built from is removed, and only that one', async () => {
    await haveModel()
    await putShare({ ownerEd: 'ed', ownerX: '', label: 'Casey', wrappedKeyHex: '', hue: 'a', acceptedAt: '' })
    await updateIndex('ed', plain([event('document', 'theirs')]))
    await updateIndex(OWN, plain([event('document', 'mine')]))
    await removeShare('ed')
    expect(await indexRows('ed')).toEqual([])
    expect(await indexRows(OWN)).toHaveLength(1)
  })

  it('does not come back when the record is removed while it is being built', async () => {
    await haveModel()
    let removal: Promise<void> | undefined
    onEmbed = () => (removal ??= removeShare('ed'))
    await updateIndex('ed', plain(Array.from({ length: 100 }, (_, i) => event('document', `n${i}`))))
    await removal
    expect(await indexRows('ed')).toEqual([])
  })

  it('does not write into the next vault when this one is wiped while it is being built', async () => {
    await haveModel()
    let wiping: Promise<void> | undefined
    onEmbed = () => (wiping ??= wipe().then(haveModel))
    await updateIndex(OWN, plain(Array.from({ length: 100 }, (_, i) => event('document', `n${i}`)))).catch(() => {})
    await wiping
    expect(await indexRows(OWN)).toEqual([])
  })
})

describe('the sensitive categories', () => {
  const question = 'why am I so low'
  const reply = JSON.stringify({ choices: [{ message: { content: 'x' } }] })
  let sent: string[]

  beforeEach(async () => {
    sent = []
    vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
      sent.push(String(options.body))
      return new Response(reply)
    })
    await haveModel()
    await put('prefs', 'https://ai.example.net/v1', 'inferenceUrl')
    await put('prefs', 'm', 'inferenceModel')
  })

  // Enough perfect matches to fill every place. If the filter ran after the
  // ranking, they would take the places and then be dropped, and the ordinary
  // entry would be missing from the prompt; if it did not run, they would be in it.
  it('never reach the prompt, and take no place in the ranking', async () => {
    const moods = Array.from({ length: 20 }, (_, i) => event('observation', `hopeless ${i}`, MOOD_NOTE))
    const note = event('document', 'tired after lunch')
    const events = [...moods, note]
    await putAll('events', events)
    await updateIndex(OWN, plain(events))
    expect(await indexRows(OWN)).toHaveLength(21)

    await askLocally(question)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('tired after lunch')
    expect(sent[0]).not.toContain('hopeless')
  })

  it('send nothing when only they match', async () => {
    const mood = event('observation', 'hopeless', MOOD_NOTE)
    await putAll('events', [mood])
    await updateIndex(OWN, plain([mood]))
    await askLocally(question)
    expect(sent).toEqual([])
  })

  // A code carries its display across kinds, so a name can be borrowed.
  it('lend no name to the vector of an ordinary entry', () => {
    const unnamed = { system: MOOD_NOTE.system, code: MOOD_NOTE.code }
    const bare = event('condition', null, unnamed)
    const mood = event('observation', null, { ...unnamed, display: 'hopeless' })
    const unnamedMood = event('observation', null, unnamed)
    const names = plain([bare, mood, unnamedMood]).map((c) => c.name)
    expect(names).toEqual([`${unnamed.system} ${unnamed.code}`, 'hopeless', 'hopeless'])
  })
})
