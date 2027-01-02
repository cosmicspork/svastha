// Whose record a log form writes to. Log.svelte sets it for the form it shows;
// with none set, a form logs to this device's own record.
import { getContext, setContext } from 'svelte'
import { sendSuggestion } from './mailbox'
import { sharedEventsFor, standingAccess, type Share } from './shared'
import { manages, maySuggest } from './roles'
import { LOG_KINDS, type LogKind } from './log-kinds'
import type { Draft } from './drafts'
import type { StoredEvent } from './events'
import { CATEGORY_META, categorize } from './category'
import { fingerprint } from './exchange'

export interface LogTarget {
  ed: string
  name: string
  /** Whether a save lands in the record, or waits for its owner to approve it. */
  direct: boolean
  /** Whether an entry can carry a photo or a PDF. */
  takesPages: boolean
  /** What that record holds, for the choices a form offers from it. */
  events(): Promise<StoredEvent[]>
  /** `pages` are the hashes of documents the drafts point at, stored already. */
  save(drafts: Draft[], pages?: string[]): Promise<void>
}

const KEY = Symbol('log-target')
export const setLogTarget = (target: LogTarget): LogTarget => setContext(KEY, target)
export const getLogTarget = (): LogTarget | undefined => getContext<LogTarget | undefined>(KEY)

/** What this device may add to a shared record, and how: as suggestions, straight
 * in, or not at all. */
export type Adds = 'suggest' | 'log' | null

export function addsTo(share: Share | undefined): Adds {
  const access = share && standingAccess(share)
  if (!access?.open) return null
  return manages(access) ? 'log' : access.role === 'contributor' ? 'suggest' : null
}

/** A page is too big for a mailbox item, and a job is only worth logging with
 * whether it is current, which is the owner's own note beside it. */
const NOT_SUGGESTED = ['paper', 'work']

/** The kinds of entry this device may add to a shared record. */
export function kindsFor(share: Share | undefined): LogKind[] {
  const adds = addsTo(share)
  if (!adds) return []
  const { categories } = standingAccess(share!)!
  return LOG_KINDS.filter(
    (k) =>
      (adds === 'log' || !NOT_SUGGESTED.includes(k.kind)) && (categories === null || categories.includes(k.category)),
  )
}

export function targetFor(share: Share): LogTarget {
  return addsTo(share) === 'log' ? logInto(share) : suggestTo(share)
}

function suggestTo(share: Share): LogTarget {
  const name = share.label || fingerprint(share.ownerEd)
  return {
    ed: share.ownerEd,
    name,
    direct: false,
    takesPages: false,
    events: () => sharedEventsFor(share.ownerEd),
    async save(drafts) {
      const access = standingAccess(share)
      // One form can write into more than one category.
      const outside = drafts.find((d) => !(access && maySuggest(access, d)))
      if (outside) {
        throw new Error(`${name} does not take suggestions in ${CATEGORY_META[categorize(outside)].label} from you.`)
      }
      await sendSuggestion(share, drafts)
    },
  }
}

function logInto(share: Share): LogTarget {
  return {
    ed: share.ownerEd,
    name: share.label || fingerprint(share.ownerEd),
    direct: true,
    takesPages: kindsFor(share).some((k) => k.kind === 'paper'),
    events: () => sharedEventsFor(share.ownerEd),
    async save(drafts, pages) {
      const { session } = await import('./session.svelte')
      if (!session.identity) throw new Error('Session is locked — cannot sign events.')
      const { logFor } = await import('./co-write')
      await logFor(share.ownerEd, session.identity, drafts, pages)
    },
  }
}
