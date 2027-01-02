// What one person may do with another's record. The owner states it in a signed
// role statement (`crates/core/src/role.rs`), synced as a `role-{id}` blob, and
// each app checks it offline. The latest statement about a person is the one in
// force; a grant with no statement is from before roles, and reads as a viewer
// of everything.
//
// The record has one key, so the categories are a limit the other person's app
// keeps, not one the encryption enforces. Screens that offer a role say so.
import { getAll, put } from './db'
import { CATEGORIES, CATEGORY_META, categorize, type Categorizable, type Category } from './category'

export type Role = 'viewer' | 'contributor' | 'co_manager'

export interface RoleStatement {
  id: string
  /** The owner who signed it. */
  author: string
  signature: string
  grantee: string
  role: string
  categories: string[]
  open: boolean
  accepted?: string[]
  /** The owner's clock, Unix milliseconds. */
  issued_at: number
}

/** What a statement comes to for a reader. */
export interface Access {
  role: Role
  /** Null means all of them: a grant from before roles. */
  categories: Category[] | null
  open: boolean
}

export const ROLES: Record<Role, { label: string; summary: string; can: string[]; cannot: string[] }> = {
  viewer: {
    label: 'Viewer',
    summary: 'Reads what you choose. Changes nothing.',
    can: [],
    cannot: ['Add or change anything'],
  },
  contributor: {
    label: 'Contributor',
    summary: 'Suggests entries. You approve each one before it joins your record.',
    can: ['Suggest entries, which wait in your Suggestions inbox'],
    cannot: ['Add anything without your approval', 'Edit or hide what is already there'],
  },
  co_manager: {
    label: 'Co-manager',
    summary: 'Logs, edits and sets reminders directly, signed in their own name.',
    can: [
      'Log entries without asking you, shown as logged by them',
      'Rename, hide, set targets and reminders',
    ],
    cannot: ['Sign as you', 'Hold your seed phrase', 'Share your record with anyone else'],
  },
}

/** The roles to choose from. A co-manager needs a relay that keeps them to their
 * own entries (`relayTakesCoWrites`). */
export const offeredRoles = (coWrites: boolean): Role[] =>
  coWrites ? ['viewer', 'contributor', 'co_manager'] : ['viewer', 'contributor']

/** What a new grant starts with: every category that is not sensitive. */
export const DEFAULT_CATEGORIES = CATEGORIES.filter((c) => !CATEGORY_META[c].sensitive)

/** The statement in force about `grantee` in `owner`'s record. One signed by
 * anyone else counts for nothing, whichever vault it was found in. */
export function currentStatement(
  statements: RoleStatement[],
  owner: string,
  grantee: string,
): RoleStatement | undefined {
  let latest: RoleStatement | undefined
  for (const s of statements) {
    if (s.author !== owner || s.grantee !== grantee) continue
    if (!latest || s.issued_at > latest.issued_at || (s.issued_at === latest.issued_at && s.id > latest.id)) {
      latest = s
    }
  }
  return latest
}

/** A role this build does not know reads as the least one. */
export function accessFrom(statement: RoleStatement | undefined): Access {
  if (!statement) return { role: 'viewer', categories: null, open: true }
  return {
    role: Object.hasOwn(ROLES, statement.role) ? (statement.role as Role) : 'viewer',
    categories: CATEGORIES.filter((c) => statement.categories.includes(c)),
    open: statement.open,
  }
}

export function admits(access: Access, event: Categorizable): boolean {
  return access.categories === null || access.categories.includes(categorize(event))
}

/** Whether someone with this access may suggest this entry. Both ends ask: the
 * sender's app before it offers a form, and the owner's on arrival, which is the
 * one that counts. */
export function maySuggest(access: Access, event: Categorizable): boolean {
  return access.open && access.role === 'contributor' && admits(access, event)
}

/** Whether someone with this access writes into the record themselves. */
export function manages(access: Access | undefined): boolean {
  return !!access && access.open && access.role === 'co_manager'
}

export function mayLog(access: Access | undefined, event: Categorizable): boolean {
  return !!access && manages(access) && admits(access, event)
}

/** "Vitals, Symptoms and Meds". */
export function withList(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

export function categoriesText(categories: Category[] | null): string {
  if (categories === null || categories.length === CATEGORIES.length) return 'All categories'
  if (categories.length === 0) return 'No categories'
  const left = CATEGORIES.filter((c) => !categories.includes(c))
  const names = (list: Category[]) => withList(list.map((c) => CATEGORY_META[c].label))
  return left.length <= 3 ? `Everything except ${names(left)}` : names(categories)
}

// --- this record's own statements ---

export function ownRoles(): Promise<RoleStatement[]> {
  return getAll<RoleStatement>('roles')
}

export interface RoleDeps {
  relay: { putBlob(id: string, blob: Uint8Array): Promise<void> }
  identity: { readonly ed25519_public_hex: string; sign_role(json: string): string }
  /** The vault key; `KeyringBlobKey` satisfies it. */
  key: { seal(plaintext: Uint8Array, aad: Uint8Array): Uint8Array }
  now?: number
}

/**
 * Sign a statement and put it at the relay, then keep it here. In that order,
 * and not through the outbox: a role nobody else can read yet must not show as
 * given, so this fails when the relay cannot be reached.
 */
export async function stateRole(
  deps: RoleDeps,
  content: { grantee: string; role: Role; categories: Category[]; open: boolean; accepted?: string[] },
): Promise<RoleStatement> {
  const before = currentStatement(await ownRoles(), deps.identity.ed25519_public_hex, content.grantee)
  // Two of the owner's devices can disagree about the time. The newer choice
  // must still be the later statement.
  const issued_at = Math.max(deps.now ?? Date.now(), before ? before.issued_at + 1 : 0)
  const json = deps.identity.sign_role(JSON.stringify({ ...content, issued_at }))
  const signed = JSON.parse(json) as RoleStatement
  const id = `role-${signed.id}`
  const utf8 = new TextEncoder()
  await deps.relay.putBlob(id, deps.key.seal(utf8.encode(json), utf8.encode(id)))
  await put('roles', signed)
  return signed
}
