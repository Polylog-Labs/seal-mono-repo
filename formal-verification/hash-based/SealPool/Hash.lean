import SealPool.Basic

/-!
# Hashes and the tree (SPEC §0.2–§0.4, §1)

Poseidon1-16 is abstract. `Block D` lists the permutation inputs the protocol hashes, one
constructor per domain tag of SPEC §1.1, plus `node` for compress's untagged input; `Hash.out`
is the truncated permutation `out(x) = perm(x)[0..8]` on the encoded block. The lane encoding
is not modelled: a block's fields stand for its lanes (an 8-element digest or key is one `D`, a
7-element blind or rho is one `D`, a scope is one `Nat`).

Collision resistance is a premise (`Premises.lean`), stated over the blocks one history hashes
and only between blocks of the same kind (`CollisionFreeOn`), which requires collision
resistance of its truncated output on the encoded inputs.
-/

namespace SealPool

/-- The inputs of the permutation. -/
inductive Block (D : Type) where
  /-- `TAG_PK ‖ sk ‖ 0^7` (§1.2). -/
  | pk (sk : D)
  /-- `TAG_PRE ‖ pk ‖ blind[7]` (§1.4). -/
  | pre (pk blind : D)
  /-- `TAG_PEND ‖ pair ‖ rho[7]` (§1.7). -/
  | pend (pair rho : D)
  /-- `TAG_NOTE ‖ pre ‖ asset[6] ‖ 0`, the first block of a note commitment (§1.4). -/
  | note (pre : D) (asset : PosId)
  /-- `TAG_NF ‖ sk ‖ idx_lo ‖ idx_hi ‖ scope[5]`, an ordinary note's nullifier key (§1.5). -/
  | nk (sk : D) (index scope : Nat)
  /-- `TAG_NF_DUMMY ‖ sk ‖ idx_lo ‖ idx_hi ‖ scope[5]`, a disabled input's key (§1.5). -/
  | nkDummy (sk : D) (index scope : Nat)
  /-- `TAG_NF_PEND ‖ pendPre ‖ scope[5] ‖ idx_lo ‖ idx_hi`, the key of the pending note at a leaf
  (§1.7, OPEN_QUESTIONS Q10). -/
  | nkPend (pre : D) (index scope : Nat)
  /-- `l ‖ r`, the untagged input of `compress(l, r)` (§0.2): tree nodes, the second block of
  a commitment, nullifiers and the pending pair. -/
  | node (l r : D)
  deriving DecidableEq

/-- An instance of the hash: Poseidon1-16 truncated to 8 elements, the share-limb encoding and
the empty leaf. -/
structure Hash (D : Type) where
  /-- `out(x) = perm(x)[0..8]` on the encoded block. -/
  out : Block D → D
  /-- `shares[k] = (shares >> 16 k) mod 2^16`, the 8 lanes of a commitment's second block. -/
  shareLimbs : Nat → D
  /-- The empty leaf and the zero `bytes32`: eight zero limbs (§0.3). -/
  zero : D

variable {D : Type} (H : Hash D)

/-- A tagged block (a first-block hash), as opposed to compress's untagged input. -/
def Block.tagged : Block D → Bool
  | .node _ _ => false
  | _ => true

/-- `out` has no collision among the blocks `S`, comparing tagged blocks with tagged blocks and
compress inputs with compress inputs. Different tags are different lane-0 values, so equal
truncated outputs of two different blocks of one kind give a collision in the hash. A compress input
can be the same 16 lanes as a tagged block (its left child need only carry the tag in lane 0,
about 2^31 work, and so on): that is one input, not a collision, and no goal compares the two
kinds (SPEC §0.3, OPEN_QUESTIONS Q9). -/
def CollisionFreeOn (S : Block D → Prop) : Prop :=
  ∀ a b, S a → S b → a.tagged = b.tagged → H.out a = H.out b → a = b

/-- `compress(l, r) = out(l ‖ r)`. -/
def compress (l r : D) : D := H.out (.node l r)

/-- `pk = out(TAG_PK ‖ sk ‖ 0^7)`. -/
def pkOf (sk : D) : D := H.out (.pk sk)

/-- `pre = out(TAG_PRE ‖ pk ‖ blind)`. -/
def preOf (pk blind : D) : D := H.out (.pre pk blind)

/-- `pendPre = out(TAG_PEND ‖ compress(recipientPk, refundPk) ‖ rho)`. -/
def pendPreOf (recipientPk refundPk rho : D) : D := H.out (.pend (compress H recipientPk refundPk) rho)

/-- The second block of a commitment: `out(TAG_NOTE ‖ pre ‖ asset ‖ 0) ‖ shares`. -/
def cmBlock (pre : D) (asset : PosId) (shares : Nat) : Block D :=
  .node (H.out (.note pre asset)) (H.shareLimbs shares)

/-- `cm = compress(out(TAG_NOTE ‖ pre ‖ asset ‖ 0), shares)` (§1.4); `deposit` computes it on
chain (`_noteCommitment`). -/
def cmOf (pre : D) (asset : PosId) (shares : Nat) : D := H.out (cmBlock H pre asset shares)

/-! ## The tree (§0.3, §0.4) -/

/-- `zero(0)` is the empty leaf and `zero(l + 1) = compress(zero(l), zero(l))`. -/
def zeroAt : Nat → D
  | 0 => H.zero
  | h + 1 => compress H (zeroAt h) (zeroAt h)

/-- The node at height `h` and position `j` of the depth-32 tree whose leaves are `L` followed
by empty leaves. A subtree with no leaf of `L` is `zero(h)`. -/
def nodeAt (L : List D) : Nat → Nat → D
  | 0, j => L.getD j H.zero
  | h + 1, j =>
    if L.length ≤ j * 2 ^ (h + 1) then zeroAt H (h + 1)
    else compress H (nodeAt L h (2 * j)) (nodeAt L h (2 * j + 1))

/-- The root of the tree with leaves `L` (`currentRoot()`). The eth2 frontier that
`SealPool._insert` keeps is a cache of this function; the equivalence is a TODO (README). -/
def rootOf (L : List D) : D := nodeAt H L TREE_DEPTH 0

/-- The block that one level of a path hashes: the running node is the left input when its
index is even. -/
def pathBlock (x s : D) (i : Nat) : Block D := if i % 2 = 0 then .node x s else .node s x

/-- The root a path of siblings `p` (leaf level first) gives for leaf `x` at index `i`. -/
def climb : D → Nat → List D → D
  | x, _, [] => x
  | x, i, s :: p => climb (H.out (pathBlock x s i)) (i / 2) p

/-- The blocks a path hashes, in order. -/
def pathBlocks : D → Nat → List D → List (Block D)
  | _, _, [] => []
  | x, i, s :: p => pathBlock x s i :: pathBlocks (H.out (pathBlock x s i)) (i / 2) p

/-- Membership (§2.3 item 4): `x` is the leaf at `index` of the depth-32 tree under `root`. -/
def MemberPath (root x : D) (index : Nat) (path : List D) : Prop :=
  path.length = TREE_DEPTH ∧ index < 2 ^ TREE_DEPTH ∧ climb H x index path = root

/-- The blocks the tree with leaves `L` hashes: the children of every node below the root. -/
def TreeBlock (L : List D) (b : Block D) : Prop :=
  ∃ h j, h < TREE_DEPTH ∧ b = .node (nodeAt H L h (2 * j)) (nodeAt H L h (2 * j + 1))

end SealPool
