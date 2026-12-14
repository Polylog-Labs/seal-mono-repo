module

public import SealStark.LogUp
public import SealStark.BatchStatement
public import SealPool.StatementSponge

/-! Binding a compiled base-field Statement sink through the WitnessChecks
bus. Ordered selectors and writer ownership link the bus to the child
verifier's input targets. -/

@[expose] public section

namespace SealStark.StatementReexport

open Polynomial

variable {F : Type*} [Field F] [DecidableEq F]

/-- A WitnessChecks payload carries a scaled witness address and five coefficients. -/
structure Witness (F : Type*) where
  address : F
  coords : Fin 5 → F

noncomputable def key (width : ℕ) (tag : F) (w : Witness F) : F[X] :=
  LogUp.message width tag (w.address :: List.ofFn w.coords)

def statementRead (address value : F) : Witness F :=
  ⟨address, fun i => if i = 0 then value else 0⟩

/-- The base-field address conversion in the degree-five compiler is
injective on witness IDs whose scaled addresses fit in KoalaBear. -/
theorem address_injective {i j : ℕ}
    (hi : 5*i < KoalaBear.fieldSize) (hj : 5*j < KoalaBear.fieldSize)
    (same : ((5*i : ℕ) : KoalaBear.Field) = ((5*j : ℕ) : KoalaBear.Field)) :
    i = j := by
  have h := congrArg ZMod.val same
  rw [ZMod.val_natCast_of_lt hi, ZMod.val_natCast_of_lt hj] at h
  omega

private theorem netMult_readers (reads : List F[X]) (p : F[X]) :
    (reads.map (·, (-1 : F))).netMult p = -(reads.count p : F) := by
  induction reads with
  | nil => simp
  | cons r rs ih =>
    by_cases h : r = p <;> simp [List.netMult_cons, h, ih, add_comm]

private theorem netMult_writers_zero {width : ℕ} {tag : F}
    (p : F[X]) (writers : List (Witness F × F))
    (zero : ∀ pair ∈ writers, key width tag pair.1 = p → pair.2 = 0) :
    (writers.map fun pair => (key width tag pair.1, pair.2)).netMult p = 0 := by
  induction writers with
  | nil => simp
  | cons w ws ih =>
    have rest := ih (fun pair hp same => zero pair (List.mem_cons_of_mem _ hp) same)
    simp only [List.map_cons, List.netMult_cons, rest, add_zero]
    split
    · exact zero w (by simp) (by assumption)
    · rfl

/-- A balanced bus with fewer reads of any one key than the characteristic
provides a matching nonzero writer for each read. -/
private theorem matching_writer {width : ℕ} {tag : F} {reads : List F[X]}
    {writers : List (Witness F × F)} {r : Witness F}
    (present : key width tag r ∈ reads)
    (nowrap : NatCastNeZeroUpTo F reads.maxCount)
    (balanced : ((reads.map (·, (-1 : F))) ++
      (writers.map fun p => (key width tag p.1, p.2))).Balanced) :
    ∃ pair ∈ writers, key width tag pair.1 = key width tag r ∧ pair.2 ≠ 0 := by
  by_contra! missing
  have h := balanced (key width tag r)
  rw [List.netMult_append, netMult_readers, netMult_writers_zero _ _ missing, add_zero,
    neg_eq_zero] at h
  exact nowrap _ (List.count_pos_iff.mpr present) (List.count_le_maxCount _ _) h

/-- The active Statement row, with the ordered addresses emitted by the
preprocessor. The reader list is the unit reads on WitnessChecks. A writer
record gives the five coefficients used by that row's write interaction. -/
structure Layer (F : Type*) [Field F] (n : ℕ) where
  width : ℕ
  tag : F
  active : F
  addresses : Fin n → F
  row : Fin n → F
  reads : List F[X]
  writers : List (Witness F × F)

variable {n : ℕ}

/-- Conditions on an extracted layer. The owner premise is local to the
selected addresses and links writer coefficients to the verifier's inputs. -/
structure Checks (l : Layer F n) (child parent : Fin n → F) : Prop where
  arity : 6 ≤ l.width
  active : l.active = 1
  air : ∀ i, l.active * (l.row i - parent i) = 0
  reader : ∀ i, key l.width l.tag (statementRead (l.addresses i) (l.row i)) ∈ l.reads
  nowrap : NatCastNeZeroUpTo F l.reads.maxCount
  balanced : ((l.reads.map (·, (-1 : F))) ++
    (l.writers.map fun p => (key l.width l.tag p.1, p.2))).Balanced
  owner : ∀ i pair, pair ∈ l.writers → pair.2 ≠ 0 → pair.1.address = l.addresses i →
    pair.1.coords 0 = child i

