//! Proof shapes, Plonky3's proven-security estimate of the batch layers (docs/SPEC.md §A.10) and
//! the rigorous bound of docs/SOUNDNESS.md for them.

use std::collections::HashSet;
use std::sync::Arc;

use p3_air::BaseAir;
use p3_air::symbolic::{AirLayout, BaseLeaf, ExtLeaf, SymbolicExpr};
use p3_batch_stark::symbolic::get_symbolic_constraints;
use p3_circuit_prover::batch_stark_prover::lookups_for_circuit_table_air;
use p3_circuit_prover::common::CircuitTableAir;
use p3_circuit_prover::{BatchStarkProof, CircuitVerifier};
use p3_commit::Pcs;
use p3_field::Field;
use p3_field::coset::TwoAdicMultiplicativeCoset;
use p3_lookup::logup::LogUpGadget;
use p3_lookup::{Lookups, check_bus_widths, check_multiplicity_height_bound};
use p3_recursion::VerificationError;
use p3_security::fri::FriRegime;
use p3_uni_stark::{Proof, ProvenSecurity, StarkGenericConfig, StarkSecurityParams};
use seal_core::soundness::{self, Bound, Count, Transcript};

use crate::cfg::{EF, F, FriP};
use crate::evm::RootKey;
use crate::evm::key::Node;
use crate::recair::ChildAir;

/// Check the fixed lookup relation before embedding it in another verifier.
/// All tables using a named bus must encode its payload at the same width.
fn check_lookup_relation<T: Field>(
    lookups: &[Lookups<T>],
    log_heights: &[usize],
) -> Result<usize, VerificationError> {
    let invalid = |reason: String| VerificationError::InvalidProofShape(reason);
    if lookups.len() != log_heights.len() {
        return Err(invalid(
            "lookup tables and trace heights differ in length".into(),
        ));
    }
    let heights = log_heights
        .iter()
        .map(|&log| {
            if log >= usize::BITS as usize {
                return Err(invalid(format!(
                    "lookup trace height 2^{log} is out of range"
                )));
            }
            Ok(1usize << log)
        })
        .collect::<Result<Vec<_>, _>>()?;
    check_multiplicity_height_bound(lookups, &heights).map_err(|e| invalid(e.to_string()))?;
    let mut widest = check_bus_widths(lookups)
        .map_err(|e| invalid(e.to_string()))?
        .max(1);
    for lookup in lookups.iter().flat_map(|table| table.iter()) {
        let Some(first) = lookup.elements.first() else {
            continue;
        };
        if lookup
            .elements
            .iter()
            .any(|tuple| tuple.len() != first.len())
        {
            return Err(invalid(
                "a lookup column contains different payload widths".into(),
            ));
        }
        widest = widest.max(first.len());
    }
    Ok(widest)
}

pub(crate) fn checked_lookup_width<SC: StarkGenericConfig + 'static>(
    verifier: &CircuitVerifier<SC>,
) -> Result<usize, VerificationError> {
    check_lookup_relation(
        &verifier.common_data().lookups,
        verifier.relation().trace_degree_bits(),
    )
}

/// Distinct multiplications and additions/subtractions/negations in a set of constraints.
#[derive(Clone, Copy, Debug, Default)]
pub struct Ops {
    pub constraints: usize,
    pub muls: usize,
    pub adds: usize,
}

impl Ops {
    /// Weighted EF work at the out-of-domain point: a quintic multiplication costs about five
    /// additions (25 base products and reductions vs 5 base sums).
    pub fn weight(&self) -> usize {
        5 * self.muls + self.adds
    }
}

fn walk_base(e: &SymbolicExpr<BaseLeaf<F>>, seen: &mut HashSet<usize>, ops: &mut Ops) {
    match e {
        SymbolicExpr::Leaf(_) => {}
        SymbolicExpr::Add { x, y, .. }
        | SymbolicExpr::Sub { x, y, .. }
        | SymbolicExpr::Mul { x, y, .. } => {
            if matches!(e, SymbolicExpr::Mul { .. }) {
                ops.muls += 1
            } else {
                ops.adds += 1
            }
            for c in [x, y] {
                if seen.insert(Arc::as_ptr(c) as usize) {
                    walk_base(c, seen, ops);
                }
            }
        }
        SymbolicExpr::Neg { x, .. } => {
            ops.adds += 1;
            if seen.insert(Arc::as_ptr(x) as usize) {
                walk_base(x, seen, ops);
            }
        }
    }
}

