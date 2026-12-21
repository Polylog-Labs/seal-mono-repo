#![cfg(test)]

//! The rebuild of SPEC §4.14 against a model of the pool's logs: an account deposits, pays a
//! payment link and refunds it, pays another owner directly, splits, sells by intent, trades an
//! RFQ leg, pays another account a pending note and consolidates, with another account acting
//! in between. Its words and the logs alone rebuild every note it kept.

use super::*;
use crate::keys::{Account, DEPOSIT_NONCE_BYTES, Kind, Nonce};
use crate::note::{MODE_AAVE, asset_id, nullifier_dummy, position_id, random_digest};
use crate::statement::Scope;
use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};

const CHAIN_ID: u64 = 31337;
const POOL: [u8; 20] = [0x5f; 20];
const WORDS_A: &str = "absurd document sheriff demise dress october topic angry exact priority boat stay bleak divert boss raw option best history hunt unable toy exhaust face";
const WORDS_B: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

/// The pool's leaves and logs, as its events would report them.
struct Pool {
    leaves: Vec<Digest>,
    logs: Vec<Log>,
    txs: u8,
}

impl Pool {
    fn tx(&mut self) -> [u8; 32] {
        self.txs += 1;
        [self.txs; 32]
    }

    fn append(&mut self, cm: Digest) -> u32 {
        self.leaves.push(cm);
        self.leaves.len() as u32 - 1
    }

    fn deposit(
        &mut self,
        tx: [u8; 32],
        pre: Digest,
        position: Asset,
        shares: u128,
        hint: [u8; 32],
    ) -> u32 {
        let cm = commitment(&pre, &position, shares);
        let index = self.append(cm);
        let event = Event::Deposit {
            position,
            cm,
            index,
            shares,
            hint,
        };
        self.logs.push(Log { tx, event });
        index
    }

    fn transact(&mut self, tx: [u8; 32], nf: [Digest; 2], cm: [Digest; 3], hint: [u8; 32]) -> u32 {
        let first_index = self.append(cm[0]);
        self.append(cm[1]);
        self.append(cm[2]);
        let event = Event::Transact {
            nf,
            cm,
            first_index,
            hint,
        };
        self.logs.push(Log { tx, event });
        first_index
    }
}

/// A note the account spends: its opening and leaf.
#[derive(Clone, Copy)]
struct Held {
    index: u32,
    opening: Opening,
}

/// The payment output 0 of an action.
enum Out0 {
    /// An unused zero-share note of the actor's own key.
    Zero,
    /// A note of the actor's own key (a split).
    Own(u128),
    /// A pending payment to `recipientPk`.
    Pending(Digest, u128),
    /// A note to another owner's `pre`.
    To(Digest, u128),
}

/// What one transact proof of a wallet does (SPEC §4.13 table).
struct Action {
    op: Op,
    out0: Out0,
    change: u128,
    /// Output 2 to a relayer's `pre`; a zero note to self when `None`.
    fee: Option<(Digest, u128)>,
    /// What an RFQ leg receives (its hint's `b`).
    received: u128,
}

impl Action {
    fn new(op: Op, out0: Out0, change: u128) -> Self {
        Action {
            op,
            out0,
            change,
            fee: None,
            received: 0,
        }
    }
}

/// One account acting on the pool as a wallet does (SPEC §1.2): every secret from its words.
struct Wallet {
    a: PoolAccount,
    scope: Scope,
    rng: StdRng,
    /// Every note it made for itself, in the order made: the truth the rebuild must match.
    made: Vec<Held>,
}

impl Wallet {
    fn new(words: &str, seed: u64) -> Self {
        let a = PoolAccount::new(&Account::from_words(words).unwrap(), CHAIN_ID, POOL);
        Wallet {
            scope: a.scope(),
            a,
            rng: StdRng::seed_from_u64(seed),
            made: Vec::new(),
        }
    }

