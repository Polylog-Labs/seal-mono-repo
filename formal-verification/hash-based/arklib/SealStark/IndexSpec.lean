module
public import SealStark.IndexMachine

@[expose] public section

namespace SealStark.IndexMachine
open QueryIndexBytes

/-- The optimizer carries the two halves separately, delaying masks.
The first three pairs of masks and shifts are shared by both forms. -/
def halves (x : Word) : Word × Word :=
  let l := x <<< 1
  let r := x >>> 1
  let a := ((l &&& 0xaaaaaaaa) ||| (r &&& 0x55555555)) >>> 2
  let b := ((r &&& 0x11111111) ||| (l &&& 0x22222222)) <<< 2
  let c := (b ||| (a &&& 0x33333333)) >>> 4
  let d := ((a &&& 0x03030303) ||| (b &&& 0x0f0f0f0f)) <<< 4
  let e := (d ||| (c &&& 0x0f0f0f0f)) >>> 8
  let f := ((c &&& 0x000f000f) ||| (d &&& 0x00ff00ff)) <<< 8
  (e, f)

def directWord (c : Bool) (x : Word) : Word :=
  let (e, f) := halves x
  let hi := ((e &&& 0xff) ||| (f &&& 0xffff)) <<< 16
  let lo := (f ||| (e &&& 0x00ff00ff)) >>> 16
  (hi ||| lo) >>> (if c then 12 else 13 : Nat)

def rootWord (x : Word) : Word :=
  let (e, f) := halves x
  let y := f ||| (e &&& 0x00ff00ff)
  ((y <<< 16) &&& 0xffff0000) ||| (y >>> 16)

def directCode (c : Bool) := if c then consolidate else transact

/- Kernel reduction decodes every byte, including immediates. Both executions
leave the entire stack suffix and following code untouched. -/
set_option maxRecDepth 8192
set_option maxHeartbeats 800000

theorem root_run (x : Word) (s : Stack) (tail : Code) (room : Nat) :
    run 71 (root ++ tail) (x :: s) (room + 6) =
      some (tail, rootWord x :: s, room + 6) := by rfl

theorem direct_run (c : Bool) (x : Word) (s : Stack) (tail : Code) (room : Nat) :
    run 79 (directCode c ++ tail) (x :: s) (room + 6) =
      some (tail, directWord c x :: s, room + 6) := by
  cases c <;> rfl

theorem root_needs_six (x : Word) (s : Stack) (tail : Code) :
    run 71 (root ++ tail) (x :: s) 5 = none := by rfl

theorem direct_needs_six (c : Bool) (x : Word) (s : Stack) (tail : Code) :
    run 79 (directCode c ++ tail) (x :: s) 5 = none := by
  cases c <;> rfl

end SealStark.IndexMachine
