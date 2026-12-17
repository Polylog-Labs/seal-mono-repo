# Soundness of the proofs

This document computes interactive soundness terms for the STARK profiles used by the pool.
It records the published theorems, parameter checks and protocol assumptions behind each term. [SPEC](SPEC.md) §0.6, §5.6, §A.3, §A.6 and §A.7 are the normative context; this file is
linked from §0.6 and §A.7. The arithmetic is recomputed in code
([client bounds](../../crates/seal-core/src/soundness.rs), [recursive bounds](../../crates/seal-agg/src/shape.rs)), independently of
Plonky3's estimator, and the binding terms for the direct transact proof are checked in Lean
([Soundness.lean](../../formal-verification/hash-based/SealPool/Soundness.lean)).

**Result.**

| Proof | Profile, transcript | Modeled interactive round bound (bits) | Binding terms | Plonky3 estimator |
|---|---|---|---|---|
| Direct transact, `TransactAir⟨2, 3⟩` | P100T, keccak | **105.67** | query 105.67, batching 105.78 | 105 |
| Direct consolidation, `ConsolidateAir⟨8, 1⟩` | P100T, keccak | **105.31** | query 105.31, batching 105.81 | 105 |
| Batch client proof, transact | P100_BATCH inner, Poseidon1 | **111.01** | batching 111.01, query 111.26 | see §8.2 |
| Consolidation at P100 (not batched; for comparison) | P100, Poseidon1 | **104.96** | batching 104.96, query 104.98 | 104 |
| R, the root proof | P100_BATCH root, keccak | **107.11** | query 107.11, batching 107.45 | 105 |
| L1–L4, K, W | P100_BATCH outer, Poseidon1 | 108.55–109.86 at 8 and 16 slots (§8.3) | batching, query | see §8.3 |

The bound is the round-by-round error of the interactive protocol, in bits: the smallest of
the per-round terms below. Applying this round budget to a deployed non-interactive proof requires the
Fiat–Shamir and implementation reductions described in §6 and §8. The modeled
interactive budget after summing the terms is 104.72 bits for
transact and 104.54 for consolidation at P100T.

The bounds above use the line count of Dao–Kominers–Thaler (DKT26) Theorem 5.12, which ArkLib
machine-checks. With the older count of BCHKS25 Theorem 4.2, the same accounting gives 103.22
(transact) and 102.49 (consolidation) at P100T, so the direct proofs' 100 bits do not rest on
DKT26. P100T has 17 queries for this reason (`OPEN_QUESTIONS.md` Q14); at
16 queries the BCHKS25 figures were 99.80 and 99.28.

## 1. The protocol as implemented

**Direct proofs** (`p3-uni-stark` with `HidingFriPcs`, SPEC §0.6). The transcript is
`SerializingChallenger32` over keccak256. The rounds, in transcript order:
1. Commit the trace, extended to degree < k = 2N by N random rows, with 5 random columns
   appended (`docs/hash-based/ZK.md` §4).
2. Constraint challenge α_c. The constraints are folded as `acc = acc·α_c + c`, a polynomial of
   degree (number of constraints − 1) in α_c.
3. Commit the 8 quotient chunks, each 5 base columns plus 5 random ones, degree < k, and the
   randomizer matrix of 10 columns, degree < k.
4. Out-of-domain point ζ. The prover sends every committed column at ζ, and the trace at ζ·g.
5. Batching challenge α. The reduced opening at x is Σ_i α^i (v_i − f_i(x))/(z_i − x), one
   power per (column, point) pair, all at one height: a curve of degree N_open − 1 in α.
6. FRI commit phase over the evaluation domain of n = k · 2^log_blowup points: fold by up to 8
   (`fold_row` interpolates the 8 points of a coset at β, which is Σ_j β^j p_j for the coset
   decomposition p(X) = Σ_j X^j p_j(X^8)), down to a constant on 2^log_blowup points.
7. Final polynomial (one coefficient), query PoW, then the query indices.

**Batch layers** (`p3-batch-stark`, SPEC §A.3, §A.6). Several tables, each with its own height,
the same blowup, LogUp lookups on global buses, not hiding. The differences that matter here:
* one α ladder per height: the powers of α restart for each height;
* the FRI fold rolls in a lower height's reduced opening when the fold reaches it:
  `folded += β^arity · ro_h`, so that round's combination is a curve of degree arity in β;
* the LogUp challenges are drawn after the main commitment, and the verifier checks the bus
  balance over the tables' terminals;
* the native verifier and the SEAL relation checks enforce Σ_i w_i·h_i < p over the
  declared query weights and table heights. The AIR must enforce each declared
  weight. Provider entries can have weight zero in this calculation.

L1–W use `DuplexChallenger` over Poseidon1-16; R uses the keccak transcript of the direct
proofs.

## 2. Notation and parameters

* p = 2^31 − 2^24 + 1, F the quintic extension, |F| = p^5, log₂|F| = 154.94.
* k: the committed degree bound of a table (columns have degree < k). ZK proofs: k = 2N.
* n = k · 2^b, ρ = k/n = 2^-b.
* m ≥ 3 an integer, and the agreement **a = (1 + 1/(2m))·√ρ** as a fraction of n.
  A = ⌈a·n⌉. Every term below is evaluated at this one a, and m is chosen to maximise the
  smallest term.
* s queries, PoW of π bits.
* N_open: (column, point) pairs in the FRI batch, in base-field columns.

| | Transact P100T | Consolidation P100T | Transact P100 | Consolidation P100 |
|---|---|---|---|---|
| Trace rows N, k = 2N | 256, 2^9 | 512, 2^10 | 256, 2^9 | 512, 2^10 |
| b, n | 10, 2^19 | 10, 2^20 | 9, 2^18 | 9, 2^19 |
| s, π | 17, 22 | 17, 22 | 20, 16 | 20, 16 |
| FRI arities | 8, 8, 8 | 8, 8, 8, 2 | 8, 8, 8 | 8, 8, 8, 2 |
| N_open = 2(w + 5) + 8·10 + 10 | 514 (w = 207) | 512 (w = 206) | 514 | 512 |
| Constraints, degree, chunks | 486, 3, 8 | 394, 3, 8 | 486, 3, 8 | 394, 3, 8 |
| Best m, a·2^(b/2) | 9, 19/18 | 8, 17/16 | 17, 35/34 | 14, 29/28 |
| Johnson list L | 286 | 256 | 373 | 308 |

The shapes are read from the code: `evm::shape::Shape` (the layout the Solidity verifier
hard-codes) for N_open and the chunks, and the AIR's symbolic constraints for the count and
degree. Test `soundness::tests::against_the_estimator` checks that Plonky3's estimator sees the
same N_open and constraint count.

## 3. The theorems relied on

**[DKT26]** Dao, Kominers, Thaler, *Reed–Solomon codes beyond Johnson*, ePrint 2026/2056.
* *Theorem 5.12* (Johnson mutual correlated agreement in every characteristic). For distinct
  evaluation points α_1..α_n in any field, 1 ≤ D ≤ n − 2, ρ⁻ = D/n, a = √ρ⁻ + η₀ ≤ 1,
  A = ⌈a·n⌉, m' = max(⌈√ρ⁻/(2η₀)⌉, 3), t = m' + 1/2: for every f, g ∈ F^n there is a set E
  with |E| < (8/3)·n·t³/ρ⁻ (eq. (68)) such that for z ∉ E, every polynomial P of degree ≤ D
  agreeing with f + z·g on a set S of at least A points is P = F_0 + z·G_0 with F_0, G_0 of
  degree ≤ D, and S is exactly the set where F_0 = f and G_0 = g. This is *mutual*
  correlated agreement: the agreement set of the combination is the joint one.
* *Lemma 5.3* transfers this to a curve f_0 + z·f_1 + … + z^ℓ·f_ℓ with ℓ times the count.
* *Eq. (67)*: the list bound min(B_jet, n(A − D)/(A² − nD)); the second term is the classical
  pairwise Johnson bound.
* ArkLib (`Verified-zkEVM/ArkLib`, commit `30b8a9b`) proves the curve statement as
  `ReedSolomon.exists_johnson_curve_exactPowerAgreement_closed`
  (`MutualCorrelatedAgreement/Johnson/Curves.lean`): exceptional set ≤ ℓ·(8/3)·n·t³/ρ⁻ for
  any field, a domain of n points, 1 ≤ D ≤ n − 2, η > 0 and A ≥ (√(D/n) + η)·n, with the
  parameter definitions in `HiddenDerivative/Parameters/Johnson/FiniteBounds.lean`. ArkLib's
  CI runs a zero-`sorry`, standard-axioms-only check (`lake exe axiomsweep --check`).
* The theorem is machine-checked, but it has
  had little time for independent review. This is premise P1 (§9, `OPEN_QUESTIONS.md` Q14); the
  direct proofs and the batch client proofs clear 100 bits without it.

**[BCHKS25]** Ben-Sasson, Carmon, Haböck, Kopparty, Saraf, *On proximity gaps for
Reed–Solomon codes*, ePrint 2025/2055 / ECCC TR25-169. Code RS[F, D, k] of degree ≤ k,
ρ = k/n.
* *Theorem 1.5* (lines, up to Johnson): γ < 1 − √ρ, η = 1 − √ρ − γ, m = max(⌈√ρ/(2η)⌉, 3);
  if more than [(2(m+½)^5 + 3(m+½)γρ)/(3ρ^{3/2})]·n + (m+½)/√ρ values of z give
  Δ(u_0 + z·u_1, C) ≤ γ, then [u_0, u_1] is jointly γ-close.
* *Theorem 4.2* (curves of degree M): M times the same count. *Theorem 4.3*: agreement with
  given sets. *Theorem 4.6*: the list (mutual) version.
* Used here only for comparison: with its count, the bound is §5's last column.

**[BCIKS20]** Ben-Sasson, Carmon, Ishai, Kopparty, Saraf, *Proximity gaps for Reed–Solomon
codes*, ePrint 2020/654: Theorem 1.4/1.5 (lines, curves; Johnson count (m+½)^7·n²/(3ρ^{3/2})),
Theorem 7.2 (weighted), Theorem 8.3 (batched FRI). At P100T transact its count gives at most
81.9 bits for the batching round (at m = 3), so it cannot carry these profiles; it is the
analysis ethSTARK uses.

