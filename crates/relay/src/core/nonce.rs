//! Auth replay hardening: a short-lived memory of recently-seen request
//! signatures, so a captured request cannot be replayed within the auth
//! freshness window.
//!
//! The signed auth preimage binds method, path, body hash, and timestamp
//! (`spec/README.md`, "Auth handshake"), so a signature is unique to one
//! concrete request and Ed25519 (RFC 8032) is deterministic — a byte-for-byte
//! replay therefore carries the *identical* signature. The timestamp already
//! bounds how long a signature is accepted (the freshness window); remembering
//! seen signatures until they age out of that window, and rejecting a repeat,
//! closes the replay gap the window alone leaves open.
//!
//! The signature itself is the nonce: no separate nonce field is added to the
//! wire format, so this is a purely server-side hardening — the contract's
//! signed bytes are unchanged.
//!
//! TRADE-OFF — in-memory only, no filesystem variant. A relay restart clears
//! the window, briefly reopening replay for any signature whose timestamp has
//! not yet aged out. That is deliberate: it keeps the relay a keyless single
//! binary with no durable server-side auth state, and the residual exposure is
//! narrow — an attacker must capture a live, valid request and replay it inside
//! the small freshness window *across the exact moment of a restart*. Persisting
//! nonces would buy little against that and cost the relay its statelessness.

use std::io;

use async_trait::async_trait;

/// Remembers request signatures until they age out of the auth freshness window.
#[async_trait]
pub trait NonceStore: Send + Sync {
    /// Record a freshly-verified request signature. Returns `true` if it is new
    /// (accept the request) and `false` if it has been seen before within the
    /// window (a replay — reject it).
    ///
    /// `signer` made the signature. A signature is unique without it, so it only
    /// tells a store split by identity where to look.
    ///
    /// `expires_at` is the unix-seconds instant past which the request's
    /// timestamp fails the freshness window, so the signature need not be
    /// remembered beyond it. `now` drives an opportunistic prune of aged-out
    /// entries, bounding the map to at most one freshness window of traffic.
    async fn check_and_remember(
        &self,
        signer: &[u8; 32],
        signature: &[u8; 64],
        expires_at: u64,
        now: u64,
    ) -> io::Result<bool>;
}
