//! Loop-structured fold of the Poseidon1-16 constraints, the first 148 of every AIR: the
//! algorithm the Solidity verifiers run, written with the same constant tables (`Tables`), and
//! tested equal to the symbolic constraints' Horner fold.
//!
//! Order, each folded as acc = acc·alpha + c: 4 initial full rounds × 16, 20 partial rounds × 1,
//! 4 terminal × 16; full: c_i = (M·(s + rc)^3)_i - post_i; partial: c = s_0^3 - post_sbox.

use p3_field::PrimeCharacteristicRing;

use seal_air::constraints::poseidon::poseidon1_constants;
use seal_air::trace::poseidon::{HALF_FULL, PARTIAL};

use crate::{EF, F};

const W: usize = 16;

/// Column offsets in the Poseidon1-16 trace block (`Poseidon1Cols<_, 16, 3, 0, 4, 20>`).
pub const COL_INPUTS: usize = 0;
pub const COL_BEGIN: usize = COL_INPUTS + W;
pub const COL_PARTIAL: usize = COL_BEGIN + HALF_FULL * W;
pub const COL_END: usize = COL_PARTIAL + PARTIAL;

/// The Poseidon1 constants exactly as the AIR consumes them.
#[derive(Clone, Debug)]
pub struct Tables {
    /// Full-round constants: 4 initial then 4 terminal rounds.
    pub rc_full: Vec<[F; W]>,
    /// Dense MDS, out_i = Σ_j mds[i][j]·in_j (circulant, entries < 2^7).
    pub mds: [[F; W]; W],
    pub first_round_constants: [F; W],
    pub m_i: [[F; W]; W],
    /// Scalar constants of partial rounds 0..18.
    pub partial_rc: Vec<F>,
    pub sparse_first_row: Vec<[F; W]>,
    pub v: Vec<[F; W]>,
}

impl Tables {
    pub fn new() -> Self {
        let (full, partial) = poseidon1_constants();
        let rc_full = full
            .initial
            .iter()
            .chain(full.terminal.iter())
            .copied()
            .collect();
        Self {
            rc_full,
            mds: full.dense_mds,
            first_round_constants: partial.first_round_constants,
            m_i: partial.m_i,
            partial_rc: partial.round_constants.clone(),
            sparse_first_row: partial.sparse_first_row.clone(),
            v: partial.v.clone(),
        }
    }
}

