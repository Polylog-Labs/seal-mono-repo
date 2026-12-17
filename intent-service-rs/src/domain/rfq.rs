//! Private RFQ on the hash-based pool (`RfqAdapter`, docs/hash-based/SPEC.md §4.4), as the
//! relayer's hosted maker answers it.
//!
//! A taker asks this relayer's maker for a price (`POST /relay/rfq/quote`). The quote names both
//! notes and the trade hash, so the taker proves her leg with the SDK (`proveRfqLeg`, role
//! `taker`) and hands it over (`POST /relay/rfq/accept`). The maker checks the leg, prices the
//! trade again (last look), proves its own leg with `seal rfq leg` and submits
//! `RfqAdapter.settle(makerLeg, takerLeg, terms)` itself.
//!
//! A note is named by who receives it: `makerNote` pays the maker (the taker leg's output 0),
//! `takerNote` pays the taker (the maker leg's output 0). Both legs bind
//! `tradeHash = keccak256(abi.encode(keccak256("pq3.rfq"), chainId, adapter, makerNote,
//! takerNote, deadline, nonce))` as `actionHash`, with the adapter as recipient and
//! `expiry = deadline`.
//!
//! Every amount is in position shares and is a decimal string on the wire; positions are
//! `uint160(token) | mode << 160` as a `bytes32`. Nothing here reads the chain.

use super::{
    abi::RfqAdapter,
    stark::{self, Context, TransactValues},
};
use alloy::{
    primitives::{Address, B256, Bytes, U256, keccak256},
    sol_types::SolValue,
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

/// The largest proof a leg may carry: as a relayed transact's (`relay::MAX_PROOF_BYTES`).
pub const MAX_PROOF_BYTES: usize = super::relay::MAX_PROOF_BYTES;

/// `keccak256("pq3.rfq")`, the adapter's `RFQ_DOMAIN`.
pub fn rfq_domain() -> B256 {
    keccak256("pq3.rfq")
}

/// Where trades settle: the chain, the pool both legs prove against, and its `RfqAdapter`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Venue {
    pub chain_id: u64,
    pub pool: Address,
    pub adapter: Address,
}

/// `RfqAdapter.Terms`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Terms {
    pub maker_note: B256,
    pub taker_note: B256,
    pub deadline: u64,
    pub nonce: B256,
}

impl Terms {
    /// `RfqAdapter.tradeHash(makerNote, takerNote, deadline, nonce)` on `venue`.
    pub fn trade_hash(&self, venue: &Venue) -> B256 {
        keccak256(
            (
                rfq_domain(),
                U256::from(venue.chain_id),
                venue.adapter,
                self.maker_note,
                self.taker_note,
                U256::from(self.deadline),
                self.nonce,
            )
                .abi_encode_params(),
        )
    }
    pub fn abi(&self) -> RfqAdapter::Terms {
        RfqAdapter::Terms {
            makerNote: self.maker_note,
            takerNote: self.taker_note,
            deadline: U256::from(self.deadline),
            nonce: self.nonce,
        }
    }
    pub fn wire(&self) -> WireTerms {
        WireTerms {
            maker_note: self.maker_note,
            taker_note: self.taker_note,
            deadline: self.deadline.to_string(),
            nonce: self.nonce,
        }
    }
}

/// `Terms` on the wire.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireTerms {
    pub maker_note: B256,
    pub taker_note: B256,
    pub deadline: String,
    pub nonce: B256,
}

/// `RfqAdapter.Leg` on the wire: as the SDK's `proveRfqLeg` and `seal rfq leg` give it, with the
/// public values and the fee as decimal strings.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Leg {
    pub proof: Bytes,
    pub pv: Vec<String>,
    pub relayer: Address,
    pub fee: String,
    pub memo_hash: B256,
    pub hint: B256,
}

