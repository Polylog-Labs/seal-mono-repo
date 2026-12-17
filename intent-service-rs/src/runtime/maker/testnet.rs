//! The maker a Sepolia relayer runs by itself.
//!
//! `make run` on the test network quotes test USDC against test USDT through the private RFQ
//! routes with no setup. On its first start the relayer creates the maker's key and its `seal`
//! wallet beside the journal, as it creates the solver's key. Whenever the executor holds test
//! USDC or USDT, it moves them to the maker's own address through the engine that signs every
//! executor transaction, and the maker deposits them into its private account as several notes,
//! since an open quote holds whole notes. The maker answers on this relayer's routes once that
//! account holds inventory.
//!
//! Sepolia only: the tokens are worth nothing, so the executor's balance of them can be the
//! maker's inventory. On any other chain an operator hosts a maker with `SEAL_MAKER_CONFIG`.

use super::{Hosted, MakerConfig, SealCli, Turn, default_cli, field_number};
use crate::{
    config::Config,
    crypto,
    domain::rfq::position_word,
    runtime::{
        direct::{Direct, Sponsored, log},
        nonce::Delay,
        solver::Funding,
        treasury::available_memory,
    },
    storage::journal::private_dir,
    transport::{
        api::Api,
        rpc::{Mined, Rpc, number, quantity},
    },
};
use alloy::{
    primitives::{Address, B256, Bytes, U256, utils::format_units},
    signers::local::Secp256k1Signer,
    sol,
    sol_types::SolCall,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    future::Future,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{sync::watch, task::JoinHandle, time};
use zeroize::Zeroizing;

sol! {
    function balanceOf(address owner) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// `SEAL_TESTNET_MAKER=0` in the private environment turns this maker off.
pub const SWITCH: &str = "SEAL_TESTNET_MAKER";
/// Whole tokens held in each idle position and the largest order it can pay.
const TARGET_TOKENS: u64 = 50_000;
/// A maker leg spends at most two notes. Keep a full refill spendable in one trade.
const NOTES: usize = 2;
/// The smallest amount, in whole tokens, worth an executor transfer or a deposit.
const MIN_TOKENS: u64 = 100;
/// Internal price source for the two six-decimal test assets. No external price feed.
pub(super) const PARITY: &str = "sepolia-parity";
/// Free memory `seal` needs to prove a leg. A host with less runs no maker.
const PROOF_MEMORY_BYTES: u64 = 500 << 20;
/// The blocks `seal` asks one log query for, and how often an RPC must answer the first of them.
const HISTORY_PROBE_BLOCKS: u64 = 2_000;
const HISTORY_PROBES: usize = 4;
/// Between checks of the executor's test tokens once the maker runs.
const CHECK_SECONDS: u64 = 600;
/// Between attempts while the maker cannot start or the executor is busy.
const RETRY_SECONDS: u64 = 30;
/// How long an executor transfer or a wallet command may take.
const MINED_SECONDS: u64 = 180;
const WALLET_SECONDS: u64 = 600;

/// One test stablecoin: the token, and the positions that hold it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stable {
    pub symbol: &'static str,
    pub token: Address,
    pub decimals: u8,
    /// The position the maker pays from and deposits into.
    pub idle: U256,
    /// The same token lent on Aave, which the maker also takes.
    pub aave: Option<U256>,
}

impl Stable {
    fn tokens(&self, whole: u64) -> U256 {
        U256::from(whole) * U256::from(10).pow(U256::from(self.decimals))
    }
}

/// What the selected run offers a maker.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub adapter: Address,
    pub from_block: u64,
    /// The run's public RPCs, for when the relayer's own keeps no history.
    pub rpcs: Vec<String>,
    pub stables: [Stable; 2],
}

