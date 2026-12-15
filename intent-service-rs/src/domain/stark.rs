//! Transact and consolidation proofs of the hash-based pool (docs/hash-based/SPEC.md §2.2, §5.7,
//! §6.2): their public values, the context and scope they bind, the relayer's fee note, and the
//! native verifier that accepts exactly what `TransactVerifierP100T` and
//! `ConsolidateVerifierP100T` accept.
//!
//! Nothing here reads the chain. The pool's own checks that need its state (a committed root,
//! unspent nullifiers) are the caller's; anyone may submit a valid proof, so these checks only
//! decide whether this relayer pays for the transaction.

use alloy::primitives::{Address, B256, U256};
use anyhow::{Result, bail, ensure};
use p3_field::{PrimeCharacteristicRing, PrimeField32};
use seal_core::{
    F,
    hash::{Digest, digest_word, from_bytes},
    note::{self, Owner, Sk},
    statement::{self, TransactCtx},
    verify,
};
use sha2::{Digest as _, Sha256};

/// Public values of a transact proof (SPEC §2.2) and of a consolidation proof (§6.2).
pub const TRANSACT_VALUES: usize = 124;
pub const CONSOLIDATE_VALUES: usize = 173;
/// The KoalaBear prime: every public value is below it.
pub const P: u32 = 0x7f00_0001;

const DIGEST: usize = 16;
const ASSET_LIMBS: usize = 6;
const ASSET_LIMB_BITS: usize = 27;
const SHARE_LIMBS: usize = 8;
const SHARE_LIMB_BITS: usize = 16;
const CTX_LIMBS: usize = 8;
const SCOPE_LIMBS: usize = 5;

/// What a proof's `ctx` binds besides chain and pool (SPEC §2.2). A consolidation's has
/// `recipient = 0`, `fee = 0` and `actionHash = 0` (§6.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Context {
    pub recipient: Address,
    pub relayer: Address,
    pub fee: U256,
    pub action_hash: B256,
    pub memo_hash: B256,
    pub hint: B256,
    pub expiry: u64,
}

impl Context {
    /// `ctx` for this chain and pool: eight 30-bit limbs of
    /// `keccak256(abi.encode(CTX_TAG, chainId, pool, recipient, relayer, fee, actionHash,
    /// memoHash, hint, expiry))`. A fee above 2^128 cannot be bound by a proof.
    pub fn limbs(&self, chain_id: u64, pool: Address) -> Result<[u32; CTX_LIMBS]> {
        let fee = u128::try_from(self.fee).map_err(|_| anyhow::anyhow!("Fee out of range"))?;
        let limbs = TransactCtx {
            chain_id,
            pool: pool.into_array(),
            recipient: self.recipient.into_array(),
            relayer: self.relayer.into_array(),
            fee,
            action_hash: self.action_hash.0,
            memo_hash: self.memo_hash.0,
            hint: self.hint.0,
            expiry: self.expiry,
        }
        .limbs();
        Ok(limbs.map(|limb| limb.as_canonical_u32()))
    }
}

/// The pool's scope (SPEC §1.6) as five canonical limbs.
pub fn scope(chain_id: u64, pool: Address) -> [u32; SCOPE_LIMBS] {
    statement::scope(chain_id, &pool.into_array()).map(|limb| limb.as_canonical_u32())
}

/// A digest's `bytes32`: sixteen little-endian 16-bit limbs, limb 0 first (SPEC §0.3), as the pool
/// reads roots, nullifiers and commitments from the public values.
fn word(limbs: &[u32]) -> B256 {
    let mut word = [0u8; 32];
    for (i, limb) in limbs.iter().take(DIGEST).enumerate() {
        word[2 * i..2 * i + 2].copy_from_slice(&(*limb as u16).to_le_bytes());
    }
    B256::from(word)
}

/// Public values, each checked canonical (`< p`), as the verifiers require.
fn canonical(values: &[u32], count: usize, digest_end: usize) -> Result<()> {
    ensure!(values.len() == count, "Wrong number of public values");
    ensure!(
        values[..digest_end].iter().all(|&x| x <= u16::MAX as u32)
            && values[digest_end..].iter().all(|v| *v < P),
        "Noncanonical public value"
    );
    Ok(())
}

/// The 124 public values of a transact proof (SPEC §2.2).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TransactValues(Vec<u32>);

impl TransactValues {
    const NF: usize = 16;
    const CM_OUT: usize = 48;
    const PUB_ASSET: usize = 96;
    const PUBLIC_OUT: usize = 102;
    const CTX: usize = 110;
    const SCOPE: usize = 118;
    const REFUND: usize = 123;

