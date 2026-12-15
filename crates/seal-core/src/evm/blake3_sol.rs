//! Empty-subtree roots for the Solidity note tree.

use crate::hash::{DEPTH, ZEROS, digest_word};

pub fn zeros() -> String {
    let bytes: Vec<_> = ZEROS.iter().flat_map(digest_word).collect();
    include_str!("templates/Blake3Zeros.sol.tmpl")
        .replace("{{ZEROS}}", &super::sol::hex(&bytes))
        .replace("{{DEPTH}}", &DEPTH.to_string())
}

fn digest_hex(d: &crate::hash::Digest) -> String {
    format!("0x{}", super::sol::hex(&digest_word(d)))
}

/// Deterministic pair, empty-tree and full path vectors for Forge.
pub fn vectors() -> String {
    use crate::hash::{Digest, compress, from_bytes};
    use rand::{RngExt, SeedableRng, rngs::StdRng};
    use std::fmt::Write as _;
    let mut rng = StdRng::seed_from_u64(0x9051);
    let rand_digest = |rng: &mut StdRng| -> Digest { from_bytes(&rng.random()) };
    let mut j = String::from("{\n");
    // Include complete note hashes so Forge checks the same tag and limb encodings.
    let mut word = [0u8; 32];
    for (i, limb) in word.chunks_exact_mut(4).enumerate() {
        limb.copy_from_slice(&(1_000_000 * (i as u32 + 1) + 7).to_be_bytes());
    }
    let pre = from_bytes(&word);
    let commitments = [
        ([0u8; 20], 0, 1_000_000_000_000_000_000u128),
        ([0x11; 20], 1, 123_456_789_012_345_678_901_234_567_890),
        ([255; 20], 1, u128::MAX),
    ]
    .map(|(token, mode, shares)| {
        let id = crate::note::position_id(&token, mode);
        format!(
            "\"{}\"",
            digest_hex(&crate::note::commitment(&pre, &id, shares))
        )
    });
    let _ = writeln!(j, "  \"pre\": \"{}\",", digest_hex(&pre));
    let _ = writeln!(j, "  \"commitments\": [{}],", commitments.join(", "));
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
    j
}
