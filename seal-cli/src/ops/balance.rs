//! Balance summaries keep total shares and individual notes for the maker.
//! Available shares are distinct from the redemption estimate for all shares.
use alloy::primitives::U256;
use anyhow::Result;
use serde_json::{Value, json};

use super::{Kind, Owned, View, Wallet, payment_json};
use crate::wallet::pending_holds;

impl Wallet {
    pub async fn balances(&mut self) -> Result<Value> {
        let view = self.sync().await?;
        let notes = self.notes(&view)?;
        self.balances_at(&view, &notes).await
    }

    pub async fn balances_at(&self, view: &View, notes: &[Owned]) -> Result<Value> {
        let reserved = self.order_holds(view);
        let pending = pending_holds(&self.state.in_flight, view.head_time());
        let sk = self.keys.sk();
        let mut rows = Vec::new();
        for listed in &view.positions {
            let mut shares = U256::ZERO;
            let mut available = Vec::new();
            let mut claimable = U256::ZERO;
            let mut outgoing = U256::ZERO;
            let mut in_flight = U256::ZERO;
            for n in notes
                .iter()
                .filter(|n| n.id == listed.id && !n.spent && n.shares > 0)
            {
                let value = U256::from(n.shares);
                match n.kind {
                    Kind::Note => {
                        shares += value;
                        if pending.contains(&n.nf) {
                            in_flight += value;
                        } else if !reserved.contains(&n.nf) && n.file.sk == sk {
                            available.push(value);
                        }
                    }
                    Kind::Claimable if !pending.contains(&n.nf) => claimable += value,
                    Kind::Refundable => outgoing += value,
                    _ => {}
                }
            }
            available.sort_unstable_by(|a, b| b.cmp(a));
            let free: U256 = available.iter().copied().sum();
            let single: U256 = available.iter().take(2).copied().sum();
            let assets = if shares.is_zero() {
                U256::ZERO
            } else {
                self.preview_redeem(listed.id, shares).await?
            };
            rows.push(json!({
                "position":listed.json(&self.chain.config),
                "shares":shares.to_string(), "assets":assets.to_string(),
                "availableShares":free.to_string(),"heldShares":(shares-free).to_string(),
                "maxSingleSpendShares":single.to_string(), "inFlightShares":in_flight.to_string(),
                "claimableShares":claimable.to_string(),"pendingOutgoingShares":outgoing.to_string(),
            }));
        }
        let held: Vec<Value> = notes
            .iter()
            .filter(|n| n.kind == Kind::Note && !n.spent && n.shares > 0)
            .map(|n| n.json(reserved.contains(&n.nf) || pending.contains(&n.nf)))
            .collect();
        let payments: Vec<Value> = notes
            .iter()
            .filter(|n| n.kind != Kind::Note && !n.spent)
            .map(payment_json)
            .collect();
        Ok(
            json!({"block":view.head.number.to_string(), "blockHash":view.head.hash,
            "balances":rows, "notes":held, "payments":payments}),
        )
    }
}
