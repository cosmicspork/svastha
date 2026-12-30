// The recognizer's files, kept for offline reading.
//
// The page fills this cache and the service worker only reads it. The page is
// where each file is hashed against the manifest (ocr-assets.ts), so filling it
// from there means only verified bytes are ever stored, and a device that never
// switched reading on stores nothing. A worker that cached whatever passed
// through it would promise neither.
//
// Shared by both sides, so this imports nothing.

export const OCR_PATH = '/ocr/'
export const OCR_MANIFEST_PATH = `${OCR_PATH}manifest.json`

const CACHE_PREFIX = 'svastha-ocr-'

const cacheName = (revision: string) => `${CACHE_PREFIX}${revision}`

/** Fetch options for bytes about to be verified: past this cache, and past an
 * HTTP cache that may still hold the last release's file. */
export const FROM_NETWORK: RequestInit = { cache: 'no-cache' }

/** Store one revision's verified files, replacing any other revision's. The
 * manifest goes in last, and {@link hasCached} looks for it, so an interrupted
 * write never counts as a complete set. */
export async function storeVerified(
  caches: CacheStorage,
  revision: string,
  files: { path: string; bytes: Uint8Array }[],
  manifest: string,
): Promise<void> {
  const cache = await caches.open(cacheName(revision))
  for (const file of files) {
    await cache.put(`${OCR_PATH}${file.path}`, new Response(file.bytes as BodyInit, { headers: headersFor(file.path) }))
  }
  await cache.put(OCR_MANIFEST_PATH, new Response(manifest, { headers: headersFor('manifest.json') }))
  await dropCached(caches, revision)
}

/** A worker script is refused without a script content type. */
function headersFor(path: string): HeadersInit {
  if (path.endsWith('.js')) return { 'Content-Type': 'text/javascript' }
  if (path.endsWith('.json')) return { 'Content-Type': 'application/json' }
  return { 'Content-Type': 'application/octet-stream' }
}

/** Delete every stored revision, or every one but `keep`. */
export async function dropCached(caches: CacheStorage, keep?: string): Promise<void> {
  for (const name of await caches.keys()) {
    if (name.startsWith(CACHE_PREFIX) && name !== (keep && cacheName(keep))) await caches.delete(name)
  }
}

export async function hasCached(caches: CacheStorage, revision: string): Promise<boolean> {
  if (!(await caches.has(cacheName(revision)))) return false
  return (await (await caches.open(cacheName(revision))).match(OCR_MANIFEST_PATH)) !== undefined
}

/** Whether the service worker should answer this request itself. */
export function isOcrRequest(request: Request, origin: string): boolean {
  const url = new URL(request.url)
  return (
    request.method === 'GET' &&
    url.origin === origin &&
    url.pathname.startsWith(OCR_PATH) &&
    request.cache !== FROM_NETWORK.cache
  )
}

/**
 * The service worker's answer for the recognizer's files.
 *
 * The manifest comes from the network when there is one, because comparing it
 * with the revision this device verified is how a changed file set is noticed;
 * offline, the stored copy says what the stored files are. Everything else
 * comes from the cache first, so what runs is what was verified.
 */
export async function respondOcr(
  request: Request,
  caches: CacheStorage,
  fetcher: (request: Request) => Promise<Response>,
): Promise<Response> {
  const { pathname } = new URL(request.url)
  const stored = async () => {
    for (const name of await caches.keys()) {
      if (!name.startsWith(CACHE_PREFIX)) continue
      const hit = await (await caches.open(name)).match(pathname)
      if (hit) return hit
    }
    return undefined
  }

  if (pathname !== OCR_MANIFEST_PATH) return (await stored()) ?? fetcher(request)
  try {
    return await fetcher(request)
  } catch (err) {
    const hit = await stored()
    if (hit) return hit
    throw err
  }
}
