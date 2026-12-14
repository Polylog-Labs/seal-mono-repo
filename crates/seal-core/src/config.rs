//! Proof configurations (docs/SPEC.md §0.6).
//!
//! `direct`: ZK uni-STARK (`HidingFriPcs` with salted `MerkleTreeHidingMmcs`) whose Merkle
//! trees and Fiat-Shamir transcript use EVM `keccak256`:
//! * leaf  = keccak256(row as little-endian u32 words ‖ salt words)
//! * node  = keccak256(left ‖ right)
//! * challenger = `SerializingChallenger32<HashChallenger<u8, Keccak256Hash, 32>>`

use p3_air::{Air, AirLayout, BaseAir, SymbolicAirBuilder};
use p3_challenger::{HashChallenger, SerializingChallenger32};
use p3_commit::ExtensionMmcs;
use p3_dft::Radix2DitParallel;
use p3_field::coset::TwoAdicMultiplicativeCoset;
use p3_field::{BasedVectorSpace, PrimeCharacteristicRing};
use p3_fri::{FriParameters, HidingFriPcs, fold_schedule};
use p3_keccak::Keccak256Hash;
use p3_merkle_tree::MerkleTreeHidingMmcs;
use p3_symmetric::{CompressionFunctionFromHasher, SerializingHasher};
use p3_uni_stark::{
    ConjecturedSecurity, OpeningShape, ProvenSecurity, StarkConfig, StarkSecurityParams,
};
use rand::rngs::StdRng;

use crate::{EF, F};

/// Salt elements per committed leaf: 5 uniform elements, 154.9 bits (docs/ZK.md §7,
/// OPEN_QUESTIONS.md Q13).
pub const SALT: usize = 5;
/// Random codewords added by `HidingFriPcs`. Plonky3 requires at least the extension
/// degree (`InsufficientRandomCodewords`): one per coordinate of the hiding combination.
pub const NUM_RANDOM_CODEWORDS: usize = EXT_DEGREE;
/// Bits of the extension field (5 × 31).
pub const EXT_BITS: usize = 155;
/// Collision resistance of keccak256 commitments, in bits.
pub const COLLISION_BITS: usize = 128;

pub type ByteHash = Keccak256Hash;
pub type FieldHash = SerializingHasher<ByteHash>;
pub type Compress = CompressionFunctionFromHasher<ByteHash, 2, 32>;
pub type ValMmcs = MerkleTreeHidingMmcs<F, u8, FieldHash, Compress, StdRng, 2, 32, SALT>;
pub type ChallengeMmcs = ExtensionMmcs<F, EF, ValMmcs>;
pub type Dft = Radix2DitParallel<F>;
pub type Pcs = HidingFriPcs<F, Dft, ValMmcs, ChallengeMmcs, StdRng>;
pub type Challenger = SerializingChallenger32<F, HashChallenger<u8, ByteHash, 32>>;
pub type DirectConfig = StarkConfig<Pcs, EF, Challenger>;

/// Storage for a single proof. Both modes commit to the same masked rows with the same salts.
#[derive(Clone, Copy)]
pub enum ProofMemory {
    Standard,
    #[cfg(feature = "compact-prover")]
    Compact,
}

impl ProofMemory {
    // A single full 2^22 × 418 extension takes over 6 GiB for consolidation.
    // The CLIs and browser link the tiled PCS. A verifier-only build can use upstream.
    #[cfg(feature = "compact-prover")]
    const DIRECT: Self = Self::Compact;
    #[cfg(not(feature = "compact-prover"))]
    const DIRECT: Self = Self::Standard;

    /// Recompute the lowest three layers from the salted leaves on a compact worker.
    pub const fn pruned_layers(self) -> usize {
        match self {
            Self::Standard => 0,
            #[cfg(feature = "compact-prover")]
            Self::Compact => 3,
        }
    }

    /// Recompute large extensions in blocks. Applies to both direct and batch client proofs.
    pub fn configure<M, C>(
        self,
        pcs: HidingFriPcs<F, Dft, M, C, StdRng>,
    ) -> HidingFriPcs<F, Dft, M, C, StdRng> {
        match self {
            Self::Standard => pcs,
            #[cfg(feature = "compact-prover")]
            Self::Compact => pcs.with_lazy_lde(8 << 20).with_lazy_quotients(true),
        }
    }
}

/// The hiding PCS copies the trace into a new matrix when it adds random columns.
/// Reserving the extension in the original trace grows the WASM heap by hundreds of
/// MiB before the prover even starts. Linear memory cannot shrink afterwards.
pub const fn trace_capacity_bits(log_blowup: usize) -> usize {
    if cfg!(target_arch = "wasm32") {
        0
    } else {
        log_blowup + 1
    }
}

/// FRI and grinding parameters of one security profile.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Profile {
    pub name: &'static str,
    pub log_blowup: usize,
    pub num_queries: usize,
    pub max_log_arity: usize,
    pub log_final_poly_len: usize,
    pub commit_pow_bits: usize,
    pub query_pow_bits: usize,
    pub batch_pow_bits: usize,
}

/// >= 100 proven bits (Plonky3's estimator, `security`), the default.
pub const P100: Profile = Profile {
    name: "P100",
    log_blowup: 7,
    num_queries: 27,
    max_log_arity: 3,
    log_final_poly_len: 0,
    commit_pow_bits: 0,
    query_pow_bits: 16,
    batch_pow_bits: 0,
};

/// >= 100 conjectured bits only; a comparison point, not for deployment.
pub const C100: Profile = Profile {
    name: "C100",
    log_blowup: 4,
    num_queries: 22,
    max_log_arity: 3,
    log_final_poly_len: 0,
    commit_pow_bits: 0,
    query_pow_bits: 16,
    batch_pow_bits: 0,
};