**Johnson bound** (classical; [DKT26] eq. (67); ethSTARK Theorem 1). Distinct words of a code
that pairwise agree on at most D positions: at most n(A − D)/(A² − nD) of them agree with any
received word on A or more positions, when A² > nD. The proof (Cauchy–Schwarz on the
agreement counts) does not use linearity, so it holds for interleaved codes.

**[GMW25]** Garreta, Mohnblatt, Wagner, *A simplified round-by-round soundness proof of FRI*,
ePrint 2025/1993, as formalised in ArkLib (`Fri.Spec.rbr_soundness`,
`Fri.foldingAgreementFailure_prob_le_powers`, audit `docs/kb/audits/fri-soundness.md`). Each
folding round fails only if the challenge is exceptional for the powers-MCA of that round's
curve; the query phase fails with probability ≤ (1 − δ)^s. The analysis needs *mutual*
correlated agreement, which [DKT26] Theorem 5.12 gives.

**[ethSTARK]** StarkWare, *ethSTARK documentation*, ePrint 2021/582 (v1.2): Theorem 4
(DEEP-ALI with FRI, knowledge soundness with list ℓ = m/ρ and the ℓ² DEEP term), and the
grinding analysis (λ ≥ min{−log ε₀, π − log ε₁} − 1, its eqs. (18)–(19)).

**[ADK24]** Atapoor, Delpech de Saint Guilhem, Al Kindi, *STARK-based signatures from the RPO
permutation*, ePrint 2024/1553: Theorems 2 and 3 (round-by-round DEEP-ALI + FRI, list and
unique decoding), Theorem 1 (from [CY24] Theorem 31.3.1: state-restoration error ≤ (t + k)
times round-by-round). Plonky3's estimator follows these and cites the ePrint under the title
"On the Security of STARKs with FRI" (`p3-security` `lib.rs`); the paper's title is the one
above.

**[BGKTTZ23]** Block, Garreta, Katz, Thaler, Tiwari, Zając, *Fiat–Shamir security of FRI and
related SNARKs*, ePrint 2023/1071: Theorems 4.1/4.2 (round-by-round soundness of FRI and
batched FRI), Corollaries 4.3/4.4 (BCS: ε_fs = Q·ε_rbr + O(Q²/2^κ)).

**[Hab22]** Haböck, *Multivariate lookups based on logarithmic derivatives*, ePrint 2022/1530:
the logarithmic-derivative identity behind LogUp, valid when the multiplicities do not wrap
modulo the characteristic. §4.7 re-derives the error term used here.

**Not used.** Haböck's *A summary on the FRI low degree test* (ePrint 2022/1216) could not be
downloaded from this machine (ePrint returned HTTP 403, and no archived copy was found); no
step below depends on it.

## 4. The terms

A *candidate* is a polynomial of degree ≤ k, one more than committed: FRI checks the DEEP
quotients (f − v)/(X − z) against degree < k, so the f they certify have degree ≤ k. Two
distinct candidates agree on at most k points, also after the lifting of §4.8. L is the
Johnson list size at A agreements for D = k:

  L = ⌊n(A − k)/(A² − nk)⌋, and A² > nk holds for every m, since a² = (1 + 1/(2m))²ρ > ρ.

Each term is an error probability over one verifier challenge; the bound in bits is
log₂|F| − log₂(count).

### 4.1 ALI (constraint batching)

For each of the ≤ L candidate traces that violates a constraint on the trace subgroup, the
folded constraint vanishes there only if α_c is a root of a nonzero polynomial of degree
< N_c. **ε_ALI ≤ L · N_c / |F|.** Conditions: none beyond the list bound. At P100T transact:
286 · 486 / p^5, 137.9 bits.

`ConstraintFold.fixed_rows` proves the Horner folding step used by the scalar
Rust evaluator. For a fixed family of L candidate traces, a trace with any
nonzero assertion has a violating row that can be chosen before α. Its
nonzero assertion polynomial has degree at most 485 for transact or 393 for
consolidation. The union bound charges one row per candidate. The
`two_rounds` theorem allows the alleged folded numerators and quotient chunks
to depend on α, then fixes them before ζ. Outside the exceptional sets for
these two challenges, passing the modeled OOD check forces every assertion
on every trace row of that candidate to vanish. Applying this result to an
accepted proof requires the candidate traces and their gate evaluations.

### 4.2 DEEP (out-of-domain point)

For each of the ≤ L candidates of the joint word (trace, chunks, randomizer), either the
recombined AIR identity holds as polynomials, or it holds at ζ with probability ≤ deg/|F|.
The identity C(P)(X) − Z_H(X)·Σ_i zp_i(X)·q_i(X) has degree below (d + chunks + 2)·k:
C(P) has degree ≤ d·k (d counts the selectors), Z_H has degree N ≤ k, each chunk selector zp_i
degree (chunks − 1)·N, and q_i degree < k. ζ must also avoid the evaluation domain and H (and
their g-shifts). **ε_DEEP ≤ (L·(d + chunks + 2)·k + 2(n + k))/|F|**, 133.4 bits at P100T
transact.
* We union-bound over one joint list, because the batching round's mutual correlated
  agreement puts every committed column on one common agreement set. [ethSTARK] Theorem 4
  and [ADK24] Theorem 2 list trace and quotient separately and pay L². With L² the term is
  126 bits; it does not bind either way.

For the direct keys, `QuotientVerifier.fixed_candidates` bounds the polynomial
identity check itself. Fix L candidate tuples before ζ, each with a folded AIR
numerator of degree at most 6N and all five coordinate polynomials in each of
eight chunks of degree below 2N. Each selector has degree at most 7N. Thus
the difference from the trace vanishing polynomial times the recomposed
quotient has degree at most 10N−1. Outside at most L(10N−1) field elements,
a tuple passing the modeled check must have zero folded numerator at every
trace row. At the stated list sizes this gives 731,874 exceptional points for
transact and 1,310,464 for consolidation, or 135.46 and 134.62 bits for this
uniform-challenge term. `sampled_check` transfers it to one fresh Keccak
challenge under §6's refill assumptions. The other domain exclusions above,
production of the candidate list and unfolding of individual constraints
remain separate obligations.

### 4.3 Batching of the committed polynomials

The reduced opening is a curve of degree N_open − 1 in α over the code RS[n, degree ≤ k − 1]
that FRI tests (D = k − 1, ρ⁻ = (k − 1)/n). By [DKT26] Theorem 5.12 with Lemma 5.3, outside at
most (N_open − 1)·(8/3)·n·t³/ρ⁻ values of α, a combination agreeing with the code on ≥ A
points has every DEEP quotient agreeing with the code on that same set. **ε_batch ≤
(N_open − 1)·(8/3)·n·t³/ρ⁻ / |F|.**

Conditions, at P100T transact:
* 1 ≤ D = 511 ≤ n − 2 = 2^19 − 2. ✓
* η₀ = a − √ρ⁻ > 0, and the theorem's own m' = ⌈√ρ⁻/(2η₀)⌉ ≤ m (because ρ⁻ < ρ), so t ≤ m + ½;
  here m' = ⌈8.84⌉ = 9 at m = 9, t = 9.5. ✓
* a ≤ 1. ✓ The evaluation points are a coset of a subgroup, distinct. ✓ Any characteristic. ✓
* Exceptions ≤ 497·(8/3)·2^19·9.5³/(511/2^19) ≈ 2^49.1, against |F| ≈ 2^154.9: 105.82 bits.
  (The Lean check uses t ≤ 9.5 and D = 511, and clears 2^-105.)

Batch layers: one curve per height (the α ladders restart), so the term is
Σ_h (N_h − 1)·E(n_h, k_h − 1)/|F|, a union bound over the heights. A height-1 table (R's
statement table, k = 1) is tested against constants; there the count is the elementary
ℓ·n(n − 1)/2 (a pair of points separating the inputs but not the combination is a root of a
nonzero polynomial of degree ≤ ℓ).

For the Ethereum root, Lean bounds the union of the six exceptional challenge sets
by a fraction of at most 2^-107 of the KoalaBear quintic. The theorem covers every
degree-bounded candidate at its table's threshold for a fixed collection of
opening claims and committed words. It derives the power-batched word from the
verifier's matrix sums, with each matrix's power offset advancing by its width
for each opening point. For one fresh Keccak draw the refill terms in §6 also
apply once for the shared challenge. When the opening points avoid the agreement
coordinates, reconstruct each column as v + (X − z)q(X) from its DEEP quotient.
All six thresholds exceed their table's trace height, so the polynomials recovered
from two openings of the same column agree everywhere. The recovered degree is
at most the trace height. FRI agreement and exclusion of exceptional
out-of-domain challenges remain separate obligations.
See `SealStark.RootOpenings.settlement` and `RootOpenings.keccak`.

### 4.4 FRI folding rounds

Round i folds by 2^{l_i} with β_i: a curve of degree 2^{l_i} − 1 over the next code
RS[n_{i+1}, degree ≤ k_{i+1} − 1], k_{i+1}/n_{i+1} = ρ. At a round where a lower height joins,
the curve has degree 2^{l_i}. **ε_fold,i ≤ ℓ_i · E(n_{i+1}, k_{i+1} − 1)/|F|**, with E from
[DKT26] Theorem 5.12 while k_{i+1} ≥ 2, and the constant-code count n(n − 1)/2 for the round
that lands on the final constants. [GMW25] (ArkLib `Fri.foldingAgreementFailure_prob_le_powers`)
reduces each round's failure to this MCA event. At P100T transact the three rounds give 115.4,
121.0 and 133.1 bits; the conditions are those of §4.3 at each (n, D), with D/n ≤ ρ so m' ≤ m.

With arity a = 2^{l_i}, a roll-in combines Σ_{j<a} β^j p_j + β^a·ro_h.
`SealStark.FriRollIn.lift` proves that exact power agreement for these a + 1
words yields an input codeword on the full preimage and a lower codeword on
the same agreeing output positions. `SealStark.RootFri.lift` bounds the
exceptional fraction of uniform β by 2^-116 per Ethereum root round.
The eight-slot reference retains the 2^-111 curve budgets. The corresponding ordinary-fold bound for the three client profiles
is 2^-114 per round (`FriSoundness.computedRoundFailure`). Both results use
decoded field values and the bit-reversed KoalaBear subgroup. Applying them to
a proof requires authenticating those values in the transcript. The reduced
openings use shifted LDE coordinates x = g·y and FRI uses y. The substitution
p(X) ↦ p(gX) gives equality of the indexed codes for a nonzero shift g
(`FriDomain.shifted_code_eq`).

