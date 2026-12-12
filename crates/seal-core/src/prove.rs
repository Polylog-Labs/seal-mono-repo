//! Proving and verifying direct proofs (transact, consolidation) under a profile's ZK
//! configuration (docs/SPEC.md §2.8, §6.8).

use p3_uni_stark::{Proof, prove, verify};
use seal_air::consolidate::ConsolidateAir;
use seal_air::transact::TransactAir;

use crate::F;
use crate::config::{DirectConfig, Profile, trace_capacity_bits};
use crate::trace::consolidate::{self, ConsolidateWitness};
use crate::trace::transact::{self, TransactWitness};

pub type DirectProof = Proof<DirectConfig>;

// ---- Transact proofs (docs/SPEC.md §2) ----

/// Prove a transact statement under the profile's ZK direct configuration. Masks and salts
/// come from OS randomness.
pub fn prove_transact<const N_IN: usize, const N_OUT: usize>(
    profile: &Profile,
    w: &TransactWitness<N_IN, N_OUT>,
) -> (DirectProof, Vec<F>) {
    let air = TransactAir::<N_IN, N_OUT>::new();
    let pv = transact::public_values(w);
    let trace = transact::generate_trace(&air, w, trace_capacity_bits(profile.log_blowup));
    let proof = prove(&profile.config(), &air, trace, &pv).expect("honest witness proves");
    (proof, pv)
}

/// Prove a transact statement under an explicit configuration: `Profile::config` on the user
/// paths (`seal-client`), seeded for reproducibility only in tests and the fixture commands
/// (`scripts/audit.sh`).
pub fn prove_transact_with_config<const N_IN: usize, const N_OUT: usize>(
    config: &DirectConfig,
    profile: &Profile,
    w: &TransactWitness<N_IN, N_OUT>,
) -> (DirectProof, Vec<F>) {
    let air = TransactAir::<N_IN, N_OUT>::new();
    let pv = transact::public_values(w);
    let trace = transact::generate_trace(&air, w, trace_capacity_bits(profile.log_blowup));
    let proof = prove(config, &air, trace, &pv).expect("honest witness proves");
    (proof, pv)
}

pub fn verify_transact<const N_IN: usize, const N_OUT: usize>(
    profile: &Profile,
    proof: &DirectProof,
    pv: &[F],
) -> bool {
    let air = TransactAir::<N_IN, N_OUT>::new();
    verify(&profile.config(), &air, proof, pv).is_ok()
}

// ---- Consolidation proofs (docs/SPEC.md §6) ----

/// Prove a consolidation under the profile's ZK direct configuration. Masks and salts come
/// from OS randomness.
pub fn prove_consolidate<const N_IN: usize, const N_OUT: usize>(
    profile: &Profile,
    w: &ConsolidateWitness<N_IN, N_OUT>,
) -> (DirectProof, Vec<F>) {
    let air = ConsolidateAir::<N_IN, N_OUT>::new();
    let pv = consolidate::public_values(w);
    let trace = consolidate::generate_trace(&air, w, trace_capacity_bits(profile.log_blowup));
    let proof = prove(&profile.config(), &air, trace, &pv).expect("honest witness proves");
    (proof, pv)
}

/// Prove a consolidation under an explicit configuration: `Profile::config` on the user paths
/// (`seal-client`), seeded for reproducibility only in tests and the fixture commands
/// (`scripts/audit.sh`).
pub fn prove_consolidate_with_config<const N_IN: usize, const N_OUT: usize>(
    config: &DirectConfig,
    profile: &Profile,
    w: &ConsolidateWitness<N_IN, N_OUT>,
) -> (DirectProof, Vec<F>) {
    let air = ConsolidateAir::<N_IN, N_OUT>::new();
    let pv = consolidate::public_values(w);
    let trace = consolidate::generate_trace(&air, w, trace_capacity_bits(profile.log_blowup));
    let proof = prove(config, &air, trace, &pv).expect("honest witness proves");
    (proof, pv)
}

pub fn verify_consolidate<const N_IN: usize, const N_OUT: usize>(
    profile: &Profile,
    proof: &DirectProof,
    pv: &[F],
) -> bool {
    let air = ConsolidateAir::<N_IN, N_OUT>::new();
    verify(&profile.config(), &air, proof, pv).is_ok()
}
