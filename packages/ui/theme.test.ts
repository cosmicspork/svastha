import { describe, expect, test } from 'bun:test'
import { applyTheme, THEME_BG } from './theme'

/** Only what applyTheme touches: the root's attributes and the two metas. */
function page({ metas = true } = {}) {
  const attrs = new Map<string, string>([['lang', 'en']])
  const content = { light: 'unset', dark: 'unset' }
  const doc = {
    documentElement: {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
    },
    querySelector: (selector: string) => {
      const scheme = /prefers-color-scheme: (light|dark)/.exec(selector)?.[1] as 'light' | 'dark'
      if (!metas) return null
      return {
        set content(v: string) {
          content[scheme] = v
        },
      }
    },
  }
  return { doc: doc as unknown as Document, attrs, content }
}

describe('applyTheme', () => {
  test('a chosen theme pins the root and both browser-chrome colours', () => {
    const { doc, attrs, content } = page()
    applyTheme('dark', doc)
    expect(attrs.get('data-theme')).toBe('dark')
    expect(content).toEqual({ light: THEME_BG.dark, dark: THEME_BG.dark })
    applyTheme('light', doc)
    expect(attrs.get('data-theme')).toBe('light')
    expect(content).toEqual({ light: THEME_BG.light, dark: THEME_BG.light })
  })

  test('system hands both back to the OS and leaves other attributes alone', () => {
    const { doc, attrs, content } = page()
    applyTheme('dark', doc)
    applyTheme('system', doc)
    expect([...attrs]).toEqual([['lang', 'en']])
    expect(content).toEqual({ light: THEME_BG.light, dark: THEME_BG.dark })
  })

  test('a page without the metas is still themed', () => {
    const { doc, attrs } = page({ metas: false })
    applyTheme('dark', doc)
    expect(attrs.get('data-theme')).toBe('dark')
  })
})
