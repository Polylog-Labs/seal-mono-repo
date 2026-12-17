//! Batches (docs/SPEC.md §B): client proofs, padding, and trusted aggregation into one
//! keccak root proof whose statement is the keccak-256 digest of the slots' public values in
//! order. Generic over the child relation ([`Child`]: AIR, statement size, padding); the one
//! child is [`Transact`], the default.
//!
//! Layers for `S` slots (a power of two, [`SETTLEMENT_SLOTS`] for Ethereum), each pinned to its child's
//! key:
//! * L1: `S/2` × [`TrustedPreparedAggregation`] of two client proofs (uni-STARK, `InnerCfg`,
//!   pinned AIR and config) into a Poseidon outer proof (`OuterCfg`);
//! * L2..L(log2 S): the same over two outer proofs, each pinned to the previous level's
//!   retained verifier (`CircuitVerifier`, which carries its preprocessed commitment). Each
//!   exports its children's statements in order, so the top statement is
//!   `slot_0 ‖ … ‖ slot_{S-1}`, each the child's [`Child::SLOT_PV`] public values;
//! * K ([`OneToOne`], `Export::Keccak`): verifies the top proof and exports
//!   `keccak256(le32(statement))` as 16 little-endian 16-bit limbs;
//! * W ([`TrustedPreparedLayer`]): Poseidon 1 → 1, re-exports the digest (absorbs K's wide
//!   Keccak-f table, which the root could not verify within KoalaBear's two-adicity);
//! * R ([`OneToOne`], `Export::Reexport`): the keccak-config root, re-exports the digest.
//!
//! The EVM verifies R against the 16 limbs; the pool hashes the calldata slot values with
//! keccak and compares (no per-slot Poseidon on chain).
//!
//! Padding: an empty slot holds a valid client proof whose root is never a pool root
//! ([`Child::padding_witness`]: both inputs disabled, a random root), so the pool skips the
//! slot as it skips any slot with an unknown root; it cannot spend a pool note. All empty slots
//! share one padding proof, and identical padding subtrees are aggregated once per level.

use std::time::Instant;

use crate::cfg::{EF, F, FriP, InnerCfg, KeccakStark, OuterCfg, PERM_CFG, keccak_config};
pub use crate::child::{Child, ClientProof, Transact};
use crate::memory::usage;
use crate::recair::RecAir;
use crate::shape::{Table, checked_lookup_width, tables};
use p3_circuit::ops::Poseidon1Config;
use p3_circuit::tables::Traces;
use p3_circuit::{Circuit, CircuitBuilder, StatementExport, StatementSchema};
use p3_circuit_prover::batch_stark_prover::{
    AirVariant, KeccakF1600AirBuilder, KeccakF1600Preprocessor, KeccakF1600Prover,
    RecomposeAirBuilder, RecomposeProver, poseidon1_air_builders_d5, poseidon1_preprocessor,
    poseidon1_table_provers_d5, recompose_preprocessor,
};
use p3_circuit_prover::common::{NpoAirBuilder, NpoPreprocessor};
use p3_circuit_prover::{
    BatchStarkProof, BatchStarkProver, CircuitVerifier, ConstraintProfile, PreparedCircuitProver,
    StatementAirBuilder, StatementPreprocessor, StatementProver, TablePacking,
};
use p3_field::{PrimeCharacteristicRing, PrimeField32, RawDataSerializable};
use p3_keccak::Keccak256Hash;
use p3_recursion::backend::fri::FriVerifierResult;
use p3_recursion::{
    BatchOnly, FriRecursionBackend, FriRecursionBackendD5, PcsRecursionBackend,
    ProveNextLayerParams, RecursionInput, TrustedChildStatementLayout, TrustedPcsRecursionBackend,
    TrustedPreparedAggregation, TrustedPreparedInput, TrustedPreparedLayer, TrustedPreparedSource,
    VerificationError, VerifierCircuitResult,
};
use p3_symmetric::CryptographicHasher;
use seal_core::config::P100;

/// Default capacity of the native benchmark and Rust reference fixture.
pub const SLOTS: usize = 8;
/// Capacity of the on-chain Ethereum settlement circuit, including padding.
pub const SETTLEMENT_SLOTS: usize = 16;
/// Root statement: the keccak-256 digest as little-endian 16-bit limbs.
pub const DIGEST_LIMBS: usize = 16;

pub type Backend = FriRecursionBackendD5<16, 8, Poseidon1Config>;

/// FRI parameters of every layer.
#[derive(Clone, Copy, Debug)]
pub struct BatchParams {
    /// Client proofs: P100 with 22 queries for the complete settlement tree.
    pub inner: FriP,
    /// Poseidon layers (L1.., K, W).
    pub outer: FriP,
    /// Keccak root.
    pub root: FriP,
    /// ALU ops per row in the root (fewer: fewer opened columns, a taller table).
    pub root_alu_lanes: usize,
}

const fn fri(log_blowup: usize, num_queries: usize, max_log_arity: usize, pow: usize) -> FriP {
    FriP {
        log_blowup,
        num_queries,
        max_log_arity,
        log_final_poly_len: 0,
        commit_pow_bits: 0,
        query_pow_bits: pow,
    }
}

/// The Ethereum 16-slot profile. Admission and the browser use only the inner parameters.
pub const P100_BATCH: BatchParams = p100_for_slots(SETTLEMENT_SLOTS);

/// Select by circuit capacity, never by the number of active withdrawals.
/// The 8-slot Rust reference key keeps its original 20-query root.
pub const fn p100_for_slots(slots: usize) -> BatchParams {
    let queries = if slots == SETTLEMENT_SLOTS { 22 } else { 20 };
    BatchParams {
        inner: fri(P100.log_blowup, 22, P100.max_log_arity, P100.query_pow_bits),
        outer: fri(4, 48, 3, 16),
        root: fri(8, queries, 3, 24),
        root_alu_lanes: 2,
    }
}

/// Small parameters for tests only (low security, fast).
pub const TEST_BATCH: BatchParams = BatchParams {
    inner: fri(3, 8, 1, 0),
    outer: fri(3, 8, 1, 0),
    root: fri(3, 8, 1, 0),
    root_alu_lanes: 4,
};

type Level1<C> = TrustedPreparedAggregation<
    'static,
    'static,
    InnerCfg,
    OuterCfg,
    RecAir<<C as Child>::Air>,
    RecAir<<C as Child>::Air>,
    Backend,
    5,
>;
type LevelN = TrustedPreparedAggregation<
    'static,
    'static,
    OuterCfg,
    OuterCfg,
    BatchOnly,
    BatchOnly,
    Backend,
    5,
>;
type Wrap = TrustedPreparedLayer<'static, OuterCfg, OuterCfg, BatchOnly, Backend, 5>;
pub type OuterProof = BatchStarkProof<OuterCfg>;
pub type RootProof = BatchStarkProof<KeccakStark>;

/// One node of the tree: a proof, its exported statement (the Poseidon digest of its slots,
/// [`slots_digest`]) and the slot values under it, in slot order.
struct Node {
    proof: OuterProof,
    statement: Vec<F>,
    slots: Vec<F>,
}

/// Elements of a level statement: a Poseidon1 digest.
pub const NODE_DIGEST: usize = 8;

/// The native Poseidon1-16 sponge the levels hash with in circuit
/// (`p3_recursion::pcs::hash_base_targets`, vendor/PATCHES.md §4, change 4).
fn sponge(values: &[F]) -> Vec<F> {
    let h = crate::cfg::Hash::new(p3_koala_bear::default_koalabear_poseidon1_16());
    let d: [F; NODE_DIGEST] = h.hash_iter(values.iter().copied());
    d.to_vec()
}

/// The statement of a level node over two children: the sponge of the two child digests.
pub fn node_digest(left: &[F], right: &[F]) -> Vec<F> {
    sponge(&[left, right].concat())
}

/// The digest a level exports for the slot values under it (SPEC §A.4): a binary Merkle tree
/// whose leaves are the sponges of the slots' public values, `slot_pv` each, and whose nodes are
/// [`node_digest`]. `slots.len() / slot_pv` must be a power of two of at least 2.
pub fn slots_digest(slots: &[F], slot_pv: usize) -> Vec<F> {
    let mut level: Vec<Vec<F>> = slots.chunks(slot_pv).map(sponge).collect();
    assert!(
        level.len() >= 2 && level.len().is_power_of_two() && slots.len().is_multiple_of(slot_pv)
    );
    while level.len() > 1 {
        level = level.chunks(2).map(|p| node_digest(&p[0], &p[1])).collect();
    }
    level.pop().expect("one root")
}

