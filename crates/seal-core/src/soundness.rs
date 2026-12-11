//! A rigorous soundness bound for the STARKs of the pool, term by term (docs/SOUNDNESS.md).
//!
//! This is an independent recomputation, not a call into Plonky3's estimator. Every term is a
//! closed formula from a cited theorem, evaluated at one agreement parameter
//! `a = (1 + 1/(2m))·√ρ` that all terms share, and `m` is chosen to maximise the smallest term.
//! The result is the round-by-round error of the interactive protocol, in bits: an adversary
//! making Q oracle queries against the Fiat–Shamir transform succeeds with probability at most
//! Q·2^-bits plus the hash-collision terms (docs/SOUNDNESS.md §6).
//!
//! Inputs are a FRI configuration and the tables of one proof. A uni-STARK proof is one table.

use p3_air::{
    Air, AirLayout, BaseAir, SymbolicAirBuilder, get_all_symbolic_constraints,
    get_max_constraint_degree_extension,
};
use p3_fri::fold_schedule;

use crate::config::Profile;
use crate::evm::shape::Shape;
use crate::{EF, F};

/// KoalaBear's characteristic, 2^31 − 2^24 + 1.
pub const P: u64 = (1 << 31) - (1 << 24) + 1;
/// Degree of the challenge field over KoalaBear.
pub const EXT: u32 = 5;
/// Smallest and largest `m` searched. Theorem 5.12 of DKT26 needs m ≥ 3.
const M_RANGE: core::ops::RangeInclusive<usize> = 3..=1024;

/// log2 of the challenge field's size, 5·log2(p) ≈ 154.94.
pub fn log2_field() -> f64 {
    EXT as f64 * (P as f64).log2()
}

/// The hash of the Fiat–Shamir transcript: it decides how query indices and PoW are sampled.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transcript {
    /// `SerializingChallenger32` over keccak256: indices and PoW bits are masked hash bytes,
    /// exactly uniform.
    Keccak,
    /// `DuplexChallenger` over Poseidon1-16: indices and PoW bits are the low bits of a field
    /// element, so a residue class is hit with probability at most (⌊(p−1)/2^w⌋ + 1)/p.
    Poseidon1,
}

/// The proximity-gap count used for batching and folding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Count {
    /// Dao–Kominers–Thaler, ePrint 2026/2056, Theorem 5.12 (mutual correlated agreement up to
    /// the Johnson bound in every characteristic), machine-checked in ArkLib.
    Dkt26,
    /// Ben-Sasson–Carmon–Haböck–Kopparty–Saraf, ePrint 2025/2055, Theorems 1.5 and 4.2
    /// (correlated agreement for lines and curves up to the Johnson bound).
    Bchks25,
}

/// FRI parameters of one proof.
#[derive(Clone, Copy, Debug)]
pub struct Fri {
    pub log_blowup: usize,
    pub num_queries: usize,
    pub query_pow_bits: usize,
    pub max_log_arity: usize,
    pub log_final_poly_len: usize,
    pub transcript: Transcript,
}

impl Fri {
    /// The FRI parameters of a direct-proof profile under the given transcript.
    pub fn of(p: &Profile, transcript: Transcript) -> Self {
        assert_eq!(p.commit_pow_bits, 0, "commit PoW is not modelled");
        assert_eq!(p.batch_pow_bits, 0, "batch PoW is not modelled");
        Self {
            log_blowup: p.log_blowup,
            num_queries: p.num_queries,
            query_pow_bits: p.query_pow_bits,
            max_log_arity: p.max_log_arity,
            log_final_poly_len: p.log_final_poly_len,
            transcript,
        }
    }
}

/// One table (AIR instance) of a proof.
#[derive(Clone, Debug)]
pub struct Table {
    pub name: String,
    /// log2 of the committed degree bound k: every committed column of the table (trace,
    /// preprocessed, permutation, quotient chunk, random codeword) has degree < 2^log_height.
    pub log_height: usize,
    /// (column, point) pairs of the table in the FRI batch, in base-field columns.
    pub openings: usize,
    /// Constraints folded by the constraint challenge.
    pub constraints: usize,
    /// Maximum constraint degree, selectors included.
    pub degree: usize,
    /// Quotient chunks.
    pub chunks: usize,
    /// LogUp fractions per row (0 without lookups).
    pub fractions: usize,
}

