//! Rehearsal only. A review records the terms and the position's notes. The
//! only debit happens under the profile lock, in the same write as its receipt.

use anyhow::Result;
use schemars::{JsonSchema, schema_for};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Asset, Position, Problem, Response, State};
use crate::{
    cli::{Send, discovery::output_schema},
    util::random_bytes,
};

pub(super) const CLAIM_DELAY: u64 = 7 * 24 * 60 * 60;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Recipient {
    handle: String,
    name: String,
}

fn contacts() -> [Recipient; 2] {
    ["Alex", "Sam"].map(|name| Recipient {
        handle: name.to_ascii_lowercase(),
        name: format!("{name} (demo)"),
    })
}

pub(super) fn contact_list() -> Value {
    json!(contacts())
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    /// Exact sandbox position, e.g. USDC:aave.
    from: String,
    /// Exact contact handle, e.g. @alex.
    to: String,
    /// Decimal tokens for the recipient, excluding fees.
    #[serde(
        default,
        deserialize_with = "some_string",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "String")]
    amount: Option<String>,
    /// Use the whole balance, deducting fees from the target.
    #[serde(default)]
    max: bool,
    /// Deliver immediately with no claim or refund.
    #[serde(default)]
    direct: bool,
    #[serde(default)]
    via: Route,
    /// Repeating the same request in this profile returns its existing operation.
    #[serde(
        default,
        deserialize_with = "some_string",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "String")]
    request_id: Option<String>,
}

fn some_string<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Route {
    #[default]
    Relayer,
}

pub(super) fn contract() -> Value {
    let mut input = json!(schema_for!(Request));
    input["oneOf"] = json!([
        {"required":["amount"],"properties":{"max":{"const":false}}},
        {"required":["max"],"properties":{"max":{"const":true}},"not":{"required":["amount"]}}
    ]);
    json!({
        "requires":["profile"], "inputSchema":input, "resultSchema":output_schema::<Response<Receipt>>(),
        "defaults":{"via":"relayer","kind":"reclaimable"},
        "effects":["saveReview"],"execution":"operation execute ID",
        "example":{"from":"USDC:aave","amount":"10.50","to":"@alex","requestId":"lunch-42"}
    })
}

