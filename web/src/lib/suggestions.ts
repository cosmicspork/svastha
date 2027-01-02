// What this device has suggested for records other people share with it, and
// what became of each. Sending and the owner's answers go through the mailbox
// (mailbox.ts); this is the storage and the pure rules, so it tests under node.
import { writable } from 'svelte/store'
import { del, get, getAllFromIndex, mutate, put } from './db'
import { maySuggest, type Access } from './roles'
import type { DraftEvent } from './proposals'
import type { StoredEvent } from './events'

export type SuggestionStatus = 'waiting' | 'approved' | 'rejected'

/** One message to an owner: the entries of one save, decided one by one. */
export interface Suggestion {
  /** The envelope's message id, which the owner's answer names. */
  id: string
  ownerEd: string
  /** The mailbox item it was left under. Withdrawing writes over it. */
  itemId: string
  sentAt: number
  drafts: { event: DraftEvent; status: SuggestionStatus }[]
}

/** Bumped on every change, for a screen that shows these. */
export const suggestionsChanged = writable(0)
const changed = () => suggestionsChanged.update((n) => n + 1)

/** Newest first. */
export async function suggestionsFor(ownerEd: string): Promise<Suggestion[]> {
  const rows = await getAllFromIndex<Suggestion>('suggestions', 'by-owner', IDBKeyRange.only(ownerEd))
  return rows.sort((a, b) => b.sentAt - a.sentAt || (a.id < b.id ? -1 : 1))
}

export function getSuggestion(id: string): Promise<Suggestion | undefined> {
  return get<Suggestion>('suggestions', id)
}

export async function putSuggestion(s: Suggestion): Promise<void> {
  await put('suggestions', s)
  changed()
}

export async function removeSuggestion(id: string): Promise<void> {
  await del('suggestions', id)
  changed()
}

/**
 * Record the owner's answer. False when it is not one to a suggestion this
 * device sent to `from`: anyone can leave a message in a mailbox, so an answer
 * counts only from the person who was asked.
 */
export async function applyAnswer(
  from: string,
  answer: { proposal_id: string; accepted: string[]; rejected: string[] },
): Promise<boolean> {
  const { written } = await mutate<Suggestion>('suggestions', answer.proposal_id, (s) => {
    if (!s || s.ownerEd !== from) return undefined
    return {
      ...s,
      drafts: s.drafts.map((d) => {
        if (answer.accepted.includes(d.event.id)) return { ...d, status: 'approved' as const }
        if (answer.rejected.includes(d.event.id)) return { ...d, status: 'rejected' as const }
        return d
      }),
    }
  })
  if (written) changed()
  return written
}

/** How one suggested entry stands, for its sender. */
export type Outcome = 'waiting' | 'approved' | 'changed' | 'rejected' | 'dropped'

/**
 * The stored status, corrected by what the shared record shows. An entry that is
 * there as suggested by this sender was approved, even when the answer never came: a device of the
 * owner's that does not hold the sender's key cannot send one. One approved but
 * absent, with another by this sender in its place, was edited first. And one
 * still waiting that the owner's role no longer lets through has been dropped.
 */
export function outcomeOf(
  draft: Suggestion['drafts'][number],
  context: { me: string; access: Access | undefined; record: StoredEvent[]; sent: ReadonlySet<string> },
): Outcome {
  const { event, status } = draft
  if (status === 'rejected') return status
  const mine = context.record.filter((r) => r.event.proposed?.by === context.me)
  if (mine.some((r) => r.event.id === event.id)) return 'approved'
  if (status === 'approved') {
    const edited = mine.some(
      ({ event: e }) =>
        !context.sent.has(e.id) &&
        e.kind === event.kind &&
        (e.code?.system ?? '') === (event.code?.system ?? '') &&
        (e.code?.code ?? '') === (event.code?.code ?? ''),
    )
    return edited ? 'changed' : 'approved'
  }
  return context.access && maySuggest(context.access, event) ? 'waiting' : 'dropped'
}
