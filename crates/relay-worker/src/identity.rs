//! One Durable Object per identity, and the client the request core reaches it
//! through.
//!
//! An object handles one event at a time, so the replay guard's "seen before?"
//! has a single answer however many copies of a request arrive at once. It holds
//! the identity's grants, mailbox, push subscriptions and open poke sockets. A
//! grant sits in both its ends' objects, so each can list its own side.

use std::io;

use async_trait::async_trait;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use svastha_relay::core::{
    grants::{Grant, GrantStore},
    mailbox::MailboxStore,
    nonce::NonceStore,
    pokes::{Poke, PokeBus, SOCKET_PING, SOCKET_PONG},
    push::{PushStore, Subscription},
};
use worker::{
    durable_object,
    send::IntoSendFuture,
    wasm_bindgen::{self, JsValue},
    DurableObject, Env, Error, Method, ObjectNamespace, Request, RequestInit, Response, Result,
    SqlStorage, State, WebSocket, WebSocketIncomingMessage, WebSocketPair,
    WebSocketRequestResponsePair,
};

/// How long after pushing an identity further pushes to it are swallowed, so a
/// sync that writes a dozen blobs is one notification. As in the container.
const PUSH_COLLAPSE_SECS: u64 = 5;

/// How long an object waits before looking for something to forget.
const TIDY_AFTER_MS: i64 = 15 * 60 * 1000;

/// What a row is. The first part of its key.
mod kind {
    /// Someone this identity lets read its vault, with the grant's terms.
    pub const GRANTEE: &str = "grantee";
    /// Someone who lets this identity read theirs.
    pub const GRANTER: &str = "granter";
    pub const MAIL: &str = "mail";
    pub const PUSH: &str = "push";
    /// A request signature, with the second after which it may be forgotten.
    pub const NONCE: &str = "nonce";
    /// When this identity was last pushed.
    pub const PUSHED: &str = "pushed";
}

