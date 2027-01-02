// Search by meaning: a small sentence model on this device, and an index of the
// record built with it.
//
// Off until the owner downloads the model. Its files come from this app's own
// origin, are checked against hashes built into the app, and are then read from
// IndexedDB, so searching needs no network at all. The index is derived data:
// never signed, synced, exported or sent, and thrown away when the model changes.
//
// Everything here fails quietly into "no scores", which leaves search and
// answering to the keyword ranker exactly as if this were switched off.
import { clear, count, del, get, getAll, put } from './db'
import { toHex } from './hex'
import manifest from './meaning-manifest.json'
import type { Candidate } from './ask'
import type { Answer, Ask } from './meaning-worker'
import { closest, type ModelFiles } from './meaning-similarity'
import { dropRows, epochOf, indexRows, putRows, type IndexRow } from './meaning-store'
import { index_passages, initSvastha } from './svastha'

const ASSET_BASE = '/meaning'

/** What the download costs, for the UI to say before it starts. */
export const MODEL_BYTES = manifest.files.reduce((n, f) => n + f.bytes, 0)

/** The revision this device holds, written once every file is stored. */
const HELD_PREF = 'meaning-model'

interface ModelRow {
  path: string
  bytes: Uint8Array
}

/** `stale` is a model an earlier version of the app downloaded: this version
 * cannot run it, so it counts as off until the owner downloads the new one. */
export type ModelState = 'off' | 'stale' | 'ready'

export async function modelState(): Promise<ModelState> {
  const held = await get<string>('prefs', HELD_PREF).catch(() => undefined)
  if (!held) return 'off'
  return held === manifest.revision ? 'ready' : 'stale'
}

export async function meaningReady(): Promise<boolean> {
  return (await modelState()) === 'ready'
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)))
}

