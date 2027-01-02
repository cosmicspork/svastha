// The proposal inbox: draft events for review, read on this device
// (read-page.ts) or deposited into the owner's mailbox by another identity. The
// owner approves / edits-then-approves / rejects each; approved drafts are
// signed by the owner's own device (stamping `proposed` provenance) and appended
// to the log, and the decision is echoed back to the proposer as a
// `proposal_result` envelope.
//
// This module is the pure persistence + decision layer: IndexedDB and plain
// stores only, no wasm and no relay, so it unit-tests under node vitest the same
// way notifications.ts / drafts.ts do. The crypto (verify/open the incoming
// envelope, seal the reply) lives in mailbox.ts, which owns the configured
// client and identity; the UI (routes/Proposals.svelte) drives the per-draft
// actions and the owner's signing.
import { writable } from 'svelte/store'
import { getAll, getAllFromIndex, get, put, del, mutate } from './db'
import type { EventKind, EventValue } from './drafts'
import type { Code } from './codes'

/** The core `Event` JSON a proposal draft carries: schema-valid and
 * content-addressed, but unsigned until the owner approves. Mirrors
 * `StoredEvent['event']` minus the (owner-stamped-on-approval) `proposed`. */
export interface DraftEvent {
  id: string
  kind: EventKind
  code: Code | null
  effective_at: string | null
  value: EventValue | null
  provenance: { source: string; source_doc: string | null }
}

export type DraftStatus = 'pending' | 'approved' | 'rejected'

/** One proposed event with its extraction provenance and the owner's decision.
 * `source_blob`/`method`/`model` are the proposer's extraction context (spec's
 * `DraftProposal`); they ride onto the approved event's `proposed` field. */
export interface ProposalDraft {
  event: DraftEvent
  source_blob?: string
  method?: string
  model?: string
  status: DraftStatus
}

/** One received proposal *message*, keyed by the envelope message id — the
 * spec's dedupe identity (see `spec/README.md`, "Message id and signing"), so a
 * re-pull of the same mailbox item never re-processes an already-seen batch. */
export interface ProposalRecord {
  /** Envelope message id (hex). Dedupe key and the `proposal_id` echoed back. */
  id: string
  /** The proposer's Ed25519 identity (hex), verified equal to the relay's
   * `svastha-from` attestation before this record was ever written. */
  fromEd: string
  /** The relay mailbox item id the envelope was fetched under, so the item can
   * be deleted once the whole proposal is resolved. Distinct from `id` (the
   * depositor chooses the item id; `id` is the signed content id inside). */
  mailboxItemId: string
  /** Envelope `sent_at` (Unix ms) — informational, never trusted for ordering. */
  sentAt: number
  /** ISO instant this device first stored the record. */
  receivedAt: string
  drafts: ProposalDraft[]
  /** Every draft decided (none still `pending`). */
  resolved: boolean
  /** The `proposal_result` was deposited back to the proposer's mailbox. */
  resultSent: boolean
  /** Read on this device rather than routed in from a proposer's mailbox. There
   * is no envelope to delete and nobody to echo a result to — this device is the
   * owner — so resolution just forgets the record. See `read-page.ts`. */
  local?: boolean
}

/** The proposer identity directory: the label and — crucially — the X25519 key
 * needed to seal a `proposal_result` back to a proposer. Enrolling a processing
 * node used to write it, and nothing in the app does now; the rows it wrote are
 * still read, so a proposal such a node left behind can be decided and answered. The incoming `proposal` envelope carries only the proposer's Ed25519
 * (`from`), so the reply key must come from this out-of-band record. */
export interface ProposerRecord {
  ed: string
  x25519: string
  label: string
  /** What the identity is, when the writer knew. Stored rows carry it; nothing
   * reads it. */
  kind?: 'node' | 'caregiver'
}

// --- pure helpers (unit-tested directly) ---

/** Build a fresh record from a verified, opened proposal envelope. Every draft
 * starts `pending`. */
export function buildProposalRecord(input: {
  id: string
  fromEd: string
  mailboxItemId: string
  sentAt: number
  drafts: { event: DraftEvent; source_blob?: string; method?: string; model?: string }[]
  receivedAt?: string
  local?: boolean
}): ProposalRecord {
  return {
    id: input.id,
    fromEd: input.fromEd,
    mailboxItemId: input.mailboxItemId,
    sentAt: input.sentAt,
    receivedAt: input.receivedAt ?? new Date().toISOString(),
    drafts: input.drafts.map((d) => ({ ...d, status: 'pending' as const })),
    resolved: false,
    resultSent: false,
    ...(input.local ? { local: true } : {}),
  }
}

/** Records with at least one still-pending draft, oldest first (received
 * order) — the inbox works through them top to bottom. */
export function pendingRecords(records: ProposalRecord[]): ProposalRecord[] {
  return records
    .filter((r) => r.drafts.some((d) => d.status === 'pending'))
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
}

/** Group records by proposer (Ed25519), preserving each group's received
 * order — the inbox lists one section per identity, with batch-approve across
 * all of that proposer's pending drafts. */
