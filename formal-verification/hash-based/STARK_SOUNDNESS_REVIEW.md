# STARK backend soundness review

This review covers `origin/main` and `origin/dev` at `ef2b180cf`, and the proposed
recursive changes in PR #620
at `e90ecf679`. PR #595
is a separate candidate with regenerated settlement keys and higher query counts.
The scope is the direct transact and consolidation verifiers and the batch route
through the submitted slot statements. The pool's authorization and payout
semantics are specified separately in the [SealPool model](README.md).

## Assessment

| Acceptance boundary                     | Evidence and remaining obligation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Direct P100T transact and consolidation | The verifier recomputes transcript challenges, checks the folded AIR identity at the opening point, reduces authenticated openings and checks the FRI query chains. Lean checks fixed-family ALI and DEEP bounds, per-round FRI lifting, challenge sampling, and binding of the compressed Merkle model. Lean replays the direct quotient and query phases on Rust-generated fixtures. A proof of acceptance still needs the actual committed-word extraction and refinement of the generated constraint evaluator, degree bounds and Yul verifier.          |
| Batch root and split-path route         | The settlement digest binds the ordered statement bytes. Stages 7 and 8 authenticate input and FRI claims in separate cache namespaces. Stage 6 derives both claims after the prefix checks, including duplicate-row agreement. The new cache theorem connects those events. The lower-height input MMCS injections, in-place traversal and the generated verifier's field and memory operations still require refinement.                                                                                                                                   |
| Recursive children                      | A bound on forgery of an underlying spend also requires a link from the root circuit to the client relation. Each recursive edge needs a theorem that extraction of the parent AIR identifies the child key, transcript and statement that its verifier checked. The existing LogUp theorem bounds false balances for a fixed trace family under the specified sampling assumptions. Establishing those hypotheses for the generated bus selectors, widths, multiplicities, and completeness of producer and consumer interactions is a separate obligation. |

The modeled interactive sums are **104.72 bits** for direct transact and
**104.54 bits** for direct consolidation.
Charging all proof occurrences with the current **20/44/22** query schedule
gives **98.6200** modeled bits for 8 slots and **97.7601** for 16 slots under a
joint reduction. PR #620 reports **101.4223** and **101.3095** bits on its
candidate keys with **22/48/22** queries. These are bounds in the stated
interactive model. An accepted non-interactive false-statement bound still
requires a shared-oracle reduction with explicit query, collision and grinding
costs. A separate reduction is required for quantum oracle access.
[Current analysis](../../docs/hash-based/SOUNDNESS.md)
· Candidate budgets at the reviewed head (`e90ecf679`, SOUNDNESS.md §8.3)

## Proofs started here

- **Split 16-slot settlement.** `SealPool.SplitRoot.accepted_paths_or_collision`
  derives provenance from the empty cache and the successful authentication
  transitions. It recovers complete checker runs on the exact two heads
  recomputed for the same statement, or exhibits an actual collision between
  a registered claim preimage and a prefix claim preimage. The fixed-width
  encoding binds roots, the 20 full-width query indices, and slot-major
  leaf digests. The generated stage routing and cache code are checked against
  their templates, and the layout constants are checked against the model.
  The Forge regression compares both stage-6 claims with the corresponding
  heads in the retained opening packets and verifies the concatenated sibling
  streams via the inline route. The theorem uses functional checker interfaces.
  EVM semantics and compact packet decompression remain proof obligations.
- **Digest-based recursive statements.** `SealPool.RecursiveStatements.digest_layer`
  models PR #620's 76-lane leaf sponge and ordered pair of eight-lane digests.
  From extracted client statements and the pair exports, K's digest equality
  implies validity for every slot in K's private array, or identifies colliding
  sponge inputs from the two actual modeled trees.
  `SealStark.BatchStatement.recursive_packed_binding` composes this with the
  canonical Montgomery encoding and Keccak limb equality used at settlement.
  Its conclusion concerns the decoded active rows. The remaining hypotheses
  are the recursive extraction judgment, conformance of the generated
  `hash_base_targets` and `b.connect` constraints to the modeled sponge and
  equality, and K/W/R statement preservation. PR #620's native and circuit
  test is evidence for one configuration. A proof of those hypotheses must
  cover every 8- and 16-slot circuit and trusted key.

