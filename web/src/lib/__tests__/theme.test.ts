import { beforeEach, describe, expect, it } from 'vitest'
import { deleteDb, put } from '../db'
import { loadTheme, type ThemePref } from '../theme'

// Same rationale as db.test.ts: close and clear the memoized connection so
// each test starts from an empty `prefs` store.
beforeEach(deleteDb)

// Only the stored preference is covered here; packages/ui/theme.test.ts covers
// what applyTheme does to the page.
describe('loadTheme', () => {
  it('defaults to system when no preference is stored', async () => {
    expect(await loadTheme()).toBe('system')
  })

  it('round-trips a stored preference', async () => {
    await put('prefs', 'dark' satisfies ThemePref, 'theme')
    expect(await loadTheme()).toBe('dark')
  })
})
