# Local testing

## Ethereum mainnet fork

Run from the repository root on `dev`. Use the Node version in [config/node-version](config/node-version), Just 1.59.0, Foundry 1.5.1, Rust 1.94.1 via rustup, and local PostgreSQL binaries. The launcher starts its own PostgreSQL cluster.

On macOS, put the pinned Foundry ahead of older Cargo-installed binaries. If the Xcode license blocks `cc` or `make`, point this shell at the installed Command Line Tools.

```sh
export PATH="$HOME/.foundry/bin:$PATH"
export DEVELOPER_DIR=/Library/Developer/CommandLineTools
```

```sh
just install
just dev-fork --rpc-port 8545 --port 5173 --maker live
```

Wait for **Ethereum mainnet fork ready**, then open <http://127.0.0.1:5173>. Choose **Devnet fork**. For an injected wallet, add Anvil at `http://127.0.0.1:8545` with chain ID `31337` and import one of the printed Anvil test keys for accounts 1–3. Those accounts already hold fork ETH and tokens. Deposit into Shield to create a private balance. Use the public test keys only on the fork.

The launcher deploys a fresh hash-based pool, starts the relayer and solver, and funds a fresh relayer executor with fork ETH. The live RFQ maker uses funded Anvil account 4 and deposits its own inventory. Use `--maker off` for a quicker start when testing flows outside Private quotes. Use an archive URL in `ETHEREUM_MAINNET_RPC` if the default upstream is slow or rate-limited. Keep any RPC credential in your shell or private environment file.

- Vite defaults to port `5173` and picks a free port if it is busy. Anvil picks a free port unless you pass `--rpc-port`. An explicitly requested RPC port must be free.
- The relayer picks a free loopback port. The launcher supplies the matching pool, HTTP relayer URL and public submission key to Vite. Use the printed URLs or read them from `.local/position-fork/stack.json`.
- Use Vite for the UI. The site mirror, HTTPS proxy, VPS and Sepolia keys are unnecessary for the fork.

Check the addresses the launcher actually picked.

```sh
jq '{webUrl, rpcUrl, relayerUrl, chainId, pool}' .local/position-fork/stack.json
curl -fsS "$(jq -r '.relayerUrl' .local/position-fork/stack.json)/relay/info" |
  jq '{chainId, pool, executor: (.executor // .relayer)}'
```

To run the browser suite against the running stack, use a second terminal. Include `rfq.spec.ts` with `--maker live`.

```sh
npm exec -- playwright install chromium
npm exec -- playwright test -c apps/web/playwright.fork.config.ts hash-based-core.spec.ts
```

Ctrl-C stops the stack. Each start deploys a fresh pool and resets its local state. `just dev-fork-clean` also deletes the fork cache under `.local/position-fork/`.

## Sepolia when you need the public testnet

For shared RFQ testing, use the funded VPS executor `0x4edc…5a56` through its HTTPS service. Keep its existing private environment and key on the VPS. Once `dev` is merged into `main`, updating the VPS takes three steps: stop the old process, run `git pull`, and run `make run`. Nothing else is needed.

The first `make run` sees that the private environment still holds the previous release's fee key, which this release cannot read. It then resets the relayer once, without asking: it drops the relayer's account and note data, writes new submission and fee keys, and keeps the executor with its nonce and daily spending. Then it starts on the pool in [the checked-in Sepolia config](config/sepolia/testnet-config.json). The previous `.env`, configuration, journal, fee ledger and hosted maker wallet are moved or copied to a `reset-backup-*` directory beside the journal: in the directory of `SEAL_JOURNAL_PATH`, which is under `.local/testnet-v1/relayer/` in a checkout set up with `make init`. The output names that directory. Later runs of `make run` start without a reset. If the reset refuses, for example because the old process still runs or a signed transaction is not final yet, nothing changes. Fix the reason and run `make run` again. See [Upgrading a Sepolia relayer](intent-service-rs/SETUP.md#upgrading-a-sepolia-relayer).

Before testing, compare the pool and chain in `/relay/info` to the checkout. The old `0x324f…725d` pool and dev's `0xa204…2387` pool are different deployments. After the upgrade, the VPS maker waits for inventory until its executor holds the new deployment's test USDC and USDT. Check `/relay/health` for `maker.state == "quoting"`. A local executor with only test ETH can pay gas and needs the selected deployment's test USDC and USDT to seed the maker. The maker deposits that inventory before it quotes.

```sh
jq '{chainId, pool}' config/sepolia/testnet-config.json
curl -fsS https://intent.sealpool.app/relay/info | jq '{chainId, pool, executor: (.executor // .relayer)}'
curl -fsS https://intent.sealpool.app/relay/health | jq '.maker.state'
```

For a **local Sepolia relayer**, use its own funded executor and private environment from the [Sepolia runbook](docs/operations/SEPOLIA_SANDBOX.md). Use `SEAL_BIND=127.0.0.1:8789` and `SEAL_RELAYER_ORIGIN=https://127.0.0.1:29150` in the private environment for the example below. Run `SEAL_MIRROR=0 make run INTENT_ENV_FILE=/path/to/private.env` to skip the site, Tor and IPFS. Serve the app and the relayer API on one trusted HTTPS origin. Make a local copy of the frontend config and point it at that origin. Keep key discovery enabled so the browser picks up the local relayer's public submission key.

```sh
mkdir -p .local/sepolia-web
jq '.relayerUrl = "https://127.0.0.1:29150" |
    .relayerDiscoverKey = true | del(.relayerSubmissionKey, .relayers)' \
  config/sepolia/testnet-config.json > .local/sepolia-web/testnet-config.json
SEAL_TESTNET_RUN="$PWD/.local/sepolia-web" just build-testnet
SEAL_TESTNET_RUN="$PWD/.local/sepolia-web" VITE_CONFIG_URL=/testnet-config.json \
  npm exec -- vite preview apps/web --host 127.0.0.1 --port 4173 --strictPort
```

For example, use this [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy). Save it under `.local/`, run `caddy run --config .local/Caddyfile`, and trust the local certificate in the test browser.

```caddyfile
{
    auto_https disable_redirects
}
https://127.0.0.1:29150 {
    bind 127.0.0.1
    tls internal
    @relayer path /healthz /relay/* /memos/* /history/* /archive/* /backup/*
    reverse_proxy @relayer 127.0.0.1:8789
    reverse_proxy 127.0.0.1:4173
}
```

Open <https://127.0.0.1:29150> and check its `/relay/info` against the Sepolia config. Use the catalog copy for this setup. `VITE_SEAL_RELAYER` requires a matching HTTPS binding and rejects conflicts with the catalog's configured endpoint.
