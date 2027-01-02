import { beforeEach, describe, expect, it } from 'vitest'
import { get as storeGet } from 'svelte/store'
import { del, deleteDb, put } from '../db'
import {
  classifyMailboxItem,
  configureMailbox,
  teardownMailbox,
  pullMailbox,
  resolveProposalIfDone,
  dropUncovered,
  sendSuggestion,
  withdrawSuggestion,
  type MailboxClient,
  type MailboxIdentity,
  type Envelope,
} from '../mailbox'
import { pendingInvites, type KeyHandoffInfo } from '../shared'
import { getProposal, upsertProposal, putProposer, buildProposalRecord } from '../proposals'
import { listChatTurns } from '../chat'
import { notifications, loadNotifications } from '../notifications'
import { putGrantMeta } from '../grants'
import { getSuggestion, putSuggestion, suggestionsFor, type Suggestion } from '../suggestions'
import type { Role, RoleStatement } from '../roles'

beforeEach(async () => {
  await deleteDb()
  teardownMailbox()
  pendingInvites.set([])
  notifications.set([])
  // The tests below that are not about roles use a sender enrolled before them.
  await putProposer({ ed: NODE, x25519: NODE_X, label: 'Home node' })
})

const NODE = 'a'.repeat(64)
const NODE_X = 'e'.repeat(64)
const OWNER = 'd'.repeat(64)

// --- fixtures: build the envelope wire shapes the layer classifies/dispatches.
// The body is sealed in production; here the fake identity's `open_message`
// returns a precomputed plaintext keyed by the envelope id, so the test drives
// the dispatch without wasm.

const bodies = new Map<string, Uint8Array>()

function envelope(kind: string, id: string, from = NODE, extra: Partial<Envelope> = {}): Envelope {
  return {
    v: 1,
    kind,
    from,
    sent_at: 1000,
    id,
    body: 'sealedhex',
    signature: 'ok',
    ...extra,
  }
}

function proposalEnvelope(id: string, eventIds: string[]): Envelope {
  const body = {
    proposals: eventIds.map((evId) => ({
      event: {
        id: evId,
        kind: 'observation',
        code: null,
        effective_at: '2026-07-20T09:00:00+00:00',
        value: { text: 'headache' },
        provenance: { source: 'node', source_doc: null },
      },
      source_blob: 'att-abc',
      method: 'ocr',
      model: 'vision-1',
    })),
  }
  bodies.set(id, new TextEncoder().encode(JSON.stringify(body)))
  return envelope('proposal', id)
}

function keyHandoffEnvelope(id: string): Envelope {
  bodies.set(
    id,
    new TextEncoder().encode(
      JSON.stringify({ from_ed: NODE, from_x25519: NODE_X, label: 'Partner', wrapped_hex: 'ab' }),
    ),
  )
  return envelope('key_handoff', id)
}

function fakeIdentity(overrides: Partial<MailboxIdentity> = {}): MailboxIdentity {
  return {
    open_message(text) {
      const env = JSON.parse(text) as Envelope
      const body = bodies.get(env.id)
      if (!body) throw new Error('no body')
      return body
    },
    seal_message: () => 'sealed-reply-envelope-json',
    unwrap_key: () => ({}),
    ed25519_public_hex: OWNER,
    x25519_public_hex: 'f'.repeat(64),
    ...overrides,
  }
}

/** A fake mailbox holding one envelope per item id; records putMailbox/deletes. */
function fakeClient(items: { id: string; from: string; env: Envelope }[]): MailboxClient & {
  put: { recipient: string; id: string; bytes: Uint8Array }[]
  deleted: string[]
} {
  const put: { recipient: string; id: string; bytes: Uint8Array }[] = []
  const deleted: string[] = []
  const byId = new Map(items.map((i) => [i.id, i]))
  return {
    put,
    deleted,
    async listMailbox() {
      return items.map((i) => ({ id: i.id, from: i.from }))
    },
    async getMailbox(id) {
      const i = byId.get(id)
      if (!i) return null
      return { blob: new TextEncoder().encode(JSON.stringify(i.env)), from: i.from }
    },
    async deleteMailbox(id) {
      deleted.push(id)
      return true
    },
    async putMailbox(recipient, id, bytes) {
      put.push({ recipient, id, bytes })
    },
  }
}

