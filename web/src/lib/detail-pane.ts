// Which item a list shows open, worked out without runes so it can be tested.
// The reactive holder is ./detail-pane.svelte.ts.

/** The one item a wide list shows beside it: the last one picked that is still
 * listed (a filter can take it away), else the first. */
export function paneItem(opened: string[], listed: string[]): string | null {
  const still = new Set(listed)
  return opened.findLast((key) => still.has(key)) ?? listed[0] ?? null
}

/** What is open after a row is pressed. On a phone rows open and close on their
 * own, so two can be compared; a wide list has one place to show an item. */
export function pressed(opened: string[], key: string, wide: boolean): string[] {
  if (wide) return [key]
  return opened.includes(key) ? opened.filter((k) => k !== key) : [...opened, key]
}
