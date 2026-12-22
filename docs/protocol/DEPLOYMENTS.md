# Deployments

[Open the wallet](https://app.sealpool.app) on Sepolia. Check the [network configuration](https://github.com/Polylog-Labs/seal-mono-repo/blob/main/config/sepolia/testnet-config.json) and [deployment receipts](https://github.com/Polylog-Labs/seal-mono-repo/blob/main/config/sepolia/deployment-receipts.json) for the contract addresses, creation transactions and code hashes.

## Sepolia

|                  |                               |
| ---------------- | ----------------------------- |
| Chain ID         | 11155111                      |
| Deployment block | 12,392,602                    |
| Relayer          | `https://intent.sealpool.app` |

### Pool and verifiers

| Contract                          | Address                                      |
| --------------------------------- | -------------------------------------------- |
| `SealPool`                        | `0x73a973Ee729E035C1de2945826F3cdA8Df0CeC69` |
| Hasher (Poseidon1)                | `0x357A46994a52C78a2F59D7a1a3244286a5A35528` |
| Transact verifier                 | `0xA782932da3a1d03750fc82e758cde0c93D29C4E7` |
| Transact constraints              | `0xf7110362C12a5616b64C16eCc63510aD2b4279DE` |
| Consolidate verifier              | `0x6A27f573A368dbBF8F272F7D02770b71406Bd7dA` |
| Consolidate constraints           | `0xB6a8E82c6eA8d67893e40DF6123193D7E2B30A9d` |
| `BatchSettlement`                 | `0x056F2e8824C04A19f428ce900B9EdF81D824dC41` |
| Sixteen-slot root verifier        | `0xc5F243b8E5bCEBCfCe83dB5C992ec3C9126ec03c` |
| Pool manager                      | `0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6` |

### Adapters

| Contract                             | Address                                      |
| ------------------------------------ | -------------------------------------------- |
| Intent adapter                       | `0xec92de7A486608EDe4B7C9817E2F3E376aD9E4F8` |
| RFQ adapter                          | `0x02AB867A04eFB8D7869CA8576881521427fA8DdE` |
| Deposit adapter (sponsored deposits) | `0x7fc8112C55f1Fc2072fb455c9Bf0896BBdB644fB` |
| Conversion adapter                   | `0xd4f69e6b220d398Eaeb1C7FaE1A638bEAeDF08A5` |
| Call adapter                         | `0x9e7F44667dCd0cD06Dd92FBD5D86FfF0A1869872` |
| Route solver                         | `0x082c274dAaAcaA1d149026ECf490a8208EFaA6A5` |
| Deposit-address factory              | `0xD5ECFEcE50374B8C880FA58872EEB060AAEd0811` |
| Deposit-address implementation       | `0x6E1bc484d26B2FeE5df8b167b8224d5369B88A49` |
| RFQ calldata                         | `0xcA07C4E77757b5208C734Ac591C52c9d5522cB46` |

[View the pool deployment on Etherscan](https://sepolia.etherscan.io/tx/0x6d44ab77d296639d485d3ede1c3bde033ce5be8e67789fdb65ec550404befdd8). Before depositing, check that the wallet and [relayer](https://intent.sealpool.app/relay/info) show this pool and factory.

Notes, payment links and deferred ETH stay with their original pool. Older deposit addresses use the factory that issued them. For withdrawals from the previous pool, keep your [account backup](../guides/BACKUP.md), the [previous wallet source](https://github.com/Polylog-Labs/seal-mono-repo/tree/21e146915ca2a60da79bd0b00bebd59e8a1f6ad7) and its [deployment files](https://github.com/Polylog-Labs/seal-mono-repo/tree/21121db23598f443db9af8b618d695bf63e1e46f/config/sepolia).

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

The [mock Aave V3 market](https://sepolia.etherscan.io/address/0x915E99Fa360cBe7293bDD42Fae551E699fAB7257) pays fixed annual test rates of 0.1% on ETH, 2% on wstETH and 5% on USDC, USDT and EURC. See [Sepolia operations](../operations/SEPOLIA_SANDBOX.md) for swap liquidity and deployment checks.

## Local fork

Run `just dev-fork` to deploy SealPool on a local Ethereum mainnet fork. The launcher writes the RPC URL, pool address, deployment block, positions and adapters to `.local/position-fork/config.json`. The fork uses chain ID 31337.

## Mainnet

This release connects to Sepolia. The [Ethereum profile](../operations/MAINNET_RELEASE.md#v1-asset-target) describes the planned positions. Confirm live availability from the [verified deployment records](../operations/MAINNET_RELEASE.md#independently-check-the-deployment-before-opening-deposits). The Base sandbox uses a separate preview configuration.
