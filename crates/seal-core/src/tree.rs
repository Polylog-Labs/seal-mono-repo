//! Depth-32 incremental Merkle tree over `compress`, mirroring the onchain tree.

use std::collections::BTreeMap;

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

    /// Appends `leaves` in order: the tree that inserting each gives, rehashing each changed
    /// node once, about `leaves.len() + DEPTH` compressions. A client keeps the pool's tree
    /// between proofs and appends only the leaves since the last (#370).
    pub fn extend(&mut self, leaves: &[Digest]) {
        let start = self.len();
        assert!(
            (start as u64) + (leaves.len() as u64) <= (1u64 << DEPTH),
            "tree is full"
        );
        self.levels[0].extend_from_slice(leaves);
        let mut first = start;
        for (level, zero) in ZEROS[..DEPTH].iter().enumerate() {
            first >>= 1;
            let (below, above) = self.levels.split_at_mut(level + 1);
            let row = &mut above[0];
            row.truncate(first);
            row.extend(
                below[level][2 * first..]
                    .chunks(2)
                    .map(|pair| compress(&pair[0], pair.get(1).unwrap_or(zero))),
            );
        }
    }

    /// The root of the tree of the first `count` leaves: the pool's root when it held that many.
    pub fn root_at(&self, count: usize) -> Digest {
        assert!(count <= self.len(), "the tree holds fewer leaves");
        self.node_at(DEPTH, 0, count)
    }

    /// The siblings of leaf `index` from the leaf upwards in the tree of the first `count`
    /// leaves: the path a proof against [`Tree::root_at`] of `count` needs.
    pub fn path_at(&self, index: u32, count: usize) -> [Digest; DEPTH] {
        let index = index as usize;
        assert!(index < count && count <= self.len(), "no such leaf");
        core::array::from_fn(|level| self.node_at(level, (index >> level) ^ 1, count))
    }

    /// The node at `level`, `index` of the tree of the first `count` leaves: the stored node
    /// when all its leaves come before `count`, `ZEROS[level]` when none does, else (one node
    /// per level) rehashed from its children.
    fn node_at(&self, level: usize, index: usize, count: usize) -> Digest {
        let first = (index as u64) << level;
        if first + (1u64 << level) <= count as u64 {
            self.levels[level][index]
        } else if first >= count as u64 {
            ZEROS[level]
        } else {
            compress(
                &self.node_at(level - 1, 2 * index, count),
                &self.node_at(level - 1, 2 * index + 1, count),
            )
        }
    }
}

