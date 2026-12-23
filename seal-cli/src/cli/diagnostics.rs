//! Public deployment information and setup checks. These paths never construct
//! a signer, take a wallet lock or decrypt account data.
use anyhow::Result;
use serde_json::{Value, json};

use super::{Chain, Cli, Config, Problem, U256, chain, deposit_address};

pub(super) fn deployment(cli: &Cli) -> Result<Config> {
    let path = cli.config.as_deref().ok_or_else(Problem::setup)?;
    Config::read(path).map_err(|_| {
        Problem::new(
            "invalid_config",
            "Cannot read a valid deployment. Check --config, chainId and sealPool.pool.",
        )
        .field("config")
        .next(json!({"action":"doctor"}))
        .into()
    })
}

pub(super) async fn doctor(cli: &Cli, check_rpc: bool) -> Result<Value> {
    let mut report = json!({
        "mode":"live","deployment":"missing","rpc":"unchecked",
        "signer":if cli.key_file.is_some() || (cli.raw_keys && std::env::var_os("SEAL_SENDER_PRIVATE_KEY").is_some()) {
            "configured"
        } else { "missing" },
        "wallet":"unchecked","sync":"unchecked","relayer":"missing",
        "next":[]
    });
    if cli.config.is_none() {
        report["next"] = json!(Problem::setup().next);
        return Ok(report);
    }
    let Ok(config) = deployment(cli) else {
        report["deployment"] = json!("invalid");
        report["next"] = json!([{"action":"doctor","field":"config"}]);
        return Ok(report);
    };
    report["deployment"] = json!("configured");
    report["chainId"] = json!(config.chain_id);
    report["pool"] = json!(config.pool().pool);
    report["relayer"] = json!(deposit_address::relayer_state(&config));
    report["depositAddress"] = deposit_address::capabilities(&config, None);
    if cli.rpc_url.is_none() && config.rpc_url.is_none() {
        report["rpc"] = json!("missing");
    } else if let Ok(chain) = Chain::new(config, cli.rpc_url.clone()) {
        if check_rpc {
            match chain.rpc_chain_id().await {
                Ok(id) => {
                    report["observedChainId"] = json!(id.to_string());
                    report["rpc"] = json!(if id == U256::from(chain.chain_id()) {
                        "ok"
                    } else {
                        "wrong_chain"
                    });
                }
                Err(_) => report["rpc"] = json!("unavailable"),
            }
        }
    } else {
        report["rpc"] = json!("invalid");
    }
    report["next"] = match report["rpc"].as_str() {
        Some("ok") => json!([{"action":"capabilities"}]),
        Some("unchecked") => json!([{"action":"doctor","checkRpc":true}]),
        _ => json!([{"action":"doctor","field":"rpcUrl","checkRpc":true}]),
    };
    Ok(report)
}

/// Only the preflight RPC request is safe to retry automatically. Once an
/// action has started, an RPC failure can mean the outcome is unknown.
pub(super) async fn check_chain(chain: &Chain) -> Result<()> {
    let id = chain.rpc_chain_id().await.map_err(|_| {
        let mut problem = Problem::new("rpc_unavailable", "The RPC did not return its chain ID.")
            .field("rpcUrl")
            .next(json!({"action":"doctor","checkRpc":true}));
        problem.retryable = true;
        problem
    })?;
    if id != U256::from(chain.chain_id()) {
        return Err(Problem::new(
            "wrong_chain",
            format!(
                "The RPC serves chain {id}. This deployment requires chain {}.",
                chain.chain_id()
            ),
        )
        .field("rpcUrl")
        .next(json!({"action":"doctor","checkRpc":true}))
        .into());
    }
    Ok(())
}

pub(super) async fn capabilities(chain: &Chain) -> Result<Value> {
    check_chain(chain).await?;
    let listed = chain::registered(chain).await?;
    let positions: Vec<_> = listed.iter().map(|p| p.json(&chain.config)).collect();
    let pool = chain.config.pool();
    Ok(json!({
        "mode":"live", "chainId":chain.chain_id(), "pool":chain.pool, "positions":positions,
        "configuredAdapters":{"intent":pool.intent_adapter,"rfq":pool.rfq_adapter,"convert":pool.convert_adapter},
        "privateQuotes":{"configured":super::rfq::configured(chain),"testOnly":true,
            "allowPublicFallback":false,"makerAvailability":"unchecked","check":"rfq makers"},
        "depositAddress":deposit_address::capabilities(&chain.config,Some(&listed)),
        "publicReads":["positions","capabilities","intent quote","intent fill (review)","invoice verify","rfq makers"],
        "payments":{"route":"wallet","units":"shares","delivery":"file",
            "relayer":{"available":false,"reason":"unsupported_by_cli"}},
        "wallet":"unchecked"
    }))
}

/// Filter the existing live report, retaining all positions for the chosen
/// token. Labels are for display only. Never pick between ambiguous symbols.
pub(super) fn filter_balance(mut report: Value, asset: &str, notes: bool) -> Result<Value> {
    let balances = report["balances"].as_array_mut().expect("wallet balances");
    balances.retain(|row| {
        let pos = &row["position"];
        ["symbol", "token"].iter().any(|key| {
            pos[key]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(asset))
        })
    });
    let Some(first) = balances.first() else {
        return Err(Problem::new(
            "unknown_asset",
            "No matching asset. See `seal positions` for token addresses.",
        )
        .field("asset")
        .next(json!({"action":"positions"}))
        .into());
    };
    if balances
        .iter()
        .any(|b| b["position"]["token"] != first["position"]["token"])
    {
        return Err(Problem::new(
            "ambiguous_asset",
            "Multiple tokens use this symbol. Pass a token address to --asset.",
        )
        .field("asset")
        .next(json!({"action":"positions"}))
        .into());
    }
    let ids: Vec<_> = balances
        .iter()
        .map(|b| b["position"]["id"].clone())
        .collect();
    for key in ["notes", "payments"] {
        if notes {
            report[key]
                .as_array_mut()
                .expect("wallet notes")
                .retain(|n| ids.contains(&n["position"]));
        } else {
            report.as_object_mut().expect("wallet report").remove(key);
        }
    }
    Ok(report)
}
