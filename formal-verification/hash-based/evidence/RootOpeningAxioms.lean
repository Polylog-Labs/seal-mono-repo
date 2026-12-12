import SealStark.RootDuplicateRows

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
