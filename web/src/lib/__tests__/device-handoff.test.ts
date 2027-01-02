// Through the real compiled wasm and the real KDF: the claim under test is that
// a photographed QR is not the seed, which a stand-in cipher could not show.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import init, { WasmDataKey, WasmIdentity } from '../../wasm/svastha'
import { base64UrlToBytes, bytesToBase64Url } from '../base64'
import { DEFAULT_ITERATIONS, deriveKdfBytes } from '../kdf'
import {
  CODE_ALPHABET,
  CODE_LENGTH,
  DamagedHandoffError,
  WrongCodeError,
  formatOneTimeCode,
  generateOneTimeCode,
  isHandoff,
  normalizeOneTimeCode,
  openHandoff,
  sealHandoff,
} from '../deviceHandoff'

const RELAY = 'https://relay.example.com'
const PREFIX = 'svastha-device1:'
const AAD = new TextEncoder().encode('svastha:device-handoff:1')

beforeAll(async () => {
  const wasm = fileURLToPath(new URL('../../wasm/svastha_bg.wasm', import.meta.url).href)
  await init({ module_or_path: readFileSync(wasm) })
})

/** Seal arbitrary contents the way the old device does, for hostile payloads. */
async function forge(contents: unknown, code: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const key = await deriveKdfBytes(code, salt, DEFAULT_ITERATIONS)
  const sealed = WasmDataKey.from_bytes(key).seal(new TextEncoder().encode(JSON.stringify(contents)), AAD)
  return PREFIX + bytesToBase64Url(new Uint8Array([...salt, ...sealed]))
}

describe('the one-time code', () => {
  // The QR can be photographed and guessed at offline with nothing to limit the
  // tries, so the code alone has to carry the strength.
  it('carries at least 64 bits', () => {
    expect(new Set(CODE_ALPHABET).size).toBe(CODE_ALPHABET.length)
    expect(CODE_LENGTH * Math.log2(CODE_ALPHABET.length)).toBeGreaterThanOrEqual(64)
  })

  it('draws every position from the alphabet and differs each time', () => {
    const codes = Array.from({ length: 200 }, generateOneTimeCode)
    for (const code of codes) {
      expect(code).toHaveLength(CODE_LENGTH)
      expect([...code].every((c) => CODE_ALPHABET.includes(c))).toBe(true)
    }
    expect(new Set(codes).size).toBe(codes.length)
    expect(new Set(codes.join('')).size).toBe(CODE_ALPHABET.length)
  })

  it('reads the same however it is typed', () => {
    const code = generateOneTimeCode()
    const shown = formatOneTimeCode(code)
    expect(shown).toMatch(/^[A-Z]{5} [A-Z]{5} [A-Z]{5}$/)
    expect(normalizeOneTimeCode(` ${shown.toLowerCase().replace(/ /g, '-')}\n`)).toBe(code)
  })
})

describe('sealing and opening', () => {
  it('gives the new device the same identity and the relay address', async () => {
    const identity = WasmIdentity.generate()
    const { payload, code } = await sealHandoff(identity, RELAY)
    const opened = await openHandoff(payload, formatOneTimeCode(code).toLowerCase())
    expect(opened.mnemonic).toBe(identity.mnemonic)
    expect(opened.ed25519Hex).toBe(identity.ed25519_public_hex)
    expect(opened.relayUrl).toBe(RELAY)
  })

  it('does not yield the seed, the key or the relay without the code', async () => {
    const identity = WasmIdentity.generate()
    const { payload, code } = await sealHandoff(identity, RELAY)
    const raw = String.fromCharCode(...base64UrlToBytes(payload.slice(PREFIX.length)))
    for (const secret of [code, RELAY, identity.ed25519_public_hex, ...identity.mnemonic!.split(' ')]) {
      expect(payload).not.toContain(secret)
      // Short words can turn up in random bytes, so look for them as written.
      expect(raw).not.toContain(secret.length < 5 ? ` ${secret} ` : secret)
    }
    // Everything but the code is in the payload: an unkeyed or fixed-key open
    // must not work either.
    const body = base64UrlToBytes(payload.slice(PREFIX.length))
    for (const guess of ['', 'A'.repeat(CODE_LENGTH), payload]) {
      const key = await deriveKdfBytes(guess, body.slice(0, 16), DEFAULT_ITERATIONS)
      expect(() => WasmDataKey.from_bytes(key).open(body.slice(16), AAD)).toThrow()
    }
  })

  it('refuses a code that is one letter off, or belongs to another QR', async () => {
    const identity = WasmIdentity.generate()
    const first = await sealHandoff(identity, RELAY)
    const second = await sealHandoff(identity, RELAY)
    const off = (first.code[0] === 'A' ? 'B' : 'A') + first.code.slice(1)
    for (const code of [off, second.code, '', first.code.slice(0, -1), first.code + 'A']) {
      await expect(openHandoff(first.payload, code)).rejects.toBeInstanceOf(WrongCodeError)
    }
  })

  it('refuses an altered payload', async () => {
    const { payload, code } = await sealHandoff(WasmIdentity.generate(), RELAY)
    const body = base64UrlToBytes(payload.slice(PREFIX.length))
    body[body.length - 1] ^= 1
    await expect(openHandoff(PREFIX + bytesToBase64Url(body), code)).rejects.toBeInstanceOf(WrongCodeError)
  })
})

describe('contents that do not add up', () => {
  const code = 'ABCDEFGHJKMNPQR'

  it('refuses a seed that derives a different identity', async () => {
    const mine = WasmIdentity.generate()
    const other = WasmIdentity.generate()
    const payload = await forge({ m: mine.mnemonic, e: other.ed25519_public_hex, r: RELAY }, code)
    await expect(openHandoff(payload, code)).rejects.toBeInstanceOf(DamagedHandoffError)
  })

  it('refuses a seed that is not one, a missing field, or a relay that is not a web address', async () => {
    const id = WasmIdentity.generate()
    const good = { m: id.mnemonic, e: id.ed25519_public_hex, r: RELAY }
    await expect(openHandoff(await forge(good, code), code)).resolves.toBeTruthy()
    for (const bad of [
      { ...good, m: 'not a seed phrase' },
      { ...good, e: undefined },
      { ...good, r: 'javascript:alert(1)' },
      { ...good, r: 'nonsense' },
      { ...good, r: 7 },
      null,
      [],
    ]) {
      await expect(openHandoff(await forge(bad, code), code)).rejects.toBeInstanceOf(DamagedHandoffError)
    }
  })
})

describe('isHandoff', () => {
  it('accepts a real payload and nothing else a camera might catch', async () => {
    const { payload } = await sealHandoff(WasmIdentity.generate(), RELAY)
    expect(isHandoff(payload)).toBe(true)
    for (const text of [
      null,
      '',
      PREFIX,
      `${PREFIX}AAAA`,
      `${PREFIX}${'*'.repeat(200)}`,
      `https://example.com/?x=${payload}`,
      `svastha1:${'a'.repeat(64)}:${'b'.repeat(64)}:Alex`,
    ]) {
      expect(isHandoff(text)).toBe(false)
    }
  })
})