/// The maker this relayer can run for the selected run, or why it runs none.
pub fn plan(
    config: &Config,
    deployment: &Value,
    switch: Option<&str>,
    own_maker: bool,
) -> std::result::Result<Plan, &'static str> {
    if config.chain_id != 11155111 {
        return Err("not_sepolia");
    }
    if switch == Some("0") {
        return Err("switched_off");
    }
    if own_maker {
        return Err("own_maker_configured");
    }
    let adapter = config.rfq.as_ref().ok_or("no_rfq_adapter")?.adapter;
    let seal = &deployment["sealPool"];
    let positions = seal["positions"].as_array().ok_or("no_stable_pair")?;
    let position = |symbol: &str, mode: &str| {
        positions
            .iter()
            .find(|p| p["symbol"] == symbol && p["mode"] == mode)
    };
    let stable = |symbol: &'static str| {
        let idle = position(symbol, "idle")?;
        let id = |value: &Value| serde_json::from_value::<U256>(value["id"].clone()).ok();
        Some(Stable {
            symbol,
            token: serde_json::from_value(idle["token"].clone()).ok()?,
            decimals: u8::try_from(idle["decimals"].as_u64()?)
                .ok()
                .filter(|d| *d == 6)?,
            idle: id(idle)?,
            aave: position(symbol, "aave").and_then(id),
        })
    };
    let stables = [stable("USDC"), stable("USDT")];
    let [Some(usdc), Some(usdt)] = stables else {
        return Err("no_stable_pair");
    };
    Ok(Plan {
        adapter,
        from_block: seal["fromBlock"]
            .as_u64()
            .or(seal["deploymentBlock"].as_u64())
            .ok_or("no_stable_pair")?,
        rpcs: std::iter::once(&deployment["rpcUrl"])
            .chain(deployment["rpcFallbacks"].as_array().into_iter().flatten())
            .filter_map(|url| url.as_str().map(str::to_owned))
            .collect(),
        stables: [usdc, usdt],
    })
}

/// The pairs quoted, from the taker's side: each stablecoin's idle position for the other's, both
/// ways, and each one's Aave position for the other's idle position. The maker pays from idle
/// inventory only.
fn pairs(plan: &Plan) -> Vec<Value> {
    let [a, b] = &plan.stables;
    let mut pairs = Vec::new();
    for (sell, buy) in [(a, b), (b, a)] {
        pairs.push(
            json!({"sellPosition":position_word(sell.idle),"buyPosition":position_word(buy.idle)}),
        );
    }
    for (sell, buy) in [(a, b), (b, a)] {
        if let Some(aave) = sell.aave {
            pairs.push(
                json!({"sellPosition":position_word(aave),"buyPosition":position_word(buy.idle)}),
            );
        }
    }
    pairs
}

/// The maker's configuration. Idle shares are token units, so a whole token of the first
/// stablecoin is `10^decimals` shares.
fn maker_config(plan: &Plan, directory: &Path, program: &Path, rpc: &str) -> Result<MakerConfig> {
    let [first, _] = &plan.stables;
    let shares_per_token = first.tokens(1);
    let maker: MakerConfig = serde_json::from_value(json!({
        "paper": false,
        "id": "sepolia",
        "rpcUrl": rpc,
        "cli": program,
        "deployment": directory.join("deployment.json"),
        "db": directory.join("wallet.json"),
        "keyFile": directory.join("account.key"),
        // The Sepolia executor sponsors gas. A full-size quote may reserve both notes
        // of its payout position until expiry. Other makers retain their normal rails.
        "spreadBps": 0,
        "minEdgeBps": 0,
        "lastLookBps": 0,
        "rails": {"maxQuotedShareBps": 10_000},
        "minShares": shares_per_token.to_string(),
        "maxShares": (shares_per_token * U256::from(TARGET_TOKENS)).to_string(),
        "quoteValiditySecs": 90,
        "deadlineSecs": 420,
        "pairs": pairs(plan),
        "prices": {"source": PARITY},
    }))?;
    maker.validate()?;
    Ok(maker)
}

/// Split a fresh position in two so smaller orders can coexist. When adding to
/// an existing position, keep the refill in one note.
fn parts(amount: U256, minimum: U256, existing: usize) -> Vec<U256> {
    if amount.is_zero() || minimum.is_zero() {
        return Vec::new();
    }
    if existing > 0 || amount / minimum < U256::from(NOTES) {
        return vec![amount];
    }
    let half = amount / U256::from(2);
    vec![amount - half, half]
}

/// What a refill moves from the executor: up to the target, when both that and what the executor
/// holds are worth a transfer.
fn refill(target: U256, held: U256, loose: U256, executor: U256, minimum: U256) -> U256 {
    let wanted = target.saturating_sub(held).saturating_sub(loose);
    if wanted < minimum || executor < minimum {
        return U256::ZERO;
    }
    wanted.min(executor)
}

/// A 32-byte key kept as hex in a private file, created on first use.
fn key_file(path: &Path) -> Result<Zeroizing<[u8; 32]>> {
    if !path.exists() {
        let text = Zeroizing::new(format!("0x{}\n", hex::encode(crypto::random_key())));
        replace_private(path, text.as_bytes())?;
    }
    let text = Zeroizing::new(fs::read_to_string(path)?);
    Ok(Zeroizing::new(
        crypto::fixed(text.trim()).context("Invalid maker key file")?,
    ))
}

