//! Costs, recovery and receipt checks for converting the executor's earned fees.
use super::*;
use crate::transport::rpc::number;
use alloy::sol_types::SolEvent;
use serde::{Deserialize, Serialize};

alloy::sol! {
    event Payout(uint256 indexed positionId, uint256 shares, uint256 assets, address recipient, address relayer, uint256 fee);
}

type Check<T> = std::result::Result<T, &'static str>;

/// Kept in the fee account's directory.
const OPEN_CLAIMS: &str = "open-claims.json";

/// Claims whose payouts may not be credited yet, saved before `seal` can send one. The relayer
/// may stop, or `seal` time out, between a withdrawal and its credit.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenClaims {
    /// The first block that can hold one of them.
    from_block: u64,
    /// When the latest of them started.
    started_at: u64,
}

impl OpenClaims {
    fn read(path: &Path) -> Result<Option<Self>> {
        match fs::read(path) {
            Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// Adds a claim starting now, after block `head`, and keeps an earlier one's first block.
    fn add(path: &Path, head: u64, time: u64) -> Result<()> {
        let open = Self {
            from_block: Self::read(path)?.map_or(head, |open| open.from_block.min(head)),
            started_at: time,
        };
        let temporary = path.with_extension("tmp");
        let _ = fs::remove_file(&temporary);
        crate::storage::journal::private_write(&temporary, &serde_json::to_vec(&open)?)?;
        fs::rename(&temporary, path)?;
        Ok(())
    }

    /// The finalized payouts of these claims, and whether no other can follow: the reserve has
    /// nothing in flight, and a `seal` that outlived its relayer has had its time to send.
    async fn payouts(
        self,
        rpc: &Rpc,
        config: &Config,
        reserve: Address,
        time: u64,
    ) -> Result<(BTreeMap<B256, Credit>, bool)> {
        let count = |tag: &'static str| async move {
            number(
                &rpc.request("eth_getTransactionCount", json!([reserve, tag]))
                    .await?,
            )
        };
        // Counted before the block is read, so every transaction counted is in the range.
        let settled = count("finalized").await?;
        let block = rpc
            .request("eth_getBlockByNumber", json!(["finalized", false]))
            .await?;
        let paid = paid_claims(
            rpc,
            config,
            reserve,
            self.from_block,
            number(&block["number"])?,
        )
        .await?;
        let done = count("pending").await? <= settled
            && time > self.started_at.saturating_add(CLAIM_SECONDS);
        Ok((paid, done))
    }
}

/// Keep at least 80% of a swap's minimum proceeds after estimated transaction costs.
fn worthwhile(minimum: U256, cost: U256) -> bool {
    !minimum.is_zero() && cost <= minimum / U256::from(5)
}

impl Treasury {
    /// The L1 data component on Base has a fixed term per transaction. Charge
    /// approvals separately even when several are needed for a single swap.
    async fn cost(&self, head: &Head, gas: u64, bytes: u64) -> Check<U256> {
        let (execution, l1, operator) = self
            .rpc
            .costs(&self.context.config, head, gas, bytes)
            .await
            .map_err(|_| "gas_unavailable")?;
        Ok(execution.saturating_add(l1).saturating_add(operator))
    }

    pub(super) async fn check_swap_budget(
        &self,
        head: &Head,
        snapshot: &Snapshot,
        batch: &treasury::Batch,
        bytes: usize,
    ) -> Check<()> {
        let gas = batch.swap_gas(&self.context.policy);
        let mut cost = self.cost(head, gas, bytes as u64 + 256).await?;
        if !batch.approvals.is_empty() {
            let approval = self.cost(head, treasury::APPROVE_GAS, 324).await?;
            cost = cost.saturating_add(approval.saturating_mul(U256::from(batch.approvals.len())));
        }
        if !worthwhile(batch.min_total, cost) {
            return Err("swap_cost");
        }
        let cap = uint(&self.context.config.daily_budget_wei)
            .map_err(|_| "daily_budget")?
            .saturating_mul(U256::from(self.context.policy.max_budget_share_bps))
            / U256::from(10_000);
        // The executor reserves up to three times the current fee cap for a sponsored call.
        let reserve = cost.saturating_mul(U256::from(3));
        if reserve > snapshot.executor {
            return Err("insufficient_balance");
        }
        if self.context.direct.load().spent_wei.saturating_add(reserve) > cap {
            return Err("daily_budget");
        }
        Ok(())
    }

