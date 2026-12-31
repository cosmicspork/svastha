//! Web Push without OpenSSL: the marker sealed to a subscription (RFC 8291 over
//! RFC 8188's `aes128gcm`), a VAPID signature (RFC 8292), and a `fetch`.

use std::io;
use std::sync::Arc;

use aes_gcm::{aead::Aead, Aes128Gcm, KeyInit};
use async_trait::async_trait;
use base64::{
    alphabet,
    engine::{
        general_purpose::URL_SAFE_NO_PAD, DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig,
    },
    Engine,
};
use hkdf::Hkdf;
use p256::{
    ecdh::diffie_hellman,
    ecdsa::{signature::Signer, Signature, SigningKey},
    elliptic_curve::sec1::ToEncodedPoint,
    PublicKey, SecretKey,
};
use sha2::Sha256;
use svastha_relay::core::push::{PushSender, PushStore, Subscription, PUSH_MARKER};
use worker::{
    console_warn, send::IntoSendFuture, wasm_bindgen::JsValue, Context, Env, Fetch, Method,
    Request, RequestInit, Url,
};

use crate::identity::Identities;

/// How long a push service may hold a message for a phone that is off. The most
/// they allow, as in the container.
const TTL_SECS: u32 = 28 * 24 * 60 * 60;
/// How long a VAPID token lasts. Services refuse more than a day.
const TOKEN_SECS: u64 = 12 * 60 * 60;
/// The record size an `aes128gcm` body declares. One record holds everything.
const RECORD_SIZE: u32 = 4096;

/// Browsers and key generators disagree about padding.
const BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::URL_SAFE,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// The operator's VAPID keypair and contact. The private half only signs.
pub struct Vapid {
    subject: String,
    public_key: String,
    signing_key: SigningKey,
}

impl Vapid {
    /// All three settings turn push on and none leaves it off. Anything between
    /// is an error, because it would be a relay that silently never pushes.
    pub fn from_env(env: &Env) -> worker::Result<Option<Self>> {
        let read = |name: &str| crate::var(env, &format!("SVASTHA_RELAY_VAPID_{name}"));
        match (read("PRIVATE"), read("PUBLIC"), read("SUBJECT")) {
            (None, None, None) => Ok(None),
            (Some(private), Some(public), Some(subject)) => Self::new(&private, public, subject)
                .map(Some)
                .map_err(Into::into),
            _ => {
                Err("set all of SVASTHA_RELAY_VAPID_PRIVATE, _PUBLIC and _SUBJECT, or none".into())
            }
        }
    }

    fn new(private: &str, public_key: String, subject: String) -> Result<Self, String> {
        let bytes = BASE64.decode(private).map_err(|e| e.to_string())?;
        let signing_key = SigningKey::from_slice(&bytes)
            .map_err(|_| "SVASTHA_RELAY_VAPID_PRIVATE is not a P-256 private key")?;
        let actual = signing_key.verifying_key().to_encoded_point(false);
        // Clients subscribe with the public key, so a mismatched pair would be
        // refused by every push service, one silent failure at a time.
        if BASE64.decode(&public_key).ok().as_deref() != Some(actual.as_bytes()) {
            return Err("SVASTHA_RELAY_VAPID_PUBLIC does not match the private key".into());
        }
        Ok(Self {
            subject,
            public_key,
            signing_key,
        })
    }

