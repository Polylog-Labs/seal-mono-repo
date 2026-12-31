use super::super::{
    config::{Config, Feed},
    crypto,
    domain::{
        abi::SealPool,
        quote::Quote,
        relay::{self, Envelope},
        stark::FeeKey,
    },
    runtime::worker::DirectInput,
    transport::{
        admission::Enqueue,
        rpc::{self, Rpc},
    },
};
use alloy::{
    primitives::{self, Address, B256},
    sol_types::SolCall,
};
use axum::{Json, Router, extract::State, routing::post};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
};
use tokio::{net::TcpListener, task::JoinHandle};

/// The token of the default configuration's position.
pub(crate) const POSITION_TOKEN: u64 = 0xaaa;
/// The quote key of every test service.
pub(crate) const QUOTE_KEY: [u8; 32] = [7; 32];

/// The relayer's fee key in the tests, the wire vectors' own.
pub(crate) fn fee_key() -> FeeKey {
    FeeKey::new(&[11, 22, 33, 44, 55, 66, 77, 88]).unwrap()
}
/// The submission keys of the tests, seed `[17; 32]`.
pub(crate) fn submission_keys() -> crypto::SubmissionKeys {
    crypto::SubmissionKeys::new(&[17; 32])
}
/// The default configuration's position: `POSITION_TOKEN`, idle.
pub(crate) fn position() -> B256 {
    Address::from_word(primitives::U256::from(POSITION_TOKEN).into()).into_word()
}
/// One idle position of `POSITION_TOKEN`, on the wire vectors' chain and pool.
pub(crate) fn config() -> Config {
    let token = format!("0x{POSITION_TOKEN:040x}");
    serde_json::from_value(json!({
        "depositScreening":false,"chainId":super::relay_wire::CHAIN_ID,"pool":super::relay_wire::POOL,
        "executor":"0x0000000000000000000000000000000000000300",
        "submissionKey":submission_keys().public().prefixed(),
        "positions":[{"id":position(),"token":token,"mode":"idle","symbol":"TKN","decimals":18}],
        "mode":"simulate",
        "assets":{token.clone():{"underlying":token,"decimals":18,"nativeWrapped":true,"usd":[],"testFee":"10"}},"nativeUsd":[],
        "maxBlockAgeSeconds":120,"quoteSeconds":180,"gasHeadroomBps":12000,"serviceMarkupBps":1000,"minimumProfitWei":"1",
        "maxFeePerGasWei":"1000","maxTransactionWei":"10000000","dailyBudgetWei":"20000000","feeClaimGas":1000000,
        "actionGas":{"transfer":1000000,"consolidate":2000000,"withdraw":1000000},"unsignedBytes":196608,"confirmations":1,"workDifficulty":4
    })).unwrap()
}
/// Solves a 428 challenge for one request, as the SDK's `solveAdmission` does.
pub(crate) fn solve_work(challenge: &Value, path: &str, body: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let token = challenge["admission"]["token"].as_str().unwrap();
    let difficulty = challenge["admission"]["difficulty"].as_u64().unwrap() as usize;
    // A random start, like the SDK's salt, so two solutions of one challenge differ.
    (u64::from(rand::random::<u32>()) * 0x1_0000_0000..)
        .find_map(|n| {
            let nonce = format!("{n:024x}");
            let mut h = Sha256::new();
            h.update(format!("seal.admission:{token}:{path}:"));
            h.update(Sha256::digest(body));
            h.update(format!(":{nonce}"));
            let digest = h.finalize();
            let whole = digest.iter().take_while(|b| **b == 0).count();
            let zeros = whole * 8 + digest.get(whole).map_or(0, |b| b.leading_zeros() as usize);
            (zeros >= difficulty).then(|| format!("{token}:{nonce}"))
        })
        .unwrap()
}
pub(crate) fn authenticate(q: &mut Quote) {
    q.signature = crate::domain::quote::sign(&QUOTE_KEY, &q.signing_bytes().unwrap()).unwrap();
}

