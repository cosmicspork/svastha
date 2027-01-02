// The service worker's half of switching records (see handoff.ts): it holds the
// device key in memory while the page reloads. Apart from sw.ts so that it can be
// tested without a worker.

/** How long a key is held if nobody comes back for it. */
export const KEEP_MS = 10_000

const held = new Map<string, { key: Uint8Array; drop: () => void }>()

/** Hold `key` until it is taken or {@link KEEP_MS} passes. The promise settles
 * then, for the worker to stay alive that long and no longer. */
export function keepKey(token: string, key: Uint8Array): Promise<void> {
  return new Promise((resolve) => {
    const drop = () => {
      clearTimeout(timer)
      held.delete(token)
      resolve()
    }
    const timer = setTimeout(drop, KEEP_MS)
    held.set(token, { key, drop })
  })
}

/** Give the key back, once. */
export function takeKey(token: string): Uint8Array | null {
  const found = held.get(token)
  found?.drop()
  return found?.key ?? null
}