## Next proofs in dependency order

1. **Refine the verifier to authenticated words.** Show the 16-slot stage-6
   memory slices and stages 7/8 decoding implement the checked claim format
   for all accepted input lengths. Define the multi-height MMCS frontier
   with lead-query injection and prove all DEEP input rows have openings
   at their projected addresses, including lower-height roll-ins. Prove the
   suffix cursor and duplicate checks implement the same predicates for
   the inline and split routes. For direct P100T, bridge the existing
   compressed-frontier theorem to Yul's memory and calldata operations.
2. **Connect extracted polynomials to the spend relation.** Prove the
   constraint generator evaluates every Rust AIR assertion in the same order
   and with the same selectors. Derive degree bounds from the generated
   assertion schedule and show row satisfaction implies the transact or
   consolidation relation. Include enable and nonzero leaf gates, pending
   claim and refund selection, and the share range and conservation equations.
   This is the missing refinement from the existing fixed-family DEEP-ALI
   lemmas to a valid witness.
3. **Compose the interactive extractor.** Connect SEAL's query protocol,
   high-arity folds and batched root roll-ins to ArkLib's extractable FRI
   formulation, or extend that formulation for SEAL's schedule. Derive the
   joint candidate list used by DEEP-ALI and instantiate the assumed
   per-round state conditions. Check that the final extraction yields a
   witness for the submitted statement.
4. **Lift to the actual transcripts and recursive tree.** Show the emitted
   Keccak and Poseidon transcript schedules implement the selected oracle
   games under the stated assumptions, including challenge rejection, PoW,
   reuse of sampled oracles, and commitments. Prove recursive circuit
   refinement edge by edge, including K's private slot inputs, W/R
   re-exports, pinned child keys, and LogUp bus wiring and weight bounds.
   Compose the bounds for the full tree in one adversary game.

## ArkLib reuse

- Keep the existing pin for the Reed–Solomon Johnson curve bounds in
  `SealStark.Batching` and the client and root FRI folding arguments.
  `Fri.Spec.knowledgeSoundnessWithResources_extract` provides a named
  interactive extractor and resource bounds for ArkLib's FRI specification.
  `BatchedFri.Spec.batchedFRI_soundness` composes acceptance-error bounds.
  Its batching stage has no extractor at SEAL's pin.
  [Pinned FRI extractor](https://github.com/Verified-zkEVM/ArkLib/blob/44d1d1d4bf507a2119a8ecd498a821f0804fa70e/ArkLib/ProofSystem/Fri/Spec/MeasuredKnowledgeSoundness.lean)
  · [Pinned batched FRI](https://github.com/Verified-zkEVM/ArkLib/blob/44d1d1d4bf507a2119a8ecd498a821f0804fa70e/ArkLib/ProofSystem/BatchedFri/EndToEnd.lean)
- Use the existing CompPoly KoalaBear field definitions and bit reversal,
  and the pinned VCVio oracle games and executable Keccak in subsequent
  refinement and transcript proofs. ArkLib upstream also documents generic
  fixed-round public-coin state-restoration results and canonical Fiat–Shamir
  progress. A dependency update can expose those results once SEAL supplies
  the required protocol interface and sampling hypotheses. The upstream
  work on commitment-backed oracle compilation and duplex-sponge security
  still leaves work for SEAL's Keccak and Poseidon transcripts.
  [ArkLib roadmap](https://github.com/Verified-zkEVM/ArkLib/blob/main/ROADMAP.md)
  · [BCS compiler design and status](https://github.com/Verified-zkEVM/ArkLib/issues/627)
