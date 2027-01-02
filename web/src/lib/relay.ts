// HTTP client for the zero-knowledge relay. Every request is authenticated by an
// Ed25519 signature over a canonical descriptor; the signing bytes are defined
// once in `core` and produced here via the wasm `sign_request` binding, so the
// browser and relay agree exactly. The relay stores opaque ciphertext — seal
// before uploading and open after downloading (see `WasmDataKey`).
import type { WasmIdentity } from './svastha'
import { contract_version } from './svastha'
import { toHex } from './hex'
import { SOCKET_PROTOCOL } from './events-stream'
import { RelayError } from './relay-error'
import { pageFromResponse, type BlobBodyPage } from './blob-batch'

/** Strip a trailing slash so `${url}/v0/...` never double-slashes. */
export function normalizeRelayUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/** One entry in a `GET /v0/mailbox` listing: an id and the depositor's hex
 * Ed25519 public key. */
export interface MailboxItem {
  id: string
  from: string
}

/** The outcome of {@link RelayClient.getBlobConditional}: an `If-None-Match`
 * conditional GET, so a re-fetch of unchanged content costs a `304`, not a
 * body (see `spec/README.md`, "Curation etags"). */
export type ConditionalBlob =
  | { status: 'ok'; blob: Uint8Array; etag: string | null }
  | { status: 'not-modified' }
  | { status: 'missing' }

/** Optional, relay-enforced narrowing on a grant PUT (see `spec/README.md`,
 * "Grants"). Both fields are optional; an absent (or empty) scope is an
 * unscoped, no-expiry grant. */
export interface GrantScope {
  /** Blob-id prefix allowlist, e.g. `['ev-', 'att-']`. */
  prefixes?: string[]
  /** Expiry in Unix seconds; absent means the grant lives until revoked. */
  expires_at?: number
  /** Let the grantee store blobs under their own `co-` prefix. */
  write?: boolean
}

/** One entry in a `GET /v0/shares` listing: a live share's token and timing,
 * Unix seconds. Never the bundle bytes or anything content-derived — see
 * `spec/README.md`, "Cross-device listing". */
export interface RelayShareInfo {
  token: string
  created_at: number
  expires_at: number
}

/** Additive behavior the relay at `baseUrl` says it has (see `spec/README.md`'s
 * `/v0/info`); none for one that predates the field. */
export async function relayFeatures(baseUrl: string): Promise<string[]> {
  const res = await fetch(`${baseUrl}/v0/info`)
  if (!res.ok) throw new RelayError('relayFeatures', res.status)
  const { features } = (await res.json()) as { features?: unknown }
  return Array.isArray(features) ? features : []
}

/**
 * Version-negotiate with a relay before trusting it with anything: fetch its
 * unauthenticated `/v0/info` and compare `contract_version`. Throws a
 * user-facing message either way (network failure vs. version mismatch), so
 * Settings and Onboard can show the error directly.
 */
export async function checkRelayInfo(baseUrl: string): Promise<void> {
  let res: Response
  try {
    res = await fetch(`${baseUrl}/v0/info`)
  } catch {
    throw new Error('Could not reach the relay — check the address and your connection.')
  }
  if (!res.ok) {
    throw new Error('Could not reach the relay — check the address and your connection.')
  }
  const body = (await res.json()) as { contract_version: number }
  const ours = contract_version()
  if (body.contract_version !== ours) {
    throw new Error(
      `This relay speaks contract v${body.contract_version}, this app v${ours} — update the older one.`,
    )
  }
}

/** Whether a relay holds a co-manager to their own prefix. One that does not say
 * so ignores `write` on a grant, and would refuse every entry. */
export async function relayTakesCoWrites(baseUrl: string): Promise<boolean> {
  const res = await fetch(`${baseUrl}/v0/info`)
  if (!res.ok) throw new RelayError('info', res.status)
  const { capabilities } = (await res.json()) as { capabilities?: unknown }
  return Array.isArray(capabilities) && capabilities.includes('co-writes')
}

export class RelayClient {
  /**
   * @param baseUrl relay origin, e.g. `http://127.0.0.1:8787` (no trailing slash)
   * @param identity signs each request and is the owner blobs are scoped to
   */
  constructor(
    private readonly baseUrl: string,
    private readonly identity: WasmIdentity,
  ) {}

  get origin(): string {
    return normalizeRelayUrl(this.baseUrl)
  }

