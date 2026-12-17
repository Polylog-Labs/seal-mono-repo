import SealStark.SettlementTree

/-!
# Compose the local extraction obligations of a sixteen-slot batch

A single experiment supplies the accepted statements at each occurrence.
This separates the deterministic tree argument from the probabilistic work
of obtaining those relations for executions of the Fiat–Shamir verifier.
-/

namespace SealStark.RecursiveExtraction

open SealPool KoalaBear StatementSponge StatementReexport BatchSettlementSoundness
open MeasureTheory
open scoped ENNReal

abbrev Row76 := RecursiveStatements.Slot Field
abbrev Digest8 := RecursiveStatements.Digest Field
abbrev Limbs := Fin 16 → Field

/-- Positions stay distinct even when a prover repeats the padding proof. -/
inductive Site where
  | client (i : Fin 16)
  | l1 (i : Fin 8)
  | l2 (i : Fin 4)
  | l3 (i : Fin 2)
  | l4
  | k
  | w
  | r
  deriving DecidableEq, Fintype

theorem occurrences : Fintype.card Site = 34 := by decide

/-- Each predicate is local to one occurrence and can depend on the entire
shared oracle history. A parent must supply accepted statements at its two
specific children, in left-to-right order. -/
structure Accepted where
  client : Fin 16 → Row76 → Prop
  l1 : Fin 8 → Digest8 → Prop
  l2 : Fin 4 → Digest8 → Prop
  l3 : Fin 2 → Digest8 → Prop
  l4 : Fin 1 → Digest8 → Prop
  k : Limbs → Prop
  w : Limbs → Prop
  r : Limbs → Prop

def left {n : ℕ} (i : Fin n) : Fin (2*n) := ⟨2*i.val, by omega⟩
def right {n : ℕ} (i : Fin n) : Fin (2*n) := ⟨2*i.val+1, by omega⟩

def First (a : Accepted) (i : Fin 8) : Prop :=
  ∀ parent, a.l1 i parent →
    ∃ (l r : Row76) (digest : Digest8) (layer : Layer Field 8),
      a.client (left i) l ∧ a.client (right i) r ∧
      TreeRun 0 reference (.pair (.leaf l) (.leaf r)) digest ∧
      Checks layer digest.get parent.get

def Pair {n : ℕ} (child : Fin (2*n) → Digest8 → Prop)
    (parent : Fin n → Digest8 → Prop) (i : Fin n) : Prop :=
  ∀ output, parent i output →
    ∃ (l r : Digest8) (rows : List (Row Field)) (layer : Layer Field 8),
      child (left i) l ∧ child (right i) r ∧
      Run 0 reference true (fun _ => 0) (blocks (l.toList ++ r.toList)) rows ∧
      Checks layer (digestOfRows 0 rows).get output.get

/-- K checks a fresh slot tree against the accepted L4 digest. Its public
limbs come from the same slots via the checked serializer and Keccak rows. -/
structure KRows (a : Accepted) (output : Limbs) where
  slots : RecursiveStatements.Slots Field 4
  digest : Digest8
  accepted : a.l4 0 digest
  tree : TreeRun 0 reference slots digest
  wires : Fin (152*16) → KStatement.Limb
  bits : Fin 16 → Fin 76 → KStatement.Bits 31
  words : ∀ s j, KStatement.WordGates (canonicalSlots slots s j) (bits s j)
    (KStatement.piecesAt wires s j)
  states : ℕ → KAbsorb.LimbState
  absorb : KAbsorb.Run wires KAbsorb.keccakPermutation states
  exported : (fun j : Fin 16 =>
    ((states (KAbsorb.blocks 16) (j.castLE (by decide))).toNat : Field)) = output

def Relay (child parent : Limbs → Prop) : Prop :=
  ∀ output, parent output →
    ∃ input layer, child input ∧ Checks layer input output

