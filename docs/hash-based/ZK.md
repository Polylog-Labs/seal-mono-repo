# Zero knowledge of the client proofs

> The [BLAKE3 experiment](BLAKE3.md) changes trace dimensions, query counts and the batch hash. The tables below give its arithmetic. The linked formal artifacts for the previous version do not certify this branch.

This document argues that the proofs a wallet makes are zero-knowledge. It is written for an
outside reviewer. It states what is randomised, which published result the argument rests
on, where the implementation differs from that result's protocol, and how each condition
holds at our parameters. `docs/hash-based/SPEC.md` §0.6, §0.7, §2.2, §6.2, §7.4, §A.1 and §A.8 are the
normative context; this file is linked from §0.7.

**Scope.** The client proofs are the only proofs that see a witness (SPEC §0.7):

| Proof | AIR | Rows N | Profile | Hash of MMCS and transcript |
|---|---|---|---|---|
| Direct transact | `TransactAir<2, 3>`, 411 columns | 8192 | P100T | keccak256 |
| Direct consolidation | `ConsolidateAir<8, 1>`, 418 columns | 16384 | P100T | keccak256 |
| Batch client proof | `TransactAir<2, 3>` | 8192 | `P100_BATCH.inner` | BLAKE3 |

The aggregation layers are not ZK (§8, `OPEN_QUESTIONS.md` Q3).

**Release claim under review.** The target is a simulator for the complete client proof from
public values alone. Lean verifies the joint distribution of trace, quotient and randomizer openings with the full initial FRI polynomial at a fixed good
out-of-domain point. A good batching challenge may depend on earlier openings, and row
selection may depend on the polynomial (§5). Lifting this result to the serialized proof requires the
commitment, transcript and implementation arguments in §7–§9. The proposed argument is:
1. The underlying interactive oracle proof (DEEP-ALI with batched FRI, as Plonky3
   `p3-uni-stark` with `HidingFriPcs` runs it) is honest-verifier zero-knowledge. It is
   perfect except on verifier coins of probability at most about 2^-123 (§5, §6).
2. Salted Merkle commitments (BCS transform) lift this to zero knowledge of the
   non-interactive proof against an adversary making t_q hash queries. With 5 salt elements
   per leaf (`OPEN_QUESTIONS.md` Q13, decided), the targeted guessing term is at most t_q · 2^-147 for up to
   132 designated hidden salts in the independent reference game. The generic bound quoted in §7
   gives t_q · 2^-125.4 for consolidation under its stated hypotheses.
3. Masks and salts are ChaCha12 (`StdRng`) output seeded from the operating system, so the
   statement is computational in the PRG.

Every parameter condition holds with a wide margin (§6). The premises left are named in §9.

## 1. The published result

**[HK24]** U. Haböck and A. Kindi, *A note on adding zero-knowledge to STARKs*, IACR ePrint
2024/1037. It treats DEEP-ALI over a small base field F with a
degree-e extension G, with FRI as the polynomial commitment, and three randomisations:
* the witness: ŵ_i = w_i + v_H · r_i, with r_i ∈ F[X] uniform of degree < (β − 1)|H|;
* the quotient: split into segments q_j, each masked by uniform t_j ∈ G[X] of degree < d_t,
  with the masks cancelling in the recombination;
* the batched FRI polynomial: a uniform mask polynomial R ∈ G[X] of degree < β|H| − 1 is
  committed and added to the DEEP combination.

**Theorem 7 of [HK24]:** under the conditions below, the protocol is *perfect honest-verifier
zero-knowledge*:
* Eq. (13): (β − 1)·|H| ≥ 2·(e + n_FRI), with n_FRI the number of FRI queries. That is two
  out-of-domain points (z and g·z) of e base-field coordinates each, and two trace points
  per query (x and g·x, through the quotient).
* Eq. (12): 1 + n_FRI ≤ d_t.
* D ∩ H = ∅ for the evaluation domain D.

**Provenance of these numbers.** The ePrint server refused automated downloads from the
machine this was written on (HTTP 403). The theorem and equation numbers, and the two
inequalities, are taken from their restatement in [ADK26] §4.2.2, §4.2.3 and §4.4.1, which is
co-authored by one of HK24's authors. A reviewer should confirm them against HK24 itself;
the argument in §5 does not depend on them, because it re-derives each condition for the
construction as implemented.

**Lifting to a non-interactive proof.** The BCS transform [BCS16] with salted Merkle leaves
preserves zero knowledge in the random-oracle model.
* [ADK26] Corollary 1 (from Chiesa–Fenzi [CF24] and their Theorem 5): if the IOP is
  public-coin and HVZK with error ε_IOP, then BCS[IOP] is ZK in the ROM against an adversary
  with t_q oracle queries and t_P proofs, with error t_P·(t_q/2^s + ε_MT + ε_IOP). Here s is
  the salt length in bits and ε_MT the hiding error of the salted Merkle tree.