  /** Store (or replace) a blob under `id` for this identity. */
  async putBlob(id: string, blob: Uint8Array): Promise<void> {
    const res = await this.fetch('PUT', `/v0/blobs/${id}`, blob)
    if (!res.ok) throw new RelayError(`putBlob ${id}`, res.status)
  }

  /** Fetch a blob, or `null` if this identity has none under `id`. */
  async getBlob(id: string): Promise<Uint8Array | null> {
    const res = await this.fetch('GET', `/v0/blobs/${id}`)
    if (res.status === 404) return null
    if (!res.ok) throw new RelayError(`getBlob ${id}`, res.status)
    return new Uint8Array(await res.arrayBuffer())
  }

  /** List the blob ids this identity has stored. */
  async listBlobs(): Promise<string[]> {
    const res = await this.fetch('GET', '/v0/blobs')
    if (!res.ok) throw new RelayError('listBlobs', res.status)
    const body = (await res.json()) as { ids: string[] }
    return body.ids
  }

  /** Batched-fetch page of this identity's blobs (`?include=body`; see
   * `spec/README.md`'s "Batched fetch"): a listing and every blob's ciphertext
   * in one response, avoiding a signed (preflight-triggering) round trip per
   * id. `cursor` is the opaque `svastha-next` token from a prior page (`null`
   * for the first page); `limit` is a count ceiling, not the real page bound —
   * the relay's own byte budget can end a page sooner. Older relays that don't
   * recognize `include` answer the pre-batching JSON shape instead, which
   * {@link pageFromResponse} reports as `{kind: 'unsupported'}` for the caller
   * to fall back to the per-id path. */
  async listBlobsWithBodies(cursor: string | null, limit = 1000): Promise<BlobBodyPage> {
    // Built once and reused verbatim: the Ed25519 signature covers this exact
    // query string, so it must never be re-encoded or reordered between
    // signing (inside `fetch`, below) and sending.
    const path = `/v0/blobs?include=body&limit=${limit}${cursor !== null ? `&cursor=${cursor}` : ''}`
    const res = await this.fetch('GET', path)
    if (!res.ok) throw new RelayError('listBlobsWithBodies', res.status)
    return pageFromResponse(res)
  }

  /**
   * Fetch a blob with an `If-None-Match` conditional GET. `ifNoneMatch` is the
   * etag remembered from the last successful fetch (`null` on a first-ever
   * fetch, which the relay then always answers `200` for — nothing to compare
   * against). Only the mutable `cur-` namespace carries an etag today (see
   * `spec/README.md`), so this is only useful there; every other id's `GET`
   * simply never returns `304`.
   */
  async getBlobConditional(id: string, ifNoneMatch: string | null): Promise<ConditionalBlob> {
    return this.getConditional(`/v0/blobs/${id}`, ifNoneMatch)
  }

  /** The same for one of `ownerHex`'s blobs. */
  async getSharedBlobConditional(ownerHex: string, id: string, ifNoneMatch: string | null): Promise<ConditionalBlob> {
    return this.getConditional(`/v0/shared/${ownerHex}/blobs/${id}`, ifNoneMatch)
  }

  private async getConditional(path: string, ifNoneMatch: string | null): Promise<ConditionalBlob> {
    const headers = ifNoneMatch ? { 'if-none-match': ifNoneMatch } : undefined
    const res = await this.fetch('GET', path, undefined, headers)
    if (res.status === 304) return { status: 'not-modified' }
    if (res.status === 404) return { status: 'missing' }
    if (!res.ok) throw new RelayError(`get ${path}`, res.status)
    return {
      status: 'ok',
      blob: new Uint8Array(await res.arrayBuffer()),
      etag: res.headers.get('etag'),
    }
  }

  /** Delete a blob; resolves to whether one existed. */
  async deleteBlob(id: string): Promise<boolean> {
    const res = await this.fetch('DELETE', `/v0/blobs/${id}`)
    if (res.status === 404) return false
    if (!res.ok) throw new RelayError(`deleteBlob ${id}`, res.status)
    return true
  }

  // --- grants: relay-level read authorization for household sharing ---