pub(crate) fn enable_test_signing(config: &mut Config) {
    config.mode = "test-subsidy".into();
    // The test fee is ten smallest units. Give those units an explicit mock valuation so
    // lifecycle tests pass the real coverage gate.
    let feeds = vec![Feed {
        address: "0x0000000000000000000000000000000000000700"
            .parse()
            .unwrap(),
        decimals: 8,
        max_age_seconds: 300,
    }];
    config.native_usd = feeds.clone();
    for asset in config.assets.values_mut() {
        asset.decimals = 0;
        asset.native_wrapped = false;
        asset.usd = feeds.clone();
    }
    for position in &mut config.positions {
        position.decimals = 0;
    }
}

/// A quote for `operation` in the default position, issued by `c`'s relayer on `rpc`, with the
/// small fee the lifecycle tests use.
pub(crate) async fn quote(c: &Config, rpc: &Rpc, operation: &str) -> Quote {
    let mut q = Quote::issue(c, rpc, &QUOTE_KEY, operation, position())
        .await
        .unwrap();
    q.fee = "10".into();
    authenticate(&mut q);
    q
}

/// What a wallet sends for `quote`: the submission built as `relay_wire` builds its vectors,
/// framed and sealed to the tests' submission key. Submissions of one operation spend the same
/// notes, as one wallet's retries do.
pub(crate) fn enqueue(c: &Config, quote: &Quote) -> Enqueue {
    enqueue_with(c, quote, |_| {})
}
/// `enqueue` with the submission changed before it is sealed.
pub(crate) fn enqueue_with(
    c: &Config,
    quote: &Quote,
    change: impl FnOnce(&mut super::relay_wire::Plain),
) -> Enqueue {
    let mut plain = super::relay_wire::submission(
        &quote.operation,
        quote,
        c.executor,
        if quote.operation == "withdraw" {
            Address::with_last_byte(0xb0)
        } else {
            Address::ZERO
        },
    );
    change(&mut plain);
    Enqueue {
        quote: quote.clone(),
        envelope: seal(c, &quote.id, &plain.frame()),
    }
}
/// A relay envelope of `frame` under quote `id`.
pub(crate) fn seal(c: &Config, id: &str, frame: &[u8]) -> Envelope {
    use base64::Engine as _;
    let id = crypto::id_hash(id).unwrap();
    let (kem, nonce, sealed) = crypto::seal_parts_deterministic(
        submission_keys().public(),
        &c.aad(&id, "intent"),
        frame,
        &[3; 32],
    )
    .unwrap();
    Envelope {
        version: relay::ENVELOPE_FORMAT,
        suite: crate::xwing::SUITE,
        kem_ciphertext: format!("0x{}", hex::encode(kem)),
        nonce: format!("0x{}", hex::encode(nonce)),
        ciphertext: base64::engine::general_purpose::STANDARD.encode(sealed),
    }
}
/// The request a wallet posts for `quote`, as JSON.
pub(crate) fn payload(c: &Config, quote: &Quote) -> Value {
    serde_json::to_value(enqueue(c, quote)).unwrap()
}
/// A relayed transfer of the default position, quoted on `rpc`.
pub(crate) async fn transfer_payload(c: &Config, rpc: &Rpc) -> Value {
    payload(c, &quote(c, rpc, "transfer").await)
}
pub(crate) async fn direct_fixture(c: &Config, rpc: &Rpc) -> DirectInput {
    direct_input(c, &transfer_payload(c, rpc).await)
}
pub(crate) fn direct_input(_c: &Config, payload: &Value) -> DirectInput {
    DirectInput {
        enqueue: serde_json::from_value(payload.clone()).unwrap(),
        next_nonce: 0,
        outstanding_wei: "0".into(),
        daily_spent_wei: "0".into(),
    }
}
#[derive(Default)]
pub(crate) struct MockChain {
    /// When enabled, count and delay each RPC to measure a batch over a loopback provider.
    pub(crate) latency_ms: AtomicU64,
    pub(crate) measured_calls: AtomicUsize,
    active_simulations: AtomicUsize,
    pub(crate) peak_simulations: AtomicUsize,
    pub(crate) simulation_paused: AtomicBool,
    pub(crate) simulation_started: tokio::sync::Notify,
    pub(crate) simulation_resume: tokio::sync::Notify,
    pub(crate) latest_nonce: AtomicU64,
    pub(crate) pending_nonce: AtomicU64,
    pub(crate) pending_by_account: Mutex<BTreeMap<Address, u64>>,
    /// The pool knows no root a proof names (`knownRoot` false).
    pub(crate) root_unknown: AtomicBool,
    /// What `currentRoot` answers; unset answers `0x11…11`.
    pub(crate) current_root: Mutex<Option<B256>>,
    /// What `nextIndex` answers; zero answers 8.
    pub(crate) next_index: AtomicU64,
    pub(crate) finalized_nonce: Mutex<Option<u64>>,
    pub(crate) balance_wei: Mutex<Option<u64>>,
    pub(crate) empty_accounts: Mutex<Vec<String>>,
    pub(crate) receipts: Mutex<BTreeMap<String, Value>>,
    pub(crate) sent_raw: Mutex<Vec<String>>,
    pub(crate) base_fee: AtomicU64,
    /// The next block's base fee `eth_feeHistory` reports; zero repeats the head's.
    pub(crate) next_base_fee: AtomicU64,
    /// `eth_maxPriorityFeePerGas`; zero answers one wei.
    pub(crate) priority_fee: AtomicU64,
    /// Each `eth_feeHistory` block's median reward; unset repeats `priority_fee`, empty has none.
    pub(crate) rewards: Mutex<Option<Vec<u64>>>,
    /// What `previewRedeem` answers for fee shares; zero keeps the default reply.
    pub(crate) redeem_assets: AtomicU64,
    /// `assetMode` of every position: 0 for Aave, 1 for idle.
    pub(crate) asset_mode: AtomicU64,
    /// Every position holds no shares yet, as before its first deposit.
    pub(crate) empty_positions: AtomicBool,
    /// `eth_createAccessList`'s gas used; zero repeats the estimate.
    pub(crate) gas_used: AtomicU64,
    /// Addresses, each with one storage key, in that access list.
    pub(crate) access_list_entries: AtomicU64,
    /// A node without `eth_createAccessList`.
    pub(crate) no_access_lists: AtomicBool,
    pub(crate) chain_id: AtomicU64,
    /// What `underlying(position)` answers; any other position holds `POSITION_TOKEN`.
    pub(super) position_tokens: Mutex<BTreeMap<primitives::Address, primitives::Address>>,
    pub(crate) timestamp: u64,
    /// Headers for tests advancing the head while older blocks remain queryable.
    headers: Mutex<BTreeMap<String, (u64, String)>>,
    pub(super) stale: AtomicBool,
    pub(super) oracle_reads: AtomicUsize,
    pub(crate) confirmed: AtomicBool,
    pub(crate) wrong_receipt: AtomicBool,
    pub(crate) reorg: AtomicBool,
    pub(crate) revert: AtomicBool,
    pub(crate) simulation_unavailable: AtomicBool,
    pub(super) wrong_deposit_pool: AtomicBool,
    pub(crate) broadcasts: AtomicUsize,
    pub(crate) broadcast_unavailable: AtomicBool,
    pub(super) simulations: AtomicUsize,
    /// `eth_estimateGas` result; zero keeps the default 100,000 gas.
    pub(crate) estimate: AtomicU64,
    /// Transaction and block selector from the latest gas estimate.
    pub(crate) estimate_params: Mutex<Value>,
    /// Gas cap of the latest simulation `eth_call`.
    pub(crate) simulation_gas: AtomicU64,
    pub(crate) simulation_value: AtomicU64,
    /// The latest block's number; zero answers 100.
    pub(crate) block_number: AtomicU64,
    /// Blocks mined during simulation, visible at the signing freshness check.
    pub(crate) signing_lag: AtomicU64,
    /// Requests for a given block to refuse first, as a load-balanced backend that has not seen
    /// the block yet does.
    pub(crate) lagging: AtomicUsize,
    /// Logs `eth_getLogs` filters by address, block range and first topic.
    pub(crate) payment_logs: Mutex<Vec<Value>>,
    /// What the pool's `SCOPE()` answers; unset answers 42, the SDK vectors' scope.
    pub(crate) scope: Mutex<Option<primitives::U256>>,
    /// Nullifiers `nullifierSpent` answers true for.
    pub(crate) spent: Mutex<std::collections::BTreeSet<B256>>,
}