* [ADK26] App. D.0.4 bounds ε_MT ≤ 2·q·l·t_q/2^s, citing [CY24] Remark 18.6.9, under s ≤ 2λ
  for a λ-bit oracle output.

**References.**
* [BCS16] E. Ben-Sasson, A. Chiesa, N. Spooner, *Interactive Oracle Proofs*, TCC 2016-B
  (ePrint 2016/116).
* [CY24] A. Chiesa, E. Yogev, *Building Cryptographic Proofs from Hash Functions*, 2024.
* [CF24] A. Chiesa, G. Fenzi, *zkSNARKs in the ROM with unconditional UC-security*, TCC 2024.
* [ADK26] S. Atapoor, C. Delpech de Saint Guilhem, A. Kindi, *STARK-Based Signatures from the
  RPO Permutation*, IACR Communications in Cryptology 3(2), 2026.

## 2. What is randomised (the code)

Pinned sources: `p3-fri` `=0.9.0-rc.2` (`src/hiding_pcs.rs`), `p3-merkle-tree`
`=0.9.0-rc.2` (`src/hiding_mmcs.rs`), `p3-uni-stark` `=0.9.0-rc.2` (`src/prover.rs`,
`src/verifier.rs`). Our configuration is `seal_core::config` (direct proofs) and
`seal_agg::cfg::InnerCfg` (batch client proofs).

Notation:
* D = 5, the extension degree (`EXT_DEGREE`; `X^5 = 1 − X^2`, a prime degree);
* r = 5, the random codewords (`NUM_RANDOM_CODEWORDS`);
* s = 5, the salt elements per leaf (`SALT`);
* N, the trace rows; q, the queries; b, the log blowup.

H is the trace domain (the subgroup of order N, generator g). H' ⊃ H is the subgroup of
order 2N. The LDE domain is the coset 𝔻 = γ·⟨ω_{2N·2^b}⟩ with γ the field generator, so
𝔻 ∩ H = ∅.

1. **Trace extension** (`HidingFriPcs::commit`). Each trace column is given N fresh uniform
   values, interleaved with its N trace values, and the result is interpolated over H'. So
   each committed column is T' = T + Z_H·ρ, with T the column's interpolant over H and ρ ∈
   F[X] uniform of degree < N. T' agrees with the trace on H and has degree < 2N.
   `TraceRows.interpolate_trace` proves this identity from the even witness rows and odd
   samples on each profile's actual doubled subgroup. `TraceRows.simulate_samples` proves the
   joint adaptive view directly on arrays of ideal field samples for those rows, the free
   quotient coefficients and the randomizer evaluations. The batch PCS regression recovers the
   committed matrix and checks the data and extra codeword lanes against its raw draws.
2. **Random codewords.** The same call appends r = 5 uniform columns of degree < 2N to the
   trace matrix. Every committed matrix carries them: the quotient chunks get r columns too
   (below), and the randomizer matrix has D + r. Their values at the out-of-domain point are
   split off and sent separately in the proof (`opening_proof.0`). They are independent of
   the witness. Plonky3 requires r ≥ D (`InsufficientRandomCodewords`), and we have r = D.
   The algebraic simulation holds these columns fixed across both views. This retains
   their reuse at multiple opening points and the quotient-mask correlations below.
3. **Quotient chunks** (`get_quotient_ldes`, called by `commit_quotient`). The quotient Q is
   split over 8 chunk domains H_0..H_7, cosets of order N that partition the quotient
   domain. Each chunk is q̂_i = q_i + v_{H_i}·t_i, column by column (D base columns plus r
   random ones). The t_i ∈ F[X] are uniform of degree < N for i < 7, and t_7 is fixed by
   Σ_i c_i·t_i = 0. The verifier recombines Q(ζ) = Σ_i zp_i(ζ)·q̂_i(ζ) with the Lagrange
   weights zp_i = Π_{j≠i} v_{H_j}/v_{H_j}(first point of H_i) (`recompose_quotient_from_chunks`).
   Because Σ_i zp_i·v_{H_i}·t_i = v_K·Σ_i c_i·t_i = 0 identically, the masks cancel there
   (the construction of [HK24] §4.2 with Lagrange selectors).
   `QuotientMask.normalizer_at_shift` derives the constants computed from the other
   cosets' vanishing polynomials. `last_coeff` checks the last mask's coefficient
   formula, and `buffer_mask` checks the signed low and high coefficient updates
   on the generator-shifted LDE. The batch PCS regression replays the field draws,
   evaluates the expected mask independently for each of the five data coordinates
   of every chunk, and recombines the eight chunks at in-coset and off-coset positions.
