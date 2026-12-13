/-!
# The arithmetic of the soundness bound (FV-3, docs/hash-based/SOUNDNESS.md §5)

The direct transact proof (`TransactAir⟨2, 3⟩`) at P100T: committed degree bound k = 2^9,
evaluation domain n = 2^19, FRI arities 8, 8, 8 down to a constant, 17 queries, 22-bit query
PoW over keccak, 514 batched (column, point) pairs, 486 constraints of degree 3, 8 quotient
chunks, and a challenge field of p^5 elements.

All terms are taken at m = 9, that is at agreement a = (1 + 1/(2m))·√(k/n) = (19/18)·2^-5.
Each theorem states that one round's error is at most 2^-105, as `numerator · 2^105 ≤
denominator`, and `decide` checks it. Together they give the 105 bits of docs/hash-based/SOUNDNESS.md.
(BCHKS25's count in place of DKT26's gives 103 bits at m = 3, computed in
`seal_core::soundness`; OPEN_QUESTIONS Q14.)

Only the arithmetic is checked here. The theorems that turn these numbers into error
probabilities are premises (docs/hash-based/SOUNDNESS.md §3): the Johnson bound, DKT26 Theorem 5.12 (in
ArkLib), the round-by-round FRI analysis of GMW25 (in ArkLib) and the DEEP-ALI argument.
-/

namespace SealPool.Soundness

/-- KoalaBear's characteristic. -/
def p : Nat := 2 ^ 31 - 2 ^ 24 + 1

/-- Size of the challenge field, the quintic extension. -/
def field : Nat := p ^ 5

/-- The agreement threshold A = ⌈a·n⌉ = ⌈19·2^14/18⌉. -/
def A : Nat := (19 * 2 ^ 14 + 17) / 18

theorem A_eq : A = 17295 := by decide

/-- A ≥ a·n, so a word agreeing on fewer than A positions agrees on less than a fraction a. -/
theorem A_ge : 19 * 2 ^ 14 ≤ 18 * A := by decide

/-- The Johnson condition A² > n·k for candidates of degree ≤ k. -/
theorem johnson_condition : 2 ^ 19 * 2 ^ 9 < A * A := by decide

/-- Johnson list size n(A − k)/(A² − n·k). -/
def L : Nat := 2 ^ 19 * (A - 2 ^ 9) / (A * A - 2 ^ 19 * 2 ^ 9)

theorem L_eq : L = 286 := by decide

/-- DKT26 Theorem 5.12 at RS[n, degree ≤ D] picks m' = max(⌈√ρ⁻/(2η₀)⌉, 3), ρ⁻ = D/n and
η₀ = a − √ρ⁻. Then m' ≤ 9 exactly when a ≥ (19/18)·√ρ⁻, that is D/n ≤ 2^-10. With t ≤ 19/2,
the line count (8/3)·n·t³/ρ⁻ is at most n²·19³/(3D). -/
def dktCondition (n D : Nat) : Prop := 1 ≤ D ∧ D + 2 ≤ n ∧ D * 2 ^ 10 ≤ n

instance (n D : Nat) : Decidable (dktCondition n D) := by
  unfold dktCondition; exact inferInstance

theorem dkt_batching : dktCondition (2 ^ 19) (2 ^ 9 - 1) := by decide
theorem dkt_fold1 : dktCondition (2 ^ 16) (2 ^ 6 - 1) := by decide
theorem dkt_fold2 : dktCondition (2 ^ 13) (2 ^ 3 - 1) := by decide

/-- ALI: L candidates, each failing on at most 486 values of the constraint challenge. -/
theorem ali : L * 486 * 2 ^ 105 ≤ field := by decide

/-- DEEP: L candidates, an identity of degree at most (3 + 8 + 2)·k in ζ, and ζ outside the
evaluation domain and the trace subgroup. -/
theorem deep : (L * ((3 + 8 + 2) * 2 ^ 9) + 2 * (2 ^ 19 + 2 ^ 9)) * 2 ^ 105 ≤ field := by decide

/-- Batching: a curve of degree 513 in α over RS[2^19, degree ≤ 2^9 − 1]. -/
theorem batching : 513 * (2 ^ 19) ^ 2 * 19 ^ 3 * 2 ^ 105 ≤ 3 * (2 ^ 9 - 1) * field := by decide

/-- Folding rounds 1 and 2: curves of degree 7 in β, into RS[2^16, ≤ 63] and RS[2^13, ≤ 7]. -/
theorem fold1 : 7 * (2 ^ 16) ^ 2 * 19 ^ 3 * 2 ^ 105 ≤ 3 * (2 ^ 6 - 1) * field := by decide
theorem fold2 : 7 * (2 ^ 13) ^ 2 * 19 ^ 3 * 2 ^ 105 ≤ 3 * (2 ^ 3 - 1) * field := by decide

/-- Folding round 3, into the constants on 2^10 points: one bad β per separated pair and degree. -/
theorem fold3 : 7 * (2 ^ 10 * (2 ^ 10 - 1) / 2) * 2 ^ 105 ≤ field := by decide

/-- Queries: a^17 · 2^-22 ≤ 2^-105, that is (19/18)^17 ≤ 4. -/
theorem query : 19 ^ 17 * 2 ^ 105 ≤ 18 ^ 17 * 2 ^ (17 * 5 + 22) := by decide

/-- For the hiding argument, the union of base-field challenges at ζ and α
has probability at most 2p/p^5 under uniform extension sampling (ZK §5). -/
theorem hiding_exceptional_coins : 2 * p * 2 ^ 122 ≤ field := by decide

end SealPool.Soundness
