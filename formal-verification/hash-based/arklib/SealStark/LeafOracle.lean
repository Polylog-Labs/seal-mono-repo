module

public import SealStark.SaltQueries
public import SealPool.OpeningBinding
public import ArkLib.Data.Finset.TupleIntersection

/-! Sampling salted leaf digests before constructing a Merkle commitment.
The oracle is shared by leaves and internal nodes. -/

@[expose] public section

namespace SealStark.LeafOracle

open SealPool.OpeningBinding SaltQueries CalldataField KoalaBear VerifierMul

variable {I A D : Type*}

/-- Overwrite the selected oracle addresses. On repeated addresses the choice
of index is arbitrary. The exact sampling theorem assumes distinct addresses. -/
noncomputable def program (key : I → A) (label : I → D) (base : A → D) (q : A) : D := by
  classical
  exact if h : ∃ i, key i = q then label h.choose else base q

theorem program_at (key : I → A) (inj : Function.Injective key) (label : I → D) (base : A → D)
    (i : I) : program key label base (key i) = label i := by
  classical
  have h : ∃ j, key j = key i := ⟨i,rfl⟩
  simp only [program, dite_eq_left h, inj h.choose_spec]

theorem program_away (key : I → A) (label : I → D) (base : A → D) (q : A)
    (h : ∀ i, key i ≠ q) : program key label base q = base q := by
  classical
  simp [program, not_exists.mpr h]

/-- Split a single programming operation into disclosed and undisclosed
addresses. The reference oracle can keep the first group for checking public
openings while the second group is removed in the guessing experiment. -/
theorem program_split {J : Type*} (known : I → A) (hidden : J → A)
    (inj : Function.Injective (Sum.elim known hidden)) (v : I → D) (w : J → D) (base : A → D) :
    program (Sum.elim known hidden) (Sum.elim v w) base =
      program hidden w (program known v base) := by
  classical
  have ki : Function.Injective known := fun _ _ h => Sum.inl.inj (inj (a₁ := .inl _) (a₂ := .inl _) h)
  have hi : Function.Injective hidden := fun _ _ h => Sum.inr.inj (inj (a₁ := .inr _) (a₂ := .inr _) h)
  funext q
  by_cases h : ∃ i, Sum.elim known hidden i = q
  · obtain ⟨i,rfl⟩ := h
    rw [program_at _ inj]
    cases i with
    | inl i =>
      have away (j) : hidden j ≠ known i := fun eq => by
        have clash := inj (a₁ := .inr j) (a₂ := .inl i) eq
        cases clash
      exact ((program_away hidden w _ _ away).trans (program_at known ki _ base i)).symm
    | inr j => exact (program_at hidden hi w _ j).symm
  · have away := not_exists.mp h
    rw [program_away _ _ _ q away, program_away hidden w _ q (fun j => away (.inr j)),
      program_away known v _ q (fun i => away (.inl i))]

abbrev Wire := List Byte

def wire (bs : Bytes) : Wire := bs.map UInt8.toFin

private theorem parent_size (i : ℕ) (a b : Digest) : (wire (parentInput i a b)).length = 64 := by
  simp only [wire, List.length_map, parentInput]
  split <;> simp

/-- A tree shape can reuse leaf indices across paths. Its value computes the
ordinary binary root with the verifier's left/right digest concatenation. -/
inductive Tree (I : Type*) where
  | leaf (index : I)
  | node (left right : Tree I)

def root (h : Wire → Digest) (digests : I → Digest) : Tree I → Digest
  | .leaf i => digests i
  | .node l r => h (wire (parentInput 0 (root h digests l) (root h digests r)))

/-- After programming, the root computed from serialized leaves equals the
root built from independently chosen labels with the original internal oracle.
This holds for every subtree, including those disclosed as siblings. -/
theorem programmed_root (key : I → Wire) (inj : Function.Injective key)
    (separate : ∀ i, (key i).length ≠ 64) (label : I → Digest) (base : Wire → Digest)
    (tree : Tree I) :
    root (program key label base) (fun i => program key label base (key i)) tree =
    root base label tree := by
  induction tree with
  | leaf i => exact program_at key inj label base i
  | node l r ihl ihr =>
    simp only [root, ihl, ihr]
    apply program_away
    intro i eq
    exact separate i ((congrArg List.length eq).trans (parent_size _ _ _))

