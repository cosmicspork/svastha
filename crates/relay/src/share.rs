//! The container shell's [`ShareStore`]s: in-memory and filesystem. The trait and
//! the tombstone rules live in [`crate::core::share`].

use std::collections::HashMap;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use async_trait::async_trait;
use tempfile::NamedTempFile;

pub use crate::core::share::*;

/// In-memory share store. Loses everything on restart. Never errors.
#[derive(Default)]
pub struct MemoryShareStore {
    shares: Mutex<HashMap<String, Entry>>,
}

enum Entry {
    Live {
        owner: [u8; 32],
        sealed_bundle: Vec<u8>,
        created_at: u64,
        expires_at: u64,
    },
    Tombstone {
        owner: [u8; 32],
        reason: TombstoneReason,
        when: u64,
    },
}

impl MemoryShareStore {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl ShareStore for MemoryShareStore {
    async fn put(
        &self,
        token: &str,
        owner: [u8; 32],
        sealed_bundle: Vec<u8>,
        created_at: u64,
        expires_at: u64,
    ) -> io::Result<bool> {
        let mut shares = self.shares.lock().unwrap();
        match shares.get(token) {
            Some(Entry::Tombstone { .. }) => return Ok(false),
            Some(Entry::Live { expires_at, .. }) if *expires_at <= created_at => return Ok(false),
            _ => {}
        }
        shares.insert(
            token.to_string(),
            Entry::Live {
                owner,
                sealed_bundle,
                created_at,
                expires_at,
            },
        );
        Ok(true)
    }

    async fn get(&self, token: &str) -> io::Result<ShareState> {
        Ok(match self.shares.lock().unwrap().get(token) {
            None => ShareState::Missing,
            Some(Entry::Live {
                owner,
                sealed_bundle,
                created_at,
                expires_at,
            }) => ShareState::Live {
                owner: *owner,
                sealed_bundle: sealed_bundle.clone(),
                created_at: *created_at,
                expires_at: *expires_at,
            },
            Some(Entry::Tombstone {
                owner,
                reason,
                when,
            }) => ShareState::Tombstone {
                owner: *owner,
                reason: *reason,
                when: *when,
            },
        })
    }

    async fn owner(&self, token: &str) -> io::Result<Option<([u8; 32], bool)>> {
        Ok(self.shares.lock().unwrap().get(token).map(|e| match e {
            Entry::Live { owner, .. } => (*owner, true),
            Entry::Tombstone { owner, .. } => (*owner, false),
        }))
    }

    async fn tombstone(&self, token: &str, reason: TombstoneReason, when: u64) -> io::Result<bool> {
        let mut shares = self.shares.lock().unwrap();
        match shares.get(token) {
            Some(Entry::Live { owner, .. }) => {
                let owner = *owner;
                shares.insert(
                    token.to_string(),
                    Entry::Tombstone {
                        owner,
                        reason,
                        when,
                    },
                );
                Ok(true)
            }
            _ => Ok(false),
        }
    }

    async fn sweep(&self, now: u64, tombstone_max_age_secs: u64) -> io::Result<()> {
        let mut shares = self.shares.lock().unwrap();
        let cutoff = now.saturating_sub(tombstone_max_age_secs);
        // Drop aged-out tombstones; collect live-but-expired tokens to convert.
        let mut expired = Vec::new();
        shares.retain(|token, entry| match entry {
            Entry::Live { expires_at, .. } if *expires_at <= now => {
                expired.push(token.clone());
                true // rewritten as a tombstone below
            }
            Entry::Tombstone { when, .. } => *when >= cutoff,
            _ => true,
        });
        for token in expired {
            if let Some(Entry::Live { owner, .. }) = shares.get(&token) {
                let owner = *owner;
                shares.insert(
                    token,
                    Entry::Tombstone {
                        owner,
                        reason: TombstoneReason::Expired,
                        when: now,
                    },
                );
            }
        }
        Ok(())
    }

