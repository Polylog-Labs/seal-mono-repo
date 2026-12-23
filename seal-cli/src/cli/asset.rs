//! Resolve one idle asset in a checked deployment. A token address disambiguates
//! duplicate labels. Never infer a decimal scale from a familiar symbol.
use super::Problem;
use crate::{
    abi::IERC20,
    chain::{Chain, Listed},
    config::Config,
};
use alloy::primitives::{Address, B256, U256};
use anyhow::Result;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct IdleAsset {
    pub position: U256,
    pub token: Address,
    pub symbol: String,
    pub decimals: u8,
}

impl IdleAsset {
    pub fn select(config: &Config, listed: &[Listed], input: &str) -> Result<Self> {
        let supplied = input.parse::<Address>().ok();
        let mut rows = listed
            .iter()
            .filter(|p| p.position.mode == 0)
            .filter_map(|p| {
                let token = Address::from(p.position.token);
                let (Some(symbol), Some(decimals)) = config.label(B256::from(p.id), token, "idle")
                else {
                    return None;
                };
                (symbol.eq_ignore_ascii_case(input) || Some(token) == supplied)
                    .then_some((p.id, token, symbol, decimals))
            });
        let (position, token, symbol, decimals) = rows.next().ok_or_else(|| {
            Problem::new(
                "unsupported_asset",
                "Choose a registered idle asset from this deployment.",
            )
            .field("asset")
            .next(serde_json::json!({"action":"positions"}))
        })?;
        if rows.next().is_some() {
            return Err(Problem::new(
                "ambiguous_asset",
                "Multiple positions match. Specify the token contract.",
            )
            .field("asset")
            .into());
        }
        if position != U256::from_be_slice(token.as_slice())
            || token.is_zero() != (symbol == "ETH")
            || (token.is_zero() && decimals != 18)
            || decimals > 38
            || symbol.is_empty()
            || symbol.len() > 24
            || !symbol
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
        {
            return Err(mismatch().into());
        }
        Ok(Self {
            position,
            token,
            symbol: symbol.to_owned(),
            decimals,
        })
    }

    pub async fn verify(&self, chain: &Chain, block: &str) -> Result<()> {
        if !self.token.is_zero()
            && (chain
                .rpc
                .call(self.token, IERC20::decimalsCall {}, block)
                .await?
                != self.decimals
                || chain
                    .rpc
                    .call(self.token, IERC20::symbolCall {}, block)
                    .await?
                    != self.symbol)
        {
            return Err(mismatch().into());
        }
        Ok(())
    }
}

fn mismatch() -> Problem {
    Problem::new(
        "asset_mismatch",
        "Token, symbol or decimal scale does not match the deployment. Stop and check the asset.",
    )
}
