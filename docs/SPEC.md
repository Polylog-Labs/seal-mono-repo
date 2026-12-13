# SealPool specification index

The [SealPool specification](hash-based/SPEC.md) is the reference for the section
numbers in the source code. Use [§0.1](hash-based/SPEC.md#01-pins-and-components)
to locate the implementation and its pinned dependencies.

| If you are reading | Start with |
|---|---|
| A client proof | [Profiles and assumptions](hash-based/SPEC.md#06-proof-system-and-profiles), [transact inputs](hash-based/SPEC.md#22-public-values-76) and [consolidation inputs](hash-based/SPEC.md#62-public-values-93) |
| Wallet storage and recovery | [Keys](hash-based/SPEC.md#12-keys-and-note-secrets-from-the-24-recovery-words), [memos](hash-based/SPEC.md#413-memos-off-chain-bound-by-memohash) and [recovery](hash-based/SPEC.md#414-recovery-from-the-words) |
| Pool contracts | [Public data](hash-based/SPEC.md#45-what-the-chain-sees), [pool gas](hash-based/SPEC.md#47-gas-with-the-real-verifier) and [direct verification](hash-based/SPEC.md#5-direct-verifier) |
| A batch | [Root statement](hash-based/SPEC.md#a5-root-statement-public-values), [settlement](hash-based/SPEC.md#b4-batch-settlement-normative) and [receipts](hash-based/SPEC.md#b5-measurements) |

Some comments and benchmarks describe an earlier eight-slot tree. The release
key has **16 slots**. The example in §A.5 fills eight and pads eight. The
design in §B.3 is a proposal. The release pool appends outputs on chain.

For the scope of each claim, see the [soundness analysis](hash-based/SOUNDNESS.md),
[privacy analysis](hash-based/ZK.md), [Lean project](../formal-verification/hash-based/README.md)
and [release checklist](operations/MAINNET_RELEASE.md).
