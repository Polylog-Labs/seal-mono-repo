import SealPool.State

/-!
# Transitions (contracts/src/SealPool.sol, SPEC §4.1, §6.10, §B.4)

One constructor of `Step` per external function. A call that reverts has no step: the state is
unchanged, which `Reachable` represents by not taking the step. The verifiers are not
modelled: a proof-carrying step is allowed for any statement, as if the verifier accepted it.
Whether a witness exists for an accepted statement is a premise (`Premises.lean`), not a
condition of the step. Each proof-carrying call carries the witness extracted for it as a ghost
argument, which only the ghost fields read.

Adapters (`IntentAdapter`, `RfqAdapter`, `ConvertAdapter`, `DepositAdapter`,
`SealDepositAddress`) are callers: an adapter's transaction is a sequence of these steps with
the adapter as `msg.sender` (`transactForAction` then `deposit`, for example), and a reverted
one is no step at all.

The model is the pool after the owner decisions of 2026-12-07: anyone may submit any proof
(#36: `consolidate` has no submitter gate) and no position has a deposit cap (#37: no
`ETH_TVL_CAP`).
-/

namespace SealPool

variable {D : Type}

/-- What one transaction sees besides the state. -/
structure Env where
  /-- `block.timestamp`. -/
  now : Nat
  /-- `msg.sender`. -/
  sender : Addr
  /-- An ETH push to this payee fails (it reverts or needs more gas): the amount is credited
  for `claim`. -/
  pushFails : Addr → Bool
  /-- Aave's `supply` or `withdraw` fails (liquidity, pause, caps). -/
  aaveFails : Bool

/-- A batch slot's side data (`BatchSlot`). -/
structure BatchSide where
  recipient : Addr
  relayer : Addr
  fee : Nat
  memoHash : Nat
  hint : Nat
  expiry : Nat

/-- The context a batch slot must match: `actionHash = BATCH_TAG` (§B.4). -/
def BatchSide.ctx (m : BatchSide) : CtxArgs :=
  ⟨m.recipient, m.relayer, m.fee, BATCH_TAG, m.memoHash, m.hint, m.expiry⟩

/-- A batch slot: the 76 values the pool reads, the side data, and the ghost witness. -/
structure Slot (D : Type) where
  st : TxStmt D
  side : BatchSide
  w : TxWitness D

/-- The external functions, and the two ways the pool's balances change from outside. -/
inductive Call (D : Type) where
  | registerPosition (token mode : Nat)
  | deposit (token amount : Nat) (pre : D) (mode hint : Nat)
  | commitRoot
  /-- `transact(proof, pv, recipient, relayer, fee, actionHash, memoHash, hint, expiry)`. -/
  | transact (st : TxStmt D) (a : CtxArgs) (w : TxWitness D)
  /-- `transactForAction(proof, pv, relayer, fee, actionHash, memoHash, hint, expiry)`;
  `a.recipient` is ignored (the caller is the recipient). -/
  | transactForAction (st : TxStmt D) (a : CtxArgs) (w : TxWitness D)
  | consolidate (st : ConsStmt D) (relayer memoHash hint expiry : Nat) (w : ConsWitness D)
  /-- `settleVerified(digest, rows, slots)`, called by the batch settlement contract once the
  root proof over the rows verified. -/
  | settleVerified (slots : List (Slot D))
  | claim
  | claimFor (payee : Addr)
  /-- Anyone sends tokens to the pool (a donation, or ETH forced in). -/
  | donate (token amount : Nat)
  /-- Aave interest raises the pool's aToken balance. -/
  | accrue (token amount : Nat)

section
variable [DecidableEq D]

/-- Marks nullifiers spent. -/
def mark (f : D → Bool) (ns : List D) : D → Bool := fun x => f x || decide (x ∈ ns)

/-- `commitRoot()` (§0.4): record the current root if it is new. -/
def commit (H : Hash D) (now : Nat) (s : State D) : State D :=
  { s with rootTime := if s.rootTime (currentRoot H s) = 0
      then upd s.rootTime (currentRoot H s) now else s.rootTime }