const verifyOk = (text: string) => (JSON.parse(text) as Envelope).signature !== 'BAD'

describe('classifyMailboxItem', () => {
  it('recognizes a typed envelope', () => {
    const c = classifyMailboxItem(JSON.stringify(envelope('proposal', 'x')))
    expect(c.type).toBe('envelope')
  })

  it('recognizes a legacy bare wrapped-key deposit', () => {
    const legacy = { v: 1, from_ed: NODE, from_x25519: NODE_X, label: 'P', wrapped_hex: 'ab' }
    const c = classifyMailboxItem(JSON.stringify(legacy))
    expect(c.type).toBe('legacy')
  })

  it('a typed envelope never parses as legacy and vice versa', () => {
    // The envelope lacks from_ed/wrapped_hex; the legacy lacks kind/signature.
    expect(classifyMailboxItem(JSON.stringify(envelope('chat_msg', 'x'))).type).toBe('envelope')
  })

  it('unparseable bytes and shapeless JSON are unparseable', () => {
    expect(classifyMailboxItem('not json').type).toBe('unparseable')
    expect(classifyMailboxItem(JSON.stringify({ hello: 1 })).type).toBe('unparseable')
  })
})

describe('pullMailbox dispatch', () => {
  it('stores a verified proposal and reports it added', async () => {
    const env = proposalEnvelope('msg-1', ['ev-a', 'ev-b'])
    configureMailbox(fakeClient([{ id: 'item-1', from: NODE, env }]), fakeIdentity(), verifyOk)

    const result = await pullMailbox()

    expect(result.proposalsAdded).toBe(1)
    const stored = await getProposal('msg-1')
    expect(stored!.fromEd).toBe(NODE)
    expect(stored!.mailboxItemId).toBe('item-1')
    expect(stored!.drafts.map((d) => d.event.id)).toEqual(['ev-a', 'ev-b'])
    expect(stored!.drafts[0].method).toBe('ocr')
  })

  it('dedupes a re-pulled proposal by message id (never re-processes)', async () => {
    const env = proposalEnvelope('msg-1', ['ev-a'])
    configureMailbox(fakeClient([{ id: 'item-1', from: NODE, env }]), fakeIdentity(), verifyOk)

    expect((await pullMailbox()).proposalsAdded).toBe(1)
    expect((await pullMailbox()).proposalsAdded).toBe(0)
  })

  it('drops a tampered envelope (verify false) without opening it', async () => {
    const env = proposalEnvelope('msg-2', ['ev-a'])
    env.signature = 'BAD'
    let opened = false
    const id = fakeIdentity({
      open_message() {
        opened = true
        throw new Error('should not open')
      },
    })
    configureMailbox(fakeClient([{ id: 'item-2', from: NODE, env }]), id, verifyOk)

    const result = await pullMailbox()

    expect(result.dropped).toBe(1)
    expect(result.proposalsAdded).toBe(0)
    expect(opened).toBe(false)
    expect(await getProposal('msg-2')).toBeUndefined()
  })

  it('drops an envelope whose svastha-from does not match the signed from', async () => {
    const env = proposalEnvelope('msg-3', ['ev-a'])
    // Relay attests a different depositor than the envelope claims.
    configureMailbox(fakeClient([{ id: 'item-3', from: 'c'.repeat(64), env }]), fakeIdentity(), verifyOk)

    const result = await pullMailbox()

    expect(result.dropped).toBe(1)
    expect(await getProposal('msg-3')).toBeUndefined()
  })

  it('routes a key_handoff envelope to a pending invite', async () => {
    const env = keyHandoffEnvelope('kh-1')
    configureMailbox(fakeClient([{ id: 'item-4', from: NODE, env }]), fakeIdentity(), verifyOk)

    const result = await pullMailbox()

    expect(result.invites).toHaveLength(1)
    expect(storeGet(pendingInvites)).toEqual([
      { mailboxId: 'item-4', fromEd: NODE, fromX: NODE_X, label: 'Partner', wrappedKeyHex: 'ab' },
    ])
  })

  it('routes a grandfathered bare wrapped-key deposit to a pending invite', async () => {
    const legacy = { v: 1, from_ed: NODE, from_x25519: NODE_X, label: 'Partner', wrapped_hex: 'ab' }
    const client: MailboxClient = {
      async listMailbox() {
        return [{ id: 'vaultkey-x', from: NODE }]
      },
      async getMailbox() {
        return { blob: new TextEncoder().encode(JSON.stringify(legacy)), from: NODE }
      },
      async deleteMailbox() {
        return true
      },
      async putMailbox() {},
    }
    configureMailbox(client, fakeIdentity(), verifyOk)

    const result = await pullMailbox()

    expect(result.invites).toHaveLength(1)
    expect(storeGet(pendingInvites)[0].mailboxId).toBe('vaultkey-x')
  })

  it('routes a re-keying handoff through the injected handler: merge deletes the item, no invite', async () => {
    const env = keyHandoffEnvelope('kh-merge')
    const client = fakeClient([{ id: 'item-m', from: NODE, env }])
    // The handler (shared.ts's handleIncomingKeyHandoff, wasm-backed) is stubbed
    // to return 'merged' — the post-rotation path that folds a new epoch into an
    // existing share rather than surfacing a duplicate invite.
    configureMailbox(client, fakeIdentity(), verifyOk, async () => 'merged')

    const result = await pullMailbox()

    expect(result.merged).toBe(1)
    expect(result.invites).toEqual([])
    expect(client.deleted).toContain('item-m')
  })

  it('routes a handoff through the injected handler: invite surfaces it, with parsed info', async () => {
    const env = keyHandoffEnvelope('kh-inv')
    const seen: KeyHandoffInfo[] = []
    configureMailbox(fakeClient([{ id: 'item-i', from: NODE, env }]), fakeIdentity(), verifyOk, async (info) => {
      seen.push(info)
      return 'invite'
    })

    const result = await pullMailbox()

    expect(result.invites).toHaveLength(1)
    expect(seen[0]).toMatchObject({ fromEd: NODE, fromX: NODE_X, wrappedHex: 'ab', itemId: 'item-i' })
  })

  it('tolerates and ignores a kind this side does not consume (proposal_result)', async () => {
    // A proposal_result is echoed to a proposer, not received by an owner's
    // inbox; if one shows up it is skipped by the additive-versioning rule.
    bodies.set('pr-1', new TextEncoder().encode('{}'))
    const env = envelope('proposal_result', 'pr-1')
    configureMailbox(fakeClient([{ id: 'item-5', from: NODE, env }]), fakeIdentity(), verifyOk)

    const result = await pullMailbox()

    expect(result.ignored).toBe(1)
    expect(result.dropped).toBe(0)
    expect(result.proposalsAdded).toBe(0)
  })

  it('drops a key_handoff whose wrapped key does not unwrap', async () => {
    const env = keyHandoffEnvelope('kh-2')
    const id = fakeIdentity({
      unwrap_key: () => {
        throw new Error('wrong recipient')
      },
    })
    configureMailbox(fakeClient([{ id: 'item-6', from: NODE, env }]), id, verifyOk)

    const result = await pullMailbox()

    expect(result.dropped).toBe(1)
    expect(result.invites).toEqual([])
  })
})