impl Leg {
    /// The public values, each a canonical decimal below the KoalaBear prime.
    pub fn values(&self) -> Result<TransactValues> {
        ensure!(
            self.pv.len() == stark::TRANSACT_VALUES,
            "Wrong number of public values"
        );
        let values = self
            .pv
            .iter()
            .map(|text| {
                ensure!(
                    !text.is_empty()
                        && text.len() <= 10
                        && text.bytes().all(|b| b.is_ascii_digit())
                        && (text == "0" || !text.starts_with('0')),
                    "Noncanonical public value"
                );
                Ok(text.parse::<u32>()?)
            })
            .collect::<Result<Vec<_>>>()?;
        TransactValues::new(values)
    }
    pub fn fee(&self) -> Result<U256> {
        crate::config::uint(&self.fee)
    }
    pub fn abi(&self) -> Result<RfqAdapter::Leg> {
        let values = self.values()?;
        let mut pv = [U256::ZERO; stark::TRANSACT_VALUES];
        for (word, value) in pv.iter_mut().zip(values.values()) {
            *word = U256::from(*value);
        }
        Ok(RfqAdapter::Leg {
            proof: self.proof.clone(),
            pv,
            relayer: self.relayer,
            fee: self.fee()?,
            memoHash: self.memo_hash,
            hint: self.hint,
        })
    }
}

/// `RfqAdapter.settle(maker, taker, terms)`.
pub fn settle_call(maker: &Leg, taker: &Leg, terms: &Terms) -> Result<Vec<u8>> {
    use alloy::sol_types::SolCall;
    Ok(RfqAdapter::settleCall {
        maker: maker.abi()?,
        taker: taker.abi()?,
        terms: terms.abi(),
    }
    .abi_encode())
}

/// Why a taker's leg is refused, as the `reason` the trade reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LegError {
    /// Not 76 canonical public values, or an oversized proof.
    Malformed,
    /// Output 0 is not `makerNote`.
    WrongNote,
    /// `ctx` binds another adapter, trade hash, deadline, relayer, fee, memo or hint.
    WrongContext,
    /// Another pool's or chain's scope.
    WrongScope,
    /// Both inputs share a nullifier.
    DuplicateNullifier,
    /// The adapter's fee rule: `publicOut = fee`, and a fee only from an idle position to a
    /// nonzero relayer.
    FeeRule,
}

impl LegError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Malformed => "malformed_leg",
            Self::WrongNote => "wrong_note",
            Self::WrongContext => "wrong_context",
            Self::WrongScope => "wrong_scope",
            Self::DuplicateNullifier => "duplicate_nullifier",
            Self::FeeRule => "fee_rule",
        }
    }
}

impl std::fmt::Display for LegError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}
impl std::error::Error for LegError {}

/// The checks of a taker's leg that need no chain state, as `RfqAdapter.settle` and
/// `SealPool.transactForAction` make them: its public values, output 0, its context (which binds
/// the deadline as `expiry`), its scope and the fee rule. The caller checks the nullifiers, the
/// root and the proof.
pub fn check_taker_leg(
    venue: &Venue,
    terms: &Terms,
    leg: &Leg,
) -> std::result::Result<TransactValues, LegError> {
    if leg.proof.is_empty() || leg.proof.len() > MAX_PROOF_BYTES {
        return Err(LegError::Malformed);
    }
    let values = leg.values().map_err(|_| LegError::Malformed)?;
    let fee = leg.fee().map_err(|_| LegError::Malformed)?;
    if values.commitments()[0] != terms.maker_note {
        return Err(LegError::WrongNote);
    }
    let ctx = Context {
        recipient: venue.adapter,
        relayer: leg.relayer,
        fee,
        action_hash: terms.trade_hash(venue),
        memo_hash: leg.memo_hash,
        hint: leg.hint,
        expiry: terms.deadline,
    };
    let limbs = ctx
        .limbs(venue.chain_id, venue.pool)
        .map_err(|_| LegError::WrongContext)?;
    if values.ctx() != limbs {
        return Err(LegError::WrongContext);
    }
    if values.scope() != stark::scope(venue.chain_id, venue.pool) {
        return Err(LegError::WrongScope);
    }
    let [nf0, nf1] = values.nullifiers();
    if nf0 == nf1 {
        return Err(LegError::DuplicateNullifier);
    }
    let out = values.public_out();
    let fee_rule = if out.is_zero() {
        // No public asset without a public output (`SealPool._transact`).
        values.position().is_zero()
    } else {
        out == fee && !leg.relayer.is_zero() && values.position() >> 160 == U256::ZERO
    };
    if !fee_rule || out != fee {
        return Err(LegError::FeeRule);
    }
    Ok(values)
}

