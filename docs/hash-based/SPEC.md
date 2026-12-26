# Specification: the multi-asset transact pool

This specification defines the proof statements, verifier inputs and pool transitions
for SealPool. Paths start at the repository root. Run `just` commands from that directory.

* **Direct settlement** uses P100T for transact (§2) and consolidation (§6).
* **Batch settlement** uses the 16-slot P100_BATCH tree (§A), split path verification
  and the settlement rules in §B.4. A full proof can also be supplied in one call,
  subject to the transaction gas limit. The pool appends outputs on chain.
* **Evidence and proposals.** Measurements describe the named fixtures and machines.
  §5.5 estimates alternative designs. §B.2 models costs. §B.3 explores proving the
  output appends inside the circuit. The release verifier does not check that proposal.

**Design rules.**
* No elliptic curves or pairings in the proofs, the pool or the verifiers (`scripts/hash-based/audit.sh`;
  the ECDSA exceptions of §4.8 and §4.12 sit outside them).
* Pinned dependencies (§0.1).
* Immutable contracts: no upgrade, no pause. The one privileged role is the pool manager of
  §4.9, which lists positions add-only and sets the intent fill fee.
* Client proofs use a hiding PCS with masks and salts seeded from OS randomness. §0.7 records the zero-knowledge evidence and remaining obligations.
* The design targets 100 bits of soundness (§0.6, §A.7). Both modeled interactive
  trees exceed the target **if** each proof occurrence can be charged its interactive error
  in a joint reduction. End-to-end Fiat–Shamir extraction and implementation refinement remain open.
* Budget each transaction separately. Under [EIP-7825](https://eips.ethereum.org/EIPS/eip-7825)
  on Osaka the signed gas limit may be at most 16,777,216. Where
  [EIP-8037](https://eips.ethereum.org/EIPS/eip-8037) applies, this cap is on execution
  gas and the signed limit must also cover state creation (§B.4).
* New features attach as contract adapters bound through `actionHash` in `ctx` (§4), which
  need no circuit or verifier change, or as new constraint modules in `seal-air` (§3), from
  which the verifiers are regenerated.

## 0. Foundations

### 0.1 Pins and components

The Rust workspace (`crates/Cargo.toml`) pins the Plonky3 crates to `0.9.0-rc.2`.
`p3-recursion` uses the patched revision `3a69ba6`. The workspace also overrides
`p3-fri` and `p3-merkle-tree` with local copies for prover memory use. See
`vendor/PATCHES.md` §§4–5 for the patches, their scope and reproduction instructions.
The Solidity build targets `cancun` with solc `0.8.36` under
`seal-pool/packages/contracts/foundry.toml`. The compiler target and the chain's
transaction gas rules are separate settings.

| Component | Where |
|---|---|
| Hash, tree | `crates/seal-core/src/hash.rs`, `crates/seal-core/src/tree.rs` |
| AIRs and their layout | `crates/seal-air` (§3) |
| Keys, notes, nullifiers (native) | `crates/seal-core/src/note.rs` |
| Domain tags and domains, their inventory (§1.1) | `crates/seal-core/src/domains.rs` |
| Proof configuration, profiles | `crates/seal-core/src/config.rs` |
| Calldata encoding of a direct proof | `crates/seal-core/src/evm/encode.rs` |
| Flat reference verifier (mirrors the Solidity verifiers step by step) | `crates/seal-core/src/evm/verify.rs` |
| Direct verifier generator | `crates/seal-core/src/evm/verifier_sol.rs`, templates in `crates/seal-core/src/evm/templates/` (§5.1, §6.9) |
| Hasher generator | `crates/seal-core/src/evm/poseidon_sol.rs` (§0.5) |
| Aggregator, root verifier reference and generator | `crates/seal-agg` (§A) |
| Client layer: note files, JSON witnesses, proving with calldata | `crates/seal-client` (§7) |
| CLI | `crates/seal-stark-cli` (`seal-stark`) |
| Browser prover (WASM, worker, TypeScript types) | `crates/seal-wasm` (§7) |
| Pool, adapters, settlement and generated verifiers | `seal-pool/packages/contracts/src/contracts/seal` |
| Batch verifier key for the release build | `seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key` |
| Pinned wallet prover files and source hashes | `releases/prover/seal-wasm/manifest.json` |
| Lean protocol model of `SealPool` (state, transitions, the relations of §2.3 and §6.3, premises, goals) | `formal-verification/hash-based/` (`formal-verification/hash-based/README.md` maps each section to its definition) |

### 0.2 Field, hash and notation

**Field.** KoalaBear, p = 2^31 − 2^24 + 1 = 0x7f000001.

**Hash.**
* `perm` (`hash::permute`) is Poseidon1 of width 16, with Plonky3's KoalaBear constants
  (`default_koalabear_poseidon1_16`): x^3, 8 full rounds and 20 partial rounds.
* A digest is 8 elements (about 248 bits, about 124 bits of collision resistance).
* `out(x) = perm(x)[0..8]`, and `compress(l, r) = out(l ‖ r)`.

**Why Poseidon1.** Poseidon2-16 has the same AIR width and constraint count and the same
verification calldata; it is cheaper only in the on-chain hasher (about 0.3M gas per deposit
at depth 32, an estimate). Poseidon2's margin has been eroded (ePrint 2026/306,
`OPEN_QUESTIONS.md` Q2), Poseidon1 keeps an MDS matrix in every round, and the pool is
immutable, so the hash cannot change after deployment.

**Notation.** `‖` is concatenation of field elements, `0^n` n zeros. Every hash in §1–§6 is
fixed-length. Every hash of a first block (`out(TAG ‖ …)`) starts with a domain tag in lane 0
of its permutation. Four 16 → 8 compressions of two digests carry no tag: tree nodes (§0.3),
the second block of `cm` (§1.4), `nf` (§1.5, §1.7) and `pair` (§1.7); §1.1 lists them. A hash of
more than 16 elements is a two-block Merkle–Damgård chain over the truncated permutation:
`compress(out(block₀), block₁)`, where `block₀` carries the tag. This is the same 16 → 8
compression as the tree nodes, so it rests on the same assumption (the truncated permutation
is collision resistant, about 124 bits).

### 0.3 The tree

* Depth 32 (`OPEN_QUESTIONS.md` Q5). A leaf is a note commitment (§1.4).
* `node = compress(left, right)`.
* The empty leaf is eight zeros, and `zero(l + 1) = compress(zero(l), zero(l))`. The 33 zero
  subtrees are generated as `Poseidon1Zeros`.
* Inner nodes and the second block of a note commitment use the same untagged
  compression. A matching first lane alone says nothing about the other 15
  elements. The path constraints distinguish leaves from internal nodes by
  their fixed depth. See §1.1 and `OPEN_QUESTIONS.md` Q9 for the binding
  assumption and the other uses of this compression.

**On-chain encoding of a digest.** A `bytes32` of eight big-endian 32-bit limbs, limb 0 in
the top bits. Every limb must be < p, and the hasher reverts otherwise. So each digest has
exactly one encoding.

### 0.4 The tree on chain

The pool keeps the tree as an eth2 deposit-contract frontier, with lazily committed roots.

**Insert.** Hash `compress(branch[h], node)` upwards while bit h of `index + 1` is 0, then
store `branch[h] = node` at the first level where it is 1. This takes (trailing ones of the
index) compressions, about one on average. At most 2^32 − 1 leaves. A leaf at an even index
is stored without being hashed, so the pool checks a leaf's canonicity itself: a
non-canonical frontier node would make every later hash revert. No root is computed at
insert.

**`currentRoot()`.** The `path` (§0.5) from the next empty leaf, at position `nextIndex`. At
level l the sibling is `branch[l]` when bit l of `nextIndex` is set, and `zero(l)` otherwise.
One hasher call, 32 compressions.

**`commitRoot()`.** Anyone may call it. It records `currentRoot()` in `rootTime` (the time of
its first registration, §1.7; `knownRoot(root)` is a view over it), about 1.0M gas, shared
by every leaf since the last commit. A direct proof against the uncommitted current root
commits it in the same call (§4.1, §6.10); a batch never does (§B.4).

**Roots never expire.** The nullifier prevents double spends, so an old root only shrinks its
user's anonymity set, and no "root too old" race exists.

The constructor checks that the hasher computes `compress(zero(0), zero(0)) = zero(1)`, and
marks the empty tree's root known.

### 0.5 Hasher (`Poseidon1KB16`)

The hasher is generated straight-line assembly with all constants inline
(`crates/seal-core/src/evm/poseidon_sol.rs`, `just generate-verifiers`). It is built with the legacy pipeline, because via-IR
runs out of stack on it. It has a raw calldata interface:

| Calldata | Result |
|---|---|
| 64 bytes `(l, r)` | `compress(l, r)` |
| 1088 bytes `(leaf, index, siblings[32])` (`path`) | the 32 nodes from the leaf up to the root |
| 512 bytes (16 words) | the permutation |

Inputs must be canonical. The pool uses the first for inserts, the second for
`currentRoot`, and the third for the first block of a note commitment (§1.4).

**Full rounds.**
* The state is held as four words of 64-bit lanes.
* Each lane gets `mulmod` cubes, and the result is written twice in a row as 8-byte slots.
* The circulant MDS (entries < 2^7) becomes 16 multiply-adds per output word, over
  unaligned `mload`s.

**Partial rounds.**
* These use Plonky3's sparse form, with the state held as eight words of two 128-bit lanes.
* A dot product with a packed constant leaves Σ s_j·k_j in the top lane.
* Nothing is reduced until the last full rounds. The lane bounds are argued in
  `poseidon_sol.rs`, and the all-(p−1) test vector exercises them.

**Measured.**

| Item | Value |
|---|---|
| `compress` (one call, call overhead included) | 35.4k gas |
| Per compression inside a 32-level `path` call | 30.2k gas |
| Runtime size | 16,822 bytes |

Rejected designs: 32 separate calls per `path` with constants read from memory (40.6k per
compression); merging the partial rounds' dot product and update into one pass (32.0k under
the legacy code generator).

**Tests.** Permutation, compression, zero-ladder and path vectors from Rust
(`seal-stark vectors`), and canonicity.

### 0.6 Proof system and profiles

**Library and configuration** (`config.rs`, every direct proof of §2 and §6).
* `p3-uni-stark` with `HidingFriPcs`: ZK, `NUM_RANDOM_CODEWORDS` = 5 random codewords (at
  least the extension degree, as Plonky3 requires), cap height 0.
* `MerkleTreeHidingMmcs`, with 5 salt elements per leaf.

**Field and commitments.**
* Quintic extension `X^5 = 1 − X^2`, 155 bits. The quartic would need 84–125 queries for
  a 100-bit interactive round bound.
