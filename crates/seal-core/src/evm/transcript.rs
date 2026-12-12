//! Byte-level mirror of `SerializingChallenger32<KoalaBear, HashChallenger<u8, Keccak256Hash, 32>>`
//! (Plonky3 0.9.0-rc.2), the Fiat-Shamir transcript of the direct configuration.
//!
//! State: an input buffer and an output buffer of bytes.
//! * observe(bytes): clear output, append bytes to input.
//! * flush: d = keccak256(input); input = d; output = d.
//! * sample byte: flush if output is empty, then pop the LAST output byte.
//!
//! Field elements are observed in Montgomery form (`a·2^32 mod p`, little-endian u32), while a
//! sampled u32 is read as a canonical value.
//!
//! So the first sample after a flush reads digest byte 31, then 30, ... A field sample takes four
//! bytes as a little-endian u32: the first one after a flush is `uint32(uint256(d))` in Solidity,
//! the next `uint32(uint256(d) >> 32)`, and so on.

use p3_field::{BasedVectorSpace, PrimeCharacteristicRing};
use sha3::{Digest, Keccak256};

use crate::{EF, F};

/// KoalaBear modulus.
pub const P: u32 = 0x7f00_0001;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    Observe(u8),
    Sample(u8),
}

#[derive(Clone, Debug, Default)]
pub struct Transcript {
    input: Vec<u8>,
    output: Vec<u8>,
    /// Every observed and sampled byte, when recording.
    pub log: Option<Vec<Event>>,
}

impl Transcript {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn recording() -> Self {
        Self {
            log: Some(Vec::new()),
            ..Self::default()
        }
    }

    pub fn observe(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.output.clear();
        self.input.extend_from_slice(bytes);
        if let Some(log) = &mut self.log {
            log.extend(bytes.iter().map(|&b| Event::Observe(b)));
        }
    }

    fn flush(&mut self) {
        let d: [u8; 32] = Keccak256::digest(&self.input).into();
        self.input.clear();
        self.input.extend_from_slice(&d);
        self.output.clear();
        self.output.extend_from_slice(&d);
    }

    pub fn sample_byte(&mut self) -> u8 {
        if self.output.is_empty() {
            self.flush();
        }
        let b = self.output.pop().expect("flushed");
        if let Some(log) = &mut self.log {
            log.push(Event::Sample(b));
        }
        b
    }

    pub fn sample_u32(&mut self) -> u32 {
        let b: [u8; 4] = core::array::from_fn(|_| self.sample_byte());
        u32::from_le_bytes(b)
    }

    /// Rejection sampling: keep 31 bits, retry while >= p.
    pub fn sample_f(&mut self) -> F {
        loop {
            let v = self.sample_u32() & 0x7fff_ffff;
            if v < P {
                return F::from_u32(v);
            }
        }
    }

    pub fn sample_ef(&mut self) -> EF {
        let c: [F; 5] = core::array::from_fn(|_| self.sample_f());
        EF::from_basis_coefficients_slice(&c).expect("5 coefficients")
    }

    pub fn sample_bits(&mut self, bits: usize) -> usize {
        (self.sample_u32() as usize) & ((1usize << bits) - 1)
    }

    /// `GrindingChallenger::check_witness`: squeeze one byte, observe the witness, then the
    /// next `bits` sampled bits must be zero. `w` is the witness's Montgomery word (< p).
    pub fn check_pow(&mut self, bits: usize, w: u32) -> bool {
        if bits == 0 {
            return true;
        }
        self.sample_byte();
        self.observe(&w.to_le_bytes());
        self.sample_bits(bits) == 0
    }
}
