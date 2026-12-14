import SealStark.InputSlot
import SealStark.PendingData
import SealStark.PendingNullifier

/-!
# Reclaimable inputs in the direct transact AIR

The recipient and the refunder need not have the same spending secret.
Both use the output of the pending key row NKP. Recover its index from
the path, its precommitment from CM1 and its scope from the public
words. Follow the selected output through the same registers as NK.
-/

namespace SealStark.PathSchedule.Schedule.TransactPending

open SealPool NoteCommitments
open DirectRootGate (Trace Words)
open PermutationRows (inputs digest)
open ShareGates (F)
open RouteData.Transact (pendingColumn)
open TransactOwner (nk atNkp nkp_active)
open TransactRoute (read)

/-- PK, PAIR, PRE and now NKP. The ordinary certificate only needs the
first three of these hashes. The same bounds and disjointness lemmas
apply with this four-row block. -/
theorem owner_rows : OwnerSchedule transact (fun s => nk s + 1) 4 := by
  constructor <;> decide

/-- The extra equations at NKP, including the incoming pending bit.
The selector comes from the same exported table as the copy to CM1. -/
structure KeyChecks (s : Fin 2) (t : Trace) (v : Words) : Prop where
  hash : SparseRounds.Direct.profile.Checks (t (nk s + 4))
  bit : OwnerData.Transact.pendingCopy (transact.periodic s (nk s + 3))
    (t (nk s + 3)) (t (nk s + 4)) = 0
  tag : PendingData.tag (atNkp s) (t (nk s + 4)) = 0
  scope : ∀ i, PendingData.scope i (atNkp s) (t (nk s + 4)) v = 0
  position : ∀ i, PendingData.position i (atNkp s) (t (nk s + 4)) = 0
  selectKey : ∀ i, PendingData.selectKey i (atNkp s) (t (nk s + 4)) = 0

/-- One trace and one public statement supply all the gates, including
the ordinary input checks shared with the pending case. -/
structure SlotGates (s : Fin 2) (t : Trace) (v : Words) : Prop where
  path : transact.Checks s t
  input : transact.input.Checks s t
  sparse : transact.SparseChecks s t
  roots : transact.input.root.checks s t v
  slot : transactSlot.Checks s t v
  amount : transactAmount.Checks s t
  publication : TransactRoute.Checks s t v
  owner : TransactOwner.Checks s t v
  key : KeyChecks s t v

/-- An enabled input. The gate record also applies to a dummy. -/
structure Checks (s : Fin 2) (t : Trace) (v : Words) : Prop extends SlotGates s t v where
  real : transact.input.root.flag s t ≠ 1

variable {s : Fin 2} {t : Trace} {v : Words}

set_option maxRecDepth 4096 in
private theorem carry_active : ∀ a, transact.periodic a (nk a + 3)
    transact.input.keepSelect.column = 1 := by decide

theorem SlotGates.pending_at_key (g : SlotGates s t v) :
    t (nk s + 4) pendingColumn = transactPublication.pending s t := by
  have copy : ∀ q r u, OwnerData.Transact.pendingCopy q r u =
      q transact.input.keepSelect.column * (u pendingColumn - r pendingColumn) := by
    intros; rfl
  have eq := g.key.bit
  rw [copy, carry_active, one_mul] at eq
  exact (sub_eq_zero.mp eq).trans (TransactOwner.pending_at g.owner 3 (by decide))

theorem SlotGates.position (g : SlotGates s t v) :
    t (nk s + 4) 14 = t (nk s) 9 ∧ t (nk s + 4) 15 = t (nk s) 10 := by
  have stop : ∀ a, nk a + 4 ≤ transact.nf a := by decide
  obtain ⟨lo, hi⟩ := index_before_path transact_correct g.path
    (i := nk s + 4) (Nat.le_add_right _ _) (stop s)
  have low : ∀ q r, PendingData.position 0 q r =
      q OwnerData.Transact.nkpSelector * (r 14 - r transact.lo) := by intros; rfl
  have high : ∀ q r, PendingData.position 1 q r =
      q OwnerData.Transact.nkpSelector * (r 15 - r transact.hi) := by intros; rfl
  have a := g.key.position 0
  have b := g.key.position 1
  rw [low, nkp_active, one_mul] at a
  rw [high, nkp_active, one_mul] at b
  exact ⟨(sub_eq_zero.mp a).trans lo, (sub_eq_zero.mp b).trans hi⟩

