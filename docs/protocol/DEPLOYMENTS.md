# Deployments

[Open the wallet](https://app.sealpool.app) on Sepolia. Check the [network configuration](https://github.com/Polylog-Labs/seal-mono-repo/blob/main/config/sepolia/testnet-config.json) and [deployment receipts](https://github.com/Polylog-Labs/seal-mono-repo/blob/main/config/sepolia/deployment-receipts.json) for the contract addresses, creation transactions and code hashes.

## Sepolia

|                  |                               |
| ---------------- | ----------------------------- |
| Chain ID         | 11155111                      |
| Deployment block | 12,363,426                    |
| Relayer          | `https://intent.sealpool.app` |

### Pool and verifiers

| Contract                          | Address                                      |
| --------------------------------- | -------------------------------------------- |
| `SealPool`                        | `0x374b530D6Db6E8cB66a98e4826f1b51cF9B0835B` |
| Hasher (Poseidon1)                | `0x6eFA39F3a3A4038775d43b16835713CeD3AA66C8` |
| Transact verifier                 | `0x05464d5D1327F1aFCD28Bd409FF570132c91Adc6` |
| Transact constraints              | `0xce13C4ec02AEA374A420F21f989e708786d55cA7` |
| Consolidate verifier              | `0x6B4f5a645c94fC094084040f82B20E771354871d` |
| Consolidate constraints           | `0xA38E01B36D621A06299Dbe050B7892b8f2121767` |
| `BatchSettlement`                 | `0x517Fc64fc18b70A3700f32cBdff039AB15e679e4` |
| Sixteen-slot root verifier        | `0x63707b42Eb372A5E844A1D05c9C9f6110a195877` |
| Pool manager                      | `0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6` |

### Adapters

| Contract                             | Address                                      |
| ------------------------------------ | -------------------------------------------- |
| Intent adapter                       | `0x8254839882c212426F6Fd2518060Deb62da36e1E` |
| RFQ adapter                          | `0xcC3E0eC5cA01368353c8c3068E14fAe74470eC01` |
| Deposit adapter (sponsored deposits) | `0x341cAdcE2D3E15fc66f60ff80308377C7E091945` |
| Conversion adapter                   | `0x10Ca94916bcCF72C459e7F7b9B885B9A6bb4cd14` |
| Call adapter                         | `0xd09bbFE64A31356634CDf044507622A3785D9fA5` |
| Route solver                         | `0xB2DE80659FE7B75787cE610231c4A73a79d49889` |
| Deposit-address factory              | `0xBF541B3F034AD41f62424208f590261aA6575757` |
| Deposit-address implementation       | `0x1Fdb9Dd011C15afc8319C459aF70131d10470241` |
| RFQ calldata                         | `0xD168844C2b63E758830B4ED72bDfcBf79b870EE2` |

The [factory deployed in block 12,364,463](https://sepolia.etherscan.io/tx/0x7d09c1c532e4a1f4bb681744e9a1d9f8900413744d460195ecd90534f391fddc) issues deposit addresses for idle positions. Addresses issued by the [previous factory](https://sepolia.etherscan.io/address/0xF4a743064e2cf2121683155A24b361F7A732Fa2E) still use that factory for sweeps and recovery. Both factories deposit into the same pool.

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

The [mock Aave V3 market](https://sepolia.etherscan.io/address/0x66abe9c8135359144529326B4308690716F76667) pays fixed annual test rates of 0.1% on ETH, 2% on wstETH and 5% on USDC, USDT and EURC. See [Sepolia operations](../operations/SEPOLIA_SANDBOX.md) for swap liquidity and deployment checks.

## Local fork

Run `just dev-fork` to deploy SealPool on a local Ethereum mainnet fork. The launcher writes the RPC URL, pool address, deployment block, positions and adapters to `.local/position-fork/config.json`. The fork uses chain ID 31337.

## Mainnet

This release connects to Sepolia. The [Ethereum profile](../operations/MAINNET_RELEASE.md#v1-asset-target) describes the planned positions. Confirm live availability from the [verified deployment records](../operations/MAINNET_RELEASE.md#independently-check-the-deployment-before-opening-deposits). The Base sandbox uses a separate preview configuration.
