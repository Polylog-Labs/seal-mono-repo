<div align="center">

<img src="apps/web/public/illustrations/seal-privacy.webp" alt="A hooded seal in sunglasses floating in a pool and holding a USDC coin" width="220">

# SEAL

**A privacy layer for Ethereum with hash-based proofs and hybrid encryption.**<br>
Trade, pay and earn from a private balance.

[App](https://app.sealpool.app) · [Sandbox](https://app.sealpool.app/sandbox?network=ethereum) · [Docs](https://docs.sealpool.app) · [Whitepaper](docs/public/whitepaper.pdf) · [Security](SECURITY.md)

</div>

SEAL holds tokens in separate pools on Ethereum and Base. Your wallet tracks your share of each pool as private notes. You can pay another person, trade with a market maker inside SEAL or use a decentralized exchange on Ethereum.

> [!NOTE]
>
> **The [Ethereum and Base contracts](docs/protocol/DEPLOYMENTS.md#mainnet) are deployed.** The multisigs registered [12 positions on Ethereum](https://etherscan.io/tx/0x176a13bee277fa922145b218039c5690e500cacc85717223b53e63e8fd809fe8) and [7 on Base](https://basescan.org/tx/0x3926214ec5db52f9fd1318ef5fa19275165f49661b0d79346a8ac912e2ba720a). Margin contracts are deployed on Base only.
>
> The [hosted wallet](https://app.sealpool.app) uses Sepolia test tokens. The [sandbox](https://app.sealpool.app/sandbox?network=ethereum) uses simulated balances. Never send funds directly to a pool contract. Formal verification is ongoing.

## What you can do

| | How it works | What the chain shows |
|---|---|---|
| **[Private payments](docs/guides/SEND.md)** | Send any listed token to another SEAL account or by payment link. A reclaimable payment can be taken back after seven days if it goes unclaimed. | The submitter (often a relayer), timing, commitments and nullifiers. The recipient, asset and amount stay private. |
| **[Private quotes (RFQ)](docs/guides/SWAP.md#private-quotes)** | Makers you ask see the pair and size. The selected maker also sees which notes you spend. Both sides settle together. | The settlement hides the assets, amounts and parties. |
| **[Limit orders](docs/guides/SWAP.md)** | Set your price and expiry. Any solver can fill the order at that price or better. | The order terms and fill. The proof hides which notes funded the order. |
| **[Market orders](docs/guides/SWAP.md)** | The price falls in a Dutch auction until a solver fills it, never below your slippage limit. | The order terms and fill. The proof hides which notes funded the order. |
| **[Lending yield](docs/guides/EARN.md)** | Keep a token idle in the pool or supply it to Aave V3 and earn while it stays in your private balance. | The pool's total position. Your share stays private. |

The wallet authorizes market and limit orders (**zkIntents**) with a proof. Solvers can fill them using public liquidity such as Uniswap and Curve. Cancelling an order onchain reveals the cancelling wallet.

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
        D["<b>Uniswap, Curve</b><br/>public trade,<br/>private inputs"]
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

Payments, withdrawals and trades use the same spending circuit. Deposits, withdrawals and fills against public liquidity are visible onchain. Amounts, timing and service metadata can still link activity. [What stays private](docs/guides/PRIVACY.md) · [Architecture](docs/protocol/ARCHITECTURE.md)

## Post-quantum design

- **Hash-based proofs.** SEAL uses Plonky3 STARKs with Keccak-256 and Poseidon1. The proofs require no trusted setup. The [direct proof estimate](docs/hash-based/SOUNDNESS.md) of about 105 bits assumes a classical adversary. There is no quantified quantum bound for these parameters.
- **Hybrid encryption.** X-Wing combines ML-KEM-768 and X25519 to protect payment messages. Message confidentiality alone does not establish recipient anonymity.
- **Offchain delivery.** The chain records a memo hash and a recovery hint. Encrypted note openings travel offchain.

Ethereum accounts and signed authorizations for sponsored deposits still use ECDSA. Formal work on proof soundness and on what the full transcript reveals is ongoing. [Assumptions and limits](docs/guides/POST_QUANTUM.md)

## Permissionless by design

- **You hold the keys.** Your wallet proves you can spend your notes. Anyone with a payment link can claim that payment.
- **No gatekeeper.** The pool has fixed verifiers and no pause switch, and screens no one at the protocol level.
- **No operator needed to exit.** With your recovery words, a current [account backup](docs/guides/RECOVERY.md), a local prover, an Ethereum connection and gas, you can withdraw directly if SEAL's site and services disappear.
- **No protocol fee** on deposits, withdrawals, transfers, RFQ trades or yield. Market and limit orders can incur a protocol fee. Network gas, relayer fees and maker spreads may also apply. [Fees](docs/guides/FEES.md)

Token issuers and Aave keep their own powers over the assets they control. [Risks](docs/guides/RISKS_SECURITY.md)

## Switch wallet networks

With [Node.js](config/node-version) and just 1.59.0 installed, run these commands from the repository root.

```sh
just install
just wallet-networks
```

Open `http://127.0.0.1:4173/`. Use the network button at the top of the welcome screen or in the wallet header. The web, [iOS and macOS release builds](apps/native/README.md#switch-wallet-networks) start on **Sepolia** and remember your last selection. **Ethereum** and **Base** use real assets. Sepolia uses test tokens. The sandbox uses demo balances.

Each network has its own pool state, balances and activity. Switching networks moves no funds. The web wallet also accepts `/?network=ethereum`, `/?network=base` and `/?network=sepolia`. The combined build verifies both mainnets before it starts. It requires no deployer key.

## Run the Sepolia wallet locally

Install just 1.59.0 and the [pinned Node.js version](config/node-version). From the repository root, build and serve the Sepolia deployment pinned in this checkout.

```sh
just install
just build-testnet
VITE_CONFIG_URL=/testnet-config.json npx --no-install vite preview apps/web --host 127.0.0.1 --port 4173 --strictPort
```

Open `http://127.0.0.1:4173/`. To restart, run the last command again. Keep the same URL and browser profile. The wallet saves accounts and notes encrypted in the browser’s IndexedDB, which survives restarting or rebuilding the UI. Use your device password to unlock after closing the wallet. Keep a recovery file and a current encrypted account backup in case the browser's site data is cleared.

To move between `app.sealpool.app` and localhost, choose **Restore with recovery words** and open your recovery file. SEAL looks for encrypted backups using those words. For a manual transfer, download the encrypted account file from **Settings → Account and backup** on the original wallet and add it during restore. Each URL keeps its own browser copy. Select the same network and pool to access the same funds. [Backup and recovery](docs/guides/RECOVERY.md)

To check a new Sepolia deployment without signing, run `make preflight-sepolia`. See [Deploy with Make](docs/operations/SEPOLIA_SANDBOX.md#deploy-with-make) for the testnet signer, `make deploy-sepolia` and how to resume.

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
