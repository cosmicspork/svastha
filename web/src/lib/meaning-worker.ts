// Runs the sentence model off the main thread, so indexing a whole record never
// holds up a tap. The page sends it the verified files and it never fetches.
import { loadModel, type Embed } from './meaning-model'
import type { ModelFiles } from './meaning-similarity'

export type Ask = { files: ModelFiles } | { id: number; text: string }
export type Answer = { id: number; vector: Int8Array } | { id: number; error: string }

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<Ask>) => void) | null
  postMessage(answer: Answer): void
}

let model: Promise<Embed> | undefined

scope.onmessage = async ({ data }) => {
  if ('files' in data) {
    model = loadModel(data.files)
    // Reported by the first text that needs it.
    model.catch(() => {})
    return
  }
  try {
    if (!model) throw new Error('No model was loaded.')
    scope.postMessage({ id: data.id, vector: await (await model)(data.text) })
  } catch (err) {
    scope.postMessage({ id: data.id, error: err instanceof Error ? err.message : String(err) })
  }
}
