module

public import SealPool.RecursiveStatements

/-! Statement absorption in the D1 width-16 Poseidon1 table. The two call
shapes are a 76-element slot and a 16-element ordered pair of digests. The
first row starts with zero capacity. On continuation rows, unexposed rate
lanes and the capacity come from the previous permutation. These are the
non-Merkle, zero-length-tag rows used by hash_base_targets. -/

@[expose] public section

namespace SealPool.StatementSponge

abbrev State (F : Type) := Fin 16 → F

variable {F : Type}

def blocks (values : List F) : List (List F) :=
  (List.range ((values.length+7)/8)).map fun i => (values.drop (8*i)).take 8

/-- The native PaddingFreeSponge overwrites only positions that have a
message element in this block. The remaining positions retain their state. -/
def overwrite (previous : State F) (block : List F) : State F :=
  fun i => block[i.val]?.getD (previous i)

def squeeze (state : State F) : RecursiveStatements.Digest F :=
  Vector.ofFn fun i : Fin 8 => state (i.castLE (by decide))

def sponge (zero : F) (permute : State F → State F) : RecursiveStatements.Sponge F :=
  fun values => squeeze ((blocks values).foldl (fun state b => permute (overwrite state b))
    (fun _ => zero))

structure Row (F : Type) where
  input : State F
  output : State F

/-- The consequences of the permutation subtable and the WitnessChecks
lookups on a row with this fixed statement layout. A fresh row's unexposed
rate lanes need no premise because the first block fills the rate. -/
structure Row.Satisfies (zero : F) (permute : State F → State F)
    (first : Bool) (previous : State F) (block : List F) (row : Row F) : Prop where
  lookup : ∀ i x, block[i.val]? = some x → row.input i = x
  capacityStart : first = true → ∀ i : Fin 16, 8 ≤ i.val → row.input i = zero
  chain : first = false → ∀ i, block[i.val]? = none → row.input i = previous i
  permutation : row.output = permute row.input

/-- Use the controls of consecutive rows of one statement sponge. Each
continuation inherits the output of exactly the preceding row. -/
inductive Run (zero : F) (permute : State F → State F) :
    Bool → State F → List (List F) → List (Row F) → Prop where
  | done : Run zero permute first previous [] []
  | step {first previous block rest row rows}
      (h : Row.Satisfies zero permute first previous block row)
      (tail : Run zero permute false row.output rest rows) :
      Run zero permute first previous (block::rest) (row::rows)

private theorem input_eq {zero : F} {permute : State F → State F}
    {first previous block row}
    (h : Row.Satisfies zero permute first previous block row)
    (full : first = true → block.length = 8) :
    row.input = overwrite (if first then fun _ => zero else previous) block := by
  funext i
  match read : block[i.val]? with
  | some x => simp [overwrite, read, h.lookup i x read]
  | none =>
    simp only [overwrite, read, Option.getD_none]
    cases first
    · exact h.chain rfl i read
    · exact h.capacityStart rfl i (by
        have outside := List.getElem?_eq_none_iff.mp read
        simpa only [full rfl] using outside)

private theorem run_eq {zero : F} {permute : State F → State F}
    {first previous message rows}
    (h : Run zero permute first previous message rows)
    (full : first = true → ∀ b ∈ message.head?, b.length = 8) :
    rows.foldl (fun _ row => row.output) (if first then fun _ => zero else previous) =
      message.foldl (fun state b => permute (overwrite state b))
        (if first then fun _ => zero else previous) := by
  induction h with
  | done => rfl
  | step h _ ih =>
    have out := h.permutation.trans (congrArg permute (input_eq h fun yes => full yes _ rfl))
    simp only [List.foldl_cons]
    rw [← out]
    exact ih (by simp)

private theorem first_full (values : List F) (size : 8 ≤ values.length) :
    ∀ b ∈ (blocks values).head?, b.length = 8 := by
  have pos : 0 < (values.length+7)/8 := by omega
  obtain ⟨n, eq⟩ : ∃ n, (values.length+7)/8 = n+1 := ⟨_, (Nat.succ_pred_eq_of_pos pos).symm⟩
  intro b mem
  unfold blocks at mem
  rw [eq, List.range_succ_eq_map] at mem
  simp at mem
  subst b
  simpa using Nat.min_eq_left size

/-- Any row assignment satisfying the statement wiring yields the same
digest as the native sponge. The permutation itself and the lookup binding
for the supplied lanes remain premises at this interface. -/
theorem digest_eq {zero : F} {permute : State F → State F} {values : List F}
    {rows : List (Row F)} (size : 8 ≤ values.length)
    (checked : Run zero permute true (fun _ => zero) (blocks values) rows) :
    squeeze (rows.foldl (fun _ row => row.output) (fun _ => zero)) = sponge zero permute values :=
  congrArg squeeze (run_eq checked fun _ => first_full _ size)