/-- The same programming preserves the full sequence of hash inputs and the
verification result for every decompressed authentication path. -/
theorem programmed_walk (key : I → Wire) (separate : ∀ i, (key i).length ≠ 64)
    (label : I → Digest) (base : Wire → Digest) (i : ℕ) (d : Digest) (path : List Digest) :
    walk (program key label base ∘ wire) i d path = walk (base ∘ wire) i d path := by
  induction path generalizing i d with
  | nil => rfl
  | cons s rest ih =>
    have eq := program_away key label base (wire (parentInput i d s)) fun j e =>
      separate j ((congrArg List.length e).trans (parent_size _ _ _))
    simp only [walk, Function.comp_apply, eq, ih]

/-- The twenty-byte suffix determines the entire salt regardless of the row
prefix. Distinct salts suffice for simultaneous oracle programming. -/
theorem distinct_keys {L : ℕ} (row : Fin L → Wire) (x : Fin L → Salt)
    (inj : Function.Injective x) : Function.Injective (fun i => row i ++ saltBytes (x i)) := by
  intro i j eq
  have read := congrArg directSuffix eq
  simp only [directSuffix_append, Option.some.injEq] at read
  exact inj read

/-- ArkLib's birthday inequality charges non-injective salt assignments,
including all cases where two complete leaf encodings coincide. -/
theorem repeated_salts (k : ℕ) :
    (Finset.univ.filter (fun x : Fin k → Salt => ¬ Function.Injective x)).card * fieldSize^5 ≤
      k.choose 2 * (fieldSize^5)^k := by
  classical
  let N := fieldSize^5
  have good : (Finset.univ.filter (Function.Injective : (Fin k → Salt) → Prop)).card =
      N.descFactorial k := by
    rw [← Fintype.card_subtype, Fintype.card_congr (Equiv.subtypeInjectiveEquivEmbedding _ _),
      Fintype.card_embedding_eq]
    simp [N,Salt]
  have split := Finset.card_filter_add_card_filter_not
    (s := (Finset.univ : Finset (Fin k → Salt))) Function.Injective
  rw [good, Finset.card_univ] at split
  simp only [Fintype.card_fun, Fintype.card_fin, Salt] at split
  have h := Nat.pow_succ_le_choose_two_mul_pow_add_mul_descFactorial N k
  rw [pow_succ] at h
  have cancel {g b total p m : ℕ} (part : g+b = total)
      (bound : total*m ≤ p*total + m*g) : b*m ≤ p*total := by
    apply Nat.le_of_add_le_add_left (a := g*m)
    calc
      g*m+b*m = total*m := by rw [← Nat.add_mul, part]
      _ ≤ p*total+m*g := bound
      _ = g*m+p*total := by ac_rfl
  exact cancel split h

/-- Given a fixed set of previously queried byte strings, bound failure of
the two premises needed to replace real leaf hashes by fresh uniform labels.
The leaf prefixes may depend on all the new salts; the prior set is fixed.
The probability charge is (choose(k,2) + k*prior.card)/p^5 for k=n+1. -/
theorem preparation_failure (n : ℕ) (prior : Finset Wire)
    (row : (Fin (n+1) → Salt) → Fin (n+1) → Wire) :
    let k := n+1
    let key := fun x (i : Fin k) => row x i ++ saltBytes (x i)
    (Finset.univ.filter (fun x => ¬ Function.Injective (key x) ∨ ∃ i, key x i ∈ prior)).card *
      fieldSize^5 ≤ (k.choose 2 + k*prior.card)*(fieldSize^5)^k := by
  intro k key
  let project := fun q => (directSuffix q).getD (fun _ => 0)
  let G := prior.image project
  let dup := Finset.univ.filter (fun x : Fin k → Salt => ¬ Function.Injective x)
  let hit := Finset.univ.filter (fun x : Fin k → Salt => ∃ i, x i ∈ G)
  have cover : (Finset.univ.filter (fun x => ¬ Function.Injective (key x) ∨ ∃ i, key x i ∈ prior))
      ⊆ dup ∪ hit := by
    intro x hx
    rcases (Finset.mem_filter.mp hx).2 with distinct | ⟨i,hi⟩
    · exact Finset.mem_union_left _ (Finset.mem_filter.mpr
        ⟨Finset.mem_univ _, fun inj => distinct (distinct_keys (row x) x inj)⟩)
    · have member : x i ∈ G :=
        Finset.mem_image.mpr ⟨key x i, hi, by simp [key,project,directSuffix_append]⟩
      exact Finset.mem_union_right _ (Finset.mem_filter.mpr ⟨Finset.mem_univ _,i,member⟩)
  have chargeHit : hit.card * fieldSize^5 ≤ k*prior.card*(fieldSize^5)^k := by
    have sub := (candidate_count n G).trans
      (Nat.mul_le_mul_right _ (Nat.mul_le_mul_left k (Finset.card_image_le : G.card ≤ prior.card)))
    simpa only [k,pow_succ (fieldSize^5) n,Nat.mul_assoc] using Nat.mul_le_mul_right (fieldSize^5) sub
  calc
    _ ≤ (dup.card+hit.card)*fieldSize^5 := Nat.mul_le_mul_right _
      ((Finset.card_le_card cover).trans (Finset.card_union_le _ _))
    _ = dup.card*fieldSize^5 + hit.card*fieldSize^5 := Nat.add_mul _ _ _
    _ ≤ _ := by rw [Nat.add_mul]; exact Nat.add_le_add (repeated_salts k) chargeHit

