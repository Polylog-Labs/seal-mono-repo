//! Full BLAKE3 compression for the recursive proof. Each operation still has
//! 56 input and 32 output limbs on Plonky3's witness bus. Spreading one
//! compression across 32 rows bounds the width of *every* Merkle opening.
//!
//! Rows 0..28 run the same seven rounds as the direct proof, starting from
//! arbitrary chaining words, counter, block length and flags. The input
//! rotates one word each row so two lookups and 32 bits suffice to check
//! all 28 words. Rows 28..32 finish the two halves of the output in turn.
//! Each of these rows sends eight limbs, including the high 256 bits.
//! All selectors, wire IDs and multiplicities come from the committed
//! preprocessing. Padding rows have no selectors or interactions.

use crate::cfg::{EF, F};
use p3_air::{Air, AirBuilder, BaseAir, WindowAccess, utils::pack_bits_le};
use p3_circuit::ops::{
    BLAKE3_INPUT_LIMBS, BLAKE3_INPUT_WORDS, BLAKE3_OUTPUT_LIMBS, Blake3CompressCircuitRow,
    Blake3CompressTrace, NpoTypeId,
};
use p3_circuit::tables::Traces;
use p3_circuit_prover::ConstraintProfile;
use p3_circuit_prover::air::blake3_air::BLAKE3_PREP_OP_WIDTH;
use p3_circuit_prover::batch_stark_prover::{
    AirVariant, BatchAir, BatchTableInstance, DynamicAirEntry, NonPrimitiveTableEntry,
    TablePacking, TableProver,
};
use p3_circuit_prover::common::{BuiltNpoTable, CircuitTableAir, NpoAirBuilder, NpoRelation};
use p3_commit::Pcs;
use p3_field::coset::TwoAdicMultiplicativeCoset;
use p3_field::{PrimeCharacteristicRing, extension::BinomialExtensionField};
use p3_lookup::{Count, InteractionBuilder};
use p3_matrix::dense::RowMajorMatrix;
use p3_uni_stark::StarkGenericConfig;
use seal_air::constraints::blake3::enforce_half_step;
use seal_air::trace::blake3::{
    A, B, C, D, IV, PERMUTE, STATE_SIZE, STEPS, bits, pair, write, write_half_step,
};

const SCHEDULE: usize = STATE_SIZE;
const WIRES: usize = SCHEDULE + 32;
const INPUT_BITS: usize = WIRES + BLAKE3_INPUT_LIMBS;
const WIDTH: usize = INPUT_BITS + 32;

// Disjoint uses of the schedule columns during the output steps.
const CV: usize = SCHEDULE;
const D_LIMBS: usize = CV + 16;
const LANES: usize = BLAKE3_OUTPUT_LIMBS / 4;
const START: usize = 0;
const HALF: usize = START + 1;
const FINISH: usize = HALF + 4;
const LAST: usize = FINISH + 3;
const WIRES_PREP: usize = LAST + 1;
const PREP_WIDTH: usize = WIRES_PREP + 2 * LANES;
const ROUNDS: usize = 28;
const _: () = assert!(ROUNDS == BLAKE3_INPUT_WORDS && ROUNDS + 4 == STEPS);

#[derive(Clone)]
struct CompressAir {
    calls: Vec<F>,
    height: usize,
}

impl CompressAir {
    fn new(calls: &[F], minimum: usize) -> Self {
        assert!(calls.len().is_multiple_of(BLAKE3_PREP_OP_WIDTH));
        let n = calls.len() / BLAKE3_PREP_OP_WIDTH;
        Self {
            calls: calls.to_vec(),
            height: (n * STEPS).max(minimum).next_power_of_two(),
        }
    }

    fn trace(&self, operations: &[Blake3CompressCircuitRow]) -> RowMajorMatrix<F> {
        assert_eq!(operations.len() * BLAKE3_PREP_OP_WIDTH, self.calls.len());
        let mut values = F::zero_vec(self.height * WIDTH);
        for (block, op) in values.chunks_exact_mut(STEPS * WIDTH).zip(operations) {
            write_compression(block, &op.input);
        }
        RowMajorMatrix::new(values, WIDTH)
    }
}

