//! The SEAL address (docs/hash-based/SPEC.md §4.13, "SEAL addresses"), byte for byte the SDK's
//! (`seal-pool/packages/sdk/src/paymentAddressFormat.ts`, `src/stark/address.ts`); both check
//! `docs/public/spec/seal-address-vectors.json`.
//!
//! Bytes (1,226): suite `0x02` ‖ `pk` (32) ‖ packed X-Wing viewing key (1,189) ‖
//! `keccak256("SEAL address" ‖ the 1,222 bytes before)[0..4]`.
//!
//! Text (1,758 characters): `SEAL_`, the bytes in base 52 (`A`–`Z`, `a`–`z`) as 175 blocks of
//! 7 bytes in 10 letters and a last block of 1 byte in 2 letters, each block a big-endian number
//! with its most significant letter first; then a Luhn mod 52 check letter over the 1,752 letters.
//!
//! It holds no precommitment: a direct payer draws a fresh blind for each payment and sends it in
//! the memo (role 6), so equal payments to one address get unrelated commitments.

use std::fmt;

use alloy::primitives::keccak256;
use anyhow::{Result, anyhow};
use seal_core::{
    hash::{Digest, digest_word, word_digest},
    keys::PoolAccount,
};

use crate::xwing::{EK_BYTES, PublicKey};

pub const PREFIX: &str = "SEAL_";
const ALPHABET: &[u8; 52] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
pub const SUITE: u8 = 0x02;
pub const BYTES: usize = 1226;
const PACKED_KEY: usize = 1189;
const BYTE_BLOCK: usize = 7;
const TEXT_BLOCK: usize = 10;
const LAST_BYTES: usize = BYTES % BYTE_BLOCK;
/// The fewest letters that hold a 1-byte block: 52^2 ≥ 256.
const LAST_TEXT: usize = 2;
const LETTERS: usize = (BYTES - LAST_BYTES) / BYTE_BLOCK * TEXT_BLOCK + LAST_TEXT;
pub const LENGTH: usize = PREFIX.len() + LETTERS + 1;
const PK: usize = 1;
const VIEWING_KEY: usize = PK + 32;
const CHECKSUM: usize = VIEWING_KEY + PACKED_KEY;
const CHECKSUM_DOMAIN: &[u8] = b"SEAL address";
const POLY_BYTES: usize = 384;
const PACKED_POLY: usize = 375;
const POLYNOMIALS: usize = 3;
const Q: u32 = 3329;

/// Why an address was refused, in the order the checks run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Problem {
    Prefix,
    Length,
    Alphabet,
    Check,
    Block,
    Suite,
    Checksum,
    Field,
    Key,
}

impl Problem {
    /// The vectors' name of the check.
    #[cfg(test)]
    fn name(self) -> &'static str {
        match self {
            Problem::Prefix => "prefix",
            Problem::Length => "length",
            Problem::Alphabet => "alphabet",
            Problem::Check => "check",
            Problem::Block => "block",
            Problem::Suite => "suite",
            Problem::Checksum => "checksum",
            Problem::Field => "field",
            Problem::Key => "key",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Problem::Prefix => "A SEAL address starts with SEAL_.",
            Problem::Length => {
                "This SEAL address is incomplete. Copy or scan the complete address again."
            }
            Problem::Alphabet => {
                "A SEAL address has only letters after SEAL_. Copy or scan the complete address again."
            }
            Problem::Check => {
                "This SEAL address has a typo: its check letter does not match. Copy or scan the complete address again."
            }
            Problem::Block => {
                "This SEAL address is damaged. Copy or scan the complete address again."
            }
            Problem::Suite => "This SEAL address is from a version this app does not support.",
            Problem::Checksum => {
                "This SEAL address is damaged: its checksum does not match. Copy or scan the complete address again."
            }
            Problem::Field => {
                "This SEAL address holds an invalid key. Copy or scan the complete address again."
            }
            Problem::Key => {
                "This SEAL address holds an invalid viewing key. Copy or scan the complete address again."
            }
        }
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for Problem {}

/// A decoded SEAL address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SealAddress {
    pub pk: Digest,
    pub viewing_key: PublicKey,
}

fn digit(letter: u8) -> Option<u32> {
    match letter {
        b'A'..=b'Z' => Some((letter - b'A') as u32),
        b'a'..=b'z' => Some((letter - b'a') as u32 + 26),
        _ => None,
    }
}

