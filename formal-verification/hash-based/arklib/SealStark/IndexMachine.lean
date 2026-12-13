module

public import SealStark.QueryIndexBytes

/-! The straight-line EVM fragment used to reverse FRI indices.
The head of each list is the next byte or the top word. The interpreter stops
on a missing operand, unsupported opcode or incomplete immediate. -/

@[expose] public section

namespace SealStark.IndexMachine

abbrev Word := BitVec 256
abbrev Code := List UInt8
abbrev Stack := List Word

def push (n : Nat) (tail : Code) (s : Stack) : Option (Code × Stack) :=
  some (tail, BitVec.ofNat 256 n :: s)

/-- PUSH immediates are big endian. The shift count is the top operand.
DUP and SWAP are numbered from one, as in the opcode names. -/
def step : Code → Stack → Option (Code × Stack)
  | 0x60 :: a :: t, s => push a.toNat t s
  | 0x61 :: a :: b :: t, s => push (a.toNat * 256 + b.toNat) t s
  | 0x62 :: a :: b :: c :: t, s => push ((a.toNat * 256 + b.toNat) * 256 + c.toNat) t s
  | 0x63 :: a :: b :: c :: d :: t, s =>
    push (((a.toNat * 256 + b.toNat) * 256 + c.toNat) * 256 + d.toNat) t s
  | 0x16 :: t, a :: b :: s => some (t, (a &&& b) :: s)
  | 0x17 :: t, a :: b :: s => some (t, (a ||| b) :: s)
  | 0x1b :: t, n :: x :: s => some (t, (x <<< n.toNat) :: s)
  | 0x1c :: t, n :: x :: s => some (t, (x >>> n.toNat) :: s)
  | op :: t, s => do
    if 0x80 ≤ op && op ≤ 0x8f then
      return (t, (← s[op.toNat - 0x80]?) :: s)
    if 0x90 ≤ op && op ≤ 0x9f then
      let a :: xs := s | none
      let i := op.toNat - 0x90
      return (t, (← xs[i]?) :: xs.set i a)
    none
  | [], _ => none

/-- A supported binary op frees one slot. PUSH and DUP consume one, and
SWAP preserves the depth. An unsupported opcode cannot pass `step`. -/
def slots (op : UInt8) (free : Nat) : Option Nat :=
  if op < 0x60 then some (free + 1)
  else if op < 0x90 then
    match free with
    | 0 => none
    | n + 1 => some n
  else some free

/-- Execute an exact number of instructions with a budget of free stack slots.
The current program counter is represented by the unconsumed code suffix. -/
def run : Nat → Code → Stack → Nat → Option (Code × Stack × Nat)
  | 0, bytes, s, free => some (bytes, s, free)
  | n + 1, op :: bytes, s, free => do
    let (next, t) ← step (op :: bytes) s
    let remaining ← slots op free
    run n next t remaining
  | _ + 1, [], _, _ => none

end SealStark.IndexMachine
