import SealPool.History

/-!
# Batch settlement order

The direct path records the spend first. A batch can skip a failed reserve call, so it
records the spend only after redemption. In the atomic model, recording a spend and
paying out commute, including the failure result. This compares final states only.
-/
namespace SealPool

variable {D : Type} [DecidableEq D]

private def recordSpend (st : TxStmt D) (w : TxWitness D) (now : Nat) (s : State D) : State D :=
  { s with
    leaves := s.leaves ++ st.cmOut
    notes := s.notes ++ w.outs.map (fun o => ⟨o.pre, w.asset, o.shares, now⟩)
    nullifierSpent := mark s.nullifierSpent st.nf
    accepted := s.accepted ++ [.tx st w now] }

private theorem pay_record (env : Env) (s : State D) (st : TxStmt D) (w : TxWitness D)
    (now token payee amount : Nat) :
    pay env (recordSpend st w now s) token payee amount =
      (pay env s token payee amount).map (recordSpend st w now) := by
  unfold pay recordSpend
  dsimp
  repeat' first | rfl | split

private theorem redeem_record (dep : Deployment D) (env : Env) (s : State D)
    (st : TxStmt D) (w : TxWitness D) (now id shares : Nat) :
    redeem dep env (recordSpend st w now s) id shares =
      (redeem dep env s id shares).map (fun p => (recordSpend st w now p.1, p.2)) := by
  unfold redeem aaveAssets recordSpend
  dsimp
  repeat' first | rfl | split

theorem settlement_order (dep : Deployment D) (env : Env) (s : State D)
    (st : TxStmt D) (w : TxWitness D) (now recipient relayer fee : Nat) (positive : st.publicOut ≠ 0) :
    (settleTx s st w now).bind (fun t => payout dep env t st.pubAsset st.publicOut recipient relayer fee) =
    (payout dep env s st.pubAsset st.publicOut recipient relayer fee).bind (fun t => settleTx t st w now) := by
  have h (t : State D) : settleTx t st w now =
      if t.leaves.length + st.cmOut.length ≤ MAX_LEAVES then some (recordSpend st w now t)
      else none := by
    unfold settleTx insertLeaves
    split <;> rfl
  simp only [h]
  have commute : payout dep env (recordSpend st w now s) st.pubAsset st.publicOut recipient relayer fee =
      (payout dep env s st.pubAsset st.publicOut recipient relayer fee).map (recordSpend st w now) := by
    unfold payout
    rw [redeem_record]
    cases redeem dep env s st.pubAsset st.publicOut with
    | none => rfl
    | some p =>
      rcases p with ⟨r, assets⟩
      simp only [Option.map_some]
      split
      · rfl
      rw [pay_record]
      cases pay env r (tokenOf st.pubAsset) recipient (assets - fee) with
      | none => rfl
      | some u => exact pay_record env u st w now _ _ _
  cases hp : payout dep env s st.pubAsset st.publicOut recipient relayer fee with
  | none => split <;> simp [commute, hp]
  | some t =>
    have leaves := (History.payout_fields (st := st) (dep := dep) (env := env) (s := s)
      (s' := t) (recipient := recipient) (relayer := relayer) (fee := fee)
      (by simpa only [positive, ite_false] using hp)).1
    by_cases fits : s.leaves.length + st.cmOut.length ≤ MAX_LEAVES <;>
      simp [leaves, fits, commute, hp]

end SealPool