/// The maker's own leg as `seal rfq leg` proved it: output 0 is `takerNote`, nothing leaves the
/// pool, no relayer and no fee (the adapter's `MakerLegPublic` rule), bound to this trade.
pub fn check_maker_leg(venue: &Venue, terms: &Terms, leg: &Leg) -> Result<()> {
    let values = leg.values()?;
    ensure!(
        values.commitments()[0] == terms.taker_note,
        "The maker leg pays another note"
    );
    ensure!(
        values.public_out().is_zero() && leg.fee()?.is_zero() && leg.relayer.is_zero(),
        "The maker leg is public"
    );
    values.check(
        venue.chain_id,
        venue.pool,
        &Context {
            recipient: venue.adapter,
            relayer: Address::ZERO,
            fee: U256::ZERO,
            action_hash: terms.trade_hash(venue),
            memo_hash: leg.memo_hash,
            hint: leg.hint,
            expiry: terms.deadline,
        },
    )
}

/// Buy shares a quote pays: the reference's executable buy shares less the spread, less the
/// network cost in buy shares. `None` when nothing is left.
pub fn offer(reference_buy: U256, spread_bps: u32, network_shares: U256) -> Option<U256> {
    let priced = reference_buy.checked_mul(U256::from(10_000 - spread_bps.min(10_000)))?
        / U256::from(10_000);
    priced
        .checked_sub(network_shares)
        .filter(|shares| !shares.is_zero())
}

/// Last look (#359): whether a quote that pays `quoted` buy shares may still be filled when the
/// fresh price, after spread and network cost, offers `fresh`. It may when it pays at most
/// `tolerance_bps` more than the fresh offer.
pub fn last_look(quoted: U256, fresh: U256, tolerance_bps: u32) -> bool {
    let limit = fresh.saturating_mul(U256::from(10_000 + u64::from(tolerance_bps)));
    quoted.saturating_mul(U256::from(10_000)) <= limit
}

// ---------------------------------------------------------------------------------------------
// HTTP messages.

/// One quoted pair, from the taker's side: she sells `sellPosition` and receives `buyPosition`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pair {
    pub sell_position: B256,
    pub buy_position: B256,
    /// Optional sell-share limit for a position with a different unit scale.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_shares: Option<String>,
}

/// A hosted maker, as `GET /relay/rfq/makers` lists it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Desk {
    pub id: String,
    pub pairs: Vec<Pair>,
    /// Bounds of `sellShares`.
    pub min_shares: String,
    pub max_shares: String,
    /// How long a quote can be accepted.
    pub quote_seconds: u64,
    /// Seconds from the quote to its trade's deadline.
    pub deadline_seconds: u64,
}

/// `GET /relay/rfq/makers`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Makers {
    pub makers: Vec<Desk>,
}

/// `POST /relay/rfq/quote`: the taker sells `sellShares` of `sellPosition` and is paid in
/// `buyPosition` at `takerPrecommitment` (from the SDK's `rfqReceive`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuoteRequest {
    pub sell_position: B256,
    pub buy_position: B256,
    pub sell_shares: String,
    pub taker_precommitment: B256,
}