    async fn list_by_owner(&self, owner: [u8; 32]) -> io::Result<Vec<(String, u64, u64)>> {
        Ok(self
            .shares
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(token, entry)| match entry {
                Entry::Live {
                    owner: o,
                    created_at,
                    expires_at,
                    ..
                } if *o == owner => Some((token.clone(), *created_at, *expires_at)),
                _ => None,
            })
            .collect())
    }
}

/// Durable filesystem share store. Each token is one file at
/// `{root}/shares/{token}`, written atomically (stage in a sibling `.tmp` dir,
/// then rename) exactly like [`crate::store::FsStore`]. The first byte tags the
/// record — `0x00` live, `0x01` tombstone — so the read path, the cheap
/// ownership check, and the sweep can all decode from the same file:
///
/// - live: `0x00 ‖ owner(32) ‖ created_at(u64 BE) ‖ expires_at(u64 BE) ‖ bundle`
/// - tombstone: `0x01 ‖ owner(32) ‖ reason(1) ‖ when(u64 BE)`
pub struct FsShareStore {
    dir: PathBuf,
    tmp: PathBuf,
    /// Held across each read-then-write, so an update and a revocation of one
    /// share cannot interleave.
    writing: Mutex<()>,
}

const TAG_LIVE: u8 = 0x00;
const TAG_TOMBSTONE: u8 = 0x01;
const REASON_EXPIRED: u8 = 0x00;
const REASON_REVOKED: u8 = 0x01;
const HEADER_LEN: usize = 1 + 32; // tag ‖ owner

impl FsShareStore {
    pub fn new(root: impl AsRef<Path>) -> io::Result<Self> {
        let dir = root.as_ref().join("shares");
        let tmp = dir.join(".tmp");
        fs::create_dir_all(&tmp)?;
        Ok(Self {
            dir,
            tmp,
            writing: Mutex::new(()),
        })
    }

    fn path(&self, token: &str) -> PathBuf {
        self.dir.join(token)
    }

    fn write_atomic(&self, token: &str, bytes: &[u8]) -> io::Result<()> {
        let mut tmp = NamedTempFile::new_in(&self.tmp)?;
        tmp.write_all(bytes)?;
        tmp.flush()?;
        tmp.persist(self.path(token)).map_err(|e| e.error)?;
        Ok(())
    }

    fn read(&self, token: &str) -> io::Result<ShareState> {
        match fs::read(self.path(token)) {
            Ok(bytes) => Ok(Self::decode(&bytes).unwrap_or(ShareState::Missing)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(ShareState::Missing),
            Err(e) => Err(e),
        }
    }

    fn encode_live(owner: [u8; 32], created_at: u64, expires_at: u64, bundle: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER_LEN + 16 + bundle.len());
        out.push(TAG_LIVE);
        out.extend_from_slice(&owner);
        out.extend_from_slice(&created_at.to_be_bytes());
        out.extend_from_slice(&expires_at.to_be_bytes());
        out.extend_from_slice(bundle);
        out
    }

    fn encode_tombstone(owner: [u8; 32], reason: TombstoneReason, when: u64) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER_LEN + 1 + 8);
        out.push(TAG_TOMBSTONE);
        out.extend_from_slice(&owner);
        out.push(match reason {
            TombstoneReason::Expired => REASON_EXPIRED,
            TombstoneReason::Revoked => REASON_REVOKED,
        });
        out.extend_from_slice(&when.to_be_bytes());
        out
    }

    fn decode(bytes: &[u8]) -> Option<ShareState> {
        let owner: [u8; 32] = bytes.get(1..HEADER_LEN)?.try_into().ok()?;
        match *bytes.first()? {
            TAG_LIVE => {
                let created_at =
                    u64::from_be_bytes(bytes.get(HEADER_LEN..HEADER_LEN + 8)?.try_into().ok()?);
                let expires_at = u64::from_be_bytes(
                    bytes
                        .get(HEADER_LEN + 8..HEADER_LEN + 16)?
                        .try_into()
                        .ok()?,
                );
                Some(ShareState::Live {
                    owner,
                    sealed_bundle: bytes[HEADER_LEN + 16..].to_vec(),
                    created_at,
                    expires_at,
                })
            }
            TAG_TOMBSTONE => {
                let reason = match *bytes.get(HEADER_LEN)? {
                    REASON_REVOKED => TombstoneReason::Revoked,
                    _ => TombstoneReason::Expired,
                };
                let when =
                    u64::from_be_bytes(bytes.get(HEADER_LEN + 1..HEADER_LEN + 9)?.try_into().ok()?);
                Some(ShareState::Tombstone {
                    owner,
                    reason,
                    when,
                })
            }
            _ => None,
        }
    }
}