/-- A direct proof's root check: a known root is used as is; an unknown one commits the
current root (the call reverts unless they are equal, §4.1). -/
def useRoot (H : Hash D) (now : Nat) (s : State D) (root : D) : State D :=
  { s with rootTime := if s.rootTime root = 0 then (commit H now s).rootTime else s.rootTime }

/-- `_insert` of each commitment, with its ghost opening; `TreeFull` past `MAX_LEAVES`. -/
def insertLeaves (s : State D) (cs : List D) (ns : List (Note D)) : Option (State D) :=
  if s.leaves.length + cs.length ≤ MAX_LEAVES then
    some { s with leaves := s.leaves ++ cs, notes := s.notes ++ ns }
  else none

/-- Marks a transact statement's nullifiers, appends its outputs and records the proof. -/
def settleTx (s : State D) (st : TxStmt D) (w : TxWitness D) (now : Nat) : Option (State D) :=
  (insertLeaves s st.cmOut (w.outs.map fun o => ⟨o.pre, w.asset, o.shares, now⟩)).map fun s =>
    { s with nullifierSpent := mark s.nullifierSpent st.nf, accepted := s.accepted ++ [.tx st w now] }

/-- An Aave position's payout for `shares`: `shares · (A + 1) / (S + V)` (§1.3). -/
def aaveAssets (s : State D) (id shares : Nat) : Nat :=
  shares * (s.aBal (tokenOf id) + 1) / (s.totalShares id + VIRTUAL_SHARES)

