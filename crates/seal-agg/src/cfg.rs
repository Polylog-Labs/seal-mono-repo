//! Configurations of the batch layers (docs/SPEC.md §A.3).
//!
//! * `InnerCfg`: the client proof, ZK exactly as seal's direct proof (D1). That means
//!   `HidingFriPcs` with `NUM_RANDOM_CODEWORDS` random codewords, a salted
//!   `MerkleTreeHidingMmcs` (5 salt elements), and the quintic extension. It differs from the
//!   direct proof only in its hash: Poseidon1-16 MMCS and a Poseidon1 duplex challenger, so
//!   that a circuit can verify it.
//! * `OuterCfg`: the aggregation layers. Non-hiding `TwoAdicFriPcs`, Poseidon1-16, quintic.
//!
//! Each config implements `FriRecursionConfig`, following Plonky3-recursion's built-in
//! `KoalaBearD4Poseidon2SaltedConfig` (salted, D4, Poseidon2) and `KoalaBearD5Poseidon1Binary`
//! (D5, Poseidon1, not hiding). Upstream has no built-in config that combines D5, Poseidon1
//! and salting.

use std::sync::Arc;

use p3_challenger::{DuplexChallenger, HashChallenger, SerializingChallenger32};
use p3_circuit::ops::poseidon1_perm::KoalaBearD1Width16;
use p3_circuit::ops::{Poseidon1Config, generate_poseidon1_trace, generate_recompose_trace};
use p3_circuit::{CircuitBuilder, CircuitRunner, NonPrimitiveOpId};
use p3_commit::{ExtensionMmcs, Pcs};
use p3_dft::Radix2DitParallel;
use p3_field::Field;
use p3_field::extension::QuinticTrinomialExtensionField;
use p3_fri::{FriParameters, HidingFriPcs, TwoAdicFriPcs};
use p3_keccak::Keccak256Hash;
use p3_koala_bear::{KoalaBear, Poseidon1KoalaBear, default_koalabear_poseidon1_16};
use p3_lookup::logup::LogUpGadget;
use p3_merkle_tree::{MerkleTreeHidingMmcs, MerkleTreeMmcs};
use p3_recursion::generation::{
    OpeningTranscript, merge_hiding_random_openings, observe_opened_values,
};
use p3_recursion::pcs::fri::{
    FriProofTargets, HidingFriProofTargets, InputProofTargets, MerkleCapTargets,
    RecExtensionValMmcs, RecValHidingMmcs, RecValMmcs, Witness,
};
use p3_recursion::pcs::{
    restore_fri_query_paths, restore_hiding_fri_query_paths, set_fri_mmcs_private_data,
};
use p3_recursion::{
    FriRecursionConfig, FriVerifierParams, NativeFriParams, RecursionInput, RecursiveAir,
    VerificationError,
};
use p3_symmetric::{
    CompressionFunctionFromHasher, PaddingFreeSponge, Permutation, SerializingHasher,
    TruncatedPermutation,
};
use p3_uni_stark::{StarkConfig, StarkGenericConfig, Val};
use rand::SeedableRng;
use rand::rngs::StdRng;
use seal_core::config::{NUM_RANDOM_CODEWORDS, ProofMemory};

pub type F = KoalaBear;
pub type EF = QuinticTrinomialExtensionField<F>;
pub type Perm = Poseidon1KoalaBear<16>;
pub type Hash = PaddingFreeSponge<Perm, 16, 8, 8>;
pub type Compress = TruncatedPermutation<Perm, 2, 8, 16>;
type Pk = <F as Field>::Packing;
pub type PlainMmcs = MerkleTreeMmcs<Pk, Pk, Hash, Compress, 2, 8>;
/// Salt elements per Merkle leaf, as the direct proof (docs/SPEC.md §0.6).
pub use seal_core::config::SALT;
pub type HidingMmcs = MerkleTreeHidingMmcs<Pk, Pk, Hash, Compress, StdRng, 2, 8, SALT>;
pub type HidingChMmcs = ExtensionMmcs<F, EF, HidingMmcs>;
pub type PlainChMmcs = ExtensionMmcs<F, EF, PlainMmcs>;
pub type Dft = Radix2DitParallel<F>;
pub type Chal = DuplexChallenger<F, Perm, 16, 8>;
pub type InnerPcs = HidingFriPcs<F, Dft, HidingMmcs, HidingChMmcs, StdRng>;
pub type InnerStark = StarkConfig<InnerPcs, EF, Chal>;
pub type OuterPcs = TwoAdicFriPcs<F, Dft, PlainMmcs, PlainChMmcs>;
pub type OuterStark = StarkConfig<OuterPcs, EF, Chal>;