fn put(row: &mut [F], offset: usize, word: u32) {
    row[offset..][..2].copy_from_slice(&pair(word));
}

fn write_compression(block: &mut [F], input: &[u32; BLAKE3_INPUT_WORDS]) {
    let mut m = core::array::from_fn(|i| input[i]);
    let mut state = core::array::from_fn(|i| [input[16 + i], input[20 + i], IV[i], input[24 + i]]);
    for (t, row) in block.chunks_exact_mut(WIDTH).enumerate() {
        if t < ROUNDS {
            for (i, &word) in m.iter().enumerate() {
                put(row, SCHEDULE + 2 * i, word);
            }
            for i in 0..BLAKE3_INPUT_WORDS {
                put(row, WIRES + 2 * i, input[(t + i) % BLAKE3_INPUT_WORDS]);
            }
            bits(row, INPUT_BITS, input[t]);
            write_half_step(row, 0, &mut state, &mut m, t % 4);
            continue;
        }
        if t == ROUNDS {
            for (i, &word) in input.iter().enumerate().skip(4) {
                put(row, WIRES + 2 * i, word);
            }
        }
        for (i, &[a, b, c, d]) in state.iter().enumerate() {
            let cv = input[16 + i];
            let cv_hi = input[20 + i];
            if t < ROUNDS + 3 {
                put(row, CV + 2 * i, cv);
                put(row, CV + 8 + 2 * i, cv_hi);
            }
            let output = match t - ROUNDS {
                0 => {
                    write(row, 0, i, state[i]);
                    a ^ c
                }
                1 => {
                    bits(row, 32 * i, a);
                    bits(row, 128 + 32 * i, c);
                    put(row, D_LIMBS + 2 * i, d);
                    b ^ d
                }
                2 => {
                    bits(row, 32 * i, c);
                    bits(row, 128 + 32 * i, d);
                    c ^ cv
                }
                3 => {
                    bits(row, 32 * i, cv);
                    bits(row, 128 + 32 * i, cv_hi);
                    d ^ cv_hi
                }
                _ => unreachable!(),
            };
            put(row, WIRES + 2 * i, output);
        }
    }
}

impl BaseAir<F> for CompressAir {
    fn width(&self) -> usize {
        WIDTH
    }
    fn preprocessed_width(&self) -> usize {
        PREP_WIDTH
    }
    fn preprocessed_next_row_columns(&self) -> Vec<usize> {
        Vec::new()
    }

    fn preprocessed_trace(&self) -> Option<RowMajorMatrix<F>> {
        let mut values = F::zero_vec(self.height * PREP_WIDTH);
        for (chunk, call) in values
            .chunks_exact_mut(STEPS * PREP_WIDTH)
            .zip(self.calls.chunks_exact(BLAKE3_PREP_OP_WIDTH))
        {
            assert_eq!(call[0], F::ONE);
            chunk[START] = F::ONE;
            let (input, output) = call[1..].split_at(BLAKE3_INPUT_LIMBS);
            for (t, row) in chunk.chunks_exact_mut(PREP_WIDTH).enumerate() {
                if t < ROUNDS {
                    row[HALF + t % 4] = F::ONE;
                    if t + 1 == ROUNDS {
                        row[LAST] = F::ONE;
                    }
                    for j in 0..2 {
                        row[WIRES_PREP + 2 * j] = input[2 * t + j];
                        row[WIRES_PREP + 2 * j + 1] = F::NEG_ONE;
                    }
                } else {
                    let step = t - ROUNDS;
                    if step < 3 {
                        row[FINISH + step] = F::ONE;
                    }
                    row[WIRES_PREP..].copy_from_slice(&output[step * 2 * LANES..][..2 * LANES]);
                }
            }
        }
        Some(RowMajorMatrix::new(values, PREP_WIDTH))
    }
}

fn packed<AB: AirBuilder>(row: &[AB::Var], offset: usize) -> AB::Expr {
    pack_bits_le(row[offset..][..16].iter().copied())
}

