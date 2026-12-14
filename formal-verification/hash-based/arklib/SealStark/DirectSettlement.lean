import SealPool.DirectEffects
import SealStark.SettlementSnapshot

/-!
# Direct transaction effects from the same trace and public words

The direct entry points receive 76 unsigned 256-bit values. Use the field
bounds checked by the pool before interpreting those values in the AIR.
The initial ledger, owner openings and extraction of satisfying rows are
explicit assumptions. The proof chooses the snapshot from reachable state.
-/

namespace SealStark.DirectSettlement

open SealPool NoteCommitments KoalaBear
open PathSchedule.Schedule
open TransactSettlement (outputRow)
open DirectRootGate (Words Trace)

abbrev Calldata := Fin 76 → CalldataField.U256

/-- The pool checks field, position and payout bounds directly. A match
against the truncated context hash also bounds each of its limbs. -/
structure Checked (raw : Calldata) : Prop where
  canonical : ∀ i, (raw i).toNat < fieldSize
  asset : ∀ i : Fin 6, (raw ⟨48 + i.val, by omega⟩).toNat < 2^27
  paid : ∀ i : Fin 8, (raw ⟨54 + i.val, by omega⟩).toNat < 2^16
  context : ∀ i : Fin 8, (raw ⟨62 + i.val, by omega⟩).toNat < 2^30

variable {raw : Calldata}

def Checked.row (ok : Checked raw) : TransactStatement.Slot :=
  fun i => ⟨(raw i).toNat, ok.canonical i⟩

/-- No two distinct checked calldata arrays supply the same trace words. -/
theorem unique {other : Calldata} {v : Words} (a : Checked raw) (b : Checked other)
    (ha : TransactPending.Reads v a.row) (hb : TransactPending.Reads v b.row) : raw = other := by
  funext i
  have same := congrArg ZMod.val ((ha i).symm.trans (hb i))
  simp only [TransactStatement.field_val] at same
  exact BitVec.eq_of_toNat_eq same

/-- Fold the position limbs with a shift and OR. The first limb is low. -/
def pack : (n : Nat) → (Fin n → Nat) → Nat
  | 0, _ => 0
  | n+1, f => f 0 ||| (pack n (fun i => f i.succ) <<< 27)

theorem pack_eq {n} (f : Fin n → Nat) (fits : ∀ i, f i < 2^27) :
    pack n f = ∑ i, f i * 2 ^ (27 * i.val) ∧ pack n f < 2 ^ (27*n) := by
  induction n with
  | zero => simp [pack]
  | succ n ih =>
    obtain ⟨same, bound⟩ := ih (fun i => f i.succ) (fun i => fits i.succ)
    have lo := fits 0
    rw [pack, Nat.or_comm, ← Nat.sum_of_and_eq_zero_is_or
      (Nat.and_shl_eq_zero_of_lt_two_pow lo), Nat.shiftLeft_eq]
    constructor
    · rw [Fin.sum_univ_succ, same, Finset.sum_mul, Nat.add_comm]
      simp [Fin.val_succ, Nat.mul_add, pow_add, Nat.mul_assoc]
    · rw [Nat.mul_succ 27 n, pow_add]
      omega

def position (raw : Calldata) := pack 6 (fun i => (raw ⟨48 + i.val, by omega⟩).toNat)

theorem Checked.position_eq (ok : Checked raw) (scope : Nat) :
    position raw = (TransactPending.statement ok.row scope).pubAsset ∧
    position raw < 2^162 := by
  obtain ⟨same, bound⟩ := pack_eq _ ok.asset
  refine ⟨same.trans ?_, bound⟩
  simp only [TransactPending.statement]
  apply Finset.sum_congr rfl
  intro i _
  simp only [TransactStatement.publicAsset, TransactStatement.field_val]
  rfl

/-- The eight payout limbs fit a share amount before any AIR reasoning. -/
theorem Checked.payout (ok : Checked raw) :
    TransactStatement.publicOut ok.row = amount (TransactStatement.paid ok.row) ∧
    TransactStatement.publicOut ok.row < 2^128 := by
  have range (k : Nat) (h : k < 8) : (TransactStatement.paid ok.row k).val < 2^16 := by
    simp only [TransactStatement.paid, dite_eq_left h, TransactStatement.field_val]
    exact ok.paid ⟨k, h⟩
  refine ⟨TransactStatement.payout_eq _ range, ?_⟩
  rw [TransactStatement.payout_eq _ range]
  exact amount_lt _ range