/// Luhn mod 52 over `digits`, rightmost first; every second one doubled (the rightmost when
/// `double_first`) and its two base-52 digits summed.
fn luhn_sum(digits: &[u32], double_first: bool) -> u32 {
    let mut sum = 0;
    let mut double = double_first;
    for &d in digits.iter().rev() {
        let mut addend = d;
        if double {
            addend *= 2;
            addend = addend / 52 + addend % 52;
        }
        sum += addend;
        double = !double;
    }
    sum % 52
}

/// The Luhn mod 52 check letter of `letters` (all in the alphabet).
pub fn check_letter(letters: &str) -> Result<char> {
    let digits = letters
        .bytes()
        .map(digit)
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| anyhow!("not a base-52 letter"))?;
    Ok(ALPHABET[((52 - luhn_sum(&digits, true)) % 52) as usize] as char)
}

/// The text of the address bytes.
pub fn encode_bytes(bytes: &[u8; BYTES]) -> String {
    let mut letters = Vec::with_capacity(LETTERS);
    for block in bytes.chunks(BYTE_BLOCK) {
        let mut value = block.iter().fold(0u64, |v, &b| (v << 8) | b as u64);
        let count = if block.len() == BYTE_BLOCK {
            TEXT_BLOCK
        } else {
            LAST_TEXT
        };
        let mut digits = vec![0u8; count];
        for d in digits.iter_mut().rev() {
            *d = ALPHABET[(value % 52) as usize];
            value /= 52;
        }
        letters.extend(digits);
    }
    let letters = String::from_utf8(letters).expect("ASCII letters");
    let check = check_letter(&letters).expect("alphabet letters");
    format!("{PREFIX}{letters}{check}")
}

/// The address bytes of a text, after its text checks.
pub fn decode_bytes(text: &str) -> Result<Box<[u8; BYTES]>, Problem> {
    let Some(rest) = text.strip_prefix(PREFIX) else {
        return Err(Problem::Prefix);
    };
    // The SDK counts UTF-16 units; for any text it accepts that is the byte length.
    if text.encode_utf16().count() != LENGTH {
        return Err(Problem::Length);
    }
    let digits = rest
        .bytes()
        .map(digit)
        .collect::<Option<Vec<_>>>()
        .filter(|d| d.len() == LETTERS + 1)
        .ok_or(Problem::Alphabet)?;
    if luhn_sum(&digits, false) != 0 {
        return Err(Problem::Check);
    }
    let mut bytes = Box::new([0u8; BYTES]);
    let mut at = 0;
    for block in bytes.chunks_mut(BYTE_BLOCK) {
        let count = if block.len() == BYTE_BLOCK {
            TEXT_BLOCK
        } else {
            LAST_TEXT
        };
        let value = digits[at..at + count]
            .iter()
            .fold(0u64, |v, &d| v * 52 + d as u64);
        at += count;
        // Each block has one spelling: a value at or above 256^bytes is refused.
        if value >> (8 * block.len()) != 0 {
            return Err(Problem::Block);
        }
        for (i, b) in block.iter_mut().rev().enumerate() {
            *b = (value >> (8 * i)) as u8;
        }
    }
    Ok(bytes)
}

/// The viewing key in 1,189 bytes: each ML-KEM-768 polynomial's 256 coefficients ranked in radix
/// q, first coefficient most significant, as 375 big-endian bytes; then ρ and the X25519 key.
pub fn pack_key(key: &PublicKey) -> [u8; PACKED_KEY] {
    let key = key.as_bytes();
    let mut packed = [0u8; PACKED_KEY];
    for poly in 0..POLYNOMIALS {
        let out = &mut packed[poly * PACKED_POLY..(poly + 1) * PACKED_POLY];
        let src = &key[poly * POLY_BYTES..(poly + 1) * POLY_BYTES];
        for three in src.chunks(3) {
            let a = three[0] as u32 | ((three[1] as u32 & 15) << 8);
            let b = (three[1] as u32 >> 4) | ((three[2] as u32) << 4);
            for c in [a, b] {
                // out = out · q + c, big-endian.
                let mut carry = c;
                for byte in out.iter_mut().rev() {
                    let t = *byte as u32 * Q + carry;
                    *byte = t as u8;
                    carry = t >> 8;
                }
                assert_eq!(carry, 0, "a checked key's coefficients are below q");
            }
        }
    }
    packed[POLYNOMIALS * PACKED_POLY..].copy_from_slice(&key[POLYNOMIALS * POLY_BYTES..]);
    packed
}

