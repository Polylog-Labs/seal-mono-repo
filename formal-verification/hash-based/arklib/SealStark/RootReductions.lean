module

public import SealStark.RootBatching

/-! Connect the root verifier's two sums for one opened matrix and its
per-height ladder offsets to the ArkLib power-batched word. -/

@[expose] public section

namespace SealStark.RootReductions

open KoalaBear RootBatching ReedSolomon ReedSolomon.HiddenDerivative Polynomial

noncomputable local instance : DecidableEq Ext5 := Classical.typeDecidableEq _

/-- Evaluate consecutive powers of alpha, starting at the supplied offset. -/
def weighted (α : Ext5) (off : ℕ) : List Ext5 → Ext5
  | [] => 0
  | x::xs => α^off*x + weighted α (off+1) xs

private theorem shift (α : Ext5) (a b : ℕ) (xs : List Ext5) :
    weighted α (a+b) xs = α^a * weighted α b xs := by
  induction xs generalizing b with
  | nil => simp [weighted]
  | cons x xs ih =>
    simp only [weighted,pow_add,mul_add,mul_assoc]
    rw [Nat.add_assoc,ih]

private theorem append (α : Ext5) (xs ys : List Ext5) (off : ℕ) :
    weighted α off (xs++ys) = weighted α off xs + weighted α (off+xs.length) ys := by
  induction xs generalizing off with
  | nil => simp [weighted]
  | cons x xs ih =>
    simp only [List.cons_append,weighted,List.length_cons,ih,add_assoc]
    rw [show off+(1+xs.length) = off+(xs.length+1) by omega]

private theorem ofFn (α : Ext5) {n : ℕ} (f : Fin n → Ext5) (off : ℕ) :
    weighted α off (List.ofFn f) = ∑ i, α^(off+i.val)*f i := by
  induction n generalizing off with
  | zero => simp [weighted]
  | succ n ih =>
    rw [List.ofFn_succ,weighted,Fin.sum_univ_succ,ih]
    simp only [Fin.val_zero,Nat.add_zero,Fin.val_succ]
    apply congrArg (fun y : Ext5 => α^off * f 0 + y)
    apply Finset.sum_congr rfl
    intro i _
    rw [show off+1+i.val = off+(i.val+1) by omega]

/-- A matrix opened at one out-of-domain point. Each lane has one claimed
extension-field value and one authenticated base-field column evaluated in Ext5. -/
structure Claim (n : ℕ) where
  point : Ext5
  lanes : List (Ext5 × (Fin n → Ext5))

def words {n} (D : Fin n ↪ Ext5) (c : Claim n) : List (Fin n → Ext5) :=
  c.lanes.map fun (v,f) i => (v-f i)*(c.point-D i)⁻¹

def term {n} (D : Fin n ↪ Ext5) (α : Ext5) (i : Fin n) (off : ℕ) (c : Claim n) : Ext5 :=
  (weighted α off (c.lanes.map Prod.fst) - α^off*weighted α 0 (c.lanes.map fun lane => lane.2 i)) *
    (c.point-D i)⁻¹

private theorem lanes {n} (α den : Ext5) (i : Fin n) (off : ℕ) (xs : List (Ext5 × (Fin n → Ext5))) :
    (weighted α off (xs.map Prod.fst) - weighted α off (xs.map fun lane => lane.2 i)) * den =
      weighted α off (xs.map fun lane => (lane.1-lane.2 i)*den) := by
  induction xs generalizing off with
  | nil => simp [weighted]
  | cons x xs ih =>
    simp only [List.map_cons,weighted]
    rw [← ih]
    ring

private theorem term_eq {n} (D : Fin n ↪ Ext5) (α : Ext5) (i : Fin n) (off : ℕ) (c : Claim n) :
    term D α i off c = weighted α off ((words D c).map (· i)) := by
  unfold term
  rw [← shift]
  simpa [words,List.map_map,Function.comp_def] using lanes α (c.point-D i)⁻¹ i off c.lanes

/-- The Solidity verifier stores the local-point row sum and multiplies it
by alpha^width when the same matrix is opened on the next row. -/
theorem next_row_sum (α : Ext5) (off : ℕ) (row : List Ext5) :
    α^row.length * weighted α off row = α^(off+row.length) * weighted α 0 row := by
  have h := shift α off 0 row
  rw [Nat.add_zero] at h
  rw [h,pow_add]
  ring

