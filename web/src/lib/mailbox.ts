// The one mailbox-consumption layer. Every deposit in the owner's mailbox is a
// typed, sealed, signed envelope (see `spec/README.md`, "Mailbox message
// envelope") — or a grandfathered bare wrapped-key deposit from before the
// envelope existed. This module lists the mailbox once per pull, verifies each
// item (verify-or-drop, dropping and counting a tampered one exactly as the
// share viewer drops a tampered event), opens it, and routes it by kind:
//
//   key_handoff / legacy deposit -> a household-share invite (shared.ts)
//   proposal                      -> the proposal inbox (proposals.ts), if its
//                                    sender's role lets them suggest it
//   proposal_result               -> the owner's answer to what this device
//                                    suggested (suggestions.ts)
//   anything else (unknown future kinds, and the
//                  admin_cmd / admin_reply / chat_msg messages a processing
//                  node used)     -> ignored, per the spec's additive-versioning
//                                    "unknown kinds are tolerated" rule
//
// Like sync.ts / shared.ts, this module never imports the rune-based session
// runtime: the relay client, the identity, and the wasm `verify_message` are
// injected via `configureMailbox`, wired from vault.ts. That injection is also
// what keeps the classification and dispatch unit-testable under node vitest
// with fakes, no wasm and no browser.
import { fromHex } from './hex'
import {
  pendingInvites,
  type PendingInvite,
  type KeyHandoffInfo,
  type KeyHandoffOutcome,
} from './shared'
import {
  buildProposalRecord,
  upsertProposal,
  getProposal,
  markResultSent,
  removeProposal,
  resultBodyFor,
  getProposer,
  listProposals,
  updateProposal,
  type DraftEvent,
  type ProposalRecord,
} from './proposals'
import { getGrantMeta } from './grants'
import { accessFrom, currentStatement, maySuggest, ownRoles } from './roles'
import { applyAnswer, putSuggestion, removeSuggestion, type Suggestion } from './suggestions'
import { get } from './db'
import { toHex } from './hex'
import type { Draft } from './drafts'
import type { StoredEvent } from './events'

/** The mailbox surface this layer needs. `RelayClient` satisfies it
 * structurally (mirrors shared.ts's `SharingClient`). */
export interface MailboxClient {
  listMailbox(): Promise<{ id: string; from: string }[]>
  getMailbox(id: string): Promise<{ blob: Uint8Array; from: string } | null>
  deleteMailbox(id: string): Promise<boolean>
  putMailbox(recipientHex: string, id: string, blob: Uint8Array): Promise<void>
}

/** The identity operations this layer needs. `WasmIdentity` satisfies it
 * structurally. `unwrap_key` is used only to validate that a handed-off key
 * actually unwraps to us before surfacing an invite (mirrors shared.ts). */
export interface MailboxIdentity {
  open_message(envelopeJson: string): Uint8Array
  seal_message(recipientX25519: Uint8Array, kind: string, sentAt: number, body: Uint8Array): string
  unwrap_key(wrapped: Uint8Array): unknown
  readonly ed25519_public_hex: string
  readonly x25519_public_hex: string
}

/** The verify-or-drop gate: the wasm `verify_message` (recomputes the id and
 * checks the signature against `from`). Injected so tests supply a fake. */
export type VerifyMessage = (envelopeJson: string) => boolean

/** Decides what an incoming, already-verified key handoff (or legacy bare-key
 * deposit) is: a fresh share to surface as an invite, a re-keying to merge into an
 * existing share, or nothing for us. Injected from vault.ts (see shared.ts's
 * `handleIncomingKeyHandoff`); absent, the layer falls back to today's
 * unwrap-and-invite behavior — which is all the unit tests exercise. */
export type KeyHandoffHandler = (info: KeyHandoffInfo) => Promise<KeyHandoffOutcome>

/** The wasm `event_id`: an event's content id. It throws on a shape core does
 * not accept, which is what keeps a malformed suggestion out of the inbox. */
export type EventId = (contentJson: string) => string

// --- wiring ---

let client: MailboxClient | null = null
let identity: MailboxIdentity | null = null
let verifyMessage: VerifyMessage | null = null
let keyHandoffHandler: KeyHandoffHandler | null = null
let eventId: EventId | null = null

