module

public import SealStark.ClientOpenings

/-! Honest quotient reconstruction on the actual shifted KoalaBear domain.
An eight-way split commits the five base coordinates of the quotient on
every eighth point. Interpolating those rows and recomposing determines
the quotient polynomial at every point of the extension field. -/

@[expose] public section

namespace SealStark.QuotientDomain

open Polynomial Finset KoalaBear KoalaDomains ClientOpenings QuotientMask
open RandomizerOpenings TraceQuotient

theorem size (p : Profile) : 2^p.chunkLog.val = 8*p.rows := by cases p <;> decide

def point (p : Profile) (j : Fin (2^p.chunkLog.val)) : F :=
  primitiveRoot * root p.chunkLog ^ j.val

def slot (p : Profile) (j : Fin (2^p.chunkLog.val)) : Fin 8 := Fin.ofNat 8 j.val

theorem point_node (p : Profile) (j : Fin (2^p.chunkLog.val)) :
    (point p j)^p.rows = p.nodes (slot p j) := by
  have hperiod : (root p.chunkLog ^ p.rows)^8 = 1 := by
    rw [← pow_mul, Nat.mul_comm, ← size, (primitive p.chunkLog).pow_eq_one]
  have split : (root p.chunkLog ^ p.rows)^j.val = (root p.chunkLog ^ p.rows)^(j.val%8) := by
    calc
      _ = (root p.chunkLog ^ p.rows)^(j.val%8+8*(j.val/8)) := by rw [Nat.mod_add_div]
      _ = _ := by rw [pow_add,pow_mul,hperiod,one_pow,mul_one]
  simpa only [point, Profile.nodes, chunkNodes, mul_pow, ← pow_mul, Nat.mul_comm p.rows,
    slot, Fin.val_ofNat] using congrArg (fun z => primitiveRoot^p.rows*z) split

private theorem selector_at (p : Profile) (i : Fin 8) (j : Fin (2^p.chunkLog.val)) :
    (selector p.rows p.nodes i).eval (point p j) = if i = slot p j then 1 else 0 := by
  rw [selector_lagrange _ _ p.nodes_valid.1 p.nodes_valid.2, eval_comp]
  simp only [eval_pow,eval_X,point_node]
  split
  · rename_i e; subst i; exact Lagrange.eval_basis_self p.nodes_valid.1.injOn (mem_univ _)
  · rename_i ne; exact Lagrange.eval_basis_of_ne ne (mem_univ _)

private theorem selector_degree (p : Profile) (i : Fin 8) :
    (selector p.rows p.nodes i).natDegree ≤ 7*p.rows := by
  rw [selector_lagrange _ _ p.nodes_valid.1 p.nodes_valid.2, natDegree_comp,
    Lagrange.natDegree_basis p.nodes_valid.1.injOn (mem_univ _)]
  simp

/-- Recomposition adds at most seven coset sizes to the degree of a
coordinate polynomial. This also applies to arbitrary purported chunks. -/
theorem quotient_degree (p : Profile) (q : Fin 5 → Fin 8 → F[X]) {d : ℕ}
    (deg : ∀ k i, (q k i).natDegree ≤ d) :
    (quotient p.rows p.nodes basis q).natDegree ≤ 7*p.rows+d := by
  apply natDegree_sum_le_of_forall_le
  intro k _
  apply (natDegree_smul_le ..).trans
  apply (natDegree_map_le ..).trans
  apply natDegree_sum_le_of_forall_le
  intro i _
  exact natDegree_mul_le.trans (Nat.add_le_add (selector_degree p i) (deg k i))

