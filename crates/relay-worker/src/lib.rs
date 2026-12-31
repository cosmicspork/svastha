//! The relay as a Cloudflare Worker: a second shell around
//! [`svastha_relay::core`], beside the container.
//!
//! Blobs and share bundles live in R2 ([`bucket`]). Everything that needs one
//! place to agree on (grants, mailbox, replay guard, push subscriptions, open
//! poke sockets) lives in a Durable Object per identity ([`identity`]). What the
//! relay may answer is decided in the core, the same as for the container.

mod bucket;
mod identity;
mod webpush;

use std::io;
use std::sync::Arc;

use bytes::Bytes;
use futures_util::StreamExt;
use svastha_relay::core::{
    auth::MAX_BODY,
    pokes::{PokeTransport, SOCKET_PROTOCOL},
    push::Push,
    routes::SHARE_TOMBSTONE_MAX_AGE_SECS,
    share::ShareStore,
    BodyError, Outcome, Relay,
};
use worker::{
    console_error, event, Context, Date, Env, Method, Request, Response, ResponseBuilder, Result,
    ScheduleContext, ScheduledEvent,
};

use bucket::BucketStore;
use identity::Identities;
use webpush::{Vapid, WebPush};

/// How far a request's signed timestamp may differ from the clock here. The
/// container's default.
const MAX_SKEW_SECS: u64 = 300;

/// Each body is a storage operation, and the free plan allows 1,000 of those a
/// request. Half leaves room for the listing and the authentication.
const MAX_PAGE_BODIES: usize = 500;

#[event(fetch)]
async fn fetch(mut request: Request, env: Env, ctx: Context) -> Result<Response> {
    // Every OPTIONS is a preflight, as it is for the container.
    if request.method() == Method::Options {
        return with_cors(Response::empty()?);
    }
    let parts = match head(&request) {
        Ok(parts) => parts,
        Err(_) => return with_cors(Response::empty()?.with_status(400)),
    };
    let identities = Identities::new(&env)?;
    let relay = relay(&env, ctx, &identities)?;
    let outcome = relay.handle(&parts, read_body(&mut request)).await;
    match outcome {
        Outcome::Respond(resp) => with_cors(respond(resp)?),
        // The object accepts the socket before this returns, so a poke racing the
        // handshake is delivered. A handshake answer is not readable by script,
        // so it needs no CORS headers.
        Outcome::Events(identity) => identities.open_socket(&identity).await,
    }
}

/// The container sweeps its shares when it starts. This never starts, so a
/// schedule does it.
#[event(scheduled)]
async fn scheduled(_event: ScheduledEvent, env: Env, _ctx: ScheduleContext) {
    let swept = async {
        let store = BucketStore::new(&env).map_err(io::Error::other)?;
        store.sweep(now(), SHARE_TOMBSTONE_MAX_AGE_SECS).await
    };
    if let Err(e) = swept.await {
        console_error!("share sweep failed: {e}");
    }
}

fn relay(env: &Env, ctx: Context, identities: &Identities) -> Result<Relay> {
    // Per request, because the bucket remembers sizes for the length of one.
    let bucket = Arc::new(BucketStore::new(env)?);
    let identities = Arc::new(identities.clone());
    let push = Vapid::from_env(env)?.map(|vapid| Push {
        store: identities.clone(),
        sender: Arc::new(WebPush::new(vapid, identities.clone(), ctx)),
    });
    Ok(Relay {
        store: bucket.clone(),
        shares: bucket,
        grants: identities.clone(),
        mailbox: identities.clone(),
        nonces: identities.clone(),
        pokes: identities,
        poke_transport: PokeTransport::WebSocket,
        push,
        max_skew_secs: MAX_SKEW_SECS,
        max_page_bodies: MAX_PAGE_BODIES,
        app_url: var(env, "SVASTHA_APP_URL").map(|url| url.trim_end_matches('/').to_string()),
        now,
    })
}

/// A setting, whether it was deployed as a variable or a secret.
fn var(env: &Env, name: &str) -> Option<String> {
    let value = env.var(name).ok()?.to_string();
    (!value.is_empty()).then_some(value)
}

fn now() -> u64 {
    Date::now().as_millis() / 1000
}

/// The request head as the core reads it. The path and query stay as sent,
/// because the caller signed them.
fn head(request: &Request) -> std::result::Result<http::request::Parts, http::Error> {
    let mut head = http::Request::builder()
        .method(request.method().to_string().as_str())
        .uri(request.inner().url());
    for (name, value) in request.headers() {
        head = head.header(name, value);
    }
    Ok(head.body(())?.into_parts().0)
}

/// Read the body, giving up as soon as it is over the limit.
async fn read_body(request: &mut Request) -> std::result::Result<Bytes, BodyError> {
    if request.inner().body().is_none() {
        return Ok(Bytes::new());
    }
    let mut stream = request.stream().map_err(|_| BodyError)?;
    let mut body = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| BodyError)?;
        if body.len() + chunk.len() > MAX_BODY {
            return Err(BodyError);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body.into())
}

fn respond(resp: svastha_relay::core::Response) -> Result<Response> {
    let (parts, body) = resp.into_parts();
    let mut builder = ResponseBuilder::new().with_status(parts.status.as_u16());
    for (name, value) in &parts.headers {
        let value = value.to_str().map_err(|e| e.to_string())?;
        builder = builder.with_header(name.as_str(), value)?;
    }
    match body.is_empty() {
        // Some statuses (204, 304) refuse even an empty body.
        true => Ok(builder.empty()),
        false => Ok(builder.fixed(body.to_vec())),
    }
}

/// The container's permissive CORS. Any origin is safe: auth is a signature on
/// each request, with no cookies for a hostile page to borrow.
fn with_cors(mut resp: Response) -> Result<Response> {
    let headers = resp.headers_mut();
    for name in ["origin", "methods", "headers"] {
        headers.set(&format!("access-control-allow-{name}"), "*")?;
    }
    headers.set("access-control-expose-headers", "*")?;
    headers.set("access-control-max-age", "3600")?;
    Ok(resp)
}

/// The answer to an accepted handshake. It selects the protocol and, by naming
/// only that one, never echoes the credentials offered beside it.
fn socket_response(socket: worker::WebSocket) -> Result<Response> {
    let mut resp = Response::from_websocket(socket)?;
    resp.headers_mut()
        .set("sec-websocket-protocol", SOCKET_PROTOCOL)?;
    Ok(resp)
}
