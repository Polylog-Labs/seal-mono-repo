#![cfg(test)]

//! A wallet of recovery words end to end, short of proving: a deposit, a withdraw with a
//! payment to a link, and a consolidation, laid out as the provers lay them out; then the
//! words and the logs JSON alone rebuild every note (SPEC §4.14).

use rand::SeedableRng;
use rand::rngs::StdRng;
use serde_json::{Value, json};

use super::*;
use crate::codec::{keccak, tree_of};
use crate::consolidate;
use crate::membership::Membership;
use crate::memo::MEMO_BYTES;
use crate::notes::Spend;
use crate::transact::{self, DerivedPayment, FromWords, TransactRequest};
use seal_core::keys::phrase_from_entropy;
use seal_core::note::{Note, commitment, random_digest};
use seal_core::statement::{TransactCtx, scope};
use seal_core::trace::{consolidate as tc, transact as tt};

const CHAIN_ID: u64 = 31337;
const POOL: [u8; 20] = [0x5f; 20];

fn ctx(memo: &[u8]) -> TransactCtx {
    TransactCtx {
        chain_id: CHAIN_ID,
        pool: POOL,
        recipient: [0; 20],
        relayer: [0; 20],
        fee: 0,
        action_hash: [0; 32],
        memo_hash: keccak(memo),
        hint: [0; 32],
        expiry: 1,
    }
}

