# Historical Poseidon1 exports

These Rust sources generated Lean witnesses for the older 8-element Poseidon1
statements. They need the old AIR, its constants, and its column schedule. Run
them in [the complete original checkout](https://github.com/Polylog-Labs/seal-mono-repo/tree/64827ac/crates/seal-core/tests)
to reproduce that evidence. They are outside the BLAKE3 build.

The BLAKE3 tree has 16 limbs per digest and 16 rows per 64-byte message.
The old permutation proof, statement exports, and corresponding Lean claims
do **not** establish a result about the new hash or circuit. The executable
checks for this branch live in `crates/seal-core/tests/{blake3,note_gates}.rs`.
New Lean witnesses and proofs for this schedule are an open release prerequisite.
