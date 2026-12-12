# How SEAL Compares

How SEAL stands against other privacy pools and trading protocols on [CROPS](CROPS.md): censorship
resistance, open source, privacy and security, and whether each keeps working if its team walks
away. Every claim about another protocol links to its source below. Where SEAL is not ahead, we say
so.

## Privacy pools

|                             | SEAL                                                                                   | Tornado Cash (classic pools)                           | Railgun                                                                                                          | Privacy Pools v2                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| What you can do privately   | Hold, earn, send, swap                                                                 | Deposit and withdraw fixed amounts                     | Hold, send, swap                                                                                                 | Shielded transfers and withdrawals, swaps and yield on supported assets [P1]                |
| Who can relay               | Anyone; your own wallet works for all but orders and private quotes                    | Anyone; your own wallet works [T1]                     | Anyone; your own wallet works [R1]                                                                               | Use a relayer or submit from your own wallet [P4]                                           |
| Upgrade keys                | None                                                                                   | None; the operator keys were destroyed [T2]            | Upgradeable by token-holder vote after a 7-day wait [R2]                                                         | The upgrader role can replace implementations and verifiers [P2]                            |
| Can anyone stop it          | No pause                                                                               | No                                                     | The DAO can pause everything, withdrawals included [R3]                                                          | Guardians can pause deposits and private transactions. Public ragequit stays available [P2] |
| Gatekeeper on private exits | None                                                                                   | None                                                   | Public broadcasters require Private Proofs of Innocence. Wallets can return funds to the original depositor [R4] | 0xbow screens deposits before they can be spent privately [P1]                              |
| Encrypted data              | Encrypted payment memos are delivered offchain by relayers; only their hash is onchain | Your note, kept by you; optional onchain backup [T3]   | Stored onchain permanently [R3]                                                                                  | Encrypted note payloads are emitted onchain [P5]                                            |
| Admin powers                | List assets. Swap fees cap at 0.25%. Increases require 14 days’ notice                 | None in the classic pools                              | DAO governance [R2]                                                                                              | Distinct roles manage assets, fees, verifiers and association-set roots [P2]                |
| License                     | MIT                                                                                    | Contracts MIT; repository GPL-3.0 [T4]                 | Contracts carry no license [R3]                                                                                  | Core contracts and circuits BUSL-1.1, SDKs MIT [P3]                                         |
| If the team disappears      | Contracts run on; the CLI withdraws with your 24 words                                 | Keeps working; it did after sanctions and arrests [T5] | Keeps working, but the DAO can still pause [R3]                                                                  | A registered owner can publicly exit an unspent note without ASP approval [P6]              |

Tornado Cash's classic pools have no admin. SEAL's pool manager can add listings and
set capped fees. Polylog runs a reference RFQ maker and relayer with no privileged access.
Anyone can operate competing makers, relayers, solvers and order hubs.

**A deliberate difference.** Railgun stores encrypted notes onchain forever, so they are always
available, and always there to be decrypted if the encryption is ever broken. SEAL keeps payment
messages off chain: the chain records only each message's hash, and relayers keep the ciphertext.
A sender can take back an unclaimed **reclaimable** payment after 7 days.

## Trading protocols

|                         | SEAL                                                  | CoW Protocol                               | 1inch Fusion                                                      |
| ----------------------- | ----------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------- |
| Who can fill orders     | Anyone; no bond, no KYC                               | Approved solvers with KYC and a bond [C1]  | Resolvers approved after KYC/KYB [I1]                             |
| Privacy                 | Your balance and identity stay private                | None; any address's orders are public [C2] | None documented                                                   |
| Can anyone stop trading | No pause                                              | Solvers can be removed [C1]                | The owner can pause fills [I2]                                    |
| Where orders go         | An order book any relayer can host and copy           | The team's order book [C3]                 | The 1inch API [I3]                                                |
| License                 | MIT                                                   | Contracts LGPL; frontend GPL [C3]          | Contracts and SDK MIT [I3]                                        |
| If the team disappears  | Trading continues if anyone runs a relayer and solver | Funds are safe; trading stops [C3]         | Funds are safe; trading stops; cross-chain refunds can stick [I4] |

## Sources

- **[T1]** [Tornado.sol](https://github.com/tornadocash/tornado-core/blob/master/contracts/Tornado.sol): `withdraw` takes a relayer and fee and has no sender check.
- **[T2]** [Developers destroy their keys](https://www.coindesk.com/tech/2020/05/18/developers-of-ethereum-privacy-tool-tornado-cash-smash-their-keys/).
- **[T3]** [TornadoProxy.sol](https://github.com/tornadocash/tornado-anonymity-mining/blob/master/contracts/TornadoProxy.sol) (`EncryptedNote`); [ethbeat: Tornado Cash](https://ethbeat.org/privacy/projects/tornado-cash).
- **[T4]** [tornado-core](https://github.com/tornadocash/tornado-core).
- **[T5]** [ethbeat: Tornado Cash](https://ethbeat.org/privacy/projects/tornado-cash).
- **[R1]** [Railgun: self-relay](https://docs.railgun.org/wiki/assurance/private-proofs-of-innocence#broadcasters).
- **[R2]** [Railgun governance](https://docs.railgun.org/wiki/rail-token/protocol-governance).
- **[R3]** [Railgun contracts](https://github.com/Railgun-Privacy/contract); [ethbeat: Railgun](https://ethbeat.org/privacy/projects/railgun).
- **[R4]** [Private Proofs of Innocence](https://docs.railgun.org/wiki/assurance/private-proofs-of-innocence).
- **[P1]** [Privacy Pools v2 launch and supported features](https://0xbow.io/blog/privacy-pools-v2-is-live).
- **[P2]** [AccessRouter roles and pause controls](https://docs.privacypools.com/protocol/contracts/access-control).
- **[P3]** [Privacy Pools v2 licenses by component](https://github.com/0xbow-io/privacy-pools-v2-monorepo/blob/main/LICENSE).
- **[P4]** [Privacy Pools self-relay](https://docs.privacypools.com/operations/self-relay).
- **[P5]** [PoolVault and encrypted note events](https://docs.privacypools.com/protocol/contracts/pool-vault).
- **[P6]** [Public ragequit](https://docs.privacypools.com/operations/ragequit).
- **[C1]** [CoW solver onboarding](https://docs.cow.fi/cow-protocol/tutorials/solvers/onboard); [allowlist](https://docs.cow.fi/cow-protocol/reference/contracts/core/allowlist).
- **[C2]** [CoW order API](https://api.cow.fi/mainnet/api/v1/account/0x0000000000000000000000000000000000000000/orders).
- **[C3]** [CoW services](https://github.com/cowprotocol/services); [core contracts](https://docs.cow.fi/cow-protocol/reference/contracts/core); [CoW Swap](https://github.com/cowprotocol/cowswap).
- **[I1]** [1inch resolvers](https://business.1inch.com/portal/documentation/resolvers/introduction); [KycNFT.sol](https://github.com/1inch/fusion-protocol/blob/main/contracts/KycNFT.sol).
- **[I2]** [LimitOrderProtocol.sol](https://github.com/1inch/limit-order-protocol/blob/main/contracts/LimitOrderProtocol.sol).
- **[I3]** [fusion-sdk](https://github.com/1inch/fusion-sdk).
- **[I4]** [EscrowSrc.sol](https://github.com/1inch/cross-chain-swap/blob/master/contracts/EscrowSrc.sol).

Facts about other protocols change. If one here is out of date, tell us and we will fix it.
