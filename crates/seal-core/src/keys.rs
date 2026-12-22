//! Keys and note secrets from the 24 recovery words, and the recovery hints (docs/SPEC.md §1.2,
//! §4.13).
//!
//! Ported from seal-pool-mono@f5e718a `seal-cli/src/root.rs` and `docs/protocol/KEYS.md` §1–§4
//! (MIT, Polylog Labs). The root, the labels `K("seal.root|…")`, the `info` strings, the nonces
//! and the hint formats are unchanged, so one set of words is one account in both wallets. Field
//! elements are canonical KoalaBear elements drawn by rejection sampling ([`elems`]) instead of
//! 64 bytes reduced modulo seal-pool-mono's scalar field. The BIP-39 English list is seal-pool-mono's
//! copy of the canonical list (SHA-256 `2f5eed53…dbda`, checked in the tests).
//!
//! ZK masks and Merkle salts are never derived here: every proof draws them from OS randomness
//! (`Profile::config`, SPEC §0.7).

use std::fmt;
use std::sync::OnceLock;

use hkdf::Hkdf;
use p3_field::PrimeField32;
use seal_air::params::{BLIND_LEN, SK_LEN};
use sha2::{Digest as _, Sha256, Sha512};
use sha3::Keccak256;
use unicode_normalization::UnicodeNormalization;

use crate::F;
use crate::hash::{Digest, digest_word};
use crate::note::{Asset, Owner, Sk, pk};
use crate::pending::PendingNote;
use crate::statement::{Scope, scope};

/// Words in a recovery phrase.
pub const WORDS: usize = 24;
/// The BIP-39 English word list.
const WORDLIST: &str = include_str!("bip39-english.txt");
/// PBKDF2 rounds and salt of the BIP-39 seed (no passphrase).
const SEED_ROUNDS: u32 = 2048;
const SEED_SALT: &[u8] = b"mnemonic";
/// Longest phrase text accepted (a numbered printout fits easily).
const MAX_PHRASE_TEXT: usize = 4096;

/// HKDF salts and labels (frozen: another spelling is another account).
const ROOT_SALT: &str = "seal.root";
pub const LABEL_SPEND: &str = "seal.root|spend";
pub const LABEL_RECOVERY: &str = "seal.root|recovery";
pub const LABEL_VIEWING: &str = "seal.root|xwing";
pub const LABEL_LINK: &str = "seal.root|link";
pub const LABEL_DEPOSIT_ADDRESS: &str = "seal.root|deposit-address";
const SECRET_SALT: &str = "seal.secret";
const HINT_SALT: &str = "seal.hint";
const LINK_SALT: &str = "seal.link";
const DEPOSIT_ADDRESS_SALT: &str = "seal.deposit-address";

/// HKDF-SHA256's longest output, 255 blocks of 32 bytes: the whole sampling stream.
const STREAM_BYTES: usize = 255 * 32;
/// The first expansion: 16 words, enough for 8 kept values except with probability ~2^-50.
const FIRST_BYTES: usize = 64;

/// The format byte of every hint; it also keeps a hint nonzero.
pub const HINT_FORMAT: u8 = 0x01;
pub const HINT_BYTES: usize = 32;
const HINT_BODY: usize = HINT_BYTES - 1;
/// Zero bytes that end an action hint's plaintext.
const HINT_CHECK: usize = 3;
/// Most bytes of one hinted value, and of both together.
const HINT_VALUE_MAX: usize = 15;
const HINT_VALUES_MAX: usize = HINT_BODY - 2 - HINT_CHECK;
/// A deposit nonce, and the tag after it in a deposit hint.
pub const DEPOSIT_NONCE_BYTES: usize = 16;
const DEPOSIT_TAG_BYTES: usize = HINT_BODY - DEPOSIT_NONCE_BYTES;
/// How many counterparties (desks) one RFQ trade may ask (SPEC §4.4): desk `i` pays the
/// `credit.rho` owner of index `i` of the leg's first input, and a rebuild tries each.
pub const RFQ_DESKS: u8 = 8;

/// A malformed phrase, or a value that does not fit a hint.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyError(pub &'static str);

impl fmt::Display for KeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for KeyError {}

