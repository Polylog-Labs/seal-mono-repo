module

@[expose] public section

namespace SealStark.VerifierMul

/-- Byte offsets and extension-element counts for the two ranges scanned at
the start of the generated transcript, relative to the proof's data pointer. -/
structure OpeningLayout where
  start : Nat
  terminals : Nat
  opened : Nat
  finalAt : Nat
  finalCount : Nat

inductive Profile where | transact | consolidate | root16

def Profile.layout : Profile → OpeningLayout
  | .transact => ⟨96, 0, 514, 10472, 1⟩
  | .consolidate => ⟨96, 0, 512, 10464, 1⟩
  | .root16 => ⟨96, 6, 1219, 24852, 1⟩

/-- Input-tree geometry and FRI folding schedule from the direct verifier keys. -/
structure LeafLayout where
  logLde : Nat
  inputBytes : List Nat
  logArities : List Nat

def directLeaves (consolidate : Bool) : LeafLayout :=
  if consolidate then ⟨20, [60,864,480], [3,3,3,1]⟩ else ⟨19, [60,868,480], [3,3,3]⟩

/-- For each FRI commitment: query-index right shift and binary tree height. -/
def LeafLayout.friPaths (l : LeafLayout) : List (Nat × Nat) :=
  go 0 l.logArities
where
  go (shift : Nat) : List Nat → List (Nat × Nat)
    | [] => []
    | a :: rest =>
      let next := shift+a
      (next, l.logLde-next) :: go next rest

def queryOffset (c : Bool) : Nat :=
  let p : Profile := if c then .consolidate else .transact
  p.layout.finalAt + 24

def queryStride (c : Bool) : Nat :=
  let layout := directLeaves c
  layout.inputBytes.sum + (layout.logArities.map (fun a => 20*2^a)).sum

def siblingOffset (c : Bool) : Nat := queryOffset c + 17 * queryStride c

def memoryBase (consolidate : Bool) : Nat := if consolidate then 0x640 else 0x620
def powerOffset (consolidate high : Bool) : Nat :=
  (if consolidate then 868 else 852) + (if high then 4096 else 0)
def powerRows (consolidate high : Bool) : Nat :=
  if high && !consolidate then 512 else 1024

/-- The Ethereum 16-slot settlement root and the separate native 8-slot reference. -/
abbrev rootQueries : Nat := 22
abbrev referenceQueries : Nat := 20
def rootPowBits : Nat := 24

/-- Word-aligned scratch intervals for transcript queries and their sort permutation. -/
def rootIndexBase : Nat := 0x2a0
def rootPermutationBase : Nat := 0x560

def rootQueryOffset : Nat := 25372
def rootQueryStride : Nat := 2764
def rootSiblingOffset : Nat := rootQueryOffset + rootQueries * rootQueryStride

/-- Four wide powers of α use ten words each, before the adjacent ladder. -/
def rootAlphaBase : Nat := 0x9c0
def rootLadderBase : Nat := rootAlphaBase + 4 * 10 * 32

/-- The root verifier keeps the fold on the stack. The row precedes the β weights. -/
def rootRowBase : Nat := 0x4b80
def rootWeightsBase : Nat := 0x4c60

/-- Inverse fourth and eighth roots used by the unrolled butterflies. -/
def rootGi4 : Nat := 16711679
def rootGi8 : Nat := 1739704753

/-- u32 table rows in the first data contract of each settlement verifier. -/
def rootHeights : List Nat := [24,22,20,19,15,8]

/-- Within each input tree, slots follow the height table in order. -/
def rootInputSlot (tree heightIndex : Nat) : Nat :=
  tree * rootHeights.length + heightIndex

def rootLogArities : List Nat := [2,2,1,3,1,3,3,1]
def rootRollIn : List Nat := [2,3,4,0,5,0,0,6]

end SealStark.VerifierMul
