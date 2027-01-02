// Whose record a log form writes to. Log.svelte sets it for the form it shows;
// with none set, a form logs to this device's own record.
import { getContext, setContext } from 'svelte'
import { sendSuggestion } from './mailbox'
import { sharedEventsFor, standingAccess, type Share } from './shared'
import { maySuggest } from './roles'
import { LOG_KINDS, type LogKind } from './log-kinds'
import type { Draft } from './drafts'
import type { StoredEvent } from './events'
import { CATEGORY_META, categorize } from './category'
import { fingerprint } from './exchange'

export interface LogTarget {
  ed: string
  name: string
  /** What that record holds, for the choices a form offers from it. */
  events(): Promise<StoredEvent[]>
  save(drafts: Draft[]): Promise<void>
}

const KEY = Symbol('log-target')
export const setLogTarget = (target: LogTarget): LogTarget => setContext(KEY, target)
export const getLogTarget = (): LogTarget | undefined => getContext<LogTarget | undefined>(KEY)

/** A page is too big for a mailbox item, and a job is only worth logging with
 * whether it is current, which is the owner's own note beside it. */
const NOT_SUGGESTED = ['paper', 'work']

/** The kinds a shared record takes as suggestions from this device. */
export function suggestKinds(share: Share | undefined): LogKind[] {
  const access = share && standingAccess(share)
  if (!access?.open || access.role !== 'contributor') return []
  return LOG_KINDS.filter(
    (k) => !NOT_SUGGESTED.includes(k.kind) && (access.categories === null || access.categories.includes(k.category)),
  )
}

export function suggestTo(share: Share): LogTarget {
  const name = share.label || fingerprint(share.ownerEd)
  return {
    ed: share.ownerEd,
    name,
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