fn wordlist() -> &'static [&'static str] {
    static LIST: OnceLock<Vec<&'static str>> = OnceLock::new();
    LIST.get_or_init(|| WORDLIST.lines().collect())
}

/// The canonical spelling of a phrase (SPEC §1.2): NFKD, lowercase, split on anything that is
/// not a letter a–z, then exactly 24 words of the list with a valid checksum, joined by one
/// space.
pub fn normalize_phrase(text: &str) -> Result<String, KeyError> {
    if text.len() > MAX_PHRASE_TEXT {
        return Err(KeyError("a recovery phrase is 24 words"));
    }
    let lowered = text.nfkd().collect::<String>().to_lowercase();
    let words: Vec<&str> = lowered
        .split(|c: char| !c.is_ascii_lowercase())
        .filter(|w| !w.is_empty())
        .collect();
    if words.len() != WORDS {
        return Err(KeyError("a recovery phrase is 24 words"));
    }
    let phrase = words.join(" ");
    phrase_entropy(&phrase)?;
    Ok(phrase)
}

/// The 256 bits of entropy a normalised phrase encodes, after its 8-bit checksum is checked.
fn phrase_entropy(phrase: &str) -> Result<[u8; 32], KeyError> {
    let invalid = KeyError("not a valid recovery phrase (a word, its order or the checksum)");
    let mut bits = [0u8; 33];
    let mut count = 0;
    for word in phrase.split(' ') {
        let index = wordlist()
            .binary_search(&word)
            .map_err(|_| invalid.clone())?;
        for bit in (0..11).rev() {
            if (index >> bit) & 1 == 1 {
                bits[count / 8] |= 0x80 >> (count % 8);
            }
            count += 1;
        }
    }
    let entropy: [u8; 32] = bits[..32].try_into().expect("32 bytes");
    if count != WORDS * 11 || Sha256::digest(entropy)[0] != bits[32] {
        return Err(invalid);
    }
    Ok(entropy)
}