export function configureMailbox(
  c: MailboxClient,
  id: MailboxIdentity,
  verify: VerifyMessage,
  keyHandoff?: KeyHandoffHandler,
  contentId?: EventId,
): void {
  client = c
  identity = id
  verifyMessage = verify
  keyHandoffHandler = keyHandoff ?? null
  eventId = contentId ?? null
}

export function teardownMailbox(): void {
  client = null
  identity = null
  verifyMessage = null
  keyHandoffHandler = null
  eventId = null
}

// --- pure classification (unit-tested directly) ---

/** The flat typed-envelope wire shape (see spec). Byte fields are hex. */
export interface Envelope {
  v: number
  kind: string
  from: string
  sent_at: number
  id: string
  body: string
  signature: string
}

/** The grandfathered bare wrapped-key deposit (pre-envelope): a small unsigned
 * JSON blob. Still parses within the contract major. */
export interface LegacyDeposit {
  v: number
  from_ed: string
  from_x25519: string
  label: string
  wrapped_hex: string
}

export type Classified =
  | { type: 'envelope'; envelope: Envelope }
  | { type: 'legacy'; deposit: LegacyDeposit }
  | { type: 'unparseable' }

/**
 * Classify a raw mailbox item's bytes, the same unambiguous split
 * `core::mailbox::parse_mailbox_item` makes: a typed envelope requires
 * `kind`/`from`/`id`/`body`/`signature`; a legacy deposit requires
 * `from_ed`/`from_x25519`/`wrapped_hex`; neither parses as the other. Anything
 * else is unparseable (dropped by the caller). Pure — no crypto, no I/O.
 */
export function classifyMailboxItem(text: string): Classified {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return { type: 'unparseable' }
  }
  if (!json || typeof json !== 'object') return { type: 'unparseable' }
  const o = json as Record<string, unknown>

  const hasEnvelopeShape =
    typeof o.kind === 'string' &&
    typeof o.from === 'string' &&
    typeof o.id === 'string' &&
    typeof o.body === 'string' &&
    typeof o.signature === 'string'
  if (hasEnvelopeShape) {
    return {
      type: 'envelope',
      envelope: {
        v: Number(o.v ?? 0),
        kind: o.kind as string,
        from: o.from as string,
        sent_at: Number(o.sent_at ?? 0),
        id: o.id as string,
        body: o.body as string,
        signature: o.signature as string,
      },
    }
  }

  const hasLegacyShape =
    typeof o.from_ed === 'string' &&
    typeof o.from_x25519 === 'string' &&
    typeof o.wrapped_hex === 'string'
  if (hasLegacyShape) {
    return {
      type: 'legacy',
      deposit: {
        v: Number(o.v ?? 1),
        from_ed: o.from_ed as string,
        from_x25519: o.from_x25519 as string,
        label: typeof o.label === 'string' ? o.label : '',
        wrapped_hex: o.wrapped_hex as string,
      },
    }
  }

  return { type: 'unparseable' }
}

/** The kind-specific proposal body (spec's `ProposalBody`). */
interface ProposalBody {
  proposals: { event: DraftEvent; source_blob?: string; method?: string; model?: string }[]
}

/** The kind-specific key-handoff body (spec's `KeyHandoffBody`). */
interface KeyHandoffBody {
  from_ed: string
  from_x25519: string
  label: string
  wrapped_hex: string
}

// --- pull ---

export interface MailboxPullResult {
  /** Invites surfaced this pull (legacy deposits + key_handoff envelopes). */
  invites: PendingInvite[]
  /** New proposal messages stored (deduped by message id). */
  proposalsAdded: number
  /** Re-keying handoffs merged into an existing share (post-rotation), rather
   * than surfaced as a fresh invite. */
  merged: number
  /** Items dropped: a tampered/failed-verification envelope, a from-mismatch,
   * a body that would not open, or unparseable bytes — counted and logged the
   * way the share viewer counts dropped events. */
  dropped: number
  /** Envelopes of a kind this layer does not act on (an answer to a suggestion
   * another of this identity's devices sent, a processing node's leftover messages, unknown future kinds) — tolerated and
   * skipped, not dropped. */
  ignored: number
}

