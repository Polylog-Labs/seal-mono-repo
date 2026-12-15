# BLAKE3 research branch

This is a protocol change. Use a fresh deployment and fresh synthetic notes.
The current release cannot spend notes from this branch. Keep the original wallet
and proof software available for withdrawals from an earlier pool.

## Hash inputs

`H` is [BLAKE3](https://c2sp.org/BLAKE3), unkeyed, with the first 32 output bytes.
For note and tree hashes each input is exactly 64 bytes. Tags occupy four literal
ASCII bytes, with values in [the generated table](SPEC.md#11-domain-tags-and-domains).
A digest occupies 32 bytes without padding, reversal or reduction. An ordinary
word is a little-endian u32. Each entry in an array of words is serialized
separately. All zero padding in the table below is in bytes.

| Result                  | Input to H, in byte order                                          |
| ----------------------- | ------------------------------------------------------------------ |
| Account public key      | TAG_PK, 8 secret words, 28 zero bytes                              |
| Owner precommitment     | TAG_PRE, public key, 7 blinding words                              |
| Pending key pair        | Recipient public key, refund public key                            |
| Pending precommitment   | TAG_PEND, pending key pair digest, 7 blinding words                |
| First commitment digest | TAG_NOTE, precommitment, 6 position words, 4 zero bytes            |
| Note commitment         | First commitment digest, 8 share words                             |
| Ordinary nullifier key  | TAG_NF, 8 secret words, 2 index words, 5 scope words               |
| Dummy nullifier key     | TAG_NF_DUMMY, 8 secret words, 2 index words, 5 scope words         |
| Pending nullifier key   | TAG_NF_PEND, pending precommitment, 5 scope words, 2 index words   |
| Nullifier               | Note commitment or dummy value, corresponding nullifier key digest |
| Tree node               | Left digest, right digest                                          |

The position is six low-to-high 27-bit limbs. Shares are eight low-to-high
16-bit limbs. The index uses the low and high 16 bits in separate words.
Scope consists of five 30-bit words. An empty leaf is 32 zero bytes. The tree
has 32 levels. The verifier and the pool both use BLAKE3 for these nodes.

Each digest becomes sixteen little-endian 16-bit public values. Given bytes
`ab cd 01 00 …` in hexadecimal, the first two values are `0xcdab` and `1`.
There are [124 values for transact](SPEC.md#22-public-values-124) and
[173 for consolidation](SPEC.md#62-public-values-173). The address suite
changes to `0x03`. The X-Wing viewing key and the Keccak address checksum
algorithm are unchanged. A relayer envelope uses version 5, suite 2.

## Proof implementation

The [trace](../../crates/seal-air/src/trace/blake3.rs) and
[constraints](../../crates/seal-air/src/constraints/blake3.rs) implement the
one-block message case of BLAKE3. The chaining value is the IV. The counter
is zero, the block length is 64 and the flags are CHUNK_START, CHUNK_END and
ROOT. Every round performs four column G functions and four diagonal G functions.
Rotations are 16, 12, 8 and 7 bits. The final XOR yields the standard digest.

| Rows within a hash | Operation                                                                    |
| ------------------ | ---------------------------------------------------------------------------- |
| 0–27               | Four half-G operations in parallel, four rows per round for all seven rounds |
| 28–29              | Root output and bit decomposition of the final A and C words                 |
| 30–31              | Check all 512 message bits, then link the statement to the next message      |

The statement schedule runs once per 32 rows. Transact has 8,192 rows and 411
columns. Consolidation has 16,384 rows and 418 columns. The same hash constraints
are evaluated by the Solidity verifier with the generated statement constraints.
The [direct benchmark](../../benchmarks/blake3/PROOFS.md) distinguishes native
hashing, proving, proof size and verifier gas.

## Which proof hashes change

| Use                                                                 | Hash and encoding                                                                   |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Direct proof commitments and Fiat–Shamir                            | Existing Keccak-256                                                                 |
| Batch client and intermediate proof leaves                          | BLAKE3 of Plonky3's serialized field values, including salts for hiding commitments |
| Intermediate statement tree                                         | BLAKE3 of each serialized slot, then BLAKE3 of each pair of raw digests             |
| Batch client and intermediate Merkle parents                        | BLAKE3 of the two raw child digests                                                 |
| Batch client and intermediate transcript                            | BLAKE3 as specified below                                                           |
| Final slot statement and EVM-facing root commitments and transcript | Existing Keccak-256                                                                 |
| Scope, context, action, memo and Ethereum ABI hashes                | Existing Keccak-256                                                                 |

For these proof layers Plonky3 serializes KoalaBear values as four little-endian
bytes of their Montgomery representative. A slot is therefore 496 bytes. The
16-slot final statement uses 7,936 bytes including padding slots. The note hash
input table above uses canonical words instead.

The [native challenger](../../crates/seal-agg/src/blake3.rs) starts with a 32-byte
zero state and empty pending observations. A draw hashes the eight ASCII bytes
`SEAL-FS1`, the previous 32-byte state and all pending serialized observations
in order. The full digest becomes the new state. Clear pending observations
after each draw. Interpret the digest as a little-endian integer modulo the
field for a base sample. Use five consecutive draws for an extension sample.
Bit draws mask the low bits of a fresh digest. The recursive circuit uses the
same schedule. Long observations, openings and leaves use standard multi-block
and multi-chunk BLAKE3, including the standard tree rules.

## Field serialization in the recursive circuit

[The serialization table](../../crates/seal-agg/src/serialize.rs) encodes one
base-field element per row. It reads the input and returns the low and high
16-bit limbs of the Montgomery representative on the circuit's witness bus.
This keeps the native four-byte encoding even when a digest, a salt or an
extension coefficient has a leading zero. Merkle leaves and transcript
observations share this operation. Parents hash the two raw digests.

A Montgomery word is in the range `0..0x7f000001` with the upper bound
excluded. Each of its 31 bits must be zero or one. The seven highest bits
can all be one only for the word `0x7f000000`. To enforce this, the number of
clear bits in that group times an auxiliary field element must equal the low
24 bits. The reconstructed word must equal the input scaled by the Montgomery
representation of one. A separate equality for each limb binds the returned
values to these bits.

## Recursive compression table

[The D5 compression table](../../crates/seal-agg/src/blake3_table.rs)
handles full BLAKE3 blocks with arbitrary chaining values, both words of
the byte-hash chunk counter, the block length and the flags. Each operation
uses 28 words of input and returns all 16 output words. The first 28 rows
share half-round constraints with the note circuit. Each reads and range
checks a different pair of input limbs. The remaining four rows send
eight output limbs each. Tags and multiplicities use the original
circuit wire map. The statement and final proof keep the existing Keccak
byte encoding.

| Compression table | Rows per call | Main columns | Preprocessed columns | Interactions per row |
| --- | ---: | ---: | ---: | ---: |
| Upstream single row | 1 | 9,256 | 121 | 88 |
| SEAL multirow | 32 | 392 | 25 | 8 |

For a table taller than one row, 20 queries, four bytes per base value
and 20 bytes per extension value, the main and preprocessed openings
alone use 937,700 bytes upstream. Here they use 49,540 bytes including
the extra point for the main trace, a reduction of 94.72%. This accounts
for `4 × 20 × (392 + 25) + 20 × (2 × 392 + 25)` bytes. It excludes
permutation and quotient openings, authentication paths, the other
tables and the effects of a taller trace. It is **not a batch proof
size or a gas measurement**. The multirow main trace uses 12,544 values
per call before padding, up 35.52% from 9,256.

Run these checks from `crates/` with one Rayon thread on small machines.

```sh
cargo test --release -p seal-agg --lib serialization_is_the_native_montgomery_word
cargo test --release -p seal-agg --lib multirow_compressions_match_all_native_output_words
cargo test --release -p seal-agg --lib blake3_root_table_roundtrip
cargo test --release -p seal-agg --test blake3 --test statement_keccak
cargo test --release -p seal-agg --test recursive_blake3
```

The first test compares 248 encoded field elements with the native byte
stream, including the last word below the modulus. The second compares
all 32 output limbs with Plonky3's compression,
including nonzero high counter words. The third proves a two-block
message and checks its 32-byte digest against the BLAKE3 crate, the
native verifier and the Rust EVM model. These tests use small test
parameters. The last runs a verifier circuit over an actual salted
client proof and stops before proving that circuit.

New root key files use `SEAL-ROOT-BLAKE3` followed by version byte
`0x01` and the serialized key. The CLI and batch relayer reject old
keys even though both suites expose the same number of Keccak limbs.
A matching full batch key is a prerequisite for regenerating the
root contracts. Historical keys and fixtures remain migration blockers.

## Deployment status

This is an experiment. A matching source build, wallet, address and note
vectors, relayer, zero ladder, proof fixtures, recursive keys, EVM verifiers,
pool, adapters and settlement configuration must travel together. The old
Poseidon1 Lean results and previously published release evidence describe a
different circuit. They cannot qualify this branch. A successful direct
proof alone does not establish the viability of the recursive path or a
browser wallet. See the [open research issue](https://github.com/Polylog-Labs/seal-mono-repo/issues/253).
