//! Where a proof's inputs sit in the pool (SPEC §7.2): the root the proof names and the path from
//! each input's leaf to it. A witness gives every leaf under the root (`leaves`), or the root and
//! each input's path (`root`, `paths`), which stay `DEPTH` siblings per input however large the
//! pool grows (#370). Either way each input is checked against them before anything is proved.
//!
//! [`tree_json`] and [`sparse_json`] give the `root` and `paths` of a witness: from the pool's
//! tree kept between proofs (`seal-wasm`'s `PoolTree`), or for a key proof's tree of its own
//! notes (SPEC §4.16).

use anyhow::{Context, Result, anyhow, bail};
use seal_core::hash::{DEPTH, Digest};
use seal_core::tree::{Tree, root_from_path, sparse};
use serde_json::json;

use crate::codec::{digest, digest_hex, parse_leaves, tree_of};

/// What a proof reads of the pool: the root it names and the path of each input's leaf.
pub trait Merkle {
    /// The root the proof names.
    fn root(&self) -> Digest;
    /// The siblings of leaf `index` from the leaf upwards, for a leaf that [`Merkle::holds`] an
    /// input.
    fn path(&self, index: u32) -> [Digest; DEPTH];
    /// Whether leaf `index` holds `cm` under the root.
    fn holds(&self, index: u32, cm: &Digest) -> bool;
}

impl Merkle for Tree {
    fn root(&self) -> Digest {
        Tree::root(self)
    }
    fn path(&self, index: u32) -> [Digest; DEPTH] {
        Tree::path(self, index)
    }
    fn holds(&self, index: u32, cm: &Digest) -> bool {
        self.leaf(index as usize) == Some(cm)
    }
}

/// A root and the paths of the inputs' leaves to it, as a witness gives them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Paths {
    pub root: Digest,
    /// Each input's leaf index and its siblings from the leaf upwards.
    pub paths: Vec<(u32, [Digest; DEPTH])>,
}

impl Paths {
    fn of(&self, index: u32) -> Option<&[Digest; DEPTH]> {
        self.paths.iter().find(|p| p.0 == index).map(|p| &p.1)
    }
}

impl Merkle for Paths {
    fn root(&self) -> Digest {
        self.root
    }
    fn path(&self, index: u32) -> [Digest; DEPTH] {
        *self.of(index).expect("a path for each input")
    }
    fn holds(&self, index: u32, cm: &Digest) -> bool {
        self.of(index)
            .is_some_and(|path| root_from_path(cm, index, path) == self.root)
    }
}

/// The pool as a witness gives it.
pub enum Membership {
    /// The tree of every leaf under the root.
    Leaves(Tree),
    /// The root and each input's path.
    Paths(Paths),
}

impl Membership {
    /// The membership of a witness: its `leaves` (lines `INDEX CM [CM...]`, [`parse_leaves`]),
    /// or its `root` and `paths`, one per input in the order of `indices` (`inIndex`), each
    /// `DEPTH` siblings from the leaf upwards; never both.
    pub fn from_witness(
        leaves: Option<Vec<String>>,
        root: Option<String>,
        paths: Option<Vec<Vec<String>>>,
        indices: &[u32],
    ) -> Result<Self> {
        match (leaves, root, paths) {
            (Some(leaves), None, None) => Ok(Self::Leaves(tree_of(&parse_leaves(
                leaves.iter().map(String::as_str),
            )?))),
            (None, Some(root), Some(paths)) => {
                if paths.len() != indices.len() {
                    bail!("give one path per input note");
                }
                let paths = indices
                    .iter()
                    .zip(paths)
                    .map(|(&index, path)| {
                        let siblings: Vec<Digest> = path
                            .iter()
                            .map(String::as_str)
                            .map(digest)
                            .collect::<Result<_>>()?;
                        let siblings = siblings
                            .try_into()
                            .map_err(|_| anyhow!("a path is {DEPTH} siblings"))?;
                        Ok((index, siblings))
                    })
                    .collect::<Result<_>>()?;
                Ok(Self::Paths(Paths {
                    root: digest(&root).context("root")?,
                    paths,
                }))
            }
            _ => bail!("give the pool's leaves, or its root and the inputs' paths"),
        }
    }
}