fn walk_ext(
    e: &SymbolicExpr<ExtLeaf<F, EF>>,
    seen: &mut HashSet<usize>,
    seen_b: &mut HashSet<usize>,
    ops: &mut Ops,
) {
    match e {
        SymbolicExpr::Leaf(ExtLeaf::Base(b)) => walk_base(b, seen_b, ops),
        SymbolicExpr::Leaf(_) => {}
        SymbolicExpr::Add { x, y, .. }
        | SymbolicExpr::Sub { x, y, .. }
        | SymbolicExpr::Mul { x, y, .. } => {
            if matches!(e, SymbolicExpr::Mul { .. }) {
                ops.muls += 1
            } else {
                ops.adds += 1
            }
            for c in [x, y] {
                if seen.insert(Arc::as_ptr(c) as usize) {
                    walk_ext(c, seen, seen_b, ops);
                }
            }
        }
        SymbolicExpr::Neg { x, .. } => {
            ops.adds += 1;
            if seen.insert(Arc::as_ptr(x) as usize) {
                walk_ext(x, seen, seen_b, ops);
            }
        }
    }
}

pub fn count(base: &[SymbolicExpr<BaseLeaf<F>>], ext: &[SymbolicExpr<ExtLeaf<F, EF>>]) -> Ops {
    let mut ops = Ops {
        constraints: base.len() + ext.len(),
        ..Default::default()
    };
    let (mut sb, mut se) = (HashSet::new(), HashSet::new());
    for c in base {
        walk_base(c, &mut sb, &mut ops);
    }
    for c in ext {
        walk_ext(c, &mut se, &mut sb, &mut ops);
    }
    ops
}

/// Constraint ops of a client AIR.
pub fn air_ops<A: ChildAir>(a: &A) -> Ops {
    let layout = AirLayout {
        main_width: BaseAir::<F>::width(a),
        num_public_values: BaseAir::<F>::num_public_values(a),
        num_periodic_columns: BaseAir::<F>::num_periodic_columns(a),
        ..Default::default()
    };
    let (b, e) = get_symbolic_constraints::<F, EF, _, _>(a, layout, &[], &LogUpGadget::new());
    count(&b, &e)
}

/// One table of a batch proof.
#[derive(Clone, Debug)]
pub struct Table {
    pub name: String,
    pub degree_bits: usize,
    pub main: usize,
    pub main_next: bool,
    pub prep: usize,
    pub prep_next: bool,
    /// Base-field columns of the permutation (LogUp) trace as committed: 5 per extension
    /// column (`permutation_local` holds one opened value per committed base column).
    pub perm: usize,
    pub quotient_chunks: usize,
    pub lookups: usize,
    /// LogUp fractions per row: the element tuples of all lookups.
    pub fractions: usize,
    /// Widest LogUp tuple.
    pub message_width: usize,
    pub ops: Ops,
}

impl Table {
    /// Base-field columns committed (and opened per FRI query) for this table.
    pub fn query_cols(&self) -> usize {
        self.main + self.prep + self.perm + 5 * self.quotient_chunks
    }
    /// Base-field (column, point) pairs opened out of domain.
    pub fn ood_cols(&self) -> usize {
        self.main * (1 + self.main_next as usize)
            + self.prep * (1 + self.prep_next as usize)
            + self.perm * 2
            + 5 * self.quotient_chunks
    }
}

pub fn tables<SC>(proof: &BatchStarkProof<SC>, verifier: &CircuitVerifier<SC>) -> Vec<Table>
where
    SC: StarkGenericConfig<Challenge = EF> + 'static,
    SC::Pcs: Pcs<EF, SC::Challenger, Domain = TwoAdicMultiplicativeCoset<F>>,
{
    let airs = verifier.table_airs::<5>().expect("table airs");
    let mut out = Vec::new();
    for (i, inst) in proof.proof.opened_values.instances.iter().enumerate() {
        let ov = &inst.base_opened_values;
        let air = &airs[i];
        let degree_bits = proof.proof.degree_bits[i];
        let lookups = lookups_for_circuit_table_air::<SC, 5>(air, 1 << degree_bits, 0);
        let prep = ov.preprocessed.as_ref().map_or(0, |p| p.local.len());
        let layout = AirLayout {
            preprocessed_width: prep,
            main_width: BaseAir::<F>::width(air),
            num_public_values: BaseAir::<F>::num_public_values(air),
            num_periodic_columns: BaseAir::<F>::num_periodic_columns(air),
            num_permutation_values: usize::from(!lookups.is_empty()),
            ..Default::default()
        };
        let (b, e) =
            get_symbolic_constraints::<F, EF, _, _>(air, layout, &lookups, &LogUpGadget::new());
        let name = match air {
            CircuitTableAir::Const(_) => "const".to_string(),
            CircuitTableAir::Public(_) => "public".to_string(),
            CircuitTableAir::Alu(_) => "alu".to_string(),
            CircuitTableAir::Dynamic(_) => format!("npo{}", i),
        };
        out.push(Table {
            name,
            degree_bits,
            main: ov.trace_local.len(),
            main_next: ov.trace_next.is_some(),
            prep,
            prep_next: ov.preprocessed.as_ref().is_some_and(|p| p.next.is_some()),
            perm: inst.permutation_local.len(),
            quotient_chunks: ov.quotient_chunks.len(),
            lookups: lookups.len(),
            fractions: lookups.iter().map(|l| l.elements.len()).sum(),
            message_width: lookups
                .iter()
                .filter_map(|l| l.elements.first().map(Vec::len))
                .max()
                .unwrap_or(0),
            ops: count(&b, &e),
        });
    }
    out
}

