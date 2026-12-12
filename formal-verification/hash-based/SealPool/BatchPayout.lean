import SealPool.Proved

/-!
# Batch payout amounts (§B.4)

The custody model pays a fee at each settled row. The loop in `SealPool.settleVerified`
keeps one running fee, flushes it on a change of token or relayer, and flushes once
more at the end. Compare amounts owed to each (token, payee) pair. This counts a
deferred ETH credit at its face value. It does not identify transfer order, the
number of external calls, or whether a particular ETH push succeeds.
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
  deriving DecidableEq, Repr

def Row.net (r : Row) : Transfer := ⟨r.token, r.recipient, r.assets - r.fee⟩
def Row.charge (r : Row) : Transfer := ⟨r.token, r.relayer, r.fee⟩

/-- The model's two payments per payout row. -/
def individual (rows : List Row) : List Transfer :=
  rows.flatMap fun r => [r.net, r.charge]

/-- The contract's payment schedule. In particular, a zero fee does not split a run. -/
def grouped (due : Transfer) : List Row → List Transfer
  | [] => [due]
  | r :: rs => r.net ::
    (if r.fee = 0 then grouped due rs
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

private theorem recorded_pay {token payee amount : Nat}
    (paid : pay env s token payee amount = some s') (t a : Addr) :
    recorded t a s' = recorded t a s + credit t a ⟨token, payee, amount⟩ := by
  rcases (pay_spec paid).2.2 with ⟨rfl, rfl⟩ | ⟨_, h⟩
  · simp [credit]
  · simp [recorded, total, h]

/-- The price at the moment the row redeems its shares. -/
def row (s : State D) (sl : Slot D) : Row :=
  let id := sl.st.pubAsset
  let assets := if modeOf id = 0 then sl.st.publicOut else aaveAssets s id sl.st.publicOut
  ⟨tokenOf id, sl.side.recipient, sl.side.relayer, assets, sl.side.fee⟩

open Classical in
/-- Read the ordered payout rows of a successful settlement using its original
skipping, insertion and payout rules. An earlier row can change which rows are
skipped and the quote for a later Aave redemption. -/
noncomputable def ledger (dep : Deployment D) (env : Env) (s : State D) :
    List (Slot D) → Option (List Row)
  | [] => some []
  | sl :: rest =>
    if SlotSkips dep env s sl then ledger dep env s rest
    else do
      let mid ← settleTx s sl.st sl.w env.now
      if sl.st.publicOut = 0 then ledger dep env mid rest
      else
        let paid ← payout dep env mid sl.st.pubAsset sl.st.publicOut sl.side.recipient
          (relayerOr sl.side.relayer env.sender) sl.side.fee
        return row mid sl :: (← ledger dep env paid rest)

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

private theorem accounts {slots : List (Slot D)} (settled : Settle dep env s slots s') :
    ∃ rows, ledger dep env s slots = some rows ∧ rows.length ≤ slots.length ∧
      (∀ r ∈ rows, r.funded) ∧
      ∀ t a, recorded t a s' = recorded t a s + total t a (individual rows) := by
  induction settled with
  | nil => exact ⟨[], rfl, Nat.le_refl _, by simp, by simp [individual, total]⟩
  | skip _ skipped _ ih =>
    obtain ⟨rows, plan, bound, valid, sum⟩ := ih
    exact ⟨rows, by rw [ledger, ite_eq_left skipped, plan], Nat.le.step bound, valid, sum⟩
  | @settle s sl rest mid paid last checked active tx pay _ ih =>
    obtain ⟨rows, plan, bound, valid, sum⟩ := ih
    obtain ⟨_, _, _, log, _⟩ := settleTx_spec tx
    split at pay
    · rename_i privateRow
      subst paid
      refine ⟨rows, ?_, Nat.le.step bound, valid, ?_⟩
      · simp [ledger, active, tx, privateRow, plan]
      · intro t a
        rw [sum, recorded_eq log]
    · rename_i publicRow
      obtain ⟨funded, fees⟩ := one_row checked pay
      refine ⟨row mid sl :: rows, ?_, Nat.succ_le_succ bound, ?_, ?_⟩
      · simp [ledger, active, tx, publicRow, pay, plan]
      · intro r member
        rcases List.mem_cons.1 member with rfl | h
        · exact funded
        · exact valid r h
      · intro t a
        have entries : individual (row mid sl :: rows) =
            (row mid sl).net :: (row mid sl).charge :: individual rows := by simp [individual]
        rw [sum, fees, recorded_eq log, entries, cons, cons]
        omega

/-- For every successful batch step, the ledger has at most one payout row per
slot. Every row covers its fee. Summing the grouped transfers gives exactly the
increase in model payments for each token and payee, including ETH credits. -/
theorem settlement {slots : List (Slot D)} (step : Step dep env s (.settleVerified slots) s') :
    ∃ rows, ledger dep env s slots = some rows ∧ rows.length ≤ slots.length ∧
      (∀ r ∈ rows, r.funded) ∧
      ∀ t a, recorded t a s' = recorded t a s + total t a (grouped empty rows) := by
  cases step with
  | settleVerified _ _ _ _ done =>
    obtain ⟨rows, plan, bound, valid, sum⟩ := accounts done
    exact ⟨rows, plan, bound, valid, fun t a => by rw [grouped_total, sum]⟩

end SealPool.BatchPayout
