//! The Solidity generators and the verifiers' forge fixtures (docs/SPEC.md §0.5, §0.9, §5, §6.9,
//! §A.9):
//!
//! * `seal-stark gen-sol-hasher [--out DIR]`: `Poseidon1KB16.sol` and its zero subtrees.
//! * `seal-stark gen-sol-transact|gen-sol-consolidate [--profile P100T] [--out DIR]`: a direct
//!   verifier (`<T>VerifierP100.sol`, its constraint stage, constants and data contract).
//! * `seal-stark gen-sol-root [--key FILE] [--out DIR] [--name N]`: the root verifier of a batch key.
//! * `seal-stark vectors [--out FILE]`: reference vectors for `Poseidon1KB16.sol`.
//! * `seal-stark fixture-transact|fixture-consolidate [--seed N] [--out DIR]`: seeded proofs of
//!   `TransactAir<2, 3>` (transfer, withdraw) or `ConsolidateAir<8, 1>` (8 → 1, 3 + 5 dummies →
//!   1) with the flat verifier's intermediate values.

use std::array;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use anyhow::{Result, anyhow, bail};
use p3_field::{PrimeCharacteristicRing, PrimeField32};
use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};
use seal_agg::evm::RootKey;
use seal_agg::evm::sol as root_sol;
use seal_client::codec::{digest_hex, fe_list, hex};
use seal_core::F;
use seal_core::config::Profile;
use seal_core::demo::{consolidate_demo, transact_demo};
use seal_core::evm::verifier_sol::{self, Target};
use seal_core::evm::{Trace, Verifier, encode_proof, poseidon_sol};
use seal_core::hash::{DEPTH, Digest, ZEROS, compress, permute};
use seal_core::prove::{
    prove_consolidate_with_config, prove_transact_with_config, verify_consolidate, verify_transact,
};

use crate::args::Args;
use crate::codec::{ef_json, read_bytes, write};
use crate::fixture::{proof_seed, seeded_proof_config};

/// Default outputs (run from `seal/`).
const OUT_SOL: &str = "../seal-pool/packages/contracts/src/contracts/seal/verifiers";
const OUT_FIXTURES: &str = "../seal-pool/packages/contracts/test/fixtures/seal";
const OUT_VECTORS: &str = "../seal-pool/packages/contracts/test/fixtures/seal/poseidon1.json";
/// The deployed batch root verifier: the 16-slot key, with split paths.
const ROOT_KEY: &str = "../seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key";
const ROOT_NAME: &str = "RootTransact16P100";
const ROOT_PATHS: &str = "1";
/// Seeds: the vectors', and the verifier fixtures' default. Proof k of the transact fixture
/// seeded `s` uses `s·TRANSACT_PROOF_SEEDS + k`; the consolidation fixture's, `fixture::proof_seed`.
const VECTORS_SEED: u64 = 0x9051;
const FIXTURE_SEED: &str = "1";
const TRANSACT_PROOF_SEEDS: u64 = 31;

/// `seal-stark gen-sol-hasher`: `Poseidon1KB16.sol` in `--out`, its zero subtrees in
/// `--out/generated` (docs/SPEC.md §0.5).
pub fn gen_sol_hasher(a: &Args) -> Result<()> {
    let out = PathBuf::from(a.get("--out").unwrap_or(OUT_SOL));
    let ps = poseidon_sol::generate();
    write(out.join("Poseidon1KB16.sol"), &ps.source)?;
    write(
        out.join("generated").join("Poseidon1Zeros.sol"),
        &ps.zeros_source,
    )?;
    println!(
        "wrote Poseidon1KB16.sol ({} data bytes) and generated/Poseidon1Zeros.sol to {}",
        ps.data_bytes,
        out.display()
    );
    Ok(())
}

/// `seal-stark gen-sol-transact`, `seal-stark gen-sol-consolidate`: the direct verifier of `target`.
pub fn gen_sol_direct(a: &Args, target: Target) -> Result<()> {
    let p = a.profile()?;
    let out = PathBuf::from(a.get("--out").unwrap_or(OUT_SOL));
    let art = verifier_sol::generate(target, &p);
    for (name, src) in &art.files {
        write(out.join(name), src)?;
    }
    let names: Vec<&str> = art.files.iter().map(|f| f.0.as_str()).collect();
    println!(
        "wrote {} ({} data bytes) to {}",
        names.join(", "),
        art.data.len(),
        out.display()
    );
    Ok(())
}

