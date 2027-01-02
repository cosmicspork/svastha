// Pure ordering for the Log sheet's kinds and the navigation — no DOM, no db, so it's cheap to unit
// test independent of IndexedDB.

/** Sort `items` by descending usage, most-used first, with the array's
 * original order as the tiebreak (a stable sort). Counts are bucketed into
 * powers of two (`floor(log2(count + 1))`) before comparing, not compared
 * directly — that bucketing IS the hysteresis: two counts in the same bucket
 * (e.g. 8 and 12) are "equally used" and keep their default order, so small
 * day-to-day count drifts don't reshuffle the sheet. Only a decisive change
 * (crossing a bucket boundary) reorders. */
export function orderByFrequency<T>(items: T[], countOf: (item: T) => number): T[] {
  const bucket = (item: T) => Math.floor(Math.log2(countOf(item) + 1))
  return items
    .map((item, index) => ({ item, index, bucket: bucket(item) }))
    .sort((a, b) => b.bucket - a.bucket || a.index - b.index)
    .map((entry) => entry.item)
}

/** Prefs keys for the Log sheet's manual order (named for the petals the kinds
 * once were): `BLOOM_ORDER_PREF` holds the saved
 * array of kind strings, `BLOOM_ORDER_ON_PREF` whether it's in effect. Kept
 * separate so switching back to Automatic hides the hand-built order instead
 * of erasing it. */
export const BLOOM_ORDER_PREF = 'bloom-order'
export const BLOOM_ORDER_ON_PREF = 'bloom-order-on'

/** Reorder `items` to follow `storedKinds` (a saved manual order). Kinds the
 * stored list doesn't know — added in a release after the order was saved —
 * append after it in their default relative order rather than vanishing;
 * stored kinds that no longer exist are ignored. */
export function applyStoredOrder<T>(
  items: T[],
  storedKinds: string[],
  kindOf: (item: T) => string,
): T[] {
  const rank = new Map(storedKinds.map((kind, i) => [kind, i]))
  return items
    .map((item, index) => ({ item, rank: rank.get(kindOf(item)) ?? storedKinds.length + index }))
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => entry.item)
}
