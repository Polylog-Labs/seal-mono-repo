import SealPool.ConsolidateEffects
import SealStark.ConsolidateInputs

/-!
# The ledger effect of an eight-input consolidation

Bind the checked public words to a successful pool transition. Extract the
amount of the appended note from the same authenticated prefix that provides
the spent notes. A padding row contributes zero. We need neither distinct
leaf hashes nor a global injectivity assumption for the hash function.
-/

namespace SealStark.ConsolidateSettlement

open NoteCommitments PathSchedule PathSchedule.Schedule
open SpendOpening.Consolidation
open DirectRootGate (Trace Words)
open KoalaBear

abbrev Calldata := Fin 93 → CalldataField.U256

structure Checked (raw : Calldata) : Prop where
  canonical : ∀ i, (raw i).toNat < fieldSize
  context : ∀ i : Fin 8, (raw ⟨80 + i.val, by omega⟩).toNat < 2^30

variable {raw : Calldata} {t : Trace} {v : Words} {pv : Public} {scope : Nat}
  {notes : List Note}

def Checked.row (ok : Checked raw) : Public :=
  fun i => ⟨(raw i).toNat, ok.canonical i⟩

theorem unique {other : Calldata} (a : Checked raw) (b : Checked other)
    (ha : Reads v a.row) (hb : Reads v b.row) : raw = other := by
  funext i
  have same := congrArg ZMod.val ((ha i).symm.trans (hb i))
  rw [ZMod.val_natCast_of_lt (a.row i).isLt, ZMod.val_natCast_of_lt (b.row i).isLt] at same
  exact BitVec.eq_of_toNat_eq same

theorem Checked.context_eq (ok : Checked raw) (digest : Nat)
    (same : (statement ok.row scope).ctx = digest) (i : Fin 8) :
    (raw ⟨80+i.val, by omega⟩).toNat = digest / 2^(30*i.val) % 2^30 := by
  let digits : Fin 8 → Fin (2^30) := fun j => ⟨_, ok.context j⟩
  have value : (finFunctionFinEquiv digits).val = digest := by
    rw [← same, finFunctionFinEquiv_apply]
    simp only [statement, pow_mul]
    rfl
  rw [← value, pow_mul]
  change (digits i).val = (finFunctionFinEquiv.symm (finFunctionFinEquiv digits) i).val
  rw [Equiv.symm_apply_apply]

structure Checks (t : Trace) (v : Words) : Prop where
  inputs : ∀ i : Fin 8, SlotChecks i t v
  keys : ConsolidateOwner.Continuity t
  stable : AssetRows.Stable consolidate AssetData.Consolidate.keep t
  output : OutputRows.cons.Checks consolidateSlot 57 t v
  balance : Balance.cons.Checks t v

/-- Value selected from the pre-state ledger, independent of the amount registers.
The theorem below rules out a missing lookup for every real input. -/
def charged (notes : List Note) (t : Trace) (i : Fin 8) : Int :=
  if consolidate.input.root.flag i t = 1 then 0
  else (notes[consolidate.position i t]?.map (fun n => (n.shares.val : Int))).getD 0

private theorem values (g : Checks t v)
    (on : ∀ i, ¬ dummy t i → Spent notes t scope pv i) (i : Fin 8) :
    charged notes t i = amount t i := by
  by_cases off : dummy t i
  · have zero := (g.inputs i).zero off
    unfold dummy at off
    rw [charged, ite_eq_left off, zero]
  · obtain ⟨m, found, _, shares, _⟩ := on i off
    unfold dummy at off
    rw [charged, ite_eq_right off, found]
    exact shares