/-- Burns `shares` of `id` and withdraws their assets into the pool's token balance
(`_payout`'s first half, `_redeemAave`). `none`: the call reverts. -/
def redeem (dep : Deployment D) (env : Env) (s : State D) (id shares : Nat) :
    Option (State D × Nat) :=
  if s.totalShares id < shares then none
  else
    let s₁ := { s with totalShares := upd s.totalShares id (s.totalShares id - shares) }
    if modeOf id = 0 then some (s₁, shares)
    else if modeOf id = 1 ∧ dep.aaveEnabled = true then
      let t := tokenOf id
      let assets := aaveAssets s id shares
      if assets = 0 ∨ env.aaveFails = true then none
      else some ({ s₁ with aBal := upd s.aBal t (s.aBal t - assets),
                           bal := upd s.bal t (s.bal t + assets) }, assets)
    else none

/-- Pays `amount` of `token` (`_payEth`, `_payToken`, `_batchPay`). A failed ETH push is
credited to `pending`; a failed token transfer reverts. -/
def pay (env : Env) (s : State D) (token payee amount : Nat) : Option (State D) :=
  if amount = 0 then some s
  else if token = 0 ∧ (env.pushFails payee = true ∨ s.bal 0 < amount) then
    some { s with pending := s.pending ++ [(payee, amount)],
                  payments := s.payments ++ [⟨token, payee, amount, true⟩] }
  else if amount ≤ s.bal token then
    some { s with bal := upd s.bal token (s.bal token - amount),
                  payments := s.payments ++ [⟨token, payee, amount, false⟩] }
  else none

/-- `_payout`: burn, then `assets − fee` to the recipient and `fee` to the relayer. -/
def payout (dep : Deployment D) (env : Env) (s : State D)
    (id shares recipient relayer fee : Nat) : Option (State D) :=
  match redeem dep env s id shares with
  | none => none
  | some (s₁, assets) =>
    if assets < fee ∨ (assets - fee ≠ 0 ∧ recipient = 0) then none
    else match pay env s₁ (tokenOf id) recipient (assets - fee) with
      | none => none
      | some s₂ => pay env s₂ (tokenOf id) relayer fee

/-- The relayer a fee goes to: `relayer`, or `msg.sender` when it is 0. -/
def relayerOr (relayer sender : Addr) : Addr := if relayer = 0 then sender else relayer

/-- `_transact` (§4.1) for the recipient `a.recipient`. -/
def TxStep (dep : Deployment D) (env : Env) (s : State D) (st : TxStmt D) (a : CtxArgs)
    (w : TxWitness D) (s' : State D) : Prop :=
  env.now ≤ a.expiry ∧ st.ctx = dep.ctxHash a ∧ st.scope = dep.scope ∧
  st.nf.length = 2 ∧ st.cmOut.length = 3 ∧
  (s.rootTime st.root ≠ 0 ∨ st.root = currentRoot dep.H s) ∧
  (st.refund = true →
    (useRoot dep.H env.now s st.root).rootTime st.root + REFUND_DELAY ≤ env.now) ∧
  st.nf.Nodup ∧ (∀ n ∈ st.nf, s.nullifierSpent n = false) ∧
  (st.publicOut = 0 → st.pubAsset = 0 ∧ a.fee = 0) ∧
  ∃ s₂, settleTx (useRoot dep.H env.now s st.root) st w env.now = some s₂ ∧
    if st.publicOut = 0 then s' = s₂
    else payout dep env s₂ st.pubAsset st.publicOut a.recipient
      (relayerOr a.relayer env.sender) a.fee = some s'

/-- `consolidate` (§6.10). Nothing leaves the pool. -/
def ConsStep (dep : Deployment D) (env : Env) (s : State D) (st : ConsStmt D)
    (relayer memoHash hint expiry : Nat) (w : ConsWitness D) (s' : State D) : Prop :=
  dep.consolidateEnabled = true ∧ env.now ≤ expiry ∧
  st.ctx = dep.ctxHash ⟨0, relayer, 0, 0, memoHash, hint, expiry⟩ ∧ st.scope = dep.scope ∧
  st.nf.length = 8 ∧
  (s.rootTime st.root ≠ 0 ∨ st.root = currentRoot dep.H s) ∧
  st.nf.Nodup ∧ (∀ n ∈ st.nf, s.nullifierSpent n = false) ∧
  (insertLeaves (useRoot dep.H env.now s st.root) [st.cmOut]
      [⟨preOf dep.H (pkOf dep.H w.sk) w.outBlind, w.asset, w.outShares, env.now⟩]).map
    (fun s => { s with nullifierSpent := mark s.nullifierSpent st.nf,
                       accepted := s.accepted ++ [.cons st w env.now] }) = some s'

/-- The reverts of a row (§B.4): functions of the calldata alone, so the relayer checks them
before it admits a slot. A row that fails one reverts the whole batch, skipped or not. -/
def SlotChecks (dep : Deployment D) (sl : Slot D) : Prop :=
  sl.st.ctx = dep.ctxHash sl.side.ctx ∧ sl.st.scope = dep.scope ∧
  sl.st.nf.length = 2 ∧ sl.st.cmOut.length = 3 ∧ sl.st.nf.Nodup ∧
  (sl.st.publicOut = 0 → sl.st.pubAsset = 0 ∧ sl.side.fee = 0) ∧
  (sl.st.publicOut ≠ 0 → modeOf sl.st.pubAsset = 0 ∨
    (modeOf sl.st.pubAsset = 1 ∧ dep.aaveEnabled = true)) ∧
  (modeOf sl.st.pubAsset = 0 → sl.side.fee ≤ sl.st.publicOut) ∧
  (sl.st.publicOut ≠ 0 → sl.side.recipient = 0 →
    modeOf sl.st.pubAsset = 0 ∧ sl.side.fee = sl.st.publicOut) ∧
  (sl.side.fee ≠ 0 → sl.side.relayer ≠ 0)

/-- Expired, spent (by an earlier row of the batch too, whose marks are in `s`), or a refund
too early (`SKIP_EXPIRED`, `SKIP_SPENT`, `SKIP_REFUND_EARLY`). -/
def SlotStale (env : Env) (s : State D) (sl : Slot D) : Prop :=
  sl.side.expiry < env.now ∨ (∃ n ∈ sl.st.nf, s.nullifierSpent n = true) ∨
  (sl.st.refund = true ∧ env.now < s.rootTime sl.st.root + REFUND_DELAY)

/-- `SKIP_AAVE`: an Aave payout that converts to 0 assets, whose fee exceeds its assets, or
that Aave cannot pay. -/
def AaveSkips (dep : Deployment D) (env : Env) (s : State D) (sl : Slot D) : Prop :=
  sl.st.publicOut ≠ 0 ∧ modeOf sl.st.pubAsset = 1 ∧ dep.aaveEnabled = true ∧
  sl.st.publicOut ≤ s.totalShares sl.st.pubAsset ∧
  (aaveAssets s sl.st.pubAsset sl.st.publicOut = 0 ∨
    aaveAssets s sl.st.pubAsset sl.st.publicOut < sl.side.fee ∨ env.aaveFails = true)

/-- Why a row that passes its checks is skipped: chain state that can change after admission.
`SKIP_UNKNOWN_ROOT` (a root this pool never committed, padding's included), then the reasons of
`SlotStale` and `AaveSkips`. -/
def SlotSkips (dep : Deployment D) (env : Env) (s : State D) (sl : Slot D) : Prop :=
  s.rootTime sl.st.root = 0 ∨ SlotStale env s sl ∨ AaveSkips dep env s sl

/-- Whether a row's payout counts toward `BATCH_MAX_AAVE_PAYOUTS`: every Aave payout row of
the batch, skipped or not (the cap is a revert, so it is static). -/
def aaveCount (sl : Slot D) : Nat := if sl.st.publicOut ≠ 0 ∧ modeOf sl.st.pubAsset = 1 then 1 else 0

/-- `settleVerified`'s loop: `Settle s slots s'` processes `slots` in order from `s`. A
skipped row changes nothing and pays nothing (no fee); a settled row is settled as `transact`.
Fees are paid per settled row; the contract sums each run of settled rows with one relayer
and token into one payment. The fee goes to `relayer`, never to the caller: `SlotChecks`
gives `relayer ≠ 0` whenever `fee ≠ 0`. -/
inductive Settle (dep : Deployment D) (env : Env) : State D → List (Slot D) → State D → Prop
  | nil {s} : Settle dep env s [] s
  /-- `BatchSlotSkipped`: nothing read or written. -/
  | skip {s sl rest s'} :
      SlotChecks dep sl → SlotSkips dep env s sl → Settle dep env s rest s' →
      Settle dep env s (sl :: rest) s'
  /-- Settled as `transact`. -/
  | settle {s sl rest s₂ s₃ s'} :
      SlotChecks dep sl → ¬ SlotSkips dep env s sl →
      settleTx s sl.st sl.w env.now = some s₂ →
      (if sl.st.publicOut = 0 then s₃ = s₂
       else payout dep env s₂ sl.st.pubAsset sl.st.publicOut sl.side.recipient
         (relayerOr sl.side.relayer env.sender) sl.side.fee = some s₃) →
      Settle dep env s₃ rest s' →
      Settle dep env s (sl :: rest) s'

/-- Deposit shares: the amount when idle; `amount · (S + V) / (A + 1)` for Aave (§1.3). -/
def depositShares (s : State D) (token amount mode : Nat) : Nat :=
  if mode = 0 then amount
  else amount * (s.totalShares (positionId token mode) + VIRTUAL_SHARES) / (s.aBal token + 1)

/-- A successful claim pays the full credit to its owner and removes just that
owner's entries. The submitter does not enter the accounting. -/
def deliverCredit (s : State D) (payee : Addr) : State D :=
  { s with
    pending := s.pending.filter (·.1 ≠ payee)
    bal := upd s.bal 0 (s.bal 0 - pendingOf s payee)
    payments := s.payments ++ [⟨0, payee, pendingOf s payee, false⟩] }

/-- One successful call. -/
inductive Step (dep : Deployment D) (env : Env) : State D → Call D → State D → Prop
  /-- `registerPosition(token, mode)` (§4.9): manager only, add-only. -/
  | registerPosition {s token mode} :
      env.sender = dep.manager → ValidPosition dep token mode →
      s.registered (positionId token mode) = false → dep.listable token mode = true →
      Step dep env s (.registerPosition token mode)
        { s with registered := upd s.registered (positionId token mode) true }
  /-- `deposit(token, amount, pre, mode, hint)` (§1.3, §1.4, §4.2). The pool computes the note's
  commitment itself, so the ghost opening is exact. No deposit cap. -/
  | deposit {s token amount pre mode hint} :
      amount ≠ 0 → amount ≤ MAX_SHARES → pre ≠ dep.H.zero → ValidPosition dep token mode →
      s.registered (positionId token mode) = true → (mode = 1 → env.aaveFails = false) →
      depositShares s token amount mode ≠ 0 → depositShares s token amount mode ≤ MAX_SHARES →
      s.leaves.length + 1 ≤ MAX_LEAVES →
      Step dep env s (.deposit token amount pre mode hint)
        { s with
          totalShares := upd s.totalShares (positionId token mode)
            (s.totalShares (positionId token mode) + depositShares s token amount mode)
          bal := if mode = 0 then upd s.bal token (s.bal token + amount) else s.bal
          aBal := if mode = 0 then s.aBal else upd s.aBal token (s.aBal token + amount)
          leaves := s.leaves ++
            [cmOf dep.H pre (positionId token mode) (depositShares s token amount mode)]
          notes := s.notes ++
            [⟨pre, positionId token mode, depositShares s token amount mode, env.now⟩] }
  /-- `commitRoot()`: anyone. -/
  | commitRoot {s} : Step dep env s .commitRoot (commit dep.H env.now s)
  /-- `transact`: no action; the recipient is an argument. -/
  | transact {s st a w s'} :
      a.actionHash = 0 → TxStep dep env s st a w s' → Step dep env s (.transact st a w) s'
  /-- `transactForAction`: an action, and the caller (an adapter) is the recipient. -/
  | transactForAction {s st a w s'} :
      a.actionHash ≠ 0 → TxStep dep env s st { a with recipient := env.sender } w s' →
      Step dep env s (.transactForAction st a w) s'
  /-- `consolidate`: anyone may submit. -/
  | consolidate {s st relayer memoHash hint expiry w s'} :
      ConsStep dep env s st relayer memoHash hint expiry w s' →
      Step dep env s (.consolidate st relayer memoHash hint expiry w) s'
  /-- `settleVerified` (§B.4): 1..`BATCH_SLOTS` rows. The caller and the root proof are not
  modelled (the batch settlement contract calls it after verifying); the slots are what the
  pool reads. -/
  | settleVerified {s slots s'} :
      dep.batchEnabled = true → slots ≠ [] → slots.length ≤ BATCH_SLOTS →
      (slots.map aaveCount).sum ≤ BATCH_MAX_AAVE_PAYOUTS → Settle dep env s slots s' →
      Step dep env s (.settleVerified slots) s'
  /-- `claim()`: the caller's whole ETH credit. -/
  | claim {s} :
      pendingOf s env.sender ≠ 0 → env.pushFails env.sender = false →
      pendingOf s env.sender ≤ s.bal 0 →
      Step dep env s .claim (deliverCredit s env.sender)
  /-- Anyone can submit the claim. Only the payee receives the credit. -/
  | claimFor {s payee} :
      pendingOf s payee ≠ 0 → env.pushFails payee = false →
      pendingOf s payee ≤ s.bal 0 →
      Step dep env s (.claimFor payee) (deliverCredit s payee)
  | donate {s token amount} :
      Step dep env s (.donate token amount) { s with bal := upd s.bal token (s.bal token + amount) }
  | accrue {s token amount} :
      Step dep env s (.accrue token amount) { s with aBal := upd s.aBal token (s.aBal token + amount) }

/-- For every submitter and payment outcome, a push has exactly the same
successful transitions as a claim by the payee. -/
theorem claimFor_iff {dep : Deployment D} {env : Env} {s paid : State D} {payee : Addr} :
    Step dep env s (.claimFor payee) paid ↔
      Step dep { env with sender := payee } s .claim paid := by
  constructor
  · intro h
    cases h with
    | claimFor positive accepts covered => exact .claim positive accepts covered
  · intro h
    cases h with
    | claim positive accepts covered => exact .claimFor positive accepts covered

/-- The states a deployment reaches, with the time of the last transaction (time never goes
back). -/
inductive Reachable (dep : Deployment D) : Nat → State D → Prop
  | init : Reachable dep dep.deployTime (initState dep)
  | step {t s env c s'} :
      Reachable dep t s → t ≤ env.now → Step dep env s c s' → Reachable dep env.now s'

end

end SealPool
