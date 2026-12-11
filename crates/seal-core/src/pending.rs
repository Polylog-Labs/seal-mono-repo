//! Reclaimable (pending) notes, natively, and the pool's timing rule for them
//! (docs/SPEC.md §1.7, issue #10).
//!
//! A pending note pays `recipientPk`, who may claim it at any time, and lets `refundPk` take
//! it back once a root containing it has been registered for `REFUND_DELAY`. Both spends
//! publish the same nullifier, so at most one settles.

use std::collections::{HashMap, HashSet};

use p3_field::PrimeCharacteristicRing;
use seal_air::params::{BLIND_LEN, SCOPE_LEN, TAG_NF_PEND, TAG_PEND};

use crate::F;
use crate::hash::{DIGEST, Digest, compress};
use crate::note::{Asset, Scope, commitment, out};

/// Seconds a refund waits after the first registration of the root it proves against.
pub const REFUND_DELAY: u64 = 7 * 24 * 60 * 60;

/// Elements of `rho` (the lanes a blinding takes in an ordinary precommitment).
pub const RHO_LEN: usize = BLIND_LEN;

/// `TAG_NF_PEND ‖ pre ‖ scope ‖ idx_lo ‖ idx_hi`: the `NKP` row's input (docs/SPEC.md §1.7,
/// §2.5), with `idx_lo = index mod 2^16` and `idx_hi = index >> 16` as in an ordinary note's key
/// (§1.5). The AIR hashes it for every input; only a pending input's key uses its output.
pub fn nk_pend_input(pre: &Digest, scope: &Scope, index: u32) -> [F; 16] {
    let mut s = [F::ZERO; 16];
    s[0] = F::from_u32(TAG_NF_PEND);
    s[1..1 + DIGEST].copy_from_slice(pre);
    s[1 + DIGEST..1 + DIGEST + SCOPE_LEN].copy_from_slice(scope);
    s[1 + DIGEST + SCOPE_LEN] = F::from_u32(index & 0xffff);
    s[2 + DIGEST + SCOPE_LEN] = F::from_u32(index >> 16);
    s
}

/// The nullifier of the pending note with `pendPre` and `cm` at leaf `index`:
/// `compress(cm, out(TAG_NF_PEND ‖ pendPre ‖ scope ‖ idx_lo ‖ idx_hi))` (OPEN_QUESTIONS.md Q10).
pub fn pending_nullifier(pend_pre: &Digest, cm: &Digest, index: u32, scope: &Scope) -> Digest {
    compress(cm, &out(nk_pend_input(pend_pre, scope, index)))
}

/// The opening of a pending note.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PendingNote {
    pub asset: Asset,
    pub shares: u128,
    pub recipient_pk: Digest,
    pub refund_pk: Digest,
    /// Uniform, from OS randomness; makes the note (and so its nullifier) unique.
    pub rho: [F; RHO_LEN],
}

impl PendingNote {
    /// `pair = compress(recipientPk, refundPk)`.
    pub fn pair(&self) -> Digest {
        compress(&self.recipient_pk, &self.refund_pk)
    }

    /// `TAG_PEND ‖ pair ‖ rho`.
    pub fn pre_input(&self) -> [F; 16] {
        let mut s = [F::ZERO; 16];
        s[0] = F::from_u32(TAG_PEND);
        s[1..1 + DIGEST].copy_from_slice(&self.pair());
        s[1 + DIGEST..].copy_from_slice(&self.rho);
        s
    }

    /// `pendPre = out(TAG_PEND ‖ pair ‖ rho)`: the precommitment a sender pays to.
    pub fn pre(&self) -> Digest {
        out(self.pre_input())
    }

    /// `cm`, exactly as an ordinary note's with `pendPre` as its precommitment.
    pub fn commitment(&self) -> Digest {
        commitment(&self.pre(), &self.asset, self.shares)
    }

    /// `TAG_NF_PEND ‖ pendPre ‖ scope ‖ idx_lo ‖ idx_hi` for the note at leaf `index`.
    pub fn nk_input(&self, scope: &Scope, index: u32) -> [F; 16] {
        nk_pend_input(&self.pre(), scope, index)
    }

