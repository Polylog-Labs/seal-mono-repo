# SealPool security

The [protocol specification](docs/hash-based/SPEC.md) defines the statement a proof must establish, its public values, and the contract checks that accompany verification. Review the [soundness analysis](docs/hash-based/SOUNDNESS.md) for the selected proof parameters and their assumptions.

The [Lean model](formal-verification/hash-based/README.md) documents its coverage and outstanding assumptions. The [zero-knowledge analysis](docs/hash-based/ZK.md) describes the hiding argument. Public deposits, payouts, settlement timing and network requests can still link activity. The [open questions](docs/hash-based/OPEN_QUESTIONS.md) record additional limitations.

The [recipient privacy review](releases/qualification/pq-encryption/release-review.md) describes the X-Wing payment memos and relay submissions. Confidentiality alone does not guarantee that an observer cannot identify the recipient. The selected relayer reads the submitted action. The hosted RFQ maker sees the requested positions and amount and the accepted taker leg. Assess the full envelopes, including the metadata visible on each route.

A deployment review must establish that the deployed pool, verifiers and configured adapters match the reviewed source. A local fork test exercises the binaries and configuration used for that run.

Use the [source comparison](scripts/release/README.md#compare-the-reviewed-source-with-a-release-candidate)
to inventory changes between the reviewed commit and the release candidate.
The release owner records the scope, exclusions and remaining risks.

## Reporting a vulnerability

Report issues privately to security@sealpool.app. See the [disclosure policy](https://sealpool.app/security-policy.txt) for scope and what to include.

The responder records the affected release, assesses the custody or privacy impact with a second maintainer, and agrees with the reporter on updates and disclosure timing. The incident lead coordinates urgent responses under the [incident runbook](docs/operations/INCIDENTS.md). Before enabling public deposits, the release owner verifies delivery to the primary and backup responders with a benign test report and records an acknowledgement date in the release evidence. The release owner also renews the hosted contact records before expiry.

## Hash-based circuit release review

Use the [settlement profiles](docs/hash-based/SOUNDNESS.md#84-settlement-keys)
for the current query counts and key hashes. Ethereum uses the 16-slot key with
22 root queries even when fewer slots are occupied. The eight-slot Rust reference
uses 20. Run `just check-ethereum-build` to compare the key, generated verifiers,
proof layout and creation bytecode with the release profile.

| What to check | Evidence and limits |
| --- | --- |
| Spend authority and single spending | The [circuit model](formal-verification/hash-based/README.md#circuit-integrity-and-witness-hiding) covers input openings and nullifiers under its extraction and hash assumptions. |
| Conservation, backing and payouts | The [pool model](formal-verification/hash-based/README.md#goals-over-reachable-states) states the accounting goals and [environment assumptions](formal-verification/hash-based/README.md#premises). Verify token behavior, fees and payout receipts on the selected deployment. |
| Direct exit | Check the [exit conditions](formal-verification/hash-based/README.md#conditions-for-a-direct-exit) and rehearse a holder-paid withdrawal after restoring an account with the relayer offline. |
| Hiding the spent leaf | The [privacy analysis](docs/hash-based/ZK.md) describes the simulator, randomness assumptions and limits across repeated proofs. |

The [settlement theorems](formal-verification/hash-based/arklib/SealStark/BatchSettlementSoundness.lean)
depend on extraction of the local statements and their connection to the
deployed code. The modeled bounds are conditional. The joint Fiat–Shamir
reduction, AIR refinement and generated-verifier refinement remain open.
The classical analysis gives no numerical quantum forgery bound.

Use the [deployment guide](docs/operations/MAINNET_RELEASE.md#launch-decision)
for release decisions. The [earlier circuit report](https://github.com/Polylog-Labs/seal-mono-repo/blob/a42e7304c96c3cc4d560d5976067d76609636596/SECURITY.md#hash-based-circuit-release-review)
records the previous 20-query settlement profile.
