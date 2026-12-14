import SealStark.InputOwner
import SealStark.TransactRoute

/-!
# The transact owner

Follow NK → PK → PAIR → PRE → NKP → CM1. The pending bit is the
same cell that selects the nullifier key. The public refund word is
checked on the first row. The NKP input forwards the precommitment,
so this argument needs no assertion about the output of NKP.
-/

namespace SealStark.PathSchedule.Schedule

open ShareGates (F)
open DirectRootGate (Trace Words)
open NoteCommitments (left right preimage)
open PermutationRows (digest inputs)
open SparseRounds.Direct (profile)
open OwnerData.Transact
open RouteData.Transact (pendingColumn)

namespace TransactOwner

def nk (s : Fin 2) := transact.input.key s

def atNk (s : Fin 2) := transact.input.periodic (nk s)
def atPk (s : Fin 2) := Authorization.selector pkSelector pkPeriod (nk s + 1)
def atPair (s : Fin 2) := Authorization.selector pairSelector pairPeriod (nk s + 2)
def atPre (s : Fin 2) := Authorization.selector preSelector prePeriod (nk s + 3)
def atNkp (s : Fin 2) := Authorization.selector nkpSelector nkpPeriod (nk s + 4)

/-- At the first point, the selector polynomial (X^n - 1)/(X - 1)
is the sum of n ones. It is unnormalized in the direct verifier. -/
def firstAtOne : F := ∑ j ∈ Finset.range transact.input.rows, (1 : F) ^ j

def refund (v : Words) : Bool := decide (v refundColumn = 1)

structure Checks (s : Fin 2) (t : Trace) (v : Words) : Prop where
  rows : ∀ i : Fin 3, profile.Checks (t (nk s + 1 + i.val))
  publicBit : refundBit firstAtOne v = 0
  pending : pendingBit (atNk s) (t (nk s)) = 0
  hold : ∀ i : Fin 3, let row := nk s + i.val
    pendingCopy (transact.periodic s row) (t row) (t (row + 1)) = 0
  copy : ∀ j, secret j (atNk s) (t (nk s)) (t (nk s + 1)) = 0
  tag : keyTag (atPk s) (t (nk s + 1)) = 0
  pad : ∀ j, padding j (atPk s) (t (nk s + 1)) = 0
  pay : ∀ j, recipient j (atPk s) (t (nk s + 1)) (t (nk s + 2)) v = 0
  back : ∀ j, refundKey j (atPk s) (t (nk s + 1)) (t (nk s + 2)) v = 0
  choose : ∀ j, selectOwner j (atPair s) (t (nk s + 2)) (t (nk s + 3)) = 0
  pre : preTag (atPre s) (t (nk s + 3)) = 0
  chain : ∀ j, toNkp j (atPre s) (t (nk s + 3)) (t (nk s + 4)) = 0
  cm : ∀ j, toCm j (atNkp s) (t (nk s + 4)) (t (nk s + 5)) = 0

variable {s : Fin 2} {t : Trace} {v : Words}

private theorem nk_active (s : Fin 2) : atNk s transact.input.keySelect.column = 1 := by
  rw [atNk, nk, InputCommitment.Profile.periodic, transact_correct.profile.keyOn, Nat.cast_one]

set_option maxRecDepth 4096 in
private theorem active : ∀ i, atPk i pkSelector = 1 ∧ atPair i pairSelector = 1 ∧
    atPre i preSelector = 1 ∧ atNkp i nkpSelector = 1 := by decide

set_option maxRecDepth 4096 in
private theorem keep_active : ∀ a, ∀ j : Fin 3,
    transact.periodic a (nk a + j.val) transact.input.keepSelect.column = 1 := by decide

theorem refund_value (g : Checks s t v) : v refundColumn = OwnerRows.flag (refund v) := by
  have first : firstAtOne = 256 := by
    simp [firstAtOne]
    rfl
  have h := g.publicBit
  rw [refundBit, first] at h
  have bit := (mul_eq_zero.mp h).resolve_left (by decide)
  rcases mul_eq_zero.mp bit with zero | one
  · simp [refund, OwnerRows.flag, zero]
  · simp [refund, OwnerRows.flag, sub_eq_zero.mp one]

theorem pending_at (g : Checks s t v) (i : Nat) (le : i ≤ 3) :
    t (nk s + i) pendingColumn = transactPublication.pending s t := by
  induction i with
  | zero => rfl
  | succ i ih =>
    have copy : ∀ q r u, pendingCopy q r u =
        q transact.input.keepSelect.column * (u pendingColumn - r pendingColumn) := by
      intros; rfl
    have gate := g.hold ⟨i, by omega⟩
    dsimp only at gate
    rw [copy, keep_active s ⟨i, by omega⟩, one_mul] at gate
    exact (sub_eq_zero.mp gate).trans (ih (by omega))

