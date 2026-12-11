import SealPool.Proved
import SealPool.Authorization

/-!
# A leaf is consumed at most once

Keep the input order and multiplicity when going from the public nullifier log to the
enabled leaf indices. Even two inputs to the same proof must be counted separately.
-/

namespace SealPool

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D] {dep : Deployment D} {s : State D} {now : Nat}

namespace SingleSpending

private abbrev Entry (D : Type) := Accepted D × Input D

private def entries (ps : List (Accepted D)) : List (Entry D) :=
  ps.flatMap fun p => p.inputs.map fun i => (p, i)

private def enabled (e : Entry D) : Bool := decide (e.2.dummy = false)

private def key (dep : Deployment D) (e : Entry D) : D := e.2.nf dep.H dep.scope e.1.asset

private theorem keys (h : History dep now s) (ex : Extracted dep s)
    (ps : List (Accepted D)) (all : ps ⊆ s.accepted) :
    (entries ps).map (key dep) = ps.flatMap Accepted.nfs := by
  induction ps with
  | nil => rfl
  | cons p ps ih =>
    have hp := all (List.mem_cons_self (a := p) (l := ps))
    have proof := ex p hp
    have scope := (h.recorded p hp).1
    have first : (p.inputs.map fun i => key dep (p, i)) = p.nfs := by
      unfold key
      rw [← scope]
      cases p with
      | tx _ _ _ => exact proof.2.2.2.1.symm
      | cons _ _ _ => exact proof.2.2.1.symm
    have tail := ih (fun _ mem => all (List.mem_cons_of_mem _ mem))
    simp only [entries, List.flatMap_cons, List.map_append, List.map_map, Function.comp_def] at tail ⊢
    rw [first, tail]

private theorem indices :
    (((entries s.accepted).filter enabled).map fun e => e.2.index) = consumed s := by
  simp only [entries, enabled, consumed, List.map_flatMap, List.filter_flatMap, List.filter_map,
    Accepted.spends_eq, List.map_map, Function.comp_def]

/-- A proof's root selects a prefix, and all blocks needed for its membership and
nullifier computation occur in the finite comparison set. -/
private theorem snapshot (h : History dep now s) (ex : Extracted dep s)
    {e : Entry D} (mem : e ∈ (entries s.accepted).filter enabled) :
    e.2.dummy = false ∧
    (∀ b, e.2.Blocks dep.H dep.scope e.1.asset b → Observed dep s b) ∧
    ∃ ns, ns <+: s.notes ∧
      e.2.Valid dep.H (rootOf dep.H (SpendBinding.leaves dep.H ns)) e.1.asset e.1.refund := by
  obtain ⟨member, real⟩ := List.mem_filter.mp mem
  obtain ⟨p, hp, mapped⟩ := List.mem_flatMap.mp member
  obtain ⟨i, hi, rfl⟩ := List.mem_map.mp mapped
  obtain ⟨scope, _, ⟨ns, incl, root, _⟩, _⟩ := h.recorded p hp
  refine ⟨by simpa [enabled] using real, ?_, ns, incl, ?_⟩
  · intro b hb
    rw [← scope] at hb
    exact Accepted.input_observed hp hi hb
  · rw [← root]
    exact Accepted.input_valid (ex p hp) hi

private theorem same (h : History dep now s) (ex : Extracted dep s)
    (hash : HashPremises dep s) {a b : Entry D}
    (ha : a ∈ (entries s.accepted).filter enabled)
    (hb : b ∈ (entries s.accepted).filter enabled) (eq : a.2.index = b.2.index) :
    key dep a = key dep b := by
  obtain ⟨ea, sa, ns, na, va⟩ := snapshot h ex ha
  obtain ⟨eb, sb, ms, mb, vb⟩ := snapshot h ex hb
  have ordered (x y : Entry D) {xs ys : List (Note D)} (sub : xs <+: ys)
      (nx : xs <+: s.notes) (ny : ys <+: s.notes) (ix : x.2.index = y.2.index)
      (dx : x.2.dummy = false) (dy : y.2.dummy = false)
      (sx : ∀ b, x.2.Blocks dep.H dep.scope x.1.asset b → Observed dep s b)
      (sy : ∀ b, y.2.Blocks dep.H dep.scope y.1.asset b → Observed dep s b)
      (vx : x.2.Valid dep.H (rootOf dep.H (SpendBinding.leaves dep.H xs)) x.1.asset x.1.refund)
      (vy : y.2.Valid dep.H (rootOf dep.H (SpendBinding.leaves dep.H ys)) y.1.asset y.1.refund) :
      key dep x = key dep y := by
    have leaves : SpendBinding.leaves dep.H xs <+: SpendBinding.leaves dep.H ys := sub.map _
    obtain ⟨suffix, tree⟩ := leaves
    apply SpendBinding.sameLeafNullifier dep.H (SpendBinding.leaves dep.H xs) suffix dep.scope
      _ _ _ _ _ _ dx dy ix vx (by rw [tree]; exact vy)
      (hash.noteNonempty _ _ _ vx.2.2.2 (sx _ (by simp [Input.Blocks])))
      (Observed dep s) hash.collisionFree (fun _ b => h.treeObserved nx b) _ sx sy
    rw [tree]
    exact fun _ b => h.treeObserved ny b
  rcases List.prefix_or_prefix_of_prefix na mb with order | order
  · exact ordered a b order na mb eq ea eb sa sb va vb
  · exact (ordered b a order mb na eq.symm eb ea sb sa vb va).symm

/-- The ordered list of accepted nullifiers is distinct, so its subsequence for
enabled inputs is distinct. Equal indices in that subsequence would force equal keys. -/
theorem distinct (h : History dep now s) (ex : Extracted dep s) (hash : HashPremises dep s)
    (nd : (s.accepted.flatMap Accepted.nfs).Nodup) : (consumed s).Nodup := by
  rw [← keys h ex s.accepted (fun _ hp => hp)] at nd
  rw [← indices]
  unfold List.Nodup at nd ⊢
  rw [List.pairwise_map] at nd ⊢
  apply (nd.filter enabled).imp_of_mem
  exact fun ha hb different eq => different (same h ex hash ha hb eq)

end SingleSpending

/-- **Goal 2 (leaves).** No enabled input index is consumed twice in any extracted,
hash-consistent reachable history. -/
theorem singleSpending (dep : Deployment D) : Goal_singleSpending dep := by
  intro now s hr ex hash
  exact SingleSpending.distinct (History.reachable hr ex) ex hash (nullifiersOnce dep now s hr)

end SealPool