/// Direct BLAKE3 proofs (SPEC §0.6). Use fewer LDE rows and more queries
/// to account for the wider trace in both client batching estimates.
pub const P100T: Profile = Profile {
    name: "P100T",
    log_blowup: 7,
    num_queries: 24,
    max_log_arity: 3,
    log_final_poly_len: 0,
    commit_pow_bits: 0,
    query_pow_bits: 24,
    batch_pow_bits: 0,
};

pub const PROFILES: [Profile; 3] = [P100, C100, P100T];

pub fn profile(name: &str) -> Option<Profile> {
    PROFILES
        .into_iter()
        .find(|p| p.name.eq_ignore_ascii_case(name))
}

impl Profile {
    pub(crate) fn fri_params(&self, mmcs: ChallengeMmcs) -> FriParameters<ChallengeMmcs> {
        FriParameters {
            log_blowup: self.log_blowup,
            log_final_poly_len: self.log_final_poly_len,
            max_log_arity: self.max_log_arity,
            num_queries: self.num_queries,
            batch_proof_of_work_bits: self.batch_pow_bits,
            commit_proof_of_work_bits: self.commit_pow_bits,
            query_proof_of_work_bits: self.query_pow_bits,
            mmcs,
        }
    }

    /// The direct configuration. `mask_rng` and `salt_rng` supply masks and salts; they
    /// must come from OS randomness except in tests (`direct_config`).
    pub fn config_with_rngs(&self, mask_rng: StdRng, salt_rng: StdRng) -> DirectConfig {
        self.config_with_memory(mask_rng, salt_rng, ProofMemory::DIRECT)
    }

    /// As `config_with_rngs`, with a choice of working memory for the prover.
    pub fn config_with_memory(
        &self,
        mask_rng: StdRng,
        salt_rng: StdRng,
        memory: ProofMemory,
    ) -> DirectConfig {
        DirectConfig::new(
            self.pcs_with_memory(mask_rng, salt_rng, memory),
            Challenger::from_hasher(vec![], ByteHash {}),
        )
    }

    /// The hiding PCS of this profile (Merkle cap height 0: one root per commitment).
    pub fn pcs_with_rngs(&self, mask_rng: StdRng, salt_rng: StdRng) -> Pcs {
        self.pcs_with_memory(mask_rng, salt_rng, ProofMemory::DIRECT)
    }

    fn pcs_with_memory(&self, mask_rng: StdRng, salt_rng: StdRng, memory: ProofMemory) -> Pcs {
        let hash = ByteHash {};
        let val_mmcs = ValMmcs::new(FieldHash::new(hash), Compress::new(hash), 0, salt_rng);
        // The relayer uses upstream Plonky3 without the prover memory options.
        #[cfg(feature = "compact-prover")]
        let val_mmcs = val_mmcs.with_pruned_layers(memory.pruned_layers());
        let challenge_mmcs = ChallengeMmcs::new(val_mmcs.clone());
        memory.configure(Pcs::new(
            Dft::default(),
            val_mmcs,
            self.fri_params(challenge_mmcs),
            NUM_RANDOM_CODEWORDS,
            mask_rng,
        ))
    }

    /// FRI folding arities (log2) of a ZK proof of an AIR with `rows` rows.
    pub fn log_arities_for(&self, rows: usize) -> Vec<usize> {
        let log_lde = rows.ilog2() as usize + 1 + self.log_blowup;
        fold_schedule(
            &[log_lde],
            self.log_blowup + self.log_final_poly_len,
            self.max_log_arity,
        )
    }

    /// The direct configuration with masks and salts from OS randomness.
    pub fn config(&self) -> DirectConfig {
        self.config_with_rngs(rand::make_rng::<StdRng>(), rand::make_rng::<StdRng>())
    }

    /// Plonky3's security estimate for any AIR of `rows` rows (a power of two) under this
    /// profile, proved with ZK.
    pub fn security_of<A>(&self, air: &A, rows: usize) -> Security
    where
        A: BaseAir<F> + Air<SymbolicAirBuilder<F, EF>>,
    {
        let hash = ByteHash {};
        let mmcs = ChallengeMmcs::new(ValMmcs::new(
            FieldHash::new(hash),
            Compress::new(hash),
            0,
            rand::make_rng::<StdRng>(),
        ));
        let fri = self.fri_params(mmcs);
        let params = StarkSecurityParams::from_air::<F, EF, _>(
            fri.security_regime(),
            air,
            AirLayout::from_air(air),
            TwoAdicMultiplicativeCoset::new(F::ONE, rows.ilog2() as usize).unwrap(),
            EXT_BITS,
            COLLISION_BITS,
            2,
            OpeningShape::hiding(NUM_RANDOM_CODEWORDS),
            fri.grinding_sites(),
        );
        // ZK extends the committed trace by one bit.
        let degree_bits = rows.ilog2() as usize + 1;
        let proven = ProvenSecurity::compute_from_proof(degree_bits, &params);
        let conjectured = ConjecturedSecurity::compute_from_params(&params, degree_bits);
        Security {
            proven_bits: proven.security_bits(),
            conjectured_bits: conjectured.security_bits,
            num_quotient_chunks: params.num_quotient_chunks,
            num_batched_functions: params.num_batched_functions,
            num_constraints: params.num_constraints,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Security {
    pub proven_bits: usize,
    pub conjectured_bits: usize,
    pub num_quotient_chunks: usize,
    pub num_batched_functions: usize,
    pub num_constraints: usize,
}

pub const EXT_DEGREE: usize = <EF as BasedVectorSpace<F>>::DIMENSION;
