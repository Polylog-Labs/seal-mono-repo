//! Compilation of the root key's constraint programs for the Solidity verifier's interpreter.
//!
//! The interpreter works on one array `V` of packed extension words. Every leaf a program reads
//! (opened values, recomposed permutation columns, the statement, lookup challenges, terminals,
//! selectors, constants) has a fixed slot; arithmetic nodes are 8-byte instructions writing to
//! temporary slots (register-allocated, so `V` stays small). Constraint roots fold as
//! `acc += α^(N-1-g)·V[root]`, the powers of α living in `V` too.
//!
//! Instruction (big-endian u64): `op:8 | dst:16 | a:16 | b:16 | 0:8`.
//!
//! Linear subtrees (sums, differences, negations and products by constants whose inner nodes
//! have no other use) become a single instruction. Emit `OP_ADD` or `OP_SUB` for a
//! plain sum or difference. Other combinations use a lazily reduced `OP_LIN`.

use std::collections::HashMap;

use p3_field::{Field, PrimeCharacteristicRing, PrimeField32, TwoAdicField};

use crate::cfg::{EF, F};
use crate::evm::encode::Layout;
use crate::evm::key::{Node, RootKey};
use crate::evm::verify::recompose;

pub const OP_ADD: u8 = 1;
pub const OP_SUB: u8 = 2;
pub const OP_MUL: u8 = 3;
pub const OP_NEG: u8 = 4;
/// `V[dst] = V[a] · V[b]` with `V[b]` a base-field constant (lane 0 only).
pub const OP_MULB: u8 = 5;
/// `acc += V[a] · V[b]` (`b`: a power of α).
pub const OP_FOLD: u8 = 6;
/// `V[dst] = Σ_{i<n} V[slot_i] · coef[c_i]`, `n` in the `a` field, accumulated lazily and
/// reduced once. The `ceil(n/2)` words that follow hold the terms, two per word:
/// `slot_0:16 | c_0:16 | slot_1:16 | c_1:16` (an odd count pads with the zero slot).
pub const OP_LIN: u8 = 9;

/// Slot map of `V` (word indices).
#[derive(Clone, Debug)]
pub struct VLayout {
    pub open: usize,
    /// Per lookup table (in table order): local then next recomposed columns.
    pub permx: Vec<usize>,
    pub public: usize,
    pub prefix: usize,
    pub lbeta: usize,
    pub term: usize,
    pub sel: usize,
    pub zero: usize,
    pub apow: usize,
    pub n_apow: usize,
    pub consts: usize,
    pub pool: Vec<u32>,
    /// Coefficients of the linear sums (`OP_LIN` terms index this table, not `V`).
    pub coef: Vec<u32>,
    pub tmp: usize,
    pub n_tmp: usize,
    pub len: usize,
}

#[derive(Clone, Debug)]
pub struct Compiled {
    pub v: VLayout,
    /// Per table: instruction words.
    pub programs: Vec<Vec<u64>>,
}

fn ins(op: u8, dst: usize, a: usize, b: usize) -> u64 {
    assert!(dst < 1 << 16 && a < 1 << 16 && b < 1 << 16);
    ((op as u64) << 56) | ((dst as u64) << 40) | ((a as u64) << 24) | ((b as u64) << 8)
}

