//! Local payout limits. Reserve before submission so a crash between signing
//! and receipt cannot restore spending capacity. No trade or client identifiers.
use super::{MakerConfig, Venue};
use crate::runtime::standalone::replace_private;
use alloy::primitives::{Address, U256};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    fs::{self, File},
    io::ErrorKind,
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
};

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Payouts {
    pub day: u64,
    pub paid_today: BTreeMap<U256, U256>,
    pub window: VecDeque<(u64, U256, U256)>,
    pub halted: Option<(String, u64)>,
}

impl Payouts {
    /// Keep one total per position and UTC minute. Using the last second of
    /// the minute can hold capacity for up to 59 extra seconds, never less.
    /// Retain the tuple format so any existing exact entries still count.
    pub(super) fn charge_window(&mut self, start: u64, now: u64, position: U256, shares: U256) {
        self.window.retain(|(at, _, _)| *at >= start);
        let end = now.saturating_add(59 - now % 60);
        if let Some((_, _, total)) = self
            .window
            .iter_mut()
            .rev()
            .find(|(at, p, _)| *at == end && *p == position)
        {
            *total = total.saturating_add(shares);
        } else {
            self.window.push_back((end, position, shares));
        }
    }
}

pub(super) struct Ledger {
    path: PathBuf,
    identity: (u64, Address, Address),
    _lock: File,
}

impl Ledger {
    pub fn open(config: &MakerConfig, venue: Venue) -> Result<(Option<Self>, Payouts)> {
        if config.paper || !config.rails.persist_limits {
            return Ok((None, Payouts::default()));
        }
        let wallet = std::path::absolute(config.db.as_ref().context("Missing maker database")?)?;
        let path = wallet.with_added_extension("rfq-limits");
        let lock_path = path.with_added_extension("lock");
        let (lock, new) = match File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&lock_path)
        {
            Ok(lock) => (lock, true),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                (File::options().write(true).open(lock_path)?, false)
            }
            Err(error) => return Err(error.into()),
        };
        lock.try_lock().context("Maker limits already in use")?;
        let ledger = Self {
            path,
            identity: (venue.chain_id, venue.pool, venue.adapter),
            _lock: lock,
        };
        let payouts = match fs::read(&ledger.path) {
            Ok(bytes) => {
                let (identity, payouts): ((u64, Address, Address), Payouts) =
                    serde_json::from_slice(&bytes).context("Invalid maker limits")?;
                ensure!(
                    identity == ledger.identity,
                    "Maker limits for another deployment"
                );
                payouts
            }
            Err(error) if new && error.kind() == ErrorKind::NotFound => {
                let payouts = Payouts::default();
                ledger.save(&payouts)?;
                payouts
            }
            Err(error) => return Err(error).context("Cannot restore maker limits"),
        };
        Ok((Some(ledger), payouts))
    }

    pub fn save(&self, payouts: &Payouts) -> Result<()> {
        replace_private(&self.path, &serde_json::to_vec(&(self.identity, payouts))?)
    }
}
