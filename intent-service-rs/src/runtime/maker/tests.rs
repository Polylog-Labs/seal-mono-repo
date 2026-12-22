//! The desk with a fake wallet, chain and executor: quotes, acceptances, the last look, expiry,
//! the per-client cap and the trade's states.

use super::*;
use crate::domain::rfq::tests::{canonical, leg, venue};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use tokio::sync::Semaphore;

const SELL: u64 = 0xc1;
const BUY: u64 = 0xc2;
const START: u64 = 1_800_000_000;

#[test]
fn enabled_maker_defaults_fit_the_wallet_limit_for_a_real_two_proof_settlement() {
    let gas: GasPricing = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
    // The local two-proof receipt at Ethereum fork block 26,610,259 used 10,035,827 gas.
    let price = U256::from(1_000_000_124u64);
    let market = GasMarket {
        price_wei: Some(price),
        eth_usd: U256::from(1_500),
        token_usd: U256::from(1_500),
        token_decimals: 18,
    };
    let fee = gas_cost(&gas, &market, U256::from(gas.settle_gas)).unwrap();
    let measured = U256::from(10_035_827u64) * price;
    let budgets: serde_json::Value =
        serde_json::from_str(include_str!("../../../../config/gas-estimates.json")).unwrap();
    let transfer = U256::from(budgets["gas"]["transfer"].as_u64().unwrap());
    let ceiling = transfer * U256::from(2) * price * U256::from(13) / U256::from(10);
    assert!(fee >= measured, "a standard quote must cover the receipt");
    assert!(
        fee <= ceiling,
        "default network fee {fee} exceeds {ceiling}"
    );
}

/// A wallet of six notes of 1,000 shares of the position the maker pays.
struct FakeWallet {
    /// Each quote's terms, as the test hands them over: the leg binds them.
    terms: Mutex<Vec<Terms>>,
    /// Permits to prove: none blocks proving.
    proving: Semaphore,
    fail_leg: AtomicBool,
    precommitments: AtomicUsize,
    wrong_payment: AtomicBool,
    legs: Mutex<Vec<LegRequest>>,
}

impl Default for FakeWallet {
    fn default() -> Self {
        Self {
            terms: Mutex::default(),
            proving: Semaphore::new(64),
            fail_leg: AtomicBool::new(false),
            precommitments: AtomicUsize::new(0),
            wrong_payment: AtomicBool::new(false),
            legs: Mutex::default(),
        }
    }
}

impl Wallet for FakeWallet {
    async fn balances(&self) -> Result<Inventory> {
        let notes: Vec<Held> = (1..=6u64)
            .map(|i| Held {
                position: U256::from(BUY),
                commitment: U256::from(i),
                shares: U256::from(1_000),
                reserved: false,
            })
            .collect();
        Ok(Inventory {
            balances: BTreeMap::from([(U256::from(BUY), U256::from(6_000))]),
            notes,
        })
    }
    async fn precommitment(&self, _position: U256) -> Result<B256> {
        let n = self.precommitments.fetch_add(1, Ordering::SeqCst);
        Ok(canonical(&format!("maker-pre-{n}")))
    }
    async fn leg(&self, request: &LegRequest) -> Result<ProvedLeg> {
        self.proving.acquire().await?.forget();
        self.legs.lock().unwrap().push(request.clone());
        ensure!(!self.fail_leg.load(Ordering::SeqCst), "seal failed");
        let venue = venue();
        let terms = *self
            .terms
            .lock()
            .unwrap()
            .iter()
            .find(|t| t.trade_hash(&venue) == request.trade_hash)
            .context("unknown trade")?;
        Ok(ProvedLeg {
            leg: leg(&venue, &terms, "maker", terms.taker_note, None),
            note: terms.taker_note,
            receives: if self.wrong_payment.load(Ordering::SeqCst) {
                B256::ZERO
            } else {
                let pay = &request.receive;
                stark::note_commitment(pay.precommitment, pay.position, pay.shares.try_into()?)?
            },
            spent: request.notes.clone(),
        })
    }
}

/// Buy shares per sell share, in basis points.
struct FakeChain {
    gas_wei: AtomicU64,
    rate_bps: AtomicU64,
    spent: AtomicBool,
}

impl Default for FakeChain {
    fn default() -> Self {
        Self {
            gas_wei: AtomicU64::new(1),
            rate_bps: AtomicU64::new(10_000),
            spent: AtomicBool::new(false),
        }
    }
}

impl Chain for FakeChain {
    async fn reference(
        &self,
        _prices: &Prices,
        _sell: U256,
        _buy: U256,
        shares: U256,
    ) -> Result<Reference> {
        let buy = shares * U256::from(self.rate_bps.load(Ordering::SeqCst)) / U256::from(10_000);
        Ok(Reference {
            buy_shares: buy,
            buy_assets: buy,
        })
    }
    async fn gas_market(
        &self,
        _prices: &Prices,
        _gas: &GasPricing,
        _position: U256,
    ) -> Result<GasMarket> {
        Ok(GasMarket {
            price_wei: Some(U256::from(self.gas_wei.load(Ordering::SeqCst))),
            token_decimals: 18,
            eth_usd: U256::from(1),
            token_usd: U256::from(1),
        })
    }
    async fn spent(&self, _nullifiers: [B256; 2]) -> Result<bool> {
        Ok(self.spent.load(Ordering::SeqCst))
    }
    async fn root_known(&self, _root: B256) -> Result<bool> {
        Ok(true)
    }
}

