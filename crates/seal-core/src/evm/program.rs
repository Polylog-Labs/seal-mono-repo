//! Straight-line compilation of an AIR's non-Poseidon constraints for the direct verifiers'
//! constraint stage (`verifier_sol`, docs/SPEC.md §0.9), with the Rust evaluator that mirrors
//! the generated code.
//!
//! The root verifier's constraint programs (`seal_agg::evm::compile`) share only the linear
//! collapsing below; they compile a recursion circuit's node list (not `SymbolicExpression`s)
//! to interpreter instructions in a data blob, with register-allocated slots, because the root
//! AIRs' constraints do not fit EIP-170 as straight-line code. The two stay separate.
//!
//! * Expressions are hash-consed into a DAG of [`Node`]s. Sums, differences, negations and
//!   products by constants collapse into one linear node `Σ c_k·x_k + c` ([`Node::Lin`]), so
//!   equal subexpressions (`1 − d`, `x − y`) are shared whatever their pointers were.
//! * Every constraint is `gate · body`, the gate being the product of the selectors (periodic
//!   columns, `is_first`, `is_last`, `is_transition`) multiplied in at the top. Consecutive
//!   constraints with the same gate form a group, folded as
//!   `G = Horner_α(bodies)`, `acc ← acc·α^m + gate·G` (m bodies), which multiplies by each
//!   gate once per group instead of once per constraint. This equals the plain Horner fold
//!   `acc ← acc·α + c_i` over the constraints in emission order.
//! * Nodes with several uses are evaluated once into a temporary slot.

use std::collections::HashMap;

use p3_field::{Field, PrimeCharacteristicRing, PrimeField32};
use p3_uni_stark::{BaseEntry, BaseLeaf, SymbolicExpr, SymbolicExpression};

use crate::{EF, F};

/// An input of the program, read from the verifier's memory.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Leaf {
    /// Trace column at ζ.
    Loc(usize),
    /// Trace column at ζ·g.
    Nxt(usize),
    /// Periodic column at ζ.
    Per(usize),
    /// Public value (base field).
    Pub(usize),
    First,
    Last,
    Trans,
}

impl Leaf {
    fn is_selector(self) -> bool {
        matches!(self, Leaf::Per(_) | Leaf::First | Leaf::Last | Leaf::Trans)
    }
}

pub type Id = usize;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Node {
    Leaf(Leaf),
    Const(u32),
    /// `Σ c_k·x_k + c` (canonical coefficients, terms sorted by id, at least one term).
    Lin(Vec<(Id, u32)>, u32),
    /// `x·y`, x ≤ y.
    Mul(Id, Id),
}

/// A group of consecutive constraints sharing one gate.
#[derive(Clone, Debug)]
pub struct Group {
    /// Selector leaves multiplied into every constraint of the group (sorted; may be empty).
    pub gate: Vec<Id>,
    pub bodies: Vec<Id>,
}

#[derive(Clone, Debug)]
pub struct Program {
    pub nodes: Vec<Node>,
    /// Nodes that are in the base field (public values, constants and expressions of them).
    pub base: Vec<bool>,
    /// Uses of each node (by other nodes, bodies and gates).
    pub uses: Vec<usize>,
    pub groups: Vec<Group>,
    /// Constraints compiled (the caller folds the ones before them).
    pub num_constraints: usize,
}

#[derive(Default)]
struct Builder {
    nodes: Vec<Node>,
    index: HashMap<Node, Id>,
    memo: HashMap<usize, Lin>,
}

/// A linear form under construction: (node, coefficient) and a constant.
#[derive(Clone, Debug, Default)]
struct Lin {
    terms: Vec<(Id, F)>,
    c: F,
}

impl Lin {
    fn of(id: Id) -> Self {
        Self {
            terms: vec![(id, F::ONE)],
            c: F::ZERO,
        }
    }
    fn constant(c: F) -> Self {
        Self {
            terms: Vec::new(),
            c,
        }
    }
    fn scale(&self, k: F) -> Self {
        Self {
            terms: self.terms.iter().map(|&(i, c)| (i, c * k)).collect(),
            c: self.c * k,
        }
    }
    fn add(&self, o: &Self) -> Self {
        let mut m: Vec<(Id, F)> = self.terms.clone();
        for &(i, c) in &o.terms {
            match m.iter_mut().find(|(j, _)| *j == i) {
                Some(t) => t.1 += c,
                None => m.push((i, c)),
            }
        }
        m.retain(|(_, c)| !c.is_zero());
        m.sort_by_key(|t| t.0);
        Self {
            terms: m,
            c: self.c + o.c,
        }
    }
    fn as_const(&self) -> Option<F> {
        self.terms.is_empty().then_some(self.c)
    }
}

