//! Read the hosted maker protocol used by the web app. Check the two
//! independent note commitments and adapter binding before reserving funds.
use alloy::{
    primitives::{Address, B256, U256, keccak256},
    sol_types::SolValue,
};
use anyhow::Result;
use seal_core::note;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{IdleAsset, Problem};
use crate::{
    chain::Chain,
    wallet::{NoteRef, b256, digest},
};

pub(super) fn invalid() -> Problem {
    Problem::new(
        "invalid_quote",
        "The maker's reply does not match the reviewed trade. Stop and check the deployment, pair and size.",
    )
}

pub(super) fn expired() -> Problem {
    Problem::new(
        "quote_expired",
        "This quote has too little time left. Request a fresh quote with approval.",
    )
}

fn integer(s: &str) -> Result<u128> {
    let n = s.parse::<u128>().map_err(|_| invalid())?;
    if n.to_string() != s {
        return Err(invalid().into());
    }
    Ok(n)
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Pair {
    sell_position: B256,
    buy_position: B256,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_shares: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Desk {
    pub id: String,
    pairs: Vec<Pair>,
    min_shares: String,
    max_shares: String,
    quote_seconds: u64,
    deadline_seconds: u64,
}

impl Desk {
    fn validate(&self) -> Result<()> {
        if !valid_id(&self.id)
            || self.quote_seconds == 0
            || self.quote_seconds > self.deadline_seconds
            || self.deadline_seconds > 600
            || integer(&self.min_shares)? > integer(&self.max_shares)?
        {
            return Err(invalid().into());
        }
        for pair in &self.pairs {
            if let Some(max) = &pair.max_shares {
                integer(max)?;
            }
        }
        Ok(())
    }

    pub fn supports(&self, sell: B256, buy: B256, shares: u128) -> bool {
        self.pairs.iter().any(|p| {
            p.sell_position == sell
                && p.buy_position == buy
                && p.max_shares
                    .as_deref()
                    .unwrap_or(&self.max_shares)
                    .parse::<u128>()
                    .is_ok_and(|n| shares <= n)
        }) && self.min_shares.parse::<u128>().is_ok_and(|n| shares >= n)
    }
}

pub(super) fn desks(value: Value) -> Result<Vec<Desk>> {
    let desks: Vec<Desk> =
        serde_json::from_value(value["makers"].clone()).map_err(|_| invalid())?;
    for desk in &desks {
        desk.validate()?;
    }
    Ok(desks)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Costs {
    network_shares: String,
    spread_shares: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Quote {
    pub quote_id: String,
    pub maker: String,
    pub adapter: Address,
    chain_id: String,
    sell_position: B256,
    buy_position: B256,
    pub sell_shares: String,
    pub buy_shares: String,
    pub maker_precommitment: B256,
    nonce: B256,
    pub deadline: String,
    pub valid_until: String,
    pub maker_note: B256,
    pub taker_note: B256,
    pub trade_hash: B256,
    costs: Option<Costs>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Review {
    pub origin: String,
    pub maker: String,
    pub pool: Address,
    pub sell: IdleAsset,
    pub buy: IdleAsset,
    pub shares: String,
    pub inputs: Vec<NoteRef>,
    pub may_commit_root: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Offer {
    pub review_id: B256,
    pub review: Review,
    pub receive: B256,
    pub quote: Quote,
}

fn commitment(asset: &IdleAsset, shares: u128, pre: B256) -> Result<B256> {
    let position = note::position_id(&asset.token.into_array(), 0);
    let pre = digest(pre).map_err(|_| invalid())?;
    Ok(b256(&note::commitment(&pre, &position, shares)))
}

impl Quote {
    fn hash(&self, chain: u64, deadline: u64) -> B256 {
        keccak256(
            (
                keccak256("pq3.rfq"),
                U256::from(chain),
                self.adapter,
                self.maker_note,
                self.taker_note,
                U256::from(deadline),
                self.nonce,
            )
                .abi_encode_params(),
        )
    }

    pub fn costs(&self) -> Value {
        json!(self.costs)
    }
}

pub(super) struct Terms {
    pub shares: u128,
    pub proceeds: u128,
    pub deadline: u64,
    pub valid_until: u64,
}

impl Offer {
    pub fn verify(&self, chain: &Chain, now: u64) -> Result<Terms> {
        let adapter = chain.config.pool().rfq_adapter.ok_or_else(invalid)?;
        if self.review.pool != chain.pool {
            return Err(invalid().into());
        }
        self.check(chain.chain_id(), adapter, now)
    }

    fn check(&self, chain: u64, adapter: Address, now: u64) -> Result<Terms> {
        let q = &self.quote;
        let r = &self.review;
        let shares = integer(&q.sell_shares)?;
        let proceeds = integer(&q.buy_shares)?;
        let valid_until = u64::try_from(integer(&q.valid_until)?).map_err(|_| invalid())?;
        let deadline = u64::try_from(integer(&q.deadline)?).map_err(|_| invalid())?;
        if !valid_id(&q.quote_id)
            || q.maker != r.maker
            || q.chain_id != chain.to_string()
            || q.adapter != adapter
            || q.sell_position != B256::from(r.sell.position)
            || q.buy_position != B256::from(r.buy.position)
            || q.sell_position == q.buy_position
            || q.sell_shares != r.shares
            || shares == 0
            || proceeds == 0
            || q.maker_precommitment == self.receive
            || valid_until > deadline
            || deadline > now.saturating_add(600)
            || q.maker_note != commitment(&r.sell, shares, q.maker_precommitment)?
            || q.taker_note != commitment(&r.buy, proceeds, self.receive)?
            || q.trade_hash != q.hash(chain, deadline)
        {
            return Err(invalid().into());
        }
        if let Some(costs) = &q.costs {
            integer(&costs.network_shares)?;
            integer(&costs.spread_shares)?;
        }
        // Same time budget for proving as the app's RFQ_ACCEPT_ALLOWANCE_SECONDS.
        if valid_until <= now.saturating_add(15) {
            return Err(expired().into());
        }
        Ok(Terms {
            shares,
            proceeds,
            deadline,
            valid_until,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(n: u8) -> IdleAsset {
        let token = Address::repeat_byte(n);
        IdleAsset {
            token,
            position: U256::from_be_slice(token.as_slice()),
            symbol: format!("TOKEN{n}"),
            decimals: 6,
        }
    }

    fn offer() -> Offer {
        let sell = asset(1);
        let buy = asset(2);
        let maker_precommitment = B256::repeat_byte(1);
        let receive = B256::repeat_byte(2);
        let mut quote = Quote {
            quote_id: "offer-1".into(),
            maker: "desk".into(),
            adapter: Address::repeat_byte(4),
            chain_id: "31337".into(),
            sell_position: sell.position.into(),
            buy_position: buy.position.into(),
            sell_shares: "100".into(),
            buy_shares: "90".into(),
            maker_precommitment,
            nonce: B256::repeat_byte(5),
            deadline: "1300".into(),
            valid_until: "1060".into(),
            maker_note: commitment(&sell, 100, maker_precommitment).unwrap(),
            taker_note: commitment(&buy, 90, receive).unwrap(),
            trade_hash: B256::ZERO,
            costs: Some(Costs {
                network_shares: "1".into(),
                spread_shares: "2".into(),
            }),
        };
        quote.trade_hash = quote.hash(31337, 1300);
        Offer {
            review_id: B256::repeat_byte(6),
            quote,
            receive,
            review: Review {
                origin: "https://example.com/".into(),
                maker: "desk".into(),
                pool: Address::repeat_byte(3),
                sell,
                buy,
                shares: "100".into(),
                inputs: vec![],
                may_commit_root: false,
            },
        }
    }

    #[test]
    fn stored_offer_must_match_the_reviewed_trade_and_the_receiving_wallet() {
        let original = offer();
        let adapter = original.quote.adapter;
        let stored = serde_json::to_value(&original).unwrap();
        let saved: Offer = serde_json::from_value(stored.clone()).unwrap();
        let terms = saved.check(31337, adapter, 1044).unwrap();
        assert_eq!((terms.shares, terms.proceeds), (100, 90));
        assert_eq!((terms.valid_until, terms.deadline), (1060, 1300));
        assert!(saved.check(31337, adapter, 1045).is_err());
        assert!(saved.check(31337, adapter, 699).is_err());
        assert!(saved.check(31339, adapter, 1000).is_err());
        assert!(saved.check(31337, Address::ZERO, 1000).is_err());
        for (path, wrong) in [
            ("/receive", json!(B256::repeat_byte(3))),
            ("/quote/quoteId", json!("bad\nid")),
            ("/quote/maker", json!("other")),
            ("/quote/sellPosition", json!(B256::ZERO)),
            ("/quote/buyPosition", json!(B256::ZERO)),
            ("/quote/sellShares", json!("99")),
            ("/quote/buyShares", json!("100")),
            ("/quote/makerPrecommitment", json!(original.receive)),
            ("/quote/makerNote", json!(B256::ZERO)),
            ("/quote/takerNote", json!(B256::ZERO)),
            ("/quote/nonce", json!(B256::ZERO)),
            ("/quote/tradeHash", json!(B256::ZERO)),
            ("/quote/deadline", json!("1299")),
            ("/quote/validUntil", json!("1301")),
            ("/quote/costs/networkShares", json!("-1")),
            ("/quote/costs/spreadShares", json!("1.5")),
        ] {
            let mut changed = stored.clone();
            *changed.pointer_mut(path).unwrap() = wrong;
            let result: Offer = serde_json::from_value(changed).unwrap();
            assert!(result.check(31337, adapter, 1000).is_err(), "{path}");
        }
    }

    #[test]
    fn makers_respect_pair_specific_limits_and_canonical_share_counts() {
        let sell = B256::repeat_byte(1);
        let buy = B256::repeat_byte(2);
        let mut response = json!({"makers":[{"id":"desk","pairs":[
            {"sellPosition":sell,"buyPosition":buy,"maxShares":"80"},
            {"sellPosition":buy,"buyPosition":sell}
        ],"minShares":"5","maxShares":"100","quoteSeconds":60,"deadlineSeconds":120}]});
        let desks = super::desks(response.clone()).unwrap();
        assert!(!desks[0].supports(sell, buy, 4));
        assert!(desks[0].supports(sell, buy, 5));
        assert!(desks[0].supports(sell, buy, 80));
        assert!(!desks[0].supports(sell, buy, 81));
        assert!(desks[0].supports(buy, sell, 100));
        assert!(!desks[0].supports(buy, sell, 101));
        response["makers"][0]["pairs"][0]["maxShares"] = json!("080");
        assert!(super::desks(response).is_err());
    }
}
