//! Same 32-part SHA-256 puzzle as apps/testnet-links/work.ts. The relayer
//! keeps no challenge records. A receipt is a random per-tab capability.
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

const PARTS: usize = 32;
pub(super) const BITS: u32 = 15;
pub(super) const LIFETIME_MS: u64 = 600_000;
pub(super) type Receipt = [u8; 32];

pub(super) fn receipt(token: &str) -> Option<Receipt> {
    if token.len() != 64
        || !token
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return None;
    }
    Some(Sha256::digest(token.as_bytes()).into())
}

pub(super) fn seed(key: &[u8; 32], id: &Receipt, until: u64) -> [u8; 32] {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("fixed size HMAC key");
    mac.update(id);
    mac.update(&until.to_be_bytes());
    mac.finalize().into_bytes().into()
}

pub(super) fn valid(key: &[u8; 32], id: &Receipt, until: u64, nonces: &[u32], now: u64) -> bool {
    if nonces.len() != PARTS || until <= now || until > now.saturating_add(LIFETIME_MS) {
        return false;
    }
    let prefix = Sha256::new().chain_update(seed(key, id, until));
    nonces.iter().enumerate().all(|(part, nonce)| {
        let hash = prefix
            .clone()
            .chain_update([part as u8])
            .chain_update(nonce.to_be_bytes())
            .finalize();
        u32::from_be_bytes(hash[..4].try_into().unwrap()).leading_zeros() >= BITS
    })
}

#[cfg(test)]
#[test]
fn wallet_worker_vector_expires_and_is_bound_to_one_receipt() {
    let key = [11; 32];
    let id = receipt(&"12".repeat(32)).unwrap();
    let until = 1_921_343_456_000;
    let proof = [
        6144, 11292, 12895, 4598, 557, 81970, 42199, 24020, 35702, 60097, 58434, 18261, 3634,
        197286, 42727, 31895, 40957, 51334, 29899, 1598, 40137, 6707, 10779, 1982, 4999, 1121,
        3959, 18067, 54689, 114332, 8727, 17624,
    ];
    let verify = |token: &Receipt, nonces: &[u32], at| valid(&key, token, until, nonces, at);
    assert!(verify(&id, &proof, until - 1));
    assert!(!verify(&id, &proof, until));
    assert!(!verify(&id, &proof, until - LIFETIME_MS - 1));
    assert!(!verify(&[2; 32], &proof, until - 1));
    assert!(!verify(&id, &proof[..31], until - 1));
    assert!(receipt(&"ax".repeat(32)).is_none());
}
