# Base deployment records

[SealPool on Base](https://basescan.org/address/0x98F828439CeFe5c808a388300Cbd5a07d35Aa8C3#code) was deployed at block 76,364,264 on chain 8453. The [manager Safe registered seven positions](https://basescan.org/tx/0x3926214ec5db52f9fd1318ef5fa19275165f49661b0d79346a8ac912e2ba720a). The wallet record also includes the Base margin adapters. Ethereum uses the same pool address with a [separate configuration](../ethereum/README.md).

Run `just build-web --target mainnet --network base` from the repository root to verify the deployment and build the Base wallet locally. The corresponding hosting configuration is [vercel.base.json](../../apps/web/vercel.base.json). The default hosted build stays on Sepolia.

Keep the wallet configuration, deployment receipts and relayer pins together. Keep signing journals private. See the [deployment guide](../../scripts/deploy/README.md#verify-and-activate).
