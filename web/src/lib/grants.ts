// The grant graph as this device sees it: who I've granted (with scope), and the
// enrollment flow that issues a grant. The relay is the source of truth for the
// *edges* (`GET /v0/grants` returns the grantee list), but it returns only public
// keys — the label, the grant kind, and the scope I chose are
// local display state, kept here so the devices-and-grants screen can render them.
//
// Pure + IndexedDB only, no wasm and no relay
// client, so the graph assembly and enrollment persistence unit-test under node
// vitest; the crypto/relay steps of enrollment ride injected boundaries.
import { get, put } from './db'
import {
  currentStatement,
  manages,
  ownRoles,
  stateRole,
  accessFrom,
  type Access,
  type Role,
  type RoleDeps,
  type RoleStatement,
} from './roles'
import type { Category } from './category'
import { sealKeyHandoff, keyHandoffItemId, type SealingIdentity, type WrappableKeyring } from './keyring'

/** `node` is a processing node's grant. The app no longer issues one, but one
 * issued earlier is still a live edge that must be listed, re-keyed on a
 * rotation, and revocable like any other. */
export type GrantKind = 'household' | 'node'

/** Default blob-id prefix scopes for a grant (design §4): a household member
 * reads the record, its captured documents, the roles the owner stated, and what
 * co-managers wrote. */
export const HOUSEHOLD_PREFIXES = ['ev-', 'att-', 'role-', 'co-']

/** What the relay is told a role needs. A co-manager also reads the overlay they
 * edit, and writes. */
function scopeFor(role: Role): { prefixes: string[]; write?: true } {
  return role === 'co_manager'
    ? { prefixes: [...HOUSEHOLD_PREFIXES, 'cur-'], write: true }
    : { prefixes: [...HOUSEHOLD_PREFIXES] }
}

/** Local record of a grant this device issued — the relay returns only the ed
 * list, so the label, kind, scope, and the grantee's X25519 key (needed to
 * re-key on rotation) live here. Keyed by grantee Ed25519 hex. */
export interface GrantMeta {
  ed: string
  x25519: string
  label: string
  kind: GrantKind
  prefixes: string[]
  /** Whether the relay lets them write. */
  write?: true
  /** Expiry in Unix seconds, if the owner set one (design Q4: none by default). */
  expiresAt?: number
  issuedAt: string
}

const GRANT_META_KEY = 'grantMeta'

export async function getGrantMeta(): Promise<Record<string, GrantMeta>> {
  return (await get<Record<string, GrantMeta>>('prefs', GRANT_META_KEY)) ?? {}
}

export async function putGrantMeta(meta: GrantMeta): Promise<void> {
  const all = await getGrantMeta()
  all[meta.ed] = meta
  await put('prefs', all, GRANT_META_KEY)
}

export async function removeGrantMeta(ed: string): Promise<void> {
  const all = await getGrantMeta()
  delete all[ed]
  await put('prefs', all, GRANT_META_KEY)
}

/** One edge in the outgoing grant graph: an identity I've granted, resolved
 * against local metadata. */
export interface OutgoingGrant {
  ed: string
  label: string
  kind: GrantKind
  /** The scope prefixes I set, or `[]` for a legacy (unscoped) grant. */
  prefixes: string[]
  expiresAt?: number
  /** True when there is no local metadata for this edge — a grant issued before
   * scopes (or from another device): it works, but its scope and the grantee's
   * X25519 key are unknown here, so it cannot be auto-re-keyed on rotation. */
  legacy: boolean
  /** What the owner's statement in force gives them. */
  access: Access
  /** False when this device can neither find a role to replace nor put the grant
   * again without losing terms it does not know: a grant from before roles, made
   * on another device. */
  changeable: boolean
}

/**
 * Assemble the outgoing grant graph from the relay's grantee list and this
 * device's local metadata. A grantee with no metadata is a legacy edge (unscoped,
 * un-re-keyable here). Pure — the caller supplies both inputs. Sorted by label
 * then ed so the screen renders stably.
 */
export function buildOutgoing(
  grantees: string[],
  meta: Record<string, GrantMeta>,
  statements: RoleStatement[] = [],
  ownerEd = '',
): OutgoingGrant[] {
  return grantees
    .map((ed): OutgoingGrant => {
      const m = meta[ed]
      const statement = currentStatement(statements, ownerEd, ed)
      const access = accessFrom(statement)
      if (!m) {
        return { ed, label: '', kind: 'household', prefixes: [], legacy: true, access, changeable: !!statement }
      }
      return {
        ed,
        label: m.label,
        kind: m.kind,
        prefixes: m.prefixes,
        expiresAt: m.expiresAt,
        legacy: false,
        access,
        changeable: m.kind === 'household',
      }
    })
    .sort((a, b) => a.label.localeCompare(b.label) || (a.ed < b.ed ? -1 : a.ed > b.ed ? 1 : 0))
}

/** The still-trusted grantees to re-key on a rotation: every outgoing grant with
 * a known X25519 key (i.e. non-legacy), minus an optionally-revoked one. A legacy
 * grant cannot be re-keyed (its key is unknown), so it is excluded — the UI warns
 * that such grants must be re-issued to survive a rotation. */
export function granteesToReKey(
  meta: Record<string, GrantMeta>,
  excludeEd: string | null,
): { ed: string; x25519: string; label: string }[] {
  return Object.values(meta)
    .filter((m) => m.ed !== excludeEd)
    .map((m) => ({ ed: m.ed, x25519: m.x25519, label: m.label }))
}

// --- enrollment ---