pub fn compile(key: &RootKey) -> Compiled {
    let l = Layout::new(key);
    let lookup_tables = key.lookup_tables();
    let mut next = l.n_opened;
    let mut permx = Vec::new();
    for &i in &lookup_tables {
        permx.push(next);
        next += 2 * (key.tables[i].lookups() + 1);
    }
    let public = next;
    next += key.statement_len();
    for (i, t) in key.tables.iter().enumerate() {
        assert!(
            i == key.statement_table || t.public.is_empty(),
            "fixed public values are not supported"
        );
    }
    let prefix = next;
    next += key.num_buses;
    let lbeta = next;
    next += 1;
    let term = next;
    next += lookup_tables.len();
    let sel = next;
    next += 3 * key.tables.len();
    let zero = next;
    next += 1;
    let n_apow = key
        .tables
        .iter()
        .map(|t| t.program.roots.len())
        .max()
        .unwrap();
    let apow = next;
    next += n_apow;
    // Linear regions per table: which nodes are absorbed into their single (linear) user, and
    // the merged terms (node, coefficient) of every emitted linear node.
    let p = F::ORDER_U32 as u64;
    let is_const = |nodes: &[Node], k: u32| matches!(nodes[k as usize], Node::Const(_));
    let cval = |nodes: &[Node], k: u32| match nodes[k as usize] {
        Node::Const(c) => c as u64,
        _ => unreachable!(),
    };
    let linear = |nodes: &[Node], k: usize| match nodes[k] {
        Node::Add(..) | Node::Sub(..) | Node::Neg(_) => true,
        Node::Mul(a, b) => is_const(nodes, a) || is_const(nodes, b),
        _ => false,
    };
    struct Lin {
        absorbed: Vec<bool>,
        terms: Vec<Option<Vec<(u32, u64)>>>,
    }
    let lins: Vec<Lin> = key
        .tables
        .iter()
        .map(|t| {
            let nodes = &t.program.nodes;
            let mut uses = vec![0usize; nodes.len()];
            let mut user = vec![usize::MAX; nodes.len()];
            for (k, n) in nodes.iter().enumerate() {
                match *n {
                    Node::Add(a, b) | Node::Sub(a, b) | Node::Mul(a, b) => {
                        uses[a as usize] += 1;
                        uses[b as usize] += 1;
                        user[a as usize] = k;
                        user[b as usize] = k;
                    }
                    Node::Neg(a) => {
                        uses[a as usize] += 1;
                        user[a as usize] = k;
                    }
                    _ => {}
                }
            }
            for &r in &t.program.roots {
                uses[r as usize] += 2; // a folded node is always materialised
            }
            let absorbed: Vec<bool> = (0..nodes.len())
                .map(|k| linear(nodes, k) && uses[k] == 1 && linear(nodes, user[k]))
                .collect();
            fn expand(
                nodes: &[Node],
                absorbed: &[bool],
                k: u32,
                c: u64,
                top: bool,
                p: u64,
                out: &mut Vec<(u32, u64)>,
            ) {
                let inner = top || absorbed[k as usize];
                let cst = |x: u32| matches!(nodes[x as usize], Node::Const(_));
                let cv = |x: u32| match nodes[x as usize] {
                    Node::Const(v) => v as u64,
                    _ => unreachable!(),
                };
                match nodes[k as usize] {
                    Node::Add(a, b) if inner => {
                        expand(nodes, absorbed, a, c, false, p, out);
                        expand(nodes, absorbed, b, c, false, p, out);
                    }
                    Node::Sub(a, b) if inner => {
                        expand(nodes, absorbed, a, c, false, p, out);
                        expand(nodes, absorbed, b, (p - c) % p, false, p, out);
                    }
                    Node::Neg(a) if inner => expand(nodes, absorbed, a, (p - c) % p, false, p, out),
                    Node::Mul(a, b) if inner && cst(b) => {
                        expand(nodes, absorbed, a, c * cv(b) % p, false, p, out)
                    }
                    Node::Mul(a, b) if inner && cst(a) => {
                        expand(nodes, absorbed, b, c * cv(a) % p, false, p, out)
                    }
                    _ => out.push((k, c)),
                }
            }
            let terms = (0..nodes.len())
                .map(|k| {
                    if !linear(nodes, k) || absorbed[k] {
                        return None;
                    }
                    let mut raw = Vec::new();
                    expand(nodes, &absorbed, k as u32, 1, true, p, &mut raw);
                    let mut merged: Vec<(u32, u64)> = Vec::new();
                    for (n, c) in raw {
                        match merged.iter_mut().find(|x| x.0 == n) {
                            Some(m) => m.1 = (m.1 + c) % p,
                            None => merged.push((n, c)),
                        }
                    }
                    merged.retain(|x| x.1 != 0);
                    Some(merged)
                })
                .collect();
            let _ = (cval, is_const);
            Lin { absorbed, terms }
        })
        .collect();

    // A constant folded into a linear coefficient needs no slot in V. Use the
    // same operand list for pool allocation, liveness and emission. A constraint
    // may itself be a constant, in which case OP_FOLD reads its slot directly.
    fn operands(nodes: &[Node], lin: &Lin, k: usize) -> Vec<u32> {
        if lin.absorbed[k] {
            return Vec::new();
        }
        if let Some(ts) = &lin.terms[k] {
            return ts.iter().map(|x| x.0).collect();
        }
        match nodes[k] {
            Node::Add(a, b) | Node::Sub(a, b) | Node::Mul(a, b) => vec![a, b],
            Node::Neg(a) => vec![a],
            _ => Vec::new(),
        }
    }

    // Constant pool (constant leaves, slots of V) and the linear coefficients (a table of their own).
    fn interner() -> (Vec<u32>, HashMap<u32, usize>) {
        (Vec::new(), HashMap::new())
    }
    fn intern(t: &mut (Vec<u32>, HashMap<u32, usize>), c: u32) -> usize {
        *t.1.entry(c).or_insert_with(|| {
            t.0.push(c);
            t.0.len() - 1
        })
    }
    let mut pool_t = interner();
    let mut coef_t = interner();
    for (t, lin) in key.tables.iter().zip(&lins) {
        let nodes = &t.program.nodes;
        let mut read = vec![false; nodes.len()];
        for &r in &t.program.roots {
            read[r as usize] = true;
        }
        for k in 0..nodes.len() {
            for o in operands(nodes, lin, k) {
                read[o as usize] = true;
            }
        }
        for (n, used) in nodes.iter().zip(read) {
            match n {
                Node::Const(c) if used => {
                    intern(&mut pool_t, *c);
                }
                Node::ExtConst(_) => {
                    panic!("extension constants are not supported by the interpreter")
                }
                _ => {}
            }
        }
        for ts in lin.terms.iter().flatten() {
            for &(_, c) in ts {
                intern(&mut coef_t, c as u32);
            }
        }
    }
    let (pool, pool_map) = pool_t;
    let (coef, coef_map) = coef_t;
    let coef_at = |c: u32| coef_map[&c];
    let consts = next;
    next += pool.len();
    let tmp = next;

    let mut programs = Vec::new();
    let mut n_tmp = 0;
    for (i, t) in key.tables.iter().enumerate() {
        let nodes = &t.program.nodes;
        let roots = &t.program.roots;
        let lin = &lins[i];
        let n_roots = roots.len();
        // Leaf slots.
        let prep_m = key.prep_tables.iter().position(|&x| x == i);
        let lk = lookup_tables.iter().position(|&x| x == i);
        let leaf = |n: &Node| -> Option<usize> {
            Some(match *n {
                Node::Main { col, next } => {
                    if next && !t.main_next {
                        zero
                    } else {
                        l.claim[0][i][next as usize] + col as usize
                    }
                }
                Node::Prep { col, next } => {
                    let m = prep_m.expect("preprocessed");
                    if next && !t.prep_next {
                        zero
                    } else {
                        l.claim[2][m][next as usize] + col as usize
                    }
                }
                Node::Perm { col, next } => {
                    permx[lk.expect("lookups")] + (next as usize) * (t.lookups() + 1) + col as usize
                }
                Node::Public(j) => {
                    assert_eq!(i, key.statement_table);
                    public + j as usize
                }
                Node::Challenge(j) => {
                    if j % 2 == 0 {
                        prefix + t.buses[j as usize / 2]
                    } else {
                        lbeta
                    }
                }
                Node::PermValue(j) => {
                    assert_eq!(j, 0);
                    term + lk.expect("lookups")
                }
                Node::IsFirst => sel + 3 * i,
                Node::IsLast => sel + 3 * i + 1,
                Node::IsTransition => sel + 3 * i + 2,
                Node::Const(c) => consts + pool_map[&c],
                Node::ExtConst(_) => unreachable!(),
                _ => return None,
            })
        };
        // Constraint global index per root position; roots may repeat nodes.
        let mut folds_of: HashMap<u32, Vec<usize>> = HashMap::new();
        for (g, &r) in roots.iter().enumerate() {
            folds_of.entry(r).or_default().push(g);
        }
        // Last use of every node (its own index when it is only folded).
        let mut last = vec![0usize; nodes.len()];
        for k in 0..nodes.len() {
            for o in operands(nodes, lin, k) {
                last[o as usize] = k;
            }
        }
        for &r in roots {
            last[r as usize] = last[r as usize].max(r as usize);
        }
        let mut slot = vec![usize::MAX; nodes.len()];
        let mut free: Vec<usize> = Vec::new();
        let mut used = 0usize;
        let mut prog = Vec::new();
        let fold = |prog: &mut Vec<u64>, s: usize, g: usize| {
            prog.push(ins(OP_FOLD, 0, s, apow + (n_roots - 1 - g)))
        };
        for (k, n) in nodes.iter().enumerate() {
            if matches!(n, Node::Const(c) if !pool_map.contains_key(c)) {
                continue;
            }
            if let Some(s) = leaf(n) {
                slot[k] = s;
                for &g in folds_of.get(&(k as u32)).map(Vec::as_slice).unwrap_or(&[]) {
                    fold(&mut prog, s, g);
                }
                continue;
            }
            if lin.absorbed[k] {
                continue;
            }
            let ops = operands(nodes, lin, k);
            // Release temporaries whose last use is this node, then take a register.
            for &o in &ops {
                let o = o as usize;
                if last[o] == k && slot[o] >= tmp && !free.contains(&slot[o]) {
                    free.push(slot[o]);
                }
            }
            let d = free.pop().unwrap_or_else(|| {
                used += 1;
                tmp + used - 1
            });
            let terms = lin.terms[k].as_deref();
            // After merging repeated operands, a two-term sum with weights (1, ±1)
            // fits in the instruction itself. Keep the same source slots and destination.
            if let Some([(a, 1), (b, c)]) = terms
                && (*c == 1 || *c == p - 1)
            {
                let op = if *c == 1 { OP_ADD } else { OP_SUB };
                prog.push(ins(op, d, slot[*a as usize], slot[*b as usize]));
            } else if let Some(ts) = terms {
                prog.push(ins(OP_LIN, d, ts.len(), 0));
                for pair in ts.chunks(2) {
                    let t0 = (
                        slot[pair[0].0 as usize] as u64,
                        coef_at(pair[0].1 as u32) as u64,
                    );
                    let t1 = pair.get(1).map_or((zero as u64, 0), |&(o, c)| {
                        (slot[o as usize] as u64, coef_at(c as u32) as u64)
                    });
                    assert!(t0.0 < 1 << 16 && t0.1 < 1 << 16 && t1.0 < 1 << 16 && t1.1 < 1 << 16);
                    prog.push((t0.0 << 48) | (t0.1 << 32) | (t1.0 << 16) | t1.1);
                }
            } else {
                let (op, a, b) = match *n {
                    Node::Add(a, b) => (OP_ADD, a, b),
                    Node::Sub(a, b) => (OP_SUB, a, b),
                    Node::Mul(a, b) => (OP_MUL, a, b),
                    Node::Neg(a) => (OP_NEG, a, a),
                    _ => unreachable!(),
                };
                prog.push(ins(op, d, slot[a as usize], slot[b as usize]));
            }
            slot[k] = d;
            for &g in folds_of.get(&(k as u32)).map(Vec::as_slice).unwrap_or(&[]) {
                fold(&mut prog, d, g);
            }
            if last[k] == k {
                free.push(d);
            }
        }
        n_tmp = n_tmp.max(used);
        programs.push(prog);
    }
    let len = tmp + n_tmp;
    Compiled {
        v: VLayout {
            open: 0,
            permx,
            public,
            prefix,
            lbeta,
            term,
            sel,
            zero,
            apow,
            n_apow,
            consts,
            pool,
            coef,
            tmp,
            n_tmp,
            len,
        },
        programs,
    }
}