impl MockChain {
    pub(crate) fn head_at(&self, number: u64, timestamp: u64) {
        let hash = format!("0x{number:064x}");
        self.headers
            .lock()
            .unwrap()
            .insert(format!("0x{number:x}"), (timestamp, hash));
        self.block_number.store(number, Ordering::SeqCst);
    }
}

/// The answer to a call of one of the pool's views (`SealPool`), as a word in hex.
fn pool_view(state: &MockChain, data: &str) -> Option<String> {
    let data = crypto::decode(data).ok()?;
    let selector: [u8; 4] = data.get(..4)?.try_into().ok()?;
    let word = |value: primitives::U256| format!("0x{}", hex::encode(value.to_be_bytes::<32>()));
    let address = |byte: u64| word(primitives::U256::from(byte));
    Some(match selector {
        SealPool::knownRootCall::SELECTOR => word(primitives::U256::from(u8::from(
            !state.root_unknown.load(Ordering::SeqCst),
        ))),
        SealPool::currentRootCall::SELECTOR => format!(
            "{:#x}",
            state
                .current_root
                .lock()
                .unwrap()
                .unwrap_or(B256::repeat_byte(0x11))
        ),
        SealPool::nextIndexCall::SELECTOR => {
            address(match state.next_index.load(Ordering::SeqCst) {
                0 => 8,
                n => n,
            })
        }
        SealPool::positionIdCall::SELECTOR => {
            let call = SealPool::positionIdCall::abi_decode(&data).ok()?;
            word(primitives::U256::from_be_bytes(call.token.into_word().0) | (call.mode << 160))
        }
        SealPool::registeredCall::SELECTOR => address(1),
        SealPool::nullifierSpentCall::SELECTOR => {
            let call = SealPool::nullifierSpentCall::abi_decode(&data).ok()?;
            address(u64::from(state.spent.lock().unwrap().contains(&call.0)))
        }
        SealPool::rootTimeCall::SELECTOR => address(1),
        SealPool::REFUND_DELAYCall::SELECTOR => address(7 * 86400),
        SealPool::previewDepositCall::SELECTOR => {
            word(SealPool::previewDepositCall::abi_decode(&data).ok()?.amount)
        }
        SealPool::previewRedeemCall::SELECTOR => match state.redeem_assets.load(Ordering::SeqCst) {
            0 => word(SealPool::previewRedeemCall::abi_decode(&data).ok()?.shares),
            assets => address(assets),
        },
        SealPool::verifierCall::SELECTOR => address(0x901),
        SealPool::consolidateVerifierCall::SELECTOR => address(0x902),
        SealPool::rootVerifierCall::SELECTOR => address(0x903),
        SealPool::hasherCall::SELECTOR => address(0x904),
        _ => return None,
    })
}
async fn mock_rpc(State(state): State<Arc<MockChain>>, Json(q): Json<Value>) -> Json<Value> {
    let method = q["method"].as_str().unwrap();
    let p = &q["params"];
    let delay = state.latency_ms.load(Ordering::SeqCst);
    if delay > 0 {
        state.measured_calls.fetch_add(1, Ordering::SeqCst);
        let simulating = method == "eth_call" && p[0]["from"].is_string();
        if simulating {
            let active = state.active_simulations.fetch_add(1, Ordering::SeqCst) + 1;
            state.peak_simulations.fetch_max(active, Ordering::SeqCst);
        }
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        if simulating {
            state.active_simulations.fetch_sub(1, Ordering::SeqCst);
        }
    }
    if method == "eth_call"
        && p[0]["from"].is_string()
        && state.simulation_paused.load(Ordering::SeqCst)
    {
        state.simulation_started.notify_one();
        state.simulation_resume.notified().await;
    }
    if method == "eth_call"
        && p[0]["from"].is_string()
        && state.simulation_unavailable.load(Ordering::SeqCst)
    {
        return Json(
            json!({"jsonrpc":"2.0","id":q["id"],"error":{"code":-32000,"message":"provider temporarily unavailable"}}),
        );
    }
    if method == "eth_sendRawTransaction" && state.broadcast_unavailable.load(Ordering::SeqCst) {
        return Json(
            json!({"jsonrpc":"2.0","id":q["id"],"error":{"code":-32000,"message":"private provider unavailable"}}),
        );
    }
    if method == "eth_call" && p[0]["from"].is_string() && state.revert.load(Ordering::SeqCst) {
        return Json(
            json!({"jsonrpc":"2.0","id":q["id"],"error":{"code":3,"data":"0x09bde339","message":"execution reverted"}}),
        );
    }
    let at_block = if method == "eth_getBlockByNumber" {
        p[0] != "latest" && p[0] != "finalized"
    } else {
        (p[1].is_string() || p[1].is_object()) && p[1] != "latest" && p[1] != "pending"
    };
    if at_block
        && state
            .lagging
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
            .is_ok()
    {
        return Json(
            json!({"jsonrpc":"2.0","id":q["id"],"error":{"code":-32000,"message":"header not found"}}),
        );
    }
    let latest = match state.block_number.load(Ordering::SeqCst) {
        0 => 100,
        n => n,
    };
    let hash = if state.stale.load(Ordering::SeqCst) {
        // A changed oracle round belongs to a different block.
        format!("0x{}", "cc".repeat(32))
    } else if state.reorg.load(Ordering::SeqCst) {
        format!("0x{}", "bb".repeat(32))
    } else {
        format!("0x{}", "aa".repeat(32))
    };
    if method == "eth_call"
        && p[0]["to"]
            .as_str()
            .is_some_and(|s| s.ends_with("0700") || s.ends_with("0701"))
    {
        state.oracle_reads.fetch_add(1, Ordering::SeqCst);
        let is_decimals = p[0]["data"].as_str().unwrap().starts_with(&format!(
            "0x{}",
            hex::encode(<rpc::decimalsCall as SolCall>::SELECTOR)
        ));
        let first_feed = p[0]["to"].as_str().unwrap().ends_with("0700");
        let answer = if first_feed {
            3000_00000000u64
        } else {
            50_000000
        };
        let updated = state.timestamp
            - if state.stale.load(Ordering::SeqCst) {
                1000
            } else if first_feed {
                0
            } else {
                120
            };
        let words = if is_decimals {
            vec![8u64]
        } else {
            vec![1, answer, updated, updated, 1]
        };
        let encoded = words
            .iter()
            .map(|n| format!("{n:064x}"))
            .collect::<String>();
        return Json(json!({"jsonrpc":"2.0","id":q["id"],"result":format!("0x{encoded}")}));
    }
    let to = p[0]["to"].as_str().unwrap_or("").to_lowercase();
    if method == "eth_call"
        && to.ends_with("0703")
        && p[0]["data"] == format!("0x{}", hex::encode(rpc::latestRoundDataCall::SELECTOR))
    {
        // Base sequencer up since before the recovery grace period.
        let started = state.timestamp - 7200;
        let result = format!(
            "0x{:064x}{:064x}{started:064x}{started:064x}{:064x}",
            1, 0, 1
        );
        return Json(json!({"jsonrpc":"2.0","id":q["id"],"result":result}));
    }
    let result = match method {
        "eth_chainId" => json!(format!(
            "0x{:x}",
            if state.chain_id.load(Ordering::SeqCst) == 0 {
                31337
            } else {
                state.chain_id.load(Ordering::SeqCst)
            }
        )),
        "eth_getBlockByNumber" => {
            let number = if state.finalized_nonce.lock().unwrap().is_some()
                && (p[0] == "finalized" || p[0] == "0x63")
            {
                "0x63".to_owned()
            } else if p[0] == "latest" || p[0] == "finalized" {
                format!("0x{latest:x}")
            } else {
                p[0].as_str().unwrap_or("0x64").to_owned()
            };
            let (timestamp, hash) = state
                .headers
                .lock()
                .unwrap()
                .get(&number)
                .cloned()
                .unwrap_or((state.timestamp, hash));
            json!({"number":number,"timestamp":format!("0x{timestamp:x}"),"hash":hash,"baseFeePerGas":format!("0x{:x}", state.base_fee.load(Ordering::SeqCst).max(1))})
        }
        "eth_maxPriorityFeePerGas" => {
            json!(format!(
                "0x{:x}",
                state.priority_fee.load(Ordering::SeqCst).max(1)
            ))
        }
        "eth_feeHistory" => {
            let base = state.base_fee.load(Ordering::SeqCst).max(1);
            let next = match state.next_base_fee.load(Ordering::SeqCst) {
                0 => base,
                next => next,
            };
            let blocks = rpc::number(&p[0]).unwrap() as usize;
            let newest = rpc::number(&p[1]).unwrap();
            // Each block's median reward: the configured ones, else the suggested tip.
            let rewards =
                state.rewards.lock().unwrap().clone().unwrap_or_else(|| {
                    vec![state.priority_fee.load(Ordering::SeqCst).max(1); blocks]
                });
            let mut fees = vec![format!("0x{base:x}"); rewards.len().max(1)];
            fees.push(format!("0x{next:x}"));
            json!({"oldestBlock":format!("0x{:x}", newest + 1 - rewards.len().max(1) as u64),
                "baseFeePerGas":fees,"gasUsedRatio":vec![0.5; rewards.len().max(1)],
                "reward":rewards.iter().map(|r| [format!("0x{r:x}")]).collect::<Vec<_>>()})
        }
        "eth_blockNumber" => json!(format!(
            "0x{:x}",
            latest + state.signing_lag.load(Ordering::SeqCst)
        )),
        "eth_getTransactionCount" => json!(format!(
            "0x{:x}",
            if p[1] == "pending" {
                serde_json::from_value::<Address>(p[0].clone())
                    .ok()
                    .and_then(|address| {
                        state
                            .pending_by_account
                            .lock()
                            .unwrap()
                            .get(&address)
                            .copied()
                    })
                    .unwrap_or_else(|| state.pending_nonce.load(Ordering::SeqCst))
                    .max(state.latest_nonce.load(Ordering::SeqCst))
            } else if p[1] == "0x63" {
                state.finalized_nonce.lock().unwrap().unwrap_or_default()
            } else {
                state.latest_nonce.load(Ordering::SeqCst)
            }
        )),
        "eth_getBalance" => json!(format!(
            "0x{:x}",
            state
                .balance_wei
                .lock()
                .unwrap()
                .unwrap_or(1_000_000_000_000_000_000)
        )),
        "eth_getCode" => {
            if state
                .empty_accounts
                .lock()
                .unwrap()
                .iter()
                .any(|a| a.eq_ignore_ascii_case(p[0].as_str().unwrap()))
            {
                json!("0x")
            } else {
                json!("0x6000")
            }
        }
        "eth_call" => {
            if p[0]["data"].as_str().unwrap().starts_with(&format!(
                "0x{}",
                hex::encode(<rpc::assetModeCall as SolCall>::SELECTOR)
            )) {
                return Json(
                    json!({"jsonrpc":"2.0","id":q["id"],"result":format!("0x{:064x}", state.asset_mode.load(Ordering::SeqCst))}),
                );
            }
            if p[0]["data"].as_str().unwrap().starts_with(&format!(
                "0x{}",
                hex::encode(<rpc::assetStateCall as SolCall>::SELECTOR)
            )) {
                let shares = u64::from(!state.empty_positions.load(Ordering::SeqCst));
                return Json(
                    json!({"jsonrpc":"2.0","id":q["id"],"result":format!("0x{:064x}{shares:064x}", 0x991)}),
                );
            }
            if state.redeem_assets.load(Ordering::SeqCst) != 0
                && p[0]["data"].as_str().unwrap().starts_with(&format!(
                    "0x{}",
                    hex::encode(<rpc::previewRedeemCall as SolCall>::SELECTOR)
                ))
            {
                return Json(
                    json!({"jsonrpc":"2.0","id":q["id"],"result":format!("0x{:064x}", state.redeem_assets.load(Ordering::SeqCst))}),
                );
            }
            if let Some(answer) = pool_view(&state, p[0]["data"].as_str().unwrap()) {
                return Json(json!({"jsonrpc":"2.0","id":q["id"],"result":answer}));
            }
            if p[0]["from"].is_string() {
                state.simulations.fetch_add(1, Ordering::SeqCst);
                // A sponsored call is simulated without a gas cap.
                if let Ok(gas) = rpc::number(&p[0]["gas"]) {
                    state.simulation_gas.store(gas, Ordering::SeqCst);
                    state.simulation_value.store(
                        rpc::number(&p[0]["value"]).unwrap_or_default(),
                        Ordering::SeqCst,
                    );
                }
                json!("0x")
            } else if p[0]["data"].as_str().unwrap().starts_with(&format!(
                "0x{}",
                hex::encode(<rpc::POOLCall as SolCall>::SELECTOR)
            )) {
                json!(format!(
                    "0x{:064x}",
                    if to.ends_with("9d0") && state.wrong_deposit_pool.load(Ordering::SeqCst) {
                        0x101
                    } else {
                        0x100
                    }
                ))
            } else if p[0]["data"].as_str().unwrap().starts_with(&format!(
                "0x{}",
                hex::encode(<rpc::IMPLEMENTATIONCall as SolCall>::SELECTOR)
            )) {
                json!(format!("0x{:064x}", 0x991))
            } else if p[0]["data"].as_str().unwrap().starts_with(&format!(
                "0x{}",
                hex::encode(<rpc::ADAPTERCall as SolCall>::SELECTOR)
            )) {
                json!(format!("0x{:064x}", 0x990))
            } else if p[0]["data"].as_str().unwrap().starts_with(&format!(
                "0x{}",
                hex::encode(<rpc::underlyingCall as SolCall>::SELECTOR)
            )) {
                let position = <rpc::underlyingCall as SolCall>::abi_decode(
                    &crypto::decode(p[0]["data"].as_str().unwrap()).unwrap(),
                )
                .unwrap()
                .position;
                let token = state
                    .position_tokens
                    .lock()
                    .unwrap()
                    .get(&position)
                    .copied()
                    .unwrap_or(primitives::Address::from_word(
                        primitives::U256::from(POSITION_TOKEN).into(),
                    ));
                json!(format!("0x{}", hex::encode(token.into_word())))
            } else if p[0]["data"].as_str().unwrap().starts_with(&format!(
                "0x{}",
                hex::encode(<rpc::profileBundleCall as SolCall>::SELECTOR)
            )) {
                // The registry's fixed routes: one adapter per supported (profile, operation).
                let data = p[0]["data"].as_str().unwrap();
                let profile = u64::from_str_radix(&data[data.len() - 2..], 16).unwrap();
                let routes = (0..5u64)
                    .map(|operation| {
                        let supported = (profile == 0 && operation == 3)
                            || ((profile == 1 || profile == 2)
                                && (operation < 3 || operation == 4))
                            || (profile == 3 && operation == 0);
                        format!(
                            "{:064x}",
                            if supported {
                                0x500 + profile * 16 + operation
                            } else {
                                0
                            }
                        )
                    })
                    .collect::<String>();
                json!(format!("0x{routes}{}{:064x}", "0".repeat(320), profile + 1))
            } else if p[0]["data"].as_str().unwrap().starts_with(&format!(
                "0x{}",
                hex::encode(<rpc::VERIFIERSCall as SolCall>::SELECTOR)
            )) {
                json!(format!("0x{:064x}", 1024))
            } else if p[0]["data"].as_str().unwrap().starts_with(&format!(
                "0x{}",
                hex::encode(<rpc::VERIFIERCall as SolCall>::SELECTOR)
            )) {
                let adapter =
                    u64::from_str_radix(p[0]["to"].as_str().unwrap().trim_start_matches("0x"), 16)
                        .unwrap();
                json!(format!("0x{:064x}", adapter + 256))
            } else {
                let word = if p[0]["data"].as_str().unwrap().starts_with(&format!(
                    "0x{}",
                    hex::encode(<rpc::SCOPECall as SolCall>::SELECTOR)
                )) {
                    state
                        .scope
                        .lock()
                        .unwrap()
                        .unwrap_or(primitives::U256::from(42))
                } else {
                    primitives::U256::from(9)
                };
                json!(format!("0x{}", hex::encode(word.to_be_bytes::<32>())))
            }
        }
        "eth_createAccessList" => {
            if state.no_access_lists.load(Ordering::SeqCst) {
                return Json(
                    json!({"jsonrpc":"2.0","id":q["id"],"error":{"code":-32601,"message":"method not found"}}),
                );
            }
            let used = match (
                state.gas_used.load(Ordering::SeqCst),
                state.estimate.load(Ordering::SeqCst),
            ) {
                (0, 0) => 100_000,
                (0, estimate) => estimate,
                (used, _) => used,
            };
            let list = (0..state.access_list_entries.load(Ordering::SeqCst))
                .map(|i| json!({"address":format!("0x{:040x}", 0xa000 + i),"storageKeys":[format!("0x{i:064x}")]}))
                .collect::<Vec<_>>();
            json!({"accessList":list,"gasUsed":format!("0x{used:x}")})
        }
        "eth_estimateGas" => {
            *state.estimate_params.lock().unwrap() = p.clone();
            match state.estimate.load(Ordering::SeqCst) {
                0 => json!("0x186a0"),
                gas => json!(format!("0x{gas:x}")),
            }
        }
        "eth_getTransactionReceipt" => {
            if let Some(receipt) = state.receipts.lock().unwrap().get(p[0].as_str().unwrap()) {
                receipt.clone()
            } else if state.confirmed.load(Ordering::SeqCst) {
                json!({"transactionHash":if state.wrong_receipt.load(Ordering::SeqCst) { json!(format!("0x{}","dd".repeat(32))) } else { p[0].clone() },"blockNumber":"0x64","blockHash":format!("0x{}","aa".repeat(32)),"status":"0x1"})
            } else {
                Value::Null
            }
        }
        "eth_sendRawTransaction" => {
            state.broadcasts.fetch_add(1, Ordering::SeqCst);
            state
                .sent_raw
                .lock()
                .unwrap()
                .push(p[0].as_str().unwrap().into());
            json!(primitives::keccak256(
                crypto::decode(p[0].as_str().unwrap()).unwrap()
            ))
        }
        "eth_getTransactionByHash" => Value::Null,
        // A local rehearsal node: chain 1 sends stay on this RPC (`submitter`).
        "web3_clientVersion" => json!("anvil/mock"),
        "eth_getLogs" => {
            let block = |key: &str| rpc::number(&p[0][key]).unwrap();
            let (from, to) = (block("fromBlock"), block("toBlock"));
            json!(
                state
                    .payment_logs
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|log| {
                        // A first topic of `[a, b]` matches either, as a node's filter does.
                        let topic = log["topics"][0].as_str().unwrap_or_default();
                        let wanted = match &p[0]["topics"][0] {
                            Value::Null => true,
                            Value::Array(any) => any
                                .iter()
                                .any(|t| t.as_str().is_some_and(|t| t.eq_ignore_ascii_case(topic))),
                            one => one.as_str().is_some_and(|t| t.eq_ignore_ascii_case(topic)),
                        };
                        wanted
                            && log["address"]
                                .as_str()
                                .unwrap()
                                .eq_ignore_ascii_case(p[0]["address"].as_str().unwrap())
                            && (from..=to).contains(&rpc::number(&log["blockNumber"]).unwrap())
                    })
                    .cloned()
                    .collect::<Vec<_>>()
            )
        }
        _ => panic!("Unexpected test RPC {method}"),
    };
    Json(json!({"jsonrpc":"2.0","id":q["id"],"result":result}))
}

/// A chain with `c`'s chain ID whose pool holds `c`'s positions.
pub(crate) async fn mock_for(c: &Config) -> (Rpc, Arc<MockChain>, JoinHandle<()>) {
    let (rpc, chain, server) = mock().await;
    chain.chain_id.store(c.chain_id, Ordering::SeqCst);
    *chain.position_tokens.lock().unwrap() = c
        .assets
        .iter()
        .map(|(position, asset)| (*position, asset.underlying))
        .collect();
    (rpc, chain, server)
}
pub(crate) async fn mock() -> (Rpc, Arc<MockChain>, JoinHandle<()>) {
    // Calls at block 100 must share that block's timestamp even if the wall
    // clock advances between reading the head and reading an oracle round.
    let state = Arc::new(MockChain {
        timestamp: rpc::now(),
        ..MockChain::default()
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/", post(mock_rpc))
        .with_state(state.clone());
    let handle = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (Rpc::at(format!("http://{address}")).unwrap(), state, handle)
}