#[derive(Serialize, Deserialize)]
enum Op {
    Put {
        kind: String,
        row: Row,
    },
    Get {
        kind: String,
        id: String,
    },
    /// Every row of a kind, without the bodies.
    List {
        kind: String,
    },
    /// Answers whether there was one.
    Delete {
        kind: String,
        id: String,
    },
    /// Answers how many there were.
    Clear {
        kind: String,
    },
    /// Answers whether the signature is new.
    Remember {
        signature: String,
        expires_at: u64,
        now: u64,
    },
    Poke {
        event: String,
    },
    /// Answers whether a poke socket is open.
    Watched,
    /// The subscriptions to push to now, or none within the collapse window.
    ClaimPush {
        now: u64,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Row {
    id: String,
    data: String,
    #[serde(default)]
    body: String,
}

/// Where the worker sends an [`Op`], and where it opens a socket. The object is
/// reachable only through the binding, never from outside, and everything that
/// arrives has already been authenticated by the core.
const OP_URL: &str = "https://identity/op";
const SOCKET_URL: &str = "https://identity/socket";

#[durable_object]
pub struct IdentityObject {
    state: State,
    sql: SqlStorage,
}

impl DurableObject for IdentityObject {
    fn new(state: State, _env: Env) -> Self {
        // Answered by the runtime, so a client's keepalive does not wake this.
        if let Ok(pair) = WebSocketRequestResponsePair::new(SOCKET_PING, SOCKET_PONG) {
            state.set_websocket_auto_response(&pair);
        }
        let sql = state.storage().sql();
        Self { state, sql }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        if req.method() == Method::Get {
            let pair = WebSocketPair::new()?;
            self.state.accept_web_socket(&pair.server);
            return crate::socket_response(pair.client);
        }
        let op = req.json::<Op>().await?;
        // Sockets are not storage: poking somebody must not create any for them.
        if !matches!(op, Op::Poke { .. } | Op::Watched) {
            self.prepare().await?;
        }
        match op {
            Op::Put { kind, row } => {
                self.sql.exec(
                    "INSERT OR REPLACE INTO rows (kind, id, data, body) VALUES (?, ?, ?, ?)",
                    vec![kind.into(), row.id.into(), row.data.into(), row.body.into()],
                )?;
                Response::from_json(&())
            }
            Op::Get { kind, id } => {
                let query = "SELECT id, data, body FROM rows WHERE kind = ? AND id = ?";
                let rows: Vec<Row> = self
                    .sql
                    .exec(query, vec![kind.into(), id.into()])?
                    .to_array()?;
                Response::from_json(&rows.first())
            }
            Op::List { kind } => Response::from_json(&self.list(&kind)?),
            Op::Delete { kind, id } => {
                let query = "DELETE FROM rows WHERE kind = ? AND id = ? RETURNING id, data";
                let gone: Vec<Row> = self
                    .sql
                    .exec(query, vec![kind.into(), id.into()])?
                    .to_array()?;
                Response::from_json(&!gone.is_empty())
            }
            Op::Clear { kind } => {
                let query = "DELETE FROM rows WHERE kind = ? RETURNING id, data";
                let gone: Vec<Row> = self.sql.exec(query, vec![kind.into()])?.to_array()?;
                Response::from_json(&gone.len())
            }
            Op::Remember {
                signature,
                expires_at,
                now,
            } => {
                self.forget_nonces(now)?;
                let query = "INSERT OR IGNORE INTO rows (kind, id, data, body) \
                             VALUES (?, ?, ?, '') RETURNING id, data";
                let new: Vec<Row> = self
                    .sql
                    .exec(
                        query,
                        vec![
                            kind::NONCE.into(),
                            signature.into(),
                            expires_at.to_string().into(),
                        ],
                    )?
                    .to_array()?;
                Response::from_json(&!new.is_empty())
            }
            Op::Poke { event } => {
                for socket in self.state.get_websockets() {
                    // One that is closing is not worth failing the others for.
                    let _ = socket.send_with_str(&event);
                }
                Response::from_json(&())
            }
            Op::Watched => Response::from_json(&!self.state.get_websockets().is_empty()),
            Op::ClaimPush { now } => {
                let last = self.list(kind::PUSHED)?;
                let last = last.first().and_then(|row| row.data.parse::<u64>().ok());
                if last.is_some_and(|last| now < last + PUSH_COLLAPSE_SECS) {
                    return Response::from_json(&Vec::<Row>::new());
                }
                let subscriptions = self.list(kind::PUSH)?;
                if !subscriptions.is_empty() {
                    self.sql.exec(
                        "INSERT OR REPLACE INTO rows (kind, id, data, body) VALUES (?, '', ?, '')",
                        vec![kind::PUSHED.into(), now.to_string().into()],
                    )?;
                }
                Response::from_json(&subscriptions)
            }
        }
    }

    /// Drop lapsed signatures, and if nothing else is left, everything. Any
    /// stranger can sign a request, so an object that kept its empty tables would
    /// be a permanent cost for each key somebody made up.
    async fn alarm(&self) -> Result<Response> {
        self.forget_nonces(crate::now())?;
        let left: Vec<Row> = self
            .sql
            .exec(
                "SELECT id, data FROM rows WHERE kind != ? LIMIT 1",
                vec![kind::PUSHED.into()],
            )?
            .to_array()?;
        let storage = self.state.storage();
        if left.is_empty() {
            storage.delete_all().await?;
        } else if !self.list(kind::NONCE)?.is_empty() {
            storage.set_alarm(TIDY_AFTER_MS).await?;
        }
        Response::empty()
    }

    /// The runtime answers a keepalive, and nothing else means anything.
    async fn websocket_message(&self, _: WebSocket, _: WebSocketIncomingMessage) -> Result<()> {
        Ok(())
    }

    async fn websocket_close(&self, _: WebSocket, _: usize, _: String, _: bool) -> Result<()> {
        Ok(())
    }

    async fn websocket_error(&self, _: WebSocket, _: Error) -> Result<()> {
        Ok(())
    }
}

impl IdentityObject {
    /// Make the table if this object is new or was emptied, and see that a tidy
    /// is due.
    async fn prepare(&self) -> Result<()> {
        self.sql.exec(
            "CREATE TABLE IF NOT EXISTS rows (kind TEXT NOT NULL, id TEXT NOT NULL, \
             data TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (kind, id)) WITHOUT ROWID",
            None,
        )?;
        let storage = self.state.storage();
        if storage.get_alarm().await?.is_none() {
            storage.set_alarm(TIDY_AFTER_MS).await?;
        }
        Ok(())
    }

    fn list(&self, kind: &str) -> Result<Vec<Row>> {
        self.sql
            .exec(
                "SELECT id, data FROM rows WHERE kind = ? ORDER BY id",
                vec![kind.into()],
            )?
            .to_array()
    }

    fn forget_nonces(&self, now: u64) -> Result<()> {
        self.sql.exec(
            "DELETE FROM rows WHERE kind = ? AND CAST(data AS INTEGER) < CAST(? AS INTEGER)",
            vec![kind::NONCE.into(), now.to_string().into()],
        )?;
        Ok(())
    }
}

/// Every identity's object, as the request core's stores.
#[derive(Clone)]
pub struct Identities {
    objects: ObjectNamespace,
}

impl Identities {
    pub fn new(env: &Env) -> Result<Self> {
        Ok(Self {
            objects: env.durable_object("IDENTITIES")?,
        })
    }

    pub async fn open_socket(&self, identity: &[u8; 32]) -> Result<Response> {
        let request = Request::new(SOCKET_URL, Method::Get)?;
        request.headers().set("upgrade", "websocket")?;
        let object = self.objects.get_by_name(&hex::encode(identity))?;
        object.fetch_with_request(request).await
    }

    async fn ask<T: DeserializeOwned>(&self, identity: &[u8; 32], op: Op) -> io::Result<T> {
        let answer = async {
            let mut init = RequestInit::new();
            init.with_method(Method::Post)
                .with_body(Some(JsValue::from_str(&serde_json::to_string(&op)?)));
            let request = Request::new_with_init(OP_URL, &init)?;
            let object = self.objects.get_by_name(&hex::encode(identity))?;
            object.fetch_with_request(request).await?.json::<T>().await
        };
        answer
            .into_send()
            .await
            .map_err(|e: Error| io::Error::other(e.to_string()))
    }

    async fn put_row(&self, identity: &[u8; 32], kind: &str, row: Row) -> io::Result<()> {
        let kind = kind.into();
        self.ask(identity, Op::Put { kind, row }).await
    }

    async fn get_row(&self, identity: &[u8; 32], kind: &str, id: &str) -> io::Result<Option<Row>> {
        let (kind, id) = (kind.into(), id.into());
        self.ask(identity, Op::Get { kind, id }).await
    }

    async fn list_rows(&self, identity: &[u8; 32], kind: &str) -> io::Result<Vec<Row>> {
        self.ask(identity, Op::List { kind: kind.into() }).await
    }

    async fn delete_row(&self, identity: &[u8; 32], kind: &str, id: &str) -> io::Result<bool> {
        let (kind, id) = (kind.into(), id.into());
        self.ask(identity, Op::Delete { kind, id }).await
    }

    /// The subscriptions to push to now, which is none if it was just done.
    pub async fn claim_push(
        &self,
        identity: &[u8; 32],
        now: u64,
    ) -> io::Result<Vec<(String, Subscription)>> {
        subscriptions(self.ask(identity, Op::ClaimPush { now }).await?)
    }
}

fn key(hex_key: &str) -> io::Result<[u8; 32]> {
    let bytes = hex::decode(hex_key).map_err(io::Error::other)?;
    bytes
        .try_into()
        .map_err(|_| io::Error::other("a stored key has the wrong length"))
}

fn subscriptions(rows: Vec<Row>) -> io::Result<Vec<(String, Subscription)>> {
    rows.into_iter()
        .map(|row| Ok((row.id, serde_json::from_str(&row.data)?)))
        .collect()
}

#[async_trait]
impl GrantStore for Identities {
    /// The two halves cannot be written together, so the owner's, which decides
    /// what may be read, is written last here and removed first below. An
    /// interruption leaves the grantee listing a vault that answers `404`, never
    /// a vault readable without its owner's half.
    async fn put(&self, owner: &[u8; 32], grantee: &[u8; 32], grant: &Grant) -> io::Result<()> {
        let granter = Row {
            id: hex::encode(owner),
            ..Row::default()
        };
        self.put_row(grantee, kind::GRANTER, granter).await?;
        let terms = Row {
            id: hex::encode(grantee),
            data: serde_json::to_string(grant)?,
            ..Row::default()
        };
        self.put_row(owner, kind::GRANTEE, terms).await
    }

    async fn delete(&self, owner: &[u8; 32], grantee: &[u8; 32]) -> io::Result<bool> {
        let existed = self
            .delete_row(owner, kind::GRANTEE, &hex::encode(grantee))
            .await?;
        self.delete_row(grantee, kind::GRANTER, &hex::encode(owner))
            .await?;
        Ok(existed)
    }

    async fn grantees_of(&self, owner: &[u8; 32]) -> io::Result<Vec<[u8; 32]>> {
        let rows = self.list_rows(owner, kind::GRANTEE).await?;
        rows.iter().map(|row| key(&row.id)).collect()
    }

    async fn granters_to(&self, grantee: &[u8; 32]) -> io::Result<Vec<[u8; 32]>> {
        let rows = self.list_rows(grantee, kind::GRANTER).await?;
        rows.iter().map(|row| key(&row.id)).collect()
    }

    async fn get(&self, owner: &[u8; 32], grantee: &[u8; 32]) -> io::Result<Option<Grant>> {
        let row = self
            .get_row(owner, kind::GRANTEE, &hex::encode(grantee))
            .await?;
        Ok(match row {
            Some(row) => Some(serde_json::from_str(&row.data)?),
            None => None,
        })
    }
}

#[async_trait]
impl MailboxStore for Identities {
    async fn put(
        &self,
        recipient: &[u8; 32],
        id: &str,
        from: [u8; 32],
        blob: Vec<u8>,
    ) -> io::Result<()> {
        let row = Row {
            id: id.into(),
            data: hex::encode(from),
            body: hex::encode(blob),
        };
        self.put_row(recipient, kind::MAIL, row).await
    }

    async fn list(&self, recipient: &[u8; 32]) -> io::Result<Vec<(String, [u8; 32])>> {
        let rows = self.list_rows(recipient, kind::MAIL).await?;
        rows.into_iter()
            .map(|row| Ok((row.id, key(&row.data)?)))
            .collect()
    }

    async fn get(&self, recipient: &[u8; 32], id: &str) -> io::Result<Option<(Vec<u8>, [u8; 32])>> {
        let Some(row) = self.get_row(recipient, kind::MAIL, id).await? else {
            return Ok(None);
        };
        let blob = hex::decode(&row.body).map_err(io::Error::other)?;
        Ok(Some((blob, key(&row.data)?)))
    }

    async fn delete(&self, recipient: &[u8; 32], id: &str) -> io::Result<bool> {
        self.delete_row(recipient, kind::MAIL, id).await
    }
}

#[async_trait]
impl NonceStore for Identities {
    async fn check_and_remember(
        &self,
        signer: &[u8; 32],
        signature: &[u8; 64],
        expires_at: u64,
        now: u64,
    ) -> io::Result<bool> {
        let op = Op::Remember {
            signature: hex::encode(signature),
            expires_at,
            now,
        };
        self.ask(signer, op).await
    }
}

#[async_trait]
impl PokeBus for Identities {
    async fn poke(&self, identity: &[u8; 32], poke: Poke) {
        let event = poke.event_name().into();
        // Lossy by contract, and must not fail the write that poked.
        let _ = self.ask::<()>(identity, Op::Poke { event }).await;
    }

    async fn has_live_stream(&self, identity: &[u8; 32]) -> bool {
        self.ask(identity, Op::Watched).await.unwrap_or(false)
    }
}

#[async_trait]
impl PushStore for Identities {
    async fn put(&self, identity: &[u8; 32], sub_key: &str, sub: &Subscription) -> io::Result<()> {
        let row = Row {
            id: sub_key.into(),
            data: serde_json::to_string(sub)?,
            ..Row::default()
        };
        self.put_row(identity, kind::PUSH, row).await
    }

    async fn delete(&self, identity: &[u8; 32], sub_key: &str) -> io::Result<bool> {
        self.delete_row(identity, kind::PUSH, sub_key).await
    }

    async fn delete_all(&self, identity: &[u8; 32]) -> io::Result<usize> {
        let kind = kind::PUSH.into();
        self.ask(identity, Op::Clear { kind }).await
    }

    async fn list(&self, identity: &[u8; 32]) -> io::Result<Vec<(String, Subscription)>> {
        subscriptions(self.list_rows(identity, kind::PUSH).await?)
    }
}