impl Request {
    /// Read stdin before acquiring a file lock. Never include submitted data
    /// or Serde's unknown-field text in an error.
    pub fn read(send: &Send) -> Result<Self> {
        let missing = |field| {
            Problem::new("invalid_arguments",
            "Use --from POSITION, --to @CONTACT and either --amount TOKENS or --max. See `seal describe payment send`.")
            .field(field).usage().next(json!({"action":"describe","command":"payment send"}))
        };
        if let Some(path) = send.input.as_deref() {
            let invalid = || {
                Problem::new("invalid_input",
                "Expected one sandbox payment JSON object of at most 16 KiB. See `seal --json describe payment send`.")
                .field("input").usage().next(json!({"action":"describe","command":"payment send"}))
            };
            return crate::cli::read_input(path, invalid);
        }
        if send.position.is_some() {
            return Err(Problem::new("profile_conflict",
                "Live shares and output files are unavailable in a sandbox. Use --from, --amount and --to.")
                .usage().into());
        }
        Ok(Self {
            from: send.from.clone().ok_or_else(|| missing("from"))?,
            to: send.to.clone().ok_or_else(|| missing("to"))?,
            amount: send.amount.clone(),
            max: send.max,
            direct: send.direct,
            via: Route::Relayer,
            request_id: send.request_id.clone(),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Reclaimable,
    Direct,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub(super) enum Stage {
    Review,
    Confirmed,
    Cancelled,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Terms {
    from: String,
    unit: Asset,
    recipient: Recipient,
    kind: Kind,
    via: Route,
    /// None fixes the full debit (--max) instead of the recipient target.
    amount: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Operation {
    pub id: String,
    pub request_id: Option<String>,
    pub stage: Stage,
    terms: Terms,
    notes_before: Vec<u64>,
    target: u64,
    relay: u64,
    allowance: u64,
    confirmed_at: Option<u64>,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    operation_id: String,
    request_id: Option<String>,
    stage: Stage,
    kind: Kind,
    recipient: Recipient,
    from: String,
    unit: Asset,
    decimals: u32,
    via: Route,
    max: bool,
    recipient_target: String,
    relay_fee: String,
    claim_allowance: String,
    total_debit: String,
    total_debit_base_units: String,
    balance_before: String,
    balance_after: String,
    steps: Vec<&'static str>,
    confirmation: &'static str,
    delivery: &'static str,
    claim: &'static str,
    confirmed_at: Option<u64>,
    reclaimable_at: Option<u64>,
    next: Vec<Value>,
}

impl State {
    pub(super) fn review(&mut self, request: Request) -> Result<(Value, bool)> {
        if let Some(id) = &request.request_id
            && !super::valid_name(id, 128)
        {
            return Err(Problem::new(
                "invalid_request_id",
                "Use 1–128 ASCII letters, digits, underscores or hyphens for --request-id.",
            )
            .field("requestId")
            .usage()
            .into());
        }
        let source = self
            .positions
            .iter()
            .find(|p| p.key().eq_ignore_ascii_case(&request.from))
            .ok_or_else(|| {
                Problem::new(
                    "unknown_position",
                    "Use an exact sandbox position such as USDC:aave.",
                )
                .field("from")
                .next(json!({"action":"positions"}))
            })?;
        let recipient = contacts()
            .into_iter()
            .find(|c| request.to == format!("@{}", c.handle))
            .ok_or_else(|| {
                Problem::new(
                    "unknown_recipient",
                    "Choose an exact demo handle, @alex or @sam.",
                )
                .field("to")
                .next(json!({"action":"capabilities"}))
            })?;
        let unit = source.asset;
        let amount =
            match (request.amount, request.max) {
                (Some(text), false) => {
                    Some(unit.parse(&text).ok_or_else(|| {
                        Problem::new("invalid_amount", format!(
                    "Use a positive decimal {} amount with at most {} fractional digits.",
                    unit.symbol(), unit.decimals()
                )).field("amount").usage()
                    })?)
                }
                (None, true) => None,
                _ => {
                    return Err(Problem::new(
                        "invalid_arguments",
                        "Give exactly one of --amount and --max.",
                    )
                    .field("amount")
                    .usage()
                    .into());
                }
            };
        let terms = Terms {
            from: source.key(),
            unit,
            recipient,
            via: request.via,
            kind: if request.direct {
                Kind::Direct
            } else {
                Kind::Reclaimable
            },
            amount,
        };
        // Look up retries before testing today's funds or recalculating MAX.
        if let Some(id) = &request.request_id
            && let Some(prior) = self
                .operations
                .iter()
                .find(|op| op.request_id.as_ref() == Some(id))
        {
            if prior.terms != terms {
                return Err(prior.problem("request_conflict",
                    "This request ID already identifies different terms. Inspect the existing operation.")
                    .field("requestId").into());
            }
            return Ok((prior.receipt(), false));
        }
        let (relay, allowance) = terms.fees();
        let max = source.balance().saturating_sub(relay + allowance);
        let target = amount.unwrap_or(max);
        if target == 0 || target > max {
            let mut problem = Problem::new(
                "insufficient_spendable",
                format!(
                    "The largest recipient target after fees is {} {} from {}.",
                    unit.format(max),
                    unit.symbol(),
                    source.key()
                ),
            )
            .field("amount")
            .next(json!({"action":"balance","asset":unit}));
            problem.max = Some(unit.format(max));
            return Err(problem.into());
        }
        let op = Operation {
            id: format!("op_{}", hex::encode(random_bytes::<16>())),
            request_id: request.request_id,
            stage: Stage::Review,
            terms,
            notes_before: source.notes.clone(),
            target,
            relay,
            allowance,
            confirmed_at: None,
        };
        let receipt = op.receipt();
        self.operations.push(op);
        Ok((receipt, true))
    }
}

impl Terms {
    fn fees(&self) -> (u64, u64) {
        let claim = if self.kind == Kind::Direct {
            0
        } else {
            self.unit.cents(3)
        };
        (self.unit.cents(2), claim)
    }
}

impl Operation {
    pub fn problem(&self, code: &'static str, message: &'static str) -> Problem {
        let mut problem = Problem::new(code, message)
            .next(json!({"action":"operation.show","operationId":self.id}));
        problem.operation_id = Some(self.id.clone());
        problem
    }

    fn debit(&self) -> u64 {
        self.target + self.relay + self.allowance
    }

    pub fn valid(&self) -> bool {
        let before = self
            .notes_before
            .iter()
            .try_fold(0u64, |total, n| total.checked_add(*n));
        let debit = self
            .target
            .checked_add(self.relay)
            .and_then(|v| v.checked_add(self.allowance));
        let Some((before, debit)) = before.zip(debit) else {
            return false;
        };
        self.target > 0
            && debit <= before
            && self
                .terms
                .amount
                .map_or(debit == before, |n| n == self.target)
            && self.confirmed_at.is_some() == (self.stage == Stage::Confirmed)
            && self
                .confirmed_at
                .is_none_or(|t| t.checked_add(CLAIM_DELAY).is_some())
    }

    pub fn execute(&mut self, positions: &mut [Position], now: u64) -> Result<bool> {
        match self.stage {
            Stage::Confirmed => return Ok(false),
            Stage::Cancelled => {
                return Err(self
                    .problem(
                        "operation_cancelled",
                        "This review was cancelled. Nothing was sent.",
                    )
                    .into());
            }
            Stage::Review => {}
        }
        let stale = || {
            self.problem("review_stale",
            "The position, destination or fees changed. Inspect the original review and create a new one.")
        };
        let source = positions
            .iter_mut()
            .find(|p| p.key() == self.terms.from)
            .ok_or_else(stale)?;
        if source.asset != self.terms.unit
            || source.notes != self.notes_before
            || !contacts().contains(&self.terms.recipient)
            || self.terms.fees() != (self.relay, self.allowance)
        {
            return Err(stale().into());
        }
        source.spend(self.debit());
        self.stage = Stage::Confirmed;
        self.confirmed_at = Some(now);
        Ok(true)
    }

    pub fn cancel(&mut self) -> Result<bool> {
        match self.stage {
            Stage::Cancelled => Ok(false),
            Stage::Confirmed => Err(self
                .problem(
                    "already_confirmed",
                    "This payment was already confirmed. Cancelling a review cannot reverse it.",
                )
                .into()),
            Stage::Review => {
                self.stage = Stage::Cancelled;
                Ok(true)
            }
        }
    }

    pub fn receipt(&self) -> Value {
        let asset = self.terms.unit;
        let confirmed = self.stage == Stage::Confirmed;
        let reclaimable = self.terms.kind == Kind::Reclaimable;
        let before: u64 = self.notes_before.iter().sum();
        let mut steps = vec![];
        if self.debit() > self.notes_before.iter().take(2).sum() {
            steps.push("combine");
        }
        steps.push("send");
        json!(Receipt {
            operation_id: self.id.clone(),
            request_id: self.request_id.clone(),
            stage: self.stage,
            kind: self.terms.kind,
            recipient: self.terms.recipient.clone(),
            from: self.terms.from.clone(),
            unit: asset,
            decimals: asset.decimals(),
            via: self.terms.via,
            max: self.terms.amount.is_none(),
            recipient_target: asset.format(self.target),
            relay_fee: asset.format(self.relay),
            claim_allowance: asset.format(self.allowance),
            total_debit: asset.format(self.debit()),
            total_debit_base_units: self.debit().to_string(),
            balance_before: asset.format(before),
            balance_after: asset.format(before - self.debit()),
            steps,
            confirmation: if confirmed { "confirmed" } else { "not_sent" },
            delivery: if confirmed { "simulated" } else { "not_sent" },
            claim: if !reclaimable {
                "not_required"
            } else if confirmed {
                "awaiting_claim"
            } else {
                "not_sent"
            },
            confirmed_at: self.confirmed_at,
            reclaimable_at: self
                .confirmed_at
                .filter(|_| reclaimable)
                .map(|at| at + CLAIM_DELAY),
            next: if self.stage == Stage::Review {
                vec![
                    json!({"action":"operation.execute","operationId":self.id,"requiresApproval":true}),
                ]
            } else {
                vec![]
            },
        })
    }
}
