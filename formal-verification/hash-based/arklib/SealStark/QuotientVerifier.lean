module

public import SealStark.QuotientDomain
public import SealStark.PowerTables

/-! The direct constraint stage combines five extension openings per quotient
chunk. Verify its deployed constants and connect the field expression to the
same recomposition polynomial used by the honest prover and the ZK simulator. -/

@[expose] public section

namespace SealStark.QuotientVerifier

open Finset Polynomial RandomizerOpenings KoalaBear CompPoly.Extension
open QuotientMask TraceQuotient ClientOpenings QueryDomain VerifierMul

def entry (c qc : Bool) (i : Fin 8) : ℕ :=
  PowerTables.entry (quotientTable c qc).digits i.val

set_option maxRecDepth 65536 in
set_option maxHeartbeats 2500000 in
theorem constants (c : Bool) : ∀ i : Fin 8,
    entry c false i = (((client c).nodes i)⁻¹).val ∧
    entry c true i = (normalizer (client c).nodes i).val := by
  cases c <;> decide +kernel

def weight (c : Bool) (ζ : G) (i : Fin 8) : G :=
  (entry c true i : G) * ∏ j ∈ univ.erase i, (ζ^(client c).rows * (entry c false j : G) - 1)

set_option maxHeartbeats 900000 in
theorem weight_selector (c : Bool) (ζ : G) (i : Fin 8) :
    weight c ζ i = ((selector (client c).rows (client c).nodes i).map (algebraMap F G)).eval ζ := by
  have base (v : F) : (v.val : G) = algebraMap F G v := by
    calc
      _ = algebraMap F G (v.val : F) := (map_natCast (algebraMap F G) _).symm
      _ = _ := congrArg (algebraMap F G) (ZMod.natCast_zmod_val v)
  have qs (j : Fin 8) : (entry c false j : G) = algebraMap F G ((client c).nodes j)⁻¹ := by
    rw [(constants c j).1,base]
  have qc : (entry c true i : G) = algebraMap F G (normalizer (client c).nodes i) := by
    rw [(constants c i).2,base]
  simp only [weight,qs,qc,selector,vanish,Polynomial.map_mul,Polynomial.map_prod,
    map_C, Polynomial.map_sub, Polynomial.map_pow, map_X, eval_mul, eval_prod, eval_C, eval_sub, eval_pow, eval_X]
  apply congrArg (fun x : G => algebraMap F G (normalizer (client c).nodes i) * x)
  apply prod_congr rfl
  intro j _
  rw [mul_sub, ← map_mul, inv_mul_cancel₀ ((client c).nodes_valid.2 j), map_one, mul_comm]

/-- Recomposition at an arbitrary extension point. Only the first five
entries of each ten-word opening belong to the quotient data. -/
def stage (c : Bool) (ζ : G) (openings : Fin 8 → Fin 5 → G) : G :=
  ∑ i, weight c ζ i * ∑ k, (Ext.gen : G)^k.val * openings i k

/-- Field values held in the two scan arrays at prefix[i] and suffix[i+1].
The stage multiplies them, omitting the i-th coset vanishing factor. -/
def stageWeight (c : Bool) (ζ : G) (i : Fin 8) : G :=
  let u := fun j : Fin 8 => ζ^(client c).rows * (entry c false j : G) - 1
  (∏ j ∈ Iio i, u j) * (∏ j ∈ Ioi i, u j) * (entry c true i : G)

theorem stageWeight_eq (c : Bool) (ζ : G) (i : Fin 8) : stageWeight c ζ i = weight c ζ i := by
  have disj : Disjoint (Iio i) (Ioi i) := disjoint_left.mpr fun j lo hi =>
    (lt_asymm (mem_Iio.mp lo) (mem_Ioi.mp hi))
  have parts : Iio i ∪ Ioi i = univ.erase i := by
    ext j
    simp only [mem_union,mem_Iio,mem_Ioi,mem_erase,mem_univ,and_true]
    exact ne_iff_lt_or_gt.symm
  simp only [stageWeight,weight,← prod_union disj,parts,mul_comm]

/-- The inner loop starts at lane four and inserts the four lower
coefficients in decreasing order, multiplying by the quintic generator. -/
def horner (v : Fin 5 → G) : G :=
  let x := (Ext.gen : G)
  x*(x*(x*(x*v 4+v 3)+v 2)+v 1)+v 0

theorem horner_eq (v : Fin 5 → G) : horner v = ∑ k, (Ext.gen : G)^k.val * v k := by
  simp [horner,Fin.sum_univ_succ,Fin.val_succ]
  ring

def fromChunks (c : Bool) (ζ : G) (v : Fin 8 → Fin 5 → G) : G :=
  ∑ i, stageWeight c ζ i * horner (v i)

theorem fromChunks_eq (c : Bool) (ζ : G) (v : Fin 8 → Fin 5 → G) :
    fromChunks c ζ v = stage c ζ v := by simp only [fromChunks,stage,stageWeight_eq,horner_eq]

private theorem gen_basis (i : Fin 5) : (Ext.gen : G)^i.val = basis i := by
  apply coordinates.injective
  ext k
  simp only [coordinates_lane]
  rw [← repr_lane (basis i), basis.repr_self, Finsupp.single_apply]
  have coord : ∀ i k : Fin 5, (Ext.coeff ((Ext.gen : G)^i.val) k).val =
      if i = k then 1 else 0 := by decide +kernel
  apply ZMod.val_injective
  by_cases h : i = k
  · simp [coord,h]; rfl
  · simp [coord,h]


