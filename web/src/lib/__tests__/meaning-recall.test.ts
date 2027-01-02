// The fixed question set, asked through the real model, the real ranker and the
// real candidate builder: keywords alone against keywords and meaning together.
// Prints the table that goes in a PR that touches any of them (`bunx vitest run
// --silent=false meaning-recall`).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import init, { index_passages, rank_context } from '../../wasm/svastha'

vi.mock('../session.svelte', () => ({ session: { vaultKey: null } }))

import { buildCandidates } from '../ask'
import { buildCodeNameIndex } from '../code-names'
import { loadModel, type Embed } from '../meaning-model'
import { closest } from '../meaning-similarity'
import { keyOf, QUESTIONS, RECORD } from './fixtures/meaning-set'

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url).href))
const asset = (name: string) => new Uint8Array(read(`../../../public/meaning/${name}`))

const candidates = buildCandidates(RECORD, new Map(), new Map(), buildCodeNameIndex(RECORD), new Map())
let embed: Embed
let index: Int8Array[]

beforeAll(async () => {
  await init({ module_or_path: read('../../wasm/svastha_bg.wasm') })
  embed = await loadModel({
    'model.onnx': asset('model.onnx'),
    'vocab.txt': asset('vocab.txt'),
    'ort.wasm': asset('ort.wasm'),
  })
  const passages = JSON.parse(index_passages(JSON.stringify(candidates))) as string[][]
  index = []
  for (const texts of passages) {
    const vectors = []
    for (const text of texts) vectors.push(...(await embed(text)))
    index.push(Int8Array.from(vectors))
  }
}, 60_000)

async function top(question: string, meaning: boolean): Promise<string[]> {
  const query = meaning ? await embed(question) : null
  const scored = candidates.map((c, i) => (query ? { ...c, meaning: closest(query, index[i]) } : c))
  const { items } = JSON.parse(rank_context(JSON.stringify(scored), question, 5)) as {
    items: { event_id: string }[]
  }
  return items.map((i) => keyOf(i.event_id))
}

interface Score {
  recall: number
  precision: number
}

/** Averages over the answerable questions. Precision is over the five places, so
 * returning nothing scores nothing. */
function score(results: string[][]): Score {
  const total = { recall: 0, precision: 0 }
  let n = 0
  QUESTIONS.forEach(({ want }, i) => {
    if (want.length === 0) return
    const found = results[i].filter((key) => want.includes(key)).length
    total.recall += found / want.length
    total.precision += found / 5
    n++
  })
  return { recall: total.recall / n, precision: total.precision / n }
}

describe('the fixed question set', () => {
  it('finds more with meaning than without, at no cost in the top five', async () => {
    const words: string[][] = []
    const both: string[][] = []
    for (const { q } of QUESTIONS) {
      words.push(await top(q, false))
      both.push(await top(q, true))
    }
    const before = score(words)
    const after = score(both)
    console.table({ keywords: before, 'keywords and meaning': after })
    expect(after.recall).toBeGreaterThan(before.recall + 0.3)
    expect(after.precision).toBeGreaterThanOrEqual(before.precision)
    // And not only on average: no question loses an answer it used to find.
    QUESTIONS.forEach(({ q, want }, i) => {
      const lost = words[i].filter((key) => want.includes(key) && !both[i].includes(key))
      expect(lost, q).toEqual([])
    })
  }, 60_000)
})
