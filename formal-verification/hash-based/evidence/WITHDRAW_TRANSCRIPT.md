# Direct P100T withdrawal transcript inventory

The original withdrawal inventory used candidate
`7991d5cb9b67344aded78a43bc5f33c0ba6009cf`. The checked-in `transact-withdraw-p100t.json` has
SHA-256 `9b68d84cf76cd5eb331b6a1d886728205af7d3561e703effdef19c230765b51f`.

The inventory covers the 79,456 hex-decoded proof bytes in `calldata`
exactly once in 646 consecutive half-open intervals. The 76 `pv` words
are public and carried separately. Base-field values occupy four
little-endian bytes in canonical Montgomery form. An extension value
occupies 20 bytes and a Keccak digest occupies 32. The
[range generator](../../../scripts/hash-based/inventory-withdraw-transcript.py)
follows [the encoder](../../../crates/seal-core/src/evm/encode.rs), checks
the generated Solidity boundaries, and derives the variable Merkle
suffix from independently drawn query positions. Given the generated
verifier data tables, the public words and calldata, it reconstructs the
challenge stream with Foundry Keccak, checks every extension challenge,
verifies the grinding condition and compares all 17 indices before sizing
the sibling lists. This replay only checks the transcript and partition.
The separate verifier tests check the AIR, FRI and Merkle authentication.

| P100T fixture | Public words | Proof bytes | Intervals | First flush bytes | FRI rounds |
| --- | ---: | ---: | ---: | ---: | ---: |
| transact-withdraw | 76 | 79,456 | 646 | 604 | 3 |
| transact-transfer | 76 | 79,264 | 646 | 604 | 3 |
| consolidate-three | 93 | 83,740 | 682 | 672 | 4 |
| consolidate-eight | 93 | 86,428 | 682 | 672 | 4 |

Detailed offsets below refer to the withdrawal fixture. The output includes
the SHA-256 of each fixture, every flush and the remaining words at each draw.

SECURITY.md states two separate obligations, the computational assumption
on ChaCha12 and joint transcript simulation. This result discharges byte
accounting for both direct profiles and identifies which conditional
simulation statements address each region. The same-witness freshness
test supplies execution evidence. The ChaCha12 assumption and joint
transcript simulation remain open.

## Headers and challenge inputs

`Before` describes the verifier's absorption order. A recipient of a
complete proof can inspect its later bytes as well. The three initial
digests are read again as Merkle roots during authentication.

| Proof range | Length | Data and verifier read | Available at the next challenge | Coverage |
| --- | ---: | --- | --- | --- |
| `[0,32)` | 32 | Trace commitment, `transcript` then `merkle3` | Public words, STARK seed and this root before AIR alpha | Conditional through the first challenge under `TraceAlpha.fresh_stage` |
| `[32,64)` | 32 | Quotient commitment, `transcript` then `merkle3` | AIR alpha and both newly absorbed roots before zeta | Open, salted commitment |
| `[64,96)` | 32 | Randomizer commitment, `transcript` then `merkle3` | Same zeta input | Open, salted commitment |
| `[96,196)` and `[196,296)` | 100 + 100 | Five randomizer evaluations at zeta, then five extra codeword evaluations. Canonical scan, absorb, DEEP. | Earlier roots and zeta, PCS seed and all OOD openings before alphaPcs | First five conditional on the algebraic lemma, extra five open |
| `[296,4436)` and `[4436,4536)` | 4,140 + 100 | 207 trace evaluations at zeta, then five codewords. Canonical scan, absorb, DEEP. The AIR check uses the trace values. | Same alphaPcs input | Trace values conditional on the algebraic lemma, codewords open |
| `[4536,8676)` and `[8676,8776)` | 4,140 + 100 | Same trace lanes at `g*zeta`. Same reads as current trace point. | Same alphaPcs input | Trace values conditional on the algebraic lemma, codewords open |
| Eight chunks at `8776 + 200*i`, `0 ≤ i < 8` | 100 + 100 per chunk | Five quotient evaluations at zeta, then five codewords. Canonical scan, absorb, DEEP. The OOD check recomposes the quotient from the five data lanes of each chunk. | Same alphaPcs input | Quotient values conditional on the algebraic lemma, codewords open |
| `[10376,10408)` | 32 | First FRI commitment, `transcript` then `merkle` | alphaPcs, FRI seed and this root before beta0 | Open, salted commitment |
| `[10408,10440)` | 32 | Second FRI commitment, same reads | beta0 and this root before beta1 | Open, salted commitment |
| `[10440,10472)` | 32 | Third FRI commitment, same reads | beta1 and this root before beta2 | Open, salted commitment |
| `[10472,10492)` | 20 | One final polynomial coefficient. Canonical scan, absorb, compare with each terminal FRI fold. | All beta draws and this coefficient before the grinding preparation hash | Conditional on the FRI polynomial lemma and fixed subsequent challenges |
| `[10492,10496)` | 4 | Canonical query nonce. Absorb, test low 22 bits, then generate 17 query words. | Prepared digest and nonce before grinding and query draws | Open, joint adaptive transcript |

