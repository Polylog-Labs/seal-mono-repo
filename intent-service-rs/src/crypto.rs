use crate::xwing::{self, PublicKey, SecretKey, Use};
#[cfg(test)]
use crate::xwing::{CIPHERTEXT_BYTES, SharedSecret};
use anyhow::{Result, ensure};
use chacha20poly1305::{
    ChaCha20Poly1305, KeyInit,
    aead::{Aead, Payload},
};
use hmac::{Hmac, Mac};
use rand::RngCore;
#[cfg(test)]
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub fn random_key() -> [u8; 32] {
    let mut key = [0; 32];
    rand::thread_rng().fill_bytes(&mut key);
    key
}
pub fn decode(value: &str) -> Result<Vec<u8>> {
    Ok(hex::decode(value.strip_prefix("0x").unwrap_or(value))?)
}
pub fn fixed<const N: usize>(value: &str) -> Result<[u8; N]> {
    ensure!(
        value.len() == N * 2 || (value.starts_with("0x") && value.len() == N * 2 + 2),
        "Invalid fixed-width value"
    );
    decode(value)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("Invalid fixed-width value"))
}
pub fn id_hash(id: &str) -> Result<[u8; 32]> {
    ensure!(
        id.len() == 64
            && id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "Invalid submission capability"
    );
    Ok(Sha256::digest(format!("seal.relay-intent-id:{id}")).into())
}
pub fn mac(secret: &[u8], bytes: &[u8]) -> String {
    let mut h = <Hmac<Sha256> as Mac>::new_from_slice(secret).expect("HMAC key");
    h.update(bytes);
    hex::encode(h.finalize().into_bytes())
}
pub fn verify_mac(secret: &[u8], bytes: &[u8], signature: &str) -> Result<()> {
    let mut h = <Hmac<Sha256> as Mac>::new_from_slice(secret).expect("HMAC key");
    h.update(bytes);
    h.verify_slice(&fixed::<32>(signature)?)
        .map_err(|_| anyhow::anyhow!("Invalid quote authentication"))
}
/// Wire format used by the cross-language X-Wing test vectors.
#[cfg(test)]
const ENVELOPE_VERSION: u8 = 3;

