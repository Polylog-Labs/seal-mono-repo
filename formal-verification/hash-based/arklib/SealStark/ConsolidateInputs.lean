import SealPool.ConsolidateRows
import SealStark.ConsolidateKeys
import SealStark.OutputStatement

/-!
# Eight ordinary inputs from one authenticated prefix

Each slot is either padding with a zero amount or an opening of a ledger
note. An inconsistency must exhibit two colliding blocks in the selected
path or commitment. The eight charged nullifiers identify distinct *real*
indices even when two different leaves hold the same commitment.
-/

namespace SealStark.ConsolidateSettlement

open NoteCommitments PathSchedule PathSchedule.Schedule
open SpendOpening.Consolidation
open DirectRootGate (Trace Words)
open ConsolidateOwner (secret owner)
open SealPool.ShareCarries (netValue)

variable {H : SealPool.Hash Digest} {notes : List Note} {poolScope : Nat}
  {pv : Public} {t : Trace} {v : Words} {i : Fin 8}

def dummy (t : Trace) (i : Fin 8) : Prop := consolidate.input.root.flag i t = 1

def amount (t : Trace) (i : Fin 8) : Int :=
  netValue (fun k => ShareGates.rep (consolidateSlot.registers t (consolidate.input.cm i) k)) 0 8

def asset (t : Trace) := AssetRows.atRow consolidateSlot t 0

/-- The forwarded amount must also be checked for slots without a path. -/
structure SlotChecks (i : Fin 8) (t : Trace) (v : Words) : Prop where
  input : consolidate.input.Checks i t
  forward : consolidateSlot.forwarding i t
  enabled : ¬ dummy t i → SpendOpening.Gates consolidateAmount consolidateOwner i t v

theorem SlotChecks.zero (g : SlotChecks i t v) (off : dummy t i) : amount t i = 0 := by
  have lanes (k : Nat) (hk : k < 8) :
      ShareGates.rep (consolidateSlot.registers t (consolidate.input.cm i) k) = 0 := by
    have gate := (consolidateSlot_correct.link g.input g.forward).zero ⟨k, hk⟩
    unfold dummy at off
    rw [off, one_mul] at gate
    simp [gate, ShareGates.rep]
  have zero (n j : Nat) (bound : j + n ≤ 8) :
      netValue (fun k => ShareGates.rep (consolidateSlot.registers t (consolidate.input.cm i) k))
        j n = 0 := by
    induction n generalizing j with
    | zero => rfl
    | succ n ih => rw [netValue, lanes j (by omega), ih (j+1) (by omega)]; simp
  exact zero 8 0 (by decide)

/-- The ordinary opening is determined by the common key, up to a
collision in the ownership blocks of two different openings. -/
def Owned (t : Trace) (m : Note) : Prop :=
  ∃ b, m.pre = directHash (OwnerRows.block directHash (owner t) b) ∧
    ∀ o d, m.pre = directHash (OwnerRows.block directHash o d) →
      o = owner t ∨ OwnerRows.Conflicting directHash (owner t) o b d

theorem owned {m : Note} {b : OwnerRows.Blind}
    (h : m.pre = directHash (OwnerRows.block directHash (owner t) b)) : Owned t m := by
  refine ⟨b, h, fun o d other => ?_⟩
  exact (OwnerRows.binding directHash _ _ _ _ (h.symm.trans other)).imp_left Eq.symm

def Spent (notes : List Note) (t : Trace) (poolScope : Nat) (pv : Public) (i : Fin 8) : Prop :=
  ∃ m, notes[consolidate.position i t]? = some m ∧
    m.asset = asset t ∧ (m.shares.val : Int) = amount t i ∧ Owned t m ∧
    nullifier pv i = OrdinaryNullifier.publicValue directHash m (secret t)
      (TransactPending.scopeWords poolScope) (consolidate.position i t)