fn xor<AB: AirBuilder>(a: &[AB::Var], b: &[AB::Var]) -> AB::Expr {
    pack_bits_le((0..16).map(|j| a[j].into().xor(&b[j].into())))
}

fn check_bits<AB: AirBuilder>(b: &mut AB, row: &[AB::Var], start: usize, count: usize) {
    for &v in &row[start..][..count] {
        b.assert_bool(v);
    }
}

impl<AB: AirBuilder<F = F> + InteractionBuilder> Air<AB> for CompressAir {
    fn eval(&self, b: &mut AB) {
        let main = b.main();
        let (l, n) = (main.current_slice(), main.next_slice());
        let prep = b.preprocessed().clone();
        let p = prep.current_slice();
        for i in 0..LANES {
            let idx = p[WIRES_PREP + 2 * i].into();
            let mult = p[WIRES_PREP + 2 * i + 1].into();
            let mut tuple = vec![idx, l[WIRES + i].into()];
            tuple.resize(6, AB::Expr::ZERO);
            b.push_interaction("WitnessChecks", tuple, Count::bounded(mult, 1));
        }
        let mut start = b.when(p[START]);
        for i in 0..32 {
            start.assert_eq(l[SCHEDULE + i], l[WIRES + i]);
        }
        check_bits(&mut start, l, B, 128);
        check_bits(&mut start, l, D, 128);
        for i in 0..8 {
            start.assert_eq(l[A + i], l[WIRES + 32 + i]);
            start.assert_eq(
                l[C + i],
                AB::Expr::from_u16((IV[i / 2] >> (16 * (i % 2))) as u16),
            );
            start.assert_eq(packed::<AB>(l, B + 16 * i), l[WIRES + 40 + i]);
            start.assert_eq(packed::<AB>(l, D + 16 * i), l[WIRES + 48 + i]);
        }

        let hold = p[HALF].into() + p[HALF + 1].into() + p[HALF + 2].into();
        let active = hold.clone() + p[HALF + 3].into();
        let mut op = b.when(active.clone());
        check_bits(&mut op, l, INPUT_BITS, 32);
        for i in 0..2 {
            op.assert_eq(packed::<AB>(l, INPUT_BITS + 16 * i), l[WIRES + i]);
        }
        for i in 0..BLAKE3_INPUT_LIMBS {
            let gate = if i < LANES {
                active.clone() - p[LAST].into()
            } else {
                active.clone()
            };
            b.when(gate)
                .assert_eq(n[WIRES + i], l[WIRES + (i + 2) % BLAKE3_INPUT_LIMBS]);
        }
        for i in 0..32 {
            b.when(hold.clone())
                .assert_eq(n[SCHEDULE + i], l[SCHEDULE + i]);
            b.when(p[HALF + 3].into() - p[LAST].into())
                .assert_eq(n[SCHEDULE + i], l[SCHEDULE + 2 * PERMUTE[i / 2] + i % 2]);
        }
        for step in 0..4 {
            for lane in 0..4 {
                enforce_half_step(&mut b.when(p[HALF + step]), l, n, 0, SCHEDULE, lane, step);
            }
        }

        let mut lo = b.when(p[FINISH]);
        check_bits(&mut lo, n, 0, 256);
        for i in 0..16 {
            lo.assert_eq(l[CV + i], l[WIRES + 32 + i]);
        }
        for i in 0..8 {
            let k = 16 * i;
            lo.assert_eq(packed::<AB>(n, k), l[A + i]);
            lo.assert_eq(packed::<AB>(n, 128 + k), l[C + i]);
            lo.assert_eq(packed::<AB>(l, D + k), n[D_LIMBS + i]);
            lo.assert_eq(l[WIRES + i], xor::<AB>(&n[k..], &n[128 + k..]));
            lo.assert_eq(n[WIRES + i], xor::<AB>(&l[B + k..], &l[D + k..]));
        }
        let mut bridge = b.when(p[FINISH + 1]);
        for i in 0..128 {
            bridge.assert_eq(l[128 + i], n[i]);
        }
        check_bits(&mut bridge, n, 128, 128);
        for i in 0..8 {
            bridge.assert_eq(l[D_LIMBS + i], packed::<AB>(n, 128 + 16 * i));
        }
        let mut hi = b.when(p[FINISH + 2]);
        check_bits(&mut hi, n, 0, 256);
        for i in 0..16 {
            let k = 16 * i;
            hi.assert_eq(l[CV + i], packed::<AB>(n, k));
            let out = if i < 8 { l } else { n };
            hi.assert_eq(out[WIRES + i % 8], xor::<AB>(&l[k..], &n[k..]));
        }
        let mut carry = b.when(p[FINISH].into() + p[FINISH + 1].into());
        for i in 0..16 {
            carry.assert_eq(l[CV + i], n[CV + i]);
        }
    }
}

