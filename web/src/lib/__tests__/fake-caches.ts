/** Cache Storage held in a Map: enough of it for ocr-cache.ts, matched by
 * pathname the way same-origin entries are. */
export function fakeCaches(): CacheStorage & { stored: Map<string, Map<string, Response>> } {
  const stored = new Map<string, Map<string, Response>>()
  const open = async (name: string) => {
    const entries = stored.get(name) ?? new Map<string, Response>()
    stored.set(name, entries)
    return {
      put: async (path: string, response: Response) => void entries.set(path, response),
      match: async (path: string) => entries.get(path)?.clone(),
    } as unknown as Cache
  }
  return {
    stored,
    open,
    has: async (name: string) => stored.has(name),
    delete: async (name: string) => stored.delete(name),
    keys: async () => [...stored.keys()],
  } as unknown as CacheStorage & { stored: Map<string, Map<string, Response>> }
}