/** Download and keep the model. Nothing is kept unless every file verifies. */
export async function downloadModel(onProgress?: (done: number, total: number) => void): Promise<void> {
  const rows: ModelRow[] = []
  let done = 0
  for (const file of manifest.files) {
    const response = await fetch(`${ASSET_BASE}/${file.path}`, { cache: 'no-cache' }).catch(() => null)
    if (!response?.ok) throw new Error(`${file.label} could not be downloaded. Check your connection and try again.`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    if ((await sha256Hex(bytes)) !== file.sha256) {
      throw new Error(`${file.label} did not match its checksum, so it was not kept.`)
    }
    rows.push({ path: file.path, bytes })
    onProgress?.((done += file.bytes), MODEL_BYTES)
  }
  stopWorker()
  await del('prefs', HELD_PREF)
  await clear('meaning_model')
  for (const row of rows) await put('meaning_model', row)
  await put('prefs', manifest.revision, HELD_PREF)
}

/** Switch it off: the model and every index go. */
export async function removeModel(): Promise<void> {
  await del('prefs', HELD_PREF)
  stopWorker()
  await clear('meaning_model')
  await clear('meaning_index')
}

// --- the worker ---

/** How long the model stays in memory with nothing to do. It is the largest
 * thing the app holds, and a phone closes the app that holds too much. */
const IDLE_MS = 30_000

interface Running {
  worker: Worker
  waiting: Map<number, { resolve: (v: Int8Array) => void; reject: (e: Error) => void }>
}

let running: Promise<Running> | undefined
let idle: ReturnType<typeof setTimeout> | undefined
let nextId = 0

async function startWorker(): Promise<Running> {
  const files: ModelFiles = {}
  for (const row of await getAll<ModelRow>('meaning_model')) files[row.path] = row.bytes
  const worker = new Worker(new URL('./meaning-worker.ts', import.meta.url), { type: 'module' })
  const waiting: Running['waiting'] = new Map()
  worker.onmessage = ({ data }: MessageEvent<Answer>) => {
    const caller = waiting.get(data.id)
    waiting.delete(data.id)
    if ('vector' in data) caller?.resolve(data.vector)
    else caller?.reject(new Error(data.error))
    if (waiting.size === 0) idle = setTimeout(stopWorker, IDLE_MS)
  }
  worker.onerror = () => stopWorker()
  const ask: Ask = { files }
  worker.postMessage(ask, Object.values(files).map((f) => f.buffer as ArrayBuffer))
  return { worker, waiting }
}

function stopWorker(): void {
  clearTimeout(idle)
  const stopping = running
  running = undefined
  void stopping
    ?.then(({ worker, waiting }) => {
      worker.terminate()
      for (const { reject } of waiting.values()) reject(new Error('The model was stopped.'))
    })
    .catch(() => {})
}

async function embed(text: string): Promise<Int8Array> {
  const { worker, waiting } = await (running ??= startWorker())
  clearTimeout(idle)
  return new Promise((resolve, reject) => {
    const ask: Ask = { id: nextId++, text }
    waiting.set(ask.id, { resolve, reject })
    worker.postMessage(ask)
  })
}

// --- the index ---

/** Rows written at a time: what an interrupted run has to do again. */
const BATCH = 32

/** Runs queue behind each other, so two screens never index one record twice. */
let queue: Promise<unknown> = Promise.resolve()

/**
 * Bring one record's index up to date: embed what is new or reads differently,
 * and drop what has gone. Reports how much of the record is indexed.
 */
export function updateIndex(
  owner: string,
  candidates: Candidate[],
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const epoch = epochOf(owner)
  const run = queue.then(() => updateNow(owner, epoch, candidates, onProgress))
  queue = run.catch(() => {})
  return run
}

async function updateNow(
  owner: string,
  epoch: string,
  candidates: Candidate[],
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  if (!(await meaningReady()) || epochOf(owner) !== epoch) return
  await initSvastha()
  const passages = JSON.parse(index_passages(JSON.stringify(candidates))) as string[][]
  const held = new Map((await indexRows(owner)).map((r) => [r.id, r]))

  const todo: { id: string; source: string; texts: string[] }[] = []
  for (let i = 0; i < candidates.length; i++) {
    const { id } = candidates[i].event
    const source = await sha256Hex(new TextEncoder().encode(JSON.stringify(passages[i])))
    const row = held.get(id)
    held.delete(id)
    if (row?.source !== source || row.revision !== manifest.revision) todo.push({ id, source, texts: passages[i] })
  }
  await dropRows(owner, [...held.keys()])

  let done = candidates.length - todo.length
  onProgress?.(done, candidates.length)
  for (let at = 0; at < todo.length; at += BATCH) {
    const rows: IndexRow[] = []
    for (const { id, source, texts } of todo.slice(at, at + BATCH)) {
      const vectors: number[] = []
      for (const text of texts) vectors.push(...(await embed(text)))
      rows.push({ owner, id, revision: manifest.revision, source, vectors: Int8Array.from(vectors) })
    }
    // Switched off, or the record removed, while this was running.
    if (!(await meaningReady()) || !(await putRows(owner, epoch, rows))) return
    onProgress?.((done += rows.length), candidates.length)
  }
}

/** How close `question` is to each indexed entry of `ids`. Empty when search by
 * meaning is off or cannot run. */
export async function meaningScores(
  owner: string,
  question: string,
  ids: ReadonlySet<string>,
): Promise<Map<string, number>> {
  const scores = new Map<string, number>()
  try {
    if (!question.trim() || !(await meaningReady())) return scores
    const query = await embed(question)
    for (const row of await indexRows(owner)) {
      if (ids.has(row.id) && row.revision === manifest.revision && row.vectors.length > 0) {
        scores.set(row.id, closest(query, row.vectors))
      }
    }
  } catch {
    scores.clear()
  }
  return scores
}

/** How many entries are indexed, over every record on this device. */
export function indexedCount(): Promise<number> {
  return count('meaning_index')
}
