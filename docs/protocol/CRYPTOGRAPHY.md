# Cryptographic assumptions

SealPool verifies client STARK proofs over KoalaBear. The transact and consolidation circuits check the witness against the action's public values. For batch settlement, recursive proofs also check the child verifiers and bind their public statements to the submitted batch. The onchain verifier parameters, transcript and public-value order must agree with the prover. See the [protocol specification](../hash-based/SPEC.md).

## Proof integrity

The direct profiles use Keccak for the commitment transcript. The client profile for batching and the intermediate recursive layers use [BLAKE3](../hash-based/BLAKE3.md). The outermost recursive verifier checks a Keccak-based proof. The soundness estimate depends on the trace, sampling parameters, the random-oracle analysis and the underlying hash functions. The [soundness analysis](../hash-based/SOUNDNESS.md) distinguishes the new direct estimates from the earlier release analysis.

## Privacy

The direct proofs use witness masking and salted commitments. The recursive layers verify statements about already masked client proofs. Public inputs remain visible, including commitments, nullifiers, withdrawal details and external calls. A relayer that handles multiple requests also observes timing and network metadata. See the [zero-knowledge analysis](../hash-based/ZK.md) and the [privacy guide](../guides/PRIVACY.md).

## Encrypted delivery

Receiver memos use X-Wing with ML-KEM-768 and X25519. Encrypted message delivery and proof integrity have separate keys and assumptions. A party with a viewing key can read messages addressed to it. The [release review](../../releases/qualification/pq-encryption/release-review.md) describes the confidentiality and recipient-anonymity assumptions, including the information visible to a hosted maker.
