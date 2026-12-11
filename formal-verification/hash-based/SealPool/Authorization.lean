import SealPool.History

/-!
# Authorization and refund delay

Lift input binding from one Merkle proof to the accepted proofs of an entire history.
An accepted root can be older than the current root and two equal commitments can have
different insertion times. Use the note at the authenticated index in the selected prefix.
-/

namespace SealPool

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D] {dep : Deployment D} {s : State D} {now : Nat}
  {p : Accepted D} {i : Input D}

theorem Accepted.input_valid {H : Hash D} (ex : p.Extracted H) (hi : i ∈ p.inputs) :
    i.Valid H p.root p.asset p.refund := by
  cases p with
  | tx _ _ _ => exact ex.2.2.1 i hi
  | cons _ _ _ => exact (ex.2.1 i hi).2.2

theorem Accepted.input_observed (hp : p ∈ s.accepted) (hi : i ∈ p.inputs)
    {b : Block D} (hb : i.Blocks dep.H p.scope p.asset b) : Observed dep s b := by
  refine Or.inl ⟨p, hp, ?_⟩
  cases p <;> exact Or.inl ⟨i, hi, hb⟩

theorem Accepted.spends_eq (p : Accepted D) :
    p.spends = (p.inputs.filter (·.dummy = false)).map
      (fun i => ⟨i.index, i.sk, p.refund, p.time⟩) := by
  cases p <;> rfl

theorem History.treeObserved (h : History dep now s) {ns : List (Note D)}
    (incl : ns <+: s.notes) {b : Block D}
    (tree : TreeBlock dep.H (SpendBinding.leaves dep.H ns) b) : Observed dep s b := by
  have sub : SpendBinding.leaves dep.H ns <+: s.leaves := by
    rw [h.leaves]
    exact incl.map _
  refine Or.inr (Or.inr ⟨_, sub.length_le, ?_⟩)
  obtain ⟨more, eq⟩ := sub
  rw [← eq, List.take_left]
  exact tree

/-- Each enabled input is bound to the creator's note, at its index in the final log.
The refund deadline is relative to that note's own insertion. -/
theorem History.opening (h : History dep now s) (ex : Extracted dep s)
    (hash : HashPremises dep s) (hp : p ∈ s.accepted) (hi : i ∈ p.inputs)
    (enabled : i.dummy = false) :
    ∃ n, s.notes[i.index]? = some n ∧ n.pre = i.pre dep.H ∧ n.asset = p.asset ∧
      n.shares = i.shares ∧ MaySpend dep.H i.sk p.refund n.pre ∧
      (p.refund = true → n.time + REFUND_DELAY ≤ p.time) := by
  obtain ⟨_, time, ⟨ns, incl, root, older⟩, delay⟩ := h.recorded p hp
  have valid := Accepted.input_valid (ex p hp) hi
  have seen : ∀ b, SpendBinding.blocks dep.H ns p.scope p.asset i b → Observed dep s b := by
    intro b hb
    rcases hb with tree | input | ⟨n, hn, note⟩
    · exact h.treeObserved incl tree
    · exact Accepted.input_observed hp hi input
    · exact Or.inr (Or.inl ⟨n, incl.subset hn, note⟩)
  have nonempty : i.cm dep.H p.asset ≠ dep.H.zero :=
    hash.noteNonempty _ _ _ valid.2.2.2 (Accepted.input_observed hp hi (by simp [Input.Blocks]))
  rw [root] at valid
  obtain ⟨n, lookup, pre, asset, shares, authorized⟩ :=
    SpendBinding.authorizedOpening dep.H ns p.scope p.asset p.refund i enabled valid
      (fun a b ha hb => hash.collisionFree a b (seen a ha) (seen b hb)) nonempty
      (fun n hn => (h.bounded n (incl.subset hn)).1) hash.sharesInjective
  refine ⟨n, ?_, pre, asset, shares, authorized, fun refund => ?_⟩
  · have inRange : i.index < ns.length := by
      apply Nat.lt_of_not_le
      intro past
      rw [List.getElem?_eq_none past] at lookup
      cases lookup
    obtain ⟨more, eq⟩ := incl
    rw [← eq, List.getElem?_append_left inRange]
    exact lookup
  · exact Nat.le_trans (Nat.add_le_add_right (older n (List.mem_of_getElem? lookup)) _)
      (delay refund)

private theorem authorized_spend (h : History dep now s) (ex : Extracted dep s)
    (hash : HashPremises dep s) (hp : p ∈ s.accepted) {e : Spend D} (he : e ∈ p.spends) :
    ∃ n, s.notes[e.index]? = some n ∧ MaySpend dep.H e.sk e.refund n.pre ∧
      (e.refund = true → n.time + REFUND_DELAY ≤ e.time) := by
  rw [Accepted.spends_eq] at he
  obtain ⟨i, member, rfl⟩ := List.mem_map.mp he
  obtain ⟨hi, enabled⟩ := List.mem_filter.mp member
  obtain ⟨n, lookup, _, _, _, auth, delay⟩ := h.opening ex hash hp hi (by simpa using enabled)
  exact ⟨n, lookup, auth, delay⟩

/-- **Goal 1.** Every consumed leaf authorizes its spending key. -/
theorem authorization (dep : Deployment D) : Goal_authorization dep := by
  intro now s hr ex hash p hp e he
  obtain ⟨n, lookup, auth, _⟩ := authorized_spend (History.reachable hr ex) ex hash hp he
  exact ⟨n, lookup, auth⟩

/-- **Goal 1.** Refunds respect the delay from the payment's own insertion. -/
theorem refundDelay (dep : Deployment D) : Goal_refundDelay dep := by
  intro now s hr ex hash p hp e he refund
  obtain ⟨n, lookup, _, delay⟩ := authorized_spend (History.reachable hr ex) ex hash hp he
  exact ⟨n, lookup, delay refund⟩

end SealPool
