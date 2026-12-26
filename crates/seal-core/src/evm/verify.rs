//! Flat verifier over the calldata encoding: the executable specification of the Solidity
//! verifier. Each step mirrors Plonky3 0.9.0-rc.2 (`p3_uni_stark::verify` with `HidingFriPcs`,
//! `verify_fri`, `open_inputs`, `fold_query` and the pruned hiding-MMCS check) for the one fixed
//! shape in `Shape`.

use p3_air::BaseAir;
use p3_field::{BasedVectorSpace, Field, PrimeCharacteristicRing, TwoAdicField};
use p3_uni_stark::SymbolicExpression;
use p3_util::reverse_bits_len;
use sha3::{Digest, Keccak256};

use crate::config::{EXT_DEGREE, Profile, SALT};
use crate::consolidate::ConsolidateAir;
use crate::evm::constraints::{self, Env};
use crate::evm::encode::{from_monty, monty, put_ef};
use crate::evm::shape::{DB, EB, FB, Shape};
use crate::evm::transcript::{Event, P, Transcript};
use crate::transact::TransactAir;
use crate::{EF, F};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerifyError {
    /// Calldata shorter than the fixed part, or the sibling stream not fully consumed.
    Length,
    /// A transcript-observed field element (opening, final polynomial, PoW witness) is >= p.
    NonCanonical,
    PublicValues,
    Pow,
    /// The out-of-domain point lies in the trace domain.
    OodPoint,
    Constraints,
    /// A query point coincides with an opening point.
    DeepPoint,
    /// Two openings of the same leaf differ.
    Duplicate,
    Merkle,
    FinalPoly,
}

/// Challenges and intermediate values, for golden vectors and differential tests.
#[derive(Clone, Debug, Default)]
pub struct Trace {
    pub alpha: EF,
    pub zeta: EF,
    pub alpha_pcs: EF,
    pub betas: Vec<EF>,
    pub indices: Vec<usize>,
    pub quotient: EF,
    pub folded_constraints: EF,
}

/// The flat verifier of one AIR: its shape, symbolic constraints and periodic columns.
pub struct Verifier {
    pub shape: Shape,
    pub constraints: Vec<SymbolicExpression<F>>,
    pub periodic: Vec<Vec<F>>,
}

fn u32_at(cd: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(cd[off..off + 4].try_into().unwrap())
}

/// A Merkle-opened element (Montgomery form): any u32 is read modulo p, as the commitment binds
/// the bytes themselves.
fn f_any(cd: &[u8], off: usize) -> F {
    from_monty(u32_at(cd, off))
}

/// A transcript-observed element (Montgomery form): must be < p, as Plonky3 only ever absorbs
/// reduced Montgomery words; anything else would let a prover re-roll challenges.
fn f_canon(cd: &[u8], off: usize) -> Result<F, VerifyError> {
    let v = u32_at(cd, off);
    if v >= P {
        return Err(VerifyError::NonCanonical);
    }
    Ok(from_monty(v))
}

fn ef_canon(cd: &[u8], off: usize) -> Result<EF, VerifyError> {
    let c: Vec<F> = (0..EXT_DEGREE)
        .map(|i| f_canon(cd, off + FB * i))
        .collect::<Result<_, _>>()?;
    Ok(EF::from_basis_coefficients_slice(&c).unwrap())
}

fn ef_any(cd: &[u8], off: usize) -> EF {
    let c: Vec<F> = (0..EXT_DEGREE).map(|i| f_any(cd, off + FB * i)).collect();
    EF::from_basis_coefficients_slice(&c).unwrap()
}

fn keccak(bytes: &[u8]) -> [u8; 32] {
    Keccak256::digest(bytes).into()
}

/// Digest of a FRI commit-phase leaf exactly as the Solidity verifiers hash it (SPEC §0.9,
/// §A.6). `cd[start..end]` holds the leaf's other values (Montgomery words, possibly
/// non-canonical) and then whatever the leaf hashes after them (the salt of a hiding
/// commitment); the verifier's own folded value `own` goes in at position `pos`, written
/// canonically. The calldata bytes are hashed as sent: folding reads them modulo p, but the
/// commitment binds the bytes, so an alias `v + p` is another leaf.
pub fn fri_leaf_digest(cd: &[u8], start: usize, end: usize, pos: usize, own: &EF) -> [u8; 32] {
    let at = start + pos * EB;
    let mut own_bytes = Vec::with_capacity(EB);
    put_ef(&mut own_bytes, own);
    let mut h = Keccak256::new();
    h.update(&cd[start..at]);
    h.update(&own_bytes);
    h.update(&cd[at..end]);
    h.finalize().into()
}

