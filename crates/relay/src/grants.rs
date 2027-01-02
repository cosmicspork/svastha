//! The container shell's [`GrantStore`]s: in-memory and filesystem. The trait, the
//! [`Grant`] type and what a grant means live in [`crate::core::grants`].

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use async_trait::async_trait;

pub use crate::core::grants::*;

/// An owner's grantees mapped to the scope each was granted.
type ScopedGrantees = HashMap<[u8; 32], Grant>;

/// Each owner's grantees (with their scopes), and a reverse index of a grantee's
/// owners — kept in lockstep so both query directions are O(1) lookups. Never
/// errors.
#[derive(Default)]
pub struct MemoryGrantStore {
    forward: Mutex<HashMap<[u8; 32], ScopedGrantees>>,
    reverse: Mutex<HashMap<[u8; 32], Vec<[u8; 32]>>>,
}

impl MemoryGrantStore {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl GrantStore for MemoryGrantStore {
    async fn put(&self, owner: &[u8; 32], grantee: &[u8; 32], grant: &Grant) -> io::Result<()> {
        self.forward
            .lock()
            .unwrap()
            .entry(*owner)
            .or_default()
            .insert(*grantee, grant.clone());

        let mut reverse = self.reverse.lock().unwrap();
        let entry = reverse.entry(*grantee).or_default();
        if !entry.contains(owner) {
            entry.push(*owner);
        }
        Ok(())
    }

    async fn delete(&self, owner: &[u8; 32], grantee: &[u8; 32]) -> io::Result<bool> {
        let mut forward = self.forward.lock().unwrap();
        let existed = forward
            .get_mut(owner)
            .is_some_and(|grantees| grantees.remove(grantee).is_some());
        drop(forward);

        if existed {
            let mut reverse = self.reverse.lock().unwrap();
            if let Some(owners) = reverse.get_mut(grantee) {
                if let Some(i) = owners.iter().position(|o| o == owner) {
                    owners.remove(i);
                }
            }
        }
        Ok(existed)
    }

    async fn grantees_of(&self, owner: &[u8; 32]) -> io::Result<Vec<[u8; 32]>> {
        Ok(self
            .forward
            .lock()
            .unwrap()
            .get(owner)
            .map(|grantees| grantees.keys().copied().collect())
            .unwrap_or_default())
    }

    async fn granters_to(&self, grantee: &[u8; 32]) -> io::Result<Vec<[u8; 32]>> {
        Ok(self
            .reverse
            .lock()
            .unwrap()
            .get(grantee)
            .cloned()
            .unwrap_or_default())
    }

    async fn get(&self, owner: &[u8; 32], grantee: &[u8; 32]) -> io::Result<Option<Grant>> {
        Ok(self
            .forward
            .lock()
            .unwrap()
            .get(owner)
            .and_then(|grantees| grantees.get(grantee))
            .cloned())
    }
}

/// Durable filesystem store. A grant is a small JSON file at
/// `{root}/grants/{hex(owner)}/{hex(grantee)}` holding its [`Grant`] scope
/// (`{}` for an unscoped grant), with a reverse index mirrored at
/// `{root}/grantsrev/{hex(grantee)}/{hex(owner)}` (an empty marker) for
/// `granters_to`. `put` writes forward then reverse; a crash between the two
/// leaves the reverse index briefly behind, which only affects `granters_to`
/// (the grantee's own "who shares with me" listing) — `get` and `grantees_of`
/// (the security-relevant checks gating `/v0/shared/*`) read the forward index
/// only, so a crash never grants access that wasn't durably recorded. A later
/// `put` for the same pair re-writes both files and reconciles the gap.
///
/// A grant marker written before scoping existed is a **zero-byte** file; it
/// decodes as [`Grant::default`] (full read, no expiry), so legacy grants keep
/// working with no migration.
pub struct FsGrantStore {
    root: PathBuf,
}

impl FsGrantStore {
    pub fn new(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref().to_path_buf();
        fs::create_dir_all(root.join("grants"))?;
        fs::create_dir_all(root.join("grantsrev"))?;
        Ok(Self { root })
    }

    fn forward_dir(&self, owner: &[u8; 32]) -> PathBuf {
        self.root.join("grants").join(hex::encode(owner))
    }

    fn reverse_dir(&self, grantee: &[u8; 32]) -> PathBuf {
        self.root.join("grantsrev").join(hex::encode(grantee))
    }

    fn list_hex_dir(dir: &Path) -> io::Result<Vec<[u8; 32]>> {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut out = Vec::new();
        for entry in entries {
            let name = entry?.file_name().to_string_lossy().into_owned();
            if let Some(bytes) = hex::decode(&name).ok().and_then(|b| b.try_into().ok()) {
                out.push(bytes);
            }
        }
        Ok(out)
    }
}

#[async_trait]
impl GrantStore for FsGrantStore {
    async fn put(&self, owner: &[u8; 32], grantee: &[u8; 32], grant: &Grant) -> io::Result<()> {
        let forward = self.forward_dir(owner);
        fs::create_dir_all(&forward)?;
        let encoded = serde_json::to_vec(grant).map_err(io::Error::other)?;
        fs::write(forward.join(hex::encode(grantee)), encoded)?;

        let reverse = self.reverse_dir(grantee);
        fs::create_dir_all(&reverse)?;
        fs::write(reverse.join(hex::encode(owner)), [])?;
        Ok(())
    }

