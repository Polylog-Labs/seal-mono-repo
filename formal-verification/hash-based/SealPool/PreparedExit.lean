import SealPool.DirectExit
import SealPool.AaveStability

/-!
# Withdrawing against a previously committed root

A holder fixes the statement and witness at a particular root. Between that commitment and
inclusion, other calls may extend the tree or change the reserve. The root, its timestamp
and the old note index are preserved by every successful step. The payment uses the price
at inclusion. The theorem still requires an unconsumed note, an unused dummy, space for
three outputs, an unexpired request and a working reserve for Aave.
-/

namespace SealPool

variable {D : Type} [DecidableEq D] {dep : Deployment D}
  {source s : State D} {first : Env} {t u : Nat}

/-- A root commitment followed by any finite sequence of successful calls.
The clocks of the later calls may coincide, but never go backwards. -/
inductive AfterCommit (dep : Deployment D) (source : State D) (first : Env) :
    Nat → State D → Prop
  | start : AfterCommit dep source first first.now (commit dep.H first.now source)
  | step {t s env c s'} : AfterCommit dep source first t s → t ≤ env.now →
      Step dep env s c s' → AfterCommit dep source first env.now s'

namespace AfterCommit

theorem reachable (run : AfterCommit dep source first u s) (hr : Reachable dep t source)
    (later : t ≤ first.now) : Reachable dep u s := by
  induction run with
  | start => exact .step hr later .commitRoot
  | step _ time action ih => exact .step ih time action

theorem extension (run : AfterCommit dep source first u s) :
    History.Extension (commit dep.H first.now source) s := by
  induction run with
  | start => exact ⟨List.prefix_refl _, List.prefix_refl _, List.prefix_refl _, fun _ _ => rfl⟩
  | step _ _ action ih => exact ih.trans (History.extension action)

/-- Later root commitments cannot restart a clock, even if the same root recurs. -/
theorem timestamp (run : AfterCommit dep source first u s) (time : first.now ≠ 0) :
    let r := currentRoot dep.H source
    s.rootTime r = (commit dep.H first.now source).rootTime r ∧ s.rootTime r ≠ 0 := by
  have known := commit_known dep.H source time
  have same := run.extension.times _ known
  exact ⟨same, fun h => known (same.symm.trans h)⟩

theorem noteAt (run : AfterCommit dep source first u s) {k : Nat} {n : Note D}
    (note : source.notes[k]? = some n) : s.notes[k]? = some n := by
  have prior : source.notes <+: s.notes := run.extension.notes
  obtain ⟨more, eq⟩ := prior
  obtain ⟨present, _⟩ := List.getElem?_eq_some_iff.mp note
  rw [← eq, List.getElem?_append_left present]
  exact note

/-- A holder can keep the integer quote from preparation as a lower bound
even as other users enter or leave the reserve. -/
theorem quote (run : AfterCommit dep source first u s) {id shares : Nat}
    (aave : modeOf id = 1) : aaveAssets source id shares ≤ aaveAssets s id shares := by
  induction run with
  | start => exact Nat.le_refl _
  | step _ _ h ih => exact Nat.le_trans ih (AaveRate.step aave h)

/-- The holder can check the nonzero-quote condition of `preparedWithdrawal`
before waiting for inclusion. Liquidity still has to be available at execution. -/
theorem positive (run : AfterCommit dep source first u s) {id shares : Nat}
    (aave : modeOf id = 1) (priced : aaveAssets source id shares ≠ 0) :
    aaveAssets s id shares ≠ 0 :=
  Nat.ne_of_gt (Nat.lt_of_lt_of_le (Nat.pos_of_ne_zero priced) (run.quote aave))

end AfterCommit

/-- The proof inputs below refer only to the state at preparation, the holder's opening,
the dummy, the deadline and the recipient. The inclusion state determines availability
and the amount redeemed, bounded below by the Aave quote at preparation.
No new path, witness or root commitment is needed. -/
theorem preparedWithdrawal {k expiry : Nat} {n : Note D} {sk blind rho : D} {to : Addr}
    (hr : Reachable dep t source) (start : t ≤ first.now) (time : first.now ≠ 0)
    (run : AfterCommit dep source first u s) (he : Extracted dep s) (hh : HashPremises dep s)
    (note : source.notes[k]? = some n) (live : k ∉ consumed s)
    (opening : n.pre = preOf dep.H (pkOf dep.H sk) blind)
    (collision : CollisionFreeOn dep.H (fun b => Observed dep s b ∨ b = .nk sk k dep.scope ∨
      b = .node (cmOf dep.H n.pre n.asset n.shares) (dep.H.out (.nk sk k dep.scope))))
    (positive : n.shares ≠ 0)
    (space : s.leaves.length + 3 ≤ MAX_LEAVES)
    (unused : s.nullifierSpent (dummyNullifier dep sk rho) = false)
    (distinct : dummyNullifier dep sk rho ≠ noteNullifier dep sk k n)
    (env : Env) (later : u ≤ env.now) (timely : env.now ≤ expiry) (recipient : to ≠ 0)
    (available : modeOf n.asset = 0 ∨
      (modeOf n.asset = 1 ∧ dep.aaveEnabled = true ∧ env.aaveFails = false ∧
        aaveAssets s n.asset n.shares ≠ 0)) :
    let st := DirectExit.statementUntil dep source n k sk rho expiry to
    let w := DirectExit.witness dep source n k sk blind rho
    let assets := if modeOf n.asset = 0 then n.shares else aaveAssets s n.asset n.shares
    RTransact dep.H st w ∧
    (modeOf n.asset = 1 → aaveAssets source n.asset n.shares ≤ assets) ∧
    ∃ paid deferred,
      Step dep env s (.transact st (DirectExit.argsUntil expiry to) w) paid ∧
      Reachable dep env.now paid ∧
      paid.payments = s.payments ++ [⟨tokenOf n.asset, to, assets, deferred⟩] ∧
      (deferred = true ↔ tokenOf n.asset = 0 ∧ env.pushFails to = true) ∧
      (deferred = true → pendingOf paid to = pendingOf s to + assets) ∧
      paid.totalShares n.asset = s.totalShares n.asset - n.shares ∧
      paid.nullifierSpent = mark s.nullifierSpent st.nf ∧
      (modeOf n.asset = 1 → paid.aBal (tokenOf n.asset) + assets = s.aBal (tokenOf n.asset)) := by
  have before : Extracted dep source := fun p hp => he p (run.extension.incl.subset hp)
  have history := History.reachable hr before
  have leaf : source.leaves[k]? = some (cmOf dep.H n.pre n.asset n.shares) := by
    rw [history.leaves, SpendBinding.leaves, List.getElem?_map, note]
    rfl
  have bounded := (history.bounded n (List.mem_of_getElem? note)).1
  have size : source.leaves.length ≤ s.leaves.length := run.extension.leaves.length_le
  have room : source.leaves.length + 3 ≤ MAX_LEAVES :=
    Nat.le_trans (Nat.add_le_add_right size 3) space
  refine ⟨DirectExit.validUntil expiry to opening leaf room positive bounded distinct, ?_, ?_⟩
  · intro aave
    simp only [aave, Nat.one_ne_zero, ite_false]
    exact run.quote aave
  have reached := run.reachable hr start
  have current := run.noteAt note
  have supply := liveNoteCovered reached he hh current live
  have fresh := exitUnspent dep u s reached he hh k n sk blind current live opening collision
  let assets := if modeOf n.asset = 0 then n.shares else aaveAssets s n.asset n.shares
  have funds : DirectExit.Funded dep env s n assets ∧ assets ≠ 0 := by
    rcases available with idle | ⟨aave, enabled, liquid, nonzero⟩
    · have balance := DirectExit.idleBalance reached idle supply
      have price : assets = n.shares := ite_eq_left idle
      exact ⟨Or.inl ⟨idle, price, price ▸ balance⟩, price ▸ positive⟩
    · have price : assets = aaveAssets s n.asset n.shares := ite_eq_right (by omega)
      exact ⟨Or.inr ⟨aave, enabled, liquid, price⟩, price ▸ nonzero⟩
  obtain ⟨paid, deferred, tx, effects⟩ :=
    DirectExit.executeAt (blind := blind) env source timely (Or.inl (run.timestamp time).2)
      recipient funds.1 funds.2 positive supply space fresh unused distinct
  exact ⟨paid, deferred, tx, .step reached later tx, effects⟩

end SealPool
