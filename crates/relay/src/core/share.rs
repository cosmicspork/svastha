//! Share storage: sealed bundles a record owner uploads for a doctor (or anyone
//! else) to fetch by an unguessable bearer token. Like everything else the relay
//! holds, a bundle is opaque ciphertext — the per-share key that decrypts it
//! travels only in the share link's URL fragment and never reaches the relay, so
//! serving a bundle stays zero-knowledge. A share carries an expiry (the relay
//! clamps it) and can be revoked; either one stops *future* fetches but cannot
//! recall bytes a recipient already pulled, and the client must say so.
//!
//! Revocation and expiry leave a small **tombstone** (token, owner, why, when)
//! in place of the deleted bundle bytes, so a later fetch answers `410 Gone`
//! rather than `404` — the recipient learns "this share ended," not "no such
//! link." Tombstones are swept once they age past a retention window (see
//! [`ShareStore::sweep`]). This `410`/`404` split deliberately diverges from the
//! grants' two-404 non-leak rule; the reasoning is in `spec/README.md`'s
//! "Shares" section (a share token is itself a ≥128-bit secret, so the status
//! code leaks nothing to anyone not already holding the link).

use std::io;

use async_trait::async_trait;

/// Why a share is tombstoned. Recorded so the owner (and future tooling) can
/// tell a lapsed share from a deliberately revoked one.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum TombstoneReason {
    Expired,
    Revoked,
}

/// The current state of a token: a live share, a tombstone left by expiry or
/// revocation, or nothing at all. `Missing` is deliberately distinguishable from
/// `Tombstone` so the read path can answer `404` vs `410`.
pub enum ShareState {
    Missing,
    Live {
        owner: [u8; 32],
        sealed_bundle: Vec<u8>,
        created_at: u64,
        expires_at: u64,
    },
    Tombstone {
        owner: [u8; 32],
        reason: TombstoneReason,
        when: u64,
    },
}

/// A store of sealed share bundles keyed by an unguessable bearer token.
/// Implementations must be cheap to share across request handlers
/// (`Send + Sync`); `token` is caller-validated by the route layer (charset plus
/// a ≥128-bit length floor) before it ever reaches a backend.
#[async_trait]
pub trait ShareStore: Send + Sync {
    /// Create a share under `token`, or replace the live one there. `false`, with
    /// nothing stored, when that share has ended: it is a tombstone, or its
    /// `expires_at` is not after this `created_at`. The check and the write are
    /// one step, so a revocation racing an update is never undone by it.
    async fn put(
        &self,
        token: &str,
        owner: [u8; 32],
        sealed_bundle: Vec<u8>,
        created_at: u64,
        expires_at: u64,
    ) -> io::Result<bool>;

    /// Full state of `token`, including the bundle bytes for a live share (used
    /// by the read path). See [`Self::owner`] for a cheap ownership check that
    /// does not load the bundle.
    async fn get(&self, token: &str) -> io::Result<ShareState>;

    /// The owner of `token` and whether it is still live (`true`) or already a
    /// tombstone (`false`), without loading a potentially large bundle — used by
    /// the DELETE ownership check. `None` if the token never existed.
    async fn owner(&self, token: &str) -> io::Result<Option<([u8; 32], bool)>>;

    /// Convert a live share to a tombstone (bundle bytes dropped), recording
    /// `reason` and `when`. A no-op that returns `false` if the token is missing
    /// or already tombstoned (the original tombstone's reason/when are kept).
    async fn tombstone(&self, token: &str, reason: TombstoneReason, when: u64) -> io::Result<bool>;

    /// Housekeeping: tombstone every live share whose `expires_at <= now`, and
    /// delete every tombstone older than `tombstone_max_age_secs`. The relay has
    /// no periodic-task machinery, so this runs on startup; expiry is otherwise
    /// detected lazily on the read path.
    async fn sweep(&self, now: u64, tombstone_max_age_secs: u64) -> io::Result<()>;

    /// `owner`'s currently-**live** shares as `(token, created_at, expires_at)`.
    /// Tombstoned tokens (revoked, or already lazily expired on a prior read) are
    /// never returned; a share whose `expires_at` has passed but has not yet been
    /// touched by [`Self::get`]'s lazy-expiry path is still returned here (the
    /// route layer filters those out against its own clock), so this is a plain
    /// storage-state query, not a re-implementation of the expiry check. Backs
    /// `GET /v0/shares` — cross-device management asks the relay for what it
    /// already knows rather than syncing share records through the vault.
    async fn list_by_owner(&self, owner: [u8; 32]) -> io::Result<Vec<(String, u64, u64)>>;
}
