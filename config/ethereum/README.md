# Ethereum deployment records

The release owner reviews and commits the chain-1 run here. The wallet and relayer both read `mainnet-config.json` and `relayer-pins.json`. The wallet build also reads `deployment-receipts.json`. The three records must identify the same pool and chain. Runtime pins are Keccak-256 hashes of the deployed bytecode.

Run `just build-mainnet` to verify the named Ethereum contracts at latest and build the wallet. The build checks the assets, decimals and modes in the wallet catalog and deployment receipts against the Ethereum profile. At one recent block it checks the pool manager, WETH, Aave pool, registration of every launch position and the reviewed intent fill fee. A fresh relayer starts in simulation mode with `SEAL_DEPLOYMENT_RUN="$PWD/config/ethereum" make init`. It records the selected directory in its private environment for subsequent starts. Review the signing policy separately.

The first Ethereum deployment still needs its receipts, manager Safe, launch positions, public RPC, relayer endpoint and matching runtime pins.

For a local rehearsal, finalize the chain-ID-1 Anvil run with its loopback relayer URL. Run `just build-web --target mainnet --rehearsal /absolute/run`. This verifies the fork identity, source block, receipts and current code, then bundles the local wallet. For a candidate, [record the unsigned fork manifest](../../docs/operations/MAINNET_RELEASE.md#record-one-unsigned-ethereum-fork-manifest) from the deployment commit. The public mainnet build requires a live deployment record. The fresh relayer accepts the rehearsal catalog only on its exact loopback endpoint and checks the fork block before starting.
