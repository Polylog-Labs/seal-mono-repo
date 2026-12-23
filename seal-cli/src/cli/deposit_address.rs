//! Receive test tokens from an external wallet. No command here has a
//! signing or sending path. A reviewed watch discloses public terms to a
//! relayer. Confirm the transfer and its idle credit independently.
use alloy::primitives::{Address, B256, Bytes, U256, keccak256};
use alloy::sol_types::SolCall;
use anyhow::Result;
use clap::{Args, Subcommand};
use serde_json::{Value, json};

use super::{Problem, asset::IdleAsset, units};
use crate::{
    abi::{IERC20, SealDepositAddressFactory as Factory},
    chain::{Chain, Listed, View},
    config::Config,
    wallet::Wallet,
};

mod credits;
pub(super) mod invoice;
pub(super) mod receipt;
mod relayer;
mod terms;

pub(super) use credits::Credit;
use terms::Destination;

#[derive(Subcommand)]
pub(super) enum Action {
    /// Review an idle address and fee cap. The RPC sees the address lookup
    Review {
        #[command(flatten)]
        review: FundingArgs,
        /// Who will sweep. Wallet requires a second gas-paying approval after funding
        #[arg(long, value_parser=["relayer","wallet"],default_value="relayer")]
        via: String,
    },
    /// Register reviewed terms with the relayer. Sends no funds
    Register {
        #[command(flatten)]
        review: FundingArgs,
        /// Full deposit address from review
        #[arg(long)]
        address: Address,
        /// Recheck the exact amount, address, relayer and prior credits
        #[arg(long)]
        review_id: B256,
    },
    /// Reconcile an address or match one transfer to its private credit
    Status {
        #[command(flatten)]
        target: Target,
        /// Full deposit address from review
        #[arg(long)]
        address: Address,
        /// Original wallet transfer hash. Use with --amount to check a new payment
        #[arg(long, requires = "amount")]
        transfer: Option<B256>,
        /// Expected gross amount in decimal tokens
        #[arg(long, requires = "transfer")]
        amount: Option<String>,
        /// Verify from the chain without disclosing the address to a relayer
        #[arg(long)]
        chain_only: bool,
    },
    /// Simulate a sweep and prepare an unsigned transaction for a gas-paying wallet
    Sweep {
        #[command(flatten)]
        target: Target,
        /// Full address with funds already waiting to be swept
        #[arg(long)]
        address: Address,
    },
}

impl Action {
    fn wallet_sweep(&self) -> bool {
        matches!(self,Self::Review{via,..} if via=="wallet")
    }
}

#[derive(Args, Clone)]
pub(super) struct Target {
    /// Asset symbol or token contract. Only idle positions are supported
    #[arg(long)]
    asset: String,
    /// Address index from review. Defaults to 0 for reusable token addresses
    #[arg(long, value_parser=clap::value_parser!(u32).range(0..2_147_483_648))]
    index: Option<u32>,
}

#[derive(Args)]
pub(super) struct FundingArgs {
    #[command(flatten)]
    target: Target,
    /// Gross amount in decimal tokens. The sweep fee comes out of this amount
    #[arg(long, allow_negative_numbers = true)]
    amount: String,
    /// Attest the owner has saved and checked the recovery backup
    #[arg(long)]
    recovery_verified: bool,
}

pub(super) fn supported(chain: u64) -> bool {
    matches!(chain, 31337 | 31339 | 11155111)
}

pub(super) fn relayer_state(config: &Config) -> &'static str {
    if config.relayer_url.is_none() {
        "missing"
    } else if relayer::url(config).is_ok() {
        "configured"
    } else {
        "invalid"
    }
}

fn configured_factory(config: &Config) -> bool {
    let pool = config.pool();
    !pool.pool.is_zero()
        && pool.deposit_address_factory.is_some_and(|a| {
            !a.is_zero() && Some(a.create(1)) == pool.deposit_address_implementation
        })
}