/-- Local implications to discharge for the accepted executions. -/
def Good (a : Accepted) : Site → Prop
  | .client i => ∀ s, a.client i s → Leaf s
  | .l1 i => First a i
  | .l2 i => Pair a.l1 a.l2 i
  | .l3 i => Pair a.l2 a.l3 i
  | .l4 => Pair a.l3 a.l4 0
  | .k => ∀ output, a.k output → Nonempty (KRows a output)
  | .w => Relay a.k a.w
  | .r => Relay a.w a.r

def Produces {n : ℕ} (level : Fin n → Digest8 → Prop) (height : ℕ) : Prop :=
  ∀ i d, level i d → PublishedTree reference Leaf height d

theorem pair_step {n h : ℕ} {child : Fin (2*n) → Digest8 → Prop}
    {parent : Fin n → Digest8 → Prop} (lower : Produces child h)
    (step : ∀ i, Pair child parent i) : Produces parent (h+1) := by
  intro i d accepted
  obtain ⟨l, r, rows, layer, hl, hr, run, sink⟩ := step i d accepted
  exact .pair (lower _ _ hl) (lower _ _ hr) run sink

theorem children {a : Accepted} (ok : ∀ i, Good a i) : Produces a.l4 4 := by
  have first : Produces a.l1 1 := by
    intro i d accepted
    obtain ⟨l, r, digest, layer, hl, hr, run, sink⟩ := ok (.l1 i) d accepted
    exact .l1 (ok (.client (left i)) l hl) (ok (.client (right i)) r hr) run sink
  have second : Produces a.l2 2 := pair_step first (fun i => ok (.l2 i))
  have third : Produces a.l3 3 := pair_step second (fun i => ok (.l3 i))
  apply pair_step third
  intro i
  rw [Subsingleton.elim i 0]
  exact ok .l4

/-- Assemble the exact trace premise of `sixteen_from_traces`. No equality
between the two trees is assumed. The existing binding proof retains its
collision alternatives. -/
theorem assemble {a : Accepted} {output : Limbs} (ok : ∀ i, Good a i)
    (root : a.r output) : Nonempty (BatchRows Leaf reference .sixteen output) := by
  obtain ⟨w, rootLayer, hw, rootSink⟩ := ok .r output root
  obtain ⟨k, wrapLayer, hk, wrapSink⟩ := ok .w w hw
  obtain ⟨x⟩ := ok .k k hk
  rw [← x.exported] at wrapSink
  exact ⟨{
    slots := x.slots
    childDigest := x.digest
    children := children ok 0 _ x.accepted
    kTree := x.tree
    wires := x.wires
    bits := x.bits
    words := x.words
    states := x.states
    absorb := x.absorb
    wrapLayer := wrapLayer
    rootLayer := rootLayer
    wrapped := w
    wrap := wrapSink
    root := rootSink
  }⟩

section
open NoteCommitments PathSchedule.Schedule

/-- Use the local obligations on either route. The registered snapshots,
canonical packed words and link from authenticated openings to the accepted
root statement are still explicit premises. -/
theorem packed {H : Hash Digest} {hash : RootSplit.Hash}
    {preprocessed : OpeningBinding.Digest} {heads : RootSplit.Heads} {words} {n : ℕ}
    {D : Type} [DecidableEq D] (dep : SealPool.Deployment D) (env : SealPool.Env)
    (pool : Fin n → SealPool.Slot D) (before : Fin n → SealPool.State D)
    (evaluated : RootSplit.EvaluatedClaims heads words)
    (route : Route hash preprocessed heads .sixteen) (bound : n ≤ 16)
    (raw : Fin (304*n) → Byte) (pad : Fin 304 → Byte)
    (checked : ∀ (s : Fin n) g i,
      (PackedSettlementDecode.read (packedPayload raw pad) s g i).toNat < fieldSize)
    (a : Accepted) (ok : ∀ i, Good a i)
    (root : RootSplit.AuthenticatedRows hash preprocessed heads words →
      a.r (digestValues (keccak (List.ofFn raw ++ packedPadding n pad))))
    (ledger : Fin n → List Note)
    (registered : ∀ i, Settles dep env pool before i →
      TransactStatement.root (BatchStatement.decode raw i) =
        rootOf H ((ledger i).map (commit directHash)))
    (node : ∀ a b, H.out (.node a b) = directHash (pair a b)) (zero : H.zero = 0) :
    (PerSlot H reference (BatchStatement.decode raw) ledger (Settles dep env pool before) ∨
      PoseidonCollision reference ∨ KeccakCollision) ∨ CacheCollision hash preprocessed heads :=
  sixteen_from_traces dep env pool before evaluated route bound raw pad checked
    (fun auth => assemble ok (root auth)) ledger registered node zero

