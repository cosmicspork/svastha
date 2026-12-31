// An identity's object forgets what it no longer needs. The alarm is fifteen
// minutes out, so this runs it through a subclass, on the real object.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startRelay } from './relay.mjs'

const entry = `
import worker, { IdentityObject } from './index.js'
export default worker
export class Probed extends IdentityObject {
  constructor(ctx, env) { super(ctx, env); this.probe = ctx }
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/tidy') await this.alarm()
    else if (pathname !== '/stored') return super.fetch(request)
    const sql = this.probe.storage.sql
    const [table] = sql.exec("SELECT name FROM sqlite_master WHERE name = 'rows'")
    return Response.json(table ? [...sql.exec('SELECT kind FROM rows ORDER BY kind')].map((r) => r.kind) : null)
  }
}`

test('an object keeps what matters and otherwise empties itself', async () => {
  const { relay } = await startRelay({ entry, className: 'Probed' })
  try {
    const objects = await relay.getDurableObjectNamespace('IDENTITIES')
    const now = Math.floor(Date.now() / 1000)
    const op = async (object, op) => {
      const body = JSON.stringify(op)
      return (await object.fetch('https://identity/op', { method: 'POST', body })).json()
    }
    const tidy = async (object) => (await object.fetch('https://identity/tidy')).json()
    const stored = async (object) => (await object.fetch('https://identity/stored')).json()
    const remember = (signature, expires_at) => ({ Remember: { signature, expires_at, now } })

    const stranger = objects.get(objects.idFromName('stranger'))
    assert.equal(await op(stranger, remember('aa', now + 300)), true)
    assert.equal(await op(stranger, remember('aa', now + 300)), false)
    assert.deepEqual(await tidy(stranger), ['nonce'], 'still inside its window')
    await op(stranger, { Clear: { kind: 'nonce' } })
    await op(stranger, remember('aa', now - 1))
    assert.equal(await tidy(stranger), null)

    const member = objects.get(objects.idFromName('member'))
    await op(member, { Put: { kind: 'grantee', row: { id: 'bb', data: '{}', body: '' } } })
    await op(member, remember('aa', now + 300))
    assert.deepEqual(await tidy(member), ['grantee', 'nonce'])

    const poked = objects.get(objects.idFromName('poked'))
    await op(poked, { Poke: { event: 'blobs' } })
    assert.equal(await stored(poked), null)
  } finally {
    await relay.dispose()
  }
})
