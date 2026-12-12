# Sepolia runtime and deployment audit

**Staging failed the release check on 12 December 2026.** At 10:44 UTC both `/relay/health` and `/relay/info` returned HTTP 502 from the rehearsal host. At 09:31 UTC both had returned 200 for the configured pool, with signing enabled in test-subsidy mode and a 16-slot batch route. The service then reported revision `a92e587`. Neither observation establishes which executable is installed. [Machine-readable snapshot](sepolia-runtime-audit.json)

The read-only comparison at commit `6107654356b5053c7d6cb4170fdf3a71a911c1de` used the contract sources from `c6644c9f52bf96806ea0459759a2b6613b2852e5`. It pinned Sepolia chain 11155111 to finalized block **12,321,747**, hash `0xabb7a71b19fba397bb985b90c89f998d16b29fc650fd4991afe0ef18105f8c8a`. The pool was `0x0B81B27C1F6Be9e38e3c26a1704733a8605525d3`.

| Check | Result |
| --- | --- |
| [Deployment journal](../../../config/sepolia/deployment-receipts.json) | 37 successful receipts matched the recorded transactions, blocks, gas, sender and creation addresses where applicable |
| Deployed code | 27 rebuilt runtimes and 7 external code pins matched |
| Configuration | 44 reads matched, including the verifier getters and registered positions |
| Creation code | 18 Sepolia creation-bytecode pins matched |
| Hosted wallet | The configuration and the five [prover files](../../../releases/prover/seal-wasm/manifest.json) matched in size and SHA-256 |
| Relayer | Both HTTP requests failed. Recovery, binary identity and live settlement remain open |

## Direct transfer verifier

The data contract was deployed at block 12,315,525. The next transaction created the verifier and its constraints contract. At the comparison block, `DATA()` and `OOD()` returned the addresses below. Each runtime Keccak-256 matched both the local reconstruction and the journal.

| Contract | Address | Keccak-256 |
| --- | --- | --- |
| TransactP100TData | `0xa99e3C98128687fEf85b0Cc4636a8C75B20F770B` | `0x5a0e5ac3cec7a28b7ce8f4713363940c0ae69fbcfbc10a161a8e46ce767d6e73` |
| TransactVerifierP100T | `0x390BE24Ca4DC115E805eB6b399a3a73Ec7557041` | `0xb64509374436f2e00afc339775614491a2e7b5b39e8dca815b81407d78a5c5df` |
| TransactConstraintsP100T | `0xC1439366fDaC3bd062310dC2D189ae5D62EAd9E8` | `0x1179722b8c1ad9e8d2e39c06d62293a91c610ac68aba346c147ba47e36642895` |

## Reproduce the comparison

Use a clean checkout, the pinned Forge toolchain and a read-only `ETHEREUM_SEPOLIA_RPC`. Start an independent loopback Anvil on port 18545 for data-contract constructors. Write the report outside the checkout.

```sh
just check-sepolia-release > ../sepolia-check.json
```

The command builds the contracts, checks the current finalized block and rechecks its hash after reading the chain. It also compares the hosted inputs and relayer to the checkout. A missing or mismatched result gives a nonzero exit. Inspect `failed` in the report. The service revision is self-reported and may be abbreviated. Compare the installed binary with the approved SHA-256 separately.

To repeat only the chain comparison at the recorded block after building, use an RPC with historical state.

```sh
python3 scripts/hash-based/audit-sepolia-runtime.py 0xbc03d3
```

Restore service and repeat the checks on the frozen candidate. The [funded wallet rehearsal](https://github.com/Polylog-Labs/seal-mono-repo/issues/54) still needs receipts from at least five wallets, a mixed batch including a skipped row, and a holder-signed withdrawal during relayer downtime. Record the changes to balances, fees, shares and nullifiers for each enabled route.
