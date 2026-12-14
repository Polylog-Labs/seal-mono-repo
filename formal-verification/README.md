# SEAL formal verification

Run `just formally-verify` from the repository root to build the [SealPool model](hash-based/README.md)
with its pinned Lean toolchain. The model states its assumptions and maps its definitions to
the protocol specification.

The [STARK soundness review](hash-based/STARK_SOUNDNESS_REVIEW.md) records the
verifier and recursive proof obligations and the starting Lean theorems.

Run `just formally-verify-stark-arklib` for the opening-batching, client opening simulator, conditional FRI polynomial distribution, concrete client and settlement-root FRI folding bounds, Keccak transcript sampling bounds, packed Yul multiplication and squaring, and KoalaBear share-conservation proofs with the locked ArkLib, Mathlib and CompPoly dependencies.

ArkLib's pinned FRI extractor proves knowledge soundness for its interactive
oracle protocol. Its batched FRI theorem composes the ordinary batching and
FRI soundness errors. Transferring either result to SEAL requires connecting
the authenticated openings and the deployed transcript to those oracle games.
The pin proves Fiat–Shamir completeness and lists the state-restoration
knowledge-soundness transfer as open.
[FRI extractor](https://github.com/Verified-zkEVM/ArkLib/blob/44d1d1d4bf507a2119a8ecd498a821f0804fa70e/ArkLib/ProofSystem/Fri/Spec/MeasuredKnowledgeSoundness.lean)
· [Batched FRI](https://github.com/Verified-zkEVM/ArkLib/blob/44d1d1d4bf507a2119a8ecd498a821f0804fa70e/ArkLib/ProofSystem/BatchedFri/EndToEnd.lean)
· [Fiat–Shamir](https://github.com/Verified-zkEVM/ArkLib/blob/44d1d1d4bf507a2119a8ecd498a821f0804fa70e/ArkLib/OracleReduction/FiatShamir/Completeness.lean)

[`TransactSettlement.certify`](hash-based/arklib/SealStark/TransactSettlement.lean)
uses the same 76 public words as the transact AIR and the pool. With extracted
rows and a snapshot of notes, it ties each enabled input to a populated
position and recovers the owner, permission and scoped nullifier from the
spend. Any creator opening of that note must agree on authorization. The
three output commitments open to notes whose shares, plus the decoded
payout, equal the spent shares. Each claim retains the applicable Merkle,
commitment or ownership collision alternatives. The theorem assumes the
link from verified proofs to satisfying AIR rows.

## K's settlement digest

`SealStark.KStatement.preimage` derives K's exact byte stream from its
31-bit Montgomery reconstruction, canonicality gate and two limb equations.
`xor_limb_equations` identifies the field expression used to XOR two
16-bit limbs. `SealStark.KAbsorb.statement_digest` follows the padding,
absorption and squeeze through all 18 or 36 calls, and `packed_binding`
relates the resulting digest to the ordered packed settlement prefix or a
collision. The reference sponge instantiates the permutation with VCVio's
executable Keccak-f. The fixture checker compares it with VCVio's
`keccak256` and the recorded sixteen-slot digest.

The circuit tests check the actual absorption inputs for both layouts and
the compiled K, W and R Statement sink selectors at both recursion depths
with the test proof parameters. The Lean statements take the serializer
equations and permutation steps as premises.

## Recursive settlement

[`BatchSettlementSoundness`](hash-based/arklib/SealStark/BatchSettlementSoundness.lean)
combines the ordered client statement tree, K's Montgomery and Keccak
encoding, the LogUp Statement bus from K through W and R, and the spend
certificate. `certify` and `statement_to_settlement` hold at either
capacity for any choice of settled rows. `sixteen_packed`, the deployed
packed route, covers the rows `settleVerified` settles: those that pass
`SlotChecks` and are not skipped (`SlotSkips`; a row whose root the pool
never committed, padding included, is skipped). Only those rows need a
registered root. It applies to both inline and split root authentication. Digest or
cache substitution gives distinct hash preimages. The spend certificate
also identifies the possible collisions in the note and path checks.

[`PublishedTree.verified`](hash-based/arklib/SealStark/StatementReexport.lean)
derives each L1 and pair export from the local sponge and Statement sink
equations. The circuit tests read the committed Poseidon and Statement
selectors from L1 through the last pair at both recursion depths, and check
their witness addresses against the selected child verifier targets.
`production_l1_pair_and_k_statements_follow_slot_order` runs the same
checks with the P100 parameters.

[`PackedSettlementDecode.decoded`](hash-based/arklib/SealStark/PackedSettlementDecode.lean)
proves the four-at-a-time Yul load, byte swap and Montgomery reduction
recover the canonical statement words. Its bound covers all 76 words
and the result is independent of bytes following the active rows.
The fixture replay checks all 608 words in the Rust batch fixture.

The root path result checks the modeled openings under the common transcript
indices. The extraction premise must establish the client predicates, L1 and
pair row equations, lookup balances and writer ownership, K permutation
steps, and spend equations from those openings. The ledger premise associates
registered roots with snapshots of note precommitments, assets and amounts.
Unspent notes can have opaque precommitments. Refinement from
generated EVM execution, the transcript and knowledge-soundness reduction,
and equivalence of the native hash implementations to the reference
permutations remain open.