/**
 * Scan the mailbox once and route every item. Sets `pendingInvites` wholesale
 * (the invites found this pass, matching the previous invite scanner's
 * replace-each-scan semantics) and upserts any new proposals. Idempotent and
 * safe to call from the sync pull cycle and a screen mount alike.
 */
export async function pullMailbox(): Promise<MailboxPullResult> {
  const result: MailboxPullResult = {
    invites: [],
    proposalsAdded: 0,
    merged: 0,
    dropped: 0,
    ignored: 0,
  }
  if (!client || !identity || !verifyMessage) return result

  await dropUncovered()
  const items = await client.listMailbox()
  for (const { id: itemId } of items) {
    const fetched = await client.getMailbox(itemId)
    if (!fetched) continue

    const text = new TextDecoder().decode(fetched.blob)
    const classified = classifyMailboxItem(text)

    if (classified.type === 'unparseable') {
      console.warn(`mailbox item ${itemId}: unparseable, dropping`)
      result.dropped++
      continue
    }

    if (classified.type === 'legacy') {
      const d = classified.deposit
      if (fetched.from !== d.from_ed) {
        console.warn(`mailbox item ${itemId}: svastha-from does not match the legacy payload, ignoring`)
        result.dropped++
        continue
      }
      await routeKeyHandoff(
        { fromEd: d.from_ed, fromX: d.from_x25519, label: d.label, wrappedHex: d.wrapped_hex, itemId },
        result,
      )
      continue
    }

    // Typed envelope: verify-or-drop BEFORE opening (the sealed-then-signed
    // posture — the signature commits to the sealed body via the id).
    const env = classified.envelope
    if (!verifyMessage(text)) {
      console.warn(`mailbox item ${itemId}: envelope failed verification, dropping`)
      result.dropped++
      continue
    }
    // Bind the relay's `svastha-from` attestation to the signed `from`: the
    // signature already proves `from` authored the envelope, and this proves
    // the depositor the relay authenticated is that same identity.
    if (fetched.from !== env.from) {
      console.warn(`mailbox item ${itemId}: svastha-from does not match envelope from, dropping`)
      result.dropped++
      continue
    }

    let body: Uint8Array
    try {
      body = identity.open_message(text)
    } catch {
      // verify passed but the body would not open (sealed to someone else, or
      // corrupt) — drop, don't crash the rest of the scan.
      console.warn(`mailbox item ${itemId}: body did not open, dropping`)
      result.dropped++
      continue
    }

    switch (env.kind) {
      case 'key_handoff': {
        const info = keyHandoffInfo(body, env.from, itemId)
        if (info) await routeKeyHandoff(info, result)
        else result.dropped++
        break
      }
      case 'proposal': {
        const outcome = await handleProposal(env, itemId, body)
        if (outcome === 'added') result.proposalsAdded++
        if (outcome === 'dropped') result.dropped++
        break
      }
      case 'proposal_result': {
        if (await handleAnswer(env, body)) await client.deleteMailbox(itemId)
        else result.ignored++
        break
      }
      default:
        // The chat_msg / admin_reply a retired processing node may have left, and
        // any unknown future kind: tolerated and skipped (spec's
        // additive-versioning rule).
        result.ignored++
    }
  }

  pendingInvites.set(result.invites)
  return result
}

/**
 * Route one incoming key handoff (a re-keyed keyring, or a grandfathered bare
 * wrapped key) through the injected decision handler: `invite` surfaces a fresh
 * share invite, `merged` folds a re-keying into an existing share (the item is
 * consumed and deleted), `drop` is nothing for us. Absent a handler (the unit-test
 * path), fall back to today's unwrap-and-invite behavior.
 */
async function routeKeyHandoff(info: KeyHandoffInfo, result: MailboxPullResult): Promise<void> {
  if (!keyHandoffHandler) {
    if (unwrapsToUs(info.wrappedHex)) {
      result.invites.push({
        mailboxId: info.itemId,
        fromEd: info.fromEd,
        fromX: info.fromX,
        label: info.label,
        wrappedKeyHex: info.wrappedHex,
      })
    } else {
      console.warn(`mailbox item ${info.itemId}: wrapped key does not unwrap, ignoring`)
      result.dropped++
    }
    return
  }

  const outcome = await keyHandoffHandler(info)
  if (outcome === 'invite') {
    result.invites.push({
      mailboxId: info.itemId,
      fromEd: info.fromEd,
      fromX: info.fromX,
      label: info.label,
      wrappedKeyHex: info.wrappedHex,
    })
  } else if (outcome === 'merged') {
    // The re-keying is now folded into the existing share; consume the item.
    await client?.deleteMailbox(info.itemId)
    result.merged++
  } else {
    result.dropped++
  }
}