## Opened rows and sibling stream

Each query `q` has a base offset `10496 + 1888*q`, for `0 ≤ q < 17`.
The ranges below are relative to that base. All seventeen indices have
already been drawn when the verifier consumes these bytes. They produce no
further challenges.

| Relative range | Length | Data and verifier read | Coverage |
| --- | ---: | --- | --- |
| `[0,20)`, `[20,40)`, `[40,60)` | 20 each | Five randomizer cells, five codeword cells, five salt elements. `query_open` uses the ten cells in DEEP and hashes the entire row. | Randomizer conditional on the algebraic lemma, codewords and salt open |
| `[60,888)`, `[888,908)`, `[908,928)` | 828 + 20 + 20 | 207 trace cells, five codeword cells, five salt elements. Same `query_open` reads. | Trace conditional on the algebraic lemma, codewords and salt open |
| Eight chunks at `928 + 60*i`, `0 ≤ i < 8` | 20 + 20 + 20 per chunk | Five data cells, five codeword cells and five salt elements per chunk. `query_open` hashes all eight row/salt pairs together and reads the cells in DEEP. | Quotient conditional on the algebraic lemma, codewords and salts open |
| Three rounds at `1408 + 160*r`, `0 ≤ r < 3` | 140 + 20 per round | Seven extension siblings and five salt elements. `query_fri` inserts the carried eighth value, hashes the full leaf and folds the coset. | Sibling field values conditional on the FRI polynomial lemma and fixed subsequent challenges, salts open |

The sibling stream begins at 42,592. `merkle3` walks the three input
trees together in level and position order. Each missing node consumes
a 96-byte triple ordered randomizer, trace, quotient. Each FRI
`merkle` walk consumes 32 bytes for a missing node. Its leaf keys
are query indices shifted by 3, 6 and 9 bits, respectively. These
digests are sent after query selection and remain open as parts of
the joint salted commitment simulation.

| Absolute range | Length | Entries |
| --- | ---: | --- |
| `[42592,65920)` | 23,328 | 243 interleaved input-tree triples |
| `[65920,72064)` | 6,144 | 192 round-0 FRI siblings |
| `[72064,76576)` | 4,512 | 141 round-1 FRI siblings |
| `[76576,79456)` | 2,880 | 90 round-2 FRI siblings |

## Premises for the coverage labels

- **Algebraic.** [`AdaptiveFri.simulates` and `adaptive_batch`](../arklib/SealStark/AdaptiveFri.lean)
  couple the data OOD evaluations, five randomizer evaluations, initial FRI
  polynomial and the data and randomizer residues at the selected rows.
  Zeta must be outside the base field. The PCS batching challenge must also
  be outside the base field and may depend on the preceding openings via
  the stated public selection rule. The model assumes the AIR quotient
  identity at the required points, degree bounds on honest trace and
  quotient polynomials, and independent ideal mask and randomizer tapes
  for a distributional interpretation of the tape permutation. The row
  selector can inspect the early view and the initial FRI polynomial.
  [`QueryDomain.direct_fri_row`](../arklib/SealStark/QueryDomain.lean)
  turns equality of the late view into equality at the actual data and
  randomizer row exponents of all seventeen draws.
- **FRI polynomial.** The same adaptive theorem matches the whole initial
  FRI polynomial. Conditional on identical later beta values and query
  positions, evaluations and the terminal coefficient follow by the
  mathematical folds, with [`ClientFri.foldedRows_eq`](../arklib/SealStark/ClientFri.lean)
  identifying the scheduled field fold. The adaptive choices of the later
  beta values through salted roots and the exact serialization and
  implementation correspondence are still open.
