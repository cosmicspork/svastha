//! Grant storage: who has authorized whom to read their vault, and under what
//! optional constraints. A grant is pure routing metadata — the relay never sees
//! the wrapped vault key that makes the grant useful (that travels through the
//! mailbox); revoking a grant only stops future reads, it cannot retract data
//! already synced to the grantee's device. See `docs/ARCHITECTURE.md`, "Vaults
//! and grants".
//!
//! A grant may also carry a **write** flag, which lets the grantee add blobs in
//! an area of their own (see [`writer_prefix`]).
//!
//! A grant may carry two **optional**, relay-enforced constraints (see the
//! [`Grant`] type): a blob-id **prefix allowlist** and an **expiry**. Both are
//! evaluated against metadata the relay already holds — prefixes are the routing
//! partition of client-chosen ids, and an expiry is a plain timestamp — so
//! enforcing them leaks nothing the relay was not already privy to. Absent
//! constraints mean today's behavior: full read, no expiry. Legacy grants
//! stored before scoping (an empty marker) decode as exactly that, so no stored
//! grant needs migrating.

use std::io;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

/// The optional, relay-enforced constraints on a grant. Both fields default to
/// "unconstrained": an empty `prefixes` is a full read, an absent `expires_at`
/// lives until revoked. A grant with both at their defaults is today's
/// whole-vault, no-expiry grant, and serializes to `{}` — which is how a legacy
/// (pre-scoping) marker round-trips unchanged.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    /// Blob-id prefix allowlist. **Empty means no restriction** (full read). A
    /// non-empty list restricts the grantee's shared listing and shared-blob
    /// fetches to ids matching one of these prefixes. Prefixes are already the
    /// relay-visible routing partition of client-chosen ids (`ev-`, `att-`, …),
    /// so filtering on them reveals nothing new.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prefixes: Vec<String>,
    /// Optional expiry, Unix seconds. **`None` means no expiry** — the grant
    /// lives until revoked (there is no default expiry). At or past it, the grant
    /// behaves exactly as if it did not exist.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    /// Whether the grantee may also store blobs in the vault, under ids that
    /// start with [`writer_prefix`] and nowhere else. Absent means read only.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub write: bool,
}

/// The ids `writer` may store blobs under in a vault that is not theirs. Their
/// own key is in it, so no writer can touch what the owner or another writer put
/// there.
pub fn writer_prefix(writer: &[u8; 32]) -> String {
    format!("co-{}-", hex::encode(writer))
}

impl Grant {
    /// Whether a blob `id` is visible under this grant's allowlist. An empty
    /// allowlist admits every id (the unscoped default); otherwise the id must
    /// start with one of the allowed prefixes.
    pub fn admits(&self, id: &str) -> bool {
        self.prefixes.is_empty() || self.prefixes.iter().any(|p| id.starts_with(p.as_str()))
    }

    /// Whether the grant has expired as of `now` (Unix seconds). An expired
    /// grant is treated as absent everywhere it is consulted, so the two-404
    /// non-leak rule keeps holding: a caller cannot tell an expired grant from
    /// one that never existed. Boundary is inclusive (`now >= expires_at`),
    /// matching the share endpoint's lazy-expiry comparison.
    pub fn is_expired(&self, now: u64) -> bool {
        self.expires_at.is_some_and(|e| now >= e)
    }
}

/// A store of owner -> grantee read authorizations (each with its optional
/// [`Grant`] scope), queryable in both directions (an owner's grantees, and a
/// grantee's granters). Implementations must be cheap to share across request
/// handlers (`Send + Sync`). Keys are raw Ed25519 public keys; the route layer
/// validates hex before calling in.
#[async_trait]
pub trait GrantStore: Send + Sync {
    /// Authorize `grantee` to read `owner`'s shared blobs under `grant`.
    /// Idempotent, and an **upsert**: re-`put`ting an existing pair replaces its
    /// scope, which is how a grant is re-scoped in place.
    async fn put(&self, owner: &[u8; 32], grantee: &[u8; 32], grant: &Grant) -> io::Result<()>;
    /// Revoke a grant; returns whether one existed.
    async fn delete(&self, owner: &[u8; 32], grantee: &[u8; 32]) -> io::Result<bool>;
    /// Everyone `owner` has granted read access to (regardless of scope or
    /// expiry — this is the owner's own view of the grants they've issued).
    async fn grantees_of(&self, owner: &[u8; 32]) -> io::Result<Vec<[u8; 32]>>;
    /// Everyone who has granted `grantee` read access to their vault.
    async fn granters_to(&self, grantee: &[u8; 32]) -> io::Result<Vec<[u8; 32]>>;
    /// The grant `owner` issued to `grantee`, or `None` if none exists. The
    /// returned [`Grant`] carries its raw `expires_at`; callers gating access
    /// evaluate [`Grant::is_expired`] against the current time, so expiry policy
    /// stays in one place (the handler) the way share expiry does.
    async fn get(&self, owner: &[u8; 32], grantee: &[u8; 32]) -> io::Result<Option<Grant>>;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scoped(prefixes: &[&str], expires_at: Option<u64>) -> Grant {
        Grant {
            prefixes: prefixes.iter().map(|s| s.to_string()).collect(),
            expires_at,
            write: false,
        }
    }

    #[test]
    fn grant_admits_and_expiry() {
        let full = Grant::default();
        assert!(full.admits("ev-abc"));
        assert!(full.admits("cur-xyz"));
        assert!(!full.is_expired(0));
        assert!(!full.is_expired(u64::MAX));

        let g = scoped(&["ev-", "att-"], Some(100));
        assert!(g.admits("ev-abc"));
        assert!(g.admits("att-9"));
        assert!(!g.admits("cur-xyz"));
        assert!(!g.admits("doc-1"));
        assert!(!g.is_expired(99));
        assert!(g.is_expired(100)); // inclusive boundary
        assert!(g.is_expired(101));
    }

    #[test]
    fn unscoped_grant_serializes_to_empty_object() {
        // The default grant round-trips as `{}`, so an unscoped grant carries no
        // incidental fields on the wire or on disk.
        assert_eq!(serde_json::to_string(&Grant::default()).unwrap(), "{}");
        let decoded: Grant = serde_json::from_str("{}").unwrap();
        assert_eq!(decoded, Grant::default());
        assert!(!decoded.write);

        let writer = Grant {
            write: true,
            ..Grant::default()
        };
        let stored = serde_json::to_string(&writer).unwrap();
        assert_eq!(serde_json::from_str::<Grant>(&stored).unwrap(), writer);
    }
}