4. **Randomizer** (`get_opt_randomization_poly_commitment`). A matrix of D + r = 10 uniform
   columns over H' (degree < 2N) is committed in its own round. It is opened at ζ like
   every committed polynomial, so it enters the FRI batch combination as
   Σ_j α^{k+j}·(R_j(X) − R_j(ζ))/(X − ζ), with consecutive powers of the batching
   challenge α. The batch PCS regression recovers all ten columns on the doubled
   subgroup and compares each row with the original field draws.
5. **Salts** (`MerkleTreeHidingMmcs`). Every row of every committed matrix gets s = 5
   uniform base elements, and the leaf hashes `row ‖ salt` matrix by matrix. This covers
   the three input trees (randomizer, trace, quotient: 8 chunk matrices, so 8 salts per
   leaf) and every FRI commit-phase tree (the challenge MMCS is `ExtensionMmcs` over the
   same hiding MMCS). The proof carries the salts of the opened rows.
   * Direct leaf: keccak256(row ‖ salt) as LE u32 words. Node: keccak256(l ‖ r), 32 bytes.
   * Batch leaf: a Poseidon1 sponge over row ‖ salt, giving an 8-element digest.
6. **Randomness source.** `Profile::config` and `InnerCfg::new_os` build the mask generator
   and the salt generator as two `StdRng` (ChaCha12, `rand 0.10.4`) from `rand::make_rng`,
   which draws seeds from the system-backed thread RNG when the `thread_rng` feature is
   enabled, or directly from `SysRng` otherwise. The browser entropy source is
   `crypto.getRandomValues` (SPEC §7.4).
   * A fresh prover forks two 256-bit seeds from the mask generator, first
     for the trace, then for the quotient. The randomizer uses the continuing
     parent stream. Cloning the input MMCS for the FRI MMCS consumes a seed
     from the salt generator. Input trees use the parent and FRI trees use
     that child. Batch `InnerCfg` clones share the underlying configuration
     through an `Arc`. The release CLI and browser feature graphs both omit
     `rand/thread_rng`, so each root seed comes directly from `SysRng`.
   * Seeded generators exist only in tests, in the fixture commands, and on verification-only
     lines that never draw (`scripts/hash-based/audit.sh` §2 and §2b).

**From generator words to the ideal field samples.** For one fresh client
configuration, `ProverCoins.prover_advantage` bounds a joint observer's
advantage on fixed finite prefixes by the sum of five VCVio single-stream
PRG advantages. The reductions account for the child seeds and the words
used directly from both parents. They assume two independent uniform
256-bit root seeds and PRG security of ChaCha12 at the required output lengths.

Plonky3 takes the high 31 bits of each fresh u32, retries when that value
is at least p, and interprets an accepted value as a Montgomery residue.
`ProverSampling.words_uniform` proves that any ordered tuple of field
elements obtained from independent uniform words has probability p^-k,
where k is the tuple length. The trace, quotient and randomizer regressions
replay those raw words against committed values. A separate MMCS test
replays the parent and FRI salt streams across consecutive commitments.
For k required elements, `outputs_count` gives every successful tuple the
same number of preimages under a finite word budget. With 24k words,
`exhaustion` bounds the chance of running short by k / 2^168. This budget
is used only in the proof. The implementation retries until it succeeds.
The Rust profile test counts 110,869,632 field draws for direct transact,
221,853,312 for direct consolidation and 57,691,712 for a batch client.
Each total is below 2^28, giving a joint ideal-prefix exhaustion bound of
2^-140 per proof after adding the five tape bounds. For an observer that
can be run on these prefixes, `ProverCoins.uncapped_bound` brackets its
decision by returning false or true when a prefix runs out. The comparison
then adds the ideal exhaustion term to the larger of the two finite-prefix
PRG advantages. The simulator still
needs to account for the commitments and challenges observed in the same
execution.

## 3. What the verifier sees

The [direct P100T withdrawal inventory](../../formal-verification/hash-based/evidence/WITHDRAW_TRANSCRIPT.md)
maps the checked fixture's 79,456 proof bytes to verifier reads and the
simulation premises for each range. The 76 public words are carried
separately. The inventory identifies trace-root generation as the first
open step in the joint simulation.

Per proof, in the order of the transcript:
* the public values (§2.2: 76; §6.2: 93);
* the commitments of the trace, the quotient chunks and the randomizer;
* the openings at ζ, all in the extension: the randomizer (10), the trace at ζ and at g·ζ
  (2 × (w + 5)), and the 8 chunks (8 × 10). That is 514 values for transact (SPEC §0.8);
* the FRI commitments and the final polynomial (one extension element);
* the query proof-of-work witness;
* per query:
  * one row of each input tree (randomizer, trace, quotient), each with its salts;
  * for each FRI round, the coset row of the folded polynomial: arity − 1 sibling values and
    one salt;
* the Merkle siblings of all opened rows.

So each input tree reveals one row per query. The DEEP combination f_0 is revealed at the 8
points of one coset per query, and each later folded polynomial likewise.