/// The phrase of 32 bytes of entropy (fresh words come from 32 bytes of OS randomness).
pub fn phrase_from_entropy(entropy: &[u8; 32]) -> String {
    let mut bits = [0u8; 33];
    bits[..32].copy_from_slice(entropy);
    bits[32] = Sha256::digest(entropy)[0];
    (0..WORDS)
        .map(|w| {
            let index = (11 * w..11 * w + 11).fold(0usize, |acc, bit| {
                acc << 1 | usize::from(bits[bit / 8] >> (7 - bit % 8) & 1)
            });
            wordlist()[index]
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// The 64-byte BIP-39 seed of a phrase: PBKDF2-HMAC-SHA512, 2048 rounds, salt "mnemonic".
pub fn bip39_seed(text: &str) -> Result<[u8; 64], KeyError> {
    let phrase = normalize_phrase(text)?;
    let mut seed = [0u8; 64];
    pbkdf2::pbkdf2_hmac::<Sha512>(phrase.as_bytes(), SEED_SALT, SEED_ROUNDS, &mut seed);
    Ok(seed)
}

/// `HKDF(ikm, salt, info, out.len())`: HKDF-SHA256 with UTF-8 salt and info.
pub fn hkdf(ikm: &[u8], salt: &str, info: &str, out: &mut [u8]) {
    Hkdf::<Sha256>::new(Some(salt.as_bytes()), ikm)
        .expand(info.as_bytes(), out)
        .expect("HKDF output within 255 blocks");
}

fn hkdf32(ikm: &[u8], salt: &str, info: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    hkdf(ikm, salt, info, &mut out);
    out
}

/// `K(label, 32) = HKDF(seed, "seal.root", label, 32)`.
pub fn root_key(seed: &[u8; 64], label: &str) -> [u8; 32] {
    hkdf32(seed, ROOT_SALT, label)
}

/// The first `N` kept values of a byte stream (SPEC §1.2): each 4-byte big-endian word with its
/// top bit dropped, kept when below p. `None` if the stream holds fewer.
pub fn sample<const N: usize>(stream: &[u8]) -> Option<[F; N]> {
    let mut out = [F::new(0); N];
    let mut kept = 0;
    for w in stream.chunks_exact(4) {
        if kept == N {
            break;
        }
        let x = u32::from_be_bytes(w.try_into().expect("4 bytes")) & 0x7fff_ffff;
        if x < F::ORDER_U32 {
            out[kept] = F::new(x);
            kept += 1;
        }
    }
    (kept == N).then_some(out)
}

/// `elems(ikm, salt, info, N)` (SPEC §1.2): `N` canonical elements by rejection sampling from the
/// HKDF stream. Expands 64 bytes first and the whole stream only if they fall short; the stream
/// of any length is a prefix of the longest, so both give the same values.
pub fn elems<const N: usize>(ikm: &[u8], salt: &str, info: &str) -> Result<[F; N], KeyError> {
    let mut first = [0u8; FIRST_BYTES];
    hkdf(ikm, salt, info, &mut first);
    if let Some(v) = sample(&first) {
        return Ok(v);
    }
    let mut stream = vec![0u8; STREAM_BYTES];
    hkdf(ikm, salt, info, &mut stream);
    sample(&stream).ok_or(KeyError("the HKDF stream holds too few field elements"))
}

/// The keys of one account (SPEC §1.2, account keys).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Account {
    /// The spending key: `elems(seed, "seal.root", "seal.root|spend", 8)`.
    pub sk: Sk,
    /// `R`: the key of note secrets and hints.
    pub recovery: [u8; 32],
    /// The viewing secret, parent of the X-Wing viewing key (SPEC §4.13; `clients/memo`).
    pub viewing: [u8; 32],
    /// `Lk`: root of the payment-link keys.
    pub link: [u8; 32],
    /// `D`: root of the deposit-address nonces.
    pub deposit_address: [u8; 32],
}

impl Account {
    /// The account of a phrase (any spelling `normalize_phrase` accepts).
    pub fn from_words(text: &str) -> Result<Self, KeyError> {
        Self::from_bip39_seed(&bip39_seed(text)?)
    }

    /// The account of a BIP-39 seed.
    pub fn from_bip39_seed(seed: &[u8; 64]) -> Result<Self, KeyError> {
        Ok(Account {
            sk: elems::<SK_LEN>(seed, ROOT_SALT, LABEL_SPEND)?,
            recovery: root_key(seed, LABEL_RECOVERY),
            viewing: root_key(seed, LABEL_VIEWING),
            link: root_key(seed, LABEL_LINK),
            deposit_address: root_key(seed, LABEL_DEPOSIT_ADDRESS),
        })
    }

    pub fn pk(&self) -> Digest {
        pk(&self.sk)
    }

    /// The derivation domain of this account's recovery key on one pool.
    pub fn domain(&self, chain_id: u64, pool: [u8; 20]) -> Domain {
        Domain {
            key: self.recovery,
            chain_id,
            pool,
        }
    }
}

/// The nonce of a note secret (SPEC §1.2, nonces).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Nonce {
    /// An action: the `bytes32` of its first nullifier `nf[0]`.
    Action([u8; 32]),
    /// A deposit: 128 bits from OS randomness, or a deposit address's derived nonce.
    Deposit([u8; DEPOSIT_NONCE_BYTES]),
    /// A payment request: 128 bits from OS randomness, kept with the request.
    Request([u8; DEPOSIT_NONCE_BYTES]),
}

impl Nonce {
    /// The action nonce of a proof whose first nullifier is `nf0`.
    pub fn action(nf0: &Digest) -> Self {
        Nonce::Action(digest_word(nf0))
    }

    fn text(&self) -> String {
        match self {
            Nonce::Action(w) => format!("a:{}", hex(w)),
            Nonce::Deposit(n) => format!("d:{}", hex(n)),
            Nonce::Request(n) => format!("q:{}", hex(n)),
        }
    }
}

/// The kinds of note secrets (SPEC §1.2; seal-pool-mono's labels).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// `blind` of a deposited note (deposit nonce, index 0).
    DepositRho,
    /// `blind` of output slot `i` when it is a note of the actor's own key (action nonce).
    OutputRho,
    /// `rho` of the pending payment in output 0 (action nonce, index 0).
    PaymentRho,
    /// `blind` of the note credited by an intent or a conversion (action nonce, index 0), or by
    /// RFQ desk `i` (index `i < RFQ_DESKS`).
    CreditRho,
    /// `blind` of a `pre` handed to a payer (request nonce, index 0).
    RequestRho,
}