    fn keep(&mut self, index: u32, opening: Opening) -> Held {
        let h = Held { index, opening };
        self.made.push(h);
        h
    }

    fn deposit(&mut self, pool: &mut Pool, tx: [u8; 32], position: Asset, shares: u128) -> Held {
        let n: [u8; DEPOSIT_NONCE_BYTES] = self.rng.random();
        let owner = self.a.deposit_owner(&n).unwrap();
        let hint = self.a.domain.deposit_hint(&n);
        let index = pool.deposit(tx, owner.pre(), position, shares, hint);
        self.keep(
            index,
            Opening::Note(Note {
                asset: position,
                shares,
                owner,
            }),
        )
    }

    fn nf(&self, h: &Held) -> Digest {
        match &h.opening {
            Opening::Note(n) => nullifier(&self.a.sk, &n.commitment(), h.index, &self.scope),
            Opening::Pending(p) => p.nullifier(&self.scope, h.index),
        }
    }

    /// A transact proof's public outputs and hint: inputs `ins` (a dummy fills the second slot)
    /// and the outputs of `act`.
    fn act(&mut self, pool: &mut Pool, tx: [u8; 32], ins: &[Held], act: Action) -> (Digest, u32) {
        let Action {
            op,
            out0,
            change,
            fee,
            received,
        } = act;
        let asset = ins[0].opening.asset();
        let dummy = nullifier_dummy(&self.a.sk, &random_digest(&mut self.rng), 0, &self.scope);
        let nf = [self.nf(&ins[0]), ins.get(1).map_or(dummy, |h| self.nf(h))];
        let own = |slot: u8, shares: u128| {
            let owner = self.a.output_owner(&nf[0], slot).unwrap();
            Note {
                asset,
                shares,
                owner,
            }
        };
        let (cm0, mine0, b) = match out0 {
            Out0::Zero => (own(0, 0).commitment(), None, 0),
            Out0::Own(v) => (own(0, v).commitment(), Some(Opening::Note(own(0, v))), v),
            Out0::Pending(r, v) => {
                let p = self.a.payment(&nf[0], r, asset, v).unwrap();
                (p.commitment(), Some(Opening::Pending(p)), v)
            }
            Out0::To(pre, v) => (commitment(&pre, &asset, v), None, v),
        };
        let b = if op == Op::Rfq { received } else { b };
        let cm2 = match fee {
            Some((pre, v)) => commitment(&pre, &asset, v),
            None => own(2, 0).commitment(),
        };
        let change_note = own(1, change);
        let cm = [cm0, change_note.commitment(), cm2];
        let hint = self
            .a
            .action_hint(&nf[0], &cm, Hint { op, a: change, b })
            .unwrap();
        let first = pool.transact(tx, nf, cm, hint);
        if let Some(o) = mine0
            && o.shares() != 0
            && !matches!(o, Opening::Pending(p) if p.recipient_pk != pk(&self.a.link_sk(&nf[0]).unwrap()))
        {
            self.keep(first, o);
        }
        if change != 0 {
            self.keep(first + 1, Opening::Note(change_note));
        }
        (nf[0], first)
    }

    fn consolidate(&mut self, pool: &mut Pool, tx: [u8; 32], ins: &[Held]) -> Held {
        let mut nf: [Digest; 8] = core::array::from_fn(|_| {
            nullifier_dummy(&self.a.sk, &random_digest(&mut self.rng), 0, &self.scope)
        });
        for (slot, h) in ins.iter().enumerate() {
            nf[2 * slot + 1] = self.nf(h);
        }
        let asset = ins[0].opening.asset();
        let total = ins.iter().map(|h| h.opening.shares()).sum();
        let owner = self.a.output_owner(&nf[0], 0).unwrap();
        let note = Note {
            asset,
            shares: total,
            owner,
        };
        let cm = note.commitment();
        let hint = self
            .a
            .action_hint(
                &nf[0],
                &[cm],
                Hint {
                    op: Op::Consolidate,
                    a: total,
                    b: 0,
                },
            )
            .unwrap();
        let index = pool.append(cm);
        pool.logs.push(Log {
            tx,
            event: Event::Consolidate {
                nf,
                cm,
                index,
                hint,
            },
        });
        self.keep(index, Opening::Note(note))
    }