    /// The `Authorization` header for one push service, named by its origin.
    fn authorization(&self, audience: &str, now: u64) -> String {
        let claims = serde_json::json!({
            "aud": audience,
            "exp": now + TOKEN_SECS,
            "sub": self.subject,
        });
        let encode = |part: &[u8]| URL_SAFE_NO_PAD.encode(part);
        let signed = format!(
            "{}.{}",
            encode(br#"{"typ":"JWT","alg":"ES256"}"#),
            encode(claims.to_string().as_bytes())
        );
        let signature: Signature = self.signing_key.sign(signed.as_bytes());
        let token = format!("{signed}.{}", encode(&signature.to_bytes()));
        let key = self.signing_key.verifying_key().to_encoded_point(false);
        format!("vapid t={token}, k={}", encode(key.as_bytes()))
    }
}

/// Seal `message` to a subscription as an `aes128gcm` body. `sender` and `salt`
/// must be fresh for every message.
fn seal(
    message: &[u8],
    p256dh: &str,
    auth: &str,
    sender: &SecretKey,
    salt: [u8; 16],
) -> Result<Vec<u8>, &'static str> {
    let p256dh = BASE64.decode(p256dh).map_err(|_| "p256dh is not base64")?;
    let auth = BASE64.decode(auth).map_err(|_| "auth is not base64")?;
    let receiver = PublicKey::from_sec1_bytes(&p256dh).map_err(|_| "p256dh is not a point")?;
    let receiver_bytes = receiver.to_encoded_point(false);
    let sender_bytes = sender.public_key().to_encoded_point(false);

    let shared = diffie_hellman(sender.to_nonzero_scalar(), receiver.as_affine());
    let info = [
        b"WebPush: info\0",
        receiver_bytes.as_bytes(),
        sender_bytes.as_bytes(),
    ]
    .concat();
    let mut ikm = [0; 32];
    expand(&auth, shared.raw_secret_bytes(), &info, &mut ikm);
    let mut key = [0; 16];
    expand(&salt, &ikm, b"Content-Encoding: aes128gcm\0", &mut key);
    let mut nonce = [0; 12];
    expand(&salt, &ikm, b"Content-Encoding: nonce\0", &mut nonce);

    // 0x02 marks the last record, with no padding after it.
    let record = [message, &[2]].concat();
    let sealed = Aes128Gcm::new(&key.into())
        .encrypt(&nonce.into(), record.as_slice())
        .map_err(|_| "encryption failed")?;

    let sender_len = sender_bytes.len() as u8;
    Ok([
        &salt,
        &RECORD_SIZE.to_be_bytes()[..],
        &[sender_len],
        sender_bytes.as_bytes(),
        &sealed,
    ]
    .concat())
}

fn expand(salt: &[u8], secret: &[u8], info: &[u8], out: &mut [u8]) {
    Hkdf::<Sha256>::new(Some(salt), secret)
        .expand(info, out)
        .expect("HKDF-SHA256 yields far more than 32 bytes");
}

/// The Web Push transport for one request.
pub struct WebPush {
    vapid: Arc<Vapid>,
    identities: Arc<Identities>,
    ctx: Context,
}

impl WebPush {
    pub fn new(vapid: Vapid, identities: Arc<Identities>, ctx: Context) -> Self {
        Self {
            vapid: Arc::new(vapid),
            identities,
            ctx,
        }
    }
}

#[async_trait]
impl PushSender for WebPush {
    fn public_key(&self) -> &str {
        &self.vapid.public_key
    }

    async fn notify(&self, identity: &[u8; 32]) {
        let (vapid, identities) = (self.vapid.clone(), self.identities.clone());
        let identity = *identity;
        // After the response, so a slow push service holds nobody up.
        self.ctx.wait_until(async move {
            if let Err(e) = fan_out(&vapid, &identities, &identity).await {
                console_warn!("push: {e}");
            }
        });
    }
}

/// Push the marker to each subscription, dropping any the service says is gone.
/// Other failures are left for the next poke to retry.
async fn fan_out(vapid: &Vapid, identities: &Identities, identity: &[u8; 32]) -> io::Result<()> {
    let now = crate::now();
    for (sub_key, sub) in identities.claim_push(identity, now).await? {
        match send(vapid, &sub, now).into_send().await {
            Ok(404 | 410) => {
                PushStore::delete(identities, identity, &sub_key).await?;
            }
            Ok(200..=299) => {}
            Ok(status) => console_warn!("push: the service answered {status}"),
            Err(e) => console_warn!("push: send failed: {e}"),
        }
    }
    Ok(())
}

