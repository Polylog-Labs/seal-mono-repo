# Optional Aave margin accounts

Each adapter deploys its own `SealMarginAccount` implementation. A clone supplies collateral and borrows on Aave V3. Uniswap V3 swaps support spot leverage. With WETH and wstETH configured, a separate account can stake through Lido and loop the position. The first action fixes the account's purpose. Aave records collateral, debt and liquidation risk against the clone. SEAL depositors never back that debt.

The core pool, its verifiers and its Sepolia deployment have no dependency on this optional extension. The [deployment driver](../../../../../../scripts/deploy/README.md#optional-margin-and-looped-yield) creates it for a finalized Ethereum or Base pool. Each app installation defaults to hiding both pages. Enable them separately in **Settings → Advanced trading**. Hiding a page leaves its positions open.

Long supplies the base asset and borrows the quote asset. Short supplies the quote asset and borrows the base asset. Each pair needs an eligible Aave market and a liquid direct Uniswap V3 route. A first OPEN or a LOOP can select a signed Aave eMode category. A later spot action cannot switch categories for an existing account. On Ethereum, LOOP stakes WETH through Lido. On Base, OPEN supplies bridged wstETH and borrows WETH to buy more wstETH.

The wallet uses Aave prices for risk, Uniswap quotes for execution and the latest Ethereum stETH rebase for the staking APR estimate. Charts use up to seven days of Uniswap observations. Enabling candles lets GeckoTerminal see the selected pool and your IP address. The chart never supplies transaction prices.

## Which route to use

`SealPublicMarginAdapter` accepts assets from a public wallet. Its controller sends a transaction or signs for a relayer. It supports several markets per account and pays proceeds back to the wallet. The app can then start a separate SEAL deposit for the received amount.

`SealPoolMarginAdapter` combines a direct SEAL withdrawal and a margin action. A failed trade restores the notes. The controller signs locally. A connected wallet or a relayer pays gas. Each account has one collateral and debt pair. The controller can change Uniswap fee tiers between actions.

Pool-funded openings use the ordinary STARK verifier when spending notes. The account, signing address, funding amount, market, trades, health and liquidation are public. A fresh signing key reduces links to a user's main wallet. Key reuse, direct submission, timing, amounts and relayer metadata can still identify the user. An ECDSA key controls the external position and lacks the post-quantum security properties of SEAL's hash-based proofs.

## Fees and sponsorship

Both adapters use the same `MarginFees` contract. Each rate starts at **2 basis points (0.02%)** of gross collateral withdrawn. This also applies to looped yield. The active rate at exit must fit the signed fee ceiling. The [pool manager Safe](../../../../../../docs/operations/MULTISIGS.md#optional-margin-fees) controls later changes.

A user opening a position can choose ETH gas or sign an exact USDC payment from their public wallet. An initial ERC-20 approval may still require ETH. The [relayer](../../../../../../intent-service-rs/README.md#margin-sponsorship) quotes estimated gas plus 10%. This payment is separate from the protocol closing fee. The payer address is publicly linked to the position even with SEAL funding.

`SealMarginSponsor.open` accepts only a new OPEN or LOOP through one of its two adapters. The action names the sponsor as relayer with zero in-asset fee. A USDC `ReceiveWithAuthorization` signs the amount, sponsor, expiry and a nonce derived from the executor and full opening calldata. The sponsor collects the fee, calls the adapter and pays the executor in one transaction. A revert cancels all three steps. The app submits closes with ETH.

## Pool-funded flow

| Action | Authorization | Destination |
| --- | --- | --- |
| `OPEN`, `LOOP`, `ADD_COLLATERAL`, `REPAY` | One direct spend and a controller signature | Exact margin to the account. Surplus and overpayment to an idle SEAL note. |
| `REDUCE`, `CLOSE`, `UNLOOP` | Controller signature | Net collateral to an idle SEAL note. |
| `CLOSE` with `pendingShield` | Controller signature | Net collateral stays on the clone until `SHIELD`. |
| `SHIELD` | Controller signature | Pending collateral to an idle note without a second protocol fee. |
| `disableCollateral` | Controller's `DisableCollateral` signature | No funds move. See [assets that others supply](#assets-that-others-supply). |

1. Derive a fresh controller locally with [the reference helper](../../../../sdk/src/stark/margin.ts). For the first spend use its first nullifier as `salt`. Keep the same salt for later actions. Derive the account with `accountFor(controller, salt)`. To recover, scan the adapter's `PositionOpened` events, derive each candidate from its salt and compare controller addresses locally. Keep the margin key and recovery words off RPC and relayer connections.
2. Sign `MarginTypes.Action` as EIP-712 `MarginAction` under `SEAL Pool Margin`, version `1`, the chain ID and the adapter address. Use nonce zero on creation and the clone's next nonce thereafter. Bind the deadline, market, amounts, fee ceilings, swap limits and post-action health floor. OPEN, LOOP, REDUCE and partial UNLOOP require a health floor above 1.0 in 18-decimal units. Choose a buffer for price moves and interest.
3. For `fund`, prove an ordinary direct withdrawal with the adapter as recipient, the typed digest as `actionHash`, and the signed relayer, fee and deadline. Pass the proof, public values, memo hash and hint to `fund`. The adapter invokes `transactForAction`. Either idle or Aave shares can fund it. OPEN and ADD_COLLATERAL take collateral. REPAY and LOOP take the debt token. Native ETH wraps to WETH.
4. For an exit call `settle`. The account enforces the signed cap on the protocol fee, computed on withdrawn collateral at `MarginFees.privateFeeBps()`. The net amount must meet `minAssetsOut`. An action naming a relayer requires submission by that relayer even at zero fee. It comes from the pool payout on funding and the released collateral on settlement. Fees to the relayer are capped at 10% of the specified margin or gross proceeds.

Use a fresh `PositionWallet.prepareDepositNote()` for each possible refund or exit. Put its precommitment in `refundPrecommitment` or `outputPrecommitment` respectively and its deposit hint in `recoveryHash`. Set the matching `minRefundShares` or `minSharesOut`. The pool spend's hint is separate. A positive deposit requires a nonzero precommitment and hint. Only the wallet can check they belong together. Use the registered idle token address as `settlementPosition`, or zero to return WETH as ETH.

If deposits are unavailable, sign a separate CLOSE with `pendingShield` and zero deposit fields. This can remove debt while funds remain public on the clone. A later SHIELD needs a working deposit route. There is no wallet payout or administrative recovery path.

## Assets that others supply

Anyone can supply an Aave asset for any address or transfer aTokens to it, including the address of an account that does not exist yet. Aave counts a supply as collateral by itself only when the account held none of that asset, and it never counts a received aToken balance. After each supply of its own collateral (OPEN, LOOP, ADD_COLLATERAL) the account calls `setUserUseReserveAsCollateral(collateral, true)`. If the collateral's LTV for the account is zero, Aave reverts with `UserHasAssetWithZeroLtv` and the action fails.

The account's status reads only Aave's borrowing flags, so CLOSE, REPAY and ADD_COLLATERAL need no prices. Aave still prices every counted collateral for a withdrawal that leaves debt, a new borrow and a signed health floor. A failing price feed for an asset that someone else supplied blocks REDUCE and partial UNLOOP until the controller stops counting that asset.

While a counted asset has LTV zero, which every Aave freeze sets, Aave refuses withdrawals of other collateral that leave debt. That blocks REDUCE, partial UNLOOP and every exit while the account has another debt. While an asset counts that an isolated eMode excludes, Aave refuses that eMode. In both cases the controller can stop counting the asset:

- Wallet-funded accounts: the controller calls `disableCollateral(account, asset)` on `SealPublicMarginAdapter`.
- Pool-funded accounts: the controller signs EIP-712 `DisableCollateral(address account,address controller,bytes32 salt,address asset,uint256 deadline)` under `SEAL Pool Margin`, version `1`, the chain ID and the adapter address, for example with `signDisableCollateral` from [the reference helper](../../../../sdk/src/stark/margin.ts). Anyone can submit it to `disableCollateral(request, signature)`. The request moves no funds and has no nonce. A pool-funded account supplies only its own collateral, so nothing counts the asset again, and submitting the request again changes nothing.

Neither route can stop counting the collateral of the market the account acted in last, which is the only collateral of a pool-funded account. A wallet-funded account with several markets can switch off another market's collateral. Aave refuses if the health factor would fall below 1.0, or while another counted asset has LTV zero and this one does not, so switch off LTV-zero assets first. The balance stays on the account, and the account's next supply of the same asset counts it again.

If an asset supplied to the future account address prevents entry into an isolated eMode, a wallet-funded user can call `createAccount`, stop counting the asset and then open. A pool-funded account is created during its first funding. Before the first OPEN or LOOP enters the signed isolated eMode, the adapter stops counting collateral that the category excludes. Balances stay on the account. The selected collateral must be eligible for the category.

## Checks

Run `just test-margin-ui-fork ethereum` and `just test-margin-ui-fork base` for funded openings, relayer payments, discovery and exits on local forks. The tests use the actual wallet code, pinned prover and Rust service. Run `just full-e2e-test --margin margin.spec.ts` to drive the Ethereum workflow in Chromium.

Run `just test-contracts` for local tests. Set `ETH_RPC_URL` to an Ethereum mainnet RPC and optionally `FORK_BLOCK` to include the Aave, Uniswap and Lido fork tests. Those tests stub proof verification. The suites in `MarginForeignAssetsFork.t.sol` and `MarginDisableCollateral.t.sol` also run on Base when `--fork-url` names a Base RPC.

Run `just test-pool-margin-fork` for the pinned WASM prover and on-chain verifier on local Anvil. Optionally set `ETHEREUM_MAINNET_RPC` and `STARK_SDK_FORK_BLOCK`. It measures a native ETH withdrawal, wrap, approval, wallet-funded open, close, unwrap and redeposit against a two-transaction pool-funded round trip. The wallet gets a simulated gas balance. Deployment and gas provisioning are excluded. The test restores the controller and exit note from the words.