type RecHiding = RecValHidingMmcs<F, 8, SALT, Hash, Compress, StdRng>;
type InInputProof = InputProofTargets<F, EF, RecHiding>;
type InOpening = HidingFriProofTargets<
    F,
    EF,
    RecExtensionValMmcs<F, EF, 8, RecHiding>,
    InInputProof,
    Witness<F>,
>;
type RecPlain = RecValMmcs<F, 8, Hash, Compress>;
type OutInputProof = InputProofTargets<F, EF, RecPlain>;
type OutOpening =
    FriProofTargets<F, EF, RecExtensionValMmcs<F, EF, 8, RecPlain>, OutInputProof, Witness<F>>;

pub const PERM_CFG: Poseidon1Config = Poseidon1Config::KOALA_BEAR_D1_W16;

/// Committed LDEs of the aggregation layers at least this large are kept as coefficients and
/// recomputed in blocks (vendor/PATCHES.md §5). Proofs and keys do not depend on it.
pub const LAZY_LDE_MIN_BYTES: usize = 32 << 20;

/// [`LAZY_LDE_MIN_BYTES`], or `SEAL_LAZY_LDE_MIN_BYTES` (a byte count, or `off` to keep every LDE
/// dense) for measurements.
pub fn lazy_lde_min_bytes() -> Option<usize> {
    match std::env::var("SEAL_LAZY_LDE_MIN_BYTES") {
        Ok(v) if v == "off" => None,
        Ok(v) => Some(
            v.parse()
                .expect("SEAL_LAZY_LDE_MIN_BYTES: a byte count or off"),
        ),
        Err(_) => Some(LAZY_LDE_MIN_BYTES),
    }
}

/// Below this much memory the low-memory mode is the default (docs/hash-based/SPEC.md §B.5):
/// a 16-slot batch then fits in 3 GB.
pub const LOW_MEMORY_BYTES: u64 = 6 << 30;

/// The memory this process may use on Linux: the smallest `memory.max` of its cgroup and the
/// cgroups above it, and the machine's `MemTotal`. `None` elsewhere.
pub fn memory_limit() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let total = std::fs::read_to_string("/proc/meminfo").ok().and_then(|m| {
            m.lines()
                .find_map(|l| l.strip_prefix("MemTotal:"))
                .and_then(|v| v.trim().trim_end_matches("kB").trim().parse::<u64>().ok())
                .map(|kb| kb << 10)
        });
        let mut limit = total;
        if let Some(path) = std::fs::read_to_string("/proc/self/cgroup")
            .ok()
            .and_then(|c| {
                c.lines()
                    .find_map(|l| l.strip_prefix("0::").map(str::to_owned))
            })
        {
            let mut dir = std::path::PathBuf::from("/sys/fs/cgroup");
            dir.push(path.trim_start_matches('/'));
            for d in dir
                .ancestors()
                .take_while(|d| d.starts_with("/sys/fs/cgroup"))
            {
                if let Some(max) = std::fs::read_to_string(d.join("memory.max"))
                    .ok()
                    .and_then(|v| v.trim().parse::<u64>().ok())
                {
                    limit = Some(limit.map_or(max, |l| l.min(max)));
                }
            }
        }
        limit
    }
    #[cfg(not(target_os = "linux"))]
    None
}

/// Which layers keep lazy LDEs (vendor/PATCHES.md §5). Proofs do not depend on it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LazyLayers {
    /// The root, whose LDEs dominate (14 GB of 28 GB for 16 slots): the fastest.
    Root,
    /// Also the digest layer and the wrap, the largest Poseidon layers: 3 GB for 16 slots.
    Large,
    /// Every layer.
    All,
}