theorem nkp_active (s : Fin 2) : atNkp s nkpSelector = 1 := (active s).2.2.2

theorem Checks.preimage_at_cm (g : Checks s t v) :
    preimage (inputs (t (nk s + 5))) = preimage (inputs (t (nk s + 4))) := by
  funext j
  have shape : ∀ i q r u, toCm i q r u = q nkpSelector *
      (preimage (inputs u) i - preimage (inputs r) i) := by
    intro i q r u; fin_cases i <;> rfl
  have eq := g.cm j
  rw [shape, nkp_active, one_mul] at eq
  exact sub_eq_zero.mp eq

private theorem linked (g : Checks s t v) :
    preimage (inputs (t (nk s + 1))) = transact.ordinarySecret s t := by
  have link : ∀ j q r u, secret j q r u = q transact.input.keySelect.column *
      (preimage (inputs u) j - preimage (inputs r) j) := by
    intro j q r u; fin_cases j <;> rfl
  funext j
  have eq := g.copy j
  rw [link, nk_active, one_mul] at eq
  exact sub_eq_zero.mp eq

end TransactOwner

def transactOwner : Authorization transactPublication where
  refund := TransactOwner.refund
  checks := TransactOwner.Checks

namespace TransactOwner

theorem correct : transactOwner.Correct := by
  intro s t v g
  change Checks s t v at g
  obtain ⟨pk_active, pair_active, pre_active, _⟩ := active s
  have commitment : ∀ i, transact.input.cm i - 1 = nk i + 5 := by decide
  have keyHash : digest (t (nk s + 1)) = directHash (inputs (t (nk s + 1))) :=
    SparseRounds.Direct.digest (g.rows 0)
  have pairHash : digest (t (nk s + 2)) = directHash (inputs (t (nk s + 2))) :=
    SparseRounds.Direct.digest (g.rows 1)
  have preHash : digest (t (nk s + 3)) = directHash (inputs (t (nk s + 3))) :=
    SparseRounds.Direct.digest (g.rows 2)
  rw [commitment]
  refine .transact (inputs (t (nk s + 1))) (inputs (t (nk s + 2)))
    (inputs (t (nk s + 3))) (inputs (t (nk s + 4))) _
    (Authorization.publicKey pk_active g.tag g.pad (linked g)) ?_ ?_ ?_ ?_ ?_ ?_ ?_
  · have eq := g.pending
    have shape : ∀ q r, pendingBit q r = q transact.input.keySelect.column *
        (r pendingColumn * (r pendingColumn - 1)) := by intros; rfl
    rw [shape, nk_active, one_mul] at eq
    exact eq
  · intro j
    have shape : ∀ i q r u w, recipient i q r u w = q pkSelector *
        ((1 - r pendingColumn * w refundColumn) * (left (inputs u) i - digest r i)) := by
      intro i q r u w; fin_cases i <;> rfl
    have eq := g.pay j
    rw [shape, pk_active, one_mul, pending_at g 1 (by decide), refund_value g, keyHash] at eq
    exact eq
  · intro j
    have shape : ∀ i q r u w, refundKey i q r u w = q pkSelector *
        ((r pendingColumn * w refundColumn) * (right (inputs u) i - digest r i)) := by
      intro i q r u w; fin_cases i <;> rfl
    have eq := g.back j
    rw [shape, pk_active, one_mul, pending_at g 1 (by decide), refund_value g, keyHash] at eq
    exact eq
  · intro j
    have shape : ∀ i q r u, selectOwner i q r u = q pairSelector *
        (preimage (inputs u) i - (left (inputs r) i +
          r pendingColumn * (digest r i - left (inputs r) i))) := by
      intro i q r u; fin_cases i <;> rfl
    have eq := g.choose j
    rw [shape, pair_active, one_mul, pending_at g 2 (by decide), pairHash] at eq
    exact sub_eq_zero.mp eq
  · have tag : (2129856770 : F) = 0x50454e35 - 0x50524534 := by decide +kernel
    have shape : ∀ q r, preTag q r = q preSelector *
        (r 0 - (0x50524534 + r pendingColumn * 2129856770)) := by intros; rfl
    have eq := g.pre
    rw [shape, pre_active, one_mul, pending_at g 3 (by decide), tag] at eq
    exact sub_eq_zero.mp eq
  · funext j
    have shape : ∀ i q r u, toNkp i q r u = q preSelector *
        (preimage (inputs u) i - digest r i) := by
      intro i q r u; fin_cases i <;> rfl
    have eq := g.chain j
    rw [shape, pre_active, one_mul, preHash] at eq
    exact sub_eq_zero.mp eq
  · exact g.preimage_at_cm

end TransactOwner

end SealStark.PathSchedule.Schedule