    /// `nf = compress(cm, out(TAG_NF_PEND ‖ pendPre ‖ scope ‖ idx_lo ‖ idx_hi))` of the note at
    /// leaf `index`: the same for a claim and a refund of that leaf, whoever proves it, and
    /// another for every other leaf holding the same commitment (OPEN_QUESTIONS.md Q10).
    pub fn nullifier(&self, scope: &Scope, index: u32) -> Digest {
        pending_nullifier(&self.pre(), &self.commitment(), index, scope)
    }

    /// Whether the holder of `pk` may spend the note: the recipient by a claim
    /// (`refund = false`), the sender by a refund (`refund = true`).
    pub fn may_spend(&self, pk: &Digest, refund: bool) -> bool {
        if refund {
            *pk == self.refund_pk
        } else {
            *pk == self.recipient_pk
        }
    }
}

/// A spend as the pool sees it: the root it proves against, its nullifier, and the public
/// `refund` bit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Spend {
    pub root: Digest,
    pub nf: Digest,
    pub refund: bool,
}

/// Why the pool rejects a spend.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reject {
    UnknownRoot,
    AlreadySpent,
    RefundTooEarly,
}

/// The pool's state for this rule: each root's first registration time (`rootTime`, 0 is
/// unknown) and the spent nullifiers.
#[derive(Default)]
pub struct PoolModel {
    root_time: HashMap<Digest, u64>,
    spent: HashSet<Digest>,
}

impl PoolModel {
    /// Registers `root` at `now`; a root keeps its first registration time.
    pub fn register_root(&mut self, root: Digest, now: u64) {
        self.root_time.entry(root).or_insert(now);
    }