/** Parse a verified `key_handoff` envelope's body into a `KeyHandoffInfo`. The
 * envelope `from` is already verified; bind the body's `from_ed` to it too. */
function keyHandoffInfo(body: Uint8Array, envelopeFrom: string, itemId: string): KeyHandoffInfo | null {
  let parsed: KeyHandoffBody
  try {
    parsed = JSON.parse(new TextDecoder().decode(body)) as KeyHandoffBody
  } catch {
    console.warn(`mailbox item ${itemId}: key_handoff body not valid JSON, dropping`)
    return null
  }
  if (parsed.from_ed !== envelopeFrom) {
    console.warn(`mailbox item ${itemId}: key_handoff body from_ed does not match envelope from, dropping`)
    return null
  }
  return {
    fromEd: parsed.from_ed,
    fromX: parsed.from_x25519,
    label: parsed.label,
    wrappedHex: parsed.wrapped_hex,
    itemId,
  }
}

function unwrapsToUs(wrappedHex: string): boolean {
  if (!identity) return false
  try {
    identity.unwrap_key(fromHex(wrappedHex))
    return true
  } catch {
    return false
  }
}

// --- who may suggest what ---

/** A test of one sender's entries, and when the statement behind it was made. */
interface Coverage {
  covers: (event: DraftEvent) => boolean
  /** Unix milliseconds; 0 when the owner has stated nothing about them. */
  statedAt: number
}

/**
 * What the owner lets `fromEd` suggest. Only an open contributor role counts,
 * and only inside its categories. The one sender accepted with no role is an
 * identity already in the proposer directory: a processing node enrolled before
 * roles, whose last proposals can still be waiting. Nothing adds to that
 * directory now, and a statement about the same identity takes over from it.
 */
async function coverageFor(fromEd: string): Promise<Coverage> {
  const statement = currentStatement(await ownRoles(), identity!.ed25519_public_hex, fromEd)
  if (!statement) {
    const enrolled = (await getProposer(fromEd)) !== undefined
    return { covers: () => enrolled, statedAt: 0 }
  }
  const access = accessFrom(statement)
  return { covers: (event) => maySuggest(access, event), statedAt: statement.issued_at }
}

/**
 * Take back what is waiting from anyone whose role no longer lets them suggest
 * it, and settle what was approved on another of the owner's devices. Runs before
 * each pull, and when a role changes on this device.
 */
export async function dropUncovered(): Promise<void> {
  if (!client || !identity) return
  for (const record of await listProposals()) {
    if (record.local || record.resolved) continue
    const { covers } = await coverageFor(record.fromEd)
    const settled = new Set<string>()
    for (const d of record.drafts) {
      // Only as this sender's: the owner may have logged half of the same reading.
      const held = d.status === 'pending' ? await get<StoredEvent>('events', d.event.id) : undefined
      if (held?.event.proposed?.by === record.fromEd) settled.add(d.event.id)
    }
    const next = await updateProposal(record.id, (drafts) =>
      drafts
        .filter((d) => d.status !== 'pending' || covers(d.event))
        .map((d) => (d.status === 'pending' && settled.has(d.event.id) ? { ...d, status: 'approved' as const } : d)),
    )
    if (!next) continue
    if (next.drafts.length === 0) await forget(next)
    else if (next.resolved) await resolveProposalIfDone(next.id)
  }
}

/** Drop a proposal here and at the relay, without an answer. */
async function forget(record: ProposalRecord): Promise<void> {
  await removeProposal(record.id)
  await client!.deleteMailbox(record.mailboxItemId).catch((err) => {
    console.warn(`proposal ${record.id}: could not delete its mailbox item:`, err)
  })
}

/** The entry as core reads it, or null for one that is malformed or carries an
 * id that is not its own. */
