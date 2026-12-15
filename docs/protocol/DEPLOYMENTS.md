# Deployments

SEAL runs on the Sepolia testnet. Mainnet is not deployed. The release below targets [app.sealpool.app](https://app.sealpool.app) and the reference relayer at `https://intent.sealpool.app`. Compare their live configuration with the [operator checks](../operations/SEPOLIA_SANDBOX.md#switch-an-existing-sepolia-relayer) during cutover. The repository records it in `config/sepolia/testnet-config.json`, with each contract's creation transaction and code hash in `config/sepolia/deployment-receipts.json`.

## Sepolia

|                  |                               |
| ---------------- | ----------------------------- |
| Chain ID         | 11155111                      |
| Deployment block | 12,342,721                    |
| Relayer          | `https://intent.sealpool.app` |

### Pool and verifiers

| Contract                          | Address                                      |
| --------------------------------- | -------------------------------------------- |
| `SealPool`                        | `0x27DC29bdc7aB72dC5809d0D223FA36e5cd0d821C` |
| Hasher (Poseidon1)                | `0x125296da2925c76c64c63901265371469904E8cC` |
| Transact verifier                 | `0xF186fb5416c66d18F0aA33A021A38C47A3C6a89d` |
| Transact constraints              | `0x22b7EDA61e92832A573CD6c344577682556C7Fa0` |
| Consolidate verifier              | `0xa28d3F8c9c45798DEc523685fF5FcC3B62AEE981` |
| Consolidate constraints           | `0x681149dED3334A3E2E3253b82c2b2D0E6E77f21B` |
| Root verifier (`BatchSettlement`) | `0xcd3096F65A23921841C316F6c0b955019e6FF10b` |
| Sixteen-slot root verifier        | `0x4fDd1c31b850162B20733378c32B5b9811404C68` |
| Pool manager                      | `0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6` |

### Adapters

| Contract                             | Address                                      |
| ------------------------------------ | -------------------------------------------- |
| Intent adapter                       | `0x1E35A96dBe094162Ea4Bc307D3282a24f6970c17` |
| RFQ adapter                          | `0xfCF85B7D2f2C25cF42D325e3659D6bCaB181C37F` |
| Deposit adapter (sponsored deposits) | `0x7a180116D56831D8Aa807c260e27D8Fc11CEf3B1` |
| Conversion adapter                   | `0xEE1A8f14252f6c2192da3041a3b919934a13b05b` |
| Call adapter                         | `0xDF192950c89a638fd6de82F56a6A2983afD7Ed51` |
| Route solver                         | `0x7173a55DEb0A0732991DEA035E12d839dfbA45a1` |
| Deposit-address factory              | `0xb0C2B4604C64703FC2e2c01Bc5E47B7DdfCB910b` |
| Deposit-address implementation       | `0x9cd75fF42c7E6E7C2D618f9221f864511097714a` |
| RFQ calldata                         | `0xB39e9BEE6041BBE4034860330726E6137C8bB90d` |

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

The mock Aave V3 market at `0x0Bd890f9405AFe1198D54581C0221AA8b28D6fE4` pays fixed annual rates of 0.1% on ETH, 2% on wstETH and 5% on USDC, USDT and EURC. See the [Poseidon1 deployment record](../operations/evidence/SEPOLIA_POSEIDON1.md) for swap liquidity, contract sources and the previous pool.

## Local fork

Run `just dev-fork` to deploy SealPool on a local Ethereum mainnet fork. The launcher writes the RPC URL, pool address, deployment block, positions and adapters to `.local/position-fork/config.json`. The fork uses chain ID 31337.

## Mainnet

No mainnet deployment exists. Use the [release guide](../operations/MAINNET_RELEASE.md) for the checks a mainnet deployment must pass.