For the eight- and sixteen-slot roots, the Lean build checks the generated
height, log-arity and lower-word selector tables against the first runtime
data image in each committed Solidity source. Each of the 22 root draws addresses eight FRI rows.
`RootQueryRows.deep_row` proves that masking the parsed Solidity `revmax`
result gives the algebraic exponent of the authenticated row at every round.
`RootQueryRows.tables` checks that each lower-word selector names that
round’s output height. In the compressed FRI suffix model, accepting distinct
row bytes at one physical address under one root implies a hash collision
(`RootQueryRows.binding`). The first butterfly pass in `fold2_raw` loads
two 32-byte words from memory at offsets 0 and 20 within each 40-byte pair.
`RootFoldBytes.fold_pair` interprets both generated routines and identifies
the five little-endian u32s consumed from each load. For the final pair,
the last load extends twelve bytes beyond the hash input. Lean proves that
changing those bytes leaves the output unchanged when the ten round weights
and inverse-domain input are fixed. Under those premises, differing outputs
at the same accepted FRI address imply a hash collision.
The generated `wr_le` writes 32 bytes for the carried 20-byte value.
`RootRowWrite.byte_at` checks the two surrounding copies at every position:
the prefix comes from the preceding siblings, the next 20 bytes encode the
carried value, and the suffix restores the following siblings. At the final
slot the extra twelve bytes lie outside the hash input and before the fold
scratch array. `initial` proves that decoding the inserted Montgomery value
recovers every coefficient of a canonical initial DEEP value.
`fold_reads_current` connects those bytes to the generated fold's memory
reads. If two accepted FRI suffixes carry different canonical values into
the same slot at the same address under one root, `binding` gives a hash
collision.

For both settlement verifiers, `RootButterfly.raw_result` and `packed_result`
connect the generated first-pass and later pair routines to the same field
calculation. Given the ten weight words for a challenge β and a canonical
inverse-domain input u, the packed output represents x + y + βu(x − y).
The proof covers all 32-bit raw limbs, including noncanonical inputs, and
bounds each accumulator so that adjacent 85-bit lanes cannot carry into one
another. Remaining obligations include establishing those weight and domain
inputs at each call, the in-place fold schedule and normalization, the input
MMCS injections, and composition with the split-path entry points.

### 4.5 Queries and query PoW

The [direct P100T transcript probe](../../formal-verification/hash-based/evidence/FIAT_SHAMIR_PROBE.md)
maps the withdrawal fixture to the typed challenge keys required by ArkLib's
Fiat–Shamir transfer theorem. For the first withdrawal challenge and a
bounded sampler with fuel f ≥ 3, Lean compares the classical lazy digest
oracle with one online simulator using cached uniform quintics. For Q
adaptive public calls, including raw prefix and refill queries, the
simulator makes at most Q quintic queries. The client output distributions
have total variation distance at most Q·(2^-126 + (2fQ + 1)/2^256).
A monitor that stops on exhaustion gives a stronger comparison with
one three-block simulator for every finite f ≥ 3. Its bound is
Q·(2^-126 + (6Q + 1)/2^256), while the real game can use up to Q·f
digest calls. The monitor also bounds the probability of any exhaustion
at cutoff three by this expression, even when the client ignores it.
The proof uses information-theoretic conditional sampling.

