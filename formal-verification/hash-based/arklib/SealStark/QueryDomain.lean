module

public import SealStark.QueryPositions
public import SealStark.AdaptiveFri
public import SealStark.RootFri

/-! The direct verifier's physical Merkle index and its algebraic opening point. -/

@[expose] public section

namespace SealStark.QueryDomain

open CalldataField VerifierMul CompPoly.CPolynomial.NTT.Transform ClientOpenings

theorem reverse_or (n x y : ℕ) :
    bitRevNat n (x ||| y) = bitRevNat n x ||| bitRevNat n y := by
  induction n generalizing x y with
  | zero => simp [bitRevNat]
  | succ n ih =>
    simp only [bitRevNat, Nat.and_or_distrib_right, Nat.shiftLeft_or_distrib,
      Nat.shiftRight_or_distrib, ih]
    ac_rfl

private def spec (c : Bool) (x : U256) : U256 :=
  word (bitRevNat 32 x.toNat >>> (32-(directLeaves c).logLde))

private theorem spec_or (c : Bool) : Distributes (spec c) := by
  intro x y
  simp only [spec, BitVec.toNat_or, reverse_or, Nat.shiftRight_or_distrib, BitVec.ofNat_or, word]

private theorem impl_or (c : Bool) :
    Distributes (fun x => reverseIndex x (word (directLeaves c).logLde)) :=
  shiftR_or _ _ (compose_or _ _ (both_or _ _ (shiftL_or _ 16 (mask_or _ _ identity_or))
    (shiftR_or _ 16 identity_or)) (compose_or (stage 8 0x00ff00ff) _ (stage_or _ _)
    (compose_or (stage 4 0x0f0f0f0f) _ (stage_or _ _)
    (compose_or (stage 2 0x33333333) (stage 1 0x55555555) (stage_or _ _) (stage_or _ _)))))

set_option maxRecDepth 8192 in
set_option maxHeartbeats 1600000 in
private theorem singleton_eq : ∀ (c : Bool) (i : Fin 256),
    reverseIndex (word (2^i.val)) (word (directLeaves c).logLde) = spec c (word (2^i.val)) := by
  decide

def client : Bool → ClientOpenings.Profile
  | true => .consolidateP100T
  | false => .transactP100T

private theorem width (c : Bool) : (directLeaves c).logLde = (client c).ldeLog.val := by
  cases c <;> decide

/-- Root-of-unity exponent for the physical row drawn from a transcript word. -/
def exponent (c : Bool) (raw : Fin (2^32)) : Fin (2^(client c).ldeLog.val) :=
  ⟨bitRevNat (directLeaves c).logLde (QuerySampling.lowBits _ (directLeaves c).logLde raw).val,
   by rw [← width]; exact bitRevNat_lt ..⟩

/-- The parsed Solidity revl function computes precisely this exponent for both direct keys. -/
theorem reverses_draw (c : Bool) (raw : Fin (2^32)) :
    let idx := QuerySampling.lowBits _ (directLeaves c).logLde raw
    reverseIndex (word idx.val) (word (directLeaves c).logLde) = word (exponent c raw).val := by
  intro idx
  rw [bits_ext _ _ (impl_or c) (spec_or c)
    ((by decide : ∀ b : Bool, reverseIndex 0 (word (directLeaves b).logLde) = spec b 0) c)
    (singleton_eq c)]
  have h : idx.val < 2^256 := idx.isLt.trans_le (by cases c <;> decide)
  simp only [spec,word,BitVec.toNat_ofNat,Nat.mod_eq_of_lt h]
  exact congrArg word (RootFri.rev32_high _ _ (by cases c <;> decide) idx.isLt)

def exponents (c : Bool) (words : Fin 17 → Fin (2^32)) : AdaptiveData.Indices (client c) :=
  Finset.univ.image fun q => exponent c (words q)

theorem within_budget (c : Bool) (words : Fin 17 → Fin (2^32)) :
    (exponents c words).card ≤ (client c).simulationCapacity :=
  Finset.card_image_le.trans_eq (by cases c <;> decide)

open AdaptiveData Polynomial KoalaBear KoalaDomains RandomizerOpenings ObservationGeometry DeepReduction

private theorem eval_at_row {p q M : F[X]} (hm : M.Monic) (same : p %ₘ M = q %ₘ M)
    {x : F} (hx : M.eval x = 0) : p.eval x = q.eval x := by
  obtain ⟨a, ha⟩ := (modByMonic_eq_zero_iff_dvd hm).mp
    (show (p-q) %ₘ M = 0 by rw [sub_modByMonic, same, sub_self])
  have eq := congrArg (fun f : F[X] => f.eval x) ha
  simpa [hx, sub_eq_zero] using eq

