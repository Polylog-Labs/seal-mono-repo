module

public import SealStark.RootReductions
public import SealStark.RootFri
public import SealStark.LogUpTranscript

/-!
Instantiate root batching and the eight FRI rounds at m = 3 and agreement
fraction 7/96. The domain embedding, claim layout, powers and fold operation
use the same definitions as the earlier root bounds.
-/

@[expose] public section

namespace SealStark.RootRoundBounds

open KoalaBear FriSoundness Polynomial ReedSolomon ReedSolomon.HiddenDerivative
noncomputable local instance : DecidableEq Ext5 := Classical.typeDecidableEq _

def Cost (bound n d ℓ A : ℕ) :=
  ∀ (D : Fin n ↪ Ext5) (U : Fin (ℓ+1) → Fin n → Ext5),
  ∃ b : Finset Ext5, (b.card : ℝ) ≤ bound ∧ ∀ z ∉ b, ∀ P : Ext5[X], P.degree < d →
    A ≤ (polynomialAgreementSet D (powerBatchedWord U z) P).card →
    HasExactPowerAgreement D U (RingHom.id Ext5) d z P

theorem nonconstant {bound n d ℓ A m : ℕ} {r η : ℝ}
    (pos : 1 ≤ d) (room : d ≤ n-2) (gp : 0 < η) (rp : 0 ≤ r)
    (rate : johnsonRhoMinus n d ≤ r^2) (threshold : (r+η)*n ≤ A)
    (floor : 3 ≤ m) (gap : r ≤ m*(2*η))
    (budget : (ℓ:ℝ) * ((8/3:ℝ)*n*((m:ℝ)+1/2)^3/johnsonRhoMinus n d) ≤ bound) :
    Cost bound n (d+1) ℓ A := by
  intro domain values
  have hs := (Real.sqrt_le_iff).2 ⟨rp, rate⟩
  have ha : johnsonAgreement n d η * n ≤ A :=
    (mul_le_mul_of_nonneg_right (add_le_add_left hs η) (Nat.cast_nonneg n)).trans threshold
  have hm : johnsonM n d η ≤ m :=
    max_le (Nat.ceil_le.mpr ((div_le_iff₀ (by positivity)).mpr (hs.trans gap))) floor
  have ht : johnsonT n d η ≤ (m : ℝ) + 1/2 := by
    unfold johnsonT
    gcongr
  obtain ⟨bad, hcard, hgood⟩ := exists_johnson_curve_exactPowerAgreement_closed
    domain values pos room gp ha
  refine ⟨bad, ?_, hgood⟩
  have hr : 0 ≤ johnsonRhoMinus n d := by unfold johnsonRhoMinus; positivity
  have ht0 : 0 ≤ johnsonT n d η := by unfold johnsonT; positivity
  exact hcard.trans ((by gcongr : _ ≤ (ℓ:ℝ) *
    ((8/3:ℝ)*n*((m:ℝ)+1/2)^3/johnsonRhoMinus n d)).trans budget)

theorem constant {bound n ℓ A : ℕ} (budget : ℓ*n.choose 2 ≤ bound) :
    Cost bound n 1 ℓ A := by
  intro D U
  obtain ⟨bad, h, good⟩ := uniformExactPowerAgreement_constantCode D U A
  have hc : bad.card ≤ ℓ*n.choose 2 := by
    simpa only [Fintype.card_fin] using h.trans (Nat.div_le_self _ _)
  exact ⟨bad, by exact_mod_cast hc.trans budget, good⟩

section
open RootBatching

def cap : Fin 6 → ℕ := ![38230,2390,1223339,305835,76459,19]
def weight : Fin 6 → ℕ := ![552710046401,29966133372,120311028040386,74031501096269,2793573987609,6756480]
theorem thresholds (i : Fin 6) :
    (cap i-1)*96 < 7*size i ∧ 7*size i ≤ cap i*96 := by fin_cases i <;> decide

private theorem perGroup (i : Fin 6) :
    Cost (weight i) (size i) (degree i) (tables i).lastPower (cap i) := by
  fin_cases i <;> norm_num [tables, size, RootBatching.degree, weight, cap, Matrix.cons_val] <;> first
    | apply constant; norm_num [Nat.choose_two_right]
    | apply nonconstant (r := 1/16) (η := 1/96) (m := 3) <;> norm_num [johnsonRhoMinus]

def grouped (D : Domains) (U : Words) (α : Ext5) : Prop :=
  ∀ (i : Fin 6) (P : Ext5[X]), P.degree < degree i →
    cap i ≤ (polynomialAgreementSet (D i) (powerBatchedWord (U i) α) P).card →
    HasExactPowerAgreement (D i) (U i) (RingHom.id Ext5) (degree i) α P

theorem joint_groups (D : Domains) (U : Words) :
    ∃ bad : Finset Ext5, (bad.card : ℝ) / Fintype.card Ext5 ≤ 1/2^107 ∧
      ∀ α ∉ bad, grouped D U α := by
  classical
  have single (i : Fin 6) : ∃ b : Finset Ext5, (b.card : ℝ) ≤ weight i ∧
      ∀ α ∉ b, ∀ P : Ext5[X], P.degree < degree i →
        cap i ≤ (polynomialAgreementSet (D i) (powerBatchedWord (U i) α) P).card →
        HasExactPowerAgreement (D i) (U i) (RingHom.id Ext5) (degree i) α P := by
    exact perGroup i (D i) (U i)
  choose b bound good using single
  refine ⟨Finset.univ.biUnion b,?_,?_⟩
  · have hc : ((Finset.univ.biUnion b).card : ℝ) ≤ ∑ i, ((b i).card : ℝ) := by
      exact_mod_cast Finset.card_biUnion_le (s := Finset.univ) (t := b)
    have sum := hc.trans (Finset.sum_le_sum fun i _ => bound i)
    rw [card_ext5]
    apply (div_le_iff₀ (by positivity)).mpr
    apply sum.trans
    norm_num [Fin.sum_univ_succ,weight,fieldSize]
  · intro α ha i
    exact good i α (fun h => ha (Finset.mem_biUnion.mpr ⟨i,Finset.mem_univ _,h⟩))