/** The relay surface enrollment drives — a narrow slice of `RelayClient`. */
export interface EnrollRelay {
  putBlob(id: string, blob: Uint8Array): Promise<void>
  putGrant(granteeHex: string, scope?: { prefixes?: string[]; expires_at?: number; write?: boolean }): Promise<void>
  listGrants(): Promise<string[]>
  putMailbox(recipientHex: string, id: string, blob: Uint8Array): Promise<void>
}

export interface EnrollParams {
  relay: EnrollRelay
  identity: SealingIdentity & RoleDeps['identity']
  /** Seals the role statement. */
  key: RoleDeps['key']
  /** The owner's current vault keyring — wrapped to the grantee in the handoff. */
  keyring: WrappableKeyring
  /** The owner's own display name, shown to the grantee as the inviter (the
   * `key_handoff` body's `label`). */
  ownerLabel: string
  grantee: {
    ed: string
    x25519: string
    /** Local label the owner assigns this grantee. */
    label: string
    role: Role
    categories: Category[]
    /** Optional expiry in Unix seconds (per-grant opt-in). */
    expiresAt?: number
  }
  now?: number
}

/**
 * Enroll a grantee (design §4/§7): state their role, PUT a scoped grant, deposit the vault keyring
 * re-wrapped to them in a signed `key_handoff`, and record the grant locally.
 *
 * The role goes first. A grant without one reads as a viewer of everything, so
 * the other order would leave a moment when they could pull the whole record.
 */
export async function enrollGrantee(params: EnrollParams): Promise<void> {
  const { relay, identity, keyring, grantee } = params
  const now = params.now ?? Date.now()
  const scope = scopeFor(grantee.role)

  await stateRole(
    { relay, identity, key: params.key, now },
    { grantee: grantee.ed, role: grantee.role, categories: grantee.categories, open: true },
  )
  await relay.putGrant(grantee.ed, { ...scope, expires_at: grantee.expiresAt })

  const envelope = sealKeyHandoff(identity, keyring, grantee.x25519, params.ownerLabel, now)
  await relay.putMailbox(grantee.ed, keyHandoffItemId(identity.ed25519_public_hex), envelope)

  await putGrantMeta({
    ed: grantee.ed,
    x25519: grantee.x25519,
    label: grantee.label,
    kind: 'household',
    ...scope,
    expiresAt: grantee.expiresAt,
    issuedAt: new Date(now).toISOString(),
  })
  if (grantee.role === 'co_manager') await showCoEntries(relay, identity.ed25519_public_hex)
}

// --- changing and closing a role ---

/** `takeIn` is sync.ts's: it pulls what someone has written and lists the ids that
 * count, which the statement ending or narrowing their role has to name. */
export type ChangeDeps = RoleDeps & { relay: EnrollRelay; takeIn: (ed: string) => Promise<string[]> }

/** Put a grant again with other terms. The PUT replaces them all, so it carries
 * the expiry over. */
async function regrant(relay: EnrollRelay, meta: GrantMeta, scope: { prefixes: string[]; write?: true }): Promise<void> {
  if (meta.write === scope.write && meta.prefixes.join() === scope.prefixes.join()) return
  await relay.putGrant(meta.ed, { ...scope, expires_at: meta.expiresAt })
  await putGrantMeta({ ...meta, prefixes: scope.prefixes, write: scope.write })
}

/** Let everyone else who reads this record fetch what co-managers write, where
 * their grant is from before there were any. Never one the relay no longer has,
 * or whose role is closed: another device revoked it, and this would undo that. */
async function showCoEntries(relay: EnrollRelay, ownerEd: string): Promise<void> {
  const live = new Set(await relay.listGrants())
  const roles = await ownRoles()
  for (const meta of Object.values(await getGrantMeta())) {
    if (meta.kind !== 'household' || meta.prefixes.includes('co-') || !live.has(meta.ed)) continue
    if (!accessFrom(currentStatement(roles, ownerEd, meta.ed)).open) continue
    await regrant(relay, meta, { prefixes: [...meta.prefixes, 'co-'], write: meta.write })
  }
}

/**
 * Give a person who already has a grant another role or other categories.
 *
 * The relay's terms change first. Where the role is being cut back, nothing more
 * can then arrive between listing what was accepted and signing the statement.
 */
export async function changeRole(deps: ChangeDeps, ed: string, role: Role, categories: Category[]): Promise<void> {
  const owner = deps.identity.ed25519_public_hex
  const meta = (await getGrantMeta())[ed]
  const current = currentStatement(await ownRoles(), owner, ed)
  const managed = !!current && manages(accessFrom(current))
  if (!meta && (!current || (role === 'co_manager' && !managed))) {
    throw new Error('Change this from the device you shared from.')
  }
  if (meta) await regrant(deps.relay, meta, scopeFor(role))
  const accepted = managed ? await deps.takeIn(ed) : []
  await stateRole(deps, { grantee: ed, role, categories, open: true, accepted })
  if (role === 'co_manager') await showCoEntries(deps.relay, owner)
}

/** State that a person has no role any more. Called before the grant goes, so
 * that a revocation that stops halfway has already taken the role back. */
export async function closeRole(deps: ChangeDeps, ed: string): Promise<void> {
  const current = currentStatement(await ownRoles(), deps.identity.ed25519_public_hex, ed)
  if (!current?.open) return
  const { role } = accessFrom(current)
  const meta = (await getGrantMeta())[ed]
  if (meta?.write) await regrant(deps.relay, meta, { prefixes: meta.prefixes })
  const accepted = role === 'co_manager' ? await deps.takeIn(ed) : []
  await stateRole(deps, { grantee: ed, role, categories: [], open: false, accepted })
}
