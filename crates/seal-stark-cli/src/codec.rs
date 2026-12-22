//! The CLI's files: the flat JSON files the batch commands read, reading and writing files, and
//! the pool's leaves files. The encodings themselves (hex, ABI words, digests, leaves lines)
//! are `seal_client::codec`, shared with the browser prover.

use std::array;
use std::fs;
use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};
use p3_field::{BasedVectorSpace, PrimeField32};
use seal_client::codec::{digest, fe_list, parse_leaves};
use seal_core::hash::Digest;
use seal_core::tree::Tree;
use seal_core::{EF, F};

use crate::args::Args;

/// An extension element as a JSON array of its canonical coefficients.
pub fn ef_json(e: &EF) -> String {
    format!(
        "[{}]",
        fe_list(<EF as BasedVectorSpace<F>>::as_basis_coefficients_slice(e))
    )
}

/// The value of `"key": value` in a flat JSON object (quotes stripped; arrays whole).
pub fn json_field<'a>(j: &'a str, key: &str) -> Option<&'a str> {
    let k = format!("\"{key}\"");
    let at = j.find(&k)?;
    let rest = j[at + k.len()..]
        .trim_start()
        .strip_prefix(':')?
        .trim_start();
    let end = if rest.starts_with('[') {
        rest.find(']')? + 1
    } else {
        rest.find([',', '\n', '}'])?
    };
    Some(rest[..end].trim().trim_matches('"'))
}

/// A required field of a flat JSON object.
pub fn json_req<'a>(j: &'a str, key: &str) -> Result<&'a str> {
    json_field(j, key).ok_or_else(|| anyhow!("missing {key}"))
}

/// `N` canonical field elements from a JSON array field.
pub fn json_elems<const N: usize>(j: &str, key: &str) -> Result<[F; N]> {
    let xs: Vec<u32> = json_req(j, key)?
        .trim_matches(['[', ']'])
        .split(',')
        .map(|x| x.trim().parse::<u32>().with_context(|| key.to_string()))
        .collect::<Result<_>>()?;
    if xs.len() != N || xs.iter().any(|&x| x >= F::ORDER_U32) {
        bail!("{key}: need {N} canonical elements");
    }
    Ok(array::from_fn(|i| F::new(xs[i])))
}

/// Writes `s` to `path`, creating its directory.
pub fn write(path: impl AsRef<Path>, s: impl AsRef<[u8]>) -> Result<()> {
    let path = path.as_ref();
    if let Some(dir) = path.parent()
        && !dir.as_os_str().is_empty()
    {
        fs::create_dir_all(dir)?;
    }
    fs::write(path, s).with_context(|| path.display().to_string())
}

/// Reads a text file: a note, witness, leaves or batch slot file.
pub fn read(path: &str) -> Result<String> {
    fs::read_to_string(path).with_context(|| path.to_string())
}

/// Reads a binary proof, key or memo.
pub fn read_bytes(path: &str) -> Result<Vec<u8>> {
    fs::read(path).with_context(|| path.to_string())
}

/// Writes JSON to `--out` and prints `summary`, or prints the JSON itself.
pub fn emit(a: &Args, json: &str, summary: impl FnOnce(&str) -> String) -> Result<()> {
    match a.get("--out") {
        Some(path) => {
            write(path, json)?;
            println!("{}", summary(path));
        }
        None => print!("{json}"),
    }
    Ok(())
}

/// The pool's leaves from the `INDEX CM [CM...]` lines of `path` (`parse_leaves`).
pub fn read_leaves(path: &str) -> Result<Vec<Digest>> {
    parse_leaves(read(path)?.lines()).with_context(|| path.to_string())
}

/// The tree of the leaves of `path`: one digest per line, in insertion order.
pub fn read_leaf_list(path: &str) -> Result<Tree> {
    let text = read(path)?;
    if text.lines().any(|line| line.split_whitespace().count() > 1) {
        return Ok(seal_client::codec::tree_of(&parse_leaves(text.lines())?));
    }
    let leaves = text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(digest)
        .collect::<Result<Vec<_>>>()?;
    Ok(Tree::from_leaves(leaves))
}

#[cfg(test)]
mod tests {
    use super::*;
    use p3_field::PrimeCharacteristicRing;
    use seal_client::codec::digest_hex;

    #[test]
    fn leaves_parse_by_index() {
        let dir = std::env::temp_dir().join(format!("seal-leaves-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("leaves.txt");
        let a = digest_hex(&[F::ONE; 8]);
        let b = digest_hex(&[F::TWO; 8]);
        std::fs::write(&f, format!("0x1 {b} {a}\n0 {a}\n")).unwrap();
        let l = read_leaves(f.to_str().unwrap()).unwrap();
        assert_eq!(l, vec![[F::ONE; 8], [F::TWO; 8], [F::ONE; 8]]);
        std::fs::write(&f, format!("1 {b}\n")).unwrap();
        assert!(read_leaves(f.to_str().unwrap()).is_err());
    }
}
