//! Private, hosted maker quotes for test wallets. Keep the pair and size
//! local until the user approves a request. A second approval is required
//! to prove and submit the exact trade. There is no public order fallback.
use alloy::primitives::{Address, B256, U256, keccak256};
use anyhow::Result;
use clap::Args;
use reqwest::{Client, Url};
use serde_json::{Value, json};

use crate::{
    abi::RfqAdapter,
    chain::{Chain, View},
    ops::RfqPayment,
    wallet::{NoteRef, Wallet, b256},
};

use super::{Problem, asset::IdleAsset, deposit_address, diagnostics, relay, units};
mod status;
mod wire;
pub(super) use status::status;
use wire::{Desk, Offer, Review, Terms, invalid};

#[derive(Args)]
pub(super) struct Ask {
    /// Idle asset to sell. Use a symbol or token address
    #[arg(long)]
    from: String,
    /// Idle asset to receive
    #[arg(long)]
    buy: String,
    /// Maximum sale in decimal tokens. Round down to the app's size bucket
    #[arg(long, allow_negative_numbers = true)]
    amount: String,
    /// Use only the specified credit, with any change returned to this account
    #[arg(long, value_name = "LEAF:COMMITMENT")]
    from_note: Option<NoteRef>,
    /// Approve sharing the reviewed pair, bucket and a fresh receive precommitment
    #[arg(long, requires = "review_id")]
    request: bool,
    /// Exact review returned by this command before --request
    #[arg(long, requires = "request")]
    review_id: Option<B256>,
}

#[derive(Args)]
pub(super) struct Accept {
    /// The exact trade hash returned by rfq quote
    trade_hash: B256,
    /// Required net proceeds in decimal tokens. Use a separately checked price
    #[arg(long, required_if_eq("execute", "true"), allow_negative_numbers = true)]
    min_receive: Option<String>,
    /// Approve the bound trade, including a possible root commit paid by the signer
    #[arg(long)]
    execute: bool,
}

fn unavailable() -> Problem {
    Problem::new(
        "private_quote_unavailable",
        "No compatible private maker is available for these terms. Keep the balance or request a different private quote.",
    )
}

pub(super) fn configured(chain: &Chain) -> bool {
    deposit_address::supported(chain.chain_id())
        && chain
            .config
            .pool()
            .rfq_adapter
            .is_some_and(|a| !a.is_zero())
        && relay::url(&chain.config).is_ok()
}

pub(super) async fn check_adapter(chain: &Chain) -> Result<Address> {
    if !deposit_address::supported(chain.chain_id()) {
        return Err(Problem::new(
            "unsupported_network",
            "Hosted quotes require a supported local fork or Sepolia.",
        )
        .into());
    }
    let adapter = chain
        .config
        .pool()
        .rfq_adapter
        .filter(|a| !a.is_zero())
        .ok_or_else(unavailable)?;
    if chain
        .rpc
        .call(adapter, RfqAdapter::poolCall {}, "latest")
        .await?
        != chain.pool
    {
        return Err(Problem::new(
            "adapter_mismatch",
            "The RFQ adapter does not belong to this pool.",
        )
        .into());
    }
    Ok(adapter)
}

struct Market {
    url: Url,
    client: Client,
    desks: Vec<Desk>,
}
impl Market {
    async fn read(chain: &Chain) -> Result<Self> {
        let url = relay::url(&chain.config)?;
        check_adapter(chain).await?;
        let (client, _) = relay::connect(chain, &url).await?;
        let response = client
            .get(url.join("/relay/rfq/makers")?)
            .send()
            .await
            .map_err(|_| unavailable())?;
        if !response.status().is_success() {
            return Err(unavailable().into());
        }
        let (_, body) = relay::read(response).await?;
        Ok(Self {
            url,
            client,
            desks: wire::desks(body)?,
        })
    }

    async fn post(&self, endpoint: &str, body: Value) -> Result<Value> {
        let response = relay::submit(
            &self.client,
            &self.url.join(endpoint)?,
            &serde_json::to_vec(&body)?,
        )
        .await?;
        if !response.status().is_success() {
            return Err(unavailable().into());
        }
        Ok(relay::read(response).await?.1)
    }
}

