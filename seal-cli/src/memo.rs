//! The memo of every action (docs/hash-based/SPEC.md §4.13): a 1,502-byte X-Wing envelope sealed
//! to a viewing key, kept off chain. The proof binds only `memoHash = keccak256(memo)`; the memo
//! travels in payment files, to the relayer, or stays in the sender's wallet. The format is
//! `clients/memo`'s, byte for byte: format `0x02 ‖ ct ‖ nonce ‖ key commitment ‖
//! ChaCha20-Poly1305(plaintext)`, and the 321-byte plaintext: role 3 `0x03 ‖ scope ‖ position ‖
//! value ‖ precommitment ‖ salt (0) ‖ padding`, for a pending note to the receiver's key role 5
//! `0x05 ‖ scope ‖ position ‖ value ‖ pendPre ‖ refundPk ‖ rho ‖ padding`, or for a direct
//! payment to the receiver's key role 6 `0x06 ‖ scope ‖ position ‖ value ‖ pre ‖ blind ‖ padding`.

use alloy::primitives::keccak256;
use anyhow::{Result, anyhow, ensure};
use chacha20poly1305::{
    ChaCha20Poly1305, KeyInit,
    aead::{Aead, Payload},
};
use zeroize::Zeroizing;

use crate::util::random_bytes;
use crate::xwing::{CT_BYTES, PublicKey, SUITE, SecretKey, Shared, Use};

pub const PLAINTEXT_BYTES: usize = 321;
pub const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;
const HEADER_BYTES: usize = 1 + CT_BYTES + NONCE_BYTES + 32;
/// A sealed envelope: 1,502 bytes, seal-client's `MEMO_BYTES`.
pub const MEMO_BYTES: usize = HEADER_BYTES + PLAINTEXT_BYTES + TAG_BYTES;
/// Role 3 ("direct" in seal-pool-mono): a note the receiver rebuilds from its own `pre`.
pub const ROLE_NOTE: u8 = 3;
/// Role 5 ("pending"): a pending note to the receiver's key (SPEC §1.7) with its `refundPk` and
/// `rho`, so the receiver rebuilds `pendPre` with its own key and claims it with no payment file.
pub const ROLE_PENDING: u8 = 5;
/// Role 6 ("direct to key"): an ordinary note to `out(TAG_PRE ‖ pk ‖ blind)` with the receiver's own
/// `pk` and a blind its sender drew for this payment, which the memo carries. Equal payments to one
/// address get unrelated commitments.
pub const ROLE_DIRECT: u8 = 6;
/// The field elements of a pending note's `rho`.
pub const RHO_ELEMENTS: usize = 7;
/// The field elements of a note's `blind`.
pub const BLIND_ELEMENTS: usize = 7;
/// KoalaBear's modulus: every limb a memo carries is below it.
const FIELD_ORDER: u32 = 0x7f00_0001;
/// Role byte and five words: a role-3 plaintext's padding follows.
const NOTE_BODY: usize = 1 + 5 * 32;
/// Role byte, four words, `refundPk` and `rho`: a role-5 plaintext's padding follows.
const PENDING_BODY: usize = 1 + 4 * 32 + 32 + 4 * RHO_ELEMENTS;
/// Role byte, four words and `blind`: a role-6 plaintext's padding follows.
const DIRECT_BODY: usize = 1 + 4 * 32 + 4 * BLIND_ELEMENTS;
const KEY_INFO: &str = "seal.xwing.payload-key";
const COMMITMENT_INFO: &str = "seal.xwing.payload-commitment";

const _: () = assert!(MEMO_BYTES == seal_client::memo::MEMO_BYTES);

/// The account's X-Wing viewing key, from its viewing secret `K("seal.root|xwing")`.
pub fn viewing_key(viewing_secret: &[u8; 32]) -> SecretKey {
    SecretKey::derive(viewing_secret, Use::Viewing)
}

/// The note an envelope carries: its pool (`keccak256(chainId ‖ pool)`), position id, shares and
/// precommitment (`pre` or `pendPre`), and for a pending note to the receiver's key its opening
/// (role 5), or for a direct payment to the receiver's key the blind its sender drew (role 6). This
/// pool's notes have no salt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SealedNote {
    pub scope: [u8; 32],
    pub position: [u8; 32],
    pub value: u128,
    pub pre: [u8; 32],
    pub pending: Option<PendingSecret>,
    pub blind: Option<[u32; BLIND_ELEMENTS]>,
}