* Merkle trees and Fiat–Shamir use keccak256, so that the EVM opens them cheaply (with
  Poseidon on chain, a proof's ~1,200 Merkle hashes would cost tens of millions of gas):
  * leaf = keccak256(row ‖ salt), as LE u32 words;
  * node = keccak256(l ‖ r);
  * challenger = `SerializingChallenger32<HashChallenger<u8, Keccak256, 32>>`, empty seed.

**Profiles.** Direct proofs use P100T and Keccak. The base P100 profile has 20 queries.
The batch client uses its 22-query variant, `P100_BATCH.inner`, with Poseidon1 (§A.1).
Only transact proofs enter a batch. All the profiles here have maximum FRI arity 8,
a final polynomial of length 1 and zero commit and batch PoW.

| Circuit and profile | log₂ blowup | Queries | Query PoW | Query + PoW bits | Weakest round bits | Sum bits | BCHKS25 weakest round bits |
|---|---:|---:|---:|---:|---:|---:|---:|
| Transact P100T | 10 | 17 | 22 | 105.67 | 105.67 | 104.72 | 103.22 |
| Consolidation P100T | 10 | 17 | 22 | 105.31 | 105.31 | 104.54 | 102.49 |
| Transact P100 | 9 | 20 | 16 | 105.16 | 105.13 | 104.15 | 102.72 |
| Consolidation P100 | 9 | 20 | 16 | 104.98 | 104.96 | 103.97 | 102.59 |
| Transact P100_BATCH inner | 9 | 22 | 16 | 111.26 | 111.01 | 110.13 | 105.98 |

**How to read the estimates.** [SOUNDNESS §5](SOUNDNESS.md#5-numbers) uses the
DKT26 proximity-gap count except in the last column, which repeats the optimization
with BCHKS25. The query term includes grinding. The weakest round is the smallest
bit estimate over all terms. Batching binds in both base P100 examples. The sum
is −log₂ of the sum of the round error probabilities of one interactive proof.
§A.7 counts proof occurrences across the entire tree.

Plonky3's separate estimator (`Profile::security_of`) gives 105 bits for each direct
AIR. The seventeenth query keeps both direct round estimates above 100 bits with
the older count too (`OPEN_QUESTIONS.md` Q14). Keccak256 uses 32-byte nodes.
`config::PROFILES` also contains C100 (log₂ blowup 4, 22 queries, 16-bit query PoW),
a proving comparison below the target with no generated verifier.
`TEST_BATCH` is for tests only.

### 0.7 Zero knowledge

The privacy goal for direct transact, direct consolidation and batch client proofs is a
simulator for the entire proof given the public statement. Each client uses a randomized
trace extension, eight quotient chunks with cancelling masks, ten FRI randomizer columns
and five additional codewords per committed matrix. The trace and quotient mask budgets
hold for the three profiles (`docs/hash-based/ZK.md` §6).

For a fixed out-of-domain point outside the base field, Lean proves an algebraic simulator
can match the early openings and full initial FRI polynomial, followed by openings at
rows selected from that view. The PCS batching challenge may depend on the preceding
openings and must also lie outside the base field. The proof assumes independent uniform
mask tapes, fixed additional codewords, the honest degree bounds and the AIR quotient
identity. The masking construction is analyzed against Haböck–Kindi in
`docs/hash-based/ZK.md` §1 and §5. Under uniform quintic challenges, the probability that either challenge falls
in the base field is at most 2/p⁴. This term only covers those two exceptional events.

Each committed row uses five base-field salt elements. The Merkle analysis in
`docs/hash-based/ZK.md` §7 gives separate bounds for the direct shared-oracle experiments.
Production client privacy still requires a joint simulator for the salted commitments,
transcript challenges and serialized openings, with a reduction from the deployed
mask and salt generators to the ideal tapes. The batch client uses a Poseidon1
transcript. The public aggregation layers receive client proofs and public slot values.

The live proof configurations seed their mask and salt generators from system entropy,
including `crypto.getRandomValues` for the browser prover (§7.4).
`seal_core::tests_zk` and `crates/seal-agg/tests/zk.rs` check the proof shapes and salt widths.

### 0.8 Calldata of a direct proof

`encode.rs` (`encode_proof`, offsets in `Shape::head`), in order:

```
trace_commit[32] quotient_commit[32] random_commit[32]
opened values: random@ζ, trace@ζ, trace@ζg, chunk_0..7@ζ   (EF each, values ‖ hiding values)
fri_commit[32] × rounds, final polynomial (1 EF), query PoW witness (u32)
per query (17): leaf preimages of batches 0 (random), 1 (trace), 2 (quotient chunks), each
               row ‖ salt; then per FRI round the arity − 1 sibling values (EF) ‖ salt
Merkle siblings (32 bytes each): batches 0, 1, 2 interleaved (b0[k], b1[k], b2[k]), then the
               FRI rounds in order; each list in the order of a pruned multiproof walk over
               the sorted query indices
```

Witnesses of zero-bit grinding steps are always zero and are not encoded.

**Montgomery encoding.** Every field element is sent as its Montgomery form `a·2^32 mod p`,
as a little-endian u32. This is the byte form that Plonky3 hashes and observes
(`to_unique_u32`). So the verifier hashes calldata slices exactly as they arrive, and leaf
hashing needs no conversion. Challenges sampled from the transcript are canonical. The
verifier converts with `RINV`.

**Shapes** (`evm::Shape`, at P100T): TransactAir⟨2, 3⟩ has log n = 8, log LDE = 19 and FRI
arities 8, 8, 8 (§5.1); ConsolidateAir⟨8, 1⟩ has log n = 9, log LDE = 20 and arities 8, 8, 8, 2
(§6.9). Both have 8 quotient chunks.

**Size.** The proof bytes alone in the two transact fixtures are 79,264
and 79,456. The consolidation fixtures use 86,428 and 83,740 bytes. Calling
`verify` adds ABI encoding and public values (§5.3, §6.9). The sizes vary
with query collisions in the pruned paths. The verifier requires exact
consumption of the sibling stream.

### 0.9 Direct verifier design

`TransactVerifierP100T.verify(bytes proof, uint256[76] pv)` (§5) and
`ConsolidateVerifierP100T.verify(bytes proof, uint256[93] pv)` (§6.9) are generated from one
design. Each returns true, or reverts with `VerifyFailed(code)`:

| Code | Failure |
|---|---|
| 1 | Calldata length |
| 2 | Non-canonical element |
| 3 | Public value ≥ p |
| 4 | Proof of work |
| 5 | OOD point in the trace domain |
| 6 | Constraints |
| 7 | FRI final polynomial |
| 8 | Merkle |
| 9 | Duplicate leaf |
| 10 | Zero inverse |
| 11 | Data contract / shape |
| 12 | Constraint stage call |

**Algorithm** (the Rust `evm::verify::Verifier` mirrors each step):
1. Check the data contract's `extcodehash` and copy its main section to memory: the
   transcript seeds, the Frobenius constants, and tables of powers of the 2^(log LDE)-th root
   of unity, split into a low and a high table.
2. Replay the transcript (keccak over calldata slices): the public values, then α, ζ,
   α_pcs, one β per FRI round, the PoW check, and the query indices. Reject any
   non-canonical element first.
3. The constraint stage (`TransactConstraintsP100T` / `ConsolidateConstraintsP100T`, one
   STATICCALL, §5.1) folds the constraints at ζ, reading its constants from the data
   contract's constraint section:
   * the Poseidon columns: full rounds as Σ_j cube_j·V_j against α-power vectors, partial
     rounds through 36-variable affine maps computed offline;
   * every other constraint: the compiled constraint program (§5.1);
   * periodic columns and selectors, with one batched inversion.

   It returns `(folded, 1/Z_H(ζ), quotient(ζ))`, the quotient recombined from the 8 chunks.
   The verifier checks `folded · 1/Z_H(ζ) = quotient(ζ)`.
4. DEEP:
   * Pre-sum the opened values against α_pcs powers, once.
   * Each query then needs three unrolled dot products over its leaf rows.
   * One batched inversion covers all 17 × 2 denominators.
5. FRI:
   * Each fold of arity 2^k runs as k radix-2 steps, in the Montgomery domain, because
     folding is linear.
   * The inverse points come from the root-of-unity tables.
   * A query's leaf in a round is its sibling values and salt as sent, with the verifier's own
     folded value written canonically at its position. Folding reads the siblings modulo p;
     the commitment binds their bytes.
   * The fold must reach the final constant.
6. Merkle:
   * Sort the queries once.
   * Walk the three batch trees in lockstep, then the FRI trees one by one.
   * Duplicate indices share a path, and their leaves must agree.
   * The sibling stream must end exactly at the end of calldata.

**Representation.**
* Extension elements are packed in one word as five 51-bit lanes of canonical
  coefficients.
* Products accumulate lazily in a two-word "wide" form and are reduced once.
* Weights that are used repeatedly are stored pre-widened.

**Data contract.** Runtime code `0x00 ‖ blob`, immutable; both the verifier and the
constraint stage check its code hash (failure 11). Layout and sizes: §5.1, §6.9.

**Verifier comparisons.** The tests in §5.2 and §6.9 compare Plonky3,
the Rust mirror and Solidity on fixtures, intermediate values and mutations.
Agreement for all inputs remains a proof obligation.

## 1. Keys, notes and nullifiers

### 1.1 Domain tags and domains

Every first-block hash of the protocol is told apart from the others by a constant in a fixed
place: a Poseidon1 tag in lane 0 of its first permutation, or word 0 of a keccak256 preimage.
The untagged hashes, listed after the tables, are told apart by where they sit. The tables
are generated from `seal_core::domains` by `seal-stark gen-domains` (part of `just generate-verifiers`), and the tests
below fail if the code defines a tag or domain they lack, or if they are stale.

<!-- domains: generated by `seal-stark gen-domains` from seal_core::domains; do not edit -->

**Poseidon1 tags.** ASCII, read as a big-endian u32 (each < p), in lane 0 of the first
permutation of their hash:

| Tag | Value | Input, lane 0 first | Hashes | |
|---|---|---|---|---|
| `TAG_PK` | `0x504b3034` "PK04" | `TAG_PK ‖ sk ‖ 0^7` | public key | §1.2 |
| `TAG_PRE` | `0x50524534` "PRE4" | `TAG_PRE ‖ pk ‖ blind[7]` | precommitment | §1.4 |
| `TAG_NOTE` | `0x4e4f5434` "NOT4" | `TAG_NOTE ‖ pre ‖ asset[6] ‖ 0` | note commitment, first block | §1.4 |
| `TAG_NF` | `0x4e463034` "NF04" | `TAG_NF ‖ sk ‖ idx_lo ‖ idx_hi ‖ scope[5]` | nullifier key of a note | §1.5 |
| `TAG_NF_DUMMY` | `0x4e464434` "NFD4" | `TAG_NF_DUMMY ‖ sk ‖ idx_lo ‖ idx_hi ‖ scope[5]` | nullifier key of a disabled input | §1.5 |
| `TAG_PEND` | `0x50454e35` "PEN5" | `TAG_PEND ‖ pair ‖ rho[7]` | precommitment of a pending note | §1.7 |
| `TAG_NF_PEND` | `0x4e465035` "NFP5" | `TAG_NF_PEND ‖ pendPre ‖ scope[5] ‖ idx_lo ‖ idx_hi` | nullifier key of a pending note | §1.7 |

**keccak256 domains.** Word 0 of a fixed-width `abi.encode` of static types (one 32-byte
word per field):

| Domain | Word 0 | Words | Then | Defined in | |
|---|---|---|---|---|---|
| `CTX_TAG` | `bytes32("seal/transact-ctx-hint")` | 10 | chainId, pool, recipient, relayer, fee, actionHash, memoHash, hint, expiry | `TransactPV.sol`, `seal_core::statement::CTX_TAG` | §2.2, §6.2 |
| `SCOPE_TAG` | `bytes32("seal/scope")` | 3 | chainId, pool | `TransactPV.sol`, `seal_core::statement::SCOPE_TAG` | §1.6 |
| `INTENT_DOMAIN` | `keccak256("pq3.intent.dutch")` | 13 | chainId, adapter, IntentTerms (10 words) | `IntentAdapter.sol`, `seal_core::domains::INTENT_DOMAIN` | §4.3 |
| `RFQ_DOMAIN` | `keccak256("pq3.rfq")` | 7 | chainId, adapter, makerNote, takerNote, deadline, nonce | `RfqAdapter.sol`, `seal_core::domains::RFQ_DOMAIN` | §4.4 |
| `CALL_DOMAIN` | `keccak256("pq3.call.v1")` | 5 | chainId, factory, pool, keccak256(abi.encode(action)) | `CallAdapter.sol` | §4.15 |
| `CONVERT_DOMAIN` | `keccak256("pq3.convert")` | 5 | chainId, adapter, toPosition, ownerPrecommitment | `ConvertAdapter.sol` | §4.11 |
| `DOMAIN_TYPEHASH` | `keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")` | 5 | keccak256(name), keccak256(version), chainId, verifyingContract | `DepositAdapter.sol`, `SealDepositAddress.sol` | §4.8, §4.12 |
| `DEPOSIT_TYPEHASH` | `keccak256("DepositRequest(address owner,uint256 position,uint256 amount,bytes32 precommitment,uint256 minShares,bytes32 memoHash,bytes32 hint,address executor,uint256 maxFee,uint256 nonce,uint256 deadline)")` | 12 | the 11 fields of DepositRequest | `DepositAdapter.sol` | §4.8 |
| `RESCUE_TYPEHASH` | `keccak256("Rescue(address token,address to,uint256 fee,uint256 nonce,uint256 deadline)")` | 6 | the 5 fields of Rescue | `SealDepositAddress.sol` | §4.12 |

**EIP-712 domains.** `DOMAIN_TYPEHASH` above; the domain separator is
`keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256(name), keccak256(version), chainId,
verifyingContract))`:

| Contract | name | version | Primary type | |
|---|---|---|---|---|
| `DepositAdapter` | "Seal Deposit" | "1" | `DEPOSIT_TYPEHASH` | §4.8 |
| `SealDepositAddress` | "SEAL Deposit Address" | "1" | `RESCUE_TYPEHASH` | §4.12 |

**Key-derivation labels**, client side only (`clients/memo/src/memo.ts`, `seal_core::keys`; §1.2, §4.13);
`${…}` is filled in at run time:

| KDF | Key | Salt | Info | Derives | Used by |
|---|---|---|---|---|---|
| PBKDF2-SHA512 | the 24 words | `"mnemonic"` | — | the root seed (BIP39, 2048 rounds) | memo.ts, Rust |
| HKDF-SHA256 | root seed | `"seal.root"` | `"seal.root\|spend"` | the spending key `sk` (8 elements, `elems`) | Rust |
| HKDF-SHA256 | root seed | `"seal.root"` | `"seal.root\|xwing"` | viewing secret `vk` | memo.ts, Rust |
| HKDF-SHA256 | root seed | `"seal.root"` | `"seal.root\|recovery"` | recovery key `R` | memo.ts, Rust |
| HKDF-SHA256 | root seed | `"seal.root"` | `"seal.root\|link"` | payment-link root `Lk` | Rust |
| HKDF-SHA256 | root seed | `"seal.root"` | `"seal.root\|deposit-address"` | deposit-address root `D` | Rust |
| HKDF-SHA256 | `R` | `"seal.secret"` | `"seal.secret\|${kind}\|${chainId}\|${pool}\|${nonce}\|${index}"` | note secrets: `blind` and `rho` (7 elements, `elems`) | Rust |
| HKDF-SHA256 | `vk` | `"seal.xwing"` | `"seal.xwing\|${use}"` | X-Wing key seed (`use` = `viewing`) | memo.ts |
| HKDF-SHA256 | X-Wing shared secret | ct ‖ EK | `"seal.xwing.payload-key"` | envelope AEAD key | memo.ts |
| HKDF-SHA256 | X-Wing shared secret | ct ‖ EK | `"seal.xwing.payload-commitment"` | envelope key commitment | memo.ts |
| HKDF-SHA256 | `R` | `"seal.hint"` | `"seal.hint\|action\|${chainId}\|${pool.toLowerCase()}\|a:${bytesToHex(nullifier)}\|${digest}"` | hint keystream, 31 bytes | memo.ts, Rust |
| HKDF-SHA256 | `R` | `"seal.hint"` | `"seal.hint\|deposit\|${chainId}\|${pool}\|d:${nonce}"` | deposit-hint tag, 15 bytes | Rust |
| HKDF-SHA256 | `Lk` | `"seal.link"` | `"spend\|${chainId}\|${pool}\|a:${nf0}"` | a payment link's `sk` (8 elements, `elems`) | Rust |
| HKDF-SHA256 | `Lk` | `"seal.link"` | `"xwing\|${chainId}\|${pool}\|a:${nf0}"` | a payment link's viewing secret | Rust |
| HKDF-SHA256 | `D` | `"seal.deposit-address"` | `"nonce\|${chainId}\|${factory}\|${position}\|${maxFee}\|${maxFeeBps}\|${index}"` | a deposit address's 16-byte deposit nonce | Rust |

<!-- /domains -->

**Untagged hashes.** They hash no domain constant, by design (`OPEN_QUESTIONS.md` Q9,
decided); each is told apart by where it sits or by its length.
* Poseidon1 `compress(l, r)` of two digests: tree nodes (§0.3), the second block of `cm`
  (§1.4), `nf = compress(X, nk)` (§1.5, §1.7) and `pair = compress(recipientPk, refundPk)`
  (§1.7). Each sits at a fixed row of the AIR, whose inputs are a tagged hash's output or
  digests from fixed columns. No relation reads the output of one as the output of another:
  nullifiers are never leaves, a `pair` is only an input of the tagged `PEND` block, and a leaf
  is found at the fixed depth of 32. Two of them on the same input are the same function on the
  same input, not a collision, so the binding of each rests on the collision resistance of the
  truncated permutation (§0.2), as the tree's does.
* keccak256, on chain:
  * `memoHash = keccak256(memo)`: 1,502 bytes, not a whole number of words;
  * the EIP-712 digest `keccak256(0x1901 ‖ domainSeparator ‖ structHash)`: 66 bytes;
  * the release batch statement (§A.5) has 1,216 values of four bytes each,
    or 152 words of 32 bytes. The eight-slot example has 608 values, or 76 words.
* keccak256, client side (§4.13): the envelope's `scope = keccak256(chainId ‖ pool)` (2 words)
  and the hint's `keccak256(cmOut words)` (3 words, used only inside an HKDF info string).
* The STARK transcripts start from seeds that are part of each verifier key, pinned in the
  generated verifiers (§5, §A.9).

**Checks.**
* `seal_core::domains` (`cargo test --locked --manifest-path crates/Cargo.toml -p seal-core domains`):
  * the Poseidon1 tags are pairwise distinct, below p and ASCII, and every native input puts its
    tag in lane 0;
  * the keccak domains are pairwise distinct in word 0. Two preimages of one length therefore
    differ in word 0, and preimages of different lengths are different inputs;
  * the EIP-712 names are distinct, and the KDF salts and infos are prefix-free on their fixed
    parts, so no run-time value turns one label into another;
  * the hand-written contracts and `clients/memo` define exactly the listed entries, and the
    Rust crates none other (and every listed tag and `bytes32` domain). The scan covers `TAG_*` constants, 32-bit literals whose bytes are ASCII letters
    or digits, `bytes32(b"…")`, `keccak256("…")` outside `bytes4` selectors,
    `bytes32 constant … = "…"`, `utf8ToBytes("…")`, and literals starting `pq3.`, `pq3/`,
    `seal.` or `seal/`;
  * the Rust constants (`CTX_TAG`, `SCOPE_TAG`, `INTENT_DOMAIN`, `RFQ_DOMAIN`) are the listed
    ones, and this block and `seal-pool/packages/contracts/test/fixtures/seal/domains.json` are the rendered ones.
* `seal_air::constraints::note::each_row_accepts_exactly_its_tag_in_lane_0`: each tagged AIR row
  (`PK`, `PRE` with its kind bit, `CM1`, `NK` with its dummy bit, `NKP`) accepts exactly its
  own tag of the seven, and fails with lane 0 empty and the tag in lane 1.
* `seal-pool/packages/contracts/test/seal/Domains.t.sol` checks the contracts against `domains.json`: every listed
  Solidity constant, the two EIP-712 domain separators, and the parameters both sides share
  (p, the digest, asset, share and ctx limb counts and widths, `TAG_NOTE`, the depth, the modes,
  `REFUND_DELAY`).
* Encodings of public values, as property tests in Rust and forge fuzz tests:
  * `ctx` (§2.2): the preimage is injective `abi.encode`, the limbs are exactly its hash's bits
    0..240, and the Rust limbs equal the Solidity ones on a shared vector
    (`seal_core::statement` tests, `TransactPV.t.sol::test_ctx_matches_rust`);
  * `bytes32 ↔ 8 limbs` (§0.3): a canonical digest round-trips, and a word decodes exactly when
    every limb is < p (`seal_client::codec::digest_word_round_trips`,
    `Domains.t.sol::test_digest_limbs_round_trip`);
  * `positionId → 6 × 27-bit` (§1.3) and shares → 8 × 16-bit: every limb below its width, and
    the limbs reassemble the value (`seal_core::note::position_and_share_limbs_round_trip`,
    `Domains.t.sol::test_position_limbs_round_trip`);
  * canonicity: any public value ≥ p reverts at its index
    (`Domains.t.sol::test_non_canonical_value_reverts`). Every other public value is below p by
    its width: 27, 16 and 30-bit limbs, digests reduced in the field, the boolean `refund`.

### 1.2 Keys and note secrets (from the 24 recovery words)

An account is its 24 recovery words. Its key and the secrets of every note it keeps derive from
them, so the words and the chain's logs rebuild those notes (§4.14).

Field elements are canonical KoalaBear elements drawn by rejection sampling in `seal_core::keys`.

**Notation.**
* `HKDF(ikm, salt, info, n)` is HKDF-SHA256 (RFC 5869), with UTF-8 `salt` and `info` and `n`
  output bytes.
* `<chain>` is the chain id in decimal, `<pool>` the pool address as lowercase `0x` hex.
* A digest (a nullifier, a commitment) is written as the 64 lowercase hex digits of its `bytes32`
  encoding (§0.3).

**Root.**
* The words are a 24-word English BIP-39 phrase: 256 bits of entropy and an 8-bit checksum.
* Input is normalised: NFKD, lowercase, split on anything that is not a letter a–z (so a numbered
  printout reads back). It must be exactly 24 words of the list with a valid checksum.
* `seed = PBKDF2-HMAC-SHA512(phrase, "mnemonic", 2048 rounds, 64 bytes)`: the BIP-39 seed, with
  no passphrase.
* `K(label, n) = HKDF(seed, "seal.root", label, n)`.

**Field elements from bytes.** `elems(ikm, salt, info, n)`:
1. Read the output of `HKDF(ikm, salt, info, ·)` as 4-byte big-endian words `w_0, w_1, …`.
2. Drop each word's top bit: `x_j = w_j mod 2^31`.
3. Keep `x_j` if `x_j < p`, and reject it otherwise.
4. The first `n` kept values, in order, are the result.

* This is rejection sampling: each kept value is uniform in [0, p), with no modular bias. A word
  is rejected with probability (2^31 − p) / 2^31 ≈ 2^−7.
* The stream is HKDF's longest output, 255 · 32 bytes; an output of any length is a prefix of it.
  An implementation expands 64 bytes (16 words) first, and more only when those hold fewer than
  `n` kept values (probability about 2^−50 for `n = 8`).
* Fewer than `n` kept values in all 2,040 words would take more than 2,032 rejections. It is an
  error, and it never happens.

**Account keys.**

| Label | Bytes | Key |
|---|---|---|
| `seal.root\|spend` | stream | `sk = elems(seed, "seal.root", "seal.root|spend", 8)` |
| `seal.root\|recovery` | 32 | `R`: the key of note secrets and hints (below, §4.13) |
| `seal.root\|xwing` | 32 | the viewing secret, parent of the X-Wing viewing key (§4.13) |
| `seal.root\|link` | 32 | `Lk`: root of the payment-link keys |
| `seal.root\|deposit-address` | 32 | `D`: root of the deposit-address nonces (§4.12) |

* `sk` is 8 uniform elements (about 248 bits). `pk = out(TAG_PK ‖ sk ‖ 0^7)`.
* Spending authority is knowledge of `sk`. There are no signatures.

**Note secrets.**
```
secret(kind, nonce, index, n) = elems(R, "seal.secret", "seal.secret|<kind>|<chain>|<pool>|<nonce>|<index>", n)
```

| Kind | Nonce | Index | `n` | Secret |
|---|---|---|---|---|
| `deposit.rho` | deposit | 0 | 7 | `blind` of a deposited note: direct, sponsored (§4.8), or swept from a deposit address (§4.12) |
| `output.rho` | action | output slot `i` | 7 | `blind` of output `i` when it is a note of the actor's own key: the change, a split's other note, an unused zero-share output (§2.1), a consolidation's output (`i = 0`) |
| `payment.rho` | action | 0 | 7 | `rho` of a pending payment in output 0 (§1.7) |
| `credit.rho` | action | 0; RFQ `1 ≤ i < 8` | 7 | `blind` of the note credited to the actor by the action: an intent's `receivePrecommitment` (§4.3), a conversion's `ownerPrecommitment` (§4.11), or the note an RFQ counterparty pays (§4.4) |
| `request.rho` | request | 0 | 7 | `blind` of a `pre` handed to a payer |

| Nonce | Spelling | Source |
|---|---|---|
| action | `a:<64 hex>` | the action's first nullifier, `nf[0]` of its public values (§2.2, §6.2) |
| deposit | `d:<32 hex>` | 128 bits from OS randomness per deposit, or derived per deposit address (below); in the clear in the deposit hint (§4.13) |
| request | `q:<32 hex>` | 128 bits from OS randomness per payment request, kept with the request |

* **The action nonce is unique on chain.** The pool records every nullifier it accepts, dummies
  included (§1.5), so no two settled actions share `nf[0]`.
* **It needs no state.** It is in the `Transact` / `Consolidate` event, so a rebuild reads it.
* **It is known before proving:** from `sk`, `cm`, the index and the scope for a note, and from
  its `rho` for a dummy. Any slot order works; seal-pool-mono's rule that slot 0 holds an
  enabled input is not needed here.
* **Why not a counter.** A counter repeats when two devices act from the same state, or after a
  restore from an older copy, and then hands out the same `blind` twice. Two proofs of one action
  from the same input do derive the same secrets, but both spend that nullifier, so at most one
  settles (seal-pool-mono `KEYS.md` §8).
* **What the hint adds.** The secrets follow from `R` and the public nonce. The hint (§4.13)
  carries only what the chain does not show: the operation and the values the actor keeps.
* **No reuse with seal-pool-mono.** The `info` strings are seal-pool-mono's, but `<pool>` is this
  pool's address, so no `info` string is shared with seal-pool-mono's pool.

**Payment links** (pending notes to one-time keys, §1.7). For the funding action's first
nullifier `nf0`:
* the link's spending key is `elems(Lk, "seal.link", "spend|<chain>|<pool>|a:<nf0>", 8)`, and its
  `pk` is the pending note's `recipientPk`;
* its viewing secret is `HKDF(Lk, "seal.link", "xwing|<chain>|<pool>|a:<nf0>", 32)`.

Both depend only on `nf0`, and an action that never settles leaves `nf0` unspent: the next
link funded by the same note would get the same keys, and the holder of the first link could
claim it. So a link is handed over only once its funding action is on chain, and a link goes on
the direct route only, never in a batch slot (§B.4), which returns before it settles. The wallet
SDK refuses a link on the batch route and the app does not offer one.

**Deposit addresses** (§4.12). Address `i` of a position under one fee schedule:
* has the deposit nonce `n = HKDF(D, "seal.deposit-address",
  "nonce|<chain>|<factory>|<position>|<maxFee>|<maxFeeBps>|<i>", 16)`, with the factory in
  lowercase `0x` hex, the position id as its 32-byte word in lowercase `0x` hex (64 digits; it
  is not an address here, unlike seal-pool-mono's vaults), and the fees and index in decimal;
* has `precommitment = out(TAG_PRE ‖ pk ‖ secret(deposit.rho, d:<hex n>, 0, 7))` in its terms.
* The rescuer key is the wallet's (seal-pool-mono `KEYS.md` §2); it is outside the pool and the
  proofs.

**Never derived.**
* **ZK masks and Merkle salts** come from fresh OS randomness for every proof (`Profile::config`,
  §0.7), and never from the words.
* So do a dummy input's `rho` (§1.5; a dummy makes no note), the order of a consolidation's
  slots, and the 128-bit deposit and request nonces.

**Vectors.** `crates/seal-core/testdata/keys.json`, reproduced by `seal_core::keys::tests::vectors`:
* for seal-pool-mono's two vector phrases: the seed, `K("seal.root|spend", 64)`, `sk`, `pk`,
  `R`, the viewing secret, `Lk` and `D`;
* the secrets of every kind, with the `pre` or `pendPre` they make;
* payment-link keys, deposit hints and action hints, sealed and opened;
* the sampler on a stream that has rejected words.

The test also reproduces seal-pool-mono's seed, `R`, viewing secret and `Lk` for those phrases,
and its deposit and action hints, byte for byte.

### 1.3 Positions and shares

* **Asset id = position id.** The pool holds each token in one of two positions: idle, or
  supplied to Aave (yield-bearing). A note's `asset[6]` names the position:
  ```
  positionId = uint160(token) | mode << 160     mode 0 = idle, 1 = Aave; bit 161 reserved, 0
  asset[i]   = (positionId >> 27 i) mod 2^27,   i = 0..5   (little-endian 27-bit limbs)
  ```
  The packing is injective with no hash, and the contract computes it with shifts. ETH is
  `token = address(0)`. Limb 5 holds bits 135..161: the token's top 25 bits, then the mode
  bit (bit 25 of the limb), then the reserved bit.
* **The circuit treats `asset` as opaque.** It enforces equality of the limbs across every
  input and output commitment and nothing else; no asset limb is range-checked (§2.2), so
  the mode bit needed no change in the AIR. The contract derives `positionId` from
  `(token, mode)` at deposit, which is where the 162-bit range is guaranteed. A deposit
  needs a position the pool manager has listed (§4.9); listing is add-only, so a note's
  position never stops being spendable or withdrawable.
* **Conservation is per position.** An idle note and an Aave note of the same token are
  different assets, so no proof moves value between them. Switching position is a withdraw
  plus a deposit, both contract-side (§4.11).
* **Shares.** A note's value is always a number of **shares** of its position: for an idle
  position shares are token units (1:1); for an Aave position the contract converts at the
  current rate at deposit and at payout (§4.1). Shares are 128-bit:
  `shares[k] = (amount >> 16 k) mod 2^16`, 8 limbs of 16 bits.
  * 16-bit limbs cover exactly 128 bits and fill the 8 free lanes of the commitment's second
    block.
  * Limb sums of the conservation check stay below 2^19, far from p, so carries are tiny
    (§2.6).
* **A payout never burns shares for nothing.** An Aave payout converts
  `assets = shares · (A + 1) / (S + V)`, rounded down. When positive shares convert to 0
  assets (a dust amount against a large supply), the direct path (`transact`,
  `transactForAction`) reverts `AaveRedeemsZero` before anything is recorded, so the note
  stays unspent and its shares stay outstanding; a batch skips only that slot (`SKIP_AAVE`,
  §B.4). Issue #8.

### 1.4 Precommitments and commitments

```
pre = out(TAG_PRE ‖ pk ‖ blind[7])
cm  = compress(out(TAG_NOTE ‖ pre ‖ asset ‖ 0), shares)
```
* `blind` is 7 uniform elements (about 217 bits) that hide `pk` behind `pre`. A wallet derives
  it from its recovery words (`deposit.rho`, `output.rho`, `credit.rho` or `request.rho`, §1.2);
  the AIR and the pool see only `pre`.
* A **direct payment** to a SEAL address (§4.13) is the exception: its sender draws `blind` from
  OS randomness (each element a 32-bit word with its top bit dropped, kept when below `p`), pays
  the note to `out(TAG_PRE ‖ pk ‖ blind)` with the address's `pk`, and sends `blind` in the memo
  (role 6) and the payment file. The PRE row takes `blind` as a private witness, so the circuit
  does not change. Equal direct payments to one address get unrelated commitments. The sender
  knows the note's opening but not its nullifier, which needs the receiver's `sk` (§1.5).
* `deposit(token, amount, pre, mode, hint)` finishes `cm` with two permutations; the contract never
  sees `pk`. An output's `pre` is opaque to the AIR, so a sender pays to the recipient's
  `pre`, and delivers the note's opening in the memo (§4.13; its hash is in `ctx`, off circuit).

### 1.5 Nullifiers

`nf = compress(X, nk)` with `nk = out(tag ‖ sk ‖ idx_lo ‖ idx_hi ‖ scope)`,
`idx_lo = index mod 2^16`, `idx_hi = index >> 16`, and `scope` the pool's five scope elements
(§1.6):

| Input | `tag` | `X` |
|---|---|---|
| note (enabled, ordinary) | `TAG_NF` | `cm` |
| dummy (disabled) | `TAG_NF_DUMMY` | `rho` (8 random private elements) |

A pending note's nullifier key is different (§1.7).

* **Note:** `nf = H(TAG_NF ‖ sk ‖ cm ‖ index ‖ scope)`. It is deterministic per note (whatever
  proof spends it) and unlinkable without `sk`. The index makes two deposits of the same `cm`
  two spendable notes.
* **Dummy:** a disabled input still publishes a nullifier, `H(TAG_NF_DUMMY ‖ sk ‖ rho ‖ scope)`
  (the index lanes are the prover's, 0 by convention). It is unique and unlinkable, and the
  contract stores it like any other.
* **Domain separation.** The two keys differ in lane 0 of the permutation input, and the
  AIR ties that tag to the private dummy bit `d`. So a dummy nullifier equals a note's only
  through a Poseidon1 collision: a dummy cannot reproduce, and so cannot block, a real note's
  nullifier.
* **Same nullifier in both circuits.** TransactAir and ConsolidateAir derive `nk` from the
  same lanes, so a note has one nullifier whichever circuit spends it.

### 1.6 Scope

```
h     = keccak256(abi.encode(SCOPE_TAG, chainId, pool))      SCOPE_TAG = bytes32("seal/scope")
scope = [(h >> 30·i) mod 2^30 for i in 0..5]                 5 field elements, 150 bits
```
* `scope` is a public value of every transact and consolidation proof (§2.2, §6.2) and of
  every batch slot. The pool stores no scope: on every call it computes the expected one from
  the live `block.chainid` and its own address (`TransactPV.scope`), and rejects any other
  (`ScopeMismatch`, or `BatchContextMismatch` for a batch slot).
* **A changed chain id.** If the chain that hosts the pool changes its id and keeps its state,
  the expected scope changes, and with it the nullifier of every note. The nullifiers already
  spent no longer match, so a note spent before the change could be spent again against that
  chain's copy of the pool, out of the funds that back the notes still unspent there. A chain
  that keeps the original id is unaffected, and so are the funds on it. The ctx hash reads
  `block.chainid` too (§2.2), so a proof made before the change does not verify after it.
* **Why.** Note secrets may derive from a wallet's recovery words, so without a scope the same
  note on two chains (or in two pools) would have the same nullifier. With it, the nullifiers
  of one note in two pools are unrelated (seal-pool-mono's `P(3, scope, nk, cm)` does the same).
* **Size.** 150 bits keep two scopes apart against 2^75 work, which only domain separation
  needs: a scope collision would link one wallet's notes across two pools, and could never
  spend anything (nullifier sets are per pool).
* **One tree per pool.** Direct and batched transactions append to the same
  pool tree. The index in the nullifier is the note's leaf index in that tree,
  independent of the slot number in a batch.
* **Vectors.** `seal_core::note::tests::scope_vectors`: the scopes of chain ids 1 and 8453 for
  one pool address, and the nullifiers of one note at one index in both.

### 1.7 Reclaimable (pending) notes

A pending note pays a recipient who can claim it at any time, and lets the sender take it
back after 7 days. Payment links are pending notes to one-time keys.
```
pair      = compress(recipientPk, refundPk)
pendPre   = out(TAG_PEND ‖ pair ‖ rho[7])          rho: 7 uniform elements (payment.rho, §1.2)
cm        = compress(out(TAG_NOTE ‖ pendPre ‖ asset ‖ 0), shares)     as §1.4
nkPend    = out(TAG_NF_PEND ‖ pendPre ‖ scope ‖ idx_lo ‖ idx_hi)     idx as §1.5
nf        = compress(cm, nkPend)
```
* **Kind.** A note's kind is bound by the tag of its precommitment (`TAG_PRE` or `TAG_PEND`),
  so `cm` commits to it with no extra lane. An output's `pre` is opaque to the AIR (§1.4), so
  any output may be pending: the sender computes `pendPre`.
* **One nullifier for both spends of one leaf.** `nkPend` depends on the note and its leaf,
  not on the spender's key, so a claim and a refund of one leaf publish the same `nf`, and at
  most one of them settles. The sender and the recipient both know `pendPre` and the leaf, so
  either can compute the nullifier; third parties cannot.
* **One payment per leaf** (`OPEN_QUESTIONS.md` Q10, decided). The leaf index fills the two
  lanes after the scope, as in an ordinary note's key (§1.5). Whoever knows `pendPre` can insert
  another leaf with the same commitment, and that leaf is a separate payment with its own
  nullifier and its own 7 days: a refund of an older leaf, proved against an old root, never
  spends it. The AIR takes the index lanes from the accumulators that the `NK` row hashes and
  the path consumes (§2.5), so the leaf whose path the proof opens is the leaf whose index the
  key hashes. Test: `seal_core::pending::tests::a_second_leaf_with_the_same_commitment_is_its_own_payment`.
* **Spending.** An enabled input with the private kind bit `k = 1` proves
  `pk(sk) = recipientPk` when the public bit `refund = 0` (a claim), and `pk(sk) = refundPk`
  when `refund = 1` (a refund). `refund` is one public value per proof and applies to every
  pending input of the proof; ordinary inputs ignore it.
* **Timing (contract).** `rootTime: mapping(bytes32 => uint256)` holds the first registration
  time of each root (0: unknown; `knownRoot(root)` is a view over it). A proof with
  `refund = 1` requires `rootTime[root] + REFUND_DELAY ≤ block.timestamp`,
  `REFUND_DELAY = 7 days` (`RefundTooEarly`). Every root that contains the note was registered
  after the note was inserted, so a refund cannot be backdated, and no note timestamp is
  revealed. A proof against the current, uncommitted root commits it at `now`, so a refund must
  name a root committed earlier: the client proves against the leaves of that root (a prefix
  of the pool's leaves). A claim has no time limit.
* **Race.** A claim and a refund share the nullifier; whichever is included first wins and
  the other reverts `AlreadySpent`. Reference model and race tests: `seal_core::pending`.
* **Dummies are ordinary:** `d·k = 0`, so a dummy can never take a pending key and reproduce a
  pending note's nullifier.
* **Consolidation** spends ordinary notes only (its inputs are notes of its one key): a
  pending note is claimed by a transact first. This keeps ConsolidateAir's 64-row blocks.

## 2. The transact relation (`TransactAir<N_IN = 2, N_OUT = 3>`)

One circuit for withdraw, transfer, claim and refund of pending notes, and for swap or RFQ legs
settled by contract adapters (through `actionHash`, with no circuit change). One position per
proof.

Why one circuit for every action:
* **One anonymity set.** Every action looks the same on chain apart from `publicOut`,
  `pubAsset`, `refund` and the adapter; separate circuits would tell observers which kind of
  action ran.
* **Batching.** One slot layout lets one root key aggregate any mix of actions (§A, §B).
* **One verifier** to optimise, audit and deploy (§5).
* **Small cost of generality.** The constraint fold is evaluated once at ζ whatever the row
  count, and per-query work grows with the width and log(rows). The per-action costs that
  matter are storage (nullifiers and leaves), fixed by the uniform shape at 2 + 3.
* **Why not one proof per RFQ trade.** The two legs belong to two parties with separate
  secrets; one proof would need MPC. Two transact proofs bound to one `tradeHash` settle
  atomically (§4.4).
* **Why not a larger arity.** Each extra input adds a 32-level path and on-chain storage;
  merging many notes is the separate consolidation circuit (§6).

### 2.1 Uniform shape

Every proof publishes exactly `N_IN = 2` nullifiers and `N_OUT = 3` output commitments, all
indistinguishable from real ones.
* An input is **enabled** (a note in the tree, spent with its `sk`) or **disabled** (it
  publishes a dummy nullifier, §1.5, and skips membership). Which one is the private bit
  `d`; no public flag says an input is disabled.
* An enabled input is **ordinary** or **pending** (§1.7), the private kind bit `k`. A dummy is
  always ordinary (`d·k = 0`).
* An unused output is a real note with `shares = 0` and fresh blinding, owned by the prover.
  Its public commitment is the computed note hash. The commitment encoding admits all eight
  zero limbs, which also encode an empty tree leaf (§0.3).
* There is no public per-input flag at all; the one public bit is `refund` (§1.7), which
  applies to every pending input of the proof.

So withdrawals, transfers, claims, refunds, and swap or RFQ legs all share **one anonymity
set**: an observer cannot tell how many inputs or outputs were real, or which inputs were
pending.

**The three outputs** are the payment (output 0), the change (output 1) and the relayer's fee
note (output 2).
* The fee output is an ordinary output: the relayer gives the sender its `pre` off chain, and
  the sender pays it the fee in the same position. Unused, it is a zero-share note of the
  sender's, like any unused output. So a relayed private transfer reveals neither the asset
  nor the fee.
* The relayer checks `cmOut[2] = cm(relayerPre, asset, fee)` before it submits (it learns the
  opening through the memo, §4.13); the circuit and the pool do not single it out.
* The public fee (`fee` in `ctx`, paid from `publicOut`) remains for withdrawals.

### 2.2 Public values (76)

| Offset | Values | |
|---|---|---|
| 0 | `root[8]` | one root for all inputs |
| 8 | `nf[2][8]` | |
| 24 | `cmOut[3][8]` | payment, change, relayer fee note |
| 48 | `pubAsset[6]` | `asset` if `publicOut ≠ 0`, else 0 |
| 54 | `publicOut[8]` | 16-bit limbs, shares leaving the pool |
| 62 | `ctx[8]` | 30-bit limbs, bound by the transcript only |
| 70 | `scope[5]` | 30-bit limbs of the pool's scope (§1.6) |
| 75 | `refund` | boolean: pending inputs are refunded, not claimed (§1.7) |

**Private asset.** `asset` itself is private. It binds every input and output commitment,
so conservation is per position, but the chain learns it only when value leaves the pool:
`pubAsset = asset` if `publicOut ≠ 0`, and `pubAsset = 0` otherwise. A private transfer, or
an RFQ leg settled atomically by an adapter with `publicOut = 0`, so shows only nullifiers,
output commitments, `ctx`, the scope and `refund`.
* The AIR computes `z = [publicOut ≠ 0]` with an is-zero gadget. `s = Σ_k publicOut[k]` is
  zero exactly when `publicOut` is (each limb is range-checked to 16 bits, so the sum is
  below p). With a witness `inv`: `s·(1 − z) = 0` and `z = s·inv`. Then
  `pubAsset[m] = z·asset[m]`. Degree 2.
* An asset limb is not range-checked. Every note's asset descends from a deposit, where
  the contract derives it from `(token, mode)`, and a transact proof can only copy it.

**Context.**
```
h   = keccak256(abi.encode(CTX_TAG, chainId, pool, recipient, relayer, fee,
                           actionHash, memoHash, hint, expiry))
ctx = [(h >> 30·i) mod 2^30 for i in 0..8]
```
* `CTX_TAG = bytes32("seal/transact-ctx-hint")`.
* Types: `uint256` chainId, fee and expiry, `address` pool, recipient and relayer, `bytes32`
  actionHash, memoHash and hint.
* `actionHash = 0` for a plain withdraw or transfer; a swap or RFQ adapter binds its order
  through it. `memoHash` is the keccak256 of the memo, delivered off chain, that carries
  output openings (§4.13). Both cost nothing in the AIR.
* `ctx` is in no constraint. It is bound because the verifier observes every
  public value before it draws a challenge.
* **Encoding.** The preimage is `abi.encode` of ten static types: 320 bytes, one word per field,
  each right-aligned with zero padding. Every field is read back from its own word, so distinct
  contexts have distinct preimages (`seal_core::statement::ctx_preimage_is_injective_abi_encode`),
  and word 0 separates it from every other keccak preimage of ten words (§1.1).
* **Premise K240** (`OPEN_QUESTIONS.md` Q1). `ctx` keeps bits 0..240 of `h`
  (`ctx_limbs_are_the_low_240_bits`), so binding the context rests on keccak256 reduced mod
  2^240: finding a second context with the same `ctx` costs about 2^240 work, and any two
  contexts with one `ctx` about 2^120 (generic collision bound). Both exceed the protocol’s 100-bit design target (§0.6). The scope (§1.6) keeps 150 bits of its hash for separation only.

**Scope and refund** are in the AIR: `scope` fills the nullifier keys' free lanes (§1.5, §1.6),
and `refund` selects the key a pending input proves (§1.7). The pool checks `scope` against its
own (`ScopeMismatch`, §4.1).

### 2.3 Relation

The prover knows `asset`, and for each input `sk_i`, `d_i`, `k_i`, the opening of an enabled
input (`blind`, or for a pending note `recipientPk`, `refundPk` and `rho`; and `shares`),
`index_i`, `path_i`, `rho_i` of a disabled one; and each output's `(pre_j, shares_j)`. The AIR
enforces, for each input i:
1. `d_i, k_i ∈ {0, 1}`, `d_i·k_i = 0`, and `refund ∈ {0, 1}`.
2. The nullifier key `C_i`: for an ordinary input
   `nk_i = out(tag(d_i) ‖ sk_i ‖ index_i ‖ scope)` with `tag(0) = TAG_NF`,
   `tag(1) = TAG_NF_DUMMY`; for a pending one
   `nkPend_i = out(TAG_NF_PEND ‖ pre_i ‖ scope ‖ index_i)`.
   `nf_i = compress(X_i, C_i)` is public.
3. Ownership. Ordinary: `pre_i = out(TAG_PRE ‖ pk(sk_i) ‖ blind_i)`, with the same `sk_i` as in
   `nk_i`. Pending: `pre_i = out(TAG_PEND ‖ compress(recipientPk, refundPk) ‖ rho_i)` with
   `pk(sk_i) = recipientPk` if `refund = 0` (a claim) and `pk(sk_i) = refundPk` if `refund = 1`
   (a refund).
4. `cm_i = cm(pre_i, asset, shares_i)`, and unless `d_i`: `X_i = cm_i`, and `cm_i` is the
   leaf at `index_i` of the depth-32 tree under `root`. The index bits of the path are the
   index limbs hashed into the `NK` row and, for a pending input, into the `NKP` row.
5. If `d_i`: `shares_i = 0` (`X_i` is free, and the path unchecked).

For each output j: `cmOut_j = cm(pre_j, asset, shares_j)`, with `pre_j` opaque (an output may
be ordinary or pending, §1.7). And:

6. Every input, output and `publicOut` share is in [0, 2^128).
7. Conservation: `in_0 + in_1 = out_0 + out_1 + out_2 + publicOut` as integers.
8. `nf_0 ≠ nf_1`, so a note cannot be spent twice in one proof.
9. `pubAsset` as in §2.2.

A disabled input runs the same rows as an enabled one (a chain owned by `sk` with zero
shares), and an ordinary input the same rows as a pending one, so the trace shape never
depends on `d` or `k`.

**Fees.** The contract converts `publicOut` shares to a gross amount in underlying
units (§4.1), pays the gross amount less `fee` to the recipient, and pays the exact
`fee` to the relayer. A relayed transfer pays its relayer either privately, through output 2
with `publicOut = 0`, or publicly with `publicOut = fee`; a self-submitted one has
`publicOut = 0`.

### 2.4 Columns (207)

| Columns | Name | Contents |
|---|---|---|
| 0..164 | Poseidon1 | one permutation per row (`crates/seal-air/src/trace/poseidon.rs`) |
| 164 | `bit` | path direction |
| 165, 166 | `alo`, `ahi` | index accumulators |
| 167 | `d` | dummy bit of the current input |
| 168 | `k` | kind bit of the current input (0 ordinary, 1 pending) |
| 169..177 | `R[8]` | the current note's share limbs (rotated on range rows) |
| 177..185 | `S[8]` | running `Σ in − Σ out`, per limb |
| 185..193 | `C[8]` | the current input's nullifier key (`nk` or `nkPend`) |
| 193..199 | `asset[6]` | constant over the trace |
| 199..207 | `cmNonzero[8]` | inverse witness for the input commitment on its `CM` row |

### 2.5 Row schedule (256 rows, 138 used)

Each input segment has 48 rows, each output segment 10:

| Rows (input i at base 48 i) | Permutation input | Output | Checks |
|---|---|---|---|
| `NK` +0 | `tag(d) ‖ sk ‖ alo ‖ ahi ‖ scope` | `nk` | `d`, `k` boolean, `d·k = 0`; `(1 − k)·(C − out) = 0`; `sk` equals the next row's |
| `PK` +1 | `TAG_PK ‖ sk ‖ 0^7` | `pk` | `(1 − k·refund)·(lanes'[0..8] − pk) = 0`, `k·refund·(lanes'[8..16] − pk) = 0` |
| `PAIR` +2 | `recipientPk ‖ refundPk` (ordinary: `pk ‖ free`) | `pair` | next row's lanes 1..9 `= k·out + (1 − k)·lanes[0..8]` |
| `PRE` +3 | `TAG_PRE + k·(TAG_PEND − TAG_PRE) ‖ owner ‖ blind or rho` | `pre` | chained into the next row's lanes 1..9 |
| `NKP` +4 | `TAG_NF_PEND ‖ pre ‖ scope ‖ alo ‖ ahi` | `nkPend` | `k·(C − out) = 0`; lanes 14, 15 = `alo`, `ahi` (the `NK` row's index); lanes 1..9 → next row's lanes 1..9 |
| `CM1` +5 | `TAG_NOTE ‖ pre ‖ asset ‖ 0` | `c1` | chained into the next row's lanes 0..8 |
| `CM` +6 | `c1 ‖ R` | `cm` | `S += R`; `d·R = 0`; `cm` → next row's lanes 0..8 unless `d`; `Σ_j cmNonzero_j·cm_j = 1 − d` |
| `NF` +7 | `X ‖ C` | `nf_i` (public) | path level 0: the leaf is `X` |
| `PATH` +8..+39 | `(cur, sib)` or `(sib, cur)` | level node | accumulators; at +39, `(1 − d)·(out − root) = 0` and `alo = ahi = 0` |
| `RANGE` +40..+47 | 16 bits of limb t | | `Σ 2^b·bit_b = R[0]`; rotate `R` |

| Rows (output j at base 96 + 10 j) | Permutation input | Output | Checks |
|---|---|---|---|
| `CM1` +0 | `TAG_NOTE ‖ pre_j ‖ asset ‖ 0` | `c1` | |
| `CM` +1 | `c1 ‖ R` | `cmOut_j` (public) | `S −= R` |
| `RANGE` +2..+9 | | | as above |

| Rows | Contents |
|---|---|
| 126 `GAP` | idle: the last output's eighth rotation lands here, so the next row's `R` is free |
| 127..134 `RANGE` | `publicOut` limbs, rotated through `R` |
| 135 `CONS` | lanes 0..15: carry bits; `R = publicOut` |
| 136 `CONS2` | lanes 0..4: carry bits; lane 14: `z`; lane 15: `inv` |
| 137 `NEQ` | lanes 0..7: witness `w` with `Σ_j w_j·(nf0_j − nf1_j) = 1` |
| 138..255 | padding |

Every row computes a permutation. On `RANGE`, `GAP`, `CONS`, `CONS2`, `NEQ` and padding rows
the input lanes are free cells and the output is unused. `C` is kept from `NK` to `NF`
(`KEEP_IN`): `nk` for an ordinary input, `nkPend` for a pending one.

Registers are kept by transition constraints only where they are needed:
* `KEEP_IN` (every transition inside an input segment) keeps `d`, `k` and `C`, and drives the
  accumulators (`KEEP_IN·(acc' − acc) + W·bit' = 0`, so they also reset between inputs).
* `KEEP_R` (from a `CM` row to its first range row) keeps `R`.
* `asset` is kept on every transition; `S` changes only on `CM` rows (`S' = S + σ·R`), and
  starts at 0.

Selectors are 23 periodic columns of length 256 (`Layout::periodic_columns`): row types (`NK`,
`PK`, `PAIR`, `PRE`, `NKP`, `CM1`, `σ`, `CMI`, …), keeps, `RANGE`, `CONS`, per input `NF_i`,
per output `CMO_j`, per input pair `NEQ`. They are sparse, which the generated verifier
exploits by evaluating them as sums over their nonzero rows (§5.1).

### 2.6 Value checks

**Range (bits along rows, one limb per row).** A note's 8 limbs sit in `R`. On range row t,
the 16 input lanes are bits (`b·(b − 1) = 0`) with `Σ 2^b·lane_b = R[0]`, and `R` rotates
(`R'[m] = R[(m + 1) mod 8]`). After 8 rows `R` is back to the original, which the `CM` row
(for notes) or the `CONS` row (for `publicOut`) hashes or compares.

Why this layout:
* The bits reuse the permutation input lanes of otherwise idle rows. So they cost **no
  columns** and one degree-3 constraint per bit, against 16 extra bit columns per value for
  bits along columns.
* Rotation keeps the check on a single column `R[0]`, so the range rows need one selector
  instead of one per limb.
* Six values (2 in, 3 out, `publicOut`) × 8 rows = 48 rows fit in the 256-row trace, which
  the two 32-level paths and their 48-row segments already require.

**Conservation (3-bit carries over two rows).** `S` adds each input's limbs on its `CM` row and
subtracts each output's, so at the end `S[k] = Σ in_k − Σ out_k`. On the `CONS` row, for
k = 0..7:
```
S[k] + c_k − publicOut[k] = 2^16 · c_{k+1},   c_0 = c_8 = 0,
c_k = Σ_{b<3} 2^b · bit_{3(k−1)+b} − 3          (bits boolean; 21 of them)
```
* The 21 bits are the `CONS` row's 16 lanes and the `CONS2` row's first 5
  (`value::enforce_conservation_bits`, shared with ConsolidateAir, §6.6).
* **Honest carries fit.** A carry is the difference of two addition carries, in
  `[−N_OUT, N_IN − 1] = [−3, 1]` (the payout counts as an output). Three bits with offset 3
  cover it.
* **Soundness.** Every term is below 2^19 in absolute value, so each equation holds over the
  integers. Summing `2^{16k}` times equation k telescopes to
  `Σ in − Σ out − publicOut = 2^128·c_8 − c_0 = 0`.


**Enabled input commitment.** On each input `CM` row, the dot product
of the witness with the eight commitment limbs is `1 − d`. An enabled
input therefore has a nonzero digest. One inverse at any nonzero limb
suffices. The row's existing link passes this same digest into the
authenticated path. The check applies to the commitment regardless of
the number of shares.

### 2.7 Constraints

486 constraints, maximum degree 3, so 8 quotient chunks with ZK. They come from the modules
of `crates/seal-air/src/constraints` (`poseidon`, `merkle`, `note`, `value`, `register`,
`public`); the permutation is 148 of them, on every row. Each `enforce_*` function states its
count and degree, and a unit test checks both. The emission order is listed in
`seal_air::transact`, and `transact_constraint_dag_is_pinned` pins it (§3).

### 2.8 Proof system and measurements (P100T)

Profile P100T (§0.6): ZK uni-STARK (`HidingFriPcs`, salted MMCS, OS randomness), blowup 2^10,
17 queries, arity 8, 22-bit query PoW, keccak Merkle trees and transcript.

| | TransactAir⟨2, 3⟩ |
|---|---|
| Trace | 256 × 207 (138 rows used) |
| Constraints (max degree) | 486 (3) |
| Public values | 76 |
| Interactive round estimate (Plonky3, `Profile::security_of`) | **105 bits** (`p100t_security_of_transact_air`); 105.67 recomputed term by term, 103.22 with BCHKS25's count (`docs/hash-based/SOUNDNESS.md`) |
| Prove (native, multi-threaded, M4 Pro) | about 0.1–0.5 s; 0.31–0.67 s per proof in `seal-stark demo-transact` on a shared machine |
| Peak RSS of `seal-stark demo-transact` (two proofs) | 875–884 MB |
| Proof calldata (flat EVM encoding, §0.8) | 79,264–79,456 bytes (committed fixtures) |
| Prove in a browser (WASM, §7.5) | 1.2–1.8 s with threads, 5.9–12.0 s on one thread |

The proof size varies with query collisions in the pruned Merkle paths.

### 2.9 Tests

`crates/seal-core/src/tests_transact.rs`, `pending.rs`, `note.rs`, plus each module's unit
tests:
* Honest **proofs** verify (OS randomness): transfer (two inputs, payment + change),
  withdraw with input 1 disabled (a 1-input proof), relayed transfer (`publicOut = fee`),
  relayed withdraw with input 0 disabled. Each rejects a changed root, `nf`, `cmOut`,
  `pubAsset`, `publicOut` or `ctx`. A note spent in several proofs publishes one nullifier;
  every other published nullifier, dummies included, is distinct.
* Honest **traces**: either input disabled; both inputs disabled; carries
  at the 128-bit edges.
* **Rejected**, each at the expected row: wrong root; wrong nullifier; a share of `p − 10`
  (out of range, though it balances in the field); inflation by one share (in an output, and
  in `publicOut`); the same note twice; wrong `sk`; an input of another token; an output of
  another token; an idle input with an Aave output of the same token; idle and Aave inputs
  together; an idle note under the Aave position id; a dummy with shares; a dummy forged to
  reproduce a real note's nullifier; a dummy key with the note tag and the reverse (unit
  test); `pubAsset ≠ 0` with `publicOut = 0`; a wrong or hidden `pubAsset` with
  `publicOut > 0`.
* **Scope** (`note::tests::scope_vectors`): identical notes at identical indices in two
  scopes have different nullifiers; TransactAir and ConsolidateAir agree.
* **Pending notes** (`pending.rs`): keys bound to their path; an immediate claim; a refund one
  second early and at the deadline; a later root cannot backdate a refund; both orderings of a
  competing claim and refund; an unknown root.

### 2.10 Open points

* **Gas.** 207 columns and the periodic columns make the direct verifier heavy (about 2.94M
  execution, §5.3). The register `C` and the separate `asset` columns are the first
  candidates if size matters: they could move into permutation lanes with a denser schedule
  (§5.5).
* **Wider shapes.** The 3-bit carries cover `N_IN + N_OUT ≤ 8`, the payout being the ninth
  term (`Layout::new` asserts it).
* **Dummy nullifiers** are published like real ones, so the contract's nullifier set grows
  by `N_IN` per proof whatever the number of real inputs.

## 3. AIR crate layout

The AIRs live in their own crate, `seal-air`, split the way Miden VM splits its `air` crate:
layout and constraints apart from trace generation (the "processor") and from the prover.

| Path | Role |
|---|---|
| `crates/seal-air/src/params.rs` | Statement parameters: digest size, tree depth, domain tags |
| `crates/seal-air/src/trace/poseidon.rs` | The Poseidon1-16 column block (164 columns) and its named offsets |
| `crates/seal-air/src/constraints/poseidon.rs` | The permutation sub-AIR, on every row |
| `crates/seal-air/src/constraints/merkle.rs` | Path bits, path chaining, index accumulators |
| `crates/seal-air/src/constraints/note.rs` | Note and nullifier input shapes and row links |
| `crates/seal-air/src/constraints/public.rs` | Binding of trace cells to public values |
| `crates/seal-air/src/constraints/value.rs` | Range rows, running balance, conservation with carries |
| `crates/seal-air/src/constraints/register.rs` | Registers kept along rows |
| `crates/seal-air/src/trace/transact.rs` | TransactAir columns, schedule, public values, selectors |
| `crates/seal-air/src/transact.rs` | `TransactAir<N_IN, N_OUT>` |
| `crates/seal-core/src/trace/transact.rs` | Transact witness → trace and public values |
| `crates/seal-core/src/note.rs` | Keys, positions, notes and nullifiers, natively |
| `crates/seal-core/src/statement.rs` | The transact context and the pool's scope (§1.6, §2.2) |
| `crates/seal-core/src/pending.rs` | Pending notes natively, and the reference model of claims and refunds (§1.7) |
| `crates/seal-air/src/trace/consolidate.rs` | ConsolidateAir columns, 64-row blocks, public values, selectors |
| `crates/seal-air/src/consolidate.rs` | `ConsolidateAir<N_IN, N_OUT>` |
| `crates/seal-core/src/trace/consolidate.rs` | Consolidation witness → trace and public values |

Rules:
* Each `enforce_*` function documents its constraint count and degree (the symbolic degree
  multiple before the caller's row selector). Its unit test checks both with Plonky3's
  symbolic builder, and checks which constraint index a tampered cell violates.
* `seal-air` is `no_std` (with `alloc`).

**Acceptance: byte-identical behaviour.** The Solidity verifiers and the Rust EVM mirror
(`crates/seal-core/src/evm/structured.rs`) depend on the order and the exact expressions of the symbolic
constraints, not only on the relation. A refactor must keep them:
* `just check-generated` shows no diff in the generated contracts or the test vectors, and the
  committed fixtures still verify under the flat verifier and on chain. A regenerated
  fixture equals the committed one in every transcript value up to the proof-of-work
  witness, and with it the query indices: the grinding search is parallel and returns any
  valid witness.
* **Pinned DAG.** `transact_constraint_dag_is_pinned` (core, `tests_transact.rs`) pins the
  keccak of the Debug rendering of TransactAir⟨2, 3⟩'s 486 constraints, of its 23 periodic
  columns, and its width (207) and public-value count (76). Shared modules only gain
  functions; an existing function never changes.

## 4. Contract adapters

zkSwaps (intents), private RFQ and idle ↔ Aave conversion are contracts on top of SealPool.
They need no circuit or verifier change: an adapter's proof is an ordinary transact proof (§2)
whose `ctx` binds the adapter and a nonzero `actionHash`. Code: `seal-pool/packages/contracts/src/contracts/seal`
(`IntentAdapter`, `RfqAdapter`, `ConvertAdapter` §4.11), tests `seal-pool/packages/contracts/test/seal`. These
adapters are immutable and use no signatures. The RFQ and conversion adapters have no owner and
no fee; the intent adapter has one narrow power, the pool manager's fill fee (§4.9). The
reference solver `SealRouteSolver` (§4.10) and the deposit addresses (§4.12) build on the intent
adapter and on the plain `deposit`. Two contracts check an ECDSA signature, outside the proof
system: the sponsored-deposit adapter (§4.8, the owner's public wallet) and the deposit-address
rescue (§4.12).

### 4.1 `transact` and `transactForAction`

```
transact(proof, pv, recipient, relayer, fee, actionHash, memoHash, hint, expiry)
transactForAction(proof, pv, relayer, fee, actionHash, memoHash, hint, expiry)
```
Both run, in order (`_transact`): `block.timestamp ≤ expiry` (`Expired`); every public value
`< p`; the `ctx` recomputed from the arguments (§2.2, `ContextMismatch`); the scope equal to
this chain's and pool's (`ScopeMismatch`, §1.6); the root known, or the current root (then
committed in the call, §0.4; `UnknownRoot`); with `refund = 1`,
`rootTime[root] + REFUND_DELAY ≤ now` (`RefundTooEarly`, §1.7); `nf_0 ≠ nf_1`
(`DuplicateNullifier`) and both unspent (`AlreadySpent`); `publicOut = 0` requires
`pubAsset = 0` (`PublicAssetWithoutOutput`) and `fee = 0` (`FeeTooHigh`);
`verify(proof, pv)` (`InvalidProof`). Then both nullifiers are marked spent, the three output
commitments are inserted, `Transact(nf0, nf1, cm0, cm1, cm2, firstIndex, memoHash, hint)` is
emitted, and if `publicOut ≠ 0` the payout follows (§2.3, `Payout`).
* `transactForAction` has `recipient = msg.sender` in `ctx` and requires `actionHash ≠ 0`
  (`ActionRequired`). `publicOut` (possibly 0) is paid to the caller, less `fee` to `relayer`
  (the caller when 0).
* `transact` requires `actionHash = 0` (`ActionUnsupported`).
* Any account can submit a plain transact proof. Its public fee goes to the relayer address
  bound in `ctx`, or to the submitter when that address is zero.
* So a proof meant for an adapter runs only through that adapter: anyone else calling
  `transactForAction` is the recipient of a different `ctx` (`ContextMismatch`), and the plain
  path rejects any `actionHash`. The adapter in turn only runs it for the action it hashes.
* Adapter proofs (intents, RFQ, conversion) use `refund = 0`.

**Aave redemptions.** Let `Q = floor(shares · (A + 1) / (S + 10^6))` be the
single-withdrawal quote before burning shares. Here `A` is the pool's aToken balance
in underlying units and `S` is the position's share supply. Reject a zero quote,
a fee `F > Q` or a missing recipient for a positive net payout. Idle payouts remain
one underlying unit per share.

The pool checks the quote, split rounding and each positive reserve payee
before reducing the position's share supply. Both reserve withdrawals see
the reduced supply. The ETH route also burns before withdrawing WETH.
For a batch, the supply bound is checked outside the row's self-call.
The burn and reserve calls run together inside it. The pool records the
spend only after that call succeeds, so a skipped row can be retried.

For ERC-20 Aave positions the reserve pays each positive leg directly. The pool
checks both the withdrawal return value and the beneficiary's exact token balance
increase. Neither the pool nor the reserve's aToken can be a beneficiary of a
positive leg. If the recipient is the effective relayer, combine both legs. A single
beneficiary receives `Q`, including when the fee is zero or equals the quote. For
native ETH the reserve sends WETH to the pool for unwrapping. ETH payout and
deferred credits follow the existing rules.

For two distinct positive ERC-20 payments use one normalized income index `I`
for both calls. With `R = 10^27` and `U(x) = ceil(x · R / I)`, pay the recipient
`N = min(Q − F, floor((U(Q) − U(F)) · I / R))` and the relayer `F`. Reject
`N = 0`. At an unchanged index `I ≥ R`, the two payments use exactly `U(Q)`
scaled units. This maximizes the recipient's amount without exceeding the original
quote or its scaled debit. The gross `Payout.assets` is `N + F`. A failure of
either leg reverts the whole direct transaction. A batch uses the slot rule in §B.4.

`previewRedeem` returns the single-payment quote. `previewPayout` returns the
gross amount after split rounding for the given shares, recipient, effective
relayer and fee. The wallet computes the same amount locally using only public
totals and the reserve index at a single block. A wallet minimum checks that
estimate before proving. The proof binds shares and the fee, so the final amount
can still change with the reserve before inclusion.

**Stateful contract tests.** Foundry handlers track issued and spent shares independently of
the pool, and check idle backing, pending ETH and Aave custody over sequences of deposits,
withdrawals and fee claims. Adapter sequences check intent solvency and temporary allowances
after settlement. These use a mock verifier to isolate contract accounting, with separate
real-proof suites covering proof acceptance. See the suite mapping in MIGRATION.

### 4.2 ETH in Aave mode

`deposit(address(0), amount, pre, 1, hint)` wraps `msg.value` to WETH (an immutable constructor
argument; 0 disables it) and supplies it to Aave. The position id is `0 | 1 << 160`, its
assets the pool's aWETH balance. A payout withdraws WETH and unwraps it; the pool's
`receive` accepts ETH from WETH only. WETH itself has no mode 1 position (`BadMode`), so
aWETH backs exactly one position. The pool sets no deposit TVL cap for ETH or ERC-20
positions. The proof's amount bounds and Aave's reserve rules still apply.

### 4.3 Intents (`IntentAdapter`)

An intent authorizes a solver to sell a fixed number of position shares for a minimum
amount of the buy token. The owner sets a Dutch auction or a fixed limit price
(`startAmount = endAmount`). Creating the intent moves no funds. A fill publishes the
order terms and proof on chain and credits the owner with a new private note.

```solidity
struct IntentTerms {
    uint256 sellPosition;  uint128 sellShares;  uint256 buyPosition;
    uint128 startAmount;   uint128 endAmount;
    uint64  auctionStart;  uint64  auctionEnd;  uint64  expiresAt;
    bytes32 receivePrecommitment;  bytes32 nonce;
}

struct Intent {
    IntentTerms terms;
    bytes proof;
    uint256[76] pv;
    bytes32 memoHash;
    bytes32 hint;
}
```

**Order terms.** The solver submits the full `Intent`. The owner chooses the terms.

* `sellPosition` and `buyPosition` encode the token and mode as `token | (mode << 160)`.
  `sellShares` counts shares of the sell position. The solver receives the tokens
  those shares redeem for, which can differ from the share count in Aave mode.
* `startAmount` and `endAmount` are the owner's credits in the buy token's smallest
  units. All three times are Unix timestamps in seconds. A fill can occur before
  `auctionStart` and up to and including `expiresAt`.
* `receivePrecommitment` is the owner's precommitment for the bought note (§1.4).
  A distinct `nonce` gives otherwise identical terms a different order ID.

The order ID commits to the chain, adapter and ten fields of `terms` in declaration
order. Each field occupies one 32-byte ABI word.

```
INTENT_DOMAIN = keccak256("pq3.intent.dutch")
intentHash    = keccak256(abi.encode(INTENT_DOMAIN, chainId, adapter, terms))
```

**What the proof binds.** The owner's `proof` authorizes a withdrawal to the adapter.
Its 76 public values (`pv`, §2.2) include `pubAsset = sellPosition` and `publicOut = sellShares`.
Values `pv[62]` through `pv[69]` must match the eight limbs returned by the pool for
this chain and the following arguments.

```
ctx = pool.transactCtx(adapter, 0, 0, intentHash, memoHash, hint, terms.expiresAt)
```

The adapter is the recipient. The relayer and relayer fee are both zero. The order ID
is the action hash. The solver pays a separate fill fee on top of the owner's credit (§4.9).

`memoHash` is the Keccak-256 hash of the off-chain memo. The encrypted `hint` (§4.13,
op `0x06`) lets the owner recover change in output 1 and identify the bought note in
the same receipt. Each field is zero when omitted by the prover. The solver must pass
both values unchanged. The bought note's own `Deposit` event always has a zero hint.

**Price.** The adapter checks the start boundary first. At or before `auctionStart`,
`amountAt(t) = startAmount`. Otherwise, at or after `auctionEnd`, it equals `endAmount`.
If both timestamps coincide, the price changes immediately after that timestamp.
Between distinct boundaries the price is
`startAmount − ⌊(startAmount − endAmount)(t − auctionStart) / (auctionEnd − auctionStart)⌋`,
rounded in the owner's favour.

For example, halfway through an auction from 1,000,000 to 900,000 units, the owner
receives credit for 950,000 units. At 10 basis points the fee is 950 units, so the
solver owes 950,950 units.

**Admission** (`_check`; `validate` adds the read-only pool checks):
* `now ≤ expiresAt`;
* `sellShares ≠ 0`, `endAmount ≠ 0`, `startAmount ≥ endAmount`;
* `auctionStart ≤ auctionEnd ≤ expiresAt`;
* `sellPosition ≠ buyPosition`, `receivePrecommitment ≠ 0`;
* the proof's `pubAsset` and `publicOut` equal `sellPosition` and `sellShares`;
* `validate` also checks `ctx`, the root, both nullifiers, `buyPosition` (a valid, enabled
  position id that the pool lists) and the proof. It returns the intent hash, the owner's
  credit at the current price, and `buyAmount = credit + fee` (§4.9).

**Settlement.** Anyone can call `fill(intents, data)` with one or more intents.
The solver receives the sold tokens first and can trade them during the callback.
It must cover any shortfall, including fees. A successful `validate` cannot guarantee
that liquidity will be available when the solver fills the order.

1. For each intent, in order:
   * run its proof with `transactForAction`, paying the sold tokens to the adapter, which
     measures them by balance delta;
   * forward the tokens to the caller (the solver);
   * price the fill at this block: `credit = amountAt(now)` and
     `buyAmount = credit + ⌊credit · feeBps / 10000⌋` (§4.9).
2. If `data` is non-empty, call `IIntentSolver(msg.sender).intentCallback(fills, data)`.
3. For each intent:
   * take `buyAmount` from the caller. For an ERC-20 this is `transferFrom` with an exact
     balance check. For ETH it comes from `msg.value` or from ETH sent during the callback
     (the adapter's ETH balance less the accrued ETH fees);
   * keep the fee (`accruedFees[buyToken] += buyAmount − credit`);
   * `pool.deposit(buyToken, credit, receivePrecommitment, buyMode, 0)` creates the owner's
     note; the buy position's mode picks idle or Aave.
4. Refund any ETH left over to the caller, except the accrued ETH fees.

Any failure reverts the whole fill. With opposite intents in one call, the solver
can use each side's sold tokens to pay the other side's buy amount.

**Order fills and cancellation.** A fill spends the order's input nullifiers.
The owner can cancel an unfilled order by spending one of its input notes elsewhere,
for example in a self-transfer. The pool rejects any later spend of the same nullifier
(`AlreadySpent`). The adapter keeps no order status map. Removing a listing alone
cannot invalidate a proof.

**Several open orders.** The wallet can reserve one or two input notes per order.
It sets `publicOut` to `sellShares` and can return change. If the order pays for
a root commitment, the inputs must also cover the private fee note. The wallet
may split funds by self-transfer before placing an order. Each fill executes the
entire order, so separate fills require separate orders.

Orders using disjoint notes can fill, expire or be cancelled independently.
Two orders spending the same input cannot both settle. Attempting both in one
`fill` reverts that call. Distinct inputs do not imply unlinkability. Public
terms, amounts, submission timing and preceding splits can correlate orders.

* Tests: `IntentAdapterOrders.t.sol` (three orders filled, cancelled and expired independently;
  two orders filled in one call; two orders over one note, separately and in one call), and
  `scripts/hash-based/e2e.sh` (a split by self-transfer, then two real-proof orders filled in one `fill`).

### 4.4 RFQ (`RfqAdapter`)

Two parties trade privately. Each proves one leg: an ordinary transact proof whose output 0
is the note for the counterparty. The payer computes that note off-chain as
`noteCommitment(position, shares, counterpartyPre)` (§1.4), from the counterparty's
precommitment.

**Convention: a note is named by who receives it.**
* `makerNote` pays the maker: it is the taker leg's `cmOut[0]`.
* `takerNote` pays the taker: it is the maker leg's `cmOut[0]`.

```
RFQ_DOMAIN = keccak256("pq3.rfq")
tradeHash  = keccak256(abi.encode(RFQ_DOMAIN, chainId, adapter,
                                  makerNote, takerNote, deadline, nonce))
```
Each leg's ctx is `(recipient = adapter, relayer, fee, actionHash = tradeHash, memoHash,
hint, expiry = deadline)`. Each party supplies its own `memoHash` and `hint`. Both
proofs bind the same `tradeHash`, which can be computed before either proof is made.

**Receive precommitment.** A party picks its leg's inputs before it hands out the
precommitment the counterparty pays. That precommitment is a `credit.rho` owner of its first
input, `out(TAG_PRE ‖ pk ‖ secret(credit.rho, a:<nf0>, i, 7))` with `nf0` that input's nullifier
(§1.2) and `1 ≤ i < RFQ_DESKS = 8`. Its leg then spends that note as input 0, and its hint
(op 0x09, §4.13) lets the words rebuild the note it receives (§4.14). Index 0 is never handed
out: it is the `receivePrecommitment` of an intent over the same note (§4.3), which is public.

A precommitment is handed out once. Two requests that carried the same value could be linked by
it, also by two counterparties (desks) that compare them. The wallet's `rfqReceive` picks the
inputs, asks 1 to 7 desks for one trade, and gives each an index of that first input it has not
given out before. It records the index in the account document first
(`docs/protocol/ACCOUNT_STATE.md`), so a reload doesn't give it out again. Two copies of an
account that have not merged since can each give out the same index.

Once a note's seven indices are given out, each further desk gets a `request.rho` precommitment
(§1.2) with a random nonce. The words don't rebuild a note paid to one: `proveRfqLeg` saves it in
the account document, and a restore needs a copy of that document made since. `proveRfqLeg`
refuses a precommitment that is neither one of these requests nor a `credit.rho` owner of its
leg's inputs. A party that hands out precommitments before it chooses inputs, as the hosted maker
and the command-line wallet do, uses `request.rho` too, as earlier wallet builds did.

**`settle(makerLeg, takerLeg, terms)`**, open to anyone:
1. Check `now ≤ deadline` and `makerNote ≠ takerNote`.
2. Check the notes: `makerLeg.cmOut[0] = takerNote` and `takerLeg.cmOut[0] = makerNote`.
3. Apply the fee rule (below).
4. Check all four nullifiers: unspent in the pool and pairwise distinct. A pair that one
   party has already spent fails on storage reads, before any verification.
5. Run the maker leg, then the taker leg, through `transactForAction`. Both settle or
   neither does.

A leg bound to another trade (another nonce, deadline or notes) fails `ContextMismatch`. A
party backs out before settlement by spending an input of its leg.

**Relayer fee rule:**
* The maker leg has `publicOut = 0`.
* The taker leg has `publicOut = fee`:
  * either 0 (self-submitted, or relayed for free);
  * or a fee paid to a nonzero `relayer` from an **idle** position, where shares are token
    units. The whole `publicOut` is then the fee, and the adapter receives nothing.
* Aave positions cannot pay the fee, because their shares are not token units.
* A fee leg reveals its position and the fee amount.

### 4.5 What the chain sees

| | Intent fill | RFQ settle (no fee) | RFQ, taker pays relayer |
|---|---|---|---|
| Nullifiers, output commitments | 2 + 3 per intent, plus the bought note | 4 + 6 | 4 + 6 |
| Sell position and shares | public (`pubAsset`, `publicOut`) | hidden | the taker's position and fee only |
| Buy position, amount, owner's new `cm` | public (deposit) | hidden | hidden |
| Price terms | public (`IntentTerms` in `fill` calldata) | hidden | hidden |
| RFQ settlement terms | — | public commitments, deadline and nonce | same |
| Parties | hidden: owners appear only as precommitments; the solver is public | hidden | hidden; the relayer is public |
| Token movements | sold tokens to the solver, bought tokens into the pool | none | the fee to the relayer |
| Submitter, adapter | public | public | public |

Outside a fill the intent adapter holds only accrued fees. The RFQ adapter never holds funds.
The fill fee reveals nothing new: the fill's buy token and amount are already public.

### 4.6 Gas (mock verifier)

Measured by `seal-pool/packages/contracts/test/seal/AdapterGas.t.sol`: adapter and pool logic only, so it **excludes** each
proof's verification (one per intent, two per RFQ trade) and calldata. Each figure is the mean
of 8 warm runs, because a leaf insert costs one Poseidon compression per subtree it completes.
The mock Aave pool stands in for the real one.

| Flow | Gas |
|---|---|
| Intent fill: idle sell, idle buy | 379,143 |
| Intent fill: idle sell, Aave buy | 408,350 |
| Intent fill: Aave sell, idle buy | 365,999 |
| Two crossing intents in one fill | 715,884 |
| RFQ settle, no fee (two legs) | 315,938 |
| RFQ settle, taker pays a relayer | 324,325 |

These runs have no fill fee (`feeBps = 0`, §4.9); the listing check and `owed` added about
3–4k per fill. `test_gas_intents_fee_off_on` runs the intent fills alone, from one state,
without and with a 10 bps fee:

| Flow | No fee | 10 bps fee |
|---|---|---|
| Intent fill: idle sell, idle buy | 355,910 | 328,375 |
| Intent fill: idle sell, Aave buy | 407,030 | 374,420 |
| Intent fill: Aave sell, idle buy | 386,592 | 356,470 |
| Two crossing intents in one fill | 716,044 | 646,007 |

The fee-on column is lower only because `gasleft()` excludes refunds: without a fee the
adapter's buy-token balance goes 0 → `buyAmount` → 0 in every fill (a 20k store refunded only
in a real transaction); with a fee it stays nonzero. Transaction receipts (§4.7) include
refunds.

For comparison, a plain withdraw costs about 165k on the same basis (`SealPoolGas`). Add one
direct verification per proof.

The `SealPoolGas` steady-state fixture measures **110,801 gas** in idle ETH deposit execution
with Forge 1.5.1.

### 4.7 Gas with the real verifier

SealPool over TransactVerifierP100T and ConsolidateVerifierP100T (§5, §6.9) with real ZK
proofs at P100T: total transaction gas (intrinsic, calldata and execution, verification
included), the receipt's `gasUsed` in `just test-pool-e2e` on Anvil (fresh keys and proofs each run, so
about ±1%). The runs commit the root in a separate transaction first (`commitRoot`, about
1.0M); a proof against the uncommitted current root pays it inside `transact`.

| Flow | Gas |
|---|---|
| Deposit, warm: ETH idle / ERC-20 idle / ERC-20 Aave | 120,846 / 134,479 / 202,702 |
| Sponsored deposit, ERC-20 idle with permit, relayed (§4.8) | 407,390 |
| Transfer, self-submitted (no public payout) | 4,364,204 |
| Transfer, relayed, with a private fee note to the relayer (§2.1) | 4,557,171 |
| Pending note: claim / refund after 7 days (§1.7) | 4,460,049 / 4,471,726 |
| Withdraw, relayed: ERC-20 idle / ETH idle | 4,523,654 / 4,495,924 |
| Withdraw from Aave with yield | 4,642,895 |
| Intent fill, 10 bps fill fee (§4.9) | 4,690,222 |
| Intent fill, 2 open orders (2 proofs, §4.3) | 9,345,694 |
| RFQ settle (two proofs) | 8,898,396 |
| Consolidation, 3 notes + 5 dummies, relayed (§6.10) | 4,559,951 |

Forge (`seal-pool/packages/contracts/test/seal/SealPoolReal.t.sol` on `seal-stark fixture-pool`: execution with the touched accounts
cooled, plus `max(21000 + 4·tokens + exec, 21000 + 10·tokens)`): transfer 4,505,701, relayed
withdraw 4,449,593, Aave withdraw 4,514,177, intent fill 4,720,780, RFQ settle 8,925,869. Anvil
and forge differ by tree position (a leaf insert costs one compression per subtree it
completes) and by warm accounts.

The `verify` call alone is about 2.94M of execution (§5.3); the rest is calldata (about 77 KB
per proof), the intrinsic cost, and pool, adapter and token work. The fill fee's first
accrual in a token is a zero-to-nonzero store of `accruedFees` (about 22k); the first Aave
deposit of a position reads the aToken the listing cached (§4.9). `registerPosition`,
`setFee`, `activateFee` and `claimFees` are not measured with real proofs here.

### 4.8 Sponsored deposits (`DepositAdapter`)

The owner of public tokens signs a deposit; a relayer submits it, pays the gas and is paid in
the deposited token. Ported from seal-pool-mono's `SealDepositAdapter` (provenance:
`seal-pool/packages/contracts/src/contracts/seal/README.md`). No proof is involved: the adapter calls the pool's ordinary
`deposit(token, net, pre, mode, hint)` for the owner's precommitment, so the note is exactly
`noteCommitment(position, shares, pre)` (§1.4).

**ECDSA exception.** The owner's authorisation is an ECDSA signature checked with `ecrecover`. It authorises a public wallet, which is already an ECDSA account; it never
touches the proof system, the notes or their privacy, and a quantum forger of it could at most
spend that public wallet's tokens, which it could anyway. `scripts/hash-based/audit.sh` allows `ecrecover`
only in the files of its `ECDSA_ALLOWED` list (this adapter and the deposit-address rescue,
§4.12); every other curve or pairing name
still fails there, and the precompile-call check still covers every file. The pool, the verifiers
and the hasher stay curve-free.

**Signed request** (EIP-712, domain `name = "Seal Deposit"`, `version = "1"`, `chainId`,
`verifyingContract = adapter`; written inline, no library):
```
DepositRequest(address owner, uint256 position, uint256 amount, bytes32 precommitment,
               uint256 minShares, bytes32 memoHash, bytes32 hint, address executor, uint256 maxFee,
               uint256 nonce, uint256 deadline)
digest = keccak256(0x1901 ‖ domainSeparator ‖ keccak256(abi.encode(DEPOSIT_TYPEHASH, request)))
```
`position = token | mode << 160` (ERC-20 only: ETH cannot be pulled by a signature).
`memoHash` is bound and emitted (`SponsoredDeposit`) for the owner's wallet; the pool's
`Deposit` event has no memo. The domain is recomputed if the chain id changes (fork).

**`deposit(request, fee, signature, permitSignature)`**, callable only by `executor`:
1. `fee ≤ maxFee < amount`, `now ≤ deadline`, `nonce = nonces[owner]` (sequential).
2. `position` is a valid pool position (`positionId(token, mode) = position`), token ≠ 0.
3. The signature: 65 bytes `r ‖ s ‖ v`, `v ∈ {27, 28}`, `s ≤ n/2` (no malleable twin), the
   recovered signer nonzero and equal to `owner`.
4. The nonce is consumed before any token call.
5. If `permitSignature` is given (65 bytes), ERC-2612 `permit(owner, adapter, amount, deadline)`
   is tried and a failure ignored (a broadcast permit may be front-run); the allowance decides.
6. `transferFrom(owner, adapter, amount)`, checked by the balance delta (fee-on-transfer
   rejected); approve the pool for `net = amount − fee`, `pool.deposit`, reset the allowance to
   0; `shares ≥ minShares`; pay `fee` to the executor, checked by its balance delta; the
   adapter's balance is back to where it was.

Any failure reverts everything and leaves the nonce unused. `cancel()` burns the caller's next
nonce, so an unexecuted signed request can be revoked before its deadline.

**What the chain sees:** the owner, the position, the amount, the fee, the relayer and the new
commitment, as for a direct deposit (plus who paid the gas). The note's owner stays hidden
behind its precommitment.

**Gas.** Execution (adapter and pool, `seal-pool/packages/contracts/test/seal/DepositAdapter.t.sol`, warm, mean of 8, idle
position): **218,307** with a permit, **185,040** with an existing approval, against **122,463**
for a plain `SealPool.deposit`. On Anvil (`just test-pool-e2e`, receipt `gasUsed`, permit path, first
deposit of the position): **sponsored deposit (relayed) 407,416** (transaction total; the first deposit of a new token, so the token, pool, relayer and nonce slots are all cold).

**Tests** (`seal-pool/packages/contracts/test/seal/DepositAdapter.t.sol`): permit and approval paths (the note equals
`pool.noteCommitment`, the relayer receives the fee, the owner is debited `amount`, no residual
balance or allowance), zero fee, an Aave position with `minShares`, a front-run permit, cancel;
rejections: wrong signer, tampered field, replayed nonce, another chain, another adapter,
expired, wrong executor, fee above the cap, cap not below the amount, `minShares`, the high-s
twin, a bad `v`, a short signature, a zero signer, a bad permit length, no allowance, ETH, a bad
position, a fee-on-transfer token, a zero precommitment. `just test-pool-e2e` signs with an Anvil key as
EIP-712 typed data (`cast wallet sign --data`), checks it equals the signature over the
adapter's `depositDigest`, submits through the relayer and checks the note, balances and a
replay.

### 4.9 Pool manager: position listing and the fill fee

`POOL_MANAGER` is the privileged role for position registration and the
intent fill fee. Its address is fixed at deployment.

* **The address.** `SealPool`'s seventh constructor argument, immutable and nonzero
  (`ZeroManager`). `IntentAdapter` reads it from the pool at deployment (`POOL_MANAGER`).
* **Powers, and nothing else:**
  * **Add-only position listing.** `registerPosition(token, mode)` (manager only,
    `NotPoolManager`) lists `positionId(token, mode)` (§1.3; an unknown or disabled mode
    reverts as in `positionId`). An ERC-20 must have code and must be neither the pool nor an
    aToken of the pool's Aave market (a 50k-gas `POOL()` probe; an idle aToken position would
    share the Aave positions' balance) (`BadToken`). An Aave listing checks the reserve's
    aToken (code, underlying, pool) and caches it (`NoAaveReserve`). Listing twice reverts
    (`AlreadyRegistered`). `deposit` accepts only listed positions (`PositionNotRegistered`),
    so an intent's buy position must be listed too (`validate`: `BadBuyPosition`). **There is
    no function that unlists or disables a position**: spends, withdrawals, transfers,
    consolidation and batches never consult the list, so every note stays spendable and
    withdrawable.
  * **The zkIntent fill fee**, contract-side in `IntentAdapter`. No circuit or verifier
    change, and it reveals nothing new (the fill's buy token and amount are public).
    * `owed(credit) = (credit + fee, fee)`, `fee = ⌊credit · feeBps / 10000⌋`, in the buy
      token. The solver pays `credit + fee`; the owner's note holds exactly `credit`.
      `IntentFill` carries both `buyAmount` (what the solver pays) and `credit`.
    * `MAX_FEE_BPS = 25`, `feeBps` starts at `INITIAL_FEE_BPS = 0`.
    * `setFee(bps)` (manager only, `Unauthorized`; `bps > 25`: `FeeAboveMaximum`): a decrease
      or the same value applies at once (`FeeChanged`) and cancels a scheduled increase; an
      increase replaces any scheduled one and is activatable at `now + FEE_INCREASE_DELAY`
      (14 days; `FeeScheduled(bps, availableAt)`). `activateFee()`: anyone, once matured
      (`NoPendingFee`, `FeeNotReady(availableAt)`). Both are non-reentrant, so the fee cannot
      change inside a fill.
    * A fee change never invalidates an open intent: the terms fix the credit, and the fee is
      added on top of what the solver pays.
    * Fees accrue in the adapter per token (`accruedFees`, ETH as `address(0)`). The ETH a
      fill may use and the ETH it refunds exclude the accrued ETH fees. `claimFees(token)`:
      anyone, non-reentrant, pays the whole accrued amount to `POOL_MANAGER` only
      (`FeesClaimed`).
* **What it cannot do.** Pause, upgrade, move or recover funds, unlist a position, or charge
  on deposits, withdrawals, transfers, conversions, consolidation, batches or RFQ (none of
  them has a fee parameter). It cannot stop fills.
* **Deployments.** `scripts/hash-based/e2e.sh` deploys with Anvil account 5 as manager, lists the
  positions it uses (the sponsored-deposit token of §4.8 included), and runs its intent fill with a 10 bps fee (scheduled, 14 days passed
  with `evm_increaseTime`, activated by another account), claims it and lowers the fee back to
  0. `scripts/hash-based/e2e-batch.sh` and the forge fixtures make the deployer the manager and list the
  positions they use.
* **Tests.** `seal-pool/packages/contracts/test/seal/PoolManager.t.sol`: listing, the listing checks, deposit and
  intent buy into an unlisted position rejected, no removal path, the cap, the increase delay
  (before and at maturity), a decrease at once, an open intent filled after an increase and
  after a decrease, fee accounting in ERC-20, ETH and crossing fills and with a callback
  solver, rounding, and `claimFees`. Gas: `AdapterGas.t.sol` (§4.6), `SealPoolReal.t.sol`
  (`test_intent_fill_fee_on`, §4.7).

### 4.10 Route solver (`SealRouteSolver`)

The caller picks a route off chain, for example a Uniswap V3 `exactInputSingle` swap.
`SealRouteSolver` can fill without prefunding when the route turns the sold tokens
into enough buy tokens to cover the owner's credit and the fee (§4.3). The adapter
enforces the auction price. It does not compare routes or guarantee the best market price.

```
struct RouteCall { address target; bytes data; address token; uint256 allowance; uint256 value; }
fill(intents, route)   // calls IntentAdapter.fill(intents, abi.encode(route))
```
1. `fill` takes a transient lock and calls the adapter, which pays the sold tokens to the solver
   and calls `intentCallback(fills, data)`. The callback runs only when its caller is the adapter
   **and** the lock is held (`Unauthorized`).
2. Each step: its selector must not be refused; `token ≠ 0` exactly when `allowance ≠ 0`
   (`InvalidAllowance`); approve `target` for exactly `allowance`, call `target` with `value`,
   reset the approval to 0. A failing step reverts `RouteFailed(step, reason)`.
3. Then the callback approves the adapter for the sum of ERC-20 `buyAmount`s per token
   (accumulated over fills), and sends the ETH `buyAmount`s to the adapter.
4. After the adapter returns, `fill` resets the adapter approvals and pays the caller the
   solver's whole balance of every sold and bought token, and all its ETH (the caller's margin).

**Refused top-level selectors** (`refuses`): ERC-20 `transferFrom`, `approve`, `increaseAllowance`; ERC-2612
and DAI `permit`; ERC-1363 `transferFromAndCall` (2) and `approveAndCall` (2); Permit2 `approve`,
`permit` (single, batch), `transferFrom` (single, batch), `permitTransferFrom` (single, batch),
`permitWitnessTransferFrom` (single, batch). The filter also refuses `multicall(bytes[])`,
`multicall(uint256,bytes[])` and Multicall3's `aggregate`, `tryAggregate`, `blockAndAggregate`,
`tryBlockAndAggregate`, `aggregate3` and `aggregate3Value`. The list is non-exhaustive.
Route targets can execute other calls with the solver's authority.

**Custody boundary.** The solver must have no standing allowances (incoming or outgoing),
balances or privileged roles. Never send it tokens, grant it an allowance or assign it a
privileged role. The solver resets the per-step and adapter allowances it grants itself.
Balances left on it can go to a later filler.

ETH: sold ETH arrives natively (`receive`); a route wraps it with a `value` step
(`WETH.deposit`), and unwraps bought WETH with `WETH.withdraw` before the callback pays the
adapter.

Gas (`seal-pool/packages/contracts/test/seal/SealRouteSolver.t.sol`, mock verifier and the fixed-rate `MockSwapRouter`, mean of 8):
one intent with one swap **539,252**; two crossing intents with one net swap **972,242**
(compare §4.6 for the adapter alone). Mainnet fork (`seal-pool/packages/contracts/test/seal/AdaptersFork.t.sol`,
real Uniswap V3 SwapRouter02, cold accounts): one USDC → WETH intent **630k**.

### 4.11 Private idle ↔ Aave conversion (`ConvertAdapter`)

Moves value between the two positions of one token, `(token, idle)` and `(token, Aave)`, with no
address of the owner on chain.

```
CONVERT_DOMAIN = keccak256("pq3.convert")
convertHash    = keccak256(abi.encode(CONVERT_DOMAIN, chainId, adapter, toPosition, ownerPrecommitment))
convert(proof, pv, relayer, fee, toPosition, ownerPrecommitment, memoHash, hint, expiry)
```
**The owner's proof** spends the notes to convert: `publicOut = shares` of `pubAsset = from`,
`ctx = (recipient = adapter, relayer, fee, actionHash = convertHash, memoHash, hint, expiry)`, change
as in any withdraw.

**`convert`**, open to anyone:
1. `publicOut ≠ 0`; `toPosition = from XOR 1 << 160` (same token, other mode; `NotTheOtherMode`);
   `fee = 0` when `relayer = 0` (with relayer 0 the pool would pay the fee to the adapter).
2. `transactForAction` with the arguments above: the pool pays `assets − fee` to the adapter and
   `fee` to the relayer; the adapter measures what it received by balance delta (`NothingWithdrawn`
   if 0). An Aave `from` is withdrawn from Aave; ETH arrives unwrapped (the adapter's `receive`
   accepts ETH from the pool only).
3. `pool.deposit(token, received, ownerPrecommitment, toMode, 0)` (ETH with `value`; the pool wraps
   ETH for Aave). ERC-20: approve exactly `received` before, reset to 0 after. The adapter's
   balance must be back where it was (`InexactDeposit`).

The proof binds the target position and precommitment, so neither can be changed; a proof run by
anyone else fails `ContextMismatch`. What the chain sees: `from`, `publicOut`, `toPosition`, the
amount, and the new note's commitment and shares; the owner appears only as a precommitment.

Gas (`seal-pool/packages/contracts/test/seal/ConvertAdapter.t.sol`, mock verifier and mock Aave, mean of 8, verification excluded):

| Conversion | Gas |
|---|---|
| ERC-20 idle → Aave | 365,953 |
| ERC-20 Aave → idle | 328,851 |
| ETH idle → Aave | 355,259 |
| ETH Aave → idle | 322,755 |

Mainnet fork (real Aave V3, cold accounts): USDC idle → Aave 481k, Aave → idle 445k; ETH idle →
Aave 426k, Aave → idle 442k. Add one direct verification (§5.3).

### 4.12 Deposit addresses (`SealDepositAddressFactory`, `SealDepositAddress`)

One fresh, ordinary-looking address per deposit: an exchange pays it like any address, and
anyone then sweeps it into a private note for its owner, for a capped fee.

```
struct DepositTerms { uint256 position; bytes32 precommitment; bytes32 hint; uint128 maxFee; uint16 maxFeeBps; address rescuer; }
args     = abi.encode(terms)                              // 192 bytes
initcode = 0x61 ‖ uint16(len(args) + 45) ‖ 0x3d81600a3d39f3363d3d373d3d3d363d73 ‖ implementation
           ‖ 0x5af43d82803e903d91602b57fd5bf3 ‖ args      // OpenZeppelin Clones 5.2
address  = CREATE2(factory, salt = 0, keccak256(initcode))
feeCap(amount) = min(maxFee, ⌊amount · maxFeeBps / 10000⌋)
```
The factory validates the **terms** in `argsOf` before predicting an address or sweeping it.
The precommitment must be nonzero and canonical (§1.4), `maxFeeBps ≤ 1000` (10%) and
`rescuer ≠ 0`. The position must match `pool.positionId(token, mode)` and be registered by
the pool manager (`pool.registered`, §4.9, `PositionNotRegistered`). The registry is add-only.
On every chain the factory requires idle mode (`IdlePositionRequired`) so a freeze or supply
cap at Aave cannot block a sweep after the sender has funded the address.

**`sweep(terms, fee)`**, open to anyone: deploys the clone if it has no code (CREATE2 keeps what
the address received before), then the address deposits its whole balance of the position's
token (ETH for token 0) less `fee` with `pool.deposit(token, net, precommitment, mode, hint)` and pays
`fee` to the caller. `fee < amount` and `fee ≤ feeCap(amount)`; ERC-20 approval exactly `net`,
reset to 0 after; no residue may remain.

**ETH.** Before its first sweep or rescue an address has no code and accepts ETH from anyone. Once
deployed, an ETH address accepts ETH from anyone, and an ERC-20 address accepts ETH only from the
pool. So a mistaken ETH transfer from a wallet or an exchange to a deployed ERC-20 address fails at
its sender. The address accepts a SEAL ETH withdrawal and the rescuer can move that ETH.
For an ETH rescue, the address adds any outstanding `pool.pending` credit to its
balance when checking the signed fee. It then consumes the nonce and calls `claim` if a credit
remains. A prior `claimFor` moves the same ETH into the balance, so the rescue pays it only once.
A failed payment rolls back the rescue, including the nonce and any claim it made.

An address keeps the implementation of the factory that issued it. Deployed ERC-20 addresses
from earlier factories refuse ETH even from the pool. A payout deferred to one of those
addresses remains unclaimable while it refuses ETH.

A deployed address is an ERC-1167 proxy that delegates every call, and a cold delegate call costs
2,600 gas (EIP-2929), more than the 2,300-gas stipend of Solidity's `transfer` and `send`. So once
an ETH address has been swept, a stipend payment to it fails at its sender, unless the
implementation is already warm in that transaction. Senders that forward gas are not affected.

**`rescue(terms, request, signature)`** moves a token sent by mistake. The rescuer signs
an EIP-712 message (domain `SEAL Deposit Address`, version `1`, chain id, the address) over
`Rescue(address token,address to,uint256 fee,uint256 nonce,uint256 deadline)`. The address checks
the deadline and the sequential nonce. It reads balances and checks the fee before consuming the
nonce, then claims any applicable credit and pays the submitter and recipient.
The signature is 65 bytes `r ‖ s ‖ v` with low `s` and `v ∈ {27, 28}`.

Rescue cannot move the bound token (ETH for an ETH address) or reduce its balance. The
destination cannot be the zero address, the deposit address, the pool, the factory, the
implementation or the token itself. Only a sweep into the pool can move a correct deposit.

Rescue derives the address from `abi.encode(terms)` alone and checks only `rescuer ≠ 0`, then the
signature. CREATE2 binds every term, so it skips the registry and mode checks of `argsOf`. A
factory deployed at the same address on another chain gives the same deposit addresses, and
there the position may not be registered or its token may have no code. Sweeps and predictions
still refuse such terms (`PositionNotRegistered`), but the rescuer can move anything else sent
there. Rescue never moves the bound token there either, and a bound token with no code counts as
a zero balance. Where that pool registers the position, a sweep moves the bound token into it as
the owner's note, under the issuing chain's hint and precommitment, which the owner's wallet
there reads (§4.13); the owner's own wallet can send that sweep with a zero fee. The
signature's domain uses the chain where the rescue runs. The rescuer key is the one in the terms,
which the wallet derives with the chain that issued the address (§1.2). Earlier factories run the
`argsOf` checks in `rescue` too, so they rescue only where the position is registered.

**ECDSA exception** (the second, after §4.8). The rescue's `ecrecover` is allowed only in
`seal-pool/packages/contracts/src/contracts/seal/deposit-addresses/SealDepositAddress.sol` (the `ECDSA_ALLOWED` list of `scripts/hash-based/audit.sh`, which
still rejects every other curve or pairing name there; the precompile-call check covers every
file).
The signature authorizes only the rescue of unbound assets. For ETH, this includes collecting
the address's own deferred pool payment. A forged signature cannot spend a note, change a
nullifier or redirect a deposit of the bound token.

The gas figures below average eight runs with a warm pool and factory in
`seal-pool/packages/contracts/test/seal/SealDepositAddress.t.sol`.

| Flow | Gas |
|---|---|
| First sweep, ERC-20 idle (deploys the address) | 235,728 |
| Later sweep, ERC-20 idle | 158,103 |
| First sweep, ETH idle | 209,653 |
| First rescue, ERC-20 (deploys the address) | 131,853 |

The first USDC idle sweep used 266,574 gas on the Ethereum fork at block 26,678,783.
A sweep appends a leaf like any deposit (§4.7). `commitRoot` is separate.

### 4.13 Memos (off chain, bound by `memoHash`)

Each proof binds the envelope hash and a distinct 32-byte recovery hint in its context.
The receiver obtains the 1,502-byte sealed envelope off chain. The pool emits the
hash and the symmetric hint in each settled action's event. A sender with the
recovery words can read the action hint from that event.
The [SDK](../../seal-pool/packages/sdk/src/stark/memo.ts) and the
[reference client](../../clients/memo/src/memo.ts) use X-Wing (ML-KEM-768 and X25519),
HKDF-SHA-256 and ChaCha20-Poly1305. Both writers require a 32-byte viewing secret for
key derivation and 64 fresh random bytes per encapsulation. They check the recipient
key even when the caller supplies the raw bytes. The ML-KEM coefficients must be below
3,329. The X25519 coordinate must be below 2²⁵⁵ − 19 in little-endian encoding and must
pass the low-order check. The [published vectors](../public/spec/seal-xwing-vectors.json)
include rejected keys and byte-exact envelopes. The proofs and contracts bind the memo
hash. They do not validate the encryption or guarantee recipient anonymity.

**Delivery.**
* The sender builds the memo, proves with `memoHash = keccak256(memo)`, and hands the memo with
  the proof to whoever needs it: the recipient, and the relayer that submits the proof (which
  can pass it on, for example to a memo store indexed by `memoHash`).
* A receiver takes the `memoHash` of each `Transact` / `Consolidate` event, fetches the memo by
  that hash, checks `keccak256(memo) = memoHash`, and opens the envelope with its viewing key.
  A memo that does not hash to the bound value is ignored.
* A mined transaction can precede publication. An unavailable envelope gives
  the recipient no evidence about who was paid. Recovery depends on retaining
  an opening or obtaining it later (§4.14).

The **envelope** has the following fields:

| Bytes | Field |
|---|---|
| 1 | Format byte `0x02` (the X-Wing suite) |
| 1,120 | KEM ciphertext |
| 12 | Nonce |
| 32 | Key commitment |
| 337 | Encrypted 321-byte plaintext and a 16-byte tag |

* It is encrypted to the receiver's 1,216-byte viewing key. The key and the key commitment
  come from `HKDF-SHA256(ss, salt = ct ‖ EK, "seal.xwing.payload-key" | "…-commitment")`, and
  the whole 1,165-byte header is the AEAD's additional data.
* The first encrypted byte selects one of three roles.
  * **Role 3**, seal-pool-mono's "direct" layout:
    `0x03 ‖ scope ‖ position ‖ value ‖ precommitment ‖ salt ‖ random padding` (160 bytes).
  * **Role 5**, a pending payment (§1.7) to the receiver's own key:
    `0x05 ‖ scope ‖ position ‖ value ‖ precommitment ‖ refundPk ‖ rho ‖ random padding` (132
    bytes). `refundPk` is a digest's `bytes32` (§0.3); `rho` is its 7 elements, each a big-endian
    32-bit limb. Every limb is below `p`, or the plaintext carries no note.
  * In both, `scope = keccak256(chainId ‖ pool)`, `position` is the position id, `value` the
    note's shares and `precommitment` the note's `pre` or `pendPre`. A role-3 `salt` is 0: this
    pool's notes have none.
  * **Role 6**, a direct payment to the receiver's own key:
    `0x06 ‖ scope ‖ position ‖ value ‖ precommitment ‖ blind ‖ random padding` (164 bytes).
    `blind` is 7 elements, each a big-endian 32-bit limb below `p`, or the plaintext carries no
    note.
  * Role 4 is not used: seal-pool-mono's vectors reject it as an unknown role.
* The receiver finds the note's `cm` among the pool's leaves:
  * role 3: from the `pre` it handed out (an RFQ leg's);
  * role 5: from `pendPre = out(TAG_PEND ‖ compress(pk, refundPk) ‖ rho)` with its own `pk` as
    `recipientPk`, which must equal the memo's `precommitment`. It then holds the payment to
    claim, as if its payment file had arrived; the file is only a fallback.
  * role 6: from `out(TAG_PRE ‖ pk ‖ blind)` with its own `pk` and the memo's `blind`, which must
    equal the memo's `precommitment`. It stores the note with that `blind`, ready to spend; a memo
    whose `blind` does not rebuild it is ignored.
* A transfer to a SEAL address is the sender's choice. **Reclaimable** pays a pending note and
  seals role 5; **direct** pays an ordinary note to a fresh `pre` of the address's `pk` (§1.4) and
  seals role 6, with no claim and no refund. Every other memo seals role 3: a payment link's holder takes the opening
  from the link.
* Each action seals the output that leaves the sender: output 0 of a transfer or RFQ leg. An
  action with no such output (withdraw, intent, consolidation, a split) seals one of its own
  outputs to the sender's own viewing key, so every memo has the same shape.

**SEAL addresses.** An account hands out one address, the same on every network. It carries
what a payer needs for both kinds of payment: the owner's `pk`, and the viewing key for the
memo. It holds no precommitment: a direct payer draws one for each payment (§1.4).

| Bytes | Field |
|---|---|
| 1 | Suite byte `0x02` |
| 32 | `pk`, as a digest's `bytes32` (§0.3) |
| 1,189 | The 1,216-byte viewing key, packed: the three 384-byte ML-KEM-768 polynomials as 375-byte big-endian base-3329 numbers, then ρ (32) and the X25519 key (32) verbatim |
| 4 | Checksum: the first 4 bytes of `keccak256("SEAL address" ‖ the 1,222 bytes above)` |

* **Text.** `SEAL_`, then the 1,226 bytes in base 52 with the digits `A`–`Z`, `a`–`z`: 175
  blocks of 7 bytes as 10 letters each and a last block of 1 byte as 2 letters, each block a
  big-endian number written with leading `A`s. Then one Luhn mod 52 check letter over those
  1,752 letters (Luhn's doubling, with 52 for 10). 1,758 characters, with no symbols: a double
  click selects the whole address. Readers drop whitespace, so a wrapped paste reads.
* **Checks, in order**, each with its own error: the prefix, the length, the alphabet, the check
  letter, each block below its maximum, the suite byte, the checksum, `pk` canonical
  (every limb below `p`), and the viewing key (each coefficient below 3,329, and a valid X-Wing
  key).
* The check letter catches every single changed letter and every swap of two neighbours except
  `A` ↔ `z`, before any hashing. The checksum catches the rest with probability 1 − 2^−32.
* A `0x…` address or `direct_…` request of an earlier build is refused at every input. Contacts
  and history that hold one still load; the app marks such a contact as needing its new SEAL
  address and does not pay it.
* **Unlinkability.** Equal direct payments to one address get unrelated commitments: each `pre`
  hides `pk` behind a fresh blind, so holding the address does not let anyone find payments to it
  among the pool's leaves. The sender knows the note's opening but not its nullifier, which needs
  the receiver's `sk`, so it cannot see when the note is spent.
* **Vectors.** `docs/public/spec/seal-address-vectors.json`: the encodings of both vector
  accounts' addresses with their keys and bytes, an address at the field's edge (every `pk` limb
  `p − 1`), check-letter cases and one rejected address per problem; and role-6 direct payments
  (blind, `pre`, `cm` and plaintext) with plaintexts a receiver refuses. `clients/memo` checks the
  plaintexts too. The SDK
  (`seal-pool/packages/sdk/src/stark/address.test.ts`, which writes them with
  `SEAL_WRITE_ADDRESS_VECTORS=1`) and `seal` (`seal-cli/src/address.rs`) both reproduce them.

**QR code.** The app shows an address as QR codes in turn, not one code. As one code its link
needs version 31 (141 modules a side), which a laptop camera cannot resolve on a phone's screen.
The 1,226 address bytes go in 5 **frames**, each one code's byte-mode content at error correction
level M, all drawn at version 12 (65 modules a side), five a second:

| Bytes | Field |
|---|---|
| 2 | Tag `SQ` (`0x53 0x51`) |
| 1 | Format version `0x01`: the payload is one SEAL address's 1,226 bytes |
| 1 | Part index, from 0 |
| 1 | Part count, 1 to 255 |
| 4 | Id: the first 4 bytes of `keccak256("SEAL QR" ‖ payload)` |
| rest | The part: `payload[index·size, (index+1)·size)`, with `size = ⌈length / count⌉` |

* **Count.** The fewest frames of at most 287 bytes, version 12's capacity at level M:
  `count = ⌈length / 278⌉`, 5 for an address, in parts of 246 bytes and a last of 242. A payload of
  at most 278 bytes is one static code.
* **Reading.** SEAL's scanner takes frames in any order, with repeats, and shows how many it has.
  A frame with another id or count starts over with that payload: the code in front of the camera
  wins, so two codes never mix. Another tag is not a frame; another version is refused as newer;
  a count of 0, an index at or past the count, or an empty part is refused as damaged. With every
  part, the reader joins them in index order and checks the id. On a mismatch it drops the parts
  and collects again. It then reads the 1,226 bytes as an address with the checks above, from the
  suite byte on, and fills them in as a pasted address.
* **Other cameras.** A phone's camera app reads one code at a time, so it cannot assemble the
  frames. Beside the codes the app offers the address's link (`#send=` and the address text), to
  copy or share; it opens Send with the address filled in. A single code of that link, made
  elsewhere, still scans.
* **Vectors.** `docs/public/spec/seal-address-qr-vectors.json`: the frames of both vector
  accounts' addresses, refused frames and a refused set. `apps/web/src/address-qr.test.ts` writes
  them with `SEAL_WRITE_ADDRESS_QR_VECTORS=1` and checks them, and reads the frames with the
  scanner's decoder (jsQR) at 240 pixels a side, where one code of the link does not read.

The **hint** is seal-pool-mono's action hint (`KEYS.md` §4):
```
body = P XOR HKDF(R, "seal.hint",
       "seal.hint|action|<chainId>|<pool>|a:<nf0>|<hex keccak256(cmOut words)>", 31)
P    = op (1) ‖ len(a) << 4 | len(b) (1) ‖ a ‖ b ‖ zeros
```
* `R` is the recovery key `K("seal.root|recovery")` derived from the 24 words (§1.2).
* `nf0` is the action's first nullifier (the action nonce of §1.2). The words are the output
  commitments as `bytes32`: `cmOut[0..3]` of a transact proof, the one `cm` of a consolidation.
* `a` and `b` are minimal big-endian (zero has length 0), each at most 15 bytes and 26 together.
  So the plaintext ends in at least 3 zero **check** bytes.
* A hint opens only if `op` is known, the lengths fit, the encodings are minimal and the check
  bytes are zero. A wrong key, nullifier or output set passes with probability below 2^−24, and
  the commitment check of §4.14 then rejects it.
* The keystream binds this action's output commitments instead of seal-pool-mono's ten
  statement words, and there is no IV variant. A re-proved action that changes an output gets
  a fresh keystream; an exact retry repeats the same hint bytes.

**What the hint carries.** The secrets of the actor's own notes follow from `R` and `nf0`
(§1.2), so the hint carries only the operation and the values the chain hides. Op codes are
seal-pool-mono's; 0x0c is this pool's consolidation. Transact outputs are the payment (0), the
change (1) and the relayer's fee note (2), §2.1.

| op | Action | `a` | `b` | The actor's notes it rebuilds |
|---|---|---|---|---|
| 0x01 | withdraw | change | – | output 1 |
| 0x02 | transfer with a pending payment (§1.7) | change | payment value | output 1; output 0, the pending note with `payment.rho` and `refundPk = pk` |
| 0x03 | direct payment (output 0 to another owner's `pre`) | change | payment value, for history; dropped if both do not fit | output 1 |
| 0x04 | split or claim (output 0 to the actor's own key) | change | output 0's value (0 if unused) | outputs 0 and 1 |
| 0x05 | refund of pending inputs | change | – | output 1 |
| 0x06 | intent (§4.3) | change | – | output 1; the fill's credit (`credit.rho`) |
| 0x08 | conversion (§4.11) | change | – | output 1; the credit (`credit.rho`) |
| 0x09 | RFQ leg (§4.4) | change | value received | output 1; the counterparty's output 0 (`credit.rho`, a desk's index) |
| 0x0c | consolidation (§6) | merged value | – | the output |

* An output of the actor's key that the table does not list holds 0 shares (§2.1), with the
  `output.rho` of its slot; it needs no rebuilding. Output 2 paid to a relayer is the relayer's.
* An intent's and a conversion's credits are public deposits (value and position in the
  `Deposit` event), so their values need no hint.
* A pending payment to a payment link is rebuilt whole: `recipientPk` is the link key's `pk`
  (§1.2). A pending payment to another account's key is found but cannot be opened: the chain
  never shows `recipientPk`, and its 8 elements do not fit beside the value (`OPEN_QUESTIONS.md`
  Q11).
* Codes 0x07 (collection), 0x0a (margin) and 0x0b (checkpoint) are seal-pool-mono's, for
  features this pool does not have; they are not used.

**Deposit hint.** A deposit's note is rebuilt from its 128-bit deposit nonce `n` (§1.2), carried
in the clear with a tag only the owner can compute (seal-pool-mono's deposit hint):
```
hint = 0x01 ‖ n (16) ‖ HKDF(R, "seal.hint", "seal.hint|deposit|<chainId>|<pool>|d:<hex n>", 15)
```
* The owner tests each deposit's hint: one HKDF per `Deposit` event.
* A matching tag is a hint, not a proof, since anyone can copy a public hint. The owner keeps a
  deposit only if `out(TAG_PRE ‖ pk ‖ secret(deposit.rho, d:<hex n>, 0, 7))` recomputes its
  commitment with the event's position and shares.
* A deposit address's hint and `deposit.rho` name the chain and pool that issued it, and the
  address is the same wherever its factory is (§4.12). A wallet also tests the deposits its own
  domain leaves with the domain of each other deployment that issues deposit addresses, and keeps
  the note under the same commitment check. It spends it with its own key and its pool's scope.

**Where the hints travel.** The proof binds the 32-byte action hint immediately before
`expiry` in `ctx`. The caller supplies the hint and the pool emits it in the corresponding
`Transact` or `Consolidate` event, including each settled batch slot. Direct deposits pass the deposit hint as the final argument of
`deposit(token, amount, pre, mode, hint)`. The pool emits it as the final word of `Deposit`.
Sponsored deposits sign the same hint in the EIP-712 request. Deposit-address sweeps take
the hint from the CREATE2-bound terms. Intent and conversion credits use a zero word and
pair with the action in the same receipt. Wallets publish only the public nonce and keyed
tag above; the recovery key, mnemonic, receiver envelope and KEM ciphertext stay off chain.

On the local Anvil recovery run, a direct ERC-20 deposit with a wallet hint used
134,803 gas, a sponsored ERC-20 deposit with permit used 407,416 gas, and an initial
CREATE2 ERC-20 sweep used 277,880 gas. From the mnemonic and pool receipts, the
wallet rebuilt the spent direct deposit, the unspent sponsored and swept notes,
transfer and intent change, the consolidated note and the bought shares.

**Vectors.** `just test-memo` runs `clients/memo` (Node 22, `@noble/post-quantum` 0.7.1,
`@noble/hashes` and `@noble/ciphers` 2.4.0, pinned in `package-lock.json`) against
`clients/memo/vectors/xwing-vectors.json`, a subset of seal-pool-mono@f5e718a
`docs/public/spec/seal-xwing-vectors.json`. It checks:
* the draft's X-Wing key vectors;
* the account keys derived from the vector words;
* every hybrid envelope, sealed byte for byte and opened by its receiver;
* the rejected envelopes;
* a whole memo for this pool. The receiver opens the envelope, the words open the hint, and
  another nullifier, output set, chain or key does not.

The test also checks that `MEMO_BYTES` equals seal-client's (`crates/seal-client/src/memo.rs`).
The client code is not a dependency of the contracts or of the seal crates.

`SealPoolGasTest.test_gas_profile` measures the external call with a mock verifier,
excluding transaction intrinsic gas. For identical warm-pool transfers the action
hint raised execution gas from 129,465 to 130,204 (+739). The ETH withdrawal
rose from 211,285 to 212,029 (+744), the ERC-20 withdrawal from 243,595 to
244,340 (+745), and the Aave withdrawal from 210,514 to 211,263 (+749).
The caller supplies one additional 32-byte calldata word per action.

On Anvil, a production batch of eight ETH withdrawals with distinct nonzero hints
used 16,537,332 gas (2,067,166 per action). The root calldata was 208,188 bytes,
and the transaction had 239,884 gas of headroom below the cap. The verifier and
the deployed root key are the same across the two context encodings.

**CLI and browser prover.**
* `seal-stark transact` and `seal-stark consolidate --memo FILE` (exactly `MEMO_BYTES`) bind
  `memoHash = keccak256(FILE)` and write the memo beside the proof (`memo` in the proof JSON).
  `--memo-hash HEX` binds a hash computed elsewhere. Pass `--hint HEX` to bind an externally prepared hint. The calldata carries the hash and the hint.
* The JSON witness (§7.2) takes `memo` (hex) or `memoHash`, not both; the result returns
  `memoHash` and, when given, the memo.
* `just hb-test-prover-browser` proves every browser proof with a fresh memo and checks `memoHash`, the
  memo beside the proof, and that the calldata holds no memo bytes.

`seal-stark note --words FILE --chain-id N --pool A --credit-for NOTE --leaves FILE`
derives the receiver precommitment for a swap from its first input's nullifier
(`credit.rho`). The wallet can set its intent terms before proving.

### 4.14 Recovery from the words

With the 24 recovery words and a complete history for a deployment (chain ID,
pool address and deployment block), `seal_core::recover` reconstructs the
account's own outputs from the decoded logs and public hints. A recipient also
needs the incoming note's opening. The encrypted memo, a payment file or a saved
account record can provide it. See the [account format and restore procedure](../protocol/ACCOUNT_STATE.md).

1. **Keys.** `sk`, `pk`, `R` and `Lk` from the words (§1.2).
2. **Logs.** Download every pool log from the deployment block by address only, with no per-user
   topic, splitting any range a node refuses. A rebuild needs `PositionRegistered`, `Deposit`,
   `Transact`, `Consolidate` and `Payout`, the hints (§4.13), and the transaction of each log.
3. **Positions.** The candidates are the listed positions (`PositionRegistered`; listing is
   add-only, §4.9). An action that withdrew names its own in `Payout`.
4. **Deposits.** For each `Deposit`, read its hint's nonce `n` (§4.13). Keep the note if
   `commitment(out(TAG_PRE ‖ pk ‖ secret(deposit.rho, d:<hex n>, 0, 7)), position, shares)`
   equals the event's commitment, with the event's position and shares.
5. **Actions.** For each `Transact` and `Consolidate`, open its hint with `nf[0]` and the event's
   output commitments. If it opens, rebuild the notes the op lists (§4.13):
   * **Own output `i`:** `pre = out(TAG_PRE ‖ pk ‖ secret(output.rho, a:<nf0>, i, 7))` and the
     hinted value. It is kept if `commitment(pre, position, value)` equals the event's output
     `i` for a candidate position (at most one matches). Its index is `firstIndex + i`, or
     `index` for a consolidation.
   * **Pending payment** (op 0x02): `rho = secret(payment.rho, a:<nf0>, 0, 7)`, `refundPk = pk`
     and `recipientPk` the `pk` of the payment-link key of `nf0`. It is kept if its commitment
     equals output 0. Otherwise it was paid to another account's key: it is reported with its
     value and index, and refunding it needs that `recipientPk` (`OPEN_QUESTIONS.md` Q11).
   * **Credit** (op 0x06, 0x08): a `Deposit` of the same transaction whose commitment equals
     `commitment(out(TAG_PRE ‖ pk ‖ secret(credit.rho, a:<nf0>, 0, 7)), position, shares)`, with
     that event's position and shares.
   * **RFQ** (op 0x09): another `Transact` of the same transaction whose output 0 equals
     `commitment(pre, position, b)`, with `pre = out(TAG_PRE ‖ pk ‖ secret(credit.rho, a:<nf0>,
     i, 7))` for an index `i < RFQ_DESKS` (§4.4), for a candidate position. Its index is that
     event's `firstIndex`. A leg that received at a `request.rho` precommitment (§4.4) is not
     rebuilt: its account document holds that note.
6. **Spent status.** Check for the note's nullifier (§1.5 and §1.7) in
   `Transact` and `Consolidate` events. Its absence means the note is unspent.
   The owner must also satisfy the spending relation. The wallet separately
   reserves inputs for outstanding orders and actions in flight.
7. **Refunds.** A refund needs the opening, the refund key and a committed root
   containing the note that is at least seven days old (§1.7).

* **Cost.** One HKDF per action and per deposit, then a few Poseidon1 hashes per candidate
  position for the hints that open, and for an RFQ leg's hint up to `RFQ_DESKS` `credit.rho`
  owners. Measured: `seal-stark recover` over 100,000 other accounts' `Transact` events (a
  56 MB logs file) takes 0.85 s and 216 MB on one core of an Apple M4 Pro, most of it parsing
  the JSON.
* **Additional records.** Payments from other accounts require the openings
  described above. Refunding a payment to another account's key requires the
  recipient public key (§4.13). The chain does not record unsubmitted actions.
* **Privacy scope.** Key derivation and hint checks run locally. The RPC sees
  which pool and block ranges the client requests. A memo store can observe
  requested hashes and request timing. Reading all logs and memos avoids
  filtering those requests by recipient. This does not hide network metadata
  or the public fields of a transaction. The entropy of the recovery words
  alone gives no security bound for the complete protocol. See
  [RFC 5869 §4](https://www.rfc-editor.org/rfc/rfc5869#section-4) on the entropy
  assumptions for HKDF and [ZK §10](ZK.md#10-what-the-public-values-reveal) on
  the information in public values.
* **Tests.** `seal_core::recover::tests` models the logs of two accounts. One account makes:
  * deposits;
  * a payment-link payment with change and a relayer fee note, and its refund;
  * a direct payment, a split, an intent and its fill;
  * an RFQ trade with the other account in one transaction;
  * a pending payment to the other account's key;
  * a consolidation.

  The other account acts in between and deposits under a copy of the first one's deposit hint.
  For each account, the words and the logs rebuild exactly the notes it made for itself, at
  their leaves and with their spent flags. The pending payment to the other key is reported
  unopened, and neither account opens anything of the other's.

  `seal_client::words::tests` lays out a deposit, a withdraw that pays a payment link, and a
  consolidation as the provers do, with the hints written into the memos. It checks that the
  hint's nonce is the nullifier the circuit publishes, and that `rebuild` (the JSON of
  `seal-stark recover`) returns every note from the words and the logs alone. By hand, `seal-stark note
  --words`, `seal-stark transact --words --to-link 1` and `seal-stark consolidate --words` prove (P100T,
  0.4 s and 0.6 s native), and `seal-stark recover` on their logs returns the deposit (spent), the
  link payment, the change (spent) and the merged note, as the provers wrote them.

### 4.15 Proof-bound contract calls

A user can spend one direct transact proof, execute a contract call with the net public withdrawal, and credit the entire returned asset balance to a new note. All three operations revert together on failure. The target and both token amounts are public during execution.

The owner sets `actionHash = keccak256(abi.encode(keccak256("pq3.call.v1"), chainId, factory, pool, keccak256(abi.encode(action))))`. The action tuple contains the target, target gas limit, output position, minimum assets, minimum shares, output precommitment, deposit hint and exact calldata, in that order. The normal proof context binds expiry, fee and relayer. Its recipient is the ERC-1167 executor created by `CallAdapter` with CREATE2 using the first nullifier as salt. The factory deploys and invokes it in the same transaction. The executor calls the pool through the existing `transactForAction` entry point. Each executor can spend one authorization.

The executor snapshots the input and output balances before withdrawal, grants the target an exact temporary allowance for ERC-20 input or passes the native input as call value, and ignores return data. It measures the returned assets by balance change, enforces the minimum, deposits the entire credited amount and checks the resulting share floor. A distinct input token must be completely consumed. The factory and pool grant the target no allowance. Target contracts see the executor as caller. A transferable receipt token can be a listed output position. Positions keyed permanently to the calling address require a separate lifecycle design.

### 4.16 Account statements

An account statement (`docs/guides/STATEMENTS.md`, `seal-pool/packages/sdk/src/stark/statement.ts`) is a voluntary
disclosure of one account's notes that anyone can check against the chain. It adds no circuit, no
helper and no on-chain state: it reuses `TransactAir`, the prover's helpers and the pool's hasher.

**File.** JSON `{format: "seal.statement", version: 2, deployment {chainId, pool}, issuedAt,
asOf {block, hash, time}, scope, audience?, reference?, account {pk, address?}, notes[],
screening?, proofs[]}`. Every other version is refused. A note is ordinary
`{leaf, position, shares, blind[7]}` (§1.4, with the account's `pk`) or pending
`{leaf, position, shares, recipientPk, refundPk, rho[7]}` (§1.7) with `recipientPk = pk` or
`refundPk = pk`. `digest = keccak256(canonical JSON of everything but proofs)` (RFC 8785 for the
values used).

**Openings.** The verifier recomputes each `cm` (`precommitment` or `pendPre`, then
`noteCommitment`) and requires `leaves[leaf] = cm` in the pool's logs through `asOf.block`.

**Key proofs.** One transact proof per one or two ordinary notes of one position:
* witness: the notes as inputs at their real leaf indices, with the `root` and `paths` of the tree
  that holds those notes and zeros elsewhere (`sparseMembership`, §7.3); `memoHash = digest`; `recipient`, `relayer`, `fee`, `actionHash`, `hint` zero;
  `expiry = 0`; outputs the default zero-value ones;
* the verifier runs `verifyTransact`, requires `ctx = transactCtx(0, 0, 0, 0, digest, 0, 0)`,
  `scope` the pool's, `refund = 0`, `publicOut = 0`, and `root` equal to the root of the tree that
  holds only those notes, computed with the pool's `hasher` (`path` calls, §0.5; the zero ladder by
  `compress`);
* the builder checks that the returned nullifiers correspond to its ordinary
  notes in order. The verifier assigns the public nullifiers in that order.
  It requires at least one key proof, one position per proof and exactly one
  proof covering each ordinary note. The intended interpretation as evidence of
  key possession depends on soundness (§0.6) and the link from the transact
  relation to the claimed notes (§2.3).
* a direct transaction with `expiry = 0` reverts with `Expired` at any positive
  block timestamp. The key proof uses the direct verifier and a zero action
  hash. Batch clients bind the batch tag and use a different proof format
  (§A.1, §B.4). These distinctions hold even if a sparse statement tree
  happens to equal a registered root.

A pending note's nullifier is `pendingNullifier(pendPre, cm, leaf, scope)`.
It needs no key proof of its own. A statement containing only pending notes
therefore cannot meet the verifier's minimum of one key proof.

**Activity.** Derived from the notes and the logs alone, the same way by builder and verifier
(`statementActivity`): a `Deposit` of a listed leaf (source: `SponsoredDeposit.owner`, the
`Transfer` senders into a `Swept` deposit address, or the transaction's sender); a `Transact` or
`Consolidate` spending a listed nullifier of an owned note, or spending a sent pending note into
owned outputs (a refund), is the account's action, with its `Payout` (a withdrawal; to the intent
adapter a swap, to the convert adapter a conversion) and out = inputs − owned outputs − payout;
an owned note created by another's action is received. Balances are the owned notes unspent at
`asOf.block`. What it cannot show: that no notes were left out, and who paid.

**Screening.** The optional `screening {source: "eth-labels", revision, checkedAt,
addresses[{address, listed}]}` field must cover every funding address when present.
The frontend fetches a list for deposits, report creation and verification only when
`VITE_DEPOSIT_SCREENING=true`. A verifier can still check an existing report with
screening disabled. It displays the file’s answers without querying the list.

**Tests.** `seal-pool/packages/sdk/src/stark/statement.test.ts` (format, the key proof's nullifier equals
`nullifier(sk, cm, leaf, scope)`, activity, PDF), `scripts/tests/integration/statement-fork.ts`
(`just test-statement-fork`: build, PDF, verify and five tamperings on a fork), and
`apps/web/e2e-integration/hash-based-aml.spec.ts` (the app, end to end).

## 5. Direct verifier

### 5.1 Contracts

All four are generated by `seal-stark gen-sol-transact` (`seal_core::evm::verifier_sol` with
`Target::Transact`, templates in `crates/seal-core/src/evm/templates/`). `just generate-verifiers` regenerates
them and `just check-generated` diffs them.

| Contract | Runtime bytes | Role |
|---|---|---|
| `TransactVerifierP100T` | 18,115 | `verify(bytes, uint256[76])`: Fiat-Shamir transcript, DEEP, FRI, Merkle. The direct verifier of §0.9 for this shape (8 quotient chunks, FRI arities 8/8/8) |
| `TransactConstraintsP100T` | 22,896 | The constraint check at ζ, a fixed function `opened ‖ α ‖ ζ ‖ pv → (folded, 1/Z_H(ζ), quotient(ζ))`. The verifier's constructor deploys it (`new`), so its code is fixed; called by STATICCALL right after α_pcs |
| `TransactP100TData` | 22,257 (blob) | `0x00 ‖ main section` (seeds, 2^19 root-of-unity tables) `‖ constraint section` (Poseidon round constants and affine maps, periodic coefficients and sparse-row tables, quotient constants). Both contracts check its codehash |
| `TransactP100TConstants` | — | Abstract contract of constants, inherited by both, so the names never clash with other generated file-level constants |

The verifier's initcode includes its embedded constraint stage and one
address argument. It occupies 41,457 bytes. The data contract uses 26,635
bytes of initcode. The verifier and stage compile together at 500 optimizer
runs (`seal-pool/packages/contracts/foundry.toml`).

The sizes here and in §6.9 and §A.9 refer to the release artifacts selected by
`scripts/lib/seal-artifacts.ts`. Initcode counts constructor arguments. The
[Sepolia deployment record](../../config/sepolia/deployment-receipts.json)
describes the earlier contracts. Remeasure after changing the compiler,
generator or verifier key.

The 486 constraints at ζ are evaluated as follows:
* **The 164 Poseidon columns (148 constraints):** the structured fold. Full rounds use the V_j
  weights; the 20 partial rounds use offline affine maps (§0.9).
* **The other 338 constraints:** straight-line Yul from a compiled constraint program
  (`crates/seal-core/src/evm/program.rs`):
  * a hash-consed DAG;
  * linear nodes evaluated lane-parallel with one reduction;
  * selector factors peeled into gates, with consecutive constraints under one gate folded
    together (runs of at most 16);
  * shared subexpressions kept in memory.
* **Duplication:** `program.rs` reimplements the idea of `seal_agg::evm::compile`, the root
  verifier's interpreter compiler, which stays untouched.
* **Periodic columns** (`PeriodicPlan`, shared with §6.9):
  * sparse columns are Lagrange sums over their nonzero rows at ζ, with one batch inversion
    shared with the selectors. Up to `UNROLL_ROWS = 16` distinct rows the sums are unrolled;
    above, as here, they run as loops over (column, row, `v·g^r`) tables in the data contract,
    which keeps the stage under EIP-170;
  * dense columns are evaluated from their coefficients, baby-step giant-step (32 baby steps).

### 5.2 Verifier comparisons

* **Rust mirror and Plonky3.** `evm::verify::Verifier::transact` is the flat Rust mirror.
  `crates/seal-core/src/evm/tests_transact.rs` checks it against Plonky3 on seeded transfer and withdraw proofs:
  * the transcripts are identical;
  * both reject every changed public value, calldata mutations, and swapped statements;
  * the compiled program's fold equals the symbolic fold.
* **Solidity and the mirror.** `seal-stark fixture-transact` (seeded) writes
  `seal-pool/packages/contracts/test/fixtures/seal/transact-transfer-p100t.json` and
  `seal-pool/packages/contracts/test/fixtures/seal/transact-withdraw-p100t.json` with the mirror's
  intermediate values. `seal-pool/packages/contracts/test/seal/TransactVerifierP100T.t.sol` checks the following:
  * the transcript challenges (α, ζ, α_pcs, β_0);
  * the folded constraints and the quotient at ζ;
  * acceptance of both fixtures;
  * rejection of: each of the 76 public values changed, swapped statements, `pv ≥ p`, a
    fuzzed byte change anywhere in the proof (256 runs), length changes, non-canonical opened
    values, a wrong data contract, and a bad stage input.
* **Aliases.** `transact_aliases_get_the_on_chain_verdict` (`crates/seal-core/tests/verify.rs`)
  replaces words of both fixtures by their alias `v + p`, one region at a time: each opened
  value, final polynomial and PoW witness word, which must be canonical (failure 2); the first
  and last value and salt words of each input row, and each FRI sibling and salt word, alone
  and all of a query's siblings together, which change a leaf (failure 8, or 9 where another
  query opens the same leaf). `verify_transact` must return the failure of
  `TransactVerifierP100T`.
* **Fresh proofs.** `just demo-transact` (`scripts/hash-based/demo-transact.sh`):
  * proves a transfer and a relayed withdraw with OS randomness;
  * checks them with Plonky3 and the mirror;
  * verifies the fresh withdraw in the EVM.

### 5.3 Gas (P100T)

These measurements and the consolidation figures in §6.9 use the fixtures
and contracts at commit `5c880e4`.
Run `just test-contracts -vv --match-test 'test_verify_|test_profile_stages'`
with Foundry 1.5.1 to see the call measurements. The Forge meter includes
the cost of calling the verifier from the test. The receipt row instead uses
a signed transaction directly to `verify`, with no pool or adapter. Anvil
1.5.1 and Geth 1.17.11 agreed under Osaka rules.

| Measurement | Transfer fixture | Withdrawal fixture |
|---|---:|---:|
| Forge execution, including call overhead | 2,954,698 | 2,956,340 |
| ABI calldata, bytes | 81,764 | 81,956 |
| Zero bytes | 2,580 | 2,549 |
| 21,000 + 4·tokens + Forge execution | 4,252,962 | 4,258,048 |
| EIP-7623 floor, 21,000 + 10·tokens | 3,214,160 | 3,222,770 |
| Signed transaction gas used | 4,247,872 | 4,252,958 |

A zero byte contributes one token and any other byte contributes four.
Proof size varies with the FRI queries. See §4.7 for full pool operations.

Cumulative gas in `TransactVerifierP100TProfile.test_profile_stages` for the
transfer fixture follows. The separate calls in this test share warm accounts.

| Stage | Gas |
|---|---:|
| Transcript | 116,500 |
| Constraint stage | 1,340,541 |
| DEEP setup (opened sums, weights) | 1,769,653 |
| 17 queries, including DEEP, FRI folds and Merkle checks | 2,945,056 |

### 5.4 Optimisations applied

* Two contracts: the constraint stage is a STATICCALL, with its input built in place behind
  the opened values (needed for EIP-170).
* Sparse-Lagrange periodic selectors.
* Lazy folds: the full-round posts and each constraint group accumulate by macw against wide
  −α^k, one reduction per group, instead of a Horner multiplication per constraint.
* Lane-parallel linear combinations, selector gates, base-field multiplications by `mulmod` /
  `ef_mulb`.
* The direct and root generators share `ef_mul.yul`. It packs the even and odd coefficients
  of each quintic into separate base-2⁶⁴ words. Four EVM multiplications give the even,
  odd and cross products. A fifth recovers the top coefficient lost to EVM word truncation.
  Each packed lane sums at most four products before extraction, and 4(p−1)² < 2⁶⁴.
* Constraint-stage setup: dense periodic columns by baby-step giant-step; gated groups folded
  in runs of at most 16 under their gate, so few wide −α^k are built, in the same loop as α^k;
  V_j as one unrolled lane-parallel dot product per j over a transposed MDS table;
  `store_wide5` unrolled.

Tried and dropped:
* Folding the groups in a memory loop (call overhead).
* Horner per group with lazy full rounds only.
* More optimizer runs: 833 runs makes the stage too large; 10,000 runs needs about 52 KB of
  code.
* A third contract so the large contracts compile at 10,000 runs: with the stage deployed by
  `new`, the verifier's initcode must embed both, past the 49,152-byte limit. 1,500 and 5,000
  runs are slower than 500.
* `ef_mul` as Σ_j b_j·(a·X^j) over unrolled wide forms (10 multiplications, one reduction):
  stack shuffling under via-IR made this slower than schoolbook multiplication. The S-box cube stays
  `ef_sqr` then `ef_mul`.

### 5.5 Remaining ideas (not done, not measured)

**Verifier side:**
* DEEP weights generated directly in the two-word wide form, instead of a ladder of
  `mulw` + `store_wide`.

**Circuit side.** Each trace column costs a DEEP weight, one dot-product term per query, its
decoding, and its opened and leaf bytes in calldata. A slimmer layout changes the batch child,
so it needs a new root key and aggregation (§A.3). The options:
* **`C[8]` (the nullifier key) into `R`: −8 columns.**
  * No Poseidon lane is free on the `PK`, `PAIR`, `PRE`, `NKP`, `CM1` and `CM` rows. Their
    inputs are full, and the zero padding is part of the hash domain. But `R` is idle from `NK`
    to `CM1`.
  * The key rows would write the key into the next row's `R`; `KEEP_R` would hold it through
    `CM`; on the `CM → NF` transition the `NF` lanes 8..16 would take `R`.
  * The new constraints would be new functions in `crates/seal-air/src/constraints/`, since the existing ones
    are shared with ConsolidateAir.
* **`asset[6]` stays.** It must be constant across all `CM1` rows and `CONS`. No register or
  lane is free on the path and range rows between them, and packing it into `S` would break
  the carry bounds of §2.6.
* **Dense periodic columns** could become sparse columns, or committed columns driven by
  sparse boundary selectors.
* **Constraint degree 2 instead of 3** would halve the quotient chunks (8 to 4: 40 fewer
  opened values), but needs about 36 more committed columns for the S-box squares.

Execution and calldata both scale with the query count, which is a cryptographic parameter
(§5.6).

### 5.6 Profile choice for the 100-bit round target

**Accounting.** Plonky3's estimator (`Profile::security_of`, the better of the unique- and
list-decoding regimes) on the AIR with ZK and 8 quotient chunks.
* **The FRI query term binds.** Each query buys about log_blowup / 2 bits, and the query PoW
  adds its bits one for one: ⌈q·log_blowup/2 + pow⌉ − 1. P100: 20·4.5 + 16 − 1 = 105. At P100T
  the query term is 17·5 + 22 − 1 = 106, and the estimator's batching term binds at **105**.
* **The term-by-term bound** (`docs/hash-based/SOUNDNESS.md`) has the query term and the batching term
  (DKT26 Theorem 5.12) within 0.2 bits of each other at the best agreement parameter: 105.67
  bits for TransactAir⟨2, 3⟩ at P100T. With BCHKS25's count it is 103.22.
* **Settings that leave the round estimate unchanged.** arity 8 or 16, a final polynomial of 1, 4 or 8
  coefficients, and an 8-bit commit PoW.
* **blowup 2^8** needs 20 queries even at 22-bit PoW, so it gains nothing.
* **blowup 2^11** puts the transact LDE at 2^20 and the consolidation LDE at 2^21; not
  measured.

**P100T** (`config::P100T`: blowup 2^10, 17 queries, 22-bit query PoW) is the profile of direct
proofs.
* **Security.** The estimator gives 105 bits for TransactAir⟨2, 3⟩ and ConsolidateAir⟨8, 1⟩
  (`p100t_security_of_transact_air`, `p100t_security_of_consolidate_air` assert ≥ 100).
* **Why 17 queries.** At 16 queries (101 bits) the 100 bits rested on DKT26 Theorem 5.12; with
  BCHKS25's count they fell to 99.80 and 99.28. The 17th query puts both direct proofs above 102
  bits under either count (`OPEN_QUESTIONS.md` Q14).
* **Cost.** Execution and calldata scale with the 17 queries (§5.3).
* **Prover.** No PoW tail at 22 bits; the LDE at blowup 2^10 sets the prover's memory (about
  0.9 GB peak for two transact proofs, §2.8).
* **Not measured on TransactAir⟨2, 3⟩:** 17 queries with 24-bit PoW at blowup 2^9, and 15
  queries with 26-bit PoW at 2^10 (a 1–3 s PoW tail).

**Batch client proofs** use `P100_BATCH.inner`, the 22-query variant of
P100 (§A.1, §A.3). The client profile is part of the root key. The measurements
use P100T only for direct proofs.

### 5.7 Native verification (relayer)

A relayer checks a direct proof before it pays for the transaction. `seal_core::verify` (feature
`verifier`) runs the flat verifier of §5.2 at P100T on what `SealPool` receives:

* `verify_transact(proof, pv)` and `verify_consolidate(proof, pv)`. The arguments are the proof
  bytes (§0.8) and the 76 or 93 public values as `u32` (§2.2, §6.2). The native verifier
  must return `Ok(())` exactly when the corresponding on-chain verifier
  accepts. The comparisons in §5.2 and §6.9 exercise this requirement.
  Proving equivalence for every input remains an open obligation.
* A public value ≥ p is `VerifyError::PublicValues`, as `VerifyFailed(3)` on chain.
* `public_values(words)` reads the ABI `uint256[]` words (big-endian, 32 bytes each).
* The pool's own checks are not part of it: a committed root, unspent nullifiers, the ctx
  fields and the expiry (§4).
* Each verifier is built once per process (about 1.5 ms) and shared by every thread.

**Dependencies.** With `default-features = false, features = ["verifier"]`, seal-core builds
only the flat verifier, its shape and the AIRs' symbolic constraints. It links none of the
prover's crates: no `seal-client`, `seal-agg` or Plonky3-recursion, no wasm-bindgen, no rayon,
no KDF crates (`sha2`, `hkdf`, `pbkdf2`, `unicode-normalization`) and no `postcard`.
`scripts/hash-based/audit.sh` checks the dependency tree.

**Hashes.** Feature `hash` (alone or beside `verifier`) adds Poseidon1 and the note functions,
with no prover crate either: `seal_core::hash` (`word_digest`, `digest_word`),
`note::{commitment, nullifier, position_id}`, `pending::pending_nullifier` and
`statement::scope`. A relayer recomputes its fee note's commitment, `cmOut[2] =
commitment(feePre, position_id(token, mode), feeShares)`, without the prover.

Batch root proofs are verified by
`seal_agg::evm::verify` over the root key, which needs Plonky3-recursion; the aggregator links
it anyway.

**Time.** One thread, release build, the committed forge fixtures
(`crates/seal-core/tests/verify.rs`, `--nocapture`), Apple M2 Pro shared with other builds:

| Proof | Bytes | Verify |
|---|---|---|
| Transact, transfer fixture | 73,600 | 1.75–1.78 ms |
| Transact, withdraw fixture | 73,024 | 1.70–1.75 ms |
| Consolidate, eight notes | 79,864 | 1.83–1.91 ms |
| Consolidate, three notes + five dummies | 79,192 | 1.84–1.89 ms |

That is about 560 transact proofs per second per core. The EVM verifies the same proof in
2.88M gas (§5.3).

## 6. The consolidation relation (`ConsolidateAir<N_IN = 8, N_OUT = 1>`)

One proof merges up to eight notes of one owner and one position into one note of the same
owner. It is a separate AIR with its own verifier: the same merge by transfers would take seven
proofs at about 4.4M gas each (§4.7). It shares the pool: §1's keys, notes, scoped
nullifiers, dummy inputs and depth-32 tree are used unchanged, so a note is spent by either circuit and has the same nullifier in
both, and the merged note is an ordinary note that TransactAir spends
(`shares_one_pool_with_transact`).

Code: `crates/seal-air/src/consolidate.rs` and `crates/seal-air/src/trace/consolidate.rs`,
`crates/seal-core/src/trace/consolidate.rs`, `prove::{prove,verify}_consolidate`, tests
`crates/seal-core/src/tests_consolidate.rs`. The AIR is const-generic: `N_IN ∈ {2, 4, 8}`,
`1 ≤ N_OUT ≤ N_IN`, `N_IN + N_OUT ≤ 9` (`Layout::new` asserts it). Only ⟨8, 1⟩ is meant for
deployment; ⟨2, 1⟩ and ⟨4, 2⟩ are exercised by trace tests.

### 6.1 Shape

* **One spending key.** The proof has one `sk`, held in a register: every input's `NK` and
  `PK` rows hash it. So every enabled input must be a note of `pk(sk)`.
* **Owner = the spender.** The output's precommitment is computed in the AIR,
  `pre = out(TAG_PRE ‖ pk(sk) ‖ blind)`, from the same register; the output can only be a
  note of `pk(sk)`. A consolidation never pays anyone else.
* **Uniform shape.** Every proof publishes 8 nullifiers and 1 commitment. An input is
  enabled or disabled by the private bit `d`, exactly as in §2.1: a disabled input publishes
  the dummy nullifier `compress(rho, out(TAG_NF_DUMMY ‖ sk ‖ idx ‖ scope))` (§1.5), skips membership
  and has zero shares. The chain cannot tell how many inputs were real.
* **One private position.** `asset` is a register bound into every note, as in §2. It is
  never public: no value leaves the pool, so there is no `pubAsset`.
* **No public payout**, so no `publicOut` and no fee. Conservation is `Σ in = out`.
* **Ordinary notes only.** A pending note is claimed by a transact first (§1.7), so there is no
  kind bit and no `refund`.

### 6.2 Public values (93)

| Offset | Values | |
|---|---|---|
| 0 | `root[8]` | one root for all inputs |
| 8 | `nf[8][8]` | |
| 72 | `cmOut[8]` | |
| 80 | `ctx[8]` | 30-bit limbs, bound by the transcript only |
| 88 | `scope[5]` | the pool's scope (§1.6), in the `NK` rows' five free lanes |

**Context and submission.** Consolidation uses the same ten ABI words as §2.2.
The pool fixes `recipient = 0`, `fee = 0` and `actionHash = 0`. It checks the
context against the proof's public values (§6.10).

* `chainId` and `pool` bind the proof to this deployment.
* `memoHash` binds the off-chain memo with the merged note's opening. `hint`
  binds its encrypted recovery hint (§4.13, op `0x0c`).
* `expiry` is the last block timestamp at which the pool accepts the proof.
* `relayer` is part of the context. Changing its value invalidates the proof.

Any account can submit the unchanged proof, even when `relayer` is nonzero.
The pool does not compare `msg.sender` with `relayer`. The submitter pays gas
and cannot redirect the merged note. Consolidation pays no public fee.
A self-submitted transaction reveals the sender's address.

### 6.3 Relation

The prover knows `sk`, `asset`, for each input `d_i`, the opening `(blind, shares)` of an
enabled input with `index_i` and `path_i`, or `rho_i` of a disabled one, and the output's
`(blind, shares)`. The AIR enforces, for each input i:
1. `nk_i = out(tag(d_i) ‖ sk ‖ index_i ‖ scope)`, `tag` as in §2.3, `d_i ∈ {0, 1}`;
   `nf_i = compress(X_i, nk_i)` is public.
2. Ownership: `pre_i = out(TAG_PRE ‖ pk(sk) ‖ blind_i)`.
3. `cm_i = cm(pre_i, asset, shares_i)`, and unless `d_i`: `X_i = cm_i` is the leaf at
   `index_i` under `root`, the path's index bits being the limbs hashed into `nk_i`.
4. If `d_i`: `shares_i = 0`.

For the output: `cmOut = cm(out(TAG_PRE ‖ pk(sk) ‖ blind), asset, shares)`. And:

5. Every input and output share is in [0, 2^128).
6. Conservation: `Σ_i shares_i = shares_out` as integers.
7. `nf_i ≠ nf_i'` for every pair i < i' (28 pairs).

### 6.4 Columns (206)

| Columns | Name | Contents |
|---|---|---|
| 0..164 | Poseidon1 | one permutation per row |
| 164 | `bit` | path direction |
| 165, 166 | `alo`, `ahi` | index accumulators |
| 167 | `d` | dummy bit of the current input |
| 168..176 | `R[8]` | the current note's share limbs (rotated on range rows); on `NK` rows, `X` |
| 176..184 | `S[8]` | running `Σ in − Σ out`, per limb |
| 184..192 | `SK[8]` | the spending key, constant over the trace |
| 192..198 | `asset[6]` | constant over the trace |
| 198..206 | `cmNonzero[8]` | inverse witness for the input commitment on its `CM` row |

TransactAir's `C` register (which carries `nk` five rows down
to the `NF` row) is replaced by `SK`: with the key in a register, the `NK` row sits right
before the `NF` row, and `cm` reaches the `NF` row through `R`, which is free once the `CM`
row has hashed the limbs.

### 6.5 Row schedule (512 rows: 8 blocks of 64)

Block b holds input b, then an output segment, then four `NEQ` rows. Every row type has the
same offset in every block, so most selectors have period 64.

| Offset | Row | Permutation input | Checks |
|---|---|---|---|
| +0..+7 | `RANGE` | 16 bits of limb t | `Σ 2^b·bit_b = R[0]`; rotate `R` |
| +8 | `PK` | `TAG_PK ‖ SK ‖ 0^7` | `pk` → next row's lanes 1..9 |
| +9 | `PRE` | `TAG_PRE ‖ pk ‖ blind` | `pre` → next row's lanes 1..9 |
| +10 | `CM1` | `TAG_NOTE ‖ pre ‖ asset ‖ 0` | `c1` → next row's lanes 0..8 |
| +11 | `CM` | `c1 ‖ R` | `S += R`; `d·R = 0`; `(1 − d)·(R' − cm) = 0` |
| +12 | `NK` | `tag(d) ‖ SK ‖ alo ‖ ahi ‖ scope` | `d` boolean; next row's lanes = `R ‖ nk` |
| +13 | `NF` | `X ‖ nk` | `nf_b` public; path level 0: the leaf is `X` |
| +14..+45 | `PATH` | `(cur, sib)` or `(sib, cur)` | accumulators; at +45, `(1 − d)·(out − root) = 0`, `alo = ahi = 0` |
| +46..+53 | `RANGE` | output limbs | as above |
| +54..+57 | `PK`, `PRE`, `CM1`, `CM` | as +8..+11, with the output's blind | block 0: `cmOut` public, `S −= R` |
| +58..+61 | `NEQ` | lanes 0..7: `w` | `Σ_j w_j·(nf_i − nf_i')_j = 1` for this row's pair |
| +62, +63 | `CONS` (block 7 only) | lanes: 21 carry bits over the two rows | conservation (§6.6) |

* **Phantom outputs.** In blocks 1..7 the output segment is a phantom: the same rows and
  constraints (a chain of `pk(sk)` under `asset`), but not published and outside the balance
  (σ = 0). The prover fills a zero-share note. Phantoms keep the output rows periodic.
* **Pairs.** 32 `NEQ` rows check the 28 pairs in lexicographic order, then repeat the first
  four.
* **Registers.** `KEEP_IN` (+11..+44) keeps `d` and drives the accumulators, `KEEP_R` keeps
  `R` from `PK` to `CM`; `SK ‖ asset` is kept on every transition; `S` starts at 0 and
  changes only on published `CM` rows: `S' = S + (CMI − CMO)·R`.

**Selectors: 25 periodic columns.**
* Period 64 (15): `RANGE`, `PK`, `PRE`, `CM1`, `CM`, `CMI`, `NK`, `NF`, `T`, `ROOT`, `WLO`,
  `WHI`, `KEEP_IN`, `KEEP_R`, `NEQ`; 135 nonzero entries per 64 rows.
* Period 512 (10): `CMO` (the output's `CM` row), `CONS`, and `α_0..α_7`. `α_i` is 1 on input
  i's `NF` row, and +1 / −1 on the `NEQ` rows of pairs (i, ·) / (·, i). One constraint family
  then binds every `NF` row to its own nullifier,
  `NF·(out_j − Σ_i α_i·nf_i[j]) = 0`, and one constraint checks every pair,
  `NEQ·(Σ_j w_j·Σ_i α_i·nf_i[j] − 1) = 0`, instead of 8 + 28 selectors. 74 nonzero entries
  on 42 distinct rows.

### 6.6 Value checks

**Range** as in §2.6: 9 notes (8 inputs, 1 output) × 8 range rows, plus 7 phantoms.

**Conservation (3-bit carries over two rows).** At the `CONS` row
`S[k] = Σ_i in_{i,k} − out_k`. For k = 0..7:
```
S[k] + c_k = 2^16 · c_{k+1},   c_0 = c_8 = 0,
c_k = Σ_{b<3} 2^b · bit_{3(k−1)+b} − offset   (bits boolean; 21 of them)
```
* The 21 bits are the `CONS` row's 16 lanes and the next row's first 5
  (`value::enforce_conservation_bits`).
* **Honest carries fit.** With N_IN inputs and N_OUT outputs (a public payout counting as an
  output) the honest carry is the difference of two addition carries, in
  `[−(N_OUT − 1), N_IN − 1]`: `N_IN + N_OUT − 1` values. Three bits with
  `offset = N_OUT − 1` cover `N_IN + N_OUT ≤ 9`; for ⟨8, 1⟩ the carries are 0..7, offset 0.
* **Soundness.** `|S[k]| < 2^19` and `|c_k| ≤ 7`, so every equation holds over the integers,
  and they telescope to `Σ in − out = 2^128·c_8 − c_0 = 0`.

### 6.7 Constraints (394, maximum degree 3, 8 quotient chunks)

| Module | Constraints |
|---|---|
| `poseidon` | 148 |
| `merkle` | 21: `bit` boolean (1), path level 0 from `NF` (8), levels 1..31 (8), accumulator carries (2), consumed at the root (2) |
| `note` | 99: `PK` shape (8), `PK` key = `SK` (8), `PK → PRE` (8), `PRE` tag (1), `PRE → CM1` (8), `CM1` shape (8), `CM1 → CM` (8), `CM` lanes = `R` (8), `CM → R` unless dummy (8), `CM` nonzero unless dummy (1), `NK` shape with `SK` and `d` (17), `NK`: `R → NF` (8), `nk → NF` (8) |
| `value` | 78: dummy shares zero (8), balance (8), balance starts at 0 (8), range rows (25), conservation (29) |
| `register` | 23: `SK ‖ asset` (14), `KEEP_IN` (1), `KEEP_R` (8) |
| `public` | 25: `nf` via `α` (8), root unless dummy (8), `cmOut` (8), distinct pairs (1) |

Module functions specific to ConsolidateAir: `note::enforce_nk_row_key`,
`public::enforce_digest_selected`, `public::enforce_distinct_selected`,
`value::enforce_accumulate_by`, `value::enforce_conservation_bits` and `value::carry_bits`.
The emission order is listed in `seal_air::consolidate`.

### 6.8 Proof system, measurements and tests

P100T, as for transact (§0.6, §2.8): ZK uni-STARK, blowup 2^10, 17 queries, arity 8, 22-bit
query PoW, keccak trees and transcript.

| | ConsolidateAir⟨8, 1⟩ |
|---|---|
| Trace | 512 × 206 |
| Constraints (max degree) | 394 (3) |
| Public values | 93 |
| Periodic columns | 25 (15 of period 64) |
| Interactive round estimate (`Profile::security_of`) | 105 bits (`p100t_security_of_consolidate_air` asserts ≥ 100); 105.31 recomputed, 102.49 with BCHKS25's count |
| FRI folding (log₂ arities) | 3, 3, 3, 1 |
| Prove (native, `seal-stark demo-consolidate`, M4 Pro, shared machine) | 0.65–0.85 s per proof |
| Peak RSS of `seal-stark demo-consolidate` (two proofs) | 1.72–1.73 GB |
| Proof calldata (flat EVM encoding) | 83,740–86,428 bytes (committed fixtures) |
| Prove in a browser (WASM, §7.5) | 2.0–3.5 s with threads |

**Tests** (`tests_consolidate.rs`, plus the module unit tests):
* Honest **proofs** (OS randomness): 8 → 1, and 3 real + 5 dummies (interleaved) → 1. Each
  rejects a changed root, nullifier (first, middle, last), `cmOut` or `ctx`. Notes spent in
  both proofs publish the same nullifier; all others are distinct.
* Honest **traces**: all inputs disabled; one real input; eight notes summing to
  `2^128 − 1` (every boundary carries); ⟨2, 1⟩ and ⟨4, 2⟩.
* **One pool with TransactAir**: a note's nullifier equals TransactAir's; the merged note is
  spent by a TransactAir⟨2, 3⟩ withdrawal.
* **Rejected**, each at the expected rows: wrong root; inflation by one share (and deflation
  at the 128-bit edge); another token's note, or the Aave position, among idle notes; the
  output under another position; the same note twice (its pair's `NEQ` row), and two
  dummies with one `rho`; a note of another key, and a proof under another key; a dummy
  with shares; a dummy forged to reproduce a real note's nullifier; a public nullifier or
  `cmOut` not the trace's, and two nullifiers swapped between slots.
* **Flat EVM mirror** (`flat_evm_mirror_verifies`): `evm::Verifier`, unchanged, accepts the
  proof and rejects a changed `ctx` (§6.9).

### 6.9 ConsolidateVerifierP100T

`seal-stark gen-sol-consolidate` (`crates/seal-core/src/evm/verifier_sol.rs` with `Target::Consolidate`, the templates
shared with the transact verifier; `just generate-verifiers`, `just check-generated`) writes the verifier from the
flat mirror's shape: `Shape::consolidate(&P100T)`: log n = 9, log LDE = 20, FRI log arities 3,
3, 3, 1; 93 public values; 8 quotient chunks. The flat mirror (`Verifier::consolidate`) is the
transact mirror's code (§5.2), with the periodic columns repeated to 512 rows (same polynomial; the
transcript seeds come from the AIR as declared).

One generator serves both AIRs, parameterised by the AIR and its shape:
* **FRI rounds:** the log-arity switch and stage 1's output length (α, ζ, α_pcs and one β per
  round) come from the shape; four rounds here, three for transact.
* **Root-of-unity tables:** split at ⌈log LDE / 2⌉ bits (10 for both AIRs).
* **Periodic columns** (`PeriodicPlan`; §6.4, 25 here):
  * dense columns share one period b and are evaluated at `y = ζ^(n/b)` from their b
    coefficients, baby-step giant-step (32 baby steps): here the 15 period-64 columns,
    `q(ζ^8)` with `deg q < 64` (960 coefficients in all, against 12,800 for 512-row columns);
  * full-length columns are sparse Lagrange sums over their nonzero rows, in one batch
    inversion with the selectors. Up to `UNROLL_ROWS = 16` distinct rows the sums and the
    inversion are unrolled; above, they run as loops over tables of (column, row, `v·g^r`)
    terms in the data contract, which keeps the constraint contract under EIP-170 (here: 10
    columns, 42 rows, 74 terms; transact loops too, §5.1).
* **Shared gas work:** the constraint program (`crates/seal-core/src/evm/program.rs`) folded in runs of at most 16
  constraints per gate, the unrolled `V_j` dot products (`vdot`), the unrolled wide forms of
  `e·X^i` (`field.yul`) and the Poseidon structured fold.

| Contract | Runtime bytes | Initcode bytes |
|---|---|---|
| `ConsolidateVerifierP100T` (embeds the stage) | 18,427 | 40,945 |
| `ConsolidateConstraintsP100T` (500 optimizer runs) | 22,072 | deployed by the verifier |
| `ConsolidateP100TData` | 20,653 (blob) | 24,543 |

**Verifier comparisons.**
* **Rust mirror and Plonky3** (`crates/seal-core/src/evm/tests_consolidate.rs`, seeded 8 → 1 and 3 + 5 dummies →
  1 proofs):
  * identical transcripts;
  * both reject every changed public value, calldata mutations and swapped statements;
  * the split periodic evaluation equals the full-length one;
  * the compiled fold equals the symbolic fold.
* **Solidity and the mirror** (`seal-stark fixture-consolidate`, `seal-pool/packages/contracts/test/seal/ConsolidateVerifierP100T.t.sol`):
  * the transcript challenges (α, ζ, α_pcs, β_0..β_3) and the folded constraints and quotient
    at ζ equal the mirror's;
  * both fixtures verify;
  * rejected: each of the 93 public values changed, swapped statements, `pv ≥ p`, a fuzzed
    byte change (256 runs), tampering at fixed positions, length changes, a non-canonical
    opened value, a wrong data contract, and a bad stage input.
* **Aliases** (`consolidate_aliases_get_the_on_chain_verdict`): the cases of §5.2 on both
  fixtures. `verify_consolidate` must return the failure of `ConsolidateVerifierP100T`.

**Gas.** The measurements use P100T and the procedure in §5.3.

| Measurement | 8 → 1 | 3 + 5 dummies → 1 |
|---|---:|---:|
| Forge execution, including call overhead | 2,943,866 | 2,926,194 |
| ABI calldata, bytes | 89,476 | 86,788 |
| Zero bytes | 3,043 | 3,050 |
| 21,000 + 4·tokens + Forge execution | 4,359,966 | 4,299,202 |
| EIP-7623 floor, 21,000 + 10·tokens | 3,508,750 | 3,401,020 |
| Signed transaction gas used | 4,354,850 | 4,294,086 |

In `ConsolidateVerifierP100TProfile.test_profile_stages` the eight-input
fixture used 122,113 gas through the transcript, 1,238,162 through the
constraint stage, 1,667,773 through DEEP setup and 2,934,261 through the 17
queries and four FRI folds.

### 6.10 SealPool.consolidate

```
consolidate(bytes proof, uint256[93] pv, address relayer, bytes32 memoHash, bytes32 hint, uint256 expiry)
```
`consolidateVerifier` is SealPool's sixth constructor argument, immutable; zero disables the
function (`ConsolidateDisabled`). `ConsolidatePV` reads the 93 public values. In order:
* `block.timestamp ≤ expiry`;
* every public value `< p`;
* `ctx` recomputed from `(chainId, this, recipient = 0, relayer, fee = 0, actionHash = 0,
  memoHash, hint, expiry)` (`TransactPV.ctx`) and compared;
* the scope equal to this chain's and pool's (`ScopeMismatch`, §1.6);
* the root known, or the current root (then committed in the call);
* the 8 nullifiers, dummies included, checked unspent and marked spent one by one, so a
  duplicate also fails on storage, though the AIR already excludes it;
* `verify(proof, pv)`;
* `cmOut` inserted; event `Consolidate(bytes32[8] nf, bytes32 cm, uint256 index, bytes32
  memoHash, hint)`.

Any account may submit the proof. The `relayer` field is bound in `ctx`. Consolidation pays
no fee and moves no funds out of the pool. `consolidateCtx(relayer, memoHash, hint, expiry)`
returns the ctx limbs.

**Tests:**
* `SealPoolConsolidate.t.sol` (mock verifier): the rules above.
* `SealPoolConsolidateReal.t.sol` (`seal-stark fixture-pool-consolidate`, real proofs at fixed addresses): four
  deposits, a relayed consolidation of three of them (3 + 5 dummies → 600 tokens), then a
  withdraw of the merged note with transact. It also checks third-party submission, a replay, a
  changed `cmOut`, and a proof against the uncommitted root.
* `just test-pool-e2e` (Anvil, OS randomness): `seal-stark consolidate` merges three fresh deposits of one
  key. It submits from a third party, checks replay rejection, then withdraws the merged
  note.

**Gas** (measured, P100T):

| | Forge (`SealPoolConsolidateReal`, cold accounts) | Anvil receipt (`just test-pool-e2e`) |
|---|---|---|
| `consolidate`, 3 notes + 5 dummies, relayed, root committed earlier | 4,573,721 | 4,559,951 |
| `consolidate`, committing the root in the call | 5,575,601 | — |
| Calldata | 87,172 bytes | |
| Withdraw of the merged note (transact, self-submitted) | 4,565,565 | — |

The pool adds about 0.25M of execution to the verifier: 8 nullifier `SSTORE`s, the ctx
keccak, one leaf and the event. Merging up to eight notes costs about 4.56M, against about
4.36M for each transfer: seven transfers (about 31M) would be needed for the same merge.

### 6.11 Open points

* **One key per proof.** Notes of two keys (after a key rotation) cannot be merged in one
  proof; move them with transact first.
* **Phantom outputs** cost the prover 84 rows (7 × 12) inside the 512 it needs anyway for
  eight paths; the verifier's cost does not depend on them.
* **Gas** is about 4.56M per consolidation. Fewer opened columns or queries would shrink both
  calldata and verification (§5.5, §5.6).

## 7. Client proving: witnesses and the browser prover

A wallet proves its own transact and consolidation proofs (§0.7: client proofs are the only
proofs that see a witness). The same code proves on the command line and in a browser.

### 7.1 Layers

| Layer | What |
|---|---|
| `seal-client` (`crates/seal-client`) | Note files, the JSON witnesses (§7.2), `transact` / `consolidate` (prove, check with Plonky3's verifier and the flat EVM verifier), the pool calldata and the proof JSON; `words`: deposit precommitments and the rebuild of a wallet of recovery words (§1.2, §4.14) over `seal_core::keys` and `seal_core::recover` |
| `seal-stark transact`, `seal-stark consolidate` | Flags or `--witness FILE` → `seal-client`, masks and salts from `Profile::config` |
| `seal-wasm` (`crates/seal-wasm`) | `wasm-bindgen` exports `proveTransact(witnessJson)` and `proveConsolidate(witnessJson)`, profile P100T (§2.2); `proveBatch(witnessJson)`, the same transact witness as a batch slot (§A.1: `P100_BATCH`, `actionHash = BATCH_TAG`, its proof the postcard `ClientProof` bytes of `seal-stark batch-prove`); and `depositNote(words, chainId, pool)` and `rebuild(words, chainId, pool, logsJson)` (§1.2, §4.14); the synchronous helpers of `seal_client::sdk`, which never prove (below); `verifyTransact(proof, publicValues)` and `verifyConsolidate(proof, publicValues)`, the native verifier of §5.7, and `verifyBatch(proof, publicValues)`, the native check of a batch slot; TypeScript types (`crates/seal-wasm/js/types.d.ts`, included in the generated `.d.ts`) |
| `crates/seal-wasm/js` | The npm package `@seal-pool/prover`: `worker.js` (the prover in a module Web Worker; WASM threads when the page is cross-origin isolated), `prover.js` (a promise API over it, `createProver`), `node.js` (the single-threaded build in Node), the types (`prover.d.ts`, `node.d.ts`, `types.d.ts`); `index.html` (a minimal page) and the tests are not packed |

`just hb-build-prover` uses `wasm-pack --target web` to build two packages under
`.local/hash-based/wasm/`. The single-threaded `pkg/` also loads in Node with `initSync`.
The threaded `pkg-threads/` uses the `threads` feature, `+atomics,+bulk-memory`, a shared
imported memory of at most 4 GiB, `-Z build-std` and `initThreadPool(n)`.

`just build-prover-package` builds both, copies them into `crates/seal-wasm/js` as
`pkg/` and `pkg-threads/` (gitignored) and packs `@seal-pool/prover`. The workspace
links that directory. The wallet ships the pinned files in `releases/prover/seal-wasm/`.
See §7.6 for checks of each build.

| Import | What |
|---|---|
| `@seal-pool/prover` | `createProver(workerUrl?)`: the promise API (`proveTransact`, `proveBatch`, `proveConsolidate`, `terminate`), and the types of the witnesses and results. Without `workerUrl`, the worker is the package's own `worker.js`, written as `new Worker(new URL("./worker.js", import.meta.url))` so bundlers emit it with both builds. `loadHelpers(wasm?)`: the synchronous helpers, `depositNote`, `rebuild` and the three verifiers on the calling thread, from the single-threaded build |
| `@seal-pool/prover/worker` | The worker entry |
| `@seal-pool/prover/node` | `proveTransact`, `proveBatch`, `proveConsolidate`, `depositNote`, `rebuild`, the synchronous helpers and the three verifiers on the calling thread (Node; the single-threaded build) |
| `@seal-pool/prover/types.d.ts` | The witness and result types (§7.2, §7.3) |
| `@seal-pool/prover/pkg/*`, `@seal-pool/prover/pkg-threads/*` | The single-threaded and threaded builds |

**Synchronous helpers** (`seal_client::sdk`; §1.2–§1.7). Each is a thin layer over
`seal_core`, so a client computes keys, commitments and nullifiers with the prover's own code.
Digests are `0x` hex `bytes32`, field elements arrays of canonical numbers, shares decimal
strings, `chainId` a `bigint`:

| Export | Value |
|---|---|
| `accountPk(words)` | `pk` of the account |
| `noteSecret(words, chainId, pool, kind, nonce, index)` | `secret(kind, nonce, index, 7)`: a `blind`, or a pending payment's `rho` (`payment.rho`). `nonce` is 16 bytes for `deposit.rho` and `request.rho`, else `nf[0]`; `index` is the output slot of `output.rho`, the RFQ index of `credit.rho` (below 8, §4.4), else 0 |
| `requestPre(words, chainId, pool, nonce)` | the `pre` handed to a payer for request `q:<nonce>` (`request.rho`) |
| `precommitment(pk, blind)` | `pre` (§1.4) |
| `pendPre(recipientPk, refundPk, rho)` | `pendPre` (§1.7) |
| `noteCommitment(position, shares, pre)` | `cm` (§1.4) |
| `nullifier(sk, cm, index, scope)` | an ordinary note's nullifier (§1.5) |
| `pendingNullifier(pendPre, cm, index, scope)` | the nullifier of a pending note at leaf `index` (§1.7) |
| `scope(chainId, pool)` | the pool's five scope elements (§1.6) |
| `verifyTransact(proof, publicValues)`, `verifyConsolidate(proof, publicValues)` | whether `TransactVerifierP100T` (76 public values) or `ConsolidateVerifierP100T` (93) accepts the proof, by the native verifier (§5.7): a client checks a proof before it submits it. A proof that is not hex is an error |
| `verifyBatch(proof, publicValues)` | whether a batch slot's `ClientProof` bytes prove exactly these 76 public values under `P100_BATCH` (§A.1), the check `seal-stark batch-check` makes on admission. A proof that is not hex is an error |

The action hint (§4.13) is `clients/memo`'s `actionHint` / `openActionHint`; a deposit's hint
comes with `depositNote`. `crates/seal-core/testdata/sdk-vectors.json` (`seal-stark gen-sdk-vectors`,
part of `just generate-verifiers` and `just check-generated`) holds vectors of every helper and of every hint
operation. seal-client's `sdk` tests, seal-core's `crates/seal-core/tests/hash.rs` (feature `hash` alone, §5.7),
`just test-prover-wasm` and `just test-memo` check it.

**CLI** (`seal-stark`, package `seal-stark-cli`, default profile P100T):
* `seal-stark note`: a fresh key and an ordinary note's `pre`; note files carry `pk`.
  `seal-stark note --words FILE --chain-id N --pool A`: a deposit precommitment of the key of the
  24 recovery words in `FILE`: a fresh deposit nonce derives the blinding, and the note file
  carries `depositHint` for the deposit (§1.2, §4.13).
* `seal-stark pending --key FILE (--recipient-pk HEX | --refund-pk HEX) [--rho LIST]`: the holder's
  copy of a pending note (`recipientPk`, `refundPk`, `rho`, §1.7); prints `pendPre`. The sender
  pays to `pendPre` with `seal-stark transact --to-pre`.
* `seal-stark transact`: `--to-pre HEX --to-shares N` sets output 0; `--fee-pre HEX --fee-shares N`
  sets output 2, the relayer's fee note (a zero note to self by default, §2.1); `--refund 1`
  refunds pending inputs (default: claim); `--memo FILE` or `--memo-hash HEX` (§4.13).
  `--words FILE` derives the change and the notes to self from the words and writes the
  action's hint into the context; output 0 may then be `--to-self 1`, `--to-pending-pk HEX` or
  `--to-link 1` (with `--to-shares N`), `--hint-op NAME` sets the hint's operation (with
  `--received N` for an RFQ leg), and `--payment-out` / `--link-out` write the account's copy
  of output 0 and the link's note file.
* `seal-stark consolidate`: up to 8 ordinary notes of one key into one (§6); `--words FILE` derives
  the merged note and binds the hint in the context.
* `seal-stark recover --words FILE --chain-id N --pool A --logs FILE`: the account's notes from its
  words and the pool's decoded logs (§4.14), in the format of `rebuild` (§7.3).

The CLI shares flag parsing, file IO and proof input loading across commands. For both direct
proof commands, `--memo FILE` reads the bytes once and uses that same value for the hash in
`ctx` and the memo delivered with the proof (§4.13). `batch-note` keeps its separate file
format (`token`, `mode`, `shares`, `pre`, `commitment`), and `batch-prove` reads its leaves
as one commitment per line in tree order (§A.1).

### 7.2 Witness

One JSON object: the flags of the CLI command in camelCase, with the note files inline.

| Field | Transact | Consolidate | |
|---|---|---|---|
| `in` | 1–2 note files | 1–8 ordinary note files | as `seal-stark note` / `seal-stark pending` / `seal-stark deposit --out` write them: `sk[8]`, `blind[7]`, `position`, `shares`; a pending note adds `recipientPk`, `refundPk`, `rho[7]` (§1.7); `pk`, `pre`, `cm` are checked when present |
| `inIndex` | ✓ | ✓ | the leaf index of each `in` note, in order; the prover checks that the leaf holds the note's commitment. One commitment can sit at several leaves (two deposits of one amount through one deposit address): separate notes whose nullifiers bind the index (§1.5). The CLI's `--index N`, one per `--in`, may be left out when each commitment sits at one leaf |
| `root`, `paths` | ✓ | ✓ | the root the proof names, and each `in` note's path to it in order: 32 sibling digests from the leaf up. The prover checks that each path leads from the note's commitment at its `inIndex` to `root`. The witness stays the same size as the pool grows (#370) |
| `leaves` | instead of `root`, `paths` | instead of `root`, `paths` | the lines of the `--leaves` file: `INDEX CM [CM...]`, every index from 0 once; the prover proves against the root of the tree of them |
| `toPre`, `toShares` | optional | – | output 0; without them, a zero-share note to self |
| `feePre`, `feeShares` | optional | – | output 2, the relayer's private fee note (§2.1); without them, a zero-share note to self |
| `refund` | optional (`false`) | – | refund pending inputs with the sender's key instead of claiming them (§1.7) |
| `publicOut`, `recipient`, `fee`, `actionHash` | optional | – | §2.2; a consolidation binds them to zero (§6.2) |
| `chainId`, `pool`, `expiry` | required | required | ctx (§2.2); `chainId` and `pool` also give the proof's `scope` (§1.6) |
| `relayer` | optional | optional | ctx |
| `memo` or `memoHash` | optional | optional | ctx: `memo` (hex, `MEMO_BYTES`) binds `memoHash = keccak256(memo)` and comes back beside the proof; or `memoHash` as given; not both (§4.13) |
| `hint` | optional | optional | 32-byte hex action hint bound in ctx. With recovery words the client derives it. |
| `words` | optional | optional | the 24 recovery words: the change, the notes to self and the merged note derive from them and the first nullifier (§1.2); the proof binds the derived hint even when the caller supplies no envelope (§4.13) |
| `toSelf`, `toPendingPk`, `toLink` | optional, with `words` and `toShares` | – | output 0 instead of `toPre`: the account's own note (a split), a pending payment to `toPendingPk` or to the action's payment link (`payment.rho`, §1.2) |
| `hintOp`, `received` | optional, with `words` | – | the hint's operation (§4.13; by default `refund`, `split`, `transfer`, `direct` or `withdraw` from the other fields) and an RFQ leg's received shares |

* Amounts are decimal strings (they exceed 2^53); `chainId` and `expiry` are numbers;
  addresses and words are 0x-hex. Absent optional fields are zero. Unknown fields are refused.
* Output 1 of a transfer is the change to the first input's key, with a fresh blinding, or
  with `words` to the words' key with `output.rho` of slot 1 (§1.2).
* The statement (§2.2, §6.2) is built in `seal-client` alone: the WASM layer passes the JSON
  through.

### 7.3 Result

For a direct proof the result contains the CLI proof fields (`position`, `root`, `nf`, `cm`, the ctx fields, `pv`,
`proof`, `method`, `calldata`). A batch slot sets `method` to `"batch"`,
stores the serialized client proof in `proof` and omits direct calldata (§A.1).
Both result types also include the following fields.

* `publicValues`: the public values as numbers (= `pv`);
* `changeNote` (transact) or `mergedNote` (consolidate): the output note file of the spender's key;
* with `words`: `hint` is derived from the account and outputs, and for a transact with `toSelf`,
  `toPendingPk` or `toLink` `paymentNote` (the account's copy of output 0, to spend or refund
  it), with `toLink` also `linkNote` (the link's one-time key and opening, for the payee).

`new PoolTree()` is the pool's tree, which a client keeps between proofs: `append(leaves)` adds
the pool's next commitments in leaf order (about one compression per leaf), and
`membership(leaves, indices)` returns `{root, paths}` for the tree of the first `leaves` of them,
whatever the tree holds after them: the `root` and `paths` of a witness. The SDK keeps one per
pool, appends only the leaves since its last proof, builds it again from the leaves when they no
longer continue it or its root is not the one the proof names, and refuses the logs when the
root still differs (`seal-pool/packages/sdk/src/stark/poolTree.ts`). `sparseMembership(indices,
cms)` returns `{root, paths}` of the tree that holds only `cms` at `indices`, a key proof's
(§4.16).

`rebuild` (and `seal-stark recover`) reads `{positions, logs}`: the listed position words and the
`Deposit` (`tx`, `position`, `cm`, `index`, `shares`, `hint`), `Transact` (`tx`, `nf[2]`,
`cm[3]`, `firstIndex`, `hint`) and `Consolidate` (`tx`, `nf[8]`, `cm`, `index`, `hint`)
events in log order, a missing hint being zero. It returns `notes` (`index`, `spent`, `note`:
a note file) and `unopened` (`index`, `cm`, `position`, `shares`: pending payments to another
account's key, §4.14).

`calldata` is the full `SealPool.transact` / `transactForAction` / `consolidate` call;
`(proof, publicValues)` (76 / 93 values) is the argument pair of
`TransactVerifierP100T.verify` / `ConsolidateVerifierP100T.verify`.

### 7.4 Randomness and zero knowledge

* As in §0.7, the browser draws fresh mask and salt generators with `rand::make_rng`
  for every direct proof and batch slot. It uses independent randomness for blindings,
  dummy nullifiers and consolidation slots.
* With `words`, the wallet derives recoverable output blindings and `rho` from
  the account and the first nullifier (§1.2). The deposit nonce of `depositNote`
  comes from `rand::make_rng`. Proof masks, salts, dummy `rho` and slot order
  still use fresh randomness.
* On `wasm32-unknown-unknown` both read `getrandom` with the `wasm_js` backend, which is
  `crypto.getRandomValues` (browsers and Node ≥ 19). The browser exports accept no seed
  (`scripts/hash-based/audit.sh`).
* Before returning a direct proof, `seal-client` checks it with Plonky3
  and the Rust reference verifier for the EVM encoding. For a batch slot,
  `prove_batch_with_memory` in `crates/seal-wasm/src/lib.rs` calls
  `BatchSlot::verify_client` with `P100_BATCH`. The aggregator constructs the
  separate root proof that the EVM checks (§A).

### 7.5 Threads and measurements

* The `threads` feature runs Plonky3's `parallel` code on a `wasm-bindgen-rayon`
  pool of Web Workers sharing one WASM memory.
* The example worker (`crates/seal-wasm/js/worker.js`) uses the browser's
  `navigator.hardwareConcurrency` on a cross-origin isolated page. The wallet
  (`apps/web/src/stark-prover.ts`) leaves two logical cores available to the
  browser and caps the worker pool at eight. It uses one thread if isolation,
  shared memory or sufficient cores are unavailable, or if threaded startup fails.
* The threaded package needs `SharedArrayBuffer`. The wallet serves the page
  with `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp` for isolation.
* Both packages prove the same statement with the same randomness source (§7.4).
  The WASM exports `proveTransact`, `proveBatch` and `proveConsolidate` take an optional
  second argument, `compact`, which defaults to false. The wallet enables it on iPhones
  and iPads, including on one thread. This mode recomputes large masked tables and the
  lowest three Merkle layers during opening (vendor/PATCHES.md §5). It preserves the
  witness format, proof parameters and verification rules. For threaded proofs the
  wallet requests a shared maximum of 512 MiB for a transfer, swap or batch slot and
  1 GiB for a consolidation on these devices.

Baseline measurements before compact mode on an Apple M4 Pro, headless (Playwright 1.65.2),
proving in the page's Web Worker
(`scripts/hash-based/e2e-browser.sh`), two runs on a machine shared with other builds. Peak memory is the
WASM linear memory after the proof (it never shrinks; all threads share it).

| Browser | Transact ⟨2, 3⟩, threads | Consolidate ⟨8, 1⟩, threads | Transact, 1 thread | Consolidate, 1 thread |
|---|---|---|---|---|
| Chromium 159 (12 threads) | 1.2–1.4 s, 842 MiB | 2.0–2.1 s, 1674 MiB | 6.2–7.0 s, 818 MiB | 14.1 s, 1630 MiB |
| Firefox 159 (12 threads) | 1.7–1.8 s, 842 MiB | 2.5–3.5 s, 1674 MiB | 9.6–12.0 s, 818 MiB | 17.0 s, 1630 MiB |
| WebKit 27.2 (8 threads; Playwright's, not Safari) | 1.2–1.3 s, 834 MiB | 2.0–2.4 s, 1667 MiB | 5.9–7.6 s, 818 MiB | 13.4 s, 1630 MiB |
| Node 22 (`scripts/hash-based/test-wasm.sh`) | – | – | 9.1 s, 818 MiB | 13.1 s, 1630 MiB |

The baseline modules occupied 1.3 MB on one thread and 1.6 MB with threads.
The [prover manifest](../../releases/prover/seal-wasm/manifest.json) pins the
compiler host, source hashes and bytes served to the wallet. Use
`just compare-stark-prover` on the recorded compiler host to compare a rebuild
with the release. Matching source hashes alone cannot establish a byte match.
Native multi-threaded proving took 0.1–0.5 s and about 0.9 s (§2.8, §6.8).
In this benchmark Forge measured 2.90M gas for transfer verification and 2.89M
for consolidation verification. On Anvil, `SealPool.transact` used 4.26–4.39M gas
and `consolidate` used 4.39–4.44M.

With compact mode, the pinned WASM files are 2.54 MB on one thread and 2.99 MB with
threads. In Playwright 1.63 WebKit on an Apple M2 Pro with an iPhone Home Screen profile,
consecutive transfers and swaps used about 326 MiB of WASM memory each on four threads,
down from 858 MiB on the preceding release. A single-threaded transfer used 304 MiB.
These measurements cover the proof heap. Total memory use and the point at which iOS
restarts a page depend on the device and the rest of the app.

### 7.6 Tests

Run these commands at the repository root with the pinned toolchain.

* `just test-stark-prover` checks consecutive sends and swaps, cancellation, worker lifetime,
  and memory limits with and without shared memory.
* `(cd crates && cargo test --locked --release -p seal-wasm --test compact)` compares the encoded
  proofs from both modes with identical test randomness and grinding disabled.
* `just check-stark-prover` checks the shipped files and their source manifest.
  `just test-release-prover` also generates fresh proofs in Node using the pinned
  single-threaded package.
* `just test-prover-wasm` runs the same proof checks on a fresh local build. Both
  proof suites use a two-input transfer with a private relayer fee note and a
  consolidation with three notes and five dummies. The CLI proves the same witnesses
  and checks a batch slot. Forge runs the direct proofs through the real verifiers
  in `seal-pool/packages/contracts/test/seal/WasmProof.t.sol`.
* `just test-prover-wasm` also packs and installs the package offline in a scratch
  project. `crates/seal-wasm/js/package-test.ts` imports the public API, types,
  worker, both builds, thread helper and Node entry by package name.
* `just hb-test-prover-browser` builds locally and exercises Chromium, Firefox and
  WebKit with Playwright. It submits transfer and consolidation proofs to `SealPool`
  on Anvil and checks the nullifiers and output notes. Set `BROWSERS=chromium` to
  run one browser.
* Safari requires a separate manual check. After `just build-prover-package`, serve
  `crates/seal-wasm/js` with COOP and COEP for threads and open `index.html`.

## A. Batch proofs: aggregation and the root proof

Aggregator: `crates/seal-agg` (`batch.rs`, `child.rs`, `layer.rs`, `cfg.rs`). EVM verifier
reference, calldata and generator: `crates/seal-agg/src/evm`. On chain:
`RootVerifierTransact16P100` (§A.9), `BatchSettlement` and `SealPool.settleVerified` (§B.4).
The aggregator is generic over the child AIR (§B.1). The release uses
`P100_BATCH` with 16 transact slots of 76 public values and four pair levels.
The eight-slot comparison uses a different key and three pair levels.
Both trees have the same root proof shape.

### A.1 Client proof

* **Statement.** `TransactAir<2, 3>`, with the same witness and the same 76 public values as
  the direct path (§2.2).
* **How it is made.** `seal-stark batch-prove` (`Child::prove_client`) builds the witness as the
  direct path does and writes the proof to a file.
* **Configuration.** ZK exactly as §0.6: `HidingFriPcs`, 5 random codewords, and
  `MerkleTreeHidingMmcs` with 5 salt elements. Masks and salts come from OS randomness
  (`InnerCfg::new_os`). Both `Child::prove_client` and `Child::padding_proof` draw fresh coins
  internally. The seeded fixture command supplies its low-level configuration explicitly.
* **Hash.** Batch clients use Poseidon1 in place of the direct proof’s Keccak:
  * Poseidon1-16 MMCS: `PaddingFreeSponge<16, 8, 8>` leaves and `TruncatedPermutation`
    nodes;
  * a Poseidon1 `DuplexChallenger<16, 8>` instead of keccak, so that a circuit can verify the
    proof.

  So a batch client proof and a direct proof of the same statement are not interchangeable.
* **FRI.** As P100 with two more queries: blowup 2^9, 22 queries, arity 8, 16-bit query PoW
  (`P100_BATCH.inner`). 111.01 bits by the round bound of `docs/hash-based/SOUNDNESS.md` §8.2.

### A.2 Slots and padding

* **Slots.** A batch has S slots: 16 for the deployed key (`seal-stark aggregate` defaults to
  `DEPLOYED_SLOTS` = 16), 8 in the Rust comparison fixture. Slot `i`
  holds the `i`-th proof given to `seal-stark aggregate`, and slot order is bound (§A.4).
* **Padding.** Every empty slot holds one *padding proof*: a valid client proof of
  `Child::padding_witness`, with both inputs disabled, a random root, zero-share outputs,
  `publicOut = 0` and `ctx = 0` (§B.1).
* **Settlement boundary.** The root digest binds all 16 rows. For `n < 16`,
  `BatchSettlement.settle` checks the zero suffix of the supplied padding row
  and repeats the row when computing that digest (§B.4). It decodes only rows
  `0` through `n − 1` for `SealPool.settleVerified`. No padding row reaches the
  pool, spends a nullifier or emits a skip event. This rule is independent of
  the random root chosen for the padding witness.
* **Shared subtrees.** All empty slots share one padding proof. Each layer that needs an
  all-padding subtree uses the same padding proof for every such subtree (the padding tower).

### A.3 Layers

All layers after the client use the D5 Poseidon1 recursion backend
(`FriRecursionBackendD5<16, 8, Poseidon1Config::KOALA_BEAR_D1_W16>`). For S slots there are
log₂ S pair levels. The release key uses S = 16.

| Layer | Owner | Children (pinned key) | Output config | Exports |
|---|---|---|---|---|
| L1 | `TrustedPreparedAggregation::new_with_exports` | 2 × client: `InnerCfg`, `TransactAir<2, 3>`, no preprocessing | outer | `H(H(pv(left)) ‖ H(pv(right)))` (8, §A.4) |
| L2 through L(log₂ S) | `TrustedPreparedAggregation::new_with_exports` | 2 × previous level's `CircuitVerifier` | outer | `H(left ‖ right)` (8) |
| K | `OneToOne`, `Export::Keccak` | last pair level's `CircuitVerifier` and the slot values as private inputs | outer | 16 digest limbs (§A.5) |
| W | `TrustedPreparedLayer` | K's `CircuitVerifier` | outer | the 16 limbs |
| R | `OneToOne`, `Export::Reexport` | W's `CircuitVerifier` | keccak (root) | the 16 limbs |

**Parameters** (`P100_BATCH`).
* Inner (client): P100 (§A.1) with 22 queries.
* Outer config: non-hiding `TwoAdicFriPcs`, Poseidon1-16 MMCS and challenger as in §A.1.
  Blowup 2^4, 48 queries, arity 8, 16-bit query PoW.
* The Ethereum root in §A.6 uses blowup 2^8, 22 queries, arity 8, 24-bit query PoW and
  two ALU lanes. The 16-slot circuit keeps these settings for every active count.
  The separate eight-slot Rust fixture uses 20 root queries and the same grinding.
* The ALU height is 2^16. A 2^8 blowup reaches KoalaBear's 2^24 limit. The extra
  queries raise the modeled whole-tree bound from 101.37 to 103.66 bits for the
  16-slot route. See §A.7 for the assumptions and §A.10 for the verifier.
* `TEST_BATCH` (blowup 2^3, 8 queries, arity 2, no PoW, 4 lanes) is for tests only.

**Prover lifetime.** For a single CLI batch, each owner pins its
child verifier, then proves that layer's real nodes before it is released. L1
prepares from a padding client proof. Later layers use a proof produced by the previous
owner and pin that owner's independently prepared verifier. A subtree's padding proof
is built only if some part of the remaining tree is empty. Only the verifier handle and
proofs the next layer needs carry forward. The retained-owner API prepares from the
padding tower and amortizes setup across batches. Both paths pin the same circuit keys,
use the same parameters and export the same statements in slot order.

**Pinning.** Each owner builds its verifier circuit once.
* Its child verifier key is fixed at that point: the config, the AIR set, the table heights and
  the preprocessed commitment, constrained to constants (`constrain_trusted_preprocessing`).
* A proof under any other key is rejected, either by the owner's input checks or by the
  circuit (a client proof with one more query does not aggregate).
* The root key is therefore a function of the parameters alone: two aggregators derive the
  same key.

**`OneToOne`.** This is upstream's trusted 1 → 1 circuit, built from the public
`TrustedPcsRecursionBackend` methods in `TrustedPreparedLayer::new`'s order:
1. `preflight_trusted_batch`;
2. `build_trusted_batch_verifier_circuit`;
3. `constrain_trusted_preprocessing`;
4. `verified_statement_targets`.

Its prover is upstream's `prepare_prover_with_statement`, rebuilt from public parts: the
Poseidon1, recompose and (for K) Keccak-f tables, plus the built-in Statement table. Two
reasons it is needed:
* R's output config is not a `FriRecursionConfig`;
* K checks its private slot values against the child's digest and hashes them
  (`vendor/PATCHES.md` §4, changes 2 to 4).

**Why digests, K and W.** Upstream's trusted path exports a statement only through the built-in
Statement AIR: one row, one column and one LogUp column per value, about 7 opened base
columns per value.
* Concatenated statements grow with the tree: 1,216 values at L4 for S = 16. Each parent
  opens about 7 columns per value at every query of its child, so the statement was most of
  L3, L4 and K. Each level therefore exports an 8-element Poseidon digest, and every level
  above L1 has the same shape whatever S is.
* With hundreds of values in the root (608 at S = 8), the root circuit (blowup 2^8) would
  need ALU height × blowup above 2^24, KoalaBear's two-adicity, and the proof would be several
  hundred KB.
* K exports instead the 16-limb keccak digest of the slot values, the form the pool
  recomputes from calldata.
* K's Keccak-f table is 2,633 columns wide. W verifies it at blowup 2^4 and re-exports, so
  that R verifies a narrow proof, whose shape does not depend on the child or on S.

**Upstream patch** (`vendor/PATCHES.md` §4): one discarded ALU row per salt element, so that
every hiding-MMCS salt has a creator on the `WitnessChecks` bus (the hashed value is
unchanged); two visibility-only constructors; a read-only accessor for the verified
statement targets; a pair aggregation whose export is computed from the children's
statements (`new_with_exports`). The periodic-column gap in preflight is worked around in our code
(`recair.rs`), with no upstream change.

### A.4 Statements and order

`H` is Poseidon1-16 as a padding-free sponge (width 16, rate 8, 8 output elements:
`seal_agg::cfg::Hash`, the MMCS leaf hash) over base elements, absorbed in order. Every input
length below is fixed by the layer.

* **L1.** Exports `H(H(pv(left)) ‖ H(pv(right)))`, each `pv` the 76 public values of §2.2.
* **Each higher level.** Exports `H(left ‖ right)`. The last pair level
  exports the root of the Merkle tree over `H(slot_i)` in slot order
  (`seal_agg::batch::slots_digest`). This is L4 for 16 slots and L3 for eight.
* **K.** Takes all S · 76 values as private inputs, recomputes the tree and
  constrains the result to equal the verified root from the last pair level.
  It exports the Keccak digest of those same values (§A.5).
* **Binding.** Each level verifies its children's statements as public values
  of their Statement tables. Two distinct ordered lists with the same root
  would give a collision in one of the fixed-length Poseidon1 hashes above.
  See [the hash assumptions](SOUNDNESS.md#9-premises).

### A.5 Root statement (public values)

Only the Statement table of the root proof has public values. Its 16 values
are the little-endian limbs of the Keccak digest. For S slots, including padding,
the statement is computed over the following byte string in slot order.

```
bytes  = concatenate le32(v · 2^32 mod p) for each v in slot_0 ‖ … ‖ slot_(S−1)
digest = keccak256(bytes)
limb_j = digest[2j] | (digest[2j+1] << 8)             j = 0..15
```

* **K.** Plonky3 serializes each element in Montgomery form
  (`RawDataSerializable::into_byte_stream`). The in-circuit gadget
  `keccak256_field_elements` constrains the 31-bit decomposition to the
  canonical representative. The native reference is `seal_agg::batch::statement_digest`.
* **Settlement.** The caller supplies Montgomery bytes. `BatchSettlement.settle`
  reconstructs the complete statement (§B.4), hashes the bytes directly and
  checks the certificate or proof. It then checks that each word of every real
  row is below p and converts it back with the inverse Montgomery factor.
  The contract does not recompute the Poseidon1 statement tree. The pool
  still performs its usual hashes when inserting outputs.
* **Release example.** The [fixture](../../seal-pool/packages/contracts/test/fixtures/seal/batch/batch.json)
  has eight real rows and eight copies of one padding row. The caller supplies
  9 × 304 = 2,736 bytes. The 16-row digest covers 4,864 bytes and equals
  `0x356fce024818236205389ead5cd361e7f2926a4a0418f6a9fb777eda3fa0888b`.
  Its first limb is `0x6f35`. The check in `scripts/tests/unit/specification.test.ts`
  reconstructs the bytes, digest and all 16 limbs.

### A.6 Root proof format

**Configuration.**
* `p3-batch-stark 0.9.0-rc.2`, not hiding.
* MMCS: keccak, as in §0.6 but without salt. Leaves are `SerializingHasher<Keccak256>` and
  nodes `keccak256(l ‖ r)`, with cap height 0.
* Challenger: `SerializingChallenger32<HashChallenger<u8, Keccak256, 32>>` with an empty
  seed.
* Quintic extension.

**FRI.**

| Parameter | Value |
|---|---|
| Blowup | 2^8 |
| Queries | 22 |
| Arity | 8 (max log arity 3), final polynomial length 1 |
| Query PoW | 24 bits |
| Commit PoW, lookup PoW, OOD PoW | 0 |

**Tables.** These are in proof order. The heights and widths are fixed by the key; W absorbs
the child and the slot count, so they do not depend on either (§A.3).

| # | Table | log₂ height | Main | Preprocessed | Permutation (base cols) | Quotient chunks | Lookups |
|---|---|---|---|---|---|---|---|
| 0 | const | 11 | 5 | 7 | 10 | 1 | 1 |
| 1 | public | 7 | 5 | 2 | 10 | 1 | 1 |
| 2 | alu (2 lanes) | 16 | 55 | 33 | 30 | 2 | 5 |
| 3 | poseidon1 (D1, W16) | 14 | 165 | 62 | 70 | 2 | 13 |
| 4 | recompose (D5) | 12 | 5 | 12 | 35 | 1 | 6 |
| 5 | statement | 0 | 16 | 17 | 85 | 1 | 16 |

Per query, 664 base columns are opened. Out of domain, 1,219 (column, point) pairs are opened.

**Preprocessed commitment.**
* There is one MMCS commitment over all preprocessed matrices:
  * the circuit's constants;
  * the per-table wiring: witness indices, ALU opcodes, Poseidon1 and recompose control;
  * the Statement table's `[active, wid_0..wid_15]`.
* It is part of the verifier key (`seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key` for the 16-slot tree) and is never read
  from the proof.

**LogUp.** Each table's lookups are global interactions on the circuit's `WitnessChecks` bus
(and the Poseidon1 / recompose CTL buses).
* Same-bus lookups are folded into one extension column, up to the degree budget of the
  table's quotient chunks (`lookups_for_circuit_table_air`).
* Each table with lookups commits a permutation trace of `5 × (extension columns)` base
  columns and contributes one terminal.
* The verifier checks the global-bus balance over the terminals.
* The Statement table sends `[wid_j, value_j, 0, 0, 0, 0]` with multiplicity `−active` for
  each limb. Its AIR constrains `active · (value_j − public_j) = 0`.

**Transcript.** In the order of p3-batch-stark `transcript.rs`:
1. per instance, degree bits;
2. the main commitment;
3. per instance, its public values (here only the 16 limbs);
4. the preprocessed commitment;
5. the lookup grind (0 bits), then α and β;
6. the permutation commitment, then the per-instance lookup terminals;
7. the constraint challenge;
8. the quotient commitment;
9. the OOD grind (0 bits), then ζ;
10. the FRI opening argument in its own bracket: commit phase, final polynomial, query PoW
    and query indices.

**Calldata.** The committed 16-slot fixture proof (`seal-pool/packages/contracts/test/fixtures/seal/batch/root.calldata`)
occupies 180,908 bytes in the `SR02` encoding. Query collisions in the pruned Merkle paths
affect the size of other proofs.

Every field element is its Montgomery form as a little-endian u32, the bytes Plonky3's keccak
leaf hash and transcript consume, so the verifier hashes calldata slices as they are. The
layout, offsets in `evm::Layout`:

```
main_commit[32] perm_commit[32] quotient_commit[32]
terminals: one EF (20 bytes) per table with lookups, in table order
opened: the PCS claim in round (main, quotient, preprocessed, permutation), matrix, point
        order; the transcript absorbs this slice as is
fri_commit[32] × rounds
final_poly: EF × final_poly_len (1)
query_pow_witness: u32
format marker: four literal ASCII bytes SR02
shared rows: height-one input matrices, in input-round and tree order
per query (22):
    per input round, remaining opened rows in tree order (height descending, then matrix order),
    so each height group's leaf preimage is one contiguous slice
    per FRI round: arity − 1 sibling values (EF)
Merkle siblings (32 bytes each) to the end: the four input trees interleaved
(main, quotient, preprocessed, permutation; equal heights and indices, walked in lockstep),
then the FRI rounds
```

* Zero-bit grinding witnesses (lookup, OOD, commit phase) are always zero and are not encoded.
* The non-hiding root's height-one traces interpolate to constants. The encoder checks that
  all 22 openings of each such matrix agree. The verifier reuses those row bytes in every
  query's DEEP and Merkle checks. On the committed key, 492 bytes shared across 22 queries
  save 10,328 bytes after the format marker. The marker belongs to the wire encoding only.
  Existing deployed root verifiers require the original encoding. Deploy the regenerated
  root verifier and data contracts together with an aggregator emitting `SR02`.
* The preprocessed commitment and the degree bits are constants of the key.
* Terminals, opened values, the final polynomial and the PoW witness must be canonical
  (< p). Merkle-opened rows and FRI siblings may be any u32 and are read modulo p, but the
  commitments bind the bytes: a leaf digest hashes them as sent (a FRI leaf with the
  verifier's own folded value written canonically), so an alias `v + p` opens another leaf.

**Executable specification.** `evm::verify::Verifier` (in `crates/seal-agg`) verifies this
calldata directly (no Plonky3 types). It accepts what `verify_batch` accepts on the fixtures
and rejects every mutation of the tests (`crates/seal-agg/tests/evm.rs`); its challenges and intermediates are
the forge tests' reference values. It hashes the bytes the contract hashes:
`p100_fixture_aliases_get_the_root_verifier_verdict` aliases one word at a time (terminals,
opened values, final polynomial, PoW witness, input rows, FRI siblings) and expects the
contract's failure code (§A.9).

### A.7 Security

For each proof the two numbers are the weakest round and the sum over rounds,
both in bits (§0.6). The eight-slot tree ends at L3. The sixteen-slot tree includes L4.
The two query counts in the root row follow the same order.

| Layer | Queries | Eight slots | Sixteen slots |
|---|---:|---:|---:|
| Client (§A.1) | 22 | 111.01 / 110.13 | 111.01 / 110.13 |
| L1 | 48 | 109.86 / 108.86 | 109.86 / 108.86 |
| L2–L4 | 48 | 109.08 / 108.11 | 109.08 / 108.11 |
| K | 48 | 108.85 / 107.89 | 108.85 / 107.86 |
| W | 48 | 108.55 / 107.69 | 108.55 / 107.69 |
| R (root) | 20 / 22 | 102.59 / 101.64 | 107.11 / 106.27 |
| Whole tree (conditional) | — | 101.4895 | 103.6620 |

The final row sums the unrounded error probabilities for every occurrence of
each proof, assuming a joint reduction can charge those interactive sums. It gives
one estimate per tree. Applying it to the deployed protocol still requires a
Fiat–Shamir reduction for the shared transcript, recursive extraction, commitment
binding and a proof that the implementation realizes the modeled verifier.
[Settlement keys and reproduction commands in §8.4](SOUNDNESS.md#8-the-batch-layers)

For a separate comparison, the benchmark applies Plonky3's uni-STARK estimator to each layer's tables
(`shape::proven_bits`), with these inputs:
* the summed constraint count;
* maximum degree 3;
* the largest table;
* all out-of-domain pairs batched.

For a multi-table STARK with LogUp that estimator is approximate. The table above uses
the multi-table analysis in [SOUNDNESS](SOUNDNESS.md) §4.7–§4.8 and §8 (`shape::rigorous_bits`). It includes
* one α ladder per height and a curve of degree arity at each roll-in round;
* one Johnson list for all tables, lifted to the top domain;
* the LogUp term under the verifier's multiplicity check Σ w_i·h_i < p;
* the Poseidon1 transcript's query-index sampling (about 0.55 bits at 48 queries and the largest LDE).

`batch-bench` prints both numbers for every layer. The query and batching terms dominate
every layer, and the outer layers all use the outer parameters (blowup 2^4, 48 queries,
16-bit PoW). W's and R's shapes are fixed by the key (§A.6); R's bound is computed from it
(`shape::tests::sixteen_slot_root_soundness_from_key`). Hash collision bounds: Poseidon1 digests of 8
elements (124 bits), keccak (128).

### A.8 Zero knowledge

* Only the client prover receives the private note witness. Its privacy assumptions and remaining proof obligations are in §0.7 and §A.1.
* The aggregation layers are not ZK, per the user decision that recursion need not be
  (`OPEN_QUESTIONS.md` Q3).
* Their witnesses are client proofs, which the aggregator receives anyway. The statement is
  public.
* Composition: the batch proof is computed from the client proofs and public data by a public
  algorithm, so any distinguisher for it is one for the client proofs (`docs/hash-based/ZK.md` §8).

### A.9 Root verifier (`RootVerifierTransact16P100`)

**Generated.** `just generate-verifiers` runs the following command from `crates/`
using the release CLI. The key, contract name and split path setting are also the
defaults in `crates/seal-stark-cli/src/verifier.rs`.

```sh
seal-stark gen-sol-root --key ../seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key --name RootTransact16P100 --paths 1
```

The generator writes three files.

* `seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol`: the fixed Yul template
  `crates/seal-agg/src/evm/RootVerifier.sol.tmpl` (extension-field arithmetic, transcript, FRI
  folding and Merkle code shared with the direct verifiers, §0.9) plus the Merkle injection
  schedule;
* `seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Constants.sol`: calldata offsets, counts, the memory map;
* `seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Data.sol`: three data contracts (runtime code `0x00 ‖ bytes`,
  ≤ 24,576 bytes each).

With `--paths 1` the verifier also authenticates the input and FRI path sets in separate
calls (`authenticate`, through `BatchSettlement.authenticateCompact`) and verifies the proof
prefix against both (§B.4). At 2,700 optimizer runs the root verifier has
21,524 bytes of runtime and 21,833 bytes of initcode including its three address arguments. Its three data contracts
have 16,385, 16,385 and 15,553 bytes of runtime (§5.1).

`just check-generated` regenerates all three and fails on a difference. The verifier is immutable
and has no owner. Its constructor takes the three data contracts; every call checks their
code hashes (failure 11) and copies them to memory.

**Data.** Concatenated, in this order:
* the transcript seeds (batch seed ‖ degree bits as extension elements, PCS seed, FRI seed);
* tables of g^n for the order-2^24 generator (n split into three bytes);
* the constraint constants and the linear coefficients;
* descriptor tables that drive the loops (per table, lookup table, quotient chunk, opened
  matrix, claim, (point, height) group, height, Merkle height group, FRI round);
* the constraint programs.

**Constraints.** Each table's symbolic constraints compile (`evm::compile`) to a register
program over a word array V of packed extension elements. V holds:
* the opened values;
* the recomposed permutation columns;
* the statement;
* the bus prefixes α_l + (b+1)·β_l^W and β_l;
* the terminals and the selectors;
* the powers of α;
* the constants.

Instructions are 8 bytes, `op | dst | a | b`:

| Op | Meaning |
|---|---|
| `MUL`, `ADD`, `SUB`, `NEG` | One arithmetic node. |
| `LIN dst, n` | V[dst] = Σ V[slot_i]·c_i over the n terms that follow, two per word (`slot:16 \| coefficient index:16`), for base constants c_i. Accumulates lanes (0, 2), (1, 3) and 4 in three words and reduces once. |
| `FOLD a, k` | acc += V[a]·α^k, k from the constraint's global index. |

* A linear subtree (sums, differences, negations and products by constants, whose inner nodes
  have no other use) becomes one instruction. After merging repeated operands, two
  terms with weights (1, 1) use `ADD` and weights (1, p − 1) use `SUB` in operand order.
  Each saves the 8-byte term word. Other linear forms use `LIN`.
* Allocate constant slots only for operands read by the emitted program or by a
  constraint fold. A constant used only as a linear weight stays in the coefficient
  table. For the 16-slot key, the 165 constant slots and 30 temporaries bring V to
  1,760 words. Each data contract stores up to 16 KiB of the 48,320-byte payload
  after a leading STOP byte.
* Each table checks `folded == quotient · Z_H(ζ)`, without inverting Z_H.
* The quotient is recombined from its chunks with the constants
  `K_c = Π_{j≠c} 1/(s_c^N·s_j^{−N} − 1)` of the key.
* Selectors use one batched inversion.
* The terminals must sum to zero (failure 12).

**DEEP.**
* The claims are grouped by (point, height): at most 2 per height, 11 for P100_BATCH.
* Per height, the α_pcs offsets run in claim order. Each matrix has a ladder of
  α^(offset+j) in lazy form, so one pass over a row (two multiplications per u32) gives
  α^offset·S_m(x).
* A claim at the next point multiplies that by α^width.
* Per query, the 11 denominators z − x_h are inverted together.
* The reduced opening at height log_blowup must be zero (failure 13).

**FRI.**
* Folding happens in the Montgomery domain, as radix-2 steps
  `(a + b) + β^(2^l)·(a − b)/x`, with 1/x = g^−(e·2^l + rev(i)·2^(24−la+l)) from the
  tables. The result is multiplied by 1/2^la.
* After a round, β^arity·ro_h is added when the height is reached.
* The final polynomial is a constant (failure 7).

**Merkle.**
* Queries are sorted once.
* Queries that agree above a group's height must open equal rows (failure 9).
* The four input trees are walked in lockstep on one sibling stream, injecting
  `compress(node, leaf digest of the node's first query)` at each lower height group.
* The FRI trees are walked one by one.
* The stream must be consumed exactly (failure 1).

**Failure codes** (`VerifyFailed(code)`):

| Code | Meaning |
|---|---|
| 1 | Calldata length or unknown root encoding marker |
| 2 | Non-canonical element |
| 3 | Statement value ≥ p |
| 4 | Proof of work |
| 5 | OOD point in a trace domain |
| 6 | Constraints |
| 7 | Final polynomial |
| 8 | Merkle root |
| 9 | Duplicate opening disagrees |
| 10 | Zero inverse |
| 11 | Data contract code hash, or an unknown instruction |
| 12 | Lookup terminal sum |
| 13 | DEEP point, or non-zero opening at the blowup height |

**Tests** (`seal-pool/packages/contracts/test/seal/RootPaths16.t.sol`, `seal-pool/packages/contracts/test/seal/CompactOpening.t.sol`,
`seal-pool/packages/contracts/test/seal/SealPoolBatch.t.sol`; `crates/seal-agg/tests/evm.rs` for the Rust reference):
* the committed sixteen-slot fixture verifies through the split paths and the compact
  transport;
* rejection of a changed statement, changed paths and tampered openings.

With Python 3.11+, Forge 1.5.1 and Solidity 0.8.36 installed by `just build-contracts`,
run `just test-root-arithmetic`. The [test](../../scripts/tests/checks/root-arithmetic.py)
compiles the generated interpreter functions in a temporary Forge project. It runs the
six table programs independently with four fixed inputs and twelve seeded inputs. It
compares hashes of the accumulator and all registers against a scalar polynomial model.
Set `SEAL_TEST_SEED` to replay a seed. This checks the interpreter in isolation. The
whole-proof tests above also cover the transcript and the call sequence.

### A.10 Measurements

Apple M4 Pro, 24 GB. The batch transaction and aggregation are in §B.5.

**Root verifier gas by stage** (Forge, the eight-slot verifier and its compact fixture before the sixteen-slot route replaced it, cumulative execution in brackets):

| Stage | Gas |
|---|---|
| Data load and transcript | 0.34M (0.34M) |
| Constraints at ζ (6 tables, interpreter) and quotients | 3.47M (3.81M) |
| DEEP setup (claim sums, α ladders, β powers) | 1.13M (4.95M) |
| 22 queries: DEEP and FRI folding | 4.41M (9.36M) |
| Merkle (4 input trees in lockstep, 8 FRI trees) | 1.03M (10.39M) |
| **`verify` call, execution** | **10,400,770** |
| Transaction, standard calldata pricing (196,068 bytes of ABI calldata) | **13,478,230** |

**Earlier eight-slot gas work.** The template used linear subtrees compiled to lazily
reduced sums (`LIN`), per-matrix α ladders and an in-place Merkle walk. This
benchmark used 10,000 optimizer runs on the eight-slot root verifier.

In the earlier schoolbook-multiplication profile, `ef_mul` cost about 660 gas, the
interpreter about 130 gas of dispatch per instruction, and a row dot product about 90 gas per
u32. The remaining ideas: cross-query batch inversion; straight-line code for the Poseidon1
table (too large for one contract). The root's six tables evaluate 1,056 general extension
multiplications and 4,200 linear terms at ζ, and the DEEP side has 36 claims over 11
point/height groups.

**Earlier eight-slot sizes.** The root verifier had 23,667 bytes of runtime
code. Data contract initcode measured 29,493, 29,213 and 9,677 bytes, with
each runtime within the 24,576-byte EIP-170 limit. The 16-slot release uses
the separate optimizer profile in §A.9.

**Open risks.**
* **Gas margin.** Measure all four receipts for the target network (§B.5).
  Recheck each transaction after any root-key, verifier or gas schedule change.
* **Security of other batch shapes.** Repeat the per-layer accounting whenever the
  circuit tables change. The 8- and 16-slot production measurements are recorded (§A.7,
  `OPEN_QUESTIONS.md` Q15).
* **Prover resources.** Single-batch proving keeps one prepared layer resident, and
  `seal-stark` keeps every array of at least 16 MiB in scratch files. R holds the most:
  3.8 GiB of scratch at its peak with the lazy root (§B.5). The retained
  `Aggregator` amortizes preparation across batches and keeps every owner resident.
* **Upstream.** Still to report: the salt-claim gap and the periodic-column layout bug. Still
  to request: a public statement-aware prover builder, a read accessor for
  `VerifiedStatementTargets` (it would remove two of the four patch changes), and a
  statement-composition hook on the pair aggregation (change 4). Upstream
  restricts trusted statements to its built-in Statement AIR; that restriction is why K and W
  exist.

## B. Batch path for transact

§A is normative for the layers, the root statement, padding and the root verifier; §B.4 is
normative for batch settlement (`BatchSettlement` and `SealPool.settleVerified`). §B.2 is the
cost model, §B.3 the sixteen-slot measurements and the append design (not built), and §B.5
holds the measurements of the deployed route.

### B.1 The aggregator is generic over the child

`crates/seal-agg/src/child.rs`: a `Child` trait gives the aggregator the client AIR, the
public values per slot (`SLOT_PV`), witness → ZK client proof, native verification and the
padding witness. `Aggregator<C>`, `ClientProof<C>` and `Batch` (`slot_pv`, `slot(i)`) follow.

| Child | AIR | `SLOT_PV` | Padding witness |
|---|---|---|---|
| `Transact` | `TransactAir<2, 3>` | 76 | both inputs disabled, a random unconstrained `root` (§2.3), zero-share outputs, `publicOut = 0`, `ctx = 0` |

* **Layers.** L1…L(log₂ S), K, W and R as §A.3. The root statement is the 16 limbs of
  `keccak256` over the slot values in Montgomery LE32 form (§A.5), `S × 76` values: the pool
  hashes `304·S` bytes.
* **One root key per (child, S).** Every layer pins its child's key, so a transact batch of 8
  and one of 16 have different root keys and each its own generated `RootVerifier` (same
  template, `seal-stark gen-sol-root`).
* **Padding** belongs only to the authenticated suffix (§A.2). A real row with
  disabled inputs still goes through the context, scope and eligibility checks.
  If it settles, it publishes two dummy nullifiers and zero-share outputs.
* **Test** `transact_child`: TEST_BATCH transact proofs aggregate in slot order, the digest
  matches, a changed output commitment does not aggregate.

### B.2 Cost model and slot count

For the split route, sum the four transaction receipts. Check each transaction
against its own gas limit. Divide the total by the number of actions that actually
settle to obtain the cost per successful action. If every row is skipped, the
transactions still cost gas and there is no per-success figure.

* The input and FRI path transactions authenticate two separate sets of openings.
  Their sizes depend on the query indices and any shared Merkle paths.
* Certification verifies the prefix against both sets and the statement digest.
* Settlement with a certificate sends `n` side-data records and `n` rows of 304
  bytes each, plus **one** 304-byte padding row when `n < 16`. The contract
  hashes all 4,864 reconstructed bytes and decodes the `n` real rows.
* Each settled row spends two nullifiers, appends three leaves and can pay a
  recipient and a relayer. Skipped rows still incur checks and event costs.
  The cost of a later `commitRoot` is separate.

See §B.5 for the eight-real-row fixture and
[mainnet fork receipts](../operations/COSTS.md#mixed-withdrawals-through-the-relayer)
for batches of 4, 8 and 16 mixed withdrawals.

**Why 16, in four transactions.** One transaction carrying an eight-slot root proof used
15.75M gas for eight ETH withdrawals, close to the 2^24 cap. Splitting the root proof's
verification over three transactions (§B.4) leaves the settlement transaction only the
statement hash and the slots, so sixteen slots fit with room to spare. The pool commits the
new root separately (§0.4).

**Aave payouts.** A batch may contain at most `BATCH_MAX_AAVE_PAYOUTS = 2`
Aave payout rows (§B.4). The limit includes rows later skipped during settlement.

### Batch settlement in four transactions

The pool's batch entry point is callable only by its immutable `BatchSettlement`, which holds
one root verifier: `RootVerifierTransact16P100` with the pinned `root16.key`. A user's
ordinary direct proof still settles a single action. A batch client proof fixes
`actionHash = BATCH_TAG = bytes32("seal/batch")` (left-aligned, zero-padded) in the existing
transact context, whatever the number of slots in its batch; the fee, payee and deadline are in
that context, so changing any of them changes it.

The recursive circuit hashes sixteen ordered 76-element rows. The caller sends the n active
rows (1 ≤ n ≤ 16) and, when n is below sixteen, one copy of the repeated padding row. The
padding row's final 28 field elements must be zero, covering public asset, public output,
context, scope and refund. `BatchSettlement` rebuilds the complete 4,864-byte Montgomery
encoding and hashes it, decodes the active prefix and passes it to the pool. Each row is
checked statically (a failure reverts the whole batch) and then either settles or is skipped
on chain state that can change after the relayer admitted it (§B.4).

**Root verification in separate transactions.** The native verifier can export the prefix through `CD_SIBLINGS` plus the input-tree and FRI-tree multiproofs. Each path transaction carries its roots, the original query indices as big-endian EVM words, the slot-major leaf digests and the sibling stream. The Solidity verifier sorts the indices and verifies that stream against the roots, requires exact consumption and stores a hash of the roots, indices and leaf digests in a namespace specific to that tree family and verifier deployment. The preprocessed input root is a key constant. The proof prefix regenerates its Fiat–Shamir indices from the public statement, performs all algebraic, FRI fold and duplicate-opening checks, reconstructs the two hashes and requires both path authentications. Either authentication may arrive first. A cached path alone authorizes no state change in the pool.

The final call may verify the prefix and settle atomically or certify first and settle later. Pool eligibility, fees and deadlines are checked at settlement in both cases. The client proof and recursive relation are the same for both submission routes. This adds an implementation and deployment assumption around the immutable verifier/router pairing.

### B.3 Alternative design for proving output appends inside a batch

For the existing slot-value statement, `seal-stark aggregate --slots 16 --params p100
--out DIR --out-key DIR/root.key FILE...` verifies the native proof and its compact encoding.
Use `gen-sol-root --key DIR/root.key --out SOL_DIR` to generate its verifier. The deployed
route (§B.4) uses this shape with the committed `root16.key`.

**Sixteen real withdrawals, on-chain inserts.** A local pool build widened the batch array
to 16, public values to 1,216 and the duplicate-nullifier buffer to 32. Seventeen deposits
funded sixteen P100 client proofs with distinct ETH recipients and relayers. The 16-slot
root used its own key. Its 194,532-byte proof verified on Osaka Anvil for 13,456,832 gas.
Full settlement on Osaka exhausted 16,777,216 gas and reverted at leaf index 17. On a
Prague Anvil with a higher transaction limit, identical inputs settled for 18,049,985 gas.
The leaf index advanced to 65 and all 16 withdrawal amounts and 16 fees matched.
The 1,272,769-gas shortfall applies to this workload with the static ABI and on-chain
inserts. The append circuit described below changes the proved statement.

**Sixteen withdrawals with the existing proof statement.** In a second local pool build,
the caller supplied the 1,216 public values as 4,864 Montgomery little-endian bytes.
The pool hashed those bytes for the root statement, checked and decoded fixed-width
fields at settlement, and required all 16 slots to succeed. Within-slot nullifiers must
differ. Across slots the spent map catches duplicates as each successful slot spends its
nullifiers. The proof, recipients, fee amounts, and 48 on-chain tree inserts were the same.

| Distinct ETH recipients and relayers, one proof and one transaction | Gas used | Fork and outcome |
|---|---:|---|
| All 32 addresses already held ETH | 16,643,848 | Osaka, settled |
| Five fresh addresses, 27 already held ETH | 16,768,848 | Osaka, settled |
| Six fresh addresses, 26 already held ETH | 16,777,216 | Osaka, out of gas and reverted |
| All 32 fresh | 17,443,848 | Prague with raised limit, settled. Osaka reverted at its cap. |

The initial-balance experiment assigned one wei to each existing test address before
submission. Each fresh payout address cost another 25,000 gas in this fixture. The actual
proof size and settlement state also affect the gas required. The all-fresh comparison
saved 606,137 gas relative to the static ABI and left 666,632 gas to save for one transaction.

A second entry point verified the same proof against its 32-byte digest and stored that
digest in the pool (13,597,846 gas on Osaka). A separate permissionless transaction hashed
the packed slot values, consumed the matching certificate and settled all sixteen
withdrawals to the fresh addresses (3,899,070 gas). Total gas was 17,496,916. Tests checked
all 32 balances, all 32 spent nullifiers, and the leaf count from 17 to 65. They also
checked rejection of an uncertified digest, changed slot data, changed payout and replay.
Certification reserves no notes. Certificates that never settle occupy storage. §B.4 is the
route these prototypes became.

The root proof's statement would also carry `oldRoot → newRoot` for the batch's 3S output
commitments, and the pool would store one root instead of hashing per leaf. Per slot, the
three leaf inserts leave the pool; per batch it reads and writes the batch root and count and
marks `newRoot` known, so no `commitRoot` is needed.

**Where the append circuit sits: in K.** K already holds every slot value as circuit targets
(it hashes them with keccak), so it can append without new layers:
* private inputs: the authenticated batch-tree frontier at the next free leaf index
  `start`, reconstructed from settlement events;
* leaves: visit slots in order, then visit the three `cmOut` values in output order. The
  boolean enabled bit gates each frontier update and index increment. A disabled slot
  consumes zero indices. Sixteen enabled slots append 48 leaves, including when the range
  crosses a power-of-two boundary;
* authenticate the starting frontier and count against `oldRoot` using the empty subtrees
  of §0.3, then fold the resulting frontier into `newRoot`. Constrain the starting index,
  ending count and every append to the reserved batch range (§1.6);
* the hash is the circuit's existing Poseidon1 truncated compression
  (`TruncatedPermutation<Poseidon1-16, 2, 8, 16>`, the MMCS compression), which is exactly
  the tree's `compress` (§0.2);
* The proposed K preimage is the 16 × 76 Montgomery u32 values in §A.5 order, the two
  roots in the 32-byte §0.3 encoding, the four-byte little-endian first leaf index, then a
  two-byte little-endian bitmap (slot zero in bit zero). The pool rebuilds it from the
  transaction and the stored batch root and index. The root
  statement stays 16 limbs and W and R do not change. `OneToOne` builds K from public
  builder calls, so no vendor change is expected (to confirm).

**Pool-side consequences.**
* A batch-only tree, in its own leaf-index range (§1.6): batch outputs go into a tree that
  only batches append to (deposits and direct `transact` keep the on-chain frontier).
  Otherwise every deposit would make a pending batch stale.
* An enabled slot with an unknown root or a spent nullifier must **revert** the batch (its
  outputs are already in `newRoot`), where §B.4 skips it. The pool checks roots and
  nullifiers before calling the root verifier, so a stale batch reverts cheaply. A front-run
  (one slot's note spent directly first) costs the aggregator one re-proof of K, W and R.
* Disabled slots: no nullifier recorded, nothing appended; a real slot that the aggregator
  disables simply did not settle.
* **Prover resources.** With digest statements and scratch files, sixteen ordinary slots
  aggregate in 195.84 s on a 16 GiB M2 Pro at four workers with a 0.70 GB footprint (§B.5).
  The additional append constraints still need measurement.

The sixteen-slot key accepts any mix of supported transact proofs. Transfers and ETH
withdrawals can occupy any position. The aggregator needs the proof and its 76 public
values. The pool uses the context preimage for settlement. Public payouts are visible
in those public values. The submitter may split an expensive candidate into smaller
batches before proving. A partial batch uses padding and the same key. Each subsequent
batch must take its own starting root and index from the state after the preceding batch.
Estimate the actual signed-call inputs before submission and leave headroom for calldata
and payout variation. On Osaka each transaction gas limit must fit within 2^24.

For the gas model, compare slot values in the static ABI (one 32-byte word per value)
with four-byte words, either big-endian canonical or little-endian Montgomery. All representations
must reject values ≥ p and produce the same §A.5 digest over Montgomery
little-endian words. Settlement recovers canonical integers before consuming the fields.

**Settlement budget on the M4.** The model uses the #28 Solidity source at
`fe4e0820` and the eight-withdrawal Anvil receipt (16,461,807 gas). Each enabled slot
spends two nullifiers and emits three output commitments. ETH recipients are fresh EOAs.
The final column uses packed Montgomery words, canonical range checks, atomic spent-map
checks, a four-word decoder, fixed-width digest reads and direct ctx/scope comparisons.
The contract checks the enabled bitmap in this harness. Each slot's ctx and scope are
still checked against the same public fields.

| Sixteen-slot ETH batch | Static ABI projection | Optimized projection |
|---|---:|---:|
| Sixteen private transfers | 15,900,901 | 15,377,958 |
| Eight transfers and eight withdrawals, one relayer | 16,248,774 | 15,727,051 |
| Eight transfers and eight withdrawals, distinct relayers | 16,489,973 | 15,968,138 |
| Sixteen withdrawals, one relayer | 16,557,390 | 16,036,927 |
| Sixteen withdrawals, distinct relayers | 17,074,233 | 16,553,506 |
| Eight enabled withdrawals, distinct relayers; eight disabled slots | — | 15,518,951 |

The table uses the original root encoding. Replaying the harness and subtracting the
measured eight-slot root receipt saving (618,480 gas) gives 15,935,026 gas for sixteen
distinct-relayer withdrawals, 842,190 below the transaction cap. Keeping the measured
on-chain inserts in that same scenario gives 17,406,120 gas (add 1,518,094 and remove
the proposed 47,000 root write). Both figures still price an eight-slot proof.

Using the **measured sixteen-slot receipt** as the baseline gives a second estimate.
For distinct-relayer ETH withdrawals the harness measured 4,428,844 gas of pool execution
plus slot calldata with the static ABI, and 3,832,810 with packed values and atomic checks.
Removing 1,518,094 of measured inserts from the packed case and budgeting 47,000 for the
root update gives 2,361,716. Applying that difference to the 18,049,985 receipt projects
**15,982,857 gas**, or **794,359 below the cap**. Packing and atomic checks alone project
17,453,951. The estimate assumes comparable terminal proof cost after changing K and
excludes unmetered binding and preflight work. A fresh append-proof receipt decides the margin.

The all-distinct withdrawal case in the table saves 520,727 gas. Its intermediate projections after
packing, atomic checks, four-word decoding and fixed-width digest reads are 16,938,388,
16,872,416, 16,769,968 and 16,624,336. The remaining margin of 223,710 is relative to
the protocol cap. The eight-enabled case carries all sixteen slots of synthetic public
data. Two transactions each pay their own root verification.

Reproduce with `python3 scripts/hash-based/bench-batch16/measure.py PATH_TO_HINT_CHECKOUT/contracts
--receipt 16461807` and Foundry 1.5.1, after initializing that checkout's forge-std
submodule. The script prints execution, insert execution, slot calldata and projected
transaction gas. It subtracts the matched eight-slot execution and slot calldata from
the receipt, adds the sixteen-slot measurements, removes the measured leaf insert cost
and adds 47,000 gas for the proposed root write. Each projection retains the measured
eight-slot proof cost. The regenerated verifier, root-transition binding and preflight
still need a real receipt. The table covers plain ETH payments to EOAs. Contract payees,
Aave and ERC-20 settlement need separate measurements. Use the greater of the ordinary
calldata-plus-execution charge and the EIP-7623 floor for the complete transaction.

### B.4 Batch settlement (normative)

```
BatchSettlement(IRootVerifier aggregate)
authenticateCompact(bool fri, bytes packet)
certify(bytes proof, bytes32 digest)
settle(SealPool pool, bytes proof, bytes packed, BatchSlot[] slots)
SealPool.settleVerified(bytes32 digest, uint256[76][] rows, BatchSlot[] slots)
BatchSlot = (address recipient, address relayer, uint256 fee, bytes32 memoHash, bytes32 hint, uint256 expiry)
```

Any account can send each transaction. Each public fee goes to that slot's bound relayer.

* **Root key.** `just generate-verifiers` builds `RootVerifierTransact16P100`
  from the 16-slot `Aggregator<Transact>` key under `P100_BATCH` (§A.9).
  It is the template of §A.9 over the root shape of §A.6 with split path authentication, at
  2,700 optimizer runs (`foundry.toml`), with three data contracts. `just generate-verifiers`
  regenerates it, `just check-generated` checks it. `BatchSettlement` takes it as its only
  constructor argument. SealPool takes the `BatchSettlement` as its fifth constructor argument
  (`rootVerifier`); zero disables batches.
* **Batch tag.** Every batch client proof binds `actionHash = BATCH_TAG =
  bytes32("seal/batch")` (left-aligned, zero-padded; `seal_core::domains::BATCH_TAG`). A
  batch has 1..`BATCH_SLOTS` = 16 rows; the tag does not depend on the count.
* **Transactions.** Call `authenticateCompact(true, fri)` and
  `authenticateCompact(false, inputs)` in either order. Each authenticates one
  set of paths. With those records present, the prefix of length `CD_SIBLINGS`
  can go to `certify(prefix, digest)` followed by `settle(pool, "", packed, slots)`,
  or directly to `settle(pool, prefix, packed, slots)`. The latter checks the prefix
  and settles in one call. A complete proof includes its paths and can be verified
  without the two earlier calls, if the transaction fits. Only settlement can
  change pool balances or spend nullifiers.
* **Statement.** `packed` holds the n real rows (Montgomery little-endian u32 words, 304 bytes
  per row, in the layout of §2.2 and slot order: the leaf order of §A.4's tree, whose top pair
  level is L4 at 16 slots), then exactly one padding row when n < 16 (`InvalidBatch`
  otherwise, or for n = 0 or n > 16). The padding row's bytes from 192 on (public asset,
  public output, ctx, scope, refund) must be zero. `settle` repeats it to 16 rows, hashes the
  4,864 bytes (§A.5), decodes the real rows (a value ≥ p reverts `InvalidBatch`) and calls
  `settleVerified`, which reverts `InvalidProof` unless the caller is the pool's
  `rootVerifier` and the row and slot counts agree.
* **Static checks.** A failure reverts the whole batch. The pool checks
  each row in order against the side data, chain and pool configuration.
  The Aave payout count includes all earlier rows. The relayer checks
  individual slots with `seal-stark batch-check` before admission.
  1. ctx must equal the ctx of `slots[s]` with `actionHash = BATCH_TAG`, and the scope must be
     this pool's (`BatchContextMismatch(s)`). **Adapter proofs are not batched**: a proof
     bound to an action (intent, RFQ, conversion) cannot match; adapters settle through
     `transactForAction`, which needs the adapter as `msg.sender` and its atomic legs.
  2. The two nullifiers of the row differ (`BatchDuplicateNullifier(s)`).
  3. A nonzero fee needs a relayer (`ZeroRecipient`).
  4. `publicOut = 0` requires `pubAsset = 0` (`PublicAssetWithoutOutput`) and `fee = 0`
     (`FeeTooHigh`).
  5. An idle payout needs `fee ≤ publicOut` (`FeeTooHigh`) and a recipient unless all of it is
     the fee (`ZeroRecipient`). An Aave payout needs a recipient (`ZeroRecipient`) and counts
     toward `BATCH_MAX_AAVE_PAYOUTS = 2` whether it settles or not (`TooManyAavePayouts`). Any
     other mode, or Aave on a pool without Aave, reverts (`BadMode`).
* **Skips.** For a statically valid row the pool applies the following checks
  in order. The first failure emits `BatchSlotSkipped(s, reason)`. That row
  spends no nullifiers, inserts no leaves and pays no fee.
  1. The root is absent from `rootTime` (`SKIP_UNKNOWN_ROOT` = 5). A batch
     never commits a root. Call `commitRoot` first for new deposits.
  2. The block timestamp exceeds the expiry (`SKIP_EXPIRED` = 1).
  3. Either nullifier is spent, including by an earlier row of this batch
     (`SKIP_SPENT` = 2).
  4. A refund uses a root younger than `REFUND_DELAY` (`SKIP_REFUND_EARLY` = 4, §1.7).
  5. The Aave redemption or either direct reserve payment fails
     (`SKIP_AAVE` = 3, §4.1). A self-call restricted to the active settlement
     executes the redemption. A failed second leg rolls back the first payment
     and the share burn. Earlier settled slots remain settled.
* **Settled rows.** The pool marks both nullifiers spent, inserts three outputs
  and emits `Transact`, as on the direct path. A nonzero public output also
  emits `Payout`. The recipient receives `assets − fee`. Each ERC-20 Aave
  fee is paid from the reserve in that slot, leaving pending groups untouched.
  The pool groups other fees by relayer and token, paying the accumulated
  amount when a nonzero grouped fee changes either of them or the batch ends.
* **Summary.** The pool emits `BatchSubmitted(digest, settled, skipped)` after
  processing the real rows.
* **Retries.** A certificate authenticates the digest. It does not consume the
  rows. Every call to `settle` rechecks their eligibility. A row that settled
  cannot pay again because its nullifiers stay spent. A skipped row can settle
  under the same certificate if it becomes eligible at or before its expiry.
  For example, an unknown root can be committed while it is still current. See
  `test_skipped_rows_can_settle_under_the_same_certificate` in
  `seal-pool/packages/contracts/test/seal/SealPoolBatch.t.sol`. An Aave row
  skipped while Aave can't pay, and a refund skipped for its young root, can
  settle the same way (`test_aave_skip_settles_later`,
  `test_early_refund_skip_settles_later` in `BatchSettlement.t.sol`). An
  expired or spent row never can. So the wallet keeps the notes of a slot the
  relayer reports skipped or released until the chain settles it, spends its
  nullifiers or passes its expiry, and proves it again only over the same
  nullifiers, so at most one of the two can settle.

**Bounded payouts.** Apply the gas rules for the target chain and fork (§0).
Where EIP-8037 applies,
creating accounts or storage entries also consumes state gas. Estimate the final payout
against the intended state even if a previous receipt used far less than the execution cap.
The [relayer](../../intent-service-rs/README.md#batch-route) allows a higher signed limit
only for the configured settlement contract's final call on Sepolia.

The pool limits the gas it forwards to payees.
* ETH payees get `BATCH_PAY_GAS = 50,000` gas and no return data is copied; a failed push is
  credited to `pending`. The payee collects the credit with `claim`, or anyone pushes it to the
  payee with `claimFor(payee)`, which forwards all remaining gas. A payee that rejects it keeps
  the credit. This pays a contract that needs more gas than the batch gives and cannot call
  `claim` itself.
* For pool-paid ERC-20 transfers, `transfer` gets `BATCH_TOKEN_GAS = 100,000` gas, reads at most 32 bytes back, and must
  succeed (`TokenCallFailed`). Any ERC-20 can be deposited, so the token set of a batch is the
  aggregator's choice: a token whose transfer costs more than a standard one shrinks the margin;
  an aggregator should batch only tokens it has simulated.
* **Aave payouts.** Each batch permits up to two. All four transactions fit the Osaka cap
  in [fork tests](../operations/COSTS.md#mixed-withdrawals-through-the-relayer) with two
  Aave V3 withdrawals. The root proof's size varies by about ±1 KB with query collisions.
  An aggregator simulates each batch with its actual payouts. Deferring a withdrawal
  would add a claim path and a rate change between settlement and claim. The direct
  route handles one withdrawal per transaction.

### B.5 Measurements

**Release fixture.** The committed 16-slot proof covers eight real rows
(seven with a public payout and one private transfer) and eight padding rows.
The test uses ETH and a local token. Each transaction starts cold. A
subsequent root commitment is separate. The Forge column uses the meter in
`seal-pool/packages/contracts/test/seal/SealPoolBatch.t.sol`. The signed column
uses the same proof and the client versions in §5.3. These are local
measurements with the release verifiers and pool. The settlement cost depends
on token behavior and the starting state.

| Call | Calldata bytes | Forge gas estimate | Signed gas used on Osaka |
|---|---:|---:|---:|
| `authenticateCompact` for FRI paths | 57,284 | 2,302,970 | 2,302,970 |
| `authenticateCompact` for input paths | 61,700 | 2,478,560 | 2,478,560 |
| `certify` | 80,772 | 10,368,848 | 10,378,690 |
| `settle` with an empty proof | 4,516 | 2,010,674 | 2,040,587 |
| **Total** | **204,272** | **17,161,052** | **17,200,807** |

The receipts average 2,150,101 gas per settled action, rounded to the nearest
unit. Each of the four transactions fits the Osaka cap separately. Run
`just test-contracts -vv --match-test test_four_transactions_settle_8_real_slots`
to reproduce the Forge column. For current fee planning, use
[measurements on an Ethereum fork](../operations/COSTS.md#mixed-withdrawals-through-the-relayer)
and simulate the actual settlement (§B.4).

Earlier eight-slot measurements, one transaction with the whole root proof (the route the
four transactions replaced):

| | Gas | |
|---|---|---|
| Root verify, transact key: execution / transaction (196,068 bytes of ABI calldata) | 10,400,770 / 13,478,230 | forge |
| 8 real slots, fixture (withdrawals and transfers, ETH and a token) | 15,602,031 | forge |
| 8 ETH withdrawals, fresh recipient and relayer per slot | 15,749,892 | Anvil |

The eight-withdrawal run took 174.07 s for aggregation on an M2 Pro with 16 GB under
memory pressure. Root proving alone took 105.13 s and peak process footprint was
21.11 GB. On a 24 GB M4 Pro, an earlier run took 41.93 s with 22.09 GB peak footprint.
Both runs started with eight completed client proofs. Forge uses the committed fixture.
Anvil generates a fresh proof, so FRI query collisions affect its calldata and gas.

For a matched comparison, sending the same fixture to the old and new verifier on Osaka
Anvil reduced root verification from 14,062,403 to 13,443,923 gas. In Forge the same
mixed eight-slot pool call fell from 16,199,879 to 15,571,582. Direct Osaka verification
of either transact fixture saved 39,690 gas and either consolidation fixture saved 40,180.

Settlement per real slot (harness, no proof: `settle(8 slots) − settle(8 unknown roots)`,
baseline 18,166, divided by 8; fresh recipients):

| Slot | Gas per slot |
|---|---|
| transfer (`publicOut = 0`) | 172,232 |
| ETH withdrawal, one relayer for the batch | 215,330 |
| ETH withdrawal, a relayer per slot | 244,874 |
| ERC-20 withdrawal (mock token), one relayer / a relayer per slot | 202,993 / 215,786 |
| 2 Aave (mock pool) + 6 ETH withdrawals, a relayer per slot | 247,731 |

Add the per-slot calldata and statement work, already in the `settle` row.

**Aggregation memory.** `seal-stark` (`crates/seal-stark-cli/src/scratch.rs`) is the only
process that proves batches. Its global allocator places every allocation of at least 16 MiB
in an unlinked file under a private scratch directory, mapped shared, while `aggregate`,
`batch-fixture-transact` or `demo-batch` runs. That covers the LDE matrices, Merkle digest
layers and FRI rounds. Smaller allocations go to mimalloc with immediate purge. The kernel
writes cold pages of those files back and reclaims them, so resident memory stays well below
the live data. The bytes are those of the heap, so keys and proofs do not depend on the
scratch setting.

* The directory is `/var/tmp/seal-stark-UID/run-PID` on Linux (the system temporary
  directory elsewhere), mode 0700, removed when the command exits. `--scratch DIR` moves it
  and `--scratch off` keeps everything on the heap.
* With less than 6 GB free there, or on tmpfs (which would hold the files in memory), the
  default directory is skipped and the arrays stay on the heap; a `--scratch DIR` given
  explicitly is refused instead.
* R needs the most: its four input commitments keep 14.04 GB of LDE matrices and 4.29 GB of
  Keccak digests while FRI opens them (§A.9). Before the lazy root, a 16-slot `aggregate`
  mapped at most 19.85 GB and wrote 49.04 GB of scratch in total; with it, at 2 threads on a
  16 GiB M2 Pro, it mapped at most 3.8 GiB and wrote 25.5 GiB, in 189 s.

**Lazy root.** R keeps the coefficients of each LDE of at least 32 MiB and recomputes a block of
rows with one coset DFT when the Merkle builder or the opening reads it, and its Keccak trees
drop their bottom three digest layers, recomputed at the queried leaves (vendor/PATCHES.md §5).
That removes about 13 GB of R's 14.04 GB of LDEs and 3.75 GB of its 4.29 GB of digests. Proofs
are byte-identical. The highest peak is then W's, so a 16-slot batch fits in memory and the
scratch files are no longer needed on an 8 GB machine.

**Digest statements.** Before §A.4's digests, each level exported its children's statements
concatenated, and the 16-slot tree carried 1,216 values at L4. Committed LDE per node grew
from 0.4 GB at L1 to 3.1 GB at L2 and 4.9 GB at L3, and an L3 node took 25–32 s at four
workers. With digests, L2, L3 and L4 each commit 1.58 GB, K 2.36 GB and W 3.15 GB, at any
slot count. A per-layer profile on the 16 GiB Apple M2 Pro at four workers, system allocator and
no scratch, peaked at 4.66 GB footprint before R. The tables of each layer are in the
`PQ3_AGG_TRACE=1` output.

**Sixteen slots on the M2 Pro.** Apple M2 Pro, 16 GiB, four workers, scratch and mimalloc,
`demo-batch --count 16 --slots 16 --threads 4` with fresh client proofs. Another
build shared the machine. Memory is in decimal GB.

| Stage | Time (s) |
|---|---:|
| Setup (layer circuits; no padding needed) | 44.57 |
| L1 (8 nodes) | 30.85 |
| L2 (4 nodes) | 45.33 |
| L3 (2 nodes) | 13.44 |
| L4 | 7.81 |
| K | 9.05 |
| W | 13.43 |
| R | 75.92 |
| **Aggregation, L1–R** | **195.84** |

Peak process footprint was 0.70 GB. Maximum RSS was 9.23 GB, which counts resident pages of
the scratch files. The root proof verified natively and with the flat EVM verifier, with
193,860 bytes of root calldata.

| Run (same machine, four workers) | Wall (s) | Peak footprint (GB) | Max RSS (GB) |
|---|---:|---:|---:|
| `batch-fixture-transact --slots 8` (8 client proofs, 8 slots) | 203.70 | 0.72 | 10.14 |
| `batch-fixture-transact --slots 16` (8 client proofs, 16 slots) | 243.46 | 0.69 | 6.45 |

Both wall times include the seeded client proofs.

**Eight gigabytes.** A Lima VM (Apple virtualization, Ubuntu 24.04 aarch64) on an Apple M4 Pro
with 4 vCPUs and 8 GiB, the prover in a cgroup with `MemoryMax=6500M` and no swap,
`demo-batch --count 16 --slots 16 --seed 7 --threads 4`. Times are the proving of each layer;
"Aggregation" is L1 to R without setup.

| Run | L1 | L2 | L3 | L4 | K | W | R | Aggregation (s) | Max RSS (GB) | Written (GB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Dense, scratch on | 8.66 | 16.17 | 8.12 | 4.23 | 6.34 | 8.40 | 30.28 | 82.2 | 6.8 (cgroup cap) | 53.5 |
| Lazy R, pruned digests, `--scratch off` | 8.49 | 15.31 | 7.66 | 3.81 | 5.52 | 7.55 | 14.98 | 63.3 | 4.37 | 0.002 |

Wall time with the 16 client proofs was 1:54 and 1:33. A lazy LDE without pruned digests and
without scratch was killed by the cgroup in R. The same command on the Mac host without
scratch peaked at a 4.63 GB footprint (W) and proved R in 10.3 s. The 16-slot
`batch-fixture-transact --threads 1` took 4:54 at 6.55 GB maximum RSS with 49 GB written before,
and 4:41 at 4.37 GB with nothing written after, with identical output files. Set
`PQ3_AGG_TRACE=1` to print timing, footprint and RSS at each layer boundary (on Linux,
`VmRSS` and `VmHWM`).

**Four gigabytes.** The same VM with 2 vCPUs and 4 GiB (3.9 GB visible to Linux), the prover
in a cgroup with `MemoryMax=3000M` and no swap, which leaves about 0.9 GB for a relayer and its
database, `demo-batch --count 16 --slots 16 --seed 7 --threads 2`. Below 6 GiB (the cgroup's
`memory.max` or `MemTotal`) the prover chooses the low-memory mode by itself: K and W keep lazy
LDEs as R does, R's quotient chunks are extended lazily, and a lazy commitment is opened in row
chunks without `1/(z - x)` over its whole domain; no Merkle tree holds a layer it will prune
(vendor/PATCHES.md §5). `SEAL_LAZY_LDE_LAYERS=root|large|all` overrides the choice.

| Run (2 vCPUs, 3 GB cgroup) | L1 | L2 | L3 | L4 | K | W | R | Aggregation (s) | Max RSS (GB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Previous prover, every layer lazy (load 12) | 19.47 | 36.00 | 18.13 | 9.01 | 14.43 | 19.01 | killed | — | 3.06 at the kill |
| Low-memory mode, quiet host, root at 22 queries | 15.75 | 29.18 | 14.63 | 7.31 | 14.09 | 18.27 | 30.56 | 129.8 | 2.22 |
| Low-memory mode, host under other builds (load 12) | 17.48 | 33.06 | 15.22 | 8.01 | 13.70 | 18.85 | 41.58 | 147.9 | 2.48 |

The previous prover was killed by the cgroup in R, which peaked at 3.84 GB uncapped. Timing on 2 vCPUs follows the host's load: with three other
builds running the same command took 164 s and 279 s, at the same 2.48 GB. At four workers under
`MemoryMax=6500M` the mode stays `root` and aggregation took 63.4–69.6 s against 65.4–66.8 s for
the previous prover in alternating runs, at 4.35 GB. The 16-slot `batch-fixture-transact
--threads 1` writes the same files with the previous prover, in either mode; with more workers
R's 24-bit query grinding can find a different witness, so two runs of either prover differ.

**Recursive proving experiments.** These keep the proof system and the root statement:

* Retain the layer owners between batches. Setup is 44.57 s of the run above, repeated by
  every `aggregate` process, and R's 3.32 GB preprocessed LDE is derived from the key.
* Prove sibling nodes of L1 and L2 concurrently under a fixed worker budget.
* Pair four children per node instead of two, which halves the number of levels.
* Recompute R's LDE rows at the queried positions instead of keeping the matrices, and stop
  its Merkle trees a few levels short of the leaves (leanVM's two memory levers). Done for R
  ("Lazy root" above).

leanVM publishes a 118 ms experimental CPU benchmark for one two-to-one fold of
already-proved leanVM children on a 48 GB M4 Max. Its parent uses rate 1/2, yields
a 247.0 KiB proof and takes 7.913 ms to verify natively. Its binary field,
WHIR/Ligerito PCS and batched GKR Keccak implementation differ from the Seal
recursion stack. A comparable Seal experiment would verify two real Seal children,
bind their ordered public values, and measure both the fold and its conversion to
an EVM-verifiable terminal proof. [leanVM benchmark and architecture](https://github.com/leanEthereum/leanVM/tree/ca09ce81eb76dde37b5dbd1ddff0e8d75db8d8bf#recursion)

**Earlier eight-slot check.** Before the switch to split verification, one
Anvil run settled all 8 withdrawals in 16,481,043 gas
(296,173 below the cap), with 206,044 bytes of root proof calldata. Root prover
scheduling keeps the verifier key, proof format and contract code fixed. Query
proof of work can select different valid witnesses, which changes the calldata
for independently proved batches.

For the release route run `just test-pool-e2e-batch`. It uses the 16-slot
key and eight real withdrawals by default. Each of the four transactions
has its own gas limit. Set `E2E_SLOTS=16` to fill the batch.
