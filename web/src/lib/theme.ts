// Storage for the in-app theme preference. What a preference does to the page
// is @svastha/ui's (packages/ui/theme.ts).
import { applyTheme, type ThemePref } from '@svastha/ui'
import { device } from './db'

export { applyTheme, type ThemePref }

const PREFS_KEY = 'theme'

export async function loadTheme(): Promise<ThemePref> {
  const stored = await device.get<ThemePref>('prefs', PREFS_KEY)
  return stored ?? 'system'
}

export async function setTheme(pref: ThemePref): Promise<void> {
  await device.put('prefs', pref, PREFS_KEY)
  applyTheme(pref)
}
