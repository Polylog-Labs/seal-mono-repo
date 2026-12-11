//! Batch path: statement binding, order, padding, tamper and key pinning (small parameters,
//! transact client proofs).

use p3_field::PrimeCharacteristicRing;
use rand::SeedableRng;
use rand::rngs::StdRng;
use seal_agg::batch::{Aggregator, ClientProof, Event, Layer, TEST_BATCH, statement_digest};
use seal_agg::child::{Child, Transact};
use seal_agg::evm::RootKey;
use seal_core::demo::transact_demo;
use seal_core::{EF, F};

/// Public values per transact slot.
const PV: usize = Transact::SLOT_PV;

fn clone(c: &ClientProof) -> ClientProof {
    ClientProof::from_bytes(&c.to_bytes()).unwrap()
}

/// The demo's transfer and withdraw (real notes, one tree) and a padding-shaped proof with
/// distinct random values.
fn clients() -> Vec<ClientProof> {
    let demo = transact_demo(&mut StdRng::seed_from_u64(3));
    vec![
        Transact::prove_client(&TEST_BATCH, &demo.transfer),
        Transact::prove_client(&TEST_BATCH, &demo.withdraw),
        Transact::padding_proof(&TEST_BATCH),
    ]
}

fn key(a: &Aggregator) -> String {
    let v = a.root_verifier();
    format!(
        "{:?}",
        v.common_data().preprocessed.as_ref().map(|g| &g.commitment)
    )
}