fn compress(l: &[u8; 32], r: &[u8; 32]) -> [u8; 32] {
    let mut h = Keccak256::new();
    h.update(l);
    h.update(r);
    h.finalize().into()
}

/// Reads the Merkle sibling stream in order.
struct Siblings<'a> {
    cd: &'a [u8],
    pos: usize,
}

impl Siblings<'_> {
    fn next(&mut self) -> Result<[u8; 32], VerifyError> {
        if self.pos + DB > self.cd.len() {
            return Err(VerifyError::Length);
        }
        let d = self.cd[self.pos..self.pos + DB].try_into().unwrap();
        self.pos += DB;
        Ok(d)
    }
}

/// Pruned multi-path check of `t` binary keccak trees (cap height 0) of equal height opened at
/// the same indices, walked in lockstep.
///
/// Leaves are (index, digest) per tree, duplicates allowed if equal. Level by level, the sorted
/// frontier is merged pairwise; a node whose sibling is not in the frontier takes the next `t`
/// streamed siblings (tree 0, 1, ...). For one tree this is Plonky3's `walk_frontier` order
/// (level, then position); for several, the trees' streams are interleaved sibling by sibling.
fn merkle(
    roots: &[&[u8]],
    log_height: usize,
    leaves: &[Vec<(usize, [u8; 32])>],
    sib: &mut Siblings,
) -> Result<(), VerifyError> {
    let t = roots.len();
    let n = leaves[0].len();
    assert!(
        leaves
            .iter()
            .all(|l| l.len() == n && l.iter().zip(&leaves[0]).all(|(a, b)| a.0 == b.0))
    );
    let mut perm: Vec<usize> = (0..n).collect();
    perm.sort_by_key(|&q| leaves[0][q].0);
    let mut nodes: Vec<(usize, Vec<[u8; 32]>)> = Vec::with_capacity(n);
    for q in perm {
        let i = leaves[0][q].0;
        let ds: Vec<[u8; 32]> = (0..t).map(|b| leaves[b][q].1).collect();
        match nodes.last() {
            Some((j, e)) if *j == i => {
                if *e != ds {
                    return Err(VerifyError::Duplicate);
                }
            }
            _ => nodes.push((i, ds)),
        }
    }
    for _ in 0..log_height {
        let mut parents = Vec::with_capacity(nodes.len());
        let mut k = 0;
        while k < nodes.len() {
            let i = nodes[k].0;
            let hs: Vec<[u8; 32]> = if i & 1 == 0 && k + 1 < nodes.len() && nodes[k + 1].0 == i + 1
            {
                k += 2;
                (0..t)
                    .map(|b| compress(&nodes[k - 2].1[b], &nodes[k - 1].1[b]))
                    .collect()
            } else {
                k += 1;
                let mut hs = Vec::with_capacity(t);
                for b in 0..t {
                    let s = sib.next()?;
                    let d = &nodes[k - 1].1[b];
                    hs.push(if i & 1 == 0 {
                        compress(d, &s)
                    } else {
                        compress(&s, d)
                    });
                }
                hs
            };
            parents.push((i >> 1, hs));
        }
        nodes = parents;
    }
    if nodes.len() != 1 || nodes[0].0 != 0 || (0..t).any(|b| nodes[0].1[b][..] != roots[b][..]) {
        return Err(VerifyError::Merkle);
    }
    Ok(())
}

/// Plonky3's `lagrange_interpolate_at`.
fn lagrange(xs: &[F], ys: &[EF], z: EF) -> EF {
    let mut acc = EF::ZERO;
    for (i, (&xi, &yi)) in xs.iter().zip(ys).enumerate() {
        let mut num = EF::ONE;
        let mut den = F::ONE;
        for (j, &xj) in xs.iter().enumerate() {
            if j != i {
                num *= z - EF::from(xj);
                den *= xi - xj;
            }
        }
        acc += yi * num * EF::from(den.inverse());
    }
    acc
}

pub fn fold_row_pub(
    index: usize,
    log_height: usize,
    log_arity: usize,
    beta: EF,
    evals: &[EF],
) -> EF {
    fold_row(index, log_height, log_arity, beta, evals)
}

