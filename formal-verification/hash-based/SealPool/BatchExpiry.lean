import SealPool.BatchPayout

/-!
# Removing expired batch rows

Compare the settlement loop at a fixed inclusion time with the same loop on the
subsequence whose deadlines have not passed. The reduced list is a model comparison.
It does not change the rows a verifier authenticated.
-/

namespace SealPool.BatchPayout

open BatchStatus

variable {D : Type} {dep : Deployment D} {env : Env} {s : State D}

/-- Equality at the deadline is allowed. -/
def inTime (env : Env) (slots : List (Slot D)) : List (Slot D) :=
  slots.filter fun sl => env.now ≤ sl.side.expiry

/-- Match rows to the corresponding status by index. An expired row may have
status `unknownRoot`, so filtering by the status code would be incorrect. -/
def inTimeTrace (env : Env) : List (Slot D) → List Status → List Status
  | sl :: rest, code :: codes =>
    if env.now ≤ sl.side.expiry then code :: inTimeTrace env rest codes
    else inTimeTrace env rest codes
  | _, _ => []

def keepInTime (env : Env) (slots : List (Slot D))
    (result : State D × List Status × List Row) : State D × List Status × List Row :=
  (result.1, inTimeTrace env slots result.2.1, result.2.2)

variable [DecidableEq D]

/-- Expired rows consume no notes and pay no fees, even with unsettled rows
on either side. The comparison preserves every surviving status, the entire
post-state and the ordered payout schedule. It also preserves failure.
Only removed rows need an explicit validity hypothesis. -/
theorem ledger_inTime (dep : Deployment D) (env : Env) (s : State D) (slots : List (Slot D))
    (valid : ∀ sl ∈ slots, sl.side.expiry < env.now → SlotChecks dep sl) :
    ledger dep env s (inTime env slots) =
      (ledger dep env s slots).map (keepInTime env slots) := by
  induction slots generalizing s with
  | nil => simp [inTime, ledger, keepInTime, inTimeTrace]
  | cons sl rest ih =>
    have tail := fun start => ih start (fun x hx => valid x (List.mem_cons_of_mem _ hx))
    by_cases live : env.now ≤ sl.side.expiry
    · have first : inTime env (sl :: rest) = sl :: inTime env rest := by
        simp [inTime, live]
      rw [first, ledger, ledger]
      split
      · rfl
      split
      · rw [tail]
        cases ledger dep env s rest <;> simp [keepInTime, inTimeTrace, live]
      cases settleTx s sl.st sl.w env.now with
      | none => rfl
      | some mid =>
        simp only [Option.bind_eq_bind, Option.bind]
        split
        · rw [tail]
          cases ledger dep env mid rest <;> simp [keepInTime, inTimeTrace, live]
        · cases payout dep env mid sl.st.pubAsset sl.st.publicOut sl.side.recipient
            (relayerOr sl.side.relayer env.sender) sl.side.fee with
          | none => rfl
          | some paid =>
            dsimp only
            rw [tail]
            cases ledger dep env paid rest <;> simp [keepInTime, inTimeTrace, live]
    · have late := Nat.lt_of_not_ge live
      have checked := valid sl List.mem_cons_self late
      have skipped : status dep env s sl ≠ .settled :=
        skip_iff.mpr (.inr (.inl (.inl late)))
      have drop : inTime env (sl :: rest) = inTime env rest := by simp [inTime, live]
      rw [drop, tail, ledger]
      cases ledger dep env s rest <;>
        simp [checked, skipped, keepInTime, inTimeTrace, live]

omit [DecidableEq D] in
private theorem count_inTime (env : Env) (slots : List (Slot D)) :
    ((inTime env slots).map aaveCount).sum ≤ (slots.map aaveCount).sum := by
  induction slots with
  | nil => simp [inTime]
  | cons sl rest ih =>
    by_cases live : env.now ≤ sl.side.expiry
    · have first : inTime env (sl :: rest) = sl :: inTime env rest := by
        simp [inTime, live]
      rw [first, List.map_cons, List.map_cons, List.sum_cons, List.sum_cons]
      exact Nat.add_le_add_left ih _
    · have drop : inTime env (sl :: rest) = inTime env rest := by simp [inTime, live]
      rw [drop, List.map_cons, List.sum_cons]
      exact Nat.le_trans ih (Nat.le_add_left _ _)