/// The bound and every term, in bits (−log2 of the error).
#[derive(Clone, Debug)]
pub struct Bound {
    /// The smallest term: the round-by-round error.
    pub bits: f64,
    /// −log2 of the sum of all terms: the plain soundness error of the interactive protocol.
    pub sum_bits: f64,
    pub m: usize,
    /// The agreement a = (1 + 1/(2m))·√ρ, as a fraction of the domain.
    pub agreement: f64,
    /// Johnson list size L at agreement a for the joint (lifted) code, degree ≤ k.
    pub list: u128,
    pub ali: f64,
    pub deep: f64,
    pub batching: f64,
    /// One entry per FRI commit round.
    pub folding: Vec<f64>,
    pub query: f64,
    /// `f64::INFINITY` without lookups.
    pub logup: f64,
}

/// Proximity-gap exceptional count for a line in RS[n, degree ≤ d] at agreement a (a fraction
/// of n). A curve of degree ℓ has at most ℓ times this many exceptional challenges.
pub fn exceptions(count: Count, n: u64, d: u64, a: f64) -> f64 {
    let nf = n as f64;
    if d == 0 {
        // Constants: the combination is constant on a set S that the inputs are not jointly
        // constant on only if some pair x, y ∈ S separates the inputs but not the
        // combination, a nonzero polynomial of degree ≤ ℓ in the challenge.
        return nf * (nf - 1.0) / 2.0;
    }
    assert!(d + 2 <= n, "DKT26 Thm 5.12 needs 1 ≤ D ≤ n − 2");
    assert!(a <= 1.0);
    let rho = d as f64 / nf;
    let eta = a - rho.sqrt();
    assert!(eta > 0.0, "agreement at or below the Johnson radius");
    let m = ((rho.sqrt() / (2.0 * eta)).ceil() as usize).max(3);
    let t = m as f64 + 0.5;
    match count {
        Count::Dkt26 => 8.0 / 3.0 * nf * t.powi(3) / rho,
        Count::Bchks25 => {
            let gamma = 1.0 - a;
            (2.0 * t.powi(5) + 3.0 * t * gamma * rho) / (3.0 * rho.powf(1.5)) * nf + t / rho.sqrt()
        }
    }
}

/// Johnson bound: words of a length-n code whose distinct codewords agree on at most `d`
/// positions, within `big_a` agreements of one received word: at most n(A − d)/(A² − n·d).
pub fn johnson_list(n: u64, d: u64, big_a: u64) -> u128 {
    let (n, d, a) = (n as u128, d as u128, big_a as u128);
    assert!(a > d && a * a > n * d, "agreement below the Johnson bound");
    n * (a - d) / (a * a - n * d)
}

fn bits(err: f64) -> f64 {
    log2_field() - err.log2()
}

