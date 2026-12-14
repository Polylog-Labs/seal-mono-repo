//! Fixed shape of a direct proof under one profile: sizes, folding schedule, calldata layout and
//! the three Fiat-Shamir seeds (STARK, PCS, FRI domain separators): `Shape::transact` for
//! `TransactAir<2, 3>`, `Shape::consolidate` for `ConsolidateAir<8, 1>`.
//!
//! Everything here is a constant of (AIR, profile); the Solidity verifier hard-codes it.

use std::cell::RefCell;
use std::rc::Rc;

use p3_air::BaseAir;
use p3_challenger::{CanObserve, SerializingChallenger32};
use p3_field::PrimeCharacteristicRing;
use p3_fri::{FriShape, PcsShape};
use p3_uni_stark::StarkShape;
use rand::SeedableRng;
use rand::rngs::StdRng;

use crate::config::{
    ByteHash, ChallengeMmcs, Compress, EXT_DEGREE, FieldHash, NUM_RANDOM_CODEWORDS, Profile, SALT,
    ValMmcs,
};
use crate::consolidate::{self, ConsolidateAir};
use crate::transact::{self, TransactAir};
use crate::{EF, F};

/// Bytes of one base-field element (u32 little-endian, canonical).
pub const FB: usize = 4;
/// Bytes of one extension element (5 coefficients).
pub const EB: usize = FB * EXT_DEGREE;
/// Bytes of a keccak digest.
pub const DB: usize = 32;

#[derive(Clone, Debug)]
pub struct Shape {
    pub profile: Profile,
    /// log2 of the AIR's rows (8192 for transact, 16384 for consolidation).
    pub log_n: usize,
    /// log2 of the committed (ZK-doubled) trace height: log_n + 1.
    pub degree_bits: usize,
    /// log2 of every committed LDE: degree_bits + log_blowup.
    pub log_lde: usize,
    pub width: usize,
    pub chunks: usize,
    pub num_public: usize,
    /// Extension values per opening point, in claim order (random, trace@z, trace@z', chunks),
    /// each including the `NUM_RANDOM_CODEWORDS` hiding values.
    pub point_widths: Vec<usize>,
    /// Base-field row widths of the committed matrices, per input batch (random, trace, quotient).
    pub batch_widths: Vec<Vec<usize>>,
    pub log_arities: Vec<usize>,
    pub seed_stark: Vec<u8>,
    pub seed_pcs: Vec<u8>,
    pub seed_fri: Vec<u8>,
}

/// Collects the bytes a `SerializingChallenger32` hands to its hash challenger. The buffer is
/// shared because the serializing wrapper keeps its inner challenger private.
#[derive(Clone, Default)]
struct ByteRecorder(Rc<RefCell<Vec<u8>>>);

impl CanObserve<u8> for ByteRecorder {
    fn observe(&mut self, value: u8) {
        self.0.borrow_mut().push(value);
    }
}

/// Bytes a domain separator's `seed` absorbs into the keccak challenger.
fn seed_bytes(seed: impl FnOnce(&mut SerializingChallenger32<F, ByteRecorder>)) -> Vec<u8> {
    let rec = ByteRecorder::default();
    let mut ch = SerializingChallenger32::<F, ByteRecorder>::new(rec.clone());
    seed(&mut ch);
    rec.0.borrow().clone()
}

impl Shape {
    /// The transact relation (`TransactAir<2, 3>`).
    pub fn transact(profile: &Profile) -> Self {
        let air = TransactAir::<2, 3>::new();
        Self::of(profile, &air, air.layout.rows, transact::QUOTIENT_CHUNKS)
    }

    /// The consolidation relation (`ConsolidateAir<8, 1>`).
    pub fn consolidate(profile: &Profile) -> Self {
        let air = ConsolidateAir::<8, 1>::new();
        Self::of(profile, &air, air.layout.rows, consolidate::QUOTIENT_CHUNKS)
    }

