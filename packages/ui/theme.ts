// The in-app theme preference, layered on top of tokens.css's OS-driven
// light-dark(): 'system' leaves color-scheme resolution to the OS (no
// data-theme attribute), while 'light'/'dark' pin it via the attribute
// selectors there. Where the preference is stored is the app's business.

export type ThemePref = 'light' | 'dark' | 'system'

/** tokens.css's --bg for each palette, held equal to it by tokens.test.ts.
 * Written into the theme-color metas below, standing in for whichever side of
 * light-dark() the OS would otherwise have picked. */
export const THEME_BG = { light: '#F2F5F1', dark: '#161D1A' } as const

/** Sets/removes `data-theme` on the root, and forces both `<meta
 * name="theme-color">` tags (one per prefers-color-scheme media attr, in the
 * page's index.html) to agree with the override — those media attrs otherwise
 * ignore the app-level pref and keep following the OS regardless. */
export function applyTheme(pref: ThemePref, doc: Document = document): void {
  const root = doc.documentElement
  if (pref === 'system') {
    root.removeAttribute('data-theme')
  } else {
    root.setAttribute('data-theme', pref)
  }

  const forced = pref === 'system' ? null : THEME_BG[pref]
  for (const scheme of ['light', 'dark'] as const) {
    const meta = doc.querySelector<HTMLMetaElement>(
      `meta[name="theme-color"][media="(prefers-color-scheme: ${scheme})"]`,
    )
    if (meta) meta.content = forced ?? THEME_BG[scheme]
  }
}