/-- The counterexample concerns this slot's opened path or the two
commitments at the index selected by its own NK row. -/
def Conflict (H : SealPool.Hash Digest) (notes : List Note) (t : Trace) (v : Words)
    (i : Fin 8) : Prop :=
  ¬ dummy t i ∧ ∃ x, SpendOpening.Extracted consolidateSlot consolidateOwner i t v H x ∧
    (NoteAuthentication.SnapshotCollision H directHash (notes.map (commit directHash))
        (commit directHash x.note) x.position x.siblings ∨
     ∃ m, notes[x.position]? = some m ∧ Collision directHash x.note m)

private theorem locate {x : SpendOpening.Opening}
    (node : ∀ a b, H.out (.node a b) = directHash (pair a b)) (zero : H.zero = 0)
    (snapshot : consolidate.input.root.root v =
      SealPool.rootOf H (notes.map (commit directHash)))
    (on : ¬ dummy t i)
    (ex : SpendOpening.Extracted consolidateSlot consolidateOwner i t v H x) :
    notes[x.position]? = some x.note ∨ Conflict H notes t v i := by
  have member := ex.1.member
  rw [snapshot] at member
  rcases NoteAuthentication.snapshot H directHash node _ member with eq | collision
  · rw [List.getD_eq_getElem?_getD, List.getElem?_map] at eq
    cases found : notes[x.position]? with
    | none =>
      rw [found, zero] at eq
      exact (ex.1.nonzero eq).elim
    | some m =>
      have same : commit directHash x.note = commit directHash m := by simpa [found] using eq
      rcases commitment_binding directHash _ _ same with sameNote | conflict
      · exact .inl (congrArg some sameNote.symm)
      · exact .inr ⟨on, x, ex, .inr ⟨m, found, conflict⟩⟩
  · exact .inr ⟨on, x, ex, .inl collision⟩

theorem SlotChecks.spent (g : SlotChecks i t v) (on : ¬ dummy t i)
    (keys : ConsolidateOwner.Continuity t)
    (stable : AssetRows.Stable consolidate AssetData.Consolidate.keep t)
    (read : Reads v pv) (scope : ScopeMatches pv poolScope)
    (node : ∀ a b, H.out (.node a b) = directHash (pair a b)) (zero : H.zero = 0)
    (snapshot : (statement pv poolScope).root =
      SealPool.rootOf H (notes.map (commit directHash))) :
    Spent notes t poolScope pv i ∨ Conflict H notes t v i := by
  have gates := g.enabled on
  obtain ⟨x, ex, kind⟩ := SpendOpening.consolidate_extract gates H node
  obtain ⟨root, scopedWords, nf⟩ := read.fields scope i
  rcases locate node zero (root.symm.trans snapshot) on ex with found | conflict
  · have key := ex.2.2.1.trans (keys.input (s := i) gates.owner)
    have recipient : x.owner = owner t := by
      have permits := ex.1.allowed
      rw [key] at permits
      cases h : x.owner with
      | ordinary p =>
        rw [h] at permits
        exact congrArg OwnerRows.Owner.ordinary permits
      | pending => rw [h] at kind; exact (one_ne_zero kind).elim
    refine .inl ⟨x.note, ?_, ex.2.2.2.1.trans (AssetRows.consolidate_input stable i),
      ex.2.2.2.2, owned (b := x.blind) ?_, ?_⟩
    · rw [← ex.2.1]
      exact found
    · rw [← recipient]
      exact ex.1.pre
    · have published : nullifier pv i = consolidatePublication.value i v := by
        change (List.ofFn (nullifier pv))[i.val]? = _ at nf
        rw [List.getElem?_eq_getElem (by rw [List.length_ofFn]; exact i.isLt),
          List.getElem_ofFn] at nf
        exact Option.some.inj nf
      rw [published, ex.1.publicWord, SpendOpening.Opening.value, recipient, key,
        ex.2.1, scopedWords]
      rfl
  · exact .inr conflict

end SealStark.ConsolidateSettlement