A [separate two-draw comparison](../../formal-verification/hash-based/evidence/FIAT_SHAMIR_PROBE.md#the-first-two-draws)
covers alpha followed by zeta for either direct profile. It includes
earlier guesses of the second input and charges earlier use of the
selected first input separately. The two commitments may depend on the
first reply. A [replay comparison](../../formal-verification/hash-based/evidence/FIAT_SHAMIR_PROBE.md#replaying-the-first-input)
starts before a raw lookup at a fresh alpha input. The following typed
request and further replays at that same input share the reply and
refill cache. Other interleaved oracle calls, the verifier loop, the
shared query budget across all rounds and extraction remain open.

After the last fold, a word that is doomed agrees with the code on fewer than A of the n
positions, so a fraction below a. Each of the s query indices then lands in its agreement set
with probability below a·c, and the query PoW succeeds with probability π' for each attempt.
**ε_query ≤ (a·c)^s·π'.**
* Keccak transcript (direct proofs, R): indices are hash bytes masked to w bits, so c = 1
  (`SerializingChallenger32::sample_bits`), and π' = 2^-π.
* Poseidon1 transcript (batch client proofs, L1–W): an index is the low w bits of a field
  element (`DuplexChallenger::sample_bits`, called by `challenge_bits` for the FRI query
  indices). The most likely residue has probability (⌊(p − 1)/2^w⌋ + 1)/p, so
  c = (p − 1 + 2^w)/p: 1 + 2^-13 at w = 18 (0.0039 bits over 22 queries), 1.0079 at w = 24
  (0.55 bits over 48 queries). The PoW is the same test on π bits.
* P100T transact: 17·(5 − log₂(19/18)) + 22 = 105.67 bits.

**Keccak sampling in Lean.** The verifiers consume the low 32-bit word of each
digest first. One nonce trial starts with a 36-byte input (the flushed digest
and four nonce bytes). The direct profiles consume 18 words, including PoW,
the Ethereum root consumes 23 and the eight-slot reference uses 21.
Each uses three 256-bit blocks. The second
and third blocks hash the preceding 32-byte digest. For a fixed below-threshold
agreement set and a fresh nonce input, `HashRefill.deployed_refills` bounds the
success fraction in a classical random oracle by 2^-105 (direct), 2^-107
(Ethereum root) or 2^-102 (eight-slot reference), plus (2c+1)/2^256. Here c bounds the number of previously queried
32-byte inputs. The correction allows either refill to hit that cache or the
two refill inputs to coincide. Repeated query positions are included.

For a fixed committed word and L candidate polynomials fixed before the nonce
trial, `AgreementQueries.direct_candidates` bounds the probability that
*some* candidate agrees at all seventeen direct queries and the grind passes.
Each candidate must agree with the word at fewer than 17,295 exponent positions
for transact or 35,109 for consolidation. The bound is L·2^-105 + (2c+1)/2^256.
The counting proof permits selection among these candidates after the queries
are seen. The refill correction applies once to the union of their events.
`passes_iff` uses the generator-shifted domain and the same bit reversal as
the parsed Solidity index routine. `PowerTables.candidate_test` connects each
polynomial evaluation to the field word obtained from the generated data
contract's root-power tables. Applying this result to verifier acceptance
requires deriving the committed word and candidate family before the fresh trial.

`AgreementQueries.adaptive_direct_candidates` extends this direct-verifier
calculation to Q fresh nonce trials. A strategy chooses the next word and L
below-threshold candidates using the three digest blocks disclosed by each
earlier trial. The model starts with at most c known 32-byte inputs, retains
both refill answers after each trial, and makes no other oracle queries
between trials. The probability of any success is at most
**Q·L·2^-105 + Q·(2c + 2Q − 1)·2^-256**. For example, with an empty
initial cache, one candidate per trial and 2^22 distinct fresh nonce inputs,
the first term is 2^-83.

For a single fixed prefix and candidate family, `NonceSearch.fixed_prefix`
allows arbitrary access to the entire 32-byte refill table before or between
nonce queries. The search makes at most Q adaptive nonce calls. Repeat calls
at the same four-byte suffix receive the same digest. The success bound is
**Q·(L·2^-s + (2c+1)·2^-256)** with s = 105 for direct verification and
s = 102 for either settlement root. The proof fixes the refill table, applies
VCVio’s query-log bound to the independent nonce table, then averages over
the refill table. The candidate sets and prefix must be fixed independently
of the new table entries. The search may see every refill entry afterward.
`NonceSearch.direct` instantiates the test with the actual bit-reversed
agreement sets of the direct verifier. Count a final verifier nonce query
in Q if the prover never queried its submitted nonce.

An end-to-end Fiat–Shamir reduction still has to derive the candidate family
and handle adaptive choices of transcript prefixes, including nonce queries
made before a prefix is selected. The pinned ArkLib Fiat–Shamir module
proves completeness and lists the state-restoration knowledge-soundness
transfer as future work. [ArkLib source](https://github.com/Verified-zkEVM/ArkLib/blob/44d1d1d4bf507a2119a8ecd498a821f0804fa70e/ArkLib/OracleReduction/FiatShamir/Completeness.lean#L747)

For a quintic challenge beginning at a fresh hash of a non-32-byte input,
`KeccakChallenge.challenge_bound` transfers any fixed field exceptional set
B to the same random oracle. The bound is |B|/p^5 + 2^-126 + (2c+1)/2^256.
Each field coordinate uses the low 31 bits of a word and retries when the
result is at least p. The first three digest blocks contain 24 words. Every
quintic has the same number of successful 24-word prefixes. The fraction
with fewer than five accepted coordinates is at most 2^-126. Charging every
such sequence covers any subsequent refills. The direct transact and
consolidate batching theorems instantiate |B|/p^5 ≤ 2^-105. For one FRI
round, the corresponding bounds are 2^-114 on the direct profiles and
2^-116 on the Ethereum root, including the incoming lower-height word.
The fresh-start hypothesis applies at word zero after an observation. The
two consecutive LogUp challenges share that sampler state (§4.7). Applying these
results throughout the protocol still requires the Fiat–Shamir reduction and
freshness accounting across attempts, challenges and shared oracle queries.

The grinding is accounted as in [ethSTARK] eqs. (18)–(19): in the random-oracle model each
attempt at a fresh set of query indices costs the adversary 2^π hash evaluations in
expectation.

### 4.6 Final polynomial

The final polynomial has length 1 and is sent in the clear; the last folding round's code is
the constants (§4.4). No separate term.

### 4.7 LogUp (batch layers)

The shared pair (α, β) is sampled after the main commitment. For maximum
payload width W, the denominator for bus b and payload v is
α + (b + 1)β^W − Σ_j v_j β^j, where j = 0 denotes the last wire element.
The bus identifiers must be distinct field elements, and all interactions
on a named bus must have the same arity across all tables. The key compiler
and recursive setup check the bus widths and the declared multiplicity-height bound.

For a fixed trace, group signed occurrences by their message polynomial.
If one message has nonzero net field multiplicity, at most nW compression
challenges can merge it with another message, where n is the number of distinct
messages. For each remaining β there are at most n poles in α. Clearing all
denominators gives a numerator of degree at most n − 1 in α. Its value at
the selected message's pole is nonzero. Counting the poles and numerator
roots bounds the bad fraction by n(W + 2)/|F| for independent uniform draws.
A union over L fixed candidates costs a single factor L. The Rust estimator
retains the conservative 2·L·N_frac·(W + 1)/|F|, where N_frac counts
uncompressed terms over rows and tables.

`SealStark.LogUp.root_budget` checks a bound of 2^-126 for the shared pair
at the Ethereum root with at most 48 candidates. The eight-slot reference
allows 154 candidates at 2^-124. Both use at most 2^20 terms per trace
and W ≤ 6. Rebuilding either release root gives 960,656 tuple occurrences,
including every branch of a packed column and every row. Lean also derives the sum from
the additive fraction pin, the exclusive pin under a one-hot or all-zero
selector, and the first-row, transition and last-row accumulator equations.

For a membership lookup, a requested message absent from the provider table
has nonzero net field weight if its positive query count is below p. This
holds for any weights on the provider table. To interpret a permutation
bus as equality of integer multisets, both sides' relevant counts need
non-wrapping bounds. Relating the emitted AIR selectors, weights and tuple
expressions to those hypotheses and extracting the joint list remain open.

The 16-slot root uses one `WitnessChecks` bus. The release key test
[`settlement_profiles`](../../crates/seal-agg/tests/release_soundness.rs)
checks 51 terms in 42 additive columns across six tables. The address
and multiplicity of each term depend only on the current preprocessed row.
[`RootLookupRows.Checked.total`](../../formal-verification/hash-based/arklib/SealStark/RootLookupRows.lean)
turns the additive column and accumulator equations into the sum of fractions
when all denominators are nonzero.

[`RootWitnessBus.request_reads`](../../formal-verification/hash-based/arklib/SealStark/RootWitnessBus.lean)
applies one first-request event to 48 fixed traces. It assumes a signed
layout with a unique active writer per supplied address, total request
weight at most 267,899 and at most 960,656 terms including inactive rows.
Outside the event, a checked zero terminal sum forces all five lanes
of every active read to equal the writer's payload. No additional union
over addresses is needed. The descriptor test does not prove the weight
cap or writer uniqueness. The argument still needs the fixed rows to
satisfy those hypotheses, the constraints to imply `Checked`, and a joint
list fixed before the first request.

For the actual consecutive draws, `SealStark.LogUpTranscript.root_challenges`
bounds the exceptional probability by 2^-126 + 2^-136 + (3c+3)/2^256
for the Ethereum root. The first term is 2^-124 for the eight-slot reference.
The candidate list and prior 32-byte oracle cache are fixed, the first digest
is fresh and uniform, and c bounds the cache size. The two draws read ten
accepted coefficients in order from one stream. The second term charges every
stream needing more than four blocks. The last charges three refill inputs
hitting the cache or repeating a previous refill input. The build checks the
sampler bodies, field modulus and call order in both generated settlement
verifiers. The adaptive Fiat–Shamir reduction still has to justify conditioning
on a fixed list and a fresh start across the prover’s attempts.

### 4.8 Several tables (batch layers)

Lift each table of height 2^{j} below the top: P(X) ↦ P(c·X^{2^j}). A candidate of degree
≤ k_t becomes a polynomial of degree ≤ k_t·2^j = k_top on the top domain, the values at a top
index are the table's values at the index the FRI query reduces it to, and agreement sets lift
to unions of fibres of the same density. So one Johnson list L(n_top, k_top) covers the joint
candidates of all tables, and ALI, DEEP and LogUp sum their per-table degrees under one L:
* ε_ALI ≤ L·Σ_t N_c,t/|F|;
* ε_DEEP ≤ (L·Σ_t (d_t + chunks_t + 2)·k_t + Σ_t 2(n_t + k_t))/|F|;
* d_t ≤ chunks_t + 1, since `get_log_num_quotient_chunks` sizes the chunks from the degree.

## 5. Numbers

`cargo test -p seal-core --lib soundness -- --nocapture` prints every term
(`soundness::tests::client_bounds`). Bits per term at the best m:

| Term | Transact P100T | Consolidation P100T | Transact P100 | Consolidation P100 | Transact P100_BATCH inner |
|---|---|---|---|---|---|
| ALI | 137.9 | 138.5 | 137.5 | 138.1 | 139.5 |
| DEEP | 133.4 | 132.7 | 133.4 | 132.6 | 134.8 |
| Batching | 105.78 | 105.81 | **105.13** | **104.96** | **111.01** |
| Folding (weakest round) | 115.4 | 115.0 | 115.1 | 114.4 | 120.2 |
| Query + PoW | **105.67** | **105.31** | 105.16 | 104.98 | 111.26 |
| **Bound (smallest)** | **105.67** | **105.31** | **105.13** | **104.96** | **111.01** |
| Sum of all terms | 104.72 | 104.54 | 104.15 | 103.97 | 110.13 |
| With BCHKS25's count instead | 103.22 (m = 3) | 102.49 (m = 3) | 102.72 (m = 5) | 102.59 (m = 4) | 105.98 (m = 3) |

The two P100 comparison columns use the Poseidon1 transcript with 20 queries.
The production batch client uses 22 (§8.2). The last row gives the weakest
round after choosing m again with the older count. The other rows use DKT26.
The query term is one round. The minimum covers all rounds and the sum combines
their error probabilities before converting to bits.

From `crates/`, run
`cargo test --release --locked -p seal-agg --test release_soundness -- --include-ignored --nocapture`
to check this table, the profile and layer tables in the specification, and the
whole-tree sums and key digests in §8.4. Keep the full-precision output with the
source commit. Omit `--include-ignored` for the quick client check.

**Lean.** `formal-verification/hash-based/SealPool/Soundness.lean` restates the transact P100T terms at m = 9 as
integer inequalities (each error ≤ 2^-105) and checks them with `decide`: A = 17295, L = 286,
the Johnson condition, the conditions of DKT26 Theorem 5.12 at each code, ALI, DEEP, batching,
the three folding rounds and the query term. The query and batching inequalities fail at
2^-106, so the bound is 105 and not 106. `just formally-verify` builds it with the rest of the model.
The separate ArkLib package proves the exceptional-set bound for the opening-batching
round of all three client profiles. The agreement thresholds are 17295 for direct transact,
35109 for direct consolidation and 13034 for the P100 batch client. Each exceptional set has
at most |F| / 2^105 elements. The Lean instances `SealStark.KoalaDomains.transact`,
`consolidate` and `batchClient` embed each generator-shifted
LDE in CompPoly's KoalaBear quintic, with modulus X^5 + X^2 − 1. They check the
exceptional fraction using the cardinality of that field. The reduced words and
a uniform batching challenge remain protocol premises. `SealStark.QuerySampling.batchClientTuples`
also counts the P100 query and grinding draws using the low bits of canonical field values.
For a fixed agreement set of at most 13033 positions, one set of twenty-two independent uniform
query draws and one independent grinding draw succeeds with probability at most 2^-111.
A bound for an adaptive adversary making multiple attempts still requires the transcript reduction.

**Packed multiplication.** `SealStark.PackedProduct.ef_mul_correct` proves that
the word returned by the verifier's `ef_mul` on every pair of canonical packed
inputs is exactly the canonical encoding of their product in CompPoly's
KoalaBear quintic. The proof interprets the shared Yul body with 256-bit EVM
word operations. It checks the 64-bit product digits, the top coefficient lost
to wraparound and recovered separately, and reduction modulo X^5 + X^2 − 1.
`ef_sqr_correct` proves the same correspondence for the separate 15-product
square, including its doubled cross terms and reversed output packing.
The build checks both procedures and their field constants in the two direct
verifiers, both constraint contracts and both settlement verifiers.

**Direct power tables.** For both direct profiles, Lean reads the GL and GH table
bytes from the runtime code literal and checks every entry against the root of
unity in CompPoly. GL contains successive powers, and GH advances the exponent
by 1,024. The parsed `tab`, `gpow` and `gipow` return the canonical field words
for the requested power and its inverse, including exponent zero.
`PowerTables.literal_query` checks the DEEP point for every possible masked draw.
`fold_point` connects each FRI inverse lookup to the starting point of the
corresponding ArkLib folding block. These results use the memory image after
the code copy, with arbitrary contents outside the two tables. They assume
those bytes are still present at lookup time. Whole-program memory preservation
and compiled bytecode refinement remain open.

**Opening bytes.** `CalldataField.decoded_arithmetic` discharges the packed-input
condition when operands come from the extension reader. Lean checks the generated
byte swaps, little-endian scalar and extension reads, and Montgomery conversion.
`CalldataScan.checkCanon_iff` proves that the vector loop and scalar tail
succeed exactly when each little-endian u32 is below the prime, assuming a
four-byte-multiple length and sufficient room for word-address arithmetic.
`profile_opening_bytes` proves that equal decoded elements at corresponding
slots in physically present, checked regions have identical twenty-byte encodings.
The source check covers the transcript's two initial scans in each direct and
settlement verifier. These cover 514 transact openings, 512 consolidate openings,
or six terminals and 1,219 openings in each root, plus one final coefficient per
profile. Refinement of the outer parser and its length checks, field values from
other producers, remaining arithmetic, and the compiled bytecode remains open.

**Compressed direct openings.** For either direct key, `CompressedQueries.binding`
reduces inconsistent leaf bytes at one projected index and root in two accepted
query bundles to a collision on their authentication paths. Each bundle checks
the seventeen tagged queries against all three input roots and every FRI root,
including repeated indices and exact consumption of sibling digests. The four
P100T fixture replays recompute Fiat–Shamir from the public values, proof
bytes and the runtime domain separators, check the grinding witness, reconstruct
the FRI leaves, check the terminal evaluation and recover every root using Keccak. The theorem
covers the executable Lean frontier. Equivalence to the generated Yul in EVM
memory and extraction of a full low-degree witness remain open.

## 6. Fiat–Shamir and hashes

The BCS transform gives a classical random-oracle bound under its round-by-round
soundness and transcript hypotheses ([BGKTTZ23] Corollary 4.4 and [ADK24] Theorem 1).
If those hypotheses hold for the complete implemented protocol, the target bound
for an adversary making Q oracle queries has the form

  Q · 2^-bits + (Merkle and transcript collisions),

where bits is the round-by-round bound above. The hash enters as premise P2:
* **keccak256** for the direct proofs and R: modelled as a random oracle; 32-byte digests,
  two distinct inputs collide with probability 2^-256 in this model. Across Q distinct
  queries the union bound is Q(Q − 1)/2^257 (about 128 bits of classical collision work).
* **Poseidon1-16** for the batch client proofs and L1–W: the `DuplexChallenger` sponge and the
  8-element Merkle digests are modelled as a random oracle (a random permutation in the sponge);
  digests of 8 elements give about 124 bits of collision resistance (SPEC §A.7). Field-element
  outputs are taken as uniform in F_p, which is what §4.5's sampling factor assumes.

No term of the soundness bound depends on the zero-knowledge masks (`docs/hash-based/ZK.md`); they only add columns
to N_open.

The oracle-query bound above is classical. A quantum-accessible oracle calls for a
quantum random-oracle reduction and a corresponding query budget. Collision resistance by
itself also does not provide the unpredictable transcript challenges used in §4. The field
and coding-theory arguments do not require a secret setup.

### 6.1 Empty Merkle leaves and backing

**Public roots of direct spends.** Both direct P100T AIRs constrain
eight lanes at the end of each input path. The Rust tests in
`crates/seal-core/tests/note_gates.rs` locate each equation exactly once in
the production symbolic expressions and export the matching expression,
the periodic selector and the input rows to Lean. Constraint indices start
at zero.

| AIR | Root rows | Selector column 9 | Export |
| --- | --- | --- | --- |
| Transact | 39 and 87 | 256 entries | `TransactRootLane0Data`, starting at constraint 355 |
| Consolidate | 45, 109, 173, 237, 301, 365, 429, 493 | 64 entries repeated eight times | `ConsolidateRootData`, constraints 304–311 |

`SealStark.DirectRootGate.Consolidate.column` proves that the exported
period contains a one at offset 45 and zeros elsewhere. `schedule`
identifies exactly the eight selected rows in the 512-row trace.
`SealStark.TransactRootLane0.input_selector_active` supplies the selector
values for both transact inputs.

For either layout, the emitted lane is
`s * ((1 - d) * (digest[k] - root[k]))`. At a selected row the eight
equations vanish if and only if the input is a dummy (`d = 1`) or the
entire digest equals the public root. `DirectRootGate.Layout.witness`
constructs simultaneous enabled solutions of these gates for arbitrary
public words. `reject_changed_lane` excludes a different word in any lane
of an enabled input.

`DirectRootGate.Layout.member` takes the remaining commitment-forwarding,
path and counter equations, identifies the dummy flag and final digest
with the corresponding trace registers, and derives the public-root gate
used by `NotePath.InputRows.member`. Connecting verifier acceptance to a
trace satisfying all these equations remains open. The packed settlement
decoder, FRI folds and transcript programs have separate refinement
obligations.

**Nonempty commitments.** The same exporter locates three further gates per
AIR in the production constraint list. The order of the key and commitment
rows reverses between the two circuits.

| Direct input | Boolean flag at NK | Nonzero check at CM | Flag copied to the next row | First slot, NK / CM / root |
| --- | ---: | ---: | ---: | --- |
| Transact | 166 | 274 | 365 | 0 / 6 / 39 |
| Consolidate | 239 | 214 | 314 | 12 / 11 / 45 |

`InputCommitment.transact_correct` and `consolidate_correct` check the
generated expressions, original periods, register separation and selector
values at all required rows. The proof covers 39 copy steps in each transact
input and 34 in each consolidation input. The Boolean flag at the key row
therefore agrees with the flag at the commitment and public-root rows.

`InputCommitment.Profile.nonempty` rules out the all-zero commitment for an
enabled input. `allows_iff` proves the converse for these three gates and the
eight public-root lanes of one slot. Given any public words, the possible
pairs of flag and commitment are precisely a dummy with any commitment or
a real input with a nonzero commitment. A witness can select a single
nonzero lane even if the sum of all eight lanes cancels. This equivalence
does not assert satisfiability of the intermediate hash or path equations.

**From the commitment to the path.** The first eight words at the
nullifier (NF) row are the leaf at the start of the Merkle path.
`InputCommitment.transact_link` derives the one-step copy from CM to NF.
`consolidate_link` checks both copies through the intermediate register on
the NK row. Each proof also derives that a dummy contributes zero shares.

| Direct input | CM to next row | NK to NF | Zero shares on dummy |
| --- | ---: | ---: | ---: |
| Transact | 266–273 | Direct from CM | 275–282 |
| Consolidate | 206–213 | 240–247 | 215–222 |

`InputCommitment.Link.occupied` combines those results with the public-root
and nonzero checks. Given the remaining path and counter equations and a
public root matching the snapshot, a real input identifies a note at its
index or gives a hash collision. The proof derives the nonzero condition
from the emitted gates.

**From the path to the index in the nullifier key.** The Rust exporter
also selects 54 equations from those same symbolic AIRs. The numbers
below are zero-based constraint indices. The two transact inputs have
separate selectors for their first step. All eight consolidation inputs
use the same selector, repeated every 64 rows.

| Gate | Transact | Consolidate |
| --- | ---: | ---: |
| Direction bit is Boolean | 148 | 148 |
| Read both index words at NK | 151–152 | 232–233 |
| First step from the NF input | 299–306, 323–330 | 264–271 |
| Later steps from the preceding digest | 331–338 | 272–279 |
| Carry the two counters | 339–340 | 280–281 |
| Both counters vanish at the root | 363–364 | 312–313 |

`PathSchedule.transact_correct` and `consolidate_correct` check the
expressions, their periods and the trace subgroup generators. On trace
row `i` the transition factor is `g^i - g⁻¹`. It vanishes on the last
row. The proof checks that every transition it uses is earlier and cancels
the nonzero factor before using a carry or a path equation.

The counters start in lanes 9 and 10 of the NK input. They stay fixed
until NF. The first 16 direction bits consume the low word and the last
16 consume the high word. `PathSchedule.Schedule.inputRows` reconstructs
both phases and the path from the same bits. The first step selects the
commitment from the NF **input**. Each later step uses the previous path
digest. `Schedule.hashRows_of_poseidon` supplies all 32 digests from the
row equations with the specified MDS matrix and supplied round constants.

`Schedule.occupied` now needs no independently supplied path, direction
bits or index witness. `Schedule.ordinary` uses the same position in the
ordinary nullifier certificate. It additionally assumes the amount, note
and owner equations, the commitment hash, the key header and scope, the
nullifier publication route and the creation of the referenced output.

`Schedule.ordinary_from_sparse` specializes this certificate to the
direct sparse permutation in §6.2. It uses 36
permutation rows for one input. CM1 and CM open the note. NK and NF
compute the key and the nullifier. The remaining 32 rows authenticate
the leaf. `selected_injective` and `selected_lt` check that these rows
are disjoint across inputs and inside the trace, including the layout
where NK precedes CM1.

Five Rust tests locate another 315 expressions in the direct AIRs and
export the original expressions with their constraint numbers.

| Export | Transact | Consolidation | What Lean checks |
| --- | ---: | ---: | --- |
| `SlotData` | 30 | 30 | Note tag, asset, padding, CM1 digest copy, share registers, key tag and public scope |
| `RouteData` | 48 | 16 | Key selection, propagation, absorption and public nullifier lanes |
| `AmountData` | 33 | 33 | Range bits, little-endian reconstruction, limb rotation and register holds |
| `OwnerData` | 60 | 49 | Key and precommitment headers, secret copies, refund and pending bits, and digest routing |
| `PendingData` | 16 | 0 | NKP tag, public scope, low and high index words and the selected pending key |

`transactSlot_correct` checks the signed share selector at the two input
rows. `consolidateSlot_correct` checks the other layout's selector at all
eight inputs. Both reuse the commitment forwarding gates. The activated
key header reads the same flag as the root check. The scope and the
published nullifier come from the public vector that supplies that root.

`transactPublication_correct` follows the key register for seven transitions.
For each slot it uses that slot's NF selector for the absorbed key and the
public digest. `ConsolidateRoute.correct` reads the key from the previous
row. It checks all eight publication coefficients at each of the eight
NF rows. The same coefficients also take negative values elsewhere.

`Amount.Checks.gates` derives the input amount conditions from those
equations on the same trace. On each of eight range rows, the first
sixteen cells are bits whose little-endian value is the low limb of the
register. The register rotates by one limb per row. Transact preserves
it from the CM row to the first range row. Consolidation checks the
eight limbs first, then preserves them from the end of the rotations
to CM. Lean checks the selectors and row bounds for all ten input
slots. This step concerns input amounts only. Output ranges, the
running sum and final carries are separate obligations.

Both layouts read the spending secret from the NK input. In the
[transact proof](../../formal-verification/hash-based/arklib/SealStark/TransactOwner.lean),
the first-row selector evaluates to 256 at one. Its gate checks that
the public refund word is a bit. The pending bit travels from NK to
PK, PAIR and PRE. It selects the owner and precommitment tag and also
controls the nullifier route. NKP forwards the PRE digest to CM1. In
the [consolidation proof](../../formal-verification/hash-based/arklib/SealStark/ConsolidateOwner.lean),
four transitions carry the same secret register from PK to NK. PRE
takes the PK digest and CM1 takes the PRE digest.

The additional permutations are PK, PAIR and PRE for transact and PK
and PRE for consolidation. `OwnerSchedule` checks their bounds and
disjointness from each other and the earlier 36 rows, including across
slots. This gives 39 distinct permutations per transact input and 38
per consolidation input. The count concerns this ordinary-input
argument. It omits NKP's output and the rest of the trace.

`transact_ordinary` and `consolidate_ordinary` instantiate
`OpensOrdinary` with the two layouts and their activation proofs.
They assume vanishing of the indicated gates on a trace, a snapshot
matching the root and the ordinary owner data of the referenced
output at creation. Both retain the explicit collision alternatives in
`OrdinaryNullifier.Certified` and
`NoteAuthentication.SnapshotCollision`.

[`TransactPending.Checks.certified`](../../formal-verification/hash-based/arklib/SealStark/PendingSlot.lean)
covers a real pending input in either transact slot. It adds the NKP
permutation, giving 40 distinct permutations per input. The pending
bit reaches NKP from PRE. The low and high position words at NKP
come from the same two counters as the Merkle path. The row hashes
the pending key tag, the precommitment forwarded to CM1, the five
public scope words and those two position words. Three transitions
keep the selected key until NF publishes the nullifier.

`TransactPending.claim_refund` compares two such traces. The snapshots
may differ by appended notes. The position and scope must agree, the
public refund bits must select claim and refund respectively, and
the note at that position must have the creator's pending opening.
The result gives equal public nullifiers and identifies both spending
public keys, or exhibits a discrepancy in the path or compared
openings. It assumes neither equal secrets nor equal output digests.

For the pool model, [`SettlementRoots.reachable`](../../formal-verification/hash-based/SealPool/SettlementRoots.lean)
derives the scope and a prefix of the commitment log for every accepted
statement. It follows direct calls, actions, consolidation and settlement
of each batch row. A skipped row adds no statement. This induction needs
no openings or extracted witnesses. `Recorded.refund_delay` proves
that the chosen root was registered at least seven days before a
successful refund. A direct call cannot register a new root and
refund against it immediately. In a batch an early row is skipped.
This is a bound on the root timestamp. The separate pool theorem
`refundDelay` tracks insertion time under extraction and hash premises.

[`TransactPending.accepted_claim_refund`](../../formal-verification/hash-based/arklib/SealStark/PendingHistory.lean)
then takes two successful transaction records, each linked to its
trace by the root, five scope limbs, refund flag and nullifier at the
selected slot. It assumes openings matching the final commitment log
and the creator's pending opening at the shared index. Both snapshots
are prefixes of that log, in either order. The opposite refund flags
distinguish the records. The pool's nullifier invariant makes their
nullifiers distinct, so a claim and refund of that leaf together require
a path, commitment or owner discrepancy. This conclusion is conditional
on the public words matching those successful records.

[`Reads.recorded`](../../formal-verification/hash-based/arklib/SealStark/PendingStatement.lean)
derives that correspondence from a single canonical row read by the
trace, the scope comparison and acceptance of the modeled statement
for that row. The refund gate equates the pool's nonzero test with
the AIR's test for one. `packed_recorded` uses the four-word loads
and Montgomery reduction for a batch of up to 16 rows. It also recovers
the exact prefix of encoded bytes, independently of the padding suffix.

[`SpendOpening.Checked.unique`](../../formal-verification/hash-based/arklib/SealStark/CheckedSpends.lean)
compares two enabled inputs at the same leaf index in a reachable pool.
An input can occupy either transact slot or any of the eight consolidation
slots. Its opening follows from the selected rows, including the share
registers, secret, owner and authentication path. The public values must
match a successful modeled record and its scope check. Consolidation
uses 93 words, with eight nullifiers starting at word 8 and five scope
limbs starting at word 88. The build checks the offsets and readers in
`ConsolidatePV.sol` and `TransactPV.sol` against the model.

Each recorded root selects a prefix of the final log. With the modeled
node hash and zero leaf, both openings must match the occupied leaf
at that index or expose a collision in a compared path. Matching leaves
give matching nullifiers unless the note, owner or key comparisons expose
a collision. Nullifier uniqueness both within a record and across the
history then forces the same record and slot. In every collision case
`ComparedCollision.witness` supplies two distinct inputs with the same
`directHash` output. This argument needs no creator opening and gives
no bound on the probability of finding such a pair.

The proofs assume that the selected constraints vanish. Extracting
a trace from an accepted proof, checking that deployed execution
produces the modeled records and verifying the Rust exporter and
Solidity translation remain open.

To regenerate the modules and compare them with the production AIRs,
run these commands from `crates/`. For a read-only check run only the
second command.

```sh
SEAL_REGENERATE_NOTE_GATES=1 cargo test --locked --release -p seal-core --test note_gates export
cargo test --locked --release -p seal-core --test note_gates
```

Run `just formally-verify-stark-arklib` from the repository root and
inspect the proof dependencies with these commands.

```sh
cd formal-verification/hash-based/arklib
lake env lean ../evidence/DirectRootAxioms.lean
lake env lean ../evidence/InputCommitmentAxioms.lean
lake env lean ../evidence/PathScheduleAxioms.lean
lake env lean ../evidence/InputSlotAxioms.lean
lake env lean ../evidence/PendingSlotAxioms.lean
lake env lean ../evidence/AcceptedInputsAxioms.lean
```

The empty leaf is the eight-lane zero digest. On an enabled input, transact and
consolidation authenticate the computed note commitment at a 32-bit position
against the public snapshot root. The input commitment row also constrains
its dot product with a private witness to one, so the authenticated digest
cannot equal that sentinel. The gate applies to every enabled input,
including notes with zero shares.

The existing Lean backing model also describes the relation before this
gate was added.

`NotePath.ledger_conservation` gives an exact alternative to integer balance
under the modeled carry, range, note and membership gates and published output
openings. A discrepancy yields either a collision in the compared commitment
blocks, a collision between aligned Merkle path blocks, or a **positive-share**
note opening the zero digest at an unoccupied position. A zero-share opening
at a missing index contributes zero to the balance. Authorization and
nullifier binding track the empty opening even for zero shares.

`EmptyLeaf.budget` bounds the empty-opening term in a classical **ideal
permutation** model. For at most q ≤ 2^100 fresh forward or inverse observations
of a uniform permutation of the sixteen field lanes, the probability of seeing
a qualifying pair is at most q / 2^119. Include the final claimed note block
in q if the transcript has not already disclosed it. The candidate input set
has at most p^8 · 65536^8 states because the last eight lanes are 16-bit share
limbs. The candidate output set has p^8 states because the first eight lanes
are zero. After each fresh observation the unexposed entries form a uniform
permutation between the remaining states. The bound permits adaptive choices,
including the direction of each observation.

The estimate applies to a uniform permutation. Applying it to the deployed
Poseidon1-16 requires a concrete assumption about valid note openings at the
fixed sentinel. This term is separate from collision resistance and the
Fiat–Shamir proof-system error.

### 6.2 Sparse Poseidon1 rounds

Transact and consolidate use the same width-16 Poseidon1 equations. Each
full round commits all sixteen post-MDS lanes. During the twenty partial
rounds a row commits just one cube per round in columns 80–99. The AIR
changes coordinates and moves round constants to reduce the cost of
checking those cubes. A proof about the dense permutation therefore needs
a connection to the sparse equations.

Let `x` be the dense state at the start of partial round `i`, before
adding the vector `r` of raw round constants. The sparse state is
`z = Aᵢ (x + bᵢ)`. The first basis and shift come from the AIR. The
last basis is the identity and the last shift is zero. With dense MDS
matrix `M`, sparse mix `Sᵢ` and scalar offset `dᵢ` (zero in the last
round), `SealStark.SparseRounds.Direct.certificate` checks these identities
in the KoalaBear field for each round.

* Row zero and column zero of `Aᵢ` are the corresponding row and column of
  the identity. Also `bᵢ[0] = r[0]`. The cube reads `x[0] + r[0]`.
* `Sᵢ Aᵢ = Aᵢ₊₁ M`.
* `M update(bᵢ − r, 0, dᵢ) = bᵢ₊₁`, where `update` overwrites one lane.

`Valid.advance` proves that writing any word `y` to dense lane zero after
adding `r`, or writing `y + dᵢ` to sparse lane zero, preserves the
invariant after mixing. The row equation fixes `y` to the cube. Induction
over the twenty committed words restores the dense state at the start of
the last four full rounds. `Direct.output` identifies columns 148–163 with
the permutation of the input for every row satisfying the sparse checks.

The Rust test in `crates/seal-core/tests/poseidon_rows.rs` checks the
parameters and generates the intermediate bases and shifts. Lean checks
the witnesses. A separate Rust test compares the resulting schedule with
the first 148 symbolic constraints of both direct AIRs, collecting sums
and scalar multiples without using the Solidity expression compiler.
Translating the Rust operations and constants to the Lean definitions
remains a trust boundary. This reasoning establishes an arithmetic
identity. It does not establish collision resistance, the empty-leaf
assumption, or that an accepted proof has a satisfying trace.

From `crates/`, run the first command only to regenerate the data. The
second command checks the committed data and both comparisons.

```sh
SEAL_REGENERATE_NOTE_GATES=1 cargo test --locked --release -p seal-core --test poseidon_rows sparse_rounds_export
cargo test --locked --release -p seal-core --test poseidon_rows --test note_gates
```

Run `just formally-verify-stark-arklib` from the root. To inspect the
axioms, run `lake env lean ../evidence/SparseRoundsAxioms.lean` in
`formal-verification/hash-based/arklib`.

### 6.3 Poseidon1 constructions in recursive V1

Keep the [KoalaBear width-16 permutation](https://github.com/Plonky3/Plonky3/blob/fe5e46d755b8a7d9069778361e21b33e5978b377/koala-bear/src/poseidon1.rs#L25-L50)
under review. Its eight full and twenty partial rounds are shared across
several constructions. Write `T(x)` for the first eight output lanes of a
single permutation on 16 field elements, and `C(a,b)` for `T(a ‖ b)`.
Each four-character tag occupies one big-endian field word.

| Use | Exact input or transition | What needs justification |
| --- | --- | --- |
| [Key and precommitment](../../crates/seal-core/src/note.rs) | `T(PK04 ‖ sk[8] ‖ 0⁷)`, then `T(PRE4 ‖ pk[8] ‖ blind[7])` | Ownership binding and hiding for the key and blinding distributions |
| Note commitment | `C(T(NOT4 ‖ pre[8] ‖ position[6] ‖ 0), shares[8])` with low limbs first, 27 bits per position limb and 16 bits per share limb | Binding for a digest paired with an encoded amount, including zero shares and the empty-leaf case in §6.1 |
| [Pending precommitment](../../crates/seal-core/src/pending.rs) | `T(PEN5 ‖ C(recipientPk, refundPk) ‖ rho[7])` | Binding of the ordered pair and hiding under fresh randomness |
| Ordinary and dummy nullifiers | `C(cm, T(NF04 ‖ sk[8] ‖ index[2] ‖ scope[5]))`. The dummy form substitutes a random digest for `cm` and uses `NFD4` | Scope and index binding, and unlinkability for the two input classes |
| Pending nullifier | `C(cm, T(NFP5 ‖ pendingPre[8] ‖ scope[5] ‖ index[2]))` | Same nullifier for claim and refund, with the scope preceding the two little-endian index limbs |
| Pool tree | `C(left, right)` for each ordered branch, including the empty subtree sequence | Binding over reachable trees and the zero leaf |
| [Recursive slot tree](../../crates/seal-agg/src/batch.rs) | A [rate-eight overwrite sponge](https://github.com/Plonky3/Plonky3/blob/fe5e46d755b8a7d9069778361e21b33e5978b377/symmetric/src/sponge.rs#L198-L231) starting from zero over 76 fields per leaf and 16 per parent. The last four untouched rate lanes persist in a leaf | Binding of those two fixed input shapes, with all 16 slots in order including repeated padding |
| [Recursive commitments](../../crates/seal-agg/src/cfg.rs) | The overwrite sponge hashes rows. The hiding client MMCS appends five salt fields per matrix row. Internal nodes use `C` | Binding across widths and height injections, plus hiding and salt independence where required |
| Client, pair, K and W transcripts | The [duplex challenger](https://github.com/Plonky3/Plonky3/blob/fe5e46d755b8a7d9069778361e21b33e5978b377/challenger/src/duplex_challenger.rs#L86-L112) clears unused rate lanes and adds the absorbed count to lane eight. It consumes the rate in reverse order. An empty squeeze permutes the current state | A joint adaptive challenge argument covering prior calls, refills, rejection or retry rules where applicable, grinding and the low-bit bias in §4.5 |

The [upstream pseudo-compression interface](https://github.com/Plonky3/Plonky3/blob/fe5e46d755b8a7d9069778361e21b33e5978b377/symmetric/src/compression.rs#L1-L10)
limits its claim to tree-like inputs. For example, the eight share limbs
come directly from an amount. A reviewer must justify that domain separately
and account for reuse of the same permutation across roles. The idealized
digest estimate in §6 supplies no such reduction. Direct P100T and R use
Keccak transcripts. K also uses Keccak to bind the serialized slot values.

#### Final note compression under an ideal permutation

[NoteBinding](../../formal-verification/hash-based/arklib/SealStark/NoteBinding.lean)
models a uniform permutation on all p¹⁶ states, with p = 2130706433.
A mixed input has any first digest and eight low-first 16-bit share
limbs. An adaptive strategy may request either direction at each fresh
disclosure. Count the claimed final calls and all other fresh uses of
the same permutation, including calls from other roles.

The target set starts with zero and grows by the first eight output
lanes of every disclosed pair. For a forward request, at most
`(1 + previous disclosures) · p⁸` replies hit a target. For an inverse
request, at most `65536⁸ · p⁸` possible inputs are mixed. The proof
counts both cases among the remaining pairs without replacement.
For **q ≤ 2¹⁰⁰** fresh disclosures, `mixed` bounds the probability of
a mixed input hitting a target by **q / 2¹¹⁹**. For example, the upper
bound at q = 2⁶⁴ is 2⁻⁵⁵.

Outside that event, `observed_notes` proves that the observed final
commitments are nonzero and equal commitments imply equal first digests
and equal 128-bit amounts. This leaves the first tagged compression,
transfer to the fixed Poseidon1 permutation, other binding and hiding
claims and the joint transcript in [ZK.md](ZK.md) open. The bound does
not assign 119 bits of security to V1.

To inspect the axioms after `just formally-verify-stark-arklib`, run
`lake env lean ../evidence/NoteBindingAxioms.lean` in
`formal-verification/hash-based/arklib`.

Run `just test-poseidon1-constructions` against the committed Rust workspace.
The [reference tests](../../scripts/hash-based/poseidon1_constructions.rs)
regenerate all 448 constants from the Grain seed, compare them with
the pinned constants and use a dense matrix with field arithmetic.
Run `just test-contracts --match-contract Poseidon1KB16Test` for the
same four mixed vectors in Solidity. The amounts cover zero, one, a
non-symmetric 128-bit pattern and the maximum value.
The Rust tests compare tagged and mixed inputs, the slot tree, representative leaf
widths, quintic draws across a refill, new observations, witness checks and
bit sampling against the native implementations. The vectors check
implementation agreement. The remaining security arguments, the joint client
privacy analysis in [ZK.md](ZK.md) and independent review remain open.

## 7. Against Plonky3's estimator

The estimator is `p3-security` 0.9.0-rc.2 (`Profile::security_of`, `shape::proven_bits`). It
reports max(unique-decoding, list-decoding), and its list-decoding regime takes, at one m, the
minimum of ALI, DEEP, batching, per-round FRI, query and a collision cap. The differences, all
of them:

| | Estimator | Here | Effect |
|---|---|---|---|
| Field | 155 bits (`EXT_BITS`) | 5·log₂ p = 154.94 | −0.06 bits on every algebraic term |
| Batching count | DKT26 Thm 5.12 with t = m + ½ | DKT26 Thm 5.12 with its own t = m' + ½, m' ≤ m | the same at P100T transact: m' = m = 9, t = 9.5 |
| List | L⁺ = (m + ½)/√ρ | Johnson n(A − k)/(A² − nk) | 286 vs 304 at P100T transact |
| DEEP degree | max(d(k + c − 1) + k − 1, (q + 1)k + c − 1) | (d + chunks + 2)·k + exclusion | here more conservative; 133 bits, not binding |
| m range | m ≤ the cap from ρ⁺ = (k + 2)/n | any m ≥ 3 (A² > nk always) | none here |
| FRI rounds | round-0 n for every round; no roll-in | each round's own code; degree arity at a roll-in | here ≥ 111 bits; not binding |
| Query indices | uniform | Poseidon: factor (p − 1 + 2^w)/p | −0.0035 bits (P100), up to −0.50 (outer, w = 24) |
| Unique decoding | max with the UDR regime | list decoding only | the UDR regime is lower at these rates |
| Collision cap | min with 128 / 124 | a separate premise (§6) | none: caps exceed the bound |
| LogUp | not passed by `shape::proven_bits` | §4.7 | ≥ 123 bits for R |
| Several tables | summed constraints, degree 3, largest table, all pairs at the top height | per height, per table, lifted list (§4.8) | rigorous; the estimator is an approximation (SPEC §A.7) |
| Citation | "2024/1553: On the Security of STARKs with FRI" | ePrint 2024/1553 is [ADK24] | wording only |

So the integer parts agree for the client proofs (105, 105, 105, 104), and the recomputation
is 0.31–0.67 bits above the estimator's floor at P100T. For the 16-slot root the estimator gives 105 and the
recomputation gives 107.11 (§8.1).

## 8. The batch layers

### 8.1 R (root)

The deployed route uses sixteen slots and `root16.key`. An eight-slot tree
with its own key (`crates/seal-agg/testdata/batch8/root.key`) remains for
tests and demos. The two `root_soundness_from_key` tests read each committed
key and check its root profile, table heights, folding schedule and error budget.
The table below concerns the final root layer. Section 8.3 checks the intermediate layers of both trees.

| Table | log₂ height | (column, point) pairs | Constraints | Chunks | LogUp columns |
|---|---|---|---|---|---|
| const | 11 | 37 | 9 | 1 | 1 |
| public | 7 | 32 | 4 | 1 | 1 |
| alu (2 lanes) | 16 | 246 | 78 | 2 | 5 |
| poseidon1 | 14 | 604 | 207 | 2 | 13 |
| recompose | 12 | 92 | 9 | 1 | 6 |
| statement | 0 | 208 | 51 | 1 | 16 |

The top LDE is 2^24 (the ALU table at blowup 2^8), the widest LogUp message has 6 elements,
and the folding schedule is the key's own (`log_arities`; the test checks it against
`fold_schedule` over the six LDE heights, with roll-ins at 2^22, 2^20, 2^19, 2^15 and 2^8). For the
16-slot Ethereum root the optimizing analysis uses m = 3 and L = 48. Its
agreement threshold is ceil(7·2^24/96) = 1,223,339. At 22 queries with 24-bit
grinding, the weakest round gives 107.11 bits and the sum gives 106.27.
The eight-slot reference retains m = 10, L = 154, the 1,101,005 threshold,
20 queries and 24-bit grinding. Section 8.3 lists both sets of terms.

The serialized key keeps each table's number of LogUp columns. The key-only
estimator uses the fraction-pin degree budget for the number of terms.
The release tower regression also reads the expanded lookups from each prepared
relation. Section 4.7 uses those measured counts for the 124-bit interactive
lookup bound.

The Lean result [RootRequestLog.shared](../../formal-verification/hash-based/arklib/SealStark/RootRequestLog.lean)
charges adaptive first uses of raw requests to **one classical random
function**. Its finite domain includes every 32-byte string and a fixed set
of other inputs. All uses of the same bytes get the same response. Count
every request by the prover and verifier in Q, including grinding attempts,
refills and replays. A replay adds no trial. At each fresh non-32-byte
request the previous state can choose up to M exceptional events, one per
role. Each event needs the conditional bound in `RootTrial.Event` for every
prior refill cache. The event may inspect the hidden refill table. The
strategy sees just the requested answer.

The probability of a selected event or failure of prefix recovery is at most

```text
Q(2Q + 1)/2^256 + M Q (2^-107 + 2^-126 + (3Q + 3)/2^256).
```

The first term covers digest collisions and matches against previously
marked digest fields, including those in the current request. The log
records distinct requests newest first. For a chain starting with a
596-byte packet and continuing with packets of other lengths that begin
with the preceding digest, the first request for the last packet determines
all its predecessors from earlier log entries alone, provided every packet
is covered. `RootRequestLog.decode` makes no new queries. The same earlier
log supports Merkle recovery for covered paths under the marked roots.

[RootTrial](../../formal-verification/hash-based/arklib/SealStark/RootTrial.lean)
provides tests for the six batching groups, eight FRI rounds, bounded
polynomial identities, lookup traces and a fixed set of fewer than
1,223,339 query positions. The last test includes the 24-bit grinding
condition and all 22 queries. For Q ≤ 2^100 and M ≥ 1,
`RootRequestLog.charge` bounds any event proved to imply the covered failure
by M Q / 2^106. The application must still derive the tests from the prior
state, bound M, match the verifier's packet grammar, and prove that
acceptance without extraction implies a covered failure. This component
leaves the other layers and the joint argument in
[#270](https://github.com/Polylog-Labs/seal-mono-repo/issues/270) open.

The root statement binds the ordered slot values through Keccak. In the Lean
model, equality of the sixteen public digest limbs implies equality of the
digest bytes. If an accepted statement's active prefix differs from a
submitted slot, `BatchStatement.prefix_binding` identifies two different
Keccak preimages with the same digest. For the packed settlement route,
`packed_binding` derives the same conclusion from canonical input words
and their Montgomery decoding, even with arbitrary trailing padding.
The fixture replay checks the encoding against the sixteen-slot Rust digest.
Connecting this result to acceptance by the deployed verifier still requires
extraction of the ordered statements and refinement of K and the EVM decoder.

### 8.2 The client proofs inside the batch

With 22 queries and the Poseidon1 transcript, the batch client has a modeled
round bound of 111.01 bits at m = 4. Batching gives 111.01 bits and queries
and grinding give 111.26. The sum of the modeled terms gives 110.13 bits.

### 8.3 Recursive layers, digest and wrapper

The release check `production_recursion_layer_budgets` rebuilds the P100_BATCH
padding tower for each slot count (22 client, 48 intermediate and 20 or 22 root queries),
derives the root verifier key and compares its serialization byte for byte with the
corresponding committed key. It reads the actual proof and verifier tables at each
intermediate layer and computes `shape::rigorous_bits` with the Poseidon1 transcript.
Run it from the Rust workspace with
`cargo test --release --locked -p seal-agg --lib production_recursion_layer_budgets -- --ignored --nocapture`.

| Layer | Bound (bits) | Sum (bits) | m | Batching | Query | Folding (minimum) | ALI | DEEP | LogUp |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| L1 | 109.86 | 108.86 | 16 | 109.86 | 109.86 | 119.4 | 140.7 | 131.5 | 126.7 |
| L2, L3, L4 | 109.08 | 108.11 | 12 | 109.08 | 109.14 | 118.6 | 141.1 | 130.1 | 125.2 |
| K (8 slots) | 108.85 | 107.89 | 11 | 108.93 | 108.85 | 118.0 | 138.0 | 129.6 | 124.6 |
| K (16 slots) | 108.85 | 107.86 | 11 | 108.86 | 108.85 | 118.0 | 138.0 | 129.6 | 124.6 |
| W | 108.55 | 107.69 | 10 | 108.84 | 108.55 | 118.4 | 141.3 | 129.3 | 124.4 |
| R (8 slots, keccak) | 102.59 | 101.64 | 10 | 102.70 | 102.59 | 111.4 | 139.2 | 127.9 | 123.2 |
| R (16 slots, keccak) | 107.11 | 106.27 | 3 | 107.45 | 107.11 | 116.1 | 140.9 | 128.8 | 124.9 |

The bound is the weakest round. The sum adds the modeled error probabilities of all
rounds in one interactive proof before converting to bits. Every level exports an
8-element Poseidon1 digest (SPEC §A.4), so L2 and every level above it verify the same
child shape and have the same tables at 8 and 16 slots. K's tables differ by slot count
only in the private slot inputs; at 16 slots its batching term is 108.86 and its sum
107.86. R's figures use the respective committed keys.

**Level statements.** A level's statement is the Poseidon1 sponge of its children's
statements (`H(H(pv(l)) ‖ H(pv(r)))` at L1, `H(l ‖ r)` above). K takes the slot values
as private inputs, recomputes the tree in circuit, and constrains its root to equal its
child's verified statement before hashing the same values with keccak. An accepted K
proof whose slot values differ from those the client proofs exported therefore gives a
Poseidon1-16 collision on a fixed-length input (§9 P2, about 124 bits for 8-element
digests), in addition to the recursive extraction obligations below. The 16 limbs the
root exports, and the pool's check of them, are unchanged.

For scale, suppose each proof occurrence could be charged its interactive
sum under a joint reduction. Adding those probabilities for a full binary tree
charges one client per slot, slots/2^j proofs at level Lj, and one each at K,
W and R. The tower test sums the unrounded errors from the actual client AIR,
intermediate tables and reconstructed root key. It reports **101.4895 bits for
eight slots** and **103.6620 for sixteen**, and requires at least 100 for each.
Establishing an actual forgery bound requires extracting child statements through
recursion and accounting for shared Fiat–Shamir queries and commitment collisions in
that reduction.

The following envelope also applies when sizing different batch shapes.

* The LDE is at most 2^24 (two-adicity), so w ≤ 24 index bits.
* The batching term over several heights is at most N_total·E(n_max, k_max − 1)/|F|, since
  E(n, k − 1) grows with n at fixed rate, and height-1 tables use the much smaller constant
  count.
* With outer parameters (b = 4, 48 queries, 16-bit PoW), the batching and query terms then give
  (bits, best m; `soundness::tests::outer_envelope`):

| log₂ LDE \ N_total | 2^12 | 2^13 | 2^14 | 2^15 | 2^16 | 2^17 |
|---|---|---|---|---|---|---|
| 21 | 107.27 | 106.81 | 106.39 | 105.43 | 105.15 | 104.15 |
| 22 | 106.81 | 106.32 | 105.43 | 105.15 | 104.15 | 103.71 |
| 23 | 106.18 | 105.43 | 105.13 | 104.15 | 103.57 | 103.02 |
| 24 | 105.43 | 104.86 | 104.15 | 103.30 | 103.02 | 102.02 |

#### What the 34-call traversal proves

[ExtractionTraversal](../../formal-verification/hash-based/arklib/SealStark/ExtractionTraversal.lean)
takes eight local algorithms as inputs. Each receives a checked packet,
its precise statement and the history extended by all earlier calls. A
parent supplies the requests for its actual children. In preorder the
traversal visits R, W, K, the top pair and its two subtrees. A successful
run visits each of the 34 sites once, even for repeated padding. It
returns sixteen sets of client trace data in slot order. The theorem
`settlement` connects these data to the packed settlement relation,
retaining its ledger, authentication and hash-collision alternatives.
A failed call ends the run at a prefix of the same schedule.

If each local budget covers both its new journal entries and its other
work, the total additional charge is bounded by
`R + W + K + L4 + 2 L3 + 4 L2 + 8 L1 + 16 C`. The initial history is
counted once. The model assumes the local cost annotations and complete
journaling. The caller must include preprocessing, oracle calls, retries,
grinding and any rewinding in the appropriate budgets.

In one experiment let S be a shared exception, Vᵢ the event of visiting
site i outside S, and Fᵢ the event of failure there. For each i the caller
must prove `Pr[Vᵢ ∩ Fᵢ] ≤ εᵢ Pr[Vᵢ]` for the actual adaptive history.
Then `reached_bound` gives

```text
Pr[accepted root packet and no returned output] ≤ Pr[S] + Σᵢ εᵢ Pr[Vᵢ].
```

A rejected root makes no call. No independence is needed. To use the
bound for V1, one must still construct those algorithms, relate the
packet predicates and trace checks to the compiled verifiers and AIRs,
and bound shared commitment errors and local failures under the joint
Fiat–Shamir experiment. The 103.6620-bit interactive calculation does
not supply the εᵢ. See [#270](https://github.com/Polylog-Labs/seal-mono-repo/issues/270).

Run `just formally-verify-stark-arklib` and then, from
`formal-verification/hash-based/arklib`,
`lake env lean ../evidence/ExtractionTraversalAxioms.lean`.

### 8.4 Settlement keys

Both direct circuits carry the enabled-input commitment check, and the batch uses 22
client and 48 intermediate queries with digest level statements (§8.3). The
Ethereum root uses 22 queries and the eight-slot reference uses 20. The
modeled sum charges every occurrence of each proof in the settlement tree.

| Slots | Modeled bits (whole tree) | Keccak-256 of the serialized key |
|---:|---:|---|
| 8 | 101.4895 | `d542550ed2441ab1ae8c0091d455d295e83c2a4e4950bc52ef8e3f96f3b21982` |
| 16 | 103.6620 | `46378e08cbb9b2232697f0850414e8fb5a570506b64581cee086433e3fef7d84` |

The Ethereum candidate adds two queries to the RC0 root at the same 24-bit
query proof of work. The only changes to the serialized key are the query
count and the FRI seed. The eight-slot reference key is unchanged.

Run `cargo test --release --locked -p seal-agg --lib production_recursion_layer_budgets -- --ignored --nocapture`
from the Rust workspace to reconstruct both trees and compare the serialized
keys byte for byte. Each must meet the 100-bit threshold. The chain
activation requires the corresponding immutable verifier addresses and
matching relayer keys.

The batch fixture command can also verify either key using seeded client
proofs. From the Rust workspace, run
`cargo run --release --locked -p seal-stark-cli -- batch-fixture-transact --slots N --chain-id 31337 --pool 0x00000000000000000000000000000000000b4704 --threads 1 --key PINNED_KEY --out DIR`
once for each capacity, with a separate output directory for each. Pass the
corresponding committed key. The command verifies the batch and checks the
emitted key against that file. The fixture JSON excludes runtime measurements. Each
run writes the full proof and its statement to `root.calldata` and
`batch.json`. The sixteen-slot run also writes `root.prefix`, `root.inputs`,
`root.fri`, and the 32-byte `root.digest` for the split-path fixture.

The batch client opens up to 132 leaf positions and the independent-salt
guessing bound is 132·t/p^5 (less than t·2^-147). The Lean algebraic simulator
covers all 22 queries with at least 485 free randomizer coefficients.
End-to-end Fiat–Shamir extraction, recursive composition and adaptive
transcript simulation remain separate obligations.

## 9. Premises

* **P1 (proximity gaps).** [DKT26] Theorem 5.12 with Lemma 5.3, as stated in ArkLib. Without
  it (BCHKS25 Theorem 4.2's count), the direct proofs give 103.22 and 102.49 bits.
  The 20-query P100 transact profile gives 102.72 and the 22-query batch client gives
  105.98. These round bounds still exceed 100 bits. The recursive layers and root
  use P1 throughout the whole-tree estimate.
* **P2 (random oracles).** keccak256 and Poseidon1-16 as random oracles in the BCS transform
  (§6); their collision resistance (128 and about 124 bits).
* **P3 (FRI with roll-ins).** The same-challenge roll-in and the settlement root
  round bounds are formalized in §4.4 using ArkLib. Their application to the
  recursive proof requires identifying the committed lower-height reduced
  openings and matching the queries and transcript at every layer.
* **P4 (DEEP-ALI and LogUp).** The DEEP-ALI reduction of [ethSTARK] Theorem 4 with one joint
  list (§4.2), the lifting of §4.8 and the refinement of each generated bus's
  constraints and signed multiplicities to the checked LogUp argument (§4.7).
* **P5 (shapes).** The client shapes come from the code (§2). Both intermediate
  towers are rebuilt and linked to their committed root keys (§8.3).
