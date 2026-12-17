# Ethereum deployment records

Keep the public chain-1 records for one deployment together. The wallet and relayer use `mainnet-config.json` and `relayer-pins.json`. The wallet also verifies `deployment-receipts.json`. Keep private journals and fork records outside this directory.

Follow the [deployment guide](../../docs/operations/MAINNET_RELEASE.md#resumable-ethereum-deployment) to finalize and verify the records. Run `just build-mainnet` against the finalized deployment before publishing. For a local run, use the [fork manifest](../../docs/operations/MAINNET_RELEASE.md#record-one-unsigned-ethereum-fork-manifest).
