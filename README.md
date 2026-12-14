<div align="center">

<img src="apps/web/public/illustrations/seal-privacy.webp" alt="A hooded seal in sunglasses floating in a pool and holding a USDC coin" width="220">

# SEAL

**A post-quantum secure privacy layer for Ethereum.**<br>
Trade, pay and earn from a private balance.

[App](https://app.sealpool.app) · [Sandbox](https://app.sealpool.app/sandbox?network=ethereum) · [Docs](https://docs.sealpool.app) · [Whitepaper](docs/public/whitepaper.pdf) · [Security](SECURITY.md)

</div>

SEAL is a shielded pool protocol for the EVM that acts as a private exchange and DeFi adapter. Users hold balances as private notes. Notes can be traded with market makers inside the pool or used to execute trades against existing decentralized exchanges on Ethereum. They can also be sent in private peer-to-peer payments.

> [!NOTE]
> SEAL runs on the Sepolia testnet. Mainnet is not deployed, and formal verification is ongoing. Try the [sandbox](https://app.sealpool.app/sandbox?network=ethereum) with simulated balances, or [get started on Sepolia](docs/guides/GETTING_STARTED.md).

## What you can do

| | How it works | What the chain shows |
|---|---|---|
| **[Private payments](docs/guides/SEND.md)** | Send any listed token to another SEAL account or by payment link. A reclaimable payment can be taken back after seven days if it goes unclaimed. | That a payment happened and who submitted it, which can be a relayer. Not the recipient, asset or amount. |
| **[Private quotes (RFQ)](docs/guides/SWAP.md#private-quotes)** | Ask market makers for a firm quote. Both sides settle atomically inside the pool, like a dark pool. | That a trade settled. Not the assets or amounts, which only the makers you ask see. |
| **[Limit orders](docs/guides/SWAP.md)** | Set your price and expiry. Any solver can fill the order at that price or better. | The order and its fill. Not whose trade it was. |
| **[Market orders](docs/guides/SWAP.md)** | The price falls in a Dutch auction until a solver fills it, never below your slippage limit. | The order and its fill. Not whose trade it was. |
| **[Lending yield](docs/guides/EARN.md)** | Keep a token idle in the pool or supply it to Aave V3 and earn while it stays in your private balance. | The pool's total position. Not your share of it. |

Market and limit orders are **zkIntents**: orders authorized by a zero-knowledge proof instead of a signature. They reach public liquidity such as Uniswap and Curve, and the proof reveals no link between the order and the trader's funding wallet.

## How it works

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 400}}}%%
flowchart LR
    subgraph from["PUBLIC"]
        W["Wallet"]
    end
    subgraph pool["PRIVATE · SEAL pool"]
        P["<b>Your private balance</b><br/><br/>Pay another user<br/>RFQ with a market maker<br/>Earn Aave yield<br/><br/>Market and limit orders"]
    end
    subgraph to["PUBLIC"]
        A["Any address"]
        D["<b>Uniswap, Curve</b><br/>trade is public,<br/>trader is hidden"]
    end
    W -->|deposit| P
    P -->|withdraw| A
    P <-->|filled by solvers| D
    %% Empty space on the right for GitHub's zoom buttons
    D ~~~ X[" "]
    style X fill:none,stroke:none,opacity:0
```

1. **Deposit** a supported token. The pool records a hash commitment to your new note.
2. **Spend** notes with a zero-knowledge proof made on your own device. The proof shows that you own the notes and that value is conserved, without revealing which notes you spent.
3. **Withdraw** to any address, through a relayer that pays the gas or directly from your own wallet.

Payments, withdrawals and trades all use one circuit, so they share one anonymity set. Deposits, withdrawals and fills against public liquidity are visible onchain, and their amounts and timing can still link activity. [What stays private](docs/guides/PRIVACY.md) · [Architecture](docs/protocol/ARCHITECTURE.md)

## Post-quantum secure

Many privacy protocols rest on elliptic curves, which a large quantum computer would break. An attacker could then forge proofs, or decrypt activity recorded years earlier. SEAL is built against both.

- **Hash-based proofs.** SEAL's proofs are Plonky3 STARKs, with no elliptic curves, pairings or trusted setup. Their soundness and zero knowledge rest on Keccak-256 and Poseidon1.
- **Hybrid encryption.** Payment messages are sealed with X-Wing, a hybrid of ML-KEM-768 and X25519. The contents stay sealed unless both are broken.
- **No note ciphertext onchain.** Note openings travel offchain, so the chain holds no archive of encrypted payments to break later.

The published soundness bound, about 2<sup>-105</sup> for direct proofs, is classical. Hash-based STARKs are expected to remain sound against quantum adversaries, but no quantum bound has been computed for these parameters. Ethereum accounts and the public-wallet signatures used for sponsored deposits still rely on ECDSA. [Assumptions and limits](docs/guides/POST_QUANTUM.md)

## Permissionless by design

- **You hold the keys.** Only the holder of a note's spending key can spend it.
- **No gatekeeper.** The pool has fixed verifiers and no pause switch, and screens no one at the protocol level.
- **No operator needed to exit.** You can withdraw directly onchain if SEAL's site and services disappear. Keep your [recovery material](docs/guides/RECOVERY.md) safe.
- **No protocol fee** on deposits, withdrawals, transfers, RFQ trades or yield. Network gas, relayer fees and maker spreads still apply. [Fees](docs/guides/FEES.md)

Token issuers and Aave keep their own powers over the assets they control. [Risks](docs/guides/RISKS_SECURITY.md)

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
