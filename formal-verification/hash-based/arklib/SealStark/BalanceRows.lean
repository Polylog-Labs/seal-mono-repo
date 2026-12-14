import SealStark.BalanceProfile

/-!
# The two direct balance profiles

Transact uses a signed periodic column. Consolidation subtracts a
full-length output selector from a repeated input selector. Check
both against the role of each row, including every idle transition.
-/

namespace SealStark.PathSchedule.Schedule.Balance

open SealPool.ShareRows (Role)
open ShareGates (F signed)
open DirectRootGate (Words Trace)
open InputCommitment (Selector)

open BalanceData.Transact in
def tx : Profile transactAmount SealPool.ShareRows.transact where
  accumulator := accumulator
  cons := ⟨consSelector, consPeriod⟩
  weights i := fun c => if c = transactSlot.second.column then transactSlot.second.read i else 0
  paid v k := v (TransactLayout.payout + k)
  initial := BalanceData.Transact.initial
  step := BalanceData.Transact.step
  bit := BalanceData.Transact.bit
  gate := gate
  payout := payout

open BalanceData.Consolidate in
def outColumn : Selector := ⟨outputSelector, outputPeriod⟩

open BalanceData.Consolidate in
def cons : Profile consolidateAmount SealPool.ShareRows.consolidate where
  accumulator := accumulator
  cons := ⟨consSelector, consPeriod⟩
  weights i := fun c =>
    if c = consolidate.input.cmSelect.column then consolidate.input.cmSelect.read i
    else if c = outColumn.column then outColumn.read i else 0
  paid _ _ := 0
  initial := BalanceData.Consolidate.initial
  step := BalanceData.Consolidate.step
  bit := BalanceData.Consolidate.bit
  gate k q t u _ := gate k q t u
  payout _ _ _ _ := 0

private def coefficient (r : Role) : Nat :=
  match r with
  | .input => 1
  | .output => KoalaBear.fieldSize - 1
  | .idle => 0

set_option maxRecDepth 4096 in
private theorem tx_weights : ∀ i : Fin SealPool.ShareRows.transact.carryRow,
    transactSlot.second.read i.val = coefficient (SealPool.ShareRows.transact.role i.val) := by
  decide +kernel

private theorem tx_sign (i : Fin SealPool.ShareRows.transact.carryRow) (x : F) :
    tx.weights i.val 6 * x = signed (SealPool.ShareRows.transact.role i.val) x := by
  change (transactSlot.second.read i.val : F) * x = _
  rw [tx_weights i]
  have neg : ((KoalaBear.fieldSize - 1 : Nat) : F) = -1 := by decide
  cases SealPool.ShareRows.transact.role i.val with
  | input => simp [signed, coefficient]
  | idle => simp [signed, coefficient]
  | output => rw [coefficient, neg, neg_one_mul, signed]

private def consRow (i : Nat) : Prop :=
  consolidate.input.cmSelect.read i =
      (if SealPool.ShareRows.consolidate.role i = .input then 1 else 0) ∧
  outColumn.read i =
      (if SealPool.ShareRows.consolidate.role i = .output then 1 else 0)

private instance (i : Nat) : Decidable (consRow i) := by
  unfold consRow
  infer_instance

set_option maxRecDepth 4096 in
set_option maxHeartbeats 2000000 in
private theorem cons_weights (i : Fin SealPool.ShareRows.consolidate.carryRow) : consRow i.val := by
  have rows : ∀ b : Fin 8, ∀ j : Fin 64, consRow (64 * b.val + j.val) := by
    intro b
    fin_cases b <;> decide +kernel
  have hi : i.val < 510 := i.isLt
  have h := rows ⟨i.val / 64, by omega⟩ ⟨i.val % 64, by omega⟩
  simpa only [Nat.div_add_mod] using h

private theorem cons_sign (i : Fin SealPool.ShareRows.consolidate.carryRow) (x : F) :
    (cons.weights i.val 5 - cons.weights i.val 15) * x =
      signed (SealPool.ShareRows.consolidate.role i.val) x := by
  change ((consolidate.input.cmSelect.read i.val : F) - (outColumn.read i.val : F)) * x = _
  rw [(cons_weights i).1, (cons_weights i).2]
  cases SealPool.ShareRows.consolidate.role i.val <;> simp [signed]

private theorem three_bits (lane : Nat → F) :
    ShareGates.word lane 3 = lane 0 + lane 1 * 2 + lane 2 * 4 := by
  simp only [ShareGates.word, Nat.reduceAdd]
  ring

set_option maxRecDepth 4096 in
theorem tx_correct : tx.Correct where
  shape := Or.inl rfl
  domain := transact_correct
  amount := transactAmount_correct
  ranges := by
    intro r hr
    simp [SealPool.ShareRows.transact] at hr
    rcases hr with rfl | rfl | rfl | rfl | rfl <;> exact ⟨by decide, by decide, by decide, by decide⟩
  publicRange := by
    intro start eq
    have : start = 127 := by simpa [SealPool.ShareRows.transact] using eq.symm
    subst start
    exact ⟨by decide, by decide, by decide, by decide⟩
  bounds := by decide
  on := by decide
  first_ne := by
    have size : Profile.first transact.input.rows = 256 := by simp [Profile.first]; rfl
    rw [size]
    decide
  initial := by intro k f r; fin_cases k <;> rfl
  step := by
    intro i k f r u
    rw [← tx_sign i]
    fin_cases k <;> rfl
  bit := by
    intro i j q t
    fin_cases i <;> fin_cases j <;> rfl
  gate := by
    intro k q t v
    fin_cases k <;>
      norm_num [tx, BalanceData.Transact.gate, Profile.running, ShareGates.carry, three_bits,
        ShareGates.carryLane, SealPool.ShareRows.transact, TransactLayout.payout] <;> (apply Or.inl; ring)
  payout := by
    intro k q r v active eq
    have shape : tx.payout k q r v =
        q tx.cons.column * (r (transactSlot.registerColumn + k.val) - tx.paid v k.val) := by
      fin_cases k <;> rfl
    rw [shape, active, one_mul] at eq
    exact (sub_eq_zero.mp eq).symm

set_option maxRecDepth 4096 in
theorem cons_correct : cons.Correct where
  shape := Or.inr rfl
  domain := consolidate_correct
  amount := consolidateAmount_correct
  ranges := by
    intro r hr
    simp [SealPool.ShareRows.consolidate] at hr
    rcases hr with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
      exact ⟨by decide, by decide, by decide, by decide⟩
  publicRange := by intro start eq; contradiction
  bounds := by decide
  on := by decide
  first_ne := by
    have size : Profile.first consolidate.input.rows = 512 := by simp [Profile.first]; rfl
    rw [size]
    decide
  initial := by intro k f r; fin_cases k <;> rfl
  step := by
    intro i k f r u
    rw [← cons_sign i]
    fin_cases k <;> rfl
  bit := by
    intro i j q t
    fin_cases i <;> fin_cases j <;> rfl
  gate := by
    intro k q t v
    fin_cases k <;>
      norm_num [cons, BalanceData.Consolidate.gate, Profile.running, ShareGates.carry, three_bits,
        ShareGates.carryLane, SealPool.ShareRows.consolidate] <;> (apply Or.inl; ring)
  payout := by intros; rfl

end SealStark.PathSchedule.Schedule.Balance