impl Builder {
    fn intern(&mut self, n: Node) -> Id {
        if let Some(&i) = self.index.get(&n) {
            return i;
        }
        self.nodes.push(n.clone());
        self.index.insert(n, self.nodes.len() - 1);
        self.nodes.len() - 1
    }

    fn leaf(&mut self, l: Leaf) -> Id {
        self.intern(Node::Leaf(l))
    }

    /// The node of a linear form (a lone term with coefficient 1 is that term's node).
    fn node(&mut self, l: &Lin) -> Id {
        if l.terms.is_empty() {
            return self.intern(Node::Const(l.c.as_canonical_u32()));
        }
        if l.terms.len() == 1 && l.terms[0].1 == F::ONE && l.c.is_zero() {
            return l.terms[0].0;
        }
        let terms = l
            .terms
            .iter()
            .map(|&(i, c)| (i, c.as_canonical_u32()))
            .collect();
        self.intern(Node::Lin(terms, l.c.as_canonical_u32()))
    }

    fn lin(&mut self, e: &SymbolicExpression<F>) -> Lin {
        let key = e as *const _ as usize;
        if let Some(l) = self.memo.get(&key) {
            return l.clone();
        }
        let l = match e {
            SymbolicExpr::Leaf(BaseLeaf::Variable(v)) => {
                let leaf = match v.entry {
                    BaseEntry::Main { offset: 0 } => Leaf::Loc(v.index),
                    BaseEntry::Main { offset: 1 } => Leaf::Nxt(v.index),
                    BaseEntry::Periodic => Leaf::Per(v.index),
                    BaseEntry::Public => Leaf::Pub(v.index),
                    ref other => panic!("unsupported entry {other:?}"),
                };
                Lin::of(self.leaf(leaf))
            }
            SymbolicExpr::Leaf(BaseLeaf::IsFirstRow) => Lin::of(self.leaf(Leaf::First)),
            SymbolicExpr::Leaf(BaseLeaf::IsLastRow) => Lin::of(self.leaf(Leaf::Last)),
            SymbolicExpr::Leaf(BaseLeaf::IsTransition) => Lin::of(self.leaf(Leaf::Trans)),
            SymbolicExpr::Leaf(BaseLeaf::Constant(c)) => Lin::constant(*c),
            SymbolicExpr::Add { x, y, .. } => {
                let (a, b) = (self.lin(x), self.lin(y));
                a.add(&b)
            }
            SymbolicExpr::Sub { x, y, .. } => {
                let (a, b) = (self.lin(x), self.lin(y));
                a.add(&b.scale(F::NEG_ONE))
            }
            SymbolicExpr::Neg { x, .. } => self.lin(x).scale(F::NEG_ONE),
            SymbolicExpr::Mul { x, y, .. } => {
                let (a, b) = (self.lin(x), self.lin(y));
                match (a.as_const(), b.as_const()) {
                    (Some(k), _) => b.scale(k),
                    (_, Some(k)) => a.scale(k),
                    _ => {
                        let (i, j) = (self.node(&a), self.node(&b));
                        Lin::of(self.intern(Node::Mul(i.min(j), i.max(j))))
                    }
                }
            }
        };
        self.memo.insert(key, l.clone());
        l
    }

    /// Splits `gate · body`: peels selector factors off the top of the product.
    fn split(&mut self, e: &SymbolicExpression<F>, gate: &mut Vec<Id>) -> Id {
        if let SymbolicExpr::Mul { x, y, .. } = e {
            for (s, rest) in [(x, y), (y, x)] {
                let l = self.lin(s);
                if l.terms.len() == 1
                    && l.terms[0].1 == F::ONE
                    && l.c.is_zero()
                    && let Node::Leaf(leaf) = self.nodes[l.terms[0].0]
                    && leaf.is_selector()
                {
                    gate.push(l.terms[0].0);
                    return self.split(rest, gate);
                }
            }
        }
        let l = self.lin(e);
        self.node(&l)
    }
}

