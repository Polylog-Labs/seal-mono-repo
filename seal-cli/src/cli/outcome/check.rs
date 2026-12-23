//! Resume from a specific test transfer. Derive the next review from its
//! verified net credit and current chain time, without scheduling or signing.
use alloy::primitives::{Address, B256, U256};
use anyhow::Result;
use clap::Args;
use serde_json::{Value, json};

use super::{Goal, Problem};
use crate::{
    chain::{View, position_hex},
    cli::deposit_address::{Action, Credit, Target},
    wallet::Wallet,
};

#[derive(Args)]
pub(in crate::cli) struct Check {
    #[command(flatten)]
    intent: Goal,
    #[command(flatten)]
    target: Target,
    /// Gross amount sent from the wallet, before the sweep fee
    #[arg(long, allow_negative_numbers = true)]
    amount: String,
    /// Deposit address from the review
    #[arg(long)]
    address: Address,
    /// Original funding transaction hash
    #[arg(long)]
    transfer: B256,
    /// Required confirmations of the private credit, including its block
    #[arg(long, value_parser=clap::value_parser!(u32).range(1..))]
    confirmations: u32,
}

impl Check {
    pub(in crate::cli) fn status(&self) -> Action {
        Action::Status {
            target: self.target.clone(),
            address: self.address,
            transfer: Some(self.transfer),
            amount: Some(self.amount.clone()),
            chain_only: true,
        }
    }

    pub(in crate::cli) async fn advance(
        &self,
        w: &Wallet,
        view: &View,
        credit: Option<Credit>,
        out: &mut Value,
    ) -> Result<()> {
        let chain = &w.chain;
        let goal = self.intent.goal.as_str();
        out["goal"] = json!(goal);
        out["requiredConfirmations"] = json!(self.confirmations);
        out["execute"] = json!(false);
        let Some(credit) = credit else {
            return Ok(());
        };
        out["next"] = json!([]);
        if !credit.available {
            out["stage"] = json!("blocked");
            out["reason"] = json!("credit_unavailable");
            if goal == "earn" && out["credit"]["spent"] == true {
                super::earn::resume(
                    w,
                    view,
                    &credit,
                    self.confirmations,
                    self.intent.wait.expect("required hold").as_secs(),
                    out,
                )
                .await?;
            }
        } else if credit.confirmations < U256::from(self.confirmations) {
            out["stage"] = json!("confirming");
        } else {
            let shares = credit.shares.to_string();
            let position = position_hex(credit.id);
            match goal {
                "privacy" => {
                    let duration = self.intent.wait.expect("required hold").as_secs();
                    let until = credit.timestamp + U256::from(duration);
                    let left = until.saturating_sub(view.head.timestamp);
                    out["hold"] = json!({"startsAt":credit.timestamp.to_string(),"endsAt":until.to_string(),
                        "remainingSeconds":left.to_string(),"clock":"chain"});
                    if left.is_zero() {
                        out["stage"] = json!("ready_for_review");
                        out["next"] = json!([{"action":"withdraw.review","requiresInput":{"DESTINATION":"owner_verified_address"},
                            "args":["withdraw",position,shares,"--from-note",credit.note.to_string(),"--recipient","DESTINATION"]}]);
                    } else {
                        out["stage"] = json!("holding");
                        out["next"] =
                            json!([{"action":"outcome.check","afterTimestamp":until.to_string()}]);
                    }
                }
                "earn" => {
                    let aave = credit.id | (U256::ONE << 160);
                    if chain
                        .config
                        .pool()
                        .convert_adapter
                        .is_none_or(|a| a.is_zero())
                        || view.listed(aave).is_err()
                    {
                        out["stage"] = json!("blocked");
                        out["reason"] = json!("aave_unavailable");
                    } else {
                        out["stage"] = json!("ready_for_review");
                        out["next"] = json!([{"action":"convert.review","args":["convert",position,position_hex(aave),shares,"--from-note",credit.note.to_string()]}]);
                        out["hold"] = json!({"startsAfter":"confirmed_conversion","seconds":self.intent.wait.expect("required hold").as_secs().to_string()});
                    }
                }
                "trade" => {
                    let buy = self.intent.buy.as_deref().expect("required target");
                    let mut matches = view
                        .positions
                        .iter()
                        .filter(|p| p.position.mode == 0 && p.id != credit.id)
                        .filter_map(|p| {
                            let row = p.json(&chain.config);
                            row["symbol"]
                                .as_str()?
                                .eq_ignore_ascii_case(buy)
                                .then_some(row)
                        });
                    let Some(target) = matches.next().filter(|_| matches.next().is_none()) else {
                        return Err(Problem::new(
                            "unsupported_asset",
                            "Select a distinct registered asset with a unique symbol.",
                        )
                        .field("buy")
                        .next(json!({"action":"positions"}))
                        .into());
                    };
                    out["buy"] = target;
                    if crate::cli::rfq::configured(chain) {
                        let decimals =
                            out["decimals"].as_u64().expect("verified token decimals") as u32;
                        let amount = crate::cli::units::format(credit.shares, decimals);
                        out["stage"] = json!("ready_for_review");
                        out["next"] = json!([{"action":"rfq.quote","surface":"cli",
                            "sellPosition":position,"sellShares":shares,"buyToken":out["buy"]["token"],
                            "allowPublicFallback":false,"args":["rfq","quote","--from",out["token"],"--buy",out["buy"]["token"],
                            "--amount",amount,"--from-note",credit.note.to_string()]}]);
                    } else {
                        out["stage"] = json!("handoff");
                        out["next"] = json!([{"action":"quote.private","surface":"app","requiresApproval":true,
                            "sellPosition":position,"sellShares":shares,"buyToken":out["buy"]["token"],
                            "allowPublicFallback":false,"guide":"https://docs.sealpool.app/swap/#private-quotes"}]);
                    }
                }
                _ => unreachable!("validated goal"),
            }
        }
        Ok(())
    }
}
