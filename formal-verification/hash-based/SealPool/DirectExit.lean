import SealPool.Conservation
import SealPool.IdleBacking
import SealPool.LiveNullifiers
import SealPool.Merkle

/-!
# Direct withdrawal from an idle or Aave position

Build the holder's witness with the current leaf path, a fresh dummy and three zero-share
outputs. The contract steps below need no extraction premise. We also prove the witness
satisfies the spend relation for any note in the protocol's share range.
An Aave withdrawal additionally needs a nonzero redemption and a working reserve.
A failed ETH push adds the full asset amount to the holder's credit in either mode.
-/

namespace SealPool

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D]

namespace DirectExit

private def realInput (H : Hash D) (leaves : List D) (k : Nat) (sk blind : D) (amount : Nat) :
    Input D := ⟨sk, false, false, blind, H.zero, H.zero, amount, k, pathOf H leaves k, H.zero⟩

private def disabled (H : Hash D) (sk rho : D) : Input D :=
  ⟨sk, true, false, H.zero, H.zero, H.zero, 0, 0, [], rho⟩

def witness (dep : Deployment D) (s : State D) (n : Note D) (k : Nat) (sk blind rho : D) :
    TxWitness D :=
  ⟨n.asset, [realInput dep.H s.leaves k sk blind n.shares, disabled dep.H sk rho],
    [⟨n.pre, 0⟩, ⟨n.pre, 0⟩, ⟨n.pre, 0⟩]⟩

/-- A fixed inclusive deadline, independent of the block that includes the withdrawal. -/
def argsUntil (expiry : Nat) (to : Addr) : CtxArgs := ⟨to, 0, 0, 0, 0, 0, expiry⟩

def args (env : Env) (to : Addr) : CtxArgs := argsUntil env.now to

def statementUntil (dep : Deployment D) (s : State D) (n : Note D) (k : Nat) (sk rho : D)
    (expiry : Nat) (to : Addr) : TxStmt D :=
  let z := cmOf dep.H n.pre n.asset 0
  { root := currentRoot dep.H s, nf := [noteNullifier dep sk k n, dummyNullifier dep sk rho],
    cmOut := [z, z, z], pubAsset := n.asset, publicOut := n.shares,
    ctx := dep.ctxHash (argsUntil expiry to), scope := dep.scope, refund := false }

def statement (dep : Deployment D) (s : State D) (n : Note D) (k : Nat) (sk rho : D)
    (env : Env) (to : Addr) : TxStmt D :=
  statementUntil dep s n k sk rho env.now to

variable {dep : Deployment D} {s : State D} {n : Note D} {k : Nat} {sk blind rho : D}

/-- The constructed statement has an actual relation witness. The share bound is part
of the relation, whereas the contract-level exit goal only assumes sufficient shares. -/
theorem validUntil (expiry : Nat) (to : Addr)
    (opening : n.pre = preOf dep.H (pkOf dep.H sk) blind)
    (leaf : s.leaves[k]? = some (cmOf dep.H n.pre n.asset n.shares))
    (space : s.leaves.length + 3 ≤ MAX_LEAVES) (positive : n.shares ≠ 0)
    (bounded : n.shares < SHARE_BOUND)
    (distinct : dummyNullifier dep sk rho ≠ noteNullifier dep sk k n) :
    RTransact dep.H (statementUntil dep s n k sk rho expiry to) (witness dep s n k sk blind rho) := by
  have present : k < s.leaves.length := by
    apply Nat.lt_of_not_le
    intro h
    rw [List.getElem?_eq_none h] at leaf
    cases leaf
  have range : k < 2 ^ TREE_DEPTH := by
    unfold TREE_DEPTH
    unfold MAX_LEAVES at space
    omega
  have path := member_pathOf dep.H s.leaves k range
  rw [List.getD_eq_getElem?_getD, leaf, Option.getD_some, opening] at path
  refine ⟨rfl, rfl, ?_, ?_, rfl, ?_, bounded, ?_, ?_, ?_⟩
  · intro i hi
    simp only [witness, List.mem_cons, List.mem_nil_iff, or_false] at hi
    rcases hi with rfl | rfl
    · exact ⟨by simp [realInput], by simp [realInput], path, bounded⟩
    · exact ⟨by simp [disabled], by simp [disabled], rfl, by show 0 < SHARE_BOUND; decide⟩
  · simp [statementUntil, witness, realInput, disabled, Input.nf, Input.X, Input.cm, Input.pre,
      Input.nkBlock, noteNullifier, dummyNullifier, opening]
  · intro o ho
    simp [witness] at ho
    subst o
    show 0 < SHARE_BOUND; decide
  · simp [witness, realInput, disabled, statementUntil]
  · simp [statementUntil, Ne.symm distinct]
  · simp [statementUntil, witness, positive]

