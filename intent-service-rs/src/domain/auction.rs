//! Dutch-auction intents of `IntentAdapter` (docs/hash-based/SPEC.md §4.3) as the order hub sees
//! them: public terms and the owner's transact proof, nothing about the owner.
//!
//! The hub never holds funds and cannot change an intent. Its only decisions are whether to publish
//! one and when to stop. Everything here needs no chain: the terms' shape (`_check`), the proof's
//! public values (the sold position and shares, the context bound to the intent hash) and the
//! native STARK verifier. The adapter's `validate` remains the authority on what needs the chain,
//! and is called before anything is stored.

use alloy::{
    primitives::{Address, B256, Bytes, U256, keccak256},
    sol,
    sol_types::SolValue,
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

use super::{
    relay::MAX_PROOF_BYTES,
    stark::{self, Context, TRANSACT_VALUES, TransactValues},
};

sol! {
    /// `IntentAdapter.IntentTerms`: ten static words.
    #[derive(Debug, PartialEq, Eq)]
    struct IntentTerms {
        uint256 sellPosition; uint128 sellShares; uint256 buyPosition;
        uint128 startAmount; uint128 endAmount;
        uint64 auctionStart; uint64 auctionEnd; uint64 expiresAt;
        bytes32 receivePrecommitment; bytes32 nonce;
    }
    /// `IntentAdapter.Intent`: the terms and the owner's transact proof with its public values.
    #[derive(Debug, PartialEq, Eq)]
    struct Intent { IntentTerms terms; bytes proof; uint256[124] pv; bytes32 memoHash; bytes32 hint; }
    /// `IIntentSolver.IntentFill`.
    struct IntentFill {
        bytes32 id; address sellToken; uint256 sellAmount; address buyToken; uint256 buyAmount;
        uint256 credit;
    }
    function validate(Intent intent) view returns (bytes32 id, uint256 credit, uint256 buyAmount);
    function owed(uint256 credit) view returns (uint256 buyAmount, uint256 fee);
    function feeBps() view returns (uint16);
    function pool() view returns (address);
    event IntentFilled(
        bytes32 indexed id, address indexed solver, uint256 sellPosition, uint256 buyPosition,
        uint256 sellAmount, uint256 credit, uint256 fee, uint256 shares, bytes32 commitment
    );
    /// `SealRouteSolver.RouteCall`: `target` may pull at most `allowance` of `token` during its own
    /// call (`token` zero for none), and gets `value` wei with it.
    struct RouteCall { address target; bytes data; address token; uint256 allowance; uint256 value; }
    /// `SealRouteSolver.fill`, which takes the adapter's `Intent`.
    function fill(Intent[] intents, RouteCall[] route) payable returns (IntentFill[] fills);
    /// `SealRouteSolver.adapter`.
    function adapter() view returns (address);
}

/// `keccak256("pq3.intent.dutch")`, the adapter's `INTENT_DOMAIN`.
pub fn intent_domain() -> B256 {
    keccak256("pq3.intent.dutch")
}
/// An intent may rest in the book for at most this long. Longer-lived orders are resubmitted.
pub const MAX_LIFETIME_SECONDS: u64 = 30 * 86_400;
/// An intent must still have this long to live when it is published. Shorter ones could not be
/// filled in time anyway, and would let one note churn through the book's storage.
pub const MIN_LIFETIME_SECONDS: u64 = 30;
/// One intent as JSON: its proof (at most `MAX_PROOF_BYTES`, up to 340 KB of hex), 124 public
/// values and its terms. This bounds one before it is parsed.
pub const MAX_INTENT_BYTES: usize = 393_216;

/// The SDK's `WireIntent` (`seal-pool/packages/sdk/src/stark/intent.ts`): positions, the
/// precommitment, the nonce, `memoHash` and `hint` as `bytes32` hex; amounts and times as
/// canonical decimal strings.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireTerms {
    pub sell_position: B256,
    pub sell_shares: String,
    pub buy_position: B256,
    pub start_amount: String,
    pub end_amount: String,
    pub auction_start: String,
    pub auction_end: String,
    pub expires_at: String,
    pub receive_precommitment: B256,
    pub nonce: B256,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireIntent {
    pub terms: WireTerms,
    pub proof: Bytes,
    /// The proof's 124 public values, as decimal strings.
    pub pv: Vec<String>,
    pub memo_hash: B256,
    pub hint: B256,
}

/// An intent that passed every check that needs no chain access, the proof included.
pub struct Checked {
    pub id: B256,
    pub intent: Intent,
    pub values: TransactValues,
    pub expires_at: u64,
}

impl Checked {
    /// The two nullifiers the proof spends. Two open intents may not share one, because at most
    /// one of them could ever fill.
    pub fn nullifiers(&self) -> [B256; 2] {
        self.values.nullifiers()
    }
}

/// A decimal integer exactly as `to_string` would print it, so one value has one encoding.
pub(crate) fn decimal(text: &str, bits: usize) -> Result<U256> {
    ensure!(
        !text.is_empty()
            && text.len() <= 78
            && text.bytes().all(|b| b.is_ascii_digit())
            && (text == "0" || !text.starts_with('0')),
        "Noncanonical integer"
    );
    let value = U256::from_str_radix(text, 10)?;
    ensure!(value.bit_len() <= bits, "Integer out of range");
    Ok(value)
}

/// A position as `IntentTerms` carries it: `uint160(token) | mode << 160`, nothing above.
fn position(word: B256) -> Result<U256> {
    let id = U256::from_be_bytes(word.0);
    stark::position_parts(id)?;
    Ok(id)
}

impl WireTerms {
    /// The terms as the adapter reads them, if `_check` accepts their shape.
    pub fn terms(&self) -> Result<IntentTerms> {
        let t = self;
        let terms = IntentTerms {
            sellPosition: position(t.sell_position)?,
            sellShares: decimal(&t.sell_shares, 128)?.to(),
            buyPosition: position(t.buy_position)?,
            startAmount: decimal(&t.start_amount, 128)?.to(),
            endAmount: decimal(&t.end_amount, 128)?.to(),
            auctionStart: decimal(&t.auction_start, 64)?.to(),
            auctionEnd: decimal(&t.auction_end, 64)?.to(),
            expiresAt: decimal(&t.expires_at, 64)?.to(),
            receivePrecommitment: t.receive_precommitment,
            nonce: t.nonce,
        };
        check_terms(&terms)?;
        Ok(terms)
    }
    /// The wire form of `terms`.
    #[cfg(test)]
    pub fn of(terms: &IntentTerms) -> Self {
        Self {
            sell_position: B256::from(terms.sellPosition),
            sell_shares: terms.sellShares.to_string(),
            buy_position: B256::from(terms.buyPosition),
            start_amount: terms.startAmount.to_string(),
            end_amount: terms.endAmount.to_string(),
            auction_start: terms.auctionStart.to_string(),
            auction_end: terms.auctionEnd.to_string(),
            expires_at: terms.expiresAt.to_string(),
            receive_precommitment: terms.receivePrecommitment,
            nonce: terms.nonce,
        }
    }
}

/// `IntentAdapter._check`'s rules on the terms alone, but the expiry.
pub fn check_terms(t: &IntentTerms) -> Result<()> {
    ensure!(
        t.sellShares > 0
            && t.endAmount > 0
            && t.startAmount >= t.endAmount
            && t.auctionStart <= t.auctionEnd
            && t.auctionEnd <= t.expiresAt
            && t.sellPosition != t.buyPosition
            && !t.receivePrecommitment.is_zero(),
        "Invalid intent terms"
    );
    Ok(())
}

impl WireIntent {
    /// The intent's public values, checked canonical and in the ranges the pool enforces.
    fn values(&self) -> Result<TransactValues> {
        ensure!(
            self.pv.len() == TRANSACT_VALUES,
            "An intent has 124 public values"
        );
        let values = self
            .pv
            .iter()
            .map(|v| Ok(u32::try_from(decimal(v, 32)?)?))
            .collect::<Result<Vec<u32>>>()?;
        TransactValues::new(values)
    }

    /// The two nullifiers its proof spends, from its public values alone.
    pub fn nullifiers(&self) -> Result<[B256; 2]> {
        Ok(self.values()?.nullifiers())
    }

    /// Every check that needs no chain access but the proof's verification (`verified`): the
    /// terms (`_check`, with an expiry this book accepts at `now`), the public values, the sold
    /// position and shares (`SellMismatch`), and the context the proof binds (`ContextMismatch`
    /// of `validate`): `(recipient = adapter, relayer = 0, fee = 0, intentHash, memoHash, hint,
    /// expiry = expiresAt)` on this chain's pool.
    pub fn check(
        &self,
        chain_id: u64,
        pool: Address,
        adapter: Address,
        now: u64,
    ) -> Result<Checked> {
        let terms = self.terms.terms()?;
        ensure!(
            terms.expiresAt >= now + MIN_LIFETIME_SECONDS
                && terms.expiresAt - now <= MAX_LIFETIME_SECONDS,
            "Intent expiry out of range"
        );
        ensure!(
            !self.proof.is_empty() && self.proof.len() <= MAX_PROOF_BYTES,
            "Invalid intent proof"
        );
        let values = self.values()?;
        ensure!(
            values.position() == terms.sellPosition
                && values.public_out() == U256::from(terms.sellShares),
            "Proof does not sell the intent's position and shares"
        );
        let id = intent_hash(chain_id, adapter, &terms);
        let ctx = Context {
            recipient: adapter,
            relayer: Address::ZERO,
            fee: U256::ZERO,
            action_hash: id,
            memo_hash: self.memo_hash,
            hint: self.hint,
            expiry: terms.expiresAt,
        };
        values.check(chain_id, pool, &ctx)?;
        let pv: [U256; TRANSACT_VALUES] = std::array::from_fn(|i| U256::from(values.values()[i]));
        Ok(Checked {
            id,
            expires_at: terms.expiresAt,
            intent: Intent {
                terms,
                proof: self.proof.clone(),
                pv,
                memoHash: self.memo_hash,
                hint: self.hint,
            },
            values,
        })
    }

    /// The wire form of `intent`.
    #[cfg(test)]
    pub fn of(intent: &Intent) -> Self {
        Self {
            terms: WireTerms::of(&intent.terms),
            proof: intent.proof.clone(),
            pv: intent.pv.iter().map(U256::to_string).collect(),
            memo_hash: intent.memoHash,
            hint: intent.hint,
        }
    }
}

impl Checked {
    /// `TransactVerifierP100T.verify(proof, pv)`, natively: a forged proof costs the hub its own
    /// CPU, never an RPC call.
    pub fn verified(self) -> Result<Self> {
        self.values.verify(&self.intent.proof)?;
        Ok(self)
    }
}

/// `IntentAdapter.intentHash`: `keccak256(abi.encode(INTENT_DOMAIN, chainId, adapter, terms))`,
/// the intent's identifier and the action hash its proof binds.
pub fn intent_hash(chain_id: u64, adapter: Address, terms: &IntentTerms) -> B256 {
    keccak256(
        (
            intent_domain(),
            U256::from(chain_id),
            adapter,
            terms.clone(),
        )
            .abi_encode_params(),
    )
}

/// `IntentAdapter.amountAt`: the bought tokens a fill at `time` credits the owner, before the fill
/// fee. Rounds in the owner's favour, as the contract does.
pub fn amount_at(terms: &IntentTerms, time: u64) -> U256 {
    let (start, end) = (U256::from(terms.startAmount), U256::from(terms.endAmount));
    if time <= terms.auctionStart {
        return start;
    }
    if time >= terms.auctionEnd {
        return end;
    }
    // Both factors are below 2^128 and 2^64, so the product cannot overflow.
    let decay = (start - end) * U256::from(time - terms.auctionStart)
        / U256::from(terms.auctionEnd - terms.auctionStart);
    start - decay
}

/// What a fill told the chain: the `IntentFilled` of one intent in a receipt or a log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fill {
    pub id: B256,
    pub transaction_hash: B256,
    pub credit: U256,
    pub shares: U256,
    pub commitment: B256,
}

