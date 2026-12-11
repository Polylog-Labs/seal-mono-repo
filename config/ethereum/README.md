# Ethereum deployment records

The release owner reviews and commits the chain-1 run here. The wallet and relayer both read `mainnet-config.json` and `relayer-pins.json`. The wallet build also reads `deployment-receipts.json`. The three records must identify the same pool and chain. Runtime pins are Keccak-256 hashes of the deployed bytecode.

Run `just build-mainnet` to verify the named Ethereum contracts at latest and build the wallet. A fresh relayer starts in simulation mode with `SEAL_DEPLOYMENT_RUN="$PWD/config/ethereum" make init`. It records the selected directory in its private environment for subsequent starts. Review the signing policy separately.

The first Ethereum deployment still needs its receipts, manager Safe, launch positions, public RPC, relayer endpoint and matching runtime pins.