- **Auxiliary columns.** `ClientFriWord.Extra` supplies the degree-bounded
  extra codewords as fixed common inputs to the coupling. The theorem
  leaves their generation, release distribution, and joint conditioning on
  earlier commitments to the full simulator.
- **Salted commitments.** [`LeafCache.fresh_root`](../arklib/SealStark/LeafCache.lean)
  moves fresh distinct serialized leaves to independent labels in a
  shared classical oracle while preserving its continuation and cache.
  [`SelectedOpenings.selected_count`](../arklib/SealStark/SelectedOpenings.lean)
  bounds the discrepancy for programming all leaves or only the adaptively
  selected rows. Its reference uses fixed labels, an independent base
  oracle, uniform independent final salts, valid leaf lengths and row
  preimages, and up to `u` oracle reads before the selection and `t`
  after disclosure. The whole row set is selected before any openings
  are returned. These are components for the root, salt, and sibling
  regions. Combining them with the algebraic coupling and the actual
  transcript's adaptive challenges remains open.
- **Implemented randomness.** [`ProverCoins.prover_advantage`](../arklib/SealStark/ProverCoins.lean)
  reduces a joint observer of the five finite streams to five single-stream
  PRG distinguishers. The mask and salt root seeds must be independent and
  uniform. The theorem applies to the trace, quotient, randomizer, input
  salt and FRI salt streams and does not supply a concrete ChaCha12
  advantage. Ideal uniform field sampling and the finite-prefix failure
  term are separate from joint transcript simulation.

## Trace root through the first two challenges

[`TraceAlpha.public_view`](../arklib/SealStark/TraceAlpha.lean) gives an
exact equality of oracle computations for this prefix. Its simulator
needs the public configuration, 268-byte STARK seed, public words, prior
oracle cache and a flush budget. It samples uniform independent 32-byte
labels for the entire trace tree and computes its root by querying the
same oracle on 64-byte child pairs. It absorbs the seed, this root and the
little-endian Montgomery images of the public words. The first flush has
604 bytes for transact and 672 for consolidate. Each further flush hashes
the previous 32-byte digest. The sampler takes low words first, masks
each to 31 bits and rejects values at or above 2,130,706,433. It returns
five accepted lanes, the last digest and the number of unused words, or
reports exhaustion. Equality holds for every finite budget, including
the three-flush cutoff used in the separate sampling bound.

The real side requires pairwise distinct trace leaf keys absent from the
initial cache. They must be 868 bytes for transact or 864 for consolidate.
Existing answers for the transcript, parent nodes and refills are allowed.
The proof uses the size separation of these keys and never replaces an
existing answer. The separate `LeafOracle.preparation_failure` bound
requires its own salt and prior-query hypotheses.

[`TraceZeta.public_view`](../arklib/SealStark/TraceZeta.lean) extends the
same equality through the bounded zeta draw. A supplied public rule
chooses the quotient and randomizer roots from the trace root and alpha
reply. The second input uses the last alpha digest, even after a refill.
The rule has no access to the private trace or an oracle between draws.
There is no proof here that such a rule reproduces the actual prover's
commitments.

`TraceZeta.fresh_pair` preserves any later oracle computation and the
final cache **after installing the actual private leaf keys**.

## Adaptive queries before openings

[`TraceObserver.adaptive`](../arklib/SealStark/TraceHistory.lean) compares
the observer's output with a simulation that omits the private trace
table. The observer has access to every trace label and both bounded
replies, including exhaustion. It can keep querying the same classical
random oracle after seeing them. The final cache stays private.

Let `k` be the number of trace rows in the extended domain. Each preimage
ends in the 20-byte encoding of five independent uniform field elements.
All rows can depend on the entire vector of new salts. Earlier requests
may choose the statement, row function, public commitment rule and
observer. The rule and the observer have no access to the new salts
except through the experiment. The simulator runs the same public rule.

For at most `P` earlier and `Q` later trace-sized oracle requests the
total variation distance is at most

```text
(k * (k - 1) / 2 + k * (P + Q)) / 2130706433^5
```

