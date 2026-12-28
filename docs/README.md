# What is SEAL?

SEAL is a private onchain account for Ethereum and Base. You deposit tokens into a shared shielded pool and
hold them there as private notes. From that balance you can earn yield, pay other SEAL users, and trade
against Ethereum's public liquidity or with makers inside the pool.
Observers can see what enters and leaves the pool, but not your balance, who you pay, or which
deposit funds what you do.

SEAL is self-custodial and permissionless. Your 24 recovery words hold every key. The contracts have
no upgrade keys, pause switch or deposit allowlist. Frontends and relayers can independently opt into screening funding addresses. Both default to off. Once funds are in the pool, private spending requires no operator approval.

Read the white paper, [SEAL: A Permissionless Shielded Pool for Confidential Trading and DeFi on Ethereum](public/whitepaper.pdf) (PDF).
Section 9 describes the hosted frontend at the time of submission. For the current opt-in screening policy, see the [deposit guide](guides/DEPOSIT.md).

> [!NOTE]
>
> **The [Ethereum and Base contracts](protocol/DEPLOYMENTS.md#mainnet) are deployed.**
> The pools have 12 registered positions on Ethereum and 7 on Base. Both networks have margin contracts.
> The hosted wallet uses Sepolia test tokens. The [sandbox](https://app.sealpool.app/sandbox?network=ethereum)
> uses demonstration balances and local proofs without submitting transactions.

Using a wallet agent? [SEAL for agents](guides/AGENT_CLI.md) has a link to copy,
CLI examples and the checks to make before approving a transfer.

## Private by default

Inside the pool, everything is private by default. Entering and leaving are public, because they
move tokens in and out of a public contract.

| Private                                                      | Public                                                                    |
| ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Your balance in each asset, and your history inside the pool | A deposit's wallet, token, amount and time                                |
| Who you pay, and the asset and amount of a private payment   | A withdrawal's destination, token, amount and time                        |
| Which of your notes, and which deposit, funds an action      | A swap's public fill: the pair, amounts and solver, but not who placed it |
| A private quote's assets, amounts and both parties, onchain  | That a private quote settled, and when                                    |

Privacy has limits. Timing, distinctive amounts and rare assets can help an observer link a deposit
to a withdrawal, and the services you connect to see your IP address unless you use Tor. Read
[Privacy](guides/PRIVACY.md) before relying on it.

## Built on Zcash's principles

Zcash showed that a public blockchain can carry private money. Its shielded pool holds value in
notes: the chain records a commitment to each note and, when a note is spent, a nullifier that stops
it being spent twice without revealing which note it was. The owner alone decides who may see their
history, by sharing a viewing key ([Zcash protocol specification](https://zips.z.cash/protocol/protocol.pdf)).

SEAL is built on the same principles, and brings them to Ethereum:

- **Financial privacy is a right.** People should be able to pay someone without exposing their
  account history to that person or to anyone else. Privacy is not a privilege granted to the
  approved.
- **Shielded notes.** SEAL follows the Zcash shielded-note model: commitments in a Merkle tree,
  nullifiers on spend, and zero-knowledge proofs that reveal nothing else. See
  [How SEAL Works](guides/HOW_IT_WORKS.md).
- **Disclosure is the owner's choice.** On Zcash you choose whether to share a viewing key. In SEAL
  you can make an [account statement](guides/STATEMENTS.md) of your own activity, proved with your
  account's key and checkable by anyone against the chain, for whoever you choose.
- **No permission to be private.** No one approves your deposit history before you spend privately,
  and no operator can block a private spend or a withdrawal.

What Ethereum adds is everything around the pool. A shielded balance in SEAL sits next to Ethereum's
liquidity and lending markets, so it can trade on public exchanges through solvers and earn Aave
yield without bridging to another chain. As on Zcash, moving value between the
public and the shielded side is visible; what happens inside is not.

Read the [SEAL Principles](PRINCIPLES.md) for the ten principles behind what we build.

## How SEAL differs from Privacy Pools and Railgun

Shielded pools on Ethereum share the same basic idea. They differ in who else has a say over your
funds: who can approve or refuse a private exit, change the contracts, pause them, or keep your
encrypted data.

|                             | SEAL                                                                                   | Privacy Pools v2                                                                   | Railgun                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Approval for a private exit | None: any valid proof                                                                  | 0xbow approves deposits for private spending. A registered owner can exit publicly | Public broadcasters require Private Proofs of Innocence. Wallets can return funds to the original depositor |
| Can the contracts change    | No upgrade keys                                                                        | An upgrader role can replace contracts and verifiers                               | By token-holder vote after a 7-day wait                                                                     |
| Can anyone pause it         | No pause                                                                               | Guardians can pause private transactions. Public ragequit stays available          | The DAO can pause everything, withdrawals included                                                          |
| Encrypted payment data      | Encrypted payment memos are delivered offchain by relayers; only their hash is onchain | Encrypted note payloads are published onchain                                      | Stored onchain permanently                                                                                  |
| If the team disappears      | The contracts run on; the CLI withdraws with your 24 words                             | A registered owner can publicly exit an unspent note                               | Keeps working, but the DAO can still pause                                                                  |

Most of SEAL's parts exist somewhere already: Zcash's notes, private swaps on public exchanges,
solver auctions, Aave yield. SEAL's aim is to combine them without adding any of these permissions.
Inside the pool, a single note can settle a private quote with a maker or authorize a zkIntent that
any solver can fill against public liquidity.

SEAL is not ahead everywhere. Tornado Cash's classic pools have no admin at all, while SEAL's pool
manager can list assets and set capped fees. The others have years on mainnet, and more independent
relayers; SEAL is on testnet with one default relayer, and its source opens before mainnet.
[How SEAL Compares](guides/COMPARE.md) has the full comparison, including Tornado Cash, CoW Protocol
and 1inch Fusion, with a source for every claim about another protocol.

## What you can do

- **[Deposit](guides/DEPOSIT.md)** a supported token from any wallet. Deposits are public.
- **[Earn](guides/EARN.md)** variable Aave yield on lending assets, without withdrawing.
- **[Send and receive](guides/SEND.md)** privately between SEAL accounts, or pay by link.
- **[Swap](guides/SWAP.md)** at the market, with a limit order, or through a private quote from a
  maker. You pay no network gas.
- **[Withdraw](guides/WITHDRAW.md)** to any wallet when you want to leave. Withdrawals are public.

## Where to go next

- **New to SEAL?** The [Quickstart](guides/GETTING_STARTED.md) opens an account and walks through
  your first deposit, in the sandbox or on testnet.
- **Want the mechanics?** [How SEAL Works](guides/HOW_IT_WORKS.md) explains notes, proofs, relayers
  and trading in plain terms.
- **Why we build it:** the [Principles](PRINCIPLES.md) and the
  [CROPS & Walk-away Test](guides/CROPS.md).
- **Building on SEAL?** Start with the [Architecture](protocol/ARCHITECTURE.md) and
  [Build on SEAL](INTEGRATION.md).
- **Running infrastructure?** [Run a Relayer](operations/SIMPLE_RELAYER.md) or
  [Run a Maker](guides/MAKER.md).
- **Before you rely on it:** save and test your [backup](guides/RECOVERY.md), and read
  [Risks & Security](guides/RISKS_SECURITY.md).
