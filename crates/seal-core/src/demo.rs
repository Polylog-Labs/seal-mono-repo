//! Demo notes and witnesses: the scenarios of `seal-stark demo-*` (OS randomness) and of the forge
//! fixtures and tests (seeded). Never for real deposits.

use std::array;

use rand::Rng;
use seal_air::params::BLIND_LEN;

use crate::F;
use crate::note::{Note, Owner, asset_id, commitment, pk, random_digest, random_sk};
use crate::statement::{TransactCtx, scope};
use crate::trace::consolidate::{ConsolidateWitness, Input as CIn, Output as COut};
use crate::trace::transact::{Input, Output, TransactWitness};
use crate::tree::Tree;

/// Two transact statements over one tree, from `rng` (fixtures pass a seeded one):
/// * `transfer`: Alice spends notes of 100 and 110 shares, sends 120 to Bob, keeps 85 and pays
///   her relayer a private fee note of 5 (`publicOut = 0`, so `pubAsset = 0`; SPEC §2.1);
/// * `withdraw`: Bob spends the 120 he received (his second input disabled), keeps 68 and
///   withdraws 52 through a relayer (fee 2): `publicOut = 52`, `pubAsset = asset`; his third
///   output is a zero note.
///
/// The withdrawal's root is the tree after the transfer's two outputs were inserted.
pub struct TransactDemo {
    pub transfer: TransactWitness<2, 3>,
    pub withdraw: TransactWitness<2, 3>,
}

/// The demo transfer's private relayer fee (SPEC §2.1).
pub const DEMO_PRIVATE_FEE: u128 = 5;

/// The demo with the fixtures' tree: Alice's `TRANSACT_DEPOSITS` notes.
pub fn transact_demo<R: Rng>(rng: &mut R) -> TransactDemo {
    transact_demo_with(rng, TRANSACT_DEPOSITS)
}

/// The demo over a tree of Alice's `deposits` notes (at least 2) of `DEMO_BASE + DEMO_STEP·i`
/// shares.
pub fn transact_demo_with<R: Rng>(rng: &mut R, deposits: usize) -> TransactDemo {
    assert!(deposits >= 2, "the transfer spends two deposits");
    let asset = asset_id(&DEMO_TOKEN);
    let (alice, bob) = (random_sk(rng), random_sk(rng));
    let (pa, pb) = (pk(&alice), pk(&bob));
    let mut tree = Tree::new();
    let notes: Vec<Note> = (0..deposits)
        .map(|i| Note {
            asset,
            shares: DEMO_BASE + DEMO_STEP * i as u128,
            owner: Owner::new(pa, rng),
        })
        .collect();
    for n in &notes {
        tree.insert(n.commitment());
    }
    let ctx = demo_ctx();
    let spend = |tree: &Tree, i: u32, note: Note, sk| Input::Note {
        note,
        sk,
        index: i,
        path: Box::new(tree.path(i)),
    };
    let to_bob = Owner::new(pb, rng);
    let change = Owner::new(pa, rng);
    // The relayer's own key: it hands Alice its `pre` off chain.
    let relayer_fee = Owner::new(pk(&random_sk(rng)), rng);
    let kept = 210 - 120 - DEMO_PRIVATE_FEE;
    let pool_scope = scope(ctx.chain_id, &ctx.pool);
    let transfer = TransactWitness {
        asset,
        root: tree.root(),
        inputs: [
            spend(&tree, 0, notes[0], alice),
            spend(&tree, 1, notes[1], alice),
        ],
        outputs: [
            Output {
                pre: to_bob.pre(),
                shares: 120,
            },
            Output {
                pre: change.pre(),
                shares: kept,
            },
            Output {
                pre: relayer_fee.pre(),
                shares: DEMO_PRIVATE_FEE,
            },
        ],
        public_out: 0,
        ctx: ctx.limbs(),
        scope: pool_scope,
        refund: false,
    };
    let i_bob = tree.insert(commitment(&to_bob.pre(), &asset, 120));
    tree.insert(commitment(&change.pre(), &asset, kept));
    tree.insert(commitment(&relayer_fee.pre(), &asset, DEMO_PRIVATE_FEE));
    let (rest, zero, zero2) = (
        Owner::new(pb, rng),
        Owner::new(pb, rng),
        Owner::new(pb, rng),
    );
    let withdraw = TransactWitness {
        asset,
        root: tree.root(),
        inputs: [
            spend(
                &tree,
                i_bob,
                Note {
                    asset,
                    shares: 120,
                    owner: to_bob,
                },
                bob,
            ),
            Input::Dummy {
                sk: bob,
                rho: random_digest(rng),
            },
        ],
        outputs: [
            Output {
                pre: rest.pre(),
                shares: 68,
            },
            Output {
                pre: zero.pre(),
                shares: 0,
            },
            Output {
                pre: zero2.pre(),
                shares: 0,
            },
        ],
        public_out: 52,
        ctx: TransactCtx {
            recipient: DEMO_RECIPIENT,
            relayer: DEMO_RELAYER,
            fee: DEMO_FEE,
            ..ctx
        }
        .limbs(),
        scope: pool_scope,
        refund: false,
    };
    TransactDemo { transfer, withdraw }
}