/// Runs a compiled program on `v` (the interpreter of the Solidity verifier).
pub fn run(prog: &[u64], v: &mut [EF], coef: &[u32]) -> EF {
    let mut acc = EF::ZERO;
    let mut pc = 0;
    while pc < prog.len() {
        let w = prog[pc];
        pc += 1;
        let op = (w >> 56) as u8;
        let d = ((w >> 40) & 0xffff) as usize;
        if op == OP_LIN {
            let n = ((w >> 24) & 0xffff) as usize;
            let mut lin = EF::ZERO;
            for t in &prog[pc..pc + n.div_ceil(2)] {
                for (sl, c) in [
                    (t >> 48, (t >> 32) & 0xffff),
                    ((t >> 16) & 0xffff, t & 0xffff),
                ] {
                    lin += v[sl as usize] * F::new(coef[c as usize]);
                }
            }
            pc += n.div_ceil(2);
            v[d] = lin;
            continue;
        }
        let a = v[((w >> 24) & 0xffff) as usize];
        let b = v[((w >> 8) & 0xffff) as usize];
        match op {
            OP_ADD => v[d] = a + b,
            OP_SUB => v[d] = a - b,
            OP_MUL | OP_MULB => v[d] = a * b,
            OP_NEG => v[d] = -a,
            OP_FOLD => acc += a * b,

            _ => panic!("bad op {op}"),
        }
    }
    acc
}