/// Replaces `path` with `bytes`, readable only by this user: written to a file beside it, synced,
/// then renamed over it, so a crash leaves the old file or the new one, never a torn file.
fn replace_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut temporary = path.as_os_str().to_owned();
    temporary.push(".tmp");
    let temporary = PathBuf::from(temporary);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(&temporary, path)?;
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::File::open(parent)?.sync_all()?;
    }
    Ok(())
}

/// A redeployed Sepolia pool starts the maker afresh: its wallet for the old pool, and the
/// recovery words that open it, are set aside beside it, never deleted. Its Ethereum key stays,
/// so the gas it holds keeps paying. The old notes hold only test tokens; the executor refills.
fn set_aside_other_pool(directory: &Path, pool: Address) -> Result<()> {
    let wallet = directory.join("wallet.json");
    let Ok(bytes) = fs::read(&wallet) else {
        return Ok(());
    };
    // A file this check cannot read stays for the wallet itself to refuse.
    let Some(saved) = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|file| file["pool"].as_str().map(str::to_lowercase))
    else {
        return Ok(());
    };
    if saved == pool.to_string().to_lowercase() {
        return Ok(());
    }
    for name in ["wallet.json", "recovery-words.txt"] {
        let path = directory.join(name);
        if path.exists() {
            fs::rename(&path, directory.join(format!("{name}.{saved}.bak")))?;
        }
    }
    fs::File::open(directory)?.sync_all()?;
    log(
        "maker wallet set aside",
        json!({"pool": saved, "directory": directory}),
    );
    Ok(())
}

/// The maker's Ethereum key: it opens the wallet file, deposits and pays its root commitments.
fn account(directory: &Path) -> Result<Address> {
    let key = key_file(&directory.join("account.key"))?;
    Ok(B256::from(*key)
        .to_string()
        .parse::<Secp256k1Signer>()
        .context("Invalid maker key")?
        .address())
}

/// What the relayer hands its maker.
pub struct Host {
    pub config: Config,
    pub rpc: Rpc,
    pub direct: Arc<Direct>,
    pub api: Arc<Api>,
    /// The maker's private directory: its key and its wallet.
    pub directory: PathBuf,
}

struct Ready {
    maker: MakerConfig,
    account: Address,
    wallet: SealCli,
}

impl Host {
    fn report(&self, state: &'static str, details: Value) {
        let mut report = json!({"state": state});
        if let (Some(report), Some(details)) = (report.as_object_mut(), details.as_object()) {
            report.extend(details.clone());
        }
        self.api.health.maker(report);
    }

    async fn call<C: SolCall>(&self, to: Address, call: C) -> Result<C::Return> {
        let head = self.rpc.head(&self.config).await?;
        self.rpc.call(to, call, &head).await
    }

    /// An executor transaction, signed by the relayer's engine at its next nonce and mined.
    async fn sponsored(&self, call: Sponsored) -> Result<B256> {
        let hash = self.direct.sponsor(call).await?;
        match self.rpc.mined(hash, MINED_SECONDS).await {
            Mined::Succeeded(_) => Ok(hash),
            Mined::Reverted(_) => bail!("An executor transfer to the maker reverted"),
            Mined::Unconfirmed => bail!("An executor transfer to the maker is not mined yet"),
        }
    }