export function groupByProposer(records: ProposalRecord[]): Map<string, ProposalRecord[]> {
  const out = new Map<string, ProposalRecord[]>()
  for (const r of records) {
    const list = out.get(r.fromEd) ?? []
    list.push(r)
    out.set(r.fromEd, list)
  }
  return out
}

/** The `proposal_result` body for a resolved record: the proposer's own
 * proposal id, plus the *event content ids* it accepted and rejected (spec's
 * `ProposalResultBody`). */
export function resultBodyFor(record: ProposalRecord): {
  proposal_id: string
  accepted: string[]
  rejected: string[]
} {
  return {
    proposal_id: record.id,
    accepted: record.drafts.filter((d) => d.status === 'approved').map((d) => d.event.id),
    rejected: record.drafts.filter((d) => d.status === 'rejected').map((d) => d.event.id),
  }
}

export function isResolved(record: ProposalRecord): boolean {
  return record.drafts.every((d) => d.status !== 'pending')
}

/**
 * Fold a re-received (or re-read) record into the one already stored.
 *
 * Every draft the owner has already decided survives; the still-undecided ones
 * are replaced by the incoming set. A mailbox re-pull carries the same drafts,
 * so this is a no-op there — the dedupe guarantee — while a second read of the
 * same page carries a freshly coded set, and that one has to land.
 *
 * Ordering follows the incoming drafts, with decided drafts the new pass no
 * longer proposes kept at the end rather than dropped: a decision is a fact
 * about an event, not about the pass that suggested it.
 */
export function mergeProposal(
  existing: ProposalRecord,
  incoming: ProposalRecord,
): ProposalRecord {
  const decided = new Map(
    existing.drafts.filter((d) => d.status !== 'pending').map((d) => [d.event.id, d]),
  )
  const proposed = new Set(incoming.drafts.map((d) => d.event.id))
  const drafts = [
    ...incoming.drafts.map((d) => decided.get(d.event.id) ?? d),
    ...[...decided.values()].filter((d) => !proposed.has(d.event.id)),
  ]
  const merged = { ...existing, drafts }
  merged.resolved = isResolved(merged)
  return merged
}

/** Total still-pending drafts across records — the badge/notification count. */
export function pendingDraftCount(records: ProposalRecord[]): number {
  return records.reduce((n, r) => n + r.drafts.filter((d) => d.status === 'pending').length, 0)
}

// --- pagination (M5/D5): a proposer group renders 20 drafts at a time ---

export const PROPOSALS_PAGE_SIZE = 20

/** Flatten a proposer's records into their drafts in the order the inbox
 * displays them (record order, then each record's own draft order). A
 * draft's position depends only on this order, never on its `status` — so
 * approving/rejecting a draft in place can't move the pagination boundary. */
export function flattenDrafts(
  records: ProposalRecord[],
): { record: ProposalRecord; draft: ProposalDraft }[] {
  const out: { record: ProposalRecord; draft: ProposalDraft }[] = []
  for (const record of records) {
    for (const draft of record.drafts) out.push({ record, draft })
  }
  return out
}

/** The first `shown` drafts of a group (decided or pending — pagination
 * doesn't discriminate) plus how many are still hidden, for the "Show N
 * more" control. */
export function visibleDrafts(
  records: ProposalRecord[],
  shown: number,
): { visible: { record: ProposalRecord; draft: ProposalDraft }[]; remaining: number } {
  const flat = flattenDrafts(records)
  return { visible: flat.slice(0, shown), remaining: Math.max(0, flat.length - shown) }
}

// --- approve-all confirmation sheet (M5/D5) ---

/** Copy for the approve-all confirmation sheet. Design-locked: both the
 * heading and the confirm button echo the exact pending count, so "all"
 * never reads as ambiguous about scope (it's every pending draft in the
 * group, not just what's currently paginated into view). */
export function approveAllSheetCopy(count: number): {
  heading: string
  body: string
  confirmLabel: string
} {
  return {
    heading: `Approve ${count} entries?`,
    body: 'Each one is signed with your key, exactly as if you had logged it yourself. You can still edit or remove entries afterwards.',
    confirmLabel: `Approve ${count}`,
  }
}

// --- store ---

/** All records with pending drafts, mirrored for the badge and the inbox
 * screen. Hydrated on unlock and after every action; a plain `writable` (not a
 * rune module) so notifications.ts / node tests can read it without the Svelte
 * compiler. */
export const pendingProposals = writable<ProposalRecord[]>([])

// --- IndexedDB-backed ops ---

const STORE = 'proposals'

export function listProposals(): Promise<ProposalRecord[]> {
  return getAll<ProposalRecord>(STORE)
}

export function getProposal(id: string): Promise<ProposalRecord | undefined> {
  return get<ProposalRecord>(STORE, id)
}

/** Reload the `pendingProposals` store from IndexedDB. Called after any change. */
export async function refreshPendingProposals(): Promise<void> {
  pendingProposals.set(pendingRecords(await listProposals()))
}

