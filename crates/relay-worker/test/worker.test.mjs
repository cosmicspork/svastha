// What only the worker does: sockets, push, the schedule, and staying correct
// when requests arrive at once. Everything the container does too is covered by
// its own tests, run against this worker by `conformance.mjs`.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { credentials, identity, signedInit, startRelay } from './relay.mjs'

// Throwaway keys, the ones in crates/relay/tests/push.rs.
const VAPID = {
  SVASTHA_RELAY_VAPID_PRIVATE: 'sjv4NeMvW29SzUoKdsGBe-6WtsEbWdVUT5J3FYeMldE',
  SVASTHA_RELAY_VAPID_PUBLIC:
    'BJhLUo4OAO7Y7Px936fiImMVaijiJesff_zSPNGxmMRc5agit7K8Zruu6yMV8R9CUXlW4go1Jc4Uo6xdLT4X9sA',
  SVASTHA_RELAY_VAPID_SUBJECT: 'mailto:ops@example.com',
}
const KEYS = {
  p256dh: 'BAdliBhmaa-YV6rf7mVteItCQi3959IR_vBZehafaUK-tTEdcTXVLq46D7LE_JTOr0_TwB8iWEUJcpXQTkND0I4',
  auth: 'Pv7LHGsXde6X2LKoAVe4yw',
}

const pushed = []
let relay, url

before(async () => {
  ;({ relay, url } = await startRelay({
    bindings: VAPID,
    outboundService: async (request) => {
      pushed.push({
        url: request.url,
        headers: Object.fromEntries(request.headers),
        body: Buffer.from(await request.arrayBuffer()),
      })
      return new Response(null, { status: request.url.includes('gone') ? 410 : 201 })
    },
  }))
})
after(() => relay.dispose())

const call = (signer, method, path, body, timestamp) =>
  fetch(url + path, signedInit(signer, method, path, body, timestamp))

async function until(what, check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail(`timed out waiting for ${what}`)
}

/** Open a poke socket the way the app does. Resolves null if it is refused. */
function openSocket(signer, timestamp) {
  const { key, timestamp: at, signature } = credentials(signer, 'GET', '/v0/events', '', timestamp)
  const protocols = ['svastha.v0', `svastha-auth.${key}.${at}.${signature}`]
  const socket = new WebSocket(url.replace('http', 'ws') + '/v0/events', protocols)
  const messages = []
  socket.onmessage = (event) => messages.push(event.data)
  return new Promise((resolve) => {
    socket.onopen = () => resolve({ socket, messages })
    socket.onerror = () => resolve(null)
  })
}

test('the contract version is the one in the spec', async () => {
  const vectors = new URL('../../../spec/vectors/relay-auth.json', import.meta.url)
  const info = await (await fetch(`${url}/v0/info`)).json()
  assert.equal(info.contract_version, JSON.parse(readFileSync(vectors)).contract_version)
})

test('an id that is not one is refused', async () => {
  const alice = identity()
  for (const [id, status] of [['a%2fb', 400], ['a%20b', 400], ['%2e%2e', 404]]) {
    const response = await call(alice, 'PUT', `/v0/blobs/${id}`, 'sealed')
    assert.equal(response.status, status, id)
  }
  const bucket = await relay.getR2Bucket('BUCKET')
  assert.deepEqual((await bucket.list({ prefix: `b/${alice.hex}/` })).objects, [])
})

test('of many copies of one write arriving at once, one is accepted', async () => {
  const alice = identity()
  const init = signedInit(alice, 'PUT', '/v0/blobs/rec1', 'sealed')
  const copies = Array.from({ length: 30 }, () => fetch(`${url}/v0/blobs/rec1`, init))
  const statuses = (await Promise.all(copies)).map((response) => response.status)
  assert.equal(statuses.filter((status) => status === 204).length, 1)
  assert.equal(statuses.filter((status) => status === 401).length, 29)
})

test('a socket hears its own vault and nobody else’s', async () => {
  const [alice, bob] = [identity(), identity()]
  const [first, second, other] = await Promise.all([alice, alice, bob].map((s) => openSocket(s)))
  assert.equal(first.socket.protocol, 'svastha.v0')

  first.socket.send('ping')
  await until('the pong', () => first.messages.includes('pong'))

  assert.equal((await call(alice, 'PUT', '/v0/blobs/rec1', 'sealed')).status, 204)
  await until('both pokes', () => first.messages.length === 2 && second.messages.length === 1)
  assert.equal(first.messages[1], second.messages[0])
  assert.deepEqual(other.messages, [])
  for (const { socket } of [first, second, other]) socket.close()
})

test('a socket needs a fresh, genuine signature', async () => {
  const alice = identity()
  assert.equal(await openSocket(alice, Math.floor(Date.now() / 1000) - 3600), null)
  assert.equal(await openSocket({ ...alice, hex: identity().hex }), null)
  const plain = await call(alice, 'GET', '/v0/events')
  assert.equal(plain.status, 426)
})

