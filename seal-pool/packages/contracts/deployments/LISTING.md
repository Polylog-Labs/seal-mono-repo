# Mainnet listing policy

The [Ethereum release profile](profiles/ethereum.json) produces twelve calls to
`registerPosition(token, mode)`. Registrations are permanent. Only a new mode or
asset needs a new registration. Aave lending is optional for each holder.

| Asset | Idle | Aave V3 |
| --- | --- | --- |
| ETH | Yes | Yes, through WETH |
| USDC | Yes | Yes |
| USDT | Yes | Yes |
| WETH | Yes | No separate reserve |
| WBTC | Yes | No |
| wstETH | Yes | Yes |
| EURC | Yes | Yes |

The ETH lending position wraps ETH for Aave. The pool rejects a second lending
position backed by the same WETH reserve. Idle wstETH holds the wrapped token
without additional Aave exposure.

The separate [pricing metadata](ethereum-assets.json) covers additional assets used in demos and
price lookups. Only the release profile supplies Ethereum launch registrations.

## Rules

1. **No fee-on-transfer, no rebasing, no transfer hooks.** The pool and vaults account for exact
   transfers, so a token that charges on transfer, changes balances by itself, or calls out to
   the sender or receiver (ERC-777, a MiniMe controller) is not listed. Exclude a rebasing
   underlying in both modes. Evaluate a fixed-balance wrapper at its own contract address
   under all six rules.
2. **Review issuer controls separately for each mode.** USDC, USDT and EURC
   have issuer controls. The idle pool holds the tokens. An issuer action against
   the pool can stop all idle withdrawals for that token. In Aave mode the
   reserve pays the recipient and fee beneficiary directly. A block on a payee
   or the reserve, a pause or insufficient liquidity can still prevent a payout.
   Check both legs and scaled rounding at a fixed block. Show the exposure
   before depositing. Do not infer approval for another issuer-controlled token
   from these listings.
