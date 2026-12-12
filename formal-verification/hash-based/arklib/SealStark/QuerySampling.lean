module

public import Mathlib.Data.Fintype.Card
public import Mathlib.Data.Fintype.Prod
public import Mathlib.Data.Fintype.BigOperators
public import SealStark.KoalaDomains

/-! Counting the low-bit FRI query and grinding samples for the P100 batch
client. Source values are canonical representatives of uniform field elements. -/

public section

namespace SealStark.QuerySampling

def hits (p n : ℕ) (hn : 0 < n) (allowed : Finset (Fin n)) : Finset (Fin p) :=
  Finset.univ.filter fun x => (⟨x.val % n, Nat.mod_lt _ hn⟩ : Fin n) ∈ allowed

/-- Each allowed residue occurs at most floor((p-1)/n)+1 times. -/
theorem hits_bound (p n : ℕ) (hn : 0 < n) (allowed : Finset (Fin n)) :
    (hits p n hn allowed).card ≤ allowed.card * ((p-1)/n+1) := by
  let encode (x : hits p n hn allowed) : allowed × Fin ((p-1)/n+1) :=
    (⟨⟨x.val.val % n, Nat.mod_lt _ hn⟩, (Finset.mem_filter.mp x.property).2⟩,
     ⟨x.val.val / n, Nat.lt_succ_of_le (Nat.div_le_div_right (by have := x.val.isLt; omega))⟩)
  have inj : Function.Injective encode := by
    intro x y eq
    have rem := congrArg (fun z : allowed × Fin ((p-1)/n+1) => z.1.val.val) eq
    have quo := congrArg (fun z : allowed × Fin ((p-1)/n+1) => z.2.val) eq
    apply Subtype.ext
    apply Fin.ext
    calc
      x.val.val = x.val.val % n + n * (x.val.val / n) := (Nat.mod_add_div _ _).symm
      _ = y.val.val % n + n * (y.val.val / n) := congrArg₂ (fun r q => r+n*q) rem quo
      _ = y.val.val := Nat.mod_add_div _ _
  simpa using Fintype.card_le_of_injective _ inj

/-- Read the same low bits as the duplex challenger's mask on the canonical field value. -/
def lowBits (p bits : ℕ) (x : Fin p) : Fin (2^bits) :=
  ⟨x.val &&& (2^bits-1), by rw [Nat.and_two_pow_sub_one_eq_mod]; exact Nat.mod_lt _ (by positivity)⟩

/-- A fixed agreement set below the batch-client threshold, twenty-two independent
uniform field squeezes, and one independent sixteen-bit zero grinding sample.
The ratio to p^23 bounds one attempt in the ideal sampling model. -/
theorem batchClient (allowed : Finset (Fin (2^18))) (below : allowed.card < 13034) :
    (hits KoalaBear.fieldSize (2^18) (by decide) allowed).card ^ 22 *
      (hits KoalaBear.fieldSize (2^16) (by decide) {0}).card * 2^111 ≤ KoalaBear.fieldSize^23 := by
  have query := hits_bound KoalaBear.fieldSize (2^18) (by decide) allowed
  have grind := hits_bound KoalaBear.fieldSize (2^16) (by decide) {0}
  have cap : allowed.card ≤ 13033 := by omega
  have hq := query.trans (Nat.mul_le_mul_right _ cap)
  simp only [Finset.card_singleton, Nat.one_mul] at grind
  exact (Nat.mul_le_mul_right _ (Nat.mul_le_mul (Nat.pow_le_pow_left hq 22) grind)).trans (by decide)

private theorem tupleCard {α : Type*} [Fintype α] (m : ℕ) (q g : Finset α) :
    Fintype.card ((Fin m → ↥q) × ↥g) = q.card ^ m * g.card := by simp

private theorem sourceCard (p m : ℕ) :
    Fintype.card ((Fin m → Fin p) × Fin p) = p^(m+1) := by simp [pow_succ]

theorem lowBits_eq (p bits : ℕ) (x : Fin p) :
    lowBits p bits x = ⟨x.val % 2^bits, Nat.mod_lt _ (by positivity)⟩ :=
  Fin.ext (Nat.and_two_pow_sub_one_eq_mod _ _)

/-- The numerator counts complete accepted draws from the ideal sample space,
including duplicates among the twenty-two query positions. -/
theorem batchClientTuples (allowed : Finset (Fin (2^18))) (below : allowed.card < 13034) :
    let p := KoalaBear.fieldSize
    let query := Finset.univ.filter (fun x : Fin p => lowBits p 18 x ∈ allowed)
    let grind := Finset.univ.filter (fun x : Fin p => lowBits p 16 x = 0)
    Fintype.card ((Fin 22 → ↥query) × ↥grind) * 2^111 ≤
      Fintype.card ((Fin 22 → Fin p) × Fin p) := by
  intro p query grind
  have q : query = hits p (2^18) (by decide) allowed := by
    ext x
    simp only [query, hits, Finset.mem_filter, Finset.mem_univ, true_and, lowBits_eq]
  have g : grind = hits p (2^16) (by decide) {0} := by
    ext x
    simp only [grind, hits, Finset.mem_filter, Finset.mem_univ, true_and, lowBits_eq,
      Finset.mem_singleton]
  rw [tupleCard, sourceCard, q, g]
  exact batchClient allowed below

end SealStark.QuerySampling
