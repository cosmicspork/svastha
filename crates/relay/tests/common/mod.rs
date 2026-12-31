//! Shared test harness for the relay's integration tests: signed-request
//! building and a default in-memory router. Lives under `tests/common/` (not a
//! top-level `tests/*.rs` file) so Cargo treats it as a plain module, not its
//! own integration-test binary — each test file opts in with `mod common;`.

#![allow(dead_code)] // not every test file exercises every helper

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::{to_bytes, Body};
use axum::http::Request;
use hyper_util::{client::legacy::Client, rt::TokioExecutor};
use svastha_core::keys::Identity;
use svastha_core::relay::{sign_request, AuthRequest};
use svastha_relay::app;
use svastha_relay::grants::MemoryGrantStore;
use svastha_relay::mailbox::MemoryMailboxStore;
use svastha_relay::share::MemoryShareStore;
use svastha_relay::store::MemoryStore;
use tokio::sync::OnceCell;

pub const SKEW: u64 = 300;

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// A router over fresh in-memory stores (blobs, grants, mailbox) — the default
/// harness for tests that don't need to inspect a store directly or rebuild the
/// router over the same backing storage.
///
/// With `SVASTHA_TEST_RELAYS` set, a router onto a relay on the network instead,
/// so that another shell around the core can be held to the same tests: see
/// `crates/relay-worker/test/conformance.mjs`.
pub fn router() -> axum::Router {
    if let Ok(relays) = std::env::var("SVASTHA_TEST_RELAYS") {
        return remote(relays);
    }
    app(
        Arc::new(MemoryStore::new()),
        Arc::new(MemoryGrantStore::new()),
        Arc::new(MemoryMailboxStore::new()),
        Arc::new(MemoryShareStore::new()),
        SKEW,
        None,
        None,
    )
}

/// Forward every request to a fresh relay, which a POST to `relays` starts.
fn remote(relays: String) -> axum::Router {
    let client = Client::builder(TokioExecutor::new()).build_http::<Body>();
    let base = Arc::new(OnceCell::<String>::new());
    axum::Router::new().fallback(move |mut request: Request<Body>| async move {
        let start = || async {
            let request = Request::post(&relays).body(Body::empty()).unwrap();
            let answer = client.request(request).await.unwrap();
            let url = to_bytes(Body::new(answer.into_body()), 1024).await.unwrap();
            String::from_utf8(url.to_vec()).unwrap()
        };
        let base = base.get_or_init(start).await;
        *request.uri_mut() = format!("{base}{}", request.uri()).parse().unwrap();
        client.request(request).await.unwrap().map(Body::new)
    })
}

/// Build a request and attach the three signed-auth headers for `signer`.
pub fn signed(
    signer: &Identity,
    method: &str,
    path: &str,
    body: &[u8],
    timestamp: u64,
) -> Request<Body> {
    let auth = AuthRequest::new(method, path, body, timestamp);
    let signature = sign_request(signer, &auth);
    Request::builder()
        .method(method)
        .uri(path)
        .header(
            "svastha-public-key",
            hex::encode(signer.verifying_key().to_bytes()),
        )
        .header("svastha-timestamp", timestamp.to_string())
        .header("svastha-signature", hex::encode(signature))
        .body(Body::from(body.to_vec()))
        .unwrap()
}

pub async fn body_bytes(response: axum::response::Response) -> Vec<u8> {
    to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap()
        .to_vec()
}

/// Parse a framed `?include=body` listing page — `id_len u16 BE | id |
/// blob_len u32 BE | blob`, repeated — into `(id, blob)` pairs. Deliberately
/// strict about the tail: the frames must tile the body exactly, since a
/// trailing partial frame is precisely the corruption a client walking this
/// stream could otherwise mistake for the end of a page.
pub fn parse_frames(body: &[u8]) -> Vec<(String, Vec<u8>)> {
    let mut frames = Vec::new();
    let mut at = 0usize;
    while at < body.len() {
        assert!(at + 2 <= body.len(), "truncated id length");
        let id_len = u16::from_be_bytes([body[at], body[at + 1]]) as usize;
        at += 2;
        assert!(at + id_len <= body.len(), "truncated id");
        let id = String::from_utf8(body[at..at + id_len].to_vec()).unwrap();
        at += id_len;
        assert!(at + 4 <= body.len(), "truncated blob length");
        let blob_len =
            u32::from_be_bytes([body[at], body[at + 1], body[at + 2], body[at + 3]]) as usize;
        at += 4;
        assert!(at + blob_len <= body.len(), "truncated blob");
        frames.push((id, body[at..at + blob_len].to_vec()));
        at += blob_len;
    }
    assert_eq!(
        at,
        body.len(),
        "frames tile the body with no trailing bytes"
    );
    frames
}