/// What a pending note's memo adds: the sender's refund key (a digest's `bytes32`) and `rho`, as
/// canonical field elements.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PendingSecret {
    pub refund_pk: [u8; 32],
    pub rho: [u32; RHO_ELEMENTS],
}

/// The big-endian 32-bit limbs of `bytes`, or `None` when one is not a canonical field element.
fn limbs<const N: usize>(bytes: &[u8]) -> Option<[u32; N]> {
    let mut out = [0u32; N];
    for (i, x) in out.iter_mut().enumerate() {
        *x = u32::from_be_bytes(bytes.get(4 * i..4 * i + 4)?.try_into().ok()?);
        if *x >= FIELD_ORDER {
            return None;
        }
    }
    Some(out)
}

/// The envelope's pool scope: `keccak256(chainId ‖ pool)` as words.
pub fn scope_of(chain_id: u64, pool: &[u8; 20]) -> [u8; 32] {
    let mut words = [0u8; 64];
    words[24..32].copy_from_slice(&chain_id.to_be_bytes());
    words[44..].copy_from_slice(pool);
    keccak256(words).0
}

fn value_word(value: u128) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[16..].copy_from_slice(&value.to_be_bytes());
    w
}

/// The plaintext of `note` with `padding`: role 5 when it carries a pending opening, role 6 when it
/// carries a blind, else role 3.
pub fn plaintext(note: &SealedNote, padding: &[u8]) -> Result<Zeroizing<[u8; PLAINTEXT_BYTES]>> {
    let mut out = Zeroizing::new([0u8; PLAINTEXT_BYTES]);
    let words = [note.scope, note.position, value_word(note.value), note.pre];
    for (i, w) in words.iter().enumerate() {
        out[1 + 32 * i..33 + 32 * i].copy_from_slice(w);
    }
    ensure!(
        note.pending.is_none() || note.blind.is_none(),
        "a note is pending or direct, not both"
    );
    let body = match (&note.pending, &note.blind) {
        (Some(p), _) => {
            ensure!(
                limbs::<8>(&p.refund_pk).is_some() && p.rho.iter().all(|x| *x < FIELD_ORDER),
                "a pending opening of canonical field elements"
            );
            out[0] = ROLE_PENDING;
            out[129..161].copy_from_slice(&p.refund_pk);
            for (i, x) in p.rho.iter().enumerate() {
                out[161 + 4 * i..165 + 4 * i].copy_from_slice(&x.to_be_bytes());
            }
            PENDING_BODY
        }
        (None, Some(blind)) => {
            ensure!(
                blind.iter().all(|x| *x < FIELD_ORDER),
                "a blind of canonical field elements"
            );
            out[0] = ROLE_DIRECT;
            for (i, x) in blind.iter().enumerate() {
                out[129 + 4 * i..133 + 4 * i].copy_from_slice(&x.to_be_bytes());
            }
            DIRECT_BODY
        }
        (None, None) => {
            // Role 3's fifth word, the salt, stays zero.
            out[0] = ROLE_NOTE;
            NOTE_BODY
        }
    };
    ensure!(body + padding.len() == PLAINTEXT_BYTES, "padding size");
    out[body..].copy_from_slice(padding);
    Ok(out)
}

/// The note of a role-3, role-5 or role-6 plaintext, or `None` for another role, a salt, a value over 128
/// bits or a non-canonical field element.
pub fn read_note(plain: &[u8; PLAINTEXT_BYTES]) -> Option<SealedNote> {
    let w = |i: usize| -> [u8; 32] { plain[1 + 32 * i..33 + 32 * i].try_into().expect("32") };
    let (pending, blind) = match plain[0] {
        ROLE_NOTE if w(4) == [0u8; 32] => (None, None),
        ROLE_PENDING => {
            // `refundPk` sits where role 3 has its salt: word 4.
            limbs::<8>(&w(4))?;
            let pending = PendingSecret {
                refund_pk: w(4),
                rho: limbs(&plain[161..PENDING_BODY])?,
            };
            (Some(pending), None)
        }
        ROLE_DIRECT => (None, Some(limbs(&plain[129..DIRECT_BODY])?)),
        _ => return None,
    };
    let value = w(2);
    if value[..16].iter().any(|b| *b != 0) {
        return None;
    }
    Some(SealedNote {
        scope: w(0),
        position: w(1),
        value: u128::from_be_bytes(value[16..].try_into().expect("16")),
        pre: w(3),
        pending,
        blind,
    })
}