end

/-- Count a shared failure once, then the remaining 34 local failures
on that same experiment. None of the events need be independent.
The caller must justify the joint experiment, the shared exception
and every local budget for its actual adaptive oracle queries. -/
theorem joint_bound {Ω : Type} [MeasurableSpace Ω] (μ : Measure Ω)
    (a : Ω → Accepted) (output : Ω → Limbs) (shared : Set Ω)
    (ε : Site → ℝ≥0∞)
    (localBound : ∀ i, μ {ω | ω ∉ shared ∧ (a ω).r (output ω) ∧ ¬ Good (a ω) i} ≤ ε i) :
    μ {ω | (a ω).r (output ω) ∧
      ¬ Nonempty (BatchRows Leaf reference .sixteen (output ω))} ≤
      μ shared + ∑ i, ε i := by
  let fail (i : Site) := {ω | ω ∉ shared ∧ (a ω).r (output ω) ∧ ¬ Good (a ω) i}
  refine le_trans (measure_mono (t := shared ∪ ⋃ i, fail i) ?_) ?_
  · rintro ω ⟨accepted, missing⟩
    by_cases h : ω ∈ shared
    · exact Or.inl h
    right
    by_contra away
    apply missing
    apply assemble _ accepted
    intro i
    by_contra bad
    exact away (Set.mem_iUnion.mpr ⟨i, h, accepted, bad⟩)
  · exact (measure_union_le _ _).trans (add_le_add le_rfl
      ((measure_iUnion_fintype_le μ fail).trans (Finset.sum_le_sum fun i _ => localBound i)))

/-- In an adaptive execution the number of trials can depend on earlier
answers. Charge each trial only on histories that reach it. The caller must
cover every local failure outside the shared exception and prove the charge
with the actual dependence on that history. No division by the probability
of reaching a trial is required. -/
theorem adaptive_bound {Ω : Type} [MeasurableSpace Ω] (μ : Measure Ω)
    (a : Ω → Accepted) (output : Ω → Limbs) (shared : Set Ω)
    (limit : Site → ℕ) (reached hit : ∀ i, Fin (limit i) → Set Ω)
    (cost : ∀ i, Fin (limit i) → ℝ≥0∞)
    (cover : ∀ ω, ω ∉ shared → (a ω).r (output ω) → ∀ i, ¬ Good (a ω) i →
      ∃ j, ω ∈ reached i j ∧ ω ∈ hit i j)
    (charge : ∀ i j, μ (reached i j ∩ hit i j) ≤ cost i j * μ (reached i j)) :
    μ {ω | (a ω).r (output ω) ∧
      ¬ Nonempty (BatchRows Leaf reference .sixteen (output ω))} ≤
      μ shared + ∑ i, ∑ j, cost i j * μ (reached i j) := by
  apply joint_bound μ a output shared (fun i => ∑ j, cost i j * μ (reached i j))
  intro i
  refine le_trans (measure_mono (t := ⋃ j, reached i j ∩ hit i j) ?_) ?_
  · rintro ω ⟨outside, accepted, bad⟩
    obtain ⟨j, reach, fail⟩ := cover ω outside accepted i bad
    exact Set.mem_iUnion.mpr ⟨j, reach, fail⟩
  · exact (measure_iUnion_fintype_le μ _).trans (Finset.sum_le_sum fun j _ => charge i j)

end SealStark.RecursiveExtraction
