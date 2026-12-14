import SealPool.Proved
import SealPool.History
import SealPool.BatchStatus

/-!
# Batch payout amounts (§B.4)

The custody model pays a fee at each settled row. The loop in `SealPool.settleVerified`
pays ERC-20 Aave fees directly from the reserve. For other rows it keeps
one running fee, flushes it on a change of token or relayer, and flushes
once more at the end. Compare amounts owed to each (token, payee) pair. This counts a
deferred ETH credit at its face value. It does not identify transfer order, the
number of external calls, or whether a particular ETH push succeeds.
The nominal ledger uses the gross quote. The fixed-index cap and resulting
recipient amount for a reserve split are modeled in SealPool.AavePayout.
-/

namespace SealPool.BatchPayout

/-- A call to `_batchPay`. Zero is a no-op. -/
structure Transfer where
  token : Addr
  payee : Addr
  amount : Nat
  deriving DecidableEq, Repr

/-- A settled row with a public output. Amounts are in assets, including for Aave. -/
structure Row where
  token : Addr
  recipient : Addr
  relayer : Addr
  assets : Nat
  fee : Nat
  fromReserve : Bool := false
  deriving DecidableEq, Repr

def Row.net (r : Row) : Transfer := ⟨r.token, r.recipient, r.assets - r.fee⟩
def Row.charge (r : Row) : Transfer := ⟨r.token, r.relayer, r.fee⟩

/-- The model's two payments per payout row. -/
def individual (rows : List Row) : List Transfer :=
  rows.flatMap fun r => [r.net, r.charge]

/-- ERC-20 reserve payouts send the fee directly and leave any pending
group untouched. A zero fee also leaves a group untouched. -/
def grouped (due : Transfer) : List Row → List Transfer
  | [] => [due]
  | r :: rs => r.net ::
    (if r.fromReserve then r.charge :: grouped due rs
     else if r.fee = 0 then grouped due rs
     else if r.relayer = due.payee ∧ r.token = due.token then
       grouped { due with amount := due.amount + r.fee } rs
     else due :: grouped r.charge rs)

def empty : Transfer := ⟨0, 0, 0⟩

def credit (token payee : Addr) (p : Transfer) : Nat :=
  if p.token = token ∧ p.payee = payee then p.amount else 0

def total (token payee : Addr) (ps : List Transfer) : Nat :=
  (ps.map (credit token payee)).sum

private theorem cons (t a : Addr) (p : Transfer) (ps : List Transfer) :
    total t a (p :: ps) = credit t a p + total t a ps := by simp [total]

private theorem flush (t a : Addr) (rows : List Row) (due : Transfer) :
    total t a (grouped due rows) = credit t a due + total t a (individual rows) := by
  induction rows generalizing due with
  | nil => simp [grouped, individual, total]
  | cons r rs ih =>
    have split : individual (r :: rs) = r.net :: r.charge :: individual rs := by
      simp [individual]
    rw [grouped, split, cons, cons, cons]
    split
    · rw [cons, ih]
      omega
    · split
      · rename_i zero
        have free : credit t a r.charge = 0 := by simp [credit, Row.charge, zero]
        rw [ih, free]
        omega
      · split
        · rename_i same
          have combine : credit t a { due with amount := due.amount + r.fee } =
              credit t a due + credit t a r.charge := by
            simp only [credit, Row.charge, same.1, same.2]
            split <;> simp
          rw [ih, combine]
          omega
        · rw [cons, ih]
          omega

/-- Per token and payee, grouping preserves the whole amount for any list of rows. -/
theorem grouped_total (t a : Addr) (rows : List Row) :
    total t a (grouped empty rows) = total t a (individual rows) := by
  rw [flush]
  simp [credit, empty]
  exact ite_self _

