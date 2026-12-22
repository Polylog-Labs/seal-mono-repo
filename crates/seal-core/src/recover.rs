//! The rebuild of an account from its 24 words and the pool's logs (docs/SPEC.md §4.14): a pure
//! function of the account's keys, the listed positions and the decoded logs. Every action's
//! hint opens on its own; nothing is walked and nothing is sent anywhere.
//!
//! Ported from seal-pool-mono@f5e718a `docs/protocol/KEYS.md` §5 (MIT, Polylog Labs), without
//! its checkpoint walk.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::hash::Digest;
use crate::keys::{HINT_BYTES, Hint, KeyError, Op, PoolAccount, RFQ_DESKS};
use crate::note::{Asset, Note, Owner, commitment, nullifier, pk};
use crate::pending::PendingNote;

/// One decoded pool log and the transaction it belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Log {
    pub tx: [u8; 32],
    pub event: Event,
}

/// The pool events a rebuild reads, with their hints (SPEC §4.13).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    /// `Deposit`: a note of `shares` of `position` at `index`.
    Deposit {
        position: Asset,
        cm: Digest,
        index: u32,
        shares: u128,
        hint: [u8; HINT_BYTES],
    },
    /// `Transact` (direct or a settled batch slot): two nullifiers, three notes from
    /// `first_index`.
    Transact {
        nf: [Digest; 2],
        cm: [Digest; 3],
        first_index: u32,
        hint: [u8; HINT_BYTES],
    },
    /// `Consolidate`: eight nullifiers, one note at `index`.
    Consolidate {
        nf: [Digest; 8],
        cm: Digest,
        index: u32,
        hint: [u8; HINT_BYTES],
    },
}

/// The opening of a rebuilt note.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Opening {
    /// An ordinary note of the account's key.
    Note(Note),
    /// A pending payment the account sent to a payment link, refundable by its key.
    Pending(PendingNote),
}

impl Opening {
    pub fn commitment(&self) -> Digest {
        match self {
            Opening::Note(n) => n.commitment(),
            Opening::Pending(p) => p.commitment(),
        }
    }

    pub fn asset(&self) -> Asset {
        match self {
            Opening::Note(n) => n.asset,
            Opening::Pending(p) => p.asset,
        }
    }

    pub fn shares(&self) -> u128 {
        match self {
            Opening::Note(n) => n.shares,
            Opening::Pending(p) => p.shares,
        }
    }
}

/// A rebuilt note: its leaf index, opening, and whether its nullifier is spent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Kept {
    pub index: u32,
    pub opening: Opening,
    pub spent: bool,
}

/// A pending payment to another account's key: found, but its `recipientPk` is not on chain
/// (`OPEN_QUESTIONS.md` Q11), so it cannot be opened, and its nullifier is unknown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Unopened {
    pub index: u32,
    pub cm: Digest,
    pub asset: Asset,
    pub shares: u128,
}

/// What the words and the logs rebuild: the account's notes by leaf index, and the pending
/// payments it cannot open.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Rebuilt {
    pub kept: Vec<Kept>,
    pub unopened: Vec<Unopened>,
}

impl Rebuilt {
    /// The notes still spendable.
    pub fn unspent(&self) -> impl Iterator<Item = &Kept> {
        self.kept.iter().filter(|k| !k.spent)
    }
}

/// The listed position whose note to `pre` with `shares` is `cm`, if any.
fn position_of(positions: &[Asset], pre: &Digest, shares: u128, cm: &Digest) -> Option<Asset> {
    positions
        .iter()
        .copied()
        .find(|a| commitment(pre, a, shares) == *cm)
}

/// The rebuild in progress: notes by leaf index (one per leaf) and unopened payments.
struct Builder<'a> {
    account: &'a PoolAccount,
    positions: &'a [Asset],
    kept: BTreeMap<u32, Opening>,
    unopened: Vec<Unopened>,
}

