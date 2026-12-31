//! Per-request authentication. Every authenticated request carries three hex
//! headers — the caller's Ed25519 public key, a Unix-seconds timestamp, and a
//! signature over the canonical request descriptor defined by the trust contract
//! (`svastha_core::relay`). The relay reconstructs that descriptor from the
//! actual request and verifies it; it holds no keys and depends on `core` only
//! for the verify primitive.

use std::future::Future;

use bytes::Bytes;
use http::{header, request::Parts, HeaderMap, Method, StatusCode};
use svastha_core::relay::{verify_request, AuthRequest};

use super::{pokes::SOCKET_PROTOCOL, BodyError, Relay};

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

/// What a signed request presents: who it is from, when, and the signature.
struct Credentials {
    public_key: [u8; 32],
    timestamp: u64,
    signature: [u8; 64],
}

impl Credentials {
    fn from_headers(headers: &HeaderMap) -> Option<Self> {
        let get = |name| headers.get(name).and_then(|v| v.to_str().ok());
        Self::parse(
            get("svastha-public-key")?,
            get("svastha-timestamp")?,
            get("svastha-signature")?,
        )
    }

    /// The same three values from a WebSocket handshake, where a browser lets a
    /// page set no header but the subprotocol list. The client offers
    /// [`SOCKET_PROTOCOL`], which the host selects, and
    /// `svastha-auth.<public key>.<timestamp>.<signature>`, which it must never
    /// echo. Not in the URL, because URLs end up in access logs.
    fn from_subprotocols(headers: &HeaderMap) -> Option<Self> {
        let offered: Vec<&str> = headers
            .get_all(header::SEC_WEBSOCKET_PROTOCOL)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .map(str::trim)
            .collect();
        if !offered.contains(&SOCKET_PROTOCOL) {
            return None;
        }
        let mut auth = offered
            .iter()
            .filter_map(|p| p.strip_prefix("svastha-auth."));
        let mut parts = auth.next()?.split('.');
        let credentials = Self::parse(parts.next()?, parts.next()?, parts.next()?)?;
        (parts.next().is_none() && auth.next().is_none()).then_some(credentials)
    }

    fn parse(public_key: &str, timestamp: &str, signature: &str) -> Option<Self> {
        Some(Self {
            public_key: hex::decode(public_key).ok()?.try_into().ok()?,
            timestamp: timestamp.parse().ok()?,
            signature: hex::decode(signature).ok()?.try_into().ok()?,
        })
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
    let credentials = Credentials::from_headers(&parts.headers);
    verify(relay, parts, body, credentials).await
}

/// [`authenticate`] for a WebSocket handshake. It signs the same descriptor, a
/// `GET` of this path with an empty body, and presents it as a subprotocol.
pub(super) async fn authenticate_socket(relay: &Relay, parts: &Parts) -> Result<Owner, StatusCode> {
    let credentials = Credentials::from_subprotocols(&parts.headers);
    let body = async { Ok(Bytes::new()) };
    let (owner, _) = verify(relay, parts, body, credentials).await?;
    Ok(owner)
}

async fn verify(
    relay: &Relay,
    parts: &Parts,
    body: impl Future<Output = Result<Bytes, BodyError>>,
    credentials: Option<Credentials>,
) -> Result<(Owner, Bytes), StatusCode> {
    let Credentials {
        public_key,
        timestamp,
        signature,
    } = credentials.ok_or(StatusCode::UNAUTHORIZED)?;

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
            .check_and_remember(&public_key, &signature, expires_at, (relay.now)())
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if !fresh {
            return Err(StatusCode::UNAUTHORIZED);
        }
    }

    Ok((Owner(public_key), bytes))
}
