import SealPool.Conservation
import SealPool.IdleBacking
import SealPool.Proved

/-!
# Conservation of underlying assets across calls

Count funding from calls and delivery from the payment log independently. Idle
donations create no shares. An ETH credit moves into the delivered total only
when claimed. Both modes of the same token share one accounting identity.
-/

namespace SealPool.AssetFlow

variable {D : Type} {dep : Deployment D} {env : Env} {s s' : State D} {t : Nat}

/-- Deposits in either mode, reserve interest and donated aTokens, in underlying units. -/
def funding (t : Addr) : Call D → Nat
  | .deposit token amount _ _ _ | .accrue token amount => if t = token then amount else 0
  | _ => 0

/-- All transfers out, including fees and successful claims. -/
def delivered (t : Addr) (s : State D) : Nat :=
  (s.payments.map fun p => if t = p.token ∧ p.deferred = false then p.amount else 0).sum

def accounted (t : Addr) (s : State D) : Nat :=
  delivered t s + (if t = 0 then pendingTotal s else 0) +
    s.totalShares (positionId t 0) + s.aBal t

private theorem payment {token to amount : Nat} (ok : pay env s token to amount = some s') :
    accounted t s' = accounted t s + (if t = token then amount else 0) := by
  unfold pay at ok
  split at ok
  · rename_i zero
    cases ok
    simp [zero]
  · split at ok
    · rename_i failed
      obtain ⟨rfl, _⟩ := failed
      cases ok
      by_cases eth : t = 0 <;> simp [accounted, delivered, pendingTotal, eth] <;> omega
    · split at ok
      · cases ok
        simp [accounted, delivered, pendingTotal]
        omega
      · cases ok

variable [DecidableEq D]

private theorem redemption {id shares assets : Nat} (ht : t < 2 ^ 160)
    (ok : redeem dep env s id shares = some (s', assets)) :
    accounted t s' + (if t = tokenOf id then assets else 0) = accounted t s := by
  have enough := (redeem_spec ok).2.2.2.1
  have covered := backingAave dep s id shares enough
  unfold redeem at ok
  split at ok
  · cases ok
  · split at ok
    · rename_i idle
      have tok : tokenOf id = id := by
        apply Nat.mod_eq_of_lt
        unfold modeOf at idle
        omega
      cases ok
      by_cases eq : t = id
      · subst t
        simp [accounted, positionId, delivered, pendingTotal, tok]
        omega
      · simp [accounted, positionId, delivered, pendingTotal, tok, eq, upd_other _ _ eq]
    · split at ok
      · rename_i active
        have ne : t ≠ id := by
          have mode := active.1
          unfold modeOf at mode
          omega
        simp only at ok
        split at ok
        · cases ok
        · cases ok
          by_cases eq : t = tokenOf id
          · subst t
            simp [accounted, positionId, delivered, pendingTotal, upd_other _ _ ne]
            omega
          · simp [accounted, positionId, delivered, pendingTotal, eq, upd_other _ _ ne,
              upd_other _ _ eq]
      · cases ok

private theorem after_payout {id shares to relay fee : Nat} (ht : t < 2 ^ 160)
    (ok : payout dep env s id shares to relay fee = some s') :
    accounted t s' = accounted t s := by
  unfold payout at ok
  split at ok
  · cases ok
  · rename_i redeemed assets burn
    split at ok
    · cases ok
    · rename_i valid
      split at ok
      · cases ok
      · rename_i net paid
        rw [payment ok, payment paid, ← redemption ht burn]
        split <;> omega

private theorem settlement {st : TxStmt D} {w : TxWitness D} {written : State D}
    {to relay fee : Nat} (ht : t < 2 ^ 160)
    (hs : settleTx s st w env.now = some written)
    (hp : if st.publicOut = 0 then s' = written
      else payout dep env written st.pubAsset st.publicOut to relay fee = some s') :
    accounted t s' = accounted t s := by
  have same : accounted t written = accounted t s := by
    unfold settleTx insertLeaves at hs
    split at hs
    · simp only [Option.map_some, Option.some.injEq] at hs
      subst hs; rfl
    · simp at hs
  rw [← same]
  split at hp
  · rw [hp]
  · exact after_payout ht hp

private theorem transaction {st : TxStmt D} {a : CtxArgs} {w : TxWitness D}
    (ht : t < 2 ^ 160) (tx : TxStep dep env s st a w s') :
    accounted t s' = accounted t s := by
  obtain ⟨_, _, _, _, _, _, _, _, _, _, _, hs, hp⟩ := tx
  exact settlement (s := useRoot dep.H env.now s st.root) ht hs hp

private theorem batch {slots : List (Slot D)} (ht : t < 2 ^ 160)
    (ok : Settle dep env s slots s') : accounted t s' = accounted t s := by
  induction ok with
  | nil => rfl
  | skip _ _ _ ih => exact ih
  | settle _ _ hs hp _ ih => exact ih.trans (settlement ht hs hp)

omit [DecidableEq D] in
private theorem after_claim (s : State D) (payee : Addr) :
    accounted t (deliverCredit s payee) = accounted t s := by
  unfold deliverCredit
  by_cases eth : t = 0
  · subst t
    have credits := IdleBacking.partition_credits s.pending payee
    simp at credits
    simp [accounted, delivered, pendingTotal, pendingOf]
    omega
  · simp [accounted, delivered, eth]

/-- A local identity, even without assuming the starting state is reachable. -/
theorem step {c : Call D} (ht : t < 2 ^ 160) (ok : Step dep env s c s') :
    accounted t s' = accounted t s + funding t c := by
  cases ok with
  | registerPosition | commitRoot | donate => rfl
  | @deposit token amount pre mode hint _ _ _ _ _ _ _ _ _ =>
    by_cases idle : mode = 0
    · subst mode
      by_cases eq : t = token
      · subst t
        simp [accounted, delivered, pendingTotal, depositShares, funding]
        omega
      · simp [accounted, delivered, pendingTotal, positionId, funding, eq, upd_other _ _ eq]
    · have ne : t ≠ positionId token mode := by unfold positionId; omega
      have other : positionId t 0 ≠ positionId token mode := by
        simpa [positionId] using ne
      by_cases eq : t = token
      · subst t
        simp [accounted, delivered, pendingTotal, funding, idle, upd_other _ _ other, Nat.add_assoc]
      · simp [accounted, delivered, pendingTotal, funding, idle, eq, upd_other _ _ other,
          upd_other _ _ eq]
  | transact _ tx => exact transaction ht tx
  | transactForAction _ tx => exact transaction ht tx
  | consolidate cons =>
    obtain ⟨_, _, _, _, _, _, _, _, ins⟩ := cons
    unfold insertLeaves at ins
    split at ins
    · simp only [Option.map_some, Option.some.injEq] at ins
      subst ins; rfl
    · simp at ins
  | settleVerified _ _ _ _ ok => exact batch ht ok
  | claim => exact after_claim s _
  | claimFor => exact after_claim s _
  | @accrue token amount =>
    by_cases eq : t = token
    · subst t
      simp [accounted, delivered, pendingTotal, funding, Nat.add_assoc]
    · simp [accounted, delivered, pendingTotal, funding, eq, upd_other _ _ eq]

/-- Retain the calls in the same order as the steps of Reachable. -/
inductive Trace (dep : Deployment D) : Nat → State D → List (Call D) → Prop
  | init : Trace dep dep.deployTime (initState dep) []
  | step {now s env c s' calls} : Trace dep now s calls → now ≤ env.now → Step dep env s c s' →
      Trace dep env.now s' (calls ++ [c])

variable {now : Nat} {calls : List (Call D)}

theorem reachable (hr : Reachable dep now s) : ∃ calls, Trace dep now s calls := by
  induction hr with
  | init => exact ⟨[], .init⟩
  | step _ time ok ih =>
    obtain ⟨_, past⟩ := ih
    exact ⟨_, .step past time ok⟩

/-- No extraction or hash premise is needed for this accounting identity. -/
theorem Trace.exactly (run : Trace dep now s calls) (ht : t < 2 ^ 160) :
    accounted t s = (calls.map (funding t)).sum := by
  induction run with
  | init => simp [accounted, delivered, pendingTotal, initState]
  | step _ _ ok ih => rw [AssetFlow.step ht ok, ih]; simp

/-- Completed payments, outstanding ETH and the idle and Aave quotes for
all live notes together fit within cumulative deposits plus interest. -/
theorem Trace.liveBound (run : Trace dep now s calls) (ht : t < 2 ^ 160)
    (ex : Extracted dep s) (hash : HashPremises dep s) :
    delivered t s + (if t = 0 then pendingTotal s else 0) +
      liveShares s (positionId t 0) +
      aaveAssets s (positionId t 1) (liveShares s (positionId t 1)) ≤
        (calls.map (funding t)).sum := by
  have hr : Reachable dep now s := by
    clear ex hash
    induction run with
    | init => exact .init
    | step _ time ok ih => exact .step ih time ok
  rw [← run.exactly ht, ← conservation dep now s hr ex hash, ← conservation dep now s hr ex hash]
  apply Nat.add_le_add_left
  have tok : tokenOf (positionId t 1) = t := by
    rw [tokenOf, positionId, Nat.one_mul, Nat.add_mod_right, Nat.mod_eq_of_lt ht]
  simpa only [tok] using backingAave dep s (positionId t 1) _ (Nat.le_refl _)

end SealPool.AssetFlow
