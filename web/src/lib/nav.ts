// The app's destinations as one ordered list, and what the owner changed about
// it on this device. The phone's petals, the More sheet and the side rail are
// all drawn from `arrange`. Pure: navPrefs.ts stores it, AppNav.svelte draws it.
import type { IconName } from '@svastha/ui/icons'
import { applyStoredOrder } from './bloom-order'

export interface Destination {
  key: string
  label: string
  icon: IconName
  /** Absent for Log, which opens the sheet of kinds in place. */
  href?: string
  /** What it is for, in the More sheet. */
  hint: string
}

export const DESTINATIONS: readonly Destination[] = [
  { key: 'today', label: 'Today', icon: 'today', href: '#/', hint: 'Your latest at a glance' },
  { key: 'log', label: 'Log', icon: 'log', hint: 'Add an entry' },
  { key: 'meds', label: 'Medications', icon: 'meds', href: '#/medications', hint: 'What you take, and the pharmacy list' },
  { key: 'symptoms', label: 'Symptoms', icon: 'symptoms', href: '#/symptoms', hint: 'The symptom log' },
  { key: 'timeline', label: 'Timeline', icon: 'timeline', href: '#/timeline', hint: 'Everything, in order' },
  { key: 'search', label: 'Search', icon: 'search', href: '#/search', hint: 'Find an entry, or ask' },
  { key: 'summary', label: 'Summary', icon: 'summary', href: '#/summary', hint: 'The page to read aloud or print' },
  { key: 'docs', label: 'Documents', icon: 'docs', href: '#/documents', hint: 'Prescriptions, reports and bills you captured' },
  { key: 'patterns', label: 'Patterns', icon: 'patterns', href: '#/correlate', hint: 'Symptoms against what you log' },
  { key: 'share', label: 'Sharing', icon: 'share', href: '#/share', hint: 'People and doctor links' },
  { key: 'inbox', label: 'Suggestions', icon: 'inbox', href: '#/proposals', hint: 'Entries waiting for your review' },
]

/** Always last and always shown: it is the way back to a hidden destination. */
export const SETTINGS: Destination = {
  key: 'settings',
  label: 'Settings',
  icon: 'settings',
  href: '#/settings',
  hint: 'Navigation, security, sync, your data',
}

/** Can move but not be hidden, so there is always a way home. */
export const ALWAYS_SHOWN = 'today'

export interface NavPrefs {
  /** Destination keys in the owner's order. Keys this version does not know are
   * ignored, and destinations it does not list follow in their default order. */
  order: string[]
  hidden: string[]
}

export const DEFAULT_NAV: NavPrefs = { order: [], hidden: [] }

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string'))] : []

/** What was stored, or the default for anything missing or malformed. */
export function readNavPrefs(stored: unknown): NavPrefs {
  const saved = (typeof stored === 'object' && stored !== null ? stored : {}) as Record<string, unknown>
  return { order: strings(saved.order), hidden: strings(saved.hidden) }
}

/** The destinations in order, split into those shown and those hidden. */
export function arrange(prefs: NavPrefs): { shown: Destination[]; hidden: Destination[] } {
  const ordered = applyStoredOrder([...DESTINATIONS], prefs.order, (d) => d.key)
  const isHidden = (d: Destination) => d.key !== ALWAYS_SHOWN && prefs.hidden.includes(d.key)
  return { shown: ordered.filter((d) => !isHidden(d)), hidden: ordered.filter(isHidden) }
}

/** Move a shown destination one place among the shown ones. A hidden one in
 * between is stepped over, so every press moves something the owner can see. */
export function moveDestination(prefs: NavPrefs, key: string, delta: -1 | 1): NavPrefs {
  const { shown, hidden } = arrange(prefs)
  const keys = shown.map((d) => d.key)
  const i = keys.indexOf(key)
  const j = i + delta
  if (i < 0 || j < 0 || j >= keys.length) return prefs
  ;[keys[i], keys[j]] = [keys[j], keys[i]]
  return { ...prefs, order: [...keys, ...hidden.map((d) => d.key)] }
}

export function setDestinationHidden(prefs: NavPrefs, key: string, hide: boolean): NavPrefs {
  if (key === ALWAYS_SHOWN) return prefs
  const rest = prefs.hidden.filter((k) => k !== key)
  return { ...prefs, hidden: hide ? [...rest, key] : rest }
}

/** The destinations of someone else's record: what a share can show, and a way
 * to add to it where its owner lets this device. */
export function personDestinations(ed: string, adds: 'suggest' | 'log' | null = null): Destination[] {
  return [
    { key: 'today', label: 'Today', icon: 'today', href: `#/person/${ed}`, hint: '' },
    ...(adds ? [{ key: 'log', label: adds === 'log' ? 'Log' : 'Suggest', icon: 'log' as const, hint: '' }] : []),
    { key: 'timeline', label: 'Timeline', icon: 'timeline', href: `#/person/${ed}/timeline`, hint: '' },
    { key: 'summary', label: 'Summary', icon: 'summary', href: `#/person/${ed}/summary`, hint: '' },
    { key: 'search', label: 'Search', icon: 'search', href: `#/search?person=${ed}`, hint: '' },
  ]
}

export const BACK_TO_OWN: Destination = {
  key: 'own',
  label: 'Your record',
  icon: 'user',
  href: '#/',
  hint: 'Back to your own record',
}

/** The destination a route pattern (router-match.ts) belongs to, for the
 * "you are here" mark; undefined where the screen is under none of them. */
export function destinationOf(pattern: string): string | undefined {
  if (pattern === '/' || pattern === '/person/:ed' || pattern === '/measure/:key') return 'today'
  // Today is where a person's suggestions are listed and opened from.
  if (['/person/:ed/suggestions', '/person/:ed/reminders', '/person/:ed/measure/:key'].includes(pattern)) return 'today'
  const first = pattern.startsWith('/person/:ed/') ? pattern.split('/')[3] : pattern.split('/')[1]
  return {
    log: 'log',
    medications: 'meds',
    symptoms: 'symptoms',
    timeline: 'timeline',
    search: 'search',
    summary: 'summary',
    documents: 'docs',
    correlate: 'patterns',
    share: 'share',
    records: 'share',
    proposals: 'inbox',
    settings: 'settings',
  }[first]
}