    /// Public values with the limb ranges `SealPool` enforces: canonical values, 27-bit asset
    /// limbs, 16-bit share limbs and a boolean `refund`.
    pub fn new(values: Vec<u32>) -> Result<Self> {
        canonical(&values, TRANSACT_VALUES, Self::PUB_ASSET)?;
        ensure!(
            values[Self::PUB_ASSET..Self::PUB_ASSET + ASSET_LIMBS]
                .iter()
                .all(|l| *l >> ASSET_LIMB_BITS == 0)
                && values[Self::PUBLIC_OUT..Self::PUBLIC_OUT + SHARE_LIMBS]
                    .iter()
                    .all(|l| *l >> SHARE_LIMB_BITS == 0)
                && values[Self::REFUND] <= 1,
            "Noncanonical public value"
        );
        Ok(Self(values))
    }
    pub fn values(&self) -> &[u32] {
        &self.0
    }
    pub fn root(&self) -> B256 {
        word(&self.0[..DIGEST])
    }
    pub fn nullifiers(&self) -> [B256; 2] {
        std::array::from_fn(|i| word(&self.0[Self::NF + DIGEST * i..]))
    }
    /// The payment, the change and the relayer's fee note (SPEC §2.1).
    pub fn commitments(&self) -> [B256; 3] {
        std::array::from_fn(|j| word(&self.0[Self::CM_OUT + DIGEST * j..]))
    }
    /// The position value leaves the pool from; 0 when none does.
    pub fn position(&self) -> U256 {
        self.0[Self::PUB_ASSET..Self::PUB_ASSET + ASSET_LIMBS]
            .iter()
            .enumerate()
            .fold(U256::ZERO, |id, (m, limb)| {
                id | (U256::from(*limb) << (ASSET_LIMB_BITS * m))
            })
    }
    /// The shares leaving the pool.
    pub fn public_out(&self) -> U256 {
        self.0[Self::PUBLIC_OUT..Self::PUBLIC_OUT + SHARE_LIMBS]
            .iter()
            .enumerate()
            .fold(U256::ZERO, |out, (k, limb)| {
                out | (U256::from(*limb) << (SHARE_LIMB_BITS * k))
            })
    }
    pub fn ctx(&self) -> &[u32] {
        &self.0[Self::CTX..Self::CTX + CTX_LIMBS]
    }
    pub fn scope(&self) -> &[u32] {
        &self.0[Self::SCOPE..Self::SCOPE + SCOPE_LIMBS]
    }
    /// Whether the action refunds its input (SPEC §4.3), as the history reader needs to know.
    #[allow(dead_code)]
    pub fn refund(&self) -> bool {
        self.0[Self::REFUND] == 1
    }
    /// The checks `SealPool._transact` makes before verifying that need no state: the context,
    /// the scope, and no public asset or fee without a public output.
    pub fn check(&self, chain_id: u64, pool: Address, ctx: &Context) -> Result<()> {
        ensure!(
            self.ctx() == ctx.limbs(chain_id, pool)?,
            "Proof context differs from the request"
        );
        ensure!(self.scope() == scope(chain_id, pool), "Wrong proof scope");
        let [nf0, nf1] = self.nullifiers();
        ensure!(nf0 != nf1, "Duplicate nullifier");
        if self.public_out().is_zero() {
            ensure!(
                self.position().is_zero() && ctx.fee.is_zero(),
                "A fee or a public asset without a public output"
            );
        }
        Ok(())
    }
    /// `TransactVerifierP100T.verify(proof, pv)`, natively.
    pub fn verify(&self, proof: &[u8]) -> Result<()> {
        verify::verify_transact(proof, &self.0)
            .map_err(|error| anyhow::anyhow!("Invalid transact proof: {error:?}"))
    }
}

/// The 173 public values of a consolidation proof (SPEC §6.2).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConsolidateValues(Vec<u32>);

impl ConsolidateValues {
    const NF: usize = 16;
    const INPUTS: usize = 8;
    #[allow(dead_code)]
    const CM_OUT: usize = 144;
    const CTX: usize = 160;
    const SCOPE: usize = 168;