#[test]
fn words_and_logs_rebuild_the_wallet() {
    let mut rng = StdRng::seed_from_u64(35);
    let words = phrase_from_entropy(&[7; 32]);
    let a = pool_account(&words, CHAIN_ID, POOL).unwrap();
    let sc = scope(CHAIN_ID, &POOL);
    let pos = Position {
        token: [1; 20],
        mode: 0,
    };
    let asset = pos.asset();

    // A deposit of 100 to a derived precommitment.
    let mut d = deposit_note(&a, &mut rng).unwrap();
    d.note = Some((pos, 100));
    let mut leaves = vec![d.cm().unwrap()];

    // A withdraw of 10 that pays 30 to the action's payment link; the change is 60.
    let memo = vec![0u8; MEMO_BYTES];
    let req = TransactRequest {
        inputs: vec![d.clone()],
        indices: vec![0],
        membership: Membership::Leaves(tree_of(&leaves)),
        to: None,
        fee_to: None,
        refund: false,
        public_out: 10,
        ctx: ctx(&memo),
        memo: Some(memo.clone()),
        words: Some(FromWords {
            account: a,
            payment: Some((DerivedPayment::Link, 30)),
            op: None,
            received: 0,
        }),
    };
    let spends = Spend::all(&req.inputs, &req.indices, &req.membership).unwrap();
    let plan = transact::plan(&req, &spends, &mut rng).unwrap();
    let m = plan.memo.clone().unwrap();
    assert_eq!(m, memo);
    assert_eq!(plan.ctx.hint, plan.hint.unwrap());
    assert_eq!(plan.ctx.memo_hash, keccak(&m));
    // The first nullifier the hint is keyed by is the one the circuit publishes.
    let tree = tree_of(&leaves);
    let input = tt::Input::Note {
        note: Note {
            asset,
            shares: 100,
            owner: d.owner,
        },
        sk: a.sk,
        index: 0,
        path: Box::new(tree.path(0)),
    };
    let nf0 = tt::input_nullifier(&input, &asset, &sc);
    assert_eq!(spends[0].nullifier(&sc), nf0);
    let cms = plan.outputs.map(|o| commitment(&o.pre, &asset, o.shares));
    assert_eq!(plan.change.cm(), Some(cms[1]));
    assert_eq!(plan.link.as_ref().and_then(NoteFile::cm), Some(cms[0]));
    leaves.extend(cms);

    // Consolidate the change (leaf 2) alone.
    let tree = tree_of(&leaves);
    let change = Spend::all(std::slice::from_ref(&plan.change), &[2], &tree).unwrap();
    let cmemo = vec![1u8; MEMO_BYTES];
    let cplan = consolidate::plan(
        &tree,
        &change,
        &ctx(&cmemo),
        Some(&cmemo),
        Some(&a),
        &mut rng,
    )
    .unwrap();
    let cm = cplan.out.note(&a.sk, &asset).commitment();
    let cnf = cplan
        .inputs
        .each_ref()
        .map(|i| digest_hex(&tc::input_nullifier(i, &a.sk, &asset, &sc)));
    let cm_hex = digest_hex(&cm);

    let logs = json!({
        "positions": [hex(&Position { token: [9; 20], mode: 1 }.word()), hex(&pos.word())],
        "logs": [
            { "event": "Deposit", "tx": hex(&[1; 32]), "position": hex(&pos.word()),
              "cm": digest_hex(&leaves[0]), "index": 0, "shares": "100",
              "hint": hex(&d.deposit_hint.unwrap()) },
            { "event": "Transact", "tx": hex(&[2; 32]),
              "nf": [digest_hex(&nf0), digest_hex(&random_digest(&mut rng))],
              "cm": cms.map(|c| digest_hex(&c)), "firstIndex": 1, "hint": hex(&plan.ctx.hint) },
            { "event": "Consolidate", "tx": hex(&[3; 32]), "nf": cnf, "cm": cm_hex,
              "index": 4, "hint": hex(&cplan.ctx.hint) },
        ],
    });
    let r: Value = serde_json::from_str(&rebuild_json(&a, &logs.to_string()).unwrap()).unwrap();
    let notes: Vec<_> = r["notes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| {
            (
                n["index"].as_u64().unwrap(),
                n["spent"].as_bool().unwrap(),
                n["note"]["shares"].as_str().unwrap().to_string(),
                n["note"]["cm"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    let s = |x: &str| x.to_string();
    assert_eq!(
        notes,
        [
            (0, true, s("100"), digest_hex(&leaves[0])),
            (1, false, s("30"), digest_hex(&cms[0])),
            (2, true, s("60"), digest_hex(&cms[1])),
            (4, false, s("60"), digest_hex(&cm)),
        ]
    );
    assert_eq!(r["unopened"], json!([]));
    // The rebuilt link payment is the sender's refundable copy.
    assert!(r["notes"][1]["note"]["refundPk"].is_string());

    // Another account's words open nothing.
    let b = pool_account(&phrase_from_entropy(&[8; 32]), CHAIN_ID, POOL).unwrap();
    let r: Value = serde_json::from_str(&rebuild_json(&b, &logs.to_string()).unwrap()).unwrap();
    assert_eq!(r, json!({ "notes": [], "unopened": [] }));
}

#[test]
fn witnesses_take_words() {
    let words = phrase_from_entropy(&[7; 32]);
    let base = json!({
        "in": [], "inIndex": [], "leaves": [], "chainId": CHAIN_ID, "pool": hex(&POOL), "expiry": 1,
    });
    let with = |extra: Value| {
        let mut j = base.clone();
        j.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        TransactRequest::from_json(&j.to_string())
    };
    let r = with(
        json!({ "words": words, "toLink": true, "toShares": "5", "hintOp": "rfq",
                         "received": "7" }),
    )
    .unwrap();
    let w = r.words.unwrap();
    assert_eq!(w.payment, Some((DerivedPayment::Link, 5)));
    assert_eq!((w.op, w.received), (Some(Op::Rfq), 7));
    assert!(with(json!({ "toLink": true, "toShares": "5" })).is_err());
    assert!(
        with(json!({ "words": words, "toLink": true, "toSelf": true, "toShares": "5" })).is_err()
    );
    assert!(with(json!({ "words": words, "toLink": true })).is_err());
    assert!(with(json!({ "words": "abandon", "toShares": "5", "toSelf": true })).is_err());
    assert!(with(json!({ "words": words, "hintOp": "mint" })).is_err());
}

#[test]
fn one_commitment_at_two_leaves_is_two_notes() {
    // Two deposits of one amount through one deposit address: one precommitment, one amount.
    let mut rng = StdRng::seed_from_u64(36);
    let a = pool_account(&phrase_from_entropy(&[7; 32]), CHAIN_ID, POOL).unwrap();
    let sc = scope(CHAIN_ID, &POOL);
    let mut d = deposit_note(&a, &mut rng).unwrap();
    d.note = Some((
        Position {
            token: [1; 20],
            mode: 0,
        },
        100,
    ));
    let cm = d.cm().unwrap();
    let leaves = tree_of(&[cm, cm]);
    let first = Spend::all(std::slice::from_ref(&d), &[0], &leaves).unwrap();
    let second = Spend::all(std::slice::from_ref(&d), &[1], &leaves).unwrap();
    assert_eq!(second[0].index, 1);
    assert_ne!(first[0].nullifier(&sc), second[0].nullifier(&sc));
    let both = Spend::all(&[d.clone(), d.clone()], &[0, 1], &leaves).unwrap();
    assert_eq!(both.iter().map(|s| s.index).collect::<Vec<_>>(), [0, 1]);
    // An index whose leaf is another commitment, or a missing index, is refused.
    assert!(Spend::all(std::slice::from_ref(&d), &[2], &leaves).is_err());
    assert!(Spend::all(std::slice::from_ref(&d), &[], &leaves).is_err());
}
