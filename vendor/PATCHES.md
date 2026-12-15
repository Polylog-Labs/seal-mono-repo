# Patches

No pinned dependency is modified in place. Three upstream crates are vendored with minimal patches:
`p3-recursion` (§4), and `p3-fri` and `p3-merkle-tree` for prover memory (§5).

## 4. `vendor/p3-recursion-3a69ba6/` (patched copy of Plonky3-recursion's `p3-recursion`)

Used by the batch path (`crates/seal-agg`, docs/hash-based/SPEC.md §A), through `[patch]` in `crates/Cargo.toml`. Not used by the seal direct pipeline or
the contracts. The changes are in `vendor/p3-recursion-3a69ba6.diff`.

* **What:** `recursion/src/` of Plonky3-recursion @ 3a69ba6 plus the licenses, with a
  standalone `Cargo.toml` (workspace inheritance resolved to the upstream workspace's version
  requirements; `p3-circuit`, `p3-circuit-prover` and `p3-poseidon2-circuit-air` stay on the
  git rev, so their types unify). The spike pulls it in with `[patch]` on the git source.
  The standalone manifest takes `postcard` with `default-features = false` (feature `alloc`
  only), as the workspace does: postcard's default `heapless-cas` would link `heapless 0.7.17`
  (unsound, RUSTSEC-2026-0574 to 0582), and no code here uses a heapless type. The encoding is
  unchanged.
* **Why:** a salted (`MerkleTreeHidingMmcs`) inner proof over a D5 field with a D=1
  Poseidon1-16 permutation cannot be recursed. The circuit's leaf hash absorbs each salt
  element (a circuit private input) as a sponge lane directly (`use_per_base_lift`), so no
  ALU op ever reads it and preprocessing fails with
  `UnclaimedPrivateInput { witness_id }` ("Private input WitnessId(w1901) was never used as an
  ALU operand — cannot assign a bus creator"). The D4 salted path is unaffected because it
  packs coefficients with `recompose_base_coeffs_to_ext_via_alu`.
* **Diff (one file, `src/pcs/mmcs.rs`; full diff in `vendor/p3-recursion-3a69ba6.diff`):**
  a helper `claim_salts_for_lifted_absorb` that, only when `permutation_config.d() == 1` and
  the extension degree is > 1, emits one ALU row `s * 2` per salt element and discards the
  output. It is called at the two salted leaf-hash sites (`verify_batch_circuit_with_packing`
  and `verify_batch_circuit_from_extension_opened`). The hashed values are unchanged (the
  sponge still absorbs `s`); the row only gives the salt a creator on the WitnessChecks bus.
  The Poseidon input lookup still binds the lane to a base-field value.
* **Effect:** one extra ALU row per salt element per opened leaf in D5/D1 hiding circuits;
  none elsewhere.
* **Upstream:** report the wiring gap (salted MMCS + D=1 lifted lanes); the fix there could
  equally be to allocate salts through a claiming helper.

**Change 2 (B2, visibility only, `src/prepared/mod.rs`):** `TrustedChildStatementLayout::uni`
and `::batch` go from `pub(crate)` to `pub`.

* **Why.** The EVM-facing root is a keccak layer. Its output config is not a
  `FriRecursionConfig`, so `TrustedPreparedLayer` cannot own it: it needs
  `PcsRecursionBackend<OutSC>`. `seal_agg::batch::RootOwner` therefore builds the same circuit
  from the public trait methods, in order:
  1. `build_trusted_batch_verifier_circuit`;
  2. `constrain_trusted_preprocessing`;
  3. `verified_statement_targets(..).install`.

  The third step takes a `TrustedChildStatementLayout`, and only the crate can construct one.
* **Effect.** No behaviour change.
* **Upstream.** Ask for a public statement-aware prover builder, or public layout
  constructors.

**Change 3 (B2, read accessor, `src/backend/mod.rs`):** `CheckedVerifierResult::inner()`,
a `pub const fn` that returns `&self.inner`.

* **Why.** Layer K of the batch path (`seal_agg::batch::OneToOne`, `Export::Keccak`) hashes
  the verified child statement targets with upstream's in-circuit keccak gadget
  (`keccak256_field_elements`). The targets are the ones `verified_statement_targets` selects:
  `air_public_targets` of the child's statement table instance. K first calls that audited
  selection, then repeats its length and instance checks. Upstream hands the targets out only
  inside the opaque `VerifiedStatementTargets`, which can be re-exported (`install`) but not
  read.
* **Effect.** Read-only. No behaviour change.
* **Upstream.** Ask for a read accessor on `VerifiedStatementTargets`, or a gadget hook.

A second gap needs no patch and is worked around in the spike itself
(`crates/seal-agg/src/recair.rs`): the blanket `RecursiveAir::declares_interactions`
evaluates the AIR with an `AirLayout` lacking `num_periodic_columns`, so an AIR that reads its
periodic columns (WithdrawAir) panics with an out-of-bounds index during input preflight.
`RecAir` delegates everything to the blanket impl except that method, which it evaluates with
the full layout.

**Change 4 (B2, digest statements: `src/prepared/trusted.rs`, `src/prepared/mod.rs`,
`src/backend/fri.rs`, `src/pcs/mmcs.rs`):** a pair aggregation that exports a statement built
from its children's statements, instead of their concatenation.

* **What.**
  * `TrustedPreparedAggregation::new_with_exports` takes a closure (`PairExports`) that receives
    the checked left and right child statement targets in the parent's builder and returns
    the parent's `StatementExport`s. Everything else is `new`'s construction, in its order.
  * `TrustedPcsRecursionBackend::verified_statement_base_targets` returns the same checked
    targets as `verified_statement_targets` (one shared selection,
    `checked_statement_base_targets`), as targets rather than an install-only capability. Its
    default refuses; the FRI backends implement it.
  * `pcs::hash_base_targets` is the circuit's `PaddingFreeSponge` over base targets (the
    leaf hash the MMCS verifier already uses), made public.
