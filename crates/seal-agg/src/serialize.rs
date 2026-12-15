//! Field serialization for the BLAKE3 transcript and Merkle leaves.
//!
//! The wire format is the little-endian Montgomery word of a KoalaBear
//! value. A single operation produces its low and high 16-bit limbs.
//! All three wires use the same D5 WitnessChecks bus as the compression
//! table. The operation also constrains the four high coefficients to zero.
use crate::cfg::{EF, F};
use p3_air::{Air, AirBuilder, BaseAir, WindowAccess, utils::pack_bits_le};
use p3_circuit::ops::{
    ExecutionContext, NonPrimitiveExecutor, NonPrimitivePreprocessedMap, NpoConfig, NpoTypeId,
    OpStateMap,
};
use p3_circuit::tables::{NonPrimitiveTrace, TraceGeneratorFn, Traces};
use p3_circuit::{
    CircuitBuilderError, CircuitError, ExprId, NonPrimitiveOperationData, NpoCircuitPlugin,
    NpoLoweringContext, Op, PreprocessedColumns, PreprocessedWriter, WitnessId,
};
use p3_circuit_prover::ConstraintProfile;
use p3_circuit_prover::batch_stark_prover::{
    AirVariant, BatchAir, BatchTableInstance, DynamicAirEntry, NonPrimitiveTableEntry,
    TablePacking, TableProver,
};
use p3_circuit_prover::common::{
    BuiltNpoTable, CircuitTableAir, NpoAirBuilder, NpoPreprocessor, NpoRelation,
};
use p3_commit::Pcs;
use p3_field::coset::TwoAdicMultiplicativeCoset;
use p3_field::{
    ExtensionField, PrimeCharacteristicRing, PrimeField32, RawDataSerializable,
    extension::BinomialExtensionField,
};
use p3_lookup::{Count, InteractionBuilder};
use p3_matrix::dense::RowMajorMatrix;
use p3_uni_stark::StarkGenericConfig;
use std::any::Any;

use p3_recursion::pcs::fri::blake3::serialization_op as id;

#[derive(Debug, Clone, Copy)]
pub(crate) struct SerializeTable;

#[derive(Clone, Debug)]
struct SerializeExecutor(NpoTypeId);

#[derive(Clone, Debug, Default)]
struct Values(Vec<F>);

impl NonPrimitiveTrace<EF> for Values {
    fn op_type(&self) -> NpoTypeId {
        id()
    }
    fn rows(&self) -> usize {
        self.0.len()
    }
    fn as_any(&self) -> &dyn Any {
        self
    }
    fn boxed_clone(&self) -> Box<dyn NonPrimitiveTrace<EF>> {
        Box::new(self.clone())
    }
}

fn trace_generator(
    states: &OpStateMap,
) -> Result<Option<Box<dyn NonPrimitiveTrace<EF>>>, CircuitError> {
    let Some(values) = states.get(&id()).and_then(|s| s.downcast_ref::<Values>()) else {
        return Ok(None);
    };
    Ok(Some(values.boxed_clone()))
}

impl NpoCircuitPlugin<EF> for SerializeTable {
    fn type_id(&self) -> NpoTypeId {
        id()
    }

    fn lower(
        &self,
        data: &NonPrimitiveOperationData<EF>,
        outputs: &[(u32, ExprId)],
        ctx: &mut NpoLoweringContext<'_, EF>,
    ) -> Result<Op<EF>, CircuitBuilderError> {
        if data.params.is_some()
            || data.input_exprs.len() != 1
            || data.input_exprs[0].len() != 1
            || outputs.len() != 2
            || !matches!((outputs[0].0, outputs[1].0), (0, 1) | (1, 0))
        {
            return Err(CircuitBuilderError::InvalidNonPrimitiveOpConfiguration {
                op: data.op_type.clone(),
            });
        }
        let input =
            ctx.resolve_witness_id(data.input_exprs[0][0], || "field serialization".to_string())?;
        let mut outputs = outputs.to_vec();
        outputs.sort_unstable_by_key(|v| v.0);
        let out = outputs
            .into_iter()
            .map(|(_, v)| ctx.ensure_witness_id(v))
            .collect();
        Ok(Op::NonPrimitiveOpWithExecutor {
            inputs: vec![vec![input]],
            outputs: vec![out],
            executor: Box::new(SerializeExecutor(id())),
            op_id: data.op_id,
        })
    }
    fn trace_generator(&self) -> TraceGeneratorFn<EF> {
        trace_generator
    }
    fn config(&self) -> NpoConfig {
        NpoConfig::new(*self)
    }
}

