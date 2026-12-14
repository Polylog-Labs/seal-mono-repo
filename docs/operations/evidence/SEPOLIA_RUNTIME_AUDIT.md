# Sepolia runtime and deployment audit

**The relayer recovered, but the revision check failed.** At 12:17 UTC, both `/relay/health` and `/relay/info` returned HTTP 200 for the configured pool. Health reported `c6644c9`. The [recorded check](sepolia-runtime-audit.json) ran at `8e322366d5af04cdefd795b7a90dd9670a58faad`. The relayer sources, contracts, Sepolia configuration and prover files are identical on these revisions. The installed executable still needs independent verification.

Both endpoints had responded at 09:31 UTC with the service reporting `a92e587`. Both returned [HTTP 502 at 10:44 UTC](https://github.com/Polylog-Labs/seal-mono-repo/blob/8e322366d5af04cdefd795b7a90dd9670a58faad/docs/operations/evidence/sepolia-runtime-audit.json). They responded again at 11:49 and 12:17 UTC. The cause of the outage and the funded settlement rehearsal remain open in [#54](https://github.com/Polylog-Labs/seal-mono-repo/issues/54).

The read-only check used Sepolia chain 11155111, finalized block **12,322,192**, hash `0xdfc1514b16aecea1d922b385a41e1ba0b83447a7187d936536b8489c2c738621`, and pool `0x0B81B27C1F6Be9e38e3c26a1704733a8605525d3`.

| Check | Result |
| --- | --- |
| [Deployment journal](../../../config/sepolia/deployment-receipts.json) | 37 successful receipts matched the recorded transactions, blocks, gas, sender and creation addresses where applicable |
| Deployed code | 27 rebuilt runtimes and 7 external code pins matched |
| Configuration | 44 reads matched, including the verifier getters and registered positions |
| Creation code | 18 Sepolia creation-bytecode pins matched |
| Hosted wallet | The configuration and the five [prover files](../../../releases/prover/seal-wasm/manifest.json) matched in size and SHA-256 |
| Relayer | Both endpoints matched the pool. The reported revision differed from the checkout |

## Direct transfer verifier

The data contract was deployed at block 12,315,525. The next transaction created the verifier and its constraints contract. At the comparison block, `DATA()` and `OOD()` returned the addresses below. Each runtime Keccak-256 matched both the local reconstruction and the journal.

| Contract | Address | Keccak-256 |
| --- | --- | --- |
| TransactP100TData | `0xa99e3C98128687fEf85b0Cc4636a8C75B20F770B` | `0x5a0e5ac3cec7a28b7ce8f4713363940c0ae69fbcfbc10a161a8e46ce767d6e73` |
| TransactVerifierP100T | `0x390BE24Ca4DC115E805eB6b399a3a73Ec7557041` | `0xb64509374436f2e00afc339775614491a2e7b5b39e8dca815b81407d78a5c5df` |
| TransactConstraintsP100T | `0xC1439366fDaC3bd062310dC2D189ae5D62EAd9E8` | `0x1179722b8c1ad9e8d2e39c06d62293a91c610ac68aba346c147ba47e36642895` |

## Public settlement receipts

PublicNode and Tenderly agreed on the finalized block hash at 12,323,118 and the
pool's events from deployment at 12,315,535. Three calls to the configured
`BatchSettlement` succeeded. Each emitted one `BatchSubmitted` and four `Transact`
events from the pool. The figures below cover only the final transaction in each
batch. Authentication and certification cost additional gas.

| Sepolia block | Settled slots | Payouts | Skipped slots | Gas used | Signed gas limit |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 12,321,539 | 4 | 0 | 0 | 1,653,741 | 2,102,908 |
| 12,321,710 | 4 | 0 | 0 | 1,515,113 | 1,926,872 |
| 12,322,105 | 4 | 0 | 0 | 1,515,125 | 1,926,888 |

To cross-check the final settlement calls against both configured public Sepolia
providers, run this from the repository root after installing the JavaScript dependencies.

```sh
just check-sepolia-batches 12315535 12331978
```

Use an inclusive range of at most 50,000 blocks. The command checks finality, block
membership, transaction signatures, receipt status, the padded row digest, transfer
outputs and any payout or skipped-slot events. It retries unavailable reads.
Missing evidence, an empty range of settlements, an indirect call or disagreement
between providers causes a nonzero exit. No signing key is used. Output contains
range totals and the end block hash. A deferred payout counts as a payout event
and separately as a deferral. Neither establishes the recipient's final balance.

The example range ended at block hash
`0x3e6a7c3c443d9d82a7e04ac6b928fc1ca6a8a1f3830883806d8e60749ca5aaf5`.
The same three final calls totaled 7,924 signed bytes and 4,683,979 gas. The check
cannot identify the wallets, establish completeness if both providers omit the
same events or replace the funded rehearsal with independent balance checks.

To locate these receipts with a read-only Sepolia RPC, run this from the repository root.

```sh
pool=$(jq -er '.sealPool.pool' config/sepolia/testnet-config.json)
cast logs --rpc-url "$ETHEREUM_SEPOLIA_RPC" --address "$pool" \
  --from-block 12315535 --to-block 12323118 'BatchSubmitted(bytes32,uint256,uint256)'
```

The receipts establish that the pool has settled batches. No final call in this
sample emitted `Payout` or `BatchSlotSkipped`. The sample cannot establish
withdrawal execution, skipped-slot recovery or the service build that signed it.

## Reproduce the comparison

Use a clean checkout with `just install`, the pinned Forge toolchain and a read-only `ETHEREUM_SEPOLIA_RPC`. Start an independent loopback Anvil on port 18545 for data-contract constructors. Write the report outside the checkout.

```sh
just check-sepolia-release > ../sepolia-check.json
```

The command builds the SDK and contracts, selects a finalized block and rechecks its number and hash after reading the chain. For each deployment transaction, the RPC must return a receipt and the canonical block at the recorded height. The block hash must match the receipt and journal, and the block must contain the transaction.

The audit uses [curl’s retry policy](https://curl.se/docs/manpage.html#--retry) for transient HTTP failures, with up to three retries per batch. If the RPC returns `null` for a receipt, the audit retries only the missing receipts on that provider, with up to eight reads per receipt. Repeated misses use smaller batches. The delay starts at 250 ms and caps at one second. An explicit JSON-RPC error, a mismatched receipt or a receipt still missing after retries fails the check. If the provider lacks historical receipts or continues to rate-limit reads, keep the incomplete report separate and repeat the entire check with another provider. The comparison relies on the chosen RPC for canonical history.

The report uses decimal strings for position IDs in `registered(uint256)` calls so the full value survives JSON parsing in JavaScript.

The command also compares the hosted inputs and relayer to the checkout. The batch response must pass the wallet SDK’s checks, offer transfers and withdrawals, and list all three fee tiers on the 16-slot deployment. A host can omit shorter waits if the remaining waits are supported by the wallet. A missing or mismatched result gives a nonzero exit. Inspect `failed` in the report. The current check requires the full 40-character Git revision from `make run` to match the clean checkout. An older, abbreviated label remains visible in the report and fails the check even if its prefix matches. The label is self-reported. Check the [installed executables](../../../scripts/release/README.md#commands) against the signed manifest separately, including the running process on Linux.

To repeat only the chain comparison at the recorded block after building, use an RPC with historical state.

```sh
python3 scripts/hash-based/audit-sepolia-runtime.py 0xbc0590
```

Repeat the checks on the frozen candidate and verify continuity through a relayer restart. The [funded wallet rehearsal](https://github.com/Polylog-Labs/seal-mono-repo/issues/54) still needs receipts from at least five wallets, a mixed batch including a skipped row, and a holder-signed withdrawal during relayer downtime. Record the changes to balances, fees, shares and nullifiers for each enabled route.
