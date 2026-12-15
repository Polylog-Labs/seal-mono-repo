# Earn

Supported lending assets earn variable supply yield through Aave while your SEAL balance remains private. You do not need to withdraw your balance to keep earning.

## Where yield comes from

Aave borrowers pay interest to the lending market. SEAL supplies configured lending assets to that market, and their redeemable value changes as yield accrues. Rates can fall, rise or become very low; returns are not guaranteed.

Custody assets are held without Aave lending yield. wstETH has its own staking exposure as well as additional Aave supply yield where configured. Displayed Aave APR excludes embedded staking appreciation and incentive rewards. See the [support table](NETWORKS.md#support-by-network).

## What you see in the app

The account shows token quantities, estimated USD values and available rate information. A balance may first show a saved estimate while synchronization runs. Missing prices are labeled rather than treated as zero.

A deposit earns by default: it goes to the asset's Aave vault unless you choose Idle under **Advanced**. To start or stop earning on a balance you already hold, select the asset on Overview and choose **Earn with Aave** or **Stop earning**. **Projected balance** on Overview estimates growth over 6 months, 1 year or 3 years at current rates, with an optional monthly contribution.

Animated earnings and charts are estimates, not additional confirmed funds or a guaranteed return. Actual spendable balances are checked before an action. Sandbox earnings are illustrative and cannot be withdrawn.

## Fees and risks

SEAL takes no share of your yield: the pool has no yield fee, and all Aave yield belongs to your notes. Deposits, withdrawals and switching between Idle and Aave carry no protocol fee. See [Fees & Costs](FEES.md).

For ERC-20 withdrawals, Aave sends the tokens directly to the chosen address.
If a relayer earns a public fee at a different address, Aave pays that fee separately.
Rounding the two payments can reduce your payout slightly. Check the estimated
amount after fees. A split too small to pay both addresses cannot settle. For ETH
the pool receives WETH, unwraps it and pays ETH.

Aave, token issuers and smart contracts can fail. Market liquidity can prevent an immediate withdrawal, and losses can reduce the balance's redeemable value. Read [Risks & Security](RISKS_SECURITY.md) before relying on yield.
