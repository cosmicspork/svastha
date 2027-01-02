// The sender's view of their suggestions for one record: each message with how
// its entries stand.
import { categorize } from './category'
import type { DraftEvent } from './proposals'
import { session } from './session.svelte'
import { sharedEventsFor, standingAccess, type Share } from './shared'
import { outcomeOf, suggestionsFor, type Outcome, type Suggestion } from './suggestions'

export interface SuggestionView {
  suggestion: Suggestion
  /** Its entries as a reader takes them in: those of one category and moment
   * that came out the same way are one. */
  entries: { events: DraftEvent[]; outcome: Outcome }[]
}

export async function viewSuggestions(share: Share): Promise<SuggestionView[]> {
  const [suggestions, record] = await Promise.all([suggestionsFor(share.ownerEd), sharedEventsFor(share.ownerEd)])
  const context = {
    me: session.identity?.ed25519_public_hex ?? '',
    access: standingAccess(share),
    record,
    sent: new Set(suggestions.flatMap((s) => s.drafts.map((d) => d.event.id))),
  }
  return suggestions.map((suggestion) => {
    const entries = new Map<string, SuggestionView['entries'][number]>()
    for (const draft of suggestion.drafts) {
      const outcome = outcomeOf(draft, context)
      const key = [outcome, categorize(draft.event), draft.event.effective_at].join('|')
      const entry = entries.get(key)
      if (entry) entry.events.push(draft.event)
      else entries.set(key, { events: [draft.event], outcome })
    }
    return { suggestion, entries: [...entries.values()] }
  })
}

export const isWaiting = (v: SuggestionView): boolean => v.entries.some((e) => e.outcome === 'waiting')