#[async_trait]
impl ShareStore for FsShareStore {
    async fn put(
        &self,
        token: &str,
        owner: [u8; 32],
        sealed_bundle: Vec<u8>,
        created_at: u64,
        expires_at: u64,
    ) -> io::Result<bool> {
        let _writing = self.writing.lock().unwrap();
        match self.read(token)? {
            ShareState::Tombstone { .. } => return Ok(false),
            ShareState::Live { expires_at, .. } if expires_at <= created_at => return Ok(false),
            _ => {}
        }
        self.write_atomic(
            token,
            &Self::encode_live(owner, created_at, expires_at, &sealed_bundle),
        )?;
        Ok(true)
    }

    async fn get(&self, token: &str) -> io::Result<ShareState> {
        self.read(token)
    }

    async fn owner(&self, token: &str) -> io::Result<Option<([u8; 32], bool)>> {
        // Read only the fixed header (tag ‖ owner), never the bundle body.
        let mut file = match fs::File::open(self.path(token)) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let mut header = [0u8; HEADER_LEN];
        if file.read_exact(&mut header).is_err() {
            return Ok(None); // truncated/garbage file
        }
        let owner: [u8; 32] = header[1..].try_into().unwrap();
        Ok(Some((owner, header[0] == TAG_LIVE)))
    }

    async fn tombstone(&self, token: &str, reason: TombstoneReason, when: u64) -> io::Result<bool> {
        let _writing = self.writing.lock().unwrap();
        match self.read(token)? {
            ShareState::Live { owner, .. } => {
                self.write_atomic(token, &Self::encode_tombstone(owner, reason, when))?;
                Ok(true)
            }
            _ => Ok(false),
        }
    }

