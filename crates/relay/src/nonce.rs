//! The container shell's [`NonceStore`]: in memory only. See
//! [`crate::core::nonce`] for the restart trade-off that makes that enough.

use std::collections::hash_map::Entry;
use std::collections::HashMap;
use std::io;
use std::sync::Mutex;

use async_trait::async_trait;

pub use crate::core::nonce::*;

/// Remembers request signatures until they age out of the auth freshness
/// window, so a replay within that window is detected and rejected.
#[derive(Default)]
pub struct MemoryNonceStore {
    // signature bytes -> unix-seconds after which the request's own timestamp
    // can no longer pass the freshness check, so the entry is safe to forget.
    seen: Mutex<HashMap<[u8; 64], u64>>,
}

impl MemoryNonceStore {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl NonceStore for MemoryNonceStore {
    async fn check_and_remember(
        &self,
        _signer: &[u8; 32],
        signature: &[u8; 64],
        expires_at: u64,
        now: u64,
    ) -> io::Result<bool> {
        let mut seen = self.seen.lock().unwrap();
        // Opportunistic prune: anything already past its freshness horizon is
        // rejected by the timestamp check anyway, so it need not be retained.
        seen.retain(|_, exp| *exp > now);
        Ok(match seen.entry(*signature) {
            Entry::Occupied(_) => false,
            Entry::Vacant(slot) => {
                slot.insert(expires_at);
                true
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sig(b: u8) -> [u8; 64] {
        [b; 64]
    }

    #[tokio::test]
    async fn first_use_accepts_replay_rejects() {
        let store = MemoryNonceStore::new();
        let now = 1_000;
        let expires = now + 300;
        assert!(store
            .check_and_remember(&[0; 32], &sig(1), expires, now)
            .await
            .unwrap());
        // Same signature again inside the window: a replay.
        assert!(!store
            .check_and_remember(&[0; 32], &sig(1), expires, now)
            .await
            .unwrap());
        // A different signature is unaffected.
        assert!(store
            .check_and_remember(&[0; 32], &sig(2), expires, now)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn aged_out_signature_is_forgotten_and_reusable() {
        let store = MemoryNonceStore::new();
        let expires = 1_300;
        assert!(store
            .check_and_remember(&[0; 32], &sig(1), expires, 1_000)
            .await
            .unwrap());
        // Well past the freshness horizon: the entry is pruned, so the same
        // signature is "new" again — harmless, since the timestamp check in the
        // auth middleware rejects it before it ever reaches here.
        assert!(store
            .check_and_remember(&[0; 32], &sig(1), 2_000, 1_400)
            .await
            .unwrap());
    }
}
