/-! Amount rows used by the deployed AIRs. Each pair gives a commitment row and
the first of its eight range rows. The seal-air integration test reads these
declarations and checks the effective periodic columns across the whole trace. -/

namespace SealPool.ShareRows

structure AmountLayout where
  inputs : List (Nat × Nat)
  outputs : List (Nat × Nat)
  carryRow : Nat
  carryOffset : Nat
  publicRange : Option Nat
deriving DecidableEq

-- Deployed schedules
def transact : AmountLayout where
  inputs := [(6, 40), (54, 88)]
  outputs := [(97, 98), (107, 108), (117, 118)]
  carryRow := 135
  carryOffset := 3
  publicRange := some 127

def consolidate : AmountLayout where
  inputs := [(11, 0), (75, 64), (139, 128), (203, 192), (267, 256), (331, 320), (395, 384), (459, 448)]
  outputs := [(57, 46)]
  carryRow := 510
  carryOffset := 0
  publicRange := none

end SealPool.ShareRows
