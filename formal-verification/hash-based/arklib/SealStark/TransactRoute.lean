import SealStark.InputRouting

/-! Follow the selected key on the seven transitions from NK to NF.
The same NF selector is used for both the absorbed key and the public
digest of this slot. -/

namespace SealStark.PathSchedule.Schedule

open ShareGates (F)
open DirectRootGate (Trace Words)
open NoteCommitments (Digest)
open PermutationRows (digest)
open RouteData.Transact

namespace TransactRoute

def read (r : Words) : Digest := fun i => r (keyColumn + i.val)

def absorb (s : Fin 2) := if s.val = 0 then key0 else key1
def publish (s : Fin 2) := if s.val = 0 then publish0 else publish1

structure Checks (s : Fin 2) (t : Trace) (v : Words) : Prop where
  key : ∀ i, selectKey i (transact.input.periodic (transact.input.key s))
    (t (transact.input.key s)) = 0
  keep : ∀ j : Fin 7, ∀ i, RouteData.Transact.carry i (transact.periodic s (transact.input.key s + j.val))
    (t (transact.input.key s + j.val)) (t (transact.input.key s + j.val + 1)) = 0
  absorb : ∀ i, absorb s i (transact.periodic s (transact.nf s)) (t (transact.nf s)) = 0
  publish : ∀ i, publish s i (transact.periodic s (transact.nf s)) (t (transact.nf s)) v = 0

end TransactRoute

def transactPublication : Publication transact where
  base := publicColumn
  pending := fun s t => t (transact.input.key s) pendingColumn
  checks := TransactRoute.Checks

open TransactRoute in
theorem transactPublication_correct : transactPublication.Correct := by
  intro s t v g
  change TransactRoute.Checks s t v at g
  have last : ∀ j, transact.nf j = transact.input.key j + 7 := by decide
  have keyOn : transact.input.periodic (transact.input.key s) transact.input.keySelect.column = 1 := by
    rw [InputCommitment.Profile.periodic, transact_correct.profile.keyOn, Nat.cast_one]
  have keepOn (j : Fin 7) : transact.periodic s (transact.input.key s + j.val)
      transact.input.keepSelect.column = 1 := by
    have room : ∀ a, transact.input.key a + 7 ≤ transact.input.root.row a := by decide
    have bound := room s
    have active := transact_correct.keepOn s ⟨j.val, by omega⟩
    dsimp only at active
    rw [periodic, active, Nat.cast_one]
  have nfOn : transact.periodic s (transact.nf s) (transact.first s).column = 1 := by
    rw [periodic, transact_correct.firstOn, Nat.cast_one]
  have select : ∀ i a r, selectKey i a r = a transact.input.keySelect.column *
      ((1 - r pendingColumn) * (read r i - digest r i)) := by
    intro i a r; fin_cases i <;> rfl
  have copy : ∀ i a r u, RouteData.Transact.carry i a r u =
      a transact.input.keepSelect.column * (read u i - read r i) := by
    intro i a r u; fin_cases i <;> rfl
  have right : ∀ j i a r, absorb j i a r =
      a (transact.first j).column * (r (8 + i.val) - read r i) := by
    intro j i a r; fin_cases j <;> fin_cases i <;> rfl
  have out : ∀ j i a r w, publish j i a r w =
      a (transact.first j).column * (digest r i - transactPublication.value j w i) := by
    intro j i a r w; fin_cases j <;> fin_cases i <;> rfl
  refine .transact (fun j => read (t (transact.input.key s + j.val))) ?_ ?_ ?_ ?_
  · intro i
    have eq := g.key i
    rw [select, keyOn, one_mul] at eq
    exact eq
  · intro j
    funext i
    have eq := g.keep j i
    rw [copy, keepOn, one_mul] at eq
    exact sub_eq_zero.mp eq
  · funext i
    have eq := g.absorb i
    rw [right, nfOn, one_mul, last] at eq
    rw [last]
    exact sub_eq_zero.mp eq
  · funext i
    have eq := g.publish i
    rw [out, nfOn, one_mul] at eq
    exact sub_eq_zero.mp eq

end SealStark.PathSchedule.Schedule
