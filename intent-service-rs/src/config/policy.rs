//! The operator's policy: what quotes charge and how long they last, and the executor's limits.
//!
//! A saved configuration keeps only the policy an operator chose, under `overrides`, which `set`
//! writes. Every other policy field takes this release's default each time the configuration
//! loads, so a later release can change a default and every relayer that never chose otherwise
//! follows it. Identity, keys, the deployment and the other operator settings stay where they are.
//!
use anyhow::{Result, ensure};
use serde_json::{Map, Value, json};

/// The key of the operator's choices in a saved configuration.
pub const OVERRIDES: &str = "overrides";

/// Policy fields: pricing and limits with a release default. `actionGas` is not among them: its
/// keys say which operations the deployment enables.
pub const FIELDS: [&str; 15] = [
    "depositScreening",
    "serviceMarkupBps",
    "serviceMarkupBpsByOperation",
    "minimumProfitWei",
    "quoteSeconds",
    "maxBlockAgeSeconds",
    "gasHeadroomBps",
    "maxFeePerGasWei",
    "maxTransactionWei",
    "dailyBudgetWei",
    "rootCommitBudgetWei",
    "feeClaimGas",
    "unsignedBytes",
    "confirmations",
    "workDifficulty",
];

/// This release's defaults: quotes charge 10% over the network cost (`serviceMarkupBps` 1000)
/// with no floor and last three minutes.
pub fn defaults() -> Value {
    json!({
        "depositScreening": false,
        "serviceMarkupBps": super::pricing_defaults::service_markup_bps(),
        "serviceMarkupBpsByOperation": {},
        "minimumProfitWei": super::pricing_defaults::minimum_profit_wei(),
        "quoteSeconds": super::pricing_defaults::quote_seconds(),
        "maxBlockAgeSeconds": 120,
        "gasHeadroomBps": 12500,
        "maxFeePerGasWei": "50000000000",
        "maxTransactionWei": "100000000000000000",
        "dailyBudgetWei": "200000000000000000",
        "rootCommitBudgetWei": super::pricing_defaults::root_commit_budget_wei(),
        "feeClaimGas": 6000000,
        "unsignedBytes": 98304,
        "confirmations": 12,
        "workDifficulty": 16,
    })
}

/// The configuration a saved one (current form) runs with: this release's defaults, the saved
/// settings, then the overrides. `overrides` stays, so the configuration knows which are its own.
pub fn effective(saved: &Value) -> Result<Value> {
    let saved = saved.as_object().ok_or_else(|| {
        anyhow::anyhow!(super::ConfigurationFailure(
            "The saved configuration must be a JSON object."
        ))
    })?;
    ensure!(
        !saved.contains_key("feeOwnerKeyHash")
            && FIELDS.iter().all(|field| !saved.contains_key(*field)),
        super::ConfigurationFailure(
            "Use feePrecommitment for the fee identity and place operator policy under overrides."
        )
    );
    if let Some(overrides) = saved.get(OVERRIDES) {
        ensure!(
            overrides
                .as_object()
                .is_some_and(|settings| settings.keys().all(|key| FIELDS.contains(&key.as_str()))),
            super::ConfigurationFailure(
                "overrides must be an object containing only supported policy fields."
            )
        );
    }
    let mut config = defaults();
    for (field, value) in saved {
        config[field] = value.clone();
    }
    if let Some(overrides) = saved.get(OVERRIDES).and_then(Value::as_object) {
        for (field, value) in overrides {
            config[field] = value.clone();
        }
    }
    Ok(config)
}

/// The saved form of an effective configuration: no policy at the top level, and each override
/// with the value the configuration runs with (a lowered `quoteSeconds`, say). Defaults are never
/// written, so a later release can change them.
pub fn saved(mut config: Value) -> Result<Value> {
    let fields = config.as_object_mut().ok_or_else(|| {
        anyhow::anyhow!(super::ConfigurationFailure(
            "The configuration must be a JSON object."
        ))
    })?;
    let chosen: Vec<String> = fields
        .get(OVERRIDES)
        .and_then(Value::as_object)
        .map(|overrides| overrides.keys().cloned().collect())
        .unwrap_or_default();
    let mut overrides = Map::new();
    for field in FIELDS {
        let value = fields.remove(field);
        if chosen.iter().any(|chosen| chosen == field) {
            // A field serialization leaves out when empty is chosen empty.
            let value = value.unwrap_or_else(|| defaults()[field].clone());
            overrides.insert(field.to_owned(), value);
        }
    }
    fields.remove(OVERRIDES);
    if !overrides.is_empty() {
        fields.insert(OVERRIDES.to_owned(), Value::Object(overrides));
    }
    Ok(config)
}

/// Each policy field of an effective configuration: the value it runs with, and whether it is
/// this release's `default` or the operator's `override`.
pub fn report(config: &Value) -> Value {
    let chosen = config.get(OVERRIDES).and_then(Value::as_object);
    FIELDS
        .iter()
        .map(|field| {
            let value = config
                .get(*field)
                .cloned()
                .unwrap_or_else(|| defaults()[*field].clone());
            let source = if chosen.is_some_and(|chosen| chosen.contains_key(*field)) {
                "override"
            } else {
                "default"
            };
            (
                (*field).to_owned(),
                json!({"value": value, "source": source}),
            )
        })
        .collect::<Map<_, _>>()
        .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_only_explicit_overrides_and_the_current_fee_identity() {
        assert_eq!(effective(&json!({})).unwrap()["quoteSeconds"], 180);
        assert_eq!(
            effective(&json!({"overrides":{"quoteSeconds":90}})).unwrap()["quoteSeconds"],
            90
        );
        for invalid in [
            json!({"quoteSeconds":90}),
            json!({"feeOwnerKeyHash":"1"}),
            json!({"overrides":[]}),
            json!({"overrides":{"pool":"0x1"}}),
        ] {
            assert!(effective(&invalid).is_err());
        }
    }
}