/-- The unmasked chunks have degree below N. Bounds and evaluations of
their coordinate interpolants imply equality of extension polynomials.
There is no evaluation-at-a-single-challenge assumption. -/
theorem reconstruct (p : Profile) (Q : G[X]) (q : Fin 5 → Fin 8 → F[X])
    (bounded : Q.natDegree < 8*p.rows) (small : ∀ k i, (q k i).natDegree < p.rows)
    (rows : ∀ j k, (q k (slot p j)).eval (point p j) = (coordinates (Q.eval (lde p.chunkLog j))) k) :
    quotient p.rows p.nodes basis q = Q := by
  have coordinate (k : Fin 5) (j : Fin (2^p.chunkLog.val)) :
      (recompose p.rows p.nodes (q k)).eval (point p j) = (q k (slot p j)).eval (point p j) := by
    classical
    simp [recompose,eval_finsetSum,selector_at]
  apply eq_of_natDegree_lt_card_of_eval_eq _ _ (lde p.chunkLog).injective
  · intro j
    unfold quotient
    rw [eval_finsetSum]
    have hx : lde p.chunkLog j = algebraMap F G (point p j) := rfl
    simp only [eval_smul,hx,eval_map_apply,coordinate,rows,smul_eq_mul]
    simpa only [Algebra.smul_def, repr_lane, coordinates_lane, hx, mul_comm] using basis.sum_repr (Q.eval (lde p.chunkLog j))
  · have npos : 0 < p.rows := by cases p <;> decide
    have bound := quotient_degree p q (d := p.rows-1) fun k i => by have := small k i; omega
    rw [Fintype.card_fin,size]
    exact max_lt_iff.mpr ⟨by omega,bounded⟩

theorem masked (p : Profile) (q : Fin 5 → Fin 8 → F[X]) (r : ChunkMasks F 5 7 p.rows) :
    quotient p.rows p.nodes basis (chunk p.nodes q r) = quotient p.rows p.nodes basis q := by
  unfold quotient
  apply Finset.sum_congr rfl
  intro j _
  rw [show recompose p.rows p.nodes (chunk p.nodes q r j) = recompose p.rows p.nodes (q j) from
    recompose_masked _ _ p.nodes_valid.1 p.nodes_valid.2 _ _]

private theorem divisor (p : Profile) (A : G[X])
    (trace : ∀ i : Fin p.rows, A.eval ((algebraMap F G p.step)^i.val) = 0) :
    X^p.rows - 1 ∣ A := by
  have pos : 0 < p.rows := by cases p <;> decide
  have : NeZero p.rows := ⟨pos.ne'⟩
  have h : IsPrimitiveRoot (algebraMap F G p.step) p.rows :=
    (primitive p.traceLog).map_of_injective (algebraMap F G).injective
  rw [X_pow_sub_one_eq_prod pos h]
  apply Finset.prod_dvd_of_coprime
  · exact fun x _ y _ ne => isCoprime_X_sub_C_of_isUnit_sub (sub_ne_zero.mpr ne).isUnit
  · intro x hx
    obtain ⟨i, hi, e⟩ := h.eq_pow_of_pow_eq_one ((mem_nthRootsFinset pos _).mp hx)
    exact dvd_iff_isRoot.mpr (by simpa only [IsRoot.def, ← e] using trace ⟨i,hi⟩)

private theorem off_domain (p : Profile) (j : Fin (2^p.chunkLog.val)) :
    (lde p.chunkLog j)^p.rows - 1 ≠ 0 := by
  have ne := ObservationGeometry.lde_off_trace p.chunkLog p.rows
    (by rw [size]; exact dvd_mul_left _ _) (by cases p <;> decide) j
  apply sub_ne_zero.mpr
  change (algebraMap F G (point p j))^p.rows ≠ 1
  rw [← map_pow, ← map_one (algebraMap F G)]
  exact (algebraMap F G).injective.ne ne

