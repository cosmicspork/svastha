//! Blobs and shares in R2, which is strongly consistent for reads, writes,
//! deletes and listings.
//!
//! - `b/{owner}/{id}`: a blob.
//! - `s/{token}`: a share. Its metadata says who owns it and when it lapses, and
//!   a tombstone is the same object with no body.
//! - `o/{owner}/{token}`: an empty marker for each live share, so an owner's can
//!   be listed.

use std::collections::HashMap;
use std::io;
use std::sync::Mutex;

use async_trait::async_trait;
use svastha_relay::core::{
    share::{ShareState, ShareStore, TombstoneReason},
    store::BlobStore,
};
use worker::{send::IntoSendFuture, Bucket, Conditional, Env, Include, Object, Result};

pub struct BucketStore {
    bucket: Bucket,
    /// Sizes seen in this request's listing, by key. A page of bodies asks the
    /// size of every blob it just listed, and each question answered here is one
    /// fewer billed operation against the per-request limit. The core rechecks the
    /// real length, so a stale answer is safe.
    sizes: Mutex<HashMap<String, u64>>,
}

impl BucketStore {
    pub fn new(env: &Env) -> Result<Self> {
        Ok(Self {
            bucket: env.bucket("BUCKET")?,
            sizes: Mutex::default(),
        })
    }

    /// Everything under `prefix`, which a single answer never promises to hold.
    async fn list_all(&self, prefix: &str, include: Vec<Include>) -> io::Result<Vec<Object>> {
        let mut objects = Vec::new();
        let mut cursor = None;
        loop {
            let mut page = self.bucket.list().prefix(prefix).include(include.clone());
            if let Some(cursor) = cursor {
                page = page.cursor(cursor);
            }
            let page = page.execute().into_send().await.map_err(failed)?;
            objects.extend(page.objects());
            cursor = page.cursor();
            if !page.truncated() || cursor.is_none() {
                return Ok(objects);
            }
        }
    }

    /// Replace a share's object with a tombstone, unless it changed since `seen`
    /// was read: its owner may have just put a new bundle under the same token.
    async fn bury(
        &self,
        seen: &Object,
        meta: ShareMeta,
        reason: TombstoneReason,
        when: u64,
    ) -> io::Result<bool> {
        let owner = hex::encode(meta.owner);
        let key = seen.key();
        let ended = ShareMeta {
            ended: Some((reason, when)),
            ..meta
        };
        let replaced = self
            .bucket
            .put(&key, Vec::new())
            .custom_metadata(ended.encode())
            .only_if(Conditional {
                etag_matches: Some(seen.etag()),
                etag_does_not_match: None,
                uploaded_before: None,
                uploaded_after: None,
            })
            .execute()
            .into_send()
            .await
            .map_err(failed)?;
        if replaced.is_none() {
            return Ok(false);
        }
        let token = key.trim_start_matches("s/");
        self.bucket
            .delete(format!("o/{owner}/{token}"))
            .into_send()
            .await
            .map_err(failed)?;
        Ok(true)
    }
}

fn failed(e: worker::Error) -> io::Error {
    io::Error::other(e.to_string())
}

fn blob_key(owner: &[u8; 32], id: &str) -> String {
    format!("b/{}/{id}", hex::encode(owner))
}

async fn body(object: &Object) -> io::Result<Vec<u8>> {
    match object.body() {
        Some(body) => body.bytes().into_send().await.map_err(failed),
        None => Ok(Vec::new()),
    }
}

#[async_trait]
impl BlobStore for BucketStore {
    async fn put(&self, owner: &[u8; 32], id: &str, blob: Vec<u8>) -> io::Result<()> {
        self.bucket
            .put(blob_key(owner, id), blob)
            .execute()
            .into_send()
            .await
            .map_err(failed)?;
        Ok(())
    }

    async fn get(&self, owner: &[u8; 32], id: &str) -> io::Result<Option<Vec<u8>>> {
        let get = self.bucket.get(blob_key(owner, id)).execute();
        match get.into_send().await.map_err(failed)? {
            Some(object) => Ok(Some(body(&object).into_send().await?)),
            None => Ok(None),
        }
    }

    async fn size(&self, owner: &[u8; 32], id: &str) -> io::Result<Option<u64>> {
        let key = blob_key(owner, id);
        let seen = self.sizes.lock().unwrap().get(&key).copied();
        if seen.is_some() {
            return Ok(seen);
        }
        let object = self.bucket.head(key).into_send().await.map_err(failed)?;
        Ok(object.map(|object| object.size()))
    }

