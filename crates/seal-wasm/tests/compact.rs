//! The browser's memory choice must not change a single encoded proof byte.

use rand::{SeedableRng, rngs::StdRng};
use seal_agg::batch::P100_BATCH;
use seal_agg::cfg::InnerCfg;
use seal_agg::child::{Child, Transact};
use seal_core::config::{P100T, ProofMemory};
use seal_core::demo::{consolidate_demo, transact_demo};
use seal_core::evm::{Verifier, encode_proof};
use seal_core::prove::{prove_consolidate_with_config, prove_transact_with_config};

#[test]
fn compact_proofs_match_standard_proofs() {
    // Large enough to cross the 8 MiB threshold. Disable grinding in this test so that
    // different thread schedules cannot pick different valid nonces.
    let mut profile = P100T;
    profile.log_blowup = 5;
    profile.query_pow_bits = 0;
    let mut batch = P100_BATCH.inner;
    batch.log_blowup = profile.log_blowup;
    batch.query_pow_bits = 0;
    let mut rng = StdRng::seed_from_u64(42);
    let transfer = transact_demo(&mut rng).transfer;
    let merge = consolidate_demo(&mut rng).eight;
    let proofs = |memory| {
        let mut seeds = StdRng::seed_from_u64(87);
        let mut next = || StdRng::from_rng(&mut seeds);
        let cfg = profile.config_with_memory(next(), next(), memory);
        let (proof, pv) = prove_transact_with_config(&cfg, &profile, &transfer);
        let v = Verifier::transact(&profile);
        let send = encode_proof(&v.shape, &proof);
        v.verify(&send, &pv).unwrap();

        let cfg = profile.config_with_memory(next(), next(), memory);
        let (proof, pv) = prove_consolidate_with_config(&cfg, &profile, &merge);
        let v = Verifier::consolidate(&profile);
        let combine = encode_proof(&v.shape, &proof);
        v.verify(&combine, &pv).unwrap();

        let cfg = InnerCfg::with_memory(batch, next(), next(), memory);
        let slot = Transact::prove(&cfg, &transfer);
        assert!(Transact::verify(&cfg, &slot));
        (send, combine, slot.to_bytes())
    };
    let standard = proofs(ProofMemory::Standard);
    let compact = proofs(ProofMemory::Compact);
    assert!(standard.0 == compact.0, "transact proof differs");
    assert!(standard.1 == compact.1, "consolidation proof differs");
    assert!(standard.2 == compact.2, "batch slot differs");
}