  /** Authorize `granteeHex` (an Ed25519 public key, hex) to read this
   * identity's shared blobs. Idempotent upsert. An optional `scope` narrows the
   * grant with a blob-id prefix allowlist and/or an expiry (Unix seconds); an
   * absent scope means today's full-read, no-expiry grant. The scope rides the
   * request body, so it is covered by the auth signature like any other body (see
   * `spec/README.md`, "Grants"). Re-issuing for an existing grantee replaces the
   * stored scope in place. */
  async putGrant(granteeHex: string, scope?: GrantScope): Promise<void> {
    const body =
      scope && (scope.prefixes?.length || scope.expires_at !== undefined || scope.write)
        ? new TextEncoder().encode(JSON.stringify(scope))
        : undefined
    const res = await this.fetch('PUT', `/v0/grants/${granteeHex}`, body)
    if (!res.ok) throw new RelayError(`putGrant ${granteeHex}`, res.status)
  }

  /** Revoke a grant; resolves to whether one existed. */
  async deleteGrant(granteeHex: string): Promise<boolean> {
    const res = await this.fetch('DELETE', `/v0/grants/${granteeHex}`)
    if (res.status === 404) return false
    if (!res.ok) throw new RelayError(`deleteGrant ${granteeHex}`, res.status)
    return true
  }

  /** Everyone this identity has granted read access to (hex Ed25519 keys). */
  async listGrants(): Promise<string[]> {
    const res = await this.fetch('GET', '/v0/grants')
    if (!res.ok) throw new RelayError('listGrants', res.status)
    const body = (await res.json()) as { grantees: string[] }
    return body.grantees
  }

  // --- shared: reading a vault someone else granted this identity ---

  /** Everyone who has granted this identity read access to their vault. */
  async listShared(): Promise<string[]> {
    const res = await this.fetch('GET', '/v0/shared')
    if (!res.ok) throw new RelayError('listShared', res.status)
    const body = (await res.json()) as { owners: string[] }
    return body.owners
  }

  /** List `ownerHex`'s blob ids, or `null` if there is no live grant (the
   * grant was revoked, or never existed) — the relay answers the same `404`
   * either way, so this can't distinguish "revoked" from "never shared". */
  async listSharedBlobs(ownerHex: string): Promise<string[] | null> {
    const res = await this.fetch('GET', `/v0/shared/${ownerHex}/blobs`)
    if (res.status === 404) return null
    if (!res.ok) throw new RelayError(`listSharedBlobs ${ownerHex}`, res.status)
    const body = (await res.json()) as { ids: string[] }
    return body.ids
  }

  /** Batched-fetch page of `ownerHex`'s shared blobs, or `null` if there is no
   * live grant (see {@link listSharedBlobs}'s note on the shared `404`).
   * Otherwise behaves exactly like {@link listBlobsWithBodies}: frames only
   * ever cover ids the grant admits (the relay applies the grant filter before
   * framing), and an older relay's plain JSON answer surfaces as
   * `{kind: 'unsupported'}`. */
  async listSharedBlobsWithBodies(
    ownerHex: string,
    cursor: string | null,
    limit = 1000,
  ): Promise<BlobBodyPage | null> {
    const path = `/v0/shared/${ownerHex}/blobs?include=body&limit=${limit}${cursor !== null ? `&cursor=${cursor}` : ''}`
    const res = await this.fetch('GET', path)
    if (res.status === 404) return null
    if (!res.ok) throw new RelayError(`listSharedBlobsWithBodies ${ownerHex}`, res.status)
    return pageFromResponse(res)
  }

  /** Fetch one of `ownerHex`'s blobs, or `null` if there is no live grant or
   * no such blob (see {@link listSharedBlobs}'s note on the shared `404`). */
  async getSharedBlob(ownerHex: string, id: string): Promise<Uint8Array | null> {
    const res = await this.fetch('GET', `/v0/shared/${ownerHex}/blobs/${id}`)
    if (res.status === 404) return null
    if (!res.ok) throw new RelayError(`getSharedBlob ${ownerHex}/${id}`, res.status)
    return new Uint8Array(await res.arrayBuffer())
  }

  /** Store a blob in `ownerHex`'s vault, under a grant that lets this identity
   * write. The relay takes only ids under its own `co-` prefix. */
  async putSharedBlob(ownerHex: string, id: string, blob: Uint8Array): Promise<void> {
    const res = await this.fetch('PUT', `/v0/shared/${ownerHex}/blobs/${id}`, blob)
    if (!res.ok) throw new RelayError(`putSharedBlob ${ownerHex}/${id}`, res.status)
  }