test('push reaches a closed app once, and forgets a dead subscription', async () => {
  const alice = identity()
  for (const name of ['phone', 'gone']) {
    const body = JSON.stringify({ endpoint: `https://push.example.com/${name}`, keys: KEYS })
    assert.equal((await call(alice, 'PUT', '/v0/push', body)).status, 204)
  }
  for (const id of ['a', 'b', 'c']) await call(alice, 'PUT', `/v0/blobs/${id}`, 'sealed')
  await until('both pushes', () => pushed.length >= 2)
  const [push] = pushed.filter(({ url }) => url.endsWith('/phone'))
  assert.equal(push.headers['content-encoding'], 'aes128gcm')
  assert.match(push.headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/)
  assert.ok(!push.body.includes('svastha'))

  // Past the collapse window the next write pushes again, to the live one only.
  await new Promise((resolve) => setTimeout(resolve, 6000))
  assert.equal(pushed.length, 2)
  await call(alice, 'PUT', '/v0/blobs/d', 'sealed')
  await until('the next push', () => pushed.length === 3)
  assert.ok(pushed[2].url.endsWith('/phone'))
})

test('half a push configuration is refused', async () => {
  const { SVASTHA_RELAY_VAPID_PUBLIC: _, ...bindings } = VAPID
  const half = await startRelay({ bindings })
  try {
    assert.equal((await fetch(`${half.url}/v0/info`)).status, 500)
  } finally {
    await half.relay.dispose()
  }
})

test('the schedule buries lapsed shares and drops old tombstones', async () => {
  const bucket = await relay.getR2Bucket('BUCKET')
  const owner = identity().hex
  const now = Math.floor(Date.now() / 1000)
  const meta = (expires, ended) => ({
    customMetadata: { owner, created: '1', expires: String(expires), ...ended },
  })
  await bucket.put('s/live', 'sealed', meta(now + 1000))
  await bucket.put('s/lapsed', 'sealed', meta(now - 10))
  await bucket.put(`o/${owner}/lapsed`, '', meta(now - 10))
  await bucket.put('s/old', '', meta(2, { reason: 'expired', ended: '2' }))
  await bucket.put('s/broken', 'sealed')

  const worker = await relay.getWorker()
  await worker.scheduled({ cron: '17 3 * * *' })

  await until('the old tombstone to go', async () => (await bucket.head('s/old')) === null)
  assert.equal(await (await bucket.get('s/live')).text(), 'sealed')
  const lapsed = await bucket.get('s/lapsed')
  assert.equal(lapsed.size, 0)
  assert.equal(lapsed.customMetadata.reason, 'expired')
  assert.equal(await bucket.head(`o/${owner}/lapsed`), null)
})

test('an update racing a revocation never reopens the share', async () => {
  const alice = identity()
  for (let round = 0; round < 10; round++) {
    const path = `/v0/share/race-${String(round).padStart(20, '0')}`
    assert.equal((await call(alice, 'PUT', path, 'first')).status, 204)
    const [revoked] = await Promise.all([
      call(alice, 'DELETE', path),
      ...['a', 'b', 'c'].map((body) => call(alice, 'PUT', path, body)),
    ])
    // The relay may give up on a share that keeps changing, and says so.
    if (revoked.status !== 204) assert.equal((await call(alice, 'DELETE', path, 'x')).status, 204)
    assert.equal((await fetch(url + path)).status, 410)
    assert.equal((await call(alice, 'PUT', path, 'late')).status, 410)
  }
  assert.deepEqual((await (await call(alice, 'GET', '/v0/shares')).json()).shares, [])
})

test('a listing longer than one R2 page is whole', async () => {
  const alice = identity()
  const bucket = await relay.getR2Bucket('BUCKET')
  const ids = Array.from({ length: 1005 }, (_, i) => `rec${String(i).padStart(4, '0')}`)
  await Promise.all(ids.map((id) => bucket.put(`b/${alice.hex}/${id}`, 'sealed')))
  const { ids: listed } = await (await call(alice, 'GET', '/v0/blobs')).json()
  assert.deepEqual(listed.sort(), ids)

  // The app asks for 1,000 bodies at a time. The free plan could not read them.
  const pages = []
  for (let cursor = ''; cursor !== null; ) {
    const page = await call(alice, 'GET', `/v0/blobs?include=body&limit=1000${cursor}`)
    assert.equal(page.status, 200)
    // Each frame: a 2-byte length, the id, a 4-byte length, "sealed".
    pages.push((await page.arrayBuffer()).byteLength / (2 + 7 + 4 + 6))
    const next = page.headers.get('svastha-next')
    cursor = next && `&cursor=${next}`
  }
  assert.deepEqual(pages, [500, 500, 5])
})