* **Why.** Upstream exports a statement only as the ordered concatenation of the children's,
  so the top level of a 16-slot tree carried 1,216 values. Each exported value costs about seven
  opened columns per FRI query in the parent (one main, one preprocessed and five LogUp
  columns), so the statement dominated L3, L4 and K (docs/hash-based/SPEC.md §B.5). With
  `new_with_exports` each level exports the 8-element Poseidon digest of its slots
  (`seal_agg::batch::slots_digest`), and K checks the slot values against it.
* **Effect.** No change to `new`, `new_state_transition` or any other owner.
* **Upstream.** Ask for a statement-composition hook on the trusted aggregation owner.

**Change 5 (`src/prepared/trusted.rs`)** exposes immutable access to the compiled circuit
and verifier results retained by trusted layers. SEAL compares the committed
L1, pair and W Statement wiring with the child verifier targets.

**Change 6 (BLAKE3, experimental).** The FRI config distinguishes permutations
from byte-oriented BLAKE3. The latter uses the upstream BLAKE3 circuit operations
and a D5 prover/builder pair supplied together by the recursion config.
SEAL uses the 32-row table in `crates/seal-agg/src/blake3_table.rs` for every
recursive layer. The compression table checks each limb of each ordered pair,
so sibling limbs need no second bit decomposition in the ALU. The MMCS gadget
constrains the index bits, orders both inputs and hashes the full pair.
`challenger/circuit.rs` reproduces the native challenger
in `crates/seal-agg/src/blake3.rs`, including repeated draws without new observations.
The leaf gadget uses the config's field encoding operation in
`pcs/fri/blake3.rs`. It hashes the same four little-endian bytes per input
as the native MMCS. The table in `crates/seal-agg/src/serialize.rs` constrains
the unique Montgomery word and its two 16-bit limbs. The parent gadget
concatenates two raw 32-byte digests. The FRI replay supplies sibling limbs as additional private
inputs, after ordinary witness packing. Both the single-child and trusted multi-child
builders follow this order. Keccak remains the root PCS and the batch statement hash.
Other upstream configurations still use their original dispatch. The historical
Poseidon wiring described in change 1 is inactive in SEAL.

To reproduce the patch from the repository root, copy the upstream `recursion/src`
at `3a69ba6` to a temporary directory under the name `src`. Run
`patch --fuzz=0 -p2 -d "$tmp" < vendor/p3-recursion-3a69ba6.diff` and
`diff -rq "$tmp/src" vendor/p3-recursion-3a69ba6/src`.