function soundDraft(event: DraftEvent): DraftEvent | null {
  if (!eventId) return event
  try {
    const content = {
      kind: event.kind,
      code: event.code ?? null,
      effective_at: event.effective_at ?? null,
      value: event.value ?? null,
      provenance: event.provenance,
    }
    return eventId(JSON.stringify(content)) === event.id ? { id: event.id, ...content } : null
  } catch {
    return null
  }
}

/** File a verified proposal batch, deduped by envelope message id, or take back
 * an earlier one from the same sender. */
async function handleProposal(
  env: Envelope,
  itemId: string,
  body: Uint8Array,
): Promise<'added' | 'known' | 'dropped'> {
  let parsed: ProposalBody
  try {
    parsed = JSON.parse(new TextDecoder().decode(body)) as ProposalBody
  } catch {
    console.warn(`mailbox item ${itemId}: proposal body not valid JSON, dropping`)
    return 'dropped'
  }
  if (!Array.isArray(parsed?.proposals)) return 'dropped'

  if (parsed.proposals.length === 0) {
    // A withdrawal: nothing, left under the item id of what it takes back.
    for (const r of await listProposals()) {
      if (r.mailboxItemId === itemId && r.fromEd === env.from) await removeProposal(r.id)
    }
    await client!.deleteMailbox(itemId)
    return 'known'
  }

  const { covers, statedAt } = await coverageFor(env.from)
  const drafts = parsed.proposals.flatMap((p) => {
    const event = p?.event ? soundDraft(p.event) : null
    return event && covers(event)
      ? [{ event, source_blob: p.source_blob, method: p.method, model: p.model }]
      : []
  })
  if (drafts.length === 0) {
    console.warn(`mailbox item ${itemId}: ${env.from} may not suggest this, dropping`)
    // Gone for good only if sent before the role that refuses it. A later one may
    // rest on a role stated on another device, which has yet to reach this one.
    if (env.sent_at <= statedAt) await client!.deleteMailbox(itemId)
    return 'dropped'
  }

  const added = await upsertProposal(
    buildProposalRecord({ id: env.id, fromEd: env.from, mailboxItemId: itemId, sentAt: env.sent_at, drafts }),
  )
  return added ? 'added' : 'known'
}

/** Record an owner's answer to a suggestion. False leaves it in the mailbox:
 * another of this identity's devices may have sent what it answers. */
async function handleAnswer(env: Envelope, body: Uint8Array): Promise<boolean> {
  try {
    const answer = JSON.parse(new TextDecoder().decode(body)) as Parameters<typeof applyAnswer>[1]
    if (typeof answer.proposal_id !== 'string' || !Array.isArray(answer.accepted) || !Array.isArray(answer.rejected)) {
      return false
    }
    return await applyAnswer(env.from, answer)
  } catch {
    return false
  }
}

// --- suggesting to someone else ---

/** The relay refuses a larger mailbox item (`MAILBOX_MAX_BODY`). */
const MAILBOX_ITEM_MAX = 4096

/**
 * Seal entries to the owner of a shared record, for them to approve, and leave
 * them in their mailbox. The entries of one save travel as one message, or as
 * several when they would not fit in one. All are sealed before any is sent, so
 * one that is too long leaves nothing half sent.
 */