/// Plonky3's proven-security estimator applied to a batch proof's FRI parameters and shape.
/// It is an approximation for a batch STARK: the AIR terms use the summed constraint count,
/// the maximum constraint degree 3 (Poseidon1 S-box), the largest table and every opened
/// column. The FRI query term dominates.
pub fn proven_bits(p: &FriP, t: &[Table], max_degree: usize) -> usize {
    let regime = FriRegime {
        log_blowup: p.log_blowup,
        num_queries: p.num_queries,
        log_final_poly_len: p.log_final_poly_len,
        max_log_arity: p.max_log_arity,
        commit_pow_bits: p.commit_pow_bits,
        query_pow_bits: p.query_pow_bits,
    };
    let constraints: usize = t.iter().map(|t| t.ops.constraints).sum();
    let batched: usize = t.iter().map(Table::ood_cols).sum();
    let chunks = t.iter().map(|t| t.quotient_chunks).max().unwrap_or(1);
    let params = StarkSecurityParams::new(
        regime,
        155,
        124,
        constraints,
        max_degree,
        2,
        batched,
        chunks,
    );
    let degree_bits = t.iter().map(|t| t.degree_bits).max().unwrap();
    ProvenSecurity::compute_from_proof(degree_bits, &params).security_bits()
}

/// A client proof's shape (one uni-STARK table) and its random-codeword width, given the
/// AIR's name and constraint ops.
pub fn client_table<SC: StarkGenericConfig<Challenge = EF>>(
    p: &Proof<SC>,
    name: &str,
    ops: Ops,
) -> (Table, usize) {
    let ov = &p.opened_values;
    let random = ov.random.as_ref().map_or(0, Vec::len);
    (
        Table {
            name: name.into(),
            degree_bits: p.degree_bits,
            main: ov.trace_local.len(),
            main_next: ov.trace_next.is_some(),
            prep: 0,
            prep_next: false,
            perm: 0,
            quotient_chunks: ov.quotient_chunks.len(),
            lookups: 0,
            fractions: 0,
            message_width: 0,
            ops,
        },
        random,
    )
}

fn fri_model(p: &FriP, transcript: Transcript) -> soundness::Fri {
    assert_eq!(p.commit_pow_bits, 0, "commit PoW is not modelled");
    soundness::Fri {
        log_blowup: p.log_blowup,
        num_queries: p.num_queries,
        query_pow_bits: p.query_pow_bits,
        max_log_arity: p.max_log_arity,
        log_final_poly_len: p.log_final_poly_len,
        transcript,
    }
}

/// The rigorous bound of docs/SOUNDNESS.md for a non-hiding batch proof with FRI parameters `p`
/// and tables `t`. The constraint degree of a table is at most its quotient chunks plus one.
pub fn rigorous_bits(p: &FriP, t: &[Table], transcript: Transcript) -> Bound {
    let fri = fri_model(p, transcript);
    let tables: Vec<soundness::Table> = t
        .iter()
        .map(|t| soundness::Table {
            name: t.name.clone(),
            log_height: t.degree_bits,
            openings: t.ood_cols(),
            constraints: t.ops.constraints,
            degree: t.quotient_chunks + 1,
            chunks: t.quotient_chunks,
            fractions: t.fractions,
        })
        .collect();
    let width = t.iter().map(|t| t.message_width).max().unwrap_or(0);
    soundness::bound(&fri, &tables, width, Count::Dkt26)
}

