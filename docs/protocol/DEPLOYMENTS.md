# Deployments

[Open the wallet](https://app.sealpool.app) on Sepolia. Check the [network configuration](https://github.com/Polylog-Labs/seal-mono-repo/blob/main/config/sepolia/testnet-config.json) and [deployment receipts](https://github.com/Polylog-Labs/seal-mono-repo/blob/main/config/sepolia/deployment-receipts.json) for the contract addresses, creation transactions and code hashes.

## Sepolia

|                  |                               |
| ---------------- | ----------------------------- |
| Chain ID         | 11155111                      |
| Deployment block | 12,354,772                    |
| Relayer          | `https://intent.sealpool.app` |

### Pool and verifiers

| Contract                          | Address                                      |
| --------------------------------- | -------------------------------------------- |
| `SealPool`                        | `0x94dCF8e3daf36Cc4521f87Cc1E2667c343990b93` |
| Hasher (Poseidon1)                | `0xf8a05c801B2165ba0ffF3a6eda21FD80FF188f45` |
| Transact verifier                 | `0xbffB86Ea1D11DE4a6b2bD598cd1b8218F338AaAd` |
| Transact constraints              | `0xaf358e00358974B8988722A631cBf138A520934f` |
| Consolidate verifier              | `0x8bD9AEc7655FA1eF00cdebf85b14ccB8b3b160ED` |
| Consolidate constraints           | `0x3cca2db1544fAFCE613df6c94D497CA8CA29738D` |
| `BatchSettlement`                 | `0xba01801C3aF9e3b8eEEF0Ca6D15535F229dA9a1a` |
| Sixteen-slot root verifier        | `0x21f33A7A49B5232d3E4D57bC04F2F9289100cE1d` |
| Pool manager                      | `0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6` |

### Adapters

| Contract                             | Address                                      |
| ------------------------------------ | -------------------------------------------- |
| Intent adapter                       | `0x321950E037CCbA375cDfAe7D9c47380eC1629472` |
| RFQ adapter                          | `0x076F79E208EeA1e8BBE79a82Af42bbdE3cC993cB` |
| Deposit adapter (sponsored deposits) | `0x1A098754099f569BDe9fD35F3143B589CEC53D4b` |
| Conversion adapter                   | `0x3bbF57F4E4c46FD90737Ef818624D8d9d561257e` |
| Call adapter                         | `0x28D9B845D59F22947029Ecee7B2754d7d3AF9972` |
| Route solver                         | `0xFC4bb06B5dD31b1F59905461244146d2A44Ea13a` |
| Deposit-address factory              | `0x335626c9d04dB35EEfbA011A4c92588d73b5A56A` |
| Deposit-address implementation       | `0xeBbF9Cc412762BBC4Cd53C67F1e7c1a678EA66A8` |
| RFQ calldata                         | `0x4c1d3E372e8412415e0F5691199627b9Ad5aF96b` |

### Assets and positions

The seven Sepolia assets mirror the twelve Ethereum launch positions. Native ETH earns through the WETH reserve. WETH itself has an idle position.

| Token | Address                                      | Positions  |
| ----- | -------------------------------------------- | ---------- |
| ETH   | native                                       | idle, Aave |
| USDC  | `0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8` | idle, Aave |
| USDT  | `0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0` | idle, Aave |
| WETH  | `0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14` | idle       |
| WBTC  | `0x29f2D40B0605204364af54EC677bD022dA425d03` | idle       |
| wstETH | `0x9468dda60B134d973B65774e031AB154F0122C86` | idle, Aave |
| EURC  | `0x95cF5b68cFD1AF166987BD07f76d7811f6AF4f04` | idle, Aave |

The [mock Aave V3 market](https://sepolia.etherscan.io/address/0x2D3585eDD14f9d8231B3dC76ffF5e6786BD19FA6) pays fixed annual test rates of 0.1% on ETH, 2% on wstETH and 5% on USDC, USDT and EURC. See [Sepolia operations](../operations/SEPOLIA_SANDBOX.md) for swap liquidity and deployment checks.

## Local fork

Run `just dev-fork` to deploy SealPool on a local Ethereum mainnet fork. The launcher writes the RPC URL, pool address, deployment block, positions and adapters to `.local/position-fork/config.json`. The fork uses chain ID 31337.

## Mainnet

This release connects to Sepolia. The [Ethereum profile](../operations/MAINNET_RELEASE.md#v1-asset-target) describes the planned positions. Confirm live availability from the [verified deployment records](../operations/MAINNET_RELEASE.md#independently-check-the-deployment-before-opening-deposits). The Base sandbox uses a separate preview configuration.
