//! Follows the pool's finalized logs for `GET /history/logs`.

use std::{sync::Arc, time::Duration};

use serde_json::json;
use tokio::time;

use super::direct::log;
use crate::transport::api::Api;

/// Finality moves once an epoch; a minute keeps the newest blocks an app reads itself few.
const FOLLOW_SECONDS: u64 = 60;
/// A local chain mines when asked: its history follows within seconds.
const LOCAL_FOLLOW_SECONDS: u64 = 2;

/// Runs until the process stops. Does nothing without the pool's deployment block.
pub async fn run(api: Arc<Api>) {
    if api.config.deployment_block.is_none() {
        return;
    }
    let seconds = if [31337, 31338, 31339].contains(&api.config.chain_id) {
        LOCAL_FOLLOW_SECONDS
    } else {
        FOLLOW_SECONDS
    };
    let mut tick = time::interval(Duration::from_secs(seconds));
    tick.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    let mut failing = false;
    loop {
        tick.tick().await;
        // A scan nothing waits on: it yields to signing, admission and quotes.
        match api.history.refresh(&api.rpc.background()).await {
            Ok(()) => failing = false,
            Err(_) if !failing => {
                failing = true;
                log(
                    "pool history delayed",
                    json!({"reason":"eth_getLogs unavailable; apps read from their own RPC meanwhile"}),
                );
            }
            Err(_) => {}
        }
    }
}
