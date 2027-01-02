// This device's own inference endpoint: an OpenAI-compatible chat-completions
// service the owner points the app at for page reading and cited Q&A.
//
// Three things this module is deliberate about:
//
//   1. **The endpoint must be HTTPS.** A browser blocks `http://` from this
//      HTTPS page as active mixed content. Loopback is exempt but is not the
//      shape people run — a desktop model reached from a phone is a LAN
//      address, exactly the case the browser refuses — so a self-hosted
//      endpoint has to terminate TLS.
//   2. **Batch paths are rejected**: batch APIs retain inputs and outputs
//      server-side, so pointing at one leaks plaintext beyond the trust
//      boundary.
//   3. **The API key is sealed, not stored in `prefs`.** `prefs` is plaintext at
//      rest — see {@link saveApiKey} for what it is sealed under, and why not
//      the obvious key.
import { get, put, del } from './db'
import { session } from './session.svelte'
import { toHex, fromHex } from './hex'
import { bytesToBase64 } from './base64'

const enc = new TextEncoder()
const dec = new TextDecoder()

/** AAD for the sealed API-key record — binds the ciphertext to its purpose. */
const API_KEY_AAD = enc.encode('svastha/secrets/inference-api-key')
const API_KEY_NAME = 'inference-api-key'

/** Where the non-secret half lives. Same `prefs` pattern as `relayUrl`. */
const PREF_URL = 'inferenceUrl'
const PREF_MODEL = 'inferenceModel'
const PREF_CONSENT = 'inferenceConsentAt'
const PREF_VISION_MODEL = 'inferenceVisionModel'
const PREF_IMAGE_CONSENT = 'inferenceImageConsent'

export interface InferenceConfig {
  endpoint: string
  model: string
  /** The model that reads page images, on the same endpoint. Empty until the
   * owner names one: a text model cannot be assumed to take an image. */
  visionModel?: string
  /** Absent when no key is configured, or when a stored one could not be
   * unsealed — see {@link loadApiKey}. */
  apiKey?: string
}

/**
 * Validate an endpoint for browser use. A browser on an HTTPS page cannot reach
 * an `http://` origin, so that is refused here too.
 */
export function validateEndpoint(raw: string): string | null {
  const endpoint = raw.trim()
  if (!endpoint) return 'Enter an endpoint URL.'

  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return 'That is not a valid URL.'
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'The endpoint must be an http(s) URL.'
  }

  // Loopback is the one http origin a secure page may call; everything else is
  // blocked before the request is even sent, so refuse it here with a reason
  // rather than letting it fail as a bare network error later.
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
    return 'The endpoint must use https. A browser blocks plain http from this app, so a model on your own machine needs a certificate (a tunnel or reverse proxy will do it).'
  }

  if (endpoint.toLowerCase().includes('/batch')) {
    return 'That looks like a Batch API path. Batch services keep your inputs and outputs on their servers, so this app needs a synchronous endpoint.'
  }

  return null
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

