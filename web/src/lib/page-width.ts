// The pages laid out in columns on a tablet or desktop. Any other page is a form
// or a single list and keeps to a reading width (see App.svelte).
const WIDE: ReadonlySet<string> = new Set([
  '/',
  '/timeline',
  '/summary',
  '/medications',
  '/symptoms',
  '/measure/:key',
  '/correlate',
  '/person/:ed',
  '/person/:ed/timeline',
  '/person/:ed/summary',
])

export const isWide = (pattern: string): boolean => WIDE.has(pattern)
