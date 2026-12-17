//! Follows the pool's finalized logs and its latest note count independently.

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
    tokio::join!(follow_tip(&api), follow_finalized(&api));
}

async fn follow_tip(api: &Api) {
    let rpc = api.rpc.background();
    let mut blocks = rpc.blocks();
    loop {
        let height = *blocks.borrow_and_update();
        if height > 0 {
            // A failed read leaves the previous timestamp intact. Wallets ignore stale hints.
            let _ = api.history.refresh_tip(&rpc, height).await;
        }
        if blocks.changed().await.is_err() {
            return;
        }
    }
}

async fn follow_finalized(api: &Api) {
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
            Ok(()) if failing => {
                failing = false;
                log("pool history resumed", json!({}));
            }
            Err(_) if !failing => {
                failing = true;
                log(
                    "pool history delayed",
                    json!({"fix":"Retrying finalized history. If this persists, check that SEAL_RPC_URL serves pool logs from deployment."}),
                );
            }
            _ => {}
        }
    }
}
