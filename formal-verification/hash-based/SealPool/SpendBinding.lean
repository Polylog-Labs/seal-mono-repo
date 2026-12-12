import SealPool.Goals
import SealPool.Merkle

/-! Binding an enabled relation input to the creator's opening at its Merkle index. -/

namespace SealPool.SpendBinding

variable {D : Type} (H : Hash D)

def leaves (notes : List (Note D)) : List D :=
  notes.map (fun n => cmOf H n.pre n.asset n.shares)

/-- Hash inputs compared when authenticating one enabled spend against a snapshot. -/
def blocks (notes : List (Note D)) (scope : Nat) (asset : PosId) (i : Input D) (b : Block D) : Prop :=
  TreeBlock H (leaves H notes) b ∨ i.Blocks H scope asset b ∨
    ∃ n ∈ notes, b = .note n.pre n.asset ∨ b = cmBlock H n.pre n.asset n.shares

/-- An enabled relation witness opens a real note at its claimed index and binds
its key, position and share count. Applies to ordinary notes, claims and refunds. -/
theorem authorizedOpening (notes : List (Note D)) (scope : Nat) (asset : PosId)
    (refund : Bool) (i : Input D) (enabled : i.dummy = false)
    (valid : i.Valid H (rootOf H (leaves H notes)) asset refund)
    (binding : CollisionFreeOn H (blocks H notes scope asset i))
    (nonempty : i.cm H asset ≠ H.zero)
    (bounded : ∀ n ∈ notes, n.shares < SHARE_BOUND)
    (limbs : InjOn H.shareLimbs (· < SHARE_BOUND)) :
    ∃ n, notes[i.index]? = some n ∧ n.pre = i.pre H ∧ n.asset = asset ∧
      n.shares = i.shares ∧ MaySpend H i.sk refund n.pre := by
  obtain ⟨_, key, path, shareBound⟩ := valid
  simp only [enabled, Bool.false_eq_true, ↓reduceIte] at path
  have committed := member_binding H (leaves H notes) _ binding (fun _ h => Or.inl h) path
    (fun _ h => Or.inr (Or.inl (by simp [Input.Blocks, h])))
  rw [List.getD_eq_getElem?_getD] at committed
  simp only [leaves, List.getElem?_map] at committed
  cases lookup : notes[i.index]? with
  | none => simp [lookup, nonempty] at committed
  | some n =>
    have mem := List.mem_of_getElem? lookup
    simp only [lookup, Option.map_some, Option.getD_some] at committed
    have outer := binding (cmBlock H (i.pre H) asset i.shares) (cmBlock H n.pre n.asset n.shares) (Or.inr (Or.inl (by simp [Input.Blocks])))
      (Or.inr (Or.inr ⟨n, mem, Or.inr rfl⟩)) rfl committed
    obtain ⟨left, right⟩ := Block.node.inj outer
    have inner := binding (.note (i.pre H) asset) (.note n.pre n.asset) (Or.inr (Or.inl (by simp [Input.Blocks])))
      (Or.inr (Or.inr ⟨n, mem, Or.inl rfl⟩)) rfl left
    obtain ⟨pre, position⟩ := Block.note.inj inner
    refine ⟨n, rfl, pre.symm, position.symm, (limbs _ _ shareBound (bounded n mem) right).symm, ?_⟩
    rw [← pre]
    cases pending : i.pending with
    | false => exact Or.inl ⟨i.blind, by simp [Input.pre, pending]⟩
    | true => exact Or.inr ⟨i.recipientPk, i.refundPk, i.blind, by simp [Input.pre, pending], key pending⟩

private def preBlock (i : Input D) : Block D :=
  if i.pending then .pend (compress H i.recipientPk i.refundPk) i.blind
  else .pre (pkOf H i.sk) i.blind

private theorem preBlock_mem (scope : Nat) (asset : PosId) (i : Input D) :
    i.Blocks H scope asset (preBlock H i) := by
  cases h : i.pending <;> simp [preBlock, h, Input.Blocks]