pub(super) async fn makers(chain: &Chain) -> Result<Value> {
    diagnostics::check_chain(chain).await?;
    let market = Market::read(chain).await?;
    Ok(
        json!({"action":"rfq.makers","testOnly":true,"chainId":chain.chain_id(),"pool":chain.pool,
        "relayer":market.url.as_str(),"makers":market.desks,"routes":["idle_to_idle"],"allowPublicFallback":false}),
    )
}

fn token_amount(s: &str, decimals: u8, field: &'static str) -> Result<u128> {
    units::parse(s, decimals.into()).ok_or_else(|| {
        Problem::new(
            "invalid_amount",
            "Use a positive token amount within the asset's decimal precision.",
        )
        .usage()
        .field(field)
        .into()
    })
}

// Match rfqSizeBucket in apps/web/src/rfq-route.ts. Never round a sale up.
fn bucket(n: u128) -> u128 {
    if n < 100 {
        return n;
    }
    let unit = 10u128.pow(n.ilog10().saturating_sub(1));
    (n / unit) * unit
}

fn stale() -> Problem {
    Problem::new("review_changed","The selected maker, sale, inputs or deployment changed. Review again before sharing the order.")
        .next(json!({"action":"rfq.quote"}))
}

fn quote_time(view: &View) -> u64 {
    view.head_time().max(relay::now())
}

async fn pair(chain: &Chain, view: &View, from: &str, buy: &str) -> Result<(IdleAsset, IdleAsset)> {
    let sell = IdleAsset::select(&chain.config, &view.positions, from)?;
    let buy = IdleAsset::select(&chain.config, &view.positions, buy)?;
    if sell.position == buy.position {
        return Err(Problem::new("invalid_pair", "Choose two different assets.")
            .field("buy")
            .into());
    }
    let block = format!("{:#x}", view.head.number);
    sell.verify(chain, &block).await?;
    buy.verify(chain, &block).await?;
    Ok((sell, buy))
}

impl Ask {
    fn next(&self, id: B256) -> Value {
        let mut args = vec![
            "rfq".to_string(),
            "quote".into(),
            "--from".into(),
            self.from.clone(),
            "--buy".into(),
            self.buy.clone(),
            "--amount".into(),
            self.amount.clone(),
        ];
        if let Some(note) = self.from_note {
            args.extend(["--from-note".into(), note.to_string()]);
        }
        args.extend(["--request".into(), "--review-id".into(), format!("{id:#x}")]);
        json!({"action":"rfq.quote","requiresApproval":true,"args":args})
    }
}

fn may_commit(view: &View, inputs: &[NoteRef]) -> Result<bool> {
    let leaves = inputs
        .iter()
        .map(|n| n.index)
        .max()
        .and_then(|idx| idx.checked_add(1))
        .ok_or_else(invalid)?;
    Ok(view.committed_root(leaves)?.is_none())
}