    /// The RPC `seal` reads. The wallet's first sync reads the pool's logs from its deployment
    /// block, which a node that prunes history refuses, and a load-balanced endpoint can answer
    /// from such a node only some of the time. So an RPC must answer the sync's first query
    /// `HISTORY_PROBES` times in a row: the relayer's own RPC, else the first of the run's public
    /// ones that does.
    async fn history_rpc(&self, plan: &Plan) -> Result<String> {
        'urls: for url in env::var("SEAL_RPC_URL").ok().iter().chain(&plan.rpcs) {
            let Ok(rpc) = Rpc::at(url.clone()) else {
                continue;
            };
            let Ok(head) = rpc
                .request("eth_blockNumber", json!([]))
                .await
                .and_then(|value| number(&value))
            else {
                continue;
            };
            if head < plan.from_block {
                continue;
            }
            let filter = json!([{
                "address": self.config.pool,
                "fromBlock": format!("{:#x}", plan.from_block),
                "toBlock": format!("{:#x}", head.min(plan.from_block + HISTORY_PROBE_BLOCKS - 1)),
            }]);
            for _ in 0..HISTORY_PROBES {
                if rpc.request("eth_getLogs", filter.clone()).await.is_err() {
                    continue 'urls;
                }
            }
            return Ok(url.clone());
        }
        bail!("No RPC serves the pool's logs from its deployment block")
    }

    /// Everything the maker needs before it holds inventory. Repeatable: each step keeps what an
    /// earlier start made.
    async fn prepare(&self, plan: &Plan) -> Result<Ready> {
        let program = env::var_os("SEAL_CLI")
            .map(PathBuf::from)
            .unwrap_or_else(default_cli);
        ensure!(
            program.is_file(),
            "seal is not built: make run builds it, or set SEAL_CLI to the binary"
        );
        ensure!(
            available_memory().is_none_or(|bytes| bytes >= PROOF_MEMORY_BYTES),
            "This host has too little free memory to prove a trade"
        );
        private_dir(&self.directory)?;
        set_aside_other_pool(&self.directory, self.config.pool)?;
        let account = account(&self.directory)?;
        let deployment = json!({
            "chainId": self.config.chain_id,
            "sealPool": {"pool": self.config.pool, "fromBlock": plan.from_block,
                "rfqAdapter": plan.adapter},
        });
        replace_private(
            &self.directory.join("deployment.json"),
            &serde_json::to_vec_pretty(&deployment)?,
        )?;
        let rpc = self.history_rpc(plan).await?;
        let maker = maker_config(plan, &self.directory, &program, &rpc)?;
        let wallet = SealCli::new(&maker, &rpc)?;
        let run = |args: &[&str]| {
            let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
            let wallet = wallet.clone();
            async move { wallet.run(&args, WALLET_SECONDS, Turn::Whole).await }
        };
        if let Err(error) = run(&["account", "address"]).await {
            ensure!(error.to_string().contains("no account"), error);
            let words = self.directory.join("recovery-words.txt");
            let words = words.to_string_lossy();
            run(&["account", "new", "--words-out", &words])
                .await
                .context("Cannot create the maker's account")?;
            log(
                "maker account created",
                json!({"address":account,"recoveryWords":words,"directory":self.directory}),
            );
        }
        Ok(Ready {
            maker,
            account,
            wallet,
        })
    }

    /// Keeps the maker's address able to pay for its deposits, from the executor, with the
    /// solver's amounts.
    async fn gas(&self, account: Address, minimum: U256) -> Result<()> {
        let funding = Funding::sepolia();
        ensure!(minimum <= funding.target, "Maker funding exceeds target");
        let balance = |account: Address| async move {
            quantity(
                &self
                    .rpc
                    .request("eth_getBalance", json!([account, "pending"]))
                    .await?,
            )
        };
        let held = balance(account).await?;
        if held >= minimum {
            return Ok(());
        }
        let amount = funding.target - held;
        ensure!(
            balance(self.config.executor).await? >= amount + funding.keep,
            "The executor holds too little ETH to pay for the maker's deposits"
        );
        let hash = self
            .sponsored(Sponsored {
                to: account,
                value: amount,
                input: Bytes::new(),
            })
            .await?;
        log(
            "maker_funded",
            json!({"address":account,"amountWei":amount.to_string(),"hash":hash}),
        );
        Ok(())
    }

    /// Moves the executor's test stablecoins to the maker and deposits them. Returns what the
    /// maker's account holds of each, in tokens, or `None` when nothing had to move and the
    /// wallet was not read.
    async fn fund(
        &self,
        plan: &Plan,
        ready: &Ready,
        before_quoting: bool,
    ) -> Result<Option<[U256; 2]>> {
        let account = ready.account;
        let mut balances = Vec::new();
        for stable in &plan.stables {
            let loose = self
                .call(stable.token, balanceOfCall { owner: account })
                .await?;
            let executor = self
                .call(
                    stable.token,
                    balanceOfCall {
                        owner: self.config.executor,
                    },
                )
                .await?;
            balances.push((loose, executor));
        }
        let minimum = |stable: &Stable| stable.tokens(MIN_TOKENS);
        let idle = plan
            .stables
            .iter()
            .zip(&balances)
            .all(|(stable, (loose, executor))| {
                *loose < minimum(stable) && *executor < minimum(stable)
            });
        if idle && !before_quoting {
            return Ok(None);
        }
        // A read a leg interrupts is tried again on the next pass.
        let wallet = ready
            .wallet
            .run(&["balance".into()], WALLET_SECONDS, Turn::Refresh)
            .await?;
        let rows = wallet["balances"]
            .as_array()
            .context("seal returned no balances")?;
        let mut held = [U256::ZERO; 2];
        for (index, (stable, (loose, executor))) in plan.stables.iter().zip(balances).enumerate() {
            for row in rows {
                let position = field_number(&row["position"], "id")?;
                // Only idle notes can pay a quote. Received Aave shares cannot fund a refill.
                if position == stable.idle {
                    held[index] += field_number(row, "assets")?;
                }
            }
            let mut loose = loose;
            let moved = refill(
                stable.tokens(TARGET_TOKENS),
                held[index],
                loose,
                executor,
                minimum(stable),
            );
            if !moved.is_zero() {
                let input = transferCall {
                    to: account,
                    amount: moved,
                }
                .abi_encode();
                let hash = self
                    .sponsored(Sponsored {
                        to: stable.token,
                        value: U256::ZERO,
                        input: input.into(),
                    })
                    .await?;
                loose += moved;
                log(
                    "maker_inventory_moved",
                    json!({"token":stable.symbol,"amount":moved.to_string(),"from":self.config.executor,
                        "to":account,"hash":hash}),
                );
            }
            let mut existing = 0;
            let mut reserved = false;
            for note in wallet["notes"]
                .as_array()
                .context("seal returned no notes")?
            {
                if field_number(note, "position")? == stable.idle {
                    existing += 1;
                    reserved |= note["reserved"] != false;
                }
            }
            // Before hosting the desk, combine the previous release's five notes if
            // needed. Never consolidate while the desk may have an open quote.
            let depositing = loose >= minimum(stable);
            if before_quoting && !reserved && existing + usize::from(depositing) > NOTES {
                // The CLI may commit a root before proving. Its consolidation gas
                // limit at the fee cap can exceed the normal deposit funding floor.
                self.gas(account, Funding::sepolia().target).await?;
                let position = position_word(stable.idle).to_string();
                let sent = ready
                    .wallet
                    .run(
                        &["consolidate".into(), position, "--execute".into()],
                        WALLET_SECONDS,
                        Turn::Whole,
                    )
                    .await?;
                log(
                    "maker_inventory_consolidated",
                    json!({"token":stable.symbol, "hash":sent["txHash"]}),
                );
            }
            if !depositing {
                continue;
            }
            for part in parts(loose, minimum(stable), existing) {
                self.gas(account, Funding::sepolia().floor).await?;
                let position = position_word(stable.idle).to_string();
                let amount = part.to_string();
                let review = ready
                    .wallet
                    .run(
                        &["deposit".into(), position.clone(), amount.clone()],
                        WALLET_SECONDS,
                        Turn::Whole,
                    )
                    .await?;
                let minimum = review["review"]["minShares"]
                    .as_str()
                    .context("seal reviewed no deposit")?
                    .to_owned();
                let sent = ready
                    .wallet
                    .run(
                        &[
                            "deposit".into(),
                            position,
                            amount,
                            "--min-shares".into(),
                            minimum,
                            "--execute".into(),
                        ],
                        WALLET_SECONDS,
                        Turn::Whole,
                    )
                    .await?;
                held[index] += part;
                log(
                    "maker_inventory_deposited",
                    json!({"token":stable.symbol,"amount":part.to_string(),"hash":sent["txHash"]}),
                );
            }
        }
        Ok(Some(held))
    }
}

