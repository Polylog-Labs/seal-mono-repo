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

Ethereum (chain ID 1) and Base (chain ID 8453) use the same 21 core addresses from [release `4a4b59019`](https://github.com/Polylog-Labs/seal-mono-repo/commit/4a4b590191cab4983f159ade130e464811d39dc5). Check the chain ID before using an address. Each chain has its own balances, notes and registered positions.

| Network | Pool deployment | Position registration | Idle assets | Aave assets |
| --- | --- | --- | --- | --- |
| Ethereum | [Block 26,729,184](https://etherscan.io/block/26729184) | [12 positions](https://etherscan.io/tx/0x176a13bee277fa922145b218039c5690e500cacc85717223b53e63e8fd809fe8) | ETH, USDC, USDT, WETH, WBTC, wstETH, EURC | ETH, USDC, USDT, wstETH, EURC |
| Base | [Block 76,364,264](https://basescan.org/block/76364264) | [7 positions](https://basescan.org/tx/0x3926214ec5db52f9fd1318ef5fa19275165f49661b0d79346a8ac912e2ba720a) | ETH, USDC, WETH, wstETH | ETH, USDC, wstETH |

The pool manager is a separate 3-of-6 Safe on each chain at `0x60e30eB6b7144e04C8D1636790f087D6f9Aa108f`. The registrations are live on-chain. Wallet and relayer availability are tracked separately in the [release process](../operations/MAINNET_RELEASE.md#launch-gates).

### Core contracts on both networks

| Ethereum and Base contract | Address | Explorer |
| --- | --- | --- |
| `SealPool` | `0x98F828439CeFe5c808a388300Cbd5a07d35Aa8C3` | [Ethereum](https://etherscan.io/address/0x98F828439CeFe5c808a388300Cbd5a07d35Aa8C3#code) · [Base](https://basescan.org/address/0x98F828439CeFe5c808a388300Cbd5a07d35Aa8C3#code) |
| `IntentAdapter` | `0x32fBDad836D02A8271F06A2F01875207F67b1d30` | [Ethereum](https://etherscan.io/address/0x32fBDad836D02A8271F06A2F01875207F67b1d30#code) · [Base](https://basescan.org/address/0x32fBDad836D02A8271F06A2F01875207F67b1d30#code) |
| `RfqAdapter` | `0xa369E82e7fAc365051B57a32a4a13f6B960A6CD0` | [Ethereum](https://etherscan.io/address/0xa369E82e7fAc365051B57a32a4a13f6B960A6CD0#code) · [Base](https://basescan.org/address/0xa369E82e7fAc365051B57a32a4a13f6B960A6CD0#code) |
| `DepositAdapter` | `0x6B972271B7A541252136dBC0243f35d8DeC214A9` | [Ethereum](https://etherscan.io/address/0x6B972271B7A541252136dBC0243f35d8DeC214A9#code) · [Base](https://basescan.org/address/0x6B972271B7A541252136dBC0243f35d8DeC214A9#code) |
| `CallAdapter` | `0xe01a04F193dE0581Ee1F439BfdF3C9e5997Bb72B` | [Ethereum](https://etherscan.io/address/0xe01a04F193dE0581Ee1F439BfdF3C9e5997Bb72B#code) · [Base](https://basescan.org/address/0xe01a04F193dE0581Ee1F439BfdF3C9e5997Bb72B#code) |
| `ConvertAdapter` | `0xcb1c08F2828f145E5484F75746538f5ccf0183F6` | [Ethereum](https://etherscan.io/address/0xcb1c08F2828f145E5484F75746538f5ccf0183F6#code) · [Base](https://basescan.org/address/0xcb1c08F2828f145E5484F75746538f5ccf0183F6#code) |
| `SealRouteSolver` | `0xE8B22DBf3A6118f9b611948720cFea2aa6De2f3C` | [Ethereum](https://etherscan.io/address/0xE8B22DBf3A6118f9b611948720cFea2aa6De2f3C#code) · [Base](https://basescan.org/address/0xE8B22DBf3A6118f9b611948720cFea2aa6De2f3C#code) |
| `SealDepositAddressFactory` | `0x99583516D561124b352C9dc91B6b27305684C865` | [Ethereum](https://etherscan.io/address/0x99583516D561124b352C9dc91B6b27305684C865#code) · [Base](https://basescan.org/address/0x99583516D561124b352C9dc91B6b27305684C865#code) |
| `SealDepositAddress` | `0xBa6Ad1787295c7D1884db2603fEE7cD852ec52D5` | [Ethereum](https://etherscan.io/address/0xBa6Ad1787295c7D1884db2603fEE7cD852ec52D5#code) · [Base](https://basescan.org/address/0xBa6Ad1787295c7D1884db2603fEE7cD852ec52D5#code) |
| `BatchSettlement` | `0xFE08400831e5883BAe9697C77Ac08f371c29969B` | [Ethereum](https://etherscan.io/address/0xFE08400831e5883BAe9697C77Ac08f371c29969B#code) · [Base](https://basescan.org/address/0xFE08400831e5883BAe9697C77Ac08f371c29969B#code) |
| `Poseidon1KB16` | `0xFCdedf7127540cb4C4D2e721eB188cc45Fa31db8` | [Ethereum](https://etherscan.io/address/0xFCdedf7127540cb4C4D2e721eB188cc45Fa31db8#code) · [Base](https://basescan.org/address/0xFCdedf7127540cb4C4D2e721eB188cc45Fa31db8#code) |
| `TransactVerifierP100T` | `0x2b88d243029E59B0E479E1cb8355358B604b0288` | [Ethereum](https://etherscan.io/address/0x2b88d243029E59B0E479E1cb8355358B604b0288#code) · [Base](https://basescan.org/address/0x2b88d243029E59B0E479E1cb8355358B604b0288#code) |
| `TransactConstraintsP100T` | `0xF2fFcAB90d4Fb413A3D06DCA426Ca21482a8f1B7` | [Ethereum](https://etherscan.io/address/0xF2fFcAB90d4Fb413A3D06DCA426Ca21482a8f1B7#code) · [Base](https://basescan.org/address/0xF2fFcAB90d4Fb413A3D06DCA426Ca21482a8f1B7#code) |
| `ConsolidateVerifierP100T` | `0xD1FE98755a0D7b32b8110f95c8B39E4f34D6b172` | [Ethereum](https://etherscan.io/address/0xD1FE98755a0D7b32b8110f95c8B39E4f34D6b172#code) · [Base](https://basescan.org/address/0xD1FE98755a0D7b32b8110f95c8B39E4f34D6b172#code) |
| `ConsolidateConstraintsP100T` | `0x65506d6b009218159eC849A82CfDCc8d8564A68C` | [Ethereum](https://etherscan.io/address/0x65506d6b009218159eC849A82CfDCc8d8564A68C#code) · [Base](https://basescan.org/address/0x65506d6b009218159eC849A82CfDCc8d8564A68C#code) |
| `RootVerifierTransact16P100` | `0xA66D349807584a01fcF7e21Bc1d7797eA466d5aF` | [Ethereum](https://etherscan.io/address/0xA66D349807584a01fcF7e21Bc1d7797eA466d5aF#code) · [Base](https://basescan.org/address/0xA66D349807584a01fcF7e21Bc1d7797eA466d5aF#code) |
| [`TransactP100TData`](https://github.com/Polylog-Labs/seal-mono-repo/blob/4a4b590191cab4983f159ade130e464811d39dc5/seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/TransactP100TData.sol) | `0x076B8cCe92B8c4B66e9394Cc075426606091C237` | [Ethereum](https://etherscan.io/address/0x076B8cCe92B8c4B66e9394Cc075426606091C237#code) · [Base](https://basescan.org/address/0x076B8cCe92B8c4B66e9394Cc075426606091C237#code) |
| [`ConsolidateP100TData`](https://github.com/Polylog-Labs/seal-mono-repo/blob/4a4b590191cab4983f159ade130e464811d39dc5/seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol) | `0x7A0CcaA2Cfa88fc20ab026c7d2139F3713602c0F` | [Ethereum](https://etherscan.io/address/0x7A0CcaA2Cfa88fc20ab026c7d2139F3713602c0F#code) · [Base](https://basescan.org/address/0x7A0CcaA2Cfa88fc20ab026c7d2139F3713602c0F#code) |
| [`RootTransact16P100Data0`](https://github.com/Polylog-Labs/seal-mono-repo/blob/4a4b590191cab4983f159ade130e464811d39dc5/seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Data.sol) | `0x328D9297FDcCf438Bd1f785bE89509A3D818CEC2` | [Ethereum](https://etherscan.io/address/0x328D9297FDcCf438Bd1f785bE89509A3D818CEC2#code) · [Base](https://basescan.org/address/0x328D9297FDcCf438Bd1f785bE89509A3D818CEC2#code) |
| [`RootTransact16P100Data1`](https://github.com/Polylog-Labs/seal-mono-repo/blob/4a4b590191cab4983f159ade130e464811d39dc5/seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Data.sol) | `0x06a4fE8DF14f19246F44f37F9C166ae8D89b2de1` | [Ethereum](https://etherscan.io/address/0x06a4fE8DF14f19246F44f37F9C166ae8D89b2de1#code) · [Base](https://basescan.org/address/0x06a4fE8DF14f19246F44f37F9C166ae8D89b2de1#code) |
| [`RootTransact16P100Data2`](https://github.com/Polylog-Labs/seal-mono-repo/blob/4a4b590191cab4983f159ade130e464811d39dc5/seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Data.sol) | `0xECa57d521a1C638A015E83Cf47Be5E18DdD4C503` | [Ethereum](https://etherscan.io/address/0xECa57d521a1C638A015E83Cf47Be5E18DdD4C503#code) · [Base](https://basescan.org/address/0xECa57d521a1C638A015E83Cf47Be5E18DdD4C503#code) |

The last five contracts store verifier tables. Their constructors return a `STOP` byte followed by the table data. The explorers could not match these bytes to the compiler’s runtime template. The contract names link to the exact constructor sources.

### Ethereum margin contracts

Check the chain and the contract role together. For example, `0x857f12d61999bc6DB8981d6B3650835F3A42Ea43` is the public wallet adapter on Ethereum and the pool adapter on Base.

| Ethereum margin contract | Address | Creation transaction |
| --- | --- | --- |
| `MarginFees` | [`0x6DE85cD13e9CF700e60b324776Ee79785d3c738a`](https://etherscan.io/address/0x6DE85cD13e9CF700e60b324776Ee79785d3c738a#code) | [Block 26,731,315](https://etherscan.io/tx/0x2839f724bae92dbe3de2ea7961f9c4d979dded4640ae24f191b3fe92357a5795) |
| `SealPublicMarginAdapter` | [`0x857f12d61999bc6DB8981d6B3650835F3A42Ea43`](https://etherscan.io/address/0x857f12d61999bc6DB8981d6B3650835F3A42Ea43#code) | [Block 26,731,317](https://etherscan.io/tx/0x5618e2335ab27cdf49625a8e1eccef616c24b210434f52c1e0f1ab808455caa6) |
| `MarginLidoStaking` for `SealPublicMarginAdapter` | [`0x3672eb2BDa0427104c887f627Bb1b37816b47e10`](https://etherscan.io/address/0x3672eb2BDa0427104c887f627Bb1b37816b47e10#code) | [Block 26,731,317](https://etherscan.io/tx/0x5618e2335ab27cdf49625a8e1eccef616c24b210434f52c1e0f1ab808455caa6) |
| `SealMarginAccount` for `SealPublicMarginAdapter` | [`0xA497FE3D5B152Bdc319146F7726eD77cD4c335c8`](https://etherscan.io/address/0xA497FE3D5B152Bdc319146F7726eD77cD4c335c8#code) | [Block 26,731,317](https://etherscan.io/tx/0x5618e2335ab27cdf49625a8e1eccef616c24b210434f52c1e0f1ab808455caa6) |
| `SealPoolMarginAdapter` | [`0x742715E0CACaf5F2e25DeB625950ecEb27e0Cc69`](https://etherscan.io/address/0x742715E0CACaf5F2e25DeB625950ecEb27e0Cc69#code) | [Block 26,731,319](https://etherscan.io/tx/0xda6babeeacd7ce0021b2f54ac4edb840ac74c9f7c1d301e57d183f6d8e3876c5) |
| `MarginLidoStaking` for `SealPoolMarginAdapter` | [`0x65F4BD95960Ed9496193A2b0512272d701ad6423`](https://etherscan.io/address/0x65F4BD95960Ed9496193A2b0512272d701ad6423#code) | [Block 26,731,319](https://etherscan.io/tx/0xda6babeeacd7ce0021b2f54ac4edb840ac74c9f7c1d301e57d183f6d8e3876c5) |
| `SealMarginAccount` for `SealPoolMarginAdapter` | [`0x1501eb9C7c063c01649531C53307B044cEb2a2B0`](https://etherscan.io/address/0x1501eb9C7c063c01649531C53307B044cEb2a2B0#code) | [Block 26,731,319](https://etherscan.io/tx/0xda6babeeacd7ce0021b2f54ac4edb840ac74c9f7c1d301e57d183f6d8e3876c5) |
| `SealMarginSponsor` | [`0x93ECa0F337C9C5184B932BA59358980Ba80330B0`](https://etherscan.io/address/0x93ECa0F337C9C5184B932BA59358980Ba80330B0#code) | [Block 26,731,322](https://etherscan.io/tx/0x0bc6356c7b99327b7ef60a7ad58944ad8397109557265141dcd405920e4807f9) |

### Base margin contracts

| Base margin contract | Address |
| --- | --- |
| `MarginFees` | [`0x54a0589bA18747CB517B400CeC5908615b1441B3`](https://basescan.org/address/0x54a0589bA18747CB517B400CeC5908615b1441B3#code) |
| `SealPublicMarginAdapter` | [`0x6DE85cD13e9CF700e60b324776Ee79785d3c738a`](https://basescan.org/address/0x6DE85cD13e9CF700e60b324776Ee79785d3c738a#code) |
| `SealMarginAccount` for `SealPublicMarginAdapter` | [`0xD63610c517680aA259d7dB6F67b1ba7e88c1D71C`](https://basescan.org/address/0xD63610c517680aA259d7dB6F67b1ba7e88c1D71C#code) |
| `SealPoolMarginAdapter` | [`0x857f12d61999bc6DB8981d6B3650835F3A42Ea43`](https://basescan.org/address/0x857f12d61999bc6DB8981d6B3650835F3A42Ea43#code) |
| `SealMarginAccount` for `SealPoolMarginAdapter` | [`0xA497FE3D5B152Bdc319146F7726eD77cD4c335c8`](https://basescan.org/address/0xA497FE3D5B152Bdc319146F7726eD77cD4c335c8#code) |
| `SealMarginSponsor` | [`0x742715E0CACaf5F2e25DeB625950ecEb27e0Cc69`](https://basescan.org/address/0x742715E0CACaf5F2e25DeB625950ecEb27e0Cc69#code) |
