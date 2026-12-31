// How often the model has answered for a page with nothing the app could use.
//
// A page with no draft stays in the unread backlog, so without a limit a page
// whose replies never work is sent to the endpoint again on every bulk run.
// Requests use temperature 0, so the same page and model rarely do better.
import { get, put } from './db'
import type { InferenceConfig } from './inference'

/** Unusable replies in a row before the app stops offering a page. */
export const MAX_UNUSABLE_REPLIES = 3

/** Device-local and never synced: it is about this device's endpoint. */
const PREF_ATTEMPTS = 'unusableReplies'

interface Attempts {
  /** The endpoint and model that failed. Another one starts from zero. */
  reader: string
  count: number
}

type Stored = Record<string, Attempts>

function readerOf(config: InferenceConfig): string {
  return `${config.endpoint}\n${config.model}`
}

async function load(): Promise<Stored> {
  return (await get<Stored>('prefs', PREF_ATTEMPTS)) ?? {}
}

/** Count one more unusable reply for `readId`. Returns the run's length. */
export async function recordUnusableReply(readId: string, config: InferenceConfig): Promise<number> {
  const stored = await load()
  const reader = readerOf(config)
  const previous = stored[readId]
  const count = previous?.reader === reader ? previous.count + 1 : 1
  await put('prefs', { ...stored, [readId]: { reader, count } }, PREF_ATTEMPTS)
  return count
}

/** A usable reply ends the run. */
export async function clearUnusableReplies(readId: string): Promise<void> {
  const { [readId]: ended, ...rest } = await load()
  if (ended) await put('prefs', rest, PREF_ATTEMPTS)
}

/** The reads the app has stopped offering, for the endpoint set now. */
export async function exhaustedReads(config: InferenceConfig | null): Promise<Set<string>> {
  if (!config) return new Set()
  const reader = readerOf(config)
  const stored = await load()
  return new Set(
    Object.keys(stored).filter(
      (id) => stored[id].reader === reader && stored[id].count >= MAX_UNUSABLE_REPLIES,
    ),
  )
}