    /// Settles `spend` at `now`, as `SealPool` does: the root must be known; a refund needs
    /// `rootTime[root] + REFUND_DELAY ≤ now`; the nullifier must be unspent.
    pub fn settle(&mut self, spend: Spend, now: u64) -> Result<(), Reject> {
        let at = *self.root_time.get(&spend.root).ok_or(Reject::UnknownRoot)?;
        if spend.refund && at + REFUND_DELAY > now {
            return Err(Reject::RefundTooEarly);
        }
        if !self.spent.insert(spend.nf) {
            return Err(Reject::AlreadySpent);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::note::{asset_id, pk, random_digest, random_sk};
    use crate::statement::scope;

    struct World {
        note: PendingNote,
        recipient_pk: Digest,
        sender_pk: Digest,
        scope: Scope,
        /// The note's leaf.
        index: u32,
        root: Digest,
        t0: u64,
    }

    /// A pending note paid at `t0`, in a root first registered at `t0`.
    fn world() -> World {
        let mut rng = rand::make_rng::<rand::rngs::StdRng>();
        let (recipient_pk, sender_pk) = (pk(&random_sk(&mut rng)), pk(&random_sk(&mut rng)));
        let rho = core::array::from_fn(|_| random_digest(&mut rng)[0]);
        World {
            note: PendingNote {
                asset: asset_id(&[3; 20]),
                shares: 42,
                recipient_pk,
                refund_pk: sender_pk,
                rho,
            },
            recipient_pk,
            sender_pk,
            scope: scope(1, &[9; 20]),
            index: 5,
            root: random_digest(&mut rng),
            t0: 1_000_000,
        }
    }

    fn pool(w: &World) -> PoolModel {
        let mut p = PoolModel::default();
        p.register_root(w.root, w.t0);
        p
    }

    fn spend(w: &World, refund: bool) -> Spend {
        spend_at(w, w.index, w.root, refund)
    }

    /// A spend of the note's copy at leaf `index`, against `root`.
    fn spend_at(w: &World, index: u32, root: Digest, refund: bool) -> Spend {
        let pk = if refund { w.sender_pk } else { w.recipient_pk };
        assert!(w.note.may_spend(&pk, refund));
        Spend {
            root,
            nf: w.note.nullifier(&w.scope, index),
            refund,
        }
    }

    #[test]
    fn keys_are_bound_to_their_path() {
        let w = world();
        assert!(
            !w.note.may_spend(&w.sender_pk, false),
            "the sender cannot claim"
        );
        assert!(
            !w.note.may_spend(&w.recipient_pk, true),
            "the recipient cannot refund"
        );
        // The kind is in the precommitment's tag: a pending note is never an ordinary one.
        assert_ne!(
            w.note.pre_input()[0],
            F::from_u32(seal_air::params::TAG_PRE)
        );
        // Scoped: another pool gives another nullifier.
        assert_ne!(
            w.note.nullifier(&w.scope, w.index),
            w.note.nullifier(&scope(2, &[9; 20]), w.index)
        );
        // Per leaf: both index lanes are hashed.
        for other in [w.index + 1, w.index + (1 << 16)] {
            assert_ne!(
                w.note.nullifier(&w.scope, w.index),
                w.note.nullifier(&w.scope, other)
            );
        }
    }

    /// OPEN_QUESTIONS.md Q10. The sender pays the same pending commitment again at a second
    /// leaf, then at once refunds the first leaf against its root of 7 days ago. The refund
    /// spends the first leaf's nullifier only: the recipient still claims the second leaf, and
    /// the second leaf's own refund waits for its own 7 days.
    #[test]
    fn a_second_leaf_with_the_same_commitment_is_its_own_payment() {
        let w = world();
        let mut p = pool(&w);
        let now = w.t0 + REFUND_DELAY;
        let (second, newer) = (w.index + (1 << 16) + 1, [F::ONE; DIGEST]);
        p.register_root(newer, now);
        assert_ne!(
            spend_at(&w, w.index, w.root, true).nf,
            spend_at(&w, second, newer, false).nf,
            "two leaves of one commitment have two nullifiers"
        );
        assert_eq!(p.settle(spend_at(&w, w.index, w.root, true), now), Ok(()));
        assert_eq!(
            p.settle(spend_at(&w, second, newer, true), now),
            Err(Reject::RefundTooEarly)
        );
        assert_eq!(p.settle(spend_at(&w, second, newer, false), now), Ok(()));
        // A claim and a refund of one leaf still share its nullifier.
        assert_eq!(
            p.settle(spend_at(&w, w.index, w.root, false), now),
            Err(Reject::AlreadySpent)
        );
    }

    #[test]
    fn immediate_claim() {
        let w = world();
        assert_eq!(pool(&w).settle(spend(&w, false), w.t0), Ok(()));
    }

    #[test]
    fn refund_one_second_early_then_at_the_deadline() {
        let w = world();
        let mut p = pool(&w);
        let deadline = w.t0 + REFUND_DELAY;
        assert_eq!(
            p.settle(spend(&w, true), deadline - 1),
            Err(Reject::RefundTooEarly)
        );
        assert_eq!(p.settle(spend(&w, true), deadline), Ok(()));
    }

    #[test]
    fn a_later_root_cannot_backdate_a_refund() {
        let w = world();
        let mut p = pool(&w);
        // Re-registering the root later keeps its first time; a newer root starts its own.
        p.register_root(w.root, w.t0 + 5);
        let newer = Spend {
            root: [F::ONE; DIGEST],
            ..spend(&w, true)
        };
        p.register_root(newer.root, w.t0 + 100);
        let deadline = w.t0 + REFUND_DELAY;
        assert_eq!(p.settle(newer, deadline), Err(Reject::RefundTooEarly));
        assert_eq!(p.settle(spend(&w, true), deadline), Ok(()));
    }

    #[test]
    fn claim_then_refund_one_wins() {
        let w = world();
        let mut p = pool(&w);
        let late = w.t0 + REFUND_DELAY + 1;
        assert_eq!(p.settle(spend(&w, false), late), Ok(()));
        assert_eq!(p.settle(spend(&w, true), late), Err(Reject::AlreadySpent));
    }

    #[test]
    fn refund_then_claim_one_wins() {
        let w = world();
        let mut p = pool(&w);
        let late = w.t0 + REFUND_DELAY;
        assert_eq!(p.settle(spend(&w, true), late), Ok(()));
        assert_eq!(p.settle(spend(&w, false), late), Err(Reject::AlreadySpent));
    }

    #[test]
    fn unknown_root_rejected() {
        let w = world();
        let s = Spend {
            root: [F::TWO; DIGEST],
            ..spend(&w, false)
        };
        assert_eq!(pool(&w).settle(s, w.t0), Err(Reject::UnknownRoot));
    }
}
