// What the page needs of the model without loading it: its shape, and comparing
// two of its vectors.

/** The files of `meaning-manifest.json`, by path. */
export type ModelFiles = Record<string, Uint8Array>

export const DIMENSIONS = 384

/** The similarity of `query` to the closest of the passages packed in `vectors`. */
export function closest(query: Int8Array, vectors: Int8Array): number {
  const length = Math.sqrt(query.reduce((n, x) => n + x * x, 0))
  let best = -1
  for (let at = 0; at < vectors.length; at += DIMENSIONS) {
    let dot = 0
    let size = 0
    for (let i = 0; i < DIMENSIONS; i++) {
      const v = vectors[at + i]
      dot += query[i] * v
      size += v * v
    }
    best = Math.max(best, dot / (Math.sqrt(size) * length || 1))
  }
  return best
}
