import SealPool.BatchPayout

/-!
# What a successful replay writes

Read the public fields of settled rows in order. The result describes the
whole suffix of the commitment log, the change to the spent set, and the
shares burned in each position. Later rows cannot reuse a nullifier.
-/

namespace SealPool.BatchPayout

open BatchStatus

variable {D : Type} {dep : Deployment D} {env : Env} {s s' : State D}

/-- Collect the same fields in the same order as the settlement loop.
The replay supplies a decision for every submitted row. -/
def selected {α : Type} (fields : Slot D → List α) : List (Slot D) → List Status → List α
  | sl :: rest, d :: ds =>
    (if d = .settled then fields sl else []) ++ selected fields rest ds
  | _, _ => []

/-- The position of a row in the statement is its index in the status list.
Filtering first means padding and skipped rows need no output openings. -/
def kept {n : Nat} (ds : List Status) : List (Fin n) :=
  (List.finRange n).filter fun i => decide (ds[i.val]? = some .settled)

theorem kept_iff {n} {ds : List Status} (i : Fin n) :
    i ∈ kept ds ↔ ds[i.val]? = some .settled := by
  simp [kept]

theorem selected_eq {n : Nat} {α : Type} (fields : Slot D → List α)
    (pool : Fin n → Slot D) (ds : List Status) (count : ds.length = n) :
    selected fields (List.ofFn pool) ds =
      (kept ds).flatMap (fun i => fields (pool i)) := by
  induction n generalizing ds with
  | zero => simp [kept, selected]
  | succ n ih =>
    cases ds with
    | nil => simp at count
    | cons d ds =>
      have tail : ds.length = n := Nat.succ.inj count
      rw [List.ofFn_succ, selected, ih (fun i => pool i.succ) ds tail]
      by_cases h : d = .settled <;>
        simp [kept, List.finRange_succ, List.filter_map, List.flatMap_map, h, Function.comp_def]

def burn (id : PosId) (sl : Slot D) : List Nat :=
  [if id = sl.st.pubAsset then sl.st.publicOut else 0]

variable [DecidableEq D]

structure Effects (s s' : State D) (slots : List (Slot D)) (ds : List Status) : Prop where
  leaves : s'.leaves = s.leaves ++ selected (fun sl => sl.st.cmOut) slots ds
  spent : s'.nullifierSpent = mark s.nullifierSpent (selected (fun sl => sl.st.nf) slots ds)
  distinct : (selected (fun sl => sl.st.nf) slots ds).Nodup
  fresh : ∀ x ∈ selected (fun sl => sl.st.nf) slots ds, s.nullifierSpent x = false
  shares : ∀ id, s'.totalShares id + (selected (burn id) slots ds).sum = s.totalShares id

private theorem append_leaves {st : TxStmt D} {w : TxWitness D} {now : Nat}
    (tx : settleTx s st w now = some s') : s'.leaves = s.leaves ++ st.cmOut := by
  unfold settleTx insertLeaves at tx
  split at tx
  · simp only [Option.map_some, Option.some.injEq] at tx
    cases tx
    rfl
  · simp at tx

private theorem extend {sl : Slot D} {rest : List (Slot D)} {ds : List Status}
    {mid paid : State D} (checks : SlotChecks dep sl) (active : ¬SlotSkips dep env s sl)
    (tx : settleTx s sl.st sl.w env.now = some mid)
    (pay : if sl.st.publicOut = 0 then paid = mid
      else payout dep env mid sl.st.pubAsset sl.st.publicOut sl.side.recipient
        (relayerOr sl.side.relayer env.sender) sl.side.fee = some paid)
    (restOk : Effects paid s' rest ds) :
    Effects s s' (sl :: rest) (.settled :: ds) := by
  obtain ⟨_, marked, _, _, supply, _⟩ := settleTx_spec tx
  obtain ⟨leaves, _, _, _, burned⟩ := History.payout_fields (st := sl.st) pay
  have spent : paid.nullifierSpent = mark s.nullifierSpent sl.st.nf := by
    split at pay
    · exact congrArg State.nullifierSpent pay |>.trans marked
    · exact (payout_spec pay).1.spent.trans marked
  have later : ∀ x ∈ selected (fun sl => sl.st.nf) rest ds,
      s.nullifierSpent x = false ∧ x ∉ sl.st.nf := by
    intro x mem
    have h := restOk.fresh x mem
    simpa [spent, mark] using h
  constructor
  · simp only [restOk.leaves, leaves, append_leaves tx, selected, ite_true, List.append_assoc]
  · funext x
    simp [restOk.spent, spent, selected, mark, Bool.or_assoc]
  · simp only [selected, ite_true, List.nodup_append]
    refine ⟨checks.2.2.2.2.1, restOk.distinct, ?_⟩
    rintro x hx y hy rfl
    exact (later x hy).2 hx
  · intro x mem
    simp only [selected, ite_true, List.mem_append] at mem
    rcases mem with h | h
    · exact Bool.eq_false_iff.mpr fun old => active (Or.inr (Or.inl
        (Or.inr (Or.inl ⟨x, h, old⟩))))
    · exact (later x h).1
  · intro id
    have one := burned id
    rw [supply] at one
    have tail := restOk.shares id
    simp only [selected, ite_true, burn, List.singleton_append, List.sum_cons]
    omega

private theorem written {slots : List (Slot D)} (run : Settle dep env s slots s') :
    ∃ ds rows, ledger dep env s slots = some (s', ds, rows) ∧ Effects s s' slots ds := by
  induction run with
  | nil =>
    refine ⟨[], [], rfl, ?_⟩
    constructor
    · simp [selected]
    · funext x; simp [selected, mark]
    · simp [selected]
    · simp [selected]
    · simp [selected]
  | @skip s sl rest last checked skipped _ ih =>
    obtain ⟨ds, rows, plan, h⟩ := ih
    have skip := skip_iff.mpr skipped
    refine ⟨status dep env s sl :: ds, rows, ?_, ?_⟩
    · simp [ledger, checked, skip, plan]
    · constructor <;> simp only [selected, ite_eq_right skip, List.nil_append]
      · exact h.leaves
      · exact h.spent
      · exact h.distinct
      · exact h.fresh
      · exact h.shares
  | @settle s sl rest mid paid last checked active tx pay _ ih =>
    obtain ⟨ds, rows, plan, h⟩ := ih
    have good := settled_iff.mpr active
    have result := extend checked active tx pay h
    split at pay
    · rename_i privateRow
      subst paid
      exact ⟨.settled :: ds, rows, by simp [ledger, checked, good, tx, privateRow, plan], result⟩
    · rename_i publicRow
      exact ⟨.settled :: ds, row mid sl :: rows,
        by simp [ledger, checked, good, tx, publicRow, pay, plan], result⟩

theorem effects {slots : List (Slot D)} {ds : List Status} {rows : List Row}
    (plan : replay dep env s slots = some (s', ds, rows)) : Effects s s' slots ds := by
  have step := replay_iff.mpr ⟨ds, rows, plan⟩
  cases step with
  | settleVerified _ _ _ _ run =>
    obtain ⟨_, _, seen, result⟩ := written run
    unfold replay at plan
    split at plan
    · rw [seen] at plan
      cases plan
      exact result
    · cases plan

end SealPool.BatchPayout