describe('resolveProposalIfDone', () => {
  async function seedResolved(resultSent = false, local = false) {
    const record = buildProposalRecord({
      id: 'msg-1',
      fromEd: NODE,
      mailboxItemId: 'item-1',
      sentAt: 1,
      drafts: [
        { event: { id: 'ev-a', kind: 'observation', code: null, effective_at: null, value: null, provenance: { source: 'n', source_doc: null } } },
        { event: { id: 'ev-b', kind: 'observation', code: null, effective_at: null, value: null, provenance: { source: 'n', source_doc: null } } },
      ],
      ...(local ? { local: true } : {}),
    })
    record.drafts[0].status = 'approved'
    record.drafts[1].status = 'rejected'
    record.resolved = true
    record.resultSent = resultSent
    await upsertProposal(record)
  }

  it('seals a proposal_result to the proposer, deletes the item, and forgets the proposal', async () => {
    await seedResolved()
    await putProposer({ ed: NODE, x25519: NODE_X, label: 'Home node' })
    const client = fakeClient([])
    configureMailbox(client, fakeIdentity(), verifyOk)

    const sent = await resolveProposalIfDone('msg-1')

    expect(sent).toBe(true)
    expect(client.put).toHaveLength(1)
    expect(client.put[0].recipient).toBe(NODE)
    expect(client.deleted).toContain('item-1')
    expect(await getProposal('msg-1')).toBeUndefined()
  })

  it('retains resolved local decisions when the same page is re-read', async () => {
    await seedResolved(false, true)
    expect(await resolveProposalIfDone('msg-1')).toBe(true)

    await upsertProposal(
      buildProposalRecord({
        id: 'msg-1',
        fromEd: NODE,
        mailboxItemId: '',
        sentAt: 2,
        local: true,
        drafts: [
          {
            event: {
              id: 'ev-a',
              kind: 'observation',
              code: null,
              effective_at: null,
              value: null,
              provenance: { source: 'n', source_doc: null },
            },
          },
        ],
      }),
    )

    expect((await getProposal('msg-1'))!.drafts.map((draft) => [draft.event.id, draft.status])).toEqual([
      ['ev-a', 'approved'],
      ['ev-b', 'rejected'],
    ])
  })

  it('defers the reply (keeps the record) when the proposer key is unknown', async () => {
    await del('proposers', NODE)
    await seedResolved()
    const client = fakeClient([])
    configureMailbox(client, fakeIdentity(), verifyOk)

    const sent = await resolveProposalIfDone('msg-1')

    expect(sent).toBe(false)
    expect(client.put).toHaveLength(0)
    expect((await getProposal('msg-1'))!.resultSent).toBe(false)
  })

  it('is a no-op while a draft is still pending', async () => {
    const record = buildProposalRecord({
      id: 'msg-2',
      fromEd: NODE,
      mailboxItemId: 'item-2',
      sentAt: 1,
      drafts: [{ event: { id: 'ev-a', kind: 'observation', code: null, effective_at: null, value: null, provenance: { source: 'n', source_doc: null } } }],
    })
    await upsertProposal(record)
    await putProposer({ ed: NODE, x25519: NODE_X, label: 'Home node' })
    configureMailbox(fakeClient([]), fakeIdentity(), verifyOk)

    expect(await resolveProposalIfDone('msg-2')).toBe(false)
    expect(await getProposal('msg-2')).toBeDefined()
  })
})