## 4. Where the implementation differs from [HK24]'s protocol

1. The witness and quotient masks are per base column, and the randomizer is D + r base
   columns rather than one polynomial over the extension. The randomizer is opened at ζ, so
   the verifier also learns each R_j(ζ). [HK24] adds R directly and never opens it.
2. Quotient masking uses Lagrange selectors over the chunk domains instead of the X^ℓ chain;
   the cancellation identity is the same.
3. FRI folds with arity 8, and each input tree is opened at one row per query. The second
   trace point per query (g·x) enters only through the quotient value at x.
4. Each committed matrix carries r = 5 extra random columns.

So [HK24] Theorem 7 is not applied verbatim. §5 re-derives each condition for the
construction above.

## 5. The argument

Fix any statement and any two witnesses for it. The simulator S gets only the public values,
and samples every verifier challenge as the honest verifier would. Write V for the verifier's
view in the IOP; Merkle leaves are handled in §7.

**L1. Frobenius.** The coordinates of a value at an extension point are F-linear functionals.
* For p ∈ F[X], p(σ^k ζ) = σ^k(p(ζ)), where σ is the Frobenius. So the value at ζ fixes the
  values at all conjugates of ζ; it is D functionals, the residue of p modulo the minimal
  polynomial m_ζ.
* For ζ outside the base field, ζ and g·ζ are never conjugate: g·η = σ^k(η) with k ≠ 0 would give
  g = σ^k(η)/η, whose norm is 1, while N(g) = g^5 ≠ 1 because g has order N = 2^13 or 2^14.

So m_ζ and m_{gζ} are coprime whenever ζ ∉ F.

**L2. Trace.** Everything V reveals about a trace column T' is a public function of:
* T'(ζ) and T'(gζ), which are 2D functionals;
* T'(x_k) for the q query points x_k ∈ 𝔻, from the trace rows;
* T'(g·x_k), which enters through Q(x_k) (L3);
* the FRI values, which the randomizer masks (L4).

These are at most 2D + 2q F-linear functionals of ρ (as residues modulo
M = m_ζ·m_{gζ}·Π(X − x_k)(X − g x_k), deduplicated). M is coprime to Z_H: its roots are
outside H, and ζ ∉ H is enforced by the verifier (`OodPointInDomain`, SPEC §0.9 code 5).
So when deg M ≤ N, the map ρ ↦ Z_H·ρ mod M is onto, and the revealed values are uniform and
independent of the witness. S samples them uniformly.

**Condition C1:** 2D + 2q ≤ N. This is [HK24] Eq. (13) with e = D, β − 1 = 1.

**L3. Quotient chunks.** The prover flattens the extension quotient into five
base-field coordinate polynomials before committing its eight chunks. At a base-field
query, the five coordinates of Q(x) determine all five recombined data columns.
At ζ, the opened value of each base polynomial is itself an extension element.
The simulator needs Q at *all conjugates* of ζ as well. It evaluates the same public
AIR at each conjugate, keeping the constraint challenge fixed. L1 supplies the
current and next trace values there from the simulated openings at ζ and gζ.

Let S contain this orbit and the distinct base-field queries. The observation polynomial
M over F splits over G as the product of X − y for y ∈ S. Interpolate the computed
quotient values on S over G, and split its coefficients in the commitment basis.
The simulator can use each coordinate polynomial as the input to all eight chunks,
then run the quotient masking formula with fresh masks. The selectors sum to one,
so these inputs recompose to the required values on S.

`QuotientDomain.matchesAIR` supplies the quotient identity on S from checks
on finite domains. For each masked trace, the folded numerator must vanish
on all N trace rows and have degree below 9N. Each unmasked coordinate
interpolant must have degree below N and give the corresponding coordinate
of the divided numerator on its N quotient rows. Chunk i takes exponents
congruent to i modulo eight in the shifted 8N-point domain. With these inputs,
Lean derives a polynomial identity on the whole extension field. The seven
free chunk masks and dependent eighth mask preserve it exactly. The trace
vanishing polynomial is nonzero at every point of S, including the conjugates.
A refinement of the implemented AIR evaluation, degree and interpolation
routines to these row conditions remains open.

`SealStark.OpeningSimulator.simulates` gives a bijection on the complete set of
trace and quotient **data** masks. It preserves all their opened residues at once,
including queries inside a chunk coset. It assumes the AIR quotient identity
on S, the stated observation moduli, and independent uniform masks. In particular,
the coset vanishing polynomial may vanish at a query point; inversion of that
value is unnecessary.

