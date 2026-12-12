//! Out-of-domain constraint check from the AIR's symbolic constraints: the same expression DAG
//! the Solidity generator compiles, evaluated here over the extension field.

use std::collections::HashMap;

use p3_air::AirLayout;
use p3_field::{Field, PrimeCharacteristicRing, TwoAdicField};
use p3_uni_stark::{BaseEntry, BaseLeaf, SymbolicExpression, get_symbolic_constraints};

use crate::consolidate::ConsolidateAir;
use crate::transact::TransactAir;
use crate::{EF, F};

/// The 426 symbolic constraints of `TransactAir<2, 3>`, in emission order.
pub fn transact_constraints(air: &TransactAir<2, 3>) -> Vec<SymbolicExpression<F>> {
    get_symbolic_constraints(air, AirLayout::from_air(air))
}

/// The 394 symbolic constraints of `ConsolidateAir<8, 1>`, in emission order.
pub fn consolidate_constraints(air: &ConsolidateAir<8, 1>) -> Vec<SymbolicExpression<F>> {
    get_symbolic_constraints(air, AirLayout::from_air(air))
}

/// Values the constraints read at the out-of-domain point.
pub struct Env<'a> {
    pub local: &'a [EF],
    pub next: &'a [EF],
    pub periodic: &'a [EF],
    pub public: &'a [F],
    pub is_first: EF,
    pub is_last: EF,
    pub is_transition: EF,
}

fn eval(e: &SymbolicExpression<F>, env: &Env, memo: &mut HashMap<usize, EF>) -> EF {
    let key = e as *const _ as usize;
    if let Some(v) = memo.get(&key) {
        return *v;
    }
    use p3_uni_stark::SymbolicExpr as S;
    let v = match e {
        S::Leaf(BaseLeaf::Variable(v)) => match v.entry {
            BaseEntry::Main { offset: 0 } => env.local[v.index],
            BaseEntry::Main { offset: 1 } => env.next[v.index],
            BaseEntry::Periodic => env.periodic[v.index],
            BaseEntry::Public => EF::from(env.public[v.index]),
            ref other => panic!("unsupported entry {other:?}"),
        },
        S::Leaf(BaseLeaf::IsFirstRow) => env.is_first,
        S::Leaf(BaseLeaf::IsLastRow) => env.is_last,
        S::Leaf(BaseLeaf::IsTransition) => env.is_transition,
        S::Leaf(BaseLeaf::Constant(c)) => EF::from(*c),
        S::Add { x, y, .. } => eval(x, env, memo) + eval(y, env, memo),
        S::Sub { x, y, .. } => eval(x, env, memo) - eval(y, env, memo),
        S::Neg { x, .. } => -eval(x, env, memo),
        S::Mul { x, y, .. } => eval(x, env, memo) * eval(y, env, memo),
    };
    memo.insert(key, v);
    v
}

/// Horner fold of the constraints in emission order: acc = acc·alpha + c.
pub fn fold(constraints: &[SymbolicExpression<F>], env: &Env, alpha: EF) -> EF {
    let mut memo = HashMap::new();
    constraints
        .iter()
        .fold(EF::ZERO, |acc, c| acc * alpha + eval(c, env, &mut memo))
}

/// Periodic columns (period = trace height n) at `z`, by Lagrange interpolation over the
/// subgroup of size n: p(z) = (z^n - 1)/n · Σ_i v_i ω^i / (z - ω^i).
pub fn periodic_at(columns: &[Vec<F>], log_n: usize, z: EF) -> Vec<EF> {
    let n = 1usize << log_n;
    let w = F::two_adic_generator(log_n);
    let zh = z.exp_power_of_2(log_n) - EF::ONE;
    let scale = zh * EF::from(F::from_usize(n).inverse());
    let mut weights = Vec::with_capacity(n);
    let mut wi = F::ONE;
    for _ in 0..n {
        weights.push(EF::from(wi) * (z - EF::from(wi)).inverse());
        wi *= w;
    }
    columns
        .iter()
        .map(|col| {
            assert_eq!(col.len(), n);
            let s: EF = col
                .iter()
                .zip(&weights)
                .filter(|(v, _)| !v.is_zero())
                .map(|(v, l)| *l * *v)
                .sum();
            s * scale
        })
        .collect()
}