/// In circuit: the sponge of base targets (D1 Poseidon1 lanes).
fn sponge_targets(
    b: &mut CircuitBuilder<EF>,
    values: &[p3_recursion::Target],
) -> Result<Vec<p3_recursion::Target>, VerificationError> {
    let d = p3_recursion::pcs::hash_base_targets::<F, EF>(
        b,
        &p3_circuit::ops::PermConfig::from(PERM_CFG),
        values,
    )
    .map_err(VerificationError::CircuitBuilder)?;
    if d.len() != NODE_DIGEST {
        return Err(VerificationError::InvalidProofShape(
            "sponge digest width".into(),
        ));
    }
    Ok(d)
}

/// The parent statement of a level: `node_digest` of the two child digests. At L1 each child's
/// statement is a client's public values, hashed to its leaf first.
fn level_exports(leaves: bool) -> Box<p3_recursion::prepared::PairExports<'static, EF>> {
    Box::new(move |b, left, right| {
        let (l, r) = if leaves {
            (sponge_targets(b, left)?, sponge_targets(b, right)?)
        } else {
            (left.to_vec(), right.to_vec())
        };
        if l.len() != NODE_DIGEST || r.len() != NODE_DIGEST {
            return Err(VerificationError::InvalidProofShape(
                "child digest width".into(),
            ));
        }
        let node = sponge_targets(b, &[l, r].concat())?;
        Ok(node.into_iter().map(StatementExport::Base).collect())
    })
}

/// keccak-256 of Plonky3's byte serialization of `values` (`RawDataSerializable`: per value,
/// the 4 little-endian bytes of its Montgomery form `v · 2^32 mod p`), as 16 little-endian
/// 16-bit limbs. K computes exactly this in circuit (`keccak256_field_elements`); the pool
/// computes it over the calldata slot values (one `mulmod` per value to the Montgomery form).
pub fn statement_digest(values: &[F]) -> Vec<F> {
    let bytes: Vec<u8> = F::into_byte_stream(values.iter().copied())
        .into_iter()
        .collect();
    debug_assert!(values.iter().zip(bytes.chunks(4)).all(|(v, b)| {
        u32::from_le_bytes(b.try_into().unwrap()) as u64
            == (v.as_canonical_u32() as u64) * (1u64 << 32) % 0x7f00_0001
    }));
    let d: [u8; 32] = Keccak256Hash.hash_iter(bytes);
    (0..DIGEST_LIMBS)
        .map(|j| F::from_u16(u16::from_le_bytes([d[2 * j], d[2 * j + 1]])))
        .collect()
}

/// What a [`OneToOne`] layer exports.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Export {
    /// The child's statement, unchanged.
    Reexport,
    /// `keccak256(le32(slot values))` as [`DIGEST_LIMBS`] limbs, for the `slots × slot_pv`
    /// slot values whose [`slots_digest`] is the child's statement. The values are private
    /// inputs of the layer.
    Keccak { slots: usize, slot_pv: usize },
}

/// Prover for a layer circuit with its statement table and, if used, the Keccak-f table
/// (as upstream's `prepare_prover_with_statement`, from public parts).
macro_rules! prepare_with_statement {
    ($name:ident, $sc:ty) => {
        fn $name(
            cfg: &$sc,
            circuit: &Circuit<EF>,
            params: &ProveNextLayerParams,
            schema: &StatementSchema,
            keccak: bool,
        ) -> Result<PreparedCircuitProver<$sc>, VerificationError> {
            let mut prover = BatchStarkProver::new(cfg.clone())
                .with_table_packing(params.table_packing.clone())
                .with_alu_variant(match params.constraint_profile {
                    ConstraintProfile::Standard => AirVariant::Baseline,
                    ConstraintProfile::RecursionOptimized => AirVariant::Optimized,
                });
            for p in poseidon1_table_provers_d5::<$sc>(PERM_CFG) {
                prover.register_table_prover(p);
            }
            prover.register_table_prover(Box::new(RecomposeProver::<5>::new(1, true)));
            let mut preps: Vec<Box<dyn NpoPreprocessor<F>>> = vec![
                poseidon1_preprocessor::<F>(),
                recompose_preprocessor::<F>(true),
            ];
            let mut builders: Vec<Box<dyn NpoAirBuilder<$sc, 5>>> =
                poseidon1_air_builders_d5::<$sc>();
            builders.push(Box::new(RecomposeAirBuilder::<5>::new(1, true)));
            if keccak {
                prover.register_table_prover(Box::new(KeccakF1600Prover::<5>));
                preps.push(Box::new(KeccakF1600Preprocessor));
                builders.push(Box::new(KeccakF1600AirBuilder::<5>));
            }
            prover.register_table_prover(Box::new(StatementProver::<5>::new(schema.clone())));
            preps.push(Box::new(StatementPreprocessor::new(schema.clone())));
            builders.push(Box::new(StatementAirBuilder::<5>::new(schema.clone())));
            let prepared = prover.prepare_circuit::<EF, 5>(
                circuit,
                &preps,
                &builders,
                params.constraint_profile,
            )?;
            checked_lookup_width(&prepared.verifier())?;
            Ok(prepared)
        }
    };
}
prepare_with_statement!(prepare_outer_with_statement, OuterCfg);
prepare_with_statement!(prepare_keccak_with_statement, KeccakStark);

/// The output side of a [`OneToOne`] layer.
pub enum OneToOneProver {
    Outer(PreparedCircuitProver<OuterCfg>),
    Keccak(PreparedCircuitProver<KeccakStark>),
}

/// A trusted 1 → 1 layer over an outer proof, built from the public trait methods in the
/// order `TrustedPreparedLayer::new` uses (vendor/PATCHES.md §4): pinned child verifier and
/// preprocessed commitment, then the export. Used for K (outer config, keccak digest) and R
/// (keccak config, re-export); upstream's owner cannot do either (K hashes the statement
/// targets; R's config is not a `FriRecursionConfig`).
pub struct OneToOne {
    child: CircuitVerifier<OuterCfg>,
    backend: Backend,
    circuit: Circuit<EF>,
    result: <Backend as PcsRecursionBackend<OuterCfg, BatchOnly, 5>>::VerifierResult,
    prep: OneToOneProver,
    export: Export,
}

