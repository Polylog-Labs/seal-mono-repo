import SealPool.Step

/-!
# The result of a batch row (§B.4)

Static failures abort the batch. For rows passing those checks, distinguish
the ordered reasons for a skip, including rows with several reasons at once.
-/

namespace SealPool.BatchStatus

inductive Status where
  | settled | expired | spent | aave | early | unknownRoot
  deriving DecidableEq, Repr

/-- The zero sentinel and `BatchSlotSkipped` event codes in `SealPool.sol`. -/
def Status.code : Status → Nat
  | .settled => 0
  | .expired => 1
  | .spent => 2
  | .aave => 3
  | .early => 4
  | .unknownRoot => 5

/-- An unknown root takes precedence over expiry, then spent nullifiers,
an early refund, and finally an unavailable Aave redemption. -/
def classify (rootAt now expiry : Nat) (spent refund aave : Bool) : Status :=
  if rootAt = 0 then .unknownRoot
  else if now > expiry then .expired
  else if spent then .spent
  else if refund && decide (rootAt + REFUND_DELAY > now) then .early
  else if aave then .aave
  else .settled

variable {D : Type} {dep : Deployment D} {env : Env} {s : State D} {sl : Slot D}

private instance aaveDecision (dep : Deployment D) (env : Env) (s : State D)
    (sl : Slot D) : Decidable (AaveSkips dep env s sl) := by
  unfold AaveSkips
  infer_instance

def status (dep : Deployment D) (env : Env) (s : State D) (sl : Slot D) : Status :=
  classify (s.rootTime sl.st.root) env.now sl.side.expiry
    (sl.st.nf.any s.nullifierSpent) sl.st.refund (decide (AaveSkips dep env s sl))

theorem settled_iff :
    status dep env s sl = .settled ↔ ¬SlotSkips dep env s sl := by
  simp [status, classify, SlotSkips, SlotStale, apply_ite (fun a => a = Status.settled), and_assoc]

theorem skip_iff :
    status dep env s sl ≠ .settled ↔ SlotSkips dep env s sl := by
  rw [ne_eq, settled_iff, Classical.not_not]

end SealPool.BatchStatus
