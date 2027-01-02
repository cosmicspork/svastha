# Svastha tasks. Run `just` to list.

# Recipes read `.env` (relay-run's SVASTHA_RELAY_ADDR, decrypt's
# SVASTHA_MNEMONIC/SVASTHA_RELAY_URL, etc.) — see .env.example.
set dotenv-load

default:
    @just --list

# --- web (Svelte PWA) ---

web-install:
    cd web && bun install
    cd packages/ui && bun install

web-dev:
    cd web && bun run dev

web-build:
    cd web && bun run build

web-check:
    cd web && bun run check

# the shared UI package on its own: types, tokens, theme and components
ui-check:
    cd packages/ui && bun install && bun run check && bun test

# regenerate the app icon SVGs and PNGs from packages/ui/mark.ts (manual; commit the output)
web-icons:
    cd web && bun run icons

# --- native shell (src-tauri, Tauri 2) ---

# the Tauri CLI with this repo's paths, e.g. `just tauri android dev`
tauri *args:
    cd web && bun run tauri {{args}}

# what CI's tauri job runs. src-tauri is its own workspace; the Android check
# compiles without the NDK because nothing links.
tauri-check:
    #!/usr/bin/env bash
    set -euo pipefail
    cd src-tauri
    cargo fmt --check
    # `just all` has to stay runnable on a Linux host without the WebView
    # headers (an immutable distro, say); CI always has them.
    if [ "$(uname)" = Linux ] && ! pkg-config --exists webkit2gtk-4.1; then
        echo "tauri-check: no webkit2gtk-4.1 headers, skipping the host clippy and tests (CI runs them)" >&2
    else
        cargo clippy --all-targets -- -D warnings
        cargo test
    fi
    rustup target add aarch64-linux-android
    cargo clippy --target aarch64-linux-android -- -D warnings

# --- rust workspace (core, relay) ---

build:
    cargo build --workspace

# run the relay server (SVASTHA_RELAY_ADDR, SVASTHA_RELAY_MAX_SKEW_SECS)
relay-run:
    cargo run -p svastha-relay

test:
    cargo test --workspace

fmt:
    cargo fmt --all

fmt-check:
    cargo fmt --all --check

clippy:
    cargo clippy --workspace --all-targets -- -D warnings

# the relay's request core on its own: no axum, no tokio, no filesystem
relay-core-check:
    rustup target add wasm32-unknown-unknown
    cargo clippy -p svastha-relay --lib --no-default-features --target wasm32-unknown-unknown -- -D warnings

# what CI's relay-worker job runs: the Cloudflare shell's own tests, then the
# container's tests against it. It is its own workspace.
relay-worker-check:
    #!/usr/bin/env bash
    set -euo pipefail
    cd crates/relay-worker
    rustup target add wasm32-unknown-unknown
    cargo fmt --check
    cargo clippy --target wasm32-unknown-unknown -- -D warnings
    cargo test
    bun install --frozen-lockfile
    bun run build
    bun run test

# end-to-end PWA <-> relay browser smoke; also runs in CI as its own `e2e` job
# (see .github/workflows/ci.yml). Kept out of `just all` since it needs cargo
# and wasm-pack and is slow. Builds the relay, then Playwright starts the relay
# + Vite dev server and drives a real browser.
e2e:
    cargo build -p svastha-relay
    cd web && bun install && bunx playwright install chromium && bun run e2e

# every screen, light and dark, phone, tablet and desktop, from one synthetic vault, into
# web/sweep-out/ (gitignored) with an index.html contact sheet. On demand only;
# CI never runs it. Flags: --only <areas>, --state <id substring>, --sizes,
# --schemes, --list (see web/e2e/sweep/run.ts).
sweep *args:
    cargo build -p svastha-relay
    cd web && bun install && bunx playwright install chromium && bun e2e/sweep/run.ts {{args}}

# --- dev tooling ---

# pull this identity's relay blobs and decrypt into SVASTHA_DECRYPT_OUT
# (default private/decrypt — gitignored PHI). Wipes the out dir each run.
# Needs SVASTHA_MNEMONIC and SVASTHA_RELAY_URL; see .env.example.
decrypt:
    cargo run -p svastha-devtool

# re-derive events from the relay's stored source documents and push only the
# new ones (dev-only, no browser or export files). Same SVASTHA_MNEMONIC and
# SVASTHA_RELAY_URL as `just decrypt`. Pass `--dry-run` to print what would push
# without writing: `just import-derive --dry-run`.
import-derive *args:
    cargo run -p svastha-devtool -- import {{args}}

# score the page readers against the fixture pages (dev-only, never CI). Needs
# SVASTHA_DEVTOOL_ENDPOINT and refuses with instructions without it. Results
# belong in the PR that flips any reader default; see crates/devtool/README.md.
accuracy *args:
    cargo run -p svastha-devtool -- accuracy {{args}}

# --- aggregate ---

# the rule that decides which PRs skip CI's build jobs
ci-check:
    bash .github/scripts/has-code.test.sh

check: ci-check fmt-check clippy relay-core-check ui-check web-check

all: check build test web-build tauri-check relay-worker-check