impl OneToOne {
    pub fn new(
        child: CircuitVerifier<OuterCfg>,
        proof: &OuterProof,
        statement: &[F],
        backend: Backend,
        export: Export,
        out: Out<'_>,
        params: &ProveNextLayerParams,
    ) -> Result<Self, VerificationError> {
        checked_lookup_width(&child)?;
        let tb = &backend;
        TrustedPcsRecursionBackend::<OuterCfg, BatchOnly, 5>::preflight_trusted_batch(
            tb, &child, proof,
        )?;
        let layout = TrustedChildStatementLayout::batch(child.statement_layout());
        let mut b = CircuitBuilder::new();
        PcsRecursionBackend::<OuterCfg, BatchOnly, 5>::prepare_circuit(tb, child.config(), &mut b)?;
        let result = TrustedPcsRecursionBackend::<OuterCfg, BatchOnly, 5>::build_trusted_batch_verifier_circuit(
            tb, &child, proof, statement, &mut b,
        )?;
        let expected = child
            .common_data()
            .preprocessed
            .as_ref()
            .map(|g| &g.commitment);
        TrustedPcsRecursionBackend::<OuterCfg, BatchOnly, 5>::constrain_trusted_preprocessing(
            tb, &mut b, &result, expected,
        )?;
        // The audited selection (length, table instance, schema) of the child statement targets.
        let verified =
            TrustedPcsRecursionBackend::<OuterCfg, BatchOnly, 5>::verified_statement_targets(
                tb, &result, &layout, &b,
            )?;
        match export {
            Export::Reexport => verified.install::<F>(&mut b)?,
            Export::Keccak { slots, slot_pv } => {
                drop(verified);
                // The same targets, read through the raw result (vendor/PATCHES.md §4, change 3).
                let targets = match result.inner() {
                    FriVerifierResult::BatchStark(inputs, ..) => layout
                        .table_instance()
                        .and_then(|i| inputs.air_public_targets.get(i))
                        .cloned()
                        .ok_or_else(|| {
                            VerificationError::InvalidProofShape(
                                "child has no statement table".into(),
                            )
                        })?,
                    FriVerifierResult::UniStark(..) => {
                        return Err(VerificationError::InvalidProofShape(
                            "expected a batch child".into(),
                        ));
                    }
                };
                if targets.len() != layout.public_values_len() {
                    return Err(VerificationError::InvalidProofShape(
                        "statement target length".into(),
                    ));
                }
                if targets.len() != NODE_DIGEST || slots < 2 || !slots.is_power_of_two() {
                    return Err(VerificationError::InvalidProofShape(
                        "child statement is not a slot digest".into(),
                    ));
                }
                // The slot values, private: their Poseidon tree must be the child's statement.
                let values = b.alloc_private_inputs(slots * slot_pv, "slot values");
                // Each value is also an ALU operand, so that it has a creator on the
                // WitnessChecks bus (as vendor/PATCHES.md §4, change 1, does for salts).
                let two = b.define_const(EF::TWO);
                for &v in &values {
                    let _claim = b.mul(v, two);
                }
                let mut level = values
                    .chunks(slot_pv)
                    .map(|slot| sponge_targets(&mut b, slot))
                    .collect::<Result<Vec<_>, _>>()?;
                while level.len() > 1 {
                    level = level
                        .chunks(2)
                        .map(|p| sponge_targets(&mut b, &[p[0].as_slice(), &p[1]].concat()))
                        .collect::<Result<Vec<_>, _>>()?;
                }
                for (root, child) in level[0].iter().zip(&targets) {
                    b.connect(*root, *child);
                }
                b.enable_keccak_f1600::<F>();
                let digest = b
                    .keccak256_field_elements::<F>(&values)
                    .map_err(VerificationError::CircuitBuilder)?;
                assert_eq!(digest.len(), DIGEST_LIMBS);
                let exports: Vec<StatementExport> =
                    digest.into_iter().map(StatementExport::Base).collect();
                b.set_statement_exports::<F>(&exports)
                    .map_err(VerificationError::CircuitBuilder)?;
            }
        }
        let circuit = b.build().map_err(VerificationError::CircuitBuilder)?;
        let schema = circuit
            .statement_schema()
            .cloned()
            .expect("statement defined");
        let keccak = matches!(export, Export::Keccak { .. });
        let prep = match out {
            Out::Outer(cfg) => OneToOneProver::Outer(prepare_outer_with_statement(
                cfg, &circuit, params, &schema, keccak,
            )?),
            Out::Keccak(cfg) => OneToOneProver::Keccak(prepare_keccak_with_statement(
                cfg, &circuit, params, &schema, keccak,
            )?),
        };
        Ok(Self {
            child,
            backend,
            circuit,
            result,
            prep,
            export,
        })
    }

    fn traces(
        &self,
        proof: &OuterProof,
        statement: &[F],
        slots: &[F],
    ) -> Result<Traces<EF>, VerificationError> {
        match self.export {
            Export::Keccak { slots: n, slot_pv } => {
                if slots.len() != n * slot_pv || slots_digest(slots, slot_pv) != statement {
                    return Err(VerificationError::InvalidProofShape(
                        "slot values do not match the child's digest".into(),
                    ));
                }
            }
            Export::Reexport if !slots.is_empty() => {
                return Err(VerificationError::InvalidProofShape(
                    "a re-exporting layer takes no slot values".into(),
                ));
            }
            Export::Reexport => {}
        }
        self.run(proof, statement, slots)
    }

    /// The traces of this layer's circuit, with no native check of the slot values.
    fn run(
        &self,
        proof: &OuterProof,
        statement: &[F],
        slots: &[F],
    ) -> Result<Traces<EF>, VerificationError> {
        let tb = &self.backend;
        TrustedPcsRecursionBackend::<OuterCfg, BatchOnly, 5>::preflight_trusted_batch(
            tb,
            &self.child,
            proof,
        )?;
        self.child
            .verify(proof, statement)
            .map_err(|e| VerificationError::InvalidProofShape(format!("child: {e:?}")))?;
        let table_public_inputs = self
            .child
            .table_public_values(statement)
            .map_err(|e| VerificationError::InvalidProofShape(e.to_string()))?;
        let prev: RecursionInput<'_, OuterCfg, BatchOnly> = RecursionInput::BatchStark {
            proof,
            common_data: self.child.common_data(),
            table_public_inputs,
        };
        let public = self.result.pack_public_inputs(&prev)?;
        let mut private = self.result.pack_private_inputs(&prev)?;
        private.extend(slots.iter().map(|&v| EF::from(v)));
        let mut runner = self.circuit.runner();
        runner
            .set_public_inputs(&public)
            .map_err(VerificationError::Circuit)?;
        runner
            .set_private_inputs(&private)
            .map_err(VerificationError::Circuit)?;
        TrustedPcsRecursionBackend::<OuterCfg, BatchOnly, 5>::set_private_data_for_trusted_batch(
            tb,
            &self.child,
            proof,
            statement,
            &mut runner,
            VerifierCircuitResult::<OuterCfg, BatchOnly>::op_ids(&self.result),
        )?;
        runner.run().map_err(VerificationError::Circuit)
    }

    /// The statement this layer exports for a child statement and, at K, the slot values.
    pub fn output_statement(&self, statement: &[F], slots: &[F]) -> Vec<F> {
        match self.export {
            Export::Reexport => statement.to_vec(),
            Export::Keccak { .. } => statement_digest(slots),
        }
    }

    /// Prove K (`slots`: the slot values) or W-shaped outer layers (`slots` empty).
    pub fn prove_outer(
        &self,
        proof: &OuterProof,
        statement: &[F],
        slots: &[F],
    ) -> Result<OuterProof, VerificationError> {
        let traces = self.traces(proof, statement, slots)?;
        match &self.prep {
            OneToOneProver::Outer(p) => p
                .prove(&traces)
                .map_err(|e| VerificationError::InvalidProofShape(format!("{e:?}"))),
            OneToOneProver::Keccak(_) => unreachable!("keccak-config layer"),
        }
    }

    pub fn prove_keccak(
        &self,
        proof: &OuterProof,
        statement: &[F],
    ) -> Result<RootProof, VerificationError> {
        let traces = self.traces(proof, statement, &[])?;
        match &self.prep {
            OneToOneProver::Keccak(p) => p
                .prove(&traces)
                .map_err(|e| VerificationError::InvalidProofShape(format!("{e:?}"))),
            OneToOneProver::Outer(_) => unreachable!("outer-config layer"),
        }
    }

    pub fn outer_verifier(&self) -> CircuitVerifier<OuterCfg> {
        match &self.prep {
            OneToOneProver::Outer(p) => p.verifier(),
            OneToOneProver::Keccak(_) => unreachable!(),
        }
    }

    pub fn keccak_verifier(&self) -> CircuitVerifier<KeccakStark> {
        match &self.prep {
            OneToOneProver::Keccak(p) => p.verifier(),
            OneToOneProver::Outer(_) => unreachable!(),
        }
    }
}

/// Output configuration of a [`OneToOne`] layer.
pub enum Out<'a> {
    Outer(&'a OuterCfg),
    Keccak(&'a KeccakStark),
}

/// Timings of one aggregation.
#[derive(Clone, Debug, Default)]
pub struct Stats {
    pub owners_s: f64,
    pub levels_s: Vec<f64>,
    pub digest_s: f64,
    pub wrap_s: f64,
    pub root_s: f64,
    pub aggregations: usize,
}

/// A layer of the aggregation tree: pairwise level `k` (1-based, L1 over client proofs), then
/// the digest layer K, the wrap W and the root R.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Layer {
    Level(usize),
    Digest,
    Wrap,
    Root,
}

/// Setup or proving progress, node by node (a
/// node's `index` counts from the left of its layer; K, W and R have one node).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Event {
    /// The node starts proving (in setup: its layer circuit starts building).
    Start(Layer, usize),
    /// The node is proved (in setup: its layer is ready), after the given seconds.
    Done(Layer, usize, f64),
    /// The node is an all-padding subtree, taken from the padding tower without proving.
    Padding(Layer, usize),
}

#[derive(Clone, Copy, Debug)]
enum Phase {
    Setup,
    Prove,
}

/// Run one setup or proving step, reporting the phase, node and elapsed time.
fn step<T>(
    phase: Phase,
    on: &mut dyn FnMut(Event),
    layer: Layer,
    index: usize,
    prove: impl FnOnce() -> Result<T, VerificationError>,
) -> Result<(T, f64), VerificationError> {
    on(Event::Start(layer, index));
    let t = Instant::now();
    let out = prove()?;
    let secs = t.elapsed().as_secs_f64();
    if std::env::var_os("PQ3_AGG_TRACE").is_some() {
        eprintln!(
            "[agg] {phase:?} {layer:?} node={index} seconds={secs:.3} {}",
            usage()
        );
    }
    on(Event::Done(layer, index, secs));
    Ok((out, secs))
}

