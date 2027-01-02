// Running the sentence model: text in, one unit vector out. Used by the worker
// (meaning-worker.ts) and, outside a browser, by the recall test. It is handed
// its files and never fetches.
import * as ort from 'onnxruntime-web/wasm'
import { DIMENSIONS, type ModelFiles } from './meaning-similarity'
import { encode, parseVocab } from './wordpiece'

export type Embed = (text: string) => Promise<Int8Array>

export async function loadModel(files: ModelFiles): Promise<Embed> {
  // One thread: more need cross-origin isolation, which this app does not have.
  ort.env.wasm.numThreads = 1
  ort.env.wasm.wasmBinary = files['ort.wasm']
  const session = await ort.InferenceSession.create(files['model.onnx'], {
    executionProviders: ['wasm'],
    // Give memory back between runs rather than keeping the largest run's.
    enableCpuMemArena: false,
    enableMemPattern: false,
  })
  ort.env.wasm.wasmBinary = undefined
  const vocab = parseVocab(new TextDecoder().decode(files['vocab.txt']))

  // One text per run. The model is quantized per batch, so a text embedded
  // beside others would get a slightly different vector than it gets alone.
  return async (text) => {
    const ids = encode(text, vocab)
    const tensor = (of: (id: number) => number) =>
      new ort.Tensor('int64', BigInt64Array.from(ids, (id) => BigInt(of(id))), [1, ids.length])
    const output = await session.run({
      input_ids: tensor((id) => id),
      attention_mask: tensor(() => 1),
      token_type_ids: tensor(() => 0),
    })
    const hidden = output[session.outputNames[0]]
    const vector = meanVector(hidden.data as Float32Array)
    hidden.dispose()
    return vector
  }
}

/** The mean over tokens, scaled to length 127 and rounded: a byte a dimension
 * instead of four, which moves a similarity by less than 0.01. */
function meanVector(hidden: Float32Array): Int8Array {
  const sum = new Float64Array(DIMENSIONS)
  for (let i = 0; i < hidden.length; i++) sum[i % DIMENSIONS] += hidden[i]
  const length = Math.hypot(...sum) || 1
  return Int8Array.from(sum, (v) => Math.round((v / length) * 127))
}
