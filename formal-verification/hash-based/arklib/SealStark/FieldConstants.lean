module

@[expose] public section

namespace SealStark.FieldConstants

/-- The words FROB_A1, FROB_B1, ..., FROB_A4, FROB_B4 read by ef_frob. SealVerifierMul
compares them with the constants of every generated verifier. -/
def frobenius : Fin 8 → Nat
  | 0 => 0x175c285e400000000000008bd9874000000000000005df5feeb
  | 1 => 0x4a19e4000000000000047ef5387
  | 2 => 0x92af1d600000000000000002a2cc4000000000000064280990
  | 3 => 0x2337dd2000000000000005242ba9a
  | 4 => 0xa814f6b8000000000000026850c5c00000000000001a4ca5a4
  | 5 => 0x3c05c2880000000000000562a6968
  | 6 => 0x1ded7fcbc00000000000008876a94c00000000000005153c3c1
  | 7 => 0x7a7a17420000000000000088b9b96

end SealStark.FieldConstants
