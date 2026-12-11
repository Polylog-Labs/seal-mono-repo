//! Flat verifier of a batch root proof over its calldata encoding: the executable specification
//! of the Solidity root verifier. Each step mirrors Plonky3 0.9.0-rc.2 `verify_batch` (keccak
//! `TwoAdicFriPcs`, LogUp lookups, `verify_fri`, `open_inputs`, `fold_query` and the pruned
//! multi-height MMCS check) for the fixed shape of a [`RootKey`].

use p3_field::{BasedVectorSpace, Field, PrimeCharacteristicRing, TwoAdicField};
use p3_util::reverse_bits_len;
use seal_core::evm::transcript::{Event, P, Transcript};
use seal_core::evm::verify::fold_row_pub;
use sha3::{Digest, Keccak256};

use crate::cfg::{EF, F};
use crate::evm::encode::{DB, EB, FB, Layout, MAIN, PERM, QUOT, monty, put_ef};
use crate::evm::key::{Node, RootKey};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerifyError {
    /// Calldata shorter than the fixed part, or the sibling stream not fully consumed.
    Length,
    /// A transcript-observed field element (terminal, opening, final polynomial, PoW witness)
    /// is not a reduced Montgomery word.
    NonCanonical,
    PublicValues,
    Pow,
    /// The out-of-domain point lies in a trace domain.
    OodPoint,
    /// The constraints of a table do not match its quotient at zeta.
    Constraints(usize),
    /// The lookup terminals do not sum to zero.
    TerminalSum,
    /// A query point coincides with an opening point.
    DeepPoint,
    /// The reduced opening of a height-1 (blowup-height) group is not zero.
    ZeroOpening,
    /// Two openings of the same Merkle node differ.
    Duplicate,
    Merkle,
    FinalPoly,
}

/// Challenges and intermediate values, for golden vectors and differential tests.
#[derive(Clone, Debug, Default)]
pub struct Trace {
    pub lookup_alpha: EF,
    pub lookup_beta: EF,
    pub alpha: EF,
    pub zeta: EF,
    pub alpha_pcs: EF,
    pub betas: Vec<EF>,
    pub indices: Vec<usize>,
    /// Per table: recomposed quotient at zeta and the folded constraints.
    pub quotients: Vec<EF>,
    pub folded: Vec<EF>,
}

/// Three independently transportable parts of the same root proof. Each opening contains
/// its roots, the transcript indices, slot-major leaf hashes and its original sibling stream.
#[derive(Default)]
pub struct PathProof {
    pub prefix: Vec<u8>,
    pub inputs: Vec<u8>,
    pub fri: Vec<u8>,
}

pub struct Verifier {
    pub key: RootKey,
    pub layout: Layout,
}

fn u32_at(cd: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(cd[off..off + 4].try_into().unwrap())
}

fn from_monty(m: u32) -> F {
    F::from_u64(m as u64) * F::from_u64(1 << 32).inverse()
}

/// A Merkle-opened element: any u32, read modulo p (the commitment binds the bytes).
fn f_any(cd: &[u8], off: usize) -> F {
    from_monty(u32_at(cd, off))
}

fn f_canon(cd: &[u8], off: usize) -> Result<F, VerifyError> {
    let v = u32_at(cd, off);
    if v >= P {
        return Err(VerifyError::NonCanonical);
    }
    Ok(from_monty(v))
}

fn ef_canon(cd: &[u8], off: usize) -> Result<EF, VerifyError> {
    let c: Vec<F> = (0..5)
        .map(|i| f_canon(cd, off + FB * i))
        .collect::<Result<_, _>>()?;
    Ok(EF::from_basis_coefficients_slice(&c).unwrap())
}

pub fn ef_any(cd: &[u8], off: usize) -> EF {
    let c: Vec<F> = (0..5).map(|i| f_any(cd, off + FB * i)).collect();
    EF::from_basis_coefficients_slice(&c).unwrap()
}

fn keccak(bytes: &[u8]) -> [u8; 32] {
    Keccak256::digest(bytes).into()
}

fn compress(l: &[u8; 32], r: &[u8; 32]) -> [u8; 32] {
    let mut h = Keccak256::new();
    h.update(l);
    h.update(r);
    h.finalize().into()
}

