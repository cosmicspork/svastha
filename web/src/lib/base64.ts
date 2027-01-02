// Base64 <-> bytes, shared by anything that packs raw bytes into a JSON
// payload sealed under the vault key (the provenance codec's document
// envelope in sync.ts, and the encrypted export container in export.ts).

/** Chunked to avoid blowing the call stack on `String.fromCharCode(...bytes)`
 * for a multi-megabyte C-CDA document. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** The relay's VAPID public key (`GET /v0/push/key`) and a subscription's
 * `p256dh`/`auth` keys travel as unpadded base64url — the alphabet
 * `PushManager.subscribe`'s `applicationServerKey` and the browser's own
 * `toJSON()` both use (`-_` instead of `+/`, no `=` padding) — not the
 * standard base64 the rest of this module handles. */
export function base64UrlToBytes(b64url: string): Uint8Array {
  const standard = b64url.replace(/-/g, '+').replace(/_/g, '/')
  const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, '=')
  return base64ToBytes(padded)
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
