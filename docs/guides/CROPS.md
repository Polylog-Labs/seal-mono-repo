# CROPS & Walk-away Test

SEAL is built to be as **CROPS**-aligned as we can make it, and to pass the walk-away test: your
funds must stay yours if the people who built it disappear. This page says what holds today and what
is still open.

## What CROPS means

CROPS is the Ethereum Foundation's name for four properties that it treats as one requirement:
**C**ensorship resistance, **O**pen source and free (as in freedom), **P**rivacy and **S**ecurity
([EF mandate](https://ethereum.org/foundation/mandate/)). Wherever a path goes through an
intermediary, there must also be a path without one.

The **walk-away test** asks whether an application keeps working, without forced migrations, if its
team and its servers vanish ([Trustless Manifesto](https://trustlessness.eth.limo/general/2025/11/11/the-trustless-manifesto.html)).

## Censorship resistance

- **Anyone can fill your orders.** There is no list of approved solvers and no bond or KYC. The
  contracts check every fill against your own terms. See [zkIntents](ZKINTENTS.md).
- **Most actions have a path without a relayer.** Deposits, transfers, withdrawals, conversions
  and order cancellation can all be sent from your own wallet, which pays the gas and
  becomes public as the sender. Swaps and limit orders need an order hub, and private quotes need a
  relayer's maker directory. Anyone can run a relayer with `make run`.
- **Any relayer, any site.** You can point the app at another relayer under Settings → Advanced. A
  relayer answers requests from any website, so mirrors and alternative frontends work too.
- **Private cancel on every network.** A relayer can cancel an order for you without learning who
  you are, and you can always cancel from your wallet.
- **Permissionless contracts.** A frontend can opt into [screening funding addresses](DEPOSIT.md#deposit-address-screening). Frontends and relayers each default to screening off. The pool contracts have no address list or pause switch. An Aave withdrawal depends on available liquidity. An [AML statement](STATEMENTS.md#screening) records any checks the frontend completed.
- **Relayers can serve the app.** A relayer started with `make run` also serves the app over Tor and
  IPFS by default, so it can stay reachable without our website. It needs a site to serve: the
  published release, or a copy its operator built with `make site`. No release is published yet, and
  an operator can turn this off.

## Open source

- See `LICENSES.md` for the license of each package and its third-party notices.
- The repository is private during the testnet and opens ahead of mainnet. From then on, anyone can
  rebuild the app and compare it with the published release.

## Privacy

- **Private by default.** Balances, transfers and who placed an order stay private. Deposits and
  withdrawals are public, because they move tokens in and out of the pool.
- **Proofs are made on your device.** Spending keys stay on your device. A selected relayer
  sees the submitted action. A hosted market maker receives the requested trade details.
- **Payment messages stay off chain.** A transfer's encrypted message is delivered through
  relayers. The chain records the memo hash. A relayer can keep a copy of the ciphertext.
  If a future quantum computer breaks X25519, the memo still relies on ML-KEM-768 and the
  [other encryption assumptions](POST_QUANTUM.md). A sender can take back an unclaimed
  **reclaimable** payment after 7 days.
- **No analytics in the app.** The app loads no analytics. Portfolio prices come from the chain
  through your own RPC by default, on every copy of the app; under Settings you can choose Binance
  instead for speed, which lets Binance and SEAL's price feed see your IP address.
- **Services still see traffic.** The RPC sees what the app reads, including your connected
  wallet's address, the positions it asks about and the amounts you ask it to quote. Your private
  share counts and balances are worked out on your device
  ([what your RPC sees](PRIVACY.md#what-your-rpc-sees)). A relayer sees what you send it, when, and
  your IP address. The site that serves the app sees your IP address and answers its gas and rate
  requests. Tor Browser hides your IP address from all of them.
- **Backups are end-to-end encrypted.** Automatic backups are encrypted with a key from your 24
  recovery words. Relayers store them but cannot read them. See [Backup](BACKUP.md).

## Security

- **No upgrade keys.** The contracts cannot be replaced or changed after deployment.
- **No pause.** No one, including the pool manager, can stop fills, cancellations, transfers or
  withdrawals.
- **A narrow pool manager.** The pool manager can list new assets, and set the swap fee,
  capped at 0.25%. It starts at 0%, and any increase
  waits 14 days. There is no deposit,
  withdrawal, conversion or yield fee, and no way to add one. The pool manager cannot touch user funds.
- **No trusted setup.** Proofs are hash-based STARKs. Anyone can rebuild the verifier keys from the public circuits and parameters, and there is no secret from a setup ceremony that could let someone forge proofs.

## The walk-away test

If the team and its servers disappeared:

| What you need        | Without the team                                                                                                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Your funds           | The contracts have no owner who can freeze, pause or upgrade them.                                                                                                                                                                         |
| The app              | A relayer can serve it over Tor and IPFS. No release is published yet. The source opens before mainnet; then anyone can rebuild it.                                                                                                        |
| Submitting actions   | Your own wallet can send every action except orders and private quotes, which need a relayer. Anyone can run one ([guide](../operations/SIMPLE_RELAYER.md)); on mainnet it also needs its own configuration, price feeds and a funded key. |
| Order fills          | Anyone can run a solver; the solver contract has no operator.                                                                                                                                                                              |
| Your account         | Your 24 recovery words. Encrypted backups on relayers and account files open with them.                                                                                                                                                    |
| Reading the chain    | Any Ethereum RPC. To restore from your words alone, without your account file or a relayer, use one that keeps the full event history since SEAL launched.                                                                                 |
| Payments sent to you | Any relayer's memo store, or the sender's payment file. A reclaimable payment nobody claims can be taken back by its sender after 7 days.                                                                                                  |
| Leaving              | The `seal` command-line wallet rebuilds your account from your words and the chain and withdraws the available funds (below).                                                                                                              |

### Leave without the app

With the repository, an RPC URL, your 24 words and an Ethereum key with ETH for gas, the `seal`
command-line wallet rebuilds your account from the chain and withdraws the available funds.

```sh
seal account import --words        # reads the 24 words from standard input
seal exit --to ADDRESS --dry-run   # shows what would be withdrawn
seal exit --to ADDRESS             # withdraws the available funds to ADDRESS
```

`--words-file FILE` reads the app's recovery file, or a text file, instead of standard input.
`seal account import ACCOUNT.json` then merges the app's account file, opened with the words: it is the same file `seal account export` writes.
`seal exit` combines your notes and withdraws the shares each position can pay, then claims the payments you received and withdraws them. If a market is paused or short of liquidity, the exit goes on with the other positions and lists what it left under `remaining`, each with the reason: repeat the command when liquidity returns. A balance worth less than one base unit of the token stays in your account and can be redeemed together with more shares later, and a received payment in ETH worth less than the gas to claim it stays until claiming it is worth the gas. Your own key pays the gas, so its address becomes public as the sender.

The prover is built into the command-line wallet, so no proof files need to be downloaded.

Limits:

- **Payments others sent you.** The words and the chain alone do not rebuild them. They come from
  their delivery envelopes, your relayer backup or your account file, so import the account file
  (`seal account import ACCOUNT.json`).
- **Notes the command-line wallet or a maker received in private quotes.** Keep that wallet's database
  or its `account export`: the words alone do not find them.
- **Open orders and live quotes.** Their notes stay reserved until you cancel the order or the
  quote's deadline passes. Then run `exit` again.
- **Payment links you sent that nobody claimed.** Reclaim them in the app.

The repository is private during the testnet and opens before mainnet. Details are in
[`seal-cli/README.md`](../../seal-cli/README.md), under "Leave without the app".

## Where we are still working

CROPS is a direction, not a finish line. These are still open:

- **Open source.** The repository opens before mainnet.
- **Independent relayers.** One relayer is the default. Operators can already [connect their order
  books](../operations/SIMPLE_RELAYER.md#connect-independent-order-hubs) and fill each other's
  public intents. New operators still need a reachable peer address, and a wallet needs at least
  one reachable hub. A reward for the originating relayer is still a proposal.
- **Published mirror addresses.** The Tor address, the IPFS release and an ENS name for it.
- **Reproducible prover builds** on any machine.
- **Verified reads**, so a dishonest RPC cannot fake what the app shows.
- **Formal verification.** It is in progress and continues after launch; no funds property is proven
  end to end yet.

See also [how SEAL compares](COMPARE.md) and the [post-quantum plan](POST_QUANTUM.md).
