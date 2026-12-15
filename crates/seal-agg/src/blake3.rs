//! Byte-oriented commitments and transcript for the inner and recursive layers.
//!
//! Matrix rows use Plonky3's field serialization. Merkle parents use the two raw
//! digests, without field padding. Each draw hashes a fixed transcript tag, the
//! entire preceding digest (initially zero), and all pending serialized observations.
//! There is one draw per base-field sample, including successive draws with no input.
use crate::cfg::{EF, F};
use p3_challenger::{CanObserve, CanSample, CanSampleBits, FieldChallenger, GrindingChallenger};
use p3_field::{
    BasedVectorSpace, PackedValue, PrimeCharacteristicRing, PrimeField32, RawDataSerializable,
};
use p3_symmetric::{CryptographicHasher, MerkleCap, PseudoCompressionFunction};
use seal_core::hash::{Digest, compress, from_bytes};

#[derive(Clone, Copy, Debug)]
pub struct Blake3;

/// Serialize a single row in Plonky3's canonical wire order for this MMCS.
fn hash_row(values: impl Iterator<Item = F>) -> Digest {
    let bytes: Vec<_> = F::into_byte_stream(values).into_iter().collect();
    from_bytes(blake3::hash(&bytes).as_bytes())
}

/// Each packed lane is an independent message, even with AVX enabled.
/// The scalar path and packed path have identical byte encodings.
impl<P: PackedValue<Value = F>> CryptographicHasher<P, [P; 16]> for Blake3 {
    fn hash_iter<I: IntoIterator<Item = P>>(&self, input: I) -> [P; 16] {
        if P::WIDTH == 1 {
            return hash_row(input.into_iter().map(|x| x.extract(0))).map(|x| P::from_fn(|_| x));
        }
        let values: Vec<_> = input.into_iter().collect();
        let lanes: Vec<_> = (0..P::WIDTH)
            .map(|i| hash_row(values.iter().map(|x| x.extract(i))))
            .collect();
        core::array::from_fn(|j| P::from_fn(|i| lanes[i][j]))
    }
}

impl<P: PackedValue<Value = F>> PseudoCompressionFunction<[P; 16], 2> for Blake3 {
    fn compress(&self, [left, right]: [[P; 16]; 2]) -> [P; 16] {
        let pair = |i| compress(&left.map(|x| x.extract(i)), &right.map(|x| x.extract(i)));
        if P::WIDTH == 1 {
            return pair(0).map(|x| P::from_fn(|_| x));
        }
        let lanes: Vec<_> = (0..P::WIDTH).map(pair).collect();
        core::array::from_fn(|j| P::from_fn(|i| lanes[i][j]))
    }
}

#[derive(Clone, Default)]
pub struct Blake3Challenger {
    state: [u8; 32],
    pending: Vec<u8>,
}

impl Blake3Challenger {
    fn prefix(&self) -> blake3::Hasher {
        let mut h = blake3::Hasher::new();
        h.update(b"SEAL-FS1")
            .update(&self.state)
            .update(&self.pending);
        h
    }

    fn draw(&mut self) -> [u8; 32] {
        self.state = *self.prefix().finalize().as_bytes();
        self.pending.clear();
        self.state
    }
}

impl FieldChallenger<F> for Blake3Challenger {}

impl CanObserve<F> for Blake3Challenger {
    fn observe(&mut self, x: F) {
        self.pending.extend(F::into_byte_stream([x]));
    }
}

impl CanObserve<&MerkleCap<F, Digest>> for Blake3Challenger {
    fn observe(&mut self, cap: &MerkleCap<F, Digest>) {
        for d in cap.roots() {
            self.observe_slice(d);
        }
    }
}

impl CanObserve<MerkleCap<F, Digest>> for Blake3Challenger {
    fn observe(&mut self, cap: MerkleCap<F, Digest>) {
        self.observe(&cap);
    }
}

impl CanSample<F> for Blake3Challenger {
    fn sample(&mut self) -> F {
        let radix = F::from_u32(1 << 16);
        from_bytes(&self.draw())
            .iter()
            .rev()
            .fold(F::ZERO, |v, &x| v * radix + x)
    }
}

fn bits_of(digest: &[u8; 32], bits: usize) -> usize {
    assert!(bits < 32);
    (u32::from_le_bytes(digest[..4].try_into().unwrap()) as usize) & ((1 << bits) - 1)
}

impl CanSampleBits<usize> for Blake3Challenger {
    fn sample_bits(&mut self, bits: usize) -> usize {
        bits_of(&self.draw(), bits)
    }
}

impl GrindingChallenger for Blake3Challenger {
    type Witness = F;

    fn grind(&mut self, bits: usize) -> F {
        if bits == 0 {
            return F::ZERO;
        }
        let prefix = self.prefix();
        for i in 0..F::ORDER_U32 {
            let candidate = F::from_u32(i);
            let mut encoded = [0; 4];
            for (byte, value) in encoded.iter_mut().zip(candidate.into_bytes()) {
                *byte = value;
            }
            let digest = prefix.clone().update(&encoded).finalize();
            if bits_of(digest.as_bytes(), bits) == 0 {
                self.state = *digest.as_bytes();
                self.pending.clear();
                return candidate;
            }
        }
        panic!("BLAKE3 grinding exhausted the field")
    }
}

impl CanSample<EF> for Blake3Challenger {
    fn sample(&mut self) -> EF {
        <EF as BasedVectorSpace<F>>::from_basis_coefficients_fn(|_| self.sample())
    }
}
