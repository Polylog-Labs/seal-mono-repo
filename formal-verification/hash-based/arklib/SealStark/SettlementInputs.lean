import SealStark.SettlementAmounts

/-!
# The settlement witness for a transact trace

Both slots supply commitment and path gates, including dummy slots.
Derive both key relations on those rows. Only the recorded owner chooses
which relation to use for an enabled spend. The statement, the ledger
snapshot and the creator's openings remain explicit.
-/

namespace SealStark.PathSchedule.Schedule

open SealPool NoteCommitments
open PermutationRows (inputs)
open DirectRootGate (Trace Words)
open ShareGates (F)

variable {v : Words} {t : Trace} {pv : TransactStatement.Slot} {s : Fin 2}

namespace TransactPending

theorem Reads.scope (read : Reads v pv) : transactSlot.scope v = TransactStatement.scope pv := by
  funext i
  exact read ⟨TransactLayout.scope + i.val, by change 70 + i.val < 76; omega⟩

theorem Reads.nf (read : Reads v pv) (i : Fin 2) :
    transactPublication.value i v = TransactStatement.nullifier pv i := by
  funext j
  exact read ⟨TransactLayout.nullifiers + 8 * i.val + j.val,
    by change 8 + 8 * i.val + j.val < 76; omega⟩

theorem Reads.root (read : Reads v pv) : transact.input.root.root v = TransactStatement.root pv := by
  funext i
  exact read ⟨TransactLayout.root + i.val, by change 0 + i.val < 76; omega⟩

theorem Reads.refundGate (read : Reads v pv) (owner : TransactOwner.Checks s t v) :
    TransactStatement.refundWord pv * (TransactStatement.refundWord pv - 1) = 0 := by
  have flag := TransactOwner.refund_value owner
  have same := read ⟨TransactLayout.refund, by decide⟩
  change v OwnerData.Transact.refundColumn = TransactStatement.refundWord pv at same
  rw [← same, flag]
  cases TransactOwner.refund v <;> simp [OwnerRows.flag]

def SlotGates.keys (g : SlotGates s t v) (words : Reads v pv) :
    TransactSettlement.KeyRows directHash pv s (inputs (t (transact.input.cm s - 1)))
      (inputs (t (transact.input.cm s))) (t (transact.input.key s) 9)
      (t (transact.input.key s) 10) (transact.input.root.flag s t) where
  sk := transact.ordinarySecret s t
  nk := inputs (t (transact.input.key s))
  nkp := inputs (t (TransactOwner.nk s + 4))
  nf := inputs (t (transact.nf s))
  kind := transactPublication.pending s t
  owner := by
    rw [words.refund g.owner]
    exact TransactOwner.correct g.owner
  ordinary := by
    rw [← words.scope, ← words.nf s]
    refine ⟨?_, rfl, rfl, rfl, g.slot.context transactSlot_correct transact_correct,
      ?_, g.sparse.route (transactPublication_correct g.publication)⟩
    · have tag : (0x4e464434 : F) - 0x4e463034 = 0x1400 := by decide
      rw [tag]
      exact g.slot.key_tag transactSlot_correct transact_correct g.input
    · have f := (transactSlot_correct.link g.input g.slot.forward).forward
      rw [g.sparse.commitment transact_correct] at f
      exact f
  pending := by
    rw [← words.scope, ← words.nf s]
    exact g.keyRows

end TransactPending

namespace SettlementInputs

/-- All checks refer to one trace and one set of public words. -/
structure Checks (t : Trace) (v : Words) : Prop where
  input : ∀ i, TransactPending.SlotGates i t v
  output : OutputRows.All t v
  asset : AssetRows.Checks t v
  balance : Balance.tx.Checks t v

theorem Checks.data (g : Checks t v) : OutputRows.Checks t v :=
  ⟨⟨fun i => (g.input i).sparse, fun i => (g.input i).slot⟩, g.output, g.asset, g.balance⟩

private def slotAt (r : ℕ) : Fin 2 := if r = 6 then 0 else 1

private theorem row {r : ℕ} (hr : ShareRows.transact.role r = .input) :
    transact.input.cm (slotAt r) = r := by
  by_cases h : r = 6
  · subst r; rfl
  by_cases h' : r = 54
  · subst r; rfl
  simp [ShareRows.AmountLayout.role, ShareRows.transact, h, h'] at hr
  split at hr <;> contradiction

variable {H : Hash Digest} {ledger : List Note}

private def pathAt (g : Checks t v) (s : Fin 2) (r : ℕ) (e : transact.input.cm s = r)
    {root : Digest} (snapshot : transact.input.root.root v = root) :
    NotePath.InputRows directHash (directHash (inputs (t r))) (transactSlot.registers t r) root :=
  let f := g.input s
  inputRows transact_correct f.path f.input
    (by rw [← e]; exact transactSlot_correct.link f.input f.slot.forward)
    (f.sparse.path transact_correct) f.roots
    (by rw [← e]; exact f.sparse.commitment transact_correct) snapshot

def Checks.extracted (g : Checks t v) (words : TransactPending.Reads v pv)
    (snapshot : TransactStatement.root pv = rootOf H (ledger.map (commit directHash))) :
    TransactSettlement.Extracted H directHash ledger pv where
  amounts := g.data.amounts words
  publicRoot := snapshot
  refundGate := words.refundGate (g.input 0).owner
  path r hr := pathAt g (slotAt r) r (row hr) (words.root.trans snapshot)
  weights r := transact.input.witness (t r)
  nonzero r hr := by
    have f := g.input (slotAt r)
    have gate := InputCommitment.Profile.gate transact_correct.profile f.input
    rw [f.sparse.commitment transact_correct, row hr] at gate
    exact gate
  keys i := by
    refine Fin.cases ?_ (fun j => ?_) i
    · exact (g.input 0).keys words
    · have h : j = 0 := Subsingleton.elim _ _
      subst j
      exact (g.input 1).keys words

/-- The snapshot witness and the direct-spend proof refer to the same
index, dummy flag and secret key, for either choice of input. -/
theorem Checks.input_at (g : Checks t v) (words : TransactPending.Reads v pv)
    (snapshot : TransactStatement.root pv = rootOf H (ledger.map (commit directHash)))
    (i : Fin 2) :
    let x := g.extracted words snapshot
    let path := x.path (TransactSettlement.inputRow i) (TransactSettlement.inputRole i)
    path.position = transact.position i t ∧
    path.dummy = transact.input.root.flag i t ∧
    (x.keys i).sk = transact.ordinarySecret i t := by
  fin_cases i <;> exact ⟨rfl, rfl, rfl⟩

theorem Checks.certified (g : Checks t v) (words : TransactPending.Reads v pv)
    (snapshot : TransactStatement.root pv = rootOf H (ledger.map (commit directHash)))
    (node : ∀ a b, H.out (.node a b) = directHash (pair a b)) (zero : H.zero = 0)
    (owners : TransactSettlement.LedgerOwners directHash ledger) :
    TransactSettlement.Certified (g.extracted words snapshot) :=
  TransactSettlement.certify _ node zero owners

end SettlementInputs
end SealStark.PathSchedule.Schedule
