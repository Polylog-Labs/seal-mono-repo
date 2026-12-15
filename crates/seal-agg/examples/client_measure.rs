//! Measure a wallet proof for one batch slot, before recursive aggregation.
//! This uses the same witness generator and seed on both sides of the comparison.
use std::{hint::black_box, time::Instant};

use rand::{SeedableRng, rngs::StdRng};
use seal_agg::{
    batch::P100_BATCH,
    child::{Child, ClientProof, Transact},
};
use seal_core::{demo, domains::BATCH_ACTION_HASH};

fn main() {
    let mut witness = demo::transact_demo(&mut StdRng::seed_from_u64(0x5ea1)).transfer;
    let mut ctx = demo::demo_ctx();
    ctx.action_hash = BATCH_ACTION_HASH;
    witness.ctx = ctx.limbs();
    let profile = P100_BATCH.inner;
    println!(
        "queries={} log_blowup={} grinding={} public={}",
        profile.num_queries,
        profile.log_blowup,
        profile.query_pow_bits,
        Transact::SLOT_PV,
    );

    let t = Instant::now();
    let slot = Transact::prove_client(&P100_BATCH, &witness);
    let prove = t.elapsed();
    let bytes = slot.to_bytes();
    let decoded = ClientProof::<Transact>::from_bytes(&bytes).unwrap();
    assert_eq!(slot.pv, decoded.pv);
    assert_eq!(decoded.to_bytes(), bytes);
    println!(
        "prove_ms={} client_bytes={}",
        prove.as_millis(),
        bytes.len()
    );
    let t = Instant::now();
    for _ in 0..31 {
        assert!(Transact::verify_client(&P100_BATCH, black_box(&decoded)));
    }
    println!("verify_mean_us={}", t.elapsed().as_micros() / 31);
}
