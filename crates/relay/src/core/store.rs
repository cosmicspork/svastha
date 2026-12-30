//! Blob storage, scoped by owner. The relay stores opaque ciphertext keyed by
//! `(owner public key, id)`; it never inspects a blob's contents. The trait is
//! the seam backends plug into: an in-memory map for tests and ephemeral runs, a
//! filesystem store for durable self-hosting.
//!
//! Methods return [`io::Result`] so a real backend can surface failures rather
//! than silently dropping a write; the in-memory store never errors.

use std::io;

use async_trait::async_trait;

/// A store of opaque encrypted blobs, partitioned by owner so one identity can
/// never read another's data. Implementations must be cheap to share across
/// request handlers (`Send + Sync`, interior mutability). `id` is assumed to be a
/// caller-validated token (see the route layer); backends use it verbatim.
#[async_trait]
pub trait BlobStore: Send + Sync {
    /// Store (or replace) a blob for an owner.
    async fn put(&self, owner: &[u8; 32], id: &str, blob: Vec<u8>) -> io::Result<()>;
    /// Fetch a blob, or `None` if this owner has no blob under `id`.
    async fn get(&self, owner: &[u8; 32], id: &str) -> io::Result<Option<Vec<u8>>>;
    /// Byte length of a blob, or `None` if this owner has no blob under `id`.
    /// A **racy preflight hint, not authoritative**: nothing pins it to a
    /// snapshot with a subsequent `get` on the same store, so a concurrent
    /// `put`/`delete` between the two calls can make the real bytes disagree
    /// with what this returned — a caller budgeting against it must recheck
    /// against `get`'s actual result before committing to anything sized by
    /// this (see `framed_page`).
    ///
    /// Defaults to a full `get` (so a `BlobStore` that only implements the
    /// other four methods still compiles — this trait is public and the crate
    /// is semver-versioned, and a newly *required* method would break every
    /// external backend on a non-major release). A real backend should
    /// override this with a cheap `stat` instead of buffering (see
    /// the container shell's `FsStore`).
    async fn size(&self, owner: &[u8; 32], id: &str) -> io::Result<Option<u64>> {
        Ok(self.get(owner, id).await?.map(|blob| blob.len() as u64))
    }
    /// List the ids this owner has stored.
    async fn list(&self, owner: &[u8; 32]) -> io::Result<Vec<String>>;
    /// Delete a blob; returns whether one existed.
    async fn delete(&self, owner: &[u8; 32], id: &str) -> io::Result<bool>;
}
