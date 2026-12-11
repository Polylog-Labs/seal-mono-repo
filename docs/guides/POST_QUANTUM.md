# Post-quantum security

A large quantum computer, or a big enough advance in classical attacks, would threaten a privacy pool in two ways. It could **forge proofs**, which would put the funds still in the pool at risk. Or it could **decrypt data recorded today**, which would expose activity that already happened. An attacker can store ciphertexts now and open them later, so the second risk cannot be fixed after the fact. SEAL is built against both.

## Proofs that use only hashes

SealPool verifies hash-based STARK proofs. Their security rests on hash functions (Keccak-256 and Poseidon1), not on elliptic curves or pairings, which Shor's algorithm breaks. There is no trusted setup, so there is no setup secret whose discovery would let someone forge proofs. A repository check rejects curve or pairing code in the proofs, the pool and the verifiers.

Spending a private note requires a witness for its commitment and its authorization. The STARK binds that witness to the public transaction through hashes and polynomial tests. The published soundness estimates (about 105 bits for the direct proofs) use a classical random-oracle model. They do not quantify a quantum attacker's cost. See the [soundness analysis](../hash-based/SOUNDNESS.md).

The trade-off is cost: a STARK is about 79 KB and costs about 4.4 million gas per action to check on Ethereum. Batches spread that cost across many actions ([Gas & Transaction Costs](../operations/COSTS.md#batches-one-proof-for-many-actions)).

## What a proof reveals

The client masks its execution trace and salts its commitments. Its zero knowledge comes from randomness, not from a hard problem, so a recorded proof gives a future quantum computer nothing to decrypt. A direct settlement still publishes its public inputs, including commitments, nullifiers and any public withdrawal. A batch exposes the client statements that the aggregator must verify. Transaction timing, token flows and the relayer's observations can link activity across these boundaries. See the [zero-knowledge analysis](../hash-based/ZK.md) and [privacy guide](PRIVACY.md).

Commitments and nullifiers are hashes, not encryptions, and no note ciphertext is stored on chain. Note openings travel off chain, sealed for the recipient; the chain records only each message's hash.

## Encrypted messages

A receiver's memo uses X-Wing, which combines ML-KEM-768 and X25519. The recipient uses a viewing key to recover its contents. Reading a recorded message would need both ML-KEM-768, a post-quantum scheme, and X25519, a classical one, to break. A leaked viewing key can expose messages encrypted for that key. The security assumptions for hiding the recipient's identity differ from those for hiding the message contents: which address a message was sent to rests on ML-KEM-768 alone. See the [envelope design review](../../releases/qualification/pq-encryption/design-review.md).

## What is not covered

Two contracts check ECDSA signatures from your public wallet: a sponsored deposit's authorization and a deposit address's rescue. A quantum attacker that could forge them could already spend that wallet's tokens, and these signatures never touch notes or proofs. Ethereum validators, public wallet signatures, tokens and contracts that users call have their own security assumptions. Anyone evaluating a deposit should include the public asset and its settlement chain in that assessment.
