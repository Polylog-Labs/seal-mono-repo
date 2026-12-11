# Build on SEAL

Start the wallet, Rust relayer and local Ethereum fork with `just dev-fork`. Read the chain ID, pool, deployment block, assets and adapters from the generated configuration. The wallet and CLI consume the same `sealPool` section.

Use the [SDK](../seal-pool/packages/sdk/) to construct notes and interact with the pool. Before submitting a spend, obtain a relayer quote if required, build the witness for the selected action, and generate its proof. The proof binds the public settlement terms. The [protocol specification](hash-based/SPEC.md) defines these terms and the rules for submitting individual and aggregated proofs.

Run `just test-stark-sdk` to exercise the SDK with real proofs and `just test-relayer-fork` to exercise submissions through the Rust service. The [contract reference](protocol/CONTRACTS.md) lists the available adapters.
