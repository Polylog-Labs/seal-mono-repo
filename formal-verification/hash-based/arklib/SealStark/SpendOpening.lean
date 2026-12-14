import SealStark.PendingSlot

/-!
# Recover a spend directly from the selected equations

A successful opening supplies its own note, amount and owner. We do not
need to assume the existence of a ledger of opened notes, or a specific
opening at creation, to compare two spends of the same position.
-/

namespace SealStark.PathSchedule.Schedule.SpendOpening

open NoteCommitments
open DirectRootGate (Trace Words)
open PermutationRows (inputs)
open OwnerRows (Owner Blind)
open PendingNullifier (Scope)

/-- What can be read off the checked rows, before comparison with a pool. -/
structure Opening where
  position : Nat
  note : Note
  owner : Owner
  blind : Blind
  secret : Digest
  siblings : List Digest

def Opening.value (x : Opening) (scope : Scope) : Digest :=
  match x.owner with
  | .ordinary _ => OrdinaryNullifier.publicValue directHash x.note x.secret scope x.position
  | .pending _ _ => PendingNullifier.publicValue directHash x.note scope x.position

/-- The sibling path and the nullifier have the same index. The secret
used in PK is also the one used to derive an ordinary nullifier. -/
structure Opening.Valid (x : Opening) (H : SealPool.Hash Digest)
    (root : Digest) (scope : Scope) (refund : Bool) (published : Digest) : Prop where
  member : SealPool.MemberPath H root (commit directHash x.note) x.position x.siblings
  nonzero : commit directHash x.note ≠ 0
  pre : x.note.pre = directHash (OwnerRows.block directHash x.owner x.blind)
  allowed : OwnerRows.permits (OwnerRows.pk directHash x.secret) refund x.owner
  publicWord : published = x.value scope

variable {n : Nat} {d : Schedule n} {p : Slot d} {a : Amount p}
  {q : Publication d} {auth : Authorization q} {s : Fin n} {t : Trace} {v : Words}

/-- Selected equations shared by both direct layouts. -/
structure Gates (a : Amount p) (auth : Authorization q) (s : Fin n) (t : Trace) (v : Words) : Prop where
  path : d.Checks s t
  input : d.input.Checks s t
  sparse : d.SparseChecks s t
  roots : d.input.root.checks s t v
  slot : p.Checks s t v
  amount : a.Checks s t
  publication : q.checks s t v
  owner : auth.checks s t v
  real : d.input.root.flag s t ≠ 1

/-- Consolidation never selects NKP. Transact supplies its NKP equations
even if the row turns out to describe an ordinary note. -/
def PendingKey (d : Schedule n) (p : Slot d) (q : Publication d)
    (s : Fin n) (t : Trace) (v : Words) : Prop :=
  q.pending s t = 1 →
  ∃ nk, Nonempty (PendingNullifier.Rows directHash (p.scope v) nk
    (inputs (t (d.input.cm s - 1))) (inputs (t (d.input.cm s))) (inputs (t (d.nf s)))
    (t (d.input.key s) 9) (t (d.input.key s) 10) 1 (d.input.root.flag s t) (q.value s v))

/-- The amounts here come from the bit and carry registers of this
trace. The theorem does not assume they equal a supplied note. -/
def Extracted (p : Slot d) (auth : Authorization q) (s : Fin n) (t : Trace)
    (v : Words) (H : SealPool.Hash Digest) (x : Opening) : Prop :=
  x.Valid H (d.input.root.root v) (p.scope v) (auth.refund v) (q.value s v) ∧
  x.position = d.position s t ∧ x.secret = d.ordinarySecret s t ∧
  x.note.asset = p.asset s t ∧
  (x.note.shares.val : Int) = SealPool.ShareCarries.netValue
    (fun k => ShareGates.rep (p.registers t (d.input.cm s) k)) 0 8