/// The bound at one m.
pub fn bound_at(
    fri: &Fri,
    tables: &[Table],
    message_width: usize,
    count: Count,
    m: usize,
) -> Bound {
    let b = fri.log_blowup;
    let top = tables.iter().map(|t| t.log_height).max().expect("a table");
    let log_n0 = top + b;
    let (n0, k0) = (1u64 << log_n0, 1u64 << top);
    let a = (1.0 + 1.0 / (2.0 * m as f64)) * (k0 as f64 / n0 as f64).sqrt();
    // ⌈a·n⌉, so that A ≥ a·n and (A − 1)/n < a.
    let big_a = (a * n0 as f64).ceil() as u64;

    // Candidates have degree ≤ k (one more than committed: FRI tests the DEEP quotients
    // against degree < k), and lifting a table of height 2^j below the top gives degree ≤ k_0.
    let list = johnson_list(n0, k0, big_a);
    let lf = list as f64;

    let ali = bits(lf * tables.iter().map(|t| t.constraints as f64).sum::<f64>());

    let deep_deg: f64 = tables
        .iter()
        .map(|t| ((t.degree + t.chunks + 2) as f64) * (1u64 << t.log_height) as f64)
        .sum();
    // ζ must also avoid every evaluation domain and trace subgroup (two points per table).
    let deep_excl: f64 = tables
        .iter()
        .map(|t| 2.0 * ((1u64 << (t.log_height + b)) + (1u64 << t.log_height)) as f64)
        .sum();
    let deep = bits(lf * deep_deg + deep_excl);

    // Batching: one α ladder per height, a curve of degree N_h − 1 in α.
    let mut heights: Vec<usize> = tables.iter().map(|t| t.log_height).collect();
    heights.sort_unstable_by(|x, y| y.cmp(x));
    heights.dedup();
    let batch_err: f64 = heights
        .iter()
        .map(|&h| {
            let nh: usize = tables
                .iter()
                .filter(|t| t.log_height == h)
                .map(|t| t.openings)
                .sum();
            let (n, k) = (1u64 << (h + b), 1u64 << h);
            nh.saturating_sub(1) as f64 * exceptions(count, n, k - 1, a)
        })
        .sum();
    let batching = bits(batch_err);

    // Folding: round i combines its arity fibres with β, a curve of degree arity − 1, plus β^arity
    // times the reduced opening of an input that joins at the round's output height.
    let lde_heights: Vec<usize> = heights.iter().map(|h| h + b).collect();
    let schedule = fold_schedule(&lde_heights, b + fri.log_final_poly_len, fri.max_log_arity);
    let mut log_h = log_n0;
    let mut folding = Vec::with_capacity(schedule.len());
    for la in schedule {
        log_h -= la;
        let roll_in = lde_heights[1..].contains(&log_h);
        let ell = ((1u64 << la) - 1 + roll_in as u64) as f64;
        let (n, k) = (1u64 << log_h, 1u64 << (log_h - b));
        folding.push(bits(ell * exceptions(count, n, k - 1, a)));
    }

    // Queries: a doomed final word agrees with the code on fewer than A of n0 positions.
    let w = log_n0 as u32;
    let (index_factor, pow_prob) = match fri.transcript {
        Transcript::Keccak => (1.0, (-(fri.query_pow_bits as f64)).exp2()),
        Transcript::Poseidon1 => {
            let p = P as f64;
            let class = |bits: u32| (((P - 1) >> bits) + 1) as f64 / p;
            (
                class(w) * (1u64 << w) as f64,
                class(fri.query_pow_bits as u32),
            )
        }
    };
    let query = -(fri.num_queries as f64) * (a * index_factor).log2() - pow_prob.log2();

    // LogUp: per candidate, a nonzero rational identity in (β, γ) of total degree at most
    // 2·N·(W + 1) after clearing denominators, N the fractions over all rows and tables.
    let fractions: f64 = tables
        .iter()
        .map(|t| t.fractions as f64 * (1u64 << t.log_height) as f64)
        .sum();
    let logup = if fractions == 0.0 {
        f64::INFINITY
    } else {
        bits(lf * 2.0 * fractions * (message_width + 1) as f64)
    };

    let mut all = vec![ali, deep, batching, query, logup];
    all.extend(folding.iter().copied());
    let min = all.iter().copied().fold(f64::INFINITY, f64::min);
    let sum: f64 = all.iter().map(|x| (-x).exp2()).sum();
    Bound {
        bits: min,
        sum_bits: -sum.log2(),
        m,
        agreement: a,
        list,
        ali,
        deep,
        batching,
        folding,
        query,
        logup,
    }
}

/// The bound at the best m.
pub fn bound(fri: &Fri, tables: &[Table], message_width: usize, count: Count) -> Bound {
    M_RANGE
        .map(|m| bound_at(fri, tables, message_width, count, m))
        .max_by(|x, y| x.bits.total_cmp(&y.bits))
        .expect("nonempty range")
}

