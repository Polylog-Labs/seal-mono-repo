//! Reservations imported with an app account. Reporting and spending
//! must use the same set even when a new process opens the wallet.
use std::collections::HashSet;

use seal_core::hash::Digest;
use serde_json::Value;

use super::parse_digest;

/// Mirror the SDK's inFlightHoldsUntil and reservedByInFlight when reporting
/// a backup from the web app. Reported holds are keyed by nullifier so two
/// deposits to the same address for the same amount remain separate.
pub(crate) fn pending_holds(records: &[Value], now: u64) -> HashSet<Digest> {
    let mut pending = HashSet::new();
    for r in records {
        if matches!(r["state"].as_str(), Some("mined" | "expired" | "replaced"))
            || r["released"] == true
        {
            continue;
        }
        let mut until = r["deadline"]
            .as_u64()
            .or_else(|| r["deadline"].as_str()?.parse().ok())
            .unwrap_or(u64::MAX);
        if r["via"] == "wallet"
            && r["transactionHash"].is_null()
            && r["state"] != "broadcast"
            && let Some(created) = r["createdAt"].as_u64()
        {
            until = until.min(created / 1000 + 600);
        }
        if now <= until {
            for key in ["nullifiers", "notes"] {
                pending.extend(
                    r[key]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|n| parse_digest(n.as_str()?).ok()),
                );
            }
        }
    }
    pending
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn imported_holds_follow_chain_time_and_release_rules() {
        let mut record = json!({"state":"submitted","deadline":"1200","createdAt":100000,
            "via":"wallet","nullifiers":["1"],"notes":["2"]});
        let held = |r: &Value, now| pending_holds(std::slice::from_ref(r), now).len();
        assert_eq!(held(&record, 700), 2);
        assert_eq!(held(&record, 701), 0);
        record["state"] = json!("broadcast");
        assert_eq!(held(&record, 1200), 2);
        assert_eq!(held(&record, 1201), 0);
        record["state"] = json!("submitted");
        record["via"] = json!("relayer");
        assert_eq!(held(&record, 1200), 2);
        record["released"] = json!(true);
        assert_eq!(held(&record, 701), 0);
        record["released"] = json!(false);
        for state in ["expired", "mined", "replaced"] {
            record["state"] = json!(state);
            assert_eq!(held(&record, 1), 0);
        }
    }
}