private theorem preBlock_hash (i : Input D) : H.out (preBlock H i) = i.pre H := by
  cases h : i.pending <;> simp [preBlock, Input.pre, preOf, pendPreOf, h]

/-- Two enabled spends of the same leaf across append-only snapshots produce
the same nullifier in one scope. The claim and refund of a pending leaf are
covered even when they use different spending keys. -/
theorem sameLeafNullifier (older suffix : List D) (scope : Nat) (a b : PosId) (i j : Input D)
    (ri rj : Bool) (hi : i.dummy = false) (hj : j.dummy = false) (index : i.index = j.index)
    (vi : i.Valid H (rootOf H older) a ri) (vj : j.Valid H (rootOf H (older ++ suffix)) b rj)
    (nonempty : i.cm H a ≠ H.zero)
    (S : Block D → Prop) (binding : CollisionFreeOn H S)
    (oldTree : ∀ x, TreeBlock H older x → S x) (newTree : ∀ x, TreeBlock H (older ++ suffix) x → S x)
    (si : ∀ x, i.Blocks H scope a x → S x) (sj : ∀ x, j.Blocks H scope b x → S x) :
    i.nf H scope a = j.nf H scope b := by
  have leaf (snapshot : List D) (tree : ∀ z, TreeBlock H snapshot z → S z) (x : Input D) (v : PosId) (r : Bool) (enabled : x.dummy = false)
      (valid : x.Valid H (rootOf H snapshot) v r) (seen : ∀ z, x.Blocks H scope v z → S z) :
      x.cm H v = snapshot.getD x.index H.zero := by
    apply member_binding H snapshot S binding tree
    · simpa [enabled] using valid.2.2.1
    · exact fun z hz => seen z (by simp [Input.Blocks, hz])
  have left := leaf older oldTree i a ri hi vi si
  have right := leaf (older ++ suffix) newTree j b rj hj vj sj
  have present : i.index < older.length := by
    apply Nat.lt_of_not_ge
    intro beyond
    rw [List.getD_eq_getElem?_getD, List.getElem?_eq_none beyond] at left
    exact nonempty left
  rw [← index, List.getD_eq_getElem?_getD, List.getElem?_append_left present,
    ← List.getD_eq_getElem?_getD] at right
  have cm := left.trans right.symm
  have outer := binding (cmBlock H (i.pre H) a i.shares) (cmBlock H (j.pre H) b j.shares)
    (si _ (by simp [Input.Blocks])) (sj _ (by simp [Input.Blocks])) rfl cm
  have inner := binding (.note (i.pre H) a) (.note (j.pre H) b)
    (si _ (by simp [Input.Blocks])) (sj _ (by simp [Input.Blocks])) rfl (Block.node.inj outer).1
  have pre := (Block.note.inj inner).1
  have tag (x : Input D) : (preBlock H x).tagged = true := by
    cases h : x.pending <;> simp [preBlock, h, Block.tagged]
  have kind := binding _ _ (si _ (preBlock_mem H scope a i)) (sj _ (preBlock_mem H scope b j))
    ((tag i).trans (tag j).symm) (by simpa only [preBlock_hash] using pre)
  have keys : i.nkBlock H scope = j.nkBlock H scope := by
    cases pi : i.pending <;> cases pj : j.pending <;> simp [preBlock, pi, pj] at kind
    · have pk := binding (.pk i.sk) (.pk j.sk) (si _ (by simp [Input.Blocks]))
        (sj _ (by simp [Input.Blocks])) rfl kind.1
      simp [Input.nkBlock, hi, hj, pi, pj, Block.pk.inj pk, index]
    · simp [Input.nkBlock, pi, pj, pre, index]
  simp only [Input.nf, Input.X, hi, hj, Bool.false_eq_true, ↓reduceIte, keys, cm]

end SealPool.SpendBinding