/-- If all trace rows satisfy the folded AIR and the quotient rows contain
the folded numerator divided by the trace vanishing polynomial, the five
coordinate interpolants reconstruct the polynomial quotient identically.
The trace and quotient degree bounds are explicit implementation obligations. -/
theorem folded_identity (p : Profile) (A : G[X]) (q : Fin 5 → Fin 8 → F[X])
    (trace : ∀ i : Fin p.rows, A.eval ((algebraMap F G p.step)^i.val) = 0)
    (degree : A.natDegree < 9*p.rows) (small : ∀ k i, (q k i).natDegree < p.rows)
    (rows : ∀ j k, (q k (slot p j)).eval (point p j) =
      coordinates (A.eval (lde p.chunkLog j) / ((lde p.chunkLog j)^p.rows-1)) k) :
    A = (X^p.rows-1) * quotient p.rows p.nodes basis q := by
  obtain ⟨Q,hQ⟩ := divisor p A trace
  have pos : 0 < p.rows := by cases p <;> decide
  have bound : Q.natDegree < 8*p.rows := by
    by_cases zero : Q = 0
    · simpa [zero] using pos
    · rw [hQ,natDegree_mul (by simpa using X_pow_sub_C_ne_zero (R := G) pos 1) zero,
        ← C_1, natDegree_X_pow_sub_C] at degree
      omega
  rw [reconstruct p Q q bound small]
  · exact hQ
  · intro j k
    rw [rows,hQ,eval_mul,eval_sub,eval_pow,eval_X,eval_one,
      mul_div_cancel_left₀ _ (off_domain p j)]

open ObservationGeometry DeepReduction

/-- None of the simulator's observed points, including every conjugate
of the extension challenge, is a zero of the trace vanishing polynomial. -/
theorem off_observations (p : Profile) (ζ : G) (outside : ζ ∉ embed.range)
    (indices : Finset (Fin (2^p.ldeLog.val))) {y : G} (hy : y ∈ points ζ (p.queryPoints indices)) :
    y^p.rows-1 ≠ 0 := by
  have pos : 0 < p.rows := by cases p <;> decide
  have h := disjoint_trace pos p.step (primitive p.traceLog) ζ outside _ (p.offTrace indices)
  have hx := (covers_rotations ζ p.step _ y hy).1
  have choice := aeval_ne_zero_of_isCoprime h y
  rw [aeval_def, ← eval_map] at choice
  simpa only [Polynomial.map_sub, Polynomial.map_pow, map_X, Polynomial.map_one,
    eval_sub, eval_pow, eval_X, eval_one] using choice.resolve_right (by
      simpa only [aeval_def, ← eval_map] using not_ne_iff.mpr hx)

/-- Evaluate the identity at all points on which the joint simulator depends.
The evaluator supplies the folded numerator; division is justified separately
at every observed point, including query positions that lie on a chunk coset. -/
theorem matchesAIR (p : Profile) (ζ : G) (outside : ζ ∉ embed.range)
    (indices : Finset (Fin (2^p.ldeLog.val))) (w : Fin p.width → F[X])
    (gate : G → (Fin p.width → G) → (Fin p.width → G) → G)
    (A : TraceMasks F p.width p.rows → G[X])
    (q : TraceMasks F p.width p.rows → Fin 5 → Fin 8 → F[X])
    (traceZeros : ∀ r (i : Fin p.rows), (A r).eval ((embed p.step)^i.val) = 0)
    (degree : ∀ r, (A r).natDegree < 9*p.rows)
    (small : ∀ r k i, (q r k i).natDegree < p.rows)
    (rows : ∀ r j k, (q r k (slot p j)).eval (point p j) =
      coordinates ((A r).eval (lde p.chunkLog j) / ((lde p.chunkLog j)^p.rows-1)) k)
    (evaluation : ∀ r y, y ∈ points ζ (p.queryPoints indices) → (A r).eval y = gate y
      (fun j => ((trace (X^p.rows-1) w r j).map embed).eval y)
      (fun j => ((trace (X^p.rows-1) w r j).map embed).eval (embed p.step*y))) :
    MatchesAIR p.nodes basis (X^p.rows-1) p.step (points ζ (p.queryPoints indices))
      (fun y curr next => gate y curr next / (y^p.rows-1)) w q := by
  intro r y hy
  change _ = gate y _ _ / (y^p.rows-1)
  rw [← evaluation r y hy, folded_identity p _ _ (traceZeros r) (degree r) (small r) (rows r),
    eval_mul,eval_sub,eval_pow,eval_X,eval_one, mul_div_cancel_left₀ _ (off_observations p ζ outside indices hy)]

end SealStark.QuotientDomain