/// A firm quote: the taker proves her leg to these terms and accepts it before `validUntil`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Quote {
    pub quote_id: String,
    pub maker: String,
    pub adapter: Address,
    pub chain_id: String,
    pub sell_position: B256,
    pub buy_position: B256,
    pub sell_shares: String,
    pub buy_shares: String,
    /// The taker's leg pays `sellShares` of `sellPosition` to it: `makerNote`.
    pub maker_precommitment: B256,
    pub nonce: B256,
    pub deadline: String,
    pub valid_until: String,
    pub maker_note: B256,
    pub taker_note: B256,
    pub trade_hash: B256,
    /// The costs already deducted from the executable price, in buy-position shares.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub costs: Option<QuoteCosts>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteCosts {
    pub network_shares: String,
    pub spread_shares: String,
}

/// What a quote binds, before its notes are computed.
pub struct QuoteTerms {
    pub quote_id: String,
    pub maker: String,
    pub sell_position: U256,
    pub buy_position: U256,
    pub sell_shares: u128,
    pub buy_shares: u128,
    pub maker_precommitment: B256,
    pub taker_precommitment: B256,
    pub nonce: B256,
    pub deadline: u64,
    pub valid_until: u64,
}

pub fn position_word(position: U256) -> B256 {
    B256::from(position.to_be_bytes::<32>())
}

impl Quote {
    /// The quote for `terms` on `venue`: both notes (`noteCommitment(position, shares, pre)`)
    /// and the trade hash.
    pub fn new(venue: &Venue, terms: QuoteTerms) -> Result<Self> {
        ensure!(
            terms.maker_precommitment != terms.taker_precommitment,
            "Both notes would pay one precommitment"
        );
        let maker_note = stark::note_commitment(
            terms.maker_precommitment,
            terms.sell_position,
            terms.sell_shares,
        )?;
        let taker_note = stark::note_commitment(
            terms.taker_precommitment,
            terms.buy_position,
            terms.buy_shares,
        )?;
        ensure!(maker_note != taker_note, "Both notes are one");
        let trade = Terms {
            maker_note,
            taker_note,
            deadline: terms.deadline,
            nonce: terms.nonce,
        };
        Ok(Self {
            quote_id: terms.quote_id,
            maker: terms.maker,
            adapter: venue.adapter,
            chain_id: venue.chain_id.to_string(),
            sell_position: position_word(terms.sell_position),
            buy_position: position_word(terms.buy_position),
            sell_shares: terms.sell_shares.to_string(),
            buy_shares: terms.buy_shares.to_string(),
            maker_precommitment: terms.maker_precommitment,
            nonce: terms.nonce,
            deadline: terms.deadline.to_string(),
            valid_until: terms.valid_until.to_string(),
            maker_note,
            taker_note,
            trade_hash: trade.trade_hash(venue),
            costs: None,
        })
    }
    pub fn terms(&self) -> Result<Terms> {
        Ok(Terms {
            maker_note: self.maker_note,
            taker_note: self.taker_note,
            deadline: self.deadline.parse()?,
            nonce: self.nonce,
        })
    }
}

/// `POST /relay/rfq/accept`: the taker's leg for quote `quoteId`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Accept {
    pub quote_id: String,
    pub leg: Leg,
}

/// How a trade stands, as `GET /relay/rfq/trades/{tradeHash}` reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    /// Accepted: the maker proves its leg.
    Proving,
    /// The pair is sent to the adapter.
    Settling,
    /// `RfqSettled` is mined: both notes exist.
    Settled,
    /// The maker would not trade: `reason` says why. Nothing was sent.
    Refused,
    /// Proving or settling failed: nothing settled, and the taker's notes stay hers.
    Failed,
    /// The deadline passed before the pair settled.
    Expired,
}

