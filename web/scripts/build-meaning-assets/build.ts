// Assemble the files search by meaning runs on into web/public/meaning/, and
// the manifest the app checks them against into web/src/lib/.
//
// Run with: bun run scripts/build-meaning-assets/build.ts
// Needs python3 with onnxruntime and onnx (see quantize.py), and tar.
//
// Self-hosted for the reasons build-ocr-assets gives: nothing that reads a
// medical record is fetched from someone else's server. The output is committed.
// Re-run only to change the model or onnxruntime-web, whose wasm must match the
// JavaScript in the bundle; either one moves the revision, and every device then
// needs the new download before meaning search works again.
//
// The source is the all-MiniLM-L6-v2 ONNX export that Chroma publishes and pins
// by the same hash in its own client. Quantizing takes it from 90 MB to 23 MB,
// under the 25 MiB Cloudflare allows one static asset.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const WEB = join(SCRIPT_DIR, '..', '..')
const OUT_DIR = join(WEB, 'public', 'meaning')
const ORT = join(WEB, 'node_modules', 'onnxruntime-web')
const MODEL_URL = 'https://chroma-onnx-models.s3.amazonaws.com/all-MiniLM-L6-v2/onnx.tar.gz'
const MODEL_SHA256 = '913d7300ceae3b2dbc2c50d1de4baacab4be7b9380491c27fab7418616a16ec3'
const APACHE = 'https://raw.githubusercontent.com/apache/.github/main/LICENSE'
const ORT_LICENSE = 'https://raw.githubusercontent.com/microsoft/onnxruntime/v1.31.1/LICENSE'

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

const work = await mkdtemp(join(tmpdir(), 'svastha-meaning-'))
try {
  const archive = await download(MODEL_URL)
  if (sha256(archive) !== MODEL_SHA256) throw new Error('The model archive is not the pinned one.')
  await writeFile(join(work, 'onnx.tar.gz'), archive)
  execFileSync('tar', ['xzf', 'onnx.tar.gz'], { cwd: work })
  execFileSync(
    'python3',
    ['-I', join(SCRIPT_DIR, 'quantize.py'), join(work, 'onnx', 'model.onnx'), join(work, 'model.onnx')],
    { stdio: 'inherit' },
  )

  const assets: { path: string; label: string; bytes: Uint8Array; notice?: true }[] = [
    { path: 'model.onnx', label: 'Sentence model', bytes: await readFile(join(work, 'model.onnx')) },
    { path: 'vocab.txt', label: 'Model vocabulary', bytes: await readFile(join(work, 'onnx', 'vocab.txt')) },
    {
      path: 'ort.wasm',
      label: 'Model runtime',
      bytes: await readFile(join(ORT, 'dist', 'ort-wasm-simd-threaded.wasm')),
    },
    { path: 'MODEL_LICENSE.txt', label: 'all-MiniLM-L6-v2 licence', bytes: await download(APACHE), notice: true },
    { path: 'RUNTIME_LICENSE.txt', label: 'ONNX Runtime licence', bytes: await download(ORT_LICENSE), notice: true },
  ]

  await rm(OUT_DIR, { recursive: true, force: true })
  await mkdir(OUT_DIR, { recursive: true })
  for (const asset of assets) await writeFile(join(OUT_DIR, asset.path), asset.bytes)

  const files = assets
    .filter((a) => !a.notice)
    .map(({ path, label, bytes }) => ({ path, label, bytes: bytes.byteLength, sha256: sha256(bytes) }))
  const manifest = {
    model: 'all-MiniLM-L6-v2, int8',
    model_source: MODEL_URL,
    runtime: `onnxruntime-web ${JSON.parse(await readFile(join(ORT, 'package.json'), 'utf8')).version}`,
    /** Over every file's hash. An index built under another revision is discarded. */
    revision: sha256(new TextEncoder().encode(files.map((f) => `${f.path} ${f.sha256}`).join('\n'))),
    files,
  }
  await writeFile(join(WEB, 'src', 'lib', 'meaning-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(manifest)
} finally {
  await rm(work, { recursive: true, force: true })
}
