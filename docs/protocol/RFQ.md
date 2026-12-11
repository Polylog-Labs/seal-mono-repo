# Private RFQ

The maker and taker agree on positions, amounts, output commitments and a deadline. Each produces a transact proof for its leg. Both legs bind the same trade hash and adapter. `RfqAdapter.settle` executes both in a single transaction.

A self-submitted trade can keep both public outputs zero. A taker paying a relayer from an idle position reveals the public fee leg. The two parties also know the terms they negotiated. See the [settlement contract](../../seal-pool/packages/contracts/src/contracts/seal/adapters/RfqAdapter.sol) and [protocol specification](../hash-based/SPEC.md).
