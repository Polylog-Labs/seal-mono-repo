# Architecture

A deposit adds a note commitment to SealPool. The wallet recovers its private notes, builds witnesses against a committed root and proves spends locally. SealPool checks the proof and public values, consumes the nullifiers and records the output commitments.

An aggregator can combine 2–16 transact proofs. The root proof binds the ordered statements that SealPool settles. Consolidation uses its own proof relation. See the [protocol specification](../hash-based/SPEC.md) and [soundness analysis](../hash-based/SOUNDNESS.md).

## The parts

- **SealPool** holds every listed token, one Merkle tree of note commitments (depth 32, shared by every token and position) and the set of spent nullifiers. It has no owner who can upgrade or pause it. Its only manager power is listing new positions.
- **Verifiers** are Solidity contracts generated from the circuits and fixed when the pool is deployed: one for transact proofs, one for consolidations and one root verifier for batches.
- **Adapters** are contracts that run a proof bound to them: intent fills (`IntentAdapter`), private quotes (`RfqAdapter`), idle↔Aave conversions (`ConvertAdapter`) and contract calls (`CallAdapter`). A proof names its adapter, so only that adapter can submit it. Two more contracts create deposits without a proof: sponsored deposits signed from a public wallet (`DepositAdapter`) and deposit addresses (`SealDepositAddressFactory`).
- **The wallet** (browser app or `seal` CLI) derives every key from 24 recovery words, rebuilds the account from the pool's logs and proves each action on the device.
- **Relayers** are optional services that submit proofs and pay gas for a fee bound in the proof, deliver encrypted payment messages, keep encrypted backups and can host an order hub, a solver or a private-quote maker. Anyone can run one.

## Proofs in plain terms

Every proof is a **STARK** made with Plonky3. A STARK writes the computation (here: "these notes are in the tree, I own them, value is conserved, these are the outputs") as a table of numbers, commits to the table with hash trees, and lets the verifier spot-check it at random places chosen by hashing everything committed so far. Its security rests only on hash functions: there is no trusted setup, no secret that a ceremony had to destroy, and no elliptic curve that a quantum computer could break. The proofs are zero-knowledge, so they reveal nothing about the notes beyond the public values.

A direct proof is about 79 KB. The pool checks it in about 2.9 million gas, and its calldata costs about 1.2 million more, so a private action costs about 4.4 million gas in total, several times what an elliptic-curve proof would cost. [Gas & Transaction Costs](../operations/COSTS.md) lists the measured receipts.

## One shape for every action

Every transact proof spends exactly two notes and creates three: a payment, the sender's change and a fee note for the relayer. When an action needs fewer, the wallet uses dummy inputs and zero-share outputs that look like real ones. Transfers, withdrawals, claims, refunds and the legs of fills, private quotes, conversions and contract calls all use this one circuit, so they share one anonymity set. They differ on chain only in the public payout, the position it reveals, a refund flag and the contract that submits them. A separate consolidation proof merges up to eight notes of one key and one position into one.

## Batches: a proof about proofs

Checking a proof is most of an action's cost, so SEAL can also settle many actions with one check. Each user makes an ordinary client proof on their device. An aggregator, which anyone can run, then proves that it verified all of them: each recursive layer is a STARK that checks two proofs of the layer below, and the final root proof stands for every action in the batch. The pool checks the root proof once and then settles each action exactly as it would settle it alone, checking its root, context, deadline and nullifiers. The aggregator sees only public values, which the chain publishes anyway, and cannot change an amount or redirect a payout.

The root proof is more expensive to check than one client proof, so a batch pays off only with enough members. Sixteen withdrawals in one cohort cost about 1.28 million gas each, 28% of a direct relayed withdrawal, while a cohort of two costs each member more than going alone. Aggregation needs tens of seconds and many gigabytes of memory, so it is an operator's job. The reference relayer submits one proof per transaction on the direct route, and on its batch route queues transfers and withdrawals and settles up to sixteen in one aggregated proof once their fees pay for it ([Batch route](../../intent-service-rs/README.md#batch-route)).
