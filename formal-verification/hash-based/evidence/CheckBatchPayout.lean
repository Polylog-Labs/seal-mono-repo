import Lean.Data.Json
import SealPool.BatchPayout

/-!
Replay the eight real slots in the 16-slot settlement fixture. Compare the
ordered skip reasons, public payments, settlement counts and leaf growth for
four starting states. This fixture has idle positions only. The Forge test makes ETH
recipients reject the push so it can observe every credit and token movement.
-/

open Lean SealPool.BatchPayout SealPool.BatchStatus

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

private def number (s : String) : Except String Nat := do
  let some n := s.toNat? | throw s!"expected a number, got {s}"
  return n

-- The trace supplies only pre-call root timestamps and spent flags to the
-- classifier. Expiries, refund bits and payouts come from the proof fixture.
private def compare (fixture : Json) (scenario : String) (expectedCount : Nat)
    (log : List String) : Except String Nat := do
  let header :: events := log | throw "empty case"
  let [_, time] := header.splitOn " " | throw "malformed case header"
  let now ← number time
  let slots ← fixture.getObjVal? "slotValues" >>= Json.getArr?
  let sides ← fixture.getObjVal? "meta" >>= Json.getArr?
  let real ← fixture.getObjVal? "real" >>= Json.getNat?
  unless real = 8 && sides.size = real && slots.size = 16 do throw "unexpected batch size"
  let inputs := (events.take real).toArray
  unless inputs.size = real do throw "missing row inputs"
  let mut nullifiers : List (Array Nat) := []
  let mut rows := #[]
  let mut skipped := #[]
  for i in [0:real] do
    let pv ← slots[i]!.getArr? >>= (·.mapM Json.getNat?)
    unless pv.size = 76 do throw "unexpected slot width"
    -- No earlier settlement can change this row's spent status in the fixture.
    for start in [8, 16] do
      let nf := pv.extract start (start + 8)
      if nullifiers.contains nf then throw "fixture repeats a nullifier"
      nullifiers := nf :: nullifiers
    let token ← unpack pv 48 6 27
    unless token < 2^160 do throw "this comparison requires idle positions"
    let assets ← unpack pv 54 8 16
    let recipient ← sides[i]!.getObjVal? "recipient" >>= address
    let relayer ← sides[i]!.getObjVal? "relayer" >>= address
    let fee ← sides[i]!.getObjVal? "fee" >>= Json.getNat?
    unless fee ≤ assets do throw "fee exceeds assets"
    let expiry ← sides[i]!.getObjVal? "expiry" >>= Json.getNat?
    let ["batch-input", index, rootAt, spent] := inputs[i]!.splitOn " "
      | throw "malformed pre-call observation"
    unless index = toString i && (spent == "0" || spent == "1") do throw "invalid row input"
    let atRoot ← number rootAt
    unless (atRoot == 0) == (scenario == "unknown" && i > 0) do
      throw s!"{scenario}: unexpected root state at row {i}"
    let wasSpent := scenario == "expired" || (scenario == "spent" && i == 2)
    unless (spent == "1") == wasSpent do throw s!"{scenario}: unexpected spent flag at row {i}"
    if scenario == "spent" && now != expiry then throw "expected the expiry boundary"
    if scenario == "expired" && now != expiry + 1 then throw "expected replay after expiry"
    let result := classify atRoot now expiry (spent == "1") (pv[75]! != 0) false
    if result != .settled then
      skipped := skipped.push s!"batch-skip {i} {result.code}"
    else if assets ≠ 0 then
      rows := rows.push (Row.mk token recipient relayer assets fee false)
  let payments := (grouped empty rows.toList).filter (·.amount != 0)
  let done := real - skipped.size
  unless done == expectedCount do throw s!"{scenario}: unexpected settled count {done}"
  let observed := events.drop real
  let summary := s!"batch-total {done} {skipped.size} {3 * done}"
  unless observed.getLast? == some summary do throw s!"{scenario}: expected {summary}"
  unless observed.length == skipped.size + payments.length + 1 do
    throw s!"{scenario}: unexpected event count"
  unless observed.filter (·.startsWith "batch-skip ") == skipped.toList do
    throw s!"{scenario}: skip reasons differ"
  let expected := payments.map fun p => s!"batch-payment {p.token} {p.payee} {p.amount}"
  unless observed.filter (·.startsWith "batch-payment ") == expected do
    throw s!"{scenario}: payment amounts, recipients or order differ"
  return payments.length

def main (args : List String) : IO Unit := do
  let [fixture, trace] := args | throw (IO.userError "expected batch.json and the Forge log")
  let source ← IO.ofExcept (Json.parse (← IO.FS.readFile fixture))
  let lines := (← IO.FS.readFile trace).splitOn "\n"
  let events := (lines.map (·.trimAscii.toString)).filter (·.startsWith "batch-")
  let cases := (String.intercalate "\n" events).splitOn "batch-case "
  unless cases.length = 5 && cases.head? == some "" do
    throw (IO.userError "expected four batch traces")
  for (name, count) in [("all", 8), ("spent", 7), ("unknown", 1), ("expired", 0)] do
    let [entry] := cases.filter (·.startsWith (name ++ " "))
      | throw (IO.userError s!"expected one {name} case")
    let payments ← IO.ofExcept (compare source name count (entry.trimAscii.toString.splitOn "\n"))
    IO.println s!"{name} matched the trace ({count} settled, {8 - count} skipped, {payments} payments)."