/// `SEAL_LAZY_LDE_LAYERS` (`root`, `large` or `all`), and otherwise [`LazyLayers::Large`] when
/// [`memory_limit`] is below [`LOW_MEMORY_BYTES`] and [`LazyLayers::Root`] when it is not.
pub fn lazy_layers() -> LazyLayers {
    static MODE: std::sync::OnceLock<LazyLayers> = std::sync::OnceLock::new();
    *MODE.get_or_init(|| match std::env::var("SEAL_LAZY_LDE_LAYERS").as_deref() {
        Ok("root") => LazyLayers::Root,
        Ok("large") => LazyLayers::Large,
        Ok("all") => LazyLayers::All,
        Ok(v) => panic!("SEAL_LAZY_LDE_LAYERS: root, large or all, not {v}"),
        Err(_) if memory_limit().is_some_and(|m| m < LOW_MEMORY_BYTES) => LazyLayers::Large,
        Err(_) => LazyLayers::Root,
    })
}

#[cfg(feature = "lazy-lde")]
fn lazy<V, D, M, FM>(pcs: TwoAdicFriPcs<V, D, M, FM>, on: bool) -> TwoAdicFriPcs<V, D, M, FM> {
    match lazy_lde_min_bytes() {
        Some(n) if on => pcs.with_lazy_lde(n),
        _ => pcs,
    }
}

/// Without the `lazy-lde` feature every LDE stays dense (a client prover never aggregates).
#[cfg(not(feature = "lazy-lde"))]
fn lazy<V, D, M, FM>(pcs: TwoAdicFriPcs<V, D, M, FM>, _root: bool) -> TwoAdicFriPcs<V, D, M, FM> {
    pcs
}

/// R's quotient chunks are lazy in the low-memory modes: 0.86 GB for 16 slots, about 0.8 s more
/// at four workers.
#[cfg(feature = "lazy-lde")]
fn lazy_quotients<V, D, M, FM>(pcs: TwoAdicFriPcs<V, D, M, FM>) -> TwoAdicFriPcs<V, D, M, FM> {
    pcs.with_lazy_quotients(lazy_layers() != LazyLayers::Root)
}

#[cfg(not(feature = "lazy-lde"))]
fn lazy_quotients<V, D, M, FM>(pcs: TwoAdicFriPcs<V, D, M, FM>) -> TwoAdicFriPcs<V, D, M, FM> {
    pcs
}

/// FRI parameters of one config.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FriP {
    pub log_blowup: usize,
    pub num_queries: usize,
    pub max_log_arity: usize,
    pub log_final_poly_len: usize,
    pub commit_pow_bits: usize,
    pub query_pow_bits: usize,
}

pub fn fri_params<M>(p: &FriP, mmcs: M) -> FriParameters<M> {
    FriParameters {
        max_log_arity: p.max_log_arity,
        log_blowup: p.log_blowup,
        log_final_poly_len: p.log_final_poly_len,
        num_queries: p.num_queries,
        batch_proof_of_work_bits: 0,
        commit_proof_of_work_bits: p.commit_pow_bits,
        query_proof_of_work_bits: p.query_pow_bits,
        mmcs,
    }
}

fn verifier_params(p: &FriP) -> FriVerifierParams {
    FriVerifierParams::with_mmcs(
        p.log_blowup,
        p.log_final_poly_len,
        p.max_log_arity,
        p.commit_pow_bits,
        p.query_pow_bits,
        p.num_queries,
        PERM_CFG,
    )
}

/// D5 Poseidon lanes are base-field values carried in the constant coefficient of an
/// extension element (as upstream's private `LiftPermToQuintic`).
#[derive(Clone)]
pub struct LiftPermToQuintic(pub Perm);

impl Permutation<[EF; 16]> for LiftPermToQuintic {
    fn permute(&self, input: [EF; 16]) -> [EF; 16] {
        use p3_field::BasedVectorSpace;
        let b: [F; 16] = core::array::from_fn(|i| input[i].as_basis_coefficients_slice()[0]);
        let o = self.0.permute(b);
        core::array::from_fn(|i| EF::from(o[i]))
    }
}

