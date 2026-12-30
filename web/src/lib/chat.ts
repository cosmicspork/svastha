// The ask screen's conversation state: questions and the answers this device
// produced, kept in IndexedDB. No wasm and no relay, so it unit-tests under node
// vitest.
import { writable } from 'svelte/store'
import { getAll, get, put, del, clear } from './db'

const STORE = 'chat'

/** One conversation turn. `user` turns are the owner's questions; `node` turns
 * are answers. The name dates from when a processing node wrote them, and is kept
 * because stored transcripts carry it. */
export interface ChatTurn {
  id: string
  role: 'user' | 'node'
  text: string
  /** Event content ids an answer cited (always empty on a `user` turn). */
  citations: string[]
  /** Endpoint host that generated this local answer. Kept with the turn so a
   * later Settings change cannot rewrite where a recorded answer came from. */
  sourceHost?: string
  /** ISO instant this turn was recorded on this device. Drives order. */
  createdAt: string
}

/** Every turn recorded on this device has this prefix. A turn without it was
 * exchanged with a processing node, before those were retired. */
const LOCAL_PREFIX = 'local-'

/** Where the conversation stands. Purely a function of the turns, so a pending
 * state always reflects a question that is genuinely unanswered rather than a
 * spinner the UI resolves on its own. `unanswered` is a last question that was
 * sent to a processing node: no reply is coming, so it must not read as
 * `waiting`. */
export type ConversationState = 'empty' | 'waiting' | 'unanswered' | 'answered'

export function isLocalTurn(turn: ChatTurn): boolean {
  return turn.id.startsWith(LOCAL_PREFIX)
}

/** Oldest-first, the order a transcript reads. Ties (same millisecond) break by
 * id so the order is stable across reloads. */
export function sortChronological(turns: ChatTurn[]): ChatTurn[] {
  return [...turns].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  )
}

export function conversationState(turns: ChatTurn[]): ConversationState {
  if (turns.length === 0) return 'empty'
  const newest = sortChronological(turns).at(-1)!
  if (newest.role !== 'user') return 'answered'
  return isLocalTurn(newest) ? 'waiting' : 'unanswered'
}

/** The whole conversation, chronological. A plain `writable` (not a rune
 * module) so it reads under node vitest without the Svelte compiler. */
export const chatTurns = writable<ChatTurn[]>([])

export function listChatTurns(): Promise<ChatTurn[]> {
  return getAll<ChatTurn>(STORE)
}

/** Hydrate the store from IndexedDB. Call on the ask screen mount. */
export async function refreshChat(): Promise<void> {
  chatTurns.set(sortChronological(await listChatTurns()))
}

/**
 * Persist a turn, deduped by id: a turn already stored under this id is left
 * untouched (returns `false`). A new turn is written and returns `true`.
 */
export async function appendTurn(turn: ChatTurn): Promise<boolean> {
  if ((await get<ChatTurn>(STORE, turn.id)) !== undefined) return false
  await put(STORE, turn)
  await refreshChat()
  return true
}

/** Record a turn produced on this device. */
export async function appendLocalTurn(
  role: ChatTurn['role'],
  text: string,
  citations: string[] = [],
  sourceHost?: string,
): Promise<ChatTurn> {
  const turn: ChatTurn = {
    id: `${LOCAL_PREFIX}${crypto.randomUUID()}`,
    role,
    text,
    citations,
    ...(sourceHost ? { sourceHost } : {}),
    createdAt: new Date().toISOString(),
  }
  await appendTurn(turn)
  return turn
}

/**
 * Forget one turn.
 *
 * For a question whose answer failed outright: the transcript is a record of
 * exchanges, and a question with no reply and no reply coming is not one — it is
 * what `conversationState` would read as `waiting` forever. Not an undo, and not
 * offered to the owner: nothing deletes an answered turn.
 */
export async function dropTurn(id: string): Promise<void> {
  await del(STORE, id)
  await refreshChat()
}

/** Forget the whole conversation (store + IndexedDB). Used by lock/teardown and
 * an explicit "clear" affordance. */
export async function clearChat(): Promise<void> {
  chatTurns.set([])
  await clear(STORE)
}
