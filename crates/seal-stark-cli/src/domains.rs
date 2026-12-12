//! `seal-stark gen-domains [--spec FILE] [--out FILE]`: the domain tables of docs/SPEC.md §1.1 and the
//! forge vectors `contracts/testdata/domains.json`, from `seal_core::domains`.
//!
//! `seal-stark gen-sdk-vectors [--out FILE]`: the vectors of the SDK helpers,
//! `seal/crates/core/testdata/sdk-vectors.json`, from `seal_client::sdk`.

use anyhow::{Result, bail};
use seal_core::domains::{SPEC_BEGIN, SPEC_END, spec_tables, vectors_json};

use crate::args::Args;
use crate::codec::{read, write};

/// Default outputs (run from `seal/`).
const SPEC: &str = "../docs/hash-based/SPEC.md";
const OUT_VECTORS: &str = "../seal-pool/packages/contracts/test/fixtures/seal/domains.json";
const OUT_SDK_VECTORS: &str = "seal-core/testdata/sdk-vectors.json";

/// Rewrites the block between the markers in `--spec` and writes `--out`.
pub fn gen_domains(a: &Args) -> Result<()> {
    let spec = a.get("--spec").unwrap_or(SPEC);
    let out = a.get("--out").unwrap_or(OUT_VECTORS);
    let text = read(spec)?;
    let (Some(begin), Some(end)) = (text.find(SPEC_BEGIN), text.find(SPEC_END)) else {
        bail!("{spec}: no domain table markers");
    };
    let updated = format!(
        "{}{}{}",
        &text[..begin],
        spec_tables(),
        &text[end + SPEC_END.len()..]
    );
    write(spec, updated)?;
    write(out, vectors_json())?;
    println!("wrote the domain tables to {spec} and {out}");
    Ok(())
}

/// Writes the vectors of the SDK helpers to `--out`.
pub fn gen_sdk_vectors(a: &Args) -> Result<()> {
    let out = a.get("--out").unwrap_or(OUT_SDK_VECTORS);
    write(out, seal_client::sdk::vectors_json())?;
    println!("wrote the SDK vectors to {out}");
    Ok(())
}