3. **Review each vault mode independently.** Aave mode requires an active, unfrozen Aave V3 Core reserve.
4. **Keep idle custody available.** Every Aave listing must have a separate idle registration for the same token.
5. **Liquidity and price.** The token needs an on-chain market a swap can route through and a
   price source (Aave's oracle, or a Chainlink feed). A token with no Ethereum market is not
   listed.
6. **Check the contract before listing**: the token, and its implementation when it is a proxy,
   for blacklist, freeze, pause, upgrade, fee and hook functions, who controls each, and an
   exact simulated transfer. Trace `balanceOf` to check whether a shared index can change a
   holder's balance between transfers. Record the result below in the same change that lists the token,
   and pin its code hash in the profile's `deployment.codeHashes`.

A global pause stops transfers in both modes alike, so it does not decide the mode; it is
recorded as a risk. An upgradeable token can gain any of these functions later, so the check is
repeated at every deployment against the pinned code hashes (for a proxy, also its current
implementation).

## Current dependencies

The profile pins each underlying and Aave receipt, including the implementation
of each proxy. The [Circle registry](https://developers.circle.com/stablecoins/eurc-contract-addresses)
identifies Ethereum EURC. Check receipt mappings using the
[Aave V3 Ethereum pool](https://github.com/aave-dao/aave-address-book/blob/main/src/AaveV3Ethereum.sol).
Use the EURC/USD feed in the [fee policy](../../../../config/relay-oracles.ethereum.json).
The USD stablecoin rates do not price EURC. The profile adds no EURC swap pair.

## Historical candidate review

This review informed the earlier, wider candidate configuration. The table records those candidate modes.

Ranked by CoinGecko market capitalisation among tokens issued on Ethereum (native ETH, BNB's
legacy ERC-20, Aave receipt tokens and bridged TON, ICP and TRX left out). Checked on chain:
function selectors in the token or its implementation, verified sources on Sourcify where the
selectors were unclear, the controller in the EIP-1967 or ZeppelinOS admin slot and `owner()`,
the ERC-1820 registry for ERC-777, an `eth_simulateV1` transfer from a Uniswap V3 pool (amount
sent equals amount received; return value), Aave V3 Core `getConfiguration`, and the token
balances of its Uniswap V3 pools against WETH, USDC, USDT and WBTC.

| #   | Token  | Freeze or seize                           | Pause     | Upgradeable, controlled by              | Aave V3 Core | Uniswap V3 TVL | Modes                                |
| --- | ------ | ----------------------------------------- | --------- | --------------------------------------- | ------------ | -------------- | ------------------------------------ |
| 1   | USDT   | `addBlackList`, `destroyBlackFunds`       | yes       | `deprecate` forwarding; 3-of-n multisig | active       | $143M          | Aave                                 |
| 2   | USDC   | `blacklist`                               | yes       | proxy; admin key                        | active       | $170M          | Aave                                 |
| 3   | stETH  | n/a                                       | yes       | Lido DAO proxy                          | none         | $0.4M          | excluded: rebasing; wstETH is listed |
| 4   | LEO    | MiniMe controller: block, destroy         | yes       | controller                              | none         | ~$0            | excluded                             |
| 5   | wstETH | no                                        | no        | no                                      | active       | $4.8M          | Aave and idle                        |
| 6   | WBTC   | no                                        | owner     | no                                      | active       | $110M          | Aave and idle                        |
| 7   | LINK   | no                                        | no        | no                                      | active       | $11.7M         | Aave                                 |
| 8   | WBT    | `isBlacklisted`, `destroyBlackFunds`      | yes       | no; owner key                           | none         | none           | excluded                             |
| 9   | wBETH  | `blacklist`                               | yes       | proxy; admin key                        | none         | ~$0            | excluded                             |
| 10  | USDS   | no                                        | no        | UUPS; Sky pause proxy (`wards`)         | active       | ~$0 (Sky PSM)  | Aave                                 |
| 11  | cbBTC  | `blacklist`                               | yes       | proxy; admin key                        | active       | $8.0M          | Aave                                 |
| 12  | USDe   | no                                        | no        | no; owner is a 24 h timelock            | active       | $0.8M          | Aave                                 |
| 13  | DAI    | no                                        | no        | no                                      | active       | $6.1M          | Aave                                 |
| 14  | weETH  | `blacklistUser`                           | yes       | UUPS; ether.fi role registry            | active       | $11.3M         | Aave                                 |
| 15  | WETH   | no                                        | no        | no                                      | active       | $240M          | Aave and idle                        |
| 16  | USD1   | `freeze`                                  | yes       | proxy; Safe 3-of-5                      | none         | $0.1M          | excluded                             |
| 17  | XAUT   | `addToBlockedList`, `destroyBlockedFunds` | not found | proxy; owner contract                   | active       | $5.1M          | Aave                                 |
| 18  | RLUSD  | `pauseAccounts`, `clawback`               | yes       | UUPS; role admin                        | active       | $2.1M          | excluded                             |
| 19  | UNI    | no                                        | no        | no                                      | frozen       | $15.8M         | idle                                 |
| 20  | USDG   | asset-protection freeze and wipe          | yes       | UUPS; 24 h timelock admin               | active       | $0.2M          | excluded                             |
| —   | PYUSD  | `freeze`, `wipeFrozenAddress`             | yes       | proxy; admin key                        | active       | $0.3M          | Aave                                 |
| —   | EURC   | `blacklist`                               | yes       | proxy; admin key                        | active       | $1.9M          | Aave                                 |

Exclusions from the candidate review:

- **stETH** rebases when Lido updates pooled ETH per share. SEAL lists wstETH as a separate token.
- **LEO**: a MiniMe token. Its controller can refuse any transfer and destroy any balance (a
  freeze in effect), and it has no Aave reserve and no Ethereum market to speak of.
- **WBT, wBETH, USD1**: freezable, with no Aave V3 Core reserve.
- **RLUSD, USDG**: the issuer can claw back or wipe balances (owner decision).

Notes from the candidate review:

- **USDT** returns nothing from `transfer` and has a transfer-fee setting (`basisPointsRate`,
  `maximumFee`), zero today. If Tether switched fees on, exact-transfer checks would refuse its
  deposits until reviewed. The unsigned plan and registration checks also read the legacy forwarding flag and both fee settings at the preflight block. Each must be zero for this listing. [Tether token source](https://github.com/tethercoin/USDT/blob/main/TetherToken.sol)
- **UNI**'s Aave reserve is frozen (no new supply), so UNI is an idle position, the only
  non-twin idle position.
- **USDS, USDe and PYUSD** have little Uniswap V3 liquidity; their markets are Sky's PSM,
  Curve and Uniswap V4. Swaps in them need those routes or a maker.
- **USDT, XAUT and PYUSD** can burn the balance of an address their issuer has frozen
  (`destroyBlackFunds`, `destroyBlockedFunds`, `wipeFrozenAddress`). The wider candidate used Aave mode for all three. The launch profile includes USDT.
- Every listed token passed the simulated transfer with the exact amount, and none is registered
  as ERC-777.

## Rebasing check for the top 20

In the listing sample, the top 20 Ethereum ERC-20 candidates by USD market
capitalisation were the same 20 assets numbered in the table above. The screen used CoinGecko's
Ethereum ecosystem ranking, matched each token to its Ethereum mainnet address, and applied
the exclusions under Assets. We checked how each contract computes `balanceOf`, following
proxies to their implementations. The two unranked candidates sit outside this sample.
[CoinGecko market query](https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&category=ethereum-ecosystem&order=market_cap_desc&per_page=50&page=1)
· [CoinGecko platform addresses](https://docs.coingecko.com/reference/coins-list)

- **Exclude stETH** (`0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84`). It ranked third and was
  the only rebasing underlying found among the 20. Its `balanceOf` converts shares to pooled
  ETH at the current rate, so rewards or penalties can change a vault's token balance while it
  holds the same shares. [Lido integration guide](https://docs.lido.fi/guides/lido-tokens-integration-guide/)
  · [Lido mainnet addresses](https://docs.lido.fi/deployed-contracts/)
- **wstETH, weETH and WBETH** keep holder units fixed as staking rewards accrue. Their redemption
  rates change. The separate listing decisions in the table still apply, including WBETH's
  exclusion. Unwrapped ether.fi eETH rebases and must also be excluded if proposed.
  [Lido integration guide](https://docs.lido.fi/guides/lido-tokens-integration-guide/)
  · [ether.fi wrapper](https://github.com/etherfi-protocol/smart-contracts/blob/15ff96d4d5e8e6a19a472cd40a7bcb858c9e7a88/src/core/WeETH.sol)
  · [ether.fi underlying](https://github.com/etherfi-protocol/smart-contracts/blob/15ff96d4d5e8e6a19a472cd40a7bcb858c9e7a88/src/core/EETH.sol)
  · [Binance WBETH exchange rate](https://www.binance.com/en-GB/earn-faq/light/eth-staking/faq)
- **Aave V3 Ethereum WETH receipt** (`aEthWETH`, `0x4d5F47FA6A74757f35C14fD3a6Ef8E3C9BC514E8`)
  also appeared in the market data before the receipt-token exclusion. Its holder balance grows
  with Aave interest. SEAL lists WETH as the underlying and its Aave vault holds the receipt
  internally. [Aave token accounting](https://aave.com/docs/aave-v3/smart-contracts/tokenization)
  · [Aave Ethereum address book](https://github.com/aave-dao/aave-address-book/blob/main/src/AaveV3Ethereum.sol)

The Ethereum profile records the pool, listed token and aToken runtime hashes at its `codeHashes.blockHash`. For storage-based proxies it also records the implementation slot, address and runtime hash. Preflight and pending-registration verification repeat those reads at their report block. Circle-style legacy proxies use the Zeppelinos slot. Aave and the other ERC-1967 proxies use the ERC-1967 implementation slot. Compare the unsigned plan with fresh verification immediately before Safe execution. After registration, the listing operator monitors the same dependencies for issuer and Aave upgrades and requalifies affected routes. [ERC-1967](https://eips.ethereum.org/EIPS/eip-1967)
