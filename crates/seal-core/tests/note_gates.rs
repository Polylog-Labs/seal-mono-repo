//! Check the emitted BLAKE3 statement gates independently of witness generation.
//! The pre-BLAKE3 Lean exporter describes a different AIR. This suite compares
//! symbolic gate and expression IDs on the same DAG the EVM generator reads.
#![cfg(feature = "prover")]

use p3_air::BaseAir;
use p3_field::PrimeCharacteristicRing;
use p3_uni_stark::{BaseEntry, SymbolicExpression, SymbolicVariable};
use seal_air::params::{ASSET_LIMBS, DIGEST, DOMAIN_LIMBS, SHARE_LIMBS};
use seal_air::trace::blake3::{LINK, OUT, STATE, STEPS};
use seal_core::evm::{constraints, program::Program};
use seal_core::{F, consolidate, transact};

type Expr = SymbolicExpression<F>;

fn var(entry: BaseEntry, col: usize) -> Expr {
    SymbolicVariable::<F>::new(entry, col).into()
}
fn local(col: usize) -> Expr {
    var(BaseEntry::Main { offset: 0 }, col)
}
fn next(col: usize) -> Expr {
    var(BaseEntry::Main { offset: 1 }, col)
}
fn selector(col: usize) -> Expr {
    var(BaseEntry::Periodic, col)
}
fn public(col: usize) -> Expr {
    var(BaseEntry::Public, col)
}

#[derive(Default)]
struct Expected(Vec<(&'static str, Expr)>);
impl Expected {
    fn add(&mut self, label: &'static str, gate: usize, body: Expr) {
        self.0.push((label, selector(gate) * body));
    }
    fn outputs(&mut self, gates: &[usize], offsets: &[usize]) {
        assert_eq!(gates.len(), offsets.len());
        for (&gate, &offset) in gates.iter().zip(offsets) {
            for j in 0..DIGEST {
                self.add("output digest", gate, local(OUT + j) - public(offset + j));
            }
        }
    }
    fn root(&mut self, gate: usize, dummy: usize, offset: usize) {
        for j in 0..DIGEST {
            self.add(
                "root",
                gate,
                (Expr::ONE - local(dummy)) * (local(OUT + j) - public(offset + j)),
            );
        }
    }
    fn shares(&mut self, gate: usize, r: usize) {
        for j in 0..SHARE_LIMBS {
            self.add("share", gate, local(DIGEST + 2 * j) - local(r + j));
            self.add("share high bits", gate, local(DIGEST + 2 * j + 1));
        }
    }
    fn position(&mut self, gate: usize, asset: usize) {
        for j in 0..ASSET_LIMBS {
            let i = DOMAIN_LIMBS + DIGEST + 2 * j;
            self.add(
                "position word",
                gate,
                local(i) + local(i + 1) * F::from_u32(65536) - local(asset + j),
            );
            for bit in 27..32 {
                self.add(
                    "position high bits",
                    gate,
                    local(STATE + 16 * (i - 16) + bit),
                );
            }
        }
        for j in 0..DIGEST {
            self.add(
                "first block to second block",
                gate,
                next(j) - local(OUT + j),
            );
        }
        for j in 30..32 {
            self.add("position padding", gate, local(j));
        }
    }
    fn check(self, mut constraints: Vec<Expr>) {
        let n = constraints.len();
        constraints.extend(self.0.iter().map(|(_, expr)| expr.clone()));
        let program = Program::compile(&constraints);
        let ids = program
            .groups
            .iter()
            .flat_map(|g| g.bodies.iter().map(|id| (&g.gate, id)))
            .collect::<Vec<_>>();
        assert_eq!(ids.len(), constraints.len());
        for ((label, _), id) in self.0.iter().zip(&ids[n..]) {
            assert!(ids[..n].contains(id), "missing {label} gate");
        }
    }
}

fn check_link_rows(columns: &[Vec<F>], hash: usize) {
    let link = &columns[hash + LINK];
    assert_eq!(link.len(), STEPS);
    for (i, v) in link.iter().enumerate() {
        assert_eq!(*v, F::from_bool(i + 1 == STEPS));
    }
    for col in &columns[..hash] {
        assert_eq!(col.len() % STEPS, 0);
        for block in col.chunks_exact(STEPS) {
            assert!(block[..STEPS - 1].iter().all(|x| *x == F::ZERO));
        }
    }
}

#[test]
fn transact_binds_both_halves_of_every_digest() {
    let a = transact::TransactAir::<2, 3>::new();
    let (s, pv) = (&a.layout.per, &a.layout.pv);
    check_link_rows(&a.periodic_columns(), s.len);
    let mut gates = Expected::default();
    gates.root(s.root, transact::D, pv.root);
    gates.position(s.cm1, transact::ASSET);
    gates.shares(s.sigma, transact::R);
    gates.outputs(&s.cmo, &pv.cm_out);
    for (i, &gate) in s.nf.iter().enumerate() {
        for j in 0..DIGEST {
            gates.add("nullifier", gate, local(OUT + j) - public(pv.nf[i] + j));
            gates.add(
                "nullifier key",
                gate,
                local(DIGEST + j) - local(transact::C + j),
            );
        }
    }
    gates.check(constraints::transact_constraints(&a));
}

#[test]
fn consolidate_binds_both_halves_of_every_digest() {
    let a = consolidate::ConsolidateAir::<8, 1>::new();
    let (s, pv) = (&a.layout.per, &a.layout.pv);
    check_link_rows(&a.periodic_columns(), s.len);
    let mut gates = Expected::default();
    gates.root(s.root, consolidate::D, pv.root);
    gates.position(s.cm1, consolidate::ASSET);
    gates.shares(s.cm, consolidate::R);
    gates.outputs(&s.cmo, &pv.cm_out);
    for j in 0..DIGEST {
        let selected = s
            .alpha
            .iter()
            .zip(&pv.nf)
            .fold(Expr::ZERO, |sum, (&alpha, &offset)| {
                sum + selector(alpha) * public(offset + j)
            });
        gates.add("selected nullifier", s.nf, local(OUT + j) - selected);
        gates.add("nullifier key", s.nk, next(DIGEST + j) - local(OUT + j));
        gates.add(
            "nullifier commitment",
            s.nk,
            next(j) - local(consolidate::R + j),
        );
    }
    gates.check(constraints::consolidate_constraints(&a));
}