At a fixed ζ outside the base field, `AdaptiveData.simulates` lets the verifier
choose its rows from the early current-trace, next-trace and quotient openings.
The simulator first interpolates on the conjugacy orbit alone. It later extends
that interpolation to the selected rows using the same random tape.
`AdaptiveData.stable_ood` proves that the extension preserves all earlier
openings. A single permutation of the uniform mask tapes matches the joint
distribution, including repeated queries. For both direct keys,
`QueryDomain.reverses_draw` checks the parsed Solidity bit reversal and
`QueryDomain.direct_data` covers the corresponding trace and quotient evaluations
for all seventeen words. `PowerTables.point_eq` checks the corresponding field
point using the actual big-endian power tables in both generated data contracts.
The next result includes the initial FRI polynomial in the information available
when selecting rows.

**Condition C2:** D + q ≤ N. This is [HK24] Eq. (12) counted in base-field functionals.

**L4. FRI.** The DEEP combination f_0 has degree < 2N − 1. Write R_j = A_j + V_R·B_j with
V_R = m_ζ·Π(X − x_k): A_j is fixed by the revealed R_j(ζ), R_j(x_k), and B_j ∈ F[X] is uniform
of degree < 2N − D − q, where q counts distinct base-field queries in L4.
`ClientOpenings.splitProfileSamples` and `RandomizerOpenings.fibre` prove both the row-sampling
bijection and this conditional distribution for independent uniform samples.
* The randomizer's term in f_0 is then fixed + W·B, with W = (m_ζ/(X − ζ))·Π(X − x_k) and
  B = Σ_j α^{k+j}·B_j.
* If α ∉ F, five consecutive powers of α span the extension over F (the degree 5 is prime),
  so B is uniform in G[X] of degree < 2N − D − q.
  `SealStark.Randomizer.mixPolynomial` proves this mixing step for the deployed
  quintic. Its bijection maps the five independent base-polynomial residuals
  to one extension polynomial, coefficient by coefficient, for any starting
  power k.
* The roots of W are the x_k and the four conjugates σ^k(ζ), k = 1..4. At the x_k, f_0 is the
  value the verifier computes from the opened rows. At σ^k(ζ), f_0 is a public function of
  the openings at ζ and g·ζ by L1. The relevant difference quotients are defined there,
  because σ^k(ζ) ≠ g·ζ by L1.

So f_0 is uniform on the affine set {f : deg f < 2N − 1, f(x_k) = a_k, f(σ^k ζ) = b_k}, of
dimension 2N − 1 − q − (D − 1), which equals the dimension of B. S samples f_0 from that set
and applies the FRI computation with fixed coins. `FriSimulator.viewGivenOpenings` proves
equality of the resulting distributions for any fixed function of f_0. This includes
folded evaluations and the final polynomial for fixed folding challenges. In the actual
protocol those challenges and the query positions depend on salted commitments.

At fixed ζ, α outside the base field, `AdaptiveFri.simulates` couples the joint
early and late views. The early view includes all data openings at ζ and the
next-trace rotation, the five randomizer openings at ζ, and the whole f_0.
Any function of this view may select the query rows. On the resulting rows,
the same coupling preserves the trace, chunk and randomizer openings.
`AdaptiveFri.extensions` constructs the public interpolation correction before
any witness is supplied. The simulation uses independent uniform polynomial
tapes and holds the extra codeword columns fixed. `ClientFriWord.public_bounded`
checks the public interpolation degree budget for each permitted row set. Honest
trace and chunk degrees below N and the AIR quotient identity remain premises.
`AdaptiveFri.adaptive_batch` also lets any public function of the preceding OOD
openings select a good PCS batching challenge α. The row selector may use both
that α and f_0. `QueryDomain.direct_fri_row` recovers every data and randomizer
evaluation at the seventeen bit-reversed positions for each direct profile.

This gives an algebraic coupling. The full transcript still needs a joint
simulation of the salted input commitments and oracle history from which ζ and
α are sampled, a refinement of the implemented polynomial and FRI operations,
and a reduction from seeded coins to the independent tapes used here. The
existence of a tape permutation alone gives no running-time bound for a simulator.

For a direct challenge starting at a fresh non-32-byte hash input,
`KeccakChallenge.base_field` bounds the probability of landing in the embedded
base field by 1/p^4 + 2^-126 + (2c+1)/2^256 in the classical random-oracle
model. Here c counts prior 32-byte hash inputs. This accounts for rejection
sampling and chained refills in one draw. A joint simulation must establish
freshness at the actual challenge sites and account for the salted commitments.

**Condition C3:** q + D < 2N, and α ∉ F.

**L5. The rest.**
* The random-codeword columns are uniform and independent of the witness, so S samples them.
* The proof-of-work witness is a function of the public transcript, so S grinds it
  (2^24 work at P100T) or programs the oracle.
* The commitments are handled by §7.

**Exceptional coins.** L1–L4 use five independent base-field coordinates at ζ and
five consecutive powers spanning the extension at α. Charge the cases ζ ∈ F and
α ∈ F to the simulator error. This includes ζ = 0 (where ζ = g·ζ) and every
ζ in the trace and evaluation domains. Under uniform extension challenges, the
union has probability at most 2p/p^5 = 2/p^4, about 2^-122.95. This upper
bound applies even if some exceptional challenges admit a separate simulation.