/// `header ‖ ChaCha20-Poly1305(key, nonce, plaintext, aad = header)` for a KEM share.
pub(crate) fn seal_shared(
    shared: &Shared,
    nonce: &[u8; NONCE_BYTES],
    plain: &[u8; PLAINTEXT_BYTES],
) -> Result<Vec<u8>> {
    let key = shared.key(KEY_INFO);
    let commitment = shared.key(COMMITMENT_INFO);
    let mut header = Vec::with_capacity(MEMO_BYTES);
    header.push(SUITE);
    header.extend_from_slice(shared.ct());
    header.extend_from_slice(nonce);
    header.extend_from_slice(commitment.as_ref());
    let sealed = ChaCha20Poly1305::new(key.as_ref().into())
        .encrypt(
            nonce.into(),
            Payload {
                msg: plain,
                aad: &header,
            },
        )
        .map_err(|_| anyhow!("memo encryption failed"))?;
    header.extend_from_slice(&sealed);
    ensure!(header.len() == MEMO_BYTES, "memo size");
    Ok(header)
}

/// A fresh `blind` for a direct payment: seven field elements from OS randomness, each a big-endian
/// 32-bit word with its top bit dropped, kept when below p (the SDK's `randomBlind`).
pub fn random_blind() -> [u32; BLIND_ELEMENTS] {
    let mut out = [0u32; BLIND_ELEMENTS];
    let mut n = 0;
    while n < BLIND_ELEMENTS {
        let x = u32::from_be_bytes(random_bytes::<4>()) & 0x7fff_ffff;
        if x < FIELD_ORDER {
            out[n] = x;
            n += 1;
        }
    }
    out
}

/// Seals `note` to `receiver` with fresh randomness: the memo of one action.
pub fn seal(receiver: &PublicKey, note: &SealedNote) -> Result<Vec<u8>> {
    // Role 6 has the shortest body, so the most padding.
    let padding = random_bytes::<{ PLAINTEXT_BYTES - DIRECT_BODY }>();
    let body = match (note.pending, note.blind) {
        (Some(_), _) => PENDING_BODY,
        (None, Some(_)) => DIRECT_BODY,
        (None, None) => NOTE_BODY,
    };
    let plain = plaintext(note, &padding[..PLAINTEXT_BYTES - body])?;
    seal_shared(&receiver.encapsulate(), &random_bytes(), &plain)
}

/// The plaintext of `envelope` for `key`, or `None`: another format or size, another receiver
/// (key commitment), or altered bytes (AEAD). A match is a hint, not a proof: the caller rebuilds
/// the note and finds its commitment among the pool's leaves.
pub fn open(key: &SecretKey, envelope: &[u8]) -> Option<Zeroizing<[u8; PLAINTEXT_BYTES]>> {
    if envelope.len() != MEMO_BYTES || envelope[0] != SUITE {
        return None;
    }
    let ct: &[u8; CT_BYTES] = envelope[1..1 + CT_BYTES].try_into().ok()?;
    let nonce = &envelope[1 + CT_BYTES..1 + CT_BYTES + NONCE_BYTES];
    let shared = key.decapsulate(ct)?;
    let commitment = shared.key(COMMITMENT_INFO);
    let got = &envelope[HEADER_BYTES - 32..HEADER_BYTES];
    let diff = commitment
        .iter()
        .zip(got)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b));
    if diff != 0 {
        return None;
    }
    let plain = ChaCha20Poly1305::new(shared.key(KEY_INFO).as_ref().into())
        .decrypt(
            nonce.into(),
            Payload {
                msg: &envelope[HEADER_BYTES..],
                aad: &envelope[..HEADER_BYTES],
            },
        )
        .ok()?;
    let plain = Zeroizing::new(plain);
    Some(Zeroizing::new(plain.as_slice().try_into().ok()?))
}

