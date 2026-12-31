// Runs the container's own tests (`crates/relay/tests`) against the worker.
//
// Those tests build a fresh relay each and share a few fixed identities, so each
// gets a worker of its own: a POST here answers with the address of a new one.
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { startRelay } from './relay.mjs'

const THREADS = 4
const running = []

const server = createServer(async (_, response) => {
  const { relay, url } = await startRelay()
  running.push(relay)
  response.end(url)
  // A test uses one relay, so of more than this many the oldest is finished.
  if (running.length > THREADS * 3) await running.shift().dispose()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

// Not here: sse.rs is the container's transport, and landing.rs and most of
// push.rs configure a relay by hand.
//
// And not one test: the runtime resolves `%2e%2e` in an address before the
// worker sees it, so that id is a 404 and never reaches the check that answers
// 400. worker.test.mjs covers it.
const SKIP = 'invalid_id_is_bad_request'
const files = ['blobs', 'grants', 'mailbox', 'nonce', 'shares']
const tests = files.flatMap((name) => ['--test', name])
const cargo = spawn(
  'cargo',
  ['test', '--no-fail-fast', '-p', 'svastha-relay', ...tests, '--', `--test-threads=${THREADS}`, '--skip', SKIP],
  {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    env: {
      ...process.env,
      SVASTHA_TEST_RELAYS: `http://127.0.0.1:${server.address().port}`,
    },
    stdio: 'inherit',
  },
)
cargo.on('close', async (code) => {
  await Promise.all(running.map((relay) => relay.dispose()))
  server.close()
  process.exitCode = code ?? 1
})