/-- The pending key enters the C registers at offset four. There are
three more transitions before NF absorbs it. -/
def SlotGates.keyRows (g : SlotGates s t v) :
    PendingNullifier.Rows directHash (transactSlot.scope v) (inputs (t (nk s + 4)))
      (inputs (t (transact.input.cm s - 1))) (inputs (t (transact.input.cm s)))
      (inputs (t (transact.nf s))) (t (nk s) 9) (t (nk s) 10)
      (transactPublication.pending s t) (transact.input.root.flag s t)
      (transactPublication.value s v) where
  tag := by
    have shape : ∀ q r, PendingData.tag q r =
        q OwnerData.Transact.nkpSelector * (r 0 - 0x4e465035) := by intros; rfl
    have eq := g.key.tag
    rw [shape, nkp_active, one_mul] at eq
    exact sub_eq_zero.mp eq
  scopeLane i := by
    have shape : ∀ j q r w, PendingData.scope j q r w =
        q OwnerData.Transact.nkpSelector * (r (9 + j.val) - transactSlot.scope w j) := by
      intro j q r w; fin_cases j <;> rfl
    have eq := g.key.scope i
    rw [shape, nkp_active, one_mul] at eq
    exact sub_eq_zero.mp eq
  low := g.position.1
  high := g.position.2
  pre := by
    have cm : ∀ i, transact.input.cm i - 1 = nk i + 5 := by decide
    rw [cm]
    exact g.owner.preimage_at_cm
  reg j := read (t (nk s + 4 + j.val))
  pendingKey i := by
    have shape : ∀ j q r, PendingData.selectKey j q r = q OwnerData.Transact.nkpSelector *
        (r pendingColumn * (read r j - digest r j)) := by
      intro j q r; fin_cases j <;> rfl
    have output : digest (t (nk s + 4)) = directHash (inputs (t (nk s + 4))) :=
      SparseRounds.Direct.digest g.key.hash
    have eq := g.key.selectKey i
    rw [shape, nkp_active, one_mul, g.pending_at_key, output] at eq
    exact eq
  keep j := by
    have eq := g.publication.output.1 ⟨4 + j.val, by omega⟩
    simp only [nk, Fin.val_succ, Fin.val_castSucc, ← Nat.add_assoc] at eq ⊢
    exact eq
  key := g.publication.output.2.1
  leaf j := by
    have eq := (transactSlot_correct.link g.input g.slot.forward).forward
    rw [g.sparse.commitment transact_correct] at eq
    rcases InputCommitment.Profile.binary transact_correct.profile g.input with enabled | dummy
    · rw [enabled] at eq
      rw [enabled, sub_zero, one_mul]
      exact sub_eq_zero.mpr (congrFun eq.enabled j)
    · rw [dummy, sub_self, zero_mul]
  publicGate := by
    have output : digest (t (transact.nf s)) = directHash (inputs (t (transact.nf s))) :=
      SparseRounds.Direct.digest (g.sparse 3)
    exact output.symm.trans g.publication.output.2.2

def Checks.Collision (g : Checks s t v) (H : Hash Digest) (notes : List Note) : Prop :=
  NoteAuthentication.SnapshotCollision H directHash (notes.map (commit directHash))
    (directHash (inputs (t (transact.input.cm s)))) (transact.position s t)
    ((List.ofFn (lower transact_correct g.path) ++ List.ofFn (upper transact_correct g.path)).map
      NotePath.sibling)

def spender (s : Fin 2) (t : Trace) := OwnerRows.pk directHash (transact.ordinarySecret s t)

