//! The relay's request core: authentication, replay protection, grant checks, the
//! two-404 rule, pagination and the share rules, with no opinion about the host.
//!
//! A host builds a [`Relay`] from its storage and calls [`Relay::handle`] with
//! each request's head and body. It gets back a finished response, or, for
//! `GET /v0/events`, the identity to stream pokes to: a long-lived stream is the
//! one thing a request/response core cannot produce by itself.
//!
//! Nothing here may name axum, tokio, the filesystem or the system clock. A test
//! below holds the sources to that, and CI builds this module alone for wasm.

pub mod auth;
pub mod grants;
pub mod mailbox;
pub mod nonce;
pub mod pokes;
pub mod push;
pub mod routes;
pub mod share;
pub mod store;

use std::borrow::Cow;
use std::future::Future;
use std::sync::Arc;

use bytes::Bytes;
use http::{header, request::Parts, HeaderValue, Method, StatusCode};
use percent_encoding::percent_decode_str;

use grants::GrantStore;
use mailbox::MailboxStore;
use nonce::NonceStore;
use pokes::{PokeBus, PokeTransport};
use push::Push;
use share::ShareStore;
use store::BlobStore;

/// A finished response, body and all.
pub type Response = http::Response<Bytes>;

/// The host could not hand over the request body: it was over the host's limit
/// (which must be at least [`auth::MAX_BODY`]), or the connection failed.
#[derive(Debug)]
pub struct BodyError;

/// What the host does with a handled request.
pub enum Outcome {
    /// Send this.
    Respond(Response),
    /// Hold open a channel of pokes for this authenticated identity, over the
    /// host's [`PokeTransport`]. Subscribe before sending the response head, so
    /// that a poke racing the handshake is delivered.
    Events([u8; 32]),
}

/// The relay, as a host assembles it.
#[derive(Clone)]
pub struct Relay {
    pub store: Arc<dyn BlobStore>,
    pub grants: Arc<dyn GrantStore>,
    pub mailbox: Arc<dyn MailboxStore>,
    pub shares: Arc<dyn ShareStore>,
    /// Auth replay guard: remembers recently-seen request signatures within the
    /// freshness window and rejects a repeat (see [`nonce`]).
    pub nonces: Arc<dyn NonceStore>,
    /// Push-channel fan-out: payload-free pokes to an identity's open event
    /// streams. Lossy by design (see [`pokes`]).
    pub pokes: Arc<dyn PokeBus>,
    /// Whether those streams are server-sent events or WebSockets here.
    pub poke_transport: PokeTransport,
    /// Web Push, the second leg of the poke bus, reaching a phone whose app is
    /// closed. `None` when the operator supplied no VAPID key: push is optional,
    /// and its absence leaves every other endpoint untouched (the `/v0/push*`
    /// routes answer `503`). See [`push`].
    pub push: Option<Push>,
    /// How far a request's signed timestamp may differ from the relay's clock.
    pub max_skew_secs: u64,
    /// The most blob bodies one page may carry, at least 1, for a host that
    /// limits how often a request may read its storage. `usize::MAX` for none.
    pub max_page_bodies: usize,
    /// The web app's own origin (e.g. `https://app.example.com`), if this relay
    /// is paired with a known app deployment. When set, the landing page's QR
    /// encodes a device-link onboarding URL instead of just the relay's own
    /// address — see `web/src/routes/Onboard.svelte`. No trailing `/`.
    pub app_url: Option<String>,
    /// The current time in Unix seconds. The host's, because the standard
    /// library's clock panics on some of them.
    pub now: fn() -> u64,
}

impl Relay {
    /// Answer one request. `body` is awaited only if the route needs it and the
    /// auth headers have already passed the checks that do not.
    pub async fn handle(
        &self,
        parts: &Parts,
        body: impl Future<Output = Result<Bytes, BodyError>>,
    ) -> Outcome {
        let outcome = self
            .dispatch(parts, body)
            .await
            .unwrap_or_else(|status| Outcome::Respond(routes::empty(status)));
        match outcome {
            Outcome::Respond(resp) if parts.method == Method::HEAD => {
                Outcome::Respond(without_body(resp))
            }
            outcome => outcome,
        }
    }

