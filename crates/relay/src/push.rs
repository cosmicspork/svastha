//! The container shell's half of Web Push: the in-memory and filesystem
//! [`PushStore`]s, and [`PushService`], the VAPID-signed `web-push` client behind
//! [`PushSender`]. What a push may carry, and when one is sent, is decided in
//! [`crate::core::push`] and the request core.

use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use tempfile::NamedTempFile;
use web_push::{
    ContentEncoding, IsahcWebPushClient, SubscriptionInfo, VapidSignatureBuilder, WebPushClient,
    WebPushError, WebPushMessageBuilder,
};

pub use crate::core::push::*;

/// How long after pushing an identity the relay swallows further pushes to it.
///
/// A single sync often writes a burst of blobs (many `ev-`/`att-` puts in a
/// row), and each one pokes. Without a collapse window that burst would be a
/// dozen buzzes on the phone for one logical event. Debouncing per identity — at
/// most one push per identity per window, no matter how many blobs the burst
/// touched — turns the burst into one notification.
///
/// The trade-off is latency vs. spam: a longer window collapses more
/// aggressively but delays the *next* genuinely-separate notification by up to
/// this long. A few seconds is comfortably longer than a sync burst yet short
/// enough that a later, unrelated change still feels prompt. The **SSE** stream
/// is unaffected — it stays real-time; only Web Push is debounced, because only
/// Web Push costs the user a lock-screen interruption.
const COLLAPSE_WINDOW: Duration = Duration::from_secs(5);

type Identities = HashMap<[u8; 32], HashMap<String, Subscription>>;

/// In-memory subscription store. Loses everything on restart — fine for tests and
/// an ephemeral relay; a subscription simply re-registers on the client's next
/// unlock. Never errors.
#[derive(Default)]
pub struct MemoryPushStore {
    identities: Mutex<Identities>,
}

impl MemoryPushStore {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl PushStore for MemoryPushStore {
    async fn put(&self, identity: &[u8; 32], sub_key: &str, sub: &Subscription) -> io::Result<()> {
        self.identities
            .lock()
            .unwrap()
            .entry(*identity)
            .or_default()
            .insert(sub_key.to_string(), sub.clone());
        Ok(())
    }

    async fn delete(&self, identity: &[u8; 32], sub_key: &str) -> io::Result<bool> {
        Ok(self
            .identities
            .lock()
            .unwrap()
            .get_mut(identity)
            .is_some_and(|subs| subs.remove(sub_key).is_some()))
    }

    async fn delete_all(&self, identity: &[u8; 32]) -> io::Result<usize> {
        Ok(self
            .identities
            .lock()
            .unwrap()
            .remove(identity)
            .map(|subs| subs.len())
            .unwrap_or(0))
    }

    async fn list(&self, identity: &[u8; 32]) -> io::Result<Vec<(String, Subscription)>> {
        Ok(self
            .identities
            .lock()
            .unwrap()
            .get(identity)
            .map(|subs| subs.iter().map(|(k, s)| (k.clone(), s.clone())).collect())
            .unwrap_or_default())
    }
}

/// Durable filesystem subscription store. Each subscription is a small JSON file
/// at `{root}/push/{hex(identity)}/{sub_key}`; writes are atomic (stage in a
/// sibling `.tmp` dir, then rename), the same pattern as [`crate::store::FsStore`].
/// `hex(identity)` is 64 hex chars and `sub_key` is a 64-hex-char SHA-256, so
/// neither can escape `root`.
pub struct FsPushStore {
    root: PathBuf,
    tmp: PathBuf,
}

impl FsPushStore {
    pub fn new(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref().join("push");
        let tmp = root.join(".tmp");
        fs::create_dir_all(&tmp)?;
        Ok(Self { root, tmp })
    }

    fn identity_dir(&self, identity: &[u8; 32]) -> PathBuf {
        self.root.join(hex::encode(identity))
    }
}

#[async_trait]
impl PushStore for FsPushStore {
    async fn put(&self, identity: &[u8; 32], sub_key: &str, sub: &Subscription) -> io::Result<()> {
        let dir = self.identity_dir(identity);
        fs::create_dir_all(&dir)?;
        let encoded = serde_json::to_vec(sub).map_err(io::Error::other)?;
        let mut tmp = NamedTempFile::new_in(&self.tmp)?;
        tmp.write_all(&encoded)?;
        tmp.flush()?;
        tmp.persist(dir.join(sub_key)).map_err(|e| e.error)?;
        Ok(())
    }

