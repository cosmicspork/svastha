/** A uniform index in [0, n) via rejection sampling over a Uint32, so there is
 * no modulo bias when n is not a power of two. */
export function uniformIndex(n: number): number {
  const limit = Math.floor(0x1_0000_0000 / n) * n
  const buf = new Uint32Array(1)
  let x: number
  do {
    crypto.getRandomValues(buf)
    x = buf[0]
  } while (x >= limit)
  return x % n
}
