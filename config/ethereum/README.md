# Ethereum deployment records

[SealPool on Ethereum](https://etherscan.io/address/0x98F828439CeFe5c808a388300Cbd5a07d35Aa8C3#code) was deployed at block 26,729,184 on chain 1. The [manager Safe registered twelve positions](https://etherscan.io/tx/0x176a13bee277fa922145b218039c5690e500cacc85717223b53e63e8fd809fe8). The wallet record includes the [Ethereum margin contracts](../../docs/protocol/DEPLOYMENTS.md#ethereum-margin-contracts) starting at block 26,731,315. [Base](../base/README.md) uses the same pool address on a different chain.

The Ethereum wallet uses [vercel.ethereum.json](../../apps/web/vercel.ethereum.json) for hosting. The default hosted build stays on Sepolia.

Keep the public chain-1 records for one deployment together. The wallet and relayer use `mainnet-config.json` and `relayer-pins.json`. The wallet also verifies `deployment-receipts.json`. Keep private journals and fork records outside this directory.

Follow the [deployment guide](../../docs/operations/MAINNET_RELEASE.md#finalize-and-publish) to finalize and verify the records. Run `just build-mainnet` against the finalized deployment before publishing. For a local run, use the [fork manifest](../../docs/operations/MAINNET_REHEARSALS.md#record-one-unsigned-ethereum-fork-manifest).
