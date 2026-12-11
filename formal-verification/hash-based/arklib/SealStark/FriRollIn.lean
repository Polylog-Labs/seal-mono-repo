module

public import SealStark.FriDomain
public import ArkLib.ProofSystem.Fri.FoldingSoundness

/-! In a multi-height PCS, the folded value also carries a lower row at
weight β^arity. Agreement preservation must bind both constituent words on the
same output positions under the same challenge. -/

@[expose] public section

namespace SealStark.FriRollIn

open Polynomial Domain ProximityGap ReedSolomon LinearCode CoreDefinitions
variable {F : Type} [Field F] [DecidableEq F] {n k : ℕ}

noncomputable def components (domain : SmoothCosetFftDomain n F) (f : Fin (2^n) → F)
    (lower : Fin (2^(n-k)) → F) :
    Fin (2^k+1) → Fin (2^(n-k)) → F :=
  Fin.lastCases lower (fun j x => foldWordAuxCoeff domain f k j (domain.subdomain k x))

/-- This is the same challenge for the fold and the added word. -/
theorem batched (domain : SmoothCosetFftDomain n F) (f : Fin (2^n) → F)
    (lower : Fin (2^(n-k)) → F) (β : F) (x : Fin (2^(n-k))) :
    powerBatchedWord (components domain f lower) β x =
      foldWord domain f k β x + β^(2^k)*lower x := by
  rw [powerBatchedWord, Fin.sum_univ_castSucc]
  simp only [components, Fin.lastCases_castSucc, Fin.lastCases_last, Fin.val_castSucc,
    Fin.val_last, foldWord, foldValue_eq_sum_of_foldAuxCoeff_mul_pow_alpha]
  congr 1
  apply Finset.sum_congr rfl
  intro i _
  ring

/-- Exact power agreement of the arity+1 words recovers an input codeword
on the entire preimage of the same agreement set and a lower codeword on the
set itself. There is no separate challenge or independence premise for the
lower word. -/
theorem lift (domain : SmoothCosetFftDomain n F) (f : Fin (2^n) → F)
    (lower : Fin (2^(n-k)) → F) (d : ℕ) (β : F) (P : F[X])
    (exactAgreement : HasExactPowerAgreement (domain.subdomain k) (components domain f lower)
      (RingHom.id F) d β P) :
    let T := polynomialAgreementSet (domain.subdomain k)
      (fun x => foldWord domain f k β x + β^(2^k)*lower x) P
    (∃ u ∈ code domain (2^k*d), ∀ i x, x ∈ T → domain i^(2^k) = domain.subdomain k x →
      u i = f i) ∧
    (∃ q : F[X], q.degree < d ∧ ∀ x ∈ T, q.eval (domain.subdomain k x) = lower x) := by
  intro T
  obtain ⟨polys, deg, _, eq⟩ := exactAgreement
  have agrees (x) (hx : x ∈ T) (j) :
      (polys j).eval (domain.subdomain k x) = components domain f lower j x := by
    refine (mem_commonCurveAgreementSet (domain.subdomain k) (components domain f lower) polys x).mp ?_ j
    rw [← eq]
    apply (mem_polynomialAgreementSet _ _ _ _).mpr
    have h := (mem_polynomialAgreementSet _ _ _ _).mp hx
    simpa only [RingHom.id_apply, Function.Embedding.trans_apply, Function.Embedding.coeFn_mk, batched] using h
  constructor
  · apply Fri.exists_codeword_agree_of_coefficients (k := k) (d := d) domain f T
    intro j
    apply (mem_projectedCodeSubmod_iff _ _ _).mpr
    use evalOnPoints (domain.subdomain k) (polys j.castSucc)
    constructor
    · exact evalOnPoints_mem_code_of_degree_lt (deg j.castSucc)
    · funext x
      change foldWordAuxCoeff domain f k j (domain.subdomain k x.val) =
        (polys j.castSucc).eval (domain.subdomain k x.val)
      simpa only [components, Fin.lastCases_castSucc] using (agrees x.val x.property j.castSucc).symm
  · exact ⟨polys (Fin.last _), deg _, fun x hx => by simpa [components] using agrees x hx (Fin.last _)⟩

end SealStark.FriRollIn