export async function sendSuggestion(
  owner: { ownerEd: string; ownerX: string },
  drafts: Draft[],
): Promise<Suggestion[]> {
  if (!client || !identity || !eventId) throw new Error('Not connected to the relay. Try again in a moment.')
  const me = identity
  const idOf = eventId
  const events = drafts.map((d): DraftEvent => {
    const content = {
      kind: d.kind,
      code: d.code ?? null,
      effective_at: d.effective_at,
      value: d.value,
      provenance: { source: 'self', source_doc: null },
    }
    return { id: idOf(JSON.stringify(content)), ...content }
  })

  const sentAt = Date.now()
  const utf8 = new TextEncoder()
  const seal = (batch: DraftEvent[]): { batch: DraftEvent[]; bytes: Uint8Array; id: string }[] => {
    const body = utf8.encode(JSON.stringify({ proposals: batch.map((event) => ({ event })) }))
    const envelope = me.seal_message(fromHex(owner.ownerX), 'proposal', sentAt, body)
    const bytes = utf8.encode(envelope)
    if (bytes.length <= MAILBOX_ITEM_MAX) return [{ batch, bytes, id: (JSON.parse(envelope) as Envelope).id }]
    if (batch.length === 1) throw new Error('This is too long to send. Shorten it and try again.')
    const half = Math.ceil(batch.length / 2)
    return [...seal(batch.slice(0, half)), ...seal(batch.slice(half))]
  }

  const sent: Suggestion[] = []
  for (const { batch, bytes, id } of seal(events)) {
    // Random, because the relay lets any identity write over an item whose id it
    // can guess.
    const itemId = `suggestion-${toHex(crypto.getRandomValues(new Uint8Array(16)))}`
    await client.putMailbox(owner.ownerEd, itemId, bytes)
    const suggestion: Suggestion = {
      id,
      ownerEd: owner.ownerEd,
      itemId,
      sentAt,
      drafts: batch.map((event) => ({ event, status: 'waiting' })),
    }
    await putSuggestion(suggestion)
    sent.push(suggestion)
  }
  return sent
}

/** Take a suggestion back: an empty proposal over the item it was left under.
 * The owner's app drops what it filed from that item when it next syncs. */
export async function withdrawSuggestion(s: Suggestion, ownerX: string): Promise<void> {
  if (!client || !identity) throw new Error('Not connected to the relay. Try again in a moment.')
  const utf8 = new TextEncoder()
  const envelope = identity.seal_message(
    fromHex(ownerX),
    'proposal',
    Date.now(),
    utf8.encode(JSON.stringify({ proposals: [] })),
  )
  await client.putMailbox(s.ownerEd, s.itemId, utf8.encode(envelope))
  await removeSuggestion(s.id)
}

// --- resolution: echo the decision back to the proposer ---

/**
 * Once every draft in a remote proposal is decided, seal a `proposal_result`
 * back to the proposer's mailbox, delete the now-handled incoming item, and
 * forget that remote proposal locally. Locally-read records have neither an
 * item nor a recipient, so their resolved decisions remain as the re-read merge
 * baseline. A no-op while any draft is still pending.
 *
 * The reply is sealed to the proposer's **X25519** key, which the incoming
 * `proposal` envelope does not carry (it carries only the proposer's Ed25519
 * `from`). We resolve it from the record of the grant this device issued, or
 * the `proposers` directory (see proposals.ts). If it is unknown, the local resolution still stands —
 * approved events were already signed and synced — but the reply is deferred
 * and `resultSent` stays false, so a later pass can complete it once the key is
 * known. Returns whether resolution completed.
 */
export async function resolveProposalIfDone(proposalId: string): Promise<boolean> {
  const record = await getProposal(proposalId)
  if (!record || !record.resolved || record.resultSent) return false

  // A locally-read proposal has no envelope to delete and nobody to reply to —
  // this device authored it. Keep its resolved decisions as the re-read merge
  // baseline: pendingProposals already hides resolved records, so retention adds
  // no inbox work while preventing an approved/rejected event from returning as
  // a fresh draft on the next pass.
  if (record.local) {
    return true
  }

  if (!client || !identity) return false
  const proposer = (await getGrantMeta())[record.fromEd] ?? (await getProposer(record.fromEd))
  if (!proposer) {
    // Can't seal the reply without the proposer's X25519 key. Leave the item in
    // the mailbox and the record unsent; approvals already landed regardless.
    console.warn(`proposal ${proposalId}: proposer ${record.fromEd} has no known key, reply deferred`)
    await markResultSent(proposalId, false)
    return false
  }

  try {
    const bodyJson = JSON.stringify(resultBodyFor(record))
    const envelope = identity.seal_message(
      fromHex(proposer.x25519),
      'proposal_result',
      Date.now(),
      new TextEncoder().encode(bodyJson),
    )
    const replyId = `proposal-result-${record.id.slice(0, 32)}`
    await client.putMailbox(proposer.ed, replyId, new TextEncoder().encode(envelope))
    await client.deleteMailbox(record.mailboxItemId)
    await removeProposal(proposalId)
    return true
  } catch (err) {
    console.warn(`proposal ${proposalId}: sending proposal_result failed:`, err)
    await markResultSent(proposalId, false)
    return false
  }
}
