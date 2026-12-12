import SealPool.Hash

/-!
# The tree: completeness and binding (SPEC §0.3, §2.3 item 4)

`nodeAt_succ` removes the empty-subtree shortcut; `climb_sibs` says the honest path of a leaf
climbs to `rootOf` (what a prover needs, and the non-vacuity run uses); `climb_binding` says a
path that climbs to `rootOf L` opens the leaf of `L` at its index, as long as `out` has no
collision among the blocks involved (what single spending and authorization need).
-/

namespace SealPool

variable {D : Type} (H : Hash D)

theorem nodeAt_empty (L : List D) : ∀ h j, L.length ≤ j * 2 ^ h → nodeAt H L h j = zeroAt H h
  | 0, j, hle => by
    simp only [nodeAt, zeroAt, List.getD_eq_getElem?_getD]
    rw [List.getElem?_eq_none (by simpa using hle)]; rfl
  | h + 1, j, hle => by simp [nodeAt, hle]

theorem nodeAt_succ (L : List D) (h j : Nat) :
    nodeAt H L (h + 1) j = compress H (nodeAt H L h (2 * j)) (nodeAt H L h (2 * j + 1)) := by
  by_cases hle : L.length ≤ j * 2 ^ (h + 1)
  · have e1 : L.length ≤ 2 * j * 2 ^ h := by
      rw [Nat.pow_succ] at hle; rw [Nat.mul_comm 2 j, Nat.mul_assoc]; rwa [Nat.mul_comm 2 (2 ^ h)]
    have e2 : L.length ≤ (2 * j + 1) * 2 ^ h :=
      Nat.le_trans e1 (Nat.mul_le_mul_right _ (Nat.le_succ _))
    rw [nodeAt_empty H L _ _ hle, nodeAt_empty H L _ _ e1, nodeAt_empty H L _ _ e2]; rfl
  · simp [nodeAt, hle]

/-- The sibling of position `j`. -/
def sib (j : Nat) : Nat := if j % 2 = 0 then j + 1 else j - 1

/-- The honest path of position `j` at height `h`, `n` levels up. -/
def sibs (L : List D) : Nat → Nat → Nat → List D
  | _, 0, _ => []
  | h, n + 1, j => nodeAt H L h (sib j) :: sibs L (h + 1) n (j / 2)

/-- One level: hashing a node with its sibling gives its parent. -/
theorem out_pathBlock_sib (L : List D) (h j : Nat) :
    H.out (pathBlock (nodeAt H L h j) (nodeAt H L h (sib j)) j) = nodeAt H L (h + 1) (j / 2) := by
  rw [nodeAt_succ]
  unfold pathBlock sib compress
  by_cases hj : j % 2 = 0
  · have : 2 * (j / 2) = j := by omega
    simp [hj, this]
  · have e1 : 2 * (j / 2) = j - 1 := by omega
    have e2 : 2 * (j / 2) + 1 = j := by omega
    simp only [hj, ite_false]; rw [e2, e1]

theorem climb_sibs (L : List D) : ∀ n h j,
    climb H (nodeAt H L h j) j (sibs H L h n j) = nodeAt H L (h + n) (j / 2 ^ n)
  | 0, h, j => by simp [sibs, climb]
  | n + 1, h, j => by
    simp only [sibs, climb]
    rw [out_pathBlock_sib, climb_sibs L n (h + 1) (j / 2), Nat.div_div_eq_div_mul,
      ← Nat.pow_succ']
    congr 1; omega

/-- The honest path of leaf `i` (siblings, leaf level first). -/
def pathOf (L : List D) (i : Nat) : List D := sibs H L 0 TREE_DEPTH i

theorem sibs_length (L : List D) : ∀ n h j, (sibs H L h n j).length = n
  | 0, _, _ => rfl
  | n + 1, h, j => by simp [sibs, sibs_length L n]

/-- Completeness: every leaf position of the tree has a path to its root. -/
theorem member_pathOf (L : List D) (i : Nat) (hi : i < 2 ^ TREE_DEPTH) :
    MemberPath H (rootOf H L) (L.getD i H.zero) i (pathOf H L i) := by
  refine ⟨sibs_length H L _ _ _, hi, ?_⟩
  have := climb_sibs H L TREE_DEPTH 0 i
  simp only [Nat.zero_add, Nat.div_eq_of_lt hi] at this
  exact this

/-- Binding: if a path climbs to `rootOf L` and `out` has no collision among the blocks of the path
and of the tree, the path's leaf is the leaf of `L` at that index. -/
theorem climb_binding (L : List D) (S : Block D → Prop) (hS : CollisionFreeOn H S)
    (htree : ∀ b, TreeBlock H L b → S b) :
    ∀ (p : List D) (h x i), h + p.length ≤ TREE_DEPTH →
      (∀ b ∈ pathBlocks H x i p, S b) →
      climb H x i p = nodeAt H L (h + p.length) (i / 2 ^ p.length) → x = nodeAt H L h i
  | [], h, x, i, _, _, hc => by simpa [climb] using hc
  | s :: p, h, x, i, hd, hp, hc => by
    simp only [climb, List.length_cons] at hc
    simp only [pathBlocks, List.mem_cons, forall_eq_or_imp] at hp
    have hd' : h + 1 + p.length ≤ TREE_DEPTH := by simp at hd; omega
    have key : H.out (pathBlock x s i) = nodeAt H L (h + 1) (i / 2) := by
      apply climb_binding L S hS htree p (h + 1) _ (i / 2) hd' hp.2
      rw [hc, Nat.div_div_eq_div_mul, ← Nat.pow_succ']; congr 1; omega
    rw [nodeAt_succ] at key
    have hb : TreeBlock H L (.node (nodeAt H L h (2 * (i / 2))) (nodeAt H L h (2 * (i / 2) + 1))) :=
      ⟨h, i / 2, by simp at hd; omega, rfl⟩
    have := hS _ _ hp.1 (htree _ hb) (by unfold pathBlock; split <;> rfl) key
    unfold pathBlock at this
    by_cases hi : i % 2 = 0
    · have e : 2 * (i / 2) = i := by omega
      simp only [hi, ite_true, Block.node.injEq, e] at this; exact this.1
    · have e : 2 * (i / 2) + 1 = i := by omega
      simp only [hi, ite_false, Block.node.injEq, e] at this; exact this.2

/-- Binding for a membership path: the opened leaf is the leaf of `L` at that index. -/
theorem member_binding (L : List D) (S : Block D → Prop) (hS : CollisionFreeOn H S)
    (htree : ∀ b, TreeBlock H L b → S b) {x : D} {i : Nat} {p : List D}
    (hm : MemberPath H (rootOf H L) x i p) (hp : ∀ b ∈ pathBlocks H x i p, S b) :
    x = L.getD i H.zero := by
  obtain ⟨hl, hi, hc⟩ := hm
  have := climb_binding H L S hS htree p 0 x i (by omega) hp
    (by rw [hc, hl, Nat.zero_add, Nat.div_eq_of_lt hi]; rfl)
  simpa [nodeAt] using this

end SealPool