async fn send(vapid: &Vapid, sub: &Subscription, now: u64) -> worker::Result<u16> {
    let endpoint = Url::parse(&sub.endpoint)?;
    let mut salt = [0; 16];
    let mut secret = [0; 32];
    getrandom::getrandom(&mut salt).map_err(|e| e.to_string())?;
    getrandom::getrandom(&mut secret).map_err(|e| e.to_string())?;
    let sender = SecretKey::from_slice(&secret).map_err(|e| e.to_string())?;
    let body = seal(PUSH_MARKER, &sub.keys.p256dh, &sub.keys.auth, &sender, salt)?;

    let mut init = RequestInit::new();
    init.with_method(Method::Post).with_body(Some(JsValue::from(
        worker::js_sys::Uint8Array::from(body.as_slice()),
    )));
    let authorization = vapid.authorization(&endpoint.origin().ascii_serialization(), now);
    for (name, value) in [
        ("authorization", authorization.as_str()),
        ("content-encoding", "aes128gcm"),
        ("content-type", "application/octet-stream"),
        ("ttl", &TTL_SECS.to_string()),
    ] {
        init.headers.set(name, value)?;
    }
    let request = Request::new_with_init(endpoint.as_str(), &init)?;
    Ok(Fetch::Request(request).send().await?.status_code())
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{signature::Verifier, VerifyingKey};

    // RFC 8291, appendix A.
    const MESSAGE: &[u8] = b"When I grow up, I want to be a watermelon";
    const RECEIVER: &str =
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
    const AUTH: &str = "BTBZMqHH6r4Tts7J_aSIgg";
    const SENDER: &str = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
    const SALT: &str = "DGv6ra1nlYgDCS1FRnbzlw";
    const SEALED: &str = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg\
                          Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVB\
                          St2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

    fn sender() -> SecretKey {
        SecretKey::from_slice(&BASE64.decode(SENDER).unwrap()).unwrap()
    }

    fn salt() -> [u8; 16] {
        BASE64.decode(SALT).unwrap().try_into().unwrap()
    }

    #[test]
    fn seals_the_rfc_8291_example() {
        let sealed = seal(MESSAGE, RECEIVER, AUTH, &sender(), salt()).unwrap();
        assert_eq!(URL_SAFE_NO_PAD.encode(sealed), SEALED);
    }

    #[test]
    fn a_malformed_subscription_is_an_error() {
        for (p256dh, auth) in [("", AUTH), ("p", AUTH), ("!!!!", AUTH), (RECEIVER, "!!!!")] {
            assert!(seal(MESSAGE, p256dh, auth, &sender(), salt()).is_err());
        }
    }

    fn vapid() -> Vapid {
        let key = SigningKey::from_slice(&BASE64.decode(SENDER).unwrap()).unwrap();
        let public = key.verifying_key().to_encoded_point(false);
        let public = URL_SAFE_NO_PAD.encode(public.as_bytes());
        Vapid::new(SENDER, public, "mailto:operator@example.com".into()).unwrap()
    }

    #[test]
    fn the_vapid_token_verifies_and_names_its_audience() {
        let vapid = vapid();
        let header = vapid.authorization("https://push.example.com", 1_000);
        let (token, key) = header
            .strip_prefix("vapid t=")
            .and_then(|rest| rest.split_once(", k="))
            .unwrap();
        assert_eq!(key, vapid.public_key);

        let (signed, signature) = token.rsplit_once('.').unwrap();
        let signature = Signature::from_slice(&BASE64.decode(signature).unwrap()).unwrap();
        let key = VerifyingKey::from_sec1_bytes(&BASE64.decode(key).unwrap()).unwrap();
        key.verify(signed.as_bytes(), &signature).unwrap();

        let claims = BASE64.decode(signed.split_once('.').unwrap().1).unwrap();
        let claims: serde_json::Value = serde_json::from_slice(&claims).unwrap();
        assert_eq!(claims["aud"], "https://push.example.com");
        assert_eq!(claims["exp"], 1_000 + TOKEN_SECS);
        assert_eq!(claims["sub"], "mailto:operator@example.com");
    }

    #[test]
    fn a_mismatched_key_pair_is_refused() {
        assert!(Vapid::new(SENDER, RECEIVER.into(), "mailto:a@example.com".into()).is_err());
        assert!(Vapid::new("AAAA", RECEIVER.into(), "mailto:a@example.com".into()).is_err());
    }
}