/-- The published values equal the verifier inputs at the compiled selectors. -/
theorem binds {l : Layer F n} {child parent : Fin n → F}
    (ok : Checks l child parent) : parent = child := by
  funext i
  have row_eq : l.row i = parent i := sub_eq_zero.mp (by simpa [ok.active] using ok.air i)
  obtain ⟨pair, hp, same, weight⟩ := matching_writer (ok.reader i) ok.nowrap ok.balanced
  have payload := (LogUp.message_injective
    (v := pair.1.address :: List.ofFn pair.1.coords)
    (v' := l.addresses i :: List.ofFn (statementRead (l.addresses i) (l.row i)).coords)
    (by simpa using ok.arity) (by simpa using ok.arity) (by simp) same).2
  have addr := (List.cons.inj payload).1
  have coords := (List.cons.inj payload).2
  have head := congrArg (fun xs : List F => xs[0]?) coords
  have value : pair.1.coords 0 = l.row i := by
    simpa [statementRead] using head
  exact row_eq.symm.trans (value.symm.trans (ok.owner i pair hp weight addr))

private theorem binds_vector {l : Layer F n} {child parent : Vector F n}
    (ok : Checks l child.get parent.get) : parent = child :=
  Vector.ext fun i hi => congrFun (binds ok) ⟨i, hi⟩

section

open SealPool.StatementSponge
open SealPool.RecursiveStatements (Slot Digest Verified)

variable {A : Type} [Field A] [DecidableEq A]

/-- The actual L1 and pair interfaces publish their final sponge outputs
through a Statement sink. The extracted rows supply the local sponge
equations and the lookup evidence for that sink. -/
inductive PublishedTree (permute : State A → State A) (valid : Slot A → Prop) :
    Nat → Digest A → Prop where
  | l1 {left right : Slot A} {digest parent : Digest A} {layer : Layer A 8}
      (l : valid left) (r : valid right)
      (tree : TreeRun 0 permute (.pair (.leaf left) (.leaf right)) digest)
      (sink : Checks layer digest.get parent.get) : PublishedTree permute valid 1 parent
  | pair {h : Nat} {l r parent : Digest A} {rows : List (Row A)} {layer : Layer A 8}
      (left : PublishedTree permute valid h l) (right : PublishedTree permute valid h r)
      (checked : Run 0 permute true (fun _ => 0) (blocks (l.toList ++ r.toList)) rows)
      (sink : Checks layer (digestOfRows 0 rows).get parent.get) :
      PublishedTree permute valid (h+1) parent

/-- Change what is proved about a leaf, retaining the published digest
and every intermediate sponge and sink check. -/
theorem PublishedTree.imp {permute : State A → State A} {p q : Slot A → Prop}
    {h : Nat} {digest : Digest A} (tree : PublishedTree permute p h digest)
    (step : ∀ s, p s → q s) : PublishedTree permute q h digest := by
  induction tree with
  | l1 l r run sink => exact .l1 (step _ l) (step _ r) run sink
  | pair _ _ run sink hl hr => exact .pair hl hr run sink

/-- The export at each recursive layer has the ordered statement enforced
by the client, sponge and Statement rows at that layer. -/
theorem PublishedTree.verified {permute : State A → State A} {valid : Slot A → Prop}
    {h : Nat} {digest : Digest A} (tree : PublishedTree permute valid h digest) :
    Verified (sponge 0 permute) valid h digest := by
  induction tree with
  | l1 l r run sink =>
    rw [binds_vector sink]
    exact verified_tree run ⟨l, r⟩
  | @pair h l r parent rows layer _ _ checked sink hl hr =>
    rw [binds_vector sink, digestOfRows, pair_digest l r checked]
    exact .pair hl hr

end

/-- For both settlement capacities, W and R preserve all sixteen limbs of K's
public digest in order once their extracted rows meet the local checks. -/
theorem wrap_root {w r : Layer KoalaBear.Field 16}
    {digest wrapped settled : Fin 16 → KoalaBear.Field}
    (wrap : Checks w digest wrapped) (root : Checks r wrapped settled) :
    settled = digest :=
  (binds root).trans (binds wrap)

/-- Canonical embedding of the sixteen public Keccak limbs into the AIR field. -/
def digestValues (bytes : Fin 32 → CalldataField.Byte) : Fin 16 → KoalaBear.Field :=
  fun i => (BatchStatement.limbs bytes i : KoalaBear.Field)

theorem digestValues_injective : Function.Injective digestValues := by
  intro a b eq
  apply BatchStatement.limbs_injective
  funext i
  have fits (d : Fin 32 → CalldataField.Byte) :
      BatchStatement.limbs d i < KoalaBear.fieldSize := by
    have lo := (d ⟨2*i.val, by omega⟩).isLt
    have hi := (d ⟨2*i.val+1, by omega⟩).isLt
    unfold BatchStatement.limbs KoalaBear.fieldSize
    omega
  have h := congrArg (fun x : Fin 16 → KoalaBear.Field => ZMod.val (x i)) eq
  change ((BatchStatement.limbs a i : KoalaBear.Field).val) =
    ((BatchStatement.limbs b i : KoalaBear.Field).val) at h
  rwa [ZMod.val_natCast_of_lt (fits a), ZMod.val_natCast_of_lt (fits b)] at h

/-- Compose K's digest interface and the W and R Statement rows with the
packed settlement check. A difference in any decoded active slot gives two
distinct byte strings hashing to the same digest. -/
theorem packed_binding {n m : ℕ} (hn : n ≤ m)
    (raw : Fin (304*n) → CalldataField.Byte)
    (canon : ∀ s j, (BatchStatement.readWord raw s j).val < KoalaBear.fieldSize)
    (full : Fin m → BatchStatement.Slot) (padding : List CalldataField.Byte)
    (H : BatchStatement.Hash) {w r : Layer KoalaBear.Field 16}
    {wrapped : Fin 16 → KoalaBear.Field}
    (wrap : Checks w (digestValues (H (BatchStatement.encode full))) wrapped)
    (root : Checks r wrapped (digestValues (H (List.ofFn raw ++ padding)))) :
    (∀ s j, BatchStatement.decode raw s j = full (Fin.castLE hn s) j) ∨
      (List.ofFn raw ++ padding ≠ BatchStatement.encode full ∧
        H (List.ofFn raw ++ padding) = H (BatchStatement.encode full)) := by
  apply BatchStatement.packed_binding hn raw canon full padding H
  exact congrArg BatchStatement.limbs (digestValues_injective (wrap_root wrap root))

end SealStark.StatementReexport
