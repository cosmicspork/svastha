// This device's navigation choices. Stores, so a change made in Settings shows
// in the navigation at once: it stays mounted across screens.
import { writable } from 'svelte/store'
import type { Side } from '@svastha/ui/bloom'
import { device } from './db'
import { DEFAULT_NAV, readNavPrefs, type NavPrefs } from './nav'

const DESTINATIONS_PREF = 'nav-destinations'
/** The name it had as the log button's side, so a saved choice carries over. */
const SIDE_PREF = 'fab-hand'

export const navPrefs = writable<NavPrefs>(DEFAULT_NAV)
export const navSide = writable<Side>('right')

export async function loadNavPrefs(): Promise<void> {
  navPrefs.set(readNavPrefs(await device.get('prefs', DESTINATIONS_PREF)))
  navSide.set((await device.get('prefs', SIDE_PREF)) === 'left' ? 'left' : 'right')
}

export async function saveNavPrefs(next: NavPrefs): Promise<void> {
  navPrefs.set(next)
  await device.put('prefs', next, DESTINATIONS_PREF)
}

export async function saveNavSide(side: Side): Promise<void> {
  navSide.set(side)
  await device.put('prefs', side, SIDE_PREF)
}