impl Kind {
    pub fn label(self) -> &'static str {
        match self {
            Kind::DepositRho => "deposit.rho",
            Kind::OutputRho => "output.rho",
            Kind::PaymentRho => "payment.rho",
            Kind::CreditRho => "credit.rho",
            Kind::RequestRho => "request.rho",
        }
    }
}

/// Lowercase hex, no prefix.
fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// One owner's recovery key `R` on one pool of one chain: its note secrets and hints.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Domain {
    pub key: [u8; 32],
    pub chain_id: u64,
    pub pool: [u8; 20],
}

impl Domain {
    /// `<chain>|<pool>`: the chain id in decimal, the pool in lowercase `0x` hex.
    fn place(&self) -> String {
        format!("{}|0x{}", self.chain_id, hex(&self.pool))
    }

    /// `seal.secret|<kind>|<chain>|<pool>|<nonce>|<index>`.
    pub fn info(&self, kind: Kind, nonce: Nonce, index: u8) -> String {
        format!(
            "seal.secret|{}|{}|{}|{index}",
            kind.label(),
            self.place(),
            nonce.text()
        )
    }

    /// `secret(kind, nonce, index, N) = elems(R, "seal.secret", info, N)`.
    pub fn secret<const N: usize>(
        &self,
        kind: Kind,
        nonce: Nonce,
        index: u8,
    ) -> Result<[F; N], KeyError> {
        elems(&self.key, SECRET_SALT, &self.info(kind, nonce, index))
    }

    /// A 7-element `blind` (or a pending note's `rho`) of `kind`.
    pub fn blind(&self, kind: Kind, nonce: Nonce, index: u8) -> Result<[F; BLIND_LEN], KeyError> {
        self.secret(kind, nonce, index)
    }

    fn deposit_tag(&self, n: &[u8; DEPOSIT_NONCE_BYTES]) -> [u8; DEPOSIT_TAG_BYTES] {
        let mut tag = [0u8; DEPOSIT_TAG_BYTES];
        let info = format!(
            "seal.hint|deposit|{}|{}",
            self.place(),
            Nonce::Deposit(*n).text()
        );
        hkdf(&self.key, HINT_SALT, &info, &mut tag);
        tag
    }

    /// A deposit's hint: `0x01 ‖ n ‖ HKDF(R, "seal.hint", "seal.hint|deposit|…|d:<n>", 15)`
    /// (SPEC §4.13).
    pub fn deposit_hint(&self, n: &[u8; DEPOSIT_NONCE_BYTES]) -> [u8; HINT_BYTES] {
        let mut h = [0u8; HINT_BYTES];
        h[0] = HINT_FORMAT;
        h[1..1 + DEPOSIT_NONCE_BYTES].copy_from_slice(n);
        h[1 + DEPOSIT_NONCE_BYTES..].copy_from_slice(&self.deposit_tag(n));
        h
    }

    /// The nonce of `hint` if it is one of this owner's deposit hints. Not proof of ownership:
    /// anyone can copy a public hint, so the caller checks the commitment.
    pub fn read_deposit_hint(&self, hint: &[u8; HINT_BYTES]) -> Option<[u8; DEPOSIT_NONCE_BYTES]> {
        if hint[0] != HINT_FORMAT {
            return None;
        }
        let n: [u8; DEPOSIT_NONCE_BYTES] = hint[1..1 + DEPOSIT_NONCE_BYTES].try_into().ok()?;
        let diff = self
            .deposit_tag(&n)
            .iter()
            .zip(&hint[1 + DEPOSIT_NONCE_BYTES..])
            .fold(0u8, |acc, (a, b)| acc | (a ^ b));
        (diff == 0).then_some(n)
    }