#[test]
fn batch_statement_order_tamper_and_keys() {
    let cs = clients();
    for c in &cs {
        assert!(Transact::verify_client(&TEST_BATCH, c));
    }
    let pad = Transact::padding_proof(&TEST_BATCH);
    assert!(Transact::verify_client(&TEST_BATCH, &pad));
    // The padding root is a random digest: not the demo tree's root.
    assert_ne!(&pad.pv[..8], &cs[0].pv[..8]);

    let mut agg = Aggregator::new(TEST_BATCH, 4, clone(&pad)).expect("owners");
    let (b, stats) = agg.aggregate(&cs).expect("aggregate 3 + 1 padding");
    eprintln!("4 slots: {stats:?}");
    agg.verify(&b).expect("batch verifies");
    // Slot values in order, padding last; the root statement is their keccak digest.
    assert_eq!((b.slot_pv, b.slots.len()), (PV, 4 * PV));
    for (i, c) in cs.iter().enumerate() {
        assert_eq!(b.slot(i), c.pv.as_slice(), "slot {i}");
    }
    assert_eq!(b.slot(3), pad.pv.as_slice());
    assert_eq!(b.digest, statement_digest(&b.slots));
    assert_eq!(b.digest.len(), 16);

    // The root proof does not verify against another digest, and changed or swapped slot
    // values do not match the digest.
    let mut d = b.digest.clone();
    d[5] += F::ONE;
    assert!(
        agg.root_verifier().verify(&b.proof, &d).is_err(),
        "changed digest accepted"
    );
    let mut st = b.slots.clone();
    st[PV + 30] += F::ONE;
    assert_ne!(
        statement_digest(&st),
        b.digest,
        "changed slot value matches"
    );
    let mut sw = b.slots.clone();
    sw[..PV].copy_from_slice(b.slot(1));
    sw[PV..2 * PV].copy_from_slice(b.slot(0));
    assert_ne!(statement_digest(&sw), b.digest, "swapped slots match");

    // Slot order is bound: aggregating swapped proofs gives the swapped values and their
    // digest, under the same key.
    let k1 = key(&agg);
    let swapped = vec![clone(&cs[1]), clone(&cs[0]), clone(&cs[2])];
    let (b2, _) = agg.aggregate(&swapped).expect("aggregate swapped");
    agg.verify(&b2).unwrap();
    assert_eq!(b2.slots, sw);
    assert_eq!(b2.digest, statement_digest(&sw));
    assert_eq!(key(&agg), k1);
    // Neither root proof verifies against the other's digest.
    assert!(agg.root_verifier().verify(&b2.proof, &b.digest).is_err());

    // A tampered client proof (opened value) or a wrong public value does not aggregate.
    let mut bad = clone(&cs[1]);
    bad.proof.opened_values.trace_local[3] += EF::ONE;
    assert!(
        agg.aggregate(&[clone(&cs[0]), bad]).is_err(),
        "tampered opened value aggregated"
    );
    let mut bad = clone(&cs[1]);
    bad.pv[8] += F::ONE; // nullifier limb
    assert!(
        agg.aggregate(&[clone(&cs[0]), bad]).is_err(),
        "wrong nullifier aggregated"
    );
    let mut bad = clone(&cs[1]);
    bad.pv[30] += F::ONE; // an output commitment limb
    assert!(
        agg.aggregate(&[bad]).is_err(),
        "wrong output commitment aggregated"
    );

    // A client proof under another inner configuration (a different key) is rejected.
    let mut other = TEST_BATCH;
    other.inner.num_queries += 1;
    let demo = transact_demo(&mut StdRng::seed_from_u64(4));
    let foreign = Transact::prove_client(&other, &demo.transfer);
    assert!(
        agg.aggregate(&[clone(&cs[0]), foreign]).is_err(),
        "foreign-key proof aggregated"
    );

    // The pinned root key is a function of the parameters: a fresh aggregator (built from
    // another padding proof) derives the same one and verifies the first batch.
    let mut agg2 =
        Aggregator::new(TEST_BATCH, 4, Transact::padding_proof(&TEST_BATCH)).expect("owners");
    let mut events = Vec::new();
    let (b3, _) = agg2
        .aggregate_with(&[clone(&cs[2])], &mut |e| events.push(e))
        .expect("aggregate 1 + 3 padding");
    // Every node is reported in proving order; the all-padding subtree is not proved.
    let shape: Vec<_> = events
        .iter()
        .map(|e| match *e {
            Event::Start(l, i) => ("start", l, i),
            Event::Done(l, i, s) => {
                assert!(s >= 0.0);
                ("done", l, i)
            }
            Event::Padding(l, i) => ("padding", l, i),
        })
        .collect();
    let (l1, l2) = (Layer::Level(1), Layer::Level(2));
    assert_eq!(
        shape,
        [
            ("start", l1, 0),
            ("done", l1, 0),
            ("padding", l1, 1),
            ("start", l2, 0),
            ("done", l2, 0),
            ("start", Layer::Digest, 0),
            ("done", Layer::Digest, 0),
            ("start", Layer::Wrap, 0),
            ("done", Layer::Wrap, 0),
            ("start", Layer::Root, 0),
            ("done", Layer::Root, 0),
        ]
    );
    agg2.verify(&b3).unwrap();
    assert_eq!(key(&agg2), k1, "root key differs between aggregators");
    agg2.verify(&b).unwrap();
}

#[test]
fn single_batch_preserves_the_key_and_proof() {
    let clients = clients();
    let pad = Transact::padding_proof(&TEST_BATCH);
    let mut retained = Aggregator::new(TEST_BATCH, 4, clone(&pad)).unwrap();
    // Include a full padding subtree and an odd pair in the real-containing subtree.
    let (original, _) = retained.aggregate(&clients[..1]).unwrap();
    let key = RootKey::new(&retained.root_verifier(), &TEST_BATCH.root).to_bytes();
    drop(retained);

    let streamed =
        Aggregator::aggregate_once(TEST_BATCH, 4, pad, &clients[..1], &mut |_| {}, &mut |_| {})
            .unwrap();
    streamed
        .batch
        .verify::<Transact>(4, &streamed.verifier)
        .unwrap();
    assert_eq!(
        key,
        RootKey::new(&streamed.verifier, &TEST_BATCH.root).to_bytes()
    );
    assert_eq!(original.slots, streamed.batch.slots);
    assert_eq!(original.digest, streamed.batch.digest);
    // TEST_BATCH disables query PoW, so the two executions can be compared byte for byte.
    assert_eq!(
        postcard::to_allocvec(&original.proof).unwrap(),
        postcard::to_allocvec(&streamed.batch.proof).unwrap(),
    );
}