#[derive(Default)]
struct FakeSettler {
    fail: AtomicBool,
    sent: Mutex<Vec<(Bytes, B256, u64)>>,
}

impl Settler for FakeSettler {
    async fn settle(&self, input: Bytes, trade_hash: B256, deadline: u64) -> Result<B256> {
        self.sent
            .lock()
            .unwrap()
            .push((input, trade_hash, deadline));
        ensure!(!self.fail.load(Ordering::SeqCst), "reverted");
        Ok(B256::repeat_byte(0xee))
    }
}

type Fake = Desk<FakeWallet, FakeChain, FakeSettler>;

fn config(paper: bool, change: impl FnOnce(&mut Value)) -> MakerConfig {
    let pair = json!({"sellPosition": format!("{SELL:#x}"), "buyPosition": format!("{BUY:#x}")});
    let mut config = json!({
        "paper": paper,
        "id": "test",
        "deployment": "/state/deployment.json",
        "db": "/state/wallet.json",
        "keyFile": "/state/account.key",
        "minShares": "100",
        "maxShares": "5000",
        "pairs": [pair],
        "prices": {"source": "fixed", "fixed": [{"sellPosition": format!("{SELL:#x}"),
            "buyPosition": format!("{BUY:#x}"), "numerator": "1", "denominator": "1"}]},
        "paperInventory": [{"position": format!("{BUY:#x}"), "shares": "6000"}],
    });
    change(&mut config);
    serde_json::from_value(config).unwrap()
}

struct Setup {
    desk: Arc<Fake>,
    clock: Arc<AtomicU64>,
}

fn verified(_: &stark::TransactValues, _: &[u8]) -> Result<()> {
    Ok(())
}

async fn setup(paper: bool, change: impl FnOnce(&mut Value)) -> Setup {
    let clock = Arc::new(AtomicU64::new(START));
    let time = clock.clone();
    let limits = crate::config::Rfq {
        calldata: None,
        adapter: venue().adapter,
        open_trades_per_client: 1,
        max_trades: 1000,
    };
    let desk = Desk::new(
        config(paper, change),
        venue(),
        &limits,
        FakeWallet::default(),
        FakeChain::default(),
        FakeSettler::default(),
    )
    .unwrap()
    .with_clock(Arc::new(move || time.load(Ordering::SeqCst)))
    .with_verifier(verified);
    let desk = Arc::new(desk);
    desk.tick().await;
    Setup { desk, clock }
}

fn request(shares: u64) -> QuoteRequest {
    QuoteRequest {
        sell_position: rfq::position_word(U256::from(SELL)),
        buy_position: rfq::position_word(U256::from(BUY)),
        sell_shares: shares.to_string(),
        taker_precommitment: canonical("taker-pre"),
    }
}

impl Setup {
    async fn request_quote(&self, request: QuoteRequest) -> Result<Quote, Refusal> {
        self.request_quote_from("taker", request).await
    }

    async fn request_quote_from(
        &self,
        client: &str,
        request: QuoteRequest,
    ) -> Result<Quote, Refusal> {
        let request = self.desk.quote_request(request)?;
        self.desk.quote(client.as_bytes().to_vec(), request).await
    }

    /// A quote, its terms handed to the wallet, and the taker's leg named `name` for it.
    async fn quote(&self, name: &str) -> (Quote, Terms, Leg) {
        let quote = self.request_quote(request(1_000)).await.unwrap();
        let terms = quote.terms().unwrap();
        self.desk.wallet.terms.lock().unwrap().push(terms);
        let taker = leg(&venue(), &terms, name, terms.maker_note, None);
        (quote, terms, taker)
    }

    async fn accept(
        &self,
        client: &str,
        quote: &Quote,
        taker: &Leg,
    ) -> std::result::Result<rfq::Trade, Refusal> {
        self.desk
            .accept(
                client.as_bytes().to_vec(),
                rfq::Accept {
                    quote_id: quote.quote_id.clone(),
                    leg: taker.clone(),
                },
            )
            .await
    }

