import SealPool.DirectEffects

/-!
# What an adapter receives from transactForAction

An adapter measures the pool's payment by the change in its own balance. A deferred
ETH push leaves that balance alone and is credited instead, so count only completed
payments. If the adapter accepts ETH and the pool is in a reachable state, the pool's
idle backing covers the payment and nothing is deferred.
-/

namespace SealPool.Adapter

open BatchPayout

set_option linter.unusedSectionVars false

variable {D : Type} {dep : Deployment D} {env : Env} {s s' : State D}

/-- Completed payments of token to a. For ETH this includes successful claims. -/
def delivered (token a : Addr) (s : State D) : Nat :=
  (s.payments.map fun p =>
    if p.token = token ∧ p.payee = a ∧ p.deferred = false then p.amount else 0).sum

theorem delivered_eth (a : Addr) (s : State D) : delivered 0 a s = Credits.sent s a := rfl

private theorem after_pay {token to amount a : Nat} (t : Addr)
    (ok : pay env s token to amount = some s') (accepts : env.pushFails a = false)
    (covered : token = 0 → amount ≤ s.bal 0) :
    delivered t a s' = delivered t a s + credit t a ⟨token, to, amount⟩ ∧
      (token = 0 → s.bal 0 ≤ s'.bal 0 + amount) := by
  unfold pay at ok
  split at ok
  · rename_i zero
    cases ok
    exact ⟨by simp [credit, zero], fun _ => Nat.le_add_right _ _⟩
  · split at ok
    · rename_i failed
      obtain ⟨rfl, why⟩ := failed
      cases ok
      have other : to ≠ a := by
        rintro rfl
        rcases why with h | h
        · rw [accepts] at h; cases h
        · exact absurd (covered rfl) (by omega)
      exact ⟨by simp [delivered, credit, other], fun _ => Nat.le_add_right _ _⟩
    · split at ok
      · cases ok
        refine ⟨by simp [delivered, credit], ?_⟩
        rintro rfl
        simp only [upd_same]
        omega
      · cases ok

variable [DecidableEq D]

private theorem after_payout {id shares to relay fee a : Nat} (t : Addr)
    (ok : payout dep env s id shares to relay fee = some s') (accepts : env.pushFails a = false)
    (backed : modeOf id = 0 → tokenOf id = 0 → s.totalShares id ≤ s.bal 0) :
    let assets := if modeOf id = 0 then shares else aaveAssets s id shares
    delivered t a s' = delivered t a s + credit t a ⟨tokenOf id, to, assets - fee⟩ +
      credit t a ⟨tokenOf id, relay, fee⟩ := by
  unfold payout at ok
  split at ok
  · cases ok
  · rename_i redeemed assets hr
    obtain ⟨_, log, _, supply, _, price⟩ := redeem_spec hr
    split at ok
    · cases ok
    · rename_i enough
      have feeFits : fee ≤ assets := Nat.le_of_not_lt fun h => enough (.inl h)
      split at ok
      · cases ok
      · rename_i net paid
        have funded : tokenOf id = 0 → assets ≤ redeemed.bal 0 := by
          intro eth
          rcases price with ⟨mode, rfl, bal⟩ | ⟨_, _, bal⟩
          · rw [bal]; exact Nat.le_trans supply (backed mode eth)
          · rw [bal, eth, upd_same]; omega
        have first := after_pay t paid accepts fun eth => Nat.le_trans (Nat.sub_le _ _) (funded eth)
        have second := after_pay t ok accepts fun eth => by
          have := first.2 eth
          have := funded eth
          omega
        have same : delivered t a redeemed = delivered t a s := by
          rw [delivered, delivered, log]
        rw [second.1, first.1, same]
        rcases price with ⟨mode, rfl, _⟩ | ⟨mode, rfl, _⟩ <;> simp [mode]

/-- A payee that accepts ETH receives everything a successful call owes it, in the call. -/
theorem received {now a : Nat} {st : TxStmt D} {ctx : CtxArgs} {w : TxWitness D}
    (reach : Reachable dep now s) (tx : TxStep dep env s st ctx w s')
    (accepts : env.pushFails a = false) (t : Addr) :
    delivered t a s' = delivered t a s + total t a (Credits.direct env s st ctx) := by
  obtain ⟨_, _, _, _, _, _, _, _, _, _, mid, hs, hp⟩ := tx
  obtain ⟨_, _, _, log, supply, bal, _⟩ := settleTx_spec hs
  have price : aaveAssets mid st.pubAsset st.publicOut = aaveAssets s st.pubAsset st.publicOut := by
    unfold settleTx insertLeaves at hs
    split at hs
    · simp only [Option.map_some, Option.some.injEq] at hs
      subst hs; rfl
    · simp at hs
  have same : delivered t a mid = delivered t a s := by
    rw [delivered, delivered, log]; rfl
  split at hp
  · rename_i zero
    subst hp
    simpa [Credits.direct, zero, total] using same
  · rename_i positive
    have step := after_payout t hp accepts (by
      intro idle eth
      rw [supply, bal]
      have id0 : st.pubAsset = 0 := by
        have := Nat.div_add_mod st.pubAsset (2 ^ 160)
        unfold modeOf at idle
        unfold tokenOf at eth
        rw [idle, eth] at this
        exact this.symm
      have backed := backingIdle dep now s reach 0 (by decide)
      rw [id0]
      simp only [positionId, Nat.zero_mul, Nat.add_zero] at backed
      exact Nat.le_trans (Nat.le_add_right _ _) backed)
    rw [step, same, price]
    simp [Credits.direct, positive, total, Row.net, Row.charge, Nat.add_assoc]

/-- The leaf, note and shares a successful deposit adds. It pays nobody. -/
theorem deposited {token amount mode hint : Nat} {pre : D}
    (ok : Step dep env s (.deposit token amount pre mode hint) s') :
    let id := positionId token mode
    let shares := depositShares s token amount mode
    s'.leaves = s.leaves ++ [cmOf dep.H pre id shares] ∧
      s'.notes = s.notes ++ [⟨pre, id, shares, env.now⟩] ∧
      s'.totalShares = upd s.totalShares id (s.totalShares id + shares) ∧
      s'.nullifierSpent = s.nullifierSpent ∧ s'.payments = s.payments ∧ s'.pending = s.pending := by
  cases ok
  exact ⟨rfl, rfl, rfl, rfl, rfl, rfl⟩

/-- A position is its token and its mode. -/
theorem position_split (id : PosId) : positionId (tokenOf id) (modeOf id) = id := by
  unfold positionId tokenOf modeOf
  rw [Nat.mul_comm]
  exact Nat.mod_add_div _ _

end SealPool.Adapter