fn prepare_circuit(circuit: &mut CircuitBuilder<EF>) {
    circuit.enable_poseidon1_perm_base::<KoalaBearD1Width16, _>(
        generate_poseidon1_trace::<EF, KoalaBearD1Width16>,
        LiftPermToQuintic(default_koalabear_poseidon1_16()),
    );
    circuit.enable_recompose::<F>(generate_recompose_trace::<F, EF>);
    circuit.set_recompose_coeff_ctl_for_decompose_links(true);
}

fn hash_compress() -> (Hash, Compress) {
    let perm = default_koalabear_poseidon1_16();
    (Hash::new(perm.clone()), Compress::new(perm))
}

// ------------------------------------------------------------------------------- inner (ZK)

#[derive(Clone)]
pub struct InnerCfg {
    pub cfg: Arc<InnerStark>,
    pub p: FriP,
    fvp: FriVerifierParams,
    native: NativeFriParams,
}

impl InnerCfg {
    /// Verification and recursive verifier construction never sample masks or salts.
    pub(crate) fn for_verifier(p: FriP) -> Self {
        Self::with_rngs(p, StdRng::seed_from_u64(0), StdRng::seed_from_u64(0))
    }

    /// Masks and salts from OS randomness: every real client proof.
    pub fn new_os(p: FriP) -> Self {
        Self::with_rngs(p, rand::make_rng::<StdRng>(), rand::make_rng::<StdRng>())
    }

    /// Low-level constructor used by the deterministic fixture writer and the two constructors above.
    pub fn with_rngs(p: FriP, mask_rng: StdRng, salt_rng: StdRng) -> Self {
        Self::with_memory(p, mask_rng, salt_rng, ProofMemory::Standard)
    }

    /// As `with_rngs`, with a choice of working memory for a client proof.
    pub fn with_memory(p: FriP, mask_rng: StdRng, salt_rng: StdRng, memory: ProofMemory) -> Self {
        let (h, c) = hash_compress();
        let mmcs = HidingMmcs::new(h, c, 0, salt_rng).with_pruned_layers(memory.pruned_layers());
        let fri = fri_params(&p, HidingChMmcs::new(mmcs.clone()));
        let native = NativeFriParams::try_from_native::<F, _>(&fri).expect("FRI params");
        let pcs = InnerPcs::new(Dft::default(), mmcs, fri, NUM_RANDOM_CODEWORDS, mask_rng);
        let cfg = InnerStark::new(
            memory.configure(pcs),
            Chal::new(default_koalabear_poseidon1_16()),
        );
        Self {
            cfg: Arc::new(cfg),
            p,
            fvp: verifier_params(&p),
            native,
        }
    }
}

impl StarkGenericConfig for InnerCfg {
    type Pcs = InnerPcs;
    type Challenge = EF;
    type Challenger = Chal;
    fn pcs(&self) -> &InnerPcs {
        self.cfg.pcs()
    }
    fn initialise_challenger(&self) -> Chal {
        self.cfg.initialise_challenger()
    }
}

impl FriRecursionConfig for InnerCfg {
    type Commitment = MerkleCapTargets<F, 8>;
    type InputProof = InInputProof;
    type OpeningProof = InOpening;
    type RawOpeningProof = <InnerPcs as Pcs<EF, Chal>>::Proof;
    const DIGEST_ELEMS: usize = 8;

    fn native_fri_validation_params(&self) -> Option<NativeFriParams> {
        Some(self.native)
    }