    /// A timeout never releases a token reservation. On restart, resolve it from the
    /// original hash. Missing receipts with a finalized later nonce retire the debit
    /// conservatively. Only a confirmed revert restores a credit.
    pub(super) async fn reconcile(&self, swap: &Swap) -> Result<()> {
        let receipt = self
            .rpc
            .request("eth_getTransactionReceipt", json!([swap.hash]))
            .await?;
        let executor = self.context.config.executor;
        if receipt.is_null() {
            let nonce = self
                .rpc
                .request("eth_getTransactionCount", json!([executor, "finalized"]))
                .await?;
            if number(&nonce)? <= swap.nonce {
                return Err(Delay("swap_pending").into());
            }
            self.context.direct.resolve_swap(swap.hash, false).await?;
            return Ok(());
        }
        let hash = serde_json::from_value::<B256>(receipt["transactionHash"].clone())?;
        let sender = serde_json::from_value::<Address>(receipt["from"].clone())?;
        let target = serde_json::from_value::<Address>(receipt["to"].clone())?;
        anyhow::ensure!(
            hash == swap.hash && sender == executor && target == self.context.policy.router,
            "Wrong fee swap receipt"
        );
        let status = number(&receipt["status"])?;
        anyhow::ensure!(status <= 1, "Invalid fee swap receipt");
        if status == 0 {
            let confirmed = self
                .rpc
                .request("eth_getBlockByNumber", json!(["finalized", false]))
                .await?;
            if number(&confirmed["number"])? < number(&receipt["blockNumber"])? {
                return Err(Delay("swap_pending").into());
            }
        }
        self.context.direct.resolve_swap(hash, status == 0).await
    }

    /// A fee account combines at most eight notes into one until two or fewer remain, then
    /// withdraws. What the next transaction costs, what all of them cost with their L1 data and
    /// operator charges, and how many there are.
    async fn claim_cost(&self, notes: u64, head: &Head) -> Check<(U256, U256, u64)> {
        let config = &self.context.config;
        let consolidations = notes.saturating_sub(2).div_ceil(7);
        let gas = config.claim_gas().0;
        let withdrawal = config
            .action_gas
            .get("withdraw")
            .copied()
            .unwrap_or(config.fee_claim_gas);
        let withdrawal = self.cost(head, withdrawal, config.unsigned_bytes).await?;
        if consolidations == 0 {
            return Ok((withdrawal, withdrawal, 1));
        }
        let step = self.cost(head, gas, config.unsigned_bytes).await?;
        let total = step
            .saturating_mul(U256::from(consolidations))
            .saturating_add(withdrawal);
        Ok((step, total, consolidations + 1))
    }

    /// Only the dedicated reserve can submit fee-account withdrawals. Top it up only for a claim
    /// worth all its remaining transactions, and only with what the next one needs: a position of
    /// many notes costs more in total than the reserve's small chain-specific ceiling.
    async fn prepare_claim(&self, head: &Head, value_usd: U256, notes: u64) -> Check<bool> {
        let Some(wallet) = self.context.policy.gas_wallet else {
            return Ok(true);
        };
        let config = &self.context.config;
        self.gate()?;
        let reserve = self.context.reserve.as_ref().ok_or("no_reserve")?.address();
        let eth_usd = self
            .rpc
            .price(&config.native_usd, head)
            .await
            .map_err(|_| "eth_price_unavailable")?;
        let (next, cost, steps) = self.claim_cost(notes, head).await?;
        let available = self.balance(reserve).await.map_err(|_| "unavailable")?;
        let required = next.saturating_mul(U256::from(2));
        let top_up = required.saturating_sub(available);
        let transfer_cost = if top_up.is_zero() {
            U256::ZERO
        } else {
            self.cost(head, treasury::TRANSFER_GAS, 256).await?
        };
        let total = cost.saturating_add(transfer_cost.saturating_mul(U256::from(steps)));
        let cost_usd = treasury::usd(total, 18, eth_usd).map_err(|_| "invalid")?;
        if !worthwhile(value_usd, cost_usd) {
            return Ok(false);
        }
        if !top_up.is_zero() {
            let balance = self
                .balance(config.executor)
                .await
                .map_err(|_| "unavailable")?;
            let floor = wallet
                .wei(wallet.floor_usd, eth_usd)
                .map_err(|_| "invalid")?
                / U256::from(4);
            if required
                > wallet
                    .wei(wallet.reserve_usd, eth_usd)
                    .map_err(|_| "invalid")?
                || balance
                    < floor
                        .saturating_add(top_up)
                        .saturating_add(transfer_cost.saturating_mul(U256::from(3)))
            {
                return Err("reserve_empty");
            }
            let hash = self
                .context
                .direct
                .sponsor(Sponsored {
                    to: reserve,
                    value: top_up,
                    input: Bytes::new(),
                })
                .await
                .map_err(|_| "reserve_funding")?;
            self.receipt(hash).await?;
        }
        Ok(true)
    }