    async fn sweep(&self, now: u64, tombstone_max_age_secs: u64) -> io::Result<()> {
        let cutoff = now.saturating_sub(tombstone_max_age_secs);
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue; // skip the .tmp staging dir
            }
            let token = entry.file_name().to_string_lossy().into_owned();
            match self.get(&token).await? {
                ShareState::Live { expires_at, .. } if expires_at <= now => {
                    self.tombstone(&token, TombstoneReason::Expired, now)
                        .await?;
                }
                ShareState::Tombstone { when, .. } if when < cutoff => {
                    match fs::remove_file(self.path(&token)) {
                        Ok(()) => {}
                        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e),
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    async fn list_by_owner(&self, owner: [u8; 32]) -> io::Result<Vec<(String, u64, u64)>> {
        const LIVE_HEADER_LEN: usize = HEADER_LEN + 16; // tag ‖ owner ‖ created_at ‖ expires_at
        let mut out = Vec::new();
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(out),
            Err(e) => return Err(e),
        };
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue; // skip the .tmp staging dir
            }
            // Read only the fixed live-record header, never the (possibly
            // multi-MiB) bundle body — a listing must stay cheap regardless of
            // how many shares an owner has outstanding.
            let mut file = match fs::File::open(entry.path()) {
                Ok(f) => f,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            let mut header = [0u8; LIVE_HEADER_LEN];
            let n = file.read(&mut header)?;
            if n < LIVE_HEADER_LEN || header[0] != TAG_LIVE {
                continue; // tombstone, or a header too short to be live
            }
            let stored_owner: [u8; 32] = header[1..HEADER_LEN].try_into().unwrap();
            if stored_owner != owner {
                continue;
            }
            let created_at =
                u64::from_be_bytes(header[HEADER_LEN..HEADER_LEN + 8].try_into().unwrap());
            let expires_at =
                u64::from_be_bytes(header[HEADER_LEN + 8..LIVE_HEADER_LEN].try_into().unwrap());
            let token = entry.file_name().to_string_lossy().into_owned();
            out.push((token, created_at, expires_at));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn owner(b: u8) -> [u8; 32] {
        [b; 32]
    }

    fn assert_live(state: ShareState, expect_owner: [u8; 32], expect_bundle: &[u8]) {
        match state {
            ShareState::Live {
                owner,
                sealed_bundle,
                ..
            } => {
                assert_eq!(owner, expect_owner);
                assert_eq!(sealed_bundle, expect_bundle);
            }
            _ => panic!("expected a live share"),
        }
    }

    async fn run_round_trip(store: &dyn ShareStore) {
        let o = owner(1);
        assert!(matches!(
            store.get("tok-never").await.unwrap(),
            ShareState::Missing
        ));
        assert!(store.owner("tok-never").await.unwrap().is_none());

        store
            .put("tok-1", o, b"sealed".to_vec(), 100, 200)
            .await
            .unwrap();
        assert_live(store.get("tok-1").await.unwrap(), o, b"sealed");
        assert_eq!(store.owner("tok-1").await.unwrap(), Some((o, true)));

        // Tombstone (revoke): bundle bytes gone, tombstone remains.
        assert!(store
            .tombstone("tok-1", TombstoneReason::Revoked, 300)
            .await
            .unwrap());
        match store.get("tok-1").await.unwrap() {
            ShareState::Tombstone {
                owner,
                reason,
                when,
            } => {
                assert_eq!(owner, o);
                assert_eq!(reason, TombstoneReason::Revoked);
                assert_eq!(when, 300);
            }
            _ => panic!("expected a tombstone"),
        }
        assert_eq!(store.owner("tok-1").await.unwrap(), Some((o, false)));
        // Re-tombstoning a tombstone is a no-op; the original reason/when stay.
        assert!(!store
            .tombstone("tok-1", TombstoneReason::Expired, 999)
            .await
            .unwrap());
        match store.get("tok-1").await.unwrap() {
            ShareState::Tombstone { reason, when, .. } => {
                assert_eq!(reason, TombstoneReason::Revoked);
                assert_eq!(when, 300);
            }
            _ => panic!("expected a tombstone"),
        }
    }

    #[tokio::test]
    async fn memory_round_trip() {
        run_round_trip(&MemoryShareStore::new()).await;
    }

    #[tokio::test]
    async fn fs_round_trip() {
        let dir = tempdir().unwrap();
        run_round_trip(&FsShareStore::new(dir.path()).unwrap()).await;
    }

    async fn run_sweep(store: &dyn ShareStore) {
        let o = owner(2);
        // A live but past-expiry share becomes a tombstone.
        store
            .put("expired", o, b"x".to_vec(), 0, 100)
            .await
            .unwrap();
        // A live, still-valid share is left alone.
        store
            .put("valid", o, b"y".to_vec(), 0, 10_000)
            .await
            .unwrap();
        // A tombstone created at when=0.
        store
            .put("old-tomb", o, b"z".to_vec(), 0, 100)
            .await
            .unwrap();
        store
            .tombstone("old-tomb", TombstoneReason::Revoked, 0)
            .await
            .unwrap();

        let now = 1_000;
        let max_age = 90 * 24 * 60 * 60;
        store.sweep(now, max_age).await.unwrap();

        // Past-expiry share is now an Expired tombstone stamped with the sweep clock.
        match store.get("expired").await.unwrap() {
            ShareState::Tombstone { reason, when, .. } => {
                assert_eq!(reason, TombstoneReason::Expired);
                assert_eq!(when, now);
            }
            _ => panic!("expected expired → tombstone"),
        }
        assert_live(store.get("valid").await.unwrap(), o, b"y");

        // A sweep whose clock is far past the tombstone's age drops it entirely.
        store.sweep(max_age + 1, max_age).await.unwrap();
        assert!(matches!(
            store.get("old-tomb").await.unwrap(),
            ShareState::Missing
        ));
    }

    #[tokio::test]
    async fn memory_sweep() {
        run_sweep(&MemoryShareStore::new()).await;
    }

    #[tokio::test]
    async fn fs_sweep() {
        let dir = tempdir().unwrap();
        run_sweep(&FsShareStore::new(dir.path()).unwrap()).await;
    }

    async fn run_ended_is_final(store: &dyn ShareStore) {
        let o = owner(3);
        assert!(store.put("t", o, b"a".to_vec(), 0, 100).await.unwrap());
        assert!(store.put("t", o, b"b".to_vec(), 50, 200).await.unwrap());
        assert_live(store.get("t").await.unwrap(), o, b"b");
        // Lapsed, though nothing has tombstoned it yet.
        assert!(!store.put("t", o, b"c".to_vec(), 200, 300).await.unwrap());
        assert_live(store.get("t").await.unwrap(), o, b"b");

        store
            .tombstone("t", TombstoneReason::Revoked, 60)
            .await
            .unwrap();
        assert!(!store.put("t", o, b"c".to_vec(), 61, 500).await.unwrap());
        assert!(matches!(
            store.get("t").await.unwrap(),
            ShareState::Tombstone { .. }
        ));
    }

    #[tokio::test]
    async fn memory_ended_is_final() {
        run_ended_is_final(&MemoryShareStore::new()).await;
    }

    #[tokio::test]
    async fn fs_ended_is_final() {
        let dir = tempdir().unwrap();
        run_ended_is_final(&FsShareStore::new(dir.path()).unwrap()).await;
    }

    /// Updates racing one revocation, many times: whoever wins, it ends revoked.
    #[test]
    fn a_put_racing_a_revocation_never_undoes_it() {
        let dir = tempdir().unwrap();
        let fs = FsShareStore::new(dir.path()).unwrap();
        let memory = MemoryShareStore::new();
        let run = |f: &mut dyn FnMut(&tokio::runtime::Runtime)| {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            f(&rt);
        };
        for store in [&fs as &dyn ShareStore, &memory] {
            for round in 0..200 {
                let token = format!("t{round}");
                let put = |rt: &tokio::runtime::Runtime| {
                    rt.block_on(store.put(&token, owner(3), b"a".to_vec(), 0, 100))
                        .unwrap()
                };
                run(&mut |rt| assert!(put(rt)));
                std::thread::scope(|s| {
                    s.spawn(|| {
                        run(&mut |rt| {
                            for _ in 0..10 {
                                put(rt);
                            }
                        })
                    });
                    s.spawn(|| {
                        run(&mut |rt| {
                            let ended = store.tombstone(&token, TombstoneReason::Revoked, 1);
                            assert!(rt.block_on(ended).unwrap());
                        })
                    });
                });
                run(&mut |rt| {
                    let state = rt.block_on(store.get(&token)).unwrap();
                    assert!(matches!(state, ShareState::Tombstone { .. }), "{token}");
                });
            }
        }
    }

    async fn run_list_by_owner(store: &dyn ShareStore) {
        let alice = owner(4);
        let mallory = owner(5);
        store
            .put("a1", alice, b"x".to_vec(), 10, 1000)
            .await
            .unwrap();
        store
            .put("a2", alice, b"y".to_vec(), 20, 2000)
            .await
            .unwrap();
        store
            .put("m1", mallory, b"z".to_vec(), 30, 3000)
            .await
            .unwrap();
        // A tombstoned token of Alice's must not appear in her listing.
        store
            .tombstone("a2", TombstoneReason::Revoked, 40)
            .await
            .unwrap();

        let mut alice_shares = store.list_by_owner(alice).await.unwrap();
        alice_shares.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(alice_shares, vec![("a1".to_string(), 10, 1000)]);

        let mallory_shares = store.list_by_owner(mallory).await.unwrap();
        assert_eq!(mallory_shares, vec![("m1".to_string(), 30, 3000)]);

        // An owner with no shares gets an empty listing, not an error.
        assert!(store.list_by_owner(owner(9)).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn memory_list_by_owner() {
        run_list_by_owner(&MemoryShareStore::new()).await;
    }

    #[tokio::test]
    async fn fs_list_by_owner() {
        let dir = tempdir().unwrap();
        run_list_by_owner(&FsShareStore::new(dir.path()).unwrap()).await;
    }
}