    fn with_fri_opening_proof<'a, A, T>(
        prev: &RecursionInput<'a, Self, A>,
        f: impl FnOnce(&Self::RawOpeningProof) -> T,
    ) -> T
    where
        A: RecursiveAir<Val<Self>, Self::Challenge, LogUpGadget>,
    {
        match prev {
            RecursionInput::UniStark { proof, .. } => f(&proof.opening_proof),
            RecursionInput::BatchStark { proof, .. } => f(&proof.proof.opening_proof),
        }
    }

    fn prepare_circuit_for_verification(
        &self,
        circuit: &mut CircuitBuilder<EF>,
    ) -> Result<(), VerificationError> {
        prepare_circuit(circuit);
        Ok(())
    }

    fn pcs_verifier_params(&self) -> &FriVerifierParams {
        &self.fvp
    }

    fn set_fri_private_data(
        config: &Self,
        runner: &mut CircuitRunner<'_, EF>,
        op_ids: &[NonPrimitiveOpId],
        opening_proof: &Self::RawOpeningProof,
        transcript: OpeningTranscript<Self>,
    ) -> Result<(), &'static str> {
        let (h, c) = hash_compress();
        // Verification only: this instance never commits or draws randomness.
        let hiding = HidingMmcs::new(h.clone(), c.clone(), 0, StdRng::seed_from_u64(0)); // audit-p3: verification only
        let tree = PlainMmcs::new(h, c, 0);
        let fri = fri_params(&config.p, HidingChMmcs::new(hiding.clone()));
        let OpeningTranscript {
            mut challenger,
            mut commitments_with_opening_points,
        } = transcript;
        merge_hiding_random_openings::<Self>(
            &mut commitments_with_opening_points,
            &opening_proof.0,
        )
        .map_err(|_| "merge hiding random openings")?;
        observe_opened_values::<Self>(
            &mut challenger,
            &commitments_with_opening_points,
            fri.batch_proof_of_work_bits,
        );
        let claims: Vec<_> = commitments_with_opening_points
            .into_iter()
            .map(Into::into)
            .collect();
        let paths = restore_hiding_fri_query_paths(
            &fri,
            &hiding,
            &tree,
            &tree,
            &opening_proof.1,
            &mut challenger,
            &claims,
        )
        .map_err(|_| "restore salted FRI query paths")?;
        set_fri_mmcs_private_data::<F, EF, 8>(runner, op_ids, &paths, PERM_CFG)
    }
}

// ------------------------------------------------------------------------- outer (not ZK)

#[derive(Clone)]
pub struct OuterCfg {
    pub cfg: Arc<OuterStark>,
    pub p: FriP,
    fvp: FriVerifierParams,
    native: NativeFriParams,
    fri: Arc<(PlainMmcs, FriParameters<PlainChMmcs>)>,
}

impl OuterCfg {
    /// The config of the digest layer and the wrap.
    pub fn new(p: FriP) -> Self {
        Self::with_lazy(p, lazy_layers() != LazyLayers::Root)
    }

    /// The config of the levels L1.., whose LDEs are smaller.
    pub fn for_levels(p: FriP) -> Self {
        Self::with_lazy(p, lazy_layers() == LazyLayers::All)
    }

    fn with_lazy(p: FriP, lazy_lde: bool) -> Self {
        let (h, c) = hash_compress();
        let mmcs = PlainMmcs::new(h, c, 0);
        let fri = fri_params(&p, PlainChMmcs::new(mmcs.clone()));
        let native = NativeFriParams::try_from_native::<F, _>(&fri).expect("FRI params");
        let pcs = lazy(
            OuterPcs::new(Dft::default(), mmcs.clone(), fri.clone()),
            lazy_lde,
        );
        let cfg = OuterStark::new(pcs, Chal::new(default_koalabear_poseidon1_16()));
        Self {
            cfg: Arc::new(cfg),
            p,
            fvp: verifier_params(&p),
            native,
            fri: Arc::new((mmcs, fri)),
        }
    }
}

impl StarkGenericConfig for OuterCfg {
    type Pcs = OuterPcs;
    type Challenge = EF;
    type Challenger = Chal;
    fn pcs(&self) -> &OuterPcs {
        self.cfg.pcs()
    }
    fn initialise_challenger(&self) -> Chal {
        self.cfg.initialise_challenger()
    }
}

impl FriRecursionConfig for OuterCfg {
    type Commitment = MerkleCapTargets<F, 8>;
    type InputProof = OutInputProof;
    type OpeningProof = OutOpening;
    type RawOpeningProof = <OuterPcs as Pcs<EF, Chal>>::Proof;
    const DIGEST_ELEMS: usize = 8;