    /// Claims one position, a transaction at a time, each at a fresh gas price and with the
    /// reserve funded for it alone. A claim that stops halfway goes on from the notes it left.
    /// The number of transactions, none when the position is not worth their cost.
    pub(super) async fn claim_position(
        &mut self,
        cli: &Cli,
        position: U256,
        value_usd: U256,
        mut notes: u64,
    ) -> Check<usize> {
        let config = self.context.config.clone();
        let ceiling = uint(&self.context.policy.max_fee_per_gas_wei).map_err(|_| "invalid")?;
        let id = format!("{:#x}", B256::from(position));
        let mut done = 0;
        loop {
            let head = self.rpc.head(&config).await.map_err(|_| "unavailable")?;
            if head.max_fee > ceiling {
                return Err("gas_price");
            }
            if !self.prepare_claim(&head, value_usd, notes).await? {
                return Ok(done);
            }
            if notes > 2 {
                if let Err(error) = cli
                    .run(&["consolidate", &id, "--execute"], CLAIM_SECONDS)
                    .await
                {
                    self.claim_failed(&[position], "consolidate", error);
                    return Err("claim_failed");
                }
                // Up to eight notes became one.
                notes -= notes.min(8) - 1;
                done += 1;
                continue;
            }
            OpenClaims::add(&cli.directory.join(OPEN_CLAIMS), head.number, now())
                .map_err(|_| "no_state_directory")?;
            let recipient = format!("{:#x}", config.executor);
            let args = [
                "fees",
                "claim",
                "--recipient",
                &recipient,
                "--position",
                &id,
            ];
            let result = match cli.run(&args, CLAIM_SECONDS).await {
                Ok(result) => result,
                Err(error) => {
                    self.claim_failed(&[position], "claim", error);
                    return Err("claim_failed");
                }
            };
            self.record_claims(&result, position).await?;
            self.claim_at = now();
            self.said.remove("ClaimFeeNotes");
            self.acted(
                "fee_notes_claimed",
                json!({"positions":[id],"recipient":config.executor,"claims":result["claims"]}),
            );
            return Ok(done + 1);
        }
    }

    /// Credits the payouts of claims that were interrupted before their credit. A payout already
    /// credited is not credited again (`Data::credit`).
    pub(super) async fn recover_claims(&self) -> Result<()> {
        let Some(reserve) = self
            .context
            .reserve
            .as_ref()
            .filter(|_| self.context.policy.gas_wallet.is_some())
        else {
            return Ok(());
        };
        let path = self
            .context
            .journal
            .with_file_name(FEE_ACCOUNT)
            .join(OPEN_CLAIMS);
        let Some(open) = OpenClaims::read(&path)? else {
            return Ok(());
        };
        let (paid, done) = open
            .payouts(&self.rpc, &self.context.config, reserve.address(), now())
            .await?;
        for (hash, credit) in paid {
            self.context.direct.credit(hash, credit).await?;
        }
        if done {
            fs::remove_file(&path)?;
        }
        Ok(())
    }