    async fn list(&self, owner: &[u8; 32]) -> io::Result<Vec<String>> {
        let prefix = blob_key(owner, "");
        let objects = self.list_all(&prefix, Vec::new()).into_send().await?;
        let mut sizes = self.sizes.lock().unwrap();
        Ok(objects
            .iter()
            .map(|object| {
                let key = object.key();
                let id = key[prefix.len()..].to_string();
                sizes.insert(key, object.size());
                id
            })
            .collect())
    }

    async fn delete(&self, owner: &[u8; 32], id: &str) -> io::Result<bool> {
        let key = blob_key(owner, id);
        // R2 does not say whether a delete removed anything.
        let head = self.bucket.head(&key).into_send().await.map_err(failed)?;
        if head.is_none() {
            return Ok(false);
        }
        self.bucket.delete(key).into_send().await.map_err(failed)?;
        Ok(true)
    }
}

/// What a share's object says about itself, as R2 metadata.
#[derive(Clone, Copy, Debug, PartialEq)]
struct ShareMeta {
    owner: [u8; 32],
    created_at: u64,
    expires_at: u64,
    ended: Option<(TombstoneReason, u64)>,
}

impl ShareMeta {
    fn encode(&self) -> HashMap<String, String> {
        let mut meta = HashMap::from([
            ("owner".to_string(), hex::encode(self.owner)),
            ("created".to_string(), self.created_at.to_string()),
            ("expires".to_string(), self.expires_at.to_string()),
        ]);
        if let Some((reason, when)) = self.ended {
            let reason = match reason {
                TombstoneReason::Expired => "expired",
                TombstoneReason::Revoked => "revoked",
            };
            meta.insert("ended".to_string(), when.to_string());
            meta.insert("reason".to_string(), reason.to_string());
        }
        meta
    }

    fn decode(meta: &HashMap<String, String>) -> Option<Self> {
        let number = |name: &str| meta.get(name)?.parse().ok();
        let ended = match (meta.get("reason").map(String::as_str), meta.get("ended")) {
            (None, None) => None,
            (Some("expired"), _) => Some((TombstoneReason::Expired, number("ended")?)),
            (Some("revoked"), _) => Some((TombstoneReason::Revoked, number("ended")?)),
            _ => return None,
        };
        Some(Self {
            owner: hex::decode(meta.get("owner")?).ok()?.try_into().ok()?,
            created_at: number("created")?,
            expires_at: number("expires")?,
            ended,
        })
    }

    fn of(object: &Object) -> io::Result<Self> {
        let meta = object.custom_metadata().map_err(failed)?;
        Self::decode(&meta).ok_or_else(|| io::Error::other("a share has unreadable metadata"))
    }
}

#[async_trait]
impl ShareStore for BucketStore {
    async fn put(
        &self,
        token: &str,
        owner: [u8; 32],
        sealed_bundle: Vec<u8>,
        created_at: u64,
        expires_at: u64,
    ) -> io::Result<bool> {
        let meta = ShareMeta {
            owner,
            created_at,
            expires_at,
            ended: None,
        }
        .encode();
        let key = format!("s/{token}");
        let marker = format!("o/{}/{token}", hex::encode(owner));
        // A share that changed under an update is looked at again: the change may
        // have been its revocation.
        for _ in 0..3 {
            let head = self.bucket.head(&key).into_send().await.map_err(failed)?;
            if let Some(object) = &head {
                let seen = ShareMeta::of(object)?;
                if seen.ended.is_some() || seen.expires_at <= created_at {
                    // An update that lost to the revocation may have written the
                    // marker again after it was removed.
                    let delete = self.bucket.delete(&marker);
                    delete.into_send().await.map_err(failed)?;
                    return Ok(false);
                }
            }
            // The marker first: a share its owner cannot see is one they cannot
            // revoke, while a marker with no share behind it only lists too much.
            self.bucket
                .put(&marker, Vec::new())
                .custom_metadata(meta.clone())
                .execute()
                .into_send()
                .await
                .map_err(failed)?;
            let put = self
                .bucket
                .put(&key, sealed_bundle.clone())
                .custom_metadata(meta.clone());
            let put = match &head {
                Some(object) => put.only_if(Conditional {
                    etag_matches: Some(object.etag()),
                    etag_does_not_match: None,
                    uploaded_before: None,
                    uploaded_after: None,
                }),
                None => put,
            };
            let stored = put.execute().into_send().await.map_err(failed)?;
            if stored.is_some() {
                return Ok(true);
            }
        }
        Err(io::Error::other("the share kept changing"))
    }

