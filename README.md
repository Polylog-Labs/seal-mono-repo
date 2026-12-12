# SEAL Pool

SEAL is an Ethereum wallet and protocol for holding, sending and trading tokens privately. Deposit a supported token to receive a private balance. Deposits and withdrawals are visible onchain. Inside the pool, payments move between private notes.

- **Hold or earn.** Each listed token has an idle position, an Aave V3 lending position, or both. Lending yield accrues to depositors. [Vault guide](docs/guides/EARN.md)
- **Send payments.** Send a final payment to another SEAL account, or send a reclaimable payment you can take back after seven days if it goes unclaimed. [Payment guide](docs/guides/SEND.md)
- **Trade.** Use a market or limit order that any solver can fill, or request a private quote from a maker. Makers you contact see the pair and size. Both sides of an accepted quote settle together, and the chain hides the traded assets and amounts. [Trading guide](docs/guides/SWAP.md)

Try the [wallet sandbox](https://app.sealpool.app/sandbox?network=ethereum) with simulated balances, or follow the [getting started guide](docs/guides/GETTING_STARTED.md) for Sepolia.

## Run the Sepolia wallet locally

Install just 1.59.0 and the [pinned Node.js version](config/node-version). From the repository root, build and serve the Sepolia deployment pinned in this checkout.

```sh
just install
just build-testnet
VITE_CONFIG_URL=/testnet-config.json npx --no-install vite preview apps/web --host 127.0.0.1 --port 4173 --strictPort
```

Open `http://127.0.0.1:4173/`. To restart, run the last command again. Keep the same URL and browser profile. The wallet saves accounts and notes encrypted in the browser’s IndexedDB, which survives restarting or rebuilding the UI. Use your device password to unlock after closing the wallet. Keep a recovery file and a current encrypted account backup in case the browser's site data is cleared.

To move between `app.sealpool.app` and localhost, choose **Restore with recovery words** and open your recovery file. SEAL looks for encrypted backups using those words. For a manual transfer, download the encrypted account file from **Settings → Account and backup** on the original wallet and add it during restore. Each URL keeps its own browser copy. Select the same network and pool to access the same funds. [Backup and recovery](docs/guides/RECOVERY.md)

## Run a service or build an integration

Run `make init` followed by `make run` to start a relayer. A relayer can host a quote maker: set `SEAL_MAKER_CONFIG` to its configuration before `make run`. [Relayer setup](docs/operations/SIMPLE_RELAYER.md) · [Maker setup](docs/guides/MAKER.md) · [SDK and integration guide](docs/INTEGRATION.md)

Run `just ci` for the TypeScript checks or `just test` for the wider test suite. The security specification records which custody properties have been checked and what remains open. [Protocol specification](SPEC.md) · [Security and verification coverage](SECURITY.md) · [Component licenses](LICENSES.md)

## Repository map

| Path | Contents |
|---|---|
| [`apps/`](apps/) | Wallet, landing page and shared UI code |
| [`seal-pool/packages/`](seal-pool/packages/) | SDK, Solidity contracts, circuits and prover |
| [`intent-service-rs/`](intent-service-rs/) and [`seal-cli/`](seal-cli/) | Relayer, maker and recovery CLI |
| [`formal-verification/`](formal-verification/) | Lean proofs and correspondence checks |
| [`config/`](config/) and [`releases/`](releases/) | Deployment configuration, proof artifacts and qualification evidence |
| [`docs/`](docs/) and [`scripts/`](scripts/) | User and operator documentation, build and release tooling |

[Contributor workflow and local checks](CONTRIBUTING.md) · [Release artifact requirements](docs/operations/ARTIFACTS.md)