## 6. The conditions at our parameters

| | Transact P100T | Consolidation P100T | Batch transact P100 |
|---|---|---|---|
| N (trace rows) | 8192 | 16384 | 8192 |
| q (queries) | 24 | 24 | 34 |
| log blowup b | 7 | 7 | 6 |
| LDE height | 2^21 | 2^22 | 2^20 |
| FRI arities | 8, 8, 8, 8, 4 | 8, 8, 8, 8, 8 | 8, 8, 8, 8, 4 |
| Rows opened per query | 3 input + 5 FRI | 3 input + 5 FRI | 3 input + 5 FRI |
| C1, 2D + 2q ≤ N | 58 ≤ 8192 | 58 ≤ 16384 | 78 ≤ 8192 |
| Plonky3's own trace budget 2(q + 2D) ≤ N | 68 ≤ 8192 | 68 ≤ 16384 | 88 ≤ 8192 |
| C2, D + q ≤ N | 29 ≤ 8192 | 29 ≤ 16384 | 39 ≤ 8192 |
| Plonky3's own chunk budget 2(q + D) ≤ N | 58 ≤ 8192 | 58 ≤ 16384 | 78 ≤ 8192 |
| C3, q + D < 2N | 29 < 16384 | 29 < 32768 | 39 < 16384 |
| Minimum residual dimension at maximum distinct queries, 2N − D − q | 16355 | 32739 | 16345 |
| Salt entropy 5·log₂ p | 154.94 bits | 154.94 bits | 154.94 bits |
| Digest | keccak256, 256 bits | keccak256, 256 bits | BLAKE3, 256 bits |

Plonky3 checks its own budget `N ≥ 2·(q + D·points)` at commit, open and verify
(`HidingBudgetExceeded`), counting each opening point twice. It is stricter than C1 and C2,
and every proof here passes it.

**Other conditions.**
* *Extension degree:* D = 5 is prime, so C3's α ∉ F is the only spanning condition, and
  r = 5 ≥ D meets Plonky3's random-codeword requirement.
* *Out-of-domain sampling:* ζ is drawn from the 155-bit extension after the trace, quotient
  and randomizer commitments. The verifier rejects ζ ∈ H, and on the good event ζ, g·ζ are never conjugate
  (L1).
* *Opened rows per query:* exactly one row per input tree. The FRI cosets are covered by L4.
* *Single use of masks:* `HidingFriPcs` panics if private prover data is opened twice, and
  every proof commits afresh.
* *Preprocessing:* neither AIR has preprocessed columns, and the periodic columns are public
  constants that are never committed.

**The tests pin these numbers.** The block below is parsed by
`seal_core::tests_zk::doc_parameters_match_the_live_configuration`. That test proves a
transact and a consolidation proof with the live `Profile::config()` and checks:
* the number of random-codeword values per opening point;
* the randomizer's width;
* the salt length of every opened row (input and FRI);
* the number of quotient chunks and trace opening points;
* the rows and queries;
* conditions C1–C3 and Plonky3's budget.

`seal-agg`'s `tests/zk.rs` checks the same structure on a batch client proof made under
`InnerCfg::new_os`.

```zk-params
extension_degree = 5
random_codewords = 5
randomizer_columns = 10
salt_elements = 5
quotient_chunks = 8
trace_points = 2
transact_rows = 8192
consolidate_rows = 16384
P100T.log_blowup = 7
P100T.queries = 24
P100.log_blowup = 7
P100.queries = 27
batch_client_queries = 34
batch_client_log_blowup = 6
transact_draws = 110869632
consolidate_draws = 221853312
batch_client_draws = 57691712
```

## 7. Commitments: hiding of the salted Merkle trees

An unopened row reaches the verifier only as a leaf digest on some authentication path,
H(row ‖ salt), with a fresh uniform salt of 5 elements (154.94 bits). The condition s ≤ 2λ
holds: 155 ≤ 512 for keccak, and 155 ≤ 512 for the BLAKE3 digest.

**Targeted salt guesses.** In a reference interaction independent of the hidden salts,
fix the other coins, oracle table and initial state. Suppose the real interaction can
first differ only on an exact preimage of one of L designated hidden leaves. Each
query guesses at most one five-residue suffix and the reference path contains at most
t_q distinct guesses. For independent uniform salts, the probability of any difference
is at most t_q·L/p^5. `SealStark.SaltQueries.direct_leaf_count` proves the finite count
for adaptive byte queries, including Montgomery encoding and little-endian order.
Each target row prefix may depend on the other data in the leaf.