    fn held(&self, index: u32) -> Held {
        *self.made.iter().find(|h| h.index == index).unwrap()
    }

    /// The pool's credit to this account for the action `nf0` (an intent fill): a deposit of
    /// the same transaction to its `credit.rho` owner, with no hint.
    fn credited(
        &mut self,
        pool: &mut Pool,
        tx: [u8; 32],
        nf0: &Digest,
        position: Asset,
        shares: u128,
    ) {
        let owner = self.a.credit_owner(nf0).unwrap();
        let index = pool.deposit(tx, owner.pre(), position, shares, [0; 32]);
        self.keep(
            index,
            Opening::Note(Note {
                asset: position,
                shares,
                owner,
            }),
        );
    }
}

/// Every nullifier of the logs.
fn spent_set(logs: &[Log]) -> HashSet<Digest> {
    logs.iter()
        .flat_map(|l| match l.event {
            Event::Transact { nf, .. } => nf.to_vec(),
            Event::Consolidate { nf, .. } => nf.to_vec(),
            Event::Deposit { .. } => vec![],
        })
        .collect()
}

#[test]
fn words_and_logs_rebuild_every_kept_note() {
    let (p1, p2) = (asset_id(&[0x11; 20]), asset_id(&[0x22; 20]));
    let p3 = position_id(&[0x11; 20], MODE_AAVE);
    let positions = [p1, p2, p3];
    let mut pool = Pool {
        leaves: Vec::new(),
        logs: Vec::new(),
        txs: 0,
    };
    let (mut a, mut b) = (Wallet::new(WORDS_A, 1), Wallet::new(WORDS_B, 2));
    let mut rng = StdRng::seed_from_u64(3);
    let relayer_pre = random_digest(&mut rng);

    // Deposits of both accounts.
    let tx = pool.tx();
    let d1 = a.deposit(&mut pool, tx, p1, 1000);
    let tx = pool.tx();
    let bd = b.deposit(&mut pool, tx, p2, 100);
    // A pays a payment link 100 (pending, refundable), with a private relayer fee of 10.
    let tx = pool.tx();
    let nf0 = a.nf(&d1);
    let link_pk = pk(&a.a.link_sk(&nf0).unwrap());
    let pay = Action {
        fee: Some((relayer_pre, 10)),
        ..Action::new(Op::Transfer, Out0::Pending(link_pk, 100), 890)
    };
    let (_, t3) = a.act(&mut pool, tx, &[d1], pay);
    // A pays B directly, to a pre B handed out (B's envelope delivers it, not B's words).
    let b_req = b.a.request_owner(&[9; 16]).unwrap().pre();
    let tx = pool.tx();
    let (_, t4) = a.act(
        &mut pool,
        tx,
        &[a.held(t3 + 1)],
        Action::new(Op::Direct, Out0::To(b_req, 90), 800),
    );
    // A refunds the unclaimed link payment.
    let tx = pool.tx();
    let (_, t5) = a.act(
        &mut pool,
        tx,
        &[a.held(t3)],
        Action::new(Op::Refund, Out0::Zero, 100),
    );
    // A splits 800 into 300 and 500.
    let tx = pool.tx();
    let (_, t6) = a.act(
        &mut pool,
        tx,
        &[a.held(t4 + 1)],
        Action::new(Op::Split, Out0::Own(300), 500),
    );
    // A sells 300 by intent; the fill credits 42 of p2 in the same transaction, beside another
    // owner's credit.
    let tx = pool.tx();
    let (nf_i, _) = a.act(
        &mut pool,
        tx,
        &[a.held(t6)],
        Action::new(Op::Intent, Out0::Zero, 0),
    );
    a.credited(&mut pool, tx, &nf_i, p2, 42);
    pool.deposit(tx, random_digest(&mut rng), p2, 55, [0; 32]);
    // An RFQ trade in one transaction: A gives 200 of p1 for 77 of p2 from B. Each side's
    // receive pre is the `credit.rho` owner of its own leg.
    let tx = pool.tx();
    let a_in = a.held(t6 + 1);
    let (nf_a, nf_b) = (a.nf(&a_in), b.nf(&bd));
    let (a_recv, b_recv) = (
        a.a.credit_owner(&nf_a).unwrap(),
        b.a.credit_owner(&nf_b).unwrap(),
    );
    let leg_a = Action {
        received: 77,
        ..Action::new(Op::Rfq, Out0::To(b_recv.pre(), 200), 300)
    };
    let (_, t8) = a.act(&mut pool, tx, &[a_in], leg_a);
    let leg_b = Action {
        received: 200,
        ..Action::new(Op::Rfq, Out0::To(a_recv.pre(), 77), 23)
    };
    let (_, t8b) = b.act(&mut pool, tx, &[bd], leg_b);
    a.keep(
        t8b,
        Opening::Note(Note {
            asset: p2,
            shares: 77,
            owner: a_recv,
        }),
    );
    b.keep(
        t8,
        Opening::Note(Note {
            asset: p1,
            shares: 200,
            owner: b_recv,
        }),
    );
    // A pays B's own key a pending note: found, but not opened.
    let tx = pool.tx();
    let d2 = a.deposit(&mut pool, tx, p3, 50);
    let tx = pool.tx();
    let (_, t9) = a.act(
        &mut pool,
        tx,
        &[d2],
        Action::new(Op::Transfer, Out0::Pending(b.a.pk, 20), 30),
    );
    // A consolidates its two p1 notes.
    let tx = pool.tx();
    let merged = a.consolidate(&mut pool, tx, &[a.held(t8 + 1), a.held(t5 + 1)]);
    // B withdraws its change, and copies A's deposit hint into a deposit of its own.
    let tx = pool.tx();
    let _ = b.act(
        &mut pool,
        tx,
        &[b.held(t8b + 1)],
        Action::new(Op::Withdraw, Out0::Zero, 0),
    );
    let copied = match pool.logs[0].event {
        Event::Deposit { hint, .. } => hint,
        _ => unreachable!(),
    };
    let tx = pool.tx();
    pool.deposit(tx, random_digest(&mut rng), p1, 1000, copied);

    let spent = spent_set(&pool.logs);
    let ra = rebuild(&a.a, &positions, &pool.logs).unwrap();
    let rb = rebuild(&b.a, &positions, &pool.logs).unwrap();
    for (w, r) in [(&a, &ra), (&b, &rb)] {
        check(w, r, &spent, &pool.leaves);
    }
    // What A still holds: the intent's credit, the RFQ's received note, the p3 change and the
    // consolidated note.
    let mut unspent: Vec<(Asset, u128)> = ra
        .unspent()
        .map(|k| (k.opening.asset(), k.opening.shares()))
        .collect();
    unspent.sort_by_key(|u| u.1);
    assert_eq!(unspent, vec![(p3, 30), (p2, 42), (p2, 77), (p1, 400)]);
    assert_eq!(merged.opening.shares(), 400);
    // The pending payment to B's key: found with its value and leaf, not opened.
    assert_eq!(ra.unopened.len(), 1);
    assert_eq!(
        (
            ra.unopened[0].index,
            ra.unopened[0].shares,
            ra.unopened[0].asset
        ),
        (t9, 20, p3)
    );
    assert_eq!(ra.unopened[0].cm, pool.leaves[t9 as usize]);
    // The refunded link payment is rebuilt whole, and spent.
    let link = ra.kept.iter().find(|k| k.index == t3).unwrap();
    assert!(
        matches!(link.opening, Opening::Pending(p) if p.shares == 100 && p.refund_pk == a.a.pk)
    );
    assert!(link.spent);
    // Nothing of one account opens for the other.
    let ia: HashSet<u32> = ra.kept.iter().map(|k| k.index).collect();
    assert!(rb.kept.iter().all(|k| !ia.contains(&k.index)));
    assert!(rb.unopened.is_empty());
}

