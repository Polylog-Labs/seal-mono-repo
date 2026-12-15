//! Run one verifier circuit on a real batch-client proof. This measures
//! the witness before proving an aggregation layer or creating a certificate.
use std::time::Instant;

use p3_recursion::{
    FriRecursionBackend, PcsRecursionBackend, RecursionInput, VerifierCircuitResult,
    build_next_layer_circuit,
};
use rand::{SeedableRng, rngs::StdRng};
use seal_agg::batch::{Backend, P100_BATCH};
use seal_agg::blake3::Blake3;
use seal_agg::cfg::InnerCfg;
use seal_agg::child::{Child, Transact};
use seal_core::{demo, domains::BATCH_ACTION_HASH};

fn main() {
    let mut witness = demo::transact_demo(&mut StdRng::seed_from_u64(0x5ea1)).transfer;
    let mut ctx = demo::demo_ctx();
    ctx.action_hash = BATCH_ACTION_HASH;
    witness.ctx = ctx.limbs();
    let cfg = InnerCfg::new_os(P100_BATCH.inner);
    let start = Instant::now();
    let client = Transact::prove(&cfg, &witness);
    assert!(Transact::verify(&cfg, &client));
    println!(
        "client_ms={} client_bytes={} public={}",
        start.elapsed().as_millis(),
        client.to_bytes().len(),
        client.pv.len()
    );
    let input = RecursionInput::UniStark {
        proof: &client.proof,
        air: Transact::rec_air(),
        public_inputs: client.pv.clone(),
        preprocessed_commit: None,
    };

    let start = Instant::now();
    let backend: Backend = FriRecursionBackend::<32, 16, _>::new_d5(Blake3);
    let (circuit, result) = build_next_layer_circuit::<_, _, _, 5>(&input, &cfg, &backend).unwrap();
    println!(
        "build_ms={} witnesses={} ops={}",
        start.elapsed().as_millis(),
        circuit.witness_count,
        circuit.ops.len()
    );
    let start = Instant::now();
    let public = result.pack_public_inputs(&input).unwrap();
    let mut private = result.pack_private_inputs(&input).unwrap();
    private.extend(backend.additional_private_inputs(&cfg, &input).unwrap());
    let mut runner = circuit.runner();
    runner.set_public_inputs(&public).unwrap();
    runner.set_private_inputs(&private).unwrap();
    backend
        .set_private_data_for_result(&cfg, &mut runner, &result, &input)
        .unwrap();
    let trace = runner.run().unwrap();
    println!(
        "execute_ms={} alu_ops={}",
        start.elapsed().as_millis(),
        trace.alu_trace.op_kind.len()
    );
    let mut calls: Vec<_> = trace.non_primitive_traces.iter().collect();
    calls.sort_by_key(|(key, _)| key.as_str());
    for (key, table) in calls {
        println!("{}={}", key.as_str(), table.rows());
    }
}