/// Owns the pinned layer circuits of a child relation `C`. They are built once, at construction, from a padding tower
/// (pad ⊕ pad at every level): the circuits depend only on proof shapes, which the parameters
/// fix, so the root key is a function of the parameters (test `batch`), and no caller-supplied
/// proof ever shapes a circuit. The tower's nodes fill empty subtrees of every batch.
pub struct Aggregator<C: Child = Transact> {
    pub params: BatchParams,
    pub slots: usize,
    inner: InnerCfg,
    /// The digest layer and the wrap.
    outer: OuterCfg,
    /// The levels L1..; the same parameters, and lazy LDEs only in `LazyLayers::All`.
    levels_outer: OuterCfg,
    kcfg: KeccakStark,
    backend: Backend,
    layer_params: ProveNextLayerParams,
    root_params: ProveNextLayerParams,
    level1: Option<Level1<C>>,
    levels: Vec<Option<LevelN>>,
    digest: Option<OneToOne>,
    wrap: Option<Wrap>,
    root: Option<OneToOne>,
    pad: ClientProof<C>,
    /// `pad_tower[k - 1]`: the all-padding node of level k.
    pad_tower: Vec<Node>,
    /// Table shapes and sizes of the padding proofs for K and W.
    final_tables: Vec<(String, Vec<Table>, usize)>,
    /// Seconds spent building the owners and the tower.
    pub setup_s: f64,
}

/// The aggregated batch: the root proof, its statement (the digest limbs) and the slot values.
pub struct Batch {
    pub proof: RootProof,
    pub digest: Vec<F>,
    /// `slots × slot_pv` base elements, slot order.
    pub slots: Vec<F>,
    /// Public values per slot ([`Child::SLOT_PV`]).
    pub slot_pv: usize,
}

/// The result of proving one batch, with the independently pinned root verifier.
pub struct ProvedBatch {
    pub batch: Batch,
    pub stats: Stats,
    pub verifier: CircuitVerifier<KeccakStark>,
}

impl Batch {
    /// Check the slot layout, derive the root statement and verify its proof (SPEC §A.5).
    pub fn verify<C: Child>(
        &self,
        slots: usize,
        verifier: &CircuitVerifier<KeccakStark>,
    ) -> Result<(), String> {
        if self.slot_pv != C::SLOT_PV || self.slots.len() != slots * C::SLOT_PV {
            return Err("slot values length".into());
        }
        if statement_digest(&self.slots) != self.digest {
            return Err("digest does not match the slot values".into());
        }
        verifier
            .verify(&self.proof, &self.digest)
            .map_err(|e| format!("{e:?}"))
    }

    /// The values of slot `i`.
    pub fn slot(&self, i: usize) -> &[F] {
        &self.slots[self.slot_pv * i..self.slot_pv * (i + 1)]
    }
}

/// With `PQ3_AGG_TRACE` set, print each table of a layer proof and the bytes its committed
/// low-degree extensions occupy (SPEC §B.5: where the prover's memory goes).
fn trace_tables<SC>(
    layer: Layer,
    proof: &BatchStarkProof<SC>,
    verifier: &CircuitVerifier<SC>,
    log_blowup: usize,
) where
    SC: p3_uni_stark::StarkGenericConfig<Challenge = EF> + 'static,
    SC::Pcs:
        p3_commit::Pcs<EF, SC::Challenger, Domain = p3_field::coset::TwoAdicMultiplicativeCoset<F>>,
{
    if std::env::var_os("PQ3_AGG_TRACE").is_none() {
        return;
    }
    let tabs = tables(proof, verifier);
    let lde = |t: &Table| (t.query_cols() as u64) << (t.degree_bits + log_blowup + 2);
    for t in &tabs {
        eprintln!(
            "[agg] shape {layer:?} {} log_h={} main={} prep={} perm={} quotient_chunks={} lde_bytes={}",
            t.name,
            t.degree_bits,
            t.main,
            t.prep,
            t.perm,
            t.quotient_chunks,
            lde(t)
        );
    }
    eprintln!(
        "[agg] shape {layer:?} total lde_bytes={}",
        tabs.iter().map(lde).sum::<u64>()
    );
}

/// Only real-containing pairs need proving; all-padding subtrees use the padding tower.
fn prove_pairs<T>(
    layer: usize,
    width: usize,
    inputs: &[T],
    pad: Option<&T>,
    on: &mut dyn FnMut(Event),
    stats: &mut Stats,
    prove: impl Fn(&T, &T) -> Result<Node, VerificationError>,
) -> Result<Vec<Node>, VerificationError> {
    let layer = Layer::Level(layer);
    let t = Instant::now();
    let real = inputs.len().div_ceil(2);
    let mut out = Vec::with_capacity(real);
    for (i, pair) in inputs.chunks(2).enumerate() {
        let right = pair.get(1).or(pad).expect("an odd pair needs padding");
        let (node, _) = step(Phase::Prove, on, layer, i, || prove(&pair[0], right))?;
        out.push(node);
    }
    for i in real..width {
        on(Event::Padding(layer, i));
    }
    stats.aggregations += real;
    stats.levels_s.push(t.elapsed().as_secs_f64());
    Ok(out)
}

fn layer_table(
    name: String,
    proof: &OuterProof,
    verifier: &CircuitVerifier<OuterCfg>,
) -> (String, Vec<Table>, usize) {
    (
        name,
        tables(proof, verifier),
        postcard::to_allocvec(proof).expect("serialize proof").len(),
    )
}

impl<C: Child> Aggregator<C> {
    pub fn new(
        params: BatchParams,
        slots: usize,
        pad: ClientProof<C>,
    ) -> Result<Self, VerificationError> {
        Self::new_with(params, slots, pad, &mut |_| {})
    }

    /// [`Aggregator::new`], reporting each layer as it is built to `on`.
    pub fn new_with(
        params: BatchParams,
        slots: usize,
        pad: ClientProof<C>,
        on: &mut dyn FnMut(Event),
    ) -> Result<Self, VerificationError> {
        let t = Instant::now();
        let mut a = Self::init(params, slots, pad);
        let depth = slots.trailing_zeros() as usize;
        let ((level1, pad), _) = step(Phase::Setup, on, Layer::Level(1), 0, || {
            let owner = a.make_level1()?;
            let pad = Self::prove_level1(&owner, &a.pad, &a.pad)?;
            Ok((owner, pad))
        })?;
        a.level1 = Some(level1);
        a.pad_tower.push(pad);
        for k in 2..=depth {
            let child_pad = &a.pad_tower[k - 2];
            let ((owner, pad), _) = step(Phase::Setup, on, Layer::Level(k), 0, || {
                let owner = a.make_level(a.verifier_of(k - 1), child_pad)?;
                let pad = Self::prove_level(&owner, child_pad, child_pad)?;
                Ok((owner, pad))
            })?;
            a.levels[k - 2] = Some(owner);
            a.pad_tower.push(pad);
        }
        let node = &a.pad_tower[depth - 1];
        let ((k, digest, kp), _) = step(Phase::Setup, on, Layer::Digest, 0, || {
            let k = a.make_digest(a.verifier_of(depth), node)?;
            let digest = k.output_statement(&node.statement, &node.slots);
            let kp = k.prove_outer(&node.proof, &node.statement, &node.slots)?;
            Ok((k, digest, kp))
        })?;
        let ((w, wp), _) = step(Phase::Setup, on, Layer::Wrap, 0, || {
            let w = a.make_wrap(k.outer_verifier(), &kp, &digest)?;
            let wp = Self::prove_wrap(&w, &kp, &digest)?;
            Ok((w, wp))
        })?;
        let (r, _) = step(Phase::Setup, on, Layer::Root, 0, || {
            a.make_root(w.verifier(), &wp, &digest)
        })?;
        a.final_tables = vec![
            layer_table("K".into(), &kp, &k.outer_verifier()),
            layer_table("W".into(), &wp, &w.verifier()),
        ];
        a.digest = Some(k);
        a.wrap = Some(w);
        a.root = Some(r);
        a.setup_s = t.elapsed().as_secs_f64();
        Ok(a)
    }