| Direct profile | k | Request size | Bound when P + Q ≤ 2^64 |
| --- | ---: | ---: | ---: |
| Transact | 2^19 | 868 bytes | 2^-71 |
| Consolidation | 2^20 | 864 bytes | 2^-70 |

1. [`forget`](../arklib/SealStark/TraceObserver.lean) bounds the change
   in output by the chance that the reference cache contains a private
   key. Until the first hit both runs answer each adaptive request alike.
2. [`reference_budget`](../arklib/SealStark/TraceBudget.lean) counts the
   reference cache entries. Parent hashes, both challenge inputs and
   all refills have different lengths from the private trace inputs.
3. [`privacy`](../arklib/SealStark/TracePrivacy.lean) conditions on the
   reference run before counting salt assignments. One birthday term
   covers duplicate keys. The second term covers the entire history
   including requests that preceded the trace.
4. [`prior_budget`](../arklib/SealStark/TraceHistory.lean) derives the
   initial cache bound from an adaptive prelude with private coins.
   `local_bound` checks the two numerical inequalities above.

### Repeated traces on one oracle

Suppose a client asks for `n` traces of one direct profile. It can keep
all labels, roots, challenge replies and replies to its own queries. It
can use that state to select the next request. The prelude can include
private coins. Each request uses a fresh independent salt vector. The
simulator and the real experiment each keep their own lazy byte oracle
for the whole interaction.

Write `N = n * k` for the total number of rows. Allow `P` earlier requests
and at most `Q` client requests per trace of the relevant byte length.
For `B ≥ P + n * Q`,
[`repeated`](../arklib/SealStark/TraceSessions.lean) bounds the total
variation distance from the simulator by

```text
(N * (N - 1) / 2 + N * B) / 2130706433^5
```

To replace the first real trace, fix the independent salts for the
remaining traces. Those later traces still query the oracle on their
private leaves. `realRun_budget` counts these calls even when the client
makes no guesses. Each pair of rows in different traces is charged once,
when replacing the earlier trace. The simulator never inserts the
private leaves. When bounding the next replacement only client queries
from the simulated prefix can enlarge the relevant cache. The sum counts
all pairs among the `N` rows, including pairs inside each trace.

With up to 65,536 traces and `B ≤ 2^64`, `repeated_cost` gives at most
`2^-55` for transact or `2^-54` for consolidation. `change_rows` compares
two private row strategies through the same simulator at twice the
bound. The seed, statement, supplied rule producing later commitments
and observer must agree at every shared client state. These are
statistical bounds for this part of the protocol only.

No row has been opened. Extending the comparison requires consistent
selected openings, later OOD and FRI values, a simulation of the prover's
commitments and composition of complete proofs, including mixed profiles
and recursive batches. Connecting the salt model to the actual generator,
replacing the random oracle with concrete Keccak and extracting the
implementation are separate obligations. The
[two-draw comparison](FIAT_SHAMIR_PROBE.md#the-first-two-draws)
studies uniform challenges under different hypotheses.

## Replay

With the pinned Rust, Lean and Foundry toolchains, run

```sh
python3 scripts/hash-based/inventory-withdraw-transcript.py --fixture all > direct-ranges.json
python3 scripts/hash-based/test_direct_transcript.py
(cd formal-verification/hash-based/arklib && lake build SealStark.TraceAlpha && lake env lean ../evidence/TraceAlphaChecks.lean)
(cd formal-verification/hash-based/arklib && lake build SealStark.TraceSessions && lake env lean ../evidence/TraceObserverAxioms.lean)
(cd crates && cargo test --locked --release -p seal-core --lib transact_proofs_of_one_witness_differ)
```

Each partition ends at its measured proof length with no gap or overlap.
The Lean checks compare the first digest bytes with the five expected
lanes and remaining count for each fixture, plus high-bit masking,
rejection and exhaustion cases. The Rust test passed. It compares
two valid proofs of a single withdrawal witness with identical public
values. It checks that the trace, quotient and randomizer commitments,
the randomizer OOD openings, and the first trace-row salt differ. The test
leaves the variation of other serialized regions and their joint
distribution as separate questions. An observer can know the public statement and the published transaction
envelope, including pool, submitter, asset, payout recipient, amount, fee
and timing. A relayer can also see its request, route and arrival timing.
These observations and transport metadata are outside the inventory's
conditional proof-byte statements.