/// The 1,216-byte viewing key of its packed form, or `None` when a rank is at or above q^256.
fn unpack_key(packed: &[u8]) -> Option<Box<[u8; EK_BYTES]>> {
    let mut key = Box::new([0u8; EK_BYTES]);
    for poly in 0..POLYNOMIALS {
        let mut value = packed[poly * PACKED_POLY..(poly + 1) * PACKED_POLY].to_vec();
        let mut coefficients = [0u32; 256];
        for c in coefficients.iter_mut().rev() {
            // value, remainder = value / q, value % q.
            let mut rem = 0u32;
            for byte in value.iter_mut() {
                let t = (rem << 8) | *byte as u32;
                *byte = (t / Q) as u8;
                rem = t % Q;
            }
            *c = rem;
        }
        if value.iter().any(|&b| b != 0) {
            return None;
        }
        let dst = &mut key[poly * POLY_BYTES..(poly + 1) * POLY_BYTES];
        for (three, pair) in dst.chunks_mut(3).zip(coefficients.chunks(2)) {
            let (a, b) = (pair[0], pair[1]);
            three[0] = a as u8;
            three[1] = ((a >> 8) | ((b & 15) << 4)) as u8;
            three[2] = (b >> 4) as u8;
        }
    }
    key[POLYNOMIALS * POLY_BYTES..].copy_from_slice(&packed[POLYNOMIALS * PACKED_POLY..]);
    Some(key)
}

fn checksum(body: &[u8]) -> [u8; 4] {
    let mut input = CHECKSUM_DOMAIN.to_vec();
    input.extend_from_slice(body);
    keccak256(input)[..4].try_into().expect("4 bytes")
}

/// The text of an address.
pub fn encode(address: &SealAddress) -> String {
    let mut bytes = Box::new([0u8; BYTES]);
    bytes[0] = SUITE;
    bytes[PK..VIEWING_KEY].copy_from_slice(&digest_word(&address.pk));
    bytes[VIEWING_KEY..CHECKSUM].copy_from_slice(&pack_key(&address.viewing_key));
    let sum = checksum(&bytes[..CHECKSUM]);
    bytes[CHECKSUM..].copy_from_slice(&sum);
    encode_bytes(&bytes)
}

/// Reads a SEAL address: its text (prefix, length, letters, check letter, block ranges), then its
/// bytes (suite, checksum, canonical `pk`, a valid X-Wing key).
pub fn decode(text: &str) -> Result<SealAddress, Problem> {
    let bytes = decode_bytes(text)?;
    if bytes[0] != SUITE {
        return Err(Problem::Suite);
    }
    if checksum(&bytes[..CHECKSUM]) != bytes[CHECKSUM..] {
        return Err(Problem::Checksum);
    }
    let pk_word: [u8; 32] = bytes[PK..VIEWING_KEY].try_into().expect("32 bytes");
    let pk = word_digest(&pk_word).ok_or(Problem::Field)?;
    let key = unpack_key(&bytes[VIEWING_KEY..CHECKSUM]).ok_or(Problem::Key)?;
    let viewing_key = PublicKey::parse(key.as_slice()).map_err(|_| Problem::Key)?;
    Ok(SealAddress { pk, viewing_key })
}

/// The account's SEAL address: its key and its viewing key.
pub fn of_account(account: &PoolAccount, viewing: &PublicKey) -> String {
    encode(&SealAddress {
        pk: account.pk,
        viewing_key: viewing.clone(),
    })
}

#[cfg(test)]
mod tests {
    use alloy::primitives::U256;
    use seal_core::{
        F,
        keys::Account,
        note::{Owner, commitment},
    };
    use serde_json::Value;

    use super::*;
    use crate::memo;

    const VECTORS: &str = include_str!("../../docs/public/spec/seal-address-vectors.json");

    fn vectors() -> Value {
        serde_json::from_str(VECTORS).unwrap()
    }

    fn digest_hex(d: &Digest) -> String {
        format!("0x{}", hex::encode(digest_word(d)))
    }

    #[test]
    fn the_format_constants_match() {
        let v = vectors();
        assert_eq!(v["format"]["prefix"], PREFIX);
        assert_eq!(
            v["format"]["alphabet"],
            std::str::from_utf8(ALPHABET).unwrap()
        );
        assert_eq!(v["format"]["bytes"], BYTES);
        assert_eq!(v["format"]["length"], LENGTH);
    }

