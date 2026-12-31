import { expect, test } from 'bun:test'
import { ICONS } from './icons'

test.each(Object.entries(ICONS))('%s is drawable markup and nothing else', (_, body) => {
  // Icon.svelte writes these unescaped, so only shapes and their geometry.
  const tags = [...body.matchAll(/<\/?([a-z]+)/g)].map((m) => m[1])
  expect(tags.length).toBeGreaterThan(0)
  expect(tags.filter((tag) => !['path', 'circle', 'rect'].includes(tag))).toEqual([])
  const attributes = [...body.matchAll(/ ([\w-]+)=/g)].map((m) => m[1])
  const allowed = ['d', 'cx', 'cy', 'r', 'x', 'y', 'width', 'height', 'rx', 'transform', 'stroke-width']
  expect(attributes.filter((name) => !allowed.includes(name))).toEqual([])
  expect(body.replace(/<(path|circle|rect)( [\w-]+="[^"<>]*")+\/>/g, '')).toBe('')
})
