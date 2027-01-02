// "Add a device": the seed phrase and relay address, sealed into a QR that an
// unlocked device shows and a new one scans. See docs/ARCHITECTURE.md, "Adding a
// device by QR".
//
//   svastha-device1:{base64url( salt(16) ‖ sealed )}
//
// `sealed` is a `core` envelope over {m: mnemonic, e: ed25519 hex, r: relay}
// under PBKDF2(one-time code, salt). The iteration count is fixed by the version
// in the prefix, so a hostile QR cannot ask a phone for an endless derivation.
//
// Like the keyvault and the share file this sits below the wire contract: no
// relay ever sees it, so CONTRACT_VERSION does not cover it.
import { base64UrlToBytes, bytesToBase64Url } from './base64'
import { DEFAULT_ITERATIONS, SALT_LEN, deriveKdfBytes } from './kdf'
import { uniformIndex } from './random'
import { initSvastha, WasmDataKey, WasmIdentity } from './svastha'

const PREFIX = 'svastha-device1:'
const AAD = new TextEncoder().encode('svastha:device-handoff:1')

/** Letters only, so a phone keyboard never has to switch, without I, L and O,
 * which read as one another. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ'
/** 15 letters of 23 are about 67.9 bits. A photo of the QR can be guessed at
 * offline with nothing to limit the tries, and a seed can never be changed, so
 * the code keeps to the 64-bit floor of a share file's passphrase
 * (fileShare.ts). Six digits would fall to one graphics card in minutes. */
export const CODE_LENGTH = 15
const GROUP = 5

/** How long the old device shows the QR and its code. Closing limits who can
 * see them; it does not make a copy already taken stop working. */
export const SHOWN_FOR_MS = 2 * 60_000

/** The code does not open this QR. Also what an altered QR looks like: the
 * envelope cannot tell the two apart. */
export class WrongCodeError extends Error {
  constructor() {
    super('That code does not match. Nothing was saved on this device. Check the letters and try again.')
    this.name = 'WrongCodeError'
  }
}

/** The code was right, but what it opened is not a usable identity. */
export class DamagedHandoffError extends Error {
  constructor() {
    super('This QR code is damaged. Nothing was saved on this device. Show a new one on your other device.')
    this.name = 'DamagedHandoffError'
  }
}

export interface Handoff {
  mnemonic: string
  ed25519Hex: string
  relayUrl: string
}

export function generateOneTimeCode(): string {
  return Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[uniformIndex(CODE_ALPHABET.length)]).join('')
}

/** In groups of five, to read across from one screen to the other. */
export function formatOneTimeCode(code: string): string {
  return (code.match(new RegExp(`.{1,${GROUP}}`, 'g')) ?? []).join(' ')
}

/** What was typed, without its case, spaces and dashes. */
export function normalizeOneTimeCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '')
}

export async function sealHandoff(
  identity: WasmIdentity,
  relayUrl: string,
): Promise<{ payload: string; code: string }> {
  await initSvastha()
  if (!identity.mnemonic) throw new Error('This identity has no seed phrase to hand over.')
  const code = generateOneTimeCode()
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN))
  const key = await deriveKdfBytes(code, salt, DEFAULT_ITERATIONS)
  const contents = { m: identity.mnemonic, e: identity.ed25519_public_hex, r: relayUrl }
  const sealed = WasmDataKey.from_bytes(key).seal(new TextEncoder().encode(JSON.stringify(contents)), AAD)
  const body = new Uint8Array(salt.length + sealed.length)
  body.set(salt)
  body.set(sealed, salt.length)
  return { payload: PREFIX + bytesToBase64Url(body), code }
}

/** Whether scanned text is one of these QRs, before any code is asked for. The
 * length floor is a real one's: 24 words, a key and a relay address. */
export function isHandoff(text: string | null | undefined): text is string {
  return !!text && text.startsWith(PREFIX) && /^[A-Za-z0-9_-]{200,}$/.test(text.slice(PREFIX.length))
}

function isWebAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol)
  } catch {
    return false
  }
}

/** Open a scanned QR with the code typed from the other device. Stores nothing;
 * returns only once the seed has derived the identity the old device named. */
export async function openHandoff(payload: string, typedCode: string): Promise<Handoff> {
  const code = normalizeOneTimeCode(typedCode)
  if (code.length !== CODE_LENGTH) throw new WrongCodeError()
  await initSvastha()

  let plaintext: Uint8Array
  try {
    const body = base64UrlToBytes(payload.slice(PREFIX.length))
    const key = await deriveKdfBytes(code, body.slice(0, SALT_LEN), DEFAULT_ITERATIONS)
    plaintext = WasmDataKey.from_bytes(key).open(body.slice(SALT_LEN), AAD)
  } catch {
    throw new WrongCodeError()
  }

  try {
    const { m, e, r } = JSON.parse(new TextDecoder().decode(plaintext)) as Record<string, unknown>
    if (typeof m !== 'string' || !isWebAddress(r)) throw new DamagedHandoffError()
    const derived = WasmIdentity.from_mnemonic(m, '').ed25519_public_hex
    if (derived !== e) throw new DamagedHandoffError()
    return { mnemonic: m, ed25519Hex: derived, relayUrl: r }
  } catch {
    throw new DamagedHandoffError()
  }
}
