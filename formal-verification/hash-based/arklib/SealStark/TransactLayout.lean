module

@[expose] public section

namespace SealStark.TransactLayout

/-- Public word offsets of TransactAir<2, 3> and the pool's TransactPV decoder. -/
abbrev width : Nat := 76
abbrev root : Nat := 0
abbrev nullifiers : Nat := 8
abbrev commitments : Nat := 24
abbrev asset : Nat := 48
abbrev payout : Nat := 54
abbrev context : Nat := 62
abbrev scope : Nat := 70
abbrev refund : Nat := 75

end SealStark.TransactLayout
