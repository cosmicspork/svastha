//! The relay's push channel: a payload-free "go pull" hint bus.
//!
//! Clients poll the pull path (blobs, mailbox) for correctness; this channel is
//! a pure optimization on top of it. A poke carries **no payload** — never a
//! blob id, count, owner, or any content — only which pull an interested client
//! might run. That keeps the push channel as zero-knowledge as the rest of the
//! relay: it reveals nothing the relay doesn't already route.
//!
//! It is also **lossy by design**. The pull path is the single source of truth,
//! so a dropped poke costs nothing — the client finds out on its next pull
//! regardless (on unlock, on a timer, on tab focus). There are no delivery
//! guarantees and no buffering of pokes for a disconnected client: a poke is
//! only ever delivered to a stream that is connected at the instant it fires.
//!
//! This is runtime state, not stored state: there is no filesystem variant,
//! because a poke is meaningless to a connection that no longer exists.

use async_trait::async_trait;

/// A single payload-free poke. The variant only selects which pull the client
/// runs; it names no content. The push channel may be lossy with zero
/// correctness impact, so this is advisory.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Poke {
    /// New or changed blobs in a vault the recipient can read — its own, or one
    /// it holds a grant on. "Check your blobs."
    Blobs,
    /// A new item was deposited in the recipient's mailbox. "Check your mailbox."
    Mailbox,
}

impl Poke {
    /// The SSE `event:` field name for this poke. A routing hint the client uses
    /// to pick which pull to run — deliberately not content.
    pub fn event_name(self) -> &'static str {
        match self {
            Poke::Blobs => "blobs",
            Poke::Mailbox => "mailbox",
        }
    }
}

/// The subprotocol a poke socket speaks, and the one the host selects when it
/// accepts the handshake.
pub const SOCKET_PROTOCOL: &str = "svastha.v0";
/// A client's keepalive on a poke socket, and the host's answer to it. The client
/// asks, so that a host can answer without waking whatever holds the socket.
pub const SOCKET_PING: &str = "ping";
pub const SOCKET_PONG: &str = "pong";

/// How this host carries pokes. The routes, the authentication and the pokes are
/// the same either way.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PokeTransport {
    /// `GET /v0/events` answers with a server-sent event stream.
    EventStream,
    /// `GET /v0/events` must be a WebSocket handshake, and anything else is told
    /// so with a `426`. For a host where an open response is billed for as long as
    /// it lasts, and only a socket can sleep.
    WebSocket,
}

/// Fan-out of pokes to an identity's currently-open event streams.
#[async_trait]
pub trait PokeBus: Send + Sync {
    /// Poke an identity's open streams, best-effort. A no-op if nobody is
    /// listening, and never fails the write that poked.
    async fn poke(&self, identity: &[u8; 32], poke: Poke);
    /// Whether the identity currently holds at least one live stream, which makes
    /// a Web Push to it redundant.
    async fn has_live_stream(&self, identity: &[u8; 32]) -> bool;
}
