import SealPool.ExitExample
import SealPool.ConsolidateExample
import SealStark.DirectSettlement
import SealStark.ConsolidateSettlement

open SealPool SealPool.Example

/-- The effects are realized by a reachable direct exit with a failed ETH
push. This witnesses the state transition, with a free term hash. It does
not supply concrete AIR rows. -/
theorem deferredEffects :
    ∃ env initial final st ctx w,
      RTransact termHash st w ∧
      Direct.Effects (Example.dep termHash) env initial final st ctx w ∧
      pendingOf final 3 = 100 ∧ final.totalShares 0 = 0 := by
  obtain ⟨_, _, _, _, _, _, _, _, _, _, rel, step, _, shares, credit, _⟩ :=
    Example.deferredExit
  cases step with
  | transact _ run => exact ⟨_, _, _, _, _, _, rel, Direct.effects run, credit, shares⟩

#print axioms Direct.effects
#print axioms deferredEffects
#print axioms SettlementRoots.refund_before
#print axioms SealStark.DirectSettlement.unique
#print axioms SealStark.DirectSettlement.pack_eq
#print axioms SealStark.DirectSettlement.Checked.position_eq
#print axioms SealStark.DirectSettlement.Checked.context_eq
#print axioms SealStark.DirectSettlement.Checked.payout
#print axioms SealStark.DirectSettlement.settle

#print axioms Consolidation.effects
#print axioms Example.Consolidate.run
#print axioms ShareRows.consolidated
#print axioms SealStark.PathSchedule.Schedule.ConsolidateOwner.Continuity.opens
#print axioms SealStark.ConsolidateSettlement.SlotChecks.spent
#print axioms SealStark.ConsolidateSettlement.unique
#print axioms SealStark.ConsolidateSettlement.Checked.context_eq
#print axioms SealStark.ConsolidateSettlement.settle