pub(super) async fn quote(w: &mut Wallet, ask: &Ask) -> Result<Value> {
    w.keys.words_account()?;
    let view = w.sync().await?;
    let (sell, buy) = pair(&w.chain, &view, &ask.from, &ask.buy).await?;
    let entered = token_amount(&ask.amount, sell.decimals, "amount")?;
    let shares = bucket(entered);
    let inputs: Vec<NoteRef> = if let Some(note) = ask.from_note {
        w.quote_inputs(&view, sell.position, entered, &[note])?;
        vec![note]
    } else {
        let notes = w.pick(&view, sell.position, shares)?.ok_or_else(|| {
            Problem::new(
                "consolidation_required",
                "This trade needs more than two notes. Review consolidation separately.",
            )
        })?;
        notes.iter().map(NoteRef::from).collect()
    };
    let market = Market::read(&w.chain).await?;
    // This route addresses one hosted desk. The endpoint does not route a
    // request by maker ID, so never assume which desk saw it if ambiguous.
    let [desk] = market.desks.as_slice() else {
        return Err(unavailable().into());
    };
    if !desk.supports(B256::from(sell.position), B256::from(buy.position), shares) {
        return Err(unavailable().into());
    }
    let review = Review {
        pool: w.chain.pool,
        origin: market.url.as_str().into(),
        maker: desk.id.clone(),
        may_commit_root: may_commit(&view, &inputs)?,
        sell,
        buy,
        shares: shares.to_string(),
        inputs,
    };
    let review_id = keccak256(serde_json::to_vec(&(
        "seal.rfq.review.v1",
        w.chain.chain_id(),
        b256(&w.keys.pk()),
        entered.to_string(),
        &review,
    ))?);
    let mut out = review.summary(w);
    if !ask.request {
        out["stage"] = json!("review");
        out["reviewId"] = json!(review_id);
        out["remainingAmount"] =
            json!(units::format(entered - shares, review.sell.decimals.into()));
        out["next"] = json!([ask.next(review_id)]);
        return Ok(out);
    }
    if ask.review_id != Some(review_id) {
        return Err(stale().into());
    }
    let now = quote_time(&view);
    let mut pending = Vec::new();
    for stored in &w.state.open_quotes {
        let offer: Offer = serde_json::from_value(stored.clone())?;
        if offer.quote.valid_until.parse::<u64>().unwrap_or_default() <= now {
            continue;
        }
        if offer.review_id == review_id
            && !w
                .state
                .legs
                .iter()
                .any(|l| l.trade_hash == offer.quote.trade_hash)
        {
            return offer.report(w, &offer.verify(&w.chain, now)?);
        }
        pending.push(stored.clone());
    }
    if pending.len() >= 32 {
        return Err(Problem::new("too_many_quotes", "Wait for older offers to expire.").into());
    }
    let address = w.precommitment("rfq", Some(review.buy.position))?;
    let receive: B256 = serde_json::from_value(address["precommitmentHex"].clone())?;
    let body = json!({"sellPosition":B256::from(review.sell.position),"buyPosition":B256::from(review.buy.position),
        "sellShares":review.shares,"takerPrecommitment":receive});
    let reply = market.post("/relay/rfq/quote", body).await?;
    let quote = serde_json::from_value(reply).map_err(|_| invalid())?;
    let offer = Offer {
        review_id,
        review,
        receive,
        quote,
    };
    let terms = offer.verify(&w.chain, quote_time(&view))?;
    pending.push(serde_json::to_value(&offer)?);
    w.state.open_quotes = pending;
    w.save()?;
    offer.report(w, &terms)
}

impl Review {
    fn summary(&self, w: &Wallet) -> Value {
        json!({"action":"rfq.quote","chainId":w.chain.chain_id(),"pool":self.pool,
            "testOnly":true,"execute":false,"relayer":self.origin,"maker":self.maker,
            "sell":self.sell,"buy":self.buy,"sellShares":self.shares,
            "sellAmount":units::format(self.shares.parse().expect("validated shares"),self.sell.decimals.into()),
            "inputLeaves":self.inputs.iter().map(|n|n.index).collect::<Vec<_>>(),
            "allowPublicFallback":false,"mayCommitRoot":self.may_commit_root,
            "sharedOnRequest":["sellPosition","buyPosition","sellShares","freshReceivePrecommitment"]})
    }
}

impl Offer {
    fn report(&self, w: &Wallet, terms: &Terms) -> Result<Value> {
        let mut out = self.review.summary(w);
        let amount = units::format(terms.proceeds, self.review.buy.decimals.into());
        out["stage"] = json!("quoted");
        out["tradeHash"] = json!(self.quote.trade_hash);
        out["receiveAmount"] = json!(amount);
        out["receiveShares"] = json!(self.quote.buy_shares);
        out["validUntil"] = json!(terms.valid_until);
        out["deadline"] = json!(terms.deadline);
        out["deductedCosts"] = self.quote.costs();
        out["next"] = json!([{"action":"rfq.accept","requiresApproval":true,"args":["rfq","accept",self.quote.trade_hash,"--min-receive",amount,"--execute"]}]);
        Ok(out)
    }
}

fn follow(hash: B256) -> Value {
    json!({"action":"rfq.status","requiresInput":{"COUNT":"required_confirmations"},
        "args":["rfq","status",hash,"--confirmations","COUNT"]})
}