For L ≤ 120 the term is at most t_q·2^-148. The direct proofs open at most 102
(transact) or 119 (consolidate) leaf positions. A batch client opens at most 132 and
its term is at most t_q·2^-147.
The table charges all leaf positions in the direct verifier profiles, including
FRI leaves. Here t counts
adaptive byte queries in a reference interaction independent of the hidden salts.
The repeat term charges any equal pair of final five-residue salts among the
leaves, even when their full inputs differ.

| Direct client | Input tree log heights | FRI tree log heights | Total leaves | Guessing term | Salt-repeat term |
|---|---|---|---:|---:|---:|
| Transact | 3 × 19 | 16, 13, 10 | 1,647,616 | ≤ t·2^-134 | ≤ 2^-114 |
| Consolidate | 3 × 20 | 17, 14, 11, 10 | 3,296,256 | ≤ t·2^-133 | ≤ 2^-112 |

**Commitment sampling.** For distinct leaf inputs absent from
the prior cache, `SealStark.LeafCache.fresh_root` equates two executions of
VCVio's classical random oracle. One hashes the serialized leaves and computes
the binary root. The other samples the leaf digests independently, computes the
root, and records the selected leaf answers in the shared cache before the
continuation runs. Both return the same distribution of subsequent observations
and final cache. Internal nodes hash 64 bytes. The generated direct profiles
use different lengths for every salted leaf, so node hashing can precede
installation of the leaf answers. The build checks the generated input sizes
and FRI path schedules.

For k independent new salts and a fixed set of C previously queried byte
strings, `LeafOracle.preparation_failure` bounds the probability of duplicate
leaf inputs or a prior query to one of them by (k·(k−1)/2 + k·C)/p^5.
It uses ArkLib's birthday inequality and the injectivity of the serialized
salt suffix.

`LeafDisclosure.fixed_disclosure` combines these results for a fixed set of
public opening bytes. Its reference computes roots and authentication siblings
from the sampled labels and keeps oracle entries for the disclosed leaves.
Its comparison game programs every leaf and hashes the serialized inputs.
For k hidden positions, v disclosed positions and t adaptive queries, the
probability of different observations is at most
(k·(k−1)/2 + k·(v+t))/p^5. When k+v fits the profile, the sum of the last two
columns bounds this probability. The base oracle, labels, public bytes and observer
coins are fixed independently of the hidden salts. For adaptive disclosure,
`SelectedOpenings.selected_count` permits u shared-oracle queries before the
observer chooses its rows and t more after the selected bytes are revealed.
With k total positions the per-experiment bound is (k·(k−1)/2 + k·(u+t))/p^5.
`QueryPositions.direct_budget` specializes this to seventeen draws, their
input rows and the right-shifted coset rows at each FRI layer. The bounds are
2^-114 + (u+t)·2^-134 for transact and 2^-112 + (u+t)·2^-133 for
consolidation. Comparing two databases with the same reference disclosures
costs up to twice the per-experiment bound. These counts assume independent
salts and labels, with each serialized row prefix depending at most on its own
salt once the auxiliary data are fixed. Establishing those conditions across
successive Fiat–Shamir commitments, jointly simulating FRI data, and replacing
the ideal coins with ChaCha12 remain obligations for full client zero knowledge. The byte and tree results
in this section apply to the Keccak clients.

**Generic bound** ([ADK26] App. D.0.4 with [CY24] Remark 18.6.9): ε_MT ≤ 2·q·l·t_q/2^s.
Take q = Q_o leaves opened and l the total number of leaves:

| | Q_o | l | 2·Q_o·l | Bound |
|---|---|---|---|---|
| Transact | 102 | 3·2^19 + 2^16 + 2^13 + 2^10 ≈ 2^20.65 | 2^28.3 | t_q·2^-126.6 |
| Consolidation | 119 | ≈ 2^21.65 | 2^29.5 | t_q·2^-125.4 |
| Batch client | 132 | ≈ 2^19.65 | 2^27.7 | t_q·2^-127.2 |

This bound is loose: it charges every leaf as a guessing target. With 4 salt elements it gave
t_q·2^-95.7, 2^-94.5 and 2^-96.4, below the 100 bits that the soundness side targets; the owner
decided on a fifth element (`OPEN_QUESTIONS.md` Q13), which puts every client
proof above 125 bits under this bound.

## 8. The aggregation layers (`OPEN_QUESTIONS.md` Q3)

The aggregation tree verifies B client proofs, with B = 8 or 16 for the settlement keys. Its layers
use the non-hiding `TwoAdicFriPcs` (SPEC §A.3, §A.8). They are not zero-knowledge, and this
is accepted (Q3).

