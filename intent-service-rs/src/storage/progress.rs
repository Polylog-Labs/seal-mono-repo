//! Public observations only. Never include requests, signed bytes or provider errors.
use crate::transport::rpc::now;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc};
use tokio::sync::RwLock;

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub stage: String,
    pub revision: u64,
    pub updated_at: u64,
    pub attempt: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<u64>,
    pub history: Vec<Event>,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub stage: String,
    pub at: u64,
    pub revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
impl Progress {
    pub fn advance(&mut self, stage: &str, reason: Option<&str>, retry_at: Option<u64>) {
        self.retry_at = retry_at;
        if self.stage == stage && self.history.last().and_then(|e| e.reason.as_deref()) == reason {
            return;
        }
        self.revision += 1;
        self.updated_at = now();
        self.stage = stage.into();
        if stage == "picked_up" {
            self.attempt += 1;
        }
        self.history.push(Event {
            stage: stage.into(),
            at: self.updated_at,
            revision: self.revision,
            reason: reason.map(str::to_owned),
        });
        if self.history.len() > 24 {
            self.history.remove(0);
        }
    }
}
pub fn stage<'a>(state: &'a str, reason: Option<&str>) -> &'a str {
    match (state, reason) {
        ("rejected", Some("expired")) => "expired",
        ("rejected", Some("superseded")) => "superseded",
        ("rejected", Some("transaction_reverted")) => "reverted",
        _ => state,
    }
}
pub type Statuses = Arc<RwLock<BTreeMap<String, Value>>>;
#[derive(Clone)]
pub struct Reporter {
    pub statuses: Statuses,
    pub id: String,
}
tokio::task_local! { pub static REPORTER: Reporter; }
pub async fn report(stage: &str) {
    let Ok(reporter) = REPORTER.try_with(Clone::clone) else {
        return;
    };
    let mut statuses = reporter.statuses.write().await;
    let value = statuses
        .entry(reporter.id)
        .or_insert_with(|| json!({"state":"unknown"}));
    // Replaying exact bytes does not undo network acknowledgement.
    if stage == "executing"
        && matches!(
            value["executionState"].as_str(),
            Some("broadcast" | "confirmed")
        )
    {
        return;
    }
    let mut progress: Progress =
        serde_json::from_value(value["progress"].clone()).unwrap_or_default();
    progress.advance(stage, None, None);
    value["progress"] = json!(progress);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observations_are_bounded_and_polling_does_not_create_events() {
        let mut p = Progress::default();
        p.advance("picked_up", None, None);
        p.advance("picked_up", None, None);
        assert_eq!(p.attempt, 1);
        assert_eq!(p.revision, 1);
        for _ in 0..30 {
            p.advance("deferred", Some("rpc_unavailable"), Some(10));
            p.advance("picked_up", None, None);
        }
        assert_eq!(p.history.len(), 24);
        assert_eq!(p.attempt, 31);
        assert_eq!(p.retry_at, None);
    }
}