/-- The creation preimage and snapshot are assumptions. A pending flag,
digest, index or path independent of the trace is not required. -/
theorem Checks.certified (g : Checks s t v) (H : Hash Digest)
    (node : ∀ a b, H.out (.node a b) = directHash (pair a b)) (zero : H.zero = 0)
    (notes : List Note) (snapshot : transact.input.root.root v = rootOf H (notes.map (commit directHash)))
    (recipient refundKey : Digest) (blind : OwnerRows.Blind)
    (created : ∀ m, notes[transact.position s t]? = some m →
      m.pre = directHash (OwnerRows.block directHash (.pending recipient refundKey) blind)) :
    PendingNullifier.Certified directHash (transactSlot.scope v) notes (transact.position s t)
      (transactPublication.value s v) (spender s t) (TransactOwner.refund v)
      (.pending recipient refundKey) blind ∨ g.Collision H notes := by
  have commitment := g.sparse.commitment transact_correct
  let decoded := inputRows transact_correct g.path g.input
    (transactSlot_correct.link g.input g.slot.forward) (g.sparse.path transact_correct)
    g.roots commitment snapshot
  have enabled : decoded.dummy = 0 :=
    (InputCommitment.Profile.binary transact_correct.profile g.input).resolve_right g.real
  have gate := InputCommitment.Profile.gate transact_correct.profile g.input
  rw [commitment] at gate
  exact PendingNullifier.certified H directHash node zero notes
    (g.amount.gates transactAmount_correct)
    (g.sparse.note transact_disjoint (g.slot.opening transactSlot_correct)) decoded enabled _
    gate (TransactOwner.correct g.owner) g.keyRows recipient refundKey blind created

/-- Two enabled inputs, possibly in different slots and after later
appends. On the same pending note and scope, the public claim and
refund nullifiers agree, or the traces exhibit an authentication or
opening discrepancy. There is no equality premise on the secrets. -/
theorem claim_refund {s' : Fin 2} {u : Trace} {w : Words}
    (a : Checks s t v) (b : Checks s' u w) (H : Hash Digest)
    (node : ∀ x y, H.out (.node x y) = directHash (pair x y)) (zero : H.zero = 0)
    (notes suffix : List Note)
    (old : transact.input.root.root v = rootOf H (notes.map (commit directHash)))
    (later : transact.input.root.root w = rootOf H ((notes ++ suffix).map (commit directHash)))
    (sameIndex : transact.position s' u = transact.position s t)
    (sameScope : transactSlot.scope w = transactSlot.scope v)
    (claim : TransactOwner.refund v = false) (refund : TransactOwner.refund w = true)
    (recipient refundKey : Digest) (blind : OwnerRows.Blind)
    (created : ∀ m, (notes ++ suffix)[transact.position s t]? = some m →
      m.pre = directHash (OwnerRows.block directHash (.pending recipient refundKey) blind)) :
    a.Collision H notes ∨ b.Collision H (notes ++ suffix) ∨
      (transactPublication.value s v = transactPublication.value s' w ∧
        recipient = spender s t ∧ refundKey = spender s' u) ∨
      ∃ m, notes[transact.position s t]? = some m ∧
        OwnerRows.Discrepancy directHash m (.pending recipient refundKey) blind := by
  have earlier : ∀ m, notes[transact.position s t]? = some m →
      m.pre = directHash (OwnerRows.block directHash (.pending recipient refundKey) blind) := by
    intro m hm
    have inside : transact.position s t < notes.length := by
      by_contra! outside
      simp [List.getElem?_eq_none outside] at hm
    apply created m
    rw [List.getElem?_append_left inside, hm]
  rcases a.certified H node zero notes old recipient refundKey blind earlier with left | bad
  · rcases b.certified H node zero (notes ++ suffix) later recipient refundKey blind
      (by rw [sameIndex]; exact created) with right | bad
    · rw [claim] at left
      rw [refund, sameIndex, sameScope] at right
      exact Or.inr (Or.inr (PendingNullifier.claim_refund left right))
    · exact Or.inr (Or.inl bad)
  · exact Or.inl bad

end SealStark.PathSchedule.Schedule.TransactPending
