import { describe, expect, it, vi } from 'vitest'
import { FROM_NETWORK, dropCached, hasCached, isOcrRequest, respondOcr, storeVerified } from '../ocr-cache'
import { fakeCaches } from './fake-caches'

const ORIGIN = 'https://app.example'
const bytes = (text: string) => new TextEncoder().encode(text)
const get = (path: string, init?: RequestInit) => new Request(`${ORIGIN}${path}`, init)
const offline = async () => {
  throw new TypeError('Failed to fetch')
}
const store = (caches: CacheStorage, revision: string, body = revision) =>
  storeVerified(caches, revision, [{ path: 'worker.min.js', bytes: bytes(body) }], `{"revision":"${revision}"}`)

describe('isOcrRequest', () => {
  it('claims this origin’s recognizer files and nothing else', () => {
    expect(isOcrRequest(get('/ocr/worker.min.js'), ORIGIN)).toBe(true)
    expect(isOcrRequest(get('/ocr/manifest.json'), ORIGIN)).toBe(true)
    expect(isOcrRequest(get('/index.html'), ORIGIN)).toBe(false)
    expect(isOcrRequest(get('/dict/ocr/loinc.json'), ORIGIN)).toBe(false)
    expect(isOcrRequest(get('/ocr/worker.min.js', { method: 'POST' }), ORIGIN)).toBe(false)
    expect(isOcrRequest(new Request('https://cdn.example/ocr/worker.min.js'), ORIGIN)).toBe(false)
  })

  // Answering a verification from the cache would check old bytes against a new
  // manifest, and re-enabling after a release could never succeed.
  it('leaves a verification download to the network', () => {
    expect(isOcrRequest(get('/ocr/worker.min.js', FROM_NETWORK), ORIGIN)).toBe(false)
  })
})

describe('respondOcr', () => {
  it('answers from the stored copy without the network', async () => {
    const caches = fakeCaches()
    await store(caches, 'rev-1')
    const response = await respondOcr(get('/ocr/worker.min.js'), caches, offline)
    expect(await response.text()).toBe('rev-1')
    expect(response.headers.get('Content-Type')).toBe('text/javascript')
  })

  it('runs what was verified even when the network now serves something else', async () => {
    const caches = fakeCaches()
    await store(caches, 'rev-1')
    const network = vi.fn(async () => new Response('swapped'))
    expect(await (await respondOcr(get('/ocr/worker.min.js'), caches, network)).text()).toBe('rev-1')
    expect(network).not.toHaveBeenCalled()
  })

  it('takes the manifest from the network while there is one, then from the copy', async () => {
    const caches = fakeCaches()
    await store(caches, 'rev-1')
    const newer = async () => new Response('{"revision":"rev-2"}')
    expect(await (await respondOcr(get('/ocr/manifest.json'), caches, newer)).json()).toEqual({ revision: 'rev-2' })
    expect(await (await respondOcr(get('/ocr/manifest.json'), caches, offline)).json()).toEqual({ revision: 'rev-1' })
  })

  it('stores nothing it passes through', async () => {
    const caches = fakeCaches()
    const network = async () => new Response('bytes')
    expect(await (await respondOcr(get('/ocr/worker.min.js'), caches, network)).text()).toBe('bytes')
    expect(caches.stored.size).toBe(0)
  })

  it('fails as the network does when nothing is stored', async () => {
    await expect(respondOcr(get('/ocr/manifest.json'), fakeCaches(), offline)).rejects.toThrow(TypeError)
    await expect(respondOcr(get('/ocr/worker.min.js'), fakeCaches(), offline)).rejects.toThrow(TypeError)
  })
})

describe('storeVerified', () => {
  it('replaces the previous revision and leaves other caches alone', async () => {
    const caches = fakeCaches()
    await caches.open('workbox-precache-v2')
    await store(caches, 'rev-1')
    await store(caches, 'rev-2')
    expect(await hasCached(caches, 'rev-1')).toBe(false)
    expect(await hasCached(caches, 'rev-2')).toBe(true)
    await dropCached(caches)
    expect(await caches.keys()).toEqual(['workbox-precache-v2'])
  })

  it('does not count an interrupted write as a copy', async () => {
    const caches = fakeCaches()
    const open = caches.open
    caches.open = async (name) => {
      const cache = await open(name)
      return {
        ...cache,
        put: async (path: string, response: Response) => {
          if (path.endsWith('manifest.json')) throw new DOMException('full', 'QuotaExceededError')
          return cache.put(path, response)
        },
      } as Cache
    }
    await expect(store(caches, 'rev-1')).rejects.toThrow('full')
    expect(await hasCached(caches, 'rev-1')).toBe(false)
  })
})