    async fn dispatch(
        &self,
        parts: &Parts,
        body: impl Future<Output = Result<Bytes, BodyError>>,
    ) -> Result<Outcome, StatusCode> {
        let route = Route::parse(parts.uri.path()).ok_or(StatusCode::NOT_FOUND)?;
        let verb = match parts.method {
            // `HEAD` is a `GET` whose body `handle` drops.
            Method::GET | Method::HEAD => Some(Verb::Get),
            Method::PUT => Some(Verb::Put),
            Method::DELETE => Some(Verb::Delete),
            _ => None,
        };
        let Some(verb) = verb.filter(|verb| route.verbs().contains(verb)) else {
            // Behind authentication too, wherever the path itself is.
            let status = match route.is_public() {
                true => StatusCode::METHOD_NOT_ALLOWED,
                false => match auth::authenticate(self, parts, body).await {
                    Ok(_) => StatusCode::METHOD_NOT_ALLOWED,
                    Err(status) => status,
                },
            };
            return Ok(Outcome::Respond(wrong_method(&route, status)));
        };

        // The only routes that skip authentication.
        let public = match (&route, verb) {
            (Route::Landing, _) => Some(routes::landing(self, &parts.headers).await),
            (Route::Health, _) => Some(Ok(routes::health())),
            (Route::Info, _) => Some(routes::info()),
            // A doctor with the link fetches the sealed bundle by its bearer
            // token.
            (Route::Share(token), Verb::Get) => Some(match decode("token", token) {
                Ok(token) => routes::get_share(self, &token).await,
                Err(why) => Ok(routes::bad_request(why)),
            }),
            _ => None,
        };
        if let Some(resp) = public {
            return resp.map(Outcome::Respond);
        }

        let sockets = self.poke_transport == PokeTransport::WebSocket;
        if matches!(route, Route::Events) && sockets && is_socket_handshake(parts) {
            let owner = auth::authenticate_socket(self, parts).await?;
            return Ok(Outcome::Events(*owner.key()));
        }

        let (owner, body) = auth::authenticate(self, parts, body).await?;
        if let Route::Events = route {
            return Ok(match self.poke_transport {
                PokeTransport::EventStream => Outcome::Events(*owner.key()),
                PokeTransport::WebSocket => Outcome::Respond(upgrade_required()),
            });
        }
        // Decoded only now, so a malformed path from a stranger is a `401` like
        // everything else they send.
        let route = match route.decoded() {
            Ok(route) => route,
            Err(why) => return Ok(Outcome::Respond(routes::bad_request(why))),
        };
        self.authed(&route, verb, parts, &owner, body)
            .await
            .map(Outcome::Respond)
    }