/-- Each of the three input commitments uses the full LDE height. Each FRI
commitment is made after dividing by that round's arity. -/
def leaves (c : Bool) : ℕ :=
  let l := directLeaves c
  l.inputBytes.length * 2^l.logLde + (l.friPaths.map (fun path => 2^path.2)).sum

def sizes (c : Bool) : List ℕ :=
  let l := directLeaves c
  l.inputBytes ++ l.logArities.map (fun a => 20*2^a+20)

theorem sizes_separate (c : Bool) : 64 ∉ sizes c := by cases c <;> decide

set_option maxRecDepth 4096 in
theorem leaf_counts : leaves false = 1647616 ∧ leaves true = 3296256 := by decide

def guessBits (c : Bool) : ℕ := if c then 133 else 134
def repeatBits (c : Bool) : ℕ := if c then 112 else 114

theorem profile_budgets (c : Bool) :
    leaves c * 2^(guessBits c) ≤ fieldSize^5 ∧
    (leaves c).choose 2 * 2^(repeatBits c) ≤ fieldSize^5 := by
  cases c <;> simp only [leaf_counts.1, leaf_counts.2, Nat.choose_two_right] <;> decide

/-- Probability charge for repeated salts over an entire profile, including
collisions between commitments. All k salts are independent and uniform. -/
theorem profile_repeats (c : Bool) (k : ℕ) (fit : k ≤ leaves c) :
    (Finset.univ.filter (fun x : Fin k → Salt => ¬ Function.Injective x)).card * 2^(repeatBits c) ≤
      Fintype.card (Fin k → Salt) := by
  let bad := (Finset.univ.filter (fun x : Fin k → Salt => ¬ Function.Injective x)).card
  have budget := (Nat.mul_le_mul_right (2^(repeatBits c)) (Nat.choose_le_choose 2 fit)).trans
    (profile_budgets c).2
  simp only [Salt, Fintype.card_fun, Fintype.card_fin]
  apply Nat.le_of_mul_le_mul_right _ (by decide : 0 < fieldSize^5)
  calc
    bad*2^(repeatBits c)*fieldSize^5 = (bad*fieldSize^5)*2^(repeatBits c) := by ac_rfl
    _ ≤ (k.choose 2*(fieldSize^5)^k)*2^(repeatBits c) :=
      Nat.mul_le_mul_right _ (repeated_salts k)
    _ = (fieldSize^5)^k*(k.choose 2*2^(repeatBits c)) := by ac_rfl
    _ ≤ _ := Nat.mul_le_mul_left _ budget

/-- Oracle experiments with adaptive queries. The next query, the response
handler and the initial public state are common to both runs. -/
def oracleRun {S : Type*} (ask : S → Option Wire) (update : S → Wire → Digest → S)
    (h : Wire → Digest) : ℕ → S → S
  | 0, s => s
  | t+1, s => match ask s with
    | none => s
    | some q => oracleRun ask update h t (update s q (h q))

private def referenceStep {S : Type*} (ask : S → Option Wire) (update : S → Wire → Digest → S)
    (h : Wire → Digest) (s : S) : Option (Wire × S) :=
  (ask s).map (fun q => (q,update s q (h q)))

private theorem run_with {S : Type*} (ask : S → Option Wire) (update : S → Wire → Digest → S)
    (base h : Wire → Digest) (t : ℕ) (s : S) :
    run (referenceStep ask update base) (fun s q _ => update s q (h q)) t s =
      oracleRun ask update h t s := by
  induction t generalizing s with
  | zero => rfl
  | succ t ih => cases eq : ask s <;> simp [referenceStep,run,oracleRun,eq,ih]

private theorem run_ref {S : Type*} (ask : S → Option Wire) (update : S → Wire → Digest → S)
    (base : Wire → Digest) (t : ℕ) (s : S) :
    run (referenceStep ask update base) (fun _ _ v => v) t s =
      oracleRun ask update base t s := by
  induction t generalizing s with
  | zero => rfl
  | succ t ih => cases eq : ask s <;> simp [referenceStep,run,oracleRun,eq,ih]