/// An RFQ taker that asked several desks: whichever desk's quote it took, the words rebuild what
/// that desk paid. An index past the last desk is none a wallet hands out, and is not tried.
#[test]
fn rfq_proceeds_rebuild_at_every_desk() {
    let (p1, p2) = (asset_id(&[0x11; 20]), asset_id(&[0x22; 20]));
    let positions = [p1, p2];
    for desk in [0, 1, RFQ_DESKS - 1, RFQ_DESKS] {
        let mut pool = Pool {
            leaves: Vec::new(),
            logs: Vec::new(),
            txs: 0,
        };
        let (mut a, mut b) = (Wallet::new(WORDS_A, 1), Wallet::new(WORDS_B, 2));
        let tx = pool.tx();
        let ad = a.deposit(&mut pool, tx, p1, 1000);
        let tx = pool.tx();
        let bd = b.deposit(&mut pool, tx, p2, 100);
        let nf_a = a.nf(&ad);
        assert_eq!(
            a.a.rfq_owner(&nf_a, 0).unwrap(),
            a.a.credit_owner(&nf_a).unwrap()
        );
        let a_recv = if desk < RFQ_DESKS {
            a.a.rfq_owner(&nf_a, desk).unwrap()
        } else {
            assert!(a.a.rfq_owner(&nf_a, desk).is_err());
            Owner {
                pk: a.a.pk,
                blind: a
                    .a
                    .domain
                    .blind(Kind::CreditRho, Nonce::action(&nf_a), desk)
                    .unwrap(),
            }
        };
        // B quotes as a hosted maker does, at a `request.rho` precommitment.
        let b_recv = b.a.request_owner(&[7; 16]).unwrap();
        let tx = pool.tx();
        let leg_a = Action {
            received: 77,
            ..Action::new(Op::Rfq, Out0::To(b_recv.pre(), 200), 800)
        };
        let _ = a.act(&mut pool, tx, &[ad], leg_a);
        let leg_b = Action {
            received: 200,
            ..Action::new(Op::Rfq, Out0::To(a_recv.pre(), 77), 23)
        };
        let (_, paid) = b.act(&mut pool, tx, &[bd], leg_b);
        let ra = rebuild(&a.a, &positions, &pool.logs).unwrap();
        let found = ra.kept.iter().find(|k| k.index == paid).map(|k| k.opening);
        let expected = (desk < RFQ_DESKS).then_some(Opening::Note(Note {
            asset: p2,
            shares: 77,
            owner: a_recv,
        }));
        assert_eq!(found, expected, "desk {desk}");
    }
}

/// The rebuild finds exactly the notes `w` made, spent as the logs say, each at its leaf.
fn check(w: &Wallet, r: &Rebuilt, spent: &HashSet<Digest>, leaves: &[Digest]) {
    let mut made: Vec<(u32, Digest, bool)> = w
        .made
        .iter()
        .map(|h| (h.index, h.opening.commitment(), spent.contains(&w.nf(h))))
        .collect();
    made.sort_by_key(|m| m.0);
    let got: Vec<(u32, Digest, bool)> = r
        .kept
        .iter()
        .map(|k| (k.index, k.opening.commitment(), k.spent))
        .collect();
    assert_eq!(got, made);
    assert!(
        r.kept
            .iter()
            .all(|k| leaves[k.index as usize] == k.opening.commitment())
    );
}