/-- A statement matching the model's 240-bit context agrees at every calldata
limb. This leaves computing the Keccak preimage to the caller. -/
theorem Checked.context_eq (ok : Checked raw) (scope digest : Nat)
    (same : (TransactPending.statement ok.row scope).ctx = digest) (i : Fin 8) :
    (raw ⟨62+i.val, by omega⟩).toNat = digest / 2^(30*i.val) % 2^30 := by
  let digits : Fin 8 → Fin (2^30) := fun j => ⟨_, ok.context j⟩
  have value : (finFunctionFinEquiv digits).val = digest := by
    rw [← same, finFunctionFinEquiv_apply]
    simp only [TransactPending.statement, TransactStatement.context,
      TransactStatement.field_val, pow_mul]
    rfl
  rw [← value, pow_mul]
  change (digits i).val = (finFunctionFinEquiv.symm (finFunctionFinEquiv digits) i).val
  rw [Equiv.symm_apply_apply]

private theorem appended {H ledger pv}
    {x : TransactSettlement.Extracted H directHash ledger pv} (c : TransactSettlement.Certified x) :
    List.ofFn (TransactStatement.commitment pv) =
      (List.ofFn (fun j => x.amounts.outputs (outputRow j))).map (commit directHash) := by
  rw [List.map_ofFn]
  apply congrArg List.ofFn
  funext j
  rw [Function.comp_apply]
  exact (c.outputs j).2.symm

variable {dep : Deployment Digest} {env : Env} {initial final : State Digest}
  {time : Nat} {ctx : CtxArgs} {w : TxWitness Digest}
  {ledger : List Note} {t : Trace} {v : Words}

/-- Select an already registered prefix or the whole log for an inline root.
The openings of the three appended notes come from the very same extraction
that certifies the spends and the amount redeemed. -/
theorem settle (reach : Reachable dep time initial)
    (ok : Checked raw)
    (run : TxStep dep env initial (TransactPending.statement ok.row dep.scope) ctx w final)
    (scope : TransactPending.ScopeMatches ok.row dep.scope)
    (read : TransactPending.Reads v ok.row) (gates : SettlementInputs.Checks t v)
    (leaves : initial.leaves = ledger.map (commit directHash))
    (owners : TransactSettlement.LedgerOwners directHash ledger)
    (node : ∀ a b, dep.H.out (.node a b) = directHash (pair a b)) (zero : dep.H.zero = 0) :
    Direct.Effects dep env initial final (TransactPending.statement ok.row dep.scope) ctx w ∧
    (∀ i : Fin 8, (raw ⟨62+i.val, by omega⟩).toNat =
      dep.ctxHash ctx / 2^(30*i.val) % 2^30) ∧
    TransactStatement.publicOut ok.row < 2^128 ∧
    TransactStatement.scope ok.row = TransactPending.scopeWords dep.scope ∧
    (∀ id, final.totalShares id +
      (if id = position raw then TransactStatement.publicOut ok.row else 0) =
        initial.totalShares id) ∧
    ∃ notes : List Note, notes <+: ledger ∧
      ∃ snapshot : TransactStatement.root ok.row = rootOf dep.H (notes.map (commit directHash)),
        let x := gates.extracted read snapshot
        TransactSettlement.Certified x ∧
        final.leaves = (ledger ++ List.ofFn (fun j => x.amounts.outputs (outputRow j))).map
          (commit directHash) := by
  have done := Direct.effects run
  refine ⟨done, ok.context_eq dep.scope _ done.context, ok.payout.2, ?_, ?_, ?_⟩
  · funext i
    exact congrArg (fun n : Nat => (n : ShareGates.F)) (scope i)
  · intro id
    rw [(ok.position_eq dep.scope).1]
    exact done.shares id
  obtain ⟨pre, part, root⟩ := (SettlementRoots.reachable reach).selected run.2.2.2.2.2.1
  let notes := ledger.take pre.length
  have snapshot : TransactStatement.root ok.row = rootOf dep.H (notes.map (commit directHash)) := by
    unfold notes
    rw [List.map_take, ← leaves, ← List.prefix_iff_eq_take.mp part]
    exact root
  have initialSegment : notes <+: ledger := List.take_prefix ..
  obtain ⟨keys⟩ := BatchSettlementSoundness.prefix_owners initialSegment owners
  have certified := gates.certified read snapshot node zero keys
  refine ⟨notes, initialSegment, snapshot, certified, ?_⟩
  rw [done.leaves, leaves, List.map_append]
  apply congrArg (List.append (ledger.map (commit directHash)))
  exact appended certified

end SealStark.DirectSettlement