describe('messages a retired processing node left behind', () => {
  // A mailbox can still hold what a node sent before the app stopped using it,
  // and a node nobody has stopped yet keeps sending. None of it may surface, and
  // none of it may stop the items around it from being handled.
  const leftovers: [string, unknown][] = [
    ['chat_msg', { role: 'answer', text: 'You take X.', citations: ['ev-1'] }],
    ['chat_msg', { role: 'question', text: 'what do I take?', citations: [] }],
    ['admin_reply', { in_reply_to: 'cmd-1', ok: true, detail: '[queued: 3]' }],
    ['admin_cmd', { command: { cmd: 'job_status' } }],
  ]

  it('are ignored without error, and the proposal after them still arrives', async () => {
    // As the enrolled node, the one sender these used to be accepted from.
    await putProposer({ ed: NODE, x25519: NODE_X, label: 'Home node', kind: 'node' })
    const items = leftovers.map(([kind, body], i) => {
      bodies.set(`old-${i}`, new TextEncoder().encode(JSON.stringify(body)))
      return { id: `item-${i}`, from: NODE, env: envelope(kind, `old-${i}`) }
    })
    const c = fakeClient([...items, { id: 'item-p', from: NODE, env: proposalEnvelope('p-1', ['ev-1']) }])
    configureMailbox(c, fakeIdentity(), verifyOk)

    const result = await pullMailbox()

    expect(result).toMatchObject({ ignored: leftovers.length, dropped: 0, proposalsAdded: 1 })
    expect(await listChatTurns()).toEqual([])
    expect(c.put).toEqual([])
    await loadNotifications()
    expect(storeGet(notifications)).toEqual([])
  })

  it('are ignored even when the body is not what the kind promises', async () => {
    bodies.set('junk', new TextEncoder().encode('not json'))
    configureMailbox(
      fakeClient([
        { id: 'a', from: NODE, env: envelope('chat_msg', 'junk') },
        { id: 'b', from: NODE, env: envelope('admin_reply', 'junk') },
      ]),
      fakeIdentity(),
      verifyOk,
    )
    expect(await pullMailbox()).toMatchObject({ ignored: 2, dropped: 0 })
  })
})