impl Merkle for Membership {
    fn root(&self) -> Digest {
        match self {
            Self::Leaves(tree) => Merkle::root(tree),
            Self::Paths(paths) => paths.root(),
        }
    }
    fn path(&self, index: u32) -> [Digest; DEPTH] {
        match self {
            Self::Leaves(tree) => Merkle::path(tree, index),
            Self::Paths(paths) => paths.path(index),
        }
    }
    fn holds(&self, index: u32, cm: &Digest) -> bool {
        match self {
            Self::Leaves(tree) => tree.holds(index, cm),
            Self::Paths(paths) => paths.holds(index, cm),
        }
    }
}

/// The witness fields `root` and `paths` as a JSON object.
pub fn paths_json(root: &Digest, paths: &[[Digest; DEPTH]]) -> String {
    let paths: Vec<Vec<String>> = paths
        .iter()
        .map(|p| p.iter().map(digest_hex).collect())
        .collect();
    json!({ "root": digest_hex(root), "paths": paths }).to_string()
}

/// Appends `leaves` (commitments as hex, in leaf order) to `tree`; a leaf that is not a digest
/// appends none of them.
pub fn append_hex(tree: &mut Tree, leaves: &[String]) -> Result<()> {
    let leaves: Vec<Digest> = leaves
        .iter()
        .enumerate()
        .map(|(k, l)| digest(l).with_context(|| format!("leaf {}", tree.len() + k)))
        .collect::<Result<_>>()?;
    if (tree.len() + leaves.len()) as u64 > 1u64 << DEPTH {
        bail!("the tree holds at most 2^{DEPTH} leaves");
    }
    tree.extend(&leaves);
    Ok(())
}

/// [`paths_json`] of the tree of the first `count` leaves of `tree`: its root and the path
/// of each of `indices`.
pub fn tree_json(tree: &Tree, count: u32, indices: &[u32]) -> Result<String> {
    let count = count as usize;
    if count > tree.len() {
        bail!("the tree holds {} leaves, not {count}", tree.len());
    }
    if let Some(i) = indices.iter().find(|&&i| i as usize >= count) {
        bail!("leaf {i} is not among the first {count}");
    }
    let paths: Vec<_> = indices.iter().map(|&i| tree.path_at(i, count)).collect();
    Ok(paths_json(&tree.root_at(count), &paths))
}

