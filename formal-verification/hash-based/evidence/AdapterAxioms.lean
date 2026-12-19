import SealPool

/-!
Run `lake env lean evidence/AdapterAxioms.lean` after building the model. One group per
adapter, then the examples that run each of them from a reachable state.
-/

#print axioms SealPool.Adapter.received
#print axioms SealPool.Adapter.deposited

#print axioms SealPool.Rfq.settled
#print axioms SealPool.Rfq.precheck
#print axioms SealPool.Rfq.bound
#print axioms SealPool.Rfq.final

#print axioms SealPool.Intent.amount_bounds
#print axioms SealPool.Intent.amount_antitone
#print axioms SealPool.Intent.amount_rounding
#print axioms SealPool.Intent.amount_instant
#print axioms SealPool.Intent.product_fits
#print axioms SealPool.Intent.fee_cap
#print axioms SealPool.Intent.fee_fits
#print axioms SealPool.Intent.fee_always_capped
#print axioms SealPool.Intent.fee_rise_delayed
#print axioms SealPool.Intent.fee_manager
#print axioms SealPool.Intent.Bought.idle
#print axioms SealPool.Intent.filled
#print axioms SealPool.Intent.conflicting
#print axioms SealPool.Intent.claim_solvent

#print axioms SealPool.Convert.otherMode_spec
#print axioms SealPool.Convert.converted

#print axioms SealPool.AdapterExample.runs
