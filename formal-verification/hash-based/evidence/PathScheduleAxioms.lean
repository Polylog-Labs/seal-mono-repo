import SealStark.PathNullifier

/-! Run `lake env lean ../evidence/PathScheduleAxioms.lean` from arklib. -/

#print axioms SealStark.PathSchedule.transact_correct
#print axioms SealStark.PathSchedule.consolidate_correct
#print axioms SealStark.PathSchedule.Schedule.transition_ne
#print axioms SealStark.PathSchedule.Schedule.carry
#print axioms SealStark.PathSchedule.Schedule.initial
#print axioms SealStark.PathSchedule.Schedule.terminal
#print axioms SealStark.PathSchedule.Schedule.lowSteps
#print axioms SealStark.PathSchedule.Schedule.highSteps
#print axioms SealStark.PathSchedule.Schedule.path
#print axioms SealStark.PathSchedule.Schedule.inputRows
#print axioms SealStark.PathSchedule.Schedule.hashRows_of_poseidon
#print axioms SealStark.PathSchedule.Schedule.occupied
#print axioms SealStark.PathSchedule.Schedule.ordinary