  // --- mailbox: a store-and-forward drop box for wrapped vault keys ---

  /** Deposit an item for `recipientHex`. Any authed identity may deposit into
   * any mailbox — see `spec/README.md`'s "Mailbox" section. */
  async putMailbox(recipientHex: string, id: string, blob: Uint8Array): Promise<void> {
    const res = await this.fetch('PUT', `/v0/mailbox/${recipientHex}/${id}`, blob)
    if (!res.ok) throw new RelayError(`putMailbox ${recipientHex}/${id}`, res.status)
  }

  /** List this identity's mailbox items (no bodies). */
  async listMailbox(): Promise<MailboxItem[]> {
    const res = await this.fetch('GET', '/v0/mailbox')
    if (!res.ok) throw new RelayError('listMailbox', res.status)
    const body = (await res.json()) as { items: MailboxItem[] }
    return body.items
  }

  /** Fetch one mailbox item, or `null` if it doesn't exist. `from` is the
   * relay's attestation of the depositor's identity (the `svastha-from`
   * response header), not a claim the payload makes about itself. */
  async getMailbox(id: string): Promise<{ blob: Uint8Array; from: string } | null> {
    const res = await this.fetch('GET', `/v0/mailbox/${id}`)
    if (res.status === 404) return null
    if (!res.ok) throw new RelayError(`getMailbox ${id}`, res.status)
    const from = res.headers.get('svastha-from') ?? ''
    return { blob: new Uint8Array(await res.arrayBuffer()), from }
  }

  /** Delete a mailbox item; resolves to whether one existed. */
  async deleteMailbox(id: string): Promise<boolean> {
    const res = await this.fetch('DELETE', `/v0/mailbox/${id}`)
    if (res.status === 404) return false
    if (!res.ok) throw new RelayError(`deleteMailbox ${id}`, res.status)
    return true
  }

  // --- shares: sealed bundles a doctor fetches by an unguessable bearer token ---

  /** Upload (or replace) a sealed share bundle under `token`, tagged with the
   * owner's desired expiry (Unix seconds) in the `svastha-share-expires` header.
   * The relay clamps the expiry and never sees the per-share key that decrypts
   * the bundle — it rides the link's URL fragment. The expiry header is advisory
   * metadata, deliberately outside the signed request preimage (see
   * `spec/README.md`'s "Shares"), so it is added after signing. */
  async putShare(token: string, sealed: Uint8Array, expiresAt: number): Promise<void> {
    const res = await this.fetch('PUT', `/v0/share/${token}`, sealed, {
      'svastha-share-expires': String(expiresAt),
    })
    if (!res.ok) throw new RelayError(`putShare ${token}`, res.status)
  }

  /** Whether this relay refuses an upload to a share that has ended. One that
   * does not would let a device that missed a revocation undo it. */
  async endsForGood(): Promise<boolean> {
    return (await relayFeatures(this.baseUrl)).includes('share-final')
  }

  /** The sealed bundle `token` serves now, or `null` once it serves none. */
  async fetchShare(token: string): Promise<Uint8Array | null> {
    const res = await fetch(`${this.baseUrl}/v0/share/${token}`)
    if (res.status === 404 || res.status === 410) return null
    if (!res.ok) throw new RelayError(`fetchShare ${token}`, res.status)
    return new Uint8Array(await res.arrayBuffer())
  }

  /** Revoke a share; resolves to whether one existed for this owner. A `404`
   * (never existed, or not this identity's share) resolves `false`. */
  async deleteShare(token: string): Promise<boolean> {
    const res = await this.fetch('DELETE', `/v0/share/${token}`)
    if (res.status === 404) return false
    if (!res.ok) throw new RelayError(`deleteShare ${token}`, res.status)
    return true
  }

  /** This identity's own **live** shares (token + created/expiry timing only,
   * never the bundle bytes) — what lets a share made on another device be seen
   * and revoked from this one (see `spec/README.md`, "Cross-device listing").
   * Throws on a network or server error so the caller can degrade to a
   * local-only view rather than silently showing an empty cross-device
   * section. */
  async listShares(): Promise<RelayShareInfo[]> {
    const res = await this.fetch('GET', '/v0/shares')
    if (!res.ok) throw new RelayError('listShares', res.status)
    const body = (await res.json()) as { shares: RelayShareInfo[] }
    return body.shares
  }