pub(super) fn capabilities(config: &Config, listed: Option<&[Listed]>) -> Value {
    let reason = if !supported(config.chain_id) {
        Some("unsupported_network")
    } else if !configured_factory(config) {
        Some("deposit_address_unavailable")
    } else {
        None
    };
    let mut out = json!({"configured":reason.is_none(),"reason":reason,"testOnly":true,
        "creditMode":"idle","factory":config.pool().deposit_address_factory,
        "watch":"unchecked","transfer":"external_wallet","units":"decimal tokens",
        "walletSweep":reason.is_none(),"relayerConfigured":reason.is_none() && relayer_state(config)=="configured"});
    if let Some(positions) = listed {
        let mut assets = Vec::new();
        if reason.is_none() {
            for p in positions.iter().filter(|p| p.position.mode == 0) {
                let token = Address::from(p.position.token);
                if let Ok(asset) = Asset::select(config, positions, &format!("{token:#x}")) {
                    assets.push(json!({"symbol":asset.symbol,"token":token,
                        "position":B256::from(asset.position),"decimals":asset.decimals}));
                }
            }
        }
        out["candidates"] = json!(assets);
    }
    out
}

fn missing_factory() -> Problem {
    Problem::new(
        "deposit_address_unavailable",
        "Use a trusted test deployment with a deposit-address factory and its implementation.",
    )
    .next(json!({"action":"capabilities"}))
}

pub(super) fn preflight(config: &Config, action: &Action, raw: bool) -> Result<()> {
    if !supported(config.chain_id) {
        return Err(Problem::new("unsupported_network",
            "Deposit addresses are enabled only on local test forks and Sepolia. Mainnet funding is unavailable.")
            .field("config").into());
    }
    if raw {
        return Err(Problem::new(
            "account_required",
            "Deposit addresses need a SEAL recovery account.",
        )
        .into());
    }
    if let Action::Review { review, .. } | Action::Register { review, .. } = action
        && !review.recovery_verified
    {
        return Err(Problem::new("recovery_required",
            "Ask the owner to save and check their recovery backup before using --recovery-verified.")
            .field("recoveryVerified").into());
    }
    if !configured_factory(config) {
        return Err(missing_factory().into());
    }
    if !action.wallet_sweep() && matches!(action, Action::Review { .. } | Action::Register { .. }) {
        relayer::url(config)?;
    }
    Ok(())
}

struct Asset {
    idle: IdleAsset,
    max_fee: u128,
}

impl std::ops::Deref for Asset {
    type Target = IdleAsset;
    fn deref(&self) -> &Self::Target {
        &self.idle
    }
}

fn asset_unavailable() -> Problem {
    Problem::new(
        "unsupported_asset",
        "Choose a registered idle token with a supported deposit-address fee schedule.",
    )
    .field("asset")
    .next(json!({"action":"positions"}))
}

fn mismatch() -> Problem {
    Problem::new(
        "deployment_mismatch",
        "The pool, token or factory does not match the deployment. Stop before funding.",
    )
    .next(json!({"action":"capabilities"}))
}

impl Asset {
    fn select(config: &Config, listed: &[Listed], input: &str) -> Result<Self> {
        let idle = IdleAsset::select(config, listed, input)?;
        let max_fee = terms::max_fee(&idle.symbol, idle.decimals).ok_or_else(asset_unavailable)?;
        Ok(Self { idle, max_fee })
    }

    async fn verify(&self, chain: &Chain, block: &str) -> Result<Address> {
        let pool = chain.config.pool();
        let factory = pool.deposit_address_factory.ok_or_else(missing_factory)?;
        let rpc = &chain.rpc;
        if pool.deposit_address_implementation != Some(factory.create(1))
            || rpc.call(factory, Factory::poolCall {}, block).await? != chain.pool
            || rpc
                .call(factory, Factory::implementationCall {}, block)
                .await?
                != factory.create(1)
        {
            return Err(mismatch().into());
        }
        self.idle.verify(chain, block).await?;
        Ok(factory)
    }

    fn parse(&self, input: &str) -> Result<U256> {
        let n = units::parse(input, self.decimals.into()).ok_or_else(|| {
            Problem::new(
                "invalid_amount",
                format!(
                    "Use a positive {} amount with up to {} decimal places.",
                    self.symbol, self.decimals
                ),
            )
            .field("amount")
            .usage()
        })?;
        Ok(U256::from(n))
    }

