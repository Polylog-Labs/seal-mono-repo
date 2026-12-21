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

    /// The tree of `leaves`, in order: the tree that inserting each into [`Tree::new`] gives,
    /// with the same root and paths, built a level at a time from the level below (a missing
    /// right child is `ZEROS[level]`). It hashes each node once, about `leaves.len()`
    /// compressions in all, where `insert` rehashes `DEPTH` nodes per leaf: at 2^20 leaves about
    /// 1 s natively against 34 s for `insert` (#370; `from_leaves_speed` below times both).
    pub fn from_leaves(leaves: Vec<Digest>) -> Self {
        assert!((leaves.len() as u64) <= (1u64 << DEPTH), "tree is full");
        let mut levels = Vec::with_capacity(DEPTH + 1);
        levels.push(leaves);
        for zero in &ZEROS[..DEPTH] {
            let row = levels
                .last()
                .expect("the leaves")
                .chunks(2)
                .map(|pair: &[Digest]| compress(&pair[0], pair.get(1).unwrap_or(zero)))
                .collect();
            levels.push(row);
        }
        Self { levels }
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
    use rand::RngExt;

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

    /// `from_leaves` builds the tree `insert` builds, node for node, so every root and path
    /// is the same: empty, one leaf, each power of two from 2 to 1024 and its neighbours, and
    /// random sizes. Inserting into either afterwards keeps them equal.
    #[test]
    fn from_leaves_is_the_inserted_tree() {
        let mut rng = crate::tests_rng::seeded(370);
        let mut sizes = vec![0, 1];
        for k in 1..=10 {
            sizes.extend([(1 << k) - 1, 1 << k, (1 << k) + 1]);
        }
        sizes.extend((0..12).map(|_| rng.random_range(2..1500)));
        for n in sizes {
            let leaves: Vec<Digest> = (0..n).map(|_| random_digest(&mut rng)).collect();
            let mut inserted = Tree::new();
            for l in &leaves {
                inserted.insert(*l);
            }
            let mut built = Tree::from_leaves(leaves.clone());
            assert_eq!(built.levels, inserted.levels, "{n} leaves");
            assert_eq!(built.len(), n);
            assert_eq!(built.root(), inserted.root(), "{n} leaves");
            for (i, l) in leaves.iter().enumerate() {
                let path = built.path(i as u32);
                assert_eq!(path, inserted.path(i as u32), "leaf {i} of {n}");
                if i == 0 || i == n - 1 {
                    assert_eq!(root_from_path(l, i as u32, &path), built.root());
                }
            }
            let next = random_digest(&mut rng);
            assert_eq!(built.insert(next), inserted.insert(next));
            assert_eq!(built.levels, inserted.levels, "{n} leaves, then one more");
        }
    }

    /// Times `from_leaves` against `insert` at 2^20 leaves (#370):
    /// `cargo test --release -p seal-core tree::tests::from_leaves_speed -- --ignored --nocapture`.
    #[test]
    #[ignore = "a timing, not a check"]
    fn from_leaves_speed() {
        let mut rng = crate::tests_rng::seeded(370);
        let leaves: Vec<Digest> = (0..1 << 20).map(|_| random_digest(&mut rng)).collect();
        let start = std::time::Instant::now();
        let built = Tree::from_leaves(leaves.clone());
        let bulk = start.elapsed();
        let start = std::time::Instant::now();
        let mut inserted = Tree::new();
        for l in &leaves {
            inserted.insert(*l);
        }
        let each = start.elapsed();
        assert_eq!(built.root(), inserted.root());
        println!(
            "{} leaves: from_leaves {bulk:.2?}, insert {each:.2?}",
            leaves.len()
        );
    }
}