    pub fn new(values: Vec<u32>) -> Result<Self> {
        canonical(&values, CONSOLIDATE_VALUES, Self::CTX)?;
        Ok(Self(values))
    }
    pub fn values(&self) -> &[u32] {
        &self.0
    }
    pub fn root(&self) -> B256 {
        word(&self.0[..DIGEST])
    }
    pub fn nullifiers(&self) -> [B256; Self::INPUTS] {
        std::array::from_fn(|i| word(&self.0[Self::NF + DIGEST * i..]))
    }
    #[allow(dead_code)]
    pub fn commitment(&self) -> B256 {
        word(&self.0[Self::CM_OUT..])
    }
    pub fn ctx(&self) -> &[u32] {
        &self.0[Self::CTX..Self::CTX + CTX_LIMBS]
    }
    pub fn scope(&self) -> &[u32] {
        &self.0[Self::SCOPE..Self::SCOPE + SCOPE_LIMBS]
    }
    /// `SealPool.consolidate`'s stateless checks: the context with `recipient = fee =
    /// actionHash = 0`, the scope and eight distinct nullifiers.
    pub fn check(&self, chain_id: u64, pool: Address, ctx: &Context) -> Result<()> {
        ensure!(
            ctx.recipient.is_zero() && ctx.fee.is_zero() && ctx.action_hash.is_zero(),
            "A consolidation binds no recipient, fee or action"
        );
        ensure!(
            self.ctx() == ctx.limbs(chain_id, pool)?,
            "Proof context differs from the request"
        );
        ensure!(self.scope() == scope(chain_id, pool), "Wrong proof scope");
        let nullifiers = self.nullifiers();
        ensure!(
            nullifiers
                .iter()
                .enumerate()
                .all(|(i, nf)| !nullifiers[..i].contains(nf)),
            "Duplicate nullifier"
        );
        Ok(())
    }
    /// `ConsolidateVerifierP100T.verify(proof, pv)`, natively.
    pub fn verify(&self, proof: &[u8]) -> Result<()> {
        verify::verify_consolidate(proof, &self.0)
            .map_err(|error| anyhow::anyhow!("Invalid consolidation proof: {error:?}"))
    }
}

/// The public values of an ABI `uint256[]`, as the pool takes them.
#[allow(dead_code)]
pub fn values_of_words(words: &[U256]) -> Result<Vec<u32>> {
    words
        .iter()
        .map(|w| {
            let v = u32::try_from(*w).map_err(|_| anyhow::anyhow!("Noncanonical public value"))?;
            ensure!(v < P, "Noncanonical public value");
            Ok(v)
        })
        .collect()
}

/// A position id's token and mode: `positionId = uint160(token) | mode << 160` (SPEC §1.3).
pub fn position_parts(position: U256) -> Result<(Address, u8)> {
    ensure!(position >> 161 == U256::ZERO, "Invalid position");
    let mode = u8::from(position.bit(160));
    let token = Address::from_word(B256::from(
        position & ((U256::from(1) << 160) - U256::from(1)),
    ));
    Ok((token, mode))
}

/// `noteCommitment(position, shares, pre)` (SPEC §1.4): what a note of `shares` in `position`
/// paid to precommitment `pre` commits to.
pub fn note_commitment(pre: B256, position: U256, shares: u128) -> Result<B256> {
    let (token, mode) = position_parts(position)?;
    let pre = from_bytes(&pre.0);
    let cm = note::commitment(&pre, &note::position_id(&token.into_array(), mode), shares);
    Ok(B256::from(digest_word(&cm)))
}

/// The relayer's fee key: eight canonical KoalaBear elements (`SEAL_FEE_SPEND_KEY`, comma
/// separated, as `seal-cli --raw-keys` reads it). Each quote names a fresh precommitment of its
/// `pk`, so the chain never shows one fee note's precommitment twice, and a fee note reveals
/// neither its position nor its amount to anyone who reads quotes.
#[derive(Clone)]
pub struct FeeKey {
    pk: Digest,
    /// Derives each quote's blinding.
    blinds: zeroize::Zeroizing<[u8; 32]>,
}

