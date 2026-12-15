//! Proving time of the sample transfer, natively: `cargo run --release --example bench [runs]`.
use seal_app_core::{ProofKind, prove, sample, threads};

fn main() -> anyhow::Result<()> {
    let runs: usize = std::env::args().nth(1).map_or(Ok(3), |n| n.parse())?;
    let witness = sample::transfer_witness();
    println!("{} threads", threads());
    for kind in [ProofKind::Transact, ProofKind::Batch] {
        for run in 1..=runs {
            let proof = prove(kind, &witness)?;
            println!("{kind:?} #{run}: {:.0} ms, checked", proof.ms);
        }
    }
    Ok(())
}
