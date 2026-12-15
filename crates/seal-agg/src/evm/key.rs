//! The root verifier's key: every constant of the batch root proof's verification (tables,
//! heights, constraint programs, lookup buses, the preprocessed commitment, FRI parameters and
//! schedule, Fiat-Shamir seeds), read once from the root `CircuitVerifier`.
//!
//! The flat verifier (`verify.rs`) and the Solidity generator consume only this key, so the
//! P100 key is a fixture (`seal-stark batch-fixture` writes `root.key`) and nothing downstream needs
//! the aggregation owners.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use p3_air::BaseAir;
use p3_air::symbolic::{AirLayout, BaseEntry, BaseLeaf, ExtEntry, ExtLeaf, SymbolicExpr};
use p3_batch_stark::BatchShape;
use p3_batch_stark::symbolic::{
    get_constraint_layout, get_log_num_quotient_chunks_for_domain, get_symbolic_constraints,
};
use p3_challenger::{CanObserve, SerializingChallenger32};
use p3_circuit_prover::CircuitVerifier;
use p3_circuit_prover::common::CircuitTableAir;
use p3_commit::Pcs;
use p3_field::{BasedVectorSpace, PrimeField32};
use p3_fri::{FriShape, PcsShape, fold_schedule};
use p3_keccak::Keccak256Hash;
use p3_lookup::Kind as LookupKind;
use p3_lookup::logup::LogUpGadget;
use p3_uni_stark::StarkGenericConfig;
use serde::{Deserialize, Serialize};

use crate::cfg::{
    EF, F, FriP, KChMmcs, KChal, KCompress, KHash, KMmcs, KPcs, KeccakStark, fri_params,
    keccak_config,
};

/// One node of a constraint program. Children precede parents; every value is in EF.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Node {
    Main {
        col: u32,
        next: bool,
    },
    Prep {
        col: u32,
        next: bool,
    },
    /// An extension column of the permutation (LogUp) trace.
    Perm {
        col: u32,
        next: bool,
    },
    Public(u32),
    /// Index into the table's lookup challenges `[prefix(bus_0), beta, prefix(bus_1), beta, ...]`.
    Challenge(u32),
    /// The table's lookup terminal.
    PermValue(u32),
    IsFirst,
    IsLast,
    IsTransition,
    /// Canonical base-field constant.
    Const(u32),
    /// Canonical extension constant (basis coefficients).
    ExtConst([u32; 5]),
    Add(u32, u32),
    Sub(u32, u32),
    Mul(u32, u32),
    Neg(u32),
}

/// A table's constraints as one straight-line program, roots in Plonky3's global emission order
/// (folded `acc = acc·alpha + c`).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Program {
    pub nodes: Vec<Node>,
    pub roots: Vec<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TableKey {
    pub name: String,
    /// log2 of the trace height (non-ZK: the committed height).
    pub log_n: usize,
    pub main: usize,
    pub main_next: bool,
    /// Preprocessed width (0: none) and whether the next row is opened.
    pub prep: usize,
    pub prep_next: bool,
    /// Global bus index of each lookup (the permutation trace has `lookups + 1` EF columns).
    pub buses: Vec<usize>,
    pub log_chunks: usize,
    /// Fixed public values (empty for the statement table, whose values are the caller's).
    pub public: Vec<u32>,
    pub num_public: usize,
    pub program: Program,
}