/// The root proof's tables as its key fixes them (docs/SPEC.md §A.6). The key keeps each table's
/// LogUp column count but not its fractions, so `fractions` is the bound the fraction-pin degree
/// gives: at most quotient chunks + 1 per committed extension column.
pub fn key_tables(key: &RootKey) -> Vec<Table> {
    key.tables
        .iter()
        .map(|t| {
            let (mut muls, mut adds) = (0, 0);
            for n in &t.program.nodes {
                match n {
                    Node::Mul(..) => muls += 1,
                    Node::Add(..) | Node::Sub(..) | Node::Neg(..) => adds += 1,
                    _ => {}
                }
            }
            Table {
                name: t.name.clone(),
                degree_bits: t.log_n,
                main: t.main,
                main_next: t.main_next,
                prep: t.prep,
                prep_next: t.prep_next,
                perm: t.perm_width(),
                quotient_chunks: t.chunks(),
                lookups: t.lookups(),
                fractions: t.lookups() * (t.chunks() + 1),
                message_width: key.max_message_width,
                ops: Ops {
                    constraints: t.program.roots.len(),
                    muls,
                    adds,
                },
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::batch::{P100_BATCH, SETTLEMENT_SLOTS, p100_for_slots};

    /// The 8-slot key (Rust only; `seal-stark batch-fixture-transact --slots 8`).
    const ROOT8: &[u8] = include_bytes!("../testdata/batch8/root.key");
    const ROOT16: &[u8] =
        include_bytes!("../../../seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key");

    #[test]
    fn ethereum_root_uses_capacity_not_active_count() {
        let release = p100_for_slots(SETTLEMENT_SLOTS);
        let reference = p100_for_slots(8);
        assert_eq!(SETTLEMENT_SLOTS, 16);
        assert_eq!(release.root, P100_BATCH.root);
        assert_eq!(release.root.num_queries, 22);
        assert_eq!(release.root.query_pow_bits, 24);
        assert_eq!(reference.root.num_queries, 20);
        assert_eq!(reference.inner, release.inner);
        assert_eq!(reference.outer, release.outer);
        let mut same = reference.root;
        same.num_queries = 22;
        assert_eq!(same, release.root);
    }

    #[test]
    fn root_soundness_from_key() {
        check_root_soundness(8, ROOT8);
    }

    #[test]
    fn sixteen_slot_root_soundness_from_key() {
        check_root_soundness(SETTLEMENT_SLOTS, ROOT16);
    }

    #[test]
    fn lookup_relation_validates_global_widths_and_count_height() {
        use p3_field::PrimeCharacteristicRing;
        use p3_lookup::{Count, InteractionBuilder, InteractionSymbolicBuilder};

        let table = |width, weight| {
            let mut builder = InteractionSymbolicBuilder::<F, EF>::new(AirLayout::default());
            builder.push_interaction(
                "shared",
                vec![F::ONE; width],
                Count::bounded(F::ONE.into(), weight),
            );
            Lookups::from_builder(&builder)
        };
        assert_eq!(
            check_lookup_relation(&[table(2, 1), table(2, 1)], &[1, 1]).unwrap(),
            2
        );
        assert!(check_lookup_relation(&[table(1, 1), table(2, 1)], &[1, 1]).is_err());
        assert!(check_lookup_relation(&[table(1, 1)], &[31]).is_err());
    }

    /// Rebuild the client, intermediate circuits and root for these query counts.
    fn settlement_tree(params: crate::batch::BatchParams, slots: usize) -> (RootKey, f64) {
        use crate::batch::Aggregator;
        use crate::child::{Child, Transact};
        use p3_field::PrimeField32;

        let air = &Transact::rec_air().0;
        let pad = Transact::padding_proof(&params);
        let profile = seal_core::config::Profile {
            num_queries: params.inner.num_queries,
            ..seal_core::config::P100
        };
        let client = soundness::client_table(
            "transact",
            &profile,
            air,
            air.layout.rows,
            pad.proof.opened_values.quotient_chunks.len(),
        );
        assert_eq!(client.log_height, pad.proof.degree_bits);
        let client_bound = soundness::bound(
            &fri_model(&params.inner, Transcript::Poseidon1),
            &[client],
            0,
            Count::Dkt26,
        );
        let agg = Aggregator::<Transact>::new(params, slots, pad).unwrap();
        let verifier = agg.root_verifier();
        let key = RootKey::new(&verifier, &params.root);
        let terms: usize = verifier
            .common_data()
            .lookups
            .iter()
            .zip(verifier.relation().trace_degree_bits())
            .map(|(table, log)| {
                table
                    .iter()
                    .map(|lookup| lookup.elements.len())
                    .sum::<usize>()
                    << log
            })
            .sum();
        eprintln!(
            "{slots} slots: {terms} root lookup terms, width {}",
            key.max_message_width
        );
        let layers = agg.layer_tables();
        let depth = slots.ilog2();
        assert_eq!(layers.len(), depth as usize + 2);
        let multiplicities = (1..=depth)
            .map(|k| (format!("L{k}"), slots >> k))
            .chain([("K".into(), 1), ("W".into(), 1)]);
        // Conditional accounting only: a reduction must still justify charging these
        // interactive errors to proof occurrences in one Fiat–Shamir transcript tree.
        let root = rigorous_bits(&key.fri, &key_tables(&key), Transcript::Keccak);
        eprintln!(
            "{slots} slots R: worst round {:.2}, sum {:.2}, m {}",
            root.bits, root.sum_bits, root.m
        );
        if params.inner.num_queries == P100_BATCH.inner.num_queries
            && params.outer.num_queries == P100_BATCH.outer.num_queries
        {
            // SealStark.LogUp.root_budget uses the actual expanded relation, including zero-count rows.
            assert!(terms <= 1 << 20, "{slots} slots: {terms} lookup terms");
            assert!(key.max_message_width <= 6 && root.list <= 154);
            assert!(key.num_buses <= F::ORDER_U32 as usize);
        }
        let mut error = slots as f64 * (-client_bound.sum_bits).exp2() + (-root.sum_bits).exp2();
        for ((layer, tables, _), (expected, occurrences)) in layers.into_iter().zip(multiplicities)
        {
            assert_eq!(layer, expected);
            let b = rigorous_bits(&params.outer, &tables, Transcript::Poseidon1);
            let folding = b.folding.iter().copied().fold(f64::INFINITY, f64::min);
            eprintln!(
                "{slots} slots {layer}: worst round {:.2}, sum {:.2}, m {}; batching {:.2}, \
                 query {:.2}, folding {folding:.1}, ALI {:.1}, DEEP {:.1}, LogUp {:.1}",
                b.bits, b.sum_bits, b.m, b.batching, b.query, b.ali, b.deep, b.logup
            );
            assert!(b.bits >= 100.0, "{slots} slots {layer}: {b:?}");
            error += occurrences as f64 * (-b.sum_bits).exp2();
        }
        let tree_bits = -error.log2();
        eprintln!("{slots} slots: sum across the full tree {tree_bits:.4} bits");
        (key, tree_bits)
    }

    #[test]
    #[ignore = "builds the full P100 padding towers for both settlement keys"]
    fn production_recursion_layer_budgets() {
        let trees = [(8, ROOT8), (16, ROOT16)].map(|(slots, expected)| {
            let (key, bits) = settlement_tree(p100_for_slots(slots), slots);
            (slots, key.to_bytes() == expected, bits)
        });
        for (slots, same, bits) in trees {
            assert!(same, "{slots}-slot root key mismatch");
            assert!(bits >= 100.0, "{slots} slots: {bits} bits");
        }
    }

    fn lean_profile(source: &str, declaration: &str) -> String {
        source
            .split_once(declaration)
            .unwrap()
            .1
            .split_once("\n\n")
            .unwrap()
            .0
            .split_whitespace()
            .collect()
    }

    /// Both settlement keys use the root shape and budget in SOUNDNESS §8.
    fn check_root_soundness(slots: usize, bytes: &[u8]) {
        let key = RootKey::from_bytes(bytes).unwrap();
        assert_eq!(key.fri, p100_for_slots(slots).root);
        let t = key_tables(&key);
        let heights: Vec<usize> = t.iter().map(|t| t.degree_bits).collect();
        assert_eq!(heights, [11, 7, 16, 14, 12, 0]);
        // The folding schedule the bound walks is the key's.
        assert_eq!(
            key.log_arities,
            p3_fri::fold_schedule(&[24, 22, 20, 19, 15, 8], 8, 3)
        );
        assert_eq!(t.iter().map(Table::query_cols).sum::<usize>(), 664);
        assert_eq!(t.iter().map(Table::ood_cols).sum::<usize>(), 1219);
        for x in &t {
            eprintln!(
                "{:<10} log h {:>2}, ood {:>4}, constraints {:>4}, chunks {}, lookups {:>2}",
                x.name,
                x.degree_bits,
                x.ood_cols(),
                x.ops.constraints,
                x.quotient_chunks,
                x.lookups
            );
        }
        let est = proven_bits(&key.fri, &t, 3);
        let b = rigorous_bits(&key.fri, &t, Transcript::Keccak);
        // Count the actual powers assigned by the PCS rounds, matrices and opening points.
        // A separate power ladder starts at zero for each LDE height.
        assert_eq!(key.fri.log_blowup, 8);
        let mut powers = std::collections::BTreeMap::<usize, usize>::new();
        for matrix in key.rounds().into_iter().flatten() {
            *powers.entry(matrix.log_h).or_default() += matrix.points.len() * matrix.width;
        }
        assert_eq!(powers.len(), t.len());
        let mut tables = Vec::new();
        for table in &t {
            let height = table.degree_bits + key.fri.log_blowup;
            let count = powers[&height];
            assert_eq!(count, table.ood_cols());
            let threshold = (b.agreement * (1usize << height) as f64).ceil() as usize;
            tables.push(format!("⟨{},{},{threshold}⟩", table.degree_bits, count - 1));
        }
        let batching = include_str!(
            "../../../formal-verification/hash-based/arklib/SealStark/RootBatching.lean"
        );
        let production = slots == SETTLEMENT_SLOTS;
        let declaration = if production {
            "def tables : Fin 6 → Table :="
        } else {
            "def referenceTables : Fin 6 → Table :="
        };
        let profile = lean_profile(batching, declaration);
        assert_eq!(profile, format!("![{}]", tables.join(",")));
        let mut height = heights.iter().max().unwrap() + key.fri.log_blowup;
        let profiles = include_str!(
            "../../../formal-verification/hash-based/arklib/SealStark/KeccakSampling.lean"
        );
        let layout = include_str!(
            "../../../formal-verification/hash-based/arklib/SealStark/OpeningLayout.lean"
        );
        let count = if production {
            "rootQueries"
        } else {
            "referenceQueries"
        };
        for (declaration, value) in [
            ("def rootPowBits", key.fri.query_pow_bits),
            (&format!("abbrev {count}"), key.fri.num_queries),
        ] {
            let expected = format!("{declaration} : Nat := {value}");
            assert!(
                layout.lines().any(|line| line == expected),
                "missing Lean settlement parameter: {expected}"
            );
        }
        let threshold = (b.agreement * (1usize << height) as f64).ceil() as usize;
        let row = format!(
            "⟨{height}, VerifierMul.rootPowBits, VerifierMul.{count}, {threshold}, {}⟩",
            b.query.floor() as usize
        );
        assert!(
            profiles.contains(&row),
            "missing Lean Keccak query profile: {row}"
        );
        let mut rounds = Vec::new();
        for &log_arity in &key.log_arities {
            height -= log_arity;
            let arity = match log_arity {
                1 => "two",
                2 => "four",
                3 => "eight",
                _ => panic!("unsupported root FRI arity"),
            };
            let degree_bound = 1usize << (height - key.fri.log_blowup);
            let threshold = (b.agreement * (1usize << height) as f64).ceil() as usize;
            rounds.push(format!("⟨.{arity},{height},{degree_bound},{threshold}⟩"));
        }
        let source =
            include_str!("../../../formal-verification/hash-based/arklib/SealStark/RootFri.lean");
        let schedule = lean_profile(
            source,
            if production {
                "def schedule : List Round :="
            } else {
                "def referenceSchedule : List Round :="
            },
        );
        assert_eq!(schedule, format!("[{}]", rounds.join(",")));
        let fold = b.folding.iter().copied().fold(f64::INFINITY, f64::min);
        eprintln!(
            "R: estimator {est}; rigorous {:.2} (sum {:.2}) at m = {}, L = {}: ALI {:.1}, DEEP {:.1}, \
             batching {:.2}, folding {:.1}, query {:.2}, LogUp {:.1}; message width {}",
            b.bits,
            b.sum_bits,
            b.m,
            b.list,
            b.ali,
            b.deep,
            b.batching,
            fold,
            b.query,
            b.logup,
            key.max_message_width
        );
        let expected = if production {
            (105, 107, 3, 48)
        } else {
            (102, 102, 10, 154)
        };
        assert_eq!((est, b.bits.floor() as usize, b.m, b.list), expected);
        // LogUp: 16 times more fractions than the bound still leaves it far from binding.
        assert!(b.logup - 4.0 > b.bits);
    }
}