    async fn delete(&self, owner: &[u8; 32], grantee: &[u8; 32]) -> io::Result<bool> {
        let existed = match fs::remove_file(self.forward_dir(owner).join(hex::encode(grantee))) {
            Ok(()) => true,
            Err(e) if e.kind() == io::ErrorKind::NotFound => false,
            Err(e) => return Err(e),
        };
        if existed {
            match fs::remove_file(self.reverse_dir(grantee).join(hex::encode(owner))) {
                Ok(()) | Err(_) => {} // best-effort: forward index is the source of truth
            }
        }
        Ok(existed)
    }

    async fn grantees_of(&self, owner: &[u8; 32]) -> io::Result<Vec<[u8; 32]>> {
        Self::list_hex_dir(&self.forward_dir(owner))
    }

    async fn granters_to(&self, grantee: &[u8; 32]) -> io::Result<Vec<[u8; 32]>> {
        Self::list_hex_dir(&self.reverse_dir(grantee))
    }

    async fn get(&self, owner: &[u8; 32], grantee: &[u8; 32]) -> io::Result<Option<Grant>> {
        let bytes = match fs::read(self.forward_dir(owner).join(hex::encode(grantee))) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        // A zero-byte marker is a pre-scoping (legacy) grant: unconstrained.
        if bytes.is_empty() {
            return Ok(Some(Grant::default()));
        }
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(io::Error::other)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn id(b: u8) -> [u8; 32] {
        [b; 32]
    }

    fn scoped(prefixes: &[&str], expires_at: Option<u64>) -> Grant {
        Grant {
            prefixes: prefixes.iter().map(|s| s.to_string()).collect(),
            expires_at,
            write: false,
        }
    }

    #[tokio::test]
    async fn fs_grant_round_trip() {
        let dir = tempdir().unwrap();
        let store = FsGrantStore::new(dir.path()).unwrap();
        let (owner, grantee) = (id(1), id(2));

        assert!(store.get(&owner, &grantee).await.unwrap().is_none());
        let grant = scoped(&["ev-", "att-"], Some(1_800_000_000));
        store.put(&owner, &grantee, &grant).await.unwrap();
        assert_eq!(store.get(&owner, &grantee).await.unwrap(), Some(grant));
        assert_eq!(store.grantees_of(&owner).await.unwrap(), vec![grantee]);
        assert_eq!(store.granters_to(&grantee).await.unwrap(), vec![owner]);

        assert!(store.delete(&owner, &grantee).await.unwrap());
        assert!(store.get(&owner, &grantee).await.unwrap().is_none());
        assert!(!store.delete(&owner, &grantee).await.unwrap());
    }

    #[tokio::test]
    async fn fs_put_upserts_scope() {
        let dir = tempdir().unwrap();
        let store = FsGrantStore::new(dir.path()).unwrap();
        let (owner, grantee) = (id(1), id(2));
        store
            .put(&owner, &grantee, &Grant::default())
            .await
            .unwrap();
        // Re-scope in place: the second put replaces the first grant's scope,
        // and does not create a duplicate reverse-index entry.
        let rescoped = scoped(&["ev-"], None);
        store.put(&owner, &grantee, &rescoped).await.unwrap();
        assert_eq!(store.get(&owner, &grantee).await.unwrap(), Some(rescoped));
        assert_eq!(store.grantees_of(&owner).await.unwrap(), vec![grantee]);
        assert_eq!(store.granters_to(&grantee).await.unwrap(), vec![owner]);
    }

    #[tokio::test]
    async fn fs_zero_byte_marker_is_legacy_unscoped() {
        // A grant written before scoping existed is an empty marker file; it must
        // decode as a full-read, no-expiry grant with no migration.
        let dir = tempdir().unwrap();
        let store = FsGrantStore::new(dir.path()).unwrap();
        let (owner, grantee) = (id(1), id(2));
        let forward = store.forward_dir(&owner);
        fs::create_dir_all(&forward).unwrap();
        fs::write(forward.join(hex::encode(grantee)), []).unwrap();

        let grant = store.get(&owner, &grantee).await.unwrap().unwrap();
        assert_eq!(grant, Grant::default());
        assert!(grant.admits("ev-x"));
        assert!(!grant.is_expired(u64::MAX));
    }

    #[tokio::test]
    async fn memory_grant_round_trip_and_upsert() {
        let store = MemoryGrantStore::new();
        let (owner, grantee) = (id(1), id(2));
        store
            .put(&owner, &grantee, &Grant::default())
            .await
            .unwrap();
        assert_eq!(
            store.get(&owner, &grantee).await.unwrap(),
            Some(Grant::default())
        );
        assert_eq!(store.granters_to(&grantee).await.unwrap(), vec![owner]);

        let rescoped = scoped(&["ev-"], Some(42));
        store.put(&owner, &grantee, &rescoped).await.unwrap();
        assert_eq!(store.get(&owner, &grantee).await.unwrap(), Some(rescoped));
        // Upsert must not duplicate the reverse edge.
        assert_eq!(store.granters_to(&grantee).await.unwrap(), vec![owner]);

        assert!(store.delete(&owner, &grantee).await.unwrap());
        assert!(store.get(&owner, &grantee).await.unwrap().is_none());
    }
}
