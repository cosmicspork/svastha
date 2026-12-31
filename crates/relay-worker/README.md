# The relay on Cloudflare Workers

The same relay as the [container](../../README.md#run-it-yourself), for someone
who would rather not keep a machine running. It answers the same wire contract
from the same request core, and it can read just as little.

## Deploy

You need a Cloudflare account with R2 turned on, a Rust toolchain
([rustup](https://rustup.rs)) and [bun](https://bun.sh).

```bash
cd crates/relay-worker
rustup target add wasm32-unknown-unknown
bun install
bunx wrangler login
bunx wrangler r2 bucket create svastha-relay
bun run deploy
```

Wrangler prints the address. That is the relay address to give the app, under Settings. To use a
domain of your own, add a
[custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
to `wrangler.toml` and set `workers_dev = false`.

To update, pull a newer release and run `bun run deploy` again.

### Optional settings

The names are the container's. Put them under `[vars]` in `wrangler.toml`.

| Setting | What it does |
|---|---|
| `SVASTHA_APP_URL` | Your copy of the app, for the setup code on the relay's front page. |
| `SVASTHA_RELAY_VAPID_PUBLIC`, `SVASTHA_RELAY_VAPID_SUBJECT` | Turn on Web Push, together with the private key. |

The private key is a secret, so it does not belong in a file:

```bash
bunx wrangler secret put SVASTHA_RELAY_VAPID_PRIVATE
```

`bunx web-push generate-vapid-keys` makes a pair. Set all three or none: with
only some of them, every request fails, so the mistake shows at once.

## What Cloudflare can see

What any relay's host can. It never holds a key, so records, attachments, shares
and mailbox messages are ciphertext to it. It can see:

- **Timing.** When each device syncs, and when something is written.
- **Sizes.** How big each blob is and how many there are.
- **Addresses.** The network address of every device, and with it a rough
  location.
- **Routing data.** Public keys, blob id prefixes, who has granted access to
  whom, when shares expire, and the push address of each subscribed device.

`wrangler.toml` turns off Cloudflare's stored request logs. That is a setting on
your account and not a guarantee: the traffic still passes through Cloudflare.

## Plan limits

- The free plan allows 10 ms of processor time a request. Checking a signature
  hashes the whole body, so a large attachment can go over, and the upload then
  fails. The paid plan does not have this problem.
- The free plan allows 1,000 storage operations a request, so this relay sends at
  most 500 blobs in one page. The app asks for the next page by itself.
- The stored-data limits are those of your R2 and Durable Objects plan.

Backups are yours to arrange, as with the container. Every device that syncs a
whole vault also holds a copy of it.

## How it is built

| Where | What |
|---|---|
| R2 (`src/bucket.rs`) | Blobs and share bundles. |
| A Durable Object per identity (`src/identity.rs`) | Grants, mailbox, seen signatures, push subscriptions, and the open poke sockets. |
| A daily schedule | Tidies expired shares. Expiry itself never waits for it. |

Live updates use a WebSocket here instead of the container's event stream,
because an idle socket can sleep and an open response is billed time. The app
finds out by itself (`spec/README.md`, "Poke socket").

## Test

```bash
just relay-worker-check
```

This runs the worker in `workerd` on your machine, with its own tests and the
container's. For the browser suite, start the worker with `bun run dev` here and
run `bun run e2e` in `web`, which uses whatever relay is on port 8787.
