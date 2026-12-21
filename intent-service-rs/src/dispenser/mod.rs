//! Optional Sepolia distribution of payments already created by wallet users.
//! No operator RPCs, signing or deposits. Only a supported Sepolia deployment
//! can open the dispenser and install its routes.
mod http;
mod payment;
mod store;
mod work;

#[cfg(test)]
mod tests;

use crate::{
    config::Config,
    transport::{api::Api, rpc::now},
};
use anyhow::{Result, ensure};
use hkdf::Hkdf;
use sha2::Sha256;
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

pub(crate) use http::routes;

pub(crate) fn supported(config: &Config) -> bool {
    config.chain_id == 11_155_111
        && !config.pool.is_zero()
        && config.deployment_block.is_some()
        && config.positions.iter().any(payment::eligible)
}

pub(crate) struct Dispenser {
    store: store::Store,
    puzzle_key: [u8; 32],
    transfers: Mutex<payment::Transfers>,
}

impl Dispenser {
    pub async fn cleanup(self: Arc<Self>) {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(300)).await;
            if self.store.cleanup(now()).await.is_err() {
                crate::runtime::diagnostics::log("dispenser_cleanup_failed", serde_json::json!({}));
            }
        }
    }

    pub async fn open(api: &Api) -> Result<Arc<Self>> {
        ensure!(supported(&api.config), "Unsupported testnet deployment");
        let pool = api.config.pool;
        let hkdf = Hkdf::<Sha256>::new(Some(pool.as_slice()), &api.admission_key);
        let mut storage = Zeroizing::new([0; 32]);
        let mut puzzle_key = [0; 32];
        hkdf.expand(b"seal.sepolia.dispenser.storage.v1", &mut storage[..])
            .expect("fixed size");
        hkdf.expand(b"seal.sepolia.dispenser.puzzle.v1", &mut puzzle_key)
            .expect("fixed size");
        let store = store::Store::open(api.db.clone(), pool, &storage).await?;
        store.cleanup(now()).await?;
        Ok(Arc::new(Self {
            store,
            puzzle_key,
            transfers: Mutex::default(),
        }))
    }
}
