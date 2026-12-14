import SealPool.BatchPayout

/-!
# The state seen by each verified batch slot

The root registry is fixed for the loop. Balances and spent flags are
not. Reconstruct the pre-state of each row while keeping the same status
list and payout rows as the executable replay.
-/

namespace SealPool.BatchPayout

open BatchStatus

variable {D : Type} [DecidableEq D] {dep : Deployment D} {env : Env} {s s' : State D}

def outcomes {n : Nat} (dep : Deployment D) (env : Env) (slots : Fin n → Slot D)
    (before : Fin n → State D) : List Status :=
  List.ofFn fun i => status dep env (before i) (slots i)

structure Observations {n : Nat} (dep : Deployment D) (s : State D)
    (slots : Fin n → Slot D) (before : Fin n → State D) : Prop where
  checks : ∀ i, SlotChecks dep (slots i)
  clock : ∀ i, (before i).rootTime = s.rootTime

omit [DecidableEq D] in
private theorem prepend {n : Nat} {slots : Fin (n+1) → Slot D} {mid : State D}
    {rest : Fin n → State D} (first : SlotChecks dep (slots 0))
    (same : mid.rootTime = s.rootTime)
    (next : Observations dep mid (fun i => slots i.succ) rest) :
    Observations dep s slots (Fin.cases s rest) := by
  constructor
  · intro i
    cases i using Fin.cases with
    | zero => exact first
    | succ j => exact next.checks j
  · intro i
    cases i using Fin.cases with
    | zero => rfl
    | succ j => exact (next.clock j).trans same

private theorem settledClock {st : TxStmt D} {w : TxWitness D} {now : Nat}
    (tx : settleTx s st w now = some s') : s'.rootTime = s.rootTime := by
  unfold settleTx insertLeaves at tx
  split at tx
  · simp only [Option.map_some, Option.some.injEq] at tx
    subst s'
    rfl
  · simp at tx

private theorem states {n : Nat} {slots : Fin n → Slot D}
    (run : Settle dep env s (List.ofFn slots) s') :
    ∃ before rows, Observations dep s slots before ∧
      ledger dep env s (List.ofFn slots) = some (s', outcomes dep env slots before, rows) := by
  induction n generalizing s with
  | zero =>
    rw [List.ofFn_zero] at run
    cases run
    exact ⟨Fin.elim0, [], ⟨fun i => i.elim0, fun i => i.elim0⟩, by simp [outcomes, ledger]⟩
  | succ n ih =>
    rw [List.ofFn_succ] at run
    cases run with
    | skip checks skipped next =>
      obtain ⟨rest, rows, seen, plan⟩ := ih next
      refine ⟨Fin.cases s rest, rows, prepend checks rfl seen, ?_⟩
      have bad := skip_iff.mpr skipped
      unfold outcomes at plan ⊢
      rw [List.ofFn_succ, List.ofFn_succ (f := fun i => status dep env _ _)]
      simp [ledger, checks, bad, plan]
    | @settle _ _ _ mid _ _ checks fresh tx pay next =>
      obtain ⟨rest, rows, seen, plan⟩ := ih next
      have good := settled_iff.mpr fresh
      have clock := (History.payout_fields (st := (slots 0).st) pay).2.2.1
      have all := prepend checks (clock.trans (settledClock tx)) seen
      unfold outcomes at plan ⊢
      split at pay
      · rename_i transfer
        subst_vars
        refine ⟨Fin.cases s rest, rows, all, ?_⟩
        rw [List.ofFn_succ, List.ofFn_succ (f := fun i => status dep env _ _)]
        simp [ledger, checks, good, tx, transfer, plan]
      · rename_i withdraw
        refine ⟨Fin.cases s rest, row mid (slots 0) :: rows, all, ?_⟩
        rw [List.ofFn_succ, List.ofFn_succ (f := fun i => status dep env _ _)]
        simp [ledger, checks, good, tx, withdraw, pay, plan]

theorem observations {n : Nat} {slots : Fin n → Slot D}
    (step : Step dep env s (.settleVerified (List.ofFn slots)) s') :
    n ≤ BATCH_SLOTS ∧ ∃ before rows, Observations dep s slots before ∧
      replay dep env s (List.ofFn slots) = some (s', outcomes dep env slots before, rows) := by
  cases step with
  | settleVerified enabled nonempty width cap run =>
    obtain ⟨before, rows, seen, plan⟩ := states run
    exact ⟨by simpa using width, before, rows, seen,
      by rw [replay, ite_eq_left ⟨enabled, nonempty, width, cap⟩]; exact plan⟩

end SealPool.BatchPayout
