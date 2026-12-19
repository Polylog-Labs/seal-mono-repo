import SealStark.FieldInverse

/-!
Run `lake env lean ../evidence/FieldInverseAxioms.lean` from `arklib/` after building it.
-/

open SealStark

#print axioms FieldLinear.ef_add_correct
#print axioms FieldLinear.ef_sub_correct
#print axioms FieldLinear.ef_mulb_correct
#print axioms FieldFrobenius.mul_enc
#print axioms FieldFrobenius.sqr_enc
#print axioms FieldFrobenius.ef_frob_correct
#print axioms FieldInverse.finv_correct
#print axioms FieldInverse.ef_inv_correct
#print axioms FieldInverse.zero_rejected
