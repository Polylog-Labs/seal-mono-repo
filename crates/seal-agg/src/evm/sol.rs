//! Solidity generation for the root-proof verifier (`seal-stark gen-sol-root`).
//!
//! The verifier is the fixed template `RootVerifier.sol.tmpl` (Yul, field arithmetic shared with
//! `WithdrawVerifierP100`) plus, per root key:
//! - a constants file (calldata offsets, counts, memory map, descriptor offsets);
//! - data contracts holding, concatenated: transcript seeds, generator power tables, the constant
//!   pool, descriptor tables that drive the OOD / DEEP / FRI / Merkle loops, and the constraint
//!   programs of [`super::compile`];
//! - the Merkle injection schedule of the four input trees (generated Yul).
//!
//! Every descriptor is derived from the same [`Layout`] and [`RootKey`] the Rust reference
//! verifier [`super::verify::Verifier`] runs on.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use p3_field::{BasedVectorSpace, Field, PrimeCharacteristicRing, PrimeField32, TwoAdicField};
use seal_core::evm::sol::{EF_MUL_YUL, frobenius_rows, hex, wide_word};
use sha3::{Digest, Keccak256};

use crate::cfg::{EF, F};
use crate::evm::compile::compile;
use crate::evm::encode::{Layout, RowOffset, monty};
use crate::evm::key::RootKey;

const TEMPLATE: &str = include_str!("RootVerifier.sol.tmpl");
/// Keep the three data addresses in the root verifier ABI. Each runtime
/// contains a STOP byte and up to 16 KiB, well within EIP-170.
pub const DATA_CHUNK: usize = 16 * 1024;

pub struct RootSol {
    pub name: String,
    pub verifier_sol: String,
    pub constants_sol: String,
    pub data_sol: String,
    pub data: Vec<u8>,
    pub num_data: usize,
}

#[derive(Default)]
struct Data {
    bytes: Vec<u8>,
    offsets: Vec<(String, usize, usize)>,
}

impl Data {
    fn raw(&mut self, name: &str, b: &[u8]) {
        self.offsets.push((name.into(), self.bytes.len(), b.len()));
        self.bytes.extend_from_slice(b);
    }
    fn u32s(&mut self, name: &str, xs: impl IntoIterator<Item = u32>) {
        let b: Vec<u8> = xs.into_iter().flat_map(|x| x.to_be_bytes()).collect();
        self.raw(name, &b);
    }
}

fn c(x: F) -> u32 {
    x.as_canonical_u32()
}

/// `g^(i·step)` for i < 256, g of order 2^log_max.
fn pow_table(g: F, step: u64) -> Vec<u32> {
    let base = g.exp_u64(step);
    let mut out = Vec::with_capacity(256);
    let mut acc = F::ONE;
    for _ in 0..256 {
        out.push(c(acc));
        acc *= base;
    }
    out
}

pub fn generate(key: &RootKey, name: &str) -> RootSol {
    generate_with_paths(key, name, false)
}