    /// The trade once it stops proving or settling.
    async fn ended(&self, trade_hash: B256) -> rfq::Trade {
        for _ in 0..500 {
            let trade = self.desk.trade_view(trade_hash).unwrap();
            if !matches!(trade.state, rfq::State::Proving | rfq::State::Settling) {
                return trade;
            }
            time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the trade did not end");
    }

    fn idle(&self) -> bool {
        let state = self.desk.lock();
        state.clients.is_empty()
            && state.busy.is_empty()
            && state.trades.values().all(|r| r.live.is_none())
    }
}

#[tokio::test]
async fn a_quote_is_priced_after_the_spread_and_names_both_notes() {
    let setup = setup(false, |_| {}).await;
    let (quote, terms, _) = setup.quote("taker").await;
    // 1,000 sell shares at par, less 30 basis points.
    assert_eq!(quote.buy_shares, "997");
    assert_eq!(quote.deadline, (START + 90).to_string());
    assert_eq!(quote.valid_until, (START + 20).to_string());
    assert_eq!(
        terms.taker_note,
        stark::note_commitment(canonical("taker-pre"), U256::from(BUY), 997).unwrap()
    );
    assert_eq!(
        terms.maker_note,
        stark::note_commitment(quote.maker_precommitment, U256::from(SELL), 1_000).unwrap()
    );
    assert_eq!(quote.trade_hash, terms.trade_hash(&venue()));
    // The quote holds none of the maker's notes; its acceptance takes the smallest that covers it.
    assert!(setup.desk.lock().quotes[&quote.quote_id].notes.is_empty());
    let taker = leg(&venue(), &terms, "taker", terms.maker_note, None);
    setup.accept("alice", &quote, &taker).await.unwrap();
    setup.ended(quote.trade_hash).await;
    assert_eq!(setup.desk.wallet.legs.lock().unwrap()[0].notes.len(), 1);
}

#[tokio::test]
async fn an_accepted_quote_is_proved_settled_and_its_note_received() {
    let setup = setup(false, |_| {}).await;
    let (quote, terms, taker) = setup.quote("taker").await;
    let accepted = setup.accept("alice", &quote, &taker).await.unwrap();
    assert_eq!(accepted.state, rfq::State::Proving);
    assert!(accepted.maker_leg.is_none());
    let trade = setup.ended(quote.trade_hash).await;
    assert_eq!(trade.state, rfq::State::Settled, "{:?}", trade.reason);
    assert_eq!(trade.transaction_hash, Some(B256::repeat_byte(0xee)));
    let maker_leg = trade.maker_leg.unwrap();
    // The maker's leg pays the taker's note, and the pair went to the adapter as one call.
    let sent = setup.desk.settler.sent.lock().unwrap().clone();
    assert_eq!(
        sent,
        vec![(
            rfq::settle_call(&maker_leg, &taker, &terms).unwrap().into(),
            quote.trade_hash,
            START + 90
        )]
    );
    let legs = setup.desk.wallet.legs.lock().unwrap().clone();
    assert_eq!(legs[0].to_precommitment, canonical("taker-pre"));
    assert_eq!(legs[0].shares, U256::from(997));
    // The maker's leg names the taker's root, so settling the maker's leg first can't leave a
    // taker's leg against the current, uncommitted root behind.
    assert_eq!(legs[0].taker_root, taker.values().unwrap().root());
    assert!(setup.idle());
    // No follow-up command is needed to record the payment.
    assert_eq!(
        legs[0].receive,
        ExpectedPayment {
            position: U256::from(SELL),
            shares: U256::from(1_000),
            precommitment: quote.maker_precommitment,
        }
    );
    assert_eq!(setup.desk.status()["counters"]["received"], 1);
    assert_eq!(setup.desk.status()["pendingReceipts"], 0);
    // A quote is accepted once.
    let again = setup.accept("alice", &quote, &taker).await.unwrap_err();
    assert_eq!(again.code, "unknown_quote");
}

#[tokio::test]
async fn the_last_look_refuses_a_price_that_moved_and_frees_everything() {
    let setup = setup(false, |_| {}).await;
    let (quote, _, taker) = setup.quote("taker").await;
    // 997 buy shares at par. A quote priced a little lower stands within the 10 basis point
    // tolerance; the first does not.
    setup.desk.chain.rate_bps.store(9_985, Ordering::SeqCst);
    let (second, _, second_leg) = setup.quote("second").await;
    assert_eq!(second.buy_shares, "995");
    setup.desk.chain.rate_bps.store(9_980, Ordering::SeqCst);
    let refused = setup.accept("alice", &quote, &taker).await.unwrap_err();
    assert_eq!((refused.status, refused.code), (409, "price_moved"));
    let trade = setup.desk.trade_view(quote.trade_hash).unwrap();
    assert_eq!(
        (trade.state, trade.reason.as_deref()),
        (rfq::State::Refused, Some("price_moved"))
    );
    assert!(setup.idle());
    assert!(setup.desk.settler.sent.lock().unwrap().is_empty());
    // The price now gives the second quote's 995 buy shares again.
    setup.accept("alice", &second, &second_leg).await.unwrap();
    assert_eq!(
        setup.ended(second.trade_hash).await.state,
        rfq::State::Settled
    );
}

#[tokio::test]
async fn sepolia_quotes_the_whole_position_and_the_first_acceptance_takes_both_notes() {
    const FULL: u64 = 50_000_000_000;
    let setup = setup(false, |c| {
        c["minShares"] = json!("1000000");
        c["maxShares"] = json!(FULL.to_string());
        c["prices"] = json!({"source": testnet::PARITY});
        c["spreadBps"] = json!(0);
        c["minEdgeBps"] = json!(0);
        c["lastLookBps"] = json!(0);
        c["quoteValiditySecs"] = json!(90);
        c["deadlineSecs"] = json!(420);
    })
    .await;
    let position = U256::from(BUY);
    {
        let mut state = setup.desk.lock();
        let inventory = state.inventory.as_mut().unwrap();
        inventory.balances.insert(position, U256::from(FULL));
        inventory.notes.truncate(2);
        for note in &mut inventory.notes {
            note.shares = U256::from(FULL / 2);
        }
    }
    assert_eq!(
        setup
            .request_quote(request(FULL + 1))
            .await
            .unwrap_err()
            .code,
        "size_out_of_range"
    );
    let full = setup.request_quote(request(FULL)).await.unwrap();
    assert_eq!(full.sell_shares, full.buy_shares);
    assert_eq!(full.buy_shares, FULL.to_string());
    let cost = full.costs.clone().unwrap();
    assert_eq!(
        (cost.network_shares.as_str(), cost.spread_shares.as_str()),
        ("0", "0")
    );
    // An open quote holds nothing: another taker is quoted from the same notes.
    let small = setup.request_quote(request(1_000_000)).await.unwrap();
    // The first acceptance takes both notes, and the other quote waits for them.
    setup.desk.wallet.proving.forget_permits(64);
    let terms = full.terms().unwrap();
    setup.desk.wallet.terms.lock().unwrap().push(terms);
    let taker = leg(&venue(), &terms, "full", terms.maker_note, None);
    setup.accept("alice", &full, &taker).await.unwrap();
    let small_terms = small.terms().unwrap();
    let small_leg = leg(
        &venue(),
        &small_terms,
        "small",
        small_terms.maker_note,
        None,
    );
    let waits = setup.accept("bob", &small, &small_leg).await.unwrap_err();
    assert_eq!((waits.status, waits.code), (429, "busy"));
    assert_eq!(
        setup
            .request_quote(request(1_000_000))
            .await
            .unwrap_err()
            .code,
        "insufficient_inventory"
    );
    // Expiry frees nothing an acceptance holds.
    setup.clock.store(START + 91, Ordering::SeqCst);
    assert_eq!(
        setup
            .request_quote(request(1_000_000))
            .await
            .unwrap_err()
            .code,
        "insufficient_inventory"
    );
    setup.desk.settler.fail.store(true, Ordering::SeqCst);
    setup.desk.wallet.proving.add_permits(64);
    assert_eq!(setup.ended(full.trade_hash).await.state, rfq::State::Failed);
    assert_eq!(
        setup.request_quote(request(FULL)).await.unwrap().buy_shares,
        FULL.to_string()
    );
}

#[tokio::test]
async fn an_expired_quote_is_refused_and_forgotten() {
    let setup = setup(false, |_| {}).await;
    let (quote, _, taker) = setup.quote("taker").await;
    setup.clock.store(START + 21, Ordering::SeqCst);
    let refused = setup.accept("alice", &quote, &taker).await.unwrap_err();
    assert_eq!((refused.status, refused.code), (410, "quote_expired"));
    let again = setup.accept("alice", &quote, &taker).await.unwrap_err();
    assert_eq!(again.code, "unknown_quote");
    assert!(setup.desk.lock().quotes.is_empty());
}

#[tokio::test]
async fn a_leg_for_other_terms_is_refused_and_its_quote_dropped() {
    let setup = setup(false, |_| {}).await;
    let (quote, terms, _) = setup.quote("taker").await;
    let wrong = leg(&venue(), &terms, "taker", terms.taker_note, None);
    let refused = setup.accept("alice", &quote, &wrong).await.unwrap_err();
    assert_eq!(
        (refused.status, refused.code, refused.message.as_str()),
        (422, "invalid_leg", "wrong_note")
    );
    assert!(setup.desk.lock().quotes.is_empty());
    assert!(setup.idle());
}

#[tokio::test]
async fn a_proof_the_verifier_refuses_is_refused() {
    let mut setup = setup(false, |_| {}).await;
    let desk = Arc::into_inner(setup.desk).unwrap().with_verifier(verify);
    setup.desk = Arc::new(desk);
    let (quote, _, taker) = setup.quote("taker").await;
    let refused = setup.accept("alice", &quote, &taker).await.unwrap_err();
    assert_eq!((refused.status, refused.code), (422, "invalid_proof"));
    assert!(setup.idle());
}

#[tokio::test]
async fn spent_inputs_are_refused() {
    let setup = setup(false, |_| {}).await;
    setup.desk.chain.spent.store(true, Ordering::SeqCst);
    let (quote, _, taker) = setup.quote("taker").await;
    let refused = setup.accept("alice", &quote, &taker).await.unwrap_err();
    assert_eq!((refused.status, refused.code), (409, "inputs_spent"));
    assert!(setup.idle());
}

#[tokio::test]
async fn one_client_has_one_trade_in_flight_and_a_leg_backs_one_trade() {
    let setup = setup(false, |_| {}).await;
    setup.desk.wallet.proving.forget_permits(64);
    let (first, _, first_leg) = setup.quote("a").await;
    let (second, second_terms, _) = setup.quote("b").await;
    let (third, _, third_leg) = setup.quote("c").await;
    setup.accept("alice", &first, &first_leg).await.unwrap();
    let capped = setup.accept("alice", &third, &third_leg).await.unwrap_err();
    assert_eq!((capped.status, capped.code), (429, "too_many_trades"));
    // The same notes spent for another quote, by another client, while the first is in flight.
    let reused = leg(&venue(), &second_terms, "a", second_terms.maker_note, None);
    let refused = setup.accept("bob", &second, &reused).await.unwrap_err();
    assert_eq!((refused.status, refused.code), (409, "leg_in_use"));
    setup.accept("bob", &third, &third_leg).await.unwrap();
    setup.desk.wallet.proving.add_permits(64);
    assert_eq!(
        setup.ended(first.trade_hash).await.state,
        rfq::State::Settled
    );
    assert_eq!(
        setup.ended(third.trade_hash).await.state,
        rfq::State::Settled
    );
    assert!(setup.idle());
}

#[tokio::test]
async fn a_failed_settlement_frees_the_client_and_the_notes() {
    let setup = setup(false, |_| {}).await;
    setup.desk.settler.fail.store(true, Ordering::SeqCst);
    let (quote, _, taker) = setup.quote("taker").await;
    setup.accept("alice", &quote, &taker).await.unwrap();
    let trade = setup.ended(quote.trade_hash).await;
    assert_eq!(
        (trade.state, trade.reason.as_deref()),
        (rfq::State::Failed, Some("settlement_failed"))
    );
    assert!(trade.maker_leg.is_none());
    assert!(setup.idle());
    // A transport error may hide an inclusion. The wallet has already prepared
    // the note without reporting that we got paid.
    let legs = setup.desk.wallet.legs.lock().unwrap();
    assert_eq!(legs[0].receive.precommitment, quote.maker_precommitment);
    assert_eq!(setup.desk.settler.sent.lock().unwrap().len(), 1);
    let state = setup.desk.lock();
    assert!(state.spent.is_empty());
    assert!(!state.counters.contains_key("received"));
}

#[tokio::test]
async fn a_different_saved_payment_stops_the_pair_before_submission() {
    let setup = setup(false, |_| {}).await;
    setup
        .desk
        .wallet
        .wrong_payment
        .store(true, Ordering::SeqCst);
    let (quote, _, taker) = setup.quote("taker").await;
    setup.accept("alice", &quote, &taker).await.unwrap();
    let trade = setup.ended(quote.trade_hash).await;
    assert_eq!(trade.state, rfq::State::Failed);
    assert_eq!(trade.reason.as_deref(), Some("proving_failed"));
    assert!(setup.desk.settler.sent.lock().unwrap().is_empty());
    assert!(setup.idle());
}

#[tokio::test]
async fn a_failed_proof_fails_the_trade() {
    let setup = setup(false, |_| {}).await;
    setup.desk.wallet.fail_leg.store(true, Ordering::SeqCst);
    let (quote, _, taker) = setup.quote("taker").await;
    setup.accept("alice", &quote, &taker).await.unwrap();
    let trade = setup.ended(quote.trade_hash).await;
    assert_eq!(
        (trade.state, trade.reason.as_deref()),
        (rfq::State::Failed, Some("proving_failed"))
    );
    assert!(setup.desk.settler.sent.lock().unwrap().is_empty());
    assert!(setup.idle());
}

#[test]
fn rolling_limits_keep_only_position_totals_and_never_release_capacity_early() {
    let mut used = limits::Payouts::default();
    let (buy, sell) = (U256::from(BUY), U256::from(SELL));
    let pay = U256::from(7);
    for second in 0..60 {
        used.charge_window(START - 3600, START + second, buy, pay);
    }
    used.charge_window(START - 3600, START + 35, sell, pay);
    used.charge_window(START - 3600, START + 60, buy, pay);
    let bytes = serde_json::to_vec(&used).unwrap();
    let mut restored: limits::Payouts = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(restored.window.len(), 3);
    assert_eq!(restored.window[0], (START + 59, buy, U256::from(420)));
    assert_eq!(restored.window[1], (START + 59, sell, pay));
    assert_eq!(restored.window[2], (START + 119, buy, pay));
    restored.charge_window(START + 59, START + 3659, sell, pay);
    assert_eq!(restored.window.len(), 4);
    restored.charge_window(START + 60, START + 3660, buy, pay);
    assert_eq!(restored.window.len(), 3);
    assert_eq!(restored.window[0], (START + 119, buy, pay));
}

#[tokio::test]
async fn the_kill_switch_pauses_quoting_after_the_window_is_spent() {
    let setup = setup(false, |config| {
        config["rails"]["maxWindowNotional"] =
            json!([{"position": format!("{BUY:#x}"), "shares": "997"}]);
    })
    .await;
    let (quote, _, taker) = setup.quote("taker").await;
    setup.accept("alice", &quote, &taker).await.unwrap();
    setup.ended(quote.trade_hash).await;
    setup.desk.tick().await;
    let paused = setup.request_quote(request(1_000)).await.unwrap_err();
    assert_eq!((paused.status, paused.code), (503, "maker_paused"));
    // After the pause the window's limit still holds, until the fill leaves the window.
    setup.clock.store(START + 601, Ordering::SeqCst);
    setup.desk.tick().await;
    let limited = setup.request_quote(request(1_000)).await.unwrap_err();
    assert_eq!(limited.code, "window_limit");
    // The aggregate stays charged through the last second of its minute.
    setup.clock.store(START + 3_659, Ordering::SeqCst);
    setup.desk.tick().await;
    assert_eq!(
        setup.request_quote(request(1_000)).await.unwrap_err().code,
        "window_limit"
    );
    setup.clock.store(START + 3_660, Ordering::SeqCst);
    setup.desk.tick().await;
    setup.request_quote(request(1_000)).await.unwrap();
}

#[tokio::test]
async fn quotes_outside_the_pairs_and_bounds_are_refused() {
    let setup = setup(false, |_| {}).await;
    let mut other = request(1_000);
    std::mem::swap(&mut other.sell_position, &mut other.buy_position);
    assert_eq!(
        setup.request_quote(other).await.unwrap_err().code,
        "pair_not_quoted"
    );
    assert_eq!(
        setup.request_quote(request(99)).await.unwrap_err().code,
        "size_out_of_range"
    );
    // More than any two notes cover.
    assert_eq!(
        setup.request_quote(request(2_100)).await.unwrap_err().code,
        "insufficient_inventory"
    );
    let mut bad = request(1_000);
    bad.taker_precommitment = B256::repeat_byte(0xff);
    assert_eq!(
        setup.request_quote(bad).await.unwrap_err().code,
        "invalid_precommitment"
    );
}

#[tokio::test]
async fn a_paper_maker_records_the_fill_and_settles_nothing() {
    let setup = setup(true, |_| {}).await;
    let quote = setup.request_quote(request(1_000)).await.unwrap();
    let terms = quote.terms().unwrap();
    let taker = leg(&venue(), &terms, "taker", terms.maker_note, None);
    let trade = setup.accept("alice", &quote, &taker).await.unwrap();
    assert_eq!(
        (trade.state, trade.reason.as_deref()),
        (rfq::State::Refused, Some("paper_mode"))
    );
    assert!(setup.desk.settler.sent.lock().unwrap().is_empty());
    assert!(setup.desk.wallet.legs.lock().unwrap().is_empty());
    let status = setup.desk.status();
    assert_eq!(status["counters"]["paper_fills"], 1, "{status}");
    for key in ["fills", "refusals"] {
        assert!(status.get(key).is_none(), "{status}");
    }
    assert!(
        !status
            .to_string()
            .contains(&format!("{:#x}", quote.trade_hash))
    );
    let public = setup.desk.public_status();
    assert_eq!(public["state"], "quoting");
    for key in ["inventory", "fills", "refusals", "halted", "counters"] {
        assert!(public.get(key).is_none());
    }
    assert!(setup.idle());
}

#[tokio::test]
async fn the_listing_names_the_pairs_from_the_takers_side() {
    let setup = setup(false, |_| {}).await;
    let listing = serde_json::to_value(setup.desk.listing()).unwrap();
    assert_eq!(
        listing,
        json!({"id":"test","pairs":[{"sellPosition":rfq::position_word(U256::from(SELL)),
            "buyPosition":rfq::position_word(U256::from(BUY))}],"minShares":"100",
            "maxShares":"5000","quoteSeconds":20,"deadlineSeconds":90})
    );
}

#[test]
fn stable_profile_is_bidirectional_bounded_and_paper_first() {
    let profile = MakerConfig::load(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/maker.usdc-usdt.ethereum.json"),
    )
    .unwrap();
    assert!(profile.paper);
    assert_eq!(profile.pairs.len(), 2);
    assert_eq!(
        profile.pairs[0].sell_position,
        profile.pairs[1].buy_position
    );
    assert_eq!(
        profile.pairs[1].sell_position,
        profile.pairs[0].buy_position
    );
    assert_eq!(profile.prices.feeds.len(), 2);
    for feed in &profile.prices.feeds {
        let position = U256::from_be_slice(feed.token.as_slice()) | (U256::from(1) << 160);
        assert!(profile.pairs.iter().any(|p| p.sell_position == position));
        for caps in [
            &profile.rails.max_position,
            &profile.rails.max_window_notional,
            &profile.rails.daily_volume,
            &profile.paper_inventory,
        ] {
            assert!(caps.iter().any(|h| h.position == position));
        }
    }
    assert!(profile.gas.as_ref().unwrap().enabled);
    assert_eq!(profile.spread_bps, 5);
    assert_eq!(profile.min_edge_bps, 2);
    let mut bad = profile.clone();
    bad.min_edge_bps = 6;
    assert!(bad.validate().is_err());
    let dollar = U256::from(10).pow(U256::from(18));
    let cheap = dollar * U256::from(99) / U256::from(100);
    assert!(check_peg(dollar, dollar, 50).is_ok());
    assert!(check_peg(dollar, cheap, 50).is_err());
    assert!(check_peg(cheap, cheap, 50).is_err());
}

#[tokio::test]
async fn a_configuration_with_the_retired_quoted_share_still_loads_and_ignores_it() {
    // A release before #374 accepted `rails.maxQuotedShareBps`: a VPS that pulls this one must
    // still start with it.
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/maker.usdc-usdt.ethereum.json");
    let mut old: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    old["rails"]["maxQuotedShareBps"] = json!(5000);
    let dir = env::temp_dir().join(format!("maker-retired-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let saved = dir.join("maker.json");
    fs::write(&saved, serde_json::to_vec(&old).unwrap()).unwrap();
    let profile = MakerConfig::load(&saved).unwrap();
    assert_eq!(profile.rails.max_quoted_share_bps, Some(5000));
    assert!(serde_json::to_value(&profile.rails).unwrap()["maxQuotedShareBps"].is_null());
    fs::remove_dir_all(&dir).unwrap();
    // Ignored: even the smallest share leaves every quote free to be asked for and accepted.
    let setup = setup(false, |c| c["rails"]["maxQuotedShareBps"] = json!(1)).await;
    let (first, _, _) = setup.quote("first").await;
    let (second, _, leg) = setup.quote("second").await;
    assert_ne!(first.quote_id, second.quote_id);
    setup.accept("second", &second, &leg).await.unwrap();
}

#[tokio::test]
async fn last_look_cannot_consume_the_minimum_edge() {
    let setup = setup(false, |c| {
        c["minEdgeBps"] = json!(20);
        c["lastLookBps"] = json!(100);
    })
    .await;
    let (q, _, leg) = setup.quote("edge").await;
    setup.desk.chain.rate_bps.store(9980, Ordering::SeqCst);
    let failure = setup.accept("client", &q, &leg).await.unwrap_err();
    assert_eq!(failure.code, "price_moved");
    assert!(setup.idle());
    assert!(setup.desk.settler.sent.lock().unwrap().is_empty());
}

#[tokio::test]
async fn margin_checked_again_after_proof_before_paying_the_executor() {
    let setup = setup(false, |c| c["minEdgeBps"] = json!(20)).await;
    let (q, _, leg) = setup.quote("proving").await;
    let gate = setup.desk.wallet.proving.acquire_many(64).await.unwrap();
    setup.accept("client", &q, &leg).await.unwrap();
    setup.desk.chain.rate_bps.store(9700, Ordering::SeqCst);
    drop(gate);
    assert_eq!(
        setup.ended(q.trade_hash).await.reason.as_deref(),
        Some("price_moved")
    );
    assert!(setup.desk.settler.sent.lock().unwrap().is_empty());
}

#[tokio::test]
async fn increased_gas_cannot_consume_the_edge_on_a_flat_market() {
    let setup = setup(false, |c| {
        c["minEdgeBps"] = json!(20);
        c["lastLookBps"] = json!(100);
        c["gas"] = json!({"enabled":true, "ethUsdFeed":Address::repeat_byte(7),
            "settleGas":1, "multiplierBps":10000});
    })
    .await;
    let (quote, _, leg) = setup.quote("gas").await;
    setup.desk.chain.gas_wei.store(5, Ordering::SeqCst);
    let refusal = setup.accept("client", &quote, &leg).await.unwrap_err();
    assert_eq!(refusal.code, "price_moved");
    assert!(setup.idle());
    assert!(setup.desk.settler.sent.lock().unwrap().is_empty());
}

#[tokio::test]
async fn submission_capacity_survives_a_restart_even_if_the_result_is_unknown() {
    let dir = env::temp_dir().join(format!("maker-limits-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let wallet = dir.join("wallet.json");
    let configure = |c: &mut Value| {
        c["db"] = json!(wallet);
        c["rails"]["persistLimits"] = json!(true);
        c["rails"]["dailyVolume"] = json!([{"position":format!("{BUY:#x}"),"shares":"1000"}]);
    };
    let first = setup(false, configure).await;
    let settings = config(false, configure);
    assert!(limits::Ledger::open(&settings, venue()).is_err());
    first.desk.settler.fail.store(true, Ordering::SeqCst);
    let (quote, _, leg) = first.quote("restart").await;
    first.accept("one", &quote, &leg).await.unwrap();
    assert_eq!(
        first.ended(quote.trade_hash).await.state,
        rfq::State::Failed
    );
    drop(first);
    let restarted = setup(false, configure).await;
    assert_eq!(
        restarted
            .request_quote(request(1000))
            .await
            .unwrap_err()
            .code,
        "daily_volume"
    );
    restarted.clock.store(START + 86400, Ordering::SeqCst);
    restarted.desk.tick().await;
    restarted.request_quote(request(1000)).await.unwrap();
    drop(restarted);
    let file = wallet.with_added_extension("rfq-limits");
    fs::write(&file, b"corrupt").unwrap();
    assert!(limits::Ledger::open(&settings, venue()).is_err());
    fs::remove_file(file).unwrap();
    assert!(limits::Ledger::open(&settings, venue()).is_err());
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_limits_write_failure_pauses_before_submission() {
    let dir = env::temp_dir().join(format!("maker-limits-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let wallet = dir.join("wallet.json");
    let desk = setup(false, |c| {
        c["db"] = json!(wallet);
        c["rails"]["persistLimits"] = json!(true);
    })
    .await;
    let (quote, _, leg) = desk.quote("write").await;
    let file = wallet.with_added_extension("rfq-limits");
    fs::remove_file(&file).unwrap();
    fs::create_dir(file).unwrap();
    desk.accept("one", &quote, &leg).await.unwrap();
    assert_eq!(
        desk.ended(quote.trade_hash).await.reason.as_deref(),
        Some("limits_unavailable")
    );
    assert!(desk.desk.settler.sent.lock().unwrap().is_empty());
    assert_eq!(desk.desk.public_status()["state"], "paused");
    drop(desk);
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn free_quotes_never_lock_the_maker_for_other_takers() {
    // The red team's three free quotes every 20 s (#374): quotes that are never accepted hold
    // none of the maker's notes, so another taker is still quoted and fills.
    let setup = setup(false, |_| {}).await;
    for round in 0..3u64 {
        for _ in 0..3 {
            setup
                .request_quote_from("attacker", request(1_000))
                .await
                .unwrap();
        }
        let honest = setup.request_quote_from("honest", request(1_000)).await;
        assert!(honest.is_ok(), "round {round}: {:?}", honest.err());
        // The attacker never accepts: its quotes lapse after 20 s and it asks again.
        setup.clock.fetch_add(21, Ordering::SeqCst);
        setup.desk.tick().await;
    }
    let (quote, _, taker) = setup.quote("honest").await;
    for _ in 0..3 {
        setup
            .request_quote_from("attacker", request(1_000))
            .await
            .unwrap();
    }
    setup.accept("honest", &quote, &taker).await.unwrap();
    assert_eq!(
        setup.ended(quote.trade_hash).await.state,
        rfq::State::Settled
    );
}

#[tokio::test]
async fn open_quotes_are_capped_per_client() {
    let setup = setup(false, |c| c["rails"]["maxOpenQuotes"] = json!(2)).await;
    for _ in 0..2 {
        setup
            .request_quote_from("attacker", request(1_000))
            .await
            .unwrap();
    }
    let capped = setup
        .request_quote_from("attacker", request(1_000))
        .await
        .unwrap_err();
    assert_eq!((capped.status, capped.code), (429, "busy"));
    // Another client is quoted as usual, and the cap frees as the quotes lapse.
    setup
        .request_quote_from("other", request(1_000))
        .await
        .unwrap();
    setup.clock.fetch_add(21, Ordering::SeqCst);
    setup.desk.tick().await;
    setup
        .request_quote_from("attacker", request(1_000))
        .await
        .unwrap();
}

#[tokio::test]
async fn the_first_acceptance_takes_the_last_note_and_the_second_may_retry() {
    let setup = setup(false, |_| {}).await;
    {
        let mut state = setup.desk.lock();
        let inventory = state.inventory.as_mut().unwrap();
        inventory.notes.truncate(1);
        inventory
            .balances
            .insert(U256::from(BUY), U256::from(1_000));
    }
    // Both are quoted from the one note.
    let (first, _, first_leg) = setup.quote("first").await;
    let (second, _, second_leg) = setup.quote("second").await;
    setup.desk.wallet.proving.forget_permits(64);
    setup.desk.settler.fail.store(true, Ordering::SeqCst);
    setup.accept("alice", &first, &first_leg).await.unwrap();
    let lost = setup.accept("bob", &second, &second_leg).await.unwrap_err();
    assert_eq!((lost.status, lost.code), (429, "busy"));
    // The quote that lost stays open and holds nothing; its leg holds nothing either.
    {
        let state = setup.desk.lock();
        let open = &state.quotes[&second.quote_id];
        assert!(!open.accepted && open.notes.is_empty());
        assert!(!state.clients.contains_key(b"bob".as_slice()));
    }
    // Once the first trade fails, the note is free and the second acceptance takes it.
    setup.desk.wallet.proving.add_permits(64);
    assert_eq!(
        setup.ended(first.trade_hash).await.state,
        rfq::State::Failed
    );
    setup.desk.settler.fail.store(false, Ordering::SeqCst);
    setup.accept("bob", &second, &second_leg).await.unwrap();
    assert_eq!(
        setup.ended(second.trade_hash).await.state,
        rfq::State::Settled
    );
    let legs = setup.desk.wallet.legs.lock().unwrap();
    assert_eq!(legs[0].notes, legs[1].notes);
}

#[tokio::test]
async fn checking_an_acceptance_reserves_a_concurrent_leg() {
    let setup = setup(false, |cfg| cfg["maxConcurrentLegs"] = json!(1)).await;
    let (first, _, _) = setup.quote("first").await;
    let (second, _, leg) = setup.quote("second").await;
    // The first acceptance has released the desk lock to check the chain.
    setup
        .desk
        .lock()
        .quotes
        .get_mut(&first.quote_id)
        .unwrap()
        .accepted = true;
    let refused = setup.accept("bob", &second, &leg).await.unwrap_err();
    assert_eq!((refused.status, refused.code), (429, "busy"));
    assert!(!setup.desk.lock().quotes[&second.quote_id].accepted);
}
