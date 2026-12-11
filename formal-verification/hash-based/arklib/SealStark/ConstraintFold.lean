module

public import SealStark.QuotientVerifier

/-! Lift vanishing of the folded AIR at every trace row to vanishing of
each assertion. The statement is for fixed candidate traces before alpha.
Constraint folding uses the forward order of Rust's scalar evaluator. -/

@[expose] public section

namespace SealStark.ConstraintFold

open Polynomial Finset RandomizerOpenings QueryDomain QuotientVerifier

def count (c : Bool) := if c then 394 else 486

/-- The scalar Rust evaluator walks the assertion list left to right. -/
def fold (a : G) (values : List G) : G :=
  values.foldl (fun acc v => acc*a+v) 0

private noncomputable def reversed : List G → G[X]
  | [] => 0
  | v::vs => reversed vs * (Polynomial.X : G[X]) + Polynomial.C v

private theorem fold_eval (a : G) (v : List G) :
    fold a v = (reversed v.reverse).eval a := by
  rw [fold,List.foldl_eq_foldr_reverse]
  induction v.reverse with
  | nil => simp [reversed]
  | cons x xs ih => simp only [List.foldr_cons,ih,reversed,eval_add,eval_mul,eval_X,eval_C]

private theorem coefficients {v : List G} (zero : reversed v = 0) :
    ∀ x ∈ v, x = 0 := by
  induction v with
  | nil => simp
  | cons x xs ih =>
    have hx := congrArg (fun P : G[X] => P.eval 0) zero
    have head : x = 0 := by simpa [reversed] using hx
    have tail : reversed xs = 0 := by simpa [reversed,head] using zero
    simpa [head] using ih tail

private theorem degree (v : List G) : (reversed v).natDegree ≤ v.length-1 := by
  induction v with
  | nil => simp [reversed]
  | cons x xs ih =>
    cases xs with
    | nil => simp [reversed]
    | cons y ys =>
      apply (natDegree_add_le _ _).trans
      apply max_le
      · apply natDegree_mul_le.trans
        simp only [natDegree_X,List.length_cons] at *
        omega
      · simp

abbrev Rows (c : Bool) := Fin (client c).rows → Fin (count c) → G

/-- For each false trace it suffices to choose one violating row before the
challenge is sampled. This charges the assertion count once per candidate,
independently of trace length and the number of violated assertions. -/
theorem fixed_rows (c : Bool) {L : ℕ} (v : Fin L → Rows c) :
    ∃ bad : Finset G, bad.card ≤ L*(count c-1) ∧
      ∀ a ∉ bad, ∀ l, (∀ i, fold a (List.ofFn (v l i)) = 0) → ∀ i k, v l i k = 0 := by
  classical
  let selected (l : Fin L) : Fin (client c).rows :=
    if h : ∃ i, ∃ k, v l i k ≠ 0 then h.choose else ⟨0,by cases c <;> decide⟩
  let P := fun l => reversed (List.ofFn (v l (selected l))).reverse
  let S := fun l => (P l).roots.toFinset
  have bound (l) : (S l).card ≤ count c-1 := by
    apply (Multiset.toFinset_card_le _).trans ((card_roots' _).trans ?_)
    simpa only [List.length_reverse,List.length_ofFn] using degree (List.ofFn (v l (selected l))).reverse
  refine ⟨univ.biUnion S,?_,?_⟩
  · simpa only [card_univ,Fintype.card_fin] using card_biUnion_le_card_mul univ S _ (fun l _ => bound l)
  · intro a clean l vanished i k
    by_contra ne
    have existsBad : ∃ i, ∃ k, v l i k ≠ 0 := ⟨i,k,ne⟩
    have selectedBad : ∃ k, v l (selected l) k ≠ 0 := by
      simpa only [selected,dite_eq_left existsBad] using existsBad.choose_spec
    obtain ⟨j,bad⟩ := selectedBad
    have nonzero : P l ≠ 0 := fun z => bad (coefficients z _ (List.mem_reverse.mpr
      (List.mem_ofFn.mpr ⟨j,rfl⟩)))
    apply clean
    exact mem_biUnion.mpr ⟨l,mem_univ _,Multiset.mem_toFinset.mpr ((mem_roots nonzero).mpr
      (by simpa only [P,IsRoot.def,← fold_eval] using vanished (selected l)))⟩

/-- Transfer the constraint-folding error to one fresh extension challenge
of the direct verifier under the shared Keccak refill model. -/
theorem sampled_fold (c : Bool) {L : ℕ} (v : Fin L → Rows c)
    (cache : KeccakSampling.Digest → Option KeccakSampling.Digest)
    (seen : Finset KeccakSampling.Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    KeccakChallenge.failure cache (fun a => ∀ l, (∀ i, fold a (List.ofFn (v l i)) = 0) →
      ∀ i k, v l i k = 0) ≤ ((L*(count c-1) : ℕ) : ℝ) / (KoalaBear.fieldSize:ℝ)^5 +
      1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 := by
  apply KeccakChallenge.transfer _ _ _ cache seen fresh
  obtain ⟨bad,counted,good⟩ := fixed_rows c v
  refine ⟨bad,?_,good⟩
  rw [KoalaBear.card_ext5,Nat.cast_pow]
  exact div_le_div_of_nonneg_right (by exact_mod_cast counted) (by positivity)

/-- Outside the two exceptional sets, the modeled OOD check forces every
assertion of the chosen candidate to vanish. The candidate trace family is
fixed before alpha. For each alpha the folded numerators and quotient chunks
may depend on alpha and must be fixed before zeta. -/
theorem two_rounds (c : Bool) {L : ℕ} (v : Fin L → Rows c)
    (A : G → Fin L → G[X]) (q : G → Fin L → Fin 5 → Fin 8 → F[X])
    (degreeBound : ∀ a l, (A a l).natDegree ≤ 6*(client c).rows)
    (chunkBound : ∀ a l k i, (q a l k i).natDegree < 2*(client c).rows)
    (traceValues : ∀ a l (i : Fin (client c).rows),
      (A a l).eval ((algebraMap F G (client c).step)^i.val) = fold a (List.ofFn (v l i))) :
    ∃ badAlpha : Finset G, badAlpha.card ≤ L*(count c-1) ∧ ∀ a ∉ badAlpha,
      ∃ badZeta : Finset G, badZeta.card ≤ L*(10*(client c).rows-1) ∧ ∀ z ∉ badZeta,
        ∀ l, check c (A a l) (q a l) z → ∀ i k, v l i k = 0 := by
  obtain ⟨badA,ha,first⟩ := fixed_rows c v
  refine ⟨badA,ha,fun a cleanA => ?_⟩
  obtain ⟨badZ,hz,second⟩ := fixed_candidates c (A a) (q a) (degreeBound a) (chunkBound a)
  refine ⟨badZ,hz,fun z cleanZ l ok => first a cleanA l fun i => ?_⟩
  rw [← traceValues]
  apply second z cleanZ l ok
  have period : (client c).step^(client c).rows = 1 := (KoalaDomains.primitive (client c).traceLog).pow_eq_one
  rw [← pow_mul,Nat.mul_comm,pow_mul,← map_pow,period,
    map_one,one_pow]

end SealStark.ConstraintFold
