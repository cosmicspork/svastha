import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { THEME_BG } from './theme'

const read = (file: string) => readFileSync(join(import.meta.dir, file), 'utf8')
const tokens = read('tokens.css')

/** Each colour token written as `light-dark(#light, #dark)`. */
const colours = new Map(
  [...tokens.matchAll(/--([\w-]+):\s*light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)/gi)].map((m) => [
    m[1],
    { light: m[2], dark: m[3] },
  ]),
)

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

test('the contrast formula agrees with the known extremes', () => {
  expect(contrast('#000000', '#ffffff')).toBeCloseTo(21)
  expect(contrast('#777777', '#777777')).toBeCloseTo(1)
})

test('the browser-chrome colours are the page background', () => {
  expect(colours.get('bg')).toEqual({
    light: THEME_BG.light.toLowerCase(),
    dark: THEME_BG.dark.toLowerCase(),
  })
})

describe.each(['light', 'dark'] as const)('%s palette', (scheme) => {
  const ratio = (ink: string, ground: string) =>
    contrast(colours.get(ink)![scheme], colours.get(ground)![scheme])

  // WCAG 1.4.3: 4.5:1 for text.
  test.each([
    ['text', 'bg'],
    ['text', 'surface'],
    ['muted', 'bg'],
    ['muted', 'surface'],
    ['action-ink', 'bg'],
    ['action-ink', 'surface'],
    ['action-ink', 'action-muted'],
    ['on-action', 'action'],
    ['flare-ink', 'bg'],
    ['flare-ink', 'surface'],
    ['flare-ink', 'flare-muted'],
    ['text', 'person-a-muted'],
    ['text', 'person-b-muted'],
    ['text', 'person-c-muted'],
    ['text', 'person-d-muted'],
    ['text', 'person-e-muted'],
  ])('--%s reads on --%s', (ink, ground) => {
    expect(ratio(ink, ground)).toBeGreaterThanOrEqual(4.5)
  })

  // WCAG 1.4.11: 3:1 for the edge of a control and for a meaningful graphic.
  test.each([
    ['border-strong', 'bg'],
    ['border-strong', 'surface'],
    ['person-c', 'bg'],
    ['person-d', 'bg'],
    ['person-e', 'bg'],
  ])('--%s stands out on --%s', (edge, ground) => {
    expect(ratio(edge, ground)).toBeGreaterThanOrEqual(3)
  })
})

test('every custom property the base styles use is defined', () => {
  const defined = new Set([...tokens.matchAll(/(--[\w-]+):/g)].map((m) => m[1]))
  const used = [...read('base.css').matchAll(/var\((--[\w-]+)/g)].map((m) => m[1])
  expect(used.length).toBeGreaterThan(0)
  expect(used.filter((name) => !defined.has(name))).toEqual([])
})

test('fonts.css names files that are here, and leaves none unused', () => {
  const named = [...read('fonts.css').matchAll(/url\('\.\/(fonts\/[^']+)'\)/g)].map((m) => m[1])
  expect(named.filter((file) => !existsSync(join(import.meta.dir, file)))).toEqual([])
  const present = readdirSync(join(import.meta.dir, 'fonts')).filter((f) => f.endsWith('.woff2'))
  expect(new Set(named)).toEqual(new Set(present.map((f) => `fonts/${f}`)))
})

test('fonts.css loads nothing from another origin', () => {
  expect(read('fonts.css')).not.toMatch(/url\(\s*['"]?(https?:|\/\/)/i)
})

test('each font token names a face fonts.css provides', () => {
  const faces = new Set([...read('fonts.css').matchAll(/font-family: '([^']+)'/g)].map((m) => m[1]))
  const first = [...tokens.matchAll(/--font-\w+: '([^']+)'/g)].map((m) => m[1])
  expect(first).toHaveLength(3)
  expect(first.filter((face) => !faces.has(face))).toEqual([])
})
