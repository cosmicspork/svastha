import { beforeEach, describe, expect, it } from 'vitest'
import { deleteDb, get } from '../db'
import {
  buildOutgoing,
  granteesToReKey,
  enrollGrantee,
  changeRole,
  closeRole,
  getGrantMeta,
  putGrantMeta,
  removeGrantMeta,
  HOUSEHOLD_PREFIXES,
  type GrantMeta,
  type EnrollRelay,
} from '../grants'
import { accessFrom, currentStatement, ownRoles, type RoleDeps } from '../roles'
import type { SealingIdentity, WrappableKeyring } from '../keyring'

beforeEach(async () => {
  await deleteDb()
})

const OWNER_ED = 'a'.repeat(64)
const OWNER_X = 'b'.repeat(64)
const GRANTEE_ED = 'c'.repeat(64)
const GRANTEE_X = 'd'.repeat(64)

function meta(overrides: Partial<GrantMeta> = {}): GrantMeta {
  return {
    ed: GRANTEE_ED,
    x25519: GRANTEE_X,
    label: 'Bailey',
    kind: 'household',
    prefixes: [...HOUSEHOLD_PREFIXES],
    issuedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

describe('buildOutgoing', () => {
  it('resolves each grantee against local metadata, flagging legacy edges', () => {
    const known = meta()
    const legacyEd = 'e'.repeat(64)
    const out = buildOutgoing([GRANTEE_ED, legacyEd], { [GRANTEE_ED]: known })

    const byEd = Object.fromEntries(out.map((g) => [g.ed, g]))
    expect(byEd[GRANTEE_ED]).toMatchObject({
      label: 'Bailey',
      kind: 'household',
      prefixes: HOUSEHOLD_PREFIXES,
      legacy: false,
    })
    expect(byEd[legacyEd]).toMatchObject({ label: '', prefixes: [], legacy: true })
  })

  it('keeps a grant issued to a processing node, so it can still be revoked', () => {
    const node = meta({ label: 'Home node', kind: 'node', prefixes: ['ev-', 'att-', 'doc-', 'cur-'] })
    expect(buildOutgoing([node.ed], { [node.ed]: node })).toEqual([
      {
        ed: node.ed,
        label: 'Home node',
        kind: 'node',
        prefixes: ['ev-', 'att-', 'doc-', 'cur-'],
        expiresAt: undefined,
        legacy: false,
        access: { role: 'viewer', categories: null, open: true },
        changeable: false,
      },
    ])
    expect(granteesToReKey({ [node.ed]: node }, null).map((g) => g.ed)).toEqual([node.ed])
  })

  it('sorts by label then ed for a stable render', () => {
    const a = meta({ ed: 'a'.repeat(64), label: 'Zoe' })
    const b = meta({ ed: 'b'.repeat(64), label: 'Amy' })
    const out = buildOutgoing([a.ed, b.ed], { [a.ed]: a, [b.ed]: b })
    expect(out.map((g) => g.label)).toEqual(['Amy', 'Zoe'])
  })
})

describe('granteesToReKey', () => {
  it('returns every known grantee minus the revoked one', () => {
    const m = { [GRANTEE_ED]: meta(), ['f'.repeat(64)]: meta({ ed: 'f'.repeat(64), label: 'Node' }) }
    expect(granteesToReKey(m, GRANTEE_ED).map((g) => g.ed)).toEqual(['f'.repeat(64)])
    expect(granteesToReKey(m, null)).toHaveLength(2)
  })
})

describe('grant metadata store', () => {
  it('round-trips and removes', async () => {
    await putGrantMeta(meta())
    expect((await getGrantMeta())[GRANTEE_ED].label).toBe('Bailey')
    await removeGrantMeta(GRANTEE_ED)
    expect(await getGrantMeta()).toEqual({})
  })
})

let signed = 0
beforeEach(() => void (signed = 0))

function fakeIdentity(): SealingIdentity & RoleDeps['identity'] {
  return {
    ed25519_public_hex: OWNER_ED,
    x25519_public_hex: OWNER_X,
    seal_message: (_r, kind) => JSON.stringify({ kind }),
    sign_role: (json) =>
      JSON.stringify({ ...JSON.parse(json), id: `s${++signed}`, author: OWNER_ED, signature: 'x' }),
  }
}

function fakeKeyring(): WrappableKeyring {
  return {
    to_bytes: () => new Uint8Array([1]),
    rotate: () => fakeKeyring(),
    wrap_for_grantee: () => ({ to_bytes: () => new Uint8Array([2]) }),
  }
}

function fakeRelay(): EnrollRelay & {
  grants: { ed: string; scope?: { prefixes?: string[]; expires_at?: number } }[]
  mail: string[]
  order: string[]
} {
  const grants: { ed: string; scope?: { prefixes?: string[]; expires_at?: number } }[] = []
  const mail: string[] = []
  const order: string[] = []
  return {
    grants,
    mail,
    order,
    async putBlob(id) {
      order.push(id)
    },
    async putGrant(ed, scope) {
      order.push('grant')
      grants.push({ ed, scope })
    },
    async listGrants() {
      return grants.map((g) => g.ed)
    },
    async putMailbox(to) {
      mail.push(to)
    },
  }
}

describe('enrollGrantee', () => {
  it('issues a scoped household grant, deposits a handoff, and records the grant', async () => {
    const relay = fakeRelay()
    await enrollGrantee({
      relay,
      identity: fakeIdentity(),
      key: { seal: (b) => b },
      keyring: fakeKeyring(),
      ownerLabel: 'Alex',
      grantee: { ed: GRANTEE_ED, x25519: GRANTEE_X, label: 'Bailey', role: 'viewer', categories: ['vital'] },
      now: 1000,
    })

    expect(relay.grants).toEqual([
      { ed: GRANTEE_ED, scope: { prefixes: HOUSEHOLD_PREFIXES, expires_at: undefined } },
    ])
    expect(relay.mail).toEqual([GRANTEE_ED])
    // Never a grant without its role: that reads as the whole record.
    expect(relay.order).toEqual(['role-s1', 'grant'])

    const stored = (await getGrantMeta())[GRANTEE_ED]
    expect(stored).toMatchObject({ kind: 'household', prefixes: HOUSEHOLD_PREFIXES, label: 'Bailey' })
  })
})

describe('changeRole', () => {
  const deps = () => ({ relay: fakeRelay(), identity: fakeIdentity(), key: { seal: (b: Uint8Array) => b }, takeIn: async () => [] })
  const access = async () => accessFrom(currentStatement(await ownRoles(), OWNER_ED, GRANTEE_ED))

  it('lets a grant from before roles fetch its statement, keeping its expiry', async () => {
    await putGrantMeta(meta({ prefixes: ['ev-', 'att-'], expiresAt: 42 }))
    const d = deps()
    await changeRole(d, GRANTEE_ED, 'viewer', ['med'])
    expect(d.relay.grants).toEqual([
      { ed: GRANTEE_ED, scope: { prefixes: HOUSEHOLD_PREFIXES, expires_at: 42 } },
    ])
    expect((await getGrantMeta())[GRANTEE_ED].prefixes).toContain('role-')
    expect(await access()).toMatchObject({ categories: ['med'], open: true })
  })

  it('leaves a grant that can already fetch it alone', async () => {
    await putGrantMeta(meta())
    const d = deps()
    await changeRole(d, GRANTEE_ED, 'viewer', ['med'])
    expect(d.relay.order).toEqual(['role-s1'])
  })

  it('refuses a grant whose terms this device does not know, rather than replace them', async () => {
    const d = deps()
    await expect(changeRole(d, GRANTEE_ED, 'viewer', ['med'])).rejects.toThrow('the device you shared from')
    expect(d.relay.order).toEqual([])
  })

  it('makes no co-manager from a device that cannot give the grant its terms', async () => {
    await putGrantMeta(meta())
    const d = deps()
    await changeRole(d, GRANTEE_ED, 'viewer', ['med'])
    await removeGrantMeta(GRANTEE_ED)
    await expect(changeRole(d, GRANTEE_ED, 'co_manager', ['med'])).rejects.toThrow('the device you shared from')
    expect(d.relay.order).toEqual(['role-s1'])
  })

  it('closes an open role once, and says nothing about one that never was', async () => {
    const d = deps()
    await closeRole(d, GRANTEE_ED)
    expect(d.relay.order).toEqual([])
    await putGrantMeta(meta())
    await changeRole(d, GRANTEE_ED, 'viewer', ['med'])
    await closeRole(d, GRANTEE_ED)
    await closeRole(d, GRANTEE_ED)
    expect(d.relay.order).toEqual(['role-s1', 'role-s2'])
    expect(await access()).toMatchObject({ categories: [], open: false })
  })
})