/// Fills `V` the way the Solidity verifier does, from the decoded openings and the challenges.
#[allow(clippy::too_many_arguments)]
pub fn fill_v(
    key: &RootKey,
    c: &Compiled,
    opened: &[EF],
    terminals: &[EF],
    pv: &[F],
    lookup_alpha: EF,
    lookup_beta: EF,
    alpha: EF,
    zeta: EF,
) -> Vec<EF> {
    let l = Layout::new(key);
    let vl = &c.v;
    let mut v = vec![EF::ZERO; vl.len];
    v[..opened.len()].copy_from_slice(opened);
    for (k, &i) in key.lookup_tables().iter().enumerate() {
        let w = key.tables[i].lookups() + 1;
        for p in 0..2 {
            let s = l.claim[3][k][p];
            for col in 0..w {
                v[vl.permx[k] + p * w + col] = recompose(&opened[s + 5 * col..s + 5 * col + 5]);
            }
        }
        v[vl.term + k] = terminals[k];
    }
    for (j, x) in pv.iter().enumerate() {
        v[vl.public + j] = EF::from(*x);
    }
    let gamma = lookup_beta.exp_u64(key.max_message_width as u64);
    for b in 0..key.num_buses {
        v[vl.prefix + b] = lookup_alpha + gamma * F::from_usize(b + 1);
    }
    v[vl.lbeta] = lookup_beta;
    for (i, t) in key.tables.iter().enumerate() {
        let zh = zeta.exp_power_of_2(t.log_n) - EF::ONE;
        let g_inv = EF::from(F::two_adic_generator(t.log_n).inverse());
        v[vl.sel + 3 * i] = zh * (zeta - EF::ONE).inverse();
        v[vl.sel + 3 * i + 1] = zh * (zeta - g_inv).inverse();
        v[vl.sel + 3 * i + 2] = zeta - g_inv;
    }
    let mut a = EF::ONE;
    for k in 0..vl.n_apow {
        v[vl.apow + k] = a;
        a *= alpha;
    }
    for (k, &x) in vl.pool.iter().enumerate() {
        v[vl.consts + k] = EF::from(F::new(x));
    }
    v
}
