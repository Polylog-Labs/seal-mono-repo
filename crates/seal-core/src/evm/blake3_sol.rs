//! Empty-subtree roots for the Solidity note tree.

use crate::hash::{DEPTH, ZEROS, digest_word};

pub fn zeros() -> String {
    let bytes: Vec<_> = ZEROS.iter().flat_map(digest_word).collect();
    include_str!("templates/Blake3Zeros.sol.tmpl")
        .replace("{{ZEROS}}", &super::sol::hex(&bytes))
        .replace("{{DEPTH}}", &DEPTH.to_string())
}