impl TableKey {
    pub fn lookups(&self) -> usize {
        self.buses.len()
    }
    /// Base-field columns of the committed permutation trace.
    pub fn perm_width(&self) -> usize {
        if self.buses.is_empty() {
            0
        } else {
            5 * (self.buses.len() + 1)
        }
    }
    pub fn chunks(&self) -> usize {
        1 << self.log_chunks
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RootKey {
    pub fri: FriP,
    pub tables: Vec<TableKey>,
    /// Index of the Statement table (its public values are the root statement).
    pub statement_table: usize,
    pub prep_commit: [u8; 32],
    /// Preprocessed matrices, in commitment order: the table each belongs to.
    pub prep_tables: Vec<usize>,
    /// Widest lookup tuple (the bus prefix step is `beta^max_message_width`).
    pub max_message_width: usize,
    pub num_buses: usize,
    /// FRI folding schedule (log arities) over the global maximum LDE height.
    pub log_arities: Vec<usize>,
    pub seed_batch: Vec<u8>,
    pub seed_pcs: Vec<u8>,
    pub seed_fri: Vec<u8>,
}

/// One opened matrix of the PCS claim, in commitment, matrix, point order.
#[derive(Clone, Debug)]
pub struct Mat {
    pub table: usize,
    /// log2 of the committed (LDE) height.
    pub log_h: usize,
    pub width: usize,
    /// Points: false = zeta, true = zeta·g (the table's next row).
    pub points: Vec<bool>,
}

/// Input commitment rounds of the root proof, in PCS order.
pub const ROUND_MAIN: usize = 0;
pub const ROUND_QUOTIENT: usize = 1;
pub const ROUND_PREP: usize = 2;
pub const ROUND_PERM: usize = 3;

/// Collects the bytes a `SerializingChallenger32` hands to its hash challenger.
#[derive(Clone, Default)]
struct ByteRecorder(Rc<RefCell<Vec<u8>>>);

impl CanObserve<u8> for ByteRecorder {
    fn observe(&mut self, value: u8) {
        self.0.borrow_mut().push(value);
    }
}

fn seed_bytes(seed: impl FnOnce(&mut SerializingChallenger32<F, ByteRecorder>)) -> Vec<u8> {
    let rec = ByteRecorder::default();
    let mut ch = SerializingChallenger32::<F, ByteRecorder>::new(rec.clone());
    seed(&mut ch);
    rec.0.borrow().clone()
}

fn canon(x: F) -> u32 {
    x.as_canonical_u32()
}

/// Builds a program from symbolic DAGs: shared subtrees (by pointer, then by structure) once.
#[derive(Default)]
struct Compiler {
    nodes: Vec<Node>,
    by_node: HashMap<Node, u32>,
    by_base: HashMap<usize, u32>,
    by_ext: HashMap<usize, u32>,
}

impl Compiler {
    fn push(&mut self, n: Node) -> u32 {
        if let Some(&i) = self.by_node.get(&n) {
            return i;
        }
        let i = self.nodes.len() as u32;
        self.nodes.push(n);
        self.by_node.insert(n, i);
        i
    }

    fn base(&mut self, e: &SymbolicExpr<BaseLeaf<F>>) -> u32 {
        let key = e as *const _ as usize;
        if let Some(&i) = self.by_base.get(&key) {
            return i;
        }
        let n = match e {
            SymbolicExpr::Leaf(BaseLeaf::Variable(v)) => {
                let col = v.index as u32;
                match v.entry {
                    BaseEntry::Main { offset } => {
                        assert!(offset <= 1, "row offset {offset}");
                        Node::Main {
                            col,
                            next: offset == 1,
                        }
                    }
                    BaseEntry::Preprocessed { offset } => {
                        assert!(offset <= 1, "row offset {offset}");
                        Node::Prep {
                            col,
                            next: offset == 1,
                        }
                    }
                    BaseEntry::Public => Node::Public(col),
                    BaseEntry::Periodic => {
                        panic!("periodic columns are not supported in the root key")
                    }
                }
            }
            SymbolicExpr::Leaf(BaseLeaf::IsFirstRow) => Node::IsFirst,
            SymbolicExpr::Leaf(BaseLeaf::IsLastRow) => Node::IsLast,
            SymbolicExpr::Leaf(BaseLeaf::IsTransition) => Node::IsTransition,
            SymbolicExpr::Leaf(BaseLeaf::Constant(c)) => Node::Const(canon(*c)),
            SymbolicExpr::Add { x, y, .. } => Node::Add(self.base(x), self.base(y)),
            SymbolicExpr::Sub { x, y, .. } => Node::Sub(self.base(x), self.base(y)),
            SymbolicExpr::Mul { x, y, .. } => Node::Mul(self.base(x), self.base(y)),
            SymbolicExpr::Neg { x, .. } => Node::Neg(self.base(x)),
        };
        let i = self.push(n);
        self.by_base.insert(key, i);
        i
    }

    fn ext(&mut self, e: &SymbolicExpr<ExtLeaf<F, EF>>) -> u32 {
        let key = e as *const _ as usize;
        if let Some(&i) = self.by_ext.get(&key) {
            return i;
        }
        let i = match e {
            SymbolicExpr::Leaf(ExtLeaf::Base(b)) => self.base(b),
            SymbolicExpr::Leaf(ExtLeaf::ExtVariable(v)) => {
                let idx = v.index as u32;
                let n = match v.entry {
                    ExtEntry::Permutation { offset } => {
                        assert!(offset <= 1, "row offset {offset}");
                        Node::Perm {
                            col: idx,
                            next: offset == 1,
                        }
                    }
                    ExtEntry::Challenge => Node::Challenge(idx),
                    ExtEntry::PermutationValue => Node::PermValue(idx),
                };
                self.push(n)
            }
            SymbolicExpr::Leaf(ExtLeaf::ExtConstant(c)) => {
                let k = c.as_basis_coefficients_slice();
                self.push(Node::ExtConst(core::array::from_fn(|i| canon(k[i]))))
            }
            SymbolicExpr::Add { x, y, .. } => {
                let n = Node::Add(self.ext(x), self.ext(y));
                self.push(n)
            }
            SymbolicExpr::Sub { x, y, .. } => {
                let n = Node::Sub(self.ext(x), self.ext(y));
                self.push(n)
            }
            SymbolicExpr::Mul { x, y, .. } => {
                let n = Node::Mul(self.ext(x), self.ext(y));
                self.push(n)
            }
            SymbolicExpr::Neg { x, .. } => {
                let n = Node::Neg(self.ext(x));
                self.push(n)
            }
        };
        self.by_ext.insert(key, i);
        i
    }
}

impl RootKey {
    /// Read the key off the root verifier (`Aggregator::root_verifier`) for root FRI parameters `p`.
    pub fn new(v: &CircuitVerifier<KeccakStark>, p: &FriP) -> Self {
        let cfg = keccak_config(p);
        let pcs = cfg.pcs();
        let airs = v.table_airs::<5>().expect("table airs");
        let common = v.common_data();
        let degree_bits = v.relation().trace_degree_bits().to_vec();
        assert_eq!(degree_bits.len(), airs.len());
        let statement_table = v
            .statement_layout()
            .table_instance()
            .expect("statement table");
        let statement_len = v.statement_layout().schema().base_len();
        let fixed_public = v
            .table_public_values(&vec![F::default(); statement_len])
            .expect("public values");
        let gadget = LogUpGadget::new();
        let global = common
            .preprocessed
            .as_ref()
            .expect("preprocessed commitment");

        // Global bus indices, exactly as `lay_out_lookup_challenges` assigns them.
        let mut global_index: HashMap<String, usize> = HashMap::new();
        let mut next_bus = 0usize;
        let max_message_width =
            crate::shape::checked_lookup_width(v).expect("valid root lookup relation");
        let buses: Vec<Vec<usize>> = common
            .lookups
            .iter()
            .map(|ls| {
                ls.iter()
                    .map(|l| match &l.kind {
                        LookupKind::Global(name) => {
                            *global_index.entry(name.clone()).or_insert_with(|| {
                                next_bus += 1;
                                next_bus - 1
                            })
                        }
                        LookupKind::Local => {
                            next_bus += 1;
                            next_bus - 1
                        }
                    })
                    .collect()
            })
            .collect();

        let mut tables = Vec::with_capacity(airs.len());
        for (i, air) in airs.iter().enumerate() {
            assert_eq!(
                BaseAir::<F>::num_periodic_columns(air),
                0,
                "table {i}: periodic columns"
            );
            let prep = global.instances[i].as_ref().map_or(0, |m| m.width);
            if let Some(m) = &global.instances[i] {
                assert_eq!(
                    m.degree_bits, degree_bits[i],
                    "table {i}: preprocessed height"
                );
            }
            let layout = AirLayout {
                preprocessed_width: prep,
                main_width: BaseAir::<F>::width(air),
                num_public_values: BaseAir::<F>::num_public_values(air),
                num_periodic_columns: 0,
                ..Default::default()
            };
            let lookups = &common.lookups[i];
            let (base, ext) =
                get_symbolic_constraints::<F, EF, _, _>(air, layout, lookups, &gadget);
            let cl = get_constraint_layout::<F, EF, _, _>(air, layout, lookups, &gadget);
            assert_eq!(cl.base_indices.len(), base.len());
            assert_eq!(cl.ext_indices.len(), ext.len());
            let mut c = Compiler::default();
            let mut roots = vec![u32::MAX; base.len() + ext.len()];
            for (e, &g) in base.iter().zip(&cl.base_indices) {
                roots[g] = c.base(e);
            }
            for (e, &g) in ext.iter().zip(&cl.ext_indices) {
                roots[g] = c.ext(e);
            }
            assert!(
                roots.iter().all(|&r| r != u32::MAX),
                "table {i}: constraint order has gaps"
            );
            let log_chunks = get_log_num_quotient_chunks_for_domain::<F, EF, _, _>(
                air,
                layout,
                <KPcs as Pcs<EF, KChal>>::natural_domain_for_degree(pcs, 1 << degree_bits[i]),
                lookups,
                0,
                &gadget,
            );
            let name = match air {
                CircuitTableAir::Const(_) => "const".to_string(),
                CircuitTableAir::Public(_) => "public".to_string(),
                CircuitTableAir::Alu(_) => "alu".to_string(),
                CircuitTableAir::Dynamic(_) => format!("npo{i}"),
            };
            let num_public = BaseAir::<F>::num_public_values(air);
            tables.push(TableKey {
                name,
                log_n: degree_bits[i],
                main: BaseAir::<F>::width(air),
                main_next: !BaseAir::<F>::main_next_row_columns(air).is_empty(),
                prep,
                prep_next: prep > 0 && !BaseAir::<F>::preprocessed_next_row_columns(air).is_empty(),
                buses: buses[i].clone(),
                log_chunks,
                public: if i == statement_table {
                    Vec::new()
                } else {
                    fixed_public[i].iter().map(|x| canon(*x)).collect()
                },
                num_public,
                program: Program {
                    nodes: c.nodes,
                    roots,
                },
            });
        }
        assert_eq!(tables[statement_table].num_public, statement_len);

        assert_eq!(global.commitment.roots().len(), 1, "cap height 0");
        let prep_commit: [u8; 32] = global.commitment.roots()[0];
        let prep_tables = global.matrix_to_instance.clone();

        let mut key = Self {
            fri: *p,
            tables,
            statement_table,
            prep_commit,
            prep_tables,
            max_message_width,
            num_buses: next_bus,
            log_arities: Vec::new(),
            seed_batch: Vec::new(),
            seed_pcs: Vec::new(),
            seed_fri: Vec::new(),
        };

        // FRI schedule over the distinct input heights.
        let mut heights: Vec<usize> = key.rounds().iter().flatten().map(|m| m.log_h).collect();
        heights.sort_unstable_by(|a, b| b.cmp(a));
        heights.dedup();
        key.log_arities = fold_schedule(
            &heights,
            p.log_blowup + p.log_final_poly_len,
            p.max_log_arity,
        );
        let mut h = heights[0];
        for &la in &key.log_arities {
            h -= la;
        }
        assert_eq!(h, p.log_blowup + p.log_final_poly_len);

        // Fiat-Shamir seeds of the three nested protocols.
        let shape = BatchShape {
            trace_widths: key.tables.iter().map(|t| t.main).collect(),
            public_value_counts: key.tables.iter().map(|t| t.num_public).collect(),
            preprocessed_widths: key.tables.iter().map(|t| t.prep).collect(),
            has_preprocessed_commitment: true,
            num_lookup_instances: key.tables.iter().filter(|t| !t.buses.is_empty()).count(),
            lookup_pow_bits: cfg.lookup_proof_of_work_bits(),
            has_randomization_commitment: false,
            ood_pow_bits: cfg.ood_proof_of_work_bits(),
        };
        assert_eq!(shape.lookup_pow_bits, 0);
        assert_eq!(shape.ood_pow_bits, 0);
        key.seed_batch = seed_bytes(|ch| shape.domain_separator::<F, EF>().seed(ch));
        let h = Keccak256Hash {};
        let fri = fri_params(
            p,
            KChMmcs::new(KMmcs::new(KHash::new(h), KCompress::new(h), 0)),
        );
        let pcs_shape = PcsShape {
            claimed_evaluation_counts: key
                .rounds()
                .iter()
                .map(|r| r.iter().map(|m| vec![m.width; m.points.len()]).collect())
                .collect(),
            batch_pow_bits: 0,
        };
        key.seed_pcs = seed_bytes(|ch| pcs_shape.domain_separator::<F, EF>().seed(ch));
        let fri_shape =
            FriShape::with_schedule(&fri, key.log_arities.clone(), key.log_max_height());
        key.seed_fri = seed_bytes(|ch| fri_shape.domain_separator::<F, EF>().seed(ch));
        assert!(
            p.commit_pow_bits == 0,
            "commit-phase grinding is not encoded"
        );
        key
    }

    /// The PCS claim: input rounds (main, quotient, preprocessed, permutation) and their matrices.
    pub fn rounds(&self) -> Vec<Vec<Mat>> {
        let lb = self.fri.log_blowup;
        let main = self
            .tables
            .iter()
            .enumerate()
            .map(|(i, t)| Mat {
                table: i,
                log_h: t.log_n + lb,
                width: t.main,
                points: if t.main_next {
                    vec![false, true]
                } else {
                    vec![false]
                },
            })
            .collect();
        let quotient = self
            .tables
            .iter()
            .enumerate()
            .flat_map(|(i, t)| {
                (0..t.chunks()).map(move |_| Mat {
                    table: i,
                    log_h: t.log_n + lb,
                    width: 5,
                    points: vec![false],
                })
            })
            .collect();
        let prep = self
            .prep_tables
            .iter()
            .map(|&i| {
                let t = &self.tables[i];
                Mat {
                    table: i,
                    log_h: t.log_n + lb,
                    width: t.prep,
                    points: if t.prep_next {
                        vec![false, true]
                    } else {
                        vec![false]
                    },
                }
            })
            .collect();
        let perm = self
            .tables
            .iter()
            .enumerate()
            .filter(|(_, t)| !t.buses.is_empty())
            .map(|(i, t)| Mat {
                table: i,
                log_h: t.log_n + lb,
                width: t.perm_width(),
                points: vec![false, true],
            })
            .collect();
        vec![main, quotient, prep, perm]
    }

    pub fn log_max_height(&self) -> usize {
        self.rounds()
            .iter()
            .flatten()
            .map(|m| m.log_h)
            .max()
            .unwrap()
    }

    pub fn lookup_tables(&self) -> Vec<usize> {
        (0..self.tables.len())
            .filter(|&i| !self.tables[i].buses.is_empty())
            .collect()
    }

    pub fn statement_len(&self) -> usize {
        self.tables[self.statement_table].num_public
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        let mut bytes = seal_core::hash::ROOT_KEY_HEADER.to_vec();
        bytes.extend(postcard::to_allocvec(self).expect("serialize key"));
        bytes
    }

    pub fn from_bytes(b: &[u8]) -> Result<Self, postcard::Error> {
        let payload = b
            .strip_prefix(seal_core::hash::ROOT_KEY_HEADER)
            .ok_or(postcard::Error::DeserializeBadEncoding)?;
        let (key, rest) = postcard::take_from_bytes(payload)?;
        if !rest.is_empty() {
            return Err(postcard::Error::DeserializeBadEncoding);
        }
        Ok(key)
    }
}
