//! Decode the wallet's v0x10 #claim fragment (apps/web/src/seal-payments.ts).
//! Never accept a filename, a private wallet or an arbitrary redirect URL.
use crate::{
    config::{Config, PoolPosition},
    transport::history::History,
};
use alloy::primitives::{Address, B256};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use p3_field::{PrimeCharacteristicRing, PrimeField32};
use seal_core::{
    F,
    hash::{digest_word, word_digest},
    note::{pk, position_id},
    pending::{PendingNote, REFUND_DELAY, RHO_LEN},
    statement::scope,
};
use serde::Deserialize;
use std::collections::HashMap;
use zeroize::Zeroizing;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub(super) enum Asset {
    Usdc,
    Usdt,
}

impl Asset {
    pub fn of(position: &PoolPosition) -> Option<Self> {
        if !matches!(position.mode.as_str(), "idle" | "aave")
            || position.decimals != 6
            || position.token.is_zero()
        {
            return None;
        }
        match position.symbol.as_str() {
            "USDC" => Some(Self::Usdc),
            "USDT" => Some(Self::Usdt),
            _ => None,
        }
    }
}

pub(super) struct Payment {
    pub commitment: B256,
    pub asset: Asset,
    note: PendingNote,
    expires: u64,
}

pub(super) struct Funded {
    pub commitment: B256,
    pub asset: Asset,
    pub nullifier: B256,
    pub expires: u64,
    pub refund_after: u64,
    pub source: Option<super::recent::Block>,
}

fn take<const N: usize>(bytes: &mut &[u8]) -> Option<[u8; N]> {
    let (field, tail) = bytes.split_first_chunk()?;
    *bytes = tail;
    Some(*field)
}

impl Payment {
    pub fn decode(config: &Config, code: &str) -> Option<Self> {
        let decoded = Zeroizing::new(URL_SAFE_NO_PAD.decode(code).ok()?);
        let mut bytes = decoded.as_slice();
        if take::<1>(&mut bytes)? != [0x10]
            || u64::from_be_bytes(take(&mut bytes)?) != config.chain_id
            || Address::new(take(&mut bytes)?) != config.pool
        {
            return None;
        }
        let id = B256::new(take(&mut bytes)?);
        let position = config.positions.iter().find(|p| p.id == id)?;
        let asset = Asset::of(position)?;
        let shares = u128::from_be_bytes(take(&mut bytes)?);
        // The wallet permits up to 1,000 test units. Aave has six extra share decimals.
        let unit = if position.mode == "aave" {
            1_000_000_000_000
        } else {
            1_000_000
        };
        if shares == 0 || shares > 1_000 * unit {
            return None;
        }
        let recipient_pk = word_digest(&take(&mut bytes)?)?;
        let refund_pk = word_digest(&take(&mut bytes)?)?;
        let mut rho = [F::ZERO; RHO_LEN];
        for element in &mut rho {
            let value = u32::from_be_bytes(take(&mut bytes)?);
            if value >= F::ORDER_U32 {
                return None;
            }
            *element = F::from_u32(value);
        }
        let secret = word_digest(&take(&mut bytes)?)?;
        let commitment = B256::new(take(&mut bytes)?);
        let expires = u64::from_be_bytes(take(&mut bytes)?);
        if !bytes.is_empty()
            || expires == 0
            || expires > 8_640_000_000_000
            || pk(&secret) != recipient_pk
        {
            return None;
        }
        let note = PendingNote {
            asset: position_id(&position.token.into_array(), position.mode_number()),
            shares,
            recipient_pk,
            refund_pk,
            rho,
        };
        (digest_word(&note.commitment()) == commitment.0).then_some(Self {
            commitment,
            asset,
            note,
            expires,
        })
    }
}

/// Finalized history is append-only and bounded by the history service's log limit.
/// Only the first occurrence counts, even if somebody repeats a commitment.
#[derive(Default)]
pub(super) struct Transfers {
    seen: usize,
    leaves: HashMap<B256, (u32, u64)>,
}

impl Transfers {
    pub fn find(
        &mut self,
        config: &Config,
        history: &History,
        payment: &Payment,
    ) -> Option<Funded> {
        self.seen = history.visit_transfers(self.seen, |cm, index, time| {
            self.leaves.entry(cm).or_insert((index, time));
        });
        let (index, posted) = *self.leaves.get(&payment.commitment)?;
        payment.funded(config, index, posted, None)
    }
}

impl Payment {
    pub fn funded(
        &self,
        config: &Config,
        index: u32,
        posted: u64,
        source: Option<super::recent::Block>,
    ) -> Option<Funded> {
        let scope = scope(config.chain_id, &config.pool.into_array());
        // Expiry in the fragment is advisory. Never serve past the earliest possible refund.
        let refund_after = posted.checked_add(REFUND_DELAY)?;
        Some(Funded {
            commitment: self.commitment,
            asset: self.asset,
            nullifier: B256::new(digest_word(&self.note.nullifier(&scope, index))),
            expires: self.expires.min(refund_after),
            refund_after,
            source,
        })
    }
}