fn amounts(plan: &Plan, held: &[U256; 2]) -> Value {
    let mut inventory = serde_json::Map::new();
    for (stable, held) in plan.stables.iter().zip(held) {
        inventory.insert(
            stable.symbol.into(),
            json!(format_units(*held, stable.decimals).unwrap_or_default()),
        );
    }
    inventory.into()
}

/// Starts the relayer's own maker when the selected run offers one. A maker that cannot start
/// leaves the relayer running and says why in the log and in `/relay/health`.
pub fn start(
    host: Host,
    deployment: &Value,
    stop: impl Future<Output = ()> + Send + 'static,
) -> Option<JoinHandle<()>> {
    let switch = env::var(SWITCH).ok();
    let own = env::var_os("SEAL_MAKER_CONFIG").is_some();
    let plan = match plan(&host.config, deployment, switch.as_deref(), own) {
        Ok(plan) => plan,
        Err(reason) => {
            if host.config.chain_id == 11155111 && !own {
                host.report("off", json!({ "reason": reason }));
            }
            return None;
        }
    };
    Some(tokio::spawn(async move {
        tokio::select! {
            () = stop => {}
            () = run(&host, &plan) => {}
        }
    }))
}

/// The reason last logged, so one that repeats is said once, and the details `/relay/health`
/// shows.
#[derive(Default)]
struct Notes {
    said: String,
    details: Value,
}

impl Notes {
    /// Why the maker is not quoting. `/relay/health` says so unless it still quotes.
    fn unavailable(
        &mut self,
        host: &Host,
        stage: &'static str,
        error: &anyhow::Error,
        quoting: bool,
    ) {
        let reason: String = format!("{error:#}").chars().take(300).collect();
        if !quoting {
            host.report("unavailable", json!({"stage":stage,"reason":reason}));
        }
        if self.said != reason {
            log(
                "maker unavailable",
                json!({"stage":stage,"reason":reason,"retrySeconds":RETRY_SECONDS}),
            );
            self.said = reason;
        }
    }
}

