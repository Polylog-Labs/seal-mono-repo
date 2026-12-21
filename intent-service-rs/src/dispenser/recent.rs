//! A new Sepolia payment can be mined well before the wallet history finalizes it.
//! Keep this short, replaceable view out of that append-only history. Query the pool's
//! public transfer events, never a donor's secret or commitment, once per observed head.
use super::payment::{Funded, Payment};
use crate::{
    domain::abi::SealPool::Transact,
    transport::{
        api::Api,
        rpc::{self, Head, Rpc},
    },
};
use alloy::{
    primitives::{Address, B256, Bytes},
    sol_types::SolEvent,
};
use anyhow::{Result, ensure};
use serde_json::json;
use std::collections::HashMap;
use tokio::sync::Mutex;

const WINDOW: u64 = 512;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Block {
    pub number: u64,
    pub hash: B256,
}

impl Block {
    /// A lagging node or a missing header is inconclusive. Never discard inventory on an RPC error.
    pub async fn timestamp(self, rpc: &Rpc, head: &Head) -> Result<Option<u64>> {
        ensure!(self.number <= head.number, "Waiting for funding block");
        let header = rpc
            .request(
                "eth_getBlockByNumber",
                json!([format!("{:#x}", self.number), false]),
            )
            .await?;
        ensure!(
            rpc::number(&header["number"])? == self.number,
            "Unexpected funding block"
        );
        let hash: B256 = serde_json::from_value(header["hash"].clone())?;
        let time = rpc::number(&header["timestamp"])?;
        ensure!(
            time != 0 && time <= head.timestamp && !hash.is_zero(),
            "Invalid funding header"
        );
        Ok((hash == self.hash).then_some(time))
    }
}

struct Snapshot {
    head: B256,
    payments: HashMap<B256, (Block, u32)>,
}

#[derive(Default)]
pub(super) struct Recent(Mutex<Option<Snapshot>>);

impl Recent {
    async fn read(api: &Api, head: &Head, hash: B256) -> Result<Snapshot> {
        let pool = api.config.pool;
        let from = head
            .number
            .saturating_sub(WINDOW - 1)
            .max(api.config.deployment_block.unwrap_or_default());
        let filter = json!({"address": pool, "topics": [Transact::SIGNATURE_HASH]});
        let mut payments = HashMap::new();
        for log in api.rpc.logs(&filter, from, head.number).await? {
            let address: Address = serde_json::from_value(log["address"].clone())?;
            let number = rpc::number(&log["blockNumber"])?;
            ensure!(
                address == pool && log["removed"] != true && (from..=head.number).contains(&number),
                "Invalid transfer log"
            );
            let block = Block {
                number,
                hash: serde_json::from_value(log["blockHash"].clone())?,
            };
            let topics: Vec<B256> = serde_json::from_value(log["topics"].clone())?;
            let data: Bytes = serde_json::from_value(log["data"].clone())?;
            let event = Transact::decode_raw_log(topics, &data)?;
            // As in the finalized index, only the payment output qualifies. A repeat cannot
            // extend its lifetime. Leaf indices follow chain order even for unsorted RPC replies.
            let index = u32::try_from(event.firstIndex)?;
            let entry = payments.entry(event.cm0).or_insert((block, index));
            if index < entry.1 {
                *entry = (block, index);
            }
        }
        api.rpc.canonical(head).await?;
        Ok(Snapshot {
            head: hash,
            payments,
        })
    }

    pub async fn find(&self, api: &Api, payment: &Payment, head: &Head) -> Result<Option<Funded>> {
        let hash = head.hash.parse::<B256>()?;
        let found = {
            let mut cache = self.0.lock().await;
            if cache.as_ref().is_none_or(|saved| saved.head != hash) {
                *cache = Some(Self::read(api, head, hash).await?);
            }
            cache
                .as_ref()
                .and_then(|s| s.payments.get(&payment.commitment))
                .copied()
        };
        let Some((block, index)) = found else {
            return Ok(None);
        };
        let Some(posted) = block.timestamp(&api.rpc, head).await? else {
            return Ok(None);
        };
        Ok(payment.funded(&api.config, index, posted, Some(block)))
    }
}