/-- The same-block case used by the existing direct withdrawal theorems. -/
theorem valid (env : Env) (to : Addr)
    (opening : n.pre = preOf dep.H (pkOf dep.H sk) blind)
    (leaf : s.leaves[k]? = some (cmOf dep.H n.pre n.asset n.shares))
    (space : s.leaves.length + 3 ≤ MAX_LEAVES) (positive : n.shares ≠ 0)
    (bounded : n.shares < SHARE_BOUND)
    (distinct : dummyNullifier dep sk rho ≠ noteNullifier dep sk k n) :
    RTransact dep.H (statement dep s n k sk rho env to) (witness dep s n k sk blind rho) :=
  validUntil env.now to opening leaf space positive bounded distinct

/-- After the deadline there is no successful direct transition, even if the
holder's original proof is still valid for the recorded root. -/
theorem expired {env : Env} {expiry : Nat} {to : Addr} {st : TxStmt D} {w : TxWitness D}
    (late : expiry < env.now) (paid : State D) :
    ¬ Step dep env s (.transact st (argsUntil expiry to) w) paid := by
  intro step
  cases step with
  | transact _ tx => exact (Nat.not_le_of_gt late) tx.1

/-- Pay the amount already redeemed. If an ETH push fails, add the whole
payment to any previous credits for this recipient. -/
private theorem pay_holder (env : Env) {token amount to : Nat}
    (balance : amount ≤ s.bal token) (positive : amount ≠ 0) :
    ∃ s' deferred, pay env s token to amount = some s' ∧
      s'.payments = s.payments ++ [⟨token, to, amount, deferred⟩] ∧
      (deferred = true ↔ token = 0 ∧ env.pushFails to = true) ∧
      (deferred = true → pendingOf s' to = pendingOf s to + amount) ∧
      s'.totalShares = s.totalShares ∧ s'.nullifierSpent = s.nullifierSpent ∧
      s'.aBal = s.aBal := by
  simp only [pay, positive, balance, ite_false, ite_true]
  by_cases failed : token = 0 ∧ env.pushFails to = true
  · simp [failed.1, failed.2, pendingOf]
  · have ok : ¬ (token = 0 ∧ (env.pushFails to = true ∨ s.bal 0 < amount)) := by
      rintro ⟨eth, error | low⟩
      · exact failed ⟨eth, error⟩
      · rw [eth] at balance
        omega
    simp [ok, failed]

/-- The two ways the pool can fund a holder's payment. The quote is computed on
the state before the note is spent. -/
def Funded (dep : Deployment D) (env : Env) (s : State D) (n : Note D)
    (assets : Nat) : Prop :=
  (modeOf n.asset = 0 ∧ assets = n.shares ∧ assets ≤ s.bal (tokenOf n.asset)) ∨
  (modeOf n.asset = 1 ∧ dep.aaveEnabled = true ∧ env.aaveFails = false ∧
    assets = aaveAssets s n.asset n.shares)

/-- Settle the fixed statement from `source` using the balances and reserve
price at inclusion. This is the contract transition. The separate witness proof
needs the opening, the source leaf and the share bound. -/
theorem executeAt (env : Env) (source : State D) {expiry : Nat}
    (timely : env.now ≤ expiry)
    (root : s.rootTime (currentRoot dep.H source) ≠ 0 ∨
      currentRoot dep.H source = currentRoot dep.H s)
    {to : Addr} (recipient : to ≠ 0)
    {assets : Nat} (funded : Funded dep env s n assets) (nonzero : assets ≠ 0)
    (positive : n.shares ≠ 0) (supply : n.shares ≤ s.totalShares n.asset)
    (space : s.leaves.length + 3 ≤ MAX_LEAVES)
    (fresh : s.nullifierSpent (noteNullifier dep sk k n) = false)
    (unused : s.nullifierSpent (dummyNullifier dep sk rho) = false)
    (distinct : dummyNullifier dep sk rho ≠ noteNullifier dep sk k n) :
    ∃ s₂ deferred,
      Step dep env s (.transact (statementUntil dep source n k sk rho expiry to) (argsUntil expiry to)
        (witness dep source n k sk blind rho)) s₂ ∧
      s₂.payments = s.payments ++ [⟨tokenOf n.asset, to, assets, deferred⟩] ∧
      (deferred = true ↔ tokenOf n.asset = 0 ∧ env.pushFails to = true) ∧
      (deferred = true → pendingOf s₂ to = pendingOf s to + assets) ∧
      s₂.totalShares n.asset = s.totalShares n.asset - n.shares ∧
      s₂.nullifierSpent = mark s.nullifierSpent
        [noteNullifier dep sk k n, dummyNullifier dep sk rho] ∧
      (modeOf n.asset = 1 → s₂.aBal (tokenOf n.asset) + assets = s.aBal (tokenOf n.asset)) := by
  let st := statementUntil dep source n k sk rho expiry to
  let w := witness dep source n k sk blind rho
  let used := useRoot dep.H env.now s st.root
  have fits : used.leaves.length + st.cmOut.length ≤ MAX_LEAVES := space
  have settle : ∃ mid, settleTx used st w env.now = some mid := by
    simp [settleTx, insertLeaves, fits]
  obtain ⟨mid, hm⟩ := settle
  obtain ⟨_, marks, _, log, shares, bal, pending⟩ := settleTx_spec hm

  have reserve : mid.aBal = s.aBal := by
    simp [settleTx, insertLeaves, fits] at hm
    subst mid
    rfl
  have enough : ¬ mid.totalShares n.asset < n.shares := by
    rw [shares]
    exact Nat.not_lt.mpr supply
  have ready : ∃ r, redeem dep env mid n.asset n.shares = some (r, assets) ∧
      assets ≤ r.bal (tokenOf n.asset) ∧
      (modeOf n.asset = 1 → r.aBal (tokenOf n.asset) + assets = s.aBal (tokenOf n.asset)) := by
    rcases funded with ⟨idle, rfl, balance⟩ | ⟨aave, enabled, liquid, rfl⟩
    · have covered : n.shares ≤ mid.bal (tokenOf n.asset) := by rw [bal]; exact balance
      simp [redeem, enough, idle, covered]
    · have price : aaveAssets mid n.asset n.shares = aaveAssets s n.asset n.shares := by
        unfold aaveAssets
        rw [shares, reserve]
        rfl
      have covered := backingAave dep s n.asset n.shares supply
      simp [redeem, enough, aave, enabled, liquid, price, nonzero, reserve,
        Nat.sub_add_cancel covered]
  obtain ⟨r, redeemed, balance, debit⟩ := ready
  obtain ⟨book, recorded, credits, _, debited, _⟩ := redeem_spec redeemed
  obtain ⟨paid, deferred, hp, payment, status, credit, burned, spent, remaining⟩ :=
    pay_holder (to := to) env balance nonzero
  refine ⟨paid, deferred, Step.transact rfl ?_, ?_, status,
    ?_, ?_, ?_, ?_⟩
  · refine ⟨timely, rfl, rfl, rfl, rfl, root, by simp [statementUntil], ?_, ?_, ?_, mid, hm, ?_⟩
    · simp [statementUntil, Ne.symm distinct]
    · intro nf member
      simp only [statementUntil, List.mem_cons, List.mem_nil_iff, or_false] at member
      rcases member with rfl | rfl
      · exact fresh
      · exact unused
    · simp [statementUntil, positive]
    · rw [ite_eq_right (show (statementUntil dep source n k sk rho expiry to).publicOut ≠ 0 from positive)]
      change payout dep env mid n.asset n.shares to _ 0 = some paid
      simp only [payout, redeemed, Nat.not_lt_zero, false_or, Nat.sub_zero, recipient, and_false,
        ite_false, hp]
      simp [pay]
  · rw [payment, recorded, log]; rfl
  · intro fail
    rw [credit fail]
    unfold pendingOf
    rw [credits, pending]; rfl
  · rw [burned, debited, upd_same, shares]; rfl
  · rw [spent, book.spent, marks]; rfl
  · rw [remaining]
    exact debit

/-- Committing a root and settling the proof leave the redemption quote unchanged.
Burn shares, then pay the holder in assets. -/
private theorem executeFunded (env : Env) {to : Addr} (recipient : to ≠ 0)
    {assets : Nat} (funded : Funded dep env s n assets) (nonzero : assets ≠ 0)
    (positive : n.shares ≠ 0) (supply : n.shares ≤ s.totalShares n.asset)
    (space : s.leaves.length + 3 ≤ MAX_LEAVES)
    (fresh : s.nullifierSpent (noteNullifier dep sk k n) = false)
    (unused : s.nullifierSpent (dummyNullifier dep sk rho) = false)
    (distinct : dummyNullifier dep sk rho ≠ noteNullifier dep sk k n) :
    ∃ s₁ s₂ deferred, Step dep env s .commitRoot s₁ ∧
      Step dep env s₁ (.transact (statement dep s n k sk rho env to) (args env to)
        (witness dep s n k sk blind rho)) s₂ ∧
      s₂.payments = s.payments ++ [⟨tokenOf n.asset, to, assets, deferred⟩] ∧
      (deferred = true ↔ tokenOf n.asset = 0 ∧ env.pushFails to = true) ∧
      (deferred = true → pendingOf s₂ to = pendingOf s to + assets) ∧
      s₂.totalShares n.asset = s.totalShares n.asset - n.shares ∧
      s₂.nullifierSpent (noteNullifier dep sk k n) = true ∧
      (modeOf n.asset = 1 → s₂.aBal (tokenOf n.asset) + assets = s.aBal (tokenOf n.asset)) := by
  obtain ⟨paid, deferred, tx, pay, status, credits, burn, marks, reserve⟩ :=
    executeAt (s := commit dep.H env.now s) (blind := blind) env s (Nat.le_refl _)
      (Or.inr rfl) recipient funded nonzero positive supply space fresh unused distinct
  refine ⟨_, paid, deferred, Step.commitRoot, tx, pay, status, credits, burn, ?_, reserve⟩
  rw [marks]
  exact mark_mem _ (by simp)

/-- Idle backing covers the note's full balance at the state of inclusion. -/
theorem idleBalance {t : Nat} (hr : Reachable dep t s) (idle : modeOf n.asset = 0)
    (supply : n.shares ≤ s.totalShares n.asset) : n.shares ≤ s.bal (tokenOf n.asset) := by
  have small : n.asset < 2 ^ 160 := Nat.lt_of_div_eq_zero (by decide) idle
  have backed := backingIdle dep t s hr n.asset small
  simp only [positionId, Nat.zero_mul, Nat.add_zero] at backed
  rw [tokenOf, Nat.mod_eq_of_lt small]
  omega

/-- For an idle note, every burned share pays one asset unit. -/
theorem execute (env : Env) {to : Addr} (recipient : to ≠ 0)
    (idle : modeOf n.asset = 0) (positive : n.shares ≠ 0)
    (supply : n.shares ≤ s.totalShares n.asset) (balance : n.shares ≤ s.bal (tokenOf n.asset))
    (space : s.leaves.length + 3 ≤ MAX_LEAVES)
    (fresh : s.nullifierSpent (noteNullifier dep sk k n) = false)
    (unused : s.nullifierSpent (dummyNullifier dep sk rho) = false)
    (distinct : dummyNullifier dep sk rho ≠ noteNullifier dep sk k n) :
    ∃ s₁ s₂ deferred, Step dep env s .commitRoot s₁ ∧
      Step dep env s₁ (.transact (statement dep s n k sk rho env to) (args env to)
        (witness dep s n k sk blind rho)) s₂ ∧
      s₂.payments = s.payments ++ [⟨tokenOf n.asset, to, n.shares, deferred⟩] ∧
      (deferred = true ↔ tokenOf n.asset = 0 ∧ env.pushFails to = true) ∧
      (deferred = true → pendingOf s₂ to = pendingOf s to + n.shares) ∧
      s₂.totalShares n.asset = s.totalShares n.asset - n.shares ∧
      s₂.nullifierSpent (noteNullifier dep sk k n) = true := by
  obtain ⟨first, last, deferred, committed, tx, log, status, credit, burned, spent, _⟩ :=
    executeFunded (blind := blind) env recipient (Or.inl ⟨idle, rfl, balance⟩) positive
      positive supply space fresh unused distinct
  exact ⟨first, last, deferred, committed, tx, log, status, credit, burned, spent⟩

end DirectExit

/-- **Goal 5.** No manager, third-party sender or relayer is needed for these steps. -/
theorem exitLive (dep : Deployment D) : Goal_exitLive dep := by
  intro t s _ k n sk blind rho _ _ _ idle positive supply balance space fresh unused distinct
    env _ to recipient
  obtain ⟨s₁, s₂, deferred, commit, tx, payments, _⟩ :=
    DirectExit.execute (blind := blind) env recipient idle positive supply balance space fresh unused distinct
  refine ⟨_, _, _, commit, tx, ⟨tokenOf n.asset, to, n.shares, deferred⟩, ?_, rfl, rfl⟩
  simp [payments]

/-- A live ordinary note, its opening and the usual hash and extraction premises give
the Merkle leaf, share range, supply, backing and freshness of its real nullifier.
The holder still needs room for three leaves and a fresh, distinct dummy. -/
theorem directWithdrawal {dep : Deployment D} {s : State D} {t k : Nat} {n : Note D}
    {sk blind rho : D} {to : Addr} (hr : Reachable dep t s)
    (he : Extracted dep s) (hh : HashPremises dep s)
    (note : s.notes[k]? = some n) (live : k ∉ consumed s)
    (opening : n.pre = preOf dep.H (pkOf dep.H sk) blind)
    (collision : CollisionFreeOn dep.H (fun b => Observed dep s b ∨ b = .nk sk k dep.scope ∨
      b = .node (cmOf dep.H n.pre n.asset n.shares) (dep.H.out (.nk sk k dep.scope))))
    (idle : modeOf n.asset = 0) (positive : n.shares ≠ 0)
    (space : s.leaves.length + 3 ≤ MAX_LEAVES)
    (unused : s.nullifierSpent (dummyNullifier dep sk rho) = false)
    (distinct : dummyNullifier dep sk rho ≠ noteNullifier dep sk k n)
    (env : Env) (later : t ≤ env.now) (recipient : to ≠ 0) :
    ∃ st a w s₁ s₂ deferred, RTransact dep.H st w ∧
      Step dep env s .commitRoot s₁ ∧ Step dep env s₁ (.transact st a w) s₂ ∧
      Reachable dep env.now s₂ ∧
      s₂.payments = s.payments ++ [⟨tokenOf n.asset, to, n.shares, deferred⟩] ∧
      (deferred = true ↔ tokenOf n.asset = 0 ∧ env.pushFails to = true) ∧
      (deferred = true → pendingOf s₂ to = pendingOf s to + n.shares) ∧
      s₂.totalShares n.asset = s.totalShares n.asset - n.shares ∧
      s₂.nullifierSpent (noteNullifier dep sk k n) = true := by
  have history := History.reachable hr he
  have leaf : s.leaves[k]? = some (cmOf dep.H n.pre n.asset n.shares) := by
    rw [history.leaves, SpendBinding.leaves, List.getElem?_map, note]
    rfl
  have bounded := (history.bounded n (List.mem_of_getElem? note)).1
  have supply := liveNoteCovered hr he hh note live
  have fresh := exitUnspent dep t s hr he hh k n sk blind note live opening collision
  have balance := DirectExit.idleBalance hr idle supply
  obtain ⟨s₁, s₂, deferred, first, second, effects⟩ :=
    DirectExit.execute (blind := blind) env recipient idle positive supply balance space fresh unused distinct
  exact ⟨_, _, _, s₁, s₂, deferred,
    DirectExit.valid env to opening leaf space positive bounded distinct,
    first, second, .step (.step hr later first) (Nat.le_refl _) second, effects⟩

/-- A holder can withdraw a live Aave note into exactly the quoted assets, including
when a failed ETH push defers delivery. In the same step the pool burns the note's
shares and debits the quoted asset amount from the reserve. This requires a liquid
reserve and a nonzero quote. The holder can submit the transaction directly. -/
theorem directAaveWithdrawal {dep : Deployment D} {s : State D} {t k : Nat} {n : Note D}
    {sk blind rho : D} {to : Addr} (hr : Reachable dep t s)
    (he : Extracted dep s) (hh : HashPremises dep s)
    (note : s.notes[k]? = some n) (live : k ∉ consumed s)
    (opening : n.pre = preOf dep.H (pkOf dep.H sk) blind)
    (collision : CollisionFreeOn dep.H (fun b => Observed dep s b ∨ b = .nk sk k dep.scope ∨
      b = .node (cmOf dep.H n.pre n.asset n.shares) (dep.H.out (.nk sk k dep.scope))))
    (aave : modeOf n.asset = 1) (enabled : dep.aaveEnabled = true)
    (nonzero : aaveAssets s n.asset n.shares ≠ 0)
    (space : s.leaves.length + 3 ≤ MAX_LEAVES)
    (unused : s.nullifierSpent (dummyNullifier dep sk rho) = false)
    (distinct : dummyNullifier dep sk rho ≠ noteNullifier dep sk k n)
    (env : Env) (later : t ≤ env.now) (liquid : env.aaveFails = false) (recipient : to ≠ 0) :
    let assets := aaveAssets s n.asset n.shares
    ∃ st a w s₁ s₂ deferred, RTransact dep.H st w ∧
      Step dep env s .commitRoot s₁ ∧ Step dep env s₁ (.transact st a w) s₂ ∧
      Reachable dep env.now s₂ ∧
      s₂.payments = s.payments ++ [⟨tokenOf n.asset, to, assets, deferred⟩] ∧
      (deferred = true ↔ tokenOf n.asset = 0 ∧ env.pushFails to = true) ∧
      (deferred = true → pendingOf s₂ to = pendingOf s to + assets) ∧
      s₂.totalShares n.asset = s.totalShares n.asset - n.shares ∧
      s₂.nullifierSpent (noteNullifier dep sk k n) = true ∧
      s₂.aBal (tokenOf n.asset) + assets = s.aBal (tokenOf n.asset) := by
  have history := History.reachable hr he
  have leaf : s.leaves[k]? = some (cmOf dep.H n.pre n.asset n.shares) := by
    rw [history.leaves, SpendBinding.leaves, List.getElem?_map, note]
    rfl
  have bounded := (history.bounded n (List.mem_of_getElem? note)).1
  have supply := liveNoteCovered hr he hh note live
  have fresh := exitUnspent dep t s hr he hh k n sk blind note live opening collision
  have positive : n.shares ≠ 0 := by
    intro zero
    exact nonzero (by simp [aaveAssets, zero])
  obtain ⟨first, last, deferred, commit, tx, payment, status, credit, burned, spent, reserve⟩ :=
    DirectExit.executeFunded (blind := blind) env recipient (Or.inr ⟨aave, enabled, liquid, rfl⟩)
      nonzero positive supply space fresh unused distinct
  exact ⟨_, _, _, first, last, deferred,
    DirectExit.valid env to opening leaf space positive bounded distinct,
    commit, tx, .step (.step hr later commit) (Nat.le_refl _) tx, payment, status, credit,
    burned, spent, reserve aave⟩

end SealPool