pub fn generate_with_paths(key: &RootKey, name: &str, paths: bool) -> RootSol {
    assert!(
        key.log_arities.iter().all(|la| (1..=3).contains(la)),
        "fri_fold supports arities 2, 4 and 8"
    );
    let l = Layout::new(key);
    let comp = compile(key);
    let vl = &comp.v;
    let fp = &key.fri;
    let log_max = key.log_max_height();
    assert!(
        log_max <= 24,
        "generator power tables cover 24-bit exponents"
    );
    assert_eq!(
        l.final_len, 1,
        "the verifier checks a constant final polynomial"
    );
    assert_eq!(key.statement_len(), 16, "statement of 16 limbs");
    assert!(fp.num_queries < 256, "query numbers fit a byte");
    assert_eq!(vl.open, 0);
    let lookup_tables = key.lookup_tables();
    let n_tables = key.tables.len();

    let mut d = Data::default();

    // Transcript seeds: batch seed ‖ degree bits (EF each), PCS seed, FRI seed.
    let mut seed_b = key.seed_batch.clone();
    for t in &key.tables {
        seed_b.extend_from_slice(&monty(F::from_usize(t.log_n)).to_le_bytes());
        seed_b.extend_from_slice(&[0u8; 16]);
    }
    d.raw("SEED_B", &seed_b);
    d.raw("SEED_P", &key.seed_pcs);
    d.raw("SEED_F", &key.seed_fri);

    // g^n = G0[n & 255]·G1[(n >> 8) & 255]·G2[n >> 16], g of order 2^log_max; GI for g^-1.
    let g = F::two_adic_generator(log_max);
    let gi = g.inverse();
    d.u32s("G0", pow_table(g, 1));
    d.u32s("G1", pow_table(g, 1 << 8));
    d.u32s("G2", pow_table(g, 1 << 16));
    d.u32s("GI0", pow_table(gi, 1));
    d.u32s("GI1", pow_table(gi, 1 << 8));
    d.u32s("GI2", pow_table(gi, 1 << 16));
    d.u32s("POOL", vl.pool.iter().copied());
    d.u32s("COEF", vl.coef.iter().copied());
    let max_la = *key.log_arities.iter().max().unwrap();
    d.u32s(
        "INV2",
        (0..=max_la).map(|la| c(F::from_usize(1 << la).inverse())),
    );

    // Quotient chunk constants: S_j = s_j^-N, K_c = Π_{j≠c} 1/(s_c^N·S_j - 1).
    let mut qk = Vec::new();
    let mut qs = Vec::new();
    let mut quot_first = Vec::new();
    for t in &key.tables {
        quot_first.push(qs.len());
        let n = t.chunks();
        let h = F::two_adic_generator(t.log_n + t.log_chunks);
        let shifts: Vec<F> = (0..n).map(|j| F::GENERATOR * h.exp_u64(j as u64)).collect();
        let sn: Vec<F> = shifts.iter().map(|s| s.exp_power_of_2(t.log_n)).collect();
        for cc in 0..n {
            let mut k = F::ONE;
            for j in 0..n {
                if j != cc {
                    k *= (sn[cc] * sn[j].inverse() - F::ONE).inverse();
                }
            }
            qk.push(c(k));
            qs.push(c(sn[cc].inverse()));
        }
    }
    d.u32s("QK", qk);
    d.u32s("QS", qs);

    // Permutation columns: [V slot, local claim, next claim, columns].
    let mut lk = Vec::new();
    for (k, &i) in lookup_tables.iter().enumerate() {
        lk.extend(
            [
                vl.permx[k],
                l.claim[3][k][0],
                l.claim[3][k][1],
                key.tables[i].lookups() + 1,
            ]
            .map(|x| x as u32),
        );
    }
    d.u32s("LK", lk);

    // Opened matrices (round-major) and claims, grouped by (point, height).
    let mut heights: Vec<usize> = l.rounds.iter().flatten().map(|m| m.log_h).collect();
    heights.sort_unstable_by(|a, b| b.cmp(a));
    heights.dedup();
    assert_eq!(heights[0], log_max);
    let hidx = |h: usize| heights.iter().position(|&x| x == h).unwrap();
    // Opened matrices: [row offset, width, ladder base (entries of M_WL)].
    // Query offsets are below the stride. The remaining offsets address the shared block.
    let descriptor = |row| {
        let encoded = match row {
            RowOffset::Query(off) => off,
            RowOffset::Shared(off) => l.per_query + off,
        };
        u32::try_from(encoded).expect("row offset fits the data table")
    };
    let mut mats = Vec::new();
    let mut mat_of = Vec::new();
    let mut wl = 0;
    for (r, round) in l.rounds.iter().enumerate() {
        let mut mo = Vec::new();
        for (m, mat) in round.iter().enumerate() {
            mo.push(mats.len() / 3);
            mats.extend([descriptor(l.rows[r][m]), mat.width as u32, wl as u32]);
            wl += mat.width;
        }
        mat_of.push(mo);
    }
    let n_mats = mats.len() / 3;
    let mut groups: Vec<(u32, usize)> = Vec::new();
    let mut claims = Vec::new();
    let mut ladder = BTreeMap::<usize, usize>::new();
    // deep_pre also expands α through α^4 for the four-wide opening fold.
    let mut max_w = 4;
    for (r, round) in l.rounds.iter().enumerate() {
        for (m, mat) in round.iter().enumerate() {
            max_w = max_w.max(mat.width);
            for (p, &next) in mat.points.iter().enumerate() {
                let off = ladder.entry(mat.log_h).or_insert(0);
                let zm = if next {
                    c(F::two_adic_generator(key.tables[mat.table].log_n))
                } else {
                    1
                };
                let gk = (zm, hidx(mat.log_h));
                let gi = groups.iter().position(|&x| x == gk).unwrap_or_else(|| {
                    groups.push(gk);
                    groups.len() - 1
                });
                assert_eq!(next, p == 1, "local point first");
                claims.extend(
                    [
                        l.claim[r][m][p],
                        mat.width,
                        hidx(mat.log_h),
                        mat_of[r][m],
                        gi,
                        p,
                    ]
                    .map(|x| x as u32),
                );
                *off += mat.width;
            }
        }
    }
    let n_claims = claims.len() / 6;
    d.u32s("MAT", mats);
    d.u32s("CLAIM", claims);
    d.u32s("GROUP", groups.iter().flat_map(|&(z, h)| [z, h as u32]));
    d.u32s("HEIGHT", heights.iter().map(|&h| h as u32));

    // Input height groups (Merkle slots): [row offset, bytes, shift]; injections per height.
    let mut slots = Vec::new();
    let mut leaf_slot = Vec::new();
    let mut inject: BTreeMap<usize, Vec<(usize, usize)>> = BTreeMap::new();
    for (r, gs) in l.groups.iter().enumerate() {
        assert_eq!(gs[0].0, log_max, "every input tree spans the full height");
        leaf_slot.push(slots.len() / 3);
        for (gi, &(h, off, bytes)) in gs.iter().enumerate() {
            if gi > 0 {
                inject.entry(h).or_default().push((r, slots.len() / 3));
            }
            slots.extend([descriptor(off), bytes as u32, (log_max - h) as u32]);
        }
    }
    let n_input_slots = slots.len() / 3;
    d.u32s("SLOT", slots);
    d.u32s("ARITY", key.log_arities.iter().map(|&x| x as u32));
    d.u32s("FRIROW", l.fri_rows.iter().map(|&x| x as u32));
    let mut friro = Vec::new();
    let mut lh = log_max;
    for &la in &key.log_arities {
        lh -= la;
        friro.push(
            heights
                .iter()
                .position(|&x| x == lh)
                .map_or(0, |i| i as u32 + 1),
        );
    }
    d.u32s("FRIRO", friro);

    // Per table: [log_n, g^-1, chunks, first chunk claim, first quotient matrix, program
    // start, program end, 0]; then the programs (big-endian u64 instructions).
    let tab_at = d.bytes.len();
    d.u32s("TAB", vec![0u32; 8 * n_tables]);
    let mut tabs = Vec::new();
    for (i, t) in key.tables.iter().enumerate() {
        let start = d.bytes.len();
        for w in &comp.programs[i] {
            d.bytes.extend_from_slice(&w.to_be_bytes());
        }
        let m0 = quot_first[i];
        tabs.extend([
            t.log_n as u32,
            c(F::two_adic_generator(t.log_n).inverse()),
            t.chunks() as u32,
            l.claim[1][m0][0] as u32,
            m0 as u32,
            start as u32,
            d.bytes.len() as u32,
            0,
        ]);
    }
    d.offsets.push((
        "PROG".into(),
        tabs[5] as usize,
        d.bytes.len() - tabs[5] as usize,
    ));
    for (k, x) in tabs.iter().enumerate() {
        d.bytes[tab_at + 4 * k..tab_at + 4 * k + 4].copy_from_slice(&x.to_be_bytes());
    }

    // ------------------------------------------------------------------ constants
    let chunks: Vec<&[u8]> = d.bytes.chunks(DATA_CHUNK).collect();
    let num_data = chunks.len();
    let mut cs = String::new();
    let mut k = |n: &str, v: String| writeln!(cs, "uint256 constant {n} = {v};").unwrap();
    let p = F::ORDER_U32 as u64;
    k("P", format!("{p}"));
    k("R_MONTY", format!("{}", (1u64 << 32) % p));
    k("RINV", format!("{}", c(F::from_u64(1 << 32).inverse())));
    k("GEN", format!("{}", c(F::GENERATOR)));
    k("NUM_QUERIES", format!("{}", fp.num_queries));
    k("LOG_MAX", format!("{log_max}"));
    k("GI4", c(F::two_adic_generator(2).inverse()).to_string());
    k("GI8", c(F::two_adic_generator(3).inverse()).to_string());
    k("POW_BITS", format!("{}", fp.query_pow_bits));
    k("NUM_OPENED", format!("{}", l.n_opened));
    k("NUM_TERMINALS", format!("{}", l.n_terminals));
    k("STATEMENT_LEN", format!("{}", key.statement_len()));
    k("NUM_FRI_ROUNDS", format!("{}", key.log_arities.len()));
    k("FINAL_LEN", format!("{}", l.final_len));
    k("NUM_TABLES", format!("{n_tables}"));
    k("NUM_LK", format!("{}", lookup_tables.len()));
    k("NUM_BUSES", format!("{}", key.num_buses));
    k("MAX_MSG_W", format!("{}", key.max_message_width));
    k("NUM_MATS", format!("{n_mats}"));
    k("NUM_CLAIMS", format!("{n_claims}"));
    k("NUM_GROUPS", format!("{}", groups.len()));
    k("NUM_HEIGHTS", format!("{}", heights.len()));
    k(
        "H_BLOWUP",
        format!(
            "{}",
            heights
                .iter()
                .position(|&h| h == fp.log_blowup)
                .unwrap_or(heights.len())
        ),
    );
    k("MAX_W", format!("{max_w}"));
    k("N_APOW", format!("{}", vl.n_apow));
    k("POOL_LEN", format!("{}", vl.pool.len()));
    k("NUM_INPUT_SLOTS", format!("{n_input_slots}"));
    for (r, s) in leaf_slot.iter().enumerate() {
        k(&format!("SLOT_LEAF_{r}"), format!("{s}"));
    }
    k("SLOT_FRI0", format!("{n_input_slots}"));
    k("CD_TERMINALS", format!("{}", l.terminals));
    k("CD_OPENED", format!("{}", l.opened));
    k("CD_FRI_COMMITS", format!("{}", l.fri_commits));
    k("CD_FINAL_POLY", format!("{}", l.final_poly));
    k("CD_POW", format!("{}", l.pow));
    k(
        "ROOT_FORMAT",
        format!("{:#x}", u32::from_be_bytes(super::encode::ROOT_FORMAT)),
    );
    k("CD_SHARED", format!("{}", l.shared));
    k("CD_QUERIES", format!("{}", l.queries));
    k("PER_QUERY", format!("{}", l.per_query));
    k("CD_SIBLINGS", format!("{}", l.siblings));
    k("PREP_COMMIT", format!("0x{}", hex(&key.prep_commit)));
    k("V_PUBLIC", format!("{}", vl.public));
    k("V_PREFIX", format!("{}", vl.prefix));
    k("V_LBETA", format!("{}", vl.lbeta));
    k("V_TERM", format!("{}", vl.term));
    k("V_SEL", format!("{}", vl.sel));
    k("V_APOW", format!("{}", vl.apow));
    k("V_CONSTS", format!("{}", vl.consts));
    k("V_LEN", format!("{}", vl.len));
    k(
        "ERR_SELECTOR",
        format!(
            "0x{}",
            hex(&Keccak256::digest(b"VerifyFailed(uint256)")[..4])
        ),
    );
    for (i, row) in frobenius_rows().iter().enumerate() {
        let cf: Vec<u128> = <EF as BasedVectorSpace<F>>::as_basis_coefficients_slice(row)
            .iter()
            .map(|x| x.as_canonical_u32() as u128)
            .collect();
        let (a_hi, a_lo) = wide_word(&[cf[0], cf[1], cf[2]]);
        let (b_hi, b_lo) = wide_word(&[cf[3], cf[4]]);
        k(
            &format!("FROB_A{}", i + 1),
            format!("0x{a_hi:032x}{a_lo:032x}"),
        );
        k(
            &format!("FROB_B{}", i + 1),
            format!("0x{b_hi:032x}{b_lo:032x}"),
        );
    }
    for (n, off, len) in &d.offsets {
        k(&format!("D_{n}"), format!("{off}"));
        k(&format!("D_{n}_LEN"), format!("{len}"));
    }
    k("DATA_LEN", format!("{}", d.bytes.len()));
    k("DATA_CHUNK", format!("{DATA_CHUNK}"));
    let mut runtimes = Vec::new();
    for (i, ch) in chunks.iter().enumerate() {
        let mut rt = vec![0u8];
        rt.extend_from_slice(ch);
        k(&format!("DATA{i}_LEN"), format!("{}", ch.len()));
        k(
            &format!("DATA{i}_CODEHASH"),
            format!("0x{}", hex(&Keccak256::digest(&rt))),
        );
        runtimes.push(rt);
    }

    // Memory map (bytes). The transcript buffer is last: it grows with the observed calldata.
    let q = fp.num_queries;
    let r = key.log_arities.len();
    writeln!(cs, "uint256 constant M_CD = 0x80;\nuint256 constant M_TL = 0xa0;\nuint256 constant M_TC = 0xc0;\nuint256 constant M_TD = 0xe0;").unwrap();
    let regions: Vec<(&str, usize)> = vec![
        ("M_LA", 1),
        ("M_LB", 1),
        ("M_ALPHA", 1),
        ("M_ZETA", 1),
        ("M_APCS", 1),
        ("M_BETA", r),
        ("M_IDX", q),
        ("M_PERM", q),
        ("M_FINAL", 1),
        ("M_FOLD", 2 * n_tables),
        ("M_AW", 4 * 10),
        ("M_W", 2 * max_w + 18),
        ("M_T4", 6),
        ("M_LIST", 6 * q),
        ("M_ROW", (((1usize << max_la) * 20 + 32) / 32) + 1),
        ("M_BW", 30 * r),
        ("M_BA", r),
        ("M_SZ", groups.len()),
        ("M_HOFF", heights.len()),
        ("M_WL", 2 * wl),
        ("M_Z", groups.len()),
        ("M_AOFF", n_claims),
        ("M_S", n_mats),
        ("M_X", heights.len()),
        ("M_RO", heights.len()),
        ("M_DEN", groups.len()),
        ("M_NUM", groups.len()),
        ("M_ZN", n_tables),
        ("M_INV", n_tables + 1),
        ("M_SCR", groups.len().max(n_tables + 1)),
        ("M_DIG", (n_input_slots + r) * q),
        ("M_V", vl.len),
        ("M_DATA", d.bytes.len().div_ceil(32) + 1),
    ];
    // The transcript buffer (and later the leaf-hash scratch) overlaps V: the transcript ends
    // before V is filled, and V is last read by deep_pre, before any leaf is hashed.
    let tb_max = seed_b.len()
        + key.seed_pcs.len()
        + key.seed_fri.len()
        + 32 * (4 + r)
        + 4 * key.statement_len()
        + 20 * (l.n_terminals + l.n_opened + l.final_len)
        + 4
        + 64;
    let leaf_max = l.groups.iter().flatten().map(|g| g.2).max().unwrap();
    assert!(
        tb_max.max(leaf_max) <= 32 * vl.len,
        "transcript buffer fits the V region"
    );
    let mut at = 0x100usize;
    for (n, words) in regions {
        if n == "M_V" {
            writeln!(cs, "uint256 constant M_TB = {at:#x};").unwrap();
        }
        writeln!(cs, "uint256 constant {n} = {at:#x};").unwrap();
        at += 32 * words;
    }

    let constants_sol = format!(
        "// SPDX-License-Identifier: MIT\n// GENERATED by `seal-stark gen-sol-root` from the root key. Do not edit.\npragma solidity ^0.8.24;\n\n{cs}"
    );

    // ------------------------------------------------------------------ data contracts
    let mut data_sol = String::from(
        "// SPDX-License-Identifier: MIT\n// GENERATED by `seal-stark gen-sol-root`. Do not edit.\npragma solidity ^0.8.24;\n",
    );
    for (i, rt) in runtimes.iter().enumerate() {
        write!(
            data_sol,
            "\n/// Runtime code = 0x00 (STOP) ‖ part {i} of the root verifier's tables and programs.\n\
contract {name}Data{i} {{\n    constructor() {{\n        bytes memory d = hex\"{}\";\n        assembly {{\n            return(add(d, 32), mload(d))\n        }}\n    }}\n}}\n",
            hex(rt)
        )
        .unwrap();
    }

    // ------------------------------------------------------------------ verifier
    let mut inj = String::from("            function inject(h, end) {\n                switch h\n");
    for (h, list) in inject.iter().rev() {
        write!(inj, "                case {h} {{").unwrap();
        for (tree, slot) in list {
            write!(inj, " inject_tree(end, {}, {slot})", 64 + 32 * tree).unwrap();
        }
        inj.push_str(" }\n");
    }
    inj.push_str("                default { }\n            }\n");
    let ids: Vec<usize> = (0..num_data).collect();
    let imm: String = ids
        .iter()
        .map(|i| format!("    address public immutable DATA{i};\n"))
        .collect();
    let params = ids
        .iter()
        .map(|i| format!("address data{i}"))
        .collect::<Vec<_>>()
        .join(", ");
    let assign: String = ids
        .iter()
        .map(|i| format!("        DATA{i} = data{i};\n"))
        .collect();
    let locals: String = ids
        .iter()
        .map(|i| format!("        address data{i} = DATA{i};\n"))
        .collect();
    let load: String = ids
        .iter()
        .map(|i| {
            format!(
                "                if iszero(eq(extcodehash(data{i}), DATA{i}_CODEHASH)) {{ fail(11) }}\n                extcodecopy(data{i}, add(M_DATA, {}), 1, DATA{i}_LEN)\n",
                i * DATA_CHUNK
            )
        })
        .collect();
    let verifier_sol = TEMPLATE
        .replace(
            "__ROOT_ENTRY__\n",
            if paths {
                include_str!("path_entry.sol.tmpl")
            } else {
                include_str!("root_entry.sol.tmpl")
            },
        )
        .replace(
            "__PATH_CHECKS__\n",
            if paths {
                include_str!("path_checks.yul")
            } else {
                ""
            },
        )
        .replace(
            "__PATH_CLAIMS__\n",
            if paths {
                include_str!("path_claims.yul")
            } else {
                ""
            },
        )
        .replace("__EF_MUL__", EF_MUL_YUL.trim_end())
        .replace("__NAME__", name)
        .replace(
            "__VERIFIER__",
            &format!("RootVerifier{}", name.trim_start_matches("Root")),
        )
        .replace("__DATA_IMMUTABLES__\n", &imm)
        .replace("__DATA_PARAMS__", &params)
        .replace("__DATA_ASSIGN__", &assign)
        .replace("__DATA_LOCALS__", &locals)
        .replace("__DATA_LOAD__\n", &load)
        .replace("__GEN_FUNCTIONS__\n", &inj);
    assert!(!verifier_sol.contains("__"), "unfilled template marker");

    RootSol {
        name: name.into(),
        verifier_sol,
        constants_sol,
        data_sol,
        data: d.bytes,
        num_data,
    }
}