/// `TwoAdicFriFolding::fold_row`: interpolate the coset of `arity` points above `index` at beta.
fn fold_row(index: usize, log_height: usize, log_arity: usize, beta: EF, evals: &[EF]) -> EF {
    let arity = 1 << log_arity;
    let start = F::two_adic_generator(log_height + log_arity)
        .exp_u64(reverse_bits_len(index, log_height) as u64);
    let g = F::two_adic_generator(log_arity);
    let mut xs: Vec<F> = (0..arity).map(|j| start * g.exp_u64(j as u64)).collect();
    let mut perm = xs.clone();
    for (j, x) in perm.iter_mut().enumerate() {
        *x = xs[reverse_bits_len(j, log_arity)];
    }
    xs = perm;
    lagrange(&xs, evals, beta)
}

/// The same fold as `fold_row`, computed the way the Solidity verifier does: an inverse DFT of the
/// natural-order coset values (the evals arrive bit-reversed, which radix-2 DIT consumes
/// directly), then Horner at y = beta / s, scaled by 1/arity.
pub fn fold_row_idft(
    index: usize,
    log_height: usize,
    log_arity: usize,
    beta: EF,
    evals: &[EF],
) -> EF {
    let arity = 1usize << log_arity;
    let s = F::two_adic_generator(log_height + log_arity)
        .exp_u64(reverse_bits_len(index, log_height) as u64);
    let winv = F::two_adic_generator(log_arity).inverse();
    let mut a = evals.to_vec();
    let mut len = 2;
    while len <= arity {
        let half = len / 2;
        let wl = winv.exp_u64((arity / len) as u64);
        for start in (0..arity).step_by(len) {
            let mut tw = F::ONE;
            for k in 0..half {
                let u = a[start + k];
                let v = a[start + k + half] * tw;
                a[start + k] = u + v;
                a[start + k + half] = u - v;
                tw *= wl;
            }
        }
        len *= 2;
    }
    let y = beta * EF::from(s.inverse());
    let mut acc = EF::ZERO;
    for m in (0..arity).rev() {
        acc = acc * y + a[m];
    }
    acc * EF::from(F::from_usize(arity).inverse())
}

impl Verifier {
    /// The `TransactAir<2, 3>` verifier.
    pub fn transact(profile: &Profile) -> Self {
        let air = TransactAir::<2, 3>::new();
        let constraints = constraints::transact_constraints(&air);
        let periodic = air.periodic_columns().into_owned();
        Self {
            shape: Shape::transact(profile),
            constraints,
            periodic,
        }
    }

    /// The `ConsolidateAir<8, 1>` verifier. The AIR declares 15 of its periodic columns with
    /// period 64; here every column is repeated to the trace height (the same polynomial).
    pub fn consolidate(profile: &Profile) -> Self {
        let air = ConsolidateAir::<8, 1>::new();
        let constraints = constraints::consolidate_constraints(&air);
        let rows = air.layout.rows;
        let periodic = air
            .periodic_columns()
            .iter()
            .map(|c| (0..rows).map(|r| c[r % c.len()]).collect())
            .collect();
        Self {
            shape: Shape::consolidate(profile),
            constraints,
            periodic,
        }
    }

    pub fn verify(&self, cd: &[u8], pv: &[F]) -> Result<Trace, VerifyError> {
        self.run(cd, pv, &mut Transcript::new())
    }

    /// Verify and record every transcript byte (returned also on rejection).
    pub fn verify_recording(
        &self,
        cd: &[u8],
        pv: &[F],
    ) -> (Result<Trace, VerifyError>, Vec<Event>) {
        let mut tr = Transcript::recording();
        let r = self.run(cd, pv, &mut tr);
        (r, tr.log.take().unwrap_or_default())
    }