    async fn authed(
        &self,
        route: &Route<'_>,
        verb: Verb,
        parts: &Parts,
        owner: &auth::Owner,
        body: Bytes,
    ) -> Result<Response, StatusCode> {
        use Verb::{Delete, Get, Put};

        let headers = &parts.headers;
        let query = parts.uri.query();
        match (route, verb) {
            (Route::Blobs, Get) => routes::list_blobs(self, owner, query).await,
            (Route::Blob(id), Put) => routes::put_blob(self, owner, id, body).await,
            (Route::Blob(id), Get) => routes::get_blob(self, owner, id, headers).await,
            (Route::Blob(id), Delete) => routes::delete_blob(self, owner, id).await,
            (Route::Grants, Get) => routes::list_grants(self, owner).await,
            (Route::Grant(grantee), Put) => routes::put_grant(self, owner, grantee, body).await,
            (Route::Grant(grantee), Delete) => routes::delete_grant(self, owner, grantee).await,
            (Route::Shared, Get) => routes::list_shared(self, owner).await,
            (Route::SharedBlobs(from), Get) => {
                routes::list_shared_blobs(self, owner, from, query).await
            }
            (Route::SharedBlob(from, id), Get) => {
                routes::get_shared_blob(self, owner, from, id, headers).await
            }
            (Route::SharedBlob(to, id), Put) => {
                routes::put_shared_blob(self, owner, to, id, body).await
            }
            (Route::Mailbox, Get) => routes::list_mailbox(self, owner).await,
            (Route::MailboxItem(id), Get) => routes::get_mailbox(self, owner, id).await,
            (Route::MailboxItem(id), Delete) => routes::delete_mailbox(self, owner, id).await,
            (Route::Deposit(recipient, id), Put) => {
                routes::put_mailbox(self, owner, recipient, id, body).await
            }
            (Route::Push, Put) => routes::put_push(self, owner, body).await,
            (Route::Push, Delete) => routes::delete_push(self, owner, body).await,
            (Route::PushKey, Get) => routes::get_vapid_key(self).await,
            (Route::Share(token), Put) => {
                routes::put_share(self, owner, token, headers, body).await
            }
            (Route::Share(token), Delete) => routes::delete_share(self, owner, token).await,
            (Route::Shares, Get) => routes::list_shares(self, owner).await,
            // `Route::verbs` admitted a pair with no handler.
            _ => Err(StatusCode::INTERNAL_SERVER_ERROR),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verb {
    Get,
    Put,
    Delete,
}

/// Every path the relay answers, with its variable segments.
#[derive(Clone, Debug)]
enum Route<'a> {
    Landing,
    Health,
    Info,
    Blobs,
    Blob(Cow<'a, str>),
    Grants,
    Grant(Cow<'a, str>),
    Shared,
    SharedBlobs(Cow<'a, str>),
    SharedBlob(Cow<'a, str>, Cow<'a, str>),
    Mailbox,
    MailboxItem(Cow<'a, str>),
    Deposit(Cow<'a, str>, Cow<'a, str>),
    Events,
    Push,
    PushKey,
    Share(Cow<'a, str>),
    Shares,
}

impl<'a> Route<'a> {
    /// Match a path as sent, still percent-encoded. A variable segment is never
    /// empty, so a trailing slash is a different, unknown path.
    fn parse(path: &'a str) -> Option<Self> {
        let segments: Vec<&str> = path.strip_prefix('/')?.split('/').collect();
        let var = |s: &'a str| (!s.is_empty()).then_some(Cow::Borrowed(s));
        Some(match segments[..] {
            [""] => Self::Landing,
            ["health"] => Self::Health,
            ["v0", "info"] => Self::Info,
            ["v0", "blobs"] => Self::Blobs,
            ["v0", "blobs", id] => Self::Blob(var(id)?),
            ["v0", "grants"] => Self::Grants,
            ["v0", "grants", grantee] => Self::Grant(var(grantee)?),
            ["v0", "shared"] => Self::Shared,
            ["v0", "shared", owner, "blobs"] => Self::SharedBlobs(var(owner)?),
            ["v0", "shared", owner, "blobs", id] => Self::SharedBlob(var(owner)?, var(id)?),
            ["v0", "mailbox"] => Self::Mailbox,
            ["v0", "mailbox", id] => Self::MailboxItem(var(id)?),
            ["v0", "mailbox", recipient, id] => Self::Deposit(var(recipient)?, var(id)?),
            ["v0", "events"] => Self::Events,
            ["v0", "push"] => Self::Push,
            ["v0", "push", "key"] => Self::PushKey,
            ["v0", "share", token] => Self::Share(var(token)?),
            ["v0", "shares"] => Self::Shares,
            _ => return None,
        })
    }

    /// The methods this path answers, in the order its `Allow` header lists them.
    fn verbs(&self) -> &'static [Verb] {
        use Verb::{Delete, Get, Put};
        match self {
            Self::Blob(_) => &[Put, Get, Delete],
            Self::Grant(_) | Self::Push => &[Put, Delete],
            Self::MailboxItem(_) => &[Get, Delete],
            Self::Deposit(..) => &[Put],
            Self::SharedBlob(..) => &[Get, Put],
            Self::Share(_) => &[Get, Put, Delete],
            _ => &[Get],
        }
    }

    /// Whether the whole path is unauthenticated. A share is not: only its `GET`
    /// is, so any other method on it is answered to a signer alone.
    fn is_public(&self) -> bool {
        matches!(self, Self::Landing | Self::Health | Self::Info)
    }

    /// Percent-decode the variable segments, or say which one is not UTF-8.
    fn decoded(self) -> Result<Self, String> {
        let owned = |key, s: Cow<'a, str>| decode(key, &s).map(Cow::Owned);
        Ok(match self {
            Self::Blob(id) => Self::Blob(owned("id", id)?),
            Self::Grant(g) => Self::Grant(owned("grantee", g)?),
            Self::SharedBlobs(o) => Self::SharedBlobs(owned("owner", o)?),
            Self::SharedBlob(o, id) => Self::SharedBlob(owned("owner", o)?, owned("id", id)?),
            Self::MailboxItem(id) => Self::MailboxItem(owned("id", id)?),
            Self::Deposit(r, id) => Self::Deposit(owned("recipient", r)?, owned("id", id)?),
            Self::Share(t) => Self::Share(owned("token", t)?),
            other => other,
        })
    }
}

fn decode(key: &str, segment: &str) -> Result<String, String> {
    percent_decode_str(segment)
        .decode_utf8()
        .map(Cow::into_owned)
        .map_err(|_| format!("Invalid URL: Invalid UTF-8 in `{key}`"))
}

fn is_socket_handshake(parts: &Parts) -> bool {
    parts.method == Method::GET
        && parts
            .headers
            .get(header::UPGRADE)
            .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"))
}

/// Tell a client that asked for an event stream to open a WebSocket instead.
fn upgrade_required() -> Response {
    let mut resp = routes::empty(StatusCode::UPGRADE_REQUIRED);
    resp.headers_mut()
        .insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    resp
}

/// Refuse a method the path does not answer, naming the ones it does.
fn wrong_method(route: &Route, status: StatusCode) -> Response {
    let allow: Vec<&str> = route
        .verbs()
        .iter()
        .map(|verb| match verb {
            Verb::Get => "GET,HEAD",
            Verb::Put => "PUT",
            Verb::Delete => "DELETE",
        })
        .collect();
    let mut resp = routes::empty(status);
    if let Ok(allow) = HeaderValue::from_str(&allow.join(",")) {
        resp.headers_mut().insert(header::ALLOW, allow);
    }
    resp
}

/// A `HEAD` answer: everything the `GET` would say, its length included, and no
/// body.
fn without_body(mut resp: Response) -> Response {
    let len = HeaderValue::from(resp.body().len());
    resp.headers_mut()
        .entry(header::CONTENT_LENGTH)
        .or_insert(len);
    *resp.body_mut() = Bytes::new();
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The guarantee in the module docs. The wasm build catches a dependency;
    /// this also catches what compiles there and only fails at run time.
    #[test]
    fn the_core_names_no_host() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src/core");
        let banned = [
            concat!("ax", "um::"),
            concat!("tok", "io::"),
            concat!("std::", "fs"),
            concat!("System", "Time"),
            concat!("Inst", "ant::"),
        ];
        let mut read = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_none_or(|e| e != "rs") {
                continue;
            }
            read += 1;
            let source = std::fs::read_to_string(&path).unwrap();
            // Tests run on a real host.
            let code = source.split("#[cfg(test)]").next().unwrap();
            for name in banned {
                assert!(!code.contains(name), "{} names {name}", path.display());
            }
        }
        assert_eq!(read, 10, "the core moved; point this test at it");
    }

    /// Every admitted method must reach a handler: the match in `authed` ends in
    /// a `500` for a pair it does not know.
    #[tokio::test]
    async fn every_admitted_method_has_a_handler() {
        let relay = test_relay();
        let owner = auth::Owner::for_test([1; 32]);
        for path in [
            "/v0/blobs",
            "/v0/blobs/a",
            "/v0/grants",
            "/v0/grants/a",
            "/v0/shared",
            "/v0/shared/a/blobs",
            "/v0/shared/a/blobs/b",
            "/v0/mailbox",
            "/v0/mailbox/a",
            "/v0/mailbox/a/b",
            "/v0/push",
            "/v0/push/key",
            "/v0/share/a",
            "/v0/shares",
        ] {
            let route = Route::parse(path).unwrap();
            for verb in route.verbs() {
                if matches!((&route, verb), (Route::Share(_), Verb::Get)) {
                    continue; // public, answered before `authed`
                }
                let (parts, ()) = http::Request::builder()
                    .uri(path)
                    .body(())
                    .unwrap()
                    .into_parts();
                let status = relay
                    .authed(&route, *verb, &parts, &owner, Bytes::new())
                    .await
                    .map_or_else(|status| status, |resp| resp.status());
                assert_ne!(status, StatusCode::INTERNAL_SERVER_ERROR, "{verb:?} {path}");
            }
        }
    }

    /// A stranger learns nothing from trying methods on a signed path.
    #[tokio::test]
    async fn a_wrong_method_is_refused_after_authentication() {
        for (path, status) in [
            ("/health", StatusCode::METHOD_NOT_ALLOWED),
            ("/v0/blobs/a", StatusCode::UNAUTHORIZED),
            ("/v0/share/a", StatusCode::UNAUTHORIZED),
        ] {
            let (parts, ()) = http::Request::builder()
                .method("POST")
                .uri(path)
                .body(())
                .unwrap()
                .into_parts();
            let body = async { Ok(Bytes::new()) };
            let Outcome::Respond(resp) = test_relay().handle(&parts, body).await else {
                panic!("{path} opened a stream");
            };
            assert_eq!(resp.status(), status, "{path}");
        }
    }

    const NOW: u64 = 1_800_000_000;

    /// What `GET /v0/events` presents, signed by `seed` at `timestamp`.
    fn events_auth(method: &str, timestamp: u64) -> [String; 3] {
        use svastha_core::{keys::Identity, relay as wire};
        let id = Identity::from_seed(b"alice");
        let auth = wire::AuthRequest::new(method, "/v0/events", b"", timestamp);
        [
            hex::encode(id.verifying_key().to_bytes()),
            timestamp.to_string(),
            hex::encode(wire::sign_request(&id, &auth)),
        ]
    }

    async fn events(transport: PokeTransport, headers: &[(&str, &str)]) -> Outcome {
        let relay = Relay {
            poke_transport: transport,
            ..test_relay()
        };
        let mut request = http::Request::builder().uri("/v0/events");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let (parts, ()) = request.body(()).unwrap().into_parts();
        relay.handle(&parts, async { Ok(Bytes::new()) }).await
    }

    fn status(outcome: Outcome) -> Option<StatusCode> {
        match outcome {
            Outcome::Respond(resp) => Some(resp.status()),
            Outcome::Events(_) => None,
        }
    }

    #[tokio::test]
    async fn a_socket_host_opens_a_signed_handshake() {
        let [key, at, sig] = events_auth("GET", NOW);
        let offer = format!("svastha.v0, svastha-auth.{key}.{at}.{sig}");
        let headers = [("upgrade", "WebSocket"), ("sec-websocket-protocol", &offer)];
        match events(PokeTransport::WebSocket, &headers).await {
            Outcome::Events(identity) => assert_eq!(hex::encode(identity), key),
            Outcome::Respond(resp) => panic!("refused with {}", resp.status()),
        }
        // The other transport does not take the credentials this way.
        let refused = status(events(PokeTransport::EventStream, &headers).await);
        assert_eq!(refused, Some(StatusCode::UNAUTHORIZED));
    }

    #[tokio::test]
    async fn a_socket_host_refuses_every_other_handshake() {
        let [key, at, sig] = events_auth("GET", NOW);
        let [_, old, old_sig] = events_auth("GET", NOW - 301);
        let [_, _, put_sig] = events_auth("PUT", NOW);
        let good = format!("svastha-auth.{key}.{at}.{sig}");
        let stranger = "11".repeat(32);
        for offer in [
            String::new(),
            "svastha.v0".into(),
            // Without the protocol there is nothing for the host to select.
            good.clone(),
            format!("svastha.v0, {good}.extra"),
            format!("svastha.v0, {good}, {good}"),
            format!("svastha.v0, svastha-auth.{key}.{at}"),
            format!("svastha.v0, svastha-auth.{stranger}.{at}.{sig}"),
            format!("svastha.v0, svastha-auth.{key}.{}.{sig}", NOW + 1),
            format!("svastha.v0, svastha-auth.{key}.{old}.{old_sig}"),
            format!("svastha.v0, svastha-auth.{key}.{at}.{put_sig}"),
        ] {
            let headers = [
                ("upgrade", "websocket"),
                ("sec-websocket-protocol", offer.as_str()),
            ];
            let refused = status(events(PokeTransport::WebSocket, &headers).await);
            assert_eq!(refused, Some(StatusCode::UNAUTHORIZED), "{offer:?}");
        }
    }

    /// How a client learns which transport to use, and only once it has signed.
    #[tokio::test]
    async fn a_socket_host_sends_an_event_stream_client_to_the_socket() {
        let [key, at, sig] = events_auth("GET", NOW);
        let headers = [
            ("svastha-public-key", key.as_str()),
            ("svastha-timestamp", &at),
            ("svastha-signature", &sig),
        ];
        let Outcome::Respond(resp) = events(PokeTransport::WebSocket, &headers).await else {
            panic!("opened a stream");
        };
        assert_eq!(resp.status(), StatusCode::UPGRADE_REQUIRED);
        assert_eq!(resp.headers()[header::UPGRADE], "websocket");

        let unsigned = status(events(PokeTransport::WebSocket, &[]).await);
        assert_eq!(unsigned, Some(StatusCode::UNAUTHORIZED));
    }

    #[test]
    fn a_path_matches_exactly_or_not_at_all() {
        for path in [
            "",
            "//",
            "/health/",
            "/v0",
            "/v0/blobs/",
            "/v0/blobs/a/b",
            "/v0/mailbox//a",
            "/v0/mailbox/a/",
            "/v0/push/other",
            "/v0/shared/a",
            "/v0/shared//blobs",
            "/V0/blobs",
            "/v0/%62lobs",
        ] {
            assert!(Route::parse(path).is_none(), "{path:?} matched");
        }
    }

    fn test_relay() -> Relay {
        use crate::{grants, mailbox, nonce, pokes, share, store};
        Relay {
            store: Arc::new(store::MemoryStore::new()),
            grants: Arc::new(grants::MemoryGrantStore::new()),
            mailbox: Arc::new(mailbox::MemoryMailboxStore::new()),
            shares: Arc::new(share::MemoryShareStore::new()),
            nonces: Arc::new(nonce::MemoryNonceStore::new()),
            pokes: Arc::new(pokes::PokeHub::new()),
            poke_transport: PokeTransport::EventStream,
            push: None,
            max_skew_secs: 300,
            max_page_bodies: usize::MAX,
            app_url: None,
            now: || NOW,
        }
    }
}
