//! Depth-32 incremental Merkle tree over `compress`, mirroring the onchain tree.

use crate::hash::{DEPTH, Digest, ZEROS, compress};

#[derive(Clone, Debug, Default)]
pub struct Tree {
    /// `levels[0]` holds the leaves; `levels[l]` the nodes at height `l` that have a
    /// non-empty subtree. Nodes to the right of the last one are `ZEROS[l]`.
    levels: Vec<Vec<Digest>>,
}

impl Tree {
    pub fn new() -> Self {
        Self {
            levels: vec![Vec::new(); DEPTH + 1],
        }
    }

    pub fn len(&self) -> usize {
        self.levels[0].len()
    }

    pub fn is_empty(&self) -> bool {
        self.levels[0].is_empty()
    }

    pub fn leaf(&self, index: usize) -> Option<&Digest> {
        self.levels[0].get(index)
    }

    fn node(&self, level: usize, index: usize) -> Digest {
        self.levels[level]
            .get(index)
            .copied()
            .unwrap_or(ZEROS[level])
    }

    /// Append a leaf; returns its index.
    pub fn insert(&mut self, leaf: Digest) -> u32 {
        let index = self.levels[0].len();
        assert!((index as u64) < (1u64 << DEPTH), "tree is full");
        self.levels[0].push(leaf);
        let mut i = index;
        for level in 0..DEPTH {
            let parent = compress(&self.node(level, i & !1), &self.node(level, i | 1));
            i >>= 1;
            let row = &mut self.levels[level + 1];
            if i < row.len() {
                row[i] = parent;
            } else {
                row.push(parent);
            }
        }
        index as u32
    }

    pub fn root(&self) -> Digest {
        self.node(DEPTH, 0)
    }

    /// Siblings from the leaf upwards.
    pub fn path(&self, index: u32) -> [Digest; DEPTH] {
        let index = index as usize;
        assert!(index < self.len(), "no such leaf");
        core::array::from_fn(|level| self.node(level, (index >> level) ^ 1))
    }
}

/// Root reached from `leaf` at `index` with `path`.
pub fn root_from_path(leaf: &Digest, index: u32, path: &[Digest; DEPTH]) -> Digest {
    let mut cur = *leaf;
    for (level, sib) in path.iter().enumerate() {
        cur = if (index >> level) & 1 == 0 {
            compress(&cur, sib)
        } else {
            compress(sib, &cur)
        };
    }
    cur
}

#[cfg(test)]
mod tests {

    use super::*;
    use crate::note::random_digest;

    #[test]
    fn paths_reach_the_root() {
        let mut rng = crate::tests_rng::seeded(5);
        let mut tree = Tree::new();
        assert_eq!(tree.root(), ZEROS[DEPTH]);
        let leaves: Vec<Digest> = (0..7).map(|_| random_digest(&mut rng)).collect();
        for l in &leaves {
            tree.insert(*l);
        }
        for (i, l) in leaves.iter().enumerate() {
            assert_eq!(
                root_from_path(l, i as u32, &tree.path(i as u32)),
                tree.root()
            );
        }
    }
}