    /// The keystream of an action hint: `HKDF(R, "seal.hint", "seal.hint|action|<chain>|<pool>|
    /// a:<nf0>|<hex keccak256(words)>", 31)`.
    fn keystream(&self, nf0: &[u8; 32], words: &[[u8; 32]]) -> [u8; HINT_BODY] {
        let mut k = Keccak256::new();
        words.iter().for_each(|w| k.update(w));
        let info = format!(
            "seal.hint|action|{}|{}|{}",
            self.place(),
            Nonce::Action(*nf0).text(),
            hex(&k.finalize())
        );
        let mut out = [0u8; HINT_BODY];
        hkdf(&self.key, HINT_SALT, &info, &mut out);
        out
    }

    /// An action's hint (SPEC §4.13): `0x01 ‖ (op ‖ len(a) << 4 | len(b) ‖ a ‖ b ‖ zeros)` XOR
    /// the keystream of its first nullifier `nf0` (as `bytes32`) and its output words. A direct
    /// payment's `b` is dropped when both values do not fit; otherwise values that do not fit are
    /// refused.
    pub fn action_hint(
        &self,
        nf0: &[u8; 32],
        words: &[[u8; 32]],
        hint: Hint,
    ) -> Result<[u8; HINT_BYTES], KeyError> {
        let a = value_bytes(hint.a);
        let mut b = value_bytes(hint.b);
        if a.len() + b.len() > HINT_VALUES_MAX && hint.op == Op::Direct {
            b.clear();
        }
        if a.len() > HINT_VALUE_MAX
            || b.len() > HINT_VALUE_MAX
            || a.len() + b.len() > HINT_VALUES_MAX
        {
            return Err(KeyError(
                "these amounts do not fit one hint: split the amount",
            ));
        }
        let mut plain = [0u8; HINT_BODY];
        plain[0] = hint.op as u8;
        plain[1] = ((a.len() as u8) << 4) | b.len() as u8;
        plain[2..2 + a.len()].copy_from_slice(&a);
        plain[2 + a.len()..2 + a.len() + b.len()].copy_from_slice(&b);
        let stream = self.keystream(nf0, words);
        let mut out = [0u8; HINT_BYTES];
        out[0] = HINT_FORMAT;
        for (i, (p, k)) in plain.iter().zip(stream).enumerate() {
            out[1 + i] = p ^ k;
        }
        Ok(out)
    }

    /// Opens an action hint with the action's first nullifier and output words, or `None` if a
    /// check fails: an unknown op, lengths that do not fit, a non-minimal value or nonzero check
    /// bytes (a wrong key or action passes with probability below 2^-24).
    pub fn open_action_hint(
        &self,
        nf0: &[u8; 32],
        words: &[[u8; 32]],
        hint: &[u8; HINT_BYTES],
    ) -> Option<Hint> {
        if hint[0] != HINT_FORMAT {
            return None;
        }
        let stream = self.keystream(nf0, words);
        let plain: Vec<u8> = hint[1..].iter().zip(stream).map(|(c, k)| c ^ k).collect();
        let op = Op::from_code(plain[0])?;
        let (la, lb) = (usize::from(plain[1] >> 4), usize::from(plain[1] & 15));
        if la > HINT_VALUE_MAX || lb > HINT_VALUE_MAX || la + lb > HINT_VALUES_MAX {
            return None;
        }
        if plain[2 + la + lb..].iter().any(|&x| x != 0) {
            return None;
        }
        if (la > 0 && plain[2] == 0) || (lb > 0 && plain[2 + la] == 0) {
            return None;
        }
        Some(Hint {
            op,
            a: be_value(&plain[2..2 + la]),
            b: be_value(&plain[2 + la..2 + la + lb]),
        })
    }
}

/// Minimal big-endian bytes of a value (zero has none).
fn value_bytes(v: u128) -> Vec<u8> {
    let b = v.to_be_bytes();
    let start = b.iter().position(|&x| x != 0).unwrap_or(b.len());
    b[start..].to_vec()
}

fn be_value(b: &[u8]) -> u128 {
    b.iter().fold(0u128, |acc, &x| acc << 8 | u128::from(x))
}

