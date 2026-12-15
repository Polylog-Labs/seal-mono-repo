//! BLAKE3 in the batch proof. Test exact serialized bytes and compare every
//! native challenger draw against the recursive circuit, including PoW.
use p3_challenger::{CanObserve, CanSample, CanSampleBits, GrindingChallenger};
use p3_circuit::ops::{NpoTypeId, StatementTrace, generate_recompose_trace};
use p3_circuit::{CircuitBuilder, StatementExport};
use p3_field::{PrimeCharacteristicRing, RawDataSerializable};
use p3_recursion::{CircuitChallenger, RecursiveChallenger};
use p3_symmetric::CryptographicHasher;
use seal_agg::batch::node_digest;
use seal_agg::blake3::{Blake3, Blake3Challenger};
use seal_agg::cfg::{EF, F};
use seal_core::hash::from_bytes;

type CircuitFs = CircuitChallenger<32, 16, Blake3>;

fn data(len: usize) -> Vec<F> {
    (0..len)
        .map(|i| match i {
            0 => F::ZERO,
            1 => F::NEG_ONE,
            _ => F::from_usize(i * i + 50 * i + 1),
        })
        .collect()
}

#[test]
fn standard_hash_across_block_and_chunk_boundaries() {
    for n in [0, 1, 15, 16, 17, 124, 255, 256, 257, 513] {
        let values = data(n);
        let bytes: Vec<_> = F::into_byte_stream(values.iter().copied())
            .into_iter()
            .collect();
        let expected = blake3::hash(&bytes);
        let leaf = Blake3.hash_slice(&values);
        assert_eq!(leaf, from_bytes(expected.as_bytes()));
        let right = Blake3.hash_slice(&[F::NEG_ONE]);
        let parent = node_digest(&leaf, &right);
        let mut h = blake3::Hasher::new();
        h.update(expected.as_bytes());
        h.update(&seal_core::hash::digest_word(&right));
        assert_eq!(parent, from_bytes(h.finalize().as_bytes()));

        let mut b = CircuitBuilder::<EF>::new();
        seal_agg::cfg::enable_blake3(&mut b);
        let input = b.alloc_private_inputs(n, "row");
        let one = b.define_const(EF::NEG_ONE);
        let a = b.blake3_field_elements::<F>(&input).unwrap();
        let c = b.blake3_field_elements::<F>(&[one]).unwrap();
        let root = b.blake3_compress_digests::<F>(&a, &c).unwrap();
        let exports = a
            .into_iter()
            .chain(root)
            .map(StatementExport::Base)
            .collect::<Vec<_>>();
        b.set_statement_exports::<F>(&exports).unwrap();
        let circuit = b.build().unwrap();
        circuit.generate_preprocessed_columns::<5>().unwrap();
        let mut runner = circuit.runner();
        runner
            .set_private_inputs(&values.into_iter().map(EF::from).collect::<Vec<_>>())
            .unwrap();
        let traces = runner.run().unwrap();
        let statement = traces
            .non_primitive_trace::<StatementTrace<F>>(&NpoTypeId::statement())
            .unwrap();
        assert_eq!(
            statement.values,
            [leaf.as_slice(), &parent].concat(),
            "length {n}"
        );
    }
}

#[test]
fn transcript_draws_match_at_each_boundary() {
    let mut native = Blake3Challenger::default();
    let mut b = CircuitBuilder::<EF>::new();
    seal_agg::cfg::enable_blake3(&mut b);
    b.enable_recompose::<F>(generate_recompose_trace::<F, EF>);
    b.set_recompose_coeff_ctl_for_decompose_links(true);
    let mut c = CircuitFs::new(Blake3);
    let mut private = Vec::new();
    let mut expected = Vec::new();
    let mut exports = Vec::new();
    // The tag and prior digest add 40 bytes before the observed fields.
    for n in [0, 6, 7, 245, 246, 247] {
        let values = data(n);
        let wires = b.alloc_private_inputs(n, "observations");
        native.observe_slice(&values);
        <CircuitFs as RecursiveChallenger<F, EF>>::observe_slice(&mut c, &mut b, &wires);
        private.extend(values.into_iter().map(EF::from));
        let draw: F = native.sample();
        expected.push(draw);
        let wire = <CircuitFs as RecursiveChallenger<F, EF>>::sample(&mut c, &mut b);
        exports.push(StatementExport::Base(wire));
        let extension: EF = native.sample();
        let ext = <CircuitFs as RecursiveChallenger<F, EF>>::sample_ext(&mut c, &mut b);
        let constant = b.define_const(extension);
        b.connect(ext, constant);
        let bits = native.sample_bits(24);
        let bit_targets =
            <CircuitFs as RecursiveChallenger<F, EF>>::sample_bits(&mut c, &mut b, 24).unwrap();
        for (i, target) in bit_targets.into_iter().enumerate() {
            exports.push(StatementExport::Base(target));
            expected.push(F::from_usize((bits >> i) & 1));
        }
        let mut check = native.clone();
        let witness = native.grind(7);
        assert!(check.check_witness(7, witness));
        let w = b.alloc_private_inputs(1, "PoW")[0];
        private.push(EF::from(witness));
        <CircuitFs as RecursiveChallenger<F, EF>>::check_pow_witness(&mut c, &mut b, 7, w).unwrap();
        let a: F = check.sample();
        let d: F = native.sample();
        assert_eq!(a, d);
        expected.push(d);
        exports.push(StatementExport::Base(<CircuitFs as RecursiveChallenger<
            F,
            EF,
        >>::sample(&mut c, &mut b)));
    }
    b.set_statement_exports::<F>(&exports).unwrap();
    let circuit = b.build().unwrap();
    circuit.generate_preprocessed_columns::<5>().unwrap();
    let mut runner = circuit.runner();
    runner.set_private_inputs(&private).unwrap();
    let traces = runner.run().unwrap();
    let statement = traces
        .non_primitive_trace::<StatementTrace<F>>(&NpoTypeId::statement())
        .unwrap();
    assert_eq!(statement.values, expected);
}