/// Σ_k v_k·X^k: an extension value from the openings of its 5 committed base columns.
pub fn recompose(v: &[EF]) -> EF {
    v.iter()
        .enumerate()
        .map(|(k, x)| *x * <EF as BasedVectorSpace<F>>::ith_basis_element(k).unwrap())
        .sum()
}

pub struct Siblings<'a> {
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

/// One opened tree for [`merkle`]: per query, the digest of each height group (tallest first:
/// the leaf, then one injection per lower group), with the groups' log heights.
pub struct Tree<'a> {
    pub root: &'a [u8],
    pub heights: Vec<usize>,
    pub digests: Vec<Vec<[u8; 32]>>,
}

/// Pruned multi-path check of trees of equal height opened at the same `indices`, walked in
/// lockstep (Plonky3's `walk_pruned_frontier` per tree, one interleaved sibling stream).
///
/// Level by level the sorted frontier is merged pairwise; a node whose sibling is not in the
/// frontier takes the next sibling of every tree (tree 0, 1, ...). After a level, a tree with a
/// matrix group at the new height injects `compress(node, group digest)`, the group digest
/// taken from the node's first query; every other query in the node must agree with it.
pub fn merkle(
    trees: &[Tree],
    log_height: usize,
    indices: &[usize],
    sib: &mut Siblings,
) -> Result<(), VerifyError> {
    let t = trees.len();
    let mut order: Vec<usize> = (0..indices.len()).collect();
    order.sort_by_key(|&q| indices[q]);
    // (index, member queries, digest per tree)
    let mut nodes: Vec<(usize, Vec<usize>, Vec<[u8; 32]>)> = Vec::new();
    for q in order {
        assert!(trees.iter().all(|tr| tr.heights[0] == log_height));
        match nodes.last_mut() {
            Some((i, members, _)) if *i == indices[q] => {
                let lead = members[0];
                if trees
                    .iter()
                    .any(|tr| tr.digests[q][0] != tr.digests[lead][0])
                {
                    return Err(VerifyError::Duplicate);
                }
                members.push(q);
            }
            _ => nodes.push((
                indices[q],
                vec![q],
                trees.iter().map(|tr| tr.digests[q][0]).collect(),
            )),
        }
    }
    let mut next_group = vec![1usize; t];
    for level in 0..log_height {
        let mut parents: Vec<(usize, Vec<usize>, Vec<[u8; 32]>)> = Vec::with_capacity(nodes.len());
        let mut k = 0;
        while k < nodes.len() {
            let i = nodes[k].0;
            if i & 1 == 0 && k + 1 < nodes.len() && nodes[k + 1].0 == i + 1 {
                let hs = (0..t)
                    .map(|b| compress(&nodes[k].2[b], &nodes[k + 1].2[b]))
                    .collect();
                let mut m = nodes[k].1.clone();
                m.extend_from_slice(&nodes[k + 1].1);
                parents.push((i >> 1, m, hs));
                k += 2;
            } else {
                let mut hs = Vec::with_capacity(t);
                for b in 0..t {
                    let s = sib.next()?;
                    let d = &nodes[k].2[b];
                    hs.push(if i & 1 == 0 {
                        compress(d, &s)
                    } else {
                        compress(&s, d)
                    });
                }
                parents.push((i >> 1, nodes[k].1.clone(), hs));
                k += 1;
            }
        }
        nodes = parents;
        let h = log_height - level - 1;
        for (b, tr) in trees.iter().enumerate() {
            let g = next_group[b];
            if g < tr.heights.len() && tr.heights[g] == h {
                for node in nodes.iter_mut() {
                    let lead = node.1[0];
                    let d = tr.digests[lead][g];
                    if node.1.iter().any(|&q| tr.digests[q][g] != d) {
                        return Err(VerifyError::Duplicate);
                    }
                    node.2[b] = compress(&node.2[b], &d);
                }
                next_group[b] += 1;
            }
        }
    }
    for (b, tr) in trees.iter().enumerate() {
        assert_eq!(next_group[b], tr.heights.len(), "every group injected");
    }
    if nodes.len() != 1 || nodes[0].0 != 0 || (0..t).any(|b| nodes[0].2[b][..] != trees[b].root[..])
    {
        return Err(VerifyError::Merkle);
    }
    Ok(())
}