// --- suggestions from a contributor ---

const PAL = 'b'.repeat(64)
const PAL_X = 'c'.repeat(64)

let statedAt = 0
/** What the owner has on file about PAL. Later calls are later statements. */
async function state(over: Partial<RoleStatement> & { role?: Role } = {}): Promise<void> {
  statedAt += 10
  await put('roles', {
    id: `r-${statedAt}`,
    author: OWNER,
    signature: 'ok',
    grantee: PAL,
    role: 'contributor',
    categories: ['symptom', 'food'],
    open: true,
    issued_at: statedAt,
    ...over,
  })
}

// The content id, standing in for core's: it changes with anything in the
// content, and it throws on a shape core would not decode.
const contentId = (json: string): string => {
  const c = JSON.parse(json)
  if (!['observation', 'nutrition_intake'].includes(c.kind) || typeof c.provenance?.source !== 'string') {
    throw new Error('not an event')
  }
  return `id:${json}`
}
const SYMPTOM = { kind: 'observation', code: null, value: { text: 'dizzy' } }
const FOOD = { kind: 'nutrition_intake', code: null, value: { text: 'soup' } }
const VITAL = {
  kind: 'observation',
  code: { system: 'http://loinc.org', code: '8480-6', display: 'Systolic' },
  value: { quantity: { value: '150', unit: null } },
}
function suggested(of: object, over: object = {}) {
  const content = { ...of, effective_at: '2026-12-26T18:15:00+05:30', provenance: { source: 'self', source_doc: null } }
  // In the order the app hashes them.
  const c = content as typeof content & typeof SYMPTOM
  const ordered = { kind: c.kind, code: c.code, effective_at: c.effective_at, value: c.value, provenance: c.provenance }
  return { event: { id: contentId(JSON.stringify(ordered)), ...ordered, ...over } }
}
function from(ed: string, id: string, proposals: unknown, sent_at = 1000): { id: string; from: string; env: Envelope } {
  bodies.set(id, new TextEncoder().encode(JSON.stringify({ proposals })))
  return { id: `item-${id}`, from: ed, env: envelope('proposal', id, ed, { sent_at }) }
}
const listen = (items: Parameters<typeof fakeClient>[0]) => {
  const client = fakeClient(items)
  configureMailbox(client, fakeIdentity(), verifyOk, undefined, contentId)
  return client
}
const waiting = async (id: string) => (await getProposal(id))?.drafts.map((d) => d.event.kind)

describe('a suggestion counts only from a contributor, in their categories', () => {
  beforeEach(() => (statedAt = 0))

  it('files one from an open contributor role', async () => {
    await state()
    listen([from(PAL, 's1', [suggested(SYMPTOM)])])
    expect(await pullMailbox()).toMatchObject({ proposalsAdded: 1, dropped: 0 })
    expect(await waiting('s1')).toEqual(['observation'])
  })

  it.each([
    ['nobody the owner has shared with', async () => {}],
    ['a viewer', () => state({ role: 'viewer' })],
    ['a role this build does not know', () => state({ role: 'superuser' as Role })],
    ['a role its own holder signed', () => state({ author: PAL })],
    ['a role stated about someone else', () => state({ grantee: NODE })],
    [
      'a contributor since revoked',
      async () => {
        await state()
        await state({ open: false })
      },
    ],
    [
      'a contributor since made a viewer',
      async () => {
        await state()
        await state({ role: 'viewer' })
      },
    ],
  ])('drops one from %s', async (_who, setUp) => {
    await setUp()
    listen([from(PAL, 's1', [suggested(SYMPTOM)])])
    expect(await pullMailbox()).toMatchObject({ proposalsAdded: 0, dropped: 1 })
    expect(await getProposal('s1')).toBeUndefined()
  })

  it('keeps only the entries inside their categories, whatever they came with', async () => {
    await state()
    listen([from(PAL, 's1', [suggested(VITAL), suggested(FOOD)]), from(PAL, 's2', [suggested(VITAL)])])
    expect(await pullMailbox()).toMatchObject({ proposalsAdded: 1, dropped: 1 })
    expect(await waiting('s1')).toEqual(['nutrition_intake'])
    expect(await getProposal('s2')).toBeUndefined()
  })

  it('drops an entry that is malformed or carries an id that is not its own', async () => {
    await state()
    listen([
      from(PAL, 's1', [suggested(SYMPTOM, { value: { text: 'something else' } })]),
      from(PAL, 's2', [suggested(SYMPTOM, { provenance: null })]),
      from(PAL, 's3', [null, 7, {}]),
      from(PAL, 's4', 'nonsense'),
      from(PAL, 's5', [suggested(FOOD)]),
    ])
    expect(await pullMailbox()).toMatchObject({ proposalsAdded: 1, dropped: 4 })
    expect(await waiting('s5')).toEqual(['nutrition_intake'])
  })

  it('a statement about a node enrolled before roles takes over from its enrolment', async () => {
    listen([from(NODE, 's1', [suggested(SYMPTOM)])])
    expect(await pullMailbox()).toMatchObject({ proposalsAdded: 1 })
    await state({ grantee: NODE, open: false })
    await pullMailbox()
    expect(await getProposal('s1')).toBeUndefined()
  })

  it('deletes what was refused, but not what may rest on a role still on its way here', async () => {
    await state({ open: false })
    const client = listen([
      from(PAL, 'before', [suggested(SYMPTOM)], statedAt - 1),
      from(PAL, 'after', [suggested(FOOD)], statedAt + 1),
    ])
    await pullMailbox()
    expect(client.deleted).toEqual(['item-before'])
    await state()
    await pullMailbox()
    expect(await waiting('after')).toEqual(['nutrition_intake'])
  })
})

