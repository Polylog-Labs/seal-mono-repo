import SealPool.History

/-!
# Roots and scopes of accepted statements without witness extraction

The pool appends commitments and records the public statement even
when nothing is known about its ghost witness. Each accepted root
names a prefix of the current commitments. In particular a skipped
batch row supplies no new statement to the history. Refunds require a
previously recorded root whose original timestamp survives later calls.
-/

namespace SealPool

variable {D : Type}

/-- The leaves are the actual commitment log. No note openings are needed. -/
def PrefixRoot (H : Hash D) (leaves : List D) (root : D) : Prop :=
  ∃ pre, pre <+: leaves ∧ root = rootOf H pre

/-- A statement flagged as a refund used an old enough registered root.
This only uses the public fields checked at settlement. -/
def MatureRefund (s : State D) (p : Accepted D) : Prop :=
  p.refund = true → s.rootTime p.root ≠ 0 ∧ s.rootTime p.root + REFUND_DELAY ≤ p.time

structure SettlementRoots (dep : Deployment D) (s : State D) : Prop where
  known : ∀ r, s.rootTime r ≠ 0 → PrefixRoot dep.H s.leaves r
  recorded : ∀ p ∈ s.accepted, p.scope = dep.scope ∧ PrefixRoot dep.H s.leaves p.root ∧ MatureRefund s p

namespace SettlementRoots