#[cfg(test)]
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Envelope {
    pub version: u8,
    pub suite: u8,
    pub kem_ciphertext: String,
    pub nonce: String,
    pub ciphertext: String,
}
#[cfg(test)]
fn prefixed(text: &str, bytes: usize) -> Result<Vec<u8>> {
    xwing::lower_hex(
        text.strip_prefix("0x")
            .ok_or_else(|| anyhow::anyhow!("Invalid hex value"))?,
        bytes,
    )
}
#[cfg(test)]
impl Envelope {
    /// The parts of an envelope this process sealed, whatever their size.
    fn raw(&self) -> Result<(Vec<u8>, [u8; 12], Vec<u8>)> {
        Ok((
            prefixed(&self.kem_ciphertext, CIPHERTEXT_BYTES)?,
            prefixed(&self.nonce, 12)?
                .try_into()
                .expect("twelve bytes checked"),
            decode(&self.ciphertext)?,
        ))
    }
    fn new(
        kem_ciphertext: &[u8; CIPHERTEXT_BYTES],
        shared: &SharedSecret,
        nonce: [u8; 12],
        aad: &[u8],
        bytes: &[u8],
    ) -> Result<Self> {
        let key = shared.expand(b"seal.xwing.relay-key");
        let ciphertext = ChaCha20Poly1305::new((&*key).into())
            .encrypt((&nonce).into(), Payload { msg: bytes, aad })
            .map_err(|_| anyhow::anyhow!("Encryption failed"))?;
        Ok(Self {
            version: ENVELOPE_VERSION,
            suite: xwing::SUITE,
            kem_ciphertext: format!("0x{}", hex::encode(kem_ciphertext)),
            nonce: format!("0x{}", hex::encode(nonce)),
            ciphertext: format!("0x{}", hex::encode(ciphertext)),
        })
    }
}
#[cfg(test)]
pub fn seal(receiver: &PublicKey, aad: &[u8], bytes: &[u8]) -> Result<Envelope> {
    let mut nonce = [0; 12];
    rand::thread_rng().fill_bytes(&mut nonce);
    let (ciphertext, shared) = xwing::encapsulate(receiver);
    Envelope::new(&ciphertext, &shared, nonce, aad, bytes)
}
/// `seal` with its encapsulation seed and nonce derived from `key`, the receiver, the context and
/// the message. The same message sealed twice gives the same envelope, so a retried request is
/// recognized as one. `key` is `xwing::queue_seal_key`.
#[cfg(test)]
pub fn seal_deterministic(
    receiver: &PublicKey,
    aad: &[u8],
    bytes: &[u8],
    key: &[u8; 32],
) -> Result<Envelope> {
    let derive = |label: &str| {
        let mut h = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("HMAC key");
        h.update(label.as_bytes());
        h.update(receiver.as_bytes());
        h.update(&(aad.len() as u64).to_be_bytes());
        h.update(aad);
        h.update(bytes);
        Zeroizing::new(<[u8; 32]>::from(h.finalize().into_bytes()))
    };
    let mut seed = Zeroizing::new([0; xwing::ENCAPSULATION_SEED_BYTES]);
    seed[..32].copy_from_slice(derive("seal.xwing.relay-eseed-m").as_slice());
    seed[32..].copy_from_slice(derive("seal.xwing.relay-eseed-x").as_slice());
    let nonce: [u8; 12] = derive("seal.xwing.relay-nonce")[..12]
        .try_into()
        .expect("12 bytes");
    let (ciphertext, shared) = xwing::encapsulate_from(receiver, &seed);
    Envelope::new(&ciphertext, &shared, nonce, aad, bytes)
}
/// `seal_deterministic`'s parts: the KEM ciphertext, the nonce and the sealed bytes with their tag.
#[cfg(test)]
pub fn seal_parts_deterministic(
    receiver: &PublicKey,
    aad: &[u8],
    bytes: &[u8],
    key: &[u8; 32],
) -> Result<(Vec<u8>, [u8; 12], Vec<u8>)> {
    let envelope = seal_deterministic(receiver, aad, bytes, key)?;
    let (kem_ciphertext, nonce, sealed) = envelope.raw()?;
    Ok((kem_ciphertext, nonce, sealed))
}
/// Opens sealed bytes from their KEM ciphertext and nonce, whatever their encoding on the wire.
pub fn open_parts(
    secret: &SecretKey,
    aad: &[u8],
    kem_ciphertext: &[u8],
    nonce: [u8; 12],
    sealed: &[u8],
) -> Result<Vec<u8>> {
    let key = secret
        .decapsulate(kem_ciphertext)
        .ok_or_else(|| anyhow::anyhow!("Submission authentication failed"))?
        .expand(b"seal.xwing.relay-key");
    ChaCha20Poly1305::new((&*key).into())
        .decrypt((&nonce).into(), Payload { msg: sealed, aad })
        .map_err(|_| anyhow::anyhow!("Submission authentication failed"))
}

