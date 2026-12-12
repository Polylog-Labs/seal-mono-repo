//! The adapters' action hashes, bound into a proof's ctx (docs/SPEC.md §4.3, §4.4):
//!
//! * `seal-stark intent-hash --chain-id N --adapter A --sell-position HEX --sell-shares N
//!   --buy-position HEX --start N --end N --auction-start T --auction-end T --expires T
//!   --receive-pre HEX --nonce HEX`: `IntentAdapter.intentHash`.
//! * `seal-stark trade-hash --chain-id N --adapter A --maker-note HEX --taker-note HEX --deadline T
//!   --nonce HEX`: `RfqAdapter.tradeHash`.

use anyhow::Result;
use seal_client::codec::{addr, addr_word, hex, keccak, u_word, word};
use seal_client::notes::Position;
use seal_core::domains::{INTENT_DOMAIN, RFQ_DOMAIN};

use crate::args::Args;

/// `IntentAdapter.IntentTerms` (SPEC §4.3).
#[derive(Clone, Copy, Debug)]
pub struct IntentTerms {
    pub sell: Position,
    pub sell_shares: u128,
    pub buy: Position,
    pub start: u128,
    pub end: u128,
    pub auction_start: u64,
    pub auction_end: u64,
    pub expires_at: u64,
    pub receive_pre: [u8; 32],
    pub nonce: [u8; 32],
}

impl IntentTerms {
    /// The ABI words of the terms, in declaration order.
    pub fn words(&self) -> [[u8; 32]; 10] {
        [
            self.sell.word(),
            u_word(self.sell_shares),
            self.buy.word(),
            u_word(self.start),
            u_word(self.end),
            u_word(self.auction_start as u128),
            u_word(self.auction_end as u128),
            u_word(self.expires_at as u128),
            self.receive_pre,
            self.nonce,
        ]
    }
}

/// `keccak256(abi.encode(INTENT_DOMAIN, chainId, adapter, terms))`, INTENT_DOMAIN =
/// `keccak256("pq3.intent.dutch")`.
pub fn intent_hash(chain_id: u64, adapter: &[u8; 20], t: &IntentTerms) -> [u8; 32] {
    let mut b = keccak(INTENT_DOMAIN.as_bytes()).to_vec();
    b.extend_from_slice(&u_word(chain_id as u128));
    b.extend_from_slice(&addr_word(adapter));
    t.words().iter().for_each(|w| b.extend_from_slice(w));
    keccak(&b)
}

/// `keccak256(abi.encode(RFQ_DOMAIN, chainId, adapter, makerNote, takerNote, deadline, nonce))`,
/// RFQ_DOMAIN = `keccak256("pq3.rfq")`.
pub fn trade_hash(
    chain_id: u64,
    adapter: &[u8; 20],
    maker_note: &[u8; 32],
    taker_note: &[u8; 32],
    deadline: u64,
    nonce: &[u8; 32],
) -> [u8; 32] {
    let mut b = keccak(RFQ_DOMAIN.as_bytes()).to_vec();
    b.extend_from_slice(&u_word(chain_id as u128));
    b.extend_from_slice(&addr_word(adapter));
    b.extend_from_slice(maker_note);
    b.extend_from_slice(taker_note);
    b.extend_from_slice(&u_word(deadline as u128));
    b.extend_from_slice(nonce);
    keccak(&b)
}

/// `seal-stark intent-hash`.
pub fn intent_hash_cmd(a: &Args) -> Result<()> {
    let t = IntentTerms {
        sell: Position::parse(a.req("--sell-position")?)?,
        sell_shares: a.num("--sell-shares", None)?,
        buy: Position::parse(a.req("--buy-position")?)?,
        start: a.num("--start", None)?,
        end: a.num("--end", None)?,
        auction_start: a.num("--auction-start", None)?,
        auction_end: a.num("--auction-end", None)?,
        expires_at: a.num("--expires", None)?,
        receive_pre: word(a.req("--receive-pre")?)?,
        nonce: word(a.req("--nonce")?)?,
    };
    println!(
        "{}",
        hex(&intent_hash(
            a.num("--chain-id", None)?,
            &addr(a.req("--adapter")?)?,
            &t
        ))
    );
    Ok(())
}

/// `seal-stark trade-hash`.
pub fn trade_hash_cmd(a: &Args) -> Result<()> {
    let h = trade_hash(
        a.num("--chain-id", None)?,
        &addr(a.req("--adapter")?)?,
        &word(a.req("--maker-note")?)?,
        &word(a.req("--taker-note")?)?,
        a.num("--deadline", None)?,
        &word(a.req("--nonce")?)?,
    );
    println!("{}", hex(&h));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A trade hash changes with every field.
    #[test]
    fn trade_hash_binds_its_fields() {
        let base = trade_hash(1, &[1; 20], &[2; 32], &[3; 32], 4, &[5; 32]);
        assert_ne!(
            base,
            trade_hash(1, &[1; 20], &[3; 32], &[2; 32], 4, &[5; 32])
        );
        assert_ne!(
            base,
            trade_hash(2, &[1; 20], &[2; 32], &[3; 32], 4, &[5; 32])
        );
    }
}
