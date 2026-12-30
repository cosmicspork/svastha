//! Mailbox storage: a store-and-forward drop box for wrapped vault keys. A
//! grant (`grants.rs`) authorizes reading a vault's blobs, but the vault key
//! itself still has to reach the grantee somehow — it travels here, wrapped
//! (ECIES) to the grantee's X25519 key, so the relay never sees it in the
//! clear. Any authed identity may deposit into any mailbox (there is nothing to
//! protect: the payload is opaque and the recipient chooses whether to trust
//! it); reading and deleting are scoped to the recipient.

use std::io;

use async_trait::async_trait;

/// A store of opaque mailbox items, each tagged with the depositor's identity
/// so the recipient can verify who claims to have sent it (see the
/// `svastha-from` response header in `routes.rs`). Implementations must be
/// cheap to share across request handlers (`Send + Sync`); `id` is
/// caller-validated (see the route layer's `valid_id`).
#[async_trait]
pub trait MailboxStore: Send + Sync {
    /// Deposit an item for `recipient`. Replaces any existing item under `id`.
    async fn put(
        &self,
        recipient: &[u8; 32],
        id: &str,
        from: [u8; 32],
        blob: Vec<u8>,
    ) -> io::Result<()>;
    /// List `recipient`'s items: `(id, from)` pairs, no bodies.
    async fn list(&self, recipient: &[u8; 32]) -> io::Result<Vec<(String, [u8; 32])>>;
    /// Fetch one item's `(blob, from)`, or `None` if absent.
    async fn get(&self, recipient: &[u8; 32], id: &str) -> io::Result<Option<(Vec<u8>, [u8; 32])>>;
    /// Delete an item; returns whether one existed.
    async fn delete(&self, recipient: &[u8; 32], id: &str) -> io::Result<bool>;
}