/-- At a fixed height the Solidity query loop groups claims with the same
opening point, subtracts all their row sums, and inverts once per group.
This equals the sum of the individual DEEP reductions. -/
theorem group_by_point {m n : ℕ} (group : Fin m → Fin n) (z : Fin n → Ext5) (x : Ext5)
    (claimed row : Fin m → Ext5) :
    ∑ g, ((∑ c ∈ Finset.univ.filter (fun c => group c = g), claimed c) -
      (∑ c ∈ Finset.univ.filter (fun c => group c = g), row c)) * (z g-x)⁻¹ =
    ∑ c, (claimed c-row c)*(z (group c)-x)⁻¹ := by
  calc
    _ = ∑ g, ∑ c ∈ Finset.univ.filter (fun c => group c = g),
          (claimed c-row c)*(z (group c)-x)⁻¹ := by
      apply Finset.sum_congr rfl
      intro g _
      rw [← Finset.sum_sub_distrib,Finset.sum_mul]
      apply Finset.sum_congr rfl
      intro c hc
      rw [(Finset.mem_filter.mp hc).2]
    _ = _ := Finset.sum_fiberwise_of_maps_to (fun i _ => Finset.mem_univ (group i)) _

/-- Process the claims of one height in verifier order. -/
def reduce {n} (D : Fin n ↪ Ext5) (α : Ext5) (i : Fin n) (off : ℕ) : List (Claim n) → Ext5
  | [] => 0
  | c::cs => term D α i off c + reduce D α i (off+c.lanes.length) cs

private theorem reduce_eq {n} (D : Fin n ↪ Ext5) (α : Ext5) (i : Fin n)
    (cs : List (Claim n)) (off : ℕ) :
    reduce D α i off cs = weighted α off ((cs.flatMap (words D)).map (· i)) := by
  induction cs generalizing off with
  | nil => rfl
  | cons c cs ih =>
    simp only [reduce,List.flatMap_cons,List.map_append,append,term_eq,ih,words,List.length_map]

/-- Flattening the actual sequence of matrices and points assigns each lane
its correct power. A matrix opened twice supplies two claims. -/
theorem power_word {n ℓ} (D : Fin n ↪ Ext5) (α : Ext5) (cs : List (Claim n))
    (U : Fin (ℓ+1) → Fin n → Ext5) (layout : cs.flatMap (words D) = List.ofFn U) :
    (fun i => reduce D α i 0 cs) = powerBatchedWord U α := by
  funext i
  rw [reduce_eq,layout,List.map_ofFn,ofFn]
  simp [powerBatchedWord]

abbrev Claims := (t : Fin 6) → List (Claim (size t))

def Shape (cs : Claims) : Prop :=
  ∀ t, ((cs t).flatMap (words (domain t))).length = (tables t).lastPower+1

def columns (cs : Claims) (shape : Shape cs) : Words := fun t j =>
  ((cs t).flatMap (words (domain t)))[j.val]'(by rw [shape t]; exact j.isLt)

theorem layout (cs : Claims) (shape : Shape cs) (t : Fin 6) :
    (cs t).flatMap (words (domain t)) = List.ofFn (columns cs shape t) := by
  apply List.ext_getElem
  · simpa using shape t
  · intro i h₁ h₂
    rw [List.getElem_ofFn]
    rfl

def agrees (cs : Claims) (shape : Shape cs) (α : Ext5) : Prop :=
  ∀ (t : Fin 6) (P : Ext5[X]), P.degree < degree t →
    (tables t).threshold ≤ (polynomialAgreementSet (domain t)
      (fun i => reduce (domain t) α i 0 (cs t)) P).card →
    HasExactPowerAgreement (domain t) (columns cs shape t) (RingHom.id Ext5) (degree t) α P

/-- Outside one exceptional set of density at most 2^-107, agreement with
the grouped DEEP sum in any of the six tables lifts to its original reduction
words on the same positions. Each group's lane count is fixed by the key. -/
theorem settlement (cs : Claims) (shape : Shape cs) :
    ∃ bad : Finset Ext5, (bad.card : ℝ) / Fintype.card Ext5 ≤ 1/2^107 ∧
      ∀ α ∉ bad, agrees cs shape α := by
  obtain ⟨bad,h,all⟩ := shared_challenge domain (columns cs shape)
  refine ⟨bad,h,?_⟩
  intro α ha t P deg agree
  rw [power_word _ _ _ _ (layout cs shape t)] at agree
  exact all α ha t P deg agree

/-- The shared Keccak sampler, including rejection and digest refills, for a
fresh root batching challenge with fixed claims and the given cache bound. -/
theorem keccak (cs : Claims) (shape : Shape cs) (cache : KeccakSampling.Digest → Option KeccakSampling.Digest)
    (seen : Finset KeccakSampling.Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    KeccakChallenge.failure cache (agrees cs shape) ≤
      1/(2:ℝ)^107 + 1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 :=
  KeccakChallenge.transfer _ _ (settlement cs shape) cache seen fresh

end SealStark.RootReductions
