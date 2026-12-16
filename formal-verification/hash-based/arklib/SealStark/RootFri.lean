module

public import SealStark.FriRollIn
public import SealStark.FriSoundness
public import SealStark.OpeningLayout

/-! Folding bound for the 16-slot settlement root,
including the rounds in which a lower-height reduced word enters the fold. -/

@[expose] public section

namespace SealStark.RootFri

open KoalaBear ClientFri FriSoundness ReedSolomon Polynomial ReedSolomon.HiddenDerivative

open CompPoly.CPolynomial.NTT.Transform

private theorem reverse_zero (n : ℕ) : bitRevNat n 0 = 0 := by
  induction n with
  | zero => rfl
  | succ n ih => exact (bitRevNat_even n 0).trans ih

private theorem widen (w pad i : ℕ) (hi : i < 2^w) :
    bitRevNat (w+pad) i = 2^pad * bitRevNat w i := by
  simpa [reverse_zero] using FriDomain.reverse_append w pad 0 i hi

/-- The high bits of rev32 are the reversal at the requested pair-index width. -/
theorem rev32_high (w i : ℕ) (w32 : w ≤ 32) (hi : i < 2^w) :
    bitRevNat 32 i >>> (32-w) = bitRevNat w i := by
  have width : w+(32-w) = 32 := by omega
  have h := widen w (32-w) i hi
  rw [width] at h
  simp [Nat.shiftRight_eq_div_pow, h]

/-- In the root verifier, e is revmax(slot) shifted right by the round arity
in bits. Previous rounds contribute the stride of the current subgroup. -/
theorem root_start (prev k hi : ℕ) (slot : Fin (2^hi)) :
    bitRevNat (hi+(k+prev)) slot.val >>> k = 2^prev * bitRevNat hi slot.val := by
  rw [widen _ _ _ slot.isLt, Nat.shiftRight_eq_div_pow, pow_add, Nat.mul_assoc]
  simp

/-- In the general bit-reversed pair formula, the two fields of the OR index are
disjoint. Its inverse-generator table selects exactly (s·ω^rev(pair))^(-2^l).
Here W is the top subgroup generator, s is W^e and ω is W^(2^shift). -/
theorem root_pair_inverse (W : Ext5) (shift e k l pair : ℕ)
    (elo : e < 2^shift) (width : k-l-1 ≤ 32) (bound : pair < 2^(k-l-1)) :
    let j := bitRevNat 32 pair >>> (32-(k-l-1))
    (W ^ ((e <<< l) ||| (j <<< (shift+l))))⁻¹ =
      ((W^e * (W^(2^shift))^(bitRevNat (k-l-1) pair))^(2^l))⁻¹ := by
  intro j
  have low : e <<< l < 2^(shift+l) := by
    rw [Nat.shiftLeft_eq, pow_add]
    exact Nat.mul_lt_mul_of_pos_right elo (by positivity)
  have disjoint := Nat.and_shl_eq_zero_of_lt_two_pow (a := j) (b := e <<< l) low
  rw [Nat.or_comm, ← Nat.sum_of_and_eq_zero_is_or disjoint]
  dsimp [j]
  rw [rev32_high _ _ width bound]
  rw [Nat.shiftLeft_eq, Nat.shiftLeft_eq, pow_add 2 shift l]
  simp only [← pow_mul, ← pow_add]
  congr 2
  ring

/-- The generated constants invert the order-four and order-eight domain
generators. GI4 is also the square of GI8. -/
theorem inverse_twiddles :
    (KoalaDomains.root 2).val * VerifierMul.rootGi4 % fieldSize = 1 ∧
    (KoalaDomains.root 3).val * VerifierMul.rootGi8 % fieldSize = 1 ∧
    VerifierMul.rootGi8 ^ 2 % fieldSize = VerifierMul.rootGi4 := by decide

/-- The stack schedule uses one table lookup for t. The two- and four-way
prefixes are FriFold.fold2 and FriFold.fold4. The eight-way schedule reuses
the order-four multiplier twice and obtains the last pair from t · GI8. -/
theorem stack_fold8 (β t g4 g8 : Ext5) (h : g4 = g8^2) (v : Fin 8 → Ext5) :
    let a := FriFold.butterfly β t (v 0) (v 1)
    let b := FriFold.butterfly β (t*g4) (v 2) (v 3)
    let ab := FriFold.butterfly (β^2) (t^2) a b
    let c := FriFold.butterfly β (t*g8) (v 4) (v 5)
    let d := FriFold.butterfly β (t*g8*g4) (v 6) (v 7)
    let cd := FriFold.butterfly (β^2) (t^2*g4) c d
    FriFold.butterfly (β^4) (t^4) ab cd * (8:Ext5)⁻¹ = FriFold.fold8 β t g8 v := by
  dsimp only [FriFold.fold8]
  rw [h, show t*g8*g8^2 = t*g8^3 by ring]