    fn init(params: BatchParams, slots: usize, pad: ClientProof<C>) -> Self {
        assert!(
            slots >= 2 && slots.is_power_of_two(),
            "slots must be a power of two >= 2"
        );
        let depth = slots.trailing_zeros() as usize;
        Self {
            params,
            slots,
            inner: InnerCfg::for_verifier(params.inner),
            outer: OuterCfg::new(params.outer),
            levels_outer: OuterCfg::for_levels(params.outer),
            kcfg: keccak_config(&params.root),
            backend: FriRecursionBackend::<16, 8, _>::new_d5(PERM_CFG),
            layer_params: ProveNextLayerParams::default(),
            root_params: ProveNextLayerParams {
                table_packing: TablePacking::new(1, params.root_alu_lanes),
                constraint_profile: ProveNextLayerParams::default().constraint_profile,
            },
            level1: None,
            levels: (1..depth).map(|_| None).collect(),
            digest: None,
            wrap: None,
            root: None,
            pad,
            pad_tower: Vec::new(),
            final_tables: Vec::new(),
            setup_s: 0.0,
        }
    }

    pub fn padding(&self) -> &ClientProof<C> {
        &self.pad
    }

    /// Shape and postcard size of every Poseidon layer (L1.., K, W), read off the padding batch.
    pub fn layer_tables(&self) -> Vec<(String, Vec<Table>, usize)> {
        (1..=self.pad_tower.len())
            .map(|k| {
                let n = &self.pad_tower[k - 1];
                layer_table(format!("L{k}"), &n.proof, &self.verifier_of(k))
            })
            .chain(self.final_tables.iter().cloned())
            .collect()
    }

