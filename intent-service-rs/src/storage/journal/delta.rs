//! Only changed entries and removals go into an incremental commit. Never
//! serialize an unchanged signed transaction just to advance another record.

use super::{Charge, Data, Record, RfqBundle};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

type Changes<T> = BTreeMap<String, Option<T>>;

fn changed<T: PartialEq + Clone>(
    old: &BTreeMap<String, T>,
    new: &BTreeMap<String, T>,
) -> Changes<T> {
    let puts = new
        .iter()
        .filter(|(id, item)| old.get(*id) != Some(*item))
        .map(|(id, item)| (id.clone(), Some(item.clone())));
    let deletes = old
        .keys()
        .filter(|id| !new.contains_key(*id))
        .map(|id| (id.clone(), None));
    puts.chain(deletes).collect()
}

fn apply<T>(map: &mut BTreeMap<String, T>, changes: Changes<T>) {
    for (id, value) in changes {
        match value {
            Some(item) => {
                map.insert(id, item);
            }
            None => {
                map.remove(&id);
            }
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
enum Edit<T> {
    #[default]
    Keep,
    Set(Option<T>),
}

impl<T> Edit<T> {
    fn is_keep(&self) -> bool {
        matches!(self, Self::Keep)
    }
}

impl<T: PartialEq + Clone> Edit<T> {
    fn between(old: &Option<T>, new: &Option<T>) -> Self {
        if old == new {
            Self::Keep
        } else {
            Self::Set(new.clone())
        }
    }

    fn apply(self, target: &mut Option<T>) {
        if let Self::Set(value) = self {
            *target = value;
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Delta {
    next_nonce: u64,
    nonce_repair: Edit<Value>,
    rfq_bundle: Edit<RfqBundle>,
    batch: Edit<Value>,
    budgets: Changes<String>,
    records: Changes<Record>,
    fee_notes: Changes<String>,
    /// Written only when it changes, like the two maps below: a build from before earned fees
    /// refuses a field it does not know, and must still open the journal of a relayer without them.
    #[serde(default, skip_serializing_if = "Edit::is_keep")]
    earnings: Edit<super::earnings::Earnings>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    credited: Changes<bool>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    charges: Changes<Charge>,
}

impl Delta {
    pub(super) fn between(old: &Data, new: &Data) -> Self {
        // Destructuring forces every future persistent field to be accounted for.
        let Data {
            version: _,
            identity: _,
            next_nonce,
            nonce_repair,
            rfq_bundle,
            batch,
            budgets,
            records,
            fee_notes,
            earnings,
            credited,
            charges,
        } = new;
        Self {
            next_nonce: *next_nonce,
            nonce_repair: Edit::between(&old.nonce_repair, nonce_repair),
            rfq_bundle: Edit::between(&old.rfq_bundle, rfq_bundle),
            batch: Edit::between(&old.batch, batch),
            budgets: changed(&old.budgets, budgets),
            records: changed(&old.records, records),
            fee_notes: changed(&old.fee_notes, fee_notes),
            earnings: Edit::between(&old.earnings, earnings),
            credited: changed(&old.credited, credited),
            charges: changed(&old.charges, charges),
        }
    }

    pub(super) fn apply(self, data: &mut Data) {
        data.next_nonce = self.next_nonce;
        self.nonce_repair.apply(&mut data.nonce_repair);
        self.rfq_bundle.apply(&mut data.rfq_bundle);
        self.batch.apply(&mut data.batch);
        apply(&mut data.budgets, self.budgets);
        apply(&mut data.records, self.records);
        apply(&mut data.fee_notes, self.fee_notes);
        self.earnings.apply(&mut data.earnings);
        apply(&mut data.credited, self.credited);
        apply(&mut data.charges, self.charges);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::journal::earnings::Credit;
    use alloy::primitives::{Address, B256, U256};
    use serde_json::json;

    #[test]
    fn a_change_without_earned_fees_names_no_field_an_older_build_refuses() {
        let old: Data = serde_json::from_value(json!({"version":1,"identity":"test",
            "nextNonce":1,"budgets":{},"records":{},"feeNotes":{}}))
        .unwrap();
        let mut new = old.clone();
        new.next_nonce = 2;
        new.budgets.insert("20000".into(), "7".into());
        let saved = serde_json::to_value(Delta::between(&old, &new)).unwrap();
        let fields: Vec<&str> = saved
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        for field in ["earnings", "credited", "charges"] {
            assert!(!fields.contains(&field), "{field} in {fields:?}");
        }
        // Earned fees are saved when they change, and both forms are read back.
        let mut earned = new.clone();
        earned.credit(
            Some(B256::repeat_byte(1)),
            Credit {
                token: Address::with_last_byte(2),
                amount: U256::from(3),
            },
        );
        let credit = serde_json::to_value(Delta::between(&new, &earned)).unwrap();
        assert!(credit["earnings"].is_object() && credit["credited"].is_object());
        let mut read = old;
        for change in [saved, credit] {
            serde_json::from_value::<Delta>(change)
                .unwrap()
                .apply(&mut read);
        }
        assert!(read == earned);
    }
}
