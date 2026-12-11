# Direct P100T withdrawal transcript inventory

Release candidate `7991d5cb9b67344aded78a43bc5f33c0ba6009cf` from #632.
The PR base `16ee63beb6a8e021b133998b44bf45531c235336` changes the
whitepaper only. The checked-in `transact-withdraw-p100t.json` has
SHA-256 `9b68d84cf76cd5eb331b6a1d886728205af7d3561e703effdef19c230765b51f`.

The inventory covers the 79,456 hex-decoded proof bytes in `calldata`
exactly once in 646 consecutive half-open intervals. The 76 `pv` words
are public and carried separately. Base-field values occupy four
little-endian bytes in canonical Montgomery form. An extension value
occupies 20 bytes and a Keccak digest occupies 32. The
[range generator](../../../scripts/hash-based/inventory-withdraw-transcript.py)
follows [the encoder](../../../crates/seal-core/src/evm/encode.rs), checks
the generated Solidity boundaries, and derives the variable Merkle
suffix from the fixture's query positions.

SECURITY.md states two separate obligations, the computational assumption
on ChaCha12 and joint transcript simulation. This result discharges byte
accounting for one direct profile and identifies which conditional
simulation statements address each region. The same-witness freshness
test supplies execution evidence. The ChaCha12 assumption and joint
transcript simulation remain open.

## Headers and challenge inputs

`Before` describes the verifier's absorption order. A recipient of a
complete proof can inspect its later bytes as well. The three initial
digests are read again as Merkle roots during authentication.

| Proof range | Length | Data and verifier read | Available at the next challenge | Coverage |
| --- | ---: | --- | --- | --- |
| `[0,32)` | 32 | Trace commitment, `transcript` then `merkle3` | Public words, STARK seed and this root before AIR alpha | Open, first salted commitment |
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

## First open simulation step

The first missing output is the 32-byte trace root at `[0,32)`. The
simulator starts with the 76 public words, the direct P100T configuration,
the STARK seed bytes, and the shared byte-oracle state and observer history
before this proof. It has no private trace or spend opening. It must produce
a trace root and retain enough simulated label and row state to later open
the verifier-selected rows consistently with that root and with the OOD
evaluations. Once the root is absorbed it must allow the alpha draw on the
same oracle, then preserve the root during all later adaptations.

Any already answered raw queries, including possible trace leaf preimages,
internal Merkle nodes and transcript prefixes queried in anticipation,
must keep their original answers. Repeated queries must stay consistent
across the transcript and authentication paths. A simulator must bound
failure due to prior hits and collisions and preserve the joint view of the
observer before selection and after disclosure. The inventory and the
freshness test establish no such simulator.

## Replay

With the candidate's Rust toolchain and a PR checkout, run

```sh
python3 scripts/hash-based/inventory-withdraw-transcript.py > withdrawal-ranges.json
(cd crates && cargo test --locked --release -p seal-core --lib transact_proofs_of_one_witness_differ)
```

The generator emits 646 records with no gap or overlap, with the final
end equal to the measured proof length. The Rust test passed. It compares
two valid proofs of a single withdrawal witness with identical public
values. It checks that the trace, quotient and randomizer commitments,
the randomizer OOD openings, and the first trace-row salt differ. The test
leaves the variation of other serialized regions and their joint
distribution as separate questions. An observer can know the public statement and the published transaction
envelope, including pool, submitter, asset, payout recipient, amount, fee
and timing. A relayer can also see its request, route and arrival timing.
These observations and transport metadata are outside the inventory's
conditional proof-byte statements.
