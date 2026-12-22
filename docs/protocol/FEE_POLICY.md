# Protocol Fee Policy

SEAL charges no protocol fees at launch. Swap fees are capped at 0.25% in the contracts. Deposits, withdrawals, transfers and idle↔Aave conversions can never carry a protocol fee.

Protocol fees exist only on trading. When they are switched on, they fund long-term development and stewardship of SEAL. Every rate is public on chain, and an increase takes effect only after 14 days' notice.

Deposits, withdrawals, position conversions and private sends, claims and reclaims have no rate, cap or setter, so no key, the pool manager included, can introduce a fee on them. Aave yield raises the redemption value of notes in the position. The only protocol fee that can exist is the swap and limit-order fill fee, which launches at **0%** under the hard-coded cap of 25 bps (`IntentAdapter.MAX_FEE_BPS`). Network gas, lending interest, DEX fees and optional execution-service charges are separate.

| Protocol fee                             | Launch | Immutable cap                |
| ---------------------------------------- | ------ | ---------------------------- |
| Swap or limit-order fill, paid by solver | 0%     | 0.25% of the owner's credit  |
| Deposit / public withdrawal / conversion | 0%     | Permanently 0%; no parameter |
| Private send / claim / reclaim           | 0%     | Permanently 0%; no parameter |
| Aave yield                               | 0%     | Permanently 0%; no parameter |

## Activation and authority

The expected operating range for intent fills is 5–15 bps. The pool manager selects the rate within the contract cap. Any policy for raising a fee, such as a volume threshold and measurement window, must be published before an increase is scheduled. There is no onchain volume oracle or automatic activation. The cap is a technical limit, not an intended rate.

The pool manager multisig can set the fee to any value from 0 to 25 bps. Every increase waits **fourteen days** (`IntentAdapter.FEE_INCREASE_DELAY`); replacing a proposal restarts the full delay. Decreases apply immediately and cancel a pending increase. Activation is permissionless only after the notice expires.

The intent adapter holds the fill fee itself (`feeBps`, set with `setFee` and `activateFee`); both calls are non-reentrant, so the fee cannot change during a fill.

Production uses one pool manager Safe for asset admission, fee proposals and fee receipts. It cannot pause user assets, stop fills or recover assets administratively. The pool manager address is immutable in the pool and the intent adapter, which reads it from the pool. Its signers and threshold can change through the Safe's existing quorum; the fee recipient cannot be replaced independently.

## What is charged

RFQ makers earn through the spread in their quotes. A relayer, including Polylog's, may charge only the execution fee the user authorizes.

Aave yield raises the redemption value of an Aave position's notes and is paid to them in full. Embedded wstETH appreciation is not separately priced in stETH or USD.

A deposit credits every unit the pool receives: an idle deposit gets one share per token unit and an Aave deposit gets shares at the position's current rate (`previewDeposit`). The pool rejects a token that delivers less than the amount sent. For an authorized relayed deposit, the adapter deducts only the relayer's separately signed execution fee. A deposit address's sweep pays its submitter at most the fee the address's terms allow (the smaller of a fixed amount and a rate of at most 10%) and deposits the rest. An ETH deposit through `SealEth` wraps and deposits the whole amount.

A public withdrawal burns shares at their redemption value when the transaction runs. For idle positions the pool pays the recipient and any relayer. For Aave ERC-20 positions the reserve pays each beneficiary directly. The pool checks the exact amount each receives and combines payments to the same address. For ETH held in Aave the pool receives WETH, unwraps it and pays ETH. A payee that rejects ETH gets a credit. The payee collects it with `claim`. On a pool deployed with `claimFor`, anyone can also send it to the payee; the current Sepolia pool lacks that call.

`previewRedeem` quotes a single payment. Use `previewPayout` with the recipient, effective relayer and fee to quote the gross amount after [split rounding](../hash-based/SPEC.md#4-1-transact-and-transactforaction). With two distinct Aave ERC-20 payees, rounding can reduce the gross amount so both payments together burn the same scaled units as one redemption. The relayer receives the exact fee authorized by the proof and the recipient receives the remainder. The `Payout` event reports the gross amount and fee. A position conversion and the payment to its sponsor follow the same rules. The pool has no administrative pause.

A swap or limit-order fill charges `floor(credit * feeBps / 10000)` on top of the owner's credit, in the bought token. The solver pays `credit + fee`; the owner's note holds exactly `credit`. The rate is the same for every pair: there is no fee tier. Each fill is charged once, irrespective of the solver's route or DEX hop count. DEX liquidity fees and price impact are the solver's route costs. Fill fees accrue in the intent adapter, and its permissionless `claimFees(token)` pays them only to the pool manager.

## Revenue examples

Every fee is 0% at launch, so launch revenue is zero. These illustrative figures apply one rate to fee-bearing volume for the same period: owner credit on fills.

| Fee-bearing volume | At 0.05% | At the 0.25% cap |
| ------------------ | -------- | ---------------- |
| $10 million        | $5,000   | $25,000          |
| $100 million       | $50,000  | $250,000         |

Deposits, withdrawals, conversions, sends and Aave yield contribute zero. These are gross protocol fees before pool manager expenses; token-denominated receipts need a consistent USD valuation.

## Funding activity and privacy

Protocol revenue is intended to fund useful actions inside the pool, including subsidized private payments, claims, settlement and transaction submission. The objective is to reduce participation costs and support sustained activity by independent users. Pool manager spending is a governance policy: the contracts collect fees but do not earmark them, set an allocation percentage or automatically execute funded actions. Any budget, eligibility rules and service reimbursements must be published separately.

More transactions do not imply proportionally more anonymity. A useful increase requires additional plausible, indistinguishable candidates for the particular observer and spend. Pool manager controlled accounts, repeated self transfers and activity whose inputs are known to a cooperating operator may add little or no uncertainty. Timing, asset, public amount, input kind, service metadata and participant collusion still constrain the effective set. Funding should favor genuine use and broad participation; reports should distinguish actions funded from independently supported privacy measurements. No reward or token issuance is implemented.

## Intent service quotes

An intent service charges its own execution fee, quoted and signed before you submit and separate from protocol fees. By default a relayer charges 10% over the network cost; its operator can set another markup, for every operation or per operation. The network cost counts each action's measured gas 15% higher, to allow for changes in tree depth, token behavior and Aave reserve state since the Ethereum fork benchmark. At signing the fee must still cover the gas the action is simulated to use at the current price, so a relayer never submits at a loss. The app asks up to three of its relayers, chosen at random, for each quote and picks at random among the good ones, scored against the round's median fee, so undercutting buys nothing beyond a fair price. Direct submission pays network gas with no execution fee. See [Intent Service](../operations/RELAYER.md).
