// Who logged an entry, where that was not the record's owner. Screens hold event
// ids in many shapes, so the answer is looked up by id: `LoggedBy.svelte` takes
// the ids of whatever it sits beside.
import { getContext, setContext } from 'svelte'
import { writable, type Writable } from 'svelte/store'
import { getAll } from './db'
import { coEvents, OWN } from './co-entries'
import { personLabel } from './curation'
import { getGrantMeta } from './grants'
import { getShare, ownerEventsFor } from './shared'
import { fingerprint } from './exchange'
import type { StoredEvent } from './events'

/** Event id to writer's name, for one record. */
export type Names = ReadonlyMap<string, string>

const CONTEXT = Symbol('logged-by')

/** Say whose names everything in this component shows. */
export function provideNames(names: Writable<Names>): Writable<Names> {
  return setContext(CONTEXT, names)
}

/** The same for a screen of this device's record, or of `ed`'s. Returns a way to
 * look again, for a screen that reloads its entries. */
export function provideNamesOf(ed?: string): () => Promise<void> {
  const names = provideNames(writable<Names>(new Map()))
  const load = async () => {
    const { session } = await import('./session.svelte')
    names.set(await namesIn(ed, session.identity?.ed25519_public_hex))
  }
  void load()
  return load
}

const none = writable<Names>(new Map())
export const namesHere = (): Writable<Names> => getContext<Writable<Names> | undefined>(CONTEXT) ?? none

/** What this device calls someone. */
export async function personName(ed: string, me?: string): Promise<string> {
  if (ed === me) return 'you'
  return (await getGrantMeta())[ed]?.label || (await personLabel(ed)) || (await getShare(ed))?.label || fingerprint(ed)
}

/** For this device's record, or for the one `vault` names. */
export async function namesIn(vault: string = OWN, me?: string): Promise<Names> {
  const own = vault === OWN ? await getAll<StoredEvent>('events') : await ownerEventsFor(vault)
  const entries = [
    ...(await coEvents(vault, own)).map((e) => [e.event.id, e.author] as const),
    // From before this record was handed over (see handover.ts).
    ...own.flatMap(({ event }) =>
      event.proposed?.method === LOGGED_BY ? [[event.id, event.proposed.by] as const] : [],
    ),
  ]
  const people = new Map<string, string>()
  for (const ed of new Set(entries.map(([, by]) => by))) people.set(ed, await personName(ed, me))
  return new Map(entries.map(([id, by]) => [id, people.get(by)!]))
}

/** In a doctor share the owner has signed every entry, and says there who logged
 * the ones that were not theirs. */
export const LOGGED_BY = 'co_manager'

export function namesInBundle(events: StoredEvent[], people: Record<string, string>): Names {
  return new Map(
    events.flatMap(({ event }) =>
      event.proposed?.method === LOGGED_BY
        ? [[event.id, people[event.proposed.by] || fingerprint(event.proposed.by)] as const]
        : [],
    ),
  )
}