/// `seal-stark gen-sol-root`: `RootVerifier<name>.sol`, its constants and data contracts, from a root
/// key (docs/SPEC.md §A.9).
pub fn gen_sol_root(a: &Args) -> Result<()> {
    let key_path = a.get("--key").unwrap_or(ROOT_KEY);
    let out = PathBuf::from(a.get("--out").unwrap_or(OUT_SOL));
    let name = a.get("--name").unwrap_or(ROOT_NAME);
    let key = RootKey::from_bytes(&read_bytes(key_path)?)?;
    let art =
        root_sol::generate_with_paths(&key, name, a.num::<u8>("--paths", Some(ROOT_PATHS))? == 1);
    let vname = format!("RootVerifier{}", name.trim_start_matches("Root"));
    write(out.join(format!("{vname}.sol")), &art.verifier_sol)?;
    write(
        out.join("generated").join(format!("{name}Constants.sol")),
        &art.constants_sol,
    )?;
    write(
        out.join("generated").join(format!("{name}Data.sol")),
        &art.data_sol,
    )?;
    println!(
        "wrote {vname}.sol, {name}Constants.sol, {name}Data.sol ({} data bytes in {} contracts) to {}",
        art.data.len(),
        art.num_data,
        out.display()
    );
    Ok(())
}

/// `seal-stark vectors`: reference vectors for Poseidon1KB16.sol: permutations, compressions, zero
/// subtrees, a path (docs/SPEC.md §0.2, §0.3).
pub fn vectors(a: &Args) -> Result<()> {
    let out = a.get("--out").unwrap_or(OUT_VECTORS);
    let mut rng = StdRng::seed_from_u64(VECTORS_SEED);
    let rand_f = |rng: &mut StdRng| F::new(rng.random_range(0..F::ORDER_U32));
    let rand_digest = |rng: &mut StdRng| -> Digest { array::from_fn(|_| rand_f(rng)) };
    let mut j = String::from("{\n");
    let mut perms = Vec::new();
    for k in 0..4 {
        let x: [F; 16] = match k {
            0 => [F::ZERO; 16],
            1 => [F::NEG_ONE; 16],
            _ => array::from_fn(|_| rand_f(&mut rng)),
        };
        let y = permute(x);
        perms.push(format!(
            "{{\"input\": [{}], \"output\": [{}]}}",
            fe_list(&x),
            fe_list(&y)
        ));
    }
    let _ = writeln!(j, "  \"perms\": [{}],", perms.join(", "));
    let mut comps = Vec::new();
    for _ in 0..4 {
        let (l, r) = (rand_digest(&mut rng), rand_digest(&mut rng));
        comps.push(format!(
            "{{\"l\": \"{}\", \"r\": \"{}\", \"h\": \"{}\"}}",
            digest_hex(&l),
            digest_hex(&r),
            digest_hex(&compress(&l, &r))
        ));
    }
    let _ = writeln!(j, "  \"compress\": [{}],", comps.join(", "));
    let zs: Vec<String> = ZEROS
        .iter()
        .map(|z| format!("\"{}\"", digest_hex(z)))
        .collect();
    let _ = writeln!(j, "  \"zeros\": [{}],", zs.join(", "));
    // A path: random leaf, index and siblings.
    let leaf = rand_digest(&mut rng);
    let index: u32 = rng.random();
    let sibs: Vec<Digest> = (0..DEPTH).map(|_| rand_digest(&mut rng)).collect();
    let mut h = leaf;
    let mut nodes = Vec::new();
    for (i, sib) in sibs.iter().enumerate() {
        h = if (index >> i) & 1 == 0 {
            compress(&h, sib)
        } else {
            compress(sib, &h)
        };
        nodes.push(format!("\"{}\"", digest_hex(&h)));
    }
    let sh: Vec<String> = sibs
        .iter()
        .map(|d| format!("\"{}\"", digest_hex(d)))
        .collect();
    let _ = writeln!(
        j,
        "  \"path\": {{\"leaf\": \"{}\", \"index\": {index}, \"siblings\": [{}], \"nodes\": [{}]}}\n}}",
        digest_hex(&leaf),
        sh.join(", "),
        nodes.join(", ")
    );
    write(out, j)?;
    println!("wrote {out}");
    Ok(())
}

