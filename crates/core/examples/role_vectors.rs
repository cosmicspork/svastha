//! Generates `spec/vectors/role.json` from the implementation. Run:
//!   cargo run -p svastha-core --example role_vectors > spec/vectors/role.json
//! The committed vectors are the frozen output of this; rerun only on a
//! deliberate contract change.

use serde_json::{json, Value};
use svastha_core::keys::Identity;
use svastha_core::role::RoleStatement;
use svastha_core::CONTRACT_VERSION;

// Same seed the other vectors use.
const SIGNER_SEED_HEX: &str = "0102030405060708090a0b0c0d0e0f10";

fn main() {
    let signer = Identity::from_seed(&hex::decode(SIGNER_SEED_HEX).unwrap());
    let grantee = Identity::from_seed(b"grantee seed")
        .verifying_key()
        .to_bytes();
    let base = RoleStatement {
        grantee,
        role: "viewer".into(),
        categories: vec!["med".into(), "symptom".into(), "vital".into()],
        open: true,
        accepted: vec![],
        issued_at: 1_700_000_000_000,
    };
    let valid = |note: &str, statement: RoleStatement| {
        let signed = signer.sign_role(statement);
        json!({
            "note": note,
            "valid": true,
            "signer_seed_hex": SIGNER_SEED_HEX,
            "canon_hex": hex::encode(signed.statement.canonical_bytes()),
            "statement": signed,
        })
    };
    let opened = valid("a viewer of three categories", base.clone());
    let closed = valid(
        "a closing statement that keeps two accepted entries",
        RoleStatement {
            role: "co_manager".into(),
            open: false,
            accepted: vec![[0x11; 32], [0x22; 32]],
            issued_at: 1_700_000_100_000,
            ..base
        },
    );
    let tampered = |note: &str, field: &str, value: Value| {
        let mut statement = opened["statement"].clone();
        statement[field] = value;
        json!({ "note": note, "valid": false, "statement": statement })
    };
    let attacker = Identity::from_seed(b"attacker seed")
        .verifying_key()
        .to_bytes();
    let file = json!({
        "contract_version": CONTRACT_VERSION,
        "statements": [
            opened,
            closed,
            tampered("a raised role", "role", json!("co_manager")),
            tampered("an added category", "categories", json!(["cycle", "med", "symptom", "vital"])),
            tampered("a wrong author", "author", json!(hex::encode(attacker))),
        ],
    });
    println!("{}", serde_json::to_string_pretty(&file).unwrap());
}
