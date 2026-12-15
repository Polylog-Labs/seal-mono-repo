//! Check the amount rows consumed by Lean against the deployed AIRs' actual
//! periodic columns, including the short columns repeated by ConsolidateAir.
use p3_field::{PrimeCharacteristicRing, PrimeField32};
use seal_air::F;
use seal_air::consolidate::{self, ConsolidateAir};
use seal_air::params::{LIMB_BITS, SHARE_LIMBS};
use seal_air::trace::blake3::{STEPS, expand};
use seal_air::transact::{self, TransactAir};

struct Layout {
    name: &'static str,
    inputs: Vec<(usize, usize)>,
    outputs: Vec<(usize, usize)>,
    carry_row: usize,
    carry_offset: u32,
    public_range: Option<usize>,
}

fn at(column: &[F], row: usize) -> F {
    column[row % column.len()]
}

// Lean counts logical rows. A statement transition occurs only on the last
// physical row of each BLAKE3 hash, with the other rows holding its registers.
fn check_expansion(columns: &[Vec<F>]) {
    let expanded = expand(columns.to_vec());
    for (short, full) in columns.iter().zip(&expanded) {
        assert_eq!(full.len(), STEPS * short.len());
        for (value, block) in short.iter().zip(full.chunks_exact(STEPS)) {
            assert!(block[..STEPS - 1].iter().all(|&x| x == F::ZERO));
            assert_eq!(*value, block[STEPS - 1]);
        }
    }
}

impl Layout {
    fn check(&self, rows: usize, sigma: impl Fn(usize) -> F, cons: &[F], range: &[F], keep: &[F]) {
        assert!(self.carry_row + 1 < rows);
        for row in 0..rows {
            let inputs = self.inputs.iter().filter(|(cm, _)| *cm == row).count();
            let outputs = self.outputs.iter().filter(|(cm, _)| *cm == row).count();
            assert!(inputs + outputs <= 1);
            assert_eq!(sigma(row), F::from_usize(inputs) - F::from_usize(outputs));
            assert_eq!(at(cons, row), F::from_bool(row == self.carry_row));
        }
        for &(cm, _) in self.inputs.iter().chain(&self.outputs) {
            assert!(cm < self.carry_row);
        }
        let payout = self.public_range.map(|start| (self.carry_row, start));
        for &(cm, start) in self.inputs.iter().chain(&self.outputs).chain(payout.iter()) {
            assert!(start + SHARE_LIMBS <= self.carry_row);
            for row in start..start + SHARE_LIMBS {
                assert_eq!(at(range, row), F::ONE, "missing range gate at {row}");
            }
            let held = if cm <= start {
                cm..start
            } else {
                assert!(start + SHARE_LIMBS <= cm);
                start + SHARE_LIMBS..cm
            };
            for row in held {
                assert_eq!(at(keep, row), F::ONE, "missing keep gate at {row}");
            }
        }
    }

    fn declaration(&self) -> String {
        let payout = self
            .public_range
            .map_or_else(|| "none".to_owned(), |row| format!("some {row}"));
        format!(
            "def {} : AmountLayout where\n  inputs := {:?}\n  outputs := {:?}\n  carryRow := {}\n  carryOffset := {}\n  publicRange := {payout}\n",
            self.name, self.inputs, self.outputs, self.carry_row, self.carry_offset
        )
    }
}

#[test]
fn deployed_amount_rows_match_the_lean_model() {
    assert_eq!((F::ORDER_U32, SHARE_LIMBS, LIMB_BITS), (2130706433, 8, 16));
    assert_eq!((transact::CARRY_BITS, consolidate::CARRY_BITS), (3, 3));
    let tx = transact::Layout::new(2, 3);
    let tc = tx.periodic_columns();
    check_expansion(&tc);
    let tp = &tx.per;
    let direct = Layout {
        name: "transact",
        inputs: tx.inputs.iter().map(|row| (row.cm, row.range)).collect(),
        outputs: tx.outputs.iter().map(|row| (row.cm, row.range)).collect(),
        carry_row: tx.cons,
        carry_offset: TransactAir::<2, 3>::CARRY_OFFSET,
        public_range: Some(tx.pub_range),
    };
    direct.check(
        tx.rows / STEPS,
        |i| at(&tc[tp.sigma], i),
        &tc[tp.cons],
        &tc[tp.range],
        &tc[tp.keep_r],
    );

    let c = consolidate::Layout::new(8, 1);
    let cc = c.periodic_columns();
    check_expansion(&cc);
    let cp = &c.per;
    let positions = |count, cm, range| {
        (0..count)
            .map(|b| {
                (
                    consolidate::Layout::at(b, cm),
                    consolidate::Layout::at(b, range),
                )
            })
            .collect()
    };
    let merged = Layout {
        name: "consolidate",
        inputs: positions(c.n_in, consolidate::row::IN_CM, consolidate::row::IN_RANGE),
        outputs: positions(
            c.n_out,
            consolidate::row::OUT_CM,
            consolidate::row::OUT_RANGE,
        ),
        carry_row: c.cons,
        carry_offset: ConsolidateAir::<8, 1>::CARRY_OFFSET,
        public_range: None,
    };
    merged.check(
        c.rows / STEPS,
        |i| at(&cc[cp.cmi], i) - cp.cmo.iter().map(|&j| at(&cc[j], i)).sum::<F>(),
        &cc[cp.cons],
        &cc[cp.range],
        &cc[cp.keep_r],
    );

    let source = include_str!("../../../formal-verification/hash-based/SealPool/ShareLayouts.lean");
    let (_, declarations) = source.split_once("-- Deployed schedules\n").unwrap();
    assert_eq!(
        declarations,
        format!(
            "{}\n{}\nend SealPool.ShareRows\n",
            direct.declaration(),
            merged.declaration()
        )
    );
}
