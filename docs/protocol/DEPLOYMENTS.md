# Deployments

SEAL runs on the Sepolia testnet. Mainnet is not deployed. The app at [app.sealpool.app](https://app.sealpool.app) and the reference relayer at `https://intent.sealpool.app` use the deployment below. The repository records it in `config/sepolia/testnet-config.json`, with each contract's creation transaction and code hash in `config/sepolia/deployment-receipts.json`.

## Sepolia

|                  |                               |
| ---------------- | ----------------------------- |
| Chain ID         | 11155111                      |
| Deployment block | 12,308,218                    |
| Relayer          | `https://intent.sealpool.app` |

### Pool and verifiers

| Contract                          | Address                                      |
| --------------------------------- | -------------------------------------------- |
| `SealPool`                        | `0xbcEFEEDcb823657253869351ce5D1aA89B31FA8a` |
| Hasher (Poseidon1)                | `0xa13E0EE73c4d6753d85d3e18ce18F4f1465Ae019` |
| Transact verifier                 | `0xb3F17ec462c109648eFc0fA4BD98728dc30521a4` |
| Transact constraints              | `0xED705d547C7cFf6B55dC850099aFe9E85c77C815` |
| Consolidate verifier              | `0x749839EC92c0ca46281fa8F52010eEF5F9F9c026` |
| Consolidate constraints           | `0xcd8909263370A5ef147798792a0003Ca21e67fa7` |
| Root verifier (`BatchSettlement`) | `0xCA4dFBd2D6F90d2aB05790ecD823d4F538D5f8e2` |
| Eight-slot root verifier          | `0xe438AD776Fac8196615Bd72c103bAbEf5Bdc9510` |
| Sixteen-slot root verifier        | `0x7ef017559822c77De5F6830bE90BEA7b9c03E479` |
| Pool manager                      | `0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6` |

### Adapters

| Contract                             | Address                                      |
| ------------------------------------ | -------------------------------------------- |
| Intent adapter                       | `0x8654F52CfD09eF2123e4d710bdf8Db7eC105d3EB` |
| RFQ adapter                          | `0x76AE1140835c81E1Ec5A73a566091754B0EFA639` |
| Deposit adapter (sponsored deposits) | `0x624E309b6788A40530169B5448952f86b20D355C` |
| Conversion adapter                   | `0x0B68C06046CC41e5700C943e3ceA0b44a32E6c6c` |
| Call adapter                         | `0xC5E42E645E317CBEE1F832568ecBFa717DB81a26` |
| Route solver                         | `0xe1Fa7bfDc36F49EB86A9BEA7041e5Ad57CE0D9a6` |
| Deposit-address factory              | `0xcC96dE4cD7acF783FeD403D760f163A42F630942` |
| Deposit-address implementation       | `0xf835D76cff22b4ea38B2Cb2E08c3e7aaD4328184` |

### Assets and positions

The tokens are Sepolia test tokens, not mainnet assets. Each listed token has an idle position, and every token except WETH also has an Aave position.

| Token | Address                                      | Positions  |
| ----- | -------------------------------------------- | ---------- |
| ETH   | native                                       | idle, Aave |
| USDC  | `0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8` | idle, Aave |
| USDT  | `0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0` | idle, Aave |
| WETH  | `0xC558DBdd856501FCd9aaF1E62eae57A9F0629a3c` | idle       |
| DAI   | `0xFF34B3d4Aee8ddCd6F9AFFFB6Fe49bD371b8a357` | idle, Aave |
| WBTC  | `0x29f2D40B0605204364af54EC677bD022dA425d03` | idle, Aave |

Aave positions use a test market at `0x4B0fAB823850f2B52b2D000A675b4741dA3472e4` that implements the Aave V3 calls the pool makes and pays fixed interest: 5% a year on USDC, USDT and DAI, 2% on ETH and 1% on WBTC. Aave's own Sepolia market is not used.

## Local fork

Run `just dev-fork` to deploy SealPool on a local Ethereum mainnet fork. The launcher writes the RPC URL, pool address, deployment block, positions and adapters to `.local/position-fork/config.json`. The fork uses chain ID 31337.

## Mainnet

No mainnet deployment exists. Use the [release guide](../operations/MAINNET_RELEASE.md) for the checks a mainnet deployment must pass.
