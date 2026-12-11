import SealPool.Conservation
import SealPool.IdleBacking
import SealPool.LiveNullifiers
import SealPool.Merkle

/-!
# Direct withdrawal from an idle position

Build the holder's witness with the current leaf path, a fresh dummy and three zero-share
outputs. The contract steps below need no extraction premise. We also prove the witness
satisfies the spend relation for any note in the protocol's share range.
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

def args (env : Env) (to : Addr) : CtxArgs := ⟨to, 0, 0, 0, 0, 0, env.now⟩

def statement (dep : Deployment D) (s : State D) (n : Note D) (k : Nat) (sk rho : D)
    (env : Env) (to : Addr) : TxStmt D :=
  let z := cmOf dep.H n.pre n.asset 0
  { root := currentRoot dep.H s, nf := [noteNullifier dep sk k n, dummyNullifier dep sk rho],
    cmOut := [z, z, z], pubAsset := n.asset, publicOut := n.shares,
    ctx := dep.ctxHash (args env to), scope := dep.scope, refund := false }

variable {dep : Deployment D} {s : State D} {n : Note D} {k : Nat} {sk blind rho : D}

/-- The constructed statement has an actual relation witness. The share bound is part
of the relation, whereas the contract-level exit goal only assumes sufficient shares. -/
theorem valid (env : Env) (to : Addr)
    (opening : n.pre = preOf dep.H (pkOf dep.H sk) blind)
    (leaf : s.leaves[k]? = some (cmOf dep.H n.pre n.asset n.shares))
    (space : s.leaves.length + 3 ≤ MAX_LEAVES) (positive : n.shares ≠ 0)
    (bounded : n.shares < SHARE_BOUND)
    (distinct : dummyNullifier dep sk rho ≠ noteNullifier dep sk k n) :
    RTransact dep.H (statement dep s n k sk rho env to) (witness dep s n k sk blind rho) := by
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
  · simp [statement, witness, realInput, disabled, Input.nf, Input.X, Input.cm, Input.pre,
      Input.nkBlock, noteNullifier, dummyNullifier, opening]
  · intro o ho
    simp [witness] at ho
    subst o
    show 0 < SHARE_BOUND; decide
  · simp [witness, realInput, disabled, statement]
  · simp [statement, Ne.symm distinct]
  · simp [statement, witness, positive]

/-- A fee-free payout appends exactly one payment. If an ETH push fails, the same
amount is added to any previous credits for this recipient. -/
private theorem pay_holder (env : Env) {id amount to relayer : Nat}
    (idle : modeOf id = 0) (supply : amount ≤ s.totalShares id)
    (balance : amount ≤ s.bal (tokenOf id)) (recipient : to ≠ 0) (positive : amount ≠ 0) :
    ∃ s' deferred, payout dep env s id amount to relayer 0 = some s' ∧
      s'.payments = s.payments ++ [⟨tokenOf id, to, amount, deferred⟩] ∧
      (deferred = true ↔ tokenOf id = 0 ∧ env.pushFails to = true) ∧
      (deferred = true → pendingOf s' to = pendingOf s to + amount) ∧
      s'.totalShares id = s.totalShares id - amount ∧ s'.nullifierSpent = s.nullifierSpent := by
  have enough := Nat.not_lt.mpr supply
  simp only [payout, redeem, enough, idle, ite_false, ite_true, Nat.not_lt_zero, false_or,
    Nat.sub_zero, recipient, and_false, pay, positive, balance]
  by_cases failed : tokenOf id = 0 ∧ env.pushFails to = true
  · have eth := failed.1
    rw [eth] at balance
    simp [eth, failed.2, pendingOf]
  · have ok : ¬ (tokenOf id = 0 ∧ (env.pushFails to = true ∨ s.bal 0 < amount)) := by
      rintro ⟨eth, error | low⟩
      · exact failed ⟨eth, error⟩
      · rw [eth] at balance
        omega
    simp [ok, failed]

/-- The same statement and witness used in `valid` commit the current root, mark the
holder's nullifier, reduce the outstanding shares and add the payment. -/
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
  let st := statement dep s n k sk rho env to
  let w := witness dep s n k sk blind rho
  let committed := commit dep.H env.now s
  let used := useRoot dep.H env.now committed st.root
  have settle : ∃ mid, settleTx used st w env.now = some mid := by
    have fits : used.leaves.length + st.cmOut.length ≤ MAX_LEAVES := space
    simp [settleTx, insertLeaves, fits]
  obtain ⟨mid, hm⟩ := settle
  obtain ⟨_, marks, _, log, shares, bal, pending⟩ := settleTx_spec hm
  obtain ⟨paid, deferred, hp, payment, status, credit, burned, spent⟩ :=
    pay_holder (dep := dep) (s := mid) (relayer := relayerOr (args env to).relayer env.sender)
      env idle (by rw [shares]; exact supply) (by rw [bal]; exact balance) recipient positive
  refine ⟨committed, paid, deferred, Step.commitRoot, Step.transact rfl ?_, ?_, status, ?_, ?_, ?_⟩
  · refine ⟨Nat.le_refl _, rfl, rfl, rfl, rfl, Or.inr rfl, by simp [statement], ?_, ?_, ?_, mid, hm, ?_⟩
    · simp [statement, Ne.symm distinct]
    · intro nf member
      simp only [statement, List.mem_cons, List.mem_nil_iff, or_false] at member
      rcases member with rfl | rfl
      · exact fresh
      · exact unused
    · simp [statement, positive]
    · rw [ite_eq_right (show (statement dep s n k sk rho env to).publicOut ≠ 0 from positive)]
      exact hp
  · rw [payment, log]; rfl
  · intro fail
    rw [credit fail]
    unfold pendingOf
    rw [pending]; rfl
  · rw [burned, shares]; rfl
  · rw [spent, marks]
    exact mark_mem _ (by simp [st, statement])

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
  have small : n.asset < 2 ^ 160 := Nat.lt_of_div_eq_zero (by decide) idle
  have balance : n.shares ≤ s.bal (tokenOf n.asset) := by
    have backed := backingIdle dep t s hr n.asset small
    simp only [positionId, Nat.zero_mul, Nat.add_zero] at backed
    rw [tokenOf, Nat.mod_eq_of_lt small]
    omega
  obtain ⟨s₁, s₂, deferred, first, second, effects⟩ :=
    DirectExit.execute (blind := blind) env recipient idle positive supply balance space fresh unused distinct
  exact ⟨_, _, _, s₁, s₂, deferred,
    DirectExit.valid env to opening leaf space positive bounded distinct,
    first, second, .step (.step hr later first) (Nat.le_refl _) second, effects⟩

end SealPool
