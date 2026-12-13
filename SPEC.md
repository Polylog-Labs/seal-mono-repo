# SealPool protocol specification

The [SealPool specification](docs/hash-based/SPEC.md) defines notes, public inputs,
proof statements and settlement. Start with §0.1 for the implementation files.
The direct verifier uses P100T. The batch verifier uses a 16-slot P100_BATCH
tree (§A) and the pool applies the settlement rules in §B.4.

The [soundness analysis](docs/hash-based/SOUNDNESS.md) gives conditional interactive
bounds. The [zero-knowledge analysis](docs/hash-based/ZK.md) states the masking
assumptions and what remains public. The [Lean model](formal-verification/hash-based/README.md)
lists the properties proved under its premises. End-to-end Fiat–Shamir extraction
and correspondence with deployed code remain open.