    async fn delete(&self, identity: &[u8; 32], sub_key: &str) -> io::Result<bool> {
        match fs::remove_file(self.identity_dir(identity).join(sub_key)) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    async fn delete_all(&self, identity: &[u8; 32]) -> io::Result<usize> {
        let dir = self.identity_dir(identity);
        let count = match fs::read_dir(&dir) {
            Ok(entries) => entries.count(),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(e) => return Err(e),
        };
        match fs::remove_dir_all(&dir) {
            Ok(()) => Ok(count),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
            Err(e) => Err(e),
        }
    }

    async fn list(&self, identity: &[u8; 32]) -> io::Result<Vec<(String, Subscription)>> {
        let entries = match fs::read_dir(self.identity_dir(identity)) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut out = Vec::new();
        for entry in entries {
            let entry = entry?;
            let key = entry.file_name().to_string_lossy().into_owned();
            match fs::read(entry.path()) {
                Ok(bytes) => {
                    if let Ok(sub) = serde_json::from_slice::<Subscription>(&bytes) {
                        out.push((key, sub));
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        Ok(out)
    }
}

/// The operator-supplied VAPID keypair and subject, held so the relay can
/// authenticate itself to the push services. The private key never leaves the
/// relay; the public key is handed to clients (via `GET /v0/push/key`) as the
/// `applicationServerKey` they subscribe with. Both are base64url as the
/// `web-push` crate and the browser both expect.
#[derive(Clone)]
pub struct Vapid {
    /// VAPID `sub` claim: a `mailto:` or `https:` contact the push service can
    /// reach the operator at. Operator-supplied — never a hardcoded host.
    pub subject: String,
    /// Public key (base64url), exposed to clients as `applicationServerKey`.
    pub public_key: String,
    /// Private key (base64url), used only to sign the VAPID JWT. Never exposed.
    pub private_key: String,
}

/// The push transport: the operator's VAPID keys, the subscription store, and a
/// per-identity collapse-window clock. Present only when push is configured (see
/// the module docs); its absence turns the feature off cleanly.
pub struct PushService {
    vapid: Arc<Vapid>,
    store: Arc<dyn PushStore>,
    /// Last time each identity was pushed, for the collapse window. Bounded by
    /// pruning entries older than [`COLLAPSE_WINDOW`] on every access, so it
    /// holds at most the identities pushed within one window.
    collapse: Mutex<HashMap<[u8; 32], Instant>>,
}

impl PushService {
    pub fn new(vapid: Vapid, store: Arc<dyn PushStore>) -> Self {
        Self {
            vapid: Arc::new(vapid),
            store,
            collapse: Mutex::new(HashMap::new()),
        }
    }

    /// The subscription store, for the `/v0/push*` handlers.
    pub fn store(&self) -> &Arc<dyn PushStore> {
        &self.store
    }
}

#[async_trait]
impl PushSender for PushService {
    fn public_key(&self) -> &str {
        &self.vapid.public_key
    }

    /// Returns immediately: the actual sends are spawned, so a slow or
    /// unreachable push service never blocks the blob/mailbox write that poked.
    /// At most one push per identity per [`COLLAPSE_WINDOW`], so a sync burst is
    /// one notification, not a dozen.
    async fn notify(&self, identity: &[u8; 32]) {
        {
            let now = Instant::now();
            let mut collapse = self.collapse.lock().unwrap();
            collapse.retain(|_, last| now.duration_since(*last) < COLLAPSE_WINDOW);
            if collapse.contains_key(identity) {
                // Pushed within the window already: this poke collapses into it.
                return;
            }
            collapse.insert(*identity, now);
        }
        // Off the hot path: the send is network I/O to an external push service.
        tokio::spawn(fan_out(
            Arc::clone(&self.vapid),
            Arc::clone(&self.store),
            *identity,
        ));
    }
}

/// Send the payload-free marker to each of `identity`'s subscriptions,
/// pruning any the push service reports permanently gone. Transient failures
/// are logged and left in place — the next poke retries, and the pull path is
/// authoritative regardless.
async fn fan_out(vapid: Arc<Vapid>, store: Arc<dyn PushStore>, identity: [u8; 32]) {
    let subs = match store.list(&identity).await {
        Ok(subs) => subs,
        Err(e) => {
            tracing::warn!(error = %e, "push: listing subscriptions failed");
            return;
        }
    };
    if subs.is_empty() {
        return;
    }
    let client = match IsahcWebPushClient::new() {
        Ok(client) => client,
        Err(e) => {
            tracing::warn!(error = %e, "push: web-push client init failed");
            return;
        }
    };
    for (sub_key, sub) in subs {
        match send_one(&client, &vapid, &sub).await {
            Ok(()) => {}
            Err(e) => {
                // A subscription the push service says is gone or invalid is
                // dead — the browser unsubscribed or the endpoint expired.
                // Prune it so the relay stops trying (and the store doesn't
                // grow stale). Other errors are transient: leave the entry.
                if matches!(
                    e,
                    WebPushError::EndpointNotFound(_) | WebPushError::EndpointNotValid(_)
                ) {
                    let _ = store.delete(&identity, &sub_key).await;
                }
                tracing::warn!(error = %e, "push: send failed");
            }
        }
    }
}

/// Encrypt and send the constant marker to one subscription with a fresh VAPID
/// signature. The payload is [`PUSH_MARKER`] — identical for every poke — sealed
/// (aes128gcm) to the subscription's own keys, so nothing the relay routes on
/// reaches the push service in the clear.
async fn send_one(
    client: &IsahcWebPushClient,
    vapid: &Vapid,
    sub: &Subscription,
) -> Result<(), WebPushError> {
    let info = SubscriptionInfo::new(
        sub.endpoint.clone(),
        sub.keys.p256dh.clone(),
        sub.keys.auth.clone(),
    );
    let mut sig = VapidSignatureBuilder::from_base64(&vapid.private_key, &info)?;
    sig.add_claim("sub", vapid.subject.as_str());
    let signature = sig.build()?;

    let mut msg = WebPushMessageBuilder::new(&info);
    msg.set_payload(ContentEncoding::Aes128Gcm, PUSH_MARKER);
    msg.set_vapid_signature(signature);
    client.send(msg.build()?).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn id(b: u8) -> [u8; 32] {
        [b; 32]
    }

    fn sub(endpoint: &str) -> Subscription {
        Subscription {
            endpoint: endpoint.to_string(),
            keys: SubscriptionKeys {
                p256dh: "p".to_string(),
                auth: "a".to_string(),
            },
        }
    }

    #[test]
    fn subscription_key_is_stable_per_endpoint() {
        assert_eq!(
            subscription_key("https://x/1"),
            subscription_key("https://x/1")
        );
        assert_ne!(
            subscription_key("https://x/1"),
            subscription_key("https://x/2")
        );
    }

    async fn round_trip(store: &dyn PushStore) {
        let alice = id(1);
        let e1 = "https://push.example/aaa";
        let e2 = "https://push.example/bbb";
        store
            .put(&alice, &subscription_key(e1), &sub(e1))
            .await
            .unwrap();
        store
            .put(&alice, &subscription_key(e2), &sub(e2))
            .await
            .unwrap();

        let mut got = store.list(&alice).await.unwrap();
        got.sort_by(|a, b| a.1.endpoint.cmp(&b.1.endpoint));
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].1.endpoint, e1);

        // Re-registering the same device replaces, not duplicates.
        store
            .put(&alice, &subscription_key(e1), &sub(e1))
            .await
            .unwrap();
        assert_eq!(store.list(&alice).await.unwrap().len(), 2);

        assert!(store.delete(&alice, &subscription_key(e1)).await.unwrap());
        assert_eq!(store.list(&alice).await.unwrap().len(), 1);
        assert!(!store.delete(&alice, &subscription_key(e1)).await.unwrap());

        assert_eq!(store.delete_all(&alice).await.unwrap(), 1);
        assert!(store.list(&alice).await.unwrap().is_empty());
        assert_eq!(store.delete_all(&alice).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn memory_round_trip() {
        round_trip(&MemoryPushStore::new()).await;
    }

    #[tokio::test]
    async fn fs_round_trip() {
        let dir = tempdir().unwrap();
        round_trip(&FsPushStore::new(dir.path()).unwrap()).await;
    }

    #[tokio::test]
    async fn fs_survives_reopen() {
        let dir = tempdir().unwrap();
        let alice = id(1);
        let e = "https://push.example/keep";
        {
            let store = FsPushStore::new(dir.path()).unwrap();
            store
                .put(&alice, &subscription_key(e), &sub(e))
                .await
                .unwrap();
        }
        let reopened = FsPushStore::new(dir.path()).unwrap();
        assert_eq!(reopened.list(&alice).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn identities_are_isolated() {
        let store = MemoryPushStore::new();
        let e = "https://push.example/x";
        store
            .put(&id(1), &subscription_key(e), &sub(e))
            .await
            .unwrap();
        assert!(store.list(&id(2)).await.unwrap().is_empty());
    }
}
