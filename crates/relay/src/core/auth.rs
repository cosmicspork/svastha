//! Per-request authentication. Every authenticated request carries three hex
//! headers — the caller's Ed25519 public key, a Unix-seconds timestamp, and a
//! signature over the canonical request descriptor defined by the trust contract
//! (`svastha_core::relay`). The relay reconstructs that descriptor from the
//! actual request and verifies it; it holds no keys and depends on `core` only
//! for the verify primitive.

use std::future::Future;

use bytes::Bytes;
use http::{request::Parts, HeaderMap, Method, StatusCode};
use svastha_core::relay::{verify_request, AuthRequest};

use super::{BodyError, Relay};

/// Maximum accepted request-body size (16 MiB). A blob larger than this is
/// rejected before signature verification.
pub const MAX_BODY: usize = 16 * 1024 * 1024;

/// The authenticated owner of a request: their Ed25519 public key. Only
/// [`authenticate`] makes one, so a handler that takes an `Owner` cannot be
/// reached without it.
#[derive(Clone, Copy)]
pub struct Owner([u8; 32]);

impl Owner {
    pub fn key(&self) -> &[u8; 32] {
        &self.0
    }

    #[cfg(test)]
    pub(super) fn for_test(key: [u8; 32]) -> Self {
        Self(key)
    }
}

/// Verify the signed-request headers against the actual request, and return its
/// [`Owner`] and body. The body is read only once the headers have passed the
/// checks that do not need it.
pub(super) async fn authenticate(
    relay: &Relay,
    parts: &Parts,
    body: impl Future<Output = Result<Bytes, BodyError>>,
) -> Result<(Owner, Bytes), StatusCode> {
    let public_key = hex_header::<32>(&parts.headers, "svastha-public-key")?;
    let signature = hex_header::<64>(&parts.headers, "svastha-signature")?;
    let timestamp: u64 = parts
        .headers
        .get("svastha-timestamp")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or(StatusCode::UNAUTHORIZED)?;

    // Replay window: the signed timestamp must be close to the relay's clock.
    if (relay.now)().abs_diff(timestamp) > relay.max_skew_secs {
        return Err(StatusCode::UNAUTHORIZED);
    }

    // The signed path is the path plus query string, exactly as sent.
    // `AuthRequest::new` copies these, so borrow `parts` rather than allocate.
    let method = parts.method.as_str();
    let path = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or_else(|| parts.uri.path());

    let bytes = body.await.map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    // The host caps what it buffers; this is the contract's own limit.
    if bytes.len() > MAX_BODY {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }

    let auth = AuthRequest::new(method, path, &bytes, timestamp);
    if !verify_request(&public_key, &signature, &auth) {
        return Err(StatusCode::UNAUTHORIZED);
    }

    // Replay guard, for state-changing requests only. A captured request is
    // byte-identical to its original, so its signature is too — reject a
    // signature already seen within the freshness window. Idempotent reads
    // (GET/HEAD) are exempt: replaying one has no effect (it returns data the
    // caller already holds), and because the signed timestamp is only
    // second-granular, guarding reads would falsely reject a client that
    // legitimately repeats a listing within the same second. Checked only after
    // `verify_request`, so a forged signature can never pollute the store.
    // `timestamp + max_skew_secs` is the latest instant this timestamp still
    // passes the window above, so the entry is prunable after it.
    // (`spec/README.md`, "Auth handshake"; `nonce.rs` for the in-memory /
    // restart-clears trade-off.)
    let mutates = !matches!(parts.method, Method::GET | Method::HEAD);
    if mutates {
        let expires_at = timestamp.saturating_add(relay.max_skew_secs);
        let fresh = relay
            .nonces
            .check_and_remember(&signature, expires_at, (relay.now)())
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if !fresh {
            return Err(StatusCode::UNAUTHORIZED);
        }
    }

    Ok((Owner(public_key), bytes))
}

/// Decode a fixed-length hex header, or `401` if it is missing or malformed.
fn hex_header<const N: usize>(headers: &HeaderMap, name: &str) -> Result<[u8; N], StatusCode> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| hex::decode(s).ok())
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or(StatusCode::UNAUTHORIZED)
}