/// The tree that holds `leaves` (`(index, leaf)`, at distinct indices) and zeros elsewhere: its
/// root and the path of each leaf, in order. About `DEPTH` compressions per leaf whatever the
/// indices, where [`Tree::from_leaves`] of the zero-filled leaves hashes every index below the
/// largest: the tree of a statement's key proof, which holds only its notes (SPEC §4.16).
pub fn sparse(leaves: &[(u32, Digest)]) -> (Digest, Vec<[Digest; DEPTH]>) {
    let mut levels: Vec<BTreeMap<u64, Digest>> = Vec::with_capacity(DEPTH + 1);
    levels.push(leaves.iter().map(|&(i, l)| (u64::from(i), l)).collect());
    assert_eq!(levels[0].len(), leaves.len(), "two leaves at one index");
    for (level, zero) in ZEROS[..DEPTH].iter().enumerate() {
        let below = &levels[level];
        let node = |i: u64| below.get(&i).unwrap_or(zero);
        let row = below
            .keys()
            .map(|&i| (i >> 1, compress(node(i & !1), node(i | 1))))
            .collect();
        levels.push(row);
    }
    let node = |level: usize, i: u64| levels[level].get(&i).copied().unwrap_or(ZEROS[level]);
    let paths = leaves
        .iter()
        .map(|&(i, _)| core::array::from_fn(|level| node(level, (u64::from(i) >> level) ^ 1)))
        .collect();
    (node(DEPTH, 0), paths)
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

    /// `extend` in chunks builds the tree `from_leaves` builds, and `root_at` / `path_at` of a
    /// count give the root and paths of the tree of that many leaves, whatever the tree holds
    /// after them: chunk edges at powers of two and between, every count of a small tree, and
    /// random counts and leaves of larger ones.
    #[test]
    fn extend_and_prefixes_are_the_built_tree() {
        let mut rng = crate::tests_rng::seeded(3700);
        let mut sizes = vec![0, 1, 2, 3, 17, 64, 65];
        sizes.extend((0..8).map(|_| rng.random_range(2..1500)));
        for n in sizes {
            let leaves: Vec<Digest> = (0..n).map(|_| random_digest(&mut rng)).collect();
            let mut grown = Tree::new();
            grown.extend(&[]);
            let mut at = 0;
            while at < n {
                let k = match rng.random_range(0..4) {
                    0 => 1,
                    1 => 1 << rng.random_range(0..6),
                    _ => rng.random_range(0..200),
                }
                .min(n - at);
                grown.extend(&leaves[at..at + k]);
                at += k;
            }
            let built = Tree::from_leaves(leaves.clone());
            assert_eq!(grown.levels, built.levels, "{n} leaves");
            let counts: Vec<usize> = if n <= 65 {
                (0..=n).collect()
            } else {
                let mut c: Vec<usize> = (0..10).map(|_| rng.random_range(1..=n)).collect();
                c.extend([1, n - 1, n, 64, 65]);
                c
            };
            for count in counts {
                let prefix = Tree::from_leaves(leaves[..count].to_vec());
                assert_eq!(grown.root_at(count), prefix.root(), "{count} of {n}");
                let indices: Vec<usize> = if count <= 65 {
                    (0..count).collect()
                } else {
                    let mut i: Vec<usize> = (0..6).map(|_| rng.random_range(0..count)).collect();
                    i.extend([0, count - 1]);
                    i
                };
                for i in indices {
                    let path = grown.path_at(i as u32, count);
                    assert_eq!(path, prefix.path(i as u32), "leaf {i}, {count} of {n}");
                    assert_eq!(root_from_path(&leaves[i], i as u32, &path), prefix.root());
                }
            }
        }
    }

    /// `sparse` gives the root and paths of the tree of its leaves with zeros elsewhere, the
    /// tree `from_leaves` builds of the zero-filled leaves: one leaf, two at each level of
    /// their first difference, and random sets; and leaves past 2^31 reach its root.
    #[test]
    fn sparse_is_the_zero_filled_tree() {
        let mut rng = crate::tests_rng::seeded(37);
        assert_eq!(sparse(&[]).0, ZEROS[DEPTH]);
        let mut sets: Vec<Vec<u32>> = vec![vec![0], vec![5], vec![1, 0], vec![600, 3]];
        sets.extend((0..10).map(|h| vec![rng.random_range(0..64), 64 << (h % 4)]));
        sets.extend((0..6).map(|_| {
            let mut s: Vec<u32> = (0..rng.random_range(1..9))
                .map(|_| rng.random_range(0..2000))
                .collect();
            s.sort_unstable();
            s.dedup();
            s
        }));
        for set in sets {
            let notes: Vec<(u32, Digest)> =
                set.iter().map(|&i| (i, random_digest(&mut rng))).collect();
            let mut filled = vec![ZEROS[0]; *set.iter().max().unwrap() as usize + 1];
            for &(i, l) in &notes {
                filled[i as usize] = l;
            }
            let tree = Tree::from_leaves(filled);
            let (root, paths) = sparse(&notes);
            assert_eq!(root, tree.root(), "{set:?}");
            for (&(i, _), path) in notes.iter().zip(&paths) {
                assert_eq!(*path, tree.path(i), "leaf {i} of {set:?}");
            }
        }
        let notes = [
            (u32::MAX, random_digest(&mut rng)),
            (1 << 31, random_digest(&mut rng)),
        ];
        let (root, paths) = sparse(&notes);
        for (&(i, l), path) in notes.iter().zip(&paths) {
            assert_eq!(root_from_path(&l, i, path), root);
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
        let start = std::time::Instant::now();
        let mut grown = Tree::new();
        for chunk in leaves.chunks(1 << 13) {
            grown.extend(chunk);
        }
        let chunked = start.elapsed();
        assert_eq!(grown.root(), built.root());
        println!(
            "{} leaves: from_leaves {bulk:.2?}, extend by 2^13 {chunked:.2?}, insert {each:.2?}",
            leaves.len()
        );
    }
}
