import SealPool.Credits
import SealPool.SettlementRoots

/-!
# The writes and payments of one successful direct transaction

Both entry points execute `TxStep`. The action entry point substitutes the
caller for the recipient. Count every token and address separately, including
when recipient and relayer coincide. For ETH, also count the amount delivered
plus the credit still owed, independently of the payment log.
-/

namespace SealPool.Direct

open BatchPayout

variable {D : Type} {dep : Deployment D} {env : Env} {s s' : State D}
  {st : TxStmt D} {ctx : CtxArgs} {w : TxWitness D}

/-- A positive payout redeems shares at the price before this call. -/
def assets (s : State D) (st : TxStmt D) : Nat :=
  if modeOf st.pubAsset = 0 then st.publicOut else aaveAssets s st.pubAsset st.publicOut

structure Effects [DecidableEq D] (dep : Deployment D) (env : Env) (s s' : State D)
    (st : TxStmt D) (ctx : CtxArgs) (w : TxWitness D) : Prop where
  deadline : env.now ≤ ctx.expiry
  context : st.ctx = dep.ctxHash ctx
  refund : st.refund = true → s.rootTime st.root ≠ 0 ∧
    s.rootTime st.root + REFUND_DELAY ≤ env.now
  leaves : s'.leaves = s.leaves ++ st.cmOut
  log : s'.accepted = s.accepted ++ [.tx st w env.now]
  distinct : st.nf.Nodup
  fresh : ∀ n ∈ st.nf, s.nullifierSpent n = false
  spent : s'.nullifierSpent = mark s.nullifierSpent st.nf
  shares : ∀ id, s'.totalShares id + (if id = st.pubAsset then st.publicOut else 0) =
    s.totalShares id
  covered : ctx.fee ≤ assets s st
  payments : ∀ token a, recorded token a s' =
    recorded token a s + total token a (Credits.direct env s st ctx)
  eth : ∀ a, Credits.accounted s' a =
    Credits.accounted s a + total 0 a (Credits.direct env s st ctx)

variable [DecidableEq D]

private theorem transfer {mid : State D} (positive : st.publicOut ≠ 0)
    (pay : payout dep env mid st.pubAsset st.publicOut ctx.recipient
      (relayerOr ctx.relayer env.sender) ctx.fee = some s') :
    ctx.fee ≤ assets mid st ∧ ∀ token a, recorded token a s' =
      recorded token a mid + total token a (Credits.direct env mid st ctx) := by
  unfold payout at pay
  split at pay
  · cases pay
  · rename_i redeemed amount hr
    obtain ⟨_, log, _, _, _, price⟩ := redeem_spec hr
    have exactPrice : assets mid st = amount := by
      rcases price with ⟨mode, eq, _⟩ | ⟨mode, eq, _⟩ <;> simp [assets, mode, eq]
    split at pay
    · cases pay
    · rename_i enough
      split at pay
      · cases pay
      · rename_i net sent
        refine ⟨by rw [exactPrice]; exact Nat.le_of_not_lt (fun h => enough (.inl h)), ?_⟩
        intro token a
        rw [recorded_pay pay, recorded_pay sent, ← exactPrice]
        have before : recorded token a redeemed = recorded token a mid := by
          rw [recorded, recorded, log]
        simp [before, Credits.direct, positive, total, Row.net, Row.charge, assets, Nat.add_assoc]

theorem effects (run : TxStep dep env s st ctx w s') : Effects dep env s s' st ctx w := by
  have eth := Credits.transaction run
  obtain ⟨expiry, context, _, _, _, valid, delay, distinct, fresh, noFee, mid, tx, pay⟩ := run
  obtain ⟨_, marked, accepted, _, supply, _⟩ := settleTx_spec tx
  obtain ⟨leaves, _, _, log, burn⟩ := History.payout_fields (st := st) pay
  have writes : mid.leaves = s.leaves ++ st.cmOut ∧ assets mid st = assets s st ∧
      mid.payments = s.payments ∧ Credits.direct env mid st ctx = Credits.direct env s st ctx := by
    unfold settleTx insertLeaves at tx
    split at tx
    · simp only [Option.map_some, Option.some.injEq] at tx
      cases tx
      exact ⟨rfl, rfl, rfl, rfl⟩
    · simp at tx
  obtain ⟨appended, price, previous, amounts⟩ := writes
  have spent : s'.nullifierSpent = mark s.nullifierSpent st.nf := by
    split at pay
    · exact (congrArg State.nullifierSpent pay).trans marked
    · exact (payout_spec pay).1.spent.trans marked
  have due : ctx.fee ≤ assets s st ∧ ∀ token a, recorded token a s' =
      recorded token a s + total token a (Credits.direct env s st ctx) := by
    split at pay
    · rename_i zero
      rw [pay]
      simp [Credits.direct, zero, (noFee zero).2, recorded, previous, total]
    · rename_i nonzero
      have step := transfer nonzero pay
      rw [price, amounts] at step
      exact ⟨step.1, fun t a => by rw [step.2, recorded, previous]; rfl⟩
  refine ⟨expiry, context, SettlementRoots.refund_before valid delay, leaves.trans appended, log.trans accepted,
    distinct, fresh, spent, ?_, due.1, due.2, eth⟩
  intro id
  rw [burn id, supply]
  rfl

end SealPool.Direct