/-- Evaluate all trace columns and the five coordinates in each of eight quotient chunks. -/
noncomputable def row (p : ClientOpenings.Profile) (columns : Columns p) (x : F) :=
  (fun j => (columns.1 j).eval x, fun j i => (columns.2 j i).eval x)

private theorem row_eq (p : ClientOpenings.Profile) (ζ : G) (outside : ζ ∉ embed.range)
    {xs : Finset F} {a b : Columns p} (same : residues p ζ xs a = residues p ζ xs b)
    {x : F} (hx : x ∈ xs) : row p a x = row p b x := by
  have zero : (modulus ζ xs).eval x = 0 := by
    simp only [modulus,queryFactors,eval_mul,eval_prod,eval_sub,eval_X,eval_C]
    rw [Finset.prod_eq_zero hx (sub_self x), mul_zero]
  apply Prod.ext
  · funext j
    exact eval_at_row (budgets ζ outside p.step xs).1 (congrArg (fun v : Columns p => v.1 j) same)
      (by simp only [traceMod, eval_mul, zero, zero_mul])
  · funext j i
    exact eval_at_row (monic ζ xs) (congrArg (fun v : Columns p => v.2 j i) same) zero

set_option maxHeartbeats 800000 in
/-- For any seventeen words selected from the early transcript, one witness-free
simulation preserves every requested physical data row, including repeated queries. -/
theorem direct_data (c : Bool) (ζ : G) (outside : ζ ∉ embed.range) (air : Air (client c))
    (draw : Early (client c) → Fin 17 → Fin (2^32))
    (w : Fin (client c).width → F[X]) (q : Chunks (client c))
    (correct : ∀ v, TraceQuotient.MatchesAIR (client c).nodes basis
      ((Polynomial.X : F[X]) ^ (client c).rows - 1) (client c).step
      (points ζ ((client c).queryPoints (exponents c (draw v)))) air w q) :
    let p := client c
    let real := masked p w q
    let sim := publicColumns p ζ air
    let first := fun r => ood p ζ (real r)
    ∃ e : Coins p ≃ Coins p, ∀ r,
      first r = ood p ζ (sim ∅ (e r)) ∧ ∀ i : Fin 17,
        let words := draw (first r)
        let x := primitiveRoot * root p.ldeLog ^ (exponent c (words i)).val
        row p (real r) x = row p (sim (p.queryPoints (exponents c words)) (e r)) x := by
  intro p real sim first
  obtain ⟨e, h⟩ := AdaptiveData.simulates p ζ outside air (fun v => exponents c (draw v))
    (fun v => within_budget c (draw v)) w q correct
  refine ⟨e, fun r => ?_⟩
  obtain ⟨early, _, dataEq⟩ := h r
  rw [← early] at dataEq
  refine ⟨early, fun i => row_eq p ζ outside dataEq ?_⟩
  apply Finset.mem_image.mpr
  exact ⟨_, Finset.mem_image.mpr ⟨i, Finset.mem_univ i, rfl⟩, rfl⟩

open AdaptiveFri ClientFriWord

/-- Turn the direct verifier's seventeen draws into a request with its checked
query budget. Distinct positions are sufficient even when the draws repeat. -/
def directRequest (c : Bool) (words : Fin 17 → Fin (2^32)) : Request (client c) :=
  ⟨exponents c words,within_budget c words⟩

/-- Equality of the late view gives equality of the actual data and randomizer
evaluations at every bit-reversed exponent selected by the direct verifier. -/
theorem direct_fri_row (c : Bool) (ζ : G) (zo : ζ ∉ embed.range) (words : Fin 17 → Fin (2^32))
    (a b : Columns (client c)) (u v : Random (client c))
    (eq : late _ ζ (directRequest c words) a u = late _ ζ (directRequest c words) b v)
    (i : Fin 17) :
    let p := client c
    let x := KoalaBear.primitiveRoot * KoalaDomains.root p.ldeLog ^ (exponent c (words i)).val
    row p a x = row p b x ∧ ∀ j, (u j).val.eval x = (v j).val.eval x := by
  intro p x
  have mem : x ∈ p.queryPoints (directRequest c words).val :=
    Finset.mem_image.mpr ⟨_,Finset.mem_image.mpr ⟨i,Finset.mem_univ i,rfl⟩,rfl⟩
  refine ⟨row_eq p ζ zo (congrArg LateView.data eq) mem,fun j => ?_⟩
  exact ((openings_iff ζ zo _ _ _).mpr (congrArg (fun l => l.random j) eq)).2 x mem

end SealStark.QueryDomain