impl<SC> BatchAir<SC> for CompressAir
where
    SC: StarkGenericConfig<Challenge = EF> + Send + Sync + 'static,
    SC::Pcs: Pcs<EF, SC::Challenger, Domain = TwoAdicMultiplicativeCoset<F>>,
{
}

/// Both sides of each prepared relation must select the 32-row layout.
/// Retain the original operation ID and its creator/read multiplicities.
#[derive(Clone, Copy, Debug)]
pub(crate) struct CompressionTable;

macro_rules! unsupported {
    ($name:ident, $ty:ty) => {
        fn $name(
            &self,
            _: &SC,
            _: &TablePacking,
            _: &Traces<$ty>,
        ) -> Option<BatchTableInstance<SC>> {
            None
        }
    };
}

impl<SC> TableProver<SC> for CompressionTable
where
    SC: StarkGenericConfig<Challenge = EF> + Send + Sync + 'static,
    SC::Pcs: Pcs<EF, SC::Challenger, Domain = TwoAdicMultiplicativeCoset<F>>,
{
    fn op_type(&self) -> NpoTypeId {
        NpoTypeId::blake3_compress()
    }

    unsupported!(batch_instance_d1, F);
    unsupported!(batch_instance_d2, BinomialExtensionField<F,2>);
    unsupported!(batch_instance_d4, BinomialExtensionField<F,4>);
    unsupported!(batch_instance_d6, BinomialExtensionField<F,6>);
    unsupported!(batch_instance_d8, BinomialExtensionField<F,8>);

    fn batch_instance_with_committed_preprocessed(
        &self,
        _: &SC,
        packing: &TablePacking,
        traces: &[(&NpoTypeId, &dyn core::any::Any)],
        committed: &[F],
        degree: u32,
    ) -> Option<BatchTableInstance<SC>> {
        let op_type = NpoTypeId::blake3_compress();
        let (_, t) = traces.iter().find(|(id, _)| **id == op_type)?;
        let operations = &t.downcast_ref::<Blake3CompressTrace>()?.operations;
        if degree != 5 || operations.is_empty() {
            return None;
        }
        let min = packing
            .npo_min_height(&op_type)
            .unwrap_or_else(|| packing.min_trace_height());
        let air = CompressAir::new(committed, min);
        let trace = air.trace(operations);
        Some(BatchTableInstance {
            op_type,
            air: DynamicAirEntry::new(Box::new(air)),
            trace,
            public_values: Vec::new(),
            rows: operations.len(),
            lanes: 1,
        })
    }

    fn batch_air_from_table_entry(
        &self,
        _: &SC,
        _: usize,
        degree: u32,
        _: &NonPrimitiveTableEntry<SC>,
    ) -> Result<DynamicAirEntry<SC>, String> {
        if degree != 5 {
            return Err("BLAKE3 recursion requires D5".into());
        }
        Ok(DynamicAirEntry::new(Box::new(CompressAir::new(&[], 1))))
    }

    fn air_with_committed_preprocessed(
        &self,
        calls: Vec<F>,
        min: usize,
        lanes: usize,
        degree: u32,
    ) -> Option<DynamicAirEntry<SC>> {
        (degree == 5 && lanes == 1)
            .then(|| DynamicAirEntry::new(Box::new(CompressAir::new(&calls, min))))
    }
}

