import SealPool.SingleSpending

/-!
# Outstanding shares are exactly the shares in live notes

The history invariant counts every output and every input, independent of the order of
consumption. Binding gives the value of each consumed leaf and single spending permits
subtracting each such value exactly once.
-/

namespace SealPool

namespace Conservation

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D] {dep : Deployment D} {s : State D} {now : Nat}

private def amount (id : PosId) (ns : List (Note D)) (index : Nat) : Nat :=
  match ns[index]? with
  | some n => if id = n.asset then n.shares else 0
  | none => 0

private def remaining (id : PosId) (ns : List (Note D)) (start : Nat) (spent : List Nat) : Nat :=
  (((ns.zipIdx start).filter fun e => decide (e.1.asset = id ∧ e.2 ∉ spent)).map (·.1.shares)).sum

private theorem remaining_cons (id : PosId) (n : Note D) (ns : List (Note D))
    (start : Nat) (spent : List Nat) :
    remaining id (n :: ns) start spent =
      (if n.asset = id ∧ start ∉ spent then n.shares else 0) +
        remaining id ns (start + 1) spent := by
  by_cases keep : n.asset = id ∧ start ∉ spent
  · simp [remaining, keep]
  · simp only [remaining, List.zipIdx_cons, List.filter_cons, decide_eq_true_eq, ite_eq_right keep,
      Nat.zero_add]

/-- Removing a single fresh index from an indexed suffix. Out-of-range indices,
including indices before this suffix, contribute zero. -/
private theorem remove_one (id : PosId) (k : Nat) (spent : List Nat) (fresh : k ∉ spent)
    (ns : List (Note D)) (start : Nat) :
    remaining id ns start (k :: spent) + (if start ≤ k then amount id ns (k - start) else 0) =
      remaining id ns start spent := by
  induction ns generalizing start with
  | nil => simp [remaining, amount]
  | cons n ns ih =>
    rw [remaining_cons, remaining_cons]
    have rest := ih (start + 1)
    rcases Nat.lt_trichotomy k start with past | same | later
    · rw [ite_eq_right (by omega : ¬ start + 1 ≤ k), Nat.add_zero] at rest
      simp [rest, Nat.not_le_of_lt past, Ne.symm (Nat.ne_of_lt past)]
    · subst start
      rw [ite_eq_right (by omega : ¬ k + 1 ≤ k), Nat.add_zero] at rest
      have head : amount id (n :: ns) 0 = if id = n.asset then n.shares else 0 := rfl
      rw [ite_eq_left (Nat.le_refl _), Nat.sub_self, head, rest]
      by_cases asset : n.asset = id
      · simp [asset, fresh, Nat.add_comm]
      · simp [asset, Ne.symm asset]
    · have idx : k - start = (k - (start + 1)) + 1 := by omega
      rw [ite_eq_left (by omega : start + 1 ≤ k)] at rest
      rw [ite_eq_left (Nat.le_of_lt later), idx]
      have next : amount id (n :: ns) (k - (start + 1) + 1) =
          amount id ns (k - (start + 1)) := by simp [amount]
      rw [next, Nat.add_assoc, rest]
      simp [Nat.ne_of_lt later]

private theorem partition (id : PosId) (ns : List (Note D)) (ks : List Nat) (nd : ks.Nodup) :
    remaining id ns 0 ks + (ks.map (amount id ns)).sum = noteValue id ns := by
  induction ks with
  | nil =>
    suffices ∀ start, remaining id ns start [] = noteValue id ns by simpa using this 0
    induction ns with
    | nil => intro start; rfl
    | cons n ns ih =>
      intro start
      rw [remaining_cons, ih]
      simp [noteValue, eq_comm]
  | cons k ks ih =>
    obtain ⟨fresh, tail⟩ := List.nodup_cons.mp nd
    have step := remove_one id k ks fresh ns 0
    simp only [Nat.zero_le, ite_true, Nat.sub_zero] at step
    rw [List.map_cons, List.sum_cons, ← Nat.add_assoc, step, ih tail]