    /// Unsigned EVM fields for an external wallet. An ERC-20 payment calls
    /// the token contract, whereas the ETH transfer goes to the address.
    fn transfer(&self, to: Address, value: U256) -> Value {
        if self.token.is_zero() {
            json!({"to":to.to_checksum(None),"value":value,"data":"0x"})
        } else {
            let data = IERC20::transferCall { to, value }.abi_encode();
            json!({"to":self.token.to_checksum(None),"value":"0x0","data":Bytes::from(data)})
        }
    }
}

/// The browser recovers through five unused addresses. Issuing above that
/// window requires a chain of earlier deployed addresses at finality.
const GAP: u32 = 5;

async fn deployed(chain: &Chain, address: Address, block: &str) -> Result<bool> {
    let code: Bytes = chain
        .rpc
        .request("eth_getCode", json!([address, block]))
        .await?;
    Ok(!code.is_empty())
}

async fn select_destination(
    w: &Wallet,
    asset: &Asset,
    factory: Address,
    requested: Option<u32>,
    block: &str,
    status: bool,
) -> Result<Destination> {
    let derive = |i| {
        Destination::derive(
            &w.keys,
            w.chain.chain_id(),
            factory,
            asset.position,
            asset.max_fee,
            i,
        )
    };
    let mut index = requested.unwrap_or(0);
    if status {
        return derive(index);
    }
    if asset.token.is_zero() {
        while deployed(&w.chain, derive(index)?.address, block).await? {
            if requested.is_some() {
                return Err(Problem::new("address_used",
                    "This ETH address has already been deployed. Review the next one without --index.").into());
            }
            index += 1;
        }
    }
    if index >= GAP {
        let finalized = w.chain.rpc.block("finalized").await?;
        let tag = format!("{:#x}", finalized.number);
        let mut through = GAP - 1;
        for prior in 0..index {
            if prior > through || through >= index {
                break;
            }
            if deployed(&w.chain, derive(prior)?.address, &tag).await? {
                through = prior + GAP;
            }
        }
        if index > through {
            return Err(Problem::new("recovery_gap",
              "Wait for an earlier address to finalize or choose an index within the wallet recovery window.")
                .field("index").into());
        }
    }
    derive(index)
}

fn stale() -> Problem {
    Problem::new("review_stale",
        "The address, deployment, relayer, amount or previous credit changed. Review again before registering.")
        .next(json!({"action":"deposit-address.review"}))
}

/// A single block's checked deployment, destination and waiting balance.
struct Checked {
    asset: Asset,
    destination: Destination,
    pending: U256,
}

impl Checked {
    async fn inspect(w: &Wallet, view: &View, action: &Action) -> Result<Self> {
        let target = match action {
            Action::Review { review, .. } | Action::Register { review, .. } => &review.target,
            Action::Status { target, .. } | Action::Sweep { target, .. } => target,
        };
        let block = format!("{:#x}", view.head.number);
        let asset = Asset::select(&w.chain.config, &view.positions, &target.asset)?;
        let factory = asset.verify(&w.chain, &block).await?;
        let d = select_destination(
            w,
            &asset,
            factory,
            target.index,
            &block,
            matches!(action, Action::Status { .. } | Action::Sweep { .. }),
        )
        .await?;
        if let Action::Register { address, .. }
        | Action::Status { address, .. }
        | Action::Sweep { address, .. } = action
            && *address != d.address
        {
            return Err(Problem::new("address_mismatch",
         "This address does not match the account, network, asset and index. Use the exact --index from review.").field("address").into());
        }
        let quote = w
            .chain
            .rpc
            .call(
                factory,
                Factory::quoteCall {
                    terms: d.terms.clone(),
                },
                &block,
            )
            .await?;
        if quote.account != d.address || quote.cap != d.cap(quote.amount) {
            return Err(mismatch().into());
        }

        Ok(Self {
            asset,
            destination: d,
            pending: quote.amount,
        })
    }