impl Default for Tables {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
fn mat(m: &[[F; W]; W], s: &[EF; W]) -> [EF; W] {
    core::array::from_fn(|i| (0..W).map(|j| s[j] * m[i][j]).sum())
}

/// Number of variables of the partial-round affine maps: the 16 state values entering the
/// partial rounds (posts of the last initial full round) then the 20 partial posts.
pub const AFF_VARS: usize = W + PARTIAL;

/// The partial rounds as affine maps (exact over any extension, as they are linear algebra over F
/// with the S-box outputs as free variables).
/// * `inputs[r]`: the S-box input of partial round r: 16 + r coefficients (x_0..x_15,
///   post_0..post_{r-1}) then the constant.
/// * `outputs[i]`: state element i after the partial rounds: 36 coefficients then the constant.
#[derive(Clone, Debug)]
pub struct PartialAffine {
    pub inputs: Vec<Vec<F>>,
    pub outputs: Vec<Vec<F>>,
}

pub fn partial_affine(t: &Tables) -> PartialAffine {
    type V = Vec<F>; // AFF_VARS coefficients then the constant
    let unit = |k: usize| {
        let mut v = vec![F::ZERO; AFF_VARS + 1];
        v[k] = F::ONE;
        v
    };
    let lin = |row: &[F; W], st: &[V]| -> V {
        (0..=AFF_VARS)
            .map(|k| (0..W).map(|j| row[j] * st[j][k]).sum())
            .collect()
    };
    let mut st: Vec<V> = (0..W).map(unit).collect();
    for i in 0..W {
        st[i][AFF_VARS] += t.first_round_constants[i];
    }
    st = (0..W).map(|i| lin(&t.m_i[i], &st)).collect();
    let mut inputs = Vec::with_capacity(PARTIAL);
    for r in 0..PARTIAL {
        let mut row = st[0][..W + r].to_vec();
        debug_assert!(st[0][W + r..AFF_VARS].iter().all(|c| *c == F::ZERO));
        row.push(st[0][AFF_VARS]);
        inputs.push(row);
        let mut s0 = unit(W + r);
        if r < PARTIAL - 1 {
            s0[AFF_VARS] += t.partial_rc[r];
        }
        st[0] = s0.clone();
        let new0 = lin(&t.sparse_first_row[r], &st);
        for i in 1..W {
            for k in 0..=AFF_VARS {
                let d = s0[k] * t.v[r][i - 1];
                st[i][k] += d;
            }
        }
        st[0] = new0;
    }
    PartialAffine {
        inputs,
        outputs: st,
    }
}

/// `V_j = Σ_i mds[i][j]·alpha^(15 - i)`: Σ_i alpha^(15-i)·(M·c)_i = Σ_j c_j·V_j.
pub fn round_weights(t: &Tables, alpha: EF) -> [EF; W] {
    let pw: Vec<EF> = alpha.powers().take(W).collect();
    core::array::from_fn(|j| (0..W).map(|i| pw[W - 1 - i] * t.mds[i][j]).sum())
}

/// The Poseidon constraints' fold as the Solidity verifier computes it: full rounds through the
/// weights `V_j` (no MDS on extension values), partial rounds through `PartialAffine`.
/// Returns the accumulator after the 148 Poseidon constraints.
pub fn fold_poseidon_fast(t: &Tables, aff: &PartialAffine, local: &[EF], alpha: EF) -> EF {
    let v = round_weights(t, alpha);
    let a16 = alpha.exp_u64(W as u64);
    let mut acc = EF::ZERO;
    let full_round = |acc: &mut EF, state: &mut [EF; W], round: usize, post_col: usize| {
        let mut sum = EF::ZERO;
        for j in 0..W {
            sum += (state[j] + t.rc_full[round][j]).cube() * v[j];
        }
        let mut h = EF::ZERO;
        for i in 0..W {
            h = h * alpha + local[post_col + i];
            state[i] = local[post_col + i];
        }
        *acc = *acc * a16 + (sum - h);
    };
    let mut state: [EF; W] = core::array::from_fn(|i| local[COL_INPUTS + i]);
    for r in 0..HALF_FULL {
        full_round(&mut acc, &mut state, r, COL_BEGIN + r * W);
    }
    let mut vars: Vec<EF> = state.to_vec();
    for r in 0..PARTIAL {
        let row = &aff.inputs[r];
        let x: EF = (0..W + r).map(|k| vars[k] * row[k]).sum::<EF>() + row[W + r];
        let post = local[COL_PARTIAL + r];
        acc = acc * alpha + (x.cube() - post);
        vars.push(post);
    }
    state = core::array::from_fn(|i| {
        let row = &aff.outputs[i];
        (0..AFF_VARS).map(|k| vars[k] * row[k]).sum::<EF>() + row[AFF_VARS]
    });
    for r in 0..HALF_FULL {
        full_round(&mut acc, &mut state, HALF_FULL + r, COL_END + r * W);
    }
    acc
}

/// The accumulator after the Poseidon constraints, folded one constraint at a time (the
/// reference for `fold_poseidon_fast`).
#[cfg(test)]
pub fn fold_poseidon_reference(t: &Tables, local: &[EF], alpha: EF) -> EF {
    let mut acc = EF::ZERO;
    let mut push = |c: EF| acc = acc * alpha + c;
    let full_round =
        |state: &mut [EF; W], round: usize, post_col: usize, push: &mut dyn FnMut(EF)| {
            let cubed: [EF; W] = core::array::from_fn(|i| (state[i] + t.rc_full[round][i]).cube());
            let out = mat(&t.mds, &cubed);
            for i in 0..W {
                push(out[i] - local[post_col + i]);
                state[i] = local[post_col + i];
            }
        };
    let mut state: [EF; W] = core::array::from_fn(|i| local[COL_INPUTS + i]);
    for r in 0..HALF_FULL {
        full_round(&mut state, r, COL_BEGIN + r * W, &mut push);
    }
    for i in 0..W {
        state[i] += t.first_round_constants[i];
    }
    state = mat(&t.m_i, &state);
    for r in 0..PARTIAL {
        let post = local[COL_PARTIAL + r];
        push(state[0].cube() - post);
        let mut s0 = post;
        if r < PARTIAL - 1 {
            s0 += t.partial_rc[r];
        }
        state[0] = s0;
        let new0: EF = (0..W).map(|j| state[j] * t.sparse_first_row[r][j]).sum();
        for i in 1..W {
            state[i] += s0 * t.v[r][i - 1];
        }
        state[0] = new0;
    }
    for r in 0..HALF_FULL {
        full_round(&mut state, HALF_FULL + r, COL_END + r * W, &mut push);
    }
    acc
}

#[cfg(test)]
mod tests {
    use super::*;
    use p3_field::PrimeCharacteristicRing;
    use rand::RngExt;

    #[test]
    fn fast_poseidon_fold_equals_reference() {
        let t = Tables::new();
        let aff = partial_affine(&t);
        let mut rng = crate::tests_rng::seeded(7);
        for _ in 0..3 {
            let local: Vec<EF> = (0..COL_END + HALF_FULL * W).map(|_| rng.random()).collect();
            let alpha: EF = rng.random();
            assert_eq!(
                fold_poseidon_fast(&t, &aff, &local, alpha),
                fold_poseidon_reference(&t, &local, alpha)
            );
        }
        let _ = EF::ONE;
    }
}
