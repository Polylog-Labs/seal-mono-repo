//! Evaluate the conditional interactive bound on the actual candidate key and AIRs.
//! This file runs as an integration test in the temporary review workspace.
use seal_agg::batch::{Aggregator, P100_BATCH};
use seal_agg::child::{Child, Transact};
use seal_agg::evm::{Layout, RootKey};
use seal_agg::shape::{key_tables, rigorous_bits};
use seal_core::config::Profile;
use seal_core::soundness::{Count, Fri, Transcript, bound, client_table};
use seal_core::transact::{self, TransactAir};

fn client_error() -> f64 {
    let f = P100_BATCH.inner;
    let profile = Profile {
        name: "P100_BATCH inner",
        log_blowup: f.log_blowup,
        num_queries: f.num_queries,
        max_log_arity: f.max_log_arity,
        log_final_poly_len: f.log_final_poly_len,
        commit_pow_bits: f.commit_pow_bits,
        query_pow_bits: f.query_pow_bits,
        batch_pow_bits: 0,
    };
    let air = TransactAir::<2, 3>::new();
    let table = client_table(
        "transact",
        &profile,
        &air,
        air.layout.rows,
        transact::QUOTIENT_CHUNKS,
    );
    let fri = Fri::of(&profile, Transcript::Poseidon1);
    (-bound(&fri, &[table], 0, Count::Dkt26).sum_bits).exp2()
}

#[test]
fn compare_16_slot_keys() {
    let load = |name| {
        RootKey::from_bytes(&std::fs::read(std::env::var_os(name).unwrap()).unwrap()).unwrap()
    };
    let reference = load("ROOT20");
    let trial = load("ROOT22");
    let mut params = P100_BATCH;
    assert_eq!(reference.fri, params.root);
    assert_eq!(
        (params.root.num_queries, params.root.query_pow_bits),
        (20, 24)
    );
    params.root.num_queries = 22;
    assert_eq!(trial.fri, params.root);
    assert_ne!(reference.seed_fri, trial.seed_fri);
    let mut expected = reference.clone();
    expected.fri = params.root;
    expected.seed_fri.clone_from(&trial.seed_fri);
    assert!(
        expected.to_bytes() == trial.to_bytes(),
        "unexpected key change"
    );

    let agg = Aggregator::<Transact>::new(params, 16, Transact::padding_proof(&params)).unwrap();
    assert!(RootKey::new(&agg.root_verifier(), &params.root).to_bytes() == trial.to_bytes());
    let mut shared = 16.0 * client_error();
    let layers = agg.layer_tables();
    let counts = [
        ("L1", 8),
        ("L2", 4),
        ("L3", 2),
        ("L4", 1),
        ("K", 1),
        ("W", 1),
    ];
    assert_eq!(layers.len(), counts.len());
    for ((name, tables, _), (layer, count)) in layers.into_iter().zip(counts) {
        assert_eq!(name, layer);
        let b = rigorous_bits(&params.outer, &tables, Transcript::Poseidon1);
        shared += f64::from(count) * (-b.sum_bits).exp2();
    }
    for (key, prefix, bits) in [(&reference, 80_652, 101.3716), (&trial, 86_180, 103.6620)] {
        assert_eq!(Layout::new(key).siblings, prefix);
        let root = rigorous_bits(&key.fri, &key_tables(key), Transcript::Keccak);
        let tree = -(shared + (-root.sum_bits).exp2()).log2();
        println!(
            "{} root queries, {tree:.4} conditional interactive bits",
            key.fri.num_queries
        );
        assert!((tree - bits).abs() < 0.00005);
    }
}