/**
 * Store a proposal, deduped by message id.
 *
 * A record already filed under this id is **merged** with the incoming one (see
 * {@link mergeProposal}), not replaced and not ignored: decisions survive, which
 * is the "aren't re-processed on re-pull" guarantee, while a second pass over
 * the same source lands its new drafts. Returns `true` only when the record was
 * new — what a caller that counts arrivals wants to know.
 *
 * The merge runs **inside** the write transaction. Read-then-write as two
 * transactions would let a decision commit in the gap, and the merge — computed
 * from the pre-decision snapshot — would then write it back out: the periodic
 * pull re-upserts every still-pending mailbox item, so that gap overlaps exactly
 * the moment the owner is tapping Approve.
 */
export async function upsertProposal(record: ProposalRecord): Promise<boolean> {
  let existed = false
  await mutate<ProposalRecord>(STORE, record.id, (existing) => {
    existed = existing !== undefined
    return existing ? mergeProposal(existing, record) : record
  })
  await refreshPendingProposals()
  return !existed
}

/** Set draft decisions in bulk (by event content id, stable across reloads).
 * Each touched record is read, flipped, and written in **one** transaction and
 * `resolved` recomputed; unknown proposal ids and draft ids are skipped. One
 * store refresh at the end, however many drafts flip — what keeps a 20-draft
 * approve-all from re-reading and re-rendering the inbox per draft. Returns
 * only the records that actually changed, keyed by proposal id.
 *
 * The per-record transaction is the point: a concurrent {@link upsertProposal}
 * from the pull loop is then ordered either wholly before this flip (and this
 * flip re-reads its result) or wholly after (and its merge sees the decision),
 * with no interleaving that can write a pre-decision snapshot back. */
export async function setDraftStatuses(
  updates: { proposalId: string; eventId: string; status: DraftStatus }[],
): Promise<Map<string, ProposalRecord>> {
  const byProposal = new Map<string, { eventId: string; status: DraftStatus }[]>()
  for (const { proposalId, ...rest } of updates) {
    byProposal.set(proposalId, [...(byProposal.get(proposalId) ?? []), rest])
  }
  const changed = new Map<string, ProposalRecord>()
  for (const [proposalId, entries] of byProposal) {
    const wanted = new Map(entries.map((e) => [e.eventId, e.status]))
    const { written, value } = await mutate<ProposalRecord>(STORE, proposalId, (record) => {
      if (!record || !record.drafts.some((d) => wanted.has(d.event.id))) return undefined
      const next = {
        ...record,
        drafts: record.drafts.map((d) =>
          wanted.has(d.event.id) ? { ...d, status: wanted.get(d.event.id)! } : d,
        ),
      }
      next.resolved = isResolved(next)
      return next
    })
    if (written && value) changed.set(proposalId, value)
  }
  await refreshPendingProposals()
  return changed
}

/** Set one draft's decision. Persists and refreshes the store. Returns the
 * updated record (or undefined if the id/draft is unknown). */
export async function setDraftStatus(
  proposalId: string,
  eventId: string,
  status: DraftStatus,
): Promise<ProposalRecord | undefined> {
  return (await setDraftStatuses([{ proposalId, eventId, status }])).get(proposalId)
}

/** Mark a resolved record's reply as sent (or record that the send failed).
 * Same single-transaction read-modify-write as the two above: a send finishing
 * alongside a decision must not carry the record's other fields back to what
 * they were when the send started. */
export async function markResultSent(proposalId: string, sent: boolean): Promise<void> {
  const { written } = await mutate<ProposalRecord>(STORE, proposalId, (record) =>
    record ? { ...record, resultSent: sent } : undefined,
  )
  if (written) await refreshPendingProposals()
}

/** Rework a stored proposal's drafts in one transaction. Returns the new record,
 * or undefined when `fn` changed nothing. */
export async function updateProposal(
  proposalId: string,
  fn: (drafts: ProposalDraft[]) => ProposalDraft[],
): Promise<ProposalRecord | undefined> {
  const { written, value } = await mutate<ProposalRecord>(STORE, proposalId, (record) => {
    if (!record) return undefined
    const drafts = fn(record.drafts)
    if (drafts.length === record.drafts.length && drafts.every((d, i) => d === record.drafts[i])) return undefined
    const next = { ...record, drafts }
    return { ...next, resolved: isResolved(next) }
  })
  if (!written) return undefined
  await refreshPendingProposals()
  return value
}

/** Forget a resolved proposal locally (e.g. after the reply is sent and the
 * mailbox item cleaned up). The inbox keeps only live work. */
export async function removeProposal(proposalId: string): Promise<void> {
  await del(STORE, proposalId)
  await refreshPendingProposals()
}

export function proposalsFrom(fromEd: string): Promise<ProposalRecord[]> {
  return getAllFromIndex<ProposalRecord>(STORE, 'from', IDBKeyRange.only(fromEd))
}

// --- proposer directory ---

export function getProposer(ed: string): Promise<ProposerRecord | undefined> {
  return get<ProposerRecord>('proposers', ed)
}

export function putProposer(record: ProposerRecord): Promise<void> {
  return put('proposers', record)
}