/// Operation codes of an action hint (SPEC §4.13; seal-pool-mono's codes, 0x0c this pool's
/// consolidation).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Op {
    /// Output 1 is the change.
    Withdraw = 0x01,
    /// Output 0 is a pending payment of `b` shares; output 1 the change.
    Transfer = 0x02,
    /// Output 0 pays another owner's `pre` (`b`, for history); output 1 the change.
    Direct = 0x03,
    /// A split or a claim (seal-pool-mono's "settle"): outputs 0 (`b`) and 1 (change) are the
    /// actor's.
    Split = 0x04,
    /// A refund of pending inputs; output 1 the change.
    Refund = 0x05,
    /// An intent; output 1 the change; the fill credits the actor's `credit.rho` note.
    Intent = 0x06,
    /// A conversion; output 1 the change; the credit as for an intent.
    Conversion = 0x08,
    /// An RFQ leg; output 1 the change; the counterparty's output 0 pays the actor `b`.
    Rfq = 0x09,
    /// A consolidation: its one output holds `a`.
    Consolidate = 0x0c,
}

impl Op {
    pub fn from_code(code: u8) -> Option<Self> {
        Some(match code {
            0x01 => Op::Withdraw,
            0x02 => Op::Transfer,
            0x03 => Op::Direct,
            0x04 => Op::Split,
            0x05 => Op::Refund,
            0x06 => Op::Intent,
            0x08 => Op::Conversion,
            0x09 => Op::Rfq,
            0x0c => Op::Consolidate,
            _ => return None,
        })
    }
}

/// The plaintext of an action hint: the operation and the values the actor keeps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Hint {
    pub op: Op,
    /// The change (output 1), or a consolidation's merged value.
    pub a: u128,
    /// The operation's second value (SPEC §4.13), or 0.
    pub b: u128,
}

/// A payment link's spending key, from the link root `Lk` and the funding action's first
/// nullifier (as `bytes32`): `elems(Lk, "seal.link", "spend|<chain>|<pool>|a:<nf0>", 8)`.
pub fn link_sk(
    link: &[u8; 32],
    chain_id: u64,
    pool: &[u8; 20],
    nf0: &[u8; 32],
) -> Result<Sk, KeyError> {
    elems(link, LINK_SALT, &link_info("spend", chain_id, pool, nf0))
}

/// A payment link's viewing secret: `HKDF(Lk, "seal.link", "xwing|<chain>|<pool>|a:<nf0>", 32)`.
pub fn link_viewing(link: &[u8; 32], chain_id: u64, pool: &[u8; 20], nf0: &[u8; 32]) -> [u8; 32] {
    hkdf32(link, LINK_SALT, &link_info("xwing", chain_id, pool, nf0))
}

fn link_info(purpose: &str, chain_id: u64, pool: &[u8; 20], nf0: &[u8; 32]) -> String {
    format!(
        "{purpose}|{chain_id}|0x{}|{}",
        hex(pool),
        Nonce::Action(*nf0).text()
    )
}

/// One account on one pool (SPEC §1.2): the owners and openings of the notes it makes, and its
/// hints. A wallet and the rebuild of §4.14 use the same functions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PoolAccount {
    pub sk: Sk,
    pub pk: Digest,
    pub domain: Domain,
    /// `Lk`, the root of this account's payment-link keys.
    pub link: [u8; 32],
}

impl PoolAccount {
    pub fn new(account: &Account, chain_id: u64, pool: [u8; 20]) -> Self {
        PoolAccount {
            sk: account.sk,
            pk: account.pk(),
            domain: account.domain(chain_id, pool),
            link: account.link,
        }
    }

    /// The pool's scope (SPEC §1.6).
    pub fn scope(&self) -> Scope {
        scope(self.domain.chain_id, &self.domain.pool)
    }

    fn owner(&self, kind: Kind, nonce: Nonce, index: u8) -> Result<Owner, KeyError> {
        Ok(Owner {
            pk: self.pk,
            blind: self.domain.blind(kind, nonce, index)?,
        })
    }

    /// The owner of a deposit with nonce `n` (`deposit.rho`).
    pub fn deposit_owner(&self, n: &[u8; DEPOSIT_NONCE_BYTES]) -> Result<Owner, KeyError> {
        self.owner(Kind::DepositRho, Nonce::Deposit(*n), 0)
    }

    /// The owner of a `pre` handed to a payer for request `q` (`request.rho`).
    pub fn request_owner(&self, q: &[u8; DEPOSIT_NONCE_BYTES]) -> Result<Owner, KeyError> {
        self.owner(Kind::RequestRho, Nonce::Request(*q), 0)
    }

