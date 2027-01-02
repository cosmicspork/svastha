//! Signed role statements: what the owner lets one person do with their record.
//!
//! A grant at the relay says who may fetch ciphertext. It says nothing about
//! what they may do with it, and the relay is not trusted to say so. A role
//! statement does: the owner signs "this key has this role, for these
//! categories", and every reader checks it offline.
//!
//! Statements are append-only. The one in force for a person is the latest, by
//! [`RoleStatement::issued_at`] and then by id, so a change is a new statement
//! and nothing is rewritten. `role` and `categories` are opaque strings here, as
//! `key` is in [`crate::curation`]: a reader that does not know a role must
//! treat it as the least one, never fall back to an earlier statement.
//!
//! `spec/README.md` is authoritative and `spec/vectors/role.json` pins the bytes.

use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Domain tag for the statement id. Version-independent, like the event-id tag,
/// so a statement keeps one id whatever build wrote it.
const DOMAIN_ROLE_ID: &[u8] = b"svastha/role-id\0";

/// What the owner states. Build a signed one with
/// [`crate::keys::Identity::sign_role`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoleStatement {
    /// The Ed25519 identity the statement is about.
    #[serde(with = "hex_bytes")]
    pub grantee: [u8; 32],
    /// The role's wire name, such as `viewer`.
    pub role: String,
    /// The categories the role covers. One that is not listed is not covered.
    pub categories: Vec<String>,
    /// False closes the role: the person has none from here on.
    pub open: bool,
    /// Ids of entries the grantee wrote that the owner had accepted when this
    /// statement narrowed or closed a role that could write. They stay valid;
    /// anything else by that author does not.
    #[serde(default, skip_serializing_if = "Vec::is_empty", with = "hex_ids")]
    pub accepted: Vec<[u8; 32]>,
    /// The owner's clock in Unix milliseconds. It orders the owner's own
    /// statements and nothing else.
    pub issued_at: i64,
}

impl RoleStatement {
    /// Sort and de-duplicate the lists, so one meaning has one encoding.
    pub(crate) fn normalize(&mut self) {
        self.categories.sort();
        self.categories.dedup();
        self.accepted.sort();
        self.accepted.dedup();
    }

    /// The canonical encoding: fixed-width fields raw, strings and lists
    /// length-prefixed, integers big-endian, as in the rest of the contract.
    pub fn canonical_bytes(&self) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&self.grantee);
        put_str(&mut out, &self.role);
        put_len(&mut out, self.categories.len());
        for category in &self.categories {
            put_str(&mut out, category);
        }
        out.push(u8::from(self.open));
        put_len(&mut out, self.accepted.len());
        for id in &self.accepted {
            out.extend_from_slice(id);
        }
        out.extend_from_slice(&self.issued_at.to_be_bytes());
        out
    }
}

/// A [`RoleStatement`] signed by the owner. Serializes flat: the statement's
/// fields plus `id`, `author` and `signature`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedRoleStatement {
    #[serde(flatten)]
    pub statement: RoleStatement,
    #[serde(with = "hex_bytes")]
    id: [u8; 32],
    /// The owner: the verification key, and part of the id.
    #[serde(with = "hex_bytes")]
    pub author: [u8; 32],
    #[serde(with = "hex_bytes")]
    signature: [u8; 64],
}

impl SignedRoleStatement {
    pub(crate) fn sign(statement: RoleStatement, signer: &crate::keys::Identity) -> Self {
        let author = signer.verifying_key().to_bytes();
        let id = statement_id(&author, &statement);
        let signature = signer.sign(&signing_bytes(&id)).to_bytes();
        Self {
            statement,
            id,
            author,
            signature,
        }
    }

    pub fn id_hex(&self) -> String {
        hex::encode(self.id)
    }

    /// The id must be the one the fields hash to, and the signature must bind it
    /// to `author`. This says who signed it, not that they own the record: the
    /// caller compares `author` with the owner it expects.
    pub fn verify(&self) -> bool {
        if self.id != statement_id(&self.author, &self.statement) {
            return false;
        }
        let Ok(author) = VerifyingKey::from_bytes(&self.author) else {
            return false;
        };
        let signature = Signature::from_bytes(&self.signature);
        crate::keys::verify(&author, &signing_bytes(&self.id), &signature)
    }
}

/// `SHA-256( tag ‖ author ‖ canonical )`. The author is inside, so two owners
/// stating the same thing have two ids.
fn statement_id(author: &[u8; 32], statement: &RoleStatement) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(DOMAIN_ROLE_ID);
    hasher.update(author);
    hasher.update(statement.canonical_bytes());
    hasher.finalize().into()
}

fn signing_bytes(id: &[u8; 32]) -> Vec<u8> {
    let mut out = crate::version_label("role").into_bytes();
    out.extend_from_slice(id);
    out
}

// The contract's length-prefix scheme, kept local as in `curation.rs`.

fn put_len(out: &mut Vec<u8>, len: usize) {
    out.extend_from_slice(&(len as u32).to_be_bytes());
}