variable {D : Type} {dep : Deployment D} {env : Env} {s s' : State D}

/-- The gross amount paid or credited, from the model's ghost log. -/
def recorded (t a : Addr) (s : State D) : Nat :=
  total t a (s.payments.map fun p => ⟨p.token, p.payee, p.amount⟩)

private theorem recorded_eq (h : s'.payments = s.payments) (t a : Addr) :
    recorded t a s' = recorded t a s := by rw [recorded, recorded, h]

variable [DecidableEq D]

/-- Increment in the gross payment log, whether delivery succeeds or is deferred. -/
theorem recorded_pay {token payee amount : Nat}
    (paid : pay env s token payee amount = some s') (t a : Addr) :
    recorded t a s' = recorded t a s + credit t a ⟨token, payee, amount⟩ := by
  rcases (pay_spec paid).2.2 with ⟨rfl, rfl⟩ | ⟨_, h⟩
  · simp [credit]
  · simp [recorded, total, h]

/-- The price at the moment the row redeems its shares. -/
def row (s : State D) (sl : Slot D) : Row :=
  let id := sl.st.pubAsset
  let assets := if modeOf id = 0 then sl.st.publicOut else aaveAssets s id sl.st.publicOut
  ⟨tokenOf id, sl.side.recipient, sl.side.relayer, assets, sl.side.fee, decide (modeOf id = 1 ∧ tokenOf id ≠ 0)⟩

open BatchStatus

private instance validSlot (dep : Deployment D) (sl : Slot D) :
    Decidable (SlotChecks dep sl) := by
  unfold SlotChecks
  infer_instance

/-- Execute in order. Even a skipped row has to pass its static checks.
Every row has a status, but only settled rows with public outputs have a payout.
A failure at any point discards the entire result, including earlier rows. -/
def ledger (dep : Deployment D) (env : Env) (s : State D) :
    List (Slot D) → Option (State D × List Status × List Row)
  | [] => some (s, [], [])
  | sl :: rest => do
    if ¬SlotChecks dep sl then none
    else if status dep env s sl ≠ .settled then
      let (last, trace, rows) ← ledger dep env s rest
      return (last, status dep env s sl :: trace, rows)
    else
      let mid ← settleTx s sl.st sl.w env.now
      if sl.st.publicOut = 0 then
        let (last, trace, rows) ← ledger dep env mid rest
        return (last, .settled :: trace, rows)
      else
        let paid ← payout dep env mid sl.st.pubAsset sl.st.publicOut sl.side.recipient
          (relayerOr sl.side.relayer env.sender) sl.side.fee
        let (last, trace, rows) ← ledger dep env paid rest
        return (last, .settled :: trace, row mid sl :: rows)

/-- The pool's per-call checks include the Aave cap on *all* submitted rows. -/
def replay (dep : Deployment D) (env : Env) (s : State D) (slots : List (Slot D)) :
    Option (State D × List Status × List Row) :=
  if dep.batchEnabled = true ∧ slots ≠ [] ∧ slots.length ≤ BATCH_SLOTS ∧
      (slots.map aaveCount).sum ≤ BATCH_MAX_AAVE_PAYOUTS then
    ledger dep env s slots
  else none

/-- The fee is covered by the redeemed assets and a positive fee goes to the named relayer. -/
def Row.funded (r : Row) : Prop :=
  r.fee ≤ r.assets ∧ (r.fee ≠ 0 → r.relayer ≠ 0)

private theorem one_row {sl : Slot D} (checks : SlotChecks dep sl)
    (paid : payout dep env s sl.st.pubAsset sl.st.publicOut sl.side.recipient
      (relayerOr sl.side.relayer env.sender) sl.side.fee = some s') :
    (row s sl).funded ∧ ∀ t a, recorded t a s' = recorded t a s +
      credit t a (row s sl).net + credit t a (row s sl).charge := by
  have named : sl.side.fee ≠ 0 → sl.side.relayer ≠ 0 := by
    obtain ⟨_, _, _, _, _, _, _, _, _, h⟩ := checks
    exact h
  unfold payout at paid
  split at paid
  · cases paid
  · rename_i redeemed assets result
    obtain ⟨_, log, _, _, _, price⟩ := redeem_spec result
    have amount : (row s sl).assets = assets := by
      rcases price with ⟨mode, eq, _⟩ | ⟨mode, eq, _⟩ <;> simp [row, mode, eq]
    split at paid
    · cases paid
    · rename_i enough
      split at paid
      · cases paid
      · rename_i net sent
        have covered : sl.side.fee ≤ assets := Nat.le_of_not_lt (fun h => enough (.inl h))
        refine ⟨⟨by rw [amount]; exact covered, named⟩, ?_⟩
        intro t a
        rw [recorded_pay paid, recorded_pay sent, recorded_eq log, Row.net, amount]
        by_cases free : sl.side.fee = 0
        · simp [credit, Row.charge, row, free, ite_self]
        · simp [relayerOr, named free, Row.charge, row]

private theorem inserted {st : TxStmt D} {w : TxWitness D} {now : Nat}
    (tx : settleTx s st w now = some s') (width : st.cmOut.length = 3) :
    s'.leaves.length = s.leaves.length + 3 := by
  unfold settleTx insertLeaves at tx
  split at tx
  · simp only [Option.map_some, Option.some.injEq] at tx
    subst s'
    simp [width]
  · simp at tx

/-- Facts about the result of the loop, relative to the state before the loop. -/
structure Accounts (s s' : State D) (n : Nat) (trace : List Status) (rows : List Row) : Prop where
  count : trace.length = n
  bound : rows.length ≤ trace.count .settled
  leaves : s'.leaves.length = s.leaves.length + 3 * trace.count .settled
  proofs : s'.accepted.length = s.accepted.length + trace.count .settled
  unchanged : trace.count .settled = 0 → s' = s
  funded : ∀ r ∈ rows, r.funded
  amounts : ∀ t a, recorded t a s' = recorded t a s + total t a (individual rows)

private theorem accounts {slots : List (Slot D)} (settled : Settle dep env s slots s') :
    ∃ trace rows, ledger dep env s slots = some (s', trace, rows) ∧
      Accounts s s' slots.length trace rows := by
  induction settled with
  | nil => exact ⟨[], [], rfl, by constructor <;> simp [individual, total]⟩
  | @skip s sl rest last checked skipped _ ih =>
    obtain ⟨trace, rows, plan, h⟩ := ih
    have skip := skip_iff.mpr skipped
    refine ⟨status dep env s sl :: trace, rows, ?_, ?_⟩
    · simp [ledger, checked, skip, plan]
    · have count : (status dep env s sl :: trace).count .settled = trace.count .settled := by
        simp [skip]
      exact ⟨by simp [h.count], count.symm ▸ h.bound, by rw [count, h.leaves],
        by rw [count, h.proofs], by rw [count]; exact h.unchanged, h.funded, h.amounts⟩
  | @settle s sl rest mid paid last checked active tx pay _ ih =>
    obtain ⟨trace, rows, plan, h⟩ := ih
    have good := settled_iff.mpr active
    obtain ⟨_, _, proof, log, _⟩ := settleTx_spec tx
    obtain ⟨leaves, _, _, proofs, _⟩ := History.payout_fields (st := sl.st) pay
    have added := inserted tx checked.2.2.2.1
    have leafCount : last.leaves.length =
        s.leaves.length + 3 * (Status.settled :: trace).count .settled := by
      rw [h.leaves, leaves, added, List.count_cons_self]
      omega
    have proofCount : last.accepted.length =
        s.accepted.length + (Status.settled :: trace).count .settled := by
      rw [h.proofs, proofs, proof, List.length_append, List.count_cons_self]
      rw [List.length_singleton]
      omega
    split at pay
    · rename_i privateRow
      subst paid
      refine ⟨.settled :: trace, rows, ?_,
        ⟨by simp [h.count], ?_, leafCount, proofCount, by simp, h.funded, ?_⟩⟩
      · simp [ledger, checked, good, tx, privateRow, plan]
      · rw [List.count_cons_self]
        exact Nat.le.step h.bound
      · intro t a
        rw [h.amounts, recorded_eq log]
    · rename_i publicRow
      obtain ⟨funded, fees⟩ := one_row checked pay
      refine ⟨.settled :: trace, row mid sl :: rows, ?_,
        ⟨by simp [h.count], ?_, leafCount, proofCount, by simp, ?_, ?_⟩⟩
      · simp [ledger, checked, good, tx, publicRow, pay, plan]
      · rw [List.count_cons_self]
        exact Nat.succ_le_succ h.bound
      · intro r member
        rcases List.mem_cons.1 member with rfl | member
        · exact funded
        · exact h.funded r member
      · intro t a
        have entries : individual (row mid sl :: rows) =
            (row mid sl).net :: (row mid sl).charge :: individual rows := by simp [individual]
        rw [h.amounts, fees, recorded_eq log, entries, cons, cons]
        omega

/-- Reconstruct the exact final state and one outcome per slot. Every settled
slot inserts three leaves and records one proof, including private transfers.
Grouping the fees preserves each token and payee's total, including credits. -/
theorem settlement {slots : List (Slot D)} (step : Step dep env s (.settleVerified slots) s') :
    ∃ trace rows, replay dep env s slots = some (s', trace, rows) ∧
      Accounts s s' slots.length trace rows ∧
      ∀ t a, recorded t a s' = recorded t a s + total t a (grouped empty rows) := by
  cases step with
  | settleVerified enabled nonempty count cap done =>
    obtain ⟨trace, rows, plan, h⟩ := accounts done
    exact ⟨trace, rows, by simp [replay, enabled, nonempty, count, cap, plan],
      h, fun t a => by rw [grouped_total, h.amounts]⟩

private theorem ledger_settles {slots : List (Slot D)} {trace : List Status} {rows : List Row}
    (ok : ledger dep env s slots = some (s', trace, rows)) : Settle dep env s slots s' := by
  induction slots generalizing s trace rows with
  | nil =>
    simp [ledger] at ok
    rw [ok.1]
    exact .nil
  | cons sl rest ih =>
    rw [ledger] at ok
    split at ok
    · cases ok
    rename_i valid
    have checks := Classical.not_not.mp valid
    split at ok
    · rename_i skip
      obtain ⟨⟨last, _, _⟩, next, endState⟩ := Option.bind_eq_some_iff.mp ok
      cases endState
      exact .skip checks (skip_iff.mp skip) (ih next)
    rename_i active
    have keep := settled_iff.mp (Classical.not_not.mp active)
    obtain ⟨mid, tx, afterTx⟩ := Option.bind_eq_some_iff.mp ok
    split at afterTx
    · rename_i noPay
      obtain ⟨⟨last, _, _⟩, next, endState⟩ := Option.bind_eq_some_iff.mp afterTx
      cases endState
      exact .settle checks keep tx (by simp [noPay]) (ih next)
    · rename_i publicRow
      obtain ⟨paid, payment, afterPay⟩ := Option.bind_eq_some_iff.mp afterTx
      obtain ⟨⟨last, _, _⟩, next, endState⟩ := Option.bind_eq_some_iff.mp afterPay
      cases endState
      exact .settle checks keep tx (by simpa only [ite_eq_right publicRow] using payment) (ih next)

/-- Both directions matter: replay cannot fabricate a successful step or
discard one. The inputs here are already decoded, verified batch rows. -/
theorem replay_iff {slots : List (Slot D)} :
    Step dep env s (.settleVerified slots) s' ↔
      ∃ trace rows, replay dep env s slots = some (s', trace, rows) := by
  constructor
  · intro step
    obtain ⟨trace, rows, run, _⟩ := settlement step
    exact ⟨trace, rows, run⟩
  · rintro ⟨trace, rows, run⟩
    unfold replay at run
    split at run
    · rename_i checks
      obtain ⟨enabled, nonempty, count, cap⟩ := checks
      exact .settleVerified enabled nonempty count cap (ledger_settles run)
    · cases run

/-- There is exactly one post-state when the batch succeeds. This includes
the ghost fields, for a fixed initial state, environment and witness list. -/
theorem unique_result {slots : List (Slot D)} {other : State D}
    (first : Step dep env s (.settleVerified slots) s')
    (second : Step dep env s (.settleVerified slots) other) : s' = other := by
  obtain ⟨_, _, a⟩ := replay_iff.mp first
  obtain ⟨_, _, b⟩ := replay_iff.mp second
  exact (Prod.mk.inj (Option.some.inj (a.symm.trans b))).1

/-- The model has no step for a reverted call. No successful prefix is
returned if, for instance, a later static check fails. -/
theorem rejected_iff {slots : List (Slot D)} :
    replay dep env s slots = none ↔ ¬∃ last, Step dep env s (.settleVerified slots) last := by
  constructor
  · rintro failed ⟨last, step⟩
    obtain ⟨_, _, run⟩ := replay_iff.mp step
    rw [failed] at run
    cases run
  · intro noStep
    cases run : replay dep env s slots with
    | none => rfl
    | some result =>
      obtain ⟨last, trace, rows⟩ := result
      exact (noStep ⟨last, replay_iff.mpr ⟨trace, rows, run⟩⟩).elim

/-- A failed static check anywhere rules out the entire call, even if
the row would otherwise be skipped. -/
theorem invalid_slot {slots : List (Slot D)} {sl : Slot D}
    (member : sl ∈ slots) (invalid : ¬SlotChecks dep sl) :
    replay dep env s slots = none := by
  rw [rejected_iff]
  rintro ⟨last, step⟩
  apply invalid
  have allValid {start stop : State D} {xs : List (Slot D)} (done : Settle dep env start xs stop) :
      ∀ x ∈ xs, SlotChecks dep x := by
    induction done with
    | nil => simp
    | skip checked _ _ ih | settle checked _ _ _ _ ih =>
      exact List.forall_mem_cons.mpr ⟨checked, ih⟩
  cases step with
  | settleVerified _ _ _ _ done => exact allValid done sl member

end SealPool.BatchPayout