    fn run(&self, cd: &[u8], pv: &[F], tr: &mut Transcript) -> Result<Trace, VerifyError> {
        let s = &self.shape;
        let prof = &s.profile;
        let head = s.head();
        if cd.len() < head.siblings || !(cd.len() - head.siblings).is_multiple_of(DB) {
            return Err(VerifyError::Length);
        }
        if pv.len() != s.num_public() {
            return Err(VerifyError::PublicValues);
        }

        // --- STARK transcript: trace commitment, public values -> alpha; quotient and random
        //     commitments -> zeta.
        tr.observe(&s.seed_stark);
        tr.observe(&cd[0..DB]);
        for x in pv {
            tr.observe(&monty(*x).to_le_bytes());
        }
        let alpha = tr.sample_ef();
        tr.observe(&cd[DB..3 * DB]);
        let zeta = tr.sample_ef();

        // --- PCS transcript: claimed openings -> alpha_pcs.
        let opened: Vec<EF> = (0..s.num_opened())
            .map(|i| ef_canon(cd, head.opened + EB * i))
            .collect::<Result<_, _>>()?;
        tr.observe(&s.seed_pcs);
        tr.observe(&cd[head.opened..head.fri_commits]);
        let alpha_pcs = tr.sample_ef();

        // --- FRI transcript: commit rounds -> betas; final polynomial; query PoW; indices.
        tr.observe(&s.seed_fri);
        let mut betas = Vec::with_capacity(s.log_arities.len());
        for r in 0..s.log_arities.len() {
            tr.observe(&cd[head.fri_commits + DB * r..head.fri_commits + DB * (r + 1)]);
            betas.push(tr.sample_ef());
        }
        let final_poly: Vec<EF> = (0..s.final_poly_len())
            .map(|i| ef_canon(cd, head.final_poly + EB * i))
            .collect::<Result<_, _>>()?;
        tr.observe(&cd[head.final_poly..head.pow]);
        let _ = f_canon(cd, head.pow)?;
        if !tr.check_pow(prof.query_pow_bits, u32_at(cd, head.pow)) {
            return Err(VerifyError::Pow);
        }
        let indices: Vec<usize> = (0..prof.num_queries)
            .map(|_| tr.sample_bits(s.log_lde))
            .collect();

        // --- Out-of-domain constraint check.
        let quotient = self.quotient(&opened, zeta);
        let folded = self.ood_check(&opened, pv, zeta, alpha)?;
        if folded.0 * folded.1 != quotient {
            return Err(VerifyError::Constraints);
        }

        // --- DEEP quotient per query (open_inputs).
        let n_ext = s.num_opened();
        let mut apow = Vec::with_capacity(n_ext);
        let mut a = EF::ONE;
        for _ in 0..n_ext {
            apow.push(a);
            a *= alpha_pcs;
        }
        let zeta_next = zeta * EF::from(F::two_adic_generator(s.log_n));
        let points: Vec<EF> = [zeta, zeta, zeta_next]
            .into_iter()
            .chain(core::iter::repeat_n(zeta, s.chunks))
            .collect();
        // (batch, matrix) read by each opening point.
        let point_mat: Vec<(usize, usize)> = [(0, 0), (1, 0), (1, 0)]
            .into_iter()
            .chain((0..s.chunks).map(|m| (2, m)))
            .collect();
        let mut offsets = Vec::with_capacity(s.num_points());
        let mut sum_at_z = Vec::with_capacity(s.num_points());
        let mut off = 0;
        for &wdt in &s.point_widths {
            offsets.push(off);
            sum_at_z.push(
                (0..wdt)
                    .map(|k| apow[off + k] * opened[off + k])
                    .sum::<EF>(),
            );
            off += wdt;
        }

        let g_lde = F::two_adic_generator(s.log_lde);
        let mut sib = Siblings {
            cd,
            pos: head.siblings,
        };
        let mut batch_leaves: Vec<Vec<(usize, [u8; 32])>> = vec![Vec::new(); 3];
        let mut fri_leaves: Vec<Vec<(usize, [u8; 32])>> = vec![Vec::new(); s.log_arities.len()];
        let log_final = prof.log_blowup + prof.log_final_poly_len;

        for (q, &index) in indices.iter().enumerate() {
            let qbase = head.queries + q * head.per_query;
            // Leaf preimages of the three input batches; matrix rows start at these offsets.
            let mut mat_off: Vec<Vec<usize>> = Vec::with_capacity(3);
            let mut p = qbase;
            for b in 0..3 {
                let start = p;
                let mut offs = Vec::new();
                for &wdt in &s.batch_widths[b] {
                    offs.push(p);
                    p += (wdt + SALT) * FB;
                }
                batch_leaves[b].push((index, keccak(&cd[start..p])));
                mat_off.push(offs);
            }

            let x = F::GENERATOR * g_lde.exp_u64(reverse_bits_len(index, s.log_lde) as u64);
            let mut ro = EF::ZERO;
            for pt in 0..s.num_points() {
                let den = points[pt] - EF::from(x);
                if den.is_zero() {
                    return Err(VerifyError::DeepPoint);
                }
                let (b, m) = point_mat[pt];
                let row = mat_off[b][m];
                let sum_at_x: EF = (0..s.point_widths[pt])
                    .map(|k| apow[offsets[pt] + k] * f_any(cd, row + FB * k))
                    .sum();
                ro += (sum_at_z[pt] - sum_at_x) * den.inverse();
            }

            // FRI folding along this query.
            let mut folded_eval = ro;
            let mut idx = index;
            let mut log_h = s.log_lde;
            for (r, &la) in s.log_arities.iter().enumerate() {
                let arity = 1 << la;
                let pos = idx % arity;
                let mut evals = Vec::with_capacity(arity);
                let mut sp = p;
                for j in 0..arity {
                    if j == pos {
                        evals.push(folded_eval);
                    } else {
                        evals.push(ef_any(cd, sp));
                        sp += EB;
                    }
                }
                let end = sp + SALT * FB;
                let leaf = fri_leaf_digest(cd, p, end, pos, &folded_eval);
                p = end;
                idx >>= la;
                log_h -= la;
                fri_leaves[r].push((idx, leaf));
                folded_eval = fold_row(idx, log_h, la, betas[r], &evals);
            }
            debug_assert_eq!(log_h, log_final);
            let xf =
                F::two_adic_generator(s.log_lde).exp_u64(reverse_bits_len(idx, s.log_lde) as u64);
            let fin = final_poly
                .iter()
                .rev()
                .fold(EF::ZERO, |acc, c| acc * EF::from(xf) + *c);
            if fin != folded_eval {
                return Err(VerifyError::FinalPoly);
            }
        }

        // --- Merkle paths: the three input batches together (one interleaved stream), then FRI rounds.
        let roots = [&cd[2 * DB..3 * DB], &cd[0..DB], &cd[DB..2 * DB]];
        merkle(&roots, s.log_lde, &batch_leaves, &mut sib)?;
        let mut log_h = s.log_lde;
        for (r, &la) in s.log_arities.iter().enumerate() {
            log_h -= la;
            let root = &cd[head.fri_commits + DB * r..head.fri_commits + DB * (r + 1)];
            merkle(&[root], log_h, &fri_leaves[r..r + 1], &mut sib)?;
        }
        if sib.pos != cd.len() {
            return Err(VerifyError::Length);
        }

        Ok(Trace {
            alpha,
            zeta,
            alpha_pcs,
            betas,
            indices,
            quotient,
            folded_constraints: folded.0,
        })
    }

