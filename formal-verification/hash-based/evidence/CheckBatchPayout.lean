import Lean.Data.Json
import SealPool.BatchPayout

/-!
Replay the eight real slots in the 16-slot settlement fixture. This particular
run settles all eight slots, with idle payouts only. The Forge test makes ETH
recipients reject the push so it can observe every credit and token movement.
-/

open Lean SealPool.BatchPayout

private def address (field : Json) : Except String Nat := do
  let s ← field.getStr?
  unless s.length = 42 && s.startsWith "0x" do throw "expected a 20-byte address"
  let mut n := 0
  for c in s.toLower.toList.drop 2 do
    if '0' ≤ c && c ≤ '9' then n := n * 16 + (c.toNat - '0'.toNat)
    else if 'a' ≤ c && c ≤ 'f' then n := n * 16 + 10 + (c.toNat - 'a'.toNat)
    else throw "invalid address"
  return n

-- TransactPV.positionId and TransactPV.publicOut, in canonical field representation.
private def unpack (pv : Array Nat) (start count bits : Nat) : Except String Nat := do
  let mut word := 0
  for i in [0:count] do
    let some x := pv[start+i]? | throw "truncated public values"
    unless x < 2^bits do throw "noncanonical limb"
    word := word + x * 2^(bits*i)
  return word

private def payments (fixture : Json) : Except String (List Transfer) := do
  let slots ← fixture.getObjVal? "slotValues" >>= Json.getArr?
  let sides ← fixture.getObjVal? "meta" >>= Json.getArr?
  let real ← fixture.getObjVal? "real" >>= Json.getNat?
  unless real = 8 && sides.size = real && slots.size = 16 do throw "unexpected batch size"
  let mut rows := #[]
  for i in [0:real] do
    let pv ← slots[i]!.getArr? >>= (·.mapM Json.getNat?)
    unless pv.size = 76 do throw "unexpected slot width"
    let token ← unpack pv 48 6 27
    unless token < 2^160 do throw "this comparison requires idle positions"
    let assets ← unpack pv 54 8 16
    let recipient ← sides[i]!.getObjVal? "recipient" >>= address
    let relayer ← sides[i]!.getObjVal? "relayer" >>= address
    let fee ← sides[i]!.getObjVal? "fee" >>= Json.getNat?
    unless fee ≤ assets do throw "fee exceeds assets"
    if assets ≠ 0 then rows := rows.push (Row.mk token recipient relayer assets fee)
  return (grouped empty rows.toList).filter (·.amount != 0)

def main (args : List String) : IO Unit := do
  let [fixture, trace] := args | throw (IO.userError "expected batch.json and the Forge log")
  let source ← IO.FS.readFile fixture
  let expected ← IO.ofExcept (Json.parse source >>= payments)
  let lines := (← IO.FS.readFile trace).splitOn "\n"
  let events := (lines.map (·.trimAscii.toString)).filter (·.startsWith "batch-payment ")
  unless events.length = expected.length do
    throw (IO.userError s!"expected {expected.length} payments, got {events.length}")
  for p in expected, line in events, i in [0:expected.length] do
    let want := s!"batch-payment {p.token} {p.payee} {p.amount}"
    unless line = want do throw (IO.userError s!"payment {i}: expected {want}, got {line}")
  IO.println s!"Matched all {events.length} batch payments in order."
