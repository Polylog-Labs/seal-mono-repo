//! Deposit-address sweeping: the terms' checks and the address the relayer computes from them, the
//! fee cap and the profitability rule, how a watched address moves on from what the chain shows
//! (so that repeating a step, a sweep by someone else, a reorg, a partial or second deposit are
//! all safe), the watch list's limits and expiry in PostgreSQL, the HTTP surface, and a watcher
//! round over a stub chain.

use crate::{
    config::{Config, DepositSweeps},
    crypto,
    domain::{
        abi::SealDepositAddressFactory::quoteReturn,
        deposit_address::{self as da, *},
    },
    runtime::{deposit_screening::Index, deposit_sweeps::Watcher, direct::Direct, worker::Worker},
    storage::{
        deposit_addresses::{self as store, KEEP_EXPIRED_SECONDS, Refused, Scope},
        journal::{self, Journal},
    },
    tests::{postgres::Database, support},
    transport::{api, deposit_addresses::RegistrationQuota, rpc::Rpc},
};
use alloy::{
    primitives::{Address, B256, Bytes, U256, address, b256},
    sol_types::SolCall,
};
use axum::{
    Json, Router,
    body::{self, Body},
    extract::{ConnectInfo, State as AxumState},
    http::{Request, StatusCode},
    routing::post,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    net::SocketAddr,
    sync::{Arc, Mutex},
};
use tower::ServiceExt;

const FACTORY: Address = address!("16B98e487d36b5B2839eD9a14c8D83055CDC0f7f");
const TOKEN: Address = address!("5eA1000000000000000000000000000000000101");
/// `TOKEN`'s idle position.
const POSITION: B256 = b256!("0000000000000000000000005ea1000000000000000000000000000000000101");

/// The SDK's vector (`depositAddressOf`, `encodeDepositSweep` in
/// `seal-pool/packages/sdk/src/stark/depositAddress.ts`) for these terms.
fn terms() -> Terms {
    Terms {
        position: POSITION,
        precommitment: b256!("0102030401020304010203040102030401020304010203040102030401020304"),
        hint: B256::repeat_byte(0xcd),
        max_fee: "3000000".into(),
        max_fee_bps: 200,
        rescuer: Address::repeat_byte(0x44),
    }
}

/// Terms of the `n`th address of one owner: each has its own precommitment.
fn nth(n: u64) -> Terms {
    Terms {
        precommitment: B256::left_padding_from(&(1000 + n).to_be_bytes()),
        ..terms()
    }
}

#[test]
fn the_address_is_the_factorys_for_these_terms_as_the_sdk_computes_it() {
    // The factory's first CREATE, as the SDK's `depositAddressImplementation`.
    assert_eq!(
        implementation(FACTORY),
        address!("2444c1b870B3Bf395d177A201cb6D1c55367cB6b")
    );
    let checked = terms().checked().unwrap();
    assert_eq!(
        address_of(FACTORY, &checked),
        address!("d6330B0B78920735fe79102C708DBec5918FEBE7")
    );
    // Any other term or factory gives another address.
    let mut other = checked.clone();
    other.maxFeeBps = 199;
    assert_ne!(address_of(FACTORY, &other), address_of(FACTORY, &checked));
    let mut other = checked.clone();
    other.hint = B256::ZERO;
    assert_ne!(address_of(FACTORY, &other), address_of(FACTORY, &checked));
    assert_ne!(
        address_of(Address::repeat_byte(2), &checked),
        address_of(FACTORY, &checked)
    );
    let sweep = sweepCall {
        terms: checked,
        fee: U256::from(3_000_000),
    }
    .abi_encode();
    assert_eq!(
        hex::encode(sweep),
        "9463cdbc0000000000000000000000005ea10000000000000000000000000000000001010102030401020304010203040102030401020304010203040102030401020304cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd00000000000000000000000000000000000000000000000000000000002dc6c000000000000000000000000000000000000000000000000000000000000000c8000000000000000000000000444444444444444444444444444444444444444400000000000000000000000000000000000000000000000000000000002dc6c0"
    );
}

#[test]
fn terms_the_factory_would_refuse_or_that_pay_no_fee_are_refused() {
    assert!(terms().checked().is_ok());
    let refused = |change: fn(&mut Terms)| {
        let mut t = terms();
        change(&mut t);
        t.checked().unwrap_err()
    };
    for change in [
        (|t: &mut Terms| t.precommitment = B256::ZERO) as fn(&mut Terms),
        // A limb at or above the KoalaBear modulus is not canonical (SPEC §1.4).
        |t| t.precommitment = B256::left_padding_from(&0x7f00_0001u32.to_be_bytes()),
        |t| t.max_fee_bps = MAX_FEE_BPS + 1,
        |t| t.rescuer = Address::ZERO,
        // Bits above the mode.
        |t| t.position = B256::repeat_byte(0xff),
        |t| t.max_fee = (U256::from(1) << 128usize).to_string(),
        // One address has one stored form: no leading zeros, no hex.
        |t| t.max_fee = "0123".into(),
        |t| t.max_fee = "0x10".into(),
    ] {
        assert_eq!(refused(change), Refusal::Invalid);
    }
    assert_eq!(refused(|t| t.max_fee = "0".into()), Refusal::NoFee);
    assert_eq!(refused(|t| t.max_fee_bps = 0), Refusal::NoFee);
    let mut top = terms();
    top.max_fee_bps = MAX_FEE_BPS;
    top.precommitment = B256::from_slice(&0x7f00_0000u32.to_be_bytes().repeat(8));
    // An ETH position and any hint are terms the factory takes.
    top.position = B256::ZERO;
    top.hint = B256::ZERO;
    assert!(top.checked().is_ok());
    // The wire schema rejects unknown fields.
    let mut wire = serde_json::to_value(terms()).unwrap();
    wire["recoveryHash"] = json!(B256::repeat_byte(1));
    assert!(serde_json::from_value::<Terms>(wire).is_err());
}