pub(super) async fn accept(w: &mut Wallet, args: &Accept) -> Result<Value> {
    let hash = args.trade_hash;
    if w.state.legs.iter().any(|leg| leg.trade_hash == hash) {
        return Err(Problem::new("trade_already_prepared",
            "This trade already has a proof. Check settlement with its original hash. Do not submit again.")
            .next(follow(hash)).into());
    }
    let stored = w
        .state
        .open_quotes
        .iter()
        .find(|value| value["quote"]["tradeHash"] == json!(hash))
        .ok_or_else(|| {
            Problem::new(
                "quote_not_found",
                "No matching offer in this wallet. Check the trade status before asking again.",
            )
        })?;
    let offer: Offer = serde_json::from_value(stored.clone())?;
    let r = &offer.review;
    let q = &offer.quote;
    let view = w.sync().await?;
    let terms = offer.verify(&w.chain, quote_time(&view))?;
    if let Some(min) = &args.min_receive {
        if token_amount(min, r.buy.decimals, "minReceive")? > terms.proceeds {
            return Err(Problem::new(
                "below_minimum",
                "The private quote is below the requested net minimum.",
            )
            .field("minReceive")
            .into());
        }
    } else if args.execute {
        return Err(Problem::new(
            "minimum_required",
            "Set --min-receive to the net minimum you approved.",
        )
        .usage()
        .into());
    }
    let (sell, buy) = pair(
        &w.chain,
        &view,
        &r.sell.token.to_string(),
        &r.buy.token.to_string(),
    )
    .await?;
    if sell != r.sell
        || buy != r.buy
        || relay::url(&w.chain.config)?.as_str() != r.origin
        || (!r.may_commit_root && may_commit(&view, &r.inputs)?)
    {
        return Err(stale().into());
    }
    w.quote_inputs(&view, r.sell.position, terms.shares, &r.inputs)?;
    if !args.execute {
        let mut review = offer.report(w, &terms)?;
        review["action"] = json!("rfq.accept");
        return Ok(review);
    }
    let market = Market::read(&w.chain).await?;
    if market.desks.len() != 1 || market.desks[0].id != r.maker {
        return Err(stale().into());
    }
    offer.verify(&w.chain, quote_time(&view))?;
    // rfq_leg saves the reservation and opening before its proof can leave
    // the wallet. Later invocations refuse to submit another leg for this hash.
    let payment = RfqPayment {
        position: r.buy.position,
        shares: terms.proceeds,
        precommitment: offer.receive,
    };
    let proved = w
        .rfq_leg(
            r.sell.position,
            terms.shares,
            &format!("{:#x}", q.maker_precommitment),
            hash,
            q.adapter,
            terms.deadline,
            None,
            Some(&r.inputs),
            None,
            Some(payment),
        )
        .await?;
    if proved["note"] != U256::from_be_bytes(q.maker_note.0).to_string()
        || proved["receives"] != U256::from_be_bytes(q.taker_note.0).to_string()
    {
        return Err(invalid().next(follow(hash)).into());
    }
    let mut out = offer.report(w, &terms)?;
    out["action"] = json!("rfq.accept");
    out["next"] = json!([follow(hash)]);
    out["settled"] = json!(false);
    if relay::now() >= terms.valid_until {
        out["stage"] = json!("expired_before_submission");
        return Ok(out);
    }
    out["execute"] = json!(true);
    let body = json!({"quoteId":q.quote_id,"leg":proved["leg"]});
    // Even a lost response may mean a submitted trade. Surface the existing
    // recovery handle and never silently switch route or resubmit a proof.
    let reply = market.post("/relay/rfq/accept", body).await;
    out["stage"] = json!(match reply {
        Ok(ref v)
            if v["tradeHash"] == json!(hash)
                && matches!(
                    v["state"].as_str(),
                    Some("proving" | "settling" | "settled")
                ) =>
            "submitted",
        _ => "submission_unknown",
    });
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::bucket;

    #[test]
    fn sale_size_matches_the_app_without_rounding_up() {
        // Same token examples as apps/web/src/rfq-route.test.ts.
        for (n, expected) in [
            (1_234_560_000, 1_200_000_000),
            (12_345_600_000_000_000, 12_000_000_000_000_000),
            (99_000_000, 99_000_000),
            (100_999_999, 100_000_000),
            (19_999_999, 19_000_000),
        ] {
            assert_eq!(bucket(n), expected);
        }
        for n in [
            0,
            1,
            7,
            10,
            99,
            109,
            1099,
            123_456_789,
            10u128.pow(24) + 1,
            u128::MAX,
        ] {
            let rounded = bucket(n);
            assert!(rounded <= n && n - rounded <= n / 10);
            assert_eq!(bucket(rounded), rounded);
        }
    }
}