fn word(value: F) -> u32 {
    u32::from_le_bytes(value.into_bytes())
}

impl NonPrimitiveExecutor<EF> for SerializeExecutor {
    fn op_type(&self) -> &NpoTypeId {
        &self.0
    }
    fn boxed(&self) -> Box<dyn NonPrimitiveExecutor<EF>> {
        Box::new(self.clone())
    }
    fn num_exposed_outputs(&self) -> Option<usize> {
        Some(1)
    }
    fn execute(
        &self,
        inputs: &[Vec<WitnessId>],
        outputs: &[Vec<WitnessId>],
        ctx: &mut ExecutionContext<'_, EF>,
    ) -> Result<(), CircuitError> {
        let wire = inputs[0][0];
        let value = ctx.get_witness(wire)?;
        let base = value
            .as_base()
            .ok_or_else(|| CircuitError::InvalidNonPrimitiveOpInput {
                op: self.0.clone(),
                witness_id: wire,
                expected: "a KoalaBear scalar",
                got: value.to_string(),
            })?;
        let w = word(base);
        for j in 0..2 {
            ctx.set_witness(outputs[0][j], EF::from_u16((w >> (16 * j)) as u16))?;
        }
        ctx.get_op_state_mut::<Values>(&self.0).0.push(base);
        Ok(())
    }
    fn preprocess(
        &self,
        inputs: &[Vec<WitnessId>],
        outputs: &[Vec<WitnessId>],
        prep: &mut dyn PreprocessedWriter<EF>,
    ) -> Result<(), CircuitError> {
        prep.register_non_primitive_witness_reads(&self.0, &inputs[0])?;
        prep.register_non_primitive_output_index(&self.0, &outputs[0]);
        Ok(())
    }
}

// Committed preprocessing per word: input index, then (output index,
// creator's read count or duplicate marker) for each of the two limbs.
const CALL: usize = 5;
impl NpoPreprocessor<F> for SerializeTable {
    fn preprocess(
        &self,
        _: &dyn Any,
        prep: &mut dyn Any,
    ) -> Result<NonPrimitivePreprocessedMap<F>, CircuitError> {
        let mut map = NonPrimitivePreprocessedMap::new();
        let Some(prep) = prep.downcast_ref::<PreprocessedColumns<EF, 5>>() else {
            return Ok(map);
        };
        let key = id();
        let Some(indices) = prep.non_primitive.get(&key) else {
            return Ok(map);
        };
        let invalid = CircuitError::InvalidPreprocessedValues;
        let roles = prep
            .npo_output_is_creator
            .get(&key)
            .ok_or(CircuitError::InvalidPreprocessedValues)?;
        if !indices.len().is_multiple_of(3) || roles.len() != 2 * (indices.len() / 3) {
            return Err(invalid);
        }
        let mut calls = Vec::with_capacity(CALL * (indices.len() / 3));
        let mut creators = roles.iter();
        for row in indices.chunks_exact(3) {
            calls.push(
                row[0]
                    .as_base()
                    .ok_or(CircuitError::InvalidPreprocessedValues)?,
            );
            for ext in &row[1..] {
                let index: F = ext
                    .as_base()
                    .ok_or(CircuitError::InvalidPreprocessedValues)?;
                let wire = index.as_canonical_u32() as usize / 5;
                let count = if *creators.next().unwrap() {
                    F::from_u32(prep.ext_reads.get(wire).copied().unwrap_or(0))
                } else {
                    F::NEG_ONE
                };
                calls.extend([index, count]);
            }
        }
        map.insert(key, calls);
        Ok(map)
    }
}