/// A leg has the wallet, or the executor has a transaction unmined: tried again, and no fault.
fn waits(error: &anyhow::Error) -> bool {
    error.is::<super::StoppedForLeg>()
        || error
            .downcast_ref::<Delay>()
            .is_some_and(|delay| delay.0 == "executor_busy")
}

/// Both halves run in this one task, so stopping it stops the maker and any `seal` it runs.
async fn run(host: &Host, plan: &Plan) {
    host.report("starting", json!({}));
    let notes = Mutex::new(Notes::default());
    let (ready, desk) = loop {
        let prepared = async {
            let ready = host.prepare(plan).await?;
            let desk = super::host_config(
                ready.maker.clone(),
                &host.config,
                &host.rpc,
                Some(host.direct.clone()),
            )?;
            Ok::<_, anyhow::Error>((ready, desk))
        };
        match prepared.await {
            Ok(prepared) => break prepared,
            Err(error) => notes
                .lock()
                .expect("notes")
                .unavailable(host, "setup", &error, false),
        }
        time::sleep(Duration::from_secs(RETRY_SECONDS)).await;
    };
    notes.lock().expect("notes").details = json!({"address":ready.account});
    let (stocked, has_stock) = watch::channel(false);
    let quoting = AtomicBool::new(false);
    tokio::join!(
        keep_stocked(host, plan, &ready, &notes, &stocked, &quoting),
        keep_quoting(host, plan, desk, &notes, has_stock, &quoting),
    );
}

/// Refills the maker's account from the executor, and says what it holds.
async fn keep_stocked(
    host: &Host,
    plan: &Plan,
    ready: &Ready,
    notes: &Mutex<Notes>,
    stocked: &watch::Sender<bool>,
    quoting: &AtomicBool,
) {
    loop {
        let running = quoting.load(Ordering::Relaxed);
        let funded = host.fund(plan, ready, !running).await;
        {
            let mut notes_now = notes.lock().expect("notes");
            if let Ok(Some(held)) = &funded {
                notes_now.details["inventory"] = amounts(plan, held);
                stocked.send_replace(held.iter().any(|held| !held.is_zero()));
            }
            let details = notes_now.details.clone();
            match &funded {
                Err(error) if !waits(error) => {
                    notes_now.unavailable(host, "inventory", error, running)
                }
                Err(_) => {}
                Ok(_) if running => {}
                Ok(_) if !*stocked.borrow() => {
                    let mut details = details;
                    details["executor"] = json!(host.config.executor);
                    host.report("waiting_for_inventory", details.clone());
                    if notes_now.said != "waiting_for_inventory" {
                        details["action"] = json!(
                            "Send test USDC or USDT to the executor. The relayer moves them to the maker, which deposits them and starts quoting."
                        );
                        log("maker waiting for inventory", details);
                        notes_now.said = "waiting_for_inventory".into();
                    }
                }
                Ok(_) => {}
            }
        }
        // Checked often until the maker quotes, so inventory sent to the executor is found soon.
        let wait = if funded.is_ok() && running {
            CHECK_SECONDS
        } else {
            RETRY_SECONDS
        };
        time::sleep(Duration::from_secs(wait)).await;
    }
}

