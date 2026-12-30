//! Svastha relay: a zero-knowledge store-and-forward server for encrypted blobs.
//!
//! The relay holds no keys and never decrypts. It authenticates every blob
//! request by an Ed25519 signature (the contract lives in `svastha_core::relay`),
//! scopes storage to the authenticated owner, and stores opaque ciphertext it
//! cannot read. See `docs/ARCHITECTURE.md` and `spec/README.md`.
//!
//! Beyond blobs, the relay also carries two pieces of pure routing metadata for
//! person-to-person sharing: [`core::grants::GrantStore`] (who has authorized whom to read
//! their vault) and [`core::mailbox::MailboxStore`] (a store-and-forward drop box for
//! the wrapped vault key that makes a grant useful). Neither reveals vault
//! contents; see `docs/ARCHITECTURE.md`, "Vaults and grants".
//!
//! It also holds [`core::share::ShareStore`]: sealed bundles an owner uploads for a
//! doctor (or anyone) to fetch by an unguessable bearer token, with a
//! relay-clamped expiry and revocation. The bundle is opaque ciphertext like
//! everything else — the per-share key rides the link's URL fragment and never
//! reaches the relay. `GET /v0/share/{token}` is the one unauthenticated read.
//! `GET /v0/shares` (owner-authed) lists the caller's own live tokens with
//! timing only, so a share made on one device can be managed from another
//! without ever syncing share records through the vault.
//!
//! # Core and shell
//!
//! [`core`] is the relay itself: it takes a request and answers it, over async
//! storage traits, and knows nothing about what is hosting it. It builds without
//! axum, tokio's runtime or the filesystem (`--no-default-features`), so a host
//! whose storage is across a network can implement the same traits.
//!
//! Everything else here is one shell around it, the long-running server the
//! container image ships, behind the default `server` feature: axum, the
//! in-memory and filesystem stores, the tokio poke bus ([`pokes::PokeHub`]), the
//! in-memory replay guard ([`nonce::MemoryNonceStore`]) and the `web-push`
//! client ([`push::PushService`]). [`app`] builds its router for a given set of
//! stores; the binary ([`main`](../main.rs)) chooses the stores and serves it.

pub mod core;

pub use crate::core::{auth, routes};

#[cfg(feature = "server")]
pub mod grants;
#[cfg(feature = "server")]
pub mod mailbox;
#[cfg(feature = "server")]
pub mod nonce;
#[cfg(feature = "server")]
pub mod pokes;
#[cfg(feature = "server")]
pub mod push;
#[cfg(feature = "server")]
pub mod share;
#[cfg(feature = "server")]
mod shell;
#[cfg(feature = "server")]
pub mod store;

#[cfg(feature = "server")]
pub use shell::app;