/-- Compare complete calls when a row remains. Both limits apply to the
original list. The shorter list inherits them, including the Aave cap. -/
theorem replay_inTime {slots : List (Slot D)}
    (nonempty : inTime env slots ≠ [])
    (width : slots.length ≤ BATCH_SLOTS)
    (cap : (slots.map aaveCount).sum ≤ BATCH_MAX_AAVE_PAYOUTS)
    (valid : ∀ sl ∈ slots, sl.side.expiry < env.now → SlotChecks dep sl) :
    replay dep env s (inTime env slots) =
      (replay dep env s slots).map (keepInTime env slots) := by
  have someSlot : slots ≠ [] := by
    rintro rfl
    exact nonempty rfl
  have shorter : (inTime env slots).length ≤ BATCH_SLOTS :=
    Nat.le_trans (List.length_filter_le _ _) width
  have fewer := Nat.le_trans (count_inTime env slots) cap
  by_cases enabled : dep.batchEnabled = true
  · have left : dep.batchEnabled = true ∧ inTime env slots ≠ [] ∧
        (inTime env slots).length ≤ BATCH_SLOTS ∧
        ((inTime env slots).map aaveCount).sum ≤ BATCH_MAX_AAVE_PAYOUTS :=
      ⟨enabled, nonempty, shorter, fewer⟩
    have right : dep.batchEnabled = true ∧ slots ≠ [] ∧ slots.length ≤ BATCH_SLOTS ∧
        (slots.map aaveCount).sum ≤ BATCH_MAX_AAVE_PAYOUTS := ⟨enabled, someSlot, width, cap⟩
    unfold replay
    rw [ite_eq_left left, ite_eq_left right]
    exact ledger_inTime dep env s slots valid
  · simp [replay, enabled]

/-- At this block and for this same witness list restricted to live deadlines,
both calls either fail or reach the very same state. -/
theorem expired_rows_isolated {slots : List (Slot D)} {last : State D}
    (nonempty : inTime env slots ≠ [])
    (width : slots.length ≤ BATCH_SLOTS)
    (cap : (slots.map aaveCount).sum ≤ BATCH_MAX_AAVE_PAYOUTS)
    (valid : ∀ sl ∈ slots, sl.side.expiry < env.now → SlotChecks dep sl) :
    Step dep env s (.settleVerified slots) last ↔
      Step dep env s (.settleVerified (inTime env slots)) last := by
  rw [replay_iff, replay_iff, replay_inTime nonempty width cap valid]
  constructor
  · rintro ⟨trace, rows, ok⟩
    exact ⟨inTimeTrace env slots trace, rows, by rw [ok]; rfl⟩
  · rintro ⟨trace, rows, ok⟩
    obtain ⟨⟨final, original, paid⟩, run, equal⟩ := Option.map_eq_some_iff.mp ok
    have same : final = last := (Prod.mk.inj equal).1
    subst final
    exact ⟨original, paid, run⟩

/-- If every row expired there is no nonempty comparison call. The original
call succeeds as a no-op whenever the static checks hold and batching is enabled. -/
theorem all_expired {slots : List (Slot D)} (enabled : dep.batchEnabled = true)
    (nonempty : slots ≠ []) (width : slots.length ≤ BATCH_SLOTS)
    (cap : (slots.map aaveCount).sum ≤ BATCH_MAX_AAVE_PAYOUTS)
    (late : ∀ sl ∈ slots, sl.side.expiry < env.now)
    (valid : ∀ sl ∈ slots, SlotChecks dep sl) :
    Step dep env s (.settleVerified slots) s := by
  apply Step.settleVerified enabled nonempty width cap
  clear nonempty width cap
  induction slots with
  | nil => exact .nil
  | cons sl rest ih =>
    exact .skip (valid sl List.mem_cons_self)
      (.inr (.inl (.inl (late sl List.mem_cons_self))))
      (ih (fun x hx => late x (List.mem_cons_of_mem _ hx))
        (fun x hx => valid x (List.mem_cons_of_mem _ hx)))

end SealPool.BatchPayout
