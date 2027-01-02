//! Integration tests for grants (relay-level read authorization) and the
//! `/v0/shared/*` endpoints that read through them. Same in-process harness as
//! `blobs.rs`.

use std::sync::Arc;

use axum::http::StatusCode;
use svastha_core::keys::Identity;
use svastha_relay::app;
use svastha_relay::grants::{FsGrantStore, MemoryGrantStore};
use svastha_relay::mailbox::MemoryMailboxStore;
use svastha_relay::share::MemoryShareStore;
use svastha_relay::store::{FsStore, MemoryStore};
use tower::ServiceExt;

mod common;
use common::{body_bytes, now, router, signed, SKEW};

fn hex_pk(id: &Identity) -> String {
    hex::encode(id.verifying_key().to_bytes())
}

#[tokio::test]
async fn grant_lifecycle_and_idempotency() {
    let app = router();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");

    // Granting twice is a no-op success, not an error. Distinct timestamps
    // because the replay guard rejects a byte-identical re-send; a real client
    // re-grants later with a fresh timestamp, which is what `now() + i` models.
    for i in 0..2 {
        let put = app
            .clone()
            .oneshot(signed(
                &alice,
                "PUT",
                &format!("/v0/grants/{}", hex_pk(&bob)),
                b"",
                now() + i,
            ))
            .await
            .unwrap();
        assert_eq!(put.status(), StatusCode::NO_CONTENT);
    }

    let list = app
        .clone()
        .oneshot(signed(&alice, "GET", "/v0/grants", b"", now()))
        .await
        .unwrap();
    let json: serde_json::Value = serde_json::from_slice(&body_bytes(list).await).unwrap();
    assert_eq!(json["grantees"], serde_json::json!([hex_pk(&bob)]));

    let del = app
        .clone()
        .oneshot(signed(
            &alice,
            "DELETE",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(del.status(), StatusCode::NO_CONTENT);

    // Revoking an already-revoked (or never-granted) pair is 404. A fresh
    // timestamp so it is a distinct request, not a replay of `del` above.
    let del_again = app
        .oneshot(signed(
            &alice,
            "DELETE",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            b"",
            now() + 1,
        ))
        .await
        .unwrap();
    assert_eq!(del_again.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn malformed_grantee_hex_is_bad_request() {
    let alice = Identity::from_seed(b"alice");
    let resp = router()
        .oneshot(signed(&alice, "PUT", "/v0/grants/not-hex", b"", now()))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn uppercase_hex_is_rejected() {
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");
    let upper = hex_pk(&bob).to_uppercase();
    let resp = router()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{upper}"),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn shared_blobs_404_without_grant_then_works_then_404_after_revoke() {
    let app = router();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");
    let owner = hex_pk(&alice);

    let put_blob = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            "/v0/blobs/rec1",
            b"alice ciphertext",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(put_blob.status(), StatusCode::NO_CONTENT);

    // Bob has no grant from Alice yet: both the list and the blob 404 — the
    // same code as "nothing there", so Bob can't distinguish "not shared with
    // you" from "empty vault" by probing.
    let list_before = app
        .clone()
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs"),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(list_before.status(), StatusCode::NOT_FOUND);

    let get_before = app
        .clone()
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs/rec1"),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(get_before.status(), StatusCode::NOT_FOUND);

    let grant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    let list_after = app
        .clone()
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs"),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(list_after.status(), StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&body_bytes(list_after).await).unwrap();
    assert_eq!(json["ids"], serde_json::json!(["rec1"]));

    let get_after = app
        .clone()
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs/rec1"),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(get_after.status(), StatusCode::OK);
    assert_eq!(body_bytes(get_after).await, b"alice ciphertext");

    // Same 404 as before the grant — Bob is locked out again.
    let revoke = app
        .clone()
        .oneshot(signed(
            &alice,
            "DELETE",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(revoke.status(), StatusCode::NO_CONTENT);

    let get_revoked = app
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs/rec1"),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(get_revoked.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn shared_paths_reject_writes_with_405() {
    // The one write under /v0/shared/* is a PUT of a blob (see the write tests
    // below); everything else is refused by method.
    let app = router();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");
    let owner = hex_pk(&alice);

    for (method, path) in [
        ("PUT", format!("/v0/shared/{owner}/blobs")),
        ("DELETE", format!("/v0/shared/{owner}/blobs")),
        ("DELETE", format!("/v0/shared/{owner}/blobs/rec1")),
        ("PUT", "/v0/shared".to_string()),
    ] {
        let resp = app
            .clone()
            .oneshot(signed(&bob, method, &path, b"", now()))
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::METHOD_NOT_ALLOWED,
            "{method} {path}"
        );
    }
}

#[tokio::test]
async fn dual_direction_listing() {
    let app = router();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");
    let carol = Identity::from_seed(b"carol");

    for (owner, grantee) in [(&alice, &bob), (&alice, &carol), (&carol, &bob)] {
        let resp = app
            .clone()
            .oneshot(signed(
                owner,
                "PUT",
                &format!("/v0/grants/{}", hex_pk(grantee)),
                b"",
                now(),
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    }

    let alice_grantees = app
        .clone()
        .oneshot(signed(&alice, "GET", "/v0/grants", b"", now()))
        .await
        .unwrap();
    let json: serde_json::Value =
        serde_json::from_slice(&body_bytes(alice_grantees).await).unwrap();
    let mut grantees: Vec<String> = json["grantees"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    grantees.sort();
    let mut expected = vec![hex_pk(&bob), hex_pk(&carol)];
    expected.sort();
    assert_eq!(grantees, expected);

    let bob_shared = app
        .oneshot(signed(&bob, "GET", "/v0/shared", b"", now()))
        .await
        .unwrap();
    let json: serde_json::Value = serde_json::from_slice(&body_bytes(bob_shared).await).unwrap();
    let mut owners: Vec<String> = json["owners"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    owners.sort();
    let mut expected = vec![hex_pk(&alice), hex_pk(&carol)];
    expected.sort();
    assert_eq!(owners, expected);
}

/// Store `ev-1`, `att-1`, and `cur-1` under Alice, and return an app plus the
/// two identities — the fixture the scope tests share.
async fn alice_with_three_blobs() -> (axum::Router, Identity, Identity) {
    let app = router();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");
    for (i, id) in ["ev-1", "att-1", "cur-1"].iter().enumerate() {
        let put = app
            .clone()
            .oneshot(signed(
                &alice,
                "PUT",
                &format!("/v0/blobs/{id}"),
                b"sealed",
                now() + i as u64,
            ))
            .await
            .unwrap();
        assert_eq!(put.status(), StatusCode::NO_CONTENT);
    }
    (app, alice, bob)
}

async fn shared_ids(app: &axum::Router, caller: &Identity, owner: &str, ts: u64) -> Vec<String> {
    let resp = app
        .clone()
        .oneshot(signed(
            caller,
            "GET",
            &format!("/v0/shared/{owner}/blobs"),
            b"",
            ts,
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&body_bytes(resp).await).unwrap();
    let mut ids: Vec<String> = json["ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    ids.sort();
    ids
}

async fn shared_fetch_status(
    app: &axum::Router,
    caller: &Identity,
    owner: &str,
    id: &str,
    ts: u64,
) -> StatusCode {
    app.clone()
        .oneshot(signed(
            caller,
            "GET",
            &format!("/v0/shared/{owner}/blobs/{id}"),
            b"",
            ts,
        ))
        .await
        .unwrap()
        .status()
}

#[tokio::test]
async fn prefix_allowlist_scopes_listing_and_fetch() {
    let (app, alice, bob) = alice_with_three_blobs().await;
    let owner = hex_pk(&alice);

    let grant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            br#"{"prefixes":["ev-","att-"]}"#,
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    // The listing hides cur-1 entirely — Bob never learns it exists.
    assert_eq!(
        shared_ids(&app, &bob, &owner, now()).await,
        vec!["att-1".to_string(), "ev-1".to_string()]
    );

    // Admitted prefixes fetch; the excluded one 404s exactly like a missing
    // blob, so the excluded namespace is indistinguishable from an empty one.
    assert_eq!(
        shared_fetch_status(&app, &bob, &owner, "ev-1", now()).await,
        StatusCode::OK
    );
    assert_eq!(
        shared_fetch_status(&app, &bob, &owner, "att-1", now()).await,
        StatusCode::OK
    );
    assert_eq!(
        shared_fetch_status(&app, &bob, &owner, "cur-1", now()).await,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn expired_grant_behaves_as_no_grant() {
    let (app, alice, bob) = alice_with_three_blobs().await;
    let owner = hex_pk(&alice);
    let base = now();

    // A grant that expires one second before the request clock. Past expiry, it
    // must be indistinguishable from no grant at all: listing and fetch 404.
    let expired_body = format!(r#"{{"expires_at":{}}}"#, base - 1);
    let grant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            expired_body.as_bytes(),
            base,
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    let list = app
        .clone()
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs"),
            b"",
            base + 1,
        ))
        .await
        .unwrap();
    assert_eq!(list.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        shared_fetch_status(&app, &bob, &owner, "ev-1", base + 1).await,
        StatusCode::NOT_FOUND
    );

    let future_body = format!(r#"{{"expires_at":{}}}"#, base + 3600);
    let regrant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            future_body.as_bytes(),
            base + 2,
        ))
        .await
        .unwrap();
    assert_eq!(regrant.status(), StatusCode::NO_CONTENT);

    // No prefix scope, so all three blobs are visible before the expiry.
    assert_eq!(
        shared_ids(&app, &bob, &owner, base + 3).await,
        vec!["att-1".to_string(), "cur-1".to_string(), "ev-1".to_string()]
    );
    assert_eq!(
        shared_fetch_status(&app, &bob, &owner, "ev-1", base + 3).await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn legacy_unscoped_grant_reads_everything() {
    // An empty-body PUT is the legacy (pre-scoping) request shape: full read, no
    // expiry, unchanged behavior.
    let (app, alice, bob) = alice_with_three_blobs().await;
    let owner = hex_pk(&alice);

    let grant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    assert_eq!(
        shared_ids(&app, &bob, &owner, now()).await,
        vec!["att-1".to_string(), "cur-1".to_string(), "ev-1".to_string()]
    );
    for id in ["ev-1", "att-1", "cur-1"] {
        assert_eq!(
            shared_fetch_status(&app, &bob, &owner, id, now()).await,
            StatusCode::OK,
            "{id}"
        );
    }
}

#[tokio::test]
async fn upsert_rescopes_an_existing_grant() {
    let (app, alice, bob) = alice_with_three_blobs().await;
    let owner = hex_pk(&alice);
    let base = now();

    let full = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            b"",
            base,
        ))
        .await
        .unwrap();
    assert_eq!(full.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        shared_fetch_status(&app, &bob, &owner, "att-1", base + 1).await,
        StatusCode::OK
    );

    // Re-PUT the same grantee with a narrower scope (ev- only). The upsert
    // replaces the scope in place — att-1 is now invisible.
    let rescope = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            br#"{"prefixes":["ev-"]}"#,
            base + 2,
        ))
        .await
        .unwrap();
    assert_eq!(rescope.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        shared_ids(&app, &bob, &owner, base + 3).await,
        vec!["ev-1".to_string()]
    );
    assert_eq!(
        shared_fetch_status(&app, &bob, &owner, "att-1", base + 3).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        shared_fetch_status(&app, &bob, &owner, "ev-1", base + 3).await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn malformed_grant_body_is_bad_request() {
    let app = router();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");
    let resp = app
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            b"not json",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
}

// --- pagination composed with prefix scoping, on /v0/shared/{owner}/blobs ---

async fn shared_list_query(
    app: &axum::Router,
    caller: &Identity,
    owner: &str,
    query: &str,
    ts: u64,
) -> serde_json::Value {
    let resp = app
        .clone()
        .oneshot(signed(
            caller,
            "GET",
            &format!("/v0/shared/{owner}/blobs{query}"),
            b"",
            ts,
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK, "{query}");
    serde_json::from_slice(&body_bytes(resp).await).unwrap()
}

#[tokio::test]
async fn scoped_grantee_pages_through_only_admitted_ids() {
    let app = router();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");
    let owner = hex_pk(&alice);

    for (i, id) in ["ev-1", "ev-2", "ev-3", "ev-4", "ev-5", "cur-1"]
        .iter()
        .enumerate()
    {
        let put = app
            .clone()
            .oneshot(signed(
                &alice,
                "PUT",
                &format!("/v0/blobs/{id}"),
                b"x",
                now() + i as u64,
            ))
            .await
            .unwrap();
        assert_eq!(put.status(), StatusCode::NO_CONTENT);
    }
    let grant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            br#"{"prefixes":["ev-"]}"#,
            now() + 10,
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    // Walk two at a time: the cur- id must never surface, on any page.
    let mut walked = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let query = match &cursor {
            Some(c) => format!("?limit=2&cursor={c}"),
            None => "?limit=2".to_string(),
        };
        let json = shared_list_query(&app, &bob, &owner, &query, now() + 20).await;
        let page: Vec<String> = json["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        walked.extend(page);
        cursor = json["next"].as_str().map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }
    walked.sort();
    assert_eq!(
        walked,
        vec!["ev-1", "ev-2", "ev-3", "ev-4", "ev-5"],
        "the paginated walk never surfaces the out-of-scope cur- id"
    );
}

#[tokio::test]
async fn bogus_cursor_on_absent_or_expired_grant_answers_exactly_like_no_grant() {
    let (app, alice, bob) = alice_with_three_blobs().await;
    let owner = hex_pk(&alice);
    let base = now();

    // No grant at all: a bogus (nonsense, oversized-looking but under the cap)
    // cursor still answers plain 404, never a distinguishing 400 from cursor
    // parsing — the grant check runs before pagination is ever considered.
    let no_grant = app
        .clone()
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs?limit=5&cursor=not-a-real-id-zzz"),
            b"",
            base,
        ))
        .await
        .unwrap();
    assert_eq!(no_grant.status(), StatusCode::NOT_FOUND);

    // An expired grant behaves identically.
    let expired_body = format!(r#"{{"expires_at":{}}}"#, base - 1);
    let grant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            expired_body.as_bytes(),
            base,
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    let expired = app
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs?limit=5&cursor=not-a-real-id-zzz"),
            b"",
            base + 1,
        ))
        .await
        .unwrap();
    assert_eq!(expired.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn shared_include_body_respects_grant_scope() {
    // The batched form is evaluated after the scope filter, so a scoped
    // grantee's frames can only ever carry what its per-id fetches could.
    let (app, alice, bob) = alice_with_three_blobs().await;
    let owner = hex_pk(&alice);
    let base = now();

    let grant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            br#"{"prefixes":["ev-"]}"#,
            base,
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    let resp = app
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs?include=body"),
            b"",
            base + 1,
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get("content-type").unwrap(),
        "application/octet-stream"
    );
    assert!(
        resp.headers().get("svastha-next").is_none(),
        "one admitted id fits one page"
    );
    assert_eq!(
        common::parse_frames(&body_bytes(resp).await),
        vec![("ev-1".to_string(), b"sealed".to_vec())],
        "the out-of-scope att- and cur- blobs never reach the frames"
    );
}

#[tokio::test]
async fn include_body_on_absent_or_expired_grant_is_plain_404() {
    let (app, alice, bob) = alice_with_three_blobs().await;
    let owner = hex_pk(&alice);
    let base = now();

    // No grant: asking for bodies is the same bare 404 as asking for ids, so
    // the new parameter cannot tell "not shared with you" from "nothing here".
    let no_grant = app
        .clone()
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs?include=body&limit=5"),
            b"",
            base,
        ))
        .await
        .unwrap();
    assert_eq!(no_grant.status(), StatusCode::NOT_FOUND);

    let expired_body = format!(r#"{{"expires_at":{}}}"#, base - 1);
    let grant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            expired_body.as_bytes(),
            base,
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    let expired = app
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs?include=body&cursor=not-a-real-id-zzz"),
            b"",
            base + 1,
        ))
        .await
        .unwrap();
    assert_eq!(expired.status(), StatusCode::NOT_FOUND);
    assert!(
        body_bytes(expired).await.is_empty(),
        "a 404 carries no frames"
    );
}

#[tokio::test]
async fn shared_cur_blob_carries_an_etag_and_answers_304() {
    let (app, alice, bob) = alice_with_three_blobs().await;
    let owner = hex_pk(&alice);

    let grant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            br#"{"prefixes":["cur-"]}"#,
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    let get1 = app
        .clone()
        .oneshot(signed(
            &bob,
            "GET",
            &format!("/v0/shared/{owner}/blobs/cur-1"),
            b"",
            now() + 1,
        ))
        .await
        .unwrap();
    assert_eq!(get1.status(), StatusCode::OK);
    let etag = get1
        .headers()
        .get("etag")
        .expect("shared cur- GET carries an ETag")
        .to_str()
        .unwrap()
        .to_string();

    let auth = svastha_core::relay::AuthRequest::new(
        "GET",
        &format!("/v0/shared/{owner}/blobs/cur-1"),
        b"",
        now() + 2,
    );
    let signature = svastha_core::relay::sign_request(&bob, &auth);
    let req = axum::http::Request::builder()
        .method("GET")
        .uri(format!("/v0/shared/{owner}/blobs/cur-1"))
        .header(
            "svastha-public-key",
            hex::encode(bob.verifying_key().to_bytes()),
        )
        .header("svastha-timestamp", (now() + 2).to_string())
        .header("svastha-signature", hex::encode(signature))
        .header("if-none-match", &etag)
        .body(axum::body::Body::empty())
        .unwrap();

    let get2 = app.oneshot(req).await.unwrap();
    assert_eq!(get2.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(body_bytes(get2).await, Vec::<u8>::new());
}

#[tokio::test]
async fn fs_grant_store_persists_across_router_rebuild() {
    let dir = tempfile::tempdir().unwrap();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");

    let build = |dir: &std::path::Path| {
        app(
            Arc::new(MemoryStore::new()),
            Arc::new(FsGrantStore::new(dir).unwrap()),
            Arc::new(MemoryMailboxStore::new()),
            Arc::new(MemoryShareStore::new()),
            SKEW,
            None,
            None,
        )
    };

    let first = build(dir.path());
    let grant = first
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    let second = build(dir.path());
    let check = second
        .oneshot(signed(&alice, "GET", "/v0/grants", b"", now()))
        .await
        .unwrap();
    let json: serde_json::Value = serde_json::from_slice(&body_bytes(check).await).unwrap();
    assert_eq!(json["grantees"], serde_json::json!([hex_pk(&bob)]));
}

#[tokio::test]
async fn a_bad_on_disk_entry_never_stalls_an_unscoped_grantees_shared_walk() {
    // Same hazard as `blobs.rs`'s `a_bad_on_disk_entry_never_stalls_the_framed_walk`,
    // but through `/v0/shared/{owner}/blobs`: the id filter has to run in
    // `list_shared_blobs` too, not just the owner's own `list_blobs`, or a
    // grantee's walk over a pre-namespacing data directory truncates at
    // whatever legacy entry sorts first — before the grant's own prefix scope
    // even gets a say.
    let dir = tempfile::tempdir().unwrap();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");
    let owner_hex = hex_pk(&alice);
    let owner_dir = dir.path().join(&owner_hex);
    std::fs::create_dir_all(&owner_dir).unwrap();
    std::fs::write(owner_dir.join("\u{1}bad"), b"junk").unwrap();

    let app = app(
        Arc::new(FsStore::new(dir.path()).unwrap()),
        Arc::new(MemoryGrantStore::new()),
        Arc::new(MemoryMailboxStore::new()),
        Arc::new(MemoryShareStore::new()),
        SKEW,
        None,
        None,
    );

    for id in ["ev-1", "ev-2"] {
        let put = app
            .clone()
            .oneshot(signed(
                &alice,
                "PUT",
                &format!("/v0/blobs/{id}"),
                b"x",
                now(),
            ))
            .await
            .unwrap();
        assert_eq!(put.status(), StatusCode::NO_CONTENT);
    }
    let grant = app
        .clone()
        .oneshot(signed(
            &alice,
            "PUT",
            &format!("/v0/grants/{}", hex_pk(&bob)),
            b"",
            now(),
        ))
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::NO_CONTENT);

    let mut walked: Vec<String> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages: u64 = 0;
    loop {
        let query = match &cursor {
            Some(c) => format!("/v0/shared/{owner_hex}/blobs?include=body&limit=1&cursor={c}"),
            None => format!("/v0/shared/{owner_hex}/blobs?include=body&limit=1"),
        };
        let resp = app
            .clone()
            .oneshot(signed(&bob, "GET", &query, b"", now() + 10 + pages))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let next = resp
            .headers()
            .get("svastha-next")
            .map(|v| v.to_str().unwrap().to_string());
        let frames = common::parse_frames(&body_bytes(resp).await);
        walked.extend(frames.into_iter().map(|(id, _)| id));
        pages += 1;
        assert!(pages <= 5, "walk did not terminate");
        cursor = next;
        if cursor.is_none() {
            break;
        }
    }

    assert_eq!(
        walked,
        vec!["ev-1", "ev-2"],
        "the grantee's walk reaches both admitted ids despite the bad entry \
         sorting before them"
    );
}

// --- write-scoped grants ---

/// Send and return the status.
async fn send(app: &axum::Router, req: axum::http::Request<axum::body::Body>) -> StatusCode {
    app.clone().oneshot(req).await.unwrap().status()
}

async fn grant(app: &axum::Router, owner: &Identity, grantee: &Identity, terms: &str, at: u64) {
    let path = format!("/v0/grants/{}", hex_pk(grantee));
    let req = signed(owner, "PUT", &path, terms.as_bytes(), at);
    assert_eq!(send(app, req).await, StatusCode::NO_CONTENT);
}

async fn write(app: &axum::Router, by: &Identity, owner: &Identity, id: &str) -> StatusCode {
    let path = format!("/v0/shared/{}/blobs/{id}", hex_pk(owner));
    send(app, signed(by, "PUT", &path, id.as_bytes(), now())).await
}

async fn own_ids(app: &axum::Router, owner: &Identity) -> Vec<String> {
    let req = signed(owner, "GET", "/v0/blobs", b"", now());
    let resp = app.clone().oneshot(req).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&body_bytes(resp).await).unwrap();
    let mut ids: Vec<String> = serde_json::from_value(json["ids"].clone()).unwrap();
    ids.sort();
    ids
}

#[tokio::test]
async fn a_write_grant_stores_in_the_owners_vault_under_the_writers_own_prefix() {
    let app = router();
    let [alice, bob, cara] = [b"alice" as &[u8], b"bob", b"cara"].map(Identity::from_seed);
    grant(
        &app,
        &alice,
        &bob,
        r#"{"prefixes":["ev-","co-"],"write":true}"#,
        now(),
    )
    .await;
    grant(&app, &alice, &cara, r#"{"prefixes":["co-"]}"#, now()).await;

    let id = format!("co-{}-ev-1", hex_pk(&bob));
    assert_eq!(write(&app, &bob, &alice, &id).await, StatusCode::NO_CONTENT);
    assert_eq!(own_ids(&app, &alice).await, std::slice::from_ref(&id));
    assert!(
        own_ids(&app, &bob).await.is_empty(),
        "not in the writer's own vault"
    );

    // The owner reads it as one of their own, and so does anyone they let.
    for (reader, path) in [
        (&alice, format!("/v0/blobs/{id}")),
        (&cara, format!("/v0/shared/{}/blobs/{id}", hex_pk(&alice))),
    ] {
        let resp = app
            .clone()
            .oneshot(signed(reader, "GET", &path, b"", now()))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(body_bytes(resp).await, id.as_bytes());
    }
}

#[tokio::test]
async fn a_writer_cannot_touch_anything_outside_their_own_prefix() {
    let app = router();
    let [alice, bob, cara] = [b"alice" as &[u8], b"bob", b"cara"].map(Identity::from_seed);
    let terms = r#"{"prefixes":["ev-","co-"],"write":true}"#;
    grant(&app, &alice, &bob, terms, now()).await;
    grant(&app, &alice, &cara, terms, now()).await;
    let caras = format!("co-{}-ev-1", hex_pk(&cara));
    for id in ["ev-1", "role-1", "vault.key"] {
        let req = signed(&alice, "PUT", &format!("/v0/blobs/{id}"), b"alice", now());
        assert_eq!(send(&app, req).await, StatusCode::NO_CONTENT);
    }
    assert_eq!(
        write(&app, &cara, &alice, &caras).await,
        StatusCode::NO_CONTENT
    );
    let before = own_ids(&app, &alice).await;

    let bob_hex = hex_pk(&bob);
    for id in [
        "ev-1",
        "ev-2",
        "role-1",
        "vault.key",
        &caras,
        "co-",
        "co-ev-1",
        &format!("co-{bob_hex}"),
        &format!("co-{}-ev-1", bob_hex.to_uppercase()),
        &format!("ev-co-{bob_hex}-"),
    ] {
        assert_eq!(
            write(&app, &bob, &alice, id).await,
            StatusCode::FORBIDDEN,
            "{id}"
        );
    }
    assert_eq!(own_ids(&app, &alice).await, before);
    let resp = app
        .oneshot(signed(&alice, "GET", "/v0/blobs/ev-1", b"", now()))
        .await
        .unwrap();
    assert_eq!(body_bytes(resp).await, b"alice");
}

#[tokio::test]
async fn writing_needs_a_live_grant_that_says_so() {
    let app = router();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");
    let id = format!("co-{}-ev-1", hex_pk(&bob));

    assert_eq!(
        write(&app, &bob, &alice, &id).await,
        StatusCode::NOT_FOUND,
        "no grant"
    );
    // Neither the grant from before scopes nor any prefix list implies it.
    let terms = ["", "{}", r#"{"prefixes":["co-"]}"#, r#"{"write":false}"#];
    for (i, terms) in terms.iter().enumerate() {
        grant(&app, &alice, &bob, terms, now() + i as u64).await;
        let path = format!("/v0/shared/{}/blobs/{id}", hex_pk(&alice));
        let req = signed(&bob, "PUT", &path, b"x", now() + i as u64);
        assert_eq!(send(&app, req).await, StatusCode::FORBIDDEN, "{terms:?}");
    }

    let expired = format!(r#"{{"write":true,"expires_at":{}}}"#, now() - 1);
    grant(&app, &alice, &bob, &expired, now()).await;
    let path = format!("/v0/shared/{}/blobs/{id}", hex_pk(&alice));
    let req = signed(&bob, "PUT", &path, b"late", now());
    assert_eq!(send(&app, req).await, StatusCode::NOT_FOUND, "expired");

    grant(&app, &alice, &bob, r#"{"write":true}"#, now()).await;
    // Later than the first try: the replay guard refuses the same request twice.
    let req = signed(&bob, "PUT", &path, b"in time", now() + 10);
    assert_eq!(send(&app, req).await, StatusCode::NO_CONTENT);
    let req = signed(
        &alice,
        "DELETE",
        &format!("/v0/grants/{}", hex_pk(&bob)),
        b"",
        now(),
    );
    assert_eq!(send(&app, req).await, StatusCode::NO_CONTENT);
    let req = signed(&bob, "PUT", &path, b"after the revoke", now());
    assert_eq!(send(&app, req).await, StatusCode::NOT_FOUND, "revoked");
    assert_eq!(own_ids(&app, &alice).await, [id], "what was written stays");
}

#[tokio::test]
async fn a_co_managers_curation_revalidates_like_the_owners() {
    let app = router();
    let alice = Identity::from_seed(b"alice");
    let bob = Identity::from_seed(b"bob");
    grant(&app, &alice, &bob, r#"{"write":true}"#, now()).await;
    for (kind, tagged) in [("cur", true), ("ev", false)] {
        let id = format!("co-{}-{kind}-1", hex_pk(&bob));
        assert_eq!(write(&app, &bob, &alice, &id).await, StatusCode::NO_CONTENT);
        let path = format!("/v0/blobs/{id}");
        let resp = app
            .clone()
            .oneshot(signed(&alice, "GET", &path, b"", now()))
            .await
            .unwrap();
        assert_eq!(resp.headers().contains_key("etag"), tagged, "{kind}");
    }
}