/-- Dropping all hidden leaf entries from the oracle changes an adaptive
interaction only if it queries a matching salt. The base oracle can already
answer all disclosed openings, and the initial state can contain all roots
and paths, provided both are independent of the remaining salts. -/
theorem hidden_oracle_count {S : Type*} [DecidableEq S] (n t : ℕ) (initial : S) (ask : S → Option Wire)
    (update : S → Wire → Digest → S) (base : Wire → Digest)
    (row : (Fin (n+1) → Salt) → Fin (n+1) → Wire) (label : Fin (n+1) → Digest) :
    let hidden := fun (x : Fin (n+1) → Salt) => program (fun i => row x i ++ saltBytes (x i)) label base
    (Finset.univ.filter (fun x => oracleRun ask update (hidden x) t initial ≠
      oracleRun ask update base t initial)).card ≤ (n+1)*t*(fieldSize^5)^n := by
  intro hidden
  let step := referenceStep ask update base
  let reply := fun (x : Fin (n+1) → Salt) (s : S) (q : Wire) (_ : S) => update s q (hidden x q)
  have miss (x s q v) (hs : step s = some (q,v))
      (nohit : ∀ i, q ≠ row x i ++ saltBytes (x i)) : reply x s q v = v := by
    cases eq : ask s with
    | none => simp [step,referenceStep,eq] at hs
    | some key =>
      obtain ⟨rfl,rfl⟩ : key = q ∧ update s key (base key) = v := by
        simpa [step,referenceStep,eq] using hs
      exact congrArg (update s key) (program_away _ _ base key (fun i => (nohit i).symm))
  have bound := direct_leaf_count n t initial step row reply miss
  simpa only [step, reply, run_with, run_ref] using bound

/-- Dropping all hidden leaf entries from the oracle changes an adaptive
observer with probability at most t/2^guessBits. The base oracle can already
answer all disclosed openings, and the initial state can contain all roots
and paths, provided both are independent of the remaining salts. -/
theorem hidden_oracle_budget {S : Type*} [DecidableEq S] (c : Bool) (n t : ℕ)
    (fit : n+1 ≤ leaves c) (initial : S) (ask : S → Option Wire)
    (update : S → Wire → Digest → S) (view : S → Bool) (base : Wire → Digest)
    (row : (Fin (n+1) → Salt) → Fin (n+1) → Wire) (label : Fin (n+1) → Digest) :
    let hidden := fun (x : Fin (n+1) → Salt) => program (fun i => row x i ++ saltBytes (x i)) label base
    (Finset.univ.filter (fun x => view (oracleRun ask update (hidden x) t initial) ≠
      view (oracleRun ask update base t initial))).card * 2^(guessBits c) ≤
      t * Fintype.card (Fin (n+1) → Salt) := by
  intro hidden
  let outcome := fun x => oracleRun ask update (hidden x) t initial
  let ref := oracleRun ask update base t initial
  have sub : (Finset.univ.filter (fun x => view (outcome x) ≠ view ref)).card ≤
      (Finset.univ.filter (fun x => outcome x ≠ ref)).card :=
    Finset.card_le_card (Finset.monotone_filter_right _ (fun _ _ h e => h (congrArg view e)))
  have bound := sub.trans (hidden_oracle_count n t initial ask update base row label)
  have budget := (Nat.mul_le_mul_right (2^(guessBits c)) fit).trans (profile_budgets c).1
  simp only [Salt, Fintype.card_fun, Fintype.card_fin]
  rw [pow_succ (fieldSize^5)]
  calc
    _ ≤ (n+1)*t*(fieldSize^5)^n*2^(guessBits c) := Nat.mul_le_mul_right _ bound
    _ = (n+1)*2^(guessBits c)*(t*(fieldSize^5)^n) := by ac_rfl
    _ ≤ fieldSize^5*(t*(fieldSize^5)^n) := Nat.mul_le_mul_right _ budget
    _ = _ := by ac_rfl

/-- Every salted leaf of the given profile has a different input length from
every internal node. Individual leaves can span multiple salted matrix rows. -/
theorem profile_root (c : Bool) {L : ℕ} (rows : Fin L → Wire) (x : Fin L → Salt)
    (inj : Function.Injective x) (len : ∀ i, (rows i ++ saltBytes (x i)).length ∈ sizes c)
    (labels : Fin L → Digest) (base : Wire → Digest) (tree : Tree (Fin L)) :
    let keys := fun i => rows i ++ saltBytes (x i)
    root (program keys labels base) (fun i => program keys labels base (keys i)) tree =
    root base labels tree := by
  intro keys
  exact programmed_root keys (distinct_keys rows x inj)
    (fun i eq => sizes_separate c (eq ▸ len i)) labels base tree

end SealStark.LeafOracle