#[test]
fn only_a_position_this_relayer_serves_and_can_value_is_taken() {
    let mut config = support::config();
    let listed = config.positions[0].clone();
    let mut t = terms();
    assert_eq!(t.token(&config), Err(Refusal::Unsupported));
    t.position = listed.id;
    // The test position is native-wrapped: valued at par.
    assert_eq!(t.token(&config), Ok(listed.token));
    // A token without price feeds cannot be valued by a profitable relayer.
    config.mode = "profitable".into();
    config.assets.get_mut(&listed.token).unwrap().native_wrapped = false;
    assert_eq!(t.token(&config), Err(Refusal::Unsupported));
}

#[test]
fn deposit_registration_and_the_factory_probe_only_take_idle_positions() {
    let mut config = support::config();
    let idle = config.positions[0].clone();
    let mut earning = idle.clone();
    earning.mode = "aave".into();
    earning.id = (idle.id() | (U256::from(1) << 160usize)).into();
    config.positions.insert(0, earning.clone());

    let mut t = terms();
    t.position = idle.id;
    assert!(t.for_registration(&config).is_ok());
    assert_eq!(probe_terms(&config).unwrap().position, idle.id());
    t.position = earning.id;
    assert_eq!(
        t.for_registration(&config).unwrap_err(),
        Refusal::Unsupported
    );
    // A previous factory's watch can still be read and priced.
    assert!(t.checked().is_ok());
    assert_eq!(t.token(&config), Ok(earning.token));
    config.positions.pop();
    assert!(probe_terms(&config).is_none());
}

#[test]
fn the_fee_cap_is_the_smaller_of_both_caps_rounded_down() {
    let checked = terms().checked().unwrap();
    // 2% of 100 USDC is 2 USDC, under the 3 USDC cap.
    assert_eq!(
        fee_cap(U256::from(100_000_000), &checked),
        U256::from(2_000_000)
    );
    // 2% of 800 USDC is 16 USDC: the cap is 3.
    assert_eq!(
        fee_cap(U256::from(800_000_000), &checked),
        U256::from(3_000_000)
    );
    assert_eq!(fee_cap(U256::from(49), &checked), U256::ZERO);
    assert_eq!(fee_cap(U256::ZERO, &checked), U256::ZERO);
    assert_eq!(fee_cap(U256::MAX, &checked), U256::from(3_000_000));
    // Without overflow for any amount, as the contract computes it.
    let mut uncapped = checked.clone();
    uncapped.maxFee = u128::MAX;
    uncapped.maxFeeBps = MAX_FEE_BPS;
    assert_eq!(fee_cap(U256::MAX, &uncapped), U256::from(u128::MAX));
    assert_eq!(fee_cap(U256::from(12_345), &uncapped), U256::from(1_234));
}

#[test]
fn a_sweep_is_worth_it_once_its_fee_covers_gas_markup_and_floor() {
    // 300,000 gas at 2 gwei, a 10% markup and a floor of 1,000 wei.
    let cost = U256::from(300_000u64) * U256::from(2_000_000_000u64);
    let required = required_wei(cost, 1000, U256::from(1000)).unwrap();
    assert_eq!(
        required,
        U256::from(660_000_000_000_000u64) + U256::from(1000)
    );
    assert_eq!(required_wei(cost, 0, U256::ZERO).unwrap(), cost);
    // The markup rounds up: the relayer never sweeps a wei short.
    assert_eq!(
        required_wei(U256::from(1), 1, U256::ZERO).unwrap(),
        U256::from(2)
    );
}

fn funded(amount: u64, deployed: bool) -> Reading {
    Reading {
        amount: U256::from(amount),
        cap: U256::from(amount / 50),
        deployed,
    }
}

#[test]
fn each_step_repeats_safely_whatever_happened_on_chain() {
    use State::*;
    let now = 10_000;
    let empty = funded(0, false);
    // Nothing has arrived: wait, however often it is read.
    assert_eq!(step(Watching, 0, None, &empty, None, now), Step::Wait);
    // A deposit, or part of one: sweep it (the fee decides whether it is sent).
    assert_eq!(
        step(Watching, 0, None, &funded(10, false), None, now),
        Step::Sweep
    );
    // The rest of a partial deposit arrived while the first part waited.
    assert_eq!(
        step(Received, 0, None, &funded(20, false), None, now),
        Step::Sweep
    );
    // Our sweep is pending: never send another, even though the funds still show.
    let sent = Some(now - 30);
    assert_eq!(
        step(
            Sweeping,
            0,
            sent,
            &funded(10, false),
            Some(Sent::Pending),
            now
        ),
        Step::Wait
    );
    assert_eq!(step(Sweeping, 0, sent, &empty, None, now), Step::Wait);
    assert_eq!(
        step(
            Sweeping,
            0,
            sent,
            &funded(0, true),
            Some(Sent::Succeeded),
            now
        ),
        Step::Swept
    );
    // Reverted, or dropped and never mined: read the address again; failed after three.
    assert_eq!(
        step(Sweeping, 0, sent, &empty, Some(Sent::Reverted), now),
        Step::Retry {
            failed: false,
            reason: "sweep_reverted"
        }
    );
    assert_eq!(
        step(
            Sweeping,
            2,
            Some(now - SEND_TIMEOUT_SECONDS),
            &funded(10, false),
            Some(Sent::Pending),
            now
        ),
        Step::Retry {
            failed: true,
            reason: "sweep_unconfirmed"
        }
    );
    // Someone else swept it first, the owner from a wallet say: it has code and holds nothing.
    for state in [Received, Watching, Failed] {
        assert_eq!(
            step(state, 3, None, &funded(0, true), None, now),
            Step::Gone { swept: true }
        );
    }
    // A reorg took the deposit back before anyone swept it: watch again.
    assert_eq!(
        step(Received, 0, None, &empty, None, now),
        Step::Gone { swept: false }
    );
    // Swept, and nothing new: stay swept.
    assert_eq!(
        step(Swept, 0, None, &funded(0, true), None, now),
        Step::Wait
    );
    // Funded a second time, or a reorg undid the sweep: sweep again.
    assert_eq!(
        step(Swept, 0, None, &funded(10, true), None, now),
        Step::Sweep
    );
    assert_eq!(
        step(Failed, 3, None, &funded(10, false), None, now),
        Step::Sweep
    );
}

