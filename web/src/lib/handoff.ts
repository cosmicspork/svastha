// Staying unlocked while the page reloads into another record. The device key is
// never written to disk, so the service worker holds it in memory for those
// seconds, under a random token that only this tab has. Where there is no worker
// (the native shell, a dev server) the next page asks for the unlock.
import { toHex } from './hex'

const TOKEN = 'record-handoff'
const ANSWER_MS = 1000

async function ask(message: { type: string; token: string; key?: Uint8Array }): Promise<unknown> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null
  const worker = (await navigator.serviceWorker.getRegistration())?.active
  if (!worker) return null
  const { port1, port2 } = new MessageChannel()
  return new Promise((resolve) => {
    // A worker from before this existed never answers.
    const timer = setTimeout(() => resolve(null), ANSWER_MS)
    port1.onmessage = (e) => {
      clearTimeout(timer)
      resolve(e.data)
    }
    worker.postMessage(message, [port2])
  })
}

/** Leave the device key for the page this tab loads next. */
export async function leaveKey(key: Uint8Array): Promise<void> {
  const token = toHex(crypto.getRandomValues(new Uint8Array(16)))
  const kept = await ask({ type: 'KEEP_KEY', token, key }).catch(() => null)
  if (kept === true) sessionStorage.setItem(TOKEN, token)
}

/** The key the page before this one left, if it did. */
export async function collectKey(): Promise<Uint8Array | null> {
  const token = sessionStorage.getItem(TOKEN)
  if (!token) return null
  sessionStorage.removeItem(TOKEN)
  const key = await ask({ type: 'TAKE_KEY', token }).catch(() => null)
  return key instanceof Uint8Array ? key : null
}