const QUOTIENT: usize = 31;
const INPUT: usize = 32;
const LOW: usize = 33;
const HIGH: usize = 34;
const WIDTH: usize = 35;
const _: () = assert!(F::ORDER_U32 == 0x7f00_0001);

#[derive(Clone)]
struct SerializeAir {
    calls: Vec<F>,
    height: usize,
}
impl SerializeAir {
    fn new(calls: &[F], minimum: usize) -> Self {
        assert!(calls.len().is_multiple_of(CALL));
        Self {
            calls: calls.to_vec(),
            height: (calls.len() / CALL).max(minimum).next_power_of_two(),
        }
    }
    fn trace(&self, values: &Values) -> RowMajorMatrix<F> {
        assert_eq!(values.0.len() * CALL, self.calls.len());
        let mut data = F::zero_vec(self.height * WIDTH);
        for (row, &value) in data.chunks_exact_mut(WIDTH).zip(&values.0) {
            let w = word(value);
            for j in 0..31 {
                row[j] = F::from_bool(w >> j & 1 != 0);
            }
            let clear = 7 - (w >> 24).count_ones();
            if clear != 0 {
                row[QUOTIENT] = F::from_u32(w & 0x00ff_ffff) / F::from_u32(clear);
            }
            row[INPUT] = value;
            row[LOW] = F::from_u16(w as u16);
            row[HIGH] = F::from_u16((w >> 16) as u16);
        }
        RowMajorMatrix::new(data, WIDTH)
    }
}
impl BaseAir<F> for SerializeAir {
    fn width(&self) -> usize {
        WIDTH
    }
    fn main_next_row_columns(&self) -> Vec<usize> {
        Vec::new()
    }
    fn preprocessed_width(&self) -> usize {
        CALL + 1
    }
    fn preprocessed_next_row_columns(&self) -> Vec<usize> {
        Vec::new()
    }
    fn preprocessed_trace(&self) -> Option<RowMajorMatrix<F>> {
        let mut data = F::zero_vec(self.height * (CALL + 1));
        for (row, call) in data
            .chunks_exact_mut(CALL + 1)
            .zip(self.calls.chunks_exact(CALL))
        {
            row[0] = F::ONE;
            row[1..].copy_from_slice(call);
        }
        Some(RowMajorMatrix::new(data, CALL + 1))
    }
}

impl<AB: AirBuilder<F = F> + InteractionBuilder> Air<AB> for SerializeAir {
    fn eval(&self, b: &mut AB) {
        let main = b.main();
        let row = main.current_slice();
        let prep = b.preprocessed().clone();
        let p = prep.current_slice();
        for &bit in &row[..31] {
            b.assert_bool(bit);
        }
        let low: AB::Expr = pack_bits_le(row[..16].iter().copied());
        let high: AB::Expr = pack_bits_le(row[16..31].iter().copied());
        b.assert_eq(row[LOW], low);
        b.assert_eq(row[HIGH], high);
        let as_word = row[LOW] + row[HIGH] * F::from_u32(1 << 16);
        b.assert_eq(row[INPUT] * F::from_u32(word(F::ONE)), as_word);

        // p = 0x7f000001. For 31 bits the only high byte needing a check
        // is 0x7f, in which case all of the bottom 24 bits must be zero.
        // Write the low part as a multiple of the number of clear high bits.
        let clear =
            AB::Expr::from_u8(7) - row[24..31].iter().map(|v| (*v).into()).sum::<AB::Expr>();
        let low24: AB::Expr = pack_bits_le(row[..24].iter().copied());
        b.assert_eq(clear * row[QUOTIENT], low24);

        for (idx, col, mult) in [
            (1, INPUT, -p[0].into()),
            (2, LOW, p[3].into()),
            (4, HIGH, p[5].into()),
        ] {
            let mut tuple = vec![p[idx].into(), row[col].into()];
            tuple.resize(6, AB::Expr::ZERO);
            b.push_interaction("WitnessChecks", tuple, Count::bounded(mult, 1));
        }
    }
}