impl Fill {
    /// The `IntentFilled` events `adapter` emitted among `logs` (receipt or `eth_getLogs` form).
    pub fn from_logs(adapter: Address, logs: &[serde_json::Value]) -> Vec<Self> {
        use alloy::sol_types::SolEvent;
        logs.iter()
            .filter_map(|log| {
                let address: Address = log["address"].as_str()?.parse().ok()?;
                if address != adapter {
                    return None;
                }
                let topics: Vec<B256> = log["topics"]
                    .as_array()?
                    .iter()
                    .map(|topic| topic.as_str()?.parse().ok())
                    .collect::<Option<_>>()?;
                let data = alloy::hex::decode(log["data"].as_str()?).ok()?;
                let event = IntentFilled::decode_raw_log(topics.iter().copied(), &data).ok()?;
                Some(Self {
                    id: event.id,
                    transaction_hash: log["transactionHash"].as_str()?.parse().ok()?,
                    credit: event.credit,
                    shares: event.shares,
                    commitment: event.commitment,
                })
            })
            .collect()
    }
    /// The `fill` of `GET /relay/intents/{id}`.
    pub fn wire(&self) -> serde_json::Value {
        serde_json::json!({
            "transactionHash": self.transaction_hash,
            "credit": self.credit.to_string(),
            "shares": self.shares.to_string(),
            "commitment": self.commitment,
        })
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use alloy::sol_types::{SolCall, SolEvent};
    use serde_json::{Value, json};
    use std::path::PathBuf;

    /// The forge fixtures' real intent (`seal fixture-pool`): an owner selling 500 tokens of
    /// `token` for ETH through the adapter at `0xe4f00c`, proved at the fixture's clock.
    pub(crate) struct Real {
        pub chain_id: u64,
        pub pool: Address,
        pub adapter: Address,
        pub now: u64,
        pub intent_hash: B256,
        pub nullifiers: Vec<B256>,
        pub wire: WireIntent,
    }

    pub(crate) fn real() -> Real {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../seal-pool/packages/contracts/test/fixtures/seal/pool-real-p100t.json");
        let fixture: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let case = &fixture["intent"];
        let word = |v: &Value| v.as_str().unwrap().parse::<B256>().unwrap();
        let t: Vec<B256> = case["terms"].as_array().unwrap().iter().map(word).collect();
        let number = |w: B256| U256::from_be_bytes(w.0).to_string();
        let wire = WireIntent {
            terms: WireTerms {
                sell_position: t[0],
                sell_shares: number(t[1]),
                buy_position: t[2],
                start_amount: number(t[3]),
                end_amount: number(t[4]),
                auction_start: number(t[5]),
                auction_end: number(t[6]),
                expires_at: number(t[7]),
                receive_precommitment: t[8],
                nonce: t[9],
            },
            proof: case["proof"].as_str().unwrap().parse().unwrap(),
            pv: case["pv"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_u64().unwrap().to_string())
                .collect(),
            memo_hash: word(&case["memoHash"]),
            hint: word(&case["hint"]),
        };
        Real {
            chain_id: fixture["chainId"].as_u64().unwrap(),
            pool: case["pool"].as_str().unwrap().parse().unwrap(),
            adapter: case["recipient"].as_str().unwrap().parse().unwrap(),
            now: fixture["now"].as_u64().unwrap(),
            intent_hash: word(&case["intentHash"]),
            nullifiers: case["nf"].as_array().unwrap().iter().map(word).collect(),
            wire,
        }
    }

    /// An intent with consistent public values and a placeholder proof: every check but the
    /// verifier passes. Its nullifiers are derived from `name`.
    pub(crate) fn fabricated(
        chain_id: u64,
        pool: Address,
        adapter: Address,
        terms: &IntentTerms,
        name: u8,
    ) -> WireIntent {
        let mut pv = vec![0u32; TRANSACT_VALUES];
        for (i, v) in pv.iter_mut().enumerate().take(48).skip(16) {
            *v = (u32::from(name) << 8) | i as u32;
        }
        for m in 0..6 {
            pv[96 + m] =
                ((terms.sellPosition >> (27 * m)) & U256::from((1u32 << 27) - 1)).to::<u32>();
        }
        for k in 0..8 {
            pv[102 + k] =
                ((U256::from(terms.sellShares) >> (16 * k)) & U256::from(0xffffu32)).to::<u32>();
        }
        let ctx = Context {
            recipient: adapter,
            relayer: Address::ZERO,
            fee: U256::ZERO,
            action_hash: intent_hash(chain_id, adapter, terms),
            memo_hash: B256::repeat_byte(name),
            hint: B256::ZERO,
            expiry: terms.expiresAt,
        };
        pv[110..118].copy_from_slice(&ctx.limbs(chain_id, pool).unwrap());
        pv[118..123].copy_from_slice(&stark::scope(chain_id, pool));
        WireIntent {
            terms: WireTerms::of(terms),
            proof: Bytes::from(vec![name; 64]),
            pv: pv.iter().map(u32::to_string).collect(),
            memo_hash: ctx.memo_hash,
            hint: ctx.hint,
        }
    }

    #[test]
    fn a_fabricated_intent_passes_every_check_but_the_verifier() {
        let real = real();
        let terms = real.wire.terms.terms().unwrap();
        let wire = fabricated(real.chain_id, real.pool, real.adapter, &terms, 7);
        let checked = wire
            .check(real.chain_id, real.pool, real.adapter, real.now)
            .unwrap();
        assert_ne!(checked.nullifiers()[0], checked.nullifiers()[1]);
        assert!(checked.verified().is_err());
    }

    fn rejected(change: impl FnOnce(&mut WireIntent)) -> bool {
        let real = real();
        let mut wire = real.wire.clone();
        change(&mut wire);
        wire.check(real.chain_id, real.pool, real.adapter, real.now)
            .and_then(Checked::verified)
            .is_err()
    }

    #[test]
    fn a_real_intent_passes_every_check_and_names_its_hash_and_nullifiers() {
        let real = real();
        let checked = real
            .wire
            .check(real.chain_id, real.pool, real.adapter, real.now)
            .unwrap()
            .verified()
            .unwrap();
        assert_eq!(checked.id, real.intent_hash);
        assert_eq!(checked.nullifiers().to_vec(), real.nullifiers);
        assert_eq!(checked.expires_at, 1_800_003_600);
        assert_eq!(WireIntent::of(&checked.intent).pv, real.wire.pv);
        assert_eq!(
            serde_json::to_value(WireIntent::of(&checked.intent)).unwrap(),
            serde_json::to_value(&real.wire).unwrap()
        );
        // The identifier is bound to the chain and to the adapter, and the proof to both.
        let other = Address::repeat_byte(0xAE);
        assert_ne!(
            intent_hash(1, real.adapter, &checked.intent.terms),
            checked.id
        );
        assert!(
            real.wire
                .check(real.chain_id, real.pool, other, real.now)
                .is_err()
        );
        assert!(
            real.wire
                .check(real.chain_id + 1, real.pool, real.adapter, real.now)
                .is_err()
        );
        assert!(
            real.wire
                .check(real.chain_id, other, real.adapter, real.now)
                .is_err()
        );
    }

    #[test]
    fn the_terms_follow_the_adapter_check() {
        let bump = |text: &str| (text.parse::<u128>().unwrap() + 1).to_string();
        assert!(rejected(|i| i.terms.sell_shares = "0".into()));
        assert!(rejected(|i| i.terms.end_amount = "0".into()));
        assert!(rejected(|i| i.terms.start_amount = "1".into()));
        assert!(rejected(
            |i| i.terms.auction_start = bump(&i.terms.auction_end)
        ));
        assert!(rejected(|i| i.terms.auction_end = bump(&i.terms.expires_at)));
        assert!(rejected(|i| i.terms.buy_position = i.terms.sell_position));
        assert!(rejected(|i| i.terms.receive_precommitment = B256::ZERO));
        // A position with bits above its mode.
        assert!(rejected(
            |i| i.terms.buy_position = B256::with_last_byte(1) | B256::from(U256::from(1) << 161)
        ));
        assert!(rejected(
            |i| i.terms.sell_shares = (U256::from(1u8) << 128usize).to_string()
        ));
    }

    /// Any change to the terms changes the intent hash, which the proof binds.
    #[test]
    fn the_proof_binds_the_terms_and_its_context() {
        assert!(rejected(|i| i.terms.nonce = B256::repeat_byte(1)));
        assert!(rejected(
            |i| i.terms.start_amount = bump(&i.terms.start_amount)
        ));
        assert!(rejected(|i| i.memo_hash = B256::repeat_byte(2)));
        assert!(rejected(|i| i.hint = B256::repeat_byte(3)));
        // The sold position and shares are the proof's.
        assert!(rejected(
            |i| i.terms.sell_shares = bump(&i.terms.sell_shares)
        ));
        // A changed public value or proof byte fails the native verifier.
        assert!(rejected(|i| i.pv[16] = bump(&i.pv[16])));
        assert!(rejected(|i| {
            let mut proof = i.proof.to_vec();
            proof[100] ^= 1;
            i.proof = proof.into();
        }));
        assert!(rejected(|i| i.proof = Bytes::new()));
        assert!(rejected(|i| {
            i.pv.pop();
        }));
        assert!(rejected(|i| i.pv[3] = stark::P.to_string()));
    }

    fn bump(text: &str) -> String {
        (text.parse::<u128>().unwrap() + 1).to_string()
    }

    #[test]
    fn expiry_must_be_in_the_future_and_within_the_resting_limit() {
        let real = real();
        let check = |now: u64| {
            real.wire
                .check(real.chain_id, real.pool, real.adapter, now)
                .is_ok()
        };
        // The fixture's intent expires an hour after its clock.
        assert!(check(real.now));
        assert!(check(real.now + 3600 - MIN_LIFETIME_SECONDS));
        assert!(!check(real.now + 3600 - MIN_LIFETIME_SECONDS + 1));
        assert!(!check(real.now + 3600 - MAX_LIFETIME_SECONDS - 1));
    }

    #[test]
    fn integers_have_one_encoding() {
        assert!(rejected(
            |i| i.terms.sell_shares = format!("0{}", i.terms.sell_shares)
        ));
        assert!(rejected(
            |i| i.terms.sell_shares = format!("+{}", i.terms.sell_shares)
        ));
        assert!(rejected(|i| i.terms.sell_shares = String::new()));
        assert!(rejected(|i| i.pv[10] = format!(" {}", i.pv[10])));
    }

    #[test]
    fn unknown_fields_and_proof_signals_are_refused_at_parse() {
        let real = real();
        let value = serde_json::to_value(&real.wire).unwrap();
        assert!(serde_json::from_value::<WireIntent>(value.clone()).is_ok());
        let mut extra = value.clone();
        extra["terms"]["owner"] = "0x00".into();
        assert!(serde_json::from_value::<WireIntent>(extra).is_err());
        // A proof with 71 signals and signed cancel terms is outside the intent schema.
        let proof_signals = json!({
            "terms": {"nonce": B256::repeat_byte(1), "sellPosition": Address::repeat_byte(0x11),
                "sellShares": "5000", "buyPosition": Address::repeat_byte(0x22),
                "startAmount": "110", "endAmount": "100", "auctionStart": "1",
                "auctionEnd": "2", "expiresAt": "3", "receivePrecommitment": "12345",
                "cancelAuthority": Address::repeat_byte(0x33), "recoveryHash": B256::repeat_byte(2)},
            "proof": {"data": "0x00", "profile": "1", "signals": vec!["0"; 71]},
        });
        assert!(serde_json::from_value::<WireIntent>(proof_signals).is_err());
    }

    /// The selectors and the event topic Foundry reports for the compiled contracts, from the
    /// SDK's ABI files.
    #[test]
    fn calls_and_events_match_the_contract_abis() {
        let abi = |name: &str| -> Vec<Value> {
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join(format!("../seal-pool/packages/sdk/src/abi/{name}.json"));
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
        };
        fn canonical(param: &Value) -> String {
            let ty = param["type"].as_str().unwrap();
            match ty.strip_prefix("tuple") {
                Some(suffix) => format!(
                    "({}){suffix}",
                    param["components"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(canonical)
                        .collect::<Vec<_>>()
                        .join(",")
                ),
                None => ty.to_owned(),
            }
        }
        let signature = |entries: &[Value], kind: &str, name: &str| -> String {
            let entry = entries
                .iter()
                .find(|e| e["type"] == kind && e["name"] == name)
                .unwrap();
            let inputs: Vec<String> = entry["inputs"]
                .as_array()
                .unwrap()
                .iter()
                .map(canonical)
                .collect();
            format!("{name}({})", inputs.join(","))
        };
        let selector = |text: String| -> [u8; 4] { keccak256(text)[..4].try_into().unwrap() };
        let adapter = abi("IntentAdapter");
        let solver = abi("SealRouteSolver");
        assert_eq!(
            validateCall::SELECTOR,
            selector(signature(&adapter, "function", "validate"))
        );
        assert_eq!(
            owedCall::SELECTOR,
            selector(signature(&adapter, "function", "owed"))
        );
        assert_eq!(
            feeBpsCall::SELECTOR,
            selector(signature(&adapter, "function", "feeBps"))
        );
        assert_eq!(
            poolCall::SELECTOR,
            selector(signature(&adapter, "function", "pool"))
        );
        assert_eq!(
            IntentFilled::SIGNATURE_HASH,
            keccak256(signature(&adapter, "event", "IntentFilled"))
        );
        assert_eq!(
            fillCall::SELECTOR,
            selector(signature(&solver, "function", "fill"))
        );
        assert_eq!(
            adapterCall::SELECTOR,
            selector(signature(&solver, "function", "adapter"))
        );
    }

    #[test]
    fn the_credit_follows_the_adapter_auction() {
        let real = real();
        let mut terms = real.wire.terms.terms().unwrap();
        (terms.startAmount, terms.endAmount) = (110, 100);
        (terms.auctionStart, terms.auctionEnd) = (20, 140);
        assert_eq!(amount_at(&terms, 0), U256::from(110));
        assert_eq!(amount_at(&terms, 20), U256::from(110));
        // 10 × 1 / 120 rounds down to a decay of 0.
        assert_eq!(amount_at(&terms, 21), U256::from(110));
        assert_eq!(amount_at(&terms, 32), U256::from(109));
        assert_eq!(amount_at(&terms, 80), U256::from(105));
        assert_eq!(amount_at(&terms, 140), U256::from(100));
        assert_eq!(amount_at(&terms, 1000), U256::from(100));
    }

    #[test]
    fn a_fill_is_read_from_the_adapter_event_only() {
        let adapter = Address::repeat_byte(0xAD);
        let event = IntentFilled {
            id: B256::repeat_byte(1),
            solver: Address::repeat_byte(0x50),
            sellPosition: U256::from(7),
            buyPosition: U256::ZERO,
            sellAmount: U256::from(100),
            credit: U256::from(90),
            fee: U256::from(1),
            shares: U256::from(89),
            commitment: B256::repeat_byte(2),
        };
        let data = event.encode_log_data();
        let log = |address: Address| {
            json!({"address":address,"topics":data.topics(),"data":data.data,
                "transactionHash":B256::repeat_byte(9)})
        };
        let fills = Fill::from_logs(adapter, &[log(adapter), log(Address::repeat_byte(1))]);
        assert_eq!(
            fills,
            [Fill {
                id: B256::repeat_byte(1),
                transaction_hash: B256::repeat_byte(9),
                credit: U256::from(90),
                shares: U256::from(89),
                commitment: B256::repeat_byte(2),
            }]
        );
        assert_eq!(
            fills[0].wire(),
            json!({"transactionHash":B256::repeat_byte(9),"credit":"90","shares":"89",
                "commitment":B256::repeat_byte(2)})
        );
    }
}
