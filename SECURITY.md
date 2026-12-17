# SealPool security

The [protocol specification](docs/hash-based/SPEC.md) defines the statement a proof must establish, its public values, and the contract checks that accompany verification. Review the [soundness analysis](docs/hash-based/SOUNDNESS.md) for the selected proof parameters and their assumptions.

The [Lean model](formal-verification/hash-based/README.md) documents its coverage and outstanding assumptions. The [zero-knowledge analysis](docs/hash-based/ZK.md) describes the hiding argument. Public deposits, payouts, settlement timing and network requests can still link activity. The [open questions](docs/hash-based/OPEN_QUESTIONS.md) record additional limitations.

The [recipient privacy review](releases/qualification/pq-encryption/release-review.md) describes the X-Wing payment memos and relay submissions. Confidentiality alone does not guarantee that an observer cannot identify the recipient. The selected relayer reads the submitted action. The hosted RFQ maker sees the requested positions and amount and the accepted taker leg. Assess the full envelopes, including the metadata visible on each route.

A deployment review must establish that the deployed pool, verifiers and configured adapters match the reviewed source. A local fork test exercises the binaries and configuration used for that run.

Use the [source comparison](scripts/release/README.md#compare-the-reviewed-source-with-a-release-candidate)
to inventory changes between the reviewed commit and the release candidate.
The release owner records the scope, exclusions and remaining risks.

## Reporting a vulnerability

Report issues privately to security@sealpool.app. See the [disclosure policy](https://sealpool.app/security-policy.txt) for scope and what to include.

The responder records the affected release, assesses the custody or privacy impact with a second maintainer, and agrees with the reporter on updates and disclosure timing. The incident lead coordinates urgent responses under the [incident runbook](docs/operations/INCIDENTS.md). Before enabling public deposits, the release owner verifies delivery to the primary and backup responders with a benign test report and records an acknowledgement date in the release evidence. The release owner also renews the hosted contact records before expiry.

## Hash-based circuit release review

This release adds the enabled-input commitment constraint to both direct circuits
and regenerates the direct verifiers, the direct proof fixtures and the browser prover.
The batch uses 22 client, 48 intermediate and 20 root queries, the root with a 24-bit
query proof of work, and its levels export Poseidon1 digests of their slots (SPEC §A.4).
Both settlement root keys and the batch fixtures are rebuilt for them. The deployed root
verifier (`RootVerifierTransact16P100`) changes in its query count (`NUM_QUERIES` 20, from
22), its query proof of work (`POW_BITS` 24, from 16) and its preprocessed commitment.

`seal-stark` keeps every allocation of at least 16 MiB in unlinked scratch files
([prover memory](vendor/PATCHES.md#prover-memory)). On a 16 GiB Apple M2 Pro at four
workers it regenerated both fixtures with peak process footprints of 0.72 GB (eight
slots) and 0.69 GB (sixteen).

The whitepaper's security goals cover authorization, single spending, conservation and
backing, payout integrity, direct exit, and hiding the spent leaf. The claims require
evidence for the KoalaBear AIRs, the two transcripts, and the deployed verifiers.
[White paper](docs/protocol/WHITEPAPER.tex)

| Goal                     | Evidence for the hash-based circuits                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Remaining release obligation                                                                                                                                                                                                             |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spend authorization      | For the modeled rows of either direct circuit, Lean binds an enabled input to the creator’s opening at its authenticated index. The spend key hashes to the recipient key for ordinary notes and pending claims, or to the refund key for pending refunds, unless the compared hash inputs collide. The input commitment gate excludes the zero sentinel for enabled inputs. A Merkle mismatch identifies distinct 16-lane inputs at the same height on the opened and snapshot paths. | Extract a satisfying trace from verifier acceptance, bind its hash calls to the reference permutation, and connect the decoded public refund bit and snapshot root to the pool.                                                          |
| Single spending          | For spends at the same index and scope across append-only snapshots, the modeled rows produce the same public nullifier for ordinary notes across transact and consolidation, and for pending claims and refunds in transact. The exceptions are collisions in the compared key, note, ownership or Merkle-path hashes. The pool model marks each nullifier once.                                                                                                                      | Extract the modeled rows from acceptance, refine the permutation, and bind the decoded root, public scope and nullifiers to the pool state transition.                                                                                   |
| Conservation and backing | For both direct schedules, the modeled range, accumulation, carry and commitment rows imply exact integer balance or exhibit a commitment or aligned Merkle-path collision. Lean proves the dense Poseidon1 equations determine the reference digest for every input. The symbolic compiler matches all 148 dense equations against both direct AIRs.                                                                                                                                  | Extract a valid trace from verifier acceptance, verify expression normalization and generated execution, connect the resulting balances to pool accounting.                                                                              |
| Faithful payouts         | The model proves payout binding under its extraction and context-binding premises.                                                                                                                                                                                                                                                                                                                                                                                                     | Refine public-value decoding and verifier acceptance to those premises for every settlement route.                                                                                                                                       |
| Direct exit              | The model includes a reachable withdrawal.                                                                                                                                                                                                                                                                                                                                                                                                                                             | Establish the general exit property under its chain, token and liquidity assumptions.                                                                                                                                                    |
| Hiding the spent leaf    | At a fixed out-of-domain point, the algebraic simulator matches trace, quotient and randomizer openings and the whole initial FRI polynomial. A good PCS batching challenge may depend on early openings, and all seventeen direct query draws may depend on the FRI polynomial. The theorem assumes the AIR quotient identity, honest degree bounds, independent ideal masks and fixed extra codeword columns.                                                                        | Refine the AIR and DEEP implementation to the model and simulate the joint distribution of salted commitments, openings and adaptive Fiat–Shamir challenges with the seeded PRG. Timing, amounts and network observations remain public. |

**Release assessment.** Circuit production sign-off remains open. For direct proofs,
the P100T figures in the soundness analysis bound individual interactive rounds under
its stated premises. The ArkLib specializations bound the opening-batching error by 2^-105 for both
direct circuits and the batch client under a uniform quintic challenge. For the
twenty-two-query batch client, Lean also bounds a single query-and-grinding attempt by
2^-111 given a fixed agreement set below threshold and independent uniform field draws.
For a fixed input and one uniform challenge, Lean bounds failure to lift
low-degree agreement through each scheduled client FRI fold by 2^-114. The
corresponding bound is 2^-111 per settlement root round, including a lower
word added under the same challenge. These results cover the field formulas
and the bit-reversed domains. Both root keys and all three client profiles
are checked against the Lean round parameters.

The candidate AIRs authenticate enabled commitments against the snapshot root
and constrain the commitment on each enabled input to be nonzero. This rejects
the eight-zero-limb empty leaf. The earlier backing model below the source
refinement still identifies a valid opening of that sentinel as an exception.
[Empty-leaf evidence](docs/hash-based/SOUNDNESS.md#6-1-empty-merkle-leaves-and-backing)

For both settlement root keys, Lean bounds the shared opening-batching error
across all six tables by 2^-102 for a uniform challenge and fixed opening
claims and words. If a candidate meets its table's agreement threshold and
the opening points avoid those coordinates, one degree-bounded polynomial
matches the column on the entire agreement set and takes every claimed value
for that column. The root-key tests count the 1,219 opening words from the
committed matrix layouts. A separate test decodes both sets of Solidity data
contracts and verifies the row addresses, opening points, group assignments
and heights against those keys.

For a fresh client proof under two independent uniform root seeds, a joint
observer on the mask and salt streams reduces to five single-stream ChaCha12
distinguishers. With ideal u32s the prover's rejection sampler returns
independent uniform KoalaBear values. For the three release profiles the
finite prefixes used in the reduction run short with probability at most
2^-142 in the ideal experiment. This term accounts only for sampling.
The computational assumption on ChaCha12 and the joint transcript simulation
are separate obligations. [Prover randomness](docs/hash-based/ZK.md#2-what-is-randomised-the-code)

For direct clients, Lean proves that a fresh Merkle commitment can sample the
leaf digests first, compute the root, then install the leaf answers in the
shared classical random oracle. Subsequent queries and the final cache retain
their joint distribution. In the leaf-programming experiment the observer can use
u oracle queries before selecting the seventeen draws and t further queries after
receiving its chosen rows. With independent salts, labels and base oracle, the
discrepancy probability is at most 2^-114 + (u+t)·2^-134 for transact and
2^-112 + (u+t)·2^-133 for consolidation. The model counts every potential leaf
and checks the bit-reversed physical indices for data openings. The algebraic
simulator also preserves data and randomizer evaluations on those rows after
the verifier sees the initial FRI polynomial. Lean derives the trace mask from the
original even witness rows and odd sampled rows. A Rust test checks this layout
against rows recovered from the batch client commitment. Full client privacy still needs
a joint simulation of the salted commitments, oracle history and openings with
the implemented masking and salt PRG, including the cost of simulation.

For the direct and settlement verifiers, the Keccak sampler model covers
rejection sampling and reuse of a 32-byte digest as the next hash input. For
one challenge starting at a fresh input of a different length, add at most
2^-126 + (2c+1)/2^256 to the uniform fold or direct batching bound, where c
counts prior 32-byte inputs. For a fixed agreement set below threshold, one
fresh grinding attempt succeeds with probability at most 2^-105 (direct) or
2^-102 (settlement), plus (2c+1)/2^256. For a family of L direct
candidate polynomials fixed before the trial, with each below the agreement
threshold, Lean bounds agreement with any one candidate at all seventeen
bit-reversed positions by L·2^-105 plus the same refill term, including the
grinding check. For Q fresh direct nonce inputs with no intervening oracle queries,
the corresponding bound is Q·L·2^-105 + Q·(2c + 2Q − 1)·2^-256. Each trial
may use the blocks from earlier trials to choose its word and candidate list.
For one fixed prefix and candidate family, the search may instead inspect the
entire refill table and repeat nonce queries. Lean bounds the probability that
any of Q nonce calls succeeds by Q·(L·2^-s + (2c+1)·2^-256), with s = 105
for direct verification and s = 102 for either settlement root. Deriving the
candidate family from verifier acceptance and handling adaptively chosen
transcript prefixes remain open.

Lean checks the Yul bodies of `ef_mul` and `ef_sqr` against multiplication
and squaring in CompPoly's KoalaBear quintic for all canonical packed inputs.
The build checks both routines and their constants in all six generated Solidity
sources. Lean also proves the extension reader produces canonical packed inputs
for both operations. For each direct and root transcript, equal decoded openings
in checked, physically present regions have identical twenty-byte encodings.
The build checks the two scan sites and their layout in all four verifiers.
For the direct verifiers, Lean also checks all 3,584 entries of the generated
root-power tables against CompPoly and proves that their big-endian lookups
return the DEEP evaluation point and the FRI inverse coset start. This assumes
the copied table bytes are preserved until each lookup.
Remaining obligations include the outer proof parser, field operands from other
producers, the other arithmetic routines, and compiled bytecode.

For both direct keys, Lean proves that conflicting bytes at the same tree
address and root in two accepted compressed opening bundles imply a hash
collision on the extracted paths. The fixture checker derives the challenges and query indices from public
values, calldata and the generated domain separators using VCVio's Keccak.
All four Rust fixtures replay through the last FRI evaluation and the end of
the sibling stream. The generated Yul frontier still needs a proof of
equivalence to the Lean model.

Lean connects the two direct AIR challenges for a fixed candidate family.
Outside explicit exceptional sets, passing the modeled out-of-domain check
forces every assertion on every trace row of that candidate to vanish. The
proof allows its quotient chunks to depend on the earlier constraint challenge.
It assumes the stated degree bounds and agreement between the candidate's
folded row values and the evaluator. The honest quotient proof now derives
the simulator's identity on all conjugates from trace satisfaction and
interpolation on the shifted quotient domain. All four direct fixtures
reproduce the constraint-stage quotient and its recorded folded AIR value.

The settlement statement model binds each submitted slot and column to its
position in the extracted statement, including when the packed route expands
padding after an active prefix. A disagreement with equal root digest limbs
yields two distinct Keccak preimages with the same digest. The sixteen-slot
fixture reproduces all sixteen limbs from its 1,216 public field values.
`StatementReexport.wrap_root` derives preservation of all sixteen ordered
digest limbs through W and R from the extracted Statement AIR rows and balanced
WitnessChecks interactions. It assumes that writer payloads at the selected
addresses come from the child verifier inputs and that reader counts stay
below the field characteristic. Rust tests compare the retained Statement AIR
selectors recovered from the committed PCS data with the child verifier
targets at both depths, using test proving parameters. The packed settlement
composition also assumes K exports the hash of the extracted ordered slots.

Both release roots contain 960,656 LogUp terms with a maximum payload width
of six. For a fixed list of up to 154 candidate traces and independent,
uniform quintic challenges, Lean bounds the probability of a denominator
pole or a false lookup balance on an unbalanced trace by 2^-124. The proof
covers packed fraction equations and the per-table terminal under their row
and selector hypotheses. For the two consecutive quintics from a fresh first
digest, the bound increases by 2^-136 + (3c+3)/2^256, where c bounds the
number of cached refill inputs. Both generated root verifiers use the checked
sampler bodies and call order. The batch-stark verifier checks the declared
query-weight height bound. Checking cross-table bus widths before recursive setup
and key construction is not yet part of the settlement path.
[Lookup proof and remaining assumptions](docs/hash-based/SOUNDNESS.md#4-7-logup-batch-layers)

For both settlement roots, Lean links the indices used for all 20 draws and
eight FRI rounds. The parsed Solidity bit reversal and the lower-height DEEP
mask select the exponent of the same row used by Merkle authentication. The
build checks the round and roll-in tables in both committed root data images.
In the compressed FRI suffix model, two accepted openings with different bytes
at the same address under the same root imply a hash collision. The same
conclusion holds for a difference in the parsed first-pass butterfly output
given a common inverse-domain input and common weights. The two 32-byte
loads use exactly five little-endian limbs each. Bytes past the end of the
hashed row cannot influence that output. Lean also checks the two sibling
copies around the 32-byte store and recovers the carried 20-byte value in
every slot. For a canonical initial DEEP value, decoding the generated
Montgomery representation recovers all five field coefficients. For both
root verifiers, the generated raw and packed butterfly routines compute
x + y + βu(x − y) in the quintic field when their ten weight words encode β
and their inverse-domain input is u. The proof bounds carries across all
85-bit lanes. Verifying the weights, inverse-domain inputs, and normalization
across the full in-place fold remains open.

For the 16-slot key, Lean's split and inline path models authenticate the same
claim heads and recover individual openings for every query. The input proof
walks all 24 levels and includes the five lower-height injections.
`RootSplit.split_authenticates` assumes that the evaluation prefix computed
the two heads with common transcript indices and passed the duplicate checks.
If a split cache hit used a different head, the theorem exhibits a Keccak
collision. The Lean fixture replays both sibling segments and their
concatenation. The Solidity test compares their heads to stage 6 and verifies the
recombined inline proof.

The recursive settlement theorems compose the modeled openings and extracted
client, pair, K, W and R statement rows with the pool's per-slot spend certificate.
The result covers both capacities and makes the hash collision alternatives
explicit. It assumes the common transcript queries, extraction of the local
equations from proof acceptance, and the opening of each registered snapshot
into notes with a precommitment, asset and share amount. The spend rows
supply an owner opening for each enabled input. An independently supplied
opening for the same note must authorize that spend or yield a collision
between the compared ownership blocks. An end-to-end claim also needs
the Fiat–Shamir knowledge reduction, refinement from generated Solidity and
the generated AIRs, and a link from the authenticated lower-height digests to
the opened field values. [Theorem interfaces](formal-verification/hash-based/arklib/SealStark/BatchSettlementSoundness.lean)
The settlement trees use 22 client, 48 intermediate and 20 root queries.
Charging every proof occurrence in each tree gives **101.4895** modeled bits for
eight slots and **101.3716** for sixteen. This accounting
assumes a joint reduction. Chain activation requires the new immutable verifier addresses and
matching relayer keys. The classical random-oracle analysis supplies no numeric
quantum forgery bound.

The algebraic simulator covers all 22 batch client queries with at least 485 free
randomizer coefficients. The independent-salt guessing term for 132
designated leaves is at most the number of guesses times 2^-147.
[Settlement soundness](docs/hash-based/SOUNDNESS.md#84-settlement-keys)

The open work is AIR refinement, protocol soundness and generated-verifier refinement.