**Composition argument.** Fix one batch with statements x_1..x_B. Take two witness tuples
(w_i) and (w'_i) for them.
1. **Post-processing.** The aggregator's output Π = Agg(π_1..π_B, x_1..x_B; ρ_agg) is computed
   by a public algorithm. Its inputs are the client proofs, the public statements (the
   padding proof is the aggregator's own, SPEC §A.2) and its own coins. So the chain's view
   (Π, the slot public values) is an efficient function of the client proofs and public
   data.
2. **Client ZK.** Suppose the simulator replaces any one real client proof in the
   presence of the other proofs and the shared oracle with distinguishing advantage
   at most ε_client. Replacing one proof at a time bounds the distance from a real
   tuple to its simulated tuple by B·ε_client. For two real witness tuples with the
   same public statements, going via this simulator gives at most 2B·ε_client.
3. Applying Agg to both tuples cannot increase their distance. So the batch proof reveals
   nothing about the witnesses beyond the public statements, against the chain and against
   anyone who sees the aggregator's inputs. The aggregator itself sees the client proofs,
   which is exactly what client ZK protects.
4. S_out(x) = Agg(S(x_1)..S(x_B)) is a simulator for the whole batch view. It runs the
   aggregator's oracle calls against the same programmed oracle.

**Premise.** The aggregation circuits evaluate the concrete Poseidon1 permutation of the client
transcripts. A random-oracle simulator cannot be "verified in a circuit". So step 2 is used in
its standard heuristic instantiation: the indistinguishability of client proofs holds for
the concrete hash. Every recursive STARK relies on the same step. It is named here rather
than proved. Q3's remaining question (whether a formal simulator for the outer transcripts is
required) stays open for review.

## 9. Premises and open items

* **Random oracle.** keccak256 (direct) and Poseidon1-16 (batch) model the random oracle,
  for both the Fiat–Shamir transcript and the Merkle leaves.
* **PRG.** ChaCha12 keyed with 256 bits from the operating system, for masks and salts.
  `getrandom` must be sound on the platform, including `crypto.getRandomValues` in browsers.
* **Plonky3's ZK mode is not audited** (SPEC §0.7). This document
  checks the pinned source as read, not an audit.
* **Implementation correspondence.** `ClientOpenings.dataOpenings` proves domain disjointness,
  budgets and observation coverage for these profiles. Verifier and prover refinement must
  still identify the AIR quotient at every observed point and match the serialized DEEP
  reductions and commitments to the model.
* **External review.** The adapted argument in §5 should be reviewed, and the [HK24] equation
  numbers confirmed against the paper (§1).
* **Side channels are out of scope:** timing, memory, and the proof size. The size varies
  with collisions among the public query indices only (SPEC §0.8).

## 10. What the public values reveal

Zero knowledge is relative to the statement. The public values (SPEC §2.2, §6.2) are, block
by block:

| Block | Computed as | Secrets that enter it |
|---|---|---|
| `root` | the tree root the prover chose | none: the same for every leaf it holds |
| `nf` (note) | compress(cm, out(TAG_NF ‖ sk ‖ idx_lo ‖ idx_hi ‖ scope)) | sk, blind (via cm), index |
| `nf` (dummy) | compress(rho, out(TAG_NF_DUMMY ‖ sk ‖ 0 ‖ 0 ‖ scope)) | sk, rho |
| `nf` (pending) | compress(cm, out(TAG_NF_PEND ‖ pendPre ‖ scope ‖ idx_lo ‖ idx_hi)) | the note's opening (known to sender and recipient by design, SPEC §1.7) |
| `cmOut` | compress(out(TAG_NOTE ‖ pre ‖ asset ‖ 0), shares) | pre, asset, shares (pre hides pk behind a 7-element blind) |
| `pubAsset`, `publicOut` | asset when `publicOut ≠ 0`, else 0; the shares leaving | none beyond the public withdrawal |
| `ctx`, `scope`, `refund` | keccak-derived limbs and one bit | none |

* A real nullifier and a dummy are the same function: compress(X, out(tag ‖ key ‖ two index
  lanes ‖ scope)). They differ only in the lane-0 tag and in X (cm or a fresh rho). Without
  sk both are outputs of the permutation on unknown inputs, so they cannot be told apart.
* No public value is a function of sk, a blinding, rho or a leaf index other than through
  these hashes.

The tests in `seal_core::tests_zk` check this:
* the block offsets against the tables of SPEC §2.2 and §6.2;
* changing any single secret changes only the blocks listed above, each to the specified
  hash of the changed input;
* no secret limb appears verbatim among the public values;
* real and dummy nullifiers have one shape and pass two-sample and uniformity tests limb by
  limb.

**Randomness tests.**
* `seal_core::tests_zk` proves one transact and one consolidation witness twice each under
  the live `Profile::config()`. The public values are equal; the trace, quotient and
  randomizer commitments all differ.
* `seal-agg`'s `tests/zk.rs` does the same for batch client proofs.
* `scripts/hash-based/test-wasm.sh` proves the transfer twice with the WASM build under Node. The
  nullifiers and the fixed outputs are equal; the three commitments differ.
* `scripts/hash-based/audit.sh` (§2, §2b) allows seeded generators and the constructors that take
  generators only in tests, the fixture commands and verification-only lines.