/// [`paths_json`] of the tree that holds only `cms` at `indices` (distinct) and zeros
/// elsewhere: a key proof's (SPEC §4.16).
pub fn sparse_json(indices: &[u32], cms: &[String]) -> Result<String> {
    if indices.len() != cms.len() {
        bail!("give one leaf index per commitment");
    }
    let leaves: Vec<(u32, Digest)> = indices
        .iter()
        .zip(cms)
        .map(|(&i, cm)| Ok((i, digest(cm)?)))
        .collect::<Result<_>>()?;
    let mut seen = indices.to_vec();
    seen.sort_unstable();
    if seen.windows(2).any(|w| w[0] == w[1]) {
        bail!("two commitments at one leaf");
    }
    let (root, paths) = sparse(&leaves);
    Ok(paths_json(&root, &paths))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests_rng::seeded;
    use rand::RngExt;
    use seal_core::hash::ZEROS;
    use seal_core::note::random_digest;

    fn hexes(leaves: &[Digest]) -> Vec<String> {
        leaves.iter().map(digest_hex).collect()
    }

    /// The witness fields of a tree kept and appended to give, for any count it holds, the root
    /// and paths of the tree of exactly that many leaves; parsed back, they hold the inputs, and
    /// refuse another commitment, index or root.
    #[test]
    fn kept_tree_paths_are_the_prefix_tree() {
        let mut rng = seeded(370);
        let leaves: Vec<Digest> = (0..700).map(|_| random_digest(&mut rng)).collect();
        let mut kept = Tree::new();
        for chunk in leaves.chunks(97) {
            append_hex(&mut kept, &hexes(chunk)).unwrap();
        }
        for _ in 0..12 {
            let count = rng.random_range(1..=leaves.len());
            let indices = [
                rng.random_range(0..count) as u32,
                rng.random_range(0..count) as u32,
            ];
            let j: serde_json::Value =
                serde_json::from_str(&tree_json(&kept, count as u32, &indices).unwrap()).unwrap();
            let paths: Vec<Vec<String>> = serde_json::from_value(j["paths"].clone()).unwrap();
            let m = Membership::from_witness(
                None,
                Some(j["root"].as_str().unwrap().into()),
                Some(paths),
                &indices,
            )
            .unwrap();
            let tree = Tree::from_leaves(leaves[..count].to_vec());
            assert_eq!(Merkle::root(&m), tree.root());
            for &i in &indices {
                assert_eq!(Merkle::path(&m, i), tree.path(i));
                assert!(m.holds(i, &leaves[i as usize]));
                assert!(!m.holds(i, &random_digest(&mut rng)));
            }
            let other = (0..count as u32).find(|i| !indices.contains(i));
            assert!(other.is_none_or(|i| !m.holds(i, &leaves[i as usize])));
        }
        assert!(tree_json(&kept, 701, &[0]).is_err());
        assert!(tree_json(&kept, 10, &[10]).is_err());
        let bad = vec![format!("0x{}", "ff".repeat(32))];
        assert!(append_hex(&mut kept, &bad).is_err());
        assert_eq!(kept.len(), 700);
    }

    /// A witness gives `leaves`, or `root` with one path of `DEPTH` siblings per input.
    #[test]
    fn witness_gives_leaves_or_paths() {
        let zero = digest_hex(&ZEROS[0]);
        let path = vec![zero.clone(); DEPTH];
        let leaves = Some(vec![format!("0 {zero}")]);
        let ok = |l, r: Option<&str>, p: Option<Vec<Vec<String>>>| {
            Membership::from_witness(l, r.map(String::from), p, &[0]).is_ok()
        };
        assert!(ok(leaves.clone(), None, None));
        assert!(ok(None, Some(&zero), Some(vec![path.clone()])));
        assert!(!ok(leaves.clone(), Some(&zero), Some(vec![path.clone()])));
        assert!(!ok(None, Some(&zero), None));
        assert!(!ok(None, None, Some(vec![path.clone()])));
        assert!(!ok(None, None, None));
        assert!(!ok(None, Some(&zero), Some(vec![path[1..].to_vec()])));
        assert!(!ok(None, Some(&zero), Some(vec![path.clone(), path])));
    }

    /// A key proof's tree: its notes' paths reach its root; repeated indices are refused.
    #[test]
    fn sparse_paths_reach_the_root() {
        let mut rng = seeded(4016);
        let cms = [random_digest(&mut rng), random_digest(&mut rng)];
        let j: serde_json::Value =
            serde_json::from_str(&sparse_json(&[9, 1 << 30], &hexes(&cms)).unwrap()).unwrap();
        let paths: Vec<Vec<String>> = serde_json::from_value(j["paths"].clone()).unwrap();
        let m = Membership::from_witness(
            None,
            Some(j["root"].as_str().unwrap().into()),
            Some(paths),
            &[9, 1 << 30],
        )
        .unwrap();
        assert!(m.holds(9, &cms[0]) && m.holds(1 << 30, &cms[1]));
        assert!(sparse_json(&[3, 3], &hexes(&cms)).is_err());
        assert!(sparse_json(&[3], &hexes(&cms)).is_err());
    }
}