impl<SC> NpoAirBuilder<SC, 5> for CompressionTable
where
    SC: StarkGenericConfig<Challenge = EF> + Send + Sync + 'static,
    SC::Pcs: Pcs<EF, SC::Challenger, Domain = TwoAdicMultiplicativeCoset<F>>,
{
    fn try_build(
        &self,
        id: &NpoTypeId,
        calls: &[F],
        min: usize,
        lanes: usize,
        _: ConstraintProfile,
    ) -> Option<(CircuitTableAir<SC, 5>, usize)> {
        if *id != NpoTypeId::blake3_compress()
            || lanes != 1
            || !calls.len().is_multiple_of(BLAKE3_PREP_OP_WIDTH)
        {
            return None;
        }
        let air = CompressAir::new(calls, min);
        let degree = air.height.ilog2() as usize;
        Some((
            CircuitTableAir::Dynamic(DynamicAirEntry::new(Box::new(air))),
            degree,
        ))
    }

    fn try_build_trusted(
        &self,
        id: &NpoTypeId,
        calls: &[F],
        min: usize,
        lanes: usize,
        profile: ConstraintProfile,
    ) -> Option<BuiltNpoTable<SC, 5>> {
        let (air, degree) = self.try_build(id, calls, min, lanes, profile)?;
        let relation = NpoRelation::new(
            id.clone(),
            calls.len() / BLAKE3_PREP_OP_WIDTH,
            1,
            AirVariant::Baseline,
            Vec::new(),
        );
        Some(BuiltNpoTable::new(air, degree, relation))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p3_circuit::ops::{blake3_compress, words_to_limbs};

    #[test]
    fn multirow_compressions_match_all_native_output_words() {
        let mut operations = Vec::new();
        let mut prep = Vec::new();
        for (i, (counter, len, flags)) in [
            (0u64, 64, 1),
            (1u64 << 37, 17, 10),
            (4, 64, 4),
            (0, 0, 11),
            (5, 32, 65),
        ]
        .into_iter()
        .enumerate()
        {
            let mut input = core::array::from_fn(|j| {
                0x9e37_79b9u32
                    .wrapping_mul((i * 28 + j + 1) as u32)
                    .rotate_left(j as u32)
            });
            input[24..].copy_from_slice(&[counter as u32, (counter >> 32) as u32, len, flags]);
            operations.push(Blake3CompressCircuitRow {
                input,
                input_wids: vec![],
                output_wids: vec![],
            });
            prep.push(F::ONE);
            prep.extend((0..BLAKE3_INPUT_LIMBS).map(F::from_usize));
            for j in 0..BLAKE3_OUTPUT_LIMBS {
                prep.push(F::from_usize(j + BLAKE3_INPUT_LIMBS));
                prep.push(F::from_usize(j % 3));
            }
        }
        let air = CompressAir::new(&prep, 1);
        let trace = air.trace(&operations);
        p3_air::check_constraints(&air, &trace, &[]);
        let preprocessing = air.preprocessed_trace().unwrap();
        for (i, op) in operations.iter().enumerate() {
            let input = words_to_limbs(&op.input);
            let output = words_to_limbs(&blake3_compress(&op.input));
            for t in 0..STEPS {
                let row = &trace.values[(i * STEPS + t) * WIDTH..];
                let p = &preprocessing.values[(i * STEPS + t) * PREP_WIDTH..];
                for j in 0..if t < ROUNDS { 2 } else { LANES } {
                    let (index, value, mult) = if t < ROUNDS {
                        let idx = 2 * t + j;
                        (idx, input[idx], F::NEG_ONE)
                    } else {
                        let idx = (t - ROUNDS) * LANES + j;
                        (
                            idx + BLAKE3_INPUT_LIMBS,
                            output[idx],
                            F::from_usize(idx % 3),
                        )
                    };
                    assert_eq!(row[WIRES + j], F::from_u16(value));
                    assert_eq!(p[WIRES_PREP + 2 * j], F::from_usize(index));
                    assert_eq!(p[WIRES_PREP + 2 * j + 1], mult);
                }
            }
        }
    }
}