theorem slot_schedule (slot : RecursiveStatements.Slot F) :
    (blocks slot.toList).map List.length = [8, 8, 8, 8, 8, 8, 8, 8, 8, 4] := by
  simp [blocks, List.map_map, Function.comp_def, List.length_take, List.length_drop]
  decide

theorem pair_schedule (left right : RecursiveStatements.Digest F) :
    (blocks (left.toList ++ right.toList)).map List.length = [8, 8] := by
  simp [blocks, List.map_map, Function.comp_def, List.length_take, List.length_drop]
  decide

theorem slot_digest {zero : F} {permute : State F → State F}
    (slot : RecursiveStatements.Slot F) {rows : List (Row F)}
    (checked : Run zero permute true (fun _ => zero) (blocks slot.toList) rows) :
    squeeze (rows.foldl (fun _ row => row.output) (fun _ => zero)) =
      sponge zero permute slot.toList :=
  digest_eq (by simp) checked

theorem pair_digest {zero : F} {permute : State F → State F}
    (left right : RecursiveStatements.Digest F) {rows : List (Row F)}
    (checked : Run zero permute true (fun _ => zero)
      (blocks (left.toList ++ right.toList)) rows) :
    squeeze (rows.foldl (fun _ row => row.output) (fun _ => zero)) =
      RecursiveStatements.parent (sponge zero permute) left right :=
  digest_eq (by simp) checked

def digestOfRows (zero : F) (rows : List (Row F)) : RecursiveStatements.Digest F :=
  squeeze (rows.foldl (fun _ row => row.output) (fun _ => zero))

open RecursiveStatements (Slots Digest)

/-- The K circuit's sponge tree. At a pair node, the input lookup values are
the exposed outputs of the left and right subcircuits, in that order. -/
inductive TreeRun (zero : F) (permute : State F → State F) :
    {n : Nat} → Slots F n → Digest F → Prop where
  | leaf (slot : RecursiveStatements.Slot F) {rows}
      (checked : Run zero permute true (fun _ => zero) (blocks slot.toList) rows) :
      TreeRun zero permute (.leaf slot) (digestOfRows zero rows)
  | pair {left right : Slots F n} {l r rows}
      (leftRun : TreeRun zero permute left l) (rightRun : TreeRun zero permute right r)
      (checked : Run zero permute true (fun _ => zero) (blocks (l.toList ++ r.toList)) rows) :
      TreeRun zero permute (.pair left right) (digestOfRows zero rows)

/-- The digest wire of any satisfying K sponge tree refines the same digest
used by the recursive statement-binding theorem. Applies at height 3 and 4
for the 8- and 16-slot keys, respectively. -/
theorem tree_digest {zero : F} {permute : State F → State F}
    {values : Slots F n} {out : Digest F} (run : TreeRun zero permute values out) :
    out = RecursiveStatements.digest (sponge zero permute) values := by
  induction run with
  | leaf slot checked => exact slot_digest slot checked
  | @pair d left right l r rows _ _ checked hl hr =>
    rw [RecursiveStatements.digest, ← hl, ← hr]
    exact pair_digest l r checked

/-- L1 exports the digest of the verified client's selected inputs. Each
pair exports the digest of its two children's selected output vectors. -/
theorem verified_tree {zero : F} {permute : State F → State F}
    {values : Slots F n} {out : Digest F} {valid : RecursiveStatements.Slot F → Prop}
    (run : TreeRun zero permute values out) (clients : RecursiveStatements.All valid values) :
    RecursiveStatements.Verified (sponge zero permute) valid n out := by
  induction run with
  | leaf slot checked =>
    rw [digestOfRows, slot_digest slot checked]
    exact .client slot clients
  | @pair n left right l r rows _ _ checked hl hr =>
    rw [digestOfRows, pair_digest l r checked]
    exact .pair (hl clients.1) (hr clients.2)

/-- Compose the K row model and the extracted child statements. A slot
change in K's inputs yields two concrete colliding sponge inputs. -/
theorem verified_slots {zero : F} {permute : State F → State F}
    {values : Slots F n} {out : Digest F} {valid : RecursiveStatements.Slot F → Prop}
    (run : TreeRun zero permute values out)
    (child : RecursiveStatements.Verified (sponge zero permute) valid n out) :
    RecursiveStatements.All valid values ∨
      ∃ verified : Slots F n, RecursiveStatements.All valid verified ∧
        ∃ x ∈ RecursiveStatements.preimages (sponge zero permute) values,
        ∃ y ∈ RecursiveStatements.preimages (sponge zero permute) verified,
          x ≠ y ∧ sponge zero permute x = sponge zero permute y :=
  RecursiveStatements.digest_layer child values (tree_digest run).symm

end SealPool.StatementSponge
