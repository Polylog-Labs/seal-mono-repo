import SealPool

/-!
Run `lake env lean evidence/CustodyAxioms.lean` after building the model. The first
group follows Goals.lean in order. The second covers the end-to-end direct exit
and the concrete witnesses for the model's assumptions.
-/

#print axioms SealPool.authorization
#print axioms SealPool.refundDelay
#print axioms SealPool.refundPerPayment
#print axioms SealPool.nullifiersOnce
#print axioms SealPool.singleSpending
#print axioms SealPool.conservation
#print axioms SealPool.backingIdle
#print axioms SealPool.backingAave
#print axioms SealPool.payoutsBound
#print axioms SealPool.exitUnspent
#print axioms SealPool.exitLive

#print axioms SealPool.directWithdrawal
#print axioms SealPool.claimReady
#print axioms SealPool.Example.nonvacuous
#print axioms SealPool.Example.oneClaimed
#print axioms SealPool.Example.refundAtDeadline
#print axioms SealPool.Example.deferredExit
