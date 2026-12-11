module

public import SealStark.RootReductions

/-! Recover a single low-degree column from its DEEP quotients, including
columns opened at both zeta and zeta times the trace generator. -/

@[expose] public section

namespace SealStark.RootOpenings

open KoalaBear RootBatching RootReductions ReedSolomon ReedSolomon.HiddenDerivative Polynomial

noncomputable local instance : DecidableEq Ext5 := Classical.typeDecidableEq _

private noncomputable def recover (z v : Ext5) (q : Ext5[X]) : Ext5[X] := C v + (Polynomial.X-C z)*q

private theorem recovered_degree (z v : Ext5) {k : ℕ} (pos : 0 < k) {q : Ext5[X]}
    (degree : q.degree < k) : (recover z v q).natDegree ≤ k := by
  have small : q.natDegree < k := by
    by_cases h : q = 0
    · simpa [h] using pos
    · exact (natDegree_lt_iff_degree_lt h).mpr degree
  unfold recover
  apply (natDegree_add_le _ _).trans (max_le (by simp) ?_)
  apply (natDegree_mul_le ..).trans
  rw [natDegree_X_sub_C]
  omega

private theorem recovered_eval {z v x y : Ext5} {q : Ext5[X]} (sep : z ≠ x)
    (val : q.eval x = (v-y)*(z-x)⁻¹) : (recover z v q).eval x = y := by
  simp only [recover,eval_add,eval_mul,eval_sub,eval_C,eval_X,val]
  field_simp [sub_ne_zero.mpr sep]
  ring

/-- All openings of a specific committed column in one table are values of a
single polynomial of degree at most the trace height. It agrees with that column
on the candidate's entire agreement set. -/
def consistent (cs : Claims) (α : Ext5) : Prop :=
  ∀ (t : Fin 6) (P : Ext5[X]), P.degree < degree t →
    let T := polynomialAgreementSet (domain t) (fun i => reduce (domain t) α i 0 (cs t)) P
    (tables t).threshold ≤ T.card →
    (∀ c ∈ cs t, ∀ i ∈ T, c.point ≠ domain t i) →
    ∀ (f : Fin (size t) → Ext5), (∃ c ∈ cs t, ∃ v, (v,f) ∈ c.lanes) →
      ∃ p : Ext5[X], p.natDegree ≤ degree t ∧ (∀ i ∈ T, p.eval (domain t i) = f i) ∧
        ∀ c ∈ cs t, ∀ v, (v,f) ∈ c.lanes → p.eval c.point = v

theorem from_agreement (cs : Claims) (shape : Shape cs) {α : Ext5}
    (good : RootReductions.agrees cs shape α) : consistent cs α := by
  intro t P deg T threshold sep f present
  obtain ⟨Q,low,_,common⟩ := good t P deg threshold
  have same : T = commonCurveAgreementSet (domain t) (columns cs shape t) Q := by
    dsimp only [T]
    rw [power_word _ _ _ _ (RootReductions.layout cs shape t)]
    simpa using common
  have pos : 0 < degree t := by exact Nat.two_pow_pos _
  have enough : degree t < T.card := lt_of_lt_of_le (by fin_cases t <;> decide) threshold
  have candidate (c : Claim (size t)) (hc : c ∈ cs t) (v : Ext5) (hv : (v,f) ∈ c.lanes) :
      ∃ p : Ext5[X], p.natDegree ≤ degree t ∧ (∀ i ∈ T, p.eval (domain t i) = f i) ∧
        p.eval c.point = v := by
    let word := fun i => (v-f i)*(c.point-domain t i)⁻¹
    have mem : word ∈ (cs t).flatMap (words (domain t)) :=
      List.mem_flatMap.mpr ⟨c,hc,List.mem_map.mpr ⟨(v,f),hv,rfl⟩⟩
    rw [RootReductions.layout cs shape t,List.mem_ofFn] at mem
    obtain ⟨j,found⟩ := mem
    refine ⟨recover c.point v (Q j),recovered_degree _ _ pos (low j),?_,by simp [recover]⟩
    intro i hi
    apply recovered_eval (sep c hc i hi)
    have val := (mem_commonCurveAgreementSet _ _ _ _).mp (same ▸ hi) j
    exact val.trans (congrFun found i)
  obtain ⟨c,hc,v,hv⟩ := present
  obtain ⟨p,bound,rows,_⟩ := candidate c hc v hv
  refine ⟨p,bound,rows,?_⟩
  intro d hd w hw
  obtain ⟨q,bq,rq,opens⟩ := candidate d hd w hw
  have eq : p = q := eq_of_natDegree_lt_card_of_eval_eq p q
    (f := fun i : T => domain t i.val) ((domain t).injective.comp Subtype.val_injective)
    (fun i => (rows i i.property).trans (rq i i.property).symm)
    (by rw [Fintype.card_coe]; exact (max_le bound bq).trans_lt enough)
  exact eq ▸ opens

theorem settlement (cs : Claims) (shape : Shape cs) :
    ∃ bad : Finset Ext5, (bad.card : ℝ) / Fintype.card Ext5 ≤ 1/2^102 ∧
      ∀ α ∉ bad, consistent cs α := by
  obtain ⟨bad,h,all⟩ := RootReductions.settlement cs shape
  exact ⟨bad,h,fun α ha => from_agreement cs shape (all α ha)⟩

theorem keccak (cs : Claims) (shape : Shape cs) (cache : KeccakSampling.Digest → Option KeccakSampling.Digest)
    (seen : Finset KeccakSampling.Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    KeccakChallenge.failure cache (consistent cs) ≤
      1/(2:ℝ)^102 + 1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 :=
  KeccakChallenge.transfer _ _ (settlement cs shape) cache seen fresh

end SealStark.RootOpenings