/-- Each enabled input contributes the shares in its actual indexed leaf. A disabled
input has zero shares in the relation and does not consume a leaf. -/
private theorem proof_sum (h : History dep now s) (ex : Extracted dep s)
    (hash : HashPremises dep s) (id : PosId) {p : Accepted D} (hp : p ∈ s.accepted) :
    p.inputValue id = ((p.spends.map (·.index)).map (amount id s.notes)).sum := by
  have count (xs : List (Input D)) (sub : xs ⊆ p.inputs) :
      (if id = p.asset then (xs.map (·.shares)).sum else 0) =
      ((xs.filter (·.dummy = false)).map (fun i => amount id s.notes i.index)).sum := by
    induction xs with
    | nil => simp
    | cons i xs ih =>
      have member := sub (List.mem_cons_self (a := i) (l := xs))
      have rest := ih (fun _ mem => sub (List.mem_cons_of_mem _ mem))
      cases dummy : i.dummy with
      | true =>
        have zero := (Accepted.input_valid (ex p hp) member).2.2.1
        simp only [dummy, ite_true] at zero
        simpa [dummy, zero] using rest
      | false =>
        obtain ⟨n, lookup, _, asset, shares, _⟩ := h.opening ex hash hp member dummy
        have value : amount id s.notes i.index = if id = p.asset then i.shares else 0 := by
          simp [amount, lookup, asset, shares]
        simp only [List.filter_cons, dummy, decide_eq_true_eq, ite_true, List.map_cons,
          List.sum_cons, value, ← rest]
        split <;> simp
  rw [Accepted.spends_eq]
  simp only [List.map_map, Function.comp_def]
  exact count p.inputs (fun _ hi => hi)

private theorem input_sum (h : History dep now s) (ex : Extracted dep s)
    (hash : HashPremises dep s) (id : PosId) :
    (s.accepted.map (Accepted.inputValue id)).sum =
      ((consumed s).map (amount id s.notes)).sum := by
  suffices ∀ ps : List (Accepted D), ps ⊆ s.accepted →
      (ps.map (Accepted.inputValue id)).sum =
      (((ps.flatMap Accepted.spends).map (·.index)).map (amount id s.notes)).sum from
    this _ (fun _ hp => hp)
  intro ps
  induction ps with
  | nil => intro _; rfl
  | cons p ps ih =>
    intro sub
    have first := proof_sum h ex hash id (sub (List.mem_cons_self (a := p) (l := ps)))
    have rest := ih (fun _ mem => sub (List.mem_cons_of_mem _ mem))
    rw [List.map_cons, List.sum_cons, first, rest, List.flatMap_cons, List.map_append,
      List.map_append, List.sum_append]

/-- At each position, all issued note shares split into live and spent shares. -/
theorem balance (h : History dep now s) (ex : Extracted dep s) (hash : HashPremises dep s)
    (nd : (consumed s).Nodup) (id : PosId) : s.totalShares id = liveShares s id := by
  have total := h.accounted id
  rw [input_sum h ex hash id] at total
  exact Nat.add_right_cancel (total.trans (partition id s.notes (consumed s) nd).symm)

end Conservation

/-- **Goal 3 (conservation).** Outstanding shares are the sum of the live notes of
the same position, even when other positions use the same underlying token. -/
theorem conservation {D : Type} [DecidableEq D] (dep : Deployment D) : Goal_conservation dep := by
  intro now s hr ex hash id
  exact Conservation.balance (History.reachable hr ex) ex hash (singleSpending dep now s hr ex hash) id

/-- A single unconsumed note always fits within its position's outstanding supply. -/
theorem liveNoteCovered {D : Type} [DecidableEq D] {dep : Deployment D} {now k : Nat}
    {s : State D} {n : Note D} (hr : Reachable dep now s) (ex : Extracted dep s)
    (hash : HashPremises dep s) (note : s.notes[k]? = some n) (live : k ∉ consumed s) :
    n.shares ≤ s.totalShares n.asset := by
  have term (xs : List Nat) (mem : n.shares ∈ xs) : n.shares ≤ xs.sum := by
    induction xs with
    | nil => cases mem
    | cons x xs ih =>
      rw [List.sum_cons]
      rcases List.mem_cons.mp mem with eq | tail
      · omega
      · have := ih tail; omega
  rw [conservation dep now s hr ex hash]
  apply term
  exact List.mem_map.mpr ⟨(n, k), List.mem_filter.mpr
    ⟨List.mk_mem_zipIdx_iff_getElem?.mpr note, by simp [live]⟩, rfl⟩

end SealPool