  // --- push channel: a long-lived poke stream the relay writes to ---

  /** Open the authed `GET /v0/events` push stream (see `spec/README.md`, "Push
   * channel"). Returns the raw streaming `Response`; the caller reads
   * `response.body` incrementally (see events-stream.ts). `signal` aborts the
   * fetch when the stream is torn down. A `GET` is not replay-guarded, so
   * re-opening on reconnect needs nothing special. */
  openEventStream(signal: AbortSignal): Promise<Response> {
    return this.fetch('GET', '/v0/events', undefined, undefined, signal)
  }

  /** The same channel as a WebSocket, for a relay that answers
   * {@link openEventStream} with `426`. A browser lets a page set no header on a
   * handshake but the subprotocol list, so the signature travels there. */
  openEventSocket(): WebSocket {
    const path = '/v0/events'
    const { publicKey, timestamp, signature } = this.sign('GET', path, new Uint8Array())
    return new WebSocket(this.baseUrl.replace(/^http/, 'ws') + path, [
      SOCKET_PROTOCOL,
      `svastha-auth.${publicKey}.${timestamp}.${signature}`,
    ])
  }

  // --- push: Web Push subscription registration (optional relay behavior —
  // see `spec/README.md`'s "Web Push") ---

  /** The relay's VAPID public key to subscribe with (`applicationServerKey`),
   * or `null` if the operator hasn't configured Web Push (`GET /v0/push/key`
   * answers `503`; every other endpoint is unaffected). */
  async getPushKey(): Promise<string | null> {
    const res = await this.fetch('GET', '/v0/push/key')
    if (res.status === 503) return null
    if (!res.ok) throw new RelayError('getPushKey', res.status)
    const body = (await res.json()) as { vapid_public_key: string }
    return body.vapid_public_key
  }

  /** Register (or replace) a Web Push subscription for this identity — the
   * browser's own `PushSubscription.toJSON()` shape. Resolves `'unsupported'`
   * instead of throwing on the relay's `503` so callers can show an honest
   * feature-off state rather than an error. */
  async putPushSubscription(sub: {
    endpoint: string
    keys: { p256dh: string; auth: string }
  }): Promise<'ok' | 'unsupported'> {
    const res = await this.fetch('PUT', '/v0/push', new TextEncoder().encode(JSON.stringify(sub)))
    if (res.status === 503) return 'unsupported'
    if (!res.ok) throw new RelayError('putPushSubscription', res.status)
    return 'ok'
  }

  /** Unregister a Web Push subscription: a single `endpoint` removes just that
   * device; omitted clears every subscription this identity holds (the
   * relay's documented "turn off notifications everywhere" affordance).
   * Idempotent, like the relay's `DELETE`. */
  async deletePushSubscription(endpoint?: string): Promise<'ok' | 'unsupported'> {
    const body = endpoint ? new TextEncoder().encode(JSON.stringify({ endpoint })) : new Uint8Array()
    const res = await this.fetch('DELETE', '/v0/push', body)
    if (res.status === 503) return 'unsupported'
    if (!res.ok) throw new RelayError('deletePushSubscription', res.status)
    return 'ok'
  }

  private sign(method: string, path: string, body: Uint8Array) {
    const timestamp = Math.floor(Date.now() / 1000)
    return {
      publicKey: this.identity.ed25519_public_hex,
      timestamp: String(timestamp),
      signature: toHex(this.identity.sign_request(method, path, body, BigInt(timestamp))),
    }
  }

  private fetch(
    method: string,
    path: string,
    body?: Uint8Array,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const payload = body ?? new Uint8Array()
    const { publicKey, timestamp, signature } = this.sign(method, path, payload)
    const init: RequestInit = {
      method,
      headers: {
        'svastha-public-key': publicKey,
        'svastha-timestamp': timestamp,
        'svastha-signature': signature,
        ...extraHeaders,
      },
      signal,
    }
    // `fetch` rejects a body on GET (the one method the Fetch spec actually
    // disallows it on); DELETE is fine and `deletePushSubscription` above
    // relies on that to carry an optional `{ endpoint }`. The cast bridges
    // TS's generic Uint8Array and the DOM BodyInit union — a Uint8Array is a
    // valid fetch body at runtime.
    if (body && method !== 'GET') {
      init.body = body as BodyInit
    }
    return fetch(this.baseUrl + path, init)
  }
}