impl Builder<'_> {
    /// Keeps a note of `owner` unless it holds no shares (an unused output, SPEC §2.1).
    fn note(&mut self, index: u32, owner: Owner, asset: Asset, shares: u128) {
        if shares != 0 {
            self.kept.insert(
                index,
                Opening::Note(Note {
                    asset,
                    shares,
                    owner,
                }),
            );
        }
    }

    /// A deposit whose hint is the account's and whose commitment its `deposit.rho` recomputes.
    fn deposit(
        &mut self,
        position: Asset,
        cm: Digest,
        index: u32,
        shares: u128,
        hint: &[u8; 32],
    ) -> Result<(), KeyError> {
        if let Some(n) = self.account.domain.read_deposit_hint(hint) {
            let owner = self.account.deposit_owner(&n)?;
            if commitment(&owner.pre(), &position, shares) == cm {
                self.note(index, owner, position, shares);
            }
        }
        Ok(())
    }

    /// A consolidation whose hint the account opens: its one output.
    fn consolidation(
        &mut self,
        nf0: &Digest,
        cm: Digest,
        index: u32,
        hint: &[u8; 32],
    ) -> Result<(), KeyError> {
        if let Some(h) = self.account.open_action_hint(nf0, &[cm], hint)
            && h.op == Op::Consolidate
        {
            let owner = self.account.output_owner(nf0, 0)?;
            if let Some(asset) = position_of(self.positions, &owner.pre(), h.a, &cm) {
                self.note(index, owner, asset, h.a);
            }
        }
        Ok(())
    }

    /// The notes of a transact whose hint the account opens (SPEC §4.13 table): the change
    /// fixes the action's position; the op says which other outputs and credits are the
    /// account's. `same_tx` are the events of its transaction.
    fn action(
        &mut self,
        nf0: &Digest,
        cm: &[Digest; 3],
        first: u32,
        hint: &[u8; 32],
        same_tx: &[&Event],
    ) -> Result<(), KeyError> {
        let account = self.account;
        let Some(h) = account.open_action_hint(nf0, cm, hint) else {
            return Ok(());
        };
        let change = account.output_owner(nf0, 1)?;
        let Some(asset) = position_of(self.positions, &change.pre(), h.a, &cm[1]) else {
            return Ok(()); // a hint that opened by chance (below 2^-24): not the account's
        };
        self.note(first + 1, change, asset, h.a);
        match h.op {
            Op::Split => {
                let own = account.output_owner(nf0, 0)?;
                if commitment(&own.pre(), &asset, h.b) == cm[0] {
                    self.note(first, own, asset, h.b);
                }
            }
            Op::Transfer => self.payment(nf0, cm[0], first, asset, h)?,
            Op::Intent | Op::Conversion => self.credits(nf0, same_tx)?,
            Op::Rfq => self.received(nf0, h.b, same_tx)?,
            Op::Withdraw | Op::Direct | Op::Refund | Op::Consolidate => {}
        }
        Ok(())
    }

    /// Output 0 of a transfer: a pending payment, opened whole when it pays the action's
    /// payment link, reported unopened when it pays another account's key.
    fn payment(
        &mut self,
        nf0: &Digest,
        cm: Digest,
        index: u32,
        asset: Asset,
        h: Hint,
    ) -> Result<(), KeyError> {
        let link_pk = pk(&self.account.link_sk(nf0)?);
        let p = self.account.payment(nf0, link_pk, asset, h.b)?;
        if p.commitment() == cm {
            self.kept.insert(index, Opening::Pending(p));
        } else {
            self.unopened.push(Unopened {
                index,
                cm,
                asset,
                shares: h.b,
            });
        }
        Ok(())
    }

    /// An intent's or a conversion's credit: a deposit of the same transaction to the action's
    /// `credit.rho` owner.
    fn credits(&mut self, nf0: &Digest, same_tx: &[&Event]) -> Result<(), KeyError> {
        let credit = self.account.credit_owner(nf0)?;
        let pre = credit.pre();
        for e in same_tx {
            if let Event::Deposit {
                position,
                cm,
                index,
                shares,
                ..
            } = **e
                && commitment(&pre, &position, shares) == cm
            {
                self.note(index, credit, position, shares);
            }
        }
        Ok(())
    }

    /// An RFQ leg's received note: output 0 of another transact of the same transaction, of
    /// `shares` to the `credit.rho` owner of one of the desks the action could ask
    /// (`rfq_owner`, SPEC §4.4), in a listed position.
    fn received(&mut self, nf0: &Digest, shares: u128, same_tx: &[&Event]) -> Result<(), KeyError> {
        let mut desks = Vec::with_capacity(RFQ_DESKS as usize);
        for desk in 0..RFQ_DESKS {
            let owner = self.account.rfq_owner(nf0, desk)?;
            desks.push((owner, owner.pre()));
        }
        for e in same_tx {
            if let Event::Transact {
                cm, first_index, ..
            } = **e
            {
                for (owner, pre) in &desks {
                    if let Some(a) = position_of(self.positions, pre, shares, &cm[0]) {
                        self.note(first_index, *owner, a, shares);
                    }
                }
            }
        }
        Ok(())
    }
}

/// Rebuilds `account`'s notes from the pool's logs (SPEC §4.14). `positions` are the listed
/// positions (`PositionRegistered`), the candidates for a note whose position is private.
pub fn rebuild(
    account: &PoolAccount,
    positions: &[Asset],
    logs: &[Log],
) -> Result<Rebuilt, KeyError> {
    let mut by_tx: HashMap<[u8; 32], Vec<&Event>> = HashMap::new();
    let mut spent: HashSet<Digest> = HashSet::new();
    for log in logs {
        by_tx.entry(log.tx).or_default().push(&log.event);
        match &log.event {
            Event::Transact { nf, .. } => spent.extend(nf),
            Event::Consolidate { nf, .. } => spent.extend(nf),
            Event::Deposit { .. } => {}
        }
    }
    let mut b = Builder {
        account,
        positions,
        kept: BTreeMap::new(),
        unopened: Vec::new(),
    };
    for log in logs {
        match &log.event {
            Event::Deposit {
                position,
                cm,
                index,
                shares,
                hint,
            } => b.deposit(*position, *cm, *index, *shares, hint)?,
            Event::Transact {
                nf,
                cm,
                first_index,
                hint,
            } => b.action(&nf[0], cm, *first_index, hint, &by_tx[&log.tx])?,
            Event::Consolidate {
                nf,
                cm,
                index,
                hint,
            } => b.consolidation(&nf[0], *cm, *index, hint)?,
        }
    }
    let scope = account.scope();
    let kept = b
        .kept
        .into_iter()
        .map(|(index, opening)| {
            let nf = match &opening {
                Opening::Note(n) => nullifier(&account.sk, &n.commitment(), index, &scope),
                Opening::Pending(p) => p.nullifier(&scope, index),
            };
            Kept {
                index,
                opening,
                spent: spent.contains(&nf),
            }
        })
        .collect();
    Ok(Rebuilt {
        kept,
        unopened: b.unopened,
    })
}

#[cfg(test)]
mod tests;
