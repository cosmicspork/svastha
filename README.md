# Svastha

[![ci](https://github.com/cosmicspork/svastha/actions/workflows/ci.yml/badge.svg)](https://github.com/cosmicspork/svastha/actions/workflows/ci.yml)

Look after your own health, and the health of the people you care for, from your
phone. Svastha keeps your medications, symptoms, readings, and results in one
place you can read from at an appointment, and holds the records behind them
safely. Everything is encrypted on your devices with keys only you hold, and the
relay that syncs them cannot read any of it.

Patients are often the only ones holding a complete picture of their own care:
records get handed over on paper, or scattered across portals that each see one
slice. Svastha is where you keep that picture up to date and own it outright.

<p align="center">
  <img src="docs/screenshots/spine.png" width="19%" alt="Timeline: imported clinical history and self-logged vitals on one spine">
  <img src="docs/screenshots/proposal-inbox.png" width="19%" alt="Proposal inbox: OCR drafts awaiting the owner's approval, with provenance">
  <img src="docs/screenshots/ask.png" width="19%" alt="Ask: a cited answer drawn from the owner's own record">
  <img src="docs/screenshots/doctor-share.png" width="19%" alt="Doctor share: the clinician summary a recipient sees in a plain browser">
  <img src="docs/screenshots/medications.png" width="19%" alt="Medications: the whole list shelved by route, with as-needed chips">
</p>
<p align="center"><sub>Synthetic fixture data throughout — regenerate with
<code>cd web && SCREENSHOTS=1 bunx playwright test screenshots.spec.ts</code>.</sub></p>

## What it does

- **Know your current medications.** One list, by how each is taken, with
  schedule, directions and who prescribed it. Mark one as stopped, log a dose as
  you take it, or show a pharmacist a page made for reading at the counter.
- **Read back your symptoms.** Log a symptom with its severity in a few taps,
  then find it again on the timeline beside the food, medications, mood and
  exercise around it. Cycle tracking records and never predicts.
- **See your latest results.** Vitals show your recent average and which way it
  is moving; the summary puts the last year's lab results on one page
  with your problems and allergies.
- **Find an answer.** Search the whole record, by word or (with a small model
  kept on the device) by meaning, or ask it a question: every
  answer links to the entries it came from, and one it cannot ground comes back
  as "couldn't answer". Answers run in the app, against an inference endpoint
  you choose. It is retrieval, not medical advice.
- **Share with the people who help you.** Give someone you trust ongoing read
  access to the categories they need; taking it back rotates your keys. Give a
  doctor a link and QR they open in any browser, or an encrypted file that needs
  no relay. Sensitive categories stay out of both unless you name them, and a
  share that cannot be revoked says so.
- **Keep the records behind it.** Import the C-CDA and FHIR exports US patient
  portals produce, or photograph paper and attach PDFs. The app reads captured
  pages on the device and proposes entries for you to approve. Source documents
  are kept, and nothing is entered in your name without you.
- **Use it on every device.** Restore any device from your seed phrase and they
  converge through the relay. One screen shows who can read your record and
  whose you can read.
- **Know when something's waiting.** Real-time sync pokes over SSE, plus Web
  Push to a locked phone — notifications are deliberately generic, because
  medical content never belongs on a lock screen.
- **Local-first.** Your device holds the primary copy (a static PWA over
  IndexedDB); the app works fully offline, and the relay is a sync channel,
  never a source of truth.
- **No lock-in.** A one-way plaintext JSON export puts everything you hold in
  an open format whenever you want out; the trust boundary stays exit-only —
  there is deliberately no plaintext import back in.

## Who can read what

| Party | Sees |
|---|---|
| You (seed phrase) | Everything. Keys derive from a mnemonic only you hold; unlock via passphrase or passkey. |
| The relay | Ciphertext and routing metadata only. It stores sealed blobs it cannot open — zero-knowledge by construction, verified by a written contract and test vectors. |
| Someone you granted ongoing access | The namespaces you granted (relay-enforced), until you revoke — and revoking rotates keys, so it means something. |
| A doctor with a share link | Only the sealed bundle behind that link's key, scoped to what you selected. |
| The AI endpoint you choose (optional) | The text of a page you ask it to code, and the entries a question needs. Nothing until you set one up. |

The design is honest about limits rather than quiet about them: a revoked
reader keeps what it already decrypted (rotation protects everything after), a
handed-over file is a copy like paper, and the relay necessarily sees traffic
timing and blob-id prefixes. `docs/ARCHITECTURE.md` states each caveat next to
the mechanism it belongs to.

## AI on your terms

AI features and end-to-end encryption are usually a contradiction — someone's
server has to read your data. Svastha resolves it by running them in the app,
which already holds your decrypted record, against an **inference endpoint you
choose**. Everything else works without one.

What it adds:

- **Page reading → proposals.** Captured paper pages become *draft* coded events
  in an approval inbox — the source page shown beside each extracted fact — and
  you approve, edit, or reject. Nothing enters your record unsigned; every
  approved event permanently attests what proposed it, from which page, with
  which model. The page is read on your device (a PDF's text layer exactly, a
  photograph through an opt-in recognizer) and never leaves it — only the text
  it contains is sent for coding, and each coded fact must quote back the line
  it came from or it is dropped.
- **Cited Q&A.** Ask questions of your own record; every answer cites the events
  it drew from, and the citations link straight to them. An answer that can't be
  grounded in your record comes back as an honest "couldn't answer", never
  uncited prose. Clearly labeled retrieval, not medical advice.

Plaintext goes to one place you chose by name: the OpenAI-compatible endpoint
you set under Settings → AI. Point it at local Ollama/vLLM and plaintext never
leaves your machines; point it at a cloud endpoint and that's your explicit,
revocable decision. The relay stays zero-knowledge either way.

## Run it yourself

Everything self-hosts from this repo: a static PWA and a relay image.

**Relay** — keyless; anyone can run it:

```bash
docker compose up -d          # relay on :8080, data in a named volume
```

Two things to get right once it sits behind a proxy, CDN, or TLS terminator.
Authenticated requests carry custom `svastha-*` headers, so everything except
`GET /v0/info` is CORS-*preflighted*; an edge that doesn't answer the `OPTIONS`
preflight lets connect succeed and sync fail (the PWA reports the relay
"Unreachable"). The relay's own CORS layer is already permissive — the fix
belongs in front of it. And Web Push stays off until you supply a VAPID keypair
(`SVASTHA_RELAY_VAPID_PRIVATE`/`_PUBLIC`/`_SUBJECT`); without one `/v0/push/key`
answers `503` and the PWA says the relay doesn't offer push notifications.

The same relay also runs as a Cloudflare Worker, if you would rather not keep a
machine up: see [`crates/relay-worker`](crates/relay-worker/README.md).

**PWA** — any static host:

```bash
cd web && bun install && bun run build   # deployable web/dist/
```

(`web/wrangler.jsonc` deploys that build to Cloudflare Workers, but nothing
depends on it.)

**Status:** pre-1.0 and moving. The wire contract is versioned
(`svastha_core::CONTRACT_VERSION`, documented in `spec/`) and changes are
additive within the major, but expect sharp edges. It is a personal project in daily real use, not a medical device,
and it gives no medical advice.

## About the name

**Svastha** comes from the Sanskrit स्वस्थ (*sva-stha*): *sva*, "self," and
*stha*, "abiding." Being established in oneself — Ayurveda's word for health.
Self plus health is the whole idea: your health, looked after by you.

---

## Under the hood

**The trust contract is a first-class artifact.** `spec/README.md` documents
the key derivation, encryption envelope, event schema, curation records, typed
mailbox envelope, key epochs, and the full relay wire protocol; `spec/vectors/`
pins them with test vectors that `crates/core` must reproduce byte-for-byte.
The contract version is split from the crypto major deliberately, so the wire
can grow additively while proving — via byte-identical vectors — that no key
ever rotates by accident.

**One Rust core, everywhere.** `crates/core` implements the contract once and
compiles to native (relay, CLI) and WASM (`@svastha/core` on npm), so the
browser runs the exact same envelope code as the servers. No SSR anywhere — a
server that can't read the data can't render it.

**The data model matches the domain.** Clinical history is immutable, so the
store is an append-only log of signed, content-addressed events — the same
immunization imported from two providers collapses to one id — with a thin
last-writer-wins curation overlay (signed, verify-or-drop) for the few things
that genuinely change: status, names, tags. Events proposed by software carry
owner-signed provenance (proposer, source page, model) and keep the same
content id as the directly-logged fact.

**The relay stays dumb on purpose.** Ed25519-authenticated requests with
replay protection; sealed blobs under prefix-namespaced ids; grants with
relay-enforced prefix scopes and optional expiry, where an expired, revoked,
and never-existing grant are deliberately indistinguishable (two-404 rule);
payload-free push (SSE + VAPID Web Push — the push services learn timing,
never content); cursor pagination and curation etags. No inter-relay protocol,
no manifests, no server-side smarts that would need to see anything.

**Nobody writes to your record but you.** Anything another identity adds rides a
proposer-agnostic approval loop — today the app's own page reader, later a
caregiver — through one mechanism, envelope, and inbox. Access ends by
revoke-and-rotate. Key rotation is epoch-based (append-only key history,
mergeable keyrings, epoch marker sealed into the AAD) — never bulk
re-encryption.

**Tested at the layer that matters.** Contract test vectors; Rust unit and
integration tests that boot the real relay in-process; Playwright end-to-end
suites driving multi-device flows — two browser contexts converging through a
real relay, cold-recipient share opens, revocation actually locking a stale
grantee out.

**Boring, automated releases.** Conventional commits; release-please cuts tags,
a changelog, six crates.io crates, the npm SDK, and the relay's GHCR image from
one workflow. CI gates every PR with fmt/clippy, the full Rust workspace,
svelte-check + vitest, and the browser e2e suite.

### Layout

| Path | What |
|---|---|
| `crates/core` | Trust contract: envelope, event schema, mailbox messages, keyrings. Native + WASM. |
| `crates/import` | Client-side C-CDA/FHIR mapping into the event model. |
| `crates/retrieval` | Ranking and citation checks behind Ask. |
| `crates/relay` | Zero-knowledge store-and-forward server. |
| `crates/relay-worker` | The same relay as a Cloudflare Worker. |
| `crates/wasm` | WASM bindings (`@svastha/core` on npm). |
| `crates/svastha` | Umbrella crate re-exporting `core`. |
| `web` | Svelte 5 PWA (bun + Vite), local-first. |
| `spec` | Written wire contract + test vectors. |
| `fixtures` | Synthetic, PHI-free test data. |
| `docs/ARCHITECTURE.md` | Source of truth for the design. |

### Developing

Issues and PRs are welcome. Conventional commits, one-line subjects; run
`just all` (everything CI runs) before pushing.

```bash
cd web && bun install && bun run dev   # web app
cargo build --workspace                # rust (rustup; version in rust-toolchain.toml)

just            # list recipes
just check      # fmt-check + clippy + svelte-check
just test       # cargo test
just all        # everything CI runs
just e2e        # PWA <-> relay browser smoke
```

### Releasing

[release-please](https://github.com/googleapis/release-please) turns
conventional commits on `main` into a release PR; merging it tags the version,
cuts the GitHub release, and publishes the crates
([`svastha-core`](https://crates.io/crates/svastha-core),
[`svastha-import`](https://crates.io/crates/svastha-import),
[`svastha-retrieval`](https://crates.io/crates/svastha-retrieval),
[`svastha`](https://crates.io/crates/svastha),
[`svastha-wasm`](https://crates.io/crates/svastha-wasm),
[`svastha-relay`](https://crates.io/crates/svastha-relay)), the npm SDK
([`@svastha/core`](https://www.npmjs.com/package/@svastha/core)), and the
relay's container image (`ghcr.io/cosmicspork/svastha-relay`). Pre-1.0, `feat`
bumps the minor and `fix` the patch. Each publish job is safe to re-dispatch by
hand if one fails.

## Reporting a security issue

Please don't open a public issue for anything security-sensitive — report it
privately via [GitHub security advisories](https://github.com/cosmicspork/svastha/security/advisories/new).
See [SECURITY.md](SECURITY.md).

## License

[AGPL-3.0](LICENSE).