/// Values a table's constraint program reads at zeta.
pub struct Env<'a> {
    pub main: [&'a [EF]; 2],
    pub prep: [&'a [EF]; 2],
    pub perm: [&'a [EF]; 2],
    pub public: &'a [F],
    pub challenges: &'a [EF],
    pub terminal: EF,
    pub is_first: EF,
    pub is_last: EF,
    pub is_transition: EF,
}

/// Horner fold of a table's constraints (`acc = acc·alpha + c`, global order).
pub fn eval_program(nodes: &[Node], roots: &[u32], env: &Env, alpha: EF) -> EF {
    let mut v: Vec<EF> = Vec::with_capacity(nodes.len());
    let c = |x: u32| F::new(x);
    for n in nodes {
        let x = match *n {
            Node::Main { col, next } => env.main[next as usize][col as usize],
            Node::Prep { col, next } => env.prep[next as usize][col as usize],
            Node::Perm { col, next } => env.perm[next as usize][col as usize],
            Node::Public(i) => EF::from(env.public[i as usize]),
            Node::Challenge(i) => env.challenges[i as usize],
            Node::PermValue(i) => {
                assert_eq!(i, 0);
                env.terminal
            }
            Node::IsFirst => env.is_first,
            Node::IsLast => env.is_last,
            Node::IsTransition => env.is_transition,
            Node::Const(k) => EF::from(c(k)),
            Node::ExtConst(k) => EF::from_basis_coefficients_fn(|i| c(k[i])),
            Node::Add(a, b) => v[a as usize] + v[b as usize],
            Node::Sub(a, b) => v[a as usize] - v[b as usize],
            Node::Mul(a, b) => v[a as usize] * v[b as usize],
            Node::Neg(a) => -v[a as usize],
        };
        v.push(x);
    }
    roots
        .iter()
        .fold(EF::ZERO, |acc, &r| acc * alpha + v[r as usize])
}

impl Verifier {
    pub fn new(key: RootKey) -> Self {
        let layout = Layout::new(&key);
        Self { key, layout }
    }

    pub fn verify(&self, cd: &[u8], pv: &[F]) -> Result<Trace, VerifyError> {
        self.run(cd, pv, &mut Transcript::new(), None)
    }

    pub fn verify_recording(
        &self,
        cd: &[u8],
        pv: &[F],
    ) -> (Result<Trace, VerifyError>, Vec<Event>) {
        let mut tr = Transcript::recording();
        let r = self.run(cd, pv, &mut tr, None);
        (r, tr.log.take().unwrap_or_default())
    }

    pub fn verify_with_paths(
        &self,
        cd: &[u8],
        pv: &[F],
    ) -> Result<(Trace, PathProof), VerifyError> {
        let mut paths = PathProof::default();
        let trace = self.run(cd, pv, &mut Transcript::new(), Some(&mut paths))?;
        Ok((trace, paths))
    }

    fn run(
        &self,
        cd: &[u8],
        pv: &[F],
        tr: &mut Transcript,
        mut paths: Option<&mut PathProof>,
    ) -> Result<Trace, VerifyError> {
        let k = &self.key;
        let l = &self.layout;
        let fp = &k.fri;
        if cd.len() < l.siblings
            || !(cd.len() - l.siblings).is_multiple_of(DB)
            || cd[l.pow + FB..l.shared] != super::encode::ROOT_FORMAT
        {
            return Err(VerifyError::Length);
        }
        if pv.len() != k.statement_len() {
            return Err(VerifyError::PublicValues);
        }

        // --- Batch transcript.
        tr.observe(&k.seed_batch);
        for t in &k.tables {
            let mut b = monty(F::from_usize(t.log_n)).to_le_bytes().to_vec();
            b.extend_from_slice(&[0u8; 16]);
            tr.observe(&b);
        }
        tr.observe(&cd[MAIN..MAIN + DB]);
        let publics: Vec<Vec<F>> = k
            .tables
            .iter()
            .enumerate()
            .map(|(i, t)| {
                if i == k.statement_table {
                    pv.to_vec()
                } else {
                    t.public.iter().map(|&x| F::new(x)).collect()
                }
            })
            .collect();
        for vals in &publics {
            for x in vals {
                tr.observe(&monty(*x).to_le_bytes());
            }
        }
        tr.observe(&k.prep_commit);
        let lookup_alpha = tr.sample_ef();
        let lookup_beta = tr.sample_ef();
        tr.observe(&cd[PERM..PERM + DB]);
        let terminals: Vec<EF> = (0..l.n_terminals)
            .map(|i| ef_canon(cd, l.terminals + EB * i))
            .collect::<Result<_, _>>()?;
        tr.observe(&cd[l.terminals..l.opened]);
        let alpha = tr.sample_ef();
        tr.observe(&cd[QUOT..QUOT + DB]);
        let zeta = tr.sample_ef();

        // --- PCS transcript: the claim -> alpha_pcs.
        let opened: Vec<EF> = (0..l.n_opened)
            .map(|i| ef_canon(cd, l.opened + EB * i))
            .collect::<Result<_, _>>()?;
        tr.observe(&k.seed_pcs);
        tr.observe(&cd[l.opened..l.fri_commits]);
        let alpha_pcs = tr.sample_ef();

        // --- FRI transcript.
        tr.observe(&k.seed_fri);
        let mut betas = Vec::with_capacity(k.log_arities.len());
        for r in 0..k.log_arities.len() {
            tr.observe(&cd[l.fri_commits + DB * r..l.fri_commits + DB * (r + 1)]);
            betas.push(tr.sample_ef());
        }
        let final_poly: Vec<EF> = (0..l.final_len)
            .map(|i| ef_canon(cd, l.final_poly + EB * i))
            .collect::<Result<_, _>>()?;
        tr.observe(&cd[l.final_poly..l.pow]);
        let _ = f_canon(cd, l.pow)?;
        if !tr.check_pow(fp.query_pow_bits, u32_at(cd, l.pow)) {
            return Err(VerifyError::Pow);
        }
        let log_max = k.log_max_height();
        let indices: Vec<usize> = (0..fp.num_queries)
            .map(|_| tr.sample_bits(log_max))
            .collect();

        // --- Out-of-domain constraint checks, per table.
        let gamma = lookup_beta.exp_u64(k.max_message_width as u64);
        let prefix: Vec<EF> = (0..k.num_buses)
            .map(|b| lookup_alpha + gamma * F::from_usize(b + 1))
            .collect();
        let lookup_tables = k.lookup_tables();
        let at = |r: usize, m: usize, p: usize| -> &[EF] {
            let s = l.claim[r][m][p];
            &opened[s..s + l.rounds[r][m].width]
        };
        let mut quotients = Vec::with_capacity(k.tables.len());
        let mut folded = Vec::with_capacity(k.tables.len());
        let mut chunk_base = 0;
        for (i, t) in k.tables.iter().enumerate() {
            let g = F::two_adic_generator(t.log_n);
            let zh = zeta.exp_power_of_2(t.log_n) - EF::ONE;
            if zh.is_zero() {
                return Err(VerifyError::OodPoint);
            }
            let g_inv = EF::from(g.inverse());
            // Quotient chunk domains: shifts GENERATOR·h^j, h of order 2^(log_n + log_chunks).
            let n = t.chunks();
            let h = F::two_adic_generator(t.log_n + t.log_chunks);
            let shifts: Vec<F> = (0..n).map(|j| F::GENERATOR * h.exp_u64(j as u64)).collect();
            let van = |s: F, x: EF| (x * EF::from(s.inverse())).exp_power_of_2(t.log_n) - EF::ONE;
            let mut q = EF::ZERO;
            for c in 0..n {
                let mut zp = EF::ONE;
                for j in 0..n {
                    if j != c {
                        zp *= van(shifts[j], zeta) * van(shifts[j], EF::from(shifts[c])).inverse();
                    }
                }
                q += zp * recompose(at(1, chunk_base + c, 0));
            }
            chunk_base += n;

            let zeros_main = vec![EF::ZERO; t.main];
            let main_next: &[EF] = if t.main_next {
                at(0, i, 1)
            } else {
                &zeros_main
            };
            let zeros_prep = vec![EF::ZERO; t.prep];
            let (prep_local, prep_next): (&[EF], &[EF]) =
                match k.prep_tables.iter().position(|&x| x == i) {
                    Some(m) => (
                        at(2, m, 0),
                        if t.prep_next {
                            at(2, m, 1)
                        } else {
                            &zeros_prep
                        },
                    ),
                    None => (&[], &[]),
                };
            let (perm_local, perm_next, terminal) = match lookup_tables.iter().position(|&x| x == i)
            {
                Some(m) => (
                    at(3, m, 0).chunks(5).map(recompose).collect::<Vec<_>>(),
                    at(3, m, 1).chunks(5).map(recompose).collect::<Vec<_>>(),
                    terminals[m],
                ),
                None => (Vec::new(), Vec::new(), EF::ZERO),
            };
            let challenges: Vec<EF> = t
                .buses
                .iter()
                .flat_map(|&b| [prefix[b], lookup_beta])
                .collect();
            let env = Env {
                main: [at(0, i, 0), main_next],
                prep: [prep_local, prep_next],
                perm: [&perm_local, &perm_next],
                public: &publics[i],
                challenges: &challenges,
                terminal,
                is_first: zh * (zeta - EF::ONE).inverse(),
                is_last: zh * (zeta - g_inv).inverse(),
                is_transition: zeta - g_inv,
            };
            let f = eval_program(&t.program.nodes, &t.program.roots, &env, alpha);
            if f * zh.inverse() != q {
                return Err(VerifyError::Constraints(i));
            }
            quotients.push(q);
            folded.push(f);
        }
        if terminals.iter().copied().sum::<EF>() != EF::ZERO {
            return Err(VerifyError::TerminalSum);
        }

        // --- DEEP reduced openings: per height ladder, alpha_pcs powers restart at 0 and run in
        //     claim order; a matrix's row is shared by its points (S_m(x) = Σ α^k row_k).
        let mut ladder = std::collections::BTreeMap::<usize, usize>::new();
        // (round, matrix, point) -> (log_h, ladder offset, point value)
        let mut claims: Vec<(usize, usize, usize, usize, EF)> = Vec::new();
        for (r, round) in l.rounds.iter().enumerate() {
            for (m, mat) in round.iter().enumerate() {
                for (p, &next) in mat.points.iter().enumerate() {
                    let off = ladder.entry(mat.log_h).or_insert(0);
                    let z = if next {
                        zeta * EF::from(F::two_adic_generator(k.tables[mat.table].log_n))
                    } else {
                        zeta
                    };
                    claims.push((r, m, p, *off, z));
                    *off += mat.width;
                }
            }
        }
        let max_ladder = ladder.values().copied().max().unwrap_or(0);
        let mut apow = Vec::with_capacity(max_ladder);
        let mut a = EF::ONE;
        for _ in 0..max_ladder {
            apow.push(a);
            a *= alpha_pcs;
        }
        let sum_at_z: Vec<EF> = claims
            .iter()
            .map(|&(r, m, p, off, _)| {
                at(r, m, p)
                    .iter()
                    .enumerate()
                    .map(|(j, v)| apow[off + j] * *v)
                    .sum()
            })
            .collect();

        let mut sib = Siblings {
            cd,
            pos: l.siblings,
        };
        let n_rounds = l.rounds.len();
        let mut input_digests: Vec<Vec<Vec<[u8; 32]>>> =
            vec![Vec::with_capacity(fp.num_queries); n_rounds];
        let mut fri_digests: Vec<Vec<Vec<[u8; 32]>>> =
            vec![Vec::with_capacity(fp.num_queries); k.log_arities.len()];
        let mut fri_indices: Vec<Vec<usize>> =
            vec![Vec::with_capacity(fp.num_queries); k.log_arities.len()];
        let log_final = fp.log_blowup + fp.log_final_poly_len;

        for (q, &index) in indices.iter().enumerate() {
            let qb = l.queries + q * l.per_query;
            for r in 0..n_rounds {
                input_digests[r].push(
                    l.groups[r]
                        .iter()
                        .map(|&(_, off, len)| {
                            let start = off.absolute(l.shared, qb);
                            keccak(&cd[start..start + len])
                        })
                        .collect(),
                );
            }
            // S_m(x) per (round, matrix), and x per height.
            let mut ro = std::collections::BTreeMap::<usize, EF>::new();
            for (c, &(r, m, _, off, z)) in claims.iter().enumerate() {
                let mat = &l.rounds[r][m];
                let lh = mat.log_h;
                let x = F::GENERATOR
                    * F::two_adic_generator(lh)
                        .exp_u64(reverse_bits_len(index >> (log_max - lh), lh) as u64);
                let den = z - EF::from(x);
                if den.is_zero() {
                    return Err(VerifyError::DeepPoint);
                }
                let row = l.rows[r][m].absolute(l.shared, qb);
                let s: EF = (0..mat.width)
                    .map(|j| apow[j] * f_any(cd, row + FB * j))
                    .sum();
                *ro.entry(lh).or_insert(EF::ZERO) += (sum_at_z[c] - apow[off] * s) * den.inverse();
            }
            if let Some(v) = ro.get(&fp.log_blowup)
                && !v.is_zero()
            {
                return Err(VerifyError::ZeroOpening);
            }

            // Fold along the query, adding each lower height's reduced opening as it is reached.
            let mut folded_eval = ro[&log_max];
            let mut idx = index;
            let mut log_h = log_max;
            for (r, &la) in k.log_arities.iter().enumerate() {
                let arity = 1 << la;
                let pos = idx % arity;
                let mut evals = Vec::with_capacity(arity);
                let mut sp = qb + l.fri_rows[r];
                for j in 0..arity {
                    if j == pos {
                        evals.push(folded_eval);
                    } else {
                        evals.push(ef_any(cd, sp));
                        sp += EB;
                    }
                }
                let mut leaf = Vec::with_capacity(arity * EB);
                evals.iter().for_each(|e| put_ef(&mut leaf, e));
                idx >>= la;
                log_h -= la;
                fri_indices[r].push(idx);
                fri_digests[r].push(vec![keccak(&leaf)]);
                folded_eval = fold_row_pub(idx, log_h, la, betas[r], &evals);
                if let Some(v) = ro.get(&log_h) {
                    folded_eval += betas[r].exp_u64(arity as u64) * *v;
                }
            }
            debug_assert_eq!(log_h, log_final);
            let xf = F::two_adic_generator(log_max).exp_u64(reverse_bits_len(idx, log_max) as u64);
            let fin = final_poly
                .iter()
                .rev()
                .fold(EF::ZERO, |acc, c| acc * EF::from(xf) + *c);
            if fin != folded_eval {
                return Err(VerifyError::FinalPoly);
            }
        }

        // --- Merkle: the four input trees in lockstep, then each FRI round.
        if let Some(p) = paths.as_deref_mut() {
            p.prefix.extend_from_slice(&cd[..l.siblings]);
            p.inputs.extend_from_slice(&cd[..3 * DB]);
            p.fri
                .extend_from_slice(&cd[l.fri_commits..l.fri_commits + DB * k.log_arities.len()]);
            for (dst, trees) in [(&mut p.inputs, &input_digests), (&mut p.fri, &fri_digests)] {
                for &i in &indices {
                    let mut word = [0u8; DB];
                    word[DB - 4..].copy_from_slice(&(i as u32).to_be_bytes());
                    dst.extend_from_slice(&word);
                }
                for tree in trees {
                    for group in 0..tree[0].len() {
                        for query in tree {
                            dst.extend_from_slice(&query[group]);
                        }
                    }
                }
            }
        }
        let roots: [&[u8]; 4] = [
            &cd[MAIN..MAIN + DB],
            &cd[QUOT..QUOT + DB],
            &k.prep_commit,
            &cd[PERM..PERM + DB],
        ];
        let trees: Vec<Tree> = (0..n_rounds)
            .map(|r| Tree {
                root: roots[r],
                heights: l.groups[r].iter().map(|g| g.0).collect(),
                digests: std::mem::take(&mut input_digests[r]),
            })
            .collect();
        merkle(&trees, log_max, &indices, &mut sib)?;
        if let Some(p) = paths {
            p.inputs.extend_from_slice(&cd[l.siblings..sib.pos]);
            p.fri.extend_from_slice(&cd[sib.pos..]);
        }
        let mut log_h = log_max;
        for (r, &la) in k.log_arities.iter().enumerate() {
            log_h -= la;
            let tree = Tree {
                root: &cd[l.fri_commits + DB * r..l.fri_commits + DB * (r + 1)],
                heights: vec![log_h],
                digests: std::mem::take(&mut fri_digests[r]),
            };
            merkle(&[tree], log_h, &fri_indices[r], &mut sib)?;
        }
        if sib.pos != cd.len() {
            return Err(VerifyError::Length);
        }

        Ok(Trace {
            lookup_alpha,
            lookup_beta,
            alpha,
            zeta,
            alpha_pcs,
            betas,
            indices,
            quotients,
            folded,
        })
    }
}
