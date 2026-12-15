//! Check both uncompiled symbolic AIRs against the sparse row schedule in
//! Lean. Collect sums and constant multiples independently of the Solidity
//! compiler. Nonlinear products retain both operands, so equality implies
//! equality of polynomials even though this is not a full normal form.

use super::*;
use p3_uni_stark::{BaseEntry, BaseLeaf, SymbolicExpr, SymbolicExpression, SymbolicVariable};
use seal_air::constraints::poseidon::{FullRoundConstants, PartialRoundConstants};
use seal_core::{consolidate, evm::constraints, transact};
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;

type Expr = SymbolicExpression<F>;
type State = [Expr; W];

fn column(i: usize) -> Expr {
    SymbolicVariable::<F>::new(BaseEntry::Main { offset: 0 }, i).into()
}

fn dot(row: &Row, state: &State) -> Expr {
    (0..W).map(|j| Expr::from(row[j]) * state[j].clone()).sum()
}

fn mix(matrix: &Matrix, state: &State) -> State {
    from_fn(|i| dot(&matrix[i], state))
}

fn commit(gates: &mut Vec<Expr>, value: Expr) -> Expr {
    let post = column(W + gates.len());
    gates.push(value - post.clone());
    post
}

fn full_rounds(gates: &mut Vec<Expr>, mds: &Matrix, mut state: State, rounds: &[Row]) -> State {
    for constants in rounds {
        let cubes = from_fn(|i| (state[i].clone() + constants[i]).cube());
        state = mix(mds, &cubes).map(|value| commit(gates, value));
    }
    state
}

fn schedule(full: &FullRoundConstants, sparse: &PartialRoundConstants) -> Vec<Expr> {
    let mut gates = Vec::new();
    let mds = &full.dense_mds;
    let start = full_rounds(&mut gates, mds, from_fn(column), &full.initial);
    let shifted = from_fn(|i| start[i].clone() + sparse.first_round_constants[i]);
    let mut state = mix(&sparse.m_i, &shifted);
    for i in 0..PARTIAL {
        let y = commit(&mut gates, state[0].cube());
        state[0] = y + sparse.round_constants.get(i).copied().unwrap_or(F::ZERO);
        state = from_fn(|j| {
            if j == 0 {
                dot(&sparse.sparse_first_row[i], &state)
            } else {
                state[j].clone() + state[0].clone() * sparse.v[i][j - 1]
            }
        });
    }
    full_rounds(&mut gates, mds, state, &full.terminal);
    assert_eq!(gates.len(), NUM_CONSTRAINTS);
    gates
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Term {
    One,
    Column(usize),
    Product(Rc<Sum>, Rc<Sum>),
}

type Sum = BTreeMap<Term, F>;

fn combine(left: &Sum, scale: F, right: &Sum) -> Sum {
    let mut result = left.clone();
    for (term, value) in right {
        *result.entry(term.clone()).or_insert(F::ZERO) += scale * *value;
    }
    result.retain(|_, value| *value != F::ZERO);
    result
}

fn scalar(sum: &Sum) -> Option<F> {
    match sum.len() {
        0 => Some(F::ZERO),
        1 => sum.get(&Term::One).copied(),
        _ => None,
    }
}

// Every expression in this cache is owned by the two slices in compare
// until the entire comparison has finished, including shared subexpressions.
fn collect(expr: &Expr, seen: &mut HashMap<*const Expr, Rc<Sum>>) -> Rc<Sum> {
    let key = std::ptr::from_ref(expr);
    if let Some(sum) = seen.get(&key) {
        return sum.clone();
    }
    let sum = match expr {
        SymbolicExpr::Leaf(BaseLeaf::Constant(c)) if *c == F::ZERO => Sum::new(),
        SymbolicExpr::Leaf(BaseLeaf::Constant(c)) => Sum::from([(Term::One, *c)]),
        SymbolicExpr::Leaf(BaseLeaf::Variable(v)) => {
            assert_eq!(v.entry, BaseEntry::Main { offset: 0 });
            assert!(v.index < P1W);
            Sum::from([(Term::Column(v.index), F::ONE)])
        }
        SymbolicExpr::Leaf(other) => panic!("unexpected permutation operand {other:?}"),
        SymbolicExpr::Add { x, y, .. } => combine(&collect(x, seen), F::ONE, &collect(y, seen)),
        SymbolicExpr::Sub { x, y, .. } => combine(&collect(x, seen), F::NEG_ONE, &collect(y, seen)),
        SymbolicExpr::Neg { x, .. } => combine(&Sum::new(), F::NEG_ONE, &collect(x, seen)),
        SymbolicExpr::Mul { x, y, .. } => {
            let (a, b) = (collect(x, seen), collect(y, seen));
            if let Some(c) = scalar(&a) {
                combine(&Sum::new(), c, &b)
            } else if let Some(c) = scalar(&b) {
                combine(&Sum::new(), c, &a)
            } else {
                Sum::from([(Term::Product(a, b), F::ONE)])
            }
        }
    };
    let sum = Rc::new(sum);
    seen.insert(key, sum.clone());
    sum
}

fn compare(actual: &[Expr], expected: &[Expr]) -> Option<usize> {
    assert_eq!(expected.len(), NUM_CONSTRAINTS);
    let mut seen = HashMap::new();
    actual[..NUM_CONSTRAINTS]
        .iter()
        .zip(expected)
        .position(|(a, b)| collect(a, &mut seen) != collect(b, &mut seen))
}

#[test]
fn direct_airs_use_the_sparse_schedule() {
    let (full, sparse) = poseidon1_constants();
    let expected = schedule(&full, &sparse);
    let pay = constraints::transact_constraints(&transact::TransactAir::<2, 3>::new());
    let merge = constraints::consolidate_constraints(&consolidate::ConsolidateAir::<8, 1>::new());
    assert_eq!(compare(&pay, &expected), None);
    assert_eq!(compare(&merge, &expected), None);
}

#[test]
fn changed_first_offset_reaches_the_second_cube() {
    let (full, mut sparse) = poseidon1_constants();
    sparse.round_constants[0] += F::ONE;
    let pay = constraints::transact_constraints(&transact::TransactAir::<2, 3>::new());
    assert_eq!(
        compare(&pay, &schedule(&full, &sparse)),
        Some(COL_PARTIAL + 1 - W)
    );
}