/// `POST /relay/rfq/accept`'s answer (202) and `GET /relay/rfq/trades/{tradeHash}`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Trade {
    pub trade_hash: B256,
    pub state: State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transaction_hash: Option<B256>,
    /// The maker's leg, once the pair settled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maker_leg: Option<Leg>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terms: Option<WireTerms>,
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) const CHAIN_ID: u64 = 31337;
    pub(crate) fn venue() -> Venue {
        Venue {
            chain_id: CHAIN_ID,
            pool: "0x5eA1000000000000000000000000000000000001"
                .parse()
                .unwrap(),
            adapter: "0x5ea10000000000000000000000000000000000a0"
                .parse()
                .unwrap(),
        }
    }

    /// Eight canonical limbs: a digest as the public values carry it.
    pub(crate) fn limbs(word: B256) -> Vec<u32> {
        word.0
            .chunks_exact(4)
            .map(|c| u32::from_be_bytes(c.try_into().unwrap()))
            .collect()
    }
    /// A word whose eight limbs are canonical.
    pub(crate) fn canonical(name: &str) -> B256 {
        let mut word = keccak256(name).0;
        for chunk in word.chunks_exact_mut(4) {
            let limb = u32::from_be_bytes(chunk.try_into().unwrap()) % stark::P;
            chunk.copy_from_slice(&limb.to_be_bytes());
        }
        B256::from(word)
    }

    /// A leg whose public values bind `terms` on `venue`, paying `pays` at output 0, with
    /// `public_out` shares of `position` leaving the pool to `relayer` as `fee`. The proof is a
    /// placeholder: only the native verifier would refuse it.
    pub(crate) fn leg(
        venue: &Venue,
        terms: &Terms,
        name: &str,
        pays: B256,
        public: Option<(U256, U256, Address)>,
    ) -> Leg {
        let (position, out, relayer) = public.unwrap_or((U256::ZERO, U256::ZERO, Address::ZERO));
        let memo_hash = keccak256(format!("{name}:memo"));
        let hint = keccak256(format!("{name}:hint"));
        let ctx = Context {
            recipient: venue.adapter,
            relayer,
            fee: out,
            action_hash: terms.trade_hash(venue),
            memo_hash,
            hint,
            expiry: terms.deadline,
        };
        let mut pv = Vec::new();
        pv.extend(limbs(canonical(&format!("{name}:root"))));
        pv.extend(limbs(canonical(&format!("{name}:nf0"))));
        pv.extend(limbs(canonical(&format!("{name}:nf1"))));
        pv.extend(limbs(pays));
        pv.extend(limbs(canonical(&format!("{name}:cm1"))));
        pv.extend(limbs(canonical(&format!("{name}:cm2"))));
        let split = |value: U256, bits: usize, count: usize| -> Vec<u32> {
            let mask = (U256::from(1) << bits) - U256::from(1);
            (0..count)
                .map(|i| ((value >> (bits * i)) & mask).to::<u32>())
                .collect()
        };
        pv.extend(split(position, 27, 6));
        pv.extend(split(out, 16, 8));
        pv.extend(ctx.limbs(venue.chain_id, venue.pool).unwrap());
        pv.extend(stark::scope(venue.chain_id, venue.pool));
        pv.push(0);
        Leg {
            proof: Bytes::from(vec![0x5e; 64]),
            pv: pv.iter().map(u32::to_string).collect(),
            relayer,
            fee: out.to_string(),
            memo_hash,
            hint,
        }
    }

    pub(crate) fn terms() -> Terms {
        Terms {
            maker_note: canonical("maker-note"),
            taker_note: canonical("taker-note"),
            deadline: 1_800_000_060,
            nonce: keccak256("nonce"),
        }
    }

    /// `rfqTradeHash` of `seal-pool/packages/sdk/src/stark/rfq.ts`, computed with ethers for
    /// these terms on chain 31337 and adapter `0x5ea1…00a0`.
    #[test]
    fn the_trade_hash_matches_the_sdk() {
        let terms = Terms {
            maker_note: B256::repeat_byte(0x11),
            taker_note: B256::repeat_byte(0x22),
            deadline: 1_800_000_060,
            nonce: B256::repeat_byte(0x33),
        };
        assert_eq!(
            rfq_domain(),
            "0x727f00cb950623cecef13eb9bc84fe01b018774f839ef6e2f86386e8807d7046"
                .parse::<B256>()
                .unwrap()
        );
        assert_eq!(
            terms.trade_hash(&venue()),
            SDK_TRADE_HASH.parse::<B256>().unwrap()
        );
    }
    const SDK_TRADE_HASH: &str =
        "0x5b4e6433c802ddc0ca585f559aeddcd9028655e68aa998ac72099e4b853c12df";

    /// The quote's notes are `noteCommitment(position, shares, pre)` as the SDK's prover helpers
    /// compute them (`crates/seal-core/testdata/sdk-vectors.json`), named by who receives them.
    #[test]
    fn a_quote_names_each_note_by_who_receives_it() {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../crates/seal-core/testdata/sdk-vectors.json");
        let v: serde_json::Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let cases = v["noteCommitment"].as_array().unwrap();
        // Two precommitments, positions and sizes: an Aave USDC note of 10^21 shares and an idle
        // ETH note of one share.
        let (a, b) = (&cases[6], &cases[13]);
        let word = |v: &serde_json::Value| v.as_str().unwrap().parse::<B256>().unwrap();
        let shares = |v: &serde_json::Value| v.as_str().unwrap().parse::<u128>().unwrap();
        assert_ne!(word(&a["pre"]), word(&b["pre"]));
        let quote = Quote::new(
            &venue(),
            QuoteTerms {
                quote_id: "q".into(),
                maker: "desk".into(),
                sell_position: U256::from_be_bytes(word(&a["position"]).0),
                buy_position: U256::from_be_bytes(word(&b["position"]).0),
                sell_shares: shares(&a["shares"]),
                buy_shares: shares(&b["shares"]),
                maker_precommitment: word(&a["pre"]),
                taker_precommitment: word(&b["pre"]),
                nonce: B256::repeat_byte(3),
                deadline: 1_800_000_060,
                valid_until: 1_800_000_020,
            },
        )
        .unwrap();
        assert_eq!(quote.maker_note, word(&a["cm"]));
        assert_eq!(quote.taker_note, word(&b["cm"]));
        assert_eq!(
            quote.trade_hash,
            quote.terms().unwrap().trade_hash(&venue())
        );
        assert_eq!(quote.chain_id, "31337");
    }

    #[test]
    fn a_taker_leg_must_pay_the_maker_and_bind_this_trade() {
        let (venue, terms) = (venue(), terms());
        let good = leg(&venue, &terms, "taker", terms.maker_note, None);
        check_taker_leg(&venue, &terms, &good).unwrap();

        // Paying another note.
        let wrong = leg(&venue, &terms, "taker", terms.taker_note, None);
        assert_eq!(
            check_taker_leg(&venue, &terms, &wrong).unwrap_err(),
            LegError::WrongNote
        );
        // Bound to another deadline, nonce, adapter or chain.
        for other in [
            Terms {
                deadline: terms.deadline + 1,
                ..terms
            },
            Terms {
                nonce: B256::repeat_byte(9),
                ..terms
            },
        ] {
            let bound = leg(&venue, &other, "taker", terms.maker_note, None);
            assert_eq!(
                check_taker_leg(&venue, &terms, &bound).unwrap_err(),
                LegError::WrongContext
            );
        }
        let elsewhere = Venue {
            adapter: Address::with_last_byte(1),
            ..venue
        };
        let bound = leg(&elsewhere, &terms, "taker", terms.maker_note, None);
        assert_eq!(
            check_taker_leg(&venue, &terms, &bound).unwrap_err(),
            LegError::WrongContext
        );
        // A memo hash or hint other than the bound one.
        let mut changed = good.clone();
        changed.memo_hash = B256::repeat_byte(1);
        assert_eq!(
            check_taker_leg(&venue, &terms, &changed).unwrap_err(),
            LegError::WrongContext
        );
        let mut changed = good.clone();
        changed.hint = B256::repeat_byte(1);
        assert_eq!(
            check_taker_leg(&venue, &terms, &changed).unwrap_err(),
            LegError::WrongContext
        );
        // Another pool's scope.
        let mut changed = good.clone();
        changed.pv[70] = ((changed.pv[70].parse::<u32>().unwrap() + 1) % stark::P).to_string();
        assert_eq!(
            check_taker_leg(&venue, &terms, &changed).unwrap_err(),
            LegError::WrongScope
        );
        // Noncanonical values and sizes.
        for change in [
            |l: &mut Leg| l.pv[3] = stark::P.to_string(),
            |l: &mut Leg| l.pv[3] = "01".into(),
            |l: &mut Leg| {
                l.pv.pop();
            },
            |l: &mut Leg| l.proof = Bytes::from(vec![1; MAX_PROOF_BYTES + 1]),
            |l: &mut Leg| l.fee = "x".into(),
        ] {
            let mut changed = good.clone();
            change(&mut changed);
            assert_eq!(
                check_taker_leg(&venue, &terms, &changed).unwrap_err(),
                LegError::Malformed
            );
        }
    }

    #[test]
    fn the_taker_may_pay_a_relayer_only_from_an_idle_position() {
        let (venue, terms) = (venue(), terms());
        let token = U256::from(0xe4f0a_u64);
        let aave = token | (U256::from(1) << 160);
        let relayer = Address::with_last_byte(0x77);
        let paid = |position: U256, relayer: Address| {
            leg(
                &venue,
                &terms,
                "taker",
                terms.maker_note,
                Some((position, U256::from(25_000), relayer)),
            )
        };
        check_taker_leg(&venue, &terms, &paid(token, relayer)).unwrap();
        assert_eq!(
            check_taker_leg(&venue, &terms, &paid(aave, relayer)).unwrap_err(),
            LegError::FeeRule
        );
        assert_eq!(
            check_taker_leg(&venue, &terms, &paid(token, Address::ZERO)).unwrap_err(),
            LegError::FeeRule
        );
        // A fee in ctx that is not the public output: the proof binds the fee, so the leg is
        // built with it, and the adapter still refuses it.
        let mut uneven = paid(token, relayer);
        uneven.fee = "1".into();
        assert!(check_taker_leg(&venue, &terms, &uneven).is_err());
    }

    #[test]
    fn the_maker_leg_pays_the_taker_and_nothing_else() {
        let (venue, terms) = (venue(), terms());
        check_maker_leg(
            &venue,
            &terms,
            &leg(&venue, &terms, "maker", terms.taker_note, None),
        )
        .unwrap();
        assert!(
            check_maker_leg(
                &venue,
                &terms,
                &leg(&venue, &terms, "maker", terms.maker_note, None)
            )
            .is_err()
        );
        let public = leg(
            &venue,
            &terms,
            "maker",
            terms.taker_note,
            Some((U256::from(7), U256::from(1), Address::with_last_byte(1))),
        );
        assert!(check_maker_leg(&venue, &terms, &public).is_err());
        // The settle call carries both legs and the terms.
        let data = settle_call(
            &leg(&venue, &terms, "maker", terms.taker_note, None),
            &leg(&venue, &terms, "taker", terms.maker_note, None),
            &terms,
        )
        .unwrap();
        use alloy::sol_types::SolCall;
        let call = RfqAdapter::settleCall::abi_decode(&data).unwrap();
        assert_eq!(call.terms.makerNote, terms.maker_note);
        assert_eq!(call.terms.deadline, U256::from(terms.deadline));
    }

    #[test]
    fn last_look_refuses_a_quote_the_market_moved_past() {
        // 30 bps spread, no network cost.
        let quoted = offer(U256::from(1_000_000), 30, U256::ZERO).unwrap();
        assert_eq!(quoted, U256::from(997_000));
        assert_eq!(offer(U256::from(10), 30, U256::from(10)), None);
        // The same price, or one that moved for the maker.
        assert!(last_look(quoted, quoted, 10));
        assert!(last_look(quoted, quoted + U256::from(5_000), 10));
        // Moved against the maker within the tolerance, then past it.
        assert!(last_look(quoted, U256::from(996_100), 10));
        assert!(!last_look(quoted, U256::from(995_000), 10));
        assert!(!last_look(quoted, U256::from(996_000), 0));
    }
}