/-- The three byte-indexed power tables in gipow reconstruct the inverse power
at every 24-bit exponent, including exponents with leading zero bytes. -/
theorem inverse_table (W : Ext5) (n : ℕ) (range : n < 2^24) :
    n/65536 < 256 ∧
    W⁻¹^(n%256) * (W⁻¹^256)^((n/256)%256) * (W⁻¹^65536)^(n/65536) = (W^n)⁻¹ := by
  constructor
  · omega
  · rw [← pow_mul, ← pow_mul, ← pow_add, ← pow_add, inv_pow]
    congr 2
    omega

/-- Native eight-slot reference, blowup 2^8 and analysis multiplicity 10. The threshold
is the ceiling of (21/320) times the output domain size. -/
def referenceSchedule : List Round :=
  [⟨.four,22,16384,275252⟩, ⟨.four,20,4096,68813⟩, ⟨.two,19,2048,34407⟩,
   ⟨.eight,16,256,4301⟩, ⟨.two,15,128,2151⟩, ⟨.eight,12,16,269⟩,
   ⟨.eight,9,2,34⟩, ⟨.two,8,1,17⟩]

/-- Ethereum root, blowup 2^8 and analysis multiplicity 3. The threshold
is the ceiling of (7/96) times the output domain size. -/
def schedule : List Round :=
  [⟨.four,22,16384,305835⟩, ⟨.four,20,4096,76459⟩, ⟨.two,19,2048,38230⟩,
   ⟨.eight,16,256,4779⟩, ⟨.two,15,128,2390⟩, ⟨.eight,12,16,299⟩,
   ⟨.eight,9,2,38⟩, ⟨.two,8,1,19⟩]

noncomputable local instance : DecidableEq Ext5 := Classical.typeDecidableEq _

theorem referenceBudgets (r : Round) (hr : r ∈ referenceSchedule) :
    CurveBudget 111 (2^r.height) r.degree (2^r.arity.log) r.threshold := by
  simp only [referenceSchedule, List.mem_cons, List.not_mem_nil, or_false] at hr
  rcases hr with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl
  all_goals dsimp only [Arity.log]
  all_goals solve
    | apply constantBudget; norm_num [Nat.choose_two_right]
    | apply johnsonBudget (r := 1/16) (η := 1/320) (m := 10) <;> norm_num [johnsonRhoMinus]

private theorem budgets (r : Round) (hr : r ∈ schedule) :
    CurveBudget 116 (2^r.height) r.degree (2^r.arity.log) r.threshold := by
  simp only [schedule, List.mem_cons, List.not_mem_nil, or_false] at hr
  rcases hr with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl
  all_goals dsimp only [Arity.log]
  all_goals solve
    | apply constantBudget; norm_num [Nat.choose_two_right]
    | apply johnsonBudget (r := 1/16) (η := 1/96) (m := 3) <;> norm_num [johnsonRhoMinus]

/-- Agreement of the folded-and-rolled-in word lifts through both input words. -/
def lifts (r : Round) (height : r.arity.log+r.height ≤ twoAdicity)
    (f : Fin (2^(r.arity.log+r.height)) → Ext5)
    (lower : Fin (2^(r.arity.log+r.height-r.arity.log)) → Ext5) (β : Ext5) : Prop :=
    let H : KoalaDomains.Height := ⟨r.arity.log+r.height, by omega⟩
    let domain := FriDomain.subgroup _ (generator H) (primitiveGenerator H)
    let k := r.arity.log
    ∀ P : Ext5[X], P.degree < r.degree →
        let T := polynomialAgreementSet (domain.subdomain k)
          (fun x => foldedRows r.arity r.height height f β x + β^(2^k)*lower x) P
        r.threshold ≤ T.card →
          (∃ u ∈ code domain (2^k*r.degree), ∀ i x, x ∈ T →
            domain i^(2^k) = domain.subdomain k x → u i = f i) ∧
          (∃ q : Ext5[X], q.degree < r.degree ∧ ∀ x ∈ T,
            q.eval (domain.subdomain k x) = lower x)

/-- A fixed pair of input words has one exceptional challenge set for the
whole round. Outside it, every sufficiently agreeing candidate lifts on the
same positions to the previous word and to a degree-bounded lower word.
Set the lower word to zero in rounds without an incoming table. -/
theorem lift (r : Round) (hr : r ∈ schedule)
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

/-- One settlement round with the Keccak rejection sampler and two possible
digest refills, under the same fresh-start hypothesis as the direct verifier. -/
theorem keccak_fold (r : Round) (hr : r ∈ schedule) (height : r.arity.log+r.height ≤ twoAdicity)
    (pos : 0 < r.height) (f : Fin (2^(r.arity.log+r.height)) → Ext5)
    (lower : Fin (2^(r.arity.log+r.height-r.arity.log)) → Ext5)
    (cache : KeccakSampling.Digest → Option KeccakSampling.Digest)
    (seen : Finset KeccakSampling.Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    KeccakChallenge.failure cache (lifts r height f lower) ≤
      1/(2:ℝ)^116 + 1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 :=
  KeccakChallenge.transfer _ _ (lift r hr height pos f lower) cache seen fresh

end SealStark.RootFri
