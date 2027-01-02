import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Glob } from 'bun'
import { DESKTOP, TABLET } from './breakpoints'

test('every width query in the package and the app is at a shared breakpoint', () => {
  const root = join(import.meta.dir, '..', '..')
  const files = ['packages/ui/*.css', 'packages/ui/svelte/*.svelte', 'web/src/**/*.svelte'].flatMap((pattern) => [
    ...new Glob(pattern).scanSync(root),
  ])
  expect(files.length).toBeGreaterThan(50)
  const allowed = [`min-width: ${TABLET}px`, `min-width: ${DESKTOP}px`, `max-width: ${TABLET - 0.02}px`]
  const other = files.flatMap((file) =>
    [...readFileSync(join(root, file), 'utf8').matchAll(/@media[^{]*?\(((?:min|max)-width:[^)]*)\)/g)]
      .filter((m) => !allowed.includes(m[1]))
      .map((m) => `${file}: ${m[1]}`),
  )
  // The pharmacy list folds its own columns, at the width they stop fitting.
  expect(other).toEqual(['web/src/components/PharmacyMedList.svelte: max-width: 40rem'])
})
