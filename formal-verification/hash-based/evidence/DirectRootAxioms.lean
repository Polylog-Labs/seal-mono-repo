import SealStark.DirectRootGate
import SealStark.PackedProduct
import SealStark.RootLinear

/- From arklib, run lake env lean ../evidence/DirectRootAxioms.lean after lake build. -/

#print axioms SealStark.DirectRootGate.Consolidate.in_trace
#print axioms SealStark.DirectRootGate.Consolidate.column
#print axioms SealStark.DirectRootGate.Consolidate.schedule
#print axioms SealStark.DirectRootGate.Consolidate.active
#print axioms SealStark.DirectRootGate.transact
#print axioms SealStark.DirectRootGate.consolidate
#print axioms SealStark.DirectRootGate.Layout.checks_iff
#print axioms SealStark.DirectRootGate.Layout.reject_changed_lane
#print axioms SealStark.DirectRootGate.Layout.witness
#print axioms SealStark.DirectRootGate.Layout.bind
#print axioms SealStark.DirectRootGate.Layout.member
#print axioms SealStark.PackedProduct.full_round_lane
#print axioms SealStark.PackedProduct.periodic_lane
#print axioms SealStark.PackedProduct.fused_lane
#print axioms SealStark.PackedProduct.periodic_block
#print axioms SealStark.PackedProduct.linear_masks
#print axioms SealStark.PackedProduct.linear_sum_bound
#print axioms SealStark.PackedProduct.linear_lanes
#print axioms SealStark.PackedProduct.linear_result
#print axioms SealStark.RootLinear.add_correct
#print axioms SealStark.RootLinear.sub_correct
#print axioms SealStark.RootLinear.same_word