    #[test]
    fn accounts_encode_their_addresses() {
        for a in vectors()["accounts"].as_array().unwrap() {
            let root = Account::from_words(a["words"].as_str().unwrap()).unwrap();
            let account = PoolAccount::new(&root, 1, [0; 20]);
            assert_eq!(digest_hex(&account.pk), a["pk"].as_str().unwrap());
            let viewing = memo::viewing_key(&root.viewing);
            assert_eq!(
                hex::encode(viewing.public().as_bytes()),
                a["viewingKey"].as_str().unwrap()
            );
            assert_eq!(
                hex::encode(pack_key(viewing.public())),
                a["packedViewingKey"].as_str().unwrap()
            );
            let text = of_account(&account, viewing.public());
            assert_eq!(text, a["address"].as_str().unwrap());
            assert_eq!(text.len(), LENGTH);
            assert_eq!(
                hex::encode(decode_bytes(&text).unwrap().as_slice()),
                a["bytes"].as_str().unwrap()
            );
            let decoded = decode(&text).unwrap();
            assert_eq!(decoded.pk, account.pk);
            assert_eq!(&decoded.viewing_key, viewing.public());
        }
    }

    #[test]
    fn accepted_addresses_decode_and_encode_again() {
        for a in vectors()["accepted"].as_array().unwrap() {
            let text = a["address"].as_str().unwrap();
            let decoded = decode(text).unwrap();
            assert_eq!(digest_hex(&decoded.pk), a["pk"].as_str().unwrap());
            assert_eq!(
                hex::encode(decoded.viewing_key.as_bytes()),
                a["viewingKey"].as_str().unwrap()
            );
            assert_eq!(encode(&decoded), text);
        }
    }

    /// A direct payment (role 6): the receiver rebuilds the precommitment from its own `pk` and the
    /// memo's blind, and the note's commitment and plaintext are the SDK's byte for byte.
    #[test]
    fn direct_payments_match_the_sdk() {
        let v = vectors();
        let payments = v["directPayments"].as_array().unwrap();
        assert!(payments.len() >= 3);
        let mut cms = std::collections::HashSet::new();
        for d in payments {
            let word = |key: &str| -> [u8; 32] {
                hex::decode(d[key].as_str().unwrap().trim_start_matches("0x"))
                    .unwrap()
                    .try_into()
                    .unwrap()
            };
            let blind: [u32; 7] = serde_json::from_value(d["blind"].clone()).unwrap();
            let owner = Owner {
                pk: word_digest(&word("recipientPk")).unwrap(),
                blind: blind.map(F::new),
            };
            assert_eq!(
                digest_hex(&owner.pre()),
                d["precommitment"].as_str().unwrap()
            );
            let id = U256::from_be_bytes(word("position"));
            let pos = crate::chain::position_of(id).unwrap();
            let shares: u128 = d["shares"].as_str().unwrap().parse().unwrap();
            let cm = commitment(&owner.pre(), &pos.asset(), shares);
            assert_eq!(digest_hex(&cm), d["cm"].as_str().unwrap());
            cms.insert(digest_hex(&cm));
            let chain_id = d["chainId"].as_u64().unwrap();
            let pool: [u8; 20] = hex::decode(d["pool"].as_str().unwrap().trim_start_matches("0x"))
                .unwrap()
                .try_into()
                .unwrap();
            let scope = memo::scope_of(chain_id, &pool);
            assert_eq!(scope, word("scope"));
            let note = memo::SealedNote {
                scope,
                position: word("position"),
                value: shares,
                pre: digest_word(&owner.pre()),
                pending: None,
                blind: Some(blind),
            };
            let plain = memo::plaintext(&note, &[7; 164]).unwrap();
            assert_eq!(hex::encode(*plain), d["plaintext"].as_str().unwrap());
            assert_eq!(memo::read_note(&plain), Some(note));
        }
        // Each blind makes its own commitment, equal amounts to one account included.
        assert_eq!(cms.len(), payments.len());
        for r in v["rejectedDirectPlaintexts"].as_array().unwrap() {
            let plain: [u8; memo::PLAINTEXT_BYTES] = hex::decode(r["plaintext"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            assert_eq!(memo::read_note(&plain), None, "{}", r["name"]);
        }
    }

    #[test]
    fn luhn_letters_match() {
        for v in vectors()["luhn"].as_array().unwrap() {
            let check = check_letter(v["letters"].as_str().unwrap()).unwrap();
            assert_eq!(check.to_string(), v["check"].as_str().unwrap());
        }
    }

    #[test]
    fn rejected_addresses_name_their_problem() {
        for r in vectors()["rejected"].as_array().unwrap() {
            let got = decode(r["address"].as_str().unwrap()).unwrap_err();
            assert_eq!(got.name(), r["problem"].as_str().unwrap(), "{}", r["name"]);
        }
    }
}
