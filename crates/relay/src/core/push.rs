//! Web Push: the poke bus's second transport. When an identity is poked (a
//! mailbox deposit, or a blob write visible under its grant scope), the relay
//! already fans the poke out to that identity's live SSE streams (`pokes.rs`).
//! For an identity that has registered a Web Push subscription, the *same* poke
//! also goes out via Web Push — so "something is waiting for you" reaches a
//! locked phone whose PWA isn't open.
//!
//! **Payload-free by construction.** A Web Push carries no content: never a blob
//! id, count, kind, or owner — only a constant, non-informative marker
//! ([`PUSH_MARKER`]), encrypted (RFC 8291, aes128gcm) to the subscription's own
//! keys. The push services (Apple, Google, Mozilla) therefore learn only that a
//! poke happened and *when* — the same timing metadata SSE already exposes to
//! anyone watching the connection — and never anything the relay itself cannot
//! read. The service worker shows a generic notification; it could not decrypt
//! medical content even if the push carried it, because svastha seals its keys
//! at rest while the vault is locked.
//!
//! **Optional.** Push is off unless the operator supplies a VAPID keypair (see
//! the relay README). With no key, [`Relay::push`](super::Relay::push) is
//! `None`, the `/v0/push*` endpoints answer `503`, and every other relay
//! behavior is untouched.
//!
//! The subscription store is pure routing metadata, the same class as a grant
//! edge: it maps an identity to the push endpoints it wants woken, and the relay
//! holds no key that can read a notification. It plugs in behind the
//! [`PushStore`] trait exactly as blobs, grants, and the mailbox do.
//!
//! Encrypting, signing and sending is the host's, behind [`PushSender`]. Whether
//! an identity is pushed at all is decided by the request core.

use std::io;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// A W3C Web Push subscription as the browser produces it (the object returned by
/// `PushManager.subscribe().toJSON()`). The relay needs these transport keys in
/// the clear to encrypt to the push service — they are the browser's per-endpoint
/// keys, not any svastha identity or vault key, and carry no message content, so
/// storing them does not weaken zero-knowledge.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Subscription {
    pub endpoint: String,
    pub keys: SubscriptionKeys,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

/// The constant, information-free payload every push carries. Encrypted to the
/// subscription's keys like any Web Push body, so the push service never reads
/// even this — but it is identical for every poke regardless of what changed, so
/// it could leak nothing even if it were plaintext. A fixed marker (rather than
/// an empty tickle) guarantees the service worker's `push` event always carries
/// data, which some push services require to deliver at all.
pub const PUSH_MARKER: &[u8] = b"svastha";

/// Derive a subscription's stable store key from its endpoint. One identity may
/// register several subscriptions (one per device/browser); keying on a hash of
/// the endpoint means re-registering the *same* device replaces its entry rather
/// than accumulating duplicates, and lets a `DELETE` naming an endpoint remove
/// exactly one. The endpoint is treated as opaque — only its hash is a key.
pub fn subscription_key(endpoint: &str) -> String {
    hex::encode(Sha256::digest(endpoint.as_bytes()))
}

/// A store of Web Push subscriptions, partitioned by identity (an Ed25519 public
/// key, the same identity the auth handshake authenticates). One identity may
/// hold several subscriptions, keyed by [`subscription_key`]. Pure routing
/// metadata — same class as a grant edge. Implementations are cheap to share
/// across handlers (`Send + Sync`).
#[async_trait]
pub trait PushStore: Send + Sync {
    /// Register (or replace) a subscription for `identity` under `sub_key`.
    async fn put(&self, identity: &[u8; 32], sub_key: &str, sub: &Subscription) -> io::Result<()>;
    /// Remove one subscription; returns whether it existed.
    async fn delete(&self, identity: &[u8; 32], sub_key: &str) -> io::Result<bool>;
    /// Remove every subscription for `identity`; returns how many were removed.
    async fn delete_all(&self, identity: &[u8; 32]) -> io::Result<usize>;
    /// List `identity`'s subscriptions as `(sub_key, subscription)` pairs — the
    /// key lets the fan-out prune a dead subscription in place.
    async fn list(&self, identity: &[u8; 32]) -> io::Result<Vec<(String, Subscription)>>;
}

/// Delivers the payload-free marker to an identity's subscriptions.
#[async_trait]
pub trait PushSender: Send + Sync {
    /// The VAPID public key clients subscribe with (`applicationServerKey`).
    fn public_key(&self) -> &str;
    /// Push [`PUSH_MARKER`] to every subscription `identity` holds, collapsing a
    /// burst into one. Must not hold up the write that poked: a host that can,
    /// sends after returning. Never fails the caller, because the pull path is
    /// authoritative.
    async fn notify(&self, identity: &[u8; 32]);
}

/// Web Push as a host offers it: where subscriptions live, and what sends to
/// them. A host that offers none leaves [`Relay::push`](super::Relay::push) `None`.
#[derive(Clone)]
pub struct Push {
    pub store: Arc<dyn PushStore>,
    pub sender: Arc<dyn PushSender>,
}