#[test]
fn new_addresses_are_read_often_and_old_or_failed_ones_rarely() {
    use State::*;
    assert_eq!(next_check(Watching, true, 30, 100), 130);
    assert_eq!(next_check(Watching, false, 30, 100), 400);
    assert_eq!(next_check(Swept, false, 30, 100), 400);
    assert_eq!(next_check(Received, false, 30, 100), 130);
    assert_eq!(next_check(Sweeping, false, 30, 100), 100 + RECEIPT_SECONDS);
    assert_eq!(next_check(Failed, true, 30, 100), 100 + FAILED_SECONDS);
}

fn quoted(account: Address, amount: u64, cap: u64) -> Result3 {
    Result3 {
        success: true,
        returnData: quoteCall::abi_encode_returns(&quoteReturn {
            account,
            amount: U256::from(amount),
            cap: U256::from(cap),
        })
        .into(),
    }
}
fn nonce(deployed: bool) -> Result3 {
    Result3 {
        success: true,
        returnData: if deployed {
            U256::ZERO.to_be_bytes::<32>().to_vec().into()
        } else {
            Bytes::new()
        },
    }
}

#[test]
fn a_reading_needs_the_factory_to_agree_on_the_address() {
    let checked = terms().checked().unwrap();
    let address = address_of(FACTORY, &checked);
    let calls = read_calls(FACTORY, address, &checked);
    assert_eq!(calls[0].target, FACTORY);
    assert_eq!(calls[1].target, address);
    assert_eq!(
        da::reading(address, &quoted(address, 800, 16), &nonce(false)),
        Some(Reading {
            amount: U256::from(800),
            cap: U256::from(16),
            deployed: false
        })
    );
    assert!(
        da::reading(address, &quoted(address, 0, 0), &nonce(true))
            .unwrap()
            .deployed
    );
    // The factory computed another address: this one is never swept.
    assert_eq!(
        da::reading(address, &quoted(FACTORY, 800, 16), &nonce(false)),
        None
    );
    let failed = Result3 {
        success: false,
        returnData: Bytes::new(),
    };
    assert_eq!(da::reading(address, &failed, &nonce(false)), None);
}

fn database() -> (Database, deadpool_postgres::Pool) {
    let database = Database::start();
    let pool = database.pool();
    (database, pool)
}
async fn migrate(pool: &deadpool_postgres::Pool) {
    let client = pool.get().await.unwrap();
    client.batch_execute(store::SCHEMA).await.unwrap();
    // Replayable, as `make run` applies it at every start.
    client.batch_execute(store::SCHEMA).await.unwrap();
}
const SCOPE: Scope = Scope {
    chain_id: 11155111,
    factory: FACTORY,
};
#[test]
fn daily_registration_limits_are_ephemeral_and_a_late_request_cannot_reset_them() {
    let quota = RegistrationQuota::default();
    let key = [1; 32];
    assert!(quota.take(&key, 1, 86_399));
    assert!(!quota.take(&key, 1, 86_399));
    assert!(quota.take(&key, 1, 86_400));
    assert!(!quota.take(&key, 1, 86_399));
    assert!(!quota.take(&key, 1, 86_401));
    assert!(RegistrationQuota::default().take(&key, 1, 86_401));
}

fn address(n: u64) -> Address {
    Address::left_padding_from(&n.to_be_bytes())
}