## 5. `vendor/p3-fri-0.9.0-rc.2/` and `vendor/p3-merkle-tree-0.9.0-rc.2/` (prover memory)

`[patch.crates-io]` in `crates/Cargo.toml` replaces both crates for every crate of the
workspace: the direct prover, the verifiers, the browser prover and the batch path all compile
this code. The crates.io sources of `p3-fri` and `p3-merkle-tree` 0.9.0-rc.2, without
`.cargo_vcs_info.json`, `.cargo-ok` and `Cargo.lock`, plus the licenses of the Plonky3
repository. Full diffs: `vendor/p3-fri-0.9.0-rc.2.diff` and
`vendor/p3-merkle-tree-0.9.0-rc.2.diff`, written by
`diff -ruN -x 'LICENSE*' upstream/<crate> vendor/<crate>` from a directory holding `vendor/`
and, in `upstream/`, the crates.io sources as above. Neither changes a commitment, an
opening, a proof byte or the verifier. The batch aggregators (`crates/seal-agg`) and compact
browser proofs opt in. With every option off, the code paths compute what upstream's do.

* **Compact browser proofs.** The hiding PCS and hiding MMCS forward `with_lazy_lde` and
  `with_pruned_layers` to their inner implementations. For iOS, `ProofMemory::Compact`
  recomputes extensions of at least 8 MiB in blocks and rebuilds the bottom three digest
  layers from the salted leaves. It keeps the same masks and salts throughout a proof and
  leaves lazy quotient chunks off. `crates/seal-wasm/tests/compact.rs` checks byte equality
  with the standard path for a transfer, a consolidation and a batch slot using fixed
  test randomness and no grinding.

* **Why:** R (docs/hash-based/SPEC.md §A.9) keeps 14.04 GB of low-degree extensions and 4.29 GB
  of Keccak digests from commit to opening. That does not fit an 8 GB machine, and the
  file-backed allocator (below) then writes about 50 GB to disk per batch.
