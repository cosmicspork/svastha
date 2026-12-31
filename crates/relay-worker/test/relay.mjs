// Runs the built worker in workerd, with R2 and Durable Objects simulated.
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'

const build = fileURLToPath(new URL('../build/', import.meta.url))

/** What the build made, with `entry` in front if a test brings its own. */
function modules(entry) {
  const files = readdirSync(build, { recursive: true })
    .filter((path) => /\.(js|wasm)$/.test(path) && !path.startsWith('.tmp'))
    .sort((a, b) => Number(b === 'index.js') - Number(a === 'index.js'))
    .map((path) => ({
      type: path.endsWith('.wasm') ? 'CompiledWasm' : 'ESModule',
      path,
      contents: readFileSync(build + path),
    }))
  return entry ? [{ type: 'ESModule', path: 'entry.js', contents: entry }, ...files] : files
}

export async function startRelay({ entry, className = 'IdentityObject', ...options } = {}) {
  const relay = new Miniflare(
    convertV4MiniflareOptions({
      modules: modules(entry),
      compatibilityDate: '2026-12-01',
      r2Buckets: ['BUCKET'],
      durableObjects: { IDENTITIES: { className, useSQLite: true } },
      ...options,
    }),
  )
  return { relay, url: (await relay.ready).origin }
}

export function identity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const hex = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex')
  return { hex, privateKey }
}

const seconds = () => Math.floor(Date.now() / 1000)

/** The signature `AuthRequest` in `crates/core/src/relay.rs` describes. */
export function credentials(signer, method, path, body = '', timestamp = seconds()) {
  const string = (text) => {
    const bytes = Buffer.from(text)
    const length = Buffer.alloc(4)
    length.writeUInt32BE(bytes.length)
    return Buffer.concat([length, bytes])
  }
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(timestamp))
  const message = Buffer.concat([
    Buffer.from('svastha/v0/relay-auth'),
    string(method),
    string(path),
    createHash('sha256').update(body).digest(),
    time,
  ])
  const signature = sign(null, message, signer.privateKey).toString('hex')
  return { key: signer.hex, timestamp: String(timestamp), signature }
}

export function signedInit(signer, method, path, body, timestamp) {
  const auth = credentials(signer, method, path, body, timestamp)
  return {
    method,
    body,
    headers: {
      'svastha-public-key': auth.key,
      'svastha-timestamp': auth.timestamp,
      'svastha-signature': auth.signature,
    },
  }
}
