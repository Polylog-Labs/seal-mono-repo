//! Exercise the Keccak gadget used by K at both settlement sizes.

use p3_circuit::ops::NpoTypeId;
use p3_circuit::ops::keccak_perm::{KECCAK_LANES, KECCAK256_RATE_BYTES, KeccakF1600Trace};
use p3_circuit::{CircuitBuilder, StatementExport};
use p3_field::{PrimeCharacteristicRing, PrimeField64, RawDataSerializable};
use seal_agg::batch::{DIGEST_LIMBS, statement_digest};
use seal_agg::cfg::{EF, F};
use seal_agg::child::{Child, Transact};

#[test]
fn k_keccak_absorbs_the_ordered_montgomery_bytes() {
    for (slots, blocks) in [(8, 18), (16, 36)] {
        let width = slots * Transact::SLOT_PV;
        let mut builder = CircuitBuilder::<EF>::new();
        // Use the private inputs, ALU claims and Base exports that K uses.
        let targets = builder.alloc_private_inputs(width, "slot values");
        let two = builder.define_const(EF::TWO);
        for &target in &targets {
            let _ = builder.mul(target, two);
        }
        builder.enable_keccak_f1600::<F>();
        let digest = builder.keccak256_field_elements::<F>(&targets).unwrap();
        let exports: Vec<_> = digest.iter().copied().map(StatementExport::Base).collect();
        builder.set_statement_exports::<F>(&exports).unwrap();
        let circuit = builder.build().unwrap();
        circuit.generate_preprocessed_columns::<5>().unwrap();

        // Include canonical Montgomery boundary words and distinct values in
        // the other positions so that lane and slot permutations are visible.
        let inverse_montgomery = F::from_u64(1057030144);
        let values: Vec<_> = (0..width)
            .map(|i| match i {
                0 => F::ZERO,
                1 => inverse_montgomery * F::from_u64(F::ORDER_U64 - 1),
                2 => inverse_montgomery * F::from_u32(65535),
                3 => inverse_montgomery * F::from_u32(65536),
                _ => F::from_usize(i * (101 + i)),
            })
            .collect();
        let mut runner = circuit.runner();
        runner
            .set_private_inputs(&values.iter().copied().map(EF::from).collect::<Vec<_>>())
            .unwrap();
        let traces = runner.run().unwrap();
        let permutations = &traces
            .non_primitive_trace::<KeccakF1600Trace>(&NpoTypeId::keccak_f1600())
            .unwrap()
            .operations;
        assert_eq!(permutations.len(), blocks);

        let mut padded: Vec<u8> = F::into_byte_stream(values.iter().copied())
            .into_iter()
            .collect();
        assert_eq!(padded.len(), slots * 304);
        padded.push(1);
        padded.resize(blocks * KECCAK256_RATE_BYTES, 0);
        *padded.last_mut().unwrap() |= 0x80;
        let mut prior = [0u64; KECCAK_LANES];
        for (row, bytes) in permutations
            .iter()
            .zip(padded.chunks_exact(KECCAK256_RATE_BYTES))
        {
            for (lane, chunk) in bytes.chunks_exact(8).enumerate() {
                prior[lane] ^= u64::from_le_bytes(chunk.try_into().unwrap());
            }
            assert_eq!(row.input, prior);
            prior = row.output;
        }

        let expected = statement_digest(&values);
        assert_eq!(digest.len(), DIGEST_LIMBS);
        let last = permutations.last().unwrap();
        for (i, target) in digest.iter().enumerate() {
            let id = circuit.expr_to_widx[target];
            let id = circuit
                .witness_rewrite
                .as_ref()
                .map_or(id, |w| id.resolve(w));
            assert_eq!(last.output_wids[i], id);
            assert_eq!(
                traces.witness_trace.get_value(id),
                Some(&EF::from(expected[i]))
            );
        }
    }
}