    /// The shape of any single-matrix AIR of `rows` rows and `chunks` quotient chunks.
    pub fn of<A: BaseAir<F>>(profile: &Profile, air: &A, rows: usize, chunks: usize) -> Self {
        let width = air.width();
        let log_n = rows.ilog2() as usize;
        let degree_bits = log_n + 1;
        let log_lde = degree_bits + profile.log_blowup;
        let r = NUM_RANDOM_CODEWORDS;
        let point_widths: Vec<usize> = [EXT_DEGREE + r, width + r, width + r]
            .into_iter()
            .chain(core::iter::repeat_n(EXT_DEGREE + r, chunks))
            .collect();
        let batch_widths = vec![
            vec![EXT_DEGREE + r],
            vec![width + r],
            vec![EXT_DEGREE + r; chunks],
        ];
        let log_arities = profile.log_arities_for(rows);

        let stark = StarkShape::new::<F, A>(air, 0, degree_bits, log_n, chunks, true, 0);
        let seed_stark = seed_bytes(|ch| stark.domain_separator::<F, EF>().seed(ch));

        let hash = ByteHash {};
        let mmcs = ChallengeMmcs::new(ValMmcs::new(
            FieldHash::new(hash),
            Compress::new(hash),
            0,
            StdRng::seed_from_u64(0), // audit-p3: shape only, this MMCS never commits (no salts drawn)
        ));
        let fri = profile.fri_params(mmcs);
        let counts: Vec<Vec<Vec<Vec<EF>>>> = vec![
            vec![vec![vec![EF::ZERO; EXT_DEGREE + r]]],
            vec![vec![vec![EF::ZERO; width + r]; 2]],
            vec![vec![vec![EF::ZERO; EXT_DEGREE + r]]; chunks],
        ];
        let pcs = PcsShape::from_opened_values(&fri, &counts);
        let seed_pcs = seed_bytes(|ch| pcs.domain_separator::<F, EF>().seed(ch));
        let fri_shape = FriShape::with_schedule(&fri, log_arities.clone(), log_lde);
        let seed_fri = seed_bytes(|ch| fri_shape.domain_separator::<F, EF>().seed(ch));

        Self {
            profile: *profile,
            log_n,
            degree_bits,
            log_lde,
            width,
            chunks,
            num_public: air.num_public_values(),
            point_widths,
            batch_widths,
            log_arities,
            seed_stark,
            seed_pcs,
            seed_fri,
        }
    }

    pub fn num_points(&self) -> usize {
        self.point_widths.len()
    }

    /// Extension values observed as claimed openings.
    pub fn num_opened(&self) -> usize {
        self.point_widths.iter().sum()
    }

    pub fn num_public(&self) -> usize {
        self.num_public
    }

    /// Bytes of one input-batch leaf preimage: each matrix row followed by its salt.
    pub fn batch_leaf_bytes(&self, batch: usize) -> usize {
        self.batch_widths[batch]
            .iter()
            .map(|w| (w + SALT) * FB)
            .sum()
    }

    /// Bytes of one FRI round's per-query data: arity-1 sibling values and a salt.
    pub fn fri_query_bytes(&self, round: usize) -> usize {
        ((1 << self.log_arities[round]) - 1) * EB + SALT * FB
    }

    pub fn final_poly_len(&self) -> usize {
        1 << self.profile.log_final_poly_len
    }

    /// Byte offsets of the fixed-size head of the calldata.
    pub fn head(&self) -> Head {
        let commits = 0;
        let opened = commits + 3 * DB;
        let fri_commits = opened + self.num_opened() * EB;
        let final_poly = fri_commits + self.log_arities.len() * DB;
        let pow = final_poly + self.final_poly_len() * EB;
        let queries = pow + FB;
        let per_query = (0..3).map(|b| self.batch_leaf_bytes(b)).sum::<usize>()
            + (0..self.log_arities.len())
                .map(|r| self.fri_query_bytes(r))
                .sum::<usize>();
        let siblings = queries + self.profile.num_queries * per_query;
        Head {
            opened,
            fri_commits,
            final_poly,
            pow,
            queries,
            per_query,
            siblings,
        }
    }
}

/// Calldata offsets (bytes). Commitments sit at 0 (trace), 32 (quotient), 64 (random).
#[derive(Clone, Copy, Debug)]
pub struct Head {
    pub opened: usize,
    pub fri_commits: usize,
    pub final_poly: usize,
    pub pow: usize,
    pub queries: usize,
    pub per_query: usize,
    /// Start of the Merkle sibling stream (variable length, runs to the end of calldata).
    pub siblings: usize,
}
