import { beforeEach, describe, expect, it } from 'vitest'
import { deleteDb } from '../db'
import {
  accessFrom,
  admits,
  currentStatement,
  ownRoles,
  stateRole,
  withList,
  type RoleStatement,
} from '../roles'

const OWNER = 'a'.repeat(64)
const HELPER = 'b'.repeat(64)

function statement(over: Partial<RoleStatement> = {}): RoleStatement {
  return {
    id: '1'.repeat(64),
    author: OWNER,
    signature: 's',
    grantee: HELPER,
    role: 'viewer',
    categories: ['vital', 'med'],
    open: true,
    issued_at: 100,
    ...over,
  }
}

const bp = { kind: 'observation', code: { system: 'http://loinc.org', code: '8480-6' } } as const
const mood = { kind: 'observation', code: { system: 'urn:svastha:codes', code: 'mood' } } as const

describe('currentStatement', () => {
  it('takes the latest one the owner signed about that person', () => {
    const first = statement()
    const second = statement({ id: '2'.repeat(64), categories: ['vital'], issued_at: 200 })
    const other = statement({ id: '3'.repeat(64), grantee: 'c'.repeat(64), issued_at: 300 })
    expect(currentStatement([second, other, first], OWNER, HELPER)).toBe(second)
  })

  it('ignores a statement signed by anyone but the owner, however recent', () => {
    const real = statement()
    const forged = statement({ id: 'f'.repeat(64), author: HELPER, role: 'co_manager', issued_at: 999 })
    expect(currentStatement([real, forged], OWNER, HELPER)).toBe(real)
  })

  it('breaks a tie the same way whatever the order', () => {
    const a = statement({ id: '1'.repeat(64) })
    const b = statement({ id: '2'.repeat(64), open: false })
    expect(currentStatement([a, b], OWNER, HELPER)).toBe(b)
    expect(currentStatement([b, a], OWNER, HELPER)).toBe(b)
  })
})

describe('accessFrom', () => {
  it('reads a grant from before roles as a viewer of everything', () => {
    expect(accessFrom(undefined)).toEqual({ role: 'viewer', categories: null, open: true })
  })

  it('treats a role this build does not know as a viewer, in the stated categories', () => {
    expect(accessFrom(statement({ role: 'auditor' }))).toEqual({
      role: 'viewer',
      categories: ['vital', 'med'],
      open: true,
    })
  })

  it('drops a category this build does not know', () => {
    expect(accessFrom(statement({ categories: ['vital', 'genome'] })).categories).toEqual(['vital'])
  })
})

describe('admits', () => {
  it('admits only the named categories', () => {
    const access = accessFrom(statement())
    expect(admits(access, bp)).toBe(true)
    expect(admits(access, mood)).toBe(false)
    expect(admits(accessFrom(statement({ categories: ['mind'] })), mood)).toBe(true)
  })

  it('admits nothing for an empty list, and everything before roles', () => {
    expect(admits(accessFrom(statement({ categories: [] })), bp)).toBe(false)
    expect(admits(accessFrom(undefined), mood)).toBe(true)
  })
})

describe('stateRole', () => {
  beforeEach(deleteDb)

  let n = 0
  const identity = {
    ed25519_public_hex: OWNER,
    sign_role: (json: string) =>
      JSON.stringify({ ...JSON.parse(json), id: String(++n).padStart(64, '0'), author: OWNER, signature: 's' }),
  }
  const key = { seal: (b: Uint8Array) => b }
  const viewer = { grantee: HELPER, role: 'viewer', categories: ['vital'], open: true } as const

  it('stores the statement once the relay holds it', async () => {
    const put: string[] = []
    const made = await stateRole(
      { relay: { putBlob: async (id) => void put.push(id) }, identity, key, now: 50 },
      { ...viewer, categories: ['vital'] },
    )
    expect(put).toEqual([`role-${made.id}`])
    expect(await ownRoles()).toEqual([made])
  })

  it('keeps nothing when the relay refuses, so the screen never shows a role nobody can read', async () => {
    const relay = { putBlob: () => Promise.reject(new Error('offline')) }
    await expect(stateRole({ relay, identity, key }, { ...viewer, categories: ['vital'] })).rejects.toThrow('offline')
    expect(await ownRoles()).toEqual([])
  })

  it('outranks the statement before it even when this clock is behind', async () => {
    const relay = { putBlob: async () => {} }
    await stateRole({ relay, identity, key, now: 1000 }, { ...viewer, categories: ['vital', 'mind'] })
    const second = await stateRole({ relay, identity, key, now: 10 }, { ...viewer, categories: ['vital'] })
    expect(second.issued_at).toBe(1001)
    expect(currentStatement(await ownRoles(), OWNER, HELPER)).toEqual(second)
  })
})

describe('withList', () => {
  it('reads as a sentence', () => {
    expect(withList(['Vitals'])).toBe('Vitals')
    expect(withList(['Vitals', 'Meds'])).toBe('Vitals and Meds')
    expect(withList(['Vitals', 'Symptoms', 'Meds'])).toBe('Vitals, Symptoms and Meds')
  })
})