theorem Gates.extract (g : Gates a auth s t v)
    (ok : d.Correct) (layout : p.Correct) (range : a.Correct) (pub : q.Correct)
    (policy : auth.Correct) (apart : d.DisjointInputs) (pending : PendingKey d p q s t v)
    (H : SealPool.Hash Digest)
    (node : ∀ x y, H.out (.node x y) = directHash (pair x y)) :
    ∃ x, Extracted p auth s t v H x ∧ OwnerRows.kind x.owner = q.pending s t := by
  have commitment := g.sparse.commitment ok
  let path := inputRows ok g.path g.input (layout.link g.input g.slot.forward)
    (g.sparse.path ok) g.roots commitment rfl
  have enabled : d.input.root.flag s t = 0 :=
    (InputCommitment.Profile.binary ok.profile g.input).resolve_right g.real
  obtain ⟨m, asset, pre, shares, _, cm⟩ := NoteCommitments.opens
    (g.amount.gates range) (g.sparse.note apart (g.slot.opening layout))
  obtain ⟨creator, blind, kind, allowed, opening⟩ := OwnerRows.opens (policy g.owner)
  refine ⟨⟨d.position s t, m, creator, blind, d.ordinarySecret s t, path.siblings⟩,
    ⟨⟨?_, ?_, pre.trans opening, allowed, ?_⟩, rfl, rfl, asset, shares⟩, kind⟩
  · change SealPool.MemberPath H _ (commit directHash m) _ _
    rw [cm]
    exact path.member H node g.real
  · change commit directHash m ≠ 0
    rw [cm, ← commitment]
    exact (InputCommitment.Profile.gate ok.profile g.input).nonzero enabled
  · have lo : t (d.input.key s) 9 = ((d.position s t % 65536 : Nat) : ShareGates.F) :=
      path.index_words.1
    have hi : t (d.input.key s) 10 = ((d.position s t / 65536 : Nat) : ShareGates.F) :=
      path.index_words.2
    cases creator with
    | ordinary recipient =>
      change (0 : ShareGates.F) = q.pending s t at kind
      have route := g.sparse.route (pub g.publication)
      rw [← kind] at route
      have forward : NotePath.Forward (d.input.root.flag s t)
          (directHash (inputs (t (d.input.cm s)))) (left (inputs (t (d.nf s)))) := path.forward
      rw [enabled] at forward
      have key : OrdinaryNullifier.Rows directHash (p.scope v) (inputs (t (d.input.key s)))
          (inputs (t (d.input.cm s))) (inputs (t (d.nf s))) (d.ordinarySecret s t)
          (t (d.input.key s) 9) (t (d.input.key s) 10) 0 0 (q.value s v) :=
        ⟨by rw [zero_mul, add_zero]; exact g.slot.enabled layout ok g.input g.real,
          rfl, rfl, rfl, g.slot.context layout ok, forward, route⟩
      change _ = OrdinaryNullifier.publicValue directHash m _ _ (d.position s t)
      rw [key.output, OrdinaryNullifier.publicValue, cm, lo, hi]
    | pending recipient refundKey =>
      obtain ⟨nk, ⟨key⟩⟩ := pending kind.symm
      rw [enabled] at key
      change _ = PendingNullifier.publicValue directHash m _ (d.position s t)
      rw [key.output, PendingNullifier.publicValue, cm, pre, lo, hi]

theorem transact_extract {s : Fin 2} (g : TransactPending.Checks s t v)
    (H : SealPool.Hash Digest) (node : ∀ x y, H.out (.node x y) = directHash (pair x y)) :
    ∃ x, Extracted transactSlot transactOwner s t v H x ∧
      OwnerRows.kind x.owner = transactPublication.pending s t := by
  have shared : Gates transactAmount transactOwner s t v :=
    ⟨g.path, g.input, g.sparse, g.roots, g.slot, g.amount, g.publication, g.owner, g.real⟩
  refine shared.extract transact_correct transactSlot_correct transactAmount_correct
    transactPublication_correct TransactOwner.correct transact_disjoint ?_ H node
  intro one
  have key := g.keyRows
  rw [one] at key
  exact ⟨_, ⟨key⟩⟩

theorem consolidate_extract {s : Fin 8} (g : Gates consolidateAmount consolidateOwner s t v)
    (H : SealPool.Hash Digest) (node : ∀ x y, H.out (.node x y) = directHash (pair x y)) :
    ∃ x, Extracted consolidateSlot consolidateOwner s t v H x ∧
      OwnerRows.kind x.owner = 0 := by
  refine g.extract consolidate_correct consolidateSlot_correct consolidateAmount_correct
    ConsolidateRoute.correct ConsolidateOwner.correct consolidate_disjoint ?_ H node
  exact fun impossible => (zero_ne_one impossible).elim

end SealStark.PathSchedule.Schedule.SpendOpening
