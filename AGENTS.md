# Svastha

Self-custodial, end-to-end-encrypted, local-first personal medical records.

Read `docs/ARCHITECTURE.md` before touching the trust contract (crypto envelope,
event schema, relay protocol). It is the source of truth.

## Shape

- `crates/core`: Rust trust contract (envelope and event schema), compiles to
  native and WASM. Single source of truth. The relay never decrypts.
- `crates/relay`: zero-knowledge store-and-forward server (Rust).
- `crates/node`: optional trusted processing client (Rust); reads pages
  in-process and delegates coding/answering inference to an
  OpenAI-compatible endpoint. The app can do both without it.
- `web`: Svelte 5 PWA (bun + Vite), local-first, consumes `core` via WASM.

## Tooling

- Web: bun (`cd web && bun install`).
- Rust: rustup (`brew install rustup`); the version is pinned in
  `rust-toolchain.toml`.
- Tasks: `just` (run `just` to list).

## Conventions

### Commits

[Conventional Commits](https://www.conventionalcommits.org). One-line subject, no
body:

```
type(scope): imperative summary
```

Types: feat, fix, docs, refactor, test, chore, ci, build, perf. Scope is
optional. Leave the details to the pull request.

### Branches

`type/short-kebab-summary`, e.g. `feat/relay-blob-endpoints`,
`chore/project-skeleton`.

### Pull requests

The diff shows what changed. The description covers the why and anything a
reviewer cannot infer from the code. No restating the change.

### Comments

Comment the non-obvious why: a constraint, a trade-off, a gotcha. Skip comments
that restate the code.

### Screen sweep

`just sweep` shoots every screen, including its empty, failed, offline and
waiting states, into `web/sweep-out/`. CI does not run it.

A pull request that adds or changes a screen or a visible state:

- updates `web/e2e/sweep/manifest.ts` in the same pull request;
- runs `just sweep --state <id>` for each state it touched, and looks at the
  shots;
- leaves no touched state flagged. An error a state causes on purpose goes in
  its `expected` list.

### Guarantees, tests, and scope

- A comment that states a guarantee ("X cannot happen") must have a test
  that fails when the guarantee breaks. No test, no claim.
- Never mock the unit a test is named after. A test of `upsertProposal`
  that mocks `upsertProposal` certifies nothing.
- Every safety guard ships with adversarial fixtures — inputs chosen to
  defeat it, not to satisfy it.
- Reversing a documented design decision, deleting a working capability,
  or changing trust-contract docs requires owner sign-off before the PR,
  recorded in the PR description — never argued retroactively.
- One behavior change per PR. A fix PR does not also change concurrency,
  defaults, or protocol surface.

### Verify before committing

- Rust: `just check` (fmt-check, clippy) and `just test`.
- Web: `cd web && bun run check` and `bun run build`.
- `just all` runs everything CI runs.
