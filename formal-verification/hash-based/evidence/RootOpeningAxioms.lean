import SealStark.RootDuplicateRows
import SealStark.RootFri
import SealStark.RootButterfly

/- Run from arklib after lake build with
   lake env lean ../evidence/RootOpeningAxioms.lean -/

#print axioms SealStark.RootClaimIndices.destinations
#print axioms SealStark.RootClaimIndices.root_copy
#print axioms SealStark.RootClaimIndices.leaf_copy
#print axioms SealStark.RootClaimIndices.common_indices
#print axioms SealStark.RootClaimIndices.same_query
#print axioms SealStark.RootDuplicateRows.slot_depth
#print axioms SealStark.RootDuplicateRows.dups_checked
#print axioms SealStark.RootDuplicateRows.evaluated
#print axioms SealStark.RootDuplicateRows.inline_rows
#print axioms SealStark.RootDuplicateRows.split_rows
#print axioms SealStark.RootFri.inverse_twiddles
#print axioms SealStark.RootFri.stack_fold8
#print axioms SealStark.RootButterfly.horner_lane
#print axioms SealStark.RootButterfly.horner_block
#print axioms SealStark.RootButterfly.horner_groups
