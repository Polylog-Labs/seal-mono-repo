//! Witness → trace (the "processor" role): trace generation for the AIRs of `seal-air`.

pub mod consolidate;
pub mod transact;

use p3_field::Field;

use crate::F;
use crate::hash::Digest;

/// A single inverse suffices to give the dot product with the digest value one.
fn write_nonzero_witness(digest: &Digest, weights: &mut [F]) {
    if let Some((lane, inverse)) = digest
        .iter()
        .enumerate()
        .find_map(|(lane, limb)| limb.try_inverse().map(|inverse| (lane, inverse)))
    {
        weights[lane] = inverse;
    }
}
