//! Byte-oriented D5 FRI commitments. The circuit config supplies a table
//! for the unique LE32 serialization of each field value, and a table
//! for standard BLAKE3 compression. Only binary trees with one root and
//! power-of-two matrix heights are used by these configurations.
use alloc::{vec, vec::Vec};

use p3_circuit::{CircuitBuilder, CircuitBuilderError, NpoTypeId};
use p3_field::{ExtensionField, Field, PrimeField64};

use crate::Target;

/// Table identity shared by the relation, its executor and the builder.
pub fn serialization_op() -> NpoTypeId {
    NpoTypeId::new("seal/koala-bear-le32")
}

/// Serialize base-field inputs, two little-endian limbs per field element.
/// A registered D5 operation must constrain each input and both outputs.
pub fn field_limbs<EF: Field>(
    circuit: &mut CircuitBuilder<EF>,
    values: &[Target],
) -> Result<Vec<Target>, CircuitBuilderError> {
    let mut limbs = Vec::with_capacity(2 * values.len());
    for &value in values {
        let (_, _, pair) = circuit.push_non_primitive_op_with_outputs(
            serialization_op(),
            vec![vec![value]],
            vec![Some("word_low"), Some("word_high")],
            None,
            "field_to_le32",
        );
        for limb in pair {
            limbs.push(limb.ok_or(CircuitBuilderError::MissingOutput)?);
        }
    }
    circuit.check_construction_limits()?;
    Ok(limbs)
}

/// Hash matrices tied at the same height together. Their order is the
/// commitment order, including the salt already appended to each row.
pub(crate) fn opening<F: PrimeField64, EF: ExtensionField<F>>(
    circuit: &mut CircuitBuilder<EF>,
    rows: &[Vec<Target>],
    heights: &[usize],
    index_bits: &[Target],
    siblings: &[Vec<Target>],
    cap: &[Vec<Target>],
) -> Result<(), CircuitBuilderError> {
    let error = || CircuitBuilderError::NonPrimitiveOpArity {
        op: "Blake3Opening",
        expected: "one 16-limb root, power-of-two heights and one digest per index bit".into(),
        got: siblings.len(),
    };
    if rows.is_empty()
        || rows.len() != heights.len()
        || index_bits.len() >= usize::BITS as usize
        || heights.iter().any(|height| !height.is_power_of_two())
        || heights.iter().copied().max() != Some(1 << index_bits.len())
        || cap.len() != 1
        || cap[0].len() != 16
        || siblings.len() != index_bits.len()
        || siblings.iter().any(|s| s.len() != 16)
    {
        return Err(error());
    }
    let leaf = |circuit: &mut CircuitBuilder<EF>, height| {
        let mut limbs = Vec::new();
        for (row, &h) in rows.iter().zip(heights) {
            if h == height {
                limbs.extend(field_limbs(circuit, row)?);
            }
        }
        circuit.blake3_limbs::<F>(&limbs)
    };
    let mut height = 1usize << index_bits.len();
    let mut node = leaf(circuit, height)?;
    for (&bit, sibling) in index_bits.iter().zip(siblings) {
        circuit.assert_bool(bit);
        let mut pair = [Vec::with_capacity(16), Vec::with_capacity(16)];
        for (&a, &b) in node.iter().zip(sibling) {
            pair[0].push(circuit.select(bit, b, a));
            pair[1].push(circuit.select(bit, a, b));
        }
        // Both ordered operands enter the compression table. Its limb
        // constraints therefore range-check every sibling for either bit.
        node = circuit.blake3_compress_digests::<F>(&pair[0], &pair[1])?;
        height >>= 1;
        if heights.contains(&height) {
            let shorter = leaf(circuit, height)?;
            node = circuit.blake3_compress_digests::<F>(&node, &shorter)?;
        }
    }
    for (&value, &expected) in node.iter().zip(&cap[0]) {
        circuit.connect(value, expected);
    }
    circuit.check_construction_limits()
}