describe('what is already waiting follows the role', () => {
  beforeEach(async () => {
    statedAt = 0
    await state()
  })

  it('goes when the role is revoked', async () => {
    const client = listen([from(PAL, 's1', [suggested(SYMPTOM)])])
    await pullMailbox()
    await state({ open: false })
    await dropUncovered()
    expect(await getProposal('s1')).toBeUndefined()
    expect(client.deleted).toEqual(['item-s1'])
    expect(client.put).toEqual([])
  })

  it('loses only the category that was taken back', async () => {
    listen([from(PAL, 's1', [suggested(SYMPTOM), suggested(FOOD)])])
    await pullMailbox()
    await state({ categories: ['food'] })
    await pullMailbox()
    expect(await waiting('s1')).toEqual(['nutrition_intake'])
  })

  it('leaves a page read on this device alone', async () => {
    listen([])
    await upsertProposal(
      buildProposalRecord({
        id: 'page',
        fromEd: OWNER,
        mailboxItemId: '',
        sentAt: 1,
        drafts: [suggested(VITAL) as never],
        local: true,
      }),
    )
    await dropUncovered()
    expect(await waiting('page')).toEqual(['observation'])
  })

  it('is answered once another device has approved it, and not for an entry the owner logged', async () => {
    await putGrantMeta({ ed: PAL, x25519: PAL_X, label: 'Pal', kind: 'household', prefixes: [], issuedAt: '' })
    const client = listen([from(PAL, 's1', [suggested(SYMPTOM)])])
    await pullMailbox()
    await put('events', { ...suggested(SYMPTOM), author: OWNER, signature: 'ok' })
    await dropUncovered()
    expect(await waiting('s1')).toEqual(['observation'])
    await put('events', { ...suggested(SYMPTOM, { proposed: { by: PAL } }), author: OWNER, signature: 'ok' })
    await dropUncovered()
    expect(await getProposal('s1')).toBeUndefined()
    expect(client.put.map((p) => p.recipient)).toEqual([PAL])
  })

  it('is taken back by its sender, and by nobody else', async () => {
    listen([from(PAL, 's1', [suggested(SYMPTOM)])])
    await pullMailbox()
    listen([{ ...from(NODE, 'x', []), id: 'item-s1' }])
    await pullMailbox()
    expect(await waiting('s1')).toEqual(['observation'])
    const client = listen([{ ...from(PAL, 'y', []), id: 'item-s1' }])
    await pullMailbox()
    expect(await getProposal('s1')).toBeUndefined()
    expect(client.deleted).toEqual(['item-s1'])
  })
})