    /// The owner of output `slot` of the action whose first nullifier is `nf0`, when it is this
    /// account's note (`output.rho`).
    pub fn output_owner(&self, nf0: &Digest, slot: u8) -> Result<Owner, KeyError> {
        self.owner(Kind::OutputRho, Nonce::action(nf0), slot)
    }

    /// The owner of the note an intent or a conversion credits for the action `nf0`
    /// (`credit.rho`, index 0): RFQ desk 0's.
    pub fn credit_owner(&self, nf0: &Digest) -> Result<Owner, KeyError> {
        self.owner(Kind::CreditRho, Nonce::action(nf0), 0)
    }

    /// The owner RFQ desk `desk` pays for the leg whose first nullifier is `nf0` (`credit.rho`,
    /// index `desk`, SPEC §4.4). Each desk asked for one trade gets its own.
    pub fn rfq_owner(&self, nf0: &Digest, desk: u8) -> Result<Owner, KeyError> {
        if desk >= RFQ_DESKS {
            return Err(KeyError("an RFQ desk index is below 8"));
        }
        self.owner(Kind::CreditRho, Nonce::action(nf0), desk)
    }

    /// The spending key of the payment link funded by the action `nf0`.
    pub fn link_sk(&self, nf0: &Digest) -> Result<Sk, KeyError> {
        link_sk(
            &self.link,
            self.domain.chain_id,
            &self.domain.pool,
            &digest_word(nf0),
        )
    }

    /// The pending payment in output 0 of the action `nf0` (SPEC §1.7): `rho` from
    /// `payment.rho`, refundable by this account.
    pub fn payment(
        &self,
        nf0: &Digest,
        recipient_pk: Digest,
        asset: Asset,
        shares: u128,
    ) -> Result<PendingNote, KeyError> {
        Ok(PendingNote {
            asset,
            shares,
            recipient_pk,
            refund_pk: self.pk,
            rho: self.domain.blind(Kind::PaymentRho, Nonce::action(nf0), 0)?,
        })
    }

    /// The hint of the action `nf0` with output commitments `outputs` (SPEC §4.13).
    pub fn action_hint(
        &self,
        nf0: &Digest,
        outputs: &[Digest],
        hint: Hint,
    ) -> Result<[u8; HINT_BYTES], KeyError> {
        let words: Vec<[u8; 32]> = outputs.iter().map(digest_word).collect();
        self.domain.action_hint(&digest_word(nf0), &words, hint)
    }

    /// Opens the hint of the action `nf0` with output commitments `outputs`.
    pub fn open_action_hint(
        &self,
        nf0: &Digest,
        outputs: &[Digest],
        hint: &[u8; HINT_BYTES],
    ) -> Option<Hint> {
        let words: Vec<[u8; 32]> = outputs.iter().map(digest_word).collect();
        self.domain
            .open_action_hint(&digest_word(nf0), &words, hint)
    }
}

/// The fee schedule and index of a deposit address (SPEC §4.12): its nonce's inputs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DepositAddress {
    pub chain_id: u64,
    pub factory: [u8; 20],
    /// The position id as a `bytes32` word (`token | mode << 160`).
    pub position: [u8; 32],
    pub max_fee: u128,
    pub max_fee_bps: u16,
    pub index: u32,
}

impl DepositAddress {
    /// `n = HKDF(D, "seal.deposit-address", "nonce|<chain>|<factory>|<position>|<maxFee>|
    /// <maxFeeBps>|<i>", 16)`; the position as its 32-byte word in lowercase `0x` hex.
    pub fn nonce(&self, d: &[u8; 32]) -> [u8; DEPOSIT_NONCE_BYTES] {
        let info = format!(
            "nonce|{}|0x{}|0x{}|{}|{}|{}",
            self.chain_id,
            hex(&self.factory),
            hex(&self.position),
            self.max_fee,
            self.max_fee_bps,
            self.index
        );
        let mut n = [0u8; DEPOSIT_NONCE_BYTES];
        hkdf(d, DEPOSIT_ADDRESS_SALT, &info, &mut n);
        n
    }
}

#[cfg(test)]
mod tests;
