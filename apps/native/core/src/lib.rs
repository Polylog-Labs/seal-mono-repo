//! seal-app-core: what the SEAL app does natively, with no Tauri types, so another shell (a Swift
//! one through UniFFI, say) could call the same functions.
//!
//! Proofs: `prove` runs the browser prover's own entry points (`crates/seal-wasm`:
//! `prove_transact_json`, `prove_batch_json`, `prove_consolidate_json`) on a native thread pool,
//! then checks the result the way the proof worker does (apps/web/workers/stark-prover.ts) before
//! it hands it back: the relayer's native verifier for a direct proof, the aggregator's check of a
//! batch client proof. The witness and the result are the JSON texts of the browser prover, so
//! the page's types (`crates/seal-wasm/js/types.d.ts`) hold unchanged.

use anyhow::{Context, Result, bail};
use seal_client::codec::unhex;
use seal_core::verify::{verify_consolidate, verify_transact};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Instant;

pub mod sample;

/// The kinds of `apps/web/src/stark-prover.ts` (`StarkProofKind`).
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ProofKind {
    /// A direct transfer or withdraw (`TransactVerifierP100T`).
    Transact,
    /// The same witness as a batch slot of `P100_BATCH`, for a relayer's batch.
    Batch,
    /// 1..8 notes of one key and one position merged into one (`ConsolidateVerifierP100T`).
    Consolidate,
}

/// A checked proof: the prover's result object, its proving time and the threads it could use.
/// The page's `StarkProof` without the WASM fields (`memoryBytes`, `build`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Proof {
    pub result: Value,
    pub ms: f64,
    pub threads: usize,
}

/// The threads a proof runs on: rayon's global pool, one per logical core.
pub fn threads() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get())
}

/// Proves `witness` (a witness JSON text of the browser prover) as `kind` and checks the proof.
pub fn prove(kind: ProofKind, witness: &str) -> Result<Proof> {
    let started = Instant::now();
    let text = match kind {
        ProofKind::Transact => seal_wasm::prove_transact_json(witness),
        ProofKind::Batch => seal_wasm::prove_batch_json(witness),
        ProofKind::Consolidate => seal_wasm::prove_consolidate_json(witness),
    }?;
    let ms = started.elapsed().as_secs_f64() * 1000.0;
    let result: Value = serde_json::from_str(&text).context("proof JSON")?;
    // As the proof worker: never hand back a proof the pool (or the aggregator) would refuse.
    if !verifies(kind, &result)? {
        bail!("Local proof verification failed");
    }
    Ok(Proof {
        result,
        ms,
        threads: threads(),
    })
}

/// Whether the verifier of `kind` accepts `result`'s `proof` (0x-hex) for its `publicValues`.
pub fn verifies(kind: ProofKind, result: &Value) -> Result<bool> {
    let proof = result
        .get("proof")
        .and_then(Value::as_str)
        .context("the result has no proof")?;
    let public_values = result
        .get("publicValues")
        .and_then(Value::as_array)
        .context("the result has no public values")?
        .iter()
        .map(|x| {
            x.as_u64()
                .and_then(|x| u32::try_from(x).ok())
                .context("a public value is not a field element")
        })
        .collect::<Result<Vec<u32>>>()?;
    Ok(match kind {
        ProofKind::Batch => seal_wasm::verifies_batch(proof, &public_values)?,
        ProofKind::Transact => verify_transact(&unhex(proof)?, &public_values).is_ok(),
        ProofKind::Consolidate => verify_consolidate(&unhex(proof)?, &public_values).is_ok(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A transfer proves, verifies, and a changed public value is refused.
    #[test]
    fn proves_and_checks_a_transfer() {
        let proof = prove(ProofKind::Transact, &sample::transfer_witness()).unwrap();
        assert!(proof.result["changeNote"].is_object());
        let mut changed = proof.result.clone();
        let first = changed["publicValues"][0].as_u64().unwrap();
        changed["publicValues"][0] = Value::from(first ^ 1);
        assert!(!verifies(ProofKind::Transact, &changed).unwrap());
        // A direct proof is not a batch client proof.
        assert!(!verifies(ProofKind::Batch, &proof.result).unwrap());
    }

    /// The same witness proves as a batch slot, which only the batch check accepts.
    #[test]
    fn proves_a_batch_slot() {
        let proof = prove(ProofKind::Batch, &sample::transfer_witness()).unwrap();
        assert_eq!(proof.result["method"], "batch");
        assert!(!verifies(ProofKind::Transact, &proof.result).unwrap_or(false));
    }

    /// A witness that is not JSON is an error, not a panic.
    #[test]
    fn refuses_a_bad_witness() {
        assert!(prove(ProofKind::Transact, "{").is_err());
    }
}