/-- Equal positions recover the same note and ordinary nullifier under the
shared key. Pool-level distinctness of the public values then forces equal slots. -/
private theorem separate (distinct : (statement pv scope).nf.Nodup)
    (on : ∀ i, ¬ dummy t i → Spent notes t scope pv i)
    (i j : Fin 8) (hi : ¬ dummy t i) (hj : ¬ dummy t j)
    (same : consolidate.position i t = consolidate.position j t) : i = j := by
  obtain ⟨a, found, _, _, _, ni⟩ := on i hi
  obtain ⟨b, found', _, _, _, nj⟩ := on j hj
  rw [same, found'] at found
  have eq : b = a := Option.some.inj found
  have inj : Function.Injective (nullifier pv) := List.nodup_ofFn.mp distinct
  apply inj
  rw [ni, nj, same, eq]

private theorem output (g : Checks t v) (read : Reads v pv)
    (on : ∀ i, ¬ dummy t i → Spent notes t scope pv i) :
    ∃ n : Note, n.asset = asset t ∧ Owned t n ∧
      (n.shares.val : Int) = ∑ i, charged notes t i ∧
      commit directHash n = (statement pv scope).cmOut := by
  obtain ⟨⟨n, assetEq, pre, shares, cm⟩, balance⟩ :=
    OutputRows.consolidation_statement scope g.output g.stable g.balance read
  obtain ⟨b, blind⟩ := g.keys.opens
  refine ⟨n, assetEq, owned (b := b) (pre.trans blind), ?_, cm⟩
  have total := SealPool.ShareRows.consolidated balance
  have indices : SealPool.ShareRows.consolidate.inputs.map Prod.fst =
      List.ofFn consolidate.input.cm := by decide
  rw [indices, List.map_ofFn, List.sum_ofFn] at total
  rw [shares, ← total]
  exact Finset.sum_congr rfl (fun i _ => (values g on i).symm)

variable {dep : SealPool.Deployment Digest} {env : SealPool.Env}
  {initial final : SealPool.State Digest} {time relayer memoHash hint expiry : Nat}
  {w : SealPool.ConsWitness Digest} {ledger : List Note}

/-- The new note replaces the sum of the distinct real inputs under the
same ordinary owner. A failure to open against the selected ledger produces
a concrete path or commitment collision. The custody effects hold either way. -/
theorem settle (reach : SealPool.Reachable dep time initial)
    (leaves : initial.leaves = ledger.map (commit directHash)) (ok : Checked raw)
    (run : SealPool.ConsStep dep env initial (statement ok.row dep.scope)
      relayer memoHash hint expiry w final)
    (g : Checks t v) (read : Reads v ok.row) (matched : ScopeMatches ok.row dep.scope)
    (node : ∀ a b, dep.H.out (.node a b) = directHash (pair a b)) (zero : dep.H.zero = 0) :
    SealPool.Consolidation.Effects dep env initial final (statement ok.row dep.scope)
      relayer memoHash hint expiry w ∧
    (∀ i : Fin 8, (raw ⟨80+i.val, by omega⟩).toNat =
      dep.ctxHash ⟨0, relayer, 0, 0, memoHash, hint, expiry⟩ / 2^(30*i.val) % 2^30) ∧
    ∃ notes : List Note, notes <+: ledger ∧
      (statement ok.row dep.scope).root = SealPool.rootOf dep.H (notes.map (commit directHash)) ∧
      ((∃ i, Conflict dep.H notes t v i) ∨
        (∀ i, ¬ dummy t i → Spent notes t dep.scope ok.row i) ∧
        (∀ i j, ¬ dummy t i → ¬ dummy t j →
          consolidate.position i t = consolidate.position j t → i = j) ∧
        ∃ n : Note, n.asset = asset t ∧ Owned t n ∧
          (n.shares.val : Int) = ∑ i, charged notes t i ∧
          final.leaves = (ledger ++ [n]).map (commit directHash)) := by
  have done := SealPool.Consolidation.effects reach run
  obtain ⟨pre, part, root⟩ := done.root
  let notes := ledger.take pre.length
  have snapshot : (statement ok.row dep.scope).root =
      SealPool.rootOf dep.H (notes.map (commit directHash)) := by
    unfold notes
    rw [List.map_take, ← leaves, ← List.prefix_iff_eq_take.mp part]
    exact root
  refine ⟨done, ok.context_eq _ done.context, notes, List.take_prefix .., snapshot, ?_⟩
  by_cases clash : ∃ i, Conflict dep.H notes t v i
  · exact .inl clash
  have on (i : Fin 8) (real : ¬ dummy t i) : Spent notes t dep.scope ok.row i :=
    ((g.inputs i).spent real g.keys g.stable read matched node zero snapshot).resolve_right
      (fun h => clash ⟨i, h⟩)
  obtain ⟨n, a, own, shares, cm⟩ := output g read on
  refine .inr ⟨on, separate done.distinct on, n, a, own, shares, ?_⟩
  rw [done.leaves, leaves, List.map_append, List.map_cons, List.map_nil, cm]

end SealStark.ConsolidateSettlement