    async fn get(&self, token: &str) -> io::Result<ShareState> {
        let get = self.bucket.get(format!("s/{token}")).execute();
        let Some(object) = get.into_send().await.map_err(failed)? else {
            return Ok(ShareState::Missing);
        };
        let meta = ShareMeta::of(&object)?;
        Ok(match meta.ended {
            Some((reason, when)) => ShareState::Tombstone {
                owner: meta.owner,
                reason,
                when,
            },
            None => ShareState::Live {
                owner: meta.owner,
                sealed_bundle: body(&object).into_send().await?,
                created_at: meta.created_at,
                expires_at: meta.expires_at,
            },
        })
    }

    async fn owner(&self, token: &str) -> io::Result<Option<([u8; 32], bool)>> {
        let head = self.bucket.head(format!("s/{token}")).into_send().await;
        let Some(object) = head.map_err(failed)? else {
            return Ok(None);
        };
        let meta = ShareMeta::of(&object)?;
        Ok(Some((meta.owner, meta.ended.is_none())))
    }

    async fn tombstone(&self, token: &str, reason: TombstoneReason, when: u64) -> io::Result<bool> {
        // A share replaced while it was being ended is looked at again, so that a
        // revocation is never reported for a bundle that is still being served.
        for _ in 0..3 {
            let head = self.bucket.head(format!("s/{token}")).into_send().await;
            let Some(object) = head.map_err(failed)? else {
                return Ok(false);
            };
            let meta = ShareMeta::of(&object)?;
            let lapsed = meta.expires_at <= when;
            if meta.ended.is_some() || (reason == TombstoneReason::Expired && !lapsed) {
                return Ok(false);
            }
            if self.bury(&object, meta, reason, when).into_send().await? {
                return Ok(true);
            }
        }
        Err(io::Error::other("the share kept changing"))
    }

    async fn sweep(&self, now: u64, tombstone_max_age_secs: u64) -> io::Result<()> {
        let shares = self.list_all("s/", vec![Include::CustomMetadata]);
        for object in shares.into_send().await? {
            // One unreadable share must not stop the rest from being tidied.
            let Ok(meta) = ShareMeta::of(&object) else {
                continue;
            };
            match meta.ended {
                None if meta.expires_at <= now => {
                    self.bury(&object, meta, TombstoneReason::Expired, now)
                        .into_send()
                        .await?;
                }
                Some((_, when)) if now.saturating_sub(when) > tombstone_max_age_secs => {
                    let delete = self.bucket.delete(object.key());
                    delete.into_send().await.map_err(failed)?;
                }
                _ => {}
            }
        }
        Ok(())
    }

    async fn list_by_owner(&self, owner: [u8; 32]) -> io::Result<Vec<(String, u64, u64)>> {
        let prefix = format!("o/{}/", hex::encode(owner));
        let markers = self.list_all(&prefix, vec![Include::CustomMetadata]);
        markers
            .into_send()
            .await?
            .iter()
            .map(|object| {
                let meta = ShareMeta::of(object)?;
                let token = object.key()[prefix.len()..].to_string();
                Ok((token, meta.created_at, meta.expires_at))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_metadata_round_trips() {
        for ended in [
            None,
            Some((TombstoneReason::Expired, 30)),
            Some((TombstoneReason::Revoked, 40)),
        ] {
            let meta = ShareMeta {
                owner: [7; 32],
                created_at: 10,
                expires_at: 20,
                ended,
            };
            assert_eq!(ShareMeta::decode(&meta.encode()), Some(meta));
        }
    }

    /// A tombstone that lost its reason or date must not read as a live share.
    #[test]
    fn damaged_metadata_is_refused() {
        let ended = ShareMeta {
            owner: [7; 32],
            created_at: 10,
            expires_at: 20,
            ended: Some((TombstoneReason::Revoked, 40)),
        }
        .encode();
        for name in ["owner", "created", "expires", "ended", "reason"] {
            let mut damaged = ended.clone();
            damaged.remove(name);
            assert_eq!(ShareMeta::decode(&damaged), None, "without {name}");
        }
        let mut unknown = ended;
        unknown.insert("reason".into(), "other".into());
        assert_eq!(ShareMeta::decode(&unknown), None);
    }
}