fn put_str(out: &mut Vec<u8>, s: &str) {
    put_len(out, s.len());
    out.extend_from_slice(s.as_bytes());
}

mod hex_bytes {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer, const N: usize>(
        bytes: &[u8; N],
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&hex::encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>, const N: usize>(
        deserializer: D,
    ) -> Result<[u8; N], D::Error> {
        let s = String::deserialize(deserializer)?;
        hex::decode(&s)
            .map_err(serde::de::Error::custom)?
            .try_into()
            .map_err(|_| serde::de::Error::custom("wrong byte length"))
    }
}

mod hex_ids {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S: Serializer>(ids: &[[u8; 32]], serializer: S) -> Result<S::Ok, S::Error> {
        let hex: Vec<String> = ids.iter().map(hex::encode).collect();
        hex.serialize(serializer)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Vec<[u8; 32]>, D::Error> {
        Vec::<String>::deserialize(deserializer)?
            .iter()
            .map(|s| {
                hex::decode(s)
                    .map_err(serde::de::Error::custom)?
                    .try_into()
                    .map_err(|_| serde::de::Error::custom("wrong byte length"))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::Identity;
    use serde_json::{json, Value};

    fn statement(owner: &Identity) -> SignedRoleStatement {
        owner.sign_role(RoleStatement {
            grantee: [7; 32],
            role: "viewer".into(),
            categories: vec!["vital".into(), "med".into(), "med".into()],
            open: true,
            accepted: vec![[2; 32], [1; 32]],
            issued_at: 1_700_000_000_000,
        })
    }

    #[test]
    fn signs_and_verifies_with_sorted_lists() {
        let owner = Identity::from_seed(b"owner seed");
        let signed = statement(&owner);
        assert!(signed.verify());
        assert_eq!(signed.author, owner.verifying_key().to_bytes());
        assert_eq!(signed.statement.categories, ["med", "vital"]);
        assert_eq!(signed.statement.accepted, [[1; 32], [2; 32]]);
    }

    /// Every field is covered: changing any one of them breaks the signature,
    /// even when the forger recomputes the id to match.
    #[test]
    fn tampering_with_any_field_fails() {
        let owner = Identity::from_seed(b"owner seed");
        let good = serde_json::to_value(statement(&owner)).unwrap();
        let cases: [(&str, Value); 7] = [
            ("grantee", json!(hex::encode([8u8; 32]))),
            ("role", json!("co_manager")),
            ("categories", json!(["cycle", "med", "vital"])),
            ("open", json!(false)),
            ("accepted", json!([])),
            ("issued_at", json!(1_700_000_000_001i64)),
            (
                "author",
                json!(hex::encode(
                    Identity::from_seed(b"attacker").verifying_key().to_bytes()
                )),
            ),
        ];
        for (field, value) in cases {
            let mut forged = good.clone();
            assert_ne!(forged[field], value, "{field} case changes nothing");
            forged[field] = value;
            let mut forged: SignedRoleStatement = serde_json::from_value(forged).unwrap();
            assert!(!forged.verify(), "{field}, old id");
            forged.id = statement_id(&forged.author, &forged.statement);
            assert!(!forged.verify(), "{field}, recomputed id");
        }
    }

    /// Two category lists that would run together without length prefixes.
    #[test]
    fn category_boundaries_are_part_of_the_encoding() {
        let of = |categories: &[&str]| {
            RoleStatement {
                grantee: [0; 32],
                role: "viewer".into(),
                categories: categories.iter().map(|c| c.to_string()).collect(),
                open: true,
                accepted: vec![],
                issued_at: 0,
            }
            .canonical_bytes()
        };
        assert_ne!(of(&["ab", "c"]), of(&["a", "bc"]));
        assert_ne!(of(&["ab"]), of(&["a", "b"]));
    }

    #[derive(Deserialize)]
    struct VectorFile {
        contract_version: u32,
        statements: Vec<RoleVector>,
    }

    #[derive(Deserialize)]
    struct RoleVector {
        note: String,
        valid: bool,
        signer_seed_hex: Option<String>,
        canon_hex: Option<String>,
        statement: SignedRoleStatement,
    }

    #[test]
    fn matches_spec_vectors() {
        let file: VectorFile =
            serde_json::from_str(include_str!("../../../spec/vectors/role.json")).unwrap();
        assert_eq!(file.contract_version, crate::CONTRACT_VERSION);
        assert!(file.statements.iter().any(|v| v.valid));
        for v in &file.statements {
            assert_eq!(v.statement.verify(), v.valid, "{}", v.note);
            if let Some(seed) = &v.signer_seed_hex {
                let canon = v.statement.statement.canonical_bytes();
                assert_eq!(&hex::encode(canon), v.canon_hex.as_ref().unwrap());
                let signer = Identity::from_seed(&hex::decode(seed).unwrap());
                assert_eq!(signer.sign_role(v.statement.statement.clone()), v.statement);
            }
        }
    }
}