variable {dep : Deployment D} {s s' : State D} {env : Env}

private theorem extend {r : D} (h : PrefixRoot dep.H s.leaves r)
    (grow : s.leaves <+: s'.leaves) : PrefixRoot dep.H s'.leaves r := by
  obtain ⟨pre, part, eq⟩ := h
  exact ⟨pre, part.trans grow, eq⟩

private theorem append (h : SettlementRoots dep s)
    (grow : s.leaves <+: s'.leaves) (clock : s'.rootTime = s.rootTime)
    (added : ∀ p ∈ s'.accepted, p ∈ s.accepted ∨
      p.scope = dep.scope ∧ PrefixRoot dep.H s.leaves p.root ∧ MatureRefund s p) : SettlementRoots dep s' := by
  constructor
  · intro r hr
    rw [clock] at hr
    exact extend (h.known r hr) grow
  · intro p hp
    have valid := (added p hp).elim (h.recorded p) id
    refine ⟨valid.1, extend valid.2.1 grow, ?_⟩
    simpa only [MatureRefund, clock] using valid.2.2

private theorem current : PrefixRoot dep.H s.leaves (currentRoot dep.H s) :=
  ⟨_, List.prefix_refl _, rfl⟩

theorem selected (h : SettlementRoots dep s) {r : D}
    (ok : s.rootTime r ≠ 0 ∨ r = currentRoot dep.H s) : PrefixRoot dep.H s.leaves r := by
  rcases ok with old | rfl
  · exact h.known _ old
  · exact current

variable [DecidableEq D]

private theorem committed (h : SettlementRoots dep s) (now : Nat) :
    SettlementRoots dep (commit dep.H now s) := by
  refine ⟨?_, ?_⟩
  case refine_2 =>
    intro p hp
    obtain ⟨scope, eq, delay⟩ := h.recorded p hp
    refine ⟨scope, eq, fun refund => ?_⟩
    obtain ⟨old, bound⟩ := delay refund
    rw [History.commit_time dep.H old]
    exact ⟨old, bound⟩
  intro r hr
  by_cases eq : r = currentRoot dep.H s
  · subst r
    exact current
  · apply h.known r
    simp only [commit] at hr
    split at hr
    · rwa [upd_other _ _ eq] at hr
    · exact hr

private theorem used (h : SettlementRoots dep s) (r : D) (now : Nat) :
    SettlementRoots dep (useRoot dep.H now s r) := by
  by_cases fresh : s.rootTime r = 0
  · have eq : useRoot dep.H now s r = commit dep.H now s := by simp [useRoot, fresh, commit]
    rw [eq]
    exact h.committed now
  · rw [useRoot_known _ _ _ fresh]
    exact h

/-- Direct acceptance can record the current root on demand. Its
timestamp would be the current block, so that case cannot refund. -/
theorem refund_before {st : TxStmt D} {now : Nat}
    (ok : s.rootTime st.root ≠ 0 ∨ st.root = currentRoot dep.H s)
    (delay : st.refund = true →
      (useRoot dep.H now s st.root).rootTime st.root + REFUND_DELAY ≤ now)
    (refund : st.refund = true) :
    s.rootTime st.root ≠ 0 ∧ s.rootTime st.root + REFUND_DELAY ≤ now := by
  have bound := delay refund
  by_cases fresh : s.rootTime st.root = 0
  · have same := ok.resolve_left (fun ne => ne fresh)
    rw [same] at fresh bound
    simp [useRoot, commit, fresh, REFUND_DELAY] at bound
    omega
  · rw [useRoot_known _ _ _ fresh] at bound
    exact ⟨fresh, bound⟩

private theorem accept {st : TxStmt D} {w : TxWitness D} {mid : State D}
    {recipient relayer fee : Nat} (h : SettlementRoots dep s)
    (scope : st.scope = dep.scope) (root : PrefixRoot dep.H s.leaves st.root)
    (delay : MatureRefund s (.tx st w env.now))
    (settle : settleTx s st w env.now = some mid)
    (pay : if st.publicOut = 0 then s' = mid else
      payout dep env mid st.pubAsset st.publicOut recipient relayer fee = some s') :
    SettlementRoots dep s' := by
  obtain ⟨leaves, _, times, proofs, _⟩ := History.payout_fields pay
  unfold settleTx insertLeaves at settle
  split at settle
  · simp only [Option.map_some, Option.some.injEq] at settle
    subst mid
    refine h.append ⟨st.cmOut, leaves.symm⟩ times ?_
    intro p hp
    rw [proofs] at hp
    rcases List.mem_append.mp hp with old | new
    · exact Or.inl old
    · cases List.mem_singleton.mp new
      exact Or.inr ⟨scope, root, delay⟩
  · simp at settle

private theorem batch {slots : List (Slot D)} (run : Settle dep env s slots s') :
    SettlementRoots dep s → SettlementRoots dep s' := by
  induction run with
  | nil => exact id
  | skip _ _ _ ih => exact ih
  | @settle s sl rest mid paid final checks fresh settle pay _ ih =>
    intro h
    have known : s.rootTime sl.st.root ≠ 0 := fun missing => fresh (Or.inl missing)
    apply ih
    refine h.accept checks.2.1 (h.known _ known) ?_ settle pay
    intro refund
    refine ⟨known, Nat.le_of_not_gt ?_⟩
    exact fun early => fresh (Or.inr (Or.inl (Or.inr (Or.inr ⟨refund, early⟩))))

private theorem step {c : Call D} (h : SettlementRoots dep s) (run : Step dep env s c s') :
    SettlementRoots dep s' := by
  cases run with
  | registerPosition | claim | claimFor | donate | accrue => exact ⟨h.known, h.recorded⟩
  | deposit => exact h.append ⟨[_], rfl⟩ rfl (fun _ hp => Or.inl hp)
  | commitRoot => exact h.committed _
  | transact _ tx | transactForAction _ tx =>
    obtain ⟨_, _, scope, _, _, ok, delay, _, _, _, _, settle, pay⟩ := tx
    refine (h.used _ _).accept scope (h.selected ok) ?_ settle pay
    intro refund
    have known := (refund_before ok delay refund).1
    rw [useRoot_known _ _ _ known]
    exact ⟨known, (refund_before ok delay refund).2⟩
  | @consolidate st _ _ _ _ w _ tx =>
    obtain ⟨_, _, _, scope, _, ok, _, _, ins⟩ := tx
    unfold insertLeaves at ins
    split at ins
    · simp only [Option.map_some, Option.some.injEq] at ins
      subst s'
      refine (h.used st.root env.now).append ⟨[st.cmOut], rfl⟩ rfl ?_
      intro p hp
      rcases List.mem_append.mp hp with old | new
      · exact Or.inl old
      · cases List.mem_singleton.mp new
        exact Or.inr ⟨scope, h.selected ok, fun absurd => Bool.noConfusion absurd⟩
    · simp at ins
  | settleVerified _ _ _ _ run => exact batch run h

theorem reachable {now : Nat} (reach : Reachable dep now s) : SettlementRoots dep s := by
  induction reach with
  | init =>
    refine ⟨?_, by simp [initState]⟩
    intro r hr
    by_cases eq : r = rootOf dep.H []
    · exact ⟨[], List.prefix_refl _, eq⟩
    · simp [initState, upd_other _ _ eq] at hr
  | step _ _ run ih => exact ih.step run

end SettlementRoots
end SealPool