impl<SC> BatchAir<SC> for SerializeAir
where
    SC: StarkGenericConfig<Challenge = EF> + Send + Sync + 'static,
    SC::Pcs: Pcs<EF, SC::Challenger, Domain = TwoAdicMultiplicativeCoset<F>>,
{
}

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

impl<SC> TableProver<SC> for SerializeTable
where
    SC: StarkGenericConfig<Challenge = EF> + Send + Sync + 'static,
    SC::Pcs: Pcs<EF, SC::Challenger, Domain = TwoAdicMultiplicativeCoset<F>>,
{
    fn op_type(&self) -> NpoTypeId {
        crate::serialize::id()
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
        let op_type = crate::serialize::id();
        let (_, t) = traces.iter().find(|(id, _)| **id == op_type)?;
        let operations = t.downcast_ref::<Values>()?;
        if degree != 5 || operations.0.is_empty() {
            return None;
        }
        let min = packing
            .npo_min_height(&op_type)
            .unwrap_or_else(|| packing.min_trace_height());
        let air = SerializeAir::new(committed, min);
        let trace = air.trace(operations);
        Some(BatchTableInstance {
            op_type,
            air: DynamicAirEntry::new(Box::new(air)),
            trace,
            public_values: Vec::new(),
            rows: operations.0.len(),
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
            return Err("field serialization requires D5".into());
        }
        Ok(DynamicAirEntry::new(Box::new(SerializeAir::new(&[], 1))))
    }

    fn air_with_committed_preprocessed(
        &self,
        calls: Vec<F>,
        min: usize,
        lanes: usize,
        degree: u32,
    ) -> Option<DynamicAirEntry<SC>> {
        (degree == 5 && lanes == 1)
            .then(|| DynamicAirEntry::new(Box::new(SerializeAir::new(&calls, min))))
    }
}

impl<SC> NpoAirBuilder<SC, 5> for SerializeTable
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
        if *id != crate::serialize::id() || lanes != 1 || !calls.len().is_multiple_of(CALL) {
            return None;
        }
        let air = SerializeAir::new(calls, min);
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
            calls.len() / CALL,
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
    use p3_field::Field;

    #[test]
    fn serialization_is_the_native_montgomery_word() {
        // Include each boundary of the high-byte test and each end of a limb.
        let scale = F::from_u32(word(F::ONE)).inverse();
        let mut inputs: Vec<F> = [
            0,
            1,
            0xffff,
            0x1_0000,
            0xff_ffff,
            0x0100_0000,
            0x7eff_ffff,
            0x7f00_0000,
        ]
        .into_iter()
        .map(|n| F::from_u32(n) * scale)
        .collect();
        inputs.extend((0..240).map(|i| F::from_u32(0x9e37_79b9u32.wrapping_mul(i))));
        let n = inputs.len();
        let air = SerializeAir::new(&F::zero_vec(n * CALL), 1);
        let trace = air.trace(&Values(inputs.clone()));
        p3_air::check_constraints(&air, &trace, &[]);
        let encoded: Vec<_> = trace
            .values
            .chunks_exact(WIDTH)
            .take(n)
            .flat_map(|row| {
                [row[LOW], row[HIGH]]
                    .into_iter()
                    .flat_map(|v| (v.as_canonical_u32() as u16).to_le_bytes())
            })
            .collect();
        assert_eq!(
            encoded,
            F::into_byte_stream(inputs).into_iter().collect::<Vec<_>>()
        );
    }
}