/// The table of a direct (ZK) proof of `air` with `rows` rows and `chunks` quotient chunks, as
/// `evm::shape::Shape` lays it out: every committed matrix carries the random codewords, and
/// the trace is opened at ζ and ζ·g.
pub fn client_table<A>(name: &str, profile: &Profile, air: &A, rows: usize, chunks: usize) -> Table
where
    A: BaseAir<F> + Air<SymbolicAirBuilder<F, EF>>,
{
    let shape = Shape::of(profile, air, rows, chunks);
    let layout = AirLayout::from_air(air);
    let (base, ext) = get_all_symbolic_constraints::<F, EF, A>(air, layout);
    Table {
        name: name.into(),
        log_height: shape.degree_bits,
        openings: shape.point_widths.iter().sum(),
        constraints: base.len() + ext.len(),
        degree: get_max_constraint_degree_extension::<F, EF, A>(air, layout, rows),
        chunks,
        fractions: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{P100, P100T};
    use crate::consolidate::{self, ConsolidateAir};
    use crate::transact::{self, TransactAir};

    fn report(name: &str, b: &Bound) {
        let fold = b.folding.iter().copied().fold(f64::INFINITY, f64::min);
        eprintln!(
            "{name}: {:.2} bits (sum {:.2}) at m = {}, L = {}: ALI {:.1}, DEEP {:.1}, \
             batching {:.2}, folding {:.1}, query {:.2}, LogUp {:.1}",
            b.bits, b.sum_bits, b.m, b.list, b.ali, b.deep, b.batching, fold, b.query, b.logup
        );
    }

    fn transact(p: &Profile) -> Table {
        let air = TransactAir::<2, 3>::new();
        client_table(
            "transact",
            p,
            &air,
            air.layout.rows,
            transact::QUOTIENT_CHUNKS,
        )
    }

    fn consolidate(p: &Profile) -> Table {
        let air = ConsolidateAir::<8, 1>::new();
        client_table(
            "consolidate",
            p,
            &air,
            air.layout.rows,
            consolidate::QUOTIENT_CHUNKS,
        )
    }

    /// The shapes are those of docs/SOUNDNESS.md §5: 514 and 512 batched functions.
    #[test]
    fn client_shapes() {
        let t = transact(&P100T);
        assert_eq!(
            (t.log_height, t.openings, t.degree, t.chunks),
            (9, 514, 3, 8)
        );
        let c = consolidate(&P100T);
        assert_eq!(
            (c.log_height, c.openings, c.degree, c.chunks),
            (10, 512, 3, 8)
        );
        eprintln!(
            "constraints: transact {}, consolidate {}",
            t.constraints, c.constraints
        );
    }

    /// Keep the fold budgets proved in Lean tied to the configured client schedules.
    #[test]
    fn lean_fri_rounds_match_client_profiles() {
        let source = include_str!(
            "../../../formal-verification/hash-based/arklib/SealStark/FriSoundness.lean"
        );
        let schedule: String = source
            .split_once("def schedule :")
            .unwrap()
            .1
            .split_once("\n\n")
            .unwrap()
            .0
            .split_whitespace()
            .collect();
        for (name, p, table, transcript) in [
            ("transactP100T", P100T, transact(&P100T), Transcript::Keccak),
            (
                "consolidateP100T",
                P100T,
                consolidate(&P100T),
                Transcript::Keccak,
            ),
            (
                "transactP100",
                Profile {
                    num_queries: 22,
                    ..P100
                },
                transact(&P100),
                Transcript::Poseidon1,
            ),
        ] {
            let fri = Fri::of(&p, transcript);
            let budget = bound(&fri, std::slice::from_ref(&table), 0, Count::Dkt26);
            let agreement = budget.agreement;
            let trace_rows = 1 << (table.log_height - 1);
            let mut height = table.log_height + fri.log_blowup;
            if transcript == Transcript::Keccak {
                let profiles = include_str!(
                    "../../../formal-verification/hash-based/arklib/SealStark/KeccakSampling.lean"
                );
                let threshold = (agreement * (1usize << height) as f64).ceil() as usize;
                let row = format!(
                    "⟨{height},{},{},{threshold},{}⟩",
                    fri.query_pow_bits,
                    fri.num_queries,
                    budget.query.floor() as usize
                );
                assert!(
                    profiles.contains(&row),
                    "missing Lean Keccak query profile: {row}"
                );
            }
            let mut rounds = Vec::new();
            for log_arity in p.log_arities_for(trace_rows) {
                height -= log_arity;
                let arity = match log_arity {
                    1 => "two",
                    2 => "four",
                    3 => "eight",
                    _ => panic!("unsupported FRI arity in {name}"),
                };
                let degree_bound = 1usize << (height - fri.log_blowup);
                let threshold = (agreement * (1usize << height) as f64).ceil() as usize;
                rounds.push(format!("⟨.{arity},{height},{degree_bound},{threshold}⟩"));
            }
            let expected = format!("|.{name}=>[{}]", rounds.join(","));
            assert!(
                schedule.contains(&expected),
                "Lean schedule mismatch: {expected}"
            );
        }
    }

    /// Direct proofs (keccak transcript, P100T) and batch client proofs (Poseidon1, P100):
    /// docs/SOUNDNESS.md §5, table 1.
    #[test]
    fn client_bounds() {
        let cases = [
            (
                "transact P100T",
                transact(&P100T),
                P100T,
                Transcript::Keccak,
                105,
            ),
            (
                "consolidate P100T",
                consolidate(&P100T),
                P100T,
                Transcript::Keccak,
                105,
            ),
            (
                "transact P100",
                transact(&P100),
                P100,
                Transcript::Poseidon1,
                105,
            ),
            (
                "consolidate P100",
                consolidate(&P100),
                P100,
                Transcript::Poseidon1,
                104,
            ),
        ];
        for (name, t, p, tr, want) in cases {
            let b = bound(&Fri::of(&p, tr), std::slice::from_ref(&t), 0, Count::Dkt26);
            report(name, &b);
            assert_eq!(b.bits.floor() as usize, want, "{name}");
            assert!(b.bits >= 100.0, "{name}");
            // The keccak transcript gives the same bound for the P100 proofs to 0.01 bits.
            let k = bound(
                &Fri::of(&p, Transcript::Keccak),
                std::slice::from_ref(&t),
                0,
                Count::Dkt26,
            );
            assert!(k.bits - b.bits < 0.01, "{name}");
        }
    }

    /// With BCHKS25's count in place of DKT26's, every client bound still clears 100 bits: at
    /// 17 queries the direct proofs' 100 bits do not rest on DKT26 Theorem 5.12
    /// (OPEN_QUESTIONS.md Q14). At 16 queries they were 99.80 and 99.28.
    #[test]
    fn client_bounds_with_bchks25() {
        let cases = [
            (
                "transact P100T",
                transact(&P100T),
                P100T,
                Transcript::Keccak,
                103,
            ),
            (
                "consolidate P100T",
                consolidate(&P100T),
                P100T,
                Transcript::Keccak,
                102,
            ),
            (
                "transact P100",
                transact(&P100),
                P100,
                Transcript::Poseidon1,
                102,
            ),
            (
                "consolidate P100",
                consolidate(&P100),
                P100,
                Transcript::Poseidon1,
                102,
            ),
        ];
        for (name, t, p, tr, want) in cases {
            let b = bound(
                &Fri::of(&p, tr),
                std::slice::from_ref(&t),
                0,
                Count::Bchks25,
            );
            report(&format!("{name} (BCHKS25)"), &b);
            assert_eq!(b.bits.floor() as usize, want, "{name}");
            assert!(b.bits >= 100.0, "{name}");
        }
    }

    /// Plonky3's estimator against the recomputation (docs/SOUNDNESS.md §7).
    #[test]
    fn against_the_estimator() {
        let t = TransactAir::<2, 3>::new();
        let c = ConsolidateAir::<8, 1>::new();
        for p in [P100T, P100] {
            let st = p.security_of(&t, t.layout.rows);
            let sc = p.security_of(&c, c.layout.rows);
            let tr = if p == P100T {
                Transcript::Keccak
            } else {
                Transcript::Poseidon1
            };
            let bt = bound(&Fri::of(&p, tr), &[transact(&p)], 0, Count::Dkt26);
            let bc = bound(&Fri::of(&p, tr), &[consolidate(&p)], 0, Count::Dkt26);
            eprintln!(
                "{}: transact estimator {} / here {:.2}; consolidate estimator {} / here {:.2}",
                p.name, st.proven_bits, bt.bits, sc.proven_bits, bc.bits
            );
            assert_eq!(st.num_batched_functions, transact(&p).openings);
            assert_eq!(sc.num_batched_functions, consolidate(&p).openings);
            assert_eq!(st.num_constraints, transact(&p).constraints);
            assert_eq!(sc.num_constraints, consolidate(&p).constraints);
            // Both land on the same integer part, or the recomputation is within one bit.
            assert!((st.proven_bits as f64 - bt.bits).abs() < 1.0);
            assert!((sc.proven_bits as f64 - bc.bits).abs() < 1.5);
        }
    }

    /// The arithmetic of the binding terms for transact at P100T, by hand (docs/SOUNDNESS.md
    /// §5): n = 2^19, k = 2^9, m = 9.
    #[test]
    fn transact_p100t_by_hand() {
        let b = bound(
            &Fri::of(&P100T, Transcript::Keccak),
            &[transact(&P100T)],
            0,
            Count::Dkt26,
        );
        assert_eq!(b.m, 9);
        let a = (1.0 + 1.0 / 18.0) / 32.0;
        assert!((b.agreement - a).abs() < 1e-15);
        // Query: 17·(5 − log2(19/18)) + 22.
        let q = 17.0 * (5.0 - (19.0f64 / 18.0).log2()) + 22.0;
        assert!((b.query - q).abs() < 1e-9);
        // Batching: 513 · (8/3) · 2^19 · t³ / ρ⁻ with ρ⁻ = 511/2^19 and DKT's m' at m = 9.
        let rho = 511.0 / (1u64 << 19) as f64;
        let eta = a - rho.sqrt();
        let m = ((rho.sqrt() / (2.0 * eta)).ceil() as usize).max(3);
        let t = m as f64 + 0.5;
        let e = 513.0 * 8.0 / 3.0 * (1u64 << 19) as f64 * t.powi(3) / rho;
        assert!((b.batching - (log2_field() - e.log2())).abs() < 1e-9);
        assert!(b.bits >= 105.0 && b.bits < 106.0);
    }

    /// The outer-layer envelope of docs/SOUNDNESS.md §8.3: every batched pair at the largest
    /// LDE, Poseidon1 indices, outer FRI parameters (blowup 2^4, 48 queries, 16-bit PoW).
    #[test]
    fn outer_envelope() {
        let fri = Fri {
            log_blowup: 4,
            num_queries: 48,
            query_pow_bits: 16,
            max_log_arity: 3,
            log_final_poly_len: 0,
            transcript: Transcript::Poseidon1,
        };
        let at = |log_lde: usize, log_total: usize| {
            let t = Table {
                name: "envelope".into(),
                log_height: log_lde - 4,
                openings: 1 << log_total,
                constraints: 1,
                degree: 3,
                chunks: 2,
                fractions: 0,
            };
            bound(&fri, &[t], 0, Count::Dkt26).bits
        };
        for log_lde in 21..=24 {
            let row: Vec<String> = (12..=17)
                .map(|n| format!("{:.2}", at(log_lde, n)))
                .collect();
            eprintln!("LDE 2^{log_lde}: {}", row.join(" | "));
        }
        assert!(at(24, 17) >= 102.0);
        assert!(at(21, 12) < 107.5);
    }

    #[test]
    fn johnson_list_examples() {
        // Agreement exactly √(n·d) + 1 just clears the bound.
        assert_eq!(johnson_list(1 << 10, 4, 65), 1024 * 61 / (65 * 65 - 4096));
        // Full agreement gives the received word's own codeword only.
        assert_eq!(johnson_list(100, 10, 100), 1);
    }
}
