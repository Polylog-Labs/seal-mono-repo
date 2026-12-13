import SealStark.CompiledIndex

/- From arklib after lake build, run
   lake env lean ../evidence/CompiledIndexAxioms.lean -/

#print axioms SealStark.IndexMachine.direct_run
#print axioms SealStark.IndexMachine.root_run
#print axioms SealStark.IndexMachine.direct_needs_six
#print axioms SealStark.IndexMachine.root_needs_six
#print axioms SealStark.CompiledIndex.direct
#print axioms SealStark.CompiledIndex.settlement
#print axioms SealStark.CompiledIndex.direct_yul
#print axioms SealStark.CompiledIndex.settlement_yul
