import SealPool.AdapterDelivery

/-!
# Private conversion between idle and Aave (§4.11, ConvertAdapter.sol)

convert withdraws the owner's shares to the adapter, measures what arrived and
deposits exactly that for the precommitment the proof names. The adapter is the
pool's caller in both steps and a revert of either reverts both.
-/

namespace SealPool.Convert

open BatchPayout Adapter

set_option linter.unusedSectionVars false

variable {D : Type}

/-- Position.otherMode: flip the idle/Aave bit. -/
def otherMode (id : PosId) : PosId := id ^^^ 2 ^ 160

/-- The token is kept and only the lowest mode bit flips. -/
theorem otherMode_spec (id : PosId) :
    tokenOf (otherMode id) = tokenOf id ∧ modeOf (otherMode id) = modeOf id ^^^ 1 := by
  constructor
  · unfold tokenOf otherMode
    rw [Nat.xor_mod_two_pow, Nat.mod_self, Nat.xor_zero]
  · unfold modeOf otherMode
    rw [← Nat.shiftRight_eq_div_pow, Nat.shiftRight_xor_distrib, Nat.shiftRight_eq_div_pow]
    rfl

structure Request (D : Type) where
  st : TxStmt D
  w : TxWitness D
  relayer : Addr
  fee : Nat
  to : PosId
  pre : D
  memoHash : Nat
  hint : Nat
  expiry : Nat

/-- hash is convertHash with the chain and adapter folded in. -/
def Request.ctx (r : Request D) (adapter : Addr) (hash : PosId → D → Nat) : CtxArgs :=
  ⟨adapter, r.relayer, r.fee, hash r.to r.pre, r.memoHash, r.hint, r.expiry⟩

def Request.token (r : Request D) : Addr := tokenOf r.st.pubAsset

variable [DecidableEq D]

/-- A successful call that converts amount, the measured change in the adapter's balance. -/
structure Run (dep : Deployment D) (env : Env) (adapter : Addr) (hash : PosId → D → Nat)
    (s mid s' : State D) (r : Request D) (amount : Nat) : Prop where
  positive : r.st.publicOut ≠ 0
  other : r.to = otherMode r.st.pubAsset
  feeRule : r.relayer = 0 → r.fee = 0
  withdraw : Step dep { env with sender := adapter } s
    (.transactForAction r.st (r.ctx adapter hash) r.w) mid
  measured : delivered r.token adapter mid = delivered r.token adapter s + amount
  nonzero : amount ≠ 0
  redeposit : Step dep { env with sender := adapter } mid
    (.deposit r.token amount r.pre (modeOf r.to) 0) s'

structure Effects (dep : Deployment D) (env : Env) (adapter : Addr) (hash : PosId → D → Nat)
    (s mid s' : State D) (r : Request D) (amount : Nat) : Prop where
  /-- The proof binds the destination, the precommitment, the relayer and the fee. -/
  bound : r.st.ctx = dep.ctxHash (r.ctx adapter hash)
  /-- The destination holds the same token in the other mode. -/
  sameToken : tokenOf r.to = r.token
  flipped : modeOf r.to = modeOf r.st.pubAsset ^^^ 1
  /-- Everything redeemed is either redeposited or the relayer's fee. -/
  whole : amount + r.fee = Direct.assets s r.st
  /-- The owner's new note follows the proof's own three outputs. -/
  leaves : s'.leaves = s.leaves ++ r.st.cmOut ++
    [cmOf dep.H r.pre r.to (depositShares mid r.token amount (modeOf r.to))]
  note : s'.notes = mid.notes ++
    [⟨r.pre, r.to, depositShares mid r.token amount (modeOf r.to), env.now⟩]
  /-- Into an idle position, one share per unit deposited. -/
  idle : modeOf r.to = 0 → depositShares mid r.token amount (modeOf r.to) = amount
  /-- The pool owes the adapter no ETH credit from this call, so nothing is stranded. -/
  settled : pendingOf s' adapter = pendingOf s adapter
  /-- The pool pays the adapter the amount it redeposits, and the relayer the fee. -/
  payments : ∀ token a, recorded token a s' = recorded token a s +
    credit token a ⟨r.token, adapter, amount⟩ + credit token a ⟨r.token, r.relayer, r.fee⟩

variable {dep : Deployment D} {env : Env} {adapter : Addr} {hash : PosId → D → Nat}
  {s mid s' : State D} {r : Request D} {amount now : Nat}

/-- The adapter accepts ETH from the pool (its receive function), and is not named as
its own relayer. In that excluded case the fee would be redeposited for the owner too. -/
theorem converted (reach : Reachable dep now s) (run : Run dep env adapter hash s mid s' r amount)
    (accepts : env.pushFails adapter = false) (outside : r.relayer ≠ adapter) :
    Effects dep env adapter hash s mid s' r amount := by
  have withdraw := run.withdraw
  cases withdraw with
  | transactForAction _ tx =>
  have e := Direct.effects tx
  have got := received (a := adapter) reach tx accepts
  obtain ⟨tree, notes, _, _, log, pend⟩ := deposited run.redeposit
  obtain ⟨token, mode⟩ := otherMode_spec r.st.pubAsset
  rw [← run.other] at token mode
  have dest : positionId r.token (modeOf r.to) = r.to := by
    unfold Request.token
    rw [← token]
    exact position_split r.to
  rw [dest] at tree notes
  have covered : r.fee ≤ Direct.assets s r.st := e.covered
  have owed : ∀ t a, total t a (Credits.direct { env with sender := adapter } s r.st
      { r.ctx adapter hash with recipient := adapter }) =
      credit t a ⟨r.token, adapter, Direct.assets s r.st - r.fee⟩ +
        credit t a ⟨r.token, r.relayer, r.fee⟩ := by
    intro t a
    by_cases free : r.relayer = 0
    · simp [Credits.direct, run.positive, total, Row.net, Row.charge, Request.ctx, relayerOr, free,
        run.feeRule free, credit, Direct.assets, Request.token]
    · simp [Credits.direct, run.positive, total, Row.net, Row.charge, Request.ctx, relayerOr, free,
        credit, Direct.assets, Request.token]
      rfl
  have net : amount = Direct.assets s r.st - r.fee := by
    have h := got r.token
    rw [run.measured, owed] at h
    simp [credit, outside] at h
    exact h
  refine ⟨e.context, token, mode, by omega, ?_, notes, ?_, ?_, ?_⟩
  · rw [tree, e.leaves]
  · intro idle
    simp [depositShares, idle]
  · have eth := e.eth adapter
    have sent := got 0
    rw [delivered_eth, delivered_eth] at sent
    unfold Credits.accounted at eth
    have same : pendingOf s' adapter = pendingOf mid adapter := by
      rw [pendingOf, pendingOf, pend]
    rw [same]
    omega
  · intro t a
    have same : recorded t a s' = recorded t a mid := by rw [recorded, recorded, log]
    rw [same, e.payments]
    have h := owed t a
    rw [← net] at h
    rw [Nat.add_assoc, ← h]

end SealPool.Convert
