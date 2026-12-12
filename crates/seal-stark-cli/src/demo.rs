//! The terminal demos (OS randomness for keys, blindings, masks and salts):
//!
//! * `seal-stark demo-transact [--profile P100T] [--deposits N] [--out FILE]`: Alice deposits N notes;
//!   she sends 120 shares from two of them to Bob and keeps the change (a private transfer: no
//!   asset, amount or party is public); Bob spends the note with his second input disabled and
//!   withdraws 52 shares, 2 of them to a relayer as its fee (docs/SPEC.md §2). With `--out`,
//!   writes the withdrawal's calldata for TransactVerifierP100T.
//! * `seal-stark demo-consolidate [--profile P100T] [--deposits N]`: Alice deposits N notes and merges
//!   eight of them into one note of her own; then she merges that note with two more and five
//!   disabled inputs. Only nullifiers, the new commitment and ctx are public. Rust only
//!   (docs/SPEC.md §6).

use std::time::Instant;

use anyhow::{Result, anyhow, bail};
use p3_field::PrimeCharacteristicRing;
use rand::rngs::StdRng;
use seal_core::F;
use seal_core::config::Profile;
use seal_core::consolidate::{ConsolidateAir, WIDTH as CONSOLIDATE_WIDTH};
use seal_core::demo::{consolidate_demo_with, transact_demo_with};
use seal_core::evm::{Trace, Verifier, encode_proof};
use seal_core::prove::{prove_consolidate, prove_transact, verify_consolidate, verify_transact};
use seal_core::trace::consolidate::ConsolidateWitness;
use seal_core::trace::transact::TransactWitness;
use seal_core::transact::{TransactAir, WIDTH as TRANSACT_WIDTH};
use serde::Serialize;

use crate::args::Args;
use crate::codec::write;
use crate::verifier::trace_json;

/// One proof of a demo: prove, verify with Plonky3, and print the timings and size.
fn timed<P: Serialize>(
    name: &str,
    prove: impl FnOnce() -> (P, Vec<F>),
    verify: impl FnOnce(&P, &[F]) -> bool,
) -> Result<(P, Vec<F>)> {
    let t = Instant::now();
    let (proof, pv) = prove();
    let prove_s = t.elapsed().as_secs_f64();
    let t = Instant::now();
    if !verify(&proof, &pv) {
        bail!("{name}: Plonky3 verifier rejects the proof");
    }
    let verify_s = t.elapsed().as_secs_f64();
    let bytes = postcard::to_allocvec(&proof)?.len();
    println!(
        "  {name:<34} prove {prove_s:>6.3} s   verify {verify_s:>6.3} s   ok   proof {bytes} bytes"
    );
    Ok((proof, pv))
}

