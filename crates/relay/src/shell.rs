//! The container shell: axum in front of the request core.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    Router,
};
use tokio_stream::{wrappers::BroadcastStream, Stream, StreamExt};
use tower_http::cors::CorsLayer;

use crate::core::{auth::MAX_BODY, pokes::PokeTransport, push::Push, BodyError, Outcome, Relay};
use crate::grants::GrantStore;
use crate::mailbox::MailboxStore;
use crate::nonce::MemoryNonceStore;
use crate::pokes::PokeHub;
use crate::push::PushService;
use crate::share::ShareStore;
use crate::store::BlobStore;

/// SSE heartbeat interval. A comment line every this often keeps the long-lived
/// stream from being idled out by an intermediary — load balancers and reverse
/// proxies commonly close a connection after ~60s of silence, so a keepalive
/// comfortably inside that closes the gap. Operators terminating TLS in front of
/// the relay should set the proxy read/idle timeout above this interval (see the
/// relay README). Heartbeats are payload-free comments, never content.
const SSE_HEARTBEAT: Duration = Duration::from_secs(30);

/// The core, plus the hub its event streams subscribe to.
#[derive(Clone)]
struct Shell {
    relay: Relay,
    hub: Arc<PokeHub>,
}

/// Build the relay router. `max_skew_secs` is how far a request's signed
/// timestamp may differ from the relay's clock (replay window). `app_url` is
/// the optional paired web app origin described on [`Relay::app_url`].
pub fn app(
    store: Arc<dyn BlobStore>,
    grants: Arc<dyn GrantStore>,
    mailbox: Arc<dyn MailboxStore>,
    shares: Arc<dyn ShareStore>,
    max_skew_secs: u64,
    app_url: Option<String>,
    push: Option<Arc<PushService>>,
) -> Router {
    // Runtime-only state, so there is no backend to pass in: a poke is
    // meaningless to a closed connection, and the nonce window is deliberately
    // cleared by a restart (see `core::nonce`).
    let hub = Arc::new(PokeHub::new());
    let relay = Relay {
        store,
        grants,
        mailbox,
        shares,
        nonces: Arc::new(MemoryNonceStore::new()),
        pokes: hub.clone(),
        poke_transport: PokeTransport::EventStream,
        push: push.map(|service| Push {
            store: service.store().clone(),
            sender: service,
        }),
        max_skew_secs,
        max_page_bodies: usize::MAX,
        app_url,
        now: now_unix,
    };

    // The core matches paths itself, so every request goes to it.
    Router::new()
        .fallback(handle)
        .with_state(Shell { relay, hub })
        // Outermost, so even rejections (401) carry CORS headers and the browser
        // can read them. Any origin is safe: auth is a per-request signature with
        // no cookies, so a hostile origin gains nothing. The max-age lets the
        // browser cache preflights per URL, so the app's custom svastha-* headers
        // don't cost an OPTIONS round trip on every repeat write.
        .layer(CorsLayer::permissive().max_age(Duration::from_secs(3600)))
}

async fn handle(State(shell): State<Shell>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let body = async { to_bytes(body, MAX_BODY).await.map_err(|_| BodyError) };
    match shell.relay.handle(&parts, body).await {
        Outcome::Respond(resp) => resp.map(Body::from),
        Outcome::Events(identity) => events(&shell.hub, &identity).into_response(),
    }
}

/// Long-lived `text/event-stream` of payload-free pokes for the authenticated
/// caller. Each poke is a "go pull" hint — an SSE `event:` naming which pull to
/// run (`blobs` or `mailbox`), never a blob id, count, owner, or any content.
/// The pull path stays the single source of truth, so this channel is lossy by
/// design: a client that misses a poke (disconnected, or lagging past the
/// buffer) simply finds the change on its next pull, at no correctness cost.
///
/// Subscription happens here, before the response is returned, so a poke that
/// races the connection handshake is delivered rather than lost between them.
fn events(
    hub: &PokeHub,
    identity: &[u8; 32],
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let stream = BroadcastStream::new(hub.subscribe(identity)).map(|result| {
        let event = match result {
            Ok(poke) => Event::default().event(poke.event_name()),
            // The stream fell behind and dropped pokes (past the channel
            // buffer). Lossy by design: emit one generic "pull everything" hint
            // rather than name a class, and the full pull reconciles regardless.
            Err(_) => Event::default().event("sync"),
        };
        // A single non-informative data byte so the event dispatches in a strict
        // SSE parser (an event with an empty data buffer is not dispatched); the
        // routing hint rides the event name, never the data.
        Ok(event.data("1"))
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(SSE_HEARTBEAT))
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
