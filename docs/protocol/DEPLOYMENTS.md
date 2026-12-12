# Deployments

SEAL runs on the Sepolia testnet. Mainnet is not deployed. The app at [app.sealpool.app](https://app.sealpool.app) and the reference relayer at `https://intent.sealpool.app` use the deployment below. The repository records it in `config/sepolia/testnet-config.json`, with each contract's creation transaction and code hash in `config/sepolia/deployment-receipts.json`.

## Sepolia

|                  |                               |
| ---------------- | ----------------------------- |
| Chain ID         | 11155111                      |
| Deployment block | 12,315,535                    |
| Relayer          | `https://intent.sealpool.app` |

### Pool and verifiers

| Contract                          | Address                                      |
| --------------------------------- | -------------------------------------------- |
| `SealPool`                        | `0x0B81B27C1F6Be9e38e3c26a1704733a8605525d3` |
| Hasher (Poseidon1)                | `0x5b3d19183AEA7d6E5843f15c69FA817EEC54EF61` |
| Transact verifier                 | `0x390BE24Ca4DC115E805eB6b399a3a73Ec7557041` |
| Transact constraints              | `0xC1439366fDaC3bd062310dC2D189ae5D62EAd9E8` |
| Consolidate verifier              | `0xB73042B36D5892e2d92120c6340D5AEC51c437E7` |
| Consolidate constraints           | `0x145435Bf78A2544179Dc891AAf33187c7805bdE2` |
| Root verifier (`BatchSettlement`) | `0xCcB7D6873307f22f877D55051D8702185d7aD9Dd` |
| Sixteen-slot root verifier        | `0xF0094943c23db4f8c9ab236bc3b061CfFe3C3ADD` |
| Pool manager                      | `0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6` |

### Adapters

| Contract                             | Address                                      |
| ------------------------------------ | -------------------------------------------- |
| Intent adapter                       | `0x94f783B3f52f0061f80261EA22e10F72e6Ed427A` |
| RFQ adapter                          | `0x6CB08b1073CabEBFfE12304979f18526a064e846` |
| Deposit adapter (sponsored deposits) | `0xdEaBFF0ad37F3d55458A6521fC5acF9EB6198276` |
| Conversion adapter                   | `0xF88f5b2e38c21D0D5163254e75D17eD250E6D28A` |
| Call adapter                         | `0x9Fb97Cbbb8EF040e31B318B7Cf3d056C682C8Fe3` |
| Route solver                         | `0x8545fb30d6994286Dd2bBD67A6597bf28deE9E8F` |
| Deposit-address factory              | `0x9A9241028Eb952769e9C7e1c1875e9859437f9C8` |
| Deposit-address implementation       | `0x9CbdE22Cc995E8Af0A93f90073807bdC03BB2acE` |

### Assets and positions

The tokens are Sepolia test tokens, not mainnet assets. Only tokens the Aave faucet mints are listed, each with an idle and an Aave position. ETH has an idle position only.

| Token | Address                                      | Positions  |
| ----- | -------------------------------------------- | ---------- |
| ETH   | native                                       | idle       |
| USDC  | `0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8` | idle, Aave |
| USDT  | `0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0` | idle, Aave |
| DAI   | `0xFF34B3d4Aee8ddCd6F9AFFFB6Fe49bD371b8a357` | idle, Aave |
| WBTC  | `0x29f2D40B0605204364af54EC677bD022dA425d03` | idle, Aave |

Aave positions use a test market at `0xA10eBA9A7E2eB4Bd454617FEeE9857888891Fb18` that implements the Aave V3 calls the pool makes and pays fixed interest: 5% a year on USDC, USDT and DAI and 1% on WBTC. Aave's own Sepolia market is not used.

## Local fork

Run `just dev-fork` to deploy SealPool on a local Ethereum mainnet fork. The launcher writes the RPC URL, pool address, deployment block, positions and adapters to `.local/position-fork/config.json`. The fork uses chain ID 31337.

## Mainnet

No mainnet deployment exists. Use the [release guide](../operations/MAINNET_RELEASE.md) for the checks a mainnet deployment must pass.