open RootReductions
def reduced (cs : Claims) (shape : Shape cs) (α : Ext5) : Prop :=
  ∀ (t : Fin 6) (P : Ext5[X]), P.degree < degree t →
    cap t ≤ (polynomialAgreementSet (domain t)
      (fun i => reduce (domain t) α i 0 (cs t)) P).card →
    HasExactPowerAgreement (domain t) (columns cs shape t) (RingHom.id Ext5) (degree t) α P

/-- Outside one exceptional set of density at most 2^-107, agreement with
the grouped DEEP sum in any of the six tables lifts to its original reduction
words on the same positions. Each group's lane count is fixed by the key. -/
theorem settlement22 (cs : Claims) (shape : Shape cs) :
    ∃ bad : Finset Ext5, (bad.card : ℝ) / Fintype.card Ext5 ≤ 1/2^107 ∧
      ∀ α ∉ bad, reduced cs shape α := by
  obtain ⟨bad,h,all⟩ := joint_groups domain (columns cs shape)
  refine ⟨bad,h,?_⟩
  intro α ha t P deg agree
  rw [power_word _ _ _ _ (layout cs shape t)] at agree
  exact all α ha t P deg agree

end

section
open ClientFri RootFri
def schedule22 : List Round :=
  [⟨.four,22,16384,305835⟩,
   ⟨.four,20,4096,76459⟩,
   ⟨.two,19,2048,38230⟩,
   ⟨.eight,16,256,4779⟩,
   ⟨.two,15,128,2390⟩,
   ⟨.eight,12,16,299⟩,
   ⟨.eight,9,2,38⟩,
   ⟨.two,8,1,19⟩]

theorem schedule_shape : schedule22.map (fun r => (r.arity.log,r.height,r.degree)) =
    RootFri.schedule.map (fun r => (r.arity.log,r.height,r.degree)) := by decide

theorem fold_thresholds (r : Round) (hr : r ∈ schedule22) :
    (r.threshold-1)*96 < 7*2^r.height ∧ 7*2^r.height ≤ r.threshold*96 := by
  simp only [schedule22,List.mem_cons,List.not_mem_nil,or_false] at hr
  rcases hr with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;> decide

private theorem budgets (r : Round) (hr : r ∈ schedule22) :
    CurveBudget 116 (2^r.height) r.degree (2^r.arity.log) r.threshold := by
  simp only [schedule22, List.mem_cons, List.not_mem_nil, or_false] at hr
  rcases hr with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl
  all_goals dsimp only [Arity.log]
  all_goals solve
    | apply constantBudget; norm_num [Nat.choose_two_right]
    | apply johnsonBudget (r := 1/16) (η := 1/96) (m := 3) <;> norm_num [johnsonRhoMinus]

/-- A fixed pair of input words has one exceptional challenge set for the
whole round. Outside it, every sufficiently agreeing candidate lifts on the
same positions to the previous word and to a degree-bounded lower word.
Set the lower word to zero in rounds without an incoming table. -/
theorem lift22 (r : Round) (hr : r ∈ schedule22)
    (height : r.arity.log+r.height ≤ twoAdicity) (pos : 0 < r.height)
    (f : Fin (2^(r.arity.log+r.height)) → Ext5)
    (lower : Fin (2^(r.arity.log+r.height-r.arity.log)) → Ext5) :
    ∃ bad : Finset Ext5, (bad.card : ℝ) / Fintype.card Ext5 ≤ 1/2^116 ∧
      ∀ β ∉ bad, lifts r height f lower β := by
  let H : KoalaDomains.Height := ⟨r.arity.log+r.height, by omega⟩
  let domain := FriDomain.subgroup _ (generator H) (primitiveGenerator H)
  let k := r.arity.log
  have good : CurveBudget 116 (2^(k+r.height-k)) r.degree (2^k) r.threshold := by
    rw [Nat.add_sub_cancel_left]; exact budgets r hr
  obtain ⟨bad, size, ok⟩ := good (domain.subdomain k) (FriRollIn.components domain f lower)
  refine ⟨bad, ?_, ?_⟩
  · rw [card_ext5]
    apply (div_le_iff₀ (by positivity)).mpr
    convert size using 1
    norm_num [exceptionalBudget, fieldSize]
  · intro β hβ P degree T count
    have words := foldedRows_eq r.arity r.height pos height f β
    change foldedRows r.arity r.height height f β = ProximityGap.foldWord domain f k β at words
    have bat : powerBatchedWord (FriRollIn.components domain f lower) β =
        fun x => foldedRows r.arity r.height height f β x + β^(2^k)*lower x := by
      funext x
      rw [words, FriRollIn.batched]
    have hp := ok β hβ P degree (by rwa [bat])
    simpa only [T, words] using FriRollIn.lift domain f lower r.degree β P hp

end
end SealStark.RootRoundBounds