/// Hosts the maker on this relayer's routes once its account holds inventory.
async fn keep_quoting(
    host: &Host,
    plan: &Plan,
    desk: Arc<Hosted>,
    notes: &Mutex<Notes>,
    mut has_stock: watch::Receiver<bool>,
    quoting: &AtomicBool,
) {
    if has_stock.wait_for(|stocked| *stocked).await.is_err() {
        return;
    }
    let details = notes.lock().expect("notes").details.clone();
    log("maker starting", details);
    quoting.store(true, Ordering::Relaxed);
    let _ = host.api.rfq.set(desk.clone());
    super::run(
        desk.clone(),
        |status| {
            let mut report = status;
            if let Some(report) = report.as_object_mut() {
                let details = notes.lock().expect("notes").details.clone();
                if let Some(details) = details.as_object() {
                    report.extend(details.clone());
                }
                // Fills change the wallet between funding checks. Use the same
                // idle balances the desk uses for quotes, including an empty side.
                if let Some(inventory) = &desk.lock().inventory {
                    let idle = plan.stables.each_ref().map(|stable| {
                        inventory
                            .balances
                            .get(&stable.idle)
                            .copied()
                            .unwrap_or_default()
                    });
                    report.insert("inventory".into(), amounts(plan, &idle));
                }
            }
            host.api.health.maker(report);
        },
        None,
        std::future::pending::<()>(),
    )
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn deployment() -> Value {
        let id = |byte: u8| {
            format!(
                "0x{}",
                hex::encode([[0u8; 31].as_slice(), &[byte]].concat())
            )
        };
        json!({
            "deploymentId": "positions-test",
            "rpcUrl": "https://rpc.example",
            "rpcFallbacks": ["https://other.example"],
            "sealPool": {
                "fromBlock": 100,
                "positions": [
                    {"id":id(0xc1),"token":"0x00000000000000000000000000000000000000c1","symbol":"USDC","decimals":6,"mode":"idle"},
                    {"id":format!("0x{}01{}c1", "0".repeat(22), "0".repeat(38)),"token":"0x00000000000000000000000000000000000000c1","symbol":"USDC","decimals":6,"mode":"aave"},
                    {"id":id(0xc2),"token":"0x00000000000000000000000000000000000000c2","symbol":"USDT","decimals":6,"mode":"idle"},
                    {"id":id(0xc3),"token":"0x00000000000000000000000000000000000000c3","symbol":"WETH","decimals":18,"mode":"idle"},
                ],
            },
        })
    }

    fn sepolia() -> Config {
        let mut config = crate::tests::support::config();
        config.chain_id = 11155111;
        config.rfq = Some(
            serde_json::from_value(json!({"adapter":"0x00000000000000000000000000000000000000f1"}))
                .unwrap(),
        );
        config
    }

    #[test]
    fn a_sepolia_run_with_both_stablecoins_gets_a_maker() {
        let plan = plan(&sepolia(), &deployment(), None, false).unwrap();
        let [usdc, usdt] = &plan.stables;
        assert_eq!(usdc.symbol, "USDC");
        assert_eq!(usdt.symbol, "USDT");
        assert_eq!(usdc.idle, U256::from(0xc1));
        assert_eq!(usdc.aave, Some(U256::from(0xc1) | (U256::from(1) << 160)));
        assert!(usdt.aave.is_none());
        assert_eq!(plan.from_block, 100);
        assert_eq!(plan.rpcs, ["https://rpc.example", "https://other.example"]);
        // Both ways between the idle positions, and the one Aave position into the other's idle.
        assert_eq!(pairs(&plan).len(), 3);
    }

    #[test]
    fn no_maker_off_sepolia_when_switched_off_or_without_the_pair() {
        let mut mainnet = sepolia();
        mainnet.chain_id = 1;
        assert_eq!(
            plan(&mainnet, &deployment(), None, false),
            Err("not_sepolia")
        );
        assert_eq!(
            plan(&sepolia(), &deployment(), Some("0"), false),
            Err("switched_off")
        );
        assert_eq!(
            plan(&sepolia(), &deployment(), None, true),
            Err("own_maker_configured")
        );
        let mut no_rfq = sepolia();
        no_rfq.rfq = None;
        assert_eq!(
            plan(&no_rfq, &deployment(), None, false),
            Err("no_rfq_adapter")
        );
        let mut one = deployment();
        one["sealPool"]["positions"]
            .as_array_mut()
            .unwrap()
            .retain(|p| p["symbol"] != "USDT");
        assert_eq!(plan(&sepolia(), &one, None, false), Err("no_stable_pair"));
        // A deployment without sealPool offers no maker.
        let missing_pool = json!({"unknownPool": deployment()["sealPool"].clone()});
        assert_eq!(
            plan(&sepolia(), &missing_pool, None, false),
            Err("no_stable_pair")
        );
    }

    #[test]
    fn the_generated_configuration_is_a_valid_live_maker() {
        let plan = plan(&sepolia(), &deployment(), None, false).unwrap();
        let maker = maker_config(
            &plan,
            Path::new("/state/maker"),
            Path::new("/bin/seal"),
            "https://rpc.example",
        )
        .unwrap();
        assert!(!maker.paper);
        assert_eq!(maker.min_shares, "1000000");
        assert_eq!(maker.max_shares, "50000000000");
        assert_eq!(maker.prices.source, PARITY);
        assert_eq!(
            (maker.spread_bps, maker.min_edge_bps, maker.last_look_bps),
            (0, 0, 0)
        );
        assert_eq!(maker.rails.max_quoted_share_bps, 10_000);
        assert!(maker.gas.is_none());
        assert_eq!(
            maker.db.as_deref(),
            Some(Path::new("/state/maker/wallet.json"))
        );
        assert_eq!(
            maker.key_file.as_deref(),
            Some(Path::new("/state/maker/account.key"))
        );
        assert_eq!(maker.pairs[0].sell_position, U256::from(0xc1));
        assert_eq!(maker.pairs[0].buy_position, U256::from(0xc2));
        assert_eq!(maker.pair_max_shares(plan.stables[0].idle), None);
        assert_eq!(
            maker.pair_max_shares(plan.stables[0].aave.unwrap()),
            Some(U256::from(50_000_000_000_000_000u64))
        );
    }

    #[test]
    fn a_full_order_fits_two_notes_even_after_a_partial_refill() {
        let token = U256::from(1_000_000u64);
        let minimum = token * U256::from(MIN_TOKENS);
        let full = parts(token * U256::from(TARGET_TOKENS), minimum, 0);
        assert_eq!(full, vec![token * U256::from(25_000u64); 2]);
        let remainder = token * U256::from(40_000);
        assert_eq!(parts(remainder, minimum, 1), vec![remainder]);
        let odd = token * U256::from(250u64) + U256::from(1);
        let small = parts(odd, minimum, 0);
        assert_eq!(small.len(), 2);
        assert_eq!(small.iter().copied().sum::<U256>(), odd);
        assert_eq!(parts(minimum, minimum, 0), vec![minimum]);
        assert!(parts(U256::ZERO, minimum, 0).is_empty());
    }

    #[test]
    fn parity_requires_two_six_decimal_test_tokens() {
        let mut run = deployment();
        run["sealPool"]["positions"][2]["decimals"] = json!(18);
        assert_eq!(plan(&sepolia(), &run, None, false), Err("no_stable_pair"));
    }

    #[test]
    fn the_executor_refills_up_to_the_target_only() {
        let token = |whole: u64| U256::from(whole) * U256::from(1_000_000u64);
        let (target, minimum) = (token(TARGET_TOKENS), token(100));
        assert_eq!(
            refill(target, token(10_000), U256::ZERO, token(50_015), minimum),
            token(40_000)
        );
        assert_eq!(
            refill(target, U256::ZERO, U256::ZERO, token(55_000), minimum),
            target
        );
        assert_eq!(
            refill(target, U256::ZERO, U256::ZERO, token(4_000), minimum),
            token(4_000)
        );
        assert_eq!(
            refill(target, token(46_000), token(1_000), token(55_000), minimum),
            token(3_000)
        );
        assert_eq!(
            refill(target, token(49_950), U256::ZERO, token(55_000), minimum),
            U256::ZERO
        );
        assert_eq!(
            refill(target, U256::ZERO, U256::ZERO, token(6), minimum),
            U256::ZERO
        );
        assert_eq!(
            refill(target, token(52_000), U256::ZERO, token(55_000), minimum),
            U256::ZERO
        );
    }

    #[test]
    fn a_wallet_for_another_pool_is_set_aside_and_the_key_kept() {
        let directory =
            env::temp_dir().join(format!("seal-maker-{}", hex::encode(crypto::random_key())));
        fs::create_dir(&directory).unwrap();
        let key = account(&directory).unwrap();
        let old = Address::repeat_byte(1);
        let new = Address::repeat_byte(2);
        let wallet = json!({"format":"seal-cli-wallet","pool":old.to_string().to_lowercase()});
        fs::write(directory.join("wallet.json"), wallet.to_string()).unwrap();
        fs::write(directory.join("recovery-words.txt"), "words").unwrap();
        set_aside_other_pool(&directory, old).unwrap();
        assert!(directory.join("wallet.json").exists());
        set_aside_other_pool(&directory, new).unwrap();
        assert!(!directory.join("wallet.json").exists());
        assert!(!directory.join("recovery-words.txt").exists());
        let saved = old.to_string().to_lowercase();
        assert_eq!(
            fs::read_to_string(directory.join(format!("wallet.json.{saved}.bak"))).unwrap(),
            wallet.to_string()
        );
        assert!(
            directory
                .join(format!("recovery-words.txt.{saved}.bak"))
                .exists()
        );
        assert_eq!(account(&directory).unwrap(), key);
        fs::write(directory.join("wallet.json"), "not json").unwrap();
        set_aside_other_pool(&directory, new).unwrap();
        assert!(directory.join("wallet.json").exists());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn the_key_is_created_once_and_kept_private() {
        let directory =
            env::temp_dir().join(format!("seal-maker-{}", hex::encode(crypto::random_key())));
        fs::create_dir(&directory).unwrap();
        assert_eq!(account(&directory).unwrap(), account(&directory).unwrap());
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(directory.join("account.key"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0);
        fs::remove_dir_all(directory).unwrap();
    }
}