* **Lazy LDE (`p3-fri`, feature `lazy-lde`, `TwoAdicFriPcs::with_lazy_lde(min_bytes)`).** A
  committed matrix whose LDE is at least `min_bytes` keeps its coefficients (`1/blowup` of the
  LDE) instead of the LDE. The bit-reversed LDE of height `blowup * d` is `blowup` blocks of
  `d` rows, and block `b` is the bit-reversed evaluation on the coset `s_b * H_d` with
  `s_b = g * w^rev(b)` (`g = Val::GENERATOR`, the shift of every LDE domain whatever the
  matrix's own domain, `w` the generator of order `blowup * d`). The Merkle builder and the
  opening read rows through `p3_fri::Lde`, which computes a block with one coset DFT when it
  is first read and keeps the last 8 per thread. A thread drops the blocks of matrices that no
  longer exist before it computes another block, and the thread that drops a matrix's last
  handle drops its own blocks of it then. `commit`, `open` and the hiding PCS take the new
  `CommittedLde` prover data; `open` reads the trace-height rows through `low_rows` instead
  of a split view. Without the feature, `CommittedLde` is
  `RowMajorMatrix` and the crate behaves as upstream.
* **Pruned digest layers (`p3-merkle-tree`, `MerkleTreeMmcs::with_pruned_layers(k)`).** After
  a tree is built and its cap read, its bottom `k` digest layers are dropped (never the cap or
  a layer above it). An opening recomputes a dropped digest from the leaves, as the builder
  defines it: the tallest matrices hashed into layer 0, and each matrix of height `2^l` hashed
  and compressed into layer `l` after the fold. Only binary trees whose matrices all have
  power-of-two heights are pruned; any other tree is kept whole. `MerkleTree::pruned_layers`
  reports it.
* **Lazy quotient chunks (`p3-fri`, `with_lazy_quotients`).** `get_quotient_ldes` returns a chunk
  whose LDE would be lazy unextended and records its values' address range, width and domain
  shift (never for an empty chunk, whose values share a dangling address); `commit_ldes` keeps
  a recorded matrix as a lazy LDE of that coset. The batch prover passes
  `get_quotient_ldes`' matrices straight to `commit_ldes`, so the values do not move between
  the calls. A proof that stops between the calls leaves its records, and a later matrix may
  reuse the address: so `get_quotient_ldes` first drops every record that overlaps a matrix
  it returns (a live matrix, so the record is stale). Neither call reads the records unless
  the PCS has both options set. R's dense quotient LDEs are 0.86 GB; recomputing them costs
  about 0.8 s at four workers, so `seal_agg::cfg` sets it only in the low-memory modes.
* **Direct hiding quotient chunks (`p3-fri`, compact prover).** The larger BLAKE3
  trace would allocate eight full quotient extensions at once. Both dense and compact
  proving now use the same coefficient preparation, including the last dependent mask,
  domain scaling and coset shift. With lazy quotients enabled, the direct PCS constructs
  each extension on demand from those coefficients with unit shift. This keeps the same
  RNG draw order, hiding budget checks, opening format and Keccak transcript.
* **Chunked opening reduction (`p3-fri`, with a lazy LDE).** `open` reduces the matrices of
  each height in runs of `2^12` rows, computing `1/(z - x)` and each matrix's compressed rows
  for the run only, instead of holding `1/(z - x)` for every point over the tallest domain and
  a compressed copy of each matrix (1.1 GB for R). Each matrix keeps the alpha offset it has in
  upstream's order, and field arithmetic is exact, so the reduced openings are upstream's.
  The barycentric weights need only the first `2^-blowup` of the coset, and `1/(z - x)` is
  freed before FRI.
* **Pruned layers are never built whole (`p3-merkle-tree`).** `MerkleTreeMmcs::commit` builds
  a tree it will prune with `MerkleTree::new_pruned`: a digest layer below the pruning depth
  that only its own pass of the builder reads is hashed by each block into a buffer of its
  own and freed. The kept layers are those of `new`. A 2^24-leaf Keccak tree no longer holds
  its 1.07 GB of digests while it is built. `new_pruned` and `prune` each compute the pruning
  depth with `prune_depth`; a debug assertion checks that they agree.
* **Use:** `seal_agg::cfg` keeps R's LDEs from 32 MiB lazily (`SEAL_LAZY_LDE_MIN_BYTES`, bytes
  or `off`) and prunes 3 of its digest layers (`SEAL_ROOT_PRUNED_LAYERS`). Below 6 GiB of
  memory (the cgroup's `memory.max` or `MemTotal`, on Linux) the digest layer and the wrap keep
  lazy LDEs too; `SEAL_LAZY_LDE_LAYERS=root|large|all` overrides that, `all` adding L1..L4.
  Recomputation slows a Poseidon layer by about 20%, which its LDEs repay only when memory is
  short.
* **Tests:** `crates/seal-agg/tests/lazy_lde.rs` commits matrices of heights `2^13`, `2^9`,
  `2^7` and `2^4` (two on shifted domains) with Poseidon and Keccak trees, opens them at two
  points each, and requires the same commitment, opened values and proof bytes from a PCS
  with lazy LDEs and pruned layers, at every threshold and pruning depth, as from the patched
  crate with every option off (`TwoAdicFriPcs::new` over an unpruned `MerkleTreeMmcs`). It
  compares quotient chunks committed through `get_quotient_ldes` and `commit_ldes` the same
  way, also after a lazy PCS's `get_quotient_ldes` result was dropped uncommitted. The tests do
  not build upstream's crates. A 16-slot `batch-fixture-transact` (seeded, `--threads 1`) was
  checked to write the same `root.prefix`, `root.inputs`, `root.fri`, `root.calldata` and
  `batch.json` with and without the patches.
* **Upstream:** both are general prover-memory options. Offer them upstream.

## Prover memory

R keeps its LDEs lazily and drops its bottom digest layers (§5), so a 16-slot batch fits in
memory: 4.37 GB maximum RSS under a 6.5 GB cgroup with nothing written to disk, and 2.22 GB on
2 vCPUs under a 3 GB cgroup in the low-memory mode (docs/hash-based/SPEC.md §B.5). `seal-stark`'s process allocator
(`crates/seal-stark-cli/src/scratch.rs`) can still place every allocation of at least 16 MiB
(`SEAL_SCRATCH_MIN_BYTES` raises it) in an unnamed file under a private scratch directory,
mapped shared, while a batch command runs. Smaller allocations go to mimalloc with immediate
purge. The kernel can write cold pages of those files back and reclaim them. The bytes are the
same as on the heap, so keys and proofs do not change.