/// Calldata, public values and the flat verifier's intermediate values as JSON: the fixture of
/// the forge tests of a direct verifier.
pub fn trace_json(p: &Profile, cd: &[u8], pv: &[F], t: &Trace) -> String {
    let mut j = String::from("{\n");
    let _ = writeln!(j, "  \"profile\": \"{}\",", p.name);
    let _ = writeln!(j, "  \"calldata\": \"{}\",", hex(cd));
    let _ = writeln!(j, "  \"pv\": [{}],", fe_list(pv));
    let _ = writeln!(j, "  \"alpha\": {},", ef_json(&t.alpha));
    let _ = writeln!(j, "  \"zeta\": {},", ef_json(&t.zeta));
    let _ = writeln!(j, "  \"alphaPcs\": {},", ef_json(&t.alpha_pcs));
    for (r, b) in t.betas.iter().enumerate() {
        let _ = writeln!(j, "  \"beta{r}\": {},", ef_json(b));
    }
    let idx: Vec<String> = t.indices.iter().map(|i| i.to_string()).collect();
    let _ = writeln!(j, "  \"indices\": [{}],", idx.join(","));
    let _ = writeln!(j, "  \"folded\": {},", ef_json(&t.folded_constraints));
    let _ = writeln!(j, "  \"quotient\": {}", ef_json(&t.quotient));
    j.push_str("}\n");
    j
}

/// One seeded proof of a verifier fixture, checked by the flat verifier and Plonky3, written to
/// `<dir>/<stem>-<name>-<profile>.json`.
struct FixtureProof<'a> {
    dir: &'a Path,
    stem: &'a str,
    name: &'a str,
}

impl FixtureProof<'_> {
    fn write(
        &self,
        p: &Profile,
        v: &Verifier,
        cd: &[u8],
        pv: &[F],
        plonky3_accepts: bool,
    ) -> Result<()> {
        let name = self.name;
        let t = v
            .verify(cd, pv)
            .map_err(|e| anyhow!("flat verifier rejects its own {name} fixture: {e:?}"))?;
        if !plonky3_accepts {
            bail!("Plonky3 verifier rejects the {name} fixture");
        }
        let file = self.dir.join(format!(
            "{}-{name}-{}.json",
            self.stem,
            p.name.to_lowercase()
        ));
        write(&file, trace_json(p, cd, pv, &t))?;
        println!("wrote {} (calldata {} bytes)", file.display(), cd.len());
        Ok(())
    }
}

/// `seal-stark fixture-transact`, `seal-stark fixture-consolidate`: seeded proofs of the demo scenarios
/// (`demo::transact_demo`, `demo::consolidate_demo`) for the forge tests of the direct
/// verifiers (`<stem>-<name>-<profile>.json`).
pub fn fixture_direct(a: &Args, target: Target) -> Result<()> {
    let p = a.profile()?;
    let seed: u64 = a.num("--seed", Some(FIXTURE_SEED))?;
    let dir = PathBuf::from(a.get("--out").unwrap_or(OUT_FIXTURES));
    // Fixed seeds: fixtures must be reproducible. Real proofs use `Profile::config` (OS RNG).
    let mut rng = StdRng::seed_from_u64(seed);
    match target {
        Target::Transact => {
            let demo = transact_demo(&mut rng);
            let v = Verifier::transact(&p);
            for (k, (name, w)) in [("transfer", &demo.transfer), ("withdraw", &demo.withdraw)]
                .into_iter()
                .enumerate()
            {
                let config = seeded_proof_config(
                    &p,
                    seed.wrapping_mul(TRANSACT_PROOF_SEEDS)
                        .wrapping_add(k as u64),
                );
                let (proof, pv) = prove_transact_with_config(&config, &p, w);
                let ok = verify_transact::<2, 3>(&p, &proof, &pv);
                FixtureProof {
                    dir: &dir,
                    stem: "transact",
                    name,
                }
                .write(&p, &v, &encode_proof(&v.shape, &proof), &pv, ok)?;
            }
        }
        Target::Consolidate => {
            let demo = consolidate_demo(&mut rng);
            let v = Verifier::consolidate(&p);
            for (k, (name, w)) in [("eight", &demo.eight), ("three", &demo.three)]
                .into_iter()
                .enumerate()
            {
                let (proof, pv) = prove_consolidate_with_config(
                    &seeded_proof_config(&p, proof_seed(seed, k as u64)),
                    &p,
                    w,
                );
                let ok = verify_consolidate::<8, 1>(&p, &proof, &pv);
                FixtureProof {
                    dir: &dir,
                    stem: "consolidate",
                    name,
                }
                .write(&p, &v, &encode_proof(&v.shape, &proof), &pv, ok)?;
            }
        }
    }
    Ok(())
}