    /// (folded constraints at zeta, 1 / Z_H(zeta)).
    fn ood_check(
        &self,
        opened: &[EF],
        pv: &[F],
        zeta: EF,
        alpha: EF,
    ) -> Result<(EF, EF), VerifyError> {
        let s = &self.shape;
        let zh = zeta.exp_power_of_2(s.log_n) - EF::ONE;
        if zh.is_zero() {
            return Err(VerifyError::OodPoint);
        }
        let g_inv = F::two_adic_generator(s.log_n).inverse();
        let periodic = constraints::periodic_at(&self.periodic, s.log_n, zeta);
        let w = s.width;
        // Trace values follow the random point's values in the claimed openings.
        let local = &opened[s.point_widths[0]..s.point_widths[0] + w];
        let next_off = s.point_widths[0] + s.point_widths[1];
        let next = &opened[next_off..next_off + w];
        let env = Env {
            local,
            next,
            periodic: &periodic,
            public: pv,
            is_first: zh * (zeta - EF::ONE).inverse(),
            is_last: zh * (zeta - EF::from(g_inv)).inverse(),
            is_transition: zeta - EF::from(g_inv),
        };
        Ok((
            constraints::fold(&self.constraints, &env, alpha),
            zh.inverse(),
        ))
    }

    /// Quotient at zeta from its chunks (`recompose_quotient_from_chunks`).
    fn quotient(&self, opened: &[EF], zeta: EF) -> EF {
        let s = &self.shape;
        let n = s.chunks;
        let log_chunks = n.ilog2() as usize;
        // Quotient domain: coset GENERATOR·H of size 2^(degree_bits + log_chunks - 1), split into
        // `n` cosets of size 2^log_n with shifts GENERATOR·g^i.
        let log_q = s.degree_bits + log_chunks - 1;
        let g = F::two_adic_generator(log_q);
        let shifts: Vec<F> = (0..n).map(|i| F::GENERATOR * g.exp_u64(i as u64)).collect();
        let van =
            |shift: F, x: EF| (x * EF::from(shift.inverse())).exp_power_of_2(s.log_n) - EF::ONE;
        let mut off = s.point_widths[0] + s.point_widths[1] + s.point_widths[2];
        let mut q = EF::ZERO;
        for i in 0..n {
            let mut zp = EF::ONE;
            for j in 0..n {
                if j != i {
                    zp *= van(shifts[j], zeta) * van(shifts[j], EF::from(shifts[i])).inverse();
                }
            }
            let chunk: EF = (0..EXT_DEGREE)
                .map(|k| {
                    opened[off + k] * <EF as BasedVectorSpace<F>>::ith_basis_element(k).unwrap()
                })
                .sum();
            q += zp * chunk;
            off += s.point_widths[3 + i];
        }
        q
    }
}
