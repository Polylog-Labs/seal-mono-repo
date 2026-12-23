//! The deployment file (`--config`): the chain, its RPC, and the `sealPool` section naming the
//! hash-based pool and its adapters.

use std::{fs, path::Path};

use alloy::primitives::{Address, B256};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub chain_id: u64,
    pub rpc_url: Option<String>,
    pub relayer_url: Option<String>,
    pub seal_pool: SealPoolConfig,
    #[serde(default)]
    pub tokens: Vec<ConfiguredToken>,
}

/// `sealPool`: the pool, the block it was deployed at, and its adapters.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealPoolConfig {
    pub pool: Address,
    #[serde(default)]
    pub from_block: u64,
    pub intent_adapter: Option<Address>,
    pub rfq_adapter: Option<Address>,
    pub convert_adapter: Option<Address>,
    pub deposit_address_factory: Option<Address>,
    pub deposit_address_implementation: Option<Address>,
    #[serde(default, deserialize_with = "position_labels")]
    positions: Vec<PositionLabel>,
}

/// Optional display metadata from the web deployment. An unrecognized entry
/// must not prevent the CLI from reading the pool for recovery or withdrawal.
#[derive(Debug, Clone, Deserialize)]
struct PositionLabel {
    id: B256,
    token: Address,
    mode: String,
    symbol: String,
    decimals: u8,
}

fn position_labels<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<PositionLabel>, D::Error> {
    let Value::Array(rows) = Value::deserialize(d)? else {
        return Ok(Vec::new());
    };
    Ok(rows
        .into_iter()
        .filter_map(|row| serde_json::from_value(row).ok())
        .collect())
}

/// A token the deployment names, with what the chain may not say (ETH has no contract).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfiguredToken {
    pub address: Option<Address>,
    pub symbol: Option<String>,
    pub decimals: Option<u8>,
}

impl Config {
    pub fn read(path: &Path) -> Result<Self> {
        let text = fs::read_to_string(path)
            .with_context(|| format!("cannot read deployment {}", path.display()))?;
        let config: Config = serde_json::from_str(&text).context("invalid deployment file")?;
        ensure!(
            config.chain_id != 0 && config.chain_id <= 9_007_199_254_740_991,
            "invalid chain id in the deployment"
        );
        Ok(config)
    }

    pub fn pool(&self) -> &SealPoolConfig {
        &self.seal_pool
    }

    pub fn label(&self, id: B256, token: Address, mode: &str) -> (Option<&str>, Option<u8>) {
        if let Some(t) = self
            .tokens
            .iter()
            .find(|t| t.address.unwrap_or(Address::ZERO) == token)
        {
            return (t.symbol.as_deref(), t.decimals);
        }
        let mut rows = self.seal_pool.positions.iter().filter(|p| p.id == id);
        if let Some(p) = rows.next()
            && rows.next().is_none()
            && p.token == token
            && p.mode == mode
        {
            return (Some(&p.symbol), Some(p.decimals));
        }
        (None, None)
    }
}