theorem stage_eval (c : Bool) (ζ : G) (q : Fin 5 → Fin 8 → F[X]) :
    stage c ζ (fun i k => ((q k i).map (algebraMap F G)).eval ζ) =
      (quotient (client c).rows (client c).nodes basis q).eval ζ := by
  simp only [stage,quotient,recompose,eval_finsetSum,eval_smul,smul_eq_mul,
    Polynomial.map_sum,Polynomial.map_mul,eval_mul,weight_selector,gen_basis,
    Finset.mul_sum]
  rw [sum_comm]
  apply sum_congr rfl
  intro k _
  apply sum_congr rfl
  intro i _
  ring

theorem masked_stage (c : Bool) (ζ : G) (q : Fin 5 → Fin 8 → F[X])
    (r : ChunkMasks F 5 7 (client c).rows) :
    fromChunks c ζ (fun i k => ((chunk (client c).nodes q r k i).map (algebraMap F G)).eval ζ) =
    (quotient (client c).rows (client c).nodes basis q).eval ζ := by
  rw [fromChunks_eq,stage_eval,QuotientDomain.masked]

/-- The modeled OOD comparison on claimed openings from fixed polynomials.
The verifier rejects a zero trace vanishing value before doing this check. -/
def check (c : Bool) (A : G[X]) (q : Fin 5 → Fin 8 → F[X]) (z : G) : Prop :=
  z^(client c).rows ≠ 1 ∧ A.eval z = (z^(client c).rows-1) *
    fromChunks c z (fun i k => ((q k i).map (algebraMap F G)).eval z)

private noncomputable def discrepancy (c : Bool) (A : G[X]) (q : Fin 5 → Fin 8 → F[X]) : G[X] :=
  A - ((Polynomial.X : G[X])^(client c).rows - (1 : G[X])) * quotient (client c).rows (client c).nodes basis q

/-- Uniform one-point identity testing for a family fixed before zeta.
Each folded numerator and all of its alleged chunks may be chosen arbitrarily
within the stated degree bounds. Outside the exceptional set, acceptance
forces every folded trace row of that particular candidate to vanish. -/
theorem fixed_candidates (c : Bool) {L : ℕ} (A : Fin L → G[X])
    (q : Fin L → Fin 5 → Fin 8 → F[X])
    (degree : ∀ l, (A l).natDegree ≤ 6*(client c).rows)
    (chunks : ∀ l k i, (q l k i).natDegree < 2*(client c).rows) :
    ∃ bad : Finset G, bad.card ≤ L*(10*(client c).rows-1) ∧
      ∀ z ∉ bad, ∀ l, check c (A l) (q l) z →
        ∀ x : G, x^(client c).rows = 1 → (A l).eval x = 0 := by
  classical
  let p := client c
  let D := fun l => discrepancy c (A l) (q l)
  let S := fun l => (D l).roots.toFinset
  have pos : 0 < p.rows := by cases c <;> decide
  have limit (l) : (D l).natDegree ≤ 10*p.rows-1 := by
    have chunkDeg := QuotientDomain.quotient_degree p (q l) (d := 2*p.rows-1) fun k i =>
      Nat.le_sub_one_of_lt (chunks l k i)
    have vanishDeg : ((Polynomial.X : G[X])^p.rows - (1 : G[X])).natDegree = p.rows := by rw [← C_1,natDegree_X_pow_sub_C]
    change (A l - ((Polynomial.X : G[X])^p.rows - 1) * quotient p.rows p.nodes basis (q l)).natDegree ≤ _
    apply (natDegree_sub_le _ _).trans
    apply max_le
    · have := degree l; change (A l).natDegree ≤ 6*p.rows at this; omega
    · apply natDegree_mul_le.trans
      rw [vanishDeg]; omega
  refine ⟨univ.biUnion S,?_,?_⟩
  · simpa only [card_univ,Fintype.card_fin] using card_biUnion_le_card_mul univ S (10*p.rows-1)
      (fun l _ => (Multiset.toFinset_card_le _).trans ((card_roots' _).trans (limit l)))
  · intro z clean l pass x hx
    have id : D l = 0 := by
      by_contra ne
      apply clean
      apply mem_biUnion.mpr
      refine ⟨l,mem_univ _,Multiset.mem_toFinset.mpr ((mem_roots ne).mpr ?_)⟩
      simpa only [D,discrepancy,IsRoot.def,eval_sub,eval_mul,eval_pow,eval_X,eval_one,
        sub_eq_zero,fromChunks_eq,stage_eval] using pass.2
    have h := congrArg (fun P : G[X] => P.eval x) id
    simpa [D,discrepancy,hx] using h

/-- For either direct verifier, transfer the fixed-family bound to one
fresh Keccak extension challenge using the shared refill and rejection model. -/
theorem sampled_check (c : Bool) {L : ℕ} (A : Fin L → G[X]) (q : Fin L → Fin 5 → Fin 8 → F[X])
    (degree : ∀ l, (A l).natDegree ≤ 6*(client c).rows)
    (chunks : ∀ l k i, (q l k i).natDegree < 2*(client c).rows)
    (cache : KeccakSampling.Digest → Option KeccakSampling.Digest)
    (seen : Finset KeccakSampling.Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    KeccakChallenge.failure cache (fun z => ∀ l, check c (A l) (q l) z →
      ∀ x : G, x^(client c).rows = 1 → (A l).eval x = 0) ≤
      ((L*(10*(client c).rows-1) : ℕ) : ℝ) / (fieldSize:ℝ)^5 +
      1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 := by
  apply KeccakChallenge.transfer _ _ _ cache seen fresh
  obtain ⟨bad,count,good⟩ := fixed_candidates c A q degree chunks
  refine ⟨bad,?_,good⟩
  rw [card_ext5,Nat.cast_pow]
  exact div_le_div_of_nonneg_right (by exact_mod_cast count) (by positivity)

end SealStark.QuotientVerifier