impl FeeKey {
    pub fn new(sk: &[u32; 8]) -> Result<Self> {
        ensure!(
            sk.iter().all(|x| *x < P) && sk.iter().any(|x| *x != 0),
            "Invalid fee spending key"
        );
        let elements: Sk = sk.map(F::from_u32);
        let mut seed = Sha256::new();
        seed.update(b"seal.relay.fee-blind");
        for x in sk {
            seed.update(x.to_be_bytes());
        }
        Ok(Self {
            pk: note::pk(&elements),
            blinds: zeroize::Zeroizing::new(seed.finalize().into()),
        })
    }
    /// `SEAL_FEE_SPEND_KEY`'s form: eight decimal elements, comma separated.
    pub fn parse(text: &str) -> Result<Self> {
        let values = text
            .split(',')
            .map(|x| x.trim().parse::<u32>().map_err(anyhow::Error::from))
            .collect::<Result<Vec<_>>>()?;
        let Ok(sk) = <[u32; 8]>::try_from(values) else {
            bail!("The fee spending key is eight elements");
        };
        Self::new(&sk)
    }
    /// `SEAL_FEE_SPEND_KEY`.
    pub fn load() -> Result<Self> {
        let text = zeroize::Zeroizing::new(std::env::var("SEAL_FEE_SPEND_KEY")?);
        Self::parse(text.trim())
    }
    /// A new key in `SEAL_FEE_SPEND_KEY`'s form: eight uniform canonical elements, not all zero.
    pub fn random_text() -> String {
        use rand::Rng;
        let mut rng = rand::rngs::OsRng;
        loop {
            let sk: [u32; 8] = std::array::from_fn(|_| rng.gen_range(0..P));
            if sk.iter().any(|x| *x != 0) {
                return sk.map(|x| x.to_string()).join(",");
            }
        }
    }
    pub fn pk(&self) -> B256 {
        B256::from(digest_word(&self.pk))
    }
    /// The fee note a confirmed action paid this key, as `seal --raw-keys payment import --role
    /// fee` reads a ledger row: its position, shares and blinding.
    pub fn ledger_row(&self, quote_id: &str, position: B256, shares: &str) -> serde_json::Value {
        serde_json::json!({"position": position, "shares": shares, "blind": self.blind(quote_id)})
    }
    /// The blinding of the fee note quote `quote_id` asks for: seven canonical elements, drawn by
    /// rejection from HMAC-SHA256 of the quote ID under the key's own seed.
    pub fn blind(&self, quote_id: &str) -> [u32; 7] {
        use hmac::{Hmac, Mac};
        let mut out = [0u32; 7];
        let (mut found, mut block) = (0, 0u32);
        while found < out.len() {
            let mut mac =
                <Hmac<Sha256> as Mac>::new_from_slice(self.blinds.as_slice()).expect("HMAC key");
            mac.update(b"quote:");
            mac.update(quote_id.as_bytes());
            mac.update(&block.to_be_bytes());
            let bytes = mac.finalize().into_bytes();
            for chunk in bytes.chunks_exact(4) {
                let v = u32::from_be_bytes(chunk.try_into().expect("4 bytes")) & 0x7fff_ffff;
                if v < P && found < out.len() {
                    out[found] = v;
                    found += 1;
                }
            }
            block += 1;
        }
        out
    }
    /// `pre = out(TAG_PRE ‖ pk ‖ blind)` for quote `quote_id`: the precommitment its fee note pays.
    pub fn pre(&self, quote_id: &str) -> B256 {
        self.pre_of(&self.blind(quote_id))
    }
    fn pre_of(&self, blind: &[u32; 7]) -> B256 {
        let owner = Owner {
            pk: self.pk,
            blind: blind.map(F::from_u32),
        };
        B256::from(digest_word(&owner.pre()))
    }
    /// The commitment of the fee note a ledger row (`ledger_row`) describes, paid to this key.
    pub fn row_commitment(&self, row: &serde_json::Value) -> Result<B256> {
        let position: B256 = serde_json::from_value(row["position"].clone())?;
        let shares: u128 = row["shares"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Missing shares"))?
            .parse()?;
        let blind: [u32; 7] = serde_json::from_value(row["blind"].clone())?;
        ensure!(blind.iter().all(|x| *x < P), "Noncanonical blinding");
        note_commitment(self.pre_of(&blind), U256::from_be_bytes(position.0), shares)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::path::PathBuf;

    fn vectors() -> Value {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../crates/seal-core/testdata/sdk-vectors.json");
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }
    fn b256(v: &Value) -> B256 {
        v.as_str().unwrap().parse().unwrap()
    }

    #[test]
    fn commitments_match_the_sdk_vectors() {
        let v = vectors();
        for case in v["noteCommitment"].as_array().unwrap() {
            assert_eq!(
                note_commitment(
                    b256(&case["pre"]),
                    U256::from_be_bytes(b256(&case["position"]).0),
                    case["shares"].as_str().unwrap().parse().unwrap(),
                )
                .unwrap(),
                b256(&case["cm"])
            );
        }
    }

    #[test]
    fn the_fee_key_derives_its_pk_and_precommitments_as_the_wallets_do() {
        let v = vectors();
        let account = &v["accounts"][0];
        let sk: Vec<u32> = serde_json::from_value(account["sk"].clone()).unwrap();
        let key = FeeKey::new(&sk.clone().try_into().unwrap()).unwrap();
        assert_eq!(key.pk(), b256(&account["pk"]));
        let text = sk.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        assert_eq!(FeeKey::parse(&text).unwrap().pk(), key.pk());
        for case in v["precommitment"].as_array().unwrap() {
            if b256(&case["pk"]) != key.pk() {
                continue;
            }
            let blind: Vec<u32> = serde_json::from_value(case["blind"].clone()).unwrap();
            let owner = Owner {
                pk: key.pk,
                blind: <[u32; 7]>::try_from(blind).unwrap().map(F::from_u32),
            };
            assert_eq!(B256::from(digest_word(&owner.pre())), b256(&case["pre"]));
        }
        // Each quote has its own precommitment; the same quote always the same one.
        assert_ne!(key.pre("a"), key.pre("b"));
        assert_eq!(key.pre("a"), key.pre("a"));
        assert!(key.blind("a").iter().all(|x| *x < P));
        assert!(FeeKey::parse("1,2,3").is_err());
        assert!(FeeKey::new(&[0; 8]).is_err());
        assert!(FeeKey::new(&[P; 8]).is_err());
    }

    #[test]
    fn the_scope_matches_the_sdk_vectors() {
        let v = vectors();
        for case in v["scope"].as_array().unwrap() {
            let limbs: Vec<u32> = serde_json::from_value(case["scope"].clone()).unwrap();
            assert_eq!(
                scope(
                    case["chainId"].as_u64().unwrap(),
                    case["pool"].as_str().unwrap().parse().unwrap()
                )
                .to_vec(),
                limbs
            );
        }
    }

    /// The forge fixtures' real proofs (`seal fixture-pool`): every check passes, and a changed
    /// context, scope or public value is refused.
    #[test]
    fn the_pool_fixtures_pass_the_stateless_checks_and_the_native_verifier() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../seal-pool/packages/contracts/test/fixtures/seal/pool-real-p100t.json");
        let fixture: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let pool: Address = fixture["pool"].as_str().unwrap().parse().unwrap();
        let chain_id = fixture["chainId"].as_u64().unwrap();
        for name in ["withdraw", "transfer"] {
            let case = &fixture[name];
            let values = TransactValues::new(
                serde_json::from_value::<Vec<u32>>(case["pv"].clone()).unwrap(),
            )
            .unwrap();
            let ctx = Context {
                recipient: case["recipient"].as_str().unwrap().parse().unwrap(),
                relayer: case["relayer"].as_str().unwrap().parse().unwrap(),
                fee: case["fee"].to_string().trim_matches('"').parse().unwrap(),
                action_hash: b256(&case["actionHash"]),
                memo_hash: b256(&case["memoHash"]),
                hint: b256(&case["hint"]),
                expiry: case["expiry"].as_u64().unwrap(),
            };
            values.check(chain_id, pool, &ctx).unwrap();
            assert_eq!(values.root(), b256(&case["root"]));
            assert_eq!(
                values.nullifiers().to_vec(),
                case["nf"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(b256)
                    .collect::<Vec<_>>()
            );
            assert_eq!(
                values.commitments().to_vec(),
                case["cm"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(b256)
                    .collect::<Vec<_>>()
            );
            let public_out: U256 = case["publicOut"]
                .to_string()
                .trim_matches('"')
                .parse()
                .unwrap();
            assert_eq!(values.public_out(), public_out);
            if !public_out.is_zero() {
                assert_eq!(
                    values.position(),
                    U256::from_be_bytes(b256(&case["position"]).0)
                );
            }
            let proof = alloy::hex::decode(case["proof"].as_str().unwrap()).unwrap();
            values.verify(&proof).unwrap();

            let mut other = ctx;
            other.expiry += 1;
            assert!(values.check(chain_id, pool, &other).is_err());
            assert!(values.check(chain_id + 1, pool, &ctx).is_err());
            let mut changed = values.values().to_vec();
            changed[8] ^= 1;
            assert!(
                TransactValues::new(changed)
                    .unwrap()
                    .verify(&proof)
                    .is_err()
            );
        }
    }

    #[test]
    fn positions_split_into_token_and_mode() {
        let token: Address = "0x00000000000000000000000000000000000e4f0a"
            .parse()
            .unwrap();
        let aave = U256::from_be_bytes(token.into_word().0) | (U256::from(1) << 160);
        assert_eq!(position_parts(aave).unwrap(), (token, 1));
        assert!(position_parts(U256::from(1) << 161).is_err());
    }
}