/// Match an optional file attachment to a note the wallet has already
/// reconstructed. Role 3 predates the opening inside a role-5 or role-6 memo.
pub fn matches_payment(key: &SecretKey, encoded: &str, expected: &SealedNote) -> bool {
    let digits = encoded.strip_prefix("0x").unwrap_or(encoded);
    if digits.len() != 2 * MEMO_BYTES {
        return false;
    }
    let Some(note) = hex::decode(digits)
        .ok()
        .and_then(|bytes| open(key, &bytes))
        .and_then(|plain| read_note(&plain))
    else {
        return false;
    };
    note == *expected
        || note
            == SealedNote {
                pending: None,
                blind: None,
                ..*expected
            }
}

/// `memoHash = keccak256(memo)`.
pub fn memo_hash(memo: &[u8]) -> [u8; 32] {
    keccak256(memo).0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::xwing::tests::{raw, vectors};

    /// The hybrid envelopes of `clients/memo/vectors/xwing-vectors.json`, sealed byte for byte
    /// and opened by their receiver only.
    #[test]
    fn envelopes_match_the_vectors() {
        let v = vectors();
        let cases = v["envelopes"]["hybrid"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let ek = PublicKey::parse(&raw(&case["ek"])).unwrap();
            let eseed: [u8; 64] = raw(&case["eseed"]).try_into().unwrap();
            let nonce: [u8; 12] = raw(&case["nonce"]).try_into().unwrap();
            let plain: [u8; PLAINTEXT_BYTES] = raw(&case["plaintext"]).try_into().unwrap();
            let shared = ek.encapsulate_with(&eseed);
            let sealed = seal_shared(&shared, &nonce, &plain).unwrap();
            assert_eq!(sealed, raw(&case["envelope"]));
            let secret: [u8; 32] = raw(&case["viewingSecret"]).try_into().unwrap();
            let key = viewing_key(&secret);
            assert_eq!(key.public(), &ek);
            assert_eq!(*open(&key, &sealed).unwrap(), plain);
            let other = viewing_key(&[9; 32]);
            assert!(open(&other, &sealed).is_none());
            let mut bad = sealed.clone();
            bad[MEMO_BYTES - 1] ^= 1;
            assert!(open(&key, &bad).is_none());
        }
    }

    /// A note survives sealing and opening; a plaintext of another role or with a salt is not a
    /// note of this pool.
    #[test]
    fn notes_round_trip() {
        let key = viewing_key(&[7; 32]);
        let note = SealedNote {
            scope: scope_of(31337, &[1; 20]),
            position: [2; 32],
            value: 123_456,
            pre: [3; 32],
            pending: None,
            blind: None,
        };
        let memo = seal(key.public(), &note).unwrap();
        assert_eq!(memo.len(), MEMO_BYTES);
        let plain = open(&key, &memo).unwrap();
        assert_eq!(plain[0], ROLE_NOTE);
        assert_eq!(read_note(&plain), Some(note));
        let mut other = *plain;
        other[0] = 2;
        assert_eq!(read_note(&other), None);
        let mut salted = *plain;
        salted[1 + 32 * 4 + 31] = 1;
        assert_eq!(read_note(&salted), None);
    }

    #[test]
    fn payment_attachments_bind_all_fields_and_any_supplied_opening() {
        let key = viewing_key(&[7; 32]);
        let (note, _) = pending_case();
        let encode = |n: &SealedNote| hex::encode(seal(key.public(), n).unwrap());
        let encoded = encode(&note);
        let legacy = SealedNote {
            pending: None,
            ..note
        };
        let direct = SealedNote {
            blind: Some([5; 7]),
            ..legacy
        };
        let direct_memo = encode(&direct);
        assert!(matches_payment(&key, &encoded, &note));
        assert!(matches_payment(&key, &format!("0x{direct_memo}"), &direct));
        for expected in [note, direct] {
            assert!(matches_payment(&key, &encode(&legacy), &expected));
            for invalid in ["", "zz", &"xx".repeat(MEMO_BYTES), &encoded[2..]] {
                assert!(!matches_payment(&key, invalid, &expected));
            }
        }
        let mut wrong_opening = note;
        wrong_opening.pending.as_mut().unwrap().rho[0] += 1;
        for mismatch in [
            SealedNote {
                scope: [0; 32],
                ..note
            },
            SealedNote {
                position: [0; 32],
                ..note
            },
            SealedNote {
                value: note.value + 1,
                ..note
            },
            SealedNote {
                pre: [0; 32],
                ..note
            },
            wrong_opening,
            direct,
        ] {
            assert!(!matches_payment(&key, &encoded, &mismatch));
        }
        assert!(!matches_payment(&key, &direct_memo, &note));
        assert!(!matches_payment(
            &key,
            &direct_memo,
            &SealedNote {
                blind: Some([6; 7]),
                ..direct
            }
        ));
    }

    /// The pending note of the SDK's role-5 test (`seal-pool/packages/sdk/src/stark/memo.test.ts`),
    /// with its plaintext byte for byte.
    fn pending_case() -> (SealedNote, String) {
        let word = |b: u8| {
            let mut w = [0u8; 32];
            w[31] = b;
            w
        };
        let mut refund_pk = [0u8; 32];
        for (i, x) in [1u32, 2, 3, 4, 5, 6, 7, 0x7eff_ffff].iter().enumerate() {
            refund_pk[4 * i..4 * i + 4].copy_from_slice(&x.to_be_bytes());
        }
        let note = SealedNote {
            scope: word(0x11),
            position: word(0x22),
            value: 0x33,
            pre: word(0x44),
            pending: Some(PendingSecret {
                refund_pk,
                rho: [10, 11, 12, 13, 14, 15, 0x7f00_0000],
            }),
            blind: None,
        };
        let hex = format!(
            "05{}11{}22{}33{}44{}{}{}",
            "00".repeat(31),
            "00".repeat(31),
            "00".repeat(31),
            "00".repeat(31),
            "000000010000000200000003000000040000000500000006000000077effffff",
            "0000000a0000000b0000000c0000000d0000000e0000000f7f000000",
            "07".repeat(132),
        );
        (note, hex)
    }

    /// A pending note's memo carries its opening as role 5, the same bytes as the SDK's, and a
    /// limb at or above the modulus is no note.
    #[test]
    fn pending_notes_carry_their_opening() {
        let (note, expected) = pending_case();
        let plain = plaintext(&note, &[7; PLAINTEXT_BYTES - PENDING_BODY]).unwrap();
        assert_eq!(hex::encode(*plain), expected);
        assert_eq!(read_note(&plain), Some(note));
        let mut big = *plain;
        big[161..165].copy_from_slice(&0x7f00_0001u32.to_be_bytes());
        assert_eq!(read_note(&big), None);
        let mut bad_pk = *plain;
        bad_pk[129..133].copy_from_slice(&[0xff; 4]);
        assert_eq!(read_note(&bad_pk), None);
        let mut wrong = note;
        wrong.pending.as_mut().unwrap().rho[0] = FIELD_ORDER;
        assert!(plaintext(&wrong, &[0; PLAINTEXT_BYTES - PENDING_BODY]).is_err());

        let key = viewing_key(&[7; 32]);
        let memo = seal(key.public(), &note).unwrap();
        assert_eq!(memo.len(), MEMO_BYTES);
        let opened = open(&key, &memo).unwrap();
        assert_eq!(opened[0], ROLE_PENDING);
        assert_eq!(read_note(&opened), Some(note));
    }

    /// A direct payment's memo carries its blind as role 6; a limb at or above the modulus is no
    /// note, and a note is never both pending and direct.
    #[test]
    fn direct_notes_carry_their_blind() {
        let blind = random_blind();
        assert!(blind.iter().all(|x| *x < FIELD_ORDER));
        let note = SealedNote {
            scope: scope_of(31337, &[1; 20]),
            position: [2; 32],
            value: 77,
            pre: [3; 32],
            pending: None,
            blind: Some([1, 2, 3, 4, 5, 6, 0x7f00_0000]),
        };
        let plain = plaintext(&note, &[7; PLAINTEXT_BYTES - DIRECT_BODY]).unwrap();
        assert_eq!(plain[0], ROLE_DIRECT);
        assert_eq!(
            hex::encode(&plain[129..DIRECT_BODY]),
            "0000000100000002000000030000000400000005000000067f000000"
        );
        assert_eq!(read_note(&plain), Some(note));
        let mut big = *plain;
        big[129..133].copy_from_slice(&0x7f00_0001u32.to_be_bytes());
        assert_eq!(read_note(&big), None);
        let mut both = note;
        both.pending = pending_case().0.pending;
        assert!(plaintext(&both, &[0; PLAINTEXT_BYTES - PENDING_BODY]).is_err());
        let key = viewing_key(&[7; 32]);
        let memo = seal(key.public(), &note).unwrap();
        let opened = open(&key, &memo).unwrap();
        assert_eq!(read_note(&opened), Some(note));
    }
}