describe('suggesting to someone else', () => {
  const owner = { ownerEd: PAL, ownerX: PAL_X }
  const draft = (text: string) => ({
    kind: 'observation' as const,
    effective_at: '2026-12-26T18:15:00+05:30',
    value: { text },
  })
  let sealed: { kind: string; body: string }[]
  const sender = () => {
    sealed = []
    const client = fakeClient([])
    configureMailbox(
      client,
      fakeIdentity({
        // As long as the real one: the sealed body travels as hex.
        seal_message: (_x, kind, sent_at, body) => {
          sealed.push({ kind, body: new TextDecoder().decode(body) })
          return JSON.stringify({ kind, sent_at, id: `m${sealed.length}`, body: 'ab'.repeat(body.length + 60) })
        },
      }),
      verifyOk,
      undefined,
      contentId,
    )
    return client
  }

  it('sends one save as one message and remembers it', async () => {
    const client = sender()
    await sendSuggestion(owner, [draft('dizzy'), draft('tired')])
    expect(client.put.map((p) => p.recipient)).toEqual([PAL])
    const [kept] = await suggestionsFor(PAL)
    expect(kept.itemId).toBe(client.put[0].id)
    expect(kept.drafts.map((d) => d.status)).toEqual(['waiting', 'waiting'])
    expect(JSON.parse(sealed[0].body).proposals.map((p: { event: { id: string } }) => p.event.id)).toEqual(
      kept.drafts.map((d) => d.event.id),
    )
  })

  it('splits what does not fit in one mailbox item', async () => {
    const client = sender()
    await sendSuggestion(owner, Array.from({ length: 9 }, (_, i) => draft(`${i} ${'long '.repeat(60)}`)))
    expect(client.put.length).toBeGreaterThan(1)
    for (const p of client.put) expect(p.bytes.length).toBeLessThanOrEqual(4096)
    expect((await suggestionsFor(PAL)).flatMap((s) => s.drafts)).toHaveLength(9)
  })

  it('sends nothing when one entry is too long by itself', async () => {
    const client = sender()
    await expect(sendSuggestion(owner, [draft('dizzy'), draft('x'.repeat(4000))])).rejects.toThrow('too long')
    expect(client.put).toEqual([])
    expect(await suggestionsFor(PAL)).toEqual([])
  })

  it('withdraws by leaving nothing under the same item', async () => {
    const client = sender()
    const [s] = await sendSuggestion(owner, [draft('dizzy')])
    await withdrawSuggestion(s, PAL_X)
    expect(client.put[1].id).toBe(client.put[0].id)
    expect(JSON.parse(sealed.at(-1)!.body)).toEqual({ proposals: [] })
    expect(await suggestionsFor(PAL)).toEqual([])
  })

  describe('and the answer', () => {
    const kept: Suggestion = {
      id: 'm1',
      ownerEd: PAL,
      itemId: 'i1',
      sentAt: 1,
      drafts: [suggested(SYMPTOM), suggested(FOOD)].map(({ event }) => ({ event: event as never, status: 'waiting' })),
    }
    const [a, b] = kept.drafts.map((d) => d.event.id)
    const answer = (ed: string, body: unknown) => {
      bodies.set('ans', new TextEncoder().encode(JSON.stringify(body)))
      return listen([{ id: 'item-ans', from: ed, env: envelope('proposal_result', 'ans', ed) }])
    }
    const statuses = async () => (await getSuggestion('m1'))!.drafts.map((d) => d.status)
    beforeEach(() => putSuggestion(kept))

    it('is recorded per entry and removed from the mailbox', async () => {
      const client = answer(PAL, { proposal_id: 'm1', accepted: [a], rejected: [b, 'not-mine'] })
      await pullMailbox()
      expect(await statuses()).toEqual(['approved', 'rejected'])
      expect(client.deleted).toEqual(['item-ans'])
    })

    it.each([
      ['from someone who was not asked', NODE, { proposal_id: 'm1', accepted: [a], rejected: [] }],
      ['to something this device did not send', PAL, { proposal_id: 'm9', accepted: [a], rejected: [] }],
      ['that is malformed', PAL, { proposal_id: 'm1', accepted: 'all' }],
      ['that is nothing', PAL, null],
    ])('%s changes nothing and stays for another device', async (_what, ed, body) => {
      const client = answer(ed, body)
      expect(await pullMailbox()).toMatchObject({ ignored: 1 })
      expect(await statuses()).toEqual(['waiting', 'waiting'])
      expect(client.deleted).toEqual([])
    })
  })
})