    fn native_fri_validation_params(&self) -> Option<NativeFriParams> {
        Some(self.native)
    }

    fn with_fri_opening_proof<'a, A, T>(
        prev: &RecursionInput<'a, Self, A>,
        f: impl FnOnce(&Self::RawOpeningProof) -> T,
    ) -> T
    where
        A: RecursiveAir<Val<Self>, Self::Challenge, LogUpGadget>,
    {
        match prev {
            RecursionInput::UniStark { proof, .. } => f(&proof.opening_proof),
            RecursionInput::BatchStark { proof, .. } => f(&proof.proof.opening_proof),
        }
    }

    fn prepare_circuit_for_verification(
        &self,
        circuit: &mut CircuitBuilder<EF>,
    ) -> Result<(), VerificationError> {
        prepare_circuit(circuit);
        Ok(())
    }

    fn pcs_verifier_params(&self) -> &FriVerifierParams {
        &self.fvp
    }

    fn set_fri_private_data(
        config: &Self,
        runner: &mut CircuitRunner<'_, EF>,
        op_ids: &[NonPrimitiveOpId],
        opening_proof: &Self::RawOpeningProof,
        transcript: OpeningTranscript<Self>,
    ) -> Result<(), &'static str> {
        let OpeningTranscript {
            mut challenger,
            commitments_with_opening_points,
        } = transcript;
        observe_opened_values::<Self>(
            &mut challenger,
            &commitments_with_opening_points,
            config.fri.1.batch_proof_of_work_bits,
        );
        let claims: Vec<_> = commitments_with_opening_points
            .iter()
            .cloned()
            .map(Into::into)
            .collect();
        let paths = restore_fri_query_paths(
            &config.fri.1,
            &config.fri.0,
            &config.fri.0,
            opening_proof,
            &mut challenger,
            &claims,
        )
        .map_err(|_| "restore FRI query paths")?;
        set_fri_mmcs_private_data::<F, EF, 8>(runner, op_ids, &paths, PERM_CFG)
    }
}

// ----------------------------------------------------------------- final layer (keccak, not ZK)

/// The EVM-facing final layer: seal's direct-proof hash and challenger (`seal_core::config`)
/// without hiding: Keccak-256 MMCS over serialized field elements, keccak transcript.
pub type KHash = SerializingHasher<Keccak256Hash>;
pub type KCompress = CompressionFunctionFromHasher<Keccak256Hash, 2, 32>;
pub type KMmcs = MerkleTreeMmcs<F, u8, KHash, KCompress, 2, 32>;
pub type KChMmcs = ExtensionMmcs<F, EF, KMmcs>;
pub type KPcs = TwoAdicFriPcs<F, Dft, KMmcs, KChMmcs>;
pub type KChal = SerializingChallenger32<F, HashChallenger<u8, Keccak256Hash, 32>>;
pub type KeccakStark = StarkConfig<KPcs, EF, KChal>;

/// Bottom Merkle digest layers the root's trees drop and recompute when opened
/// (vendor/PATCHES.md §5): about 7/8 of their digests. Proofs do not depend on it.
pub const ROOT_PRUNED_LAYERS: usize = 3;