    fn report(&self, w: &Wallet, view: &View) -> Value {
        let asset = &self.asset;
        let d = &self.destination;
        let pending = self.pending;
        json!({
            "mode":"live","testOnly":true, "chainId":w.chain.chain_id(), "pool":w.chain.pool,
            "factory":d.factory,"address":d.address.to_checksum(None),"index":d.index,
            "reusable":!asset.token.is_zero(),"position":B256::from(asset.position),"creditMode":"idle",
            "asset":asset.symbol,"token":asset.token,"native":asset.token.is_zero(),"decimals":asset.decimals,
            "balanceBaseUnits":pending.to_string(),"block":view.head.number.to_string(),"blockHash":view.head.hash,
            "maxFeeBaseUnits":asset.max_fee.to_string(),"maxFeeBps":d.terms.maxFeeBps,
        })
    }

    async fn sweep(&self, chain: &Chain, view: &View, mut out: Value) -> Result<Value> {
        let d = &self.destination;
        let factory = d.factory;
        let block = format!("{:#x}", view.head.number);
        if self.pending.is_zero() {
            return Err(Problem::new(
                "nothing_to_sweep",
                "No funds are waiting at this address. Check the original transfer.",
            )
            .next(json!({"action":"deposit-address.status"}))
            .into());
        }
        let call = Factory::sweepCall {
            terms: d.terms.clone(),
            fee: U256::ZERO,
        };
        let simulation = chain.rpc.call(factory, call.clone(), &block).await?;
        if simulation.account != d.address
            || simulation.amount != self.pending
            || simulation.shares.is_zero()
        {
            return Err(mismatch().into());
        }
        out["stage"] = json!("sweep_review");
        out["sweepRequest"] = json!({
            "testOnly":true,"requiresApproval":true, "chainId":chain.chain_id(),
            "feeBaseUnits":"0","expectedShares":simulation.shares.to_string(),
            "paysGas":"wallet","transaction":{"to":factory.to_checksum(None),
                "value":"0x0","data":Bytes::from(call.abi_encode())}
        });
        out["next"] = json!([{"action":"wallet.sweep","requiresApproval":true}]);

        Ok(out)
    }

    fn command(&self, verb: &str) -> Value {
        let d = &self.destination;
        json!({"action":format!("deposit-address.{verb}"),"args":
        ["deposit-address",verb,"--asset",self.asset.token.to_checksum(None),"--address",
         d.address.to_checksum(None),"--index",d.index.to_string()]})
    }

    fn follow_transfer(&self, gross: &str, chain_only: bool) -> Value {
        let mut step = self.command("status");
        let args = step["args"].as_array_mut().expect("generated arguments");
        args.extend([
            json!("--transfer"),
            json!("TX_HASH"),
            json!("--amount"),
            json!(gross),
        ]);
        if chain_only {
            args.push(json!("--chain-only"));
        }
        step["requiresInput"] = json!({"TX_HASH":"wallet.transfer.transactionHash"});
        step
    }

    fn sweep_step(&self) -> Value {
        let mut step = self.command("sweep");
        step["requiresApproval"] = json!(true);
        step
    }

    fn funding(&self, chain: &Chain, gross: U256) -> Value {
        let asset = &self.asset;
        let address = self.destination.address;
        json!({
            "testOnly":true,"chainId":chain.chain_id(),"token":asset.token,
            "asset":asset.symbol, "native":asset.token.is_zero(),"decimals":asset.decimals,
            "destination":address.to_checksum(None),"amountBaseUnits":gross.to_string(),
            "transaction":asset.transfer(address,gross),"requiresApproval":true,
        })
    }