/// What the relayer does with `SEAL_SUBMISSION_SEED`: opens submissions, seals its own rows, and
/// names the nullifiers its jobs reserve.
#[derive(Clone)]
pub struct SubmissionKeys {
    secret: SecretKey,
    mac: Zeroizing<[u8; 32]>,
}
impl SubmissionKeys {
    pub fn new(seed: &[u8; 32]) -> Self {
        Self {
            secret: SecretKey::new(seed, Use::Submission),
            mac: xwing::queue_mac_key(seed),
        }
    }
    pub fn public(&self) -> &PublicKey {
        self.secret.public()
    }
    /// Opens the hex-encoded envelope in the shared X-Wing test vectors.
    #[cfg(test)]
    pub fn open(&self, aad: &[u8], envelope: &Envelope) -> Result<Vec<u8>> {
        let (kem_ciphertext, nonce, sealed) = envelope.raw()?;
        open_parts(&self.secret, aad, &kem_ciphertext, nonce, &sealed)
    }
    /// Opens a hash-based pool submission (`domain::relay::Envelope`).
    pub fn open_relay(
        &self,
        aad: &[u8],
        envelope: &crate::domain::relay::Envelope,
    ) -> Result<Vec<u8>> {
        let (kem_ciphertext, nonce, sealed) = envelope.parts()?;
        open_parts(&self.secret, aad, &kem_ciphertext, nonce, &sealed)
    }
    #[cfg(test)]
    pub fn seal(&self, aad: &[u8], bytes: &[u8]) -> Result<Envelope> {
        seal(self.public(), aad, bytes)
    }
    pub fn mac(&self, nullifier: &[u8]) -> String {
        mac(self.mac.as_slice(), nullifier)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::xwing::vectors::{self, bytes as vector_bytes, text};
    use serde_json::Value;

    /// The shared vector pads JSON to its size class with spaces.
    fn pad(json: &str, class: usize) -> Zeroizing<Vec<u8>> {
        let mut bytes = json.as_bytes().to_vec();
        assert!(bytes.len() <= class);
        bytes.resize(class, b' ');
        Zeroizing::new(bytes)
    }

    fn keys(seed: &Value, name: &str) -> SubmissionKeys {
        SubmissionKeys::new(&vectors::fixed(seed, name))
    }

    #[test]
    fn a_deterministic_envelope_repeats_only_for_the_same_message() {
        let secret = SubmissionKeys::new(&random_key());
        let receiver = secret.public();
        let e = seal_deterministic(receiver, b"intent-1", b"pair", &[3; 32]).unwrap();
        assert_eq!(secret.open(b"intent-1", &e).unwrap(), b"pair");
        let again = seal_deterministic(receiver, b"intent-1", b"pair", &[3; 32]).unwrap();
        assert_eq!(
            serde_json::to_value(&e).unwrap(),
            serde_json::to_value(&again).unwrap()
        );
        let other_key = SubmissionKeys::new(&random_key());
        for other in [
            seal_deterministic(receiver, b"intent-2", b"pair", &[3; 32]).unwrap(),
            seal_deterministic(receiver, b"intent-1", b"pair2", &[3; 32]).unwrap(),
            seal_deterministic(receiver, b"intent-1", b"pair", &[4; 32]).unwrap(),
            seal_deterministic(other_key.public(), b"intent-1", b"pair", &[3; 32]).unwrap(),
        ] {
            assert_ne!(other.nonce, e.nonce);
            assert_ne!(other.kem_ciphertext, e.kem_ciphertext);
        }
    }

    #[test]
    fn envelope_binds_recipient_and_context() {
        let secret = SubmissionKeys::new(&random_key());
        let e = secret.seal(b"intent-1", b"private proof").unwrap();
        assert_eq!(secret.open(b"intent-1", &e).unwrap(), b"private proof");
        assert!(secret.open(b"intent-2", &e).is_err());
        assert!(
            SubmissionKeys::new(&random_key())
                .open(b"intent-1", &e)
                .is_err()
        );
    }

    #[test]
    fn relay_envelopes_match_the_shared_vectors() {
        let v = vectors::load();
        let relay = &v["relay"];
        let accepted = &relay["accepted"];
        let class = accepted["class"].as_u64().unwrap() as usize;
        let envelope: Envelope = serde_json::from_value(accepted["envelope"].clone()).unwrap();
        let secret = keys(accepted, "submissionSeed");
        let aad = text(accepted, "aad").as_bytes();
        let json = pad(text(accepted, "json"), class);
        assert_eq!(secret.open(aad, &envelope).unwrap(), *json);
        let seed = Zeroizing::new(vectors::fixed(accepted, "eseed"));
        let (ct, shared) = xwing::encapsulate_from(secret.public(), &seed);
        assert_eq!(hex::encode(shared.bytes()), text(accepted, "sharedSecret"));
        let nonce = fixed(text(&accepted["envelope"], "nonce")).unwrap();
        let sealed = Envelope::new(&ct, &shared, nonce, aad, &json).unwrap();
        assert_eq!(serde_json::to_value(sealed).unwrap(), accepted["envelope"]);

        let d = &relay["deterministic"];
        let class = d["class"].as_u64().unwrap() as usize;
        let sealed = seal_deterministic(
            &PublicKey::from_hex(text(d, "ek")).unwrap(),
            text(d, "aad").as_bytes(),
            &pad(text(d, "json"), class),
            &xwing::queue_seal_key(&vector_bytes(d, "quoteKey")),
        )
        .unwrap();
        assert_eq!(sealed.nonce, format!("0x{}", text(d, "nonce")));
        assert_eq!(
            hex::encode(Sha256::digest(serde_json::to_vec(&sealed).unwrap())),
            text(d, "envelopeSha256")
        );

        let rest = &relay["atRest"];
        let envelope: Envelope = serde_json::from_value(rest["envelope"].clone()).unwrap();
        assert_eq!(
            secret
                .open(text(rest, "aad").as_bytes(), &envelope)
                .unwrap(),
            text(rest, "plaintext").as_bytes()
        );

        for case in relay["rejected"].as_array().unwrap() {
            let mut value = case["envelope"].clone();
            if value["ciphertext"] == "<relay.accepted>" {
                value["ciphertext"] = accepted["envelope"]["ciphertext"].clone();
            }
            // Frame size is checked separately by `domain::relay`.
            if case["reason"] == "format" {
                continue;
            }
            let opened = serde_json::from_value::<Envelope>(value).map_err(anyhow::Error::from);
            if let Ok(envelope) = opened {
                assert!(
                    keys(case, "submissionSeed")
                        .open(text(case, "aad").as_bytes(), &envelope)
                        .is_err(),
                    "{}",
                    case["name"]
                );
            }
        }
    }
}