pub fn keccak_config(p: &FriP) -> KeccakStark {
    let h = Keccak256Hash {};
    let mmcs = KMmcs::new(KHash::new(h), KCompress::new(h), 0).with_pruned_layers(
        std::env::var("SEAL_ROOT_PRUNED_LAYERS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(ROOT_PRUNED_LAYERS),
    );
    let fri = fri_params(p, KChMmcs::new(mmcs.clone()));
    // In the low-memory modes R's quotient chunks are lazy too: 0.86 GB for 16 slots, about
    // 0.8 s more at four workers.
    let pcs = lazy_quotients(lazy(KPcs::new(Dft::default(), mmcs, fri), true));
    KeccakStark::new(pcs, KChal::from_hasher(vec![], h))
}

#[cfg(test)]
mod tests {
    use p3_circuit::StatementExport;
    use p3_circuit::ops::{NpoTypeId, Poseidon1Trace};
    use p3_circuit_prover::batch_stark_prover::poseidon1_preprocessor;
    use p3_field::PrimeCharacteristicRing;
    use p3_recursion::pcs::hash_base_targets;
    use p3_symmetric::CryptographicHasher;

    use super::*;
    use crate::child::{Child, Transact};

    #[test]
    fn statement_sponge_uses_ordered_overwrite_rows() {
        let perm = default_koalabear_poseidon1_16();
        for (width, schedule) in [
            (Transact::SLOT_PV, &[8, 8, 8, 8, 8, 8, 8, 8, 8, 4][..]),
            (2 * crate::batch::NODE_DIGEST, &[8, 8][..]),
        ] {
            let mut builder = CircuitBuilder::<EF>::new();
            prepare_circuit(&mut builder);
            let inputs = builder.alloc_private_inputs(width, "statement");
            let two = builder.define_const(EF::TWO);
            for &input in &inputs {
                let _ = builder.mul(input, two);
            }
            let outputs =
                hash_base_targets::<F, EF>(&mut builder, &PERM_CFG.into(), &inputs).unwrap();
            let exports: Vec<_> = outputs.iter().copied().map(StatementExport::Base).collect();
            builder.set_statement_exports::<F>(&exports).unwrap();
            let circuit = builder.build().unwrap();
            let ty = NpoTypeId::poseidon1_perm(PERM_CFG);
            let mut preprocessed = circuit.generate_preprocessed_columns::<5>().unwrap();
            let tables = poseidon1_preprocessor::<F>()
                .preprocess(&circuit, &mut preprocessed)
                .unwrap();
            let columns = &tables[&ty];
            assert_eq!(columns.len(), 62 * schedule.len());

            let values: Vec<F> = (1..=width).map(|i| F::from_usize(i * i + 17)).collect();
            let mut runner = circuit.runner();
            runner
                .set_private_inputs(&values.iter().copied().map(EF::from).collect::<Vec<_>>())
                .unwrap();
            let trace = runner.run().unwrap();
            let perm_rows = &trace
                .non_primitive_trace::<Poseidon1Trace<F>>(&ty)
                .unwrap()
                .operations;
            assert_eq!(perm_rows.len(), schedule.len());

            let mut state = [F::ZERO; 16];
            for (i, (row, prep)) in perm_rows.iter().zip(columns.chunks_exact(62)).enumerate() {
                let len = schedule[i];
                assert_eq!(row.new_start, i == 0);
                assert!(!row.merkle_path);
                assert_eq!(row.absorb_len, 0);
                assert_eq!(prep[8..10], [F::ZERO, F::from_bool(i != 0)]);
                assert_eq!(prep[18..26], [F::ZERO; 8]);
                assert_eq!(prep[34..42], [F::ZERO; 8]);
                // Earlier outputs chain inside the Poseidon table. The final
                // rate lanes go through WitnessChecks to the Statement table.
                assert_eq!(prep[50..58], [F::from_bool(i + 1 == schedule.len()); 8]);
                assert_eq!(
                    prep[58..62],
                    [F::ZERO, F::ZERO, F::from_bool(i == 0), F::ZERO]
                );
                for j in 0..8 {
                    assert_eq!(prep[j], F::from_bool(j < len));
                    assert_eq!(prep[10 + j], F::from_bool(i != 0 && j >= len));
                    if j < len {
                        let input = circuit.private_input_rows[8 * i + j];
                        assert_eq!(prep[26 + j], input.base_field_index::<F, 5>());
                        state[j] = values[8 * i + j];
                    }
                }
                assert_eq!(row.input_values, state);
                state = perm.permute(state);
            }
            let digest: [F; 8] = Hash::new(perm.clone()).hash_iter(values);
            let last = columns.chunks_exact(62).last().unwrap();
            for (i, output) in outputs.iter().enumerate() {
                let id = circuit.expr_to_widx[output];
                let id = circuit
                    .witness_rewrite
                    .as_ref()
                    .map_or(id, |w| id.resolve(w));
                assert_eq!(last[42 + i], id.base_field_index::<F, 5>());
                assert_eq!(
                    trace.witness_trace.get_value(id),
                    Some(&EF::from(digest[i]))
                );
            }
        }
    }
}