    fn uni_source<'p>(
        &self,
        c: &'p ClientProof<C>,
    ) -> TrustedPreparedSource<'static, 'p, InnerCfg, RecAir<C::Air>> {
        TrustedPreparedSource::UniStark {
            config: self.inner.clone(),
            air: C::rec_air(),
            preprocessed_commit: None,
            proof: &c.proof,
            public_inputs: &c.pv,
        }
    }

    fn make_level1(&self) -> Result<Level1<C>, VerificationError> {
        Level1::<C>::new_with_exports(
            self.uni_source(&self.pad),
            self.uni_source(&self.pad),
            self.levels_outer.clone(),
            self.backend.clone(),
            self.layer_params.clone(),
            level_exports(true),
        )
    }

    fn prove_level1(
        owner: &Level1<C>,
        l: &ClientProof<C>,
        r: &ClientProof<C>,
    ) -> Result<Node, VerificationError> {
        let out = owner.prove(
            TrustedPreparedInput::UniStark {
                proof: &l.proof,
                public_inputs: &l.pv,
            },
            TrustedPreparedInput::UniStark {
                proof: &r.proof,
                public_inputs: &r.pv,
            },
        )?;
        Ok(Node {
            proof: out.0,
            statement: node_digest(&sponge(&l.pv), &sponge(&r.pv)),
            slots: [l.pv.as_slice(), r.pv.as_slice()].concat(),
        })
    }

    /// Verifier of level `k` (1-based) outputs.
    fn verifier_of(&self, k: usize) -> CircuitVerifier<OuterCfg> {
        if k == 1 {
            self.level1.as_ref().unwrap().verifier()
        } else {
            self.levels[k - 2].as_ref().unwrap().verifier()
        }
    }

    fn make_level(
        &self,
        child: CircuitVerifier<OuterCfg>,
        sample: &Node,
    ) -> Result<LevelN, VerificationError> {
        checked_lookup_width(&child)?;
        LevelN::new_with_exports(
            TrustedPreparedSource::BatchStark {
                verifier: child.clone(),
                proof: &sample.proof,
                statement: &sample.statement,
            },
            TrustedPreparedSource::BatchStark {
                verifier: child,
                proof: &sample.proof,
                statement: &sample.statement,
            },
            self.levels_outer.clone(),
            self.backend.clone(),
            self.layer_params.clone(),
            level_exports(false),
        )
    }

    fn prove_level(owner: &LevelN, l: &Node, r: &Node) -> Result<Node, VerificationError> {
        let out = owner.prove(
            TrustedPreparedInput::BatchStark {
                proof: &l.proof,
                statement: &l.statement,
            },
            TrustedPreparedInput::BatchStark {
                proof: &r.proof,
                statement: &r.statement,
            },
        )?;
        Ok(Node {
            proof: out.0,
            statement: node_digest(&l.statement, &r.statement),
            slots: [l.slots.as_slice(), r.slots.as_slice()].concat(),
        })
    }

    fn make_digest(
        &self,
        child: CircuitVerifier<OuterCfg>,
        sample: &Node,
    ) -> Result<OneToOne, VerificationError> {
        OneToOne::new(
            child,
            &sample.proof,
            &sample.statement,
            self.backend.clone(),
            Export::Keccak {
                slots: self.slots,
                slot_pv: C::SLOT_PV,
            },
            Out::Outer(&self.outer),
            &self.layer_params,
        )
    }

    fn make_wrap(
        &self,
        child: CircuitVerifier<OuterCfg>,
        proof: &OuterProof,
        statement: &[F],
    ) -> Result<Wrap, VerificationError> {
        checked_lookup_width(&child)?;
        Wrap::new(
            TrustedPreparedSource::BatchStark {
                verifier: child,
                proof,
                statement,
            },
            self.outer.clone(),
            self.backend.clone(),
            self.layer_params.clone(),
        )
    }

    fn prove_wrap(
        owner: &Wrap,
        proof: &OuterProof,
        statement: &[F],
    ) -> Result<OuterProof, VerificationError> {
        Ok(owner
            .prove(TrustedPreparedInput::BatchStark { proof, statement })?
            .0)
    }

    fn make_root(
        &self,
        child: CircuitVerifier<OuterCfg>,
        proof: &OuterProof,
        statement: &[F],
    ) -> Result<OneToOne, VerificationError> {
        OneToOne::new(
            child,
            proof,
            statement,
            self.backend.clone(),
            Export::Reexport,
            Out::Keccak(&self.kcfg),
            &self.root_params,
        )
    }

    /// Prepare and prove one batch with only one layer owner resident at a time (SPEC §A.3).
    ///
    /// L1 is prepared against the padding client proof. Later owners pin the preceding owner’s
    /// verifier and use its own output to determine the proof shape. Only levels with empty
    /// subtrees need a padding proof. Use a retained `Aggregator` to amortize setup across batches.
    pub fn aggregate_once(
        params: BatchParams,
        slots: usize,
        pad: ClientProof<C>,
        proofs: &[ClientProof<C>],
        setup: &mut dyn FnMut(Event),
        on: &mut dyn FnMut(Event),
    ) -> Result<ProvedBatch, VerificationError> {
        assert!(
            !proofs.is_empty() && proofs.len() <= slots,
            "1..=slots proofs"
        );
        let a = Self::init(params, slots, pad);
        let mut stats = Stats::default();

        let ((owner, mut pad), secs) = step(Phase::Setup, setup, Layer::Level(1), 0, || {
            let owner = a.make_level1()?;
            let pad = (proofs.len().div_ceil(2) < slots / 2)
                .then(|| Self::prove_level1(&owner, &a.pad, &a.pad))
                .transpose()?;
            Ok((owner, pad))
        })?;
        stats.owners_s += secs;
        let mut child = owner.verifier();
        let mut level = prove_pairs(
            1,
            slots / 2,
            proofs,
            Some(&a.pad),
            on,
            &mut stats,
            |l, r| Self::prove_level1(&owner, l, r),
        )?;
        trace_tables(
            Layer::Level(1),
            &level[0].proof,
            &child,
            a.params.outer.log_blowup,
        );
        drop(owner);

        for k in 2..=slots.trailing_zeros() as usize {
            let width = slots >> k;
            let ((owner, next_pad), secs) = step(Phase::Setup, setup, Layer::Level(k), 0, || {
                let owner = a.make_level(child, &level[0])?;
                let next_pad = (level.len().div_ceil(2) < width)
                    .then(|| {
                        let pad = pad.as_ref().expect("empty subtree has a padding proof");
                        Self::prove_level(&owner, pad, pad)
                    })
                    .transpose()?;
                Ok((owner, next_pad))
            })?;
            stats.owners_s += secs;
            child = owner.verifier();
            level = prove_pairs(k, width, &level, pad.as_ref(), on, &mut stats, |l, r| {
                Self::prove_level(&owner, l, r)
            })?;
            trace_tables(
                Layer::Level(k),
                &level[0].proof,
                &child,
                a.params.outer.log_blowup,
            );
            pad = next_pad;
        }

        let top = level.pop().expect("a nonempty batch has a top proof");
        let (owner, secs) = step(Phase::Setup, setup, Layer::Digest, 0, || {
            a.make_digest(child, &top)
        })?;
        stats.owners_s += secs;
        let child = owner.outer_verifier();
        let digest = owner.output_statement(&top.statement, &top.slots);
        let (k, secs) = step(Phase::Prove, on, Layer::Digest, 0, || {
            owner.prove_outer(&top.proof, &top.statement, &top.slots)
        })?;
        stats.digest_s = secs;
        trace_tables(Layer::Digest, &k, &child, a.params.outer.log_blowup);
        let Node { slots, proof, .. } = top;
        drop(proof);
        drop(owner);

        let (owner, secs) = step(Phase::Setup, setup, Layer::Wrap, 0, || {
            a.make_wrap(child, &k, &digest)
        })?;
        stats.owners_s += secs;
        let child = owner.verifier();
        let (w, secs) = step(Phase::Prove, on, Layer::Wrap, 0, || {
            Self::prove_wrap(&owner, &k, &digest)
        })?;
        stats.wrap_s = secs;
        trace_tables(Layer::Wrap, &w, &child, a.params.outer.log_blowup);
        drop(k);
        drop(owner);

        let (owner, secs) = step(Phase::Setup, setup, Layer::Root, 0, || {
            a.make_root(child, &w, &digest)
        })?;
        stats.owners_s += secs;
        let (proof, secs) = step(Phase::Prove, on, Layer::Root, 0, || {
            owner.prove_keccak(&w, &digest)
        })?;
        stats.root_s = secs;
        let verifier = owner.keccak_verifier();
        trace_tables(Layer::Root, &proof, &verifier, a.params.root.log_blowup);
        Ok(ProvedBatch {
            verifier,
            batch: Batch {
                proof,
                digest,
                slots,
                slot_pv: C::SLOT_PV,
            },
            stats,
        })
    }

    /// Aggregate up to `slots` client proofs, in slot order; the remaining slots hold the
    /// padding proof (their subtrees come from the padding tower).
    pub fn aggregate(
        &mut self,
        proofs: &[ClientProof<C>],
    ) -> Result<(Batch, Stats), VerificationError> {
        self.aggregate_with(proofs, &mut |_| {})
    }

    /// [`Aggregator::aggregate`], reporting every node to `on` as it starts and ends.
    pub fn aggregate_with(
        &mut self,
        proofs: &[ClientProof<C>],
        on: &mut dyn FnMut(Event),
    ) -> Result<(Batch, Stats), VerificationError> {
        assert!(
            !proofs.is_empty() && proofs.len() <= self.slots,
            "1..=slots proofs"
        );
        let mut stats = Stats {
            owners_s: self.setup_s,
            ..Stats::default()
        };
        let first = self.level1.as_ref().expect("prepared level 1");
        let mut level = prove_pairs(
            1,
            self.slots / 2,
            proofs,
            Some(&self.pad),
            on,
            &mut stats,
            |l, r| Self::prove_level1(first, l, r),
        )?;
        for (i, owner) in self.levels.iter().enumerate() {
            let k = i + 2;
            let owner = owner.as_ref().expect("prepared level");
            level = prove_pairs(
                k,
                self.slots >> k,
                &level,
                Some(&self.pad_tower[k - 2]),
                on,
                &mut stats,
                |l, r| Self::prove_level(owner, l, r),
            )?;
        }
        let top = level.pop().unwrap();

        let Node {
            proof: top_proof,
            statement,
            slots,
        } = top;
        let kl = self.digest.as_ref().unwrap();
        let digest = kl.output_statement(&statement, &slots);
        let (kp, secs) = step(Phase::Prove, on, Layer::Digest, 0, || {
            kl.prove_outer(&top_proof, &statement, &slots)
        })?;
        stats.digest_s = secs;
        drop(top_proof);
        let wrap = self.wrap.as_ref().unwrap();
        let (wp, secs) = step(Phase::Prove, on, Layer::Wrap, 0, || {
            Self::prove_wrap(wrap, &kp, &digest)
        })?;
        drop(kp);
        stats.wrap_s = secs;
        let root = self.root.as_ref().unwrap();
        let (proof, secs) = step(Phase::Prove, on, Layer::Root, 0, || {
            root.prove_keccak(&wp, &digest)
        })?;
        stats.root_s = secs;
        Ok((
            Batch {
                proof,
                digest,
                slots,
                slot_pv: C::SLOT_PV,
            },
            stats,
        ))
    }

    /// The root verifier: its keys and statement layout are what the Solidity verifier fixes.
    pub fn root_verifier(&self) -> CircuitVerifier<KeccakStark> {
        self.root.as_ref().expect("built in new").keccak_verifier()
    }

    /// Verify a batch as the chain does: the root proof against the digest, and the digest
    /// against the slot values.
    pub fn verify(&self, b: &Batch) -> Result<(), String> {
        b.verify::<C>(self.slots, &self.root_verifier())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p3_air::{BaseAir, SymbolicExpression, SymbolicExpressionExt};
    use p3_circuit::ops::StatementTrace;
    use p3_circuit::{NpoTypeId, WitnessId};
    use p3_circuit_prover::batch_stark_prover::{CircuitProverData, NUM_PRIMITIVE_TABLES};
    use p3_commit::{Pcs, UnivariateStarkPcs};
    use p3_field::Algebra;
    use p3_matrix::Matrix;
    use p3_recursion::RecursionOutput;
    use p3_uni_stark::{StarkGenericConfig, Val};

    fn selected_witnesses(
        circuit: &Circuit<EF>,
        targets: &[p3_recursion::Target],
    ) -> Vec<WitnessId> {
        assert!(u64::from(circuit.witness_count) * 5 <= u64::from(F::ORDER_U32));
        targets
            .iter()
            .map(|target| {
                let id = circuit.expr_to_widx[target];
                circuit
                    .witness_rewrite
                    .as_ref()
                    .map_or(id, |rewrite| id.resolve(rewrite))
            })
            .collect()
    }

    fn committed_selectors<'a, SC>(
        verifier: &'a CircuitVerifier<SC>,
        data: &'a CircuitProverData<SC>,
        table: usize,
    ) -> impl Matrix<F> + 'a
    where
        SC: StarkGenericConfig<Challenge = EF> + 'static,
        SC::Pcs: Pcs<
                EF,
                SC::Challenger,
                Domain: p3_commit::PolynomialSpace<Val = F>,
                Commitment: Eq + std::fmt::Debug,
            >,
        SymbolicExpressionExt<Val<SC>, EF>: Algebra<SymbolicExpression<Val<SC>>> + Algebra<EF>,
    {
        let committed = verifier.common_data().preprocessed.as_ref().unwrap();
        assert_eq!(
            committed.commitment,
            data.common_data().preprocessed.as_ref().unwrap().commitment
        );
        let meta = committed.instances[table].as_ref().unwrap();
        let pcs = verifier.config().pcs();
        pcs.get_evaluations_on_domain(
            data.prover_data
                .prover_only
                .preprocessed_prover_data
                .as_ref()
                .unwrap(),
            meta.matrix_index,
            pcs.natural_domain_for_degree(1 << meta.degree_bits),
        )
    }

    fn check_statement_selectors(matrix: &impl Matrix<F>, addresses: &[F]) {
        assert_eq!(matrix.width(), 1 + addresses.len());
        let active = matrix.row_slice(0).unwrap();
        assert_eq!(active[0], F::ONE);
        assert_eq!(&active[1..], addresses);
        for row in 1..matrix.height() {
            assert!(matrix.row_slice(row).unwrap().iter().all(|v| *v == F::ZERO));
        }
    }

    fn check_sponge_selectors(matrix: &impl Matrix<F>, start: usize, addresses: &[F]) -> Vec<F> {
        assert_eq!(matrix.width(), 62);
        let chunks = addresses.chunks(8);
        let rows = chunks.len();
        let mut outputs = Vec::new();
        for (offset, input) in chunks.enumerate() {
            let row = matrix.row_slice(start + offset).unwrap();
            assert_eq!(row[8..10], [F::ZERO, F::from_bool(offset != 0)]);
            assert_eq!(row[18..26], [F::ZERO; 8]);
            assert_eq!(row[34..42], [F::ZERO; 8]);
            assert_eq!(
                row[58..62],
                [F::ZERO, F::ZERO, F::from_bool(offset == 0), F::ZERO]
            );
            for lane in 0..8 {
                assert_eq!(row[lane], F::from_bool(lane < input.len()));
                assert_eq!(
                    row[10 + lane],
                    F::from_bool(offset != 0 && lane >= input.len())
                );
            }
            assert_eq!(&row[26..26 + input.len()], input);
            let last = offset + 1 == rows;
            assert_eq!(row[50..58], [F::from_bool(last); 8]);
            if last {
                outputs.extend_from_slice(&row[42..50]);
            }
        }
        outputs
    }

    // These are the verifier target addresses selected by the child AIR. Walk
    // the committed rows of the actual aggregation circuit up to its Statement
    // sink. L1 hashes each public vector before the left-then-right pair.
    fn check_pair_statement_wiring(
        circuit: &Circuit<EF>,
        parent: &CircuitVerifier<OuterCfg>,
        data: &CircuitProverData<OuterCfg>,
        left: &[p3_recursion::Target],
        right: &[p3_recursion::Target],
    ) {
        let addresses = |targets| {
            selected_witnesses(circuit, targets)
                .iter()
                .map(|id| id.base_field_index::<F, 5>())
                .collect::<Vec<_>>()
        };
        let mut left = addresses(left);
        let mut right = addresses(right);
        assert_eq!(left.len(), right.len());
        let tables = parent.relation().non_primitives();
        let ty = NpoTypeId::poseidon1_perm(PERM_CFG);
        let index = tables
            .iter()
            .position(|table| table.op_type() == &ty)
            .unwrap();
        assert_eq!(tables[index].lanes(), 1);
        let prep = committed_selectors(parent, data, NUM_PRIMITIVE_TABLES + index);
        let statement = parent.statement_layout().table_instance().unwrap();
        assert_eq!(
            parent.table_airs::<5>().unwrap()[statement].num_public_values(),
            NODE_DIGEST
        );
        let sink = committed_selectors(parent, data, statement);
        let exported = sink.row_slice(0).unwrap();
        // The table metadata includes padding. Find the output row by the
        // eight addresses that the active Statement selector actually reads.
        let writers: Vec<_> = (0..prep.height())
            .filter(|&i| {
                let row = prep.row_slice(i).unwrap();
                row[42..50] == exported[1..] && row[50..58] == [F::ONE; 8]
            })
            .collect();
        let [end_pair] = writers.as_slice() else {
            panic!("expected one committed writer for the pair digest");
        };
        let start_pair = end_pair - 1;
        match left.len() {
            Transact::SLOT_PV => {
                let rows = Transact::SLOT_PV.div_ceil(8);
                left = check_sponge_selectors(&prep, start_pair - 2 * rows, &left);
                right = check_sponge_selectors(&prep, start_pair - rows, &right);
            }
            NODE_DIGEST => {}
            width => panic!("unexpected child statement width {width}"),
        }
        let parent_digest = check_sponge_selectors(&prep, start_pair, &[left, right].concat());
        check_statement_selectors(&sink, &parent_digest);
    }

    fn check_reexport_wiring<SC>(
        circuit: &Circuit<EF>,
        result: &<Backend as PcsRecursionBackend<OuterCfg, BatchOnly, 5>>::VerifierResult,
        child: &CircuitVerifier<OuterCfg>,
        parent: &CircuitVerifier<SC>,
        data: &CircuitProverData<SC>,
    ) -> Vec<WitnessId>
    where
        SC: StarkGenericConfig<Challenge = EF> + 'static,
        SC::Pcs: Pcs<
                EF,
                SC::Challenger,
                Domain: p3_commit::PolynomialSpace<Val = F>,
                Commitment: Eq + std::fmt::Debug,
            >,
        SymbolicExpressionExt<Val<SC>, EF>: Algebra<SymbolicExpression<Val<SC>>> + Algebra<EF>,
    {
        let FriVerifierResult::BatchStark(inputs, ..) = result.inner() else {
            panic!("expected a compiled batch verifier");
        };
        let child_table = child.statement_layout().table_instance().unwrap();
        let targets = &inputs.air_public_targets[child_table];
        assert_eq!(targets.len(), DIGEST_LIMBS);
        let ids = selected_witnesses(circuit, targets);
        let addresses: Vec<_> = ids.iter().map(|id| id.base_field_index::<F, 5>()).collect();
        let layout = parent.statement_layout();
        assert_eq!(layout.schema(), child.statement_layout().schema());
        let airs = parent.table_airs::<5>().unwrap();
        let table = layout.table_instance().unwrap();
        assert_eq!(airs[table].num_public_values(), DIGEST_LIMBS);
        check_statement_selectors(&committed_selectors(parent, data, table), &addresses);
        ids
    }

    #[test]
    fn wrap_and_root_reexport_the_compiled_child_statement_in_order() {
        let p = TEST_BATCH;
        let mut a = Aggregator::<Transact>::init(p, 16, Transact::padding_proof(&p));
        let l1 = a.make_level1().unwrap();
        let other = Transact::padding_proof(&p);
        assert_ne!(a.pad.pv, other.pv);
        let mut node = Aggregator::prove_level1(&l1, &a.pad, &other).unwrap();
        let mut child = l1.verifier();

        for slots in [4, 8, 16] {
            let pair = a.make_level(child, &node).unwrap();
            node = Aggregator::<Transact>::prove_level(&pair, &node, &node).unwrap();
            child = pair.verifier();
            if slots < 8 {
                continue;
            }
            a.slots = slots;
            let k = a.make_digest(child.clone(), &node).unwrap();
            let digest = statement_digest(&node.slots);
            let k_proof = k
                .prove_outer(&node.proof, &node.statement, &node.slots)
                .unwrap();
            let k_verifier = k.outer_verifier();
            let w = a.make_wrap(k_verifier.clone(), &k_proof, &digest).unwrap();
            let w_verifier = w.verifier();
            let (w_circuit, w_result) = w.compiled_verifier();
            let wrapped = w
                .prove(TrustedPreparedInput::BatchStark {
                    proof: &k_proof,
                    statement: &digest,
                })
                .unwrap();
            check_reexport_wiring(w_circuit, w_result, &k_verifier, &w_verifier, &wrapped.1);
            let w_proof = wrapped.0;
            let r = a.make_root(w_verifier.clone(), &w_proof, &digest).unwrap();
            let r_verifier = r.keccak_verifier();
            let traces = r.run(&w_proof, &digest, &[]).unwrap();
            let statement = traces
                .non_primitive_trace::<StatementTrace<F>>(&NpoTypeId::statement())
                .unwrap();
            let OneToOneProver::Keccak(root_prover) = &r.prep else {
                panic!("expected Keccak root prover");
            };
            let (proof, data) = root_prover.prove_with_legacy_data(&traces).unwrap();
            let root_ids =
                check_reexport_wiring(&r.circuit, &r.result, &w_verifier, &r_verifier, &data);
            assert_eq!(statement.input_wids, root_ids);
            assert_eq!(statement.values, digest);
            r_verifier.verify(&proof, &digest).unwrap();

            let mut changed = digest;
            changed[0] += F::ONE;
            assert!(w_verifier.verify(&w_proof, &changed).is_err());
            assert!(r_verifier.verify(&proof, &changed).is_err());
        }
    }

    // Hash only the fixed preprocessing, in instance/row/column order. No
    // witness or proof bytes enter this fingerprint.
    fn check_root_tables(
        verifier: &CircuitVerifier<KeccakStark>,
        data: &CircuitProverData<KeccakStark>,
    ) {
        use sha3::{Digest, Keccak256};

        let geometry = [
            (2048, 7),
            (128, 2),
            (65536, 33),
            (16384, 62),
            (4096, 12),
            (1, 17),
        ];
        let prep = &verifier
            .common_data()
            .preprocessed
            .as_ref()
            .unwrap()
            .instances;
        assert_eq!(prep.len(), geometry.len());
        let mut hash = Keccak256::new();
        for (index, (height, width)) in geometry.into_iter().enumerate() {
            let meta = prep[index].as_ref().unwrap();
            assert_eq!((1usize << meta.degree_bits, meta.width), (height, width));
            let table = committed_selectors(verifier, data, index);
            assert_eq!((table.height(), table.width()), (height, width));
            for row in 0..height {
                for value in table.row_slice(row).unwrap().iter() {
                    hash.update(value.as_canonical_u32().to_le_bytes());
                }
            }
        }
        assert_eq!(
            format!("{:x}", hash.finalize()),
            "d6a92350b7ae7fcdfb86739cac01d8c1a7c621d5a7cb3c8abb07a9cc2593e973"
        );
    }

    // Continue from the same K trace used by the pair checks. Verify each
    // proof against the independently computed digest of all sixteen slots.
    fn check_production_root(
        aggregator: &Aggregator<Transact>,
        k: OneToOne,
        trace: Traces<EF>,
        digest: &[F],
        expected_key: &[u8],
    ) {
        let OneToOneProver::Outer(prover) = &k.prep else {
            panic!("expected K");
        };
        let (proof, data) = prover.prove_with_legacy_data(&trace).unwrap();
        let child = k.outer_verifier();
        let sink = trace
            .non_primitive_trace::<StatementTrace<F>>(&NpoTypeId::statement())
            .unwrap();
        let addresses: Vec<_> = sink
            .input_wids
            .iter()
            .map(|id| id.base_field_index::<F, 5>())
            .collect();
        let index = child.statement_layout().table_instance().unwrap();
        check_statement_selectors(&committed_selectors(&child, &data, index), &addresses);
        child.verify(&proof, digest).unwrap();
        drop((k, trace, data));

        let wrap = aggregator.make_wrap(child.clone(), &proof, digest).unwrap();
        let wrapped = wrap.verifier();
        let RecursionOutput(wproof, data) = wrap
            .prove(TrustedPreparedInput::BatchStark {
                proof: &proof,
                statement: digest,
            })
            .unwrap();
        let (circuit, result) = wrap.compiled_verifier();
        check_reexport_wiring(circuit, result, &child, &wrapped, &data);
        wrapped.verify(&wproof, digest).unwrap();
        drop((wrap, child, proof, data));

        let root = aggregator
            .make_root(wrapped.clone(), &wproof, digest)
            .unwrap();
        let verifier = root.keccak_verifier();
        let key = crate::evm::RootKey::new(&verifier, &aggregator.params.root);
        assert!(
            key.to_bytes() == expected_key,
            "regenerated root16.key differs"
        );
        let trace = root.run(&wproof, digest, &[]).unwrap();
        let OneToOneProver::Keccak(prover) = &root.prep else {
            panic!("expected R");
        };
        let (proof, data) = prover.prove_with_legacy_data(&trace).unwrap();
        let ids = check_reexport_wiring(&root.circuit, &root.result, &wrapped, &verifier, &data);
        let sink = trace
            .non_primitive_trace::<StatementTrace<F>>(&NpoTypeId::statement())
            .unwrap();
        assert_eq!(sink.input_wids, ids);
        assert_eq!(sink.values, digest);
        verifier.verify(&proof, digest).unwrap();
        check_root_tables(&verifier, &data);
    }

    fn check_compiled_l1_pair_and_k_statements(p: BatchParams, mut expected_key: Option<&[u8]>) {
        use p3_circuit::ops::keccak_perm::KeccakF1600Trace;
        use p3_circuit::ops::{NpoTypeId, StatementTrace};

        let mut aggregator = Aggregator::<Transact>::init(p, 16, Transact::padding_proof(&p));
        let level1 = aggregator.make_level1().unwrap();
        let other = Transact::padding_proof(&p);
        assert_ne!(aggregator.pad.pv, other.pv);
        let left_client = &aggregator.pad;
        let RecursionOutput(proof, data) = level1
            .prove(
                TrustedPreparedInput::UniStark {
                    proof: &left_client.proof,
                    public_inputs: &left_client.pv,
                },
                TrustedPreparedInput::UniStark {
                    proof: &other.proof,
                    public_inputs: &other.pv,
                },
            )
            .unwrap();
        let mut verifier = level1.verifier();
        let (circuit, left_result, right_result) = level1.compiled_verifiers();
        let (FriVerifierResult::UniStark(l, ..), FriVerifierResult::UniStark(r, ..)) =
            (left_result.inner(), right_result.inner())
        else {
            panic!("expected compiled client verifiers");
        };
        check_pair_statement_wiring(
            circuit,
            &verifier,
            &data,
            &l.air_public_targets,
            &r.air_public_targets,
        );
        drop(data);
        let slots = [left_client.pv.as_slice(), &other.pv].concat();
        let statement = slots_digest(&slots, Transact::SLOT_PV);
        verifier.verify(&proof, &statement).unwrap();
        let mut left = Node {
            proof,
            statement,
            slots,
        };
        let mut right = Aggregator::prove_level1(&level1, &other, &aggregator.pad).unwrap();

        for slots in [4, 8, 16] {
            let level = aggregator.make_level(verifier.clone(), &left).unwrap();
            let RecursionOutput(proof, data) = level
                .prove(
                    TrustedPreparedInput::BatchStark {
                        proof: &left.proof,
                        statement: &left.statement,
                    },
                    TrustedPreparedInput::BatchStark {
                        proof: &right.proof,
                        statement: &right.statement,
                    },
                )
                .unwrap();
            let child_table = verifier.statement_layout().table_instance().unwrap();
            verifier = level.verifier();
            let (circuit, left_result, right_result) = level.compiled_verifiers();
            let (FriVerifierResult::BatchStark(l, ..), FriVerifierResult::BatchStark(r, ..)) =
                (left_result.inner(), right_result.inner())
            else {
                panic!("expected compiled pair verifiers");
            };
            check_pair_statement_wiring(
                circuit,
                &verifier,
                &data,
                &l.air_public_targets[child_table],
                &r.air_public_targets[child_table],
            );
            drop(data);
            let ordered = [&left.slots[..], &right.slots].concat();
            let statement = slots_digest(&ordered, Transact::SLOT_PV);
            verifier.verify(&proof, &statement).unwrap();
            let next = Node {
                proof,
                statement,
                slots: ordered,
            };
            if slots < 16 {
                right = Aggregator::<Transact>::prove_level(&level, &right, &left).unwrap();
            }
            left = next;
            if slots == 4 {
                continue;
            }

            // make_digest takes the configured number of slots. The same
            // child setup serves both depths in this test.
            aggregator.slots = slots;
            let k = aggregator.make_digest(verifier.clone(), &left).unwrap();
            let trace = k.run(&left.proof, &left.statement, &left.slots).unwrap();
            let keccak = trace
                .non_primitive_trace::<KeccakF1600Trace>(&NpoTypeId::keccak_f1600())
                .unwrap();
            let statement = trace
                .non_primitive_trace::<StatementTrace<F>>(&NpoTypeId::statement())
                .unwrap();
            assert_eq!(keccak.operations.len(), 18 * (slots / 8));
            assert_eq!(
                statement.input_wids,
                keccak.operations.last().unwrap().output_wids[..DIGEST_LIMBS]
            );
            let digest = statement_digest(&left.slots);
            assert_eq!(statement.values, digest);

            // Keep the verified child proof and digest fixed and swap two
            // distinct rows. run uses K's circuit without a native slot check.
            let mut swapped = left.slots.clone();
            let (first, tail) = swapped.split_at_mut(Transact::SLOT_PV);
            first.swap_with_slice(&mut tail[..Transact::SLOT_PV]);
            assert_ne!(swapped, left.slots);
            assert!(k.run(&left.proof, &left.statement, &swapped).is_err());

            if slots == SETTLEMENT_SLOTS
                && let Some(key) = expected_key.take()
            {
                check_production_root(&aggregator, k, trace, &digest, key);
            }
        }
        assert!(expected_key.is_none(), "did not check the production root");
    }

    #[test]
    fn compiled_l1_pair_and_k_statements_follow_slot_order() {
        check_compiled_l1_pair_and_k_statements(TEST_BATCH, None);
    }

    #[test]
    #[ignore = "rebuilds the production recursion path through the 16-slot root"]
    fn production_l1_pair_and_k_statements_follow_slot_order() {
        assert_eq!(SETTLEMENT_SLOTS, 16);
        assert_eq!(P100_BATCH.root.num_queries, 22);
        assert_eq!(P100_BATCH.root.query_pow_bits, 24);
        let key = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key"
        ))
        .unwrap();
        check_compiled_l1_pair_and_k_statements(P100_BATCH, Some(&key));
    }

    #[test]
    fn digest_layer_binds_the_slot_values_to_the_child_statement() {
        let p = TEST_BATCH;
        let a = Aggregator::<Transact>::init(p, 2, Transact::padding_proof(&p));
        let l1 = a.make_level1().unwrap();
        let other = Transact::padding_proof(&p);
        let node = Aggregator::prove_level1(&l1, &a.pad, &other).unwrap();
        assert_eq!(node.statement, slots_digest(&node.slots, Transact::SLOT_PV));
        let k = a.make_digest(l1.verifier(), &node).unwrap();
        k.prove_outer(&node.proof, &node.statement, &node.slots)
            .expect("honest slot values");
        // Changed or swapped slot values: the native check and the circuit both refuse.
        let mut changed = node.slots.clone();
        changed[3] += F::ONE;
        let swapped = [
            &node.slots[Transact::SLOT_PV..],
            &node.slots[..Transact::SLOT_PV],
        ]
        .concat();
        for bad in [changed, swapped] {
            assert!(k.prove_outer(&node.proof, &node.statement, &bad).is_err());
            assert!(k.run(&node.proof, &node.statement, &bad).is_err());
        }
    }
}