/// Chain id of the local Anvil chain, bound into the ctx of every demo and forge fixture.
pub const ANVIL_CHAIN_ID: u64 = 31337;
/// The demos' pool address, memo hash, expiry and token.
pub const DEMO_POOL: [u8; 20] = [0x55; 20];
pub const DEMO_MEMO: [u8; 32] = [0x3e; 32];
pub const DEMO_EXPIRY: u64 = 2_000_000_000;
pub const DEMO_TOKEN: [u8; 20] = [0xa0; 20];
/// The transact demo's withdrawal: recipient, relayer and fee.
const DEMO_RECIPIENT: [u8; 20] = [0xbe; 20];
const DEMO_RELAYER: [u8; 20] = [0xca; 20];
const DEMO_FEE: u128 = 2;
/// Deposits of the fixtures' trees: transact and consolidation.
const TRANSACT_DEPOSITS: usize = 4;
const CONSOLIDATE_DEPOSITS: usize = 10;
/// Alice's deposit i holds `DEMO_BASE + DEMO_STEP·i` shares.
const DEMO_BASE: u128 = 100;
const DEMO_STEP: u128 = 10;

/// The demos' ctx: no recipient, relayer, fee or action (SPEC §2.2, §6.2).
pub fn demo_ctx() -> TransactCtx {
    TransactCtx {
        chain_id: ANVIL_CHAIN_ID,
        pool: DEMO_POOL,
        recipient: [0; 20],
        relayer: [0; 20],
        fee: 0,
        action_hash: [0; 32],
        memo_hash: DEMO_MEMO,
        hint: [0; 32],
        expiry: DEMO_EXPIRY,
    }
}

/// Two consolidation statements over one tree of Alice's notes, from `rng` (fixtures pass a
/// seeded one):
/// * `eight`: notes 0..7 (100, 110, ..., 170 shares) into one note of 1080;
/// * `three`: notes 8 and 9 and the merged note, interleaved with five disabled inputs, into
///   one note of 1080 + 180 + 190 = 1450, against the tree after `eight`'s output.
pub struct ConsolidateDemo {
    pub eight: ConsolidateWitness<8, 1>,
    pub three: ConsolidateWitness<8, 1>,
}

/// The demo with the fixtures' tree: Alice's `CONSOLIDATE_DEPOSITS` notes.
pub fn consolidate_demo<R: Rng>(rng: &mut R) -> ConsolidateDemo {
    consolidate_demo_with(rng, CONSOLIDATE_DEPOSITS)
}

/// The demo over a tree of Alice's `deposits` notes (at least 10).
pub fn consolidate_demo_with<R: Rng>(rng: &mut R, deposits: usize) -> ConsolidateDemo {
    assert!(
        deposits >= CONSOLIDATE_DEPOSITS,
        "the demo spends ten deposits"
    );
    let asset = asset_id(&DEMO_TOKEN);
    let alice = random_sk(rng);
    let pa = pk(&alice);
    let mut tree = Tree::new();
    let notes: Vec<Note> = (0..deposits)
        .map(|i| Note {
            asset,
            shares: DEMO_BASE + DEMO_STEP * i as u128,
            owner: Owner::new(pa, rng),
        })
        .collect();
    for n in &notes {
        tree.insert(n.commitment());
    }
    let pool_scope = scope(ANVIL_CHAIN_ID, &DEMO_POOL);
    let ctx = demo_ctx().limbs();
    let spend = |tree: &Tree, i: u32, note: Note| CIn::Note {
        note,
        index: i,
        path: Box::new(tree.path(i)),
    };
    let blind = |rng: &mut R| -> [F; BLIND_LEN] { array::from_fn(|_| random_digest(rng)[0]) };
    let dummy = |rng: &mut R| CIn::Dummy {
        rho: random_digest(rng),
    };
    let total: u128 = notes[..8].iter().map(|n| n.shares).sum();
    let out = COut {
        blind: blind(rng),
        shares: total,
    };
    let eight = ConsolidateWitness::<8, 1> {
        asset,
        root: tree.root(),
        sk: alice,
        inputs: array::from_fn(|i| spend(&tree, i as u32, notes[i])),
        outputs: [out],
        ctx,
        scope: pool_scope,
    };
    let merged = out.note(&alice, &asset);
    let i_new = tree.insert(merged.commitment());
    let inputs = [
        dummy(rng),
        spend(&tree, 8, notes[8]),
        dummy(rng),
        spend(&tree, i_new, merged),
        dummy(rng),
        dummy(rng),
        spend(&tree, 9, notes[9]),
        dummy(rng),
    ];
    let three = ConsolidateWitness::<8, 1> {
        asset,
        root: tree.root(),
        sk: alice,
        inputs,
        outputs: [COut {
            blind: blind(rng),
            shares: total + notes[8].shares + notes[9].shares,
        }],
        ctx,
        scope: pool_scope,
    };
    ConsolidateDemo { eight, three }
}