impl Program {
    /// Compiles `constraints` (in emission order).
    pub fn compile(constraints: &[SymbolicExpression<F>]) -> Self {
        let mut b = Builder::default();
        let mut groups: Vec<Group> = Vec::new();
        for c in constraints {
            let mut gate = Vec::new();
            let body = b.split(c, &mut gate);
            gate.sort_unstable();
            match groups.last_mut() {
                Some(g) if g.gate == gate => g.bodies.push(body),
                _ => groups.push(Group {
                    gate,
                    bodies: vec![body],
                }),
            }
        }
        let nodes = b.nodes;
        let mut base = vec![false; nodes.len()];
        let mut uses = vec![0usize; nodes.len()];
        for (i, n) in nodes.iter().enumerate() {
            base[i] = match n {
                Node::Leaf(Leaf::Pub(_)) | Node::Const(_) => true,
                Node::Leaf(_) => false,
                Node::Lin(t, _) => t.iter().all(|&(k, _)| base[k]),
                Node::Mul(x, y) => base[*x] && base[*y],
            };
            match n {
                Node::Lin(t, _) => t.iter().for_each(|&(k, _)| uses[k] += 1),
                Node::Mul(x, y) => {
                    uses[*x] += 1;
                    uses[*y] += 1;
                }
                _ => {}
            }
        }
        for g in &groups {
            g.gate.iter().chain(&g.bodies).for_each(|&k| uses[k] += 1);
        }
        Self {
            nodes,
            base,
            uses,
            groups,
            num_constraints: constraints.len(),
        }
    }

    /// Distinct group sizes (pinned by the tests).
    #[cfg(test)]
    pub fn group_sizes(&self) -> Vec<usize> {
        let mut m: Vec<usize> = self.groups.iter().map(|g| g.bodies.len()).collect();
        m.sort_unstable();
        m.dedup();
        m
    }

    /// Trace columns read at ζ·g.
    pub fn next_columns(&self) -> Vec<usize> {
        let mut c: Vec<usize> = self
            .nodes
            .iter()
            .filter_map(|n| match n {
                Node::Leaf(Leaf::Nxt(i)) => Some(*i),
                _ => None,
            })
            .collect();
        c.sort_unstable();
        c
    }

    /// Evaluates every node over the extension field.
    pub fn eval_nodes(&self, env: &Inputs) -> Vec<EF> {
        let mut v: Vec<EF> = Vec::with_capacity(self.nodes.len());
        for n in &self.nodes {
            let x = match n {
                Node::Leaf(l) => env.leaf(*l),
                Node::Const(c) => EF::from(F::from_u32(*c)),
                Node::Lin(t, c) => {
                    t.iter().map(|&(k, a)| v[k] * F::from_u32(a)).sum::<EF>() + F::from_u32(*c)
                }
                Node::Mul(x, y) => v[*x] * v[*y],
            };
            v.push(x);
        }
        v
    }

    /// Continues the Horner fold `acc` over the compiled constraints, group by group, exactly
    /// as the generated Solidity does.
    pub fn fold(&self, env: &Inputs, alpha: EF, acc: EF) -> EF {
        let v = self.eval_nodes(env);
        let mut acc = acc;
        for g in &self.groups {
            let mut h = EF::ZERO;
            for &b in &g.bodies {
                h = h * alpha + v[b];
            }
            let gate: EF = g.gate.iter().map(|&k| v[k]).product();
            acc = acc * alpha.exp_u64(g.bodies.len() as u64) + gate * h;
        }
        acc
    }
}

/// Values of the program's leaves at the out-of-domain point.
pub struct Inputs<'a> {
    pub local: &'a [EF],
    pub next: &'a [EF],
    pub periodic: &'a [EF],
    pub public: &'a [F],
    pub is_first: EF,
    pub is_last: EF,
    pub is_transition: EF,
}

impl Inputs<'_> {
    fn leaf(&self, l: Leaf) -> EF {
        match l {
            Leaf::Loc(i) => self.local[i],
            Leaf::Nxt(i) => self.next[i],
            Leaf::Per(i) => self.periodic[i],
            Leaf::Pub(i) => EF::from(self.public[i]),
            Leaf::First => self.is_first,
            Leaf::Last => self.is_last,
            Leaf::Trans => self.is_transition,
        }
    }
}