#[tokio::test]
#[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
async fn registrations_are_capped_per_client_unfunded_ones_make_room_and_entries_expire() {
    let (database, pool) = database();
    migrate(&pool).await;
    let limits = DepositSweeps {
        max_watched: 3,
        per_client_per_day: 3,
        expire_days: 30,
        unfunded_hours: 24,
        ..DepositSweeps::default()
    };
    let (alice, bob) = ([1u8; 32], [2u8; 32]);
    let now = 1_000 * 86_400 + 100;
    let quota = &RegistrationQuota::default();
    let register = |n: u64, client: Option<[u8; 32]>, at: u64| {
        let pool = pool.clone();
        let limits = limits.clone();
        async move {
            store::register(
                &pool,
                SCOPE,
                address(n),
                &nth(n),
                || client.is_none_or(|key| quota.take(&key, limits.per_client_per_day, at)),
                &limits,
                500,
                at,
            )
            .await
            .unwrap()
        }
    };
    let first = register(1, Some(alice), now).await.unwrap();
    assert_eq!(first.state, State::Watching);
    // Unfunded, it lives a day, to the hour: the second it was registered is not kept.
    assert_eq!(first.expires_at, 1_001 * 86_400 + 3_600);
    assert_eq!(first.registered_at, 1_000 * 86_400);
    assert_eq!((first.funded_at, first.from_block), (None, 500));
    assert_eq!(first.next_check_at, now);
    assert_eq!(first.terms, nth(1));
    // The watcher sees funds: watched thirty days from then.
    let mut seen = first.clone();
    seen.state = State::Received;
    seen.amount = Some(U256::from(5));
    seen.funded_at = Some(now + 60);
    seen.expires_at = store::expiry(now + 60, store::funded_seconds(&limits));
    seen.next_check_at = now + 10_000;
    store::save(&pool, SCOPE, &seen).await.unwrap();
    // The same address again: renewed, not counted, and nothing the watcher saw is lost.
    let renewed = register(1, Some(alice), now + 7_200).await.unwrap();
    assert_eq!(renewed.state, State::Received);
    assert_eq!(renewed.amount, Some(U256::from(5)));
    assert_eq!(renewed.funded_at, Some(now + 60));
    assert_eq!(
        renewed.expires_at,
        store::expiry(now + 7_200, store::funded_seconds(&limits))
    );
    assert_eq!(renewed.next_check_at, now + 7_200);
    assert!(register(2, Some(alice), now).await.is_ok());
    assert!(register(3, Some(bob), now + 3_600).await.is_ok());
    // Three are watched. A fourth makes room: the unfunded address registered first (2) goes,
    // not the funded one, and renewing it does not make it newer.
    assert!(register(2, Some(alice), now + 7_300).await.is_ok());
    assert!(register(4, Some(bob), now + 7_400).await.is_ok());
    assert!(
        store::get(&pool, SCOPE, address(2))
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        store::get(&pool, SCOPE, address(1))
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(store::active(&pool, SCOPE, now + 7_400).await.unwrap(), 3);
    // Alice's fourth new address today is refused; the count is per client and day. Her third
    // took the place of the next unfunded address, Bob's (3).
    assert!(register(5, Some(alice), now + 7_500).await.is_ok());
    assert!(
        store::get(&pool, SCOPE, address(3))
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        register(6, Some(alice), now + 7_500).await,
        Err(Refused::ClientLimit)
    );
    // Refusing an over-quota registration rolls back the candidate eviction.
    assert_eq!(store::active(&pool, SCOPE, now + 7_500).await.unwrap(), 3);
    assert!(
        store::get(&pool, SCOPE, address(6))
            .await
            .unwrap()
            .is_none()
    );
    // Only funded addresses left: the list is full.
    for n in [4, 5] {
        let mut funded = store::get(&pool, SCOPE, address(n)).await.unwrap().unwrap();
        funded.state = State::Received;
        funded.funded_at = Some(now + 7_600);
        store::save(&pool, SCOPE, &funded).await.unwrap();
    }
    assert_eq!(
        register(7, Some(bob), now + 7_700).await,
        Err(Refused::Full)
    );
    assert_eq!(register(7, None, now + 7_700).await, Err(Refused::Full));
    assert!(quota.take(&bob, limits.per_client_per_day, now + 7_700));
    assert!(!quota.take(&bob, limits.per_client_per_day, now + 7_700));
    // No client key goes to PostgreSQL, even in a separate counter table.
    let client = pool.get().await.unwrap();
    let columns: Vec<String> = client
        .query(
            "SELECT column_name::text FROM information_schema.columns WHERE table_schema='seal_deposit_addresses' AND table_name='watched'",
            &[],
        )
        .await
        .unwrap()
        .iter()
        .map(|row| row.get(0))
        .collect();
    assert!(!columns.iter().any(|c| c.contains("client")));
    let client_table = || async {
        client
            .query_one(
                "SELECT to_regclass('seal_deposit_addresses.clients') IS NOT NULL",
                &[],
            )
            .await
            .unwrap()
            .get::<_, bool>(0)
    };
    assert!(!client_table().await);
    // Upgrade a database that still holds ephemeral counters from the old service.
    client.batch_execute(
        "CREATE TABLE seal_deposit_addresses.clients(client bytea, day bigint, registrations integer);
         INSERT INTO seal_deposit_addresses.clients VALUES(decode(repeat('12',32),'hex'),1,1);"
    ).await.unwrap();
    migrate(&pool).await;
    assert!(!client_table().await);
    // An unfunded address expires after its day: it is not due, no longer counts, and stays
    // readable for a week before it is deleted.
    let mut quiet = store::get(&pool, SCOPE, address(4)).await.unwrap().unwrap();
    quiet.state = State::Watching;
    store::save(&pool, SCOPE, &quiet).await.unwrap();
    let later = now + 40 * 86_400;
    assert!(
        store::due(&pool, SCOPE, later, 10, 60)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(store::active(&pool, SCOPE, later).await.unwrap(), 0);
    assert!(register(7, Some(bob), later).await.is_ok());
    // An expired address registered again is watched as new, from the start.
    let again = register(1, Some(alice), later).await.unwrap();
    assert_eq!(again.state, State::Watching);
    assert_eq!((again.sweeps, again.funded_at), (0, None));
    assert_eq!(
        store::prune(&pool, SCOPE, later + KEEP_EXPIRED_SECONDS)
            .await
            .unwrap(),
        2
    );
    // Another chain's or factory's list is apart.
    let other = Scope {
        chain_id: 1,
        factory: FACTORY,
    };
    assert!(
        store::get(&pool, other, address(1))
            .await
            .unwrap()
            .is_none()
    );
    // The migration drops registrations with a recovery hash.
    client
        .execute(
            "INSERT INTO seal_deposit_addresses.watched(chain_id,factory,address,terms,state,expires_at,next_check_at)
             VALUES(1,$1,$2,'{\"recoveryHash\":\"0x01\"}','watching',99999999999,0)",
            &[&FACTORY.as_slice(), &address(9).as_slice()],
        )
        .await
        .unwrap();
    migrate(&pool).await;
    assert!(
        store::get(&pool, other, address(9))
            .await
            .unwrap()
            .is_none()
    );
    drop(database);
}

#[tokio::test]
#[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
async fn due_addresses_are_leased_so_two_lanes_never_read_one_at_once() {
    let (database, pool) = database();
    migrate(&pool).await;
    let limits = DepositSweeps::default();
    let now = 5_000_000;
    for n in 1..=3 {
        store::register(&pool, SCOPE, address(n), &nth(n), || true, &limits, 0, now)
            .await
            .unwrap()
            .unwrap();
    }
    let first = store::due(&pool, SCOPE, now, 2, 60).await.unwrap();
    let second = store::due(&pool, SCOPE, now, 2, 60).await.unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(second.len(), 1);
    assert!(first.iter().all(|row| row.address != second[0].address));
    assert!(
        store::due(&pool, SCOPE, now, 2, 60)
            .await
            .unwrap()
            .is_empty()
    );
    // A lane that took them and stopped: they come back once the lease passes.
    assert_eq!(
        store::due(&pool, SCOPE, now + 60, 5, 60)
            .await
            .unwrap()
            .len(),
        3
    );
    drop(database);
}

#[test]
fn the_status_says_what_the_app_shows() {
    let row = |state: State| store::Watched {
        address: address(9),
        terms: terms(),
        state,
        expires_at: 77,
        next_check_at: 0,
        amount: Some(U256::from(800)),
        fee: Some(U256::from(3)),
        transaction_hash: Some(B256::repeat_byte(7)),
        sent_at: Some(1),
        by_relayer: Some(true),
        sweeps: 1,
        attempts: 0,
        reason: Some("fee_below_cost".into()),
        registered_at: 0,
        funded_at: Some(5),
        from_block: 0,
    };
    let received = row(State::Received).status();
    assert_eq!(received["state"], "received");
    assert_eq!(received["amount"], "800");
    assert_eq!(received["fee"], "3");
    assert_eq!(received["funded"], true);
    assert_eq!(received["reason"], "fee_below_cost");
    assert!(received.get("transactionHash").is_none());
    let swept = row(State::Swept).status();
    assert_eq!(swept["sweptBy"], "relayer");
    assert_eq!(swept["transactionHash"], json!(B256::repeat_byte(7)));
    assert_eq!(swept["amount"], "800");
    assert!(swept.get("reason").is_none());
    let mut elsewhere = row(State::Swept);
    elsewhere.by_relayer = Some(false);
    let elsewhere = elsewhere.status();
    assert_eq!(elsewhere["sweptBy"], "other");
    assert!(elsewhere.get("transactionHash").is_none() && elsewhere.get("amount").is_none());
    let mut watching = row(State::Watching);
    watching.funded_at = None;
    let watching = watching.status();
    assert_eq!(
        watching.as_object().unwrap().keys().collect::<Vec<_>>(),
        [
            "address",
            "state",
            "expiresAt",
            "funded",
            "sweeps",
            "reason"
        ]
    );
}

/// A chain that answers the factory's `addressOf` and Multicall3 reads of `quote` and
/// `rescueNonce` from a table of balances, as the contracts would, and the token's `Transfer`
/// logs into each address from its funder.
#[derive(Default)]
struct Chain {
    /// Address, balance and whether it has code.
    balances: Mutex<HashMap<Address, (U256, bool)>>,
    /// Who sent each address its tokens, and how much.
    funders: Mutex<HashMap<Address, (Address, U256)>>,
    /// `addressOf` answers this address instead, as a deployment that disagrees would.
    wrong: Mutex<Option<Address>>,
    probes: Mutex<usize>,
    malformed: Mutex<bool>,
    multicall: Mutex<bool>,
    /// Every request is refused.
    down: Mutex<bool>,
}
async fn answer(AxumState(chain): AxumState<Arc<Chain>>, Json(q): Json<Value>) -> Json<Value> {
    let id = q["id"].clone();
    if *chain.down.lock().unwrap() {
        return Json(
            json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"unavailable"}}),
        );
    }
    let ok = |result: Value| Json(json!({"jsonrpc":"2.0","id":id,"result":result}));
    let p = &q["params"];
    let hex_of = |bytes: Vec<u8>| json!(format!("0x{}", hex::encode(bytes)));
    let quote_of = |factory: Address, terms: &DepositTerms| {
        let account = address_of(factory, terms);
        let (amount, _) = chain
            .balances
            .lock()
            .unwrap()
            .get(&account)
            .copied()
            .unwrap_or_default();
        quoteReturn {
            account,
            amount,
            cap: fee_cap(amount, terms),
        }
    };
    match q["method"].as_str().unwrap() {
        "eth_blockNumber" => ok(json!("0x100")),
        "eth_getLogs" => {
            let to = Address::from_word(p[0]["topics"][2].as_str().unwrap().parse().unwrap());
            let logs = chain
                .funders
                .lock()
                .unwrap()
                .get(&to)
                .map(|(from, value)| {
                    vec![json!({
                        "address": TOKEN,
                        "topics": [
                            alloy::primitives::keccak256("Transfer(address,address,uint256)"),
                            from.into_word(),
                            to.into_word(),
                        ],
                        "data": B256::from(value.to_be_bytes::<32>()),
                        "removed": false,
                    })]
                })
                .unwrap_or_default();
            ok(json!(logs))
        }
        "eth_getCode" => {
            let target: Address = p[0].as_str().unwrap().parse().unwrap();
            let present = if target == MULTICALL3 {
                *chain.multicall.lock().unwrap()
            } else {
                chain
                    .balances
                    .lock()
                    .unwrap()
                    .get(&target)
                    .is_some_and(|(_, code)| *code)
            };
            ok(json!(if present { "0x6001" } else { "0x" }))
        }
        "eth_call" => {
            let data = crypto::decode(p[0]["data"].as_str().unwrap()).unwrap();
            let to: Address = p[0]["to"].as_str().unwrap().parse().unwrap();
            if let Ok(call) = addressOfCall::abi_decode(&data) {
                *chain.probes.lock().unwrap() += 1;
                if *chain.malformed.lock().unwrap() {
                    return ok(json!("0x"));
                }
                let account = chain
                    .wrong
                    .lock()
                    .unwrap()
                    .unwrap_or_else(|| address_of(to, &call.terms));
                return ok(hex_of(addressOfCall::abi_encode_returns(&account)));
            }
            if let Ok(call) = quoteCall::abi_decode(&data) {
                return ok(hex_of(quoteCall::abi_encode_returns(&quote_of(
                    to,
                    &call.terms,
                ))));
            }
            let Ok(call) = aggregate3Call::abi_decode(&data) else {
                return Json(
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":3,"message":"execution reverted"}}),
                );
            };
            let results = call
                .calls
                .iter()
                .map(|call| {
                    if let Ok(quoted) = quoteCall::abi_decode(&call.callData) {
                        Result3 {
                            success: true,
                            returnData: quoteCall::abi_encode_returns(&quote_of(
                                call.target,
                                &quoted.terms,
                            ))
                            .into(),
                        }
                    } else {
                        let deployed = chain
                            .balances
                            .lock()
                            .unwrap()
                            .get(&call.target)
                            .is_some_and(|(_, code)| *code);
                        nonce(deployed)
                    }
                })
                .collect::<Vec<_>>();
            ok(hex_of(aggregate3Call::abi_encode_returns(&results)))
        }
        _ => Json(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"not served"}})),
    }
}
async fn chain() -> (Arc<Chain>, String, tokio::task::JoinHandle<()>) {
    let chain = Arc::new(Chain {
        multicall: Mutex::new(true),
        ..Chain::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new()
        .route("/", post(answer))
        .with_state(chain.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (chain, url, server)
}

/// The test configuration serving `POSITION` (token `TOKEN`) with the factory, signing paused so
/// no sweep is sent: what is tested here is registration, reading and screening.
fn sweeping_config() -> Config {
    let mut config = support::config();
    config.chain_id = SCOPE.chain_id;
    config.mode = "test-subsidy".into();
    config.pause_signing = true;
    let mut asset = config.assets.values().next().unwrap().clone();
    asset.underlying = TOKEN;
    asset.symbol = Some("USDC".into());
    asset.decimals = 6;
    asset.native_wrapped = false;
    config.assets.insert(TOKEN, asset);
    config.positions.push(crate::config::PoolPosition {
        id: POSITION,
        token: TOKEN,
        mode: "idle".into(),
        symbol: "USDC".into(),
        decimals: 6,
    });
    config.deposit_address_factory = Some(FACTORY);
    config
}
fn direct(config: &Config, url: &str, pool: &deadpool_postgres::Pool) -> Arc<Direct> {
    let root = env::temp_dir().join(format!(
        "seal-deposit-addresses-{}",
        hex::encode(crypto::random_key())
    ));
    journal::private_dir(&root).unwrap();
    let worker = Worker {
        config: config.clone(),
        rpc: Rpc::at(url.to_owned()).unwrap(),
        db: pool.clone(),
        quote_key: [7; 32],
        submission_key: crate::tests::support::submission_keys(),
        fee_key: support::fee_key(),
        signer: None,
    };
    let journal = Journal::load(root.join("journal.bin"), [9; 32], "sweeps".into()).unwrap();
    Direct::start(worker, journal).0
}

pub(super) async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = body::to_bytes(response.into_body(), 65_536).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}
fn request(method: &str, uri: &str, body: Option<&[u8]>, work: Option<&str>) -> Request<Body> {
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .extension(ConnectInfo(
            "203.0.113.9:1234".parse::<SocketAddr>().unwrap(),
        ));
    if body.is_some() {
        request = request.header("content-type", "application/json");
    }
    if let Some(work) = work {
        request = request.header("x-seal-work", work);
    }
    request
        .body(body.map_or(Body::empty(), |body| Body::from(body.to_vec())))
        .unwrap()
}

#[tokio::test]
async fn the_derivation_is_checked_once_against_the_factory() {
    let (chain, url, server) = chain().await;
    let config = sweeping_config();
    let rpc = Rpc::at(url).unwrap();
    // A factory of its own, so no other test shares what is remembered.
    use crate::transport::deposit_addresses::derivation;
    let agreeing = Address::repeat_byte(0x61);
    let checks =
        futures_util::future::join_all((0..16).map(|_| derivation(&config, &rpc, agreeing))).await;
    assert_eq!(checks, vec![Some(true); 16]);
    assert_eq!(*chain.probes.lock().unwrap(), 1);
    let disagreeing = Address::repeat_byte(0x62);
    *chain.wrong.lock().unwrap() = Some(address(7));
    assert_eq!(
        crate::transport::deposit_addresses::derivation(&config, &rpc, disagreeing).await,
        Some(false)
    );
    // Remembered: no request per registration.
    *chain.down.lock().unwrap() = true;
    assert_eq!(
        crate::transport::deposit_addresses::derivation(&config, &rpc, agreeing).await,
        Some(true)
    );
    let retry = Address::repeat_byte(0x63);
    assert_eq!(derivation(&config, &rpc, retry).await, None);
    assert_eq!(derivation(&config, &rpc, disagreeing).await, Some(false));
    assert_eq!(*chain.probes.lock().unwrap(), 2);
    *chain.down.lock().unwrap() = false;
    *chain.wrong.lock().unwrap() = None;
    *chain.malformed.lock().unwrap() = true;
    assert_eq!(derivation(&config, &rpc, retry).await, None);
    *chain.malformed.lock().unwrap() = false;
    assert_eq!(derivation(&config, &rpc, retry).await, Some(true));
    assert_eq!(*chain.probes.lock().unwrap(), 4);
    server.abort();
}

#[tokio::test]
#[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
async fn the_relayer_computes_the_address_from_the_terms_and_serves_its_status() {
    let (database, pool) = database();
    migrate(&pool).await;
    let (chain, url, server) = chain().await;
    let mut config = sweeping_config();
    let previous = Scope {
        factory: Address::repeat_byte(0x16),
        ..SCOPE
    };
    config.previous_deposit_address_factory = Some(previous.factory);
    config
        .code_hashes
        .insert(FACTORY, format!("{:#x}", B256::repeat_byte(1)));
    config
        .code_hashes
        .insert(previous.factory, format!("{:#x}", B256::repeat_byte(2)));
    let mut api = api::Api::new(
        config.clone(),
        Rpc::at(url.clone()).unwrap(),
        pool.clone(),
        [7; 32],
        [8; 32],
    );
    // Without the execution engine, it does not sweep.
    let app = api::router(Arc::new(api::Api::new(
        config.clone(),
        Rpc::at(url.clone()).unwrap(),
        pool.clone(),
        [7; 32],
        [8; 32],
    )));
    let (status, refused) = register_from(&app, &terms(), "off").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(refused["error"], "deposit_sweeps_off");
    api.direct = Some(direct(&config, &url, &pool));
    assert_eq!(
        crate::transport::deposit_addresses::previous_scope(&api),
        Some(previous)
    );
    let api = Arc::new(api);
    let app = api::router(api.clone());

    let (_, info) = send(&app, request("GET", "/relay/info", None, None)).await;
    assert_eq!(info["depositAddresses"]["factory"], json!(FACTORY));
    assert_eq!(
        info["depositAddresses"]["expireDays"],
        config.deposit_sweeps.expire_days
    );
    // A watch registered before the change remains readable under the original factory.
    let prior_address = da::address_of(previous.factory, &terms().checked().unwrap());
    store::register(
        &pool,
        previous,
        prior_address,
        &terms(),
        || true,
        &config.deposit_sweeps,
        500,
        crate::transport::rpc::now(),
    )
    .await
    .unwrap()
    .unwrap();
    let (status, prior) = send(
        &app,
        request(
            "GET",
            &format!("/relay/deposit-addresses/{prior_address:#x}"),
            None,
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(prior["state"], "watching");
    assert!(
        store::get(&pool, SCOPE, prior_address)
            .await
            .unwrap()
            .is_none()
    );

    let (status, watched) = register_from(&app, &terms(), "first").await;
    assert_eq!(status, StatusCode::OK, "{watched}");
    // The address is the relayer's own computation, never one a client names.
    assert_eq!(
        watched["address"],
        json!(address!("d6330B0B78920735fe79102C708DBec5918FEBE7"))
    );
    assert_eq!(watched["state"], "watching");
    assert_eq!(watched["funded"], false);
    let (status, read) = send(
        &app,
        request(
            "GET",
            "/relay/deposit-addresses/0xd6330B0B78920735fe79102C708DBec5918FEBE7",
            None,
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(read["state"], "watching");
    let (status, unknown) = send(
        &app,
        request(
            "GET",
            &format!("/relay/deposit-addresses/{}", address(5)),
            None,
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(unknown["error"], "not_registered");

    // Terms the factory would refuse, a position this relayer does not serve, no fee, or a body
    // that names an address: refused, and nothing is stored.
    let mut invalid = nth(1);
    invalid.rescuer = Address::ZERO;
    let mut unserved = nth(2);
    unserved.position = B256::repeat_byte(0);
    let mut free = nth(3);
    free.max_fee = "0".into();
    for (terms, reason) in [
        (invalid, "invalid_terms"),
        (unserved, "unsupported_position"),
        (free, "no_fee"),
    ] {
        let (status, refused) = register_from(&app, &terms, reason).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
        assert_eq!(refused["error"], reason);
    }
    let named = json!({"terms": nth(5), "address": address(1)});
    let (status, refused) = post_from(&app, &named, "an address named").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    assert_eq!(refused["error"], "invalid_terms");
    // Reject terms containing a recovery hash.
    let mut old = serde_json::to_value(nth(6)).unwrap();
    old["position"] = json!(TOKEN);
    old["recoveryHash"] = json!(B256::repeat_byte(1));
    let (status, refused) = post_from(&app, &json!({"terms": old}), "recovery-hash").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(refused["error"], "unsupported_format");
    assert_eq!(
        store::active(&pool, SCOPE, crate::transport::rpc::now())
            .await
            .unwrap(),
        1
    );
    // The live loop must pick up funds at both addresses, even for identical terms.
    let current = address_of(FACTORY, &terms().checked().unwrap());
    let deposits = [
        (SCOPE, current, U256::from(800_000_000)),
        (previous, prior_address, U256::from(900_000_000)),
    ];
    for (_, address, amount) in deposits {
        chain
            .balances
            .lock()
            .unwrap()
            .insert(address, (amount, false));
    }
    let worker = tokio::spawn(crate::runtime::deposit_sweeps::run(api));
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        for (scope, address, amount) in deposits {
            loop {
                let saved = store::get(&pool, scope, address).await.unwrap().unwrap();
                // The worker publishes receipt before it checks whether signing is paused.
                if saved.reason.is_some() {
                    assert_eq!(saved.state, State::Received);
                    assert_eq!(saved.amount, Some(amount));
                    assert_eq!(saved.reason.as_deref(), Some("signing_paused"));
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        }
    })
    .await
    .expect("both factories must be watched");
    worker.abort();
    let _ = worker.await;
    server.abort();
    drop(database);
}

/// `register` from a client address of its own, named by `seed`.
async fn register_from(app: &Router, terms: &Terms, seed: &str) -> (StatusCode, Value) {
    post_from(app, &json!({"terms": terms}), seed).await
}
/// A registration body, with its work, from a client address of its own (by `seed`'s length).
async fn post_from(app: &Router, body: &Value, seed: &str) -> (StatusCode, Value) {
    let path = "/relay/deposit-addresses";
    let body = serde_json::to_vec(body).unwrap();
    let peer: SocketAddr = format!("198.51.100.{}:1234", seed.len()).parse().unwrap();
    let build = |work: Option<&str>| {
        let mut builder = Request::builder()
            .method("POST")
            .uri(path)
            .header("content-type", "application/json")
            .extension(ConnectInfo(peer));
        if let Some(work) = work {
            builder = builder.header("x-seal-work", work);
        }
        builder.body(Body::from(body.clone())).unwrap()
    };
    let (status, challenge) = send(app, build(None)).await;
    if status != StatusCode::PRECONDITION_REQUIRED {
        return (status, challenge);
    }
    let work = support::solve_work(&challenge, path, &body);
    send(app, build(Some(&work))).await
}

#[tokio::test]
#[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
async fn a_watcher_round_follows_the_chain_and_repeats_safely() {
    let (database, pool) = database();
    migrate(&pool).await;
    let (chain, url, server) = chain().await;
    let config = sweeping_config();
    let mut watcher = Watcher {
        config: config.clone(),
        rpc: Rpc::at(url.clone()).unwrap().background(),
        db: pool.clone(),
        direct: direct(&config, &url, &pool),
        scope: SCOPE,
        multicall: None,
        prune_at: u64::MAX,
    };
    let now = 7_000_000;
    let limits = config.deposit_sweeps.clone();
    let address = address_of(FACTORY, &terms().checked().unwrap());
    let registered = store::register(&pool, SCOPE, address, &terms(), || true, &limits, 0, now)
        .await
        .unwrap()
        .unwrap();
    let saved = || async { store::get(&pool, SCOPE, address).await.unwrap().unwrap() };
    // Nothing yet: still watching, and read again a poll later.
    assert_eq!(watcher.round(now).await.unwrap(), 1);
    assert_eq!(watcher.multicall, Some(true));
    assert_eq!(saved().await.state, State::Watching);
    assert_eq!(saved().await.next_check_at, now + limits.poll_seconds);
    assert_eq!(watcher.round(now).await.unwrap(), 0);
    // A deposit arrives: received, with its fee, and now watched for `expireDays`. Signing is
    // paused, so it waits and says why.
    chain
        .balances
        .lock()
        .unwrap()
        .insert(address, (U256::from(800_000_000), false));
    let at = now + limits.poll_seconds;
    assert_eq!(watcher.round(at).await.unwrap(), 1);
    let received = saved().await;
    assert_eq!(received.state, State::Received);
    assert_eq!(received.amount, Some(U256::from(800_000_000)));
    assert_eq!(received.fee, Some(U256::from(3_000_000)));
    assert_eq!(received.reason.as_deref(), Some("signing_paused"));
    assert_eq!(received.funded_at, Some(at));
    assert!(received.expires_at > registered.expires_at);
    assert_eq!(
        received.expires_at,
        store::expiry(at, store::funded_seconds(&limits))
    );
    // Read again: the same, nothing sent twice.
    let at = at + limits.poll_seconds;
    watcher.round(at).await.unwrap();
    assert_eq!(saved().await.state, State::Received);

    // Screening on, and no list loaded: it fails closed, whoever funded it.
    let funder = Address::repeat_byte(0x77);
    chain
        .funders
        .lock()
        .unwrap()
        .insert(address, (funder, U256::from(800_000_000)));
    watcher.config.deposit_screening = true;
    let mut at = at;
    let mut round = async |watcher: &mut Watcher| {
        at += limits.poll_seconds;
        watcher.round(at).await.unwrap();
        saved().await
    };
    let held = round(&mut watcher).await;
    assert_eq!(held.state, State::Received);
    assert_eq!(held.reason.as_deref(), Some("screening_unavailable"));
    // Loaded, and the funder is clear: it passes screening and waits for signing.
    watcher.config.deposit_index = Index::with([Address::repeat_byte(0x99)]);
    assert_eq!(
        round(&mut watcher).await.reason.as_deref(),
        Some("signing_paused")
    );
    // Funds the logs do not account for wait.
    chain
        .funders
        .lock()
        .unwrap()
        .insert(address, (funder, U256::from(1)));
    assert_eq!(
        round(&mut watcher).await.reason.as_deref(),
        Some("funders_unknown")
    );
    // A listed funder: never swept.
    watcher.config.deposit_index = Index::with([funder]);
    chain
        .funders
        .lock()
        .unwrap()
        .insert(address, (funder, U256::from(800_000_000)));
    let listed = round(&mut watcher).await;
    assert_eq!(listed.state, State::Failed);
    assert_eq!(listed.reason.as_deref(), Some("funder_listed"));
    watcher.config.deposit_screening = false;

    // The owner swept it from a wallet: the address has code and holds nothing.
    chain
        .balances
        .lock()
        .unwrap()
        .insert(address, (U256::ZERO, true));
    let at = listed.next_check_at;
    watcher.round(at).await.unwrap();
    let swept = saved().await;
    assert_eq!(swept.state, State::Swept);
    assert_eq!(swept.status()["sweptBy"], "other");
    assert_eq!(swept.sweeps, 1);
    // Funded a second time: received again, and still watched.
    chain
        .balances
        .lock()
        .unwrap()
        .insert(address, (U256::from(1_000_000), true));
    let at = swept.next_check_at;
    watcher.round(at).await.unwrap();
    let again = saved().await;
    assert_eq!(again.state, State::Received);
    // 2% of 1 USDC.
    assert_eq!(again.fee, Some(U256::from(20_000)));
    // Without Multicall3 the addresses are read one by one, to the same effect. A reorg took the
    // second deposit back, and the address had never been deployed: it is watched again.
    watcher.multicall = Some(false);
    *chain.multicall.lock().unwrap() = false;
    chain
        .balances
        .lock()
        .unwrap()
        .insert(address, (U256::ZERO, false));
    let at = again.next_check_at;
    watcher.round(at).await.unwrap();
    let back = saved().await;
    assert_eq!(back.state, State::Watching);
    assert_eq!(back.amount, None);
    // A read that fails leaves the address as it was, read again a poll later.
    *chain.down.lock().unwrap() = true;
    let at = back.next_check_at.max(at + 1_000);
    watcher.round(at).await.unwrap();
    let unread = saved().await;
    assert_eq!(unread.state, State::Watching);
    assert_eq!(unread.next_check_at, at + limits.poll_seconds);
    server.abort();
    drop(database);
}