/** Trim a trailing slash so `${base}/models` never doubles up. */
export function normalizeEndpoint(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

/** Longest host a label can carry before it crowds the mode pill it sits in. */
const HOST_MAX = 28

/**
 * The host an endpoint reaches, for labelling where an answer came from.
 *
 * An over-long host loses *leading* labels rather than trailing ones. The tail
 * is what says whose machine this is — `…inference.example.com` is still
 * plainly not your LAN box, where a head-truncated `my-tailscale-node…` could
 * be anything.
 */
export function endpointHost(endpoint: string): string {
  const raw = endpoint.trim()
  if (!raw) return ''

  let host = raw
  try {
    // `host`, not `hostname`: a non-default port is part of which service this
    // is, and URL already drops :443 and :80 for us.
    host = new URL(raw).host
  } catch {
    // Not a URL at all — never true of a saved config, which is validated
    // before it is stored. Showing the raw string beats showing nothing.
  }

  const labels = host.split('.')
  while (labels.length > 1 && labels.join('.').length > HOST_MAX) labels.shift()
  const kept = labels.join('.')
  if (kept.length > HOST_MAX) return `…${kept.slice(kept.length - HOST_MAX)}`
  return kept.length < host.length ? `…${kept}` : kept
}

// --- config storage -------------------------------------------------------

export async function loadConfig(): Promise<InferenceConfig | null> {
  const [endpoint, model, visionModel] = await Promise.all([
    get<string>('prefs', PREF_URL),
    get<string>('prefs', PREF_MODEL),
    get<string>('prefs', PREF_VISION_MODEL),
  ])
  if (!endpoint) return null
  return { endpoint, model: model ?? '', visionModel: visionModel ?? '', apiKey: (await loadApiKey()) ?? undefined }
}

export async function saveConfig(endpoint: string, model: string): Promise<void> {
  // Going back to an endpoint later asks again, rather than reviving a yes the
  // owner last saw switched off.
  if (!(await hasImageConsent(endpoint))) await revokeImageConsent()
  await Promise.all([
    put('prefs', normalizeEndpoint(endpoint), PREF_URL),
    put('prefs', model.trim(), PREF_MODEL),
  ])
}

export async function saveVisionModel(model: string): Promise<void> {
  await put('prefs', model.trim(), PREF_VISION_MODEL)
}

/**
 * Save the whole configuration, **key first**.
 *
 * The order is the point. Sealing the key is the only step that can fail on a
 * locked vault ({@link saveApiKey} needs the vault key), and it used to run
 * *after* the endpoint and model were written. A save attempted while locked
 * therefore left the app configured — `loadConfig` returns an endpoint and a
 * model — with no credential, so the next question or page read went to the
 * endpoint unauthenticated and came back 401. Failing before anything is
 * written leaves the previous configuration intact, which is the state the owner
 * can actually reason about.
 *
 * An empty `apiKey` means "leave whatever is stored alone", which is what the
 * form's blank field means when a key is already saved. Clearing one is
 * {@link forgetConfig}'s job.
 */
export async function saveInferenceConfig(
  endpoint: string,
  model: string,
  apiKey?: string,
): Promise<void> {
  if (apiKey?.trim()) await saveApiKey(apiKey)
  await saveConfig(endpoint, model)
}

export async function forgetConfig(): Promise<void> {
  await Promise.all([
    del('prefs', PREF_URL),
    del('prefs', PREF_MODEL),
    del('prefs', PREF_CONSENT),
    del('prefs', PREF_VISION_MODEL),
    del('prefs', PREF_IMAGE_CONSENT),
    del('secrets', API_KEY_NAME),
  ])
}

// --- the API key ----------------------------------------------------------

/**
 * Seal the API key under the session's vault key.
 *
 * Not the session's `wrapKey`, which would look like the obvious choice: that is
 * the passphrase's `kdfOut` on a v1 vault and the master key on v2, and *both*
 * change out from under you — `changePassphrase` derives a fresh `kdfOut` and
 * `enrollPasskey` swaps the whole thing for MK, each resealing only the three
 * canonical records. A secret sealed under `wrapKey` would be silently orphaned
 * by either. The vault key survives both.
 */
export async function saveApiKey(apiKey: string): Promise<void> {
  const key = apiKey.trim()
  if (!key) {
    await del('secrets', API_KEY_NAME)
    return
  }
  if (!session.vaultKey) throw new Error('Unlock the vault before saving an API key.')
  const sealed = session.vaultKey.seal(enc.encode(key), API_KEY_AAD)
  await put('secrets', { sealed_hex: toHex(sealed) }, API_KEY_NAME)
}

/**
 * The stored API key, or `null` if there is none — **or if it will not unseal**.
 *
 * Failing soft is deliberate. The vault key is stable across a passphrase change
 * and passkey enrolment, but a device that adopts a relay-won vault key on first
 * connect can end up holding a different one than sealed this record. That is
 * recoverable by re-entering the key, and it is a far better outcome than a
 * thrown error on a settings screen. The caller shows "re-enter your API key".
 */
export async function loadApiKey(): Promise<string | null> {
  const record = await get<{ sealed_hex: string }>('secrets', API_KEY_NAME)
  if (!record || !session.vaultKey) return null
  try {
    return dec.decode(session.vaultKey.open(fromHex(record.sealed_hex), API_KEY_AAD))
  } catch {
    return null
  }
}

/** Whether a key is stored at all, regardless of whether it unseals. Lets the UI
 * tell "no key set" apart from "a key is here but this device cannot read it". */
export async function hasStoredApiKey(): Promise<boolean> {
  return (await get<unknown>('secrets', API_KEY_NAME)) !== undefined
}

// --- consent --------------------------------------------------------------
//
// Consent is to **an origin**, not to the feature. The three things the sheet
// says are all about a specific recipient — this endpoint will receive your
// record decrypted, your key is stored for it, the relay never sees it — so a
// yes to one host is not a yes to the next one. Repointing at a different origin
// therefore asks again; changing the path or the model on the same host does
// not, because the recipient has not changed.

/** What is stored: when, and for whom. */
interface ConsentRecord {
  at: string
  origin: string
}

/** The origin an endpoint URL names, or '' when it will not parse. */
export function endpointOrigin(endpoint: string): string {
  try {
    return new URL(endpoint.trim()).origin
  } catch {
    return ''
  }
}

/**
 * Whether the owner has consented to send their record to `endpoint`'s origin.
 *
 * A record from before consent named an origin is read as consent for the
 * endpoint that was configured at the time — which is exactly what it was: the
 * owner agreed while that endpoint was the one saved. Reading it as consent for
 * *any* endpoint would carry an old yes onto a host they never saw.
 */
export async function hasConsented(endpoint: string): Promise<boolean> {
  const origin = endpointOrigin(endpoint)
  if (!origin) return false
  const stored = await get<ConsentRecord | string>('prefs', PREF_CONSENT)
  if (stored === undefined) return false
  if (typeof stored === 'string') {
    // Legacy: an ISO timestamp with no origin. It was given for whatever was
    // saved then, so it counts for that endpoint and nothing else.
    const saved = await get<string>('prefs', PREF_URL)
    return !!saved && endpointOrigin(saved) === origin
  }
  return stored.origin === origin
}

export async function recordConsent(endpoint: string): Promise<void> {
  await put(
    'prefs',
    { at: new Date().toISOString(), origin: endpointOrigin(endpoint) } satisfies ConsentRecord,
    PREF_CONSENT,
  )
}

// --- consent to page images -----------------------------------------------
//
// Separate from the consent above, which covers text. A picture of a page shows
// everything on it, so a yes to one is never read as a yes to the other.

/** When the owner allowed page images to go to `endpoint`'s origin, or null. */
export async function imageConsentAt(endpoint: string): Promise<string | null> {
  const origin = endpointOrigin(endpoint)
  if (!origin) return null
  const stored = await get<ConsentRecord>('prefs', PREF_IMAGE_CONSENT)
  return stored?.origin === origin ? stored.at : null
}

export async function hasImageConsent(endpoint: string): Promise<boolean> {
  return (await imageConsentAt(endpoint)) !== null
}

export async function recordImageConsent(endpoint: string): Promise<void> {
  await put(
    'prefs',
    { at: new Date().toISOString(), origin: endpointOrigin(endpoint) } satisfies ConsentRecord,
    PREF_IMAGE_CONSENT,
  )
}

export async function revokeImageConsent(): Promise<void> {
  await del('prefs', PREF_IMAGE_CONSENT)
}

// --- reachability ---------------------------------------------------------

export class InferenceError extends Error {}

/**
 * Probe the endpoint with `GET {base}/models` — the OpenAI-compatible discovery
 * call, cheap and side-effect free, so "Test connection" costs no inference.
 *
 * **It sends the headers the real call sends.** Not a cosmetic detail: a bare
 * GET with no `Authorization` and no `Content-Type` is a CORS *simple* request,
 * which the browser sends without a preflight. The real call is a JSON POST,
 * which is not — it preflights, and an endpoint whose CORS config allows the
 * origin but not the `authorization`/`content-type` headers fails there. A test
 * that omitted them therefore passed against endpoints that could never answer a
 * question, which is the one outcome a connection test must not produce. So the
 * probe carries the same headers and gets the same preflight.
 *
 * A CORS rejection reaches JS as an indistinguishable `TypeError`, so the failure
 * message names it as a possibility rather than blaming the network: the endpoint
 * has to send `Access-Control-Allow-Origin` for a browser to call it at all, and
 * that is the single most likely reason a correct URL still fails here.
 */
export async function testConnection(endpoint: string, apiKey?: string): Promise<string[]> {
  const base = normalizeEndpoint(endpoint)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  let response: Response
  try {
    response = await fetch(`${base}/models`, { headers })
  } catch {
    throw new InferenceError(
      'Could not reach that endpoint from the browser. It may be offline, or it may not allow requests from web apps (CORS).',
    )
  }

  if (response.status === 401 || response.status === 403) {
    throw new InferenceError('The endpoint rejected the API key.')
  }
  if (!response.ok) {
    throw new InferenceError(`The endpoint answered ${response.status}.`)
  }

  return parseModelIds(await response.json().catch(() => null))
}

/**
 * What "Test connection" should actually probe: the values **in the form**, with
 * the key being typed if one is and the stored key otherwise.
 *
 * A function rather than three lines in a click handler, because the wrong
 * answer here is silent and this pins it. The handler used to probe the *saved*
 * configuration, so an owner who edited the endpoint and pressed Test was told
 * their old endpoint was reachable — a green tick for a host they were in the
 * middle of replacing. Testing the form and saving the form have to be the same
 * values or the test certifies nothing.
 *
 * A blank key field means "keep the stored one", matching what Save does with
 * it, so the probe uses the credential the real call would use.
 */
export function probeTarget(
  form: { endpoint: string; apiKey: string },
  stored: InferenceConfig | null,
): { endpoint: string; apiKey?: string } {
  const typed = form.apiKey.trim()
  return { endpoint: form.endpoint, apiKey: typed || stored?.apiKey }
}

/** Model ids out of an OpenAI-compatible `/models` body, tolerant of shape. */
export function parseModelIds(body: unknown): string[] {
  if (!body || typeof body !== 'object') return []
  const data = (body as { data?: unknown }).data
  if (!Array.isArray(data)) return []
  return data
    .map((m) => (m && typeof m === 'object' ? (m as { id?: unknown }).id : null))
    .filter((id): id is string => typeof id === 'string')
}

// --- completions ----------------------------------------------------------

/**
 * How long one completion may run before the app gives up on it.
 *
 * A hung endpoint is otherwise indistinguishable from a slow one, and nothing
 * else ever resolves the wait: the caller's screen stays disabled for as long as
 * the socket stays open, which on a stalled LAN box is forever. Thirty seconds
 * is past the slow end of a real answer and well short of that.
 */
export const COMPLETION_TIMEOUT_MS = 30_000

/** The same limit for a page image. A vision model on a home machine spends most
 * of a minute on the picture before it writes the first line. */
export const IMAGE_TIMEOUT_MS = 180_000

type Message = { role: 'system' | 'user'; content: unknown }

/**
 * One synchronous chat completion. The single network call every AI feature on
 * this device makes, so the failure messages are written once and read the same
 * whether you were asking a question or reading a page.
 *
 * `temperature: 0` throughout: the same question over the same record, or the
 * same page read twice, should not wander.
 */
export async function chatComplete(
  config: InferenceConfig,
  system: string,
  user: string,
): Promise<string> {
  return complete(config, config.model, COMPLETION_TIMEOUT_MS, {}, [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ])
}

/** A page image was about to go to an endpoint the owner has not allowed to
 * receive one. */
export class ImageConsentError extends InferenceError {}

/**
 * One completion over one page image. No page image is sent without the image
 * consent for this endpoint: the check is here, at the only call that can send
 * one, and not in the screens that lead to it.
 */
export async function completeWithImage(
  config: InferenceConfig,
  model: string,
  system: string,
  user: string,
  image: { bytes: Uint8Array; mime: string },
): Promise<string> {
  if (!(await hasImageConsent(config.endpoint))) {
    throw new ImageConsentError(
      `You haven't allowed page images to go to ${endpointHost(config.endpoint)}, so nothing was sent.`,
    )
  }
  const url = `data:${image.mime};base64,${bytesToBase64(image.bytes)}`
  // A followed redirect would repeat the image to a host nobody consented to.
  return complete(config, model, IMAGE_TIMEOUT_MS, { redirect: 'error' }, [
    { role: 'system', content: system },
    {
      role: 'user',
      content: [
        { type: 'text', text: user },
        { type: 'image_url', image_url: { url } },
      ],
    },
  ])
}

async function complete(
  config: InferenceConfig,
  model: string,
  timeoutMs: number,
  init: RequestInit,
  messages: Message[],
): Promise<string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`

  const host = endpointHost(config.endpoint)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  // Names the host and the limit, because the two things worth knowing are
  // which machine went quiet and that the app — not the endpoint — decided to
  // stop waiting.
  const timedOut = () =>
    new InferenceError(
      `${host} didn't answer within ${timeoutMs / 1000} seconds, so the app stopped waiting. It may be overloaded, or the model may be too large for it.`,
    )

  try {
    let response: Response
    try {
      response = await fetch(`${normalizeEndpoint(config.endpoint)}/chat/completions`, {
        ...init,
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({ model, temperature: 0, messages }),
      })
    } catch {
      // An abort and a network/CORS failure arrive here identically; only the
      // signal can tell them apart.
      if (controller.signal.aborted) throw timedOut()
      throw new InferenceError(
        'Could not reach the inference endpoint. It may be offline, or it may not allow requests from web apps (CORS).',
      )
    }

    if (response.status === 401 || response.status === 403) {
      throw new InferenceError('The inference endpoint rejected the API key.')
    }
    if (!response.ok) {
      throw new InferenceError(`The inference endpoint answered ${response.status}.`)
    }

    // The deadline covers the body too: headers can arrive promptly and the
    // stream then stall, which is the same hang from the owner's side.
    const body = (await response.json().catch(() => null)) as {
      choices?: { message?: { content?: unknown } }[]
    } | null
    if (controller.signal.aborted) throw timedOut()
    const content = body?.choices?.[0]?.message?.content
    return typeof content === 'string' ? content : ''
  } finally {
    clearTimeout(timeout)
  }
}