    fn review(&self, w: &Wallet, gross: U256, wallet_sweep: bool, mut out: Value) -> Result<Value> {
        let asset = &self.asset;
        let d = &self.destination;
        let fee = d.cap(gross);
        if fee.is_zero() && !wallet_sweep {
            return Err(Problem::new(
                "amount_too_small",
                "The sweep would pay no fee. Review a larger test amount.",
            )
            .field("amount")
            .into());
        }
        let amount = units::format(gross.to::<u128>(), asset.decimals.into());
        out["grossBaseUnits"] = json!(gross.to_string());
        out["gross"] = json!(amount);
        out["feeCapBaseUnits"] = json!(fee.to_string());
        out["minimumNetIfSweptAlone"] = json!((gross - fee).to_string());
        out["previousDeposit"] = credits::last_deposit(w, d);
        out["stage"] = json!("review");
        if wallet_sweep {
            out["via"] = json!("wallet");
            if self.pending.is_zero() {
                out["fundingRequest"] = self.funding(&w.chain, gross);
                out["next"] = json!([{"action":"wallet.transfer","requiresApproval":true},
                self.follow_transfer(&amount,true)]);
            } else {
                out["next"] = json!([self.sweep_step()]);
            }
        }
        Ok(out)
    }

    async fn relayed(
        &self,
        w: &mut Wallet,
        gross: U256,
        approval: Option<B256>,
        mut out: Value,
    ) -> Result<Value> {
        let asset = &self.asset;
        let d = &self.destination;
        let url = relayer::url(&w.chain.config)?;
        // The ID detects changes between approval and registration. It grants
        // no spending authority and is never sent to the relayer.
        let id = keccak256(serde_json::to_vec(&json!([
            "seal.deposit-address.review.v1",
            w.chain.chain_id(),
            w.chain.pool,
            d.factory,
            d.address,
            d.index,
            asset.symbol,
            asset.decimals,
            gross,
            self.pending,
            out["previousDeposit"],
            url.as_str()
        ]))?);
        out["via"] = json!("relayer");
        out["reviewId"] = json!(id);
        out["relayer"] = json!(url.origin().ascii_serialization());
        let amount = units::format(gross.to::<u128>(), asset.decimals.into());
        let Some(review_id) = approval else {
            let mut step = self.command("register");
            step["requiresApproval"] = json!(true);
            step["args"]
                .as_array_mut()
                .expect("generated arguments")
                .extend([
                    json!("--amount"),
                    json!(amount),
                    json!("--review-id"),
                    json!(id),
                    json!("--recovery-verified"),
                ]);
            out["next"] = json!([step]);
            return Ok(out);
        };
        if review_id != id {
            return Err(stale().into());
        }
        let watch = relayer::register(&w.chain, d, url).await?;
        out["stage"] = json!("watch_registered");
        out["next"] = json!([self.command("status")]);
        if watch.ready() && self.pending.is_zero() {
            let fresh = self.confirm_empty(w, &out["previousDeposit"]).await?;
            if !watch.ready() {
                return Err(stale().into());
            }
            out["block"] = json!(fresh.head.number.to_string());
            out["blockHash"] = json!(fresh.head.hash);
            let mut funding = self.funding(&w.chain, gross);
            funding["watchExpiresAt"] = json!(watch.expires_at);
            if out["previousDeposit"].is_null() && asset.symbol == "USDC" && asset.decimals == 6 {
                out["invoiceTerms"] = json!(invoice::Terms::new(
                    &w.chain,
                    asset.token,
                    d.address,
                    gross,
                    fresh.head.number,
                    watch.expires_at
                ));
            }
            out["fundingRequest"] = funding;
            out["next"] = json!([{"action":"wallet.transfer","requiresApproval":true},self.follow_transfer(&amount,false)]);
        }
        out["watch"] = json!(watch);
        Ok(out)
    }

    /// A watch alone is insufficient. Recheck the chain after the network
    /// round trip before proposing any external transfer.
    async fn confirm_empty(&self, w: &mut Wallet, previous: &Value) -> Result<View> {
        let d = &self.destination;
        let current = w.sync().await?;
        let tag = format!("{:#x}", current.head.number);
        let fresh = w
            .chain
            .rpc
            .call(
                d.factory,
                Factory::quoteCall {
                    terms: d.terms.clone(),
                },
                &tag,
            )
            .await?;
        if credits::last_deposit(w, d) != *previous
            || fresh.account != d.address
            || !fresh.amount.is_zero()
            || (self.asset.token.is_zero() && deployed(&w.chain, d.address, &tag).await?)
        {
            return Err(stale().into());
        }
        Ok(current)
    }
}