/// `seal-stark demo-transact`.
pub fn demo_transact(a: &Args) -> Result<()> {
    let p = a.profile()?;
    let deposits: usize = a.num("--deposits", Some("8"))?;
    if deposits < 2 {
        bail!("--deposits must be at least 2");
    }
    let air = TransactAir::<2, 3>::new();
    let sec = p.security_of(&air, air.layout.rows);
    println!(
        "seal-stark demo-transact: TransactAir<2, 3> ({} rows x {} columns), profile {}, Plonky3 soundness estimate {} bits ({} under conjectures), hiding enabled",
        air.layout.rows, TRANSACT_WIDTH, p.name, sec.proven_bits, sec.conjectured_bits
    );
    let mut rng: StdRng = rand::make_rng();
    let demo = transact_demo_with(&mut rng, deposits);
    println!("  tree: {deposits} deposits of Alice (depth 32)");
    let pvl = air.layout.pv.clone();
    let flat = Verifier::transact(&p);
    let run = |name: &str, w: &TransactWitness<2, 3>| -> Result<(Vec<F>, Vec<u8>, Trace)> {
        let (proof, pv) = timed(
            name,
            || prove_transact(&p, w),
            |proof, pv| verify_transact::<2, 3>(&p, proof, pv),
        )?;
        // The flat mirror of TransactVerifierP100T accepts the same calldata.
        let cd = encode_proof(&flat.shape, &proof);
        let t = flat
            .verify(&cd, &pv)
            .map_err(|e| anyhow!("{name}: flat EVM verifier rejects: {e:?}"))?;
        let mut bad = pv.clone();
        bad[pvl.ctx] += F::ONE;
        if verify_transact::<2, 3>(&p, &proof, &bad) || flat.verify(&cd, &bad).is_ok() {
            bail!("{name}: a changed ctx was accepted");
        }
        println!(
            "    flat EVM verifier: ok ({} calldata bytes); changed ctx rejected by both",
            cd.len()
        );
        Ok((pv, cd, t))
    };
    // 1. Private transfer: notes 0 and 1 (100 + 110) -> 120 to Bob + 90 change.
    let (pv, _, _) = run("transfer (120 to Bob, 90 change)", &demo.transfer)?;
    let hidden = pv[pvl.pub_asset..pvl.ctx].iter().all(|x| *x == F::ZERO);
    println!(
        "    public: 2 nullifiers, 3 commitments, ctx, scope; pubAsset and publicOut zero: {hidden}"
    );
    // 2. Bob withdraws 50 through a relayer (fee 2): publicOut = 52, 68 stay in the pool.
    let (pv, cd, t) = run("relayed withdraw 52 (1 input)", &demo.withdraw)?;
    let shown = pv[pvl.pub_asset..pvl.pub_asset + 6] == demo.withdraw.asset[..];
    println!(
        "    public: pubAsset = asset: {shown}, publicOut = 52 shares (50 to Bob, 2 to the relayer)"
    );
    if let Some(file) = a.get("--out") {
        write(file, trace_json(&p, &cd, &pv, &t))?;
        println!("  wrote the withdrawal's calldata to {file}");
    }
    println!("ok");
    Ok(())
}

/// `seal-stark demo-consolidate`.
pub fn demo_consolidate(a: &Args) -> Result<()> {
    let p: Profile = a.profile()?;
    let deposits: usize = a.num("--deposits", Some("10"))?;
    if deposits < 10 {
        bail!("--deposits must be at least 10");
    }
    let air = ConsolidateAir::<8, 1>::new();
    let sec = p.security_of(&air, air.layout.rows);
    println!(
        "seal-stark demo-consolidate: ConsolidateAir<8, 1> ({} rows x {} columns, {} constraints, {} public values), profile {}, Plonky3 soundness estimate {} bits ({} under conjectures), hiding enabled",
        air.layout.rows,
        CONSOLIDATE_WIDTH,
        sec.num_constraints,
        air.layout.pv.len,
        p.name,
        sec.proven_bits,
        sec.conjectured_bits
    );
    let mut rng: StdRng = rand::make_rng();
    let demo = consolidate_demo_with(&mut rng, deposits);
    println!("  tree: {deposits} deposits of Alice (depth 32)");
    let pvl = air.layout.pv.clone();
    let run = |name: &str, w: &ConsolidateWitness<8, 1>| -> Result<()> {
        let (proof, pv) = timed(
            name,
            || prove_consolidate(&p, w),
            |proof, pv| verify_consolidate::<8, 1>(&p, proof, pv),
        )?;
        let mut bad = pv;
        bad[pvl.ctx] += F::ONE;
        if verify_consolidate::<8, 1>(&p, &proof, &bad) {
            bail!("{name}: a changed ctx was accepted");
        }
        println!("    public: 8 nullifiers, 1 commitment, ctx; changed ctx rejected");
        Ok(())
    };
    let total = |w: &ConsolidateWitness<8, 1>| w.outputs[0].shares;
    // 1. Notes 0..7 into one.
    run(
        &format!("8 notes -> 1 ({} shares)", total(&demo.eight)),
        &demo.eight,
    )?;
    // 2. The merged note and notes 8 and 9, with five disabled inputs.
    run(
        &format!("3 notes + 5 dummies -> 1 ({})", total(&demo.three)),
        &demo.three,
    )?;
    println!("ok");
    Ok(())
}
