//! Prove a salted transaction, reconstruct its Merkle paths from the transcript
//! and execute the recursive verifier on the resulting real proof. This does
//! not prove the recursive trace or benchmark onchain verification.
use p3_circuit::ops::{Blake3CompressTrace, NpoTypeId};
use p3_recursion::{
    FriRecursionBackend, PcsRecursionBackend, RecursionInput, VerifierCircuitResult,
    build_next_layer_circuit,
};
use rand::{SeedableRng, rngs::StdRng};
use seal_agg::batch::{Backend, TEST_BATCH};
use seal_agg::blake3::Blake3;
use seal_agg::cfg::InnerCfg;
use seal_agg::child::{Child, Transact};
use seal_core::demo;

#[test]
fn salted_transaction_in_the_recursive_verifier() {
    let mut rng = StdRng::seed_from_u64(535);
    let witness = demo::transact_demo(&mut rng).transfer;
    let cfg = InnerCfg::new_os(TEST_BATCH.inner);
    let client = Transact::prove(&cfg, &witness);
    assert!(Transact::verify(&cfg, &client));
    let input = RecursionInput::UniStark {
        proof: &client.proof,
        air: Transact::rec_air(),
        public_inputs: client.pv.clone(),
        preprocessed_commit: None,
    };
    let backend: Backend = FriRecursionBackend::<32, 16, _>::new_d5(Blake3);
    let (circuit, result) = build_next_layer_circuit::<_, _, _, 5>(&input, &cfg, &backend).unwrap();
    let public = result.pack_public_inputs(&input).unwrap();
    let mut private = result.pack_private_inputs(&input).unwrap();
    let paths = backend.additional_private_inputs(&cfg, &input).unwrap();
    assert!(!paths.is_empty());
    assert_eq!(paths.len() % 16, 0);
    eprintln!(
        "recursive verifier: {} witnesses, {} sibling digests",
        circuit.witness_count,
        paths.len() / 16
    );
    private.extend(paths);
    let mut runner = circuit.runner();
    runner.set_public_inputs(&public).unwrap();
    runner.set_private_inputs(&private).unwrap();
    backend
        .set_private_data_for_result(&cfg, &mut runner, &result, &input)
        .unwrap();
    let traces = runner.run().unwrap();
    let ops = traces
        .non_primitive_trace::<Blake3CompressTrace>(&NpoTypeId::blake3_compress())
        .unwrap();
    eprintln!("BLAKE3 compressions: {}", ops.operations.len());
    assert!(!ops.operations.is_empty());
}