pub(super) async fn execute(
    w: &mut Wallet,
    action: &Action,
    goal: Option<&super::outcome::Check>,
) -> Result<Value> {
    let view = w.sync().await?;
    let checked = Checked::inspect(w, &view, action).await?;
    let mut out = checked.report(w, &view);
    match action {
        Action::Sweep { .. } => checked.sweep(&w.chain, &view, out).await,
        Action::Status {
            transfer,
            amount,
            chain_only,
            ..
        } => {
            let expected = amount
                .as_deref()
                .map(|s| checked.asset.parse(s))
                .transpose()?;
            let credit = credits::check(
                w,
                &view,
                &checked.asset,
                &checked.destination,
                transfer.zip(expected),
                &mut out,
            )
            .await?;
            if let Some(goal) = goal {
                goal.advance(w, &view, credit, &mut out).await?;
            }
            if !chain_only {
                out["watch"] = relayer::status(&w.chain, &checked.destination)
                    .await
                    .unwrap_or_else(|_| json!({"state":"unavailable"}));
            } else if out["stage"] == "awaiting_sweep" && !checked.pending.is_zero() {
                out["next"] = json!([checked.sweep_step()]);
            }
            Ok(out)
        }
        Action::Review { review, .. } | Action::Register { review, .. } => {
            let gross = checked.asset.parse(&review.amount)?;
            let out = checked.review(w, gross, action.wallet_sweep(), out)?;
            if action.wallet_sweep() {
                return Ok(out);
            }
            let approval = match action {
                Action::Register { review_id, .. } => Some(*review_id),
                _ => None,
            };
            checked.relayed(w, gross, approval, out).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Asset {
        let token = Address::with_last_byte(5);
        Asset {
            idle: IdleAsset {
                position: U256::from(5),
                token,
                symbol: "USDC".to_owned(),
                decimals: 6,
            },
            max_fee: 3_000_000,
        }
    }

    #[test]
    fn unsigned_transfers_name_the_correct_contract_and_gross_amount() {
        let mut asset = fixture();
        let to = Address::with_last_byte(9);
        let amount = asset.parse("100.000001").unwrap();
        let transfer = asset.transfer(to, amount);
        assert_eq!(transfer["to"], asset.token.to_checksum(None));
        assert_eq!(transfer["value"], "0x0");
        let raw = serde_json::from_value::<Bytes>(transfer["data"].clone()).unwrap();
        let payment = IERC20::transferCall::abi_decode(&raw).unwrap();
        assert_eq!(payment.to, to);
        assert_eq!(payment.value, U256::from(100_000_001));
        asset.idle.token = Address::ZERO;
        assert_eq!(
            asset.transfer(to, U256::from(100)),
            json!({"to":to,"value":"0x64","data":"0x"})
        );
    }

    #[test]
    fn sepolia_config_only_offers_idle_positions_with_known_schedules() {
        let rows = serde_json::from_str::<Value>(include_str!(
            "../../../config/sepolia/testnet-config.json"
        ))
        .unwrap();
        let config: Config = serde_json::from_value(rows.clone()).unwrap();
        let list: Vec<Listed> = rows["sealPool"]["positions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                let id: U256 = row["id"].as_str().unwrap().parse().unwrap();
                Listed {
                    id,
                    position: crate::chain::position_of(id).unwrap(),
                }
            })
            .collect();
        let result = capabilities(&config, Some(&list));
        assert_eq!(result["configured"], true);
        assert_eq!(result["creditMode"], "idle");
        let rows = result["candidates"].as_array().unwrap();
        for row in rows {
            assert!(["ETH", "WETH", "USDC", "USDT"].contains(&row["symbol"].as_str().unwrap()));
            assert_eq!(
                row["position"].as_str().unwrap().parse::<U256>().unwrap(),
                row["token"].as_str().unwrap().parse::<U256>().unwrap()
            );
        }
        assert_eq!(rows.len(), 4);
    }
}