    async fn record_claims(&self, result: &Value, position: U256) -> Check<()> {
        let reserve = self.context.reserve.as_ref().ok_or("no_reserve")?.address();
        let config = &self.context.config;
        for item in result["claims"].as_array().ok_or("claim_receipt")? {
            let id = item["position"]
                .as_str()
                .and_then(|v| v.parse().ok())
                .ok_or("claim_receipt")?;
            if id != position {
                return Err("claim_receipt");
            }
            let token = config
                .positions
                .iter()
                .find(|p| p.id() == id)
                .ok_or("claim_receipt")?
                .token;
            if token.is_zero() {
                continue;
            }
            let hash: B256 =
                serde_json::from_value(item["txHash"].clone()).map_err(|_| "claim_receipt")?;
            let receipt = self.receipt(hash).await?;
            let amount = claimed_amount(&receipt, hash, config.pool, reserve, config.executor, id)
                .ok_or("claim_receipt")?;
            if let Some(credit) = Credit::new(config, token, amount) {
                self.context
                    .direct
                    .credit(hash, credit)
                    .await
                    .map_err(|_| "journal_unavailable")?;
            }
        }
        Ok(())
    }
}

/// The credits of every payout the pool made to the executor in a transaction the reserve sent,
/// by transaction, over blocks `from` to `to`. Anyone can pay the executor from a note, so each
/// receipt is checked as `record_claims` checks its own.
async fn paid_claims(
    rpc: &Rpc,
    config: &Config,
    reserve: Address,
    from: u64,
    to: u64,
) -> Result<BTreeMap<B256, Credit>> {
    let filter = json!({"address": config.pool, "topics": [Payout::SIGNATURE_HASH]});
    let mut paid = BTreeMap::new();
    for log in rpc.logs(&filter, from, to).await? {
        let Some(event) = payout(&log, config.pool, config.executor) else {
            continue;
        };
        let Some(position) = config.positions.iter().find(|p| p.id() == event.positionId) else {
            continue;
        };
        let hash = serde_json::from_value::<B256>(log["transactionHash"].clone())?;
        let receipt = rpc
            .request("eth_getTransactionReceipt", json!([hash]))
            .await?;
        anyhow::ensure!(!receipt.is_null(), "Missing claim receipt");
        if let Some(credit) = claimed_amount(
            &receipt,
            hash,
            config.pool,
            reserve,
            config.executor,
            event.positionId,
        )
        .and_then(|amount| Credit::new(config, position.token, amount))
        {
            paid.insert(hash, credit);
        }
    }
    Ok(paid)
}

/// The pool's payout to the executor that `log` records, if it is one.
fn payout(log: &Value, pool: Address, executor: Address) -> Option<Payout> {
    if serde_json::from_value::<Address>(log["address"].clone()).ok()? != pool
        || log["removed"] == true
    {
        return None;
    }
    let topics = serde_json::from_value::<Vec<B256>>(log["topics"].clone()).ok()?;
    let data = crate::crypto::decode(log["data"].as_str()?).ok()?;
    Payout::decode_raw_log(topics, &data)
        .ok()
        .filter(|event| event.recipient == executor)
}

/// Value the pool actually paid on this fee-account withdrawal, including Aave's
/// share conversion. An estimate or an unrelated wallet transfer cannot be credited.
fn claimed_amount(
    receipt: &Value,
    hash: B256,
    pool: Address,
    reserve: Address,
    executor: Address,
    id: U256,
) -> Option<U256> {
    if serde_json::from_value::<B256>(receipt["transactionHash"].clone()).ok()? != hash
        || serde_json::from_value::<Address>(receipt["from"].clone()).ok()? != reserve
        || serde_json::from_value::<Address>(receipt["to"].clone()).ok()? != pool
        || number(&receipt["status"]).ok()? != 1
    {
        return None;
    }
    receipt["logs"].as_array()?.iter().find_map(|log| {
        let event = payout(log, pool, executor).filter(|event| event.positionId == id)?;
        event.assets.checked_sub(event.fee)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy::sol_types::SolValue;

    #[test]
    fn fee_claim_credits_the_paid_assets_after_conversion_and_fees() {
        let hash = B256::repeat_byte(7);
        let (pool, reserve, executor) = (
            Address::with_last_byte(1),
            Address::with_last_byte(2),
            Address::with_last_byte(3),
        );
        let id = U256::from(8);
        let payout = |recipient: Address, fee: u64| {
            let fields = (
                U256::from(500),
                U256::from(550),
                recipient,
                Address::ZERO,
                U256::from(fee),
            );
            json!({"address":pool,"topics":[Payout::SIGNATURE_HASH,B256::from(id)],
                   "data":Bytes::from(fields.abi_encode())})
        };
        let mut receipt = json!({
            "transactionHash":hash, "from":reserve, "to":pool, "status":"0x1",
            "logs":[payout(reserve,0),payout(executor,5)]
        });
        let paid = |value: &Value| claimed_amount(value, hash, pool, reserve, executor, id);
        assert_eq!(paid(&receipt), Some(U256::from(545)));
        for (field, value) in [
            ("from", json!(executor)),
            ("to", json!(reserve)),
            ("status", json!("0x0")),
            ("transactionHash", json!(B256::ZERO)),
        ] {
            let mut changed = receipt.clone();
            changed[field] = value;
            assert_eq!(paid(&changed), None);
        }
        receipt["logs"][1]["removed"] = json!(true);
        assert_eq!(paid(&receipt), None);
        receipt["logs"][1] = payout(executor, 551);
        assert_eq!(paid(&receipt), None);
    }

    /// The relayer stopped after `seal` sent a withdrawal and before its credit was saved.
    #[tokio::test]
    async fn an_interrupted_claim_is_credited_only_from_the_reserves_own_payout() {
        use crate::tests::support;
        use std::sync::atomic::Ordering;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(OPEN_CLAIMS);
        assert_eq!(OpenClaims::read(&path).unwrap(), None);
        OpenClaims::add(&path, 90, 1_000).unwrap();
        // A second claim keeps the first one's block, so neither is missed.
        OpenClaims::add(&path, 95, 2_000).unwrap();
        let open = OpenClaims::read(&path).unwrap().unwrap();
        assert_eq!((open.from_block, open.started_at), (90, 2_000));

        let mut config = support::config();
        config.chain_id = 1;
        config.positions[0].token = treasury::ETHEREUM_USDC;
        config.treasury = Some(Policy::gas_wallet(&config).unwrap());
        let (rpc, chain, server) = support::mock_for(&config).await;
        let reserve = Address::with_last_byte(0x77);
        let id = config.positions[0].id();
        let add = |byte: u8, block: u64, emitter: Address, recipient: Address, from: Address| {
            let hash = B256::repeat_byte(byte);
            let fields = (
                U256::from(500),
                U256::from(550),
                recipient,
                Address::ZERO,
                U256::from(5),
            );
            let log = json!({"address":emitter,"topics":[Payout::SIGNATURE_HASH,B256::from(id)],
                "data":Bytes::from(fields.abi_encode()),"blockNumber":format!("{block:#x}"),
                "transactionHash":hash});
            chain.receipts.lock().unwrap().insert(
                format!("{hash:#x}"),
                json!({"transactionHash":hash,"from":from,"to":emitter,"status":"0x1",
                    "blockNumber":format!("{block:#x}"),"logs":[log.clone()]}),
            );
            chain.payment_logs.lock().unwrap().push(log);
            hash
        };
        let (pool, executor) = (config.pool, config.executor);
        let claimed = add(1, 96, pool, executor, reserve);
        add(2, 96, pool, executor, Address::with_last_byte(9)); // someone else's transaction
        add(3, 96, pool, reserve, reserve); // paid to another account
        add(4, 96, Address::with_last_byte(8), executor, reserve); // another contract's event
        add(5, 89, pool, executor, reserve); // before the first open claim
        add(6, 101, pool, executor, reserve); // not finalized
        let late = open.started_at + CLAIM_SECONDS + 1;
        let expected = BTreeMap::from([(
            claimed,
            Credit {
                token: treasury::ETHEREUM_USDC,
                amount: U256::from(545),
            },
        )]);
        let look = async |time| open.payouts(&rpc, &config, reserve, time).await.unwrap();
        assert_eq!(look(late).await, (expected.clone(), true));
        // `seal` may still be running, or its transaction waiting: look again later.
        assert_eq!(look(open.started_at).await, (expected.clone(), false));
        chain
            .pending_by_account
            .lock()
            .unwrap()
            .insert(reserve, chain.latest_nonce.load(Ordering::SeqCst) + 1);
        assert_eq!(look(late).await, (expected, false));
        server.abort();
    }

    /// Sixteen notes take two consolidations and a withdrawal, each run and funded alone.
    #[tokio::test]
    async fn a_position_of_many_notes_is_claimed_one_transaction_at_a_time() {
        use crate::{storage::db, tests::support};
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let accounts = root.path().join(FEE_ACCOUNT);
        private_dir(&accounts).unwrap();
        let mut config = support::config();
        config.native_usd = serde_json::from_value(json!([{"decimals":8,"maxAgeSeconds":3600,
            "address":"0x0000000000000000000000000000000000000700"}]))
        .unwrap();
        let (token, id) = (config.positions[0].token, config.positions[0].id());
        let mut mainnet = config.clone();
        mainnet.chain_id = 1;
        let mut policy = Policy::gas_wallet(&mainnet).unwrap();
        policy.tokens = BTreeMap::from([(
            token,
            Policy::default().tokens[&treasury::ETHEREUM_USDC].clone(),
        )]);
        config.treasury = Some(policy.clone());
        let (direct, config, rpc, chain, tasks, state) =
            crate::runtime::direct::tests::service_fixture(config).await;
        let key = format!("0x{}", "11".repeat(32));
        let reserve = Reserve::new(&key, config.chain_id, config.executor, &[]).unwrap();
        let hash = B256::repeat_byte(7);
        let fields = (
            U256::from(500),
            U256::from(550),
            config.executor,
            Address::ZERO,
            U256::from(5),
        );
        let log = json!({"address":config.pool,"topics":[Payout::SIGNATURE_HASH,B256::from(id)],
            "data":Bytes::from(fields.abi_encode()),"blockNumber":"0x64","transactionHash":hash});
        chain.receipts.lock().unwrap().insert(
            format!("{hash:#x}"),
            json!({"transactionHash":hash,"from":reserve.address(),"to":config.pool,"status":"0x1",
                "blockNumber":"0x64","blockHash":format!("0x{}", "aa".repeat(32)),"logs":[log.clone()]}),
        );
        chain.payment_logs.lock().unwrap().push(log);
        // Stands in for `seal`: records its arguments, and answers as each command does.
        let program = root.path().join("seal");
        let position = format!("{:#x}", B256::from(id));
        let claimed = json!({"ok":true,"data":{"claims":[{"position":position,"txHash":hash}]}});
        fs::write(
            &program,
            format!(
                "#!/bin/sh\nshift 2\necho \"$1 $2\" >> '{}'\ncase $1 in fees) echo '{claimed}';; *) echo '{}';; esac\n",
                root.path().join("calls").display(),
                json!({"ok":true,"data":{}}),
            ),
        )
        .unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
        let cli = Cli {
            program,
            env: Vec::new(),
            directory: accounts.clone(),
        };
        let pool = db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require").unwrap();
        let mut treasury = Treasury {
            context: Context {
                policy,
                direct: direct.clone(),
                api: Arc::new(Api::new(
                    config.clone(),
                    rpc.clone(),
                    pool,
                    [3; 32],
                    [4; 32],
                )),
                config,
                reserve: Some(reserve),
                reserve_key: None,
                filler: None,
                sweeps: None,
                journal: root.path().join("journal.bin"),
            },
            rpc,
            said: HashMap::new(),
            last_action: Value::Null,
            fee_notes: Value::Null,
            claim_at: 0,
            valued_at: 0,
            router_pinned: false,
        };
        let head = treasury.rpc.head(&treasury.context.config).await.unwrap();
        let (next, total, steps) = treasury.claim_cost(16, &head).await.unwrap();
        let (last, _, one) = treasury.claim_cost(2, &head).await.unwrap();
        assert_eq!((steps, one), (3, 1));
        assert_eq!(total, next * U256::from(2) + last);
        // Not worth its cost: nothing is run and nothing is recorded.
        let run = async |treasury: &mut Treasury, value| {
            treasury.claim_position(&cli, id, value, 16).await
        };
        assert_eq!(run(&mut treasury, U256::ZERO).await, Ok(0));
        assert!(!root.path().join("calls").exists());
        let hundred = U256::from(100) * U256::from(10).pow(U256::from(18));
        assert_eq!(run(&mut treasury, hundred).await, Ok(3));
        assert_eq!(
            fs::read_to_string(root.path().join("calls")).unwrap(),
            format!("consolidate {position}\nconsolidate {position}\nfees claim\n")
        );
        let earned = |direct: &Direct| direct.view().earnings.available.get(&token).copied();
        assert_eq!(earned(&direct), Some(U256::from(545)));
        assert!(accounts.join(OPEN_CLAIMS).exists());
        // The later look at the pool's events finds the same payout, already credited.
        treasury.recover_claims().await.unwrap();
        assert_eq!(earned(&direct), Some(U256::from(545)));
        for task in tasks {
            task.abort();
        }
        fs::remove_dir_all(state).unwrap();
    }

    #[test]
    fn gas_costs_must_leave_at_least_four_fifths_of_the_minimum_return() {
        assert!(worthwhile(U256::from(100), U256::from(20)));
        assert!(!worthwhile(U256::from(99), U256::from(20)));
        assert!(!worthwhile(U256::ZERO, U256::ZERO));
    }
}
