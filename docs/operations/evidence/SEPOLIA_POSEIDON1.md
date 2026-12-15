# Poseidon1 launch freeze and Sepolia rehearsal

## Frozen inputs

The contract and cryptography baseline for `0.4.0-rc.0` is [5dabec6c4a7d3faabfde969382424448d9b930ff](https://github.com/Polylog-Labs/seal-mono-repo/commit/5dabec6c4a7d3faabfde969382424448d9b930ff). Run `just check-launch-freeze` in a checkout containing that commit. Both release checks compare these inputs to the baseline. A change requires review and a fresh rehearsal.

| Input | Git tree or blob |
| --- | --- |
| Contract sources | `8d778f11a48c0ba54e35f94b92130947b481509a` |
| Test mocks | `d1cccba16aac11d3e2cd1566762e0782ca8f9cb4` |
| Rust crates and lockfile | `47ea8392873663bf17451249c14b157cf8464b6c` |
| SDK STARK code | `64d0e2f973ab57bc6f2efa7dcbf77ee4d2034f05` |
| Browser prover | `4bce33e960cb2e2b2cd6308d3ba9ad75c7d62d3f` |
| Sixteen-slot root key | `8440b66ea79ead4128c29ad034c15b28eb3181a1` |

`just check-stark-prover` matched the five files and their sources. The [manifest](../../../releases/prover/seal-wasm/manifest.json) has SHA-256 `e605403627e5b3b75b108c4b723a7097b2ed3530d12818431d51e4d0f13bf2e8`. The [proving scheme](../../protocol/CRYPTOGRAPHY.md) retains Poseidon1-16 for the batch client and Poseidon1 for the note tree. The direct and outer proofs keep their Keccak transcripts.

## Scope of the rehearsal

The [Sepolia profile](../../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json) matches the [Ethereum profile](../../../seal-pool/packages/contracts/deployments/profiles/ethereum.json) by symbol, decimals and position mode. The shared deployment builds the same pool, verifiers and adapters. The test network uses different addresses, test tokens, mock lending rates, seeded swap liquidity, a deployer-managed pool, subsidized execution and Sepolia gas limits. Constructor arguments and runtime hashes can differ. Ethereum deployment and Safe activation remain separate [release steps](../MAINNET_RELEASE.md).

### Swap liquidity

The existing router, quoter, USDC/USDT and USDC/WBTC markets were reused. Two new markets received 10,000 test USDC each, paired with 2 wstETH and 9,000 EURC respectively. All four pairs returned quotes in both directions at Sepolia block 12,342,711.

| Pair | Create | Supply USDC | Supply token | Seed |
| --- | --- | --- | --- | --- |
| wstETH/USDC | [12,342,653](https://sepolia.etherscan.io/tx/0xf00d3164fc8c9528984888c9dec2028c62da8655f46ca25889d1454ac42d185b) | [12,342,657](https://sepolia.etherscan.io/tx/0x421e062385b0dc341c65d5b993b850ea7bdcb27b080df5df3e5a34d6b584eed2) | [12,342,658](https://sepolia.etherscan.io/tx/0xd3f62ec484bae5893f57df47c33ca6f393522e22eb41ae2fe8c8959fb0a68223) | [12,342,659](https://sepolia.etherscan.io/tx/0x7f24423f2abc9a744bf798286c03f2427b36e58a87848b7f9ca0e9eefe4508c6) |
| EURC/USDC | [12,342,660](https://sepolia.etherscan.io/tx/0x7d800a64a0ced3dfe28d027ffbeccc3b11d7911f058aa931510c6d7b0b9dc2f7) | [12,342,661](https://sepolia.etherscan.io/tx/0xd7f3b827518cbd99315cc9c5854f7b3f357d9b45fb9c099dfc7657a5d676b90d) | [12,342,662](https://sepolia.etherscan.io/tx/0x780252b2e1dffcbe56a06bb765baa8e116a3d9b0abf3cd9af29148a5dc6ced15) | [12,342,663](https://sepolia.etherscan.io/tx/0xb6b07f645597f4837782f3dcdae2c02e2ccbc4c87ee27eb004d9b6b5a8f716b6) |

The [wstETH top-up](https://sepolia.etherscan.io/tx/0x7e51fba3ebbcf87b04896a736fa408607524fbde3ee478c812981929f07a84a6) and [EURC top-up](https://sepolia.etherscan.io/tx/0x361cc8dc32f47bdb58ce8c9188dbb85971f6db167efe4134d7afe38e79c724db) brought each pair to 50,010,000 USDC against 10,002 wstETH and 45,009,000 EURC respectively. The [WBTC top-up](https://sepolia.etherscan.io/tx/0x6397f00b95f8273fb39c7b85362acf10cae66907cfb6090f14b9ff4b3218d273) brought that pair above 50 million USDC.

On a fork at block 12,342,770 the router paid the quoted amounts in both directions on the two new pairs. Trades worth 1,000 USDC moved spot by about 0.40 basis points per pool and 0.80 basis points through both pools. The fee is five basis points per pool. Run `just check-sepolia-markets` to recheck all four pairs.

### Rehearsal and recovery

Anvil 1.5.1 forked Sepolia block 12,342,663 (`0x0493ff7efb811cd66b62785638046313ce52bb07ab42873e7b2f095863b98d4d`). The deployment restarted without spending another nonce. After a simulated reorganization the journals recovered the same transaction hashes in new blocks. The pinned prover withdrew all five deposits with interest after 30 simulated days.

| Reserve | Deposited | Withdrawn |
| --- | ---: | ---: |
| ETH | 0.001 | 0.001000082192732114 |
| USDC | 1,000 | 1,004.109612 |
| USDT | 1,000 | 1,004.109623 |
| wstETH | 0.5 | 0.500821929223744291 |
| EURC | 1,000 | 1,004.109655 |

### Live deployment

The new [pool](https://sepolia.etherscan.io/address/0x27DC29bdc7aB72dC5809d0D223FA36e5cd0d821C) was created at block 12,342,721. At block 12,342,741 the audit matched all 51 deployment receipts, 28 compiled runtimes, eight external code pins, 48 contract reads and 18 creation pins. The [CallAdapter transaction](https://sepolia.etherscan.io/tx/0x862533501fa8fe9e567796b087bf54e6bc90eccf02106d872fc460c8741afa7d) was included in a replacement block at height 12,342,725. The recovered journal has the canonical block hash. The contract address and transaction hash stayed the same.

Use the [deployment receipts](../../../config/sepolia/deployment-receipts.json) for public transaction hashes and the [operator guide](../SEPOLIA_SANDBOX.md) for the cutover. The previous public wallet came from [d7aaac3](https://github.com/Polylog-Labs/seal-mono-repo/tree/d7aaac3c4cf76665108ca8f8754a9b60d4006eaa/config/sepolia) for pool `0x0B81B27C1F6Be9e38e3c26a1704733a8605525d3`. Its wallet configuration had SHA-256 `bcbaa5e4c752a9b71a54f3af26183db997b1cf4f77d8f2d30aa1b7e1af844052`. Use that wallet and its matching prover to withdraw previous notes.
