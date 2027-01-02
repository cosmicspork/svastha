import { describe, expect, it } from 'vitest'
import { petalPlan } from '@svastha/ui/bloom'
import {
  arrange,
  DEFAULT_NAV,
  destinationOf,
  DESTINATIONS,
  moveDestination,
  personDestinations,
  readNavPrefs,
  setDestinationHidden,
  SETTINGS,
} from '../nav'
import { KNOWN_PATTERNS, matchRoute } from '../router-match'

const keys = (list: { key: string }[]) => list.map((d) => d.key)
const DEFAULT_ORDER = keys([...DESTINATIONS])

describe('readNavPrefs', () => {
  it('starts from the default order with nothing saved', () => {
    const { shown, hidden } = arrange(readNavPrefs(undefined))
    expect(keys(shown)).toEqual(DEFAULT_ORDER)
    expect(hidden).toEqual([])
  })

  it.each([null, 'today', 7, [], { order: 'today', hidden: {} }, { order: [1, null], hidden: [{}] }])(
    'reads %j as nothing saved',
    (stored) => expect(readNavPrefs(stored)).toEqual(DEFAULT_NAV),
  )

  it('drops repeats, which would draw a destination twice', () => {
    expect(readNavPrefs({ order: ['log', 'log', 'today'] }).order).toEqual(['log', 'today'])
  })
})

describe('arrange', () => {
  it('puts a destination newer than the saved order last, not nowhere', () => {
    const order = DEFAULT_ORDER.filter((k) => k !== 'meds').reverse()
    expect(keys(arrange({ order, hidden: [] }).shown)).toEqual([...order, 'meds'])
  })

  it('ignores a saved destination this version does not have', () => {
    const { shown, hidden } = arrange({ order: ['gone', 'search'], hidden: ['gone'] })
    expect(shown[0].key).toBe('search')
    expect(shown).toHaveLength(DESTINATIONS.length)
    expect(hidden).toEqual([])
  })

  it('shows Today even when the saved list hides it', () => {
    const { shown, hidden } = arrange({ order: [], hidden: ['today', 'patterns'] })
    expect(keys(shown)).toContain('today')
    expect(keys(hidden)).toEqual(['patterns'])
  })

  it('keeps Settings out of the list, so nothing saved can move or hide it', () => {
    expect(DEFAULT_ORDER).not.toContain(SETTINGS.key)
    const { shown, hidden } = arrange({ order: ['settings'], hidden: ['settings'] })
    expect(keys([...shown, ...hidden])).not.toContain('settings')
  })

  it('fills the petal a hidden destination leaves with the next one', () => {
    const more = { key: 'more' }
    const { shown } = arrange({ order: [], hidden: ['symptoms'] })
    expect(keys(petalPlan(shown, more))).toEqual(['today', 'log', 'meds', 'timeline', 'search', 'summary', 'more'])
  })
})

describe('moveDestination', () => {
  it('swaps with the neighbour and stops at either end', () => {
    const moved = moveDestination(DEFAULT_NAV, 'today', 1)
    expect(keys(arrange(moved).shown).slice(0, 2)).toEqual(['log', 'today'])
    expect(moveDestination(DEFAULT_NAV, 'today', -1)).toBe(DEFAULT_NAV)
    expect(moveDestination(DEFAULT_NAV, 'inbox', 1)).toBe(DEFAULT_NAV)
  })

  it('steps over a hidden destination and keeps it hidden', () => {
    const prefs = { order: [], hidden: ['meds'] }
    const moved = moveDestination(prefs, 'symptoms', -1)
    expect(keys(arrange(moved).shown).slice(0, 3)).toEqual(['today', 'symptoms', 'log'])
    expect(keys(arrange(moved).hidden)).toEqual(['meds'])
  })

  it('does not move a hidden destination', () => {
    const prefs = { order: [], hidden: ['meds'] }
    expect(moveDestination(prefs, 'meds', -1)).toBe(prefs)
  })
})

describe('setDestinationHidden', () => {
  it('hides and shows, and refuses to hide Today', () => {
    const hidden = setDestinationHidden(DEFAULT_NAV, 'patterns', true)
    expect(keys(arrange(hidden).hidden)).toEqual(['patterns'])
    expect(arrange(setDestinationHidden(hidden, 'patterns', false)).hidden).toEqual([])
    expect(setDestinationHidden(DEFAULT_NAV, 'today', true)).toBe(DEFAULT_NAV)
  })
})

describe('routes', () => {
  const all = [...DESTINATIONS, SETTINGS, ...personDestinations('ab12')]

  it('sends every destination to a real screen that is marked as its own', () => {
    for (const d of all) {
      if (!d.href) continue
      const { path } = matchRoute(d.href)
      if (d.href !== '#/') expect(path, d.href).not.toBe('/')
      expect(destinationOf(path), d.href).toBe(d.key)
    }
  })

  it('names a destination for every screen except import and those shown before unlocking', () => {
    const none = KNOWN_PATTERNS.filter((p) => destinationOf(p) === undefined)
    expect(none).toEqual(['/onboard', '/unlock', '/s', '/s/:frag', '/import'])
  })
})
