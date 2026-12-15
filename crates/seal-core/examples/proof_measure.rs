//! Compare the same two SEAL statements, including the exact onchain proof encoding.
//! Use only synthetic witnesses. Keep raw proof fixtures outside the checkout.
use p3_air::BaseAir;
use p3_field::PrimeField32;
use rand::{SeedableRng, rngs::StdRng};
use seal_core::{
    config::{P100T, ProofMemory},
    demo,
    evm::{Shape, Verifier, encode_proof},
    prove,
};
use std::{env, fs, path::PathBuf, time::Instant};

fn main() {
    let mut args = env::args().skip(1);
    let kind = args.next().expect("transfer, withdraw, eight or three");
    let profile = P100T;
    let mut rng = StdRng::seed_from_u64(0x5ea1);
    let is_transact = match kind.as_str() {
        "transfer" | "withdraw" => true,
        "eight" | "three" => false,
        _ => panic!("unknown statement"),
    };
    let (shape, rows, public, params) = if is_transact {
        let a = seal_air::transact::TransactAir::<2, 3>::new();
        (
            Shape::transact(&profile),
            a.layout.rows,
            a.num_public_values(),
            profile.security_of(&a, a.layout.rows),
        )
    } else {
        let a = seal_air::consolidate::ConsolidateAir::<8, 1>::new();
        (
            Shape::consolidate(&profile),
            a.layout.rows,
            a.num_public_values(),
            profile.security_of(&a, a.layout.rows),
        )
    };
    println!(
        "kind={kind} rows={rows} width={} public={public} chunks={} proof_head={} params={params:?}",
        shape.width,
        shape.chunks,
        shape.head().siblings
    );
    let Some(dest) = args.next().map(PathBuf::from) else {
        return;
    };
    let config = profile.config_with_memory(
        rand::make_rng::<StdRng>(),
        rand::make_rng::<StdRng>(),
        ProofMemory::Compact,
    );
    let t = Instant::now();
    let (proof, pv) = if is_transact {
        let demo = demo::transact_demo(&mut rng);
        let w = if kind == "transfer" {
            demo.transfer
        } else {
            demo.withdraw
        };
        prove::prove_transact_with_config(&config, &profile, &w)
    } else {
        let demo = demo::consolidate_demo(&mut rng);
        let w = if kind == "eight" {
            demo.eight
        } else {
            demo.three
        };
        prove::prove_consolidate_with_config(&config, &profile, &w)
    };
    let elapsed = t.elapsed();
    let raw = encode_proof(&shape, &proof);
    let bytes: Vec<u8> = pv
        .iter()
        .flat_map(|f| {
            let mut value = [0u8; 32];
            value[28..].copy_from_slice(&f.as_canonical_u32().to_be_bytes());
            value
        })
        .collect();
    let nonzero = raw.iter().filter(|&&x| x != 0).count();
    println!(
        "prove_ms={} proof_bytes={} nonzero={} public_bytes={}",
        elapsed.as_millis(),
        raw.len(),
        nonzero,
        bytes.len()
    );
    fs::create_dir_all(&dest).unwrap();
    fs::write(dest.join(format!("{kind}.proof")), &raw).unwrap();
    fs::write(dest.join(format!("{kind}.pv")), bytes).unwrap();
    let t = Instant::now();
    assert!(if is_transact {
        prove::verify_transact::<2, 3>(&profile, &proof, &pv)
    } else {
        prove::verify_consolidate::<8, 1>(&profile, &proof, &pv)
    });
    println!("plonky3_verified_us={}", t.elapsed().as_micros());
    let v = if is_transact {
        Verifier::transact(&profile)
    } else {
        Verifier::consolidate(&profile)
    };
    let t = Instant::now();
    for _ in 0..31 {
        let _ = std::hint::black_box(v.verify(&raw, &pv).unwrap());
    }
    println!("encoded_verify_mean_us={}", t.elapsed().as_micros() / 31);
}
