# A Lean model of `SealPool`

`just formally-verify` checks this model with Lean 4.36 and no Mathlib. Warnings,
including `declaration uses 'sorry'`, fail the build. All eleven statements in
`SealPool/Goals.lean` have proofs under their stated premises. The correspondence
between this model and deployed code, verifier extraction and the cryptographic
assumptions are separate obligations.

After building, run `lake env lean evidence/CustodyAxioms.lean` in this directory
to print the axiom dependencies of the eleven proofs, the exit and claim
results, the pricing and batch payment lemmas, concrete examples and the frontier
proofs. The only dependencies reported are Lean's
`propext`, `Quot.sound` and, for some results, `Classical.choice`.

The model includes the following pool rules.
* anyone may submit any proof, and `consolidate` has no submitter gate (#36);
* no position has a deposit cap, and there is no `ETH_TVL_CAP` (#37);
* a pending note's nullifier key hashes its leaf index, `nkPend(pre, index, scope)`
  (OPEN_QUESTIONS Q10).


## ERC-20 reserve payments

[The fixed-index payout model](SealPool/AavePayout.lean) proves that a split
can use the same scaled debit as a single withdrawal. It also proves the
maximal recipient amount at a given fee, assuming the reserve uses ceiling
rounding and the index stays at or above one ray throughout the payout.
`reserve_debit` connects this result to the debit in `ScaledHistory`.
[BatchPayout](SealPool/BatchPayout.lean) leaves pending fee groups unchanged
when a reserve pays both beneficiaries. Its nominal ledger does not model
the split adjustment to gross assets. The arithmetic proof and the fork
tests cover different parts of the implementation. The proof assumes exact
payments and does not cover token code or reserve upgrades.

## What is modelled

* **State** (`State.lean`): leaves, the commitment of each root (`rootTime`, where 0 is unknown),
  spent nullifiers, shares per position, listed positions, deferred ETH credits, the
  pool's token and aToken balances. Three ghost fields record what the chain does not:
  the opening of each leaf (`notes`), every accepted proof with its extracted witness and time
  (`accepted`), and every payment (`payments`).
* **Transitions** (`Step.lean`): one `Step` constructor per external function, which are
  `registerPosition`, `deposit`, `commitRoot`, `transact`, `transactForAction`, `consolidate`,
  `settleVerified`, `claim` and `claimFor`, plus `donate` and `accrue` for balances raised from
  outside. A call that reverts is no step.
  * Adapters are callers: an adapter's transaction is a sequence of these steps with the
    adapter as `msg.sender`.
  * `Reachable` is the closure from the constructor's state, with nondecreasing time.
* **Relations** (`Relation.lean`): the transact relation R (SPEC §2.3) and the consolidation
  relation (§6.3), over integers.
* **Hashes** (`Hash.lean`): Poseidon1-16 is an abstract `out : Block D → D` on the blocks the
  protocol hashes, one constructor per tag of SPEC §1.1 plus compress's untagged input.

## SPEC sections and their definitions

| SPEC | Lean |
|---|---|
| §0.2 `out`, `compress` | `Block`, `Hash`, `compress` (`Hash.lean`) |
| §0.3 tree, zero subtrees | `zeroAt`, `nodeAt`, `rootOf`, `TreeBlock` (`Hash.lean`) |
| §0.3 incremental frontier | `Frontier.fold_root`, `Frontier.insertLeaves_agree` (`Frontier.lean`) |
| §0.3 membership | `climb`, `MemberPath`; `member_pathOf` (completeness), `member_binding` (`Merkle.lean`) |
| §0.4 `commitRoot`, known roots | `commit`, `useRoot`, `Step.commitRoot`, `currentRoot`, `initState` |
| §1.1 tags | `Block` constructors, `Block.tagged`, `CollisionFreeOn` |
| §1.2 keys | `pkOf` |
| §1.3 positions, shares, Aave rate | `positionId`, `tokenOf`, `modeOf`, `ValidPosition`, `depositShares`, `aaveAssets` |
| §1.4 precommitments, commitments | `preOf`, `cmBlock`, `cmOf`, `Step.deposit` |
| §1.5 nullifiers | `Input.nkBlock`, `Input.X`, `Input.nf` |
| §1.6 scope | `Deployment.scope`, the scope checks of `TxStep`, `ConsStep`, `SlotChecks` |
| §1.7 pending notes, refunds | `pendPreOf`, `Input.pre`, `Input.Valid`, the refund checks of `TxStep` and `SlotStale` |
| §2.2 public values, `ctx` | `TxStmt`, `CtxArgs`, `Deployment.ctxHash`; premise K240 is `CtxBinding` |
| §2.3 relation R | `Input.Valid`, `RTransact` |
| §4.1 `transact`, `transactForAction` | `TxStep`, `settleTx`, `payout`, `redeem`, `pay`, `relayerOr`, `Step.transact`, `Step.transactForAction` |
| §4.2 ETH in Aave mode, deferred credits | `pay`, `Step.claim`, `Step.claimFor`, `pendingOf` |
| §4.3 intents and Dutch auctions | `Intent.Order.Admitted`, `Intent.Auction.amountAt`, `Intent.Opens`, `Intent.Settles`, `Intent.Fill`; `Intent.filled` |
| §4.4 private RFQ | `Rfq.Checks`, `Rfq.Settle`; `Rfq.settled`, `Rfq.bound`, `Rfq.final` |
| §4.9 fill fee | `Intent.owed`, `Intent.FeeStep`, `Intent.FeeHistory`; `Intent.fee_cap`, `Intent.fee_rise_delayed` |
| §4.9 listing | `Step.registerPosition`, `Deployment.listable`; `registered_monotone` |
| §4.11 mode conversion | `Convert.otherMode`, `Convert.Run`; `Convert.converted` |
| §4.13 memos | `CtxArgs.memoHash` (only its hash is on chain) |
| §6.2 consolidation public values | `ConsStmt` |
| §6.3 consolidation relation | `RConsolidate` |
| §6.10 `consolidate` | `ConsStep`, `Step.consolidate` |
| §B.4 batch settlement | `BATCH_TAG`, `Slot`, `BatchSide`, `SlotChecks` (static reverts), `SlotSkips`, `SlotStale`, `AaveSkips`, `aaveCount`, `Settle`, `Step.settleVerified`; `batch_pays_only_settled` |

## Premises

Every premise is a hypothesis about one history, never an axiom, and never a statement about all
proofs or all hash inputs (`Premises.lean`).

* **`Extracted dep s`**: the ghost witness of each accepted proof satisfies the relation for
  its statement. This premise implies that each statement has *some* valid witness
  (`Extracted.noVerifierFailure`). Ordinary soundness bounds acceptance of a statement with
  no witness. Knowledge soundness must additionally produce a valid witness from a successful
  prover. The model assumes the recorded witnesses, and FV-3 (#42) tracks the missing link
  to the real protocol. For a batch the premise is per settled slot.
* **`HashPremises dep s`** has three parts:
  * `out` has no collision among the blocks the history hashes (`Observed`: the accepted
    witnesses, the leaves' openings, the tree of every prefix of the leaves). The comparison is
    tagged block against tagged block, and compress input against compress input
    (`CollisionFreeOn`, OPEN_QUESTIONS Q9).
  * An observed outer note commitment with an in-range share amount differs from the empty leaf.
  * Share limbs are injective below 2^128.
* **`CtxBinding dep S`**: premise K240, the truncated `ctx` keccak, has no collision on the
  contexts `S`.

The premises are satisfiable. `Example.termHash`, the free term algebra, has an injective
`out` that never gives zero.

### Environment

The model assumes the following about the world outside the pool:
* Tokens move exactly the amounts asked. The pool's balance checks reject fee-on-transfer
  tokens, and the model has no such tokens.
* Aave's `supply` and `withdraw` move exactly the amount asked, or fail (`Env.aaveFails`).
* aToken balances fall only through the pool's own withdrawals. They rise through `accrue`.
* An ETH push fails exactly when `Env.pushFails` says so, or when the pool's ETH balance is
  short. In either case the amount is credited to `pending`.

### Abstractions

* The pool state uses `rootOf` over all leaves. [Frontier.lean](SealPool/Frontier.lean)
  proves the equivalence of the incremental frontier algorithm and this full tree. The
  proof treats compression as a function. It does not verify EVM storage layout, the
  generated Poseidon code or the assembly that calls the path hasher.
* Lanes are not encoded:
  * a digest or key is one `D`, and a scope is one `Nat`;
  * the canonicity checks (`< p`), the limb split of `ctx`, scope and asset, and the
    KoalaBear-to-integer lift are not modelled (FV-2, #41).
* The verifiers are not modelled. A proof-carrying step is allowed for any statement, and the
  witness is a ghost argument.
* A batch pays each settled slot's fee separately in the model. The contract groups
  fees by token and relayer. See [batch payments](#batch-payments) for the comparison.
* Gas and the root proof of a batch are not modelled.

### Conditions for a direct exit

`directWithdrawal` constructs the model's steps for a positive ordinary note in
an idle position. A holder needs the note opening and key, the leaf index and enough
tree data to build a path, a distinct fresh dummy nullifier, room for three outputs
and a nonzero recipient. The call sequence assumes a root the pool can commit and
use. A real exit also requires an honest prover for the deployed keys, a verifier
that accepts the resulting proof, a gas-paying account, inclusion by the deadline
and an asset that transfers the exact amount. The note must stay live through
execution. A recipient that rejects ETH must later accept ETH when it calls
`claim` or someone submits `claimFor` on its behalf.

[`directAaveWithdrawal`](SealPool/DirectExit.lean) constructs the same two calls
for an ordinary Aave note. The position must be enabled and the reserve must
return the nonzero amount the pool computed before burning the shares. The
theorem accounts for the exact asset debit, payment or deferred ETH credit,
share burn and nullifier. In `SealPool.sol`,
a zero redemption or failed reserve withdrawal reverts a direct exit. The batch path
skips such a row, as it does when the redemption cannot cover its fee. An inexact
receipt reverts in either path. The ETH reserve also requires WETH unwrapping.

### What can change after the holder prepares a withdrawal?

[`preparedWithdrawal`](SealPool/PreparedExit.lean) fixes the statement, Merkle
path, two nullifiers, recipient and inclusive deadline at preparation. The pool
commits the root at a nonzero timestamp. Any finite sequence of successful
model calls may then run, including deposits, other spends, repeated commitments
and batches with skipped slots. [`History.extension`](SealPool/History.lean)
proves that old leaf and note indices, proof records and nonzero root timestamps
survive each call. This part needs no extraction or hash assumptions.

At inclusion the note must still be live. The dummy must remain unused and
distinct from the real nullifier. The tree needs room for three leaves. The
withdrawal proof uses the same opening, hash and extraction assumptions as
`directWithdrawal`. The caller may differ from the recipient. For Aave, the
redemption amount comes from the reserve **at inclusion** and the withdrawal
must succeed. In the exact-transfer model, a positive quote at preparation
suffices for the nonzero check at inclusion (`AfterCommit.positive`).
The exit theorem bounds the payment below by the quote at preparation. Settlement marks exactly the two nullifiers in the
statement. A failed ETH push credits the recipient. After the
deadline, `DirectExit.expired` rules out a successful direct step.

The result applies to one chain history. It gives no guarantee of inclusion,
resistance to a reorganisation, market liquidity or acceptance of concrete
proof bytes. The [Foundry comparison](../../seal-pool/packages/contracts/test/seal/SealPoolReal.t.sol)
uses the real direct verifier, a seeded proof and a mock Aave reserve. It
submits the original calldata at expiry after another private payment, a new
root and a reserve price increase. A separate test checks rejection one second
after expiry and verifies that neither nullifier was marked.

From the repository root, run `just formally-verify`, then
`just test-contracts --match-contract SealPoolRealTest --match-test test_prepared_exit_`.
The axiom report above includes the general theorem and the concrete Aave example.

### Underlying assets across calls

[SettlementOrder.lean](SealPool/SettlementOrder.lean) proves that for a
nonzero public output, recording the spend and paying out in either order
gives the same final state or the same failure in the atomic model. This
lets the model record first even when a batch waits for reserve success.
The theorem does not describe intermediate EVM calls, gas, or split rounding.
The Solidity tests observe the share supply during each withdrawal.

[AssetFlow.lean](SealPool/AssetFlow.lean) records the calls leading to each
reachable state. For each token, including ETH, `AssetFlow.Trace.exactly`
proves the following equality from construction through any finite sequence
of successful calls.

    completed payouts including fees + pending ETH credits
      + idle shares + remaining Aave balance
      = deposits in both modes + reserve interest and donated aTokens

The left side counts a failed ETH push as a credit until the payee claims it.
For other tokens the credit term is zero. A donation to the idle balance
creates no shares and contributes nothing to either side. The equality
uses the model's exact transfers and reserve movements. It needs no proof
extraction or hash premise.

With those premises, `AssetFlow.Trace.liveBound` bounds completed payouts,
credits, live idle shares and the aggregate quote for all live Aave shares
by the same funding total. This is a pool-wide bound for each token. It
does not establish who may spend a particular note. A holder can receive
notes from others, and Aave shares can earn interest.

### Aave share pricing

[`AaveRate.lean`](SealPool/AaveRate.lean) compares the rates before and after a
successful deposit or redemption by cross multiplication. Each rate includes
one virtual asset unit and 1,000,000 virtual shares. Both rounding operations
preserve or increase the backing per share. The immediate redemption quote for
just-minted shares is at most the deposit. The last result assumes no change of
state between deposit and quote. These calculations use natural numbers.

[SplitRedemption.lean](SealPool/SplitRedemption.lean) extends the comparison
to partial redemptions. `AaveRate.Burns.bound` proves that their gross sum
cannot exceed the initial quote for the same total share count. Between
burns, the position's supply and reserve balance must stay unchanged.
`AaveRate.splitRoundTrip` applies this to at most the shares just minted,
from any state with the supply and reserve that the deposit left.
In [the example](SealPool/ExitExample.lean), one burn returns 100 units.
Two burns return 40 and 59, leaving one in the reserve. This models the
redemption calculation with exact debits. The scaled reserve analysis
below treats a different rounding rule.

[`AaveRate.step`](SealPool/AaveStability.lean) lifts the comparison to the
rounded redemption quote for a fixed number of shares. It handles every
successful call, including skipped rows and multiple payouts in one batch.
`AfterCommit.quote` then gives a lower bound across any number of calls. This
assumes exact reserve credits and debits and nonnegative accrual. It says
nothing about whether the holder still owns the shares or can get included.

The [scaled reserve fixture](../../seal-pool/packages/contracts/test/seal/mocks/MockAave.sol)
rounds the credited units down, the debited units up and the balance read
down. For that arithmetic, [`ScaledReserve`](SealPool/ScaledReserve.lean)
proves a separate bound. At a fixed positive index, an incumbent who keeps
their shares can lose at most `ceil(index / 10^27)` smallest underlying units
of quote **per** other supply or redemption. The proof includes rounding of
the share amount and both balance reads.

For a new depositor, [`ScaledReserve.Payout.roundTrip`](SealPool/AavePayout.lean)
also bounds one immediate redemption at the same index. Even if the reserve
already holds fractional units, the recipient and fee beneficiary together
receive at most the deposit when redeeming up to the newly minted shares.
The proof uses the scaled supply and the capped recipient amount. It does
not extend the consecutive burn result to the scaled reserve.

[`ScaledReserve.History.exit`](SealPool/ScaledHistory.lean) allows a
nondecreasing positive index between calls. Add the ceiling above at each
supply or burn, using that call's index. If the original quote exceeds this
sum, a holder who retains their shares has a positive quote of at least the
difference. For example, with two calls at indices of 1.1 and 1.2 times
`10^27`, an original quote of 100 still quotes at least 96. Accrual alone
costs nothing. The estimate need not be tight and gives no positivity
guarantee for smaller quotes.

`ScaledReserve.debit_le` derives that the rounded-up debit fits the scaled
balance from the share bound. The Solidity test `testFuzz_scaled_history_exit`
checks six pairs of other deposits and withdrawals with changing indices,
then redeems the retained shares. It uses the mock reserve and verifier.
Liquidity, inclusion, losses, overflow and equivalence to the deployed
reserve remain separate checks.

The [quote arithmetic proof](SealPool/QuoteArithmetic.lean) checks the corresponding
unsigned 256-bit additions, multiplication and division. For any reachable state,
assuming extraction for accepted proofs, the supply of each position plus the
virtual shares is below 2^160. This follows from the tree capacity and the range
of each recorded note. The result leaves room for both price calculations under
the following sufficient conditions, in the token's smallest units.

* For deposits of at most 2^96, the multiplication fits. The aToken balance plus
  one must fit in 256 bits. The separate checks on the number of shares minted
  still apply.
* For redemptions of fewer than 2^128 shares, an aToken balance below 2^128
  suffices. This is an assumption on the external balance at the time of pricing.

These bounds do not change what the contract accepts. For a specific quote with
both adjusted balances positive and in range, `QuoteArithmetic.exact_iff` gives
the exact input limit. Divide the largest unsigned 256-bit integer by the
adjusted multiplier, rounding down. The proof covers the expression in the
source. The actual balance reads, reserve transfers and compiled implementation
still need independent checks.

### ETH delivery and claims

A rejected push records a deferred payment. A later successful claim records a
second payment for that same obligation. Adding both entries overstates what
the pool paid. [Credits.lean](SealPool/Credits.lean) sums successful ETH deliveries
and counts a failed push only while the credit is outstanding.

For every address and every modeled execution from construction,
`Credits.History.exactly` proves

    ETH sent + outstanding ETH credit = ETH due from the calls

`Credits.owed` derives the right side from the statements, the redemption prices
and the fee recipients. It uses the caller as the action recipient, applies the
direct relayer fallback, and uses ordered batch replay and grouped fees for settled
rows. A claim adds nothing to this side. The same address can receive both parts.
`Credits.reachable` covers every reachable state. If a caller with a nonzero credit
accepts ETH, `Credits.History.collect` constructs a claim that completes delivery
and rules out another immediate claim by the same address.

For any submitter, `claimFor_iff` equates a push to the payee's own claim
with the same payment outcome. `claimForReady` delivers the entire credit
to an accepting payee and preserves every other credit. `claimForRejected`
excludes a successful step if the payee rejects ETH. After delivery,
`Credits.History.collectFor` rules out both an immediate claim by the payee
and another push to that payee from any caller.

For an ETH rescue, the deposit address counts its balance plus its outstanding
credit. `Credits.claimFor_rescueQuote` proves that a successful push preserves
the fee check and the amount available to the signed destination. It uses the
change in recorded ETH deliveries as the increase in the address's balance.
`Credits.rescue_order` proves that quoting first and collecting first admit
the same pool states and net payouts, including when there is no credit.
`Credits.rescueReady_iff` characterizes the result for a reachable pool.
The fee and a positive net payout must sum to the balance plus the credit.
Only an address with outstanding credit needs to accept a pool payment.

The model includes successful calls. It assumes the payment outcomes supplied by
the environment. It does not verify external code, atomic rollback in the EVM,
transaction inclusion or the generated verifier. Two Solidity tests exercise
those accounting checks on the pool using the mock direct verifier and the
real 16-slot batch fixture respectively.

```sh
just test-contracts --match-test 'testFuzz_eth_credit_history|test_batch_credits_survive_failed_claim_and_replay'
```

### Batch payments

[`BatchPayout.replay_iff`](SealPool/BatchPayout.lean) relates an executable
replay to both directions of the `settleVerified` transition. For the given
state, environment and decoded slots, a successful replay gives exactly one
final state. A failed replay means there is no successful step. A single
invalid static check rules out the entire batch, even on a skipped row.
The Aave cap includes skipped rows.

[`BatchPayout.replay_inTime`](SealPool/BatchExpiry.lean) compares replay with
the same ordered rows after removing those past their deadlines. It fixes the
starting state and block time. Rows at the deadline stay in the batch. The
original batch must fit both caps, every removed row must pass its static
checks and at least one row must remain. Under those conditions, the two
replays agree on failure or return the same post-state, ordered payouts and
statuses of surviving rows. The proof filters statuses by row index because
an unknown root takes precedence over expiry. `expired_rows_isolated` gives
the same equivalence for the model's pool steps. If every row has expired,
`all_expired` proves that an enabled batch meeting its static checks can
execute with no change of state.

The comparison concerns the pool loop after verification. Removing a row
changes the certified input. The theorem gives no permission to edit a proof
or reuse it on another input. Gas costs, transaction inclusion, external
contract behavior and agreement with deployed bytecode remain separate checks.

The [Solidity comparison](../../seal-pool/packages/contracts/test/seal/BatchSettlement.t.sol)
runs all 256 patterns of eight ETH withdrawals. Each row is at its deadline or
one second late. The test compares the filtered and original calls from the
same snapshot and checks the commitment root, leaf count, asset balance,
shares, fees, recipients and both nullifiers per row. It uses a digest verifier
to bind the two different input lists in the fixture. `just test-batch-payouts`
separately checks the fixed certified batch against the Lean replay.

[`BatchStatus.classify`](SealPool/BatchStatus.lean) applies skip reasons in
pool order. A missing root takes precedence over expiry, followed by spent
nullifiers, an early refund and finally a failed Aave redemption. The replay
uses the state left by earlier rows, including the current shares and assets.
`BatchPayout.settlement` proves that each settled row appends three leaves
and one accepted proof. If all rows skip, the whole state stays unchanged.
Only settled rows with public output pay anything. Every fee fits the assets
redeemed and every positive fee names a nonzero relayer.

The grouped schedule pays the recipient first. It accumulates positive fees
until the token or relayer changes, then flushes the previous fee. It pays the
last run at the end. For each token and payee, this schedule owes exactly the
increase in the model's payment log, including deferred ETH. The proof uses
natural numbers. It does not establish equivalence of callback behavior, gas,
integer overflow, availability or compiled code.

Run `just test-batch-payouts` from the repository root after `just install`.
The [Forge tests](../../seal-pool/packages/contracts/test/seal/SealPoolBatch.t.sol)
verify a 16-slot proof with eight occupied slots. ETH payees reject transfers
so that every payment produces a deferred credit or a token transfer event.
The [Lean check](evidence/CheckBatchPayout.lean) reads the public values and
side data from the fixture and the pre-call root timestamps, spent flags and
block time from Forge. It compares the skip events in order, the settlement
counts, the increase in leaf count and each payment in order by token, payee
and amount.

| Starting state | Settled | Skipped | Leaves added |
| --- | ---: | ---: | ---: |
| Both roots known, all inputs available | 8 | 0 | 24 |
| Only the first root committed | 1 | 7 | 3 |
| One input spent, exactly at expiry | 7 | 1 | 21 |
| Replay one second later, all inputs spent and expired | 0 | 8 | 0 |

This fixture uses idle ETH and a mock ERC-20. One row has no public payout.
The fixture has distinct nullifiers across rows. The check refuses a fixture
that would require updating another row's pre-call spent flag. It exercises
the classifier and grouped payment schedule. Witness extraction and a
comparison of the full state remain separate obligations. The Aave and early refund branches need separate comparisons.

## Goals (over reachable states)

| Goal | Statement | Status |
|---|---|---|
| 1 Authorization | `Goal_authorization` | **proved** (`authorization`) |
| 1 Refund delay | `Goal_refundDelay` | **proved** (`refundDelay`) |
| 1 Refund per payment | `Goal_refundPerPayment` | **proved** (`refundPerPayment`, Q10) |
| 2 Single spending: nullifiers | `Goal_nullifiersOnce` | **proved** (`nullifiersOnce`), no premise |
| 2 Single spending: leaves | `Goal_singleSpending` | **proved** (`singleSpending`) |
| 3 Conservation | `Goal_conservation` | **proved** (`conservation`) |
| 3 Assets by token | `AssetFlow.Trace.exactly`, `AssetFlow.Trace.liveBound` | **proved** for [completed payouts and remaining obligations](#underlying-assets-across-calls) |
| 3 Partial redemptions | `AaveRate.Burns.bound`, `AaveRate.splitRoundTrip` | **proved** for [consecutive burns](#aave-share-pricing) with exact reserve debits |
| 3 Idle backing | `Goal_backingIdle` | **proved** (`backingIdle`), no premise |
| 3 ETH delivery | `Credits.History.exactly`, `Credits.History.collect`, `Credits.History.collectFor` | **proved** for each [payee and history](#eth-delivery-and-claims) |
| 3 Aave backing | `Goal_backingAave` | **proved** (`backingAave`), for every state |
| 3 Aave rounding | `AaveRate.step`, `AaveRate.roundTrip`, `AfterCommit.quote`, `ScaledReserve.History.exit`, `ScaledReserve.debit_le` | **proved** for exact transfers, with a separate cumulative bound for the scaled fixture |
| 3 Aave quotes | `QuoteArithmetic.deposit`, `QuoteArithmetic.redeem` | **proved** under the [input bounds](#aave-share-pricing) |
| 4 Payouts | `Goal_payoutsBound` | **proved** (`payoutsBound`). Claims deliver the full ETH credit to its owner. With `CtxBinding`, `paidTo_intended` identifies the payee in the proof context. |
| 4 Batch fees | `BatchPayout.settlement` | **proved** for [amounts per token and payee](#batch-payments) |
| 5 Exit: the note is unspent | `Goal_exitUnspent` | **proved** (`exitUnspent`) |
| 5 Exit: no operator | `Goal_exitLive` | **proved** (`exitLive`), with a concrete witness (`DirectExit.valid`) |
| 5 Aave exit | `directAaveWithdrawal` | **proved** for a positive quote and a successful reserve withdrawal |
| 5 Withdrawal after other calls | `preparedWithdrawal` | **proved** for a committed root under the inclusion conditions above |

Goal 6 (unlinkability) is a property of the proofs' zero-knowledge, not of this model.

**Other proved results:**
* Merkle completeness and binding (`member_pathOf`, `member_binding`).
* `Frontier.fold_root` computes the same count and root by successive insertions
  from the empty frontier for every list of at most 2^32 − 1 commitments. No
  collision-resistance assumption is needed. `Frontier.insertLeaves_agree` also
  proves agreement on failure at capacity for a sequence of outputs.
  `Frontier.reachable_root` derives the bound from `Reachable`, including batches
  with skipped rows, and equates the replayed root to the state's `currentRoot`. The
  [Foundry comparison](../../seal-pool/packages/contracts/test/seal/SealPoolFrontier.t.sol)
  checks the real pool's occupied branches, current root and committed roots against
  a bottom-up rebuild after each of 33 deposits, including repeated commitments.
  Synthetic frontier states exercise a 31-level carry, the final insertion and
  rollback of the first two outputs and both nullifiers when a third output
  exceeds capacity. These tests use the real Poseidon contracts and the pool
  test suite's mock proof verifier.
* `SpendBinding.authorizedOpening` binds an enabled input of the spend relation to the
  creator's note at its Merkle index. Under collision resistance on the compared blocks,
  exclusion of the empty leaf, and injective share encoding within range, the position
  and share count agree and the witness key authorizes the ordinary spend, claim or refund.
  `History.reachable` supplies the corresponding snapshot for each accepted proof,
  including consolidation and settlements that skip rows. It uses extraction to
  show that the commitment list matches the creator openings and that every opening
  is in range. The timestamp of a recorded root is at least the insertion time of
  every note in its prefix.
* `History.opening` uses the observed blocks, the hash premises and extraction to
  bind each enabled input to its indexed note in the final log. Both the spending
  key and the refund delay follow from this opening. A later duplicate commitment
  cannot borrow the earlier payment's timestamp.
* `SpendBinding.sameLeafNullifier` proves that two enabled relation inputs spending the same
  leaf at successive append-only snapshots produce the same nullifier in one scope. A pending
  claim and refund may use different keys. The proof uses the observed hash blocks and
  excludes an empty opening in the earlier snapshot.
* Two leaves of one pending commitment have two nullifiers (`pendingNullifier_perLeaf`, Q10).
  In every reachable state, `nfInv_reachable` identifies the marked nullifiers exactly
  with those of accepted proofs. Under witness extraction and collision resistance on
  the observed blocks plus the two blocks of the candidate nullifier, a matching mark
  must come from an enabled input consuming this index (`LiveNullifiers.lean`). That
  excludes both a pending claim or refund at another index and any dummy input.
* Listing is add-only (`registered_monotone`), and spent nullifiers stay spent
  (`spent_monotone`).
* `SingleSpending.lean` preserves input order and multiplicity when filtering
  the public nullifier log down to enabled inputs. Two spends of the same index
  have comparable root snapshots and the same nullifier, contradicting
  `nullifiersOnce`.
* `Conservation.lean` matches each enabled input to the position and shares of
  its indexed note. Disabled inputs contribute zero. Removing each consumed index
  exactly once from the sum of all notes leaves the outstanding supply of that
  position. This also proves an individual live note fits in the supply.
* `IdleBacking.lean` proves that each idle balance still covers outstanding shares and all
  ETH credits at every step. A redemption reserves enough for both the recipient and the
  fee. A failed ETH push converts the amount to a credit. A successful `claim` removes
  exactly that caller's credits, even if several payments had to be deferred.
  `claimReady` constructs this step for any nonzero credit whose caller accepts ETH and
  proves that every other caller retains their balance.
* `DirectExit.execute` constructs `commitRoot` and a fee-free `transact` from any
  sender. The contract-level goal assumes sufficient shares, balance, tree capacity
  and fresh nullifiers. For a note in the protocol's share range, `DirectExit.valid`
  proves that this same transaction has a witness satisfying `RTransact`. The path
  is computed from the current leaves.
* `directWithdrawal` combines these results with `History.reachable`, `conservation`,
  `exitUnspent` and `backingIdle`. Given the live, positive idle note and its opening,
  the hash and extraction premises, capacity and a distinct fresh dummy, it derives
  the committed leaf, share range, sufficient supply, balance coverage and freshness
  of the real nullifier. The final state is reachable,
  the shares are burned, the nullifier is marked, and exactly one payment is added.
  A failed ETH push adds the payment to that recipient's credit.
* A per-call description of every step's effect on the bookkeeping (`step_spec`, `settle_spec`).

**Non-vacuity.** `Example.run` holds for any hash whose `out` is injective and never gives zero.
`Example.nonvacuous` instantiates it with no hypotheses left. The run is: list token 5 as idle,
deposit 100, `commitRoot`, a private transfer of 60 with a dummy input, then a withdraw of the 60
to address 3 against the uncommitted root. It is reachable, `Extracted` and `HashPremises`
hold, and the only payment is 60 of token 5 to address 3. The consumed indices are
exactly `[0, 1]` with no repeats and 40 live shares remain in position 5.

`Example.oneClaimed` instantiates both live-note results with no remaining assumptions.
Two deposits of 100 shares have identical pending commitments. The recipient spends the
first leaf into ordinary notes of 60 and 40 shares. Only index 0 is consumed. Its pending
nullifier is marked, while the second payment and the ordinary 40-share change note have
unmarked nullifiers.

`Example.refundAtDeadline` refunds the first of two identical commitments against
a root committed before the second deposit. The first refund occurs exactly at the
delay boundary. The newer payment is still too young to refund and its nullifier
remains unmarked.

`Example.deferredExit` uses the same term hash to demonstrate a withdrawal of
100 ETH units from a sender distinct from the depositor and the recipient. The
recipient first rejects ETH and then successfully claims the entire credit.
The example has a valid transaction witness and no remaining premises.

`Example.preparedAaveExit` fixes the withdrawal at a one-leaf root. A second
deposit doubles the supplied assets from 100 to 200 and interest adds 14.
The proof for the original 100 million shares still works at the deadline.
The holder receives ⌊100 × 215 / 201⌋ = 106 units. The reserve retains 108
units and the other holder's 100 million shares remain outstanding.

`Example.deferredAaveExit` starts with a deposit of 100 ETH units into an empty
reserve and a credit of 100,000,000 shares. Seven units of yield bring the
balance to 107. The holder redeems all shares for ⌊100 × 108 / 101⌋ = 106 units,
leaving one unit in the reserve. The first payment fails and the recipient
claims all 106 units. Lean checks the entire sequence without extra hypotheses.

## Adapters

Three adapters have theorems of their own. Each models a successful call as the checks
in the Solidity function and the pool steps it makes, with the adapter as `msg.sender`.
A revert undoes the whole call, so it is not a step.

* [RFQ](SealPool/RfqSettlement.lean) (§4.4). `Rfq.settled`: a settled trade spends four
  fresh, distinct nullifiers and appends both proofs' outputs, with each side's agreed
  note at a fixed place. The pool pays or credits only the taker's relayer, for exactly
  the fee from an idle position. `Rfq.bound` rules out settling a leg under different
  terms unless the trade hash or context hash collides. `Rfq.final` rules out reusing
  either leg in the resulting state. `spent_monotone` preserves the spent nullifiers
  through subsequent pool calls.
* [Intent price and fee](SealPool/IntentPricing.lean) (§4.3, §4.9). The price stays between
  the floor and the start, never rises, and rounds up for the owner by less than one unit.
  The fee comes on top of the owner's credit and is at most 25 basis points. No sequence
  of calls exceeds that cap, and a rise takes effect at least 14 days after the manager's
  latest `setFee`, which named that rate. The model assumes the scheduled timestamp
  fits the contract's `uint64` field.
* [Intent fill](SealPool/IntentFill.lean) (§4.3, §4.9). `Intent.filled` covers any number of
  orders in one call. Every owner gets one note in the position they chose. `AllBought`
  tracks deposits from the end of the solver callback, so each note's shares use the
  owner's credit and the pool state just before that deposit. The adapter keeps exactly
  the fees. ETH above the previously accrued fees covers every ETH credit, every ETH fee
  and the solver's refund. Two orders that spend the same note cannot fill together.
* [Conversion](SealPool/ConvertSettlement.lean) (§4.11). `Convert.converted`: everything the
  shares redeem for is redeposited to the precommitment in the proof, in the same token's
  other mode, except the relayer's fee. The adapter's pending ETH credit is unchanged.

`AdapterExample.runs` has one run of each from a reachable state, with the free term hash
and no hypotheses left. They are a trade with a relayer fee, a conversion from idle to
Aave, and an ETH purchase halfway through an auction. The spend relation holds for every
proof in them. After building, run `lake env lean evidence/AdapterAxioms.lean`.

These results are about the model. They assume:

* the compiled adapters behave like the model, which the Foundry suites test and Lean
  does not prove;
* tokens move exactly the amount asked. The intent adapter checks this for buy tokens;
* while a solver's callback runs, any pool calls may happen but the intent adapter's
  balances do not fall. All of its state-changing functions are non-reentrant;
* a conversion does not name the adapter as its own relayer. If it did, the fee would be
  redeposited for the owner too.

For deposit addresses the model covers the ETH rescue quote and optional pool
claim. It excludes the proxy, signature checks, nonce, sweeps and outgoing
transfers to the submitter and recipient.
The call adapter, route solver, sponsored deposits and margin contracts have no
theorems here.

## Circuit integrity and witness hiding

`SealPool.OpeningBinding.openingCollision` reduces two distinct serialized leaves
at the same index, height and root to a collision among the actual hash inputs
of the two paths. This includes the Keccak child ordering and 32-byte digest
split. For both direct P100T circuits, `SealStark.CompressedQueries.binding`
extracts these paths from two accepted compressed query bundles. Their draws
and sibling streams may differ. If any two queried rows have the same tree,
projected address and root but different bytes, the theorem identifies a pair
of distinct inputs on the paths with the same hash. The model checks repeated
rows, consumes the input trees' siblings in triples, then consumes each FRI
tree's siblings in order and requires the cursor to reach the end.

From `arklib/`, run
`lake env lean --run ./CheckCompressedProofs.lean ../../../seal-pool/packages/contracts/test/fixtures/seal`
to replay four direct Rust proofs and a 16-slot settlement proof. The checker
derives the Fiat–Shamir challenges from
public values, proof bytes and the runtime data contract's domain separators.
For direct proofs it checks field rejection sampling, the 22-bit query grinding
witness and all seventeen query draws against the saved transcript. It then reconstructs DEEP
evaluations, omitted FRI values and the final evaluation using the derived
challenges. It hashes the resulting leaves using VCVio's Keccak and checks
all six transact or seven consolidate roots. The build compares the generated
sorting and Merkle procedures with their source template. A proof relating
their EVM memory operations to the functional frontier is still required.

For the settlement proof the replay checks the 24-bit grinding witness and
keeps the 20 raw 32-bit transcript draws. It clears the saved query words in
both path claims to all ones, reconstructs them from the low 24 bits of the
draws and compares each entire claim head with its fixture. It runs the
duplicate-row checks before checking both split paths and the inline path,
including consumption of the sibling streams.

`SealPool.ShareRows.scheduledConservation` proves that the input shares equal the
output shares plus the public payout for transact (2 inputs, 3 outputs) and
consolidate (8 inputs, 1 output, zero payout). The proof follows each share register
through eight range rows, sums the signed commitment rows modulo KoalaBear and
applies `SealPool.ShareCarries.sharesConserved` to lift the carry equations to
integer equality. The Rust integration test `share_schedules` checks the Lean
row positions, offsets and selectors against both AIRs' periodic columns.

`Soundness.lean` checks the numerical terms in SOUNDNESS §5 for direct transact
at P100T. At agreement threshold 17295 the Johnson list bound is 286. Each
individual term clears 105 bits. The interactive sum has its own, lower bound.

Build the separate Lean package in `arklib/` with `lake build` in that directory.
It pins ArkLib and its dependencies in its Lake manifest.

* `SealStark.ShareGates.conservation` derives the row theorem from KoalaBear
  field equations, including Booleanity of the 16 range lanes and 21 carry bits.
  It reuses the primality certificate and field from ArkLib's CompPoly dependency.
  Its conclusion supplies the balance equation used by the note-binding proof.
* [Balance.direct, Balance.packed and Balance.consolidation](arklib/SealStark/BalanceStatement.lean)
  derive that integer equality from vanishing Rust expressions on a single trace.
  The [exporter](../../crates/seal-core/tests/note_gates/balance.rs) finds each
  expression by its compiled gate and body, then writes the original expression.
  [BalanceRows](arklib/SealStark/BalanceRows.lean) checks the initial selector,
  the transition factor and the signed coefficient on every row before the
  carries. The consolidation input column repeats every 64 rows while its
  single output selector spans the trace. All 21 carry bits are checked,
  including the carry whose lanes cross into the next row. Both profiles
  connect the eight rotations and any held registers to every input and
  output. The transact proof also checks the payout range and the eight
  public limbs starting at word 54. Packing those limbs gives the same
  payout as the canonical direct or 304-byte settlement slot. Consolidation
  has zero payout.

  From `crates/`, run `cargo test --locked --release -p seal-air --test share_schedules`
  and `cargo test --locked --release -p seal-core --test note_gates` to check the
  schedules and exports. After the Lean build, run
  `lake env lean ../evidence/BalanceAxioms.lean` from `arklib/`.
  The result concerns the values in the registers. It still needs a proof
  that deployed verifier acceptance supplies such rows and that the checked
  outputs are the notes the pool appends. It does not establish aggregation
  soundness or the success of a payout.
* [AssetRows.opened and AssetRows.packed](arklib/SealStark/AssetStatement.lean)
  tie that balance and the public asset to the same trace. The
  [exporter](../../crates/seal-core/tests/note_gates/asset.rs) reads six asset
  transitions for each circuit, two payout tests and six public words.
  [AssetRows](arklib/SealStark/AssetRows.lean) carries these words unchanged to
  the input commitment rows. On row 136 the eight bounded payout limbs sum
  to zero in the field exactly when the integer payout is zero. A positive
  payout names the asset in the extracted input note. A zero payout publishes
  six zero words. The packed version uses the canonical bytes of the same
  populated slot. `AssetRows.consolidation` connects each checked input to the
  common private asset on its trace.

  These results assume the input opening gates, the node hash relation and
  vanishing of the specified gates on the given trace. They do not prove
  asset registration, output openings, payment delivery or extraction from
  an accepted proof. Run the export check above and
  `lake env lean ../evidence/AssetAxioms.lean` from `arklib/`.
* [OutputRows](arklib/SealStark/OutputRows.lean) checks the two Poseidon
  rows for each of the three transact outputs and the consolidation output.
  The [exporter](../../crates/seal-core/tests/note_gates/output.rs) finds the
  32 public digest gates. The openings use the same asset register and
  range-checked shares as the running sum. The share selector at transact
  output rows is negative one. Only its nonzero value is needed.
  [OutputStatement](arklib/SealStark/OutputStatement.lean) gives the same
  result for a canonical populated settlement slot.

  [OutputRows.Checks.amounts](arklib/SealStark/SettlementAmounts.lean)
  constructs the `TransactSettlement.AmountRows` witness from the checked
  trace and the 76 public words. This covers both input commitment rows,
  including dummy inputs, and all three output commitments. It assumes the
  selected equations vanish. Merkle membership, key routing, the ledger
  snapshot and proof extraction are separate obligations. After the Lean
  build, run `lake env lean ../evidence/OutputAxioms.lean` from `arklib/`.
* [SettlementInputs](arklib/SealStark/SettlementInputs.lean) constructs
  `TransactSettlement.Extracted` for a direct transact trace. Both input
  positions use the path, key and flag from their actual rows, including
  dummy slots. It derives the ordinary and pending key equations, the
  refund bit, and the amounts above for a single set of 76 public words.
  `Checks.certified` proves the conditional authorization and integer
  share balance results, preserving the explicit collision alternatives.
  The pool supplies its snapshot and the node and zero hash rules.
  A note in this snapshot needs a precommitment, asset and share amount.

  [InputEvidence](arklib/SealStark/TransactSettlement.lean) recovers
  the owner and blind from the enabled input itself. The scoped
  nullifier uses the authenticated index. A pending claim and refund
  choose different key roles but use the same nullifier formula. For
  any creator opening of the indexed note, the same authorization must
  hold or the two ownership computations must exhibit a collision.
  The other alternatives identify a conflict between the trace and
  snapshot commitments, or between the two Merkle paths. No opening
  of an unrelated precommitment is needed.

  [SettlementTree](arklib/SealStark/SettlementTree.lean) supplies the
  recursive client premise from those gates. `sixteen_from_traces`
  covers the packed 16-slot route, with the public words in recursive
  order and the reference Poseidon permutation. Only settled slots need
  registered roots. The extraction premise still has to supply satisfying
  client traces, recursive sponge and re-export checks, and K, W and R
  rows for the authenticated claims. Run
  `lake env lean ../evidence/SettlementAxioms.lean` from `arklib/`.
* [RecursiveExtraction](arklib/SealStark/RecursiveExtraction.lean)
  decomposes that premise into 34 local implications for a single
  16-slot execution. `children` composes the ordered 8, 4, 2 and 1 pair
  layers from the 16 client checks. `assemble` connects their published
  digest to K's serialization and the W and R statement sinks. `packed`
  retains the authentication, pool snapshot and collision premises.

  `joint_bound` charges one shared exception plus the sum of the local
  failure bounds on the same experiment. The events can be correlated.
  `adaptive_bound` weights each trial by the probability of reaching it.
  Its hypotheses require coverage of every local failure and a bound on
  the joint event of reaching and failing each trial.
  An actual Fiat–Shamir reduction must still produce the accepted
  relations from the verifier, account for adaptive queries, retries
  and grinding, and bound every failure event and the extractor cost.
  Run `lake build SealStark.RecursiveExtraction` and
  `lake env lean ../evidence/SettlementAxioms.lean` from `arklib/`.
* [SettlementSnapshot](arklib/SealStark/SettlementSnapshot.lean) connects
  this result to one reachable pool state and a successful batch step.
  [BatchStates](SealPool/BatchStates.lean) reconstructs the state at
  each slot in order, using the same statuses and payment rows as
  `BatchPayout.replay`. Spent flags and balances can change between rows.
  The root registry stays fixed for this loop.

  `settle_packed` selects a prefix of the initial log for every settled
  slot and checks the deployment scope, expiry and refund delay. The same replay
  accounts for the grouped payouts. Skips require no membership or
  authorization claim. The statement
  decoder and scope comparison, a valid opening of the initial log,
  hash correspondence, canonical field checks and trace extraction are
  still hypotheses. The statement retains collision alternatives. It
  does not derive satisfying traces from verifier bytecode or prove
  equivalence to the EVM loop. Run
  `lake env lean ../evidence/SnapshotAxioms.lean` from `arklib/`.
* [BatchEffects](SealPool/BatchEffects.lean) determines the writes
  for the exact status list returned by a successful replay. Concatenate
  the settled slots' three commitments and two nullifiers per slot in
  wire order. These commitments are the entire new suffix of the tree.
  The nullifiers are distinct and previously unspent. The final spent
  set is exactly their union with the old set. Each position loses
  exactly the sum of its settled public share amounts.

  [SettlementEffects](arklib/SealStark/SettlementEffects.lean) expresses
  these changes in the public words of the packed statement. In the
  certified branch of `settle_packed`, the same traces that justify the
  inputs open all appended commitments. Mapping the extended list of
  notes back to commitments yields the final log. This does not provide
  opening keys for new precommitments or guarantee future spendability.
  The extraction, decoding and collision qualifications above still apply.
  From `arklib/`, run `lake env lean ../evidence/EffectAxioms.lean`.
* [DirectSettlement](arklib/SealStark/DirectSettlement.lean) uses all
  76 calldata words for the direct path. Two checked arrays read by
  the same trace are equal. Six little-endian 27-bit limbs determine
  the position. The eight 16-bit payout limbs give the same integer
  as the share balance. Each of the eight context limbs matches the
  corresponding 30 bits of the modeled context hash.

  `settle` selects a prefix from the reachable pool state and certifies
  the spent notes against that snapshot. It appends the three output
  notes from the same trace to the **full** log, even for an older root.
  [DirectEffects](SealPool/DirectEffects.lean) accounts for the fresh
  nullifiers, the shares burned at each position and each payee's
  receipts, including ETH still owed after a failed push. This covers
  the pool step shared by `transact` and `transactForAction`. [Adapters](#adapters)
  covers what three of the adapters do with it.

  The theorem assumes a successful modeled step, a log of notes,
  the public checks and hash functions, and satisfying
  trace equations. It retains the collision alternatives. Computing the
  Keccak preimage, extracting the trace from a proof and connecting the
  deployed runtime to the model remain open. From `arklib/`, run
  `lake env lean ../evidence/DirectSettlementAxioms.lean`. The example
  there witnesses the state effects for a failed ETH push with a free
  term hash. It does not supply an AIR trace.
* [ConsolidateSettlement](arklib/SealStark/ConsolidateSettlement.lean)
  binds all 93 checked public words to one successful consolidation.
  Trace equations carry one key across all eight inputs and the output. Each enabled
  input authenticates a note in the selected prefix or yields a specific
  path or commitment collision. In the first case, distinct public
  nullifiers imply distinct spent indices, even for two identical deposits.
  Padding contributes zero. The new note holds the sum of the spent shares
  in the same position and is appended to the full ledger.

  [ConsolidateEffects](SealPool/ConsolidateEffects.lean) proves that the
  eight nullifiers become spent and the pool's liabilities, reserves and
  payments stay unchanged. [An example](SealPool/ConsolidateExample.lean)
  reaches that transition with two identical 100-share deposits, six padding
  slots and a single 200-share output. It uses the free term hash.

  The theorem assumes the modeled step, a ledger of openings, public
  checks, scope encoding, the node hash and satisfying trace equations.
  The example witnesses the relation and state transition. Trace extraction
  from proof bytes, the context hash preimage and deployed code refinement
  remain open. Use the same axiom check as for direct settlement above.
* `SealStark.DirectRootGate.Layout.member` uses the emitted public-root
  equations for either direct P100T circuit. It derives the final gate of
  `NotePath.InputRows` from path data, the corresponding trace registers
  and vanishing of all eight exported lanes. The two transact inputs use
  rows 39 and 87. The eight consolidation inputs use offset 45 in each
  64-row block. The proof checks every consolidation selector entry.
  `checks_iff`, `reject_changed_lane` and `witness` characterize the gates
  and give both a rejection result and a construction for arbitrary
  public words. From `arklib/`, run `lake env lean ../evidence/DirectRootAxioms.lean`.
  [Scope and regeneration](../../docs/hash-based/SOUNDNESS.md#61-empty-merkle-leaves-and-backing).
* `SealStark.PathSchedule.Schedule.inputRows` reconstructs the 32 Merkle
  steps and both index counters from 54 more emitted equations. It keeps
  the direction bits shared between selection and index reconstruction.
  `Schedule.occupied` rules out a missing leaf unless the rows give a
  collision. `Schedule.ordinary` connects the same index to the published
  nullifier under the owner, amount, note, hash and publication hypotheses
  listed in the [row map](../../docs/hash-based/SOUNDNESS.md#61-empty-merkle-leaves-and-backing).
  From `arklib/`, run `lake env lean ../evidence/PathScheduleAxioms.lean`.
* `SealStark.PathSchedule.Schedule.ordinary_from_sparse` derives the
  ordinary input's commitment, position and published nullifier from
  one trace and one public word vector. It uses the two commitment rows,
  the key, the nullifier and the 32 path steps. The proof checks that
  these 36 permutation rows per input are distinct and within the trace.
  `Amount.Checks.gates` derives the eight range-checked limbs at CM from
  the bit, rotation and hold equations exported in `AmountData.lean`.
  `TransactOwner.correct` connects that NK secret to PK and follows
  the public refund bit and pending flag to the precommitment.
  `ConsolidateOwner.correct` follows the same register over the four
  transitions from PK to NK. `OwnerSchedule` counts three and two extra
  permutations respectively. The two concrete statements
  `transact_ordinary` and `consolidate_ordinary` require vanishing gates,
  creation of the referenced ordinary output and a matching snapshot.
  They retain the explicit collision alternatives.
  See the [row map](../../docs/hash-based/SOUNDNESS.md#61-empty-merkle-leaves-and-backing)
  and run `lake env lean ../evidence/InputSlotAxioms.lean` from `arklib/`.
* `SealStark.NotePath.ledger_conservation` connects that equation to a snapshot.
  At each enabled input it follows the commitment into a 32-level path, reconstructs
  the index from two 16-bit counters and looks up the creator's note. The eight
  range-checked limbs encode its exact 128-bit share count. The sum of those
  amounts equals the amounts in the public output commitments plus the payout,
  or the rows yield a compared commitment collision or an aligned path collision.
  The theorem uses the range, accumulation and carry equations to derive the
  balance and the input commitment gate to exclude a missing leaf. It assumes
  openings for the public output commitments. The Rust `note_gates` test
  checks the commitment equations and their activation rows in both direct
  symbolic AIRs. Extracting such a trace from verifier acceptance
  remains open.
* `SealStark.EmptyLeaf.rectangle` places every valid note opening of the
  zero sentinel in the counted input and output sets for the truncated
  permutation. `budget` gives probability at most q / 2^119 for q ≤ 2^100
  fresh observations of a uniform permutation in either direction, including
  the final block. This gives a conditional ideal-permutation estimate for
  the concrete empty-leaf assumption discussed in SOUNDNESS §6.1.
* `SealStark.OwnerRows.authorized_at` follows an enabled input from the
  spending key to the creator's opening at the authenticated index. For an
  ordinary note or pending claim, the key hashes to the recipient. For a
  pending refund it hashes to the refund key. A disagreement gives two
  distinct compared hash inputs with the same digest. The theorem assumes
  a satisfying set of modeled rows and the creator's opening at the
  authenticated position. The input commitment gate excludes the zero
  sentinel for enabled inputs. If the opened leaf differs from the snapshot leaf,
  `SealStark.NoteAuthentication.snapshot` identifies distinct inputs with
  equal digest at the same height on the two depth-32 paths. The symbolic AIR tests check the key, tag,
  flag and forwarding equations and their activation for both direct schedules.
* `SealStark.PendingNullifier.certified` also follows the pending key from
  NKP through the C register to the public NF. The creator's pending tag
  forces the pending bit unless the compared openings collide. Both index
  limbs are recovered from the 32 path bits. For a claim and a refund at
  the same index in append-only snapshots, `claim_refund` proves that the
  public nullifiers agree and that each spending key hashes to the party
  selected by the refund bit, or gives a collision among the compared
  ownership or note blocks. Both spends use the same five public scope lanes.
* [`TransactPending.claim_refund`](arklib/SealStark/PendingSlot.lean) applies
  that statement to both slots of the direct transact layout, including
  a claim and refund in different slots. Sixteen more equations from
  `pending_key_export` bind the pending key tag, scope, position words
  and digest selection. The index comes from the path. Each trace uses
  40 distinct permutations per input, including NKP. The theorem keeps
  the snapshot and creation hypotheses and the collision alternatives.
  It does not imply extraction from verifier acceptance or enforcement
  of the refund deadline.
* [`SettlementRoots.reachable`](SealPool/SettlementRoots.lean) derives a
  prefix of the commitment log and the pool scope for each accepted
  statement, without extracting a witness. In
  [`TransactPending.accepted_claim_refund`](arklib/SealStark/PendingHistory.lean)
  the two roots can therefore refer to prefixes in either order. The
  proof assumes that the public words match two successful records
  and that the commitment log has the supplied openings. The pool
  cannot have accepted the same nullifier twice, so successful claim
  and refund of one pending leaf require a discrepancy in the path,
  note or owner hashes. `Recorded.refund_delay` proves the seven-day
  delay from registration of the selected root in direct calls,
  actions and successful batch rows. This uses the public refund flag.
* [`Reads.recorded` and `packed_recorded`](arklib/SealStark/PendingStatement.lean)
  derive the selected fields from a single canonical 76-word row and
  the scope comparison. The packed version follows the four-word
  decoder and recovers the exact batch bytes before padding. Both
  require acceptance of the corresponding modeled statement. The
  refund gate makes the pool's nonzero test and the circuit's test
  for one agree. From `arklib/`, run
  `lake env lean ../evidence/PendingSlotAxioms.lean`.
* `SealStark.OrdinaryNullifier.certified` checks ordinary nullifier derivation
  in transact and consolidation. The transact C register crosses seven
  transitions. Consolidation feeds the key directly into NF and selects the
  correct public digest with its eight periodic coefficients. For the same
  ordinary leaf, position and scope, `same_leaf` gives equal public nullifiers
  across either schedule or a collision in the compared PK, ownership or
  note-commitment blocks. The test checks all eight consolidation selectors
  at each input's NF row against the symbolic AIR and periodic columns.
* [`SpendOpening.Checked.unique`](arklib/SealStark/CheckedSpends.lean)
  compares enabled inputs at the same tree index. Either they belong to
  the same accepted record and slot, or two distinct inputs to the concrete
  hash have equal outputs. It covers transact, packed transact and
  consolidation, including pairs within one record. Each input can have
  a different trace and root. The proof derives the openings from the
  selected equations, uses the recorded prefix for each root and checks
  the published nullifier against the record. It assumes reachable model
  state, matching public words and scope, and agreement on the node hash
  and zero leaf. The source checks include the 93-word consolidation
  layout. To inspect the dependencies, run
  `lake env lean ../evidence/AcceptedInputsAxioms.lean` in `arklib/`.
* `SealStark.PermutationRows.canonical_digest` proves that every satisfying
  Poseidon1-16 row has the digest obtained by solving its equations in column
  order. The Rust test checks all 148 permutation assertions in both direct
  symbolic AIRs. Each equates a new column to an expression that reads only
  earlier columns of the same row. This gives a unique solution for every
  16-lane input.
* `SealStark.PoseidonRows.digest_eq_hash` proves that the 148 dense
  equations force columns 148–155 to equal the first eight lanes of the
  4/20/4 Poseidon1 permutation, for every input and every set of round
  constants. At each full round the row commits all post-MDS lanes. At
  each partial round it commits only lane zero's cube. The Rust test
  constructs the dense equations from the pinned round constants and
  circulant column. Its symbolic compiler assigns every equation the same
  expression node as the corresponding equation in each direct AIR and
  Plonky3's optimized AIR. This comparison relies on the compiler's
  normalization of field expressions.
  `PoseidonRows.output_note_opens` applies the dense result to
  consecutive CM1 and CM rows. Under the active lane, range and publication
  equations, the public digest opens to a note with the trace asset and the
  integer share amount reconstructed from the eight 16-bit limbs.
* `SealStark.SparseRounds.Direct.satisfies` proves that the optimized
  4/20/4 schedule implies the dense equations above. The Lean kernel checks
  the basis and constant identities for all twenty partial rounds against
  the exported KoalaBear parameters. The proof works for any row satisfying
  the sparse equations, including rows produced by other implementations.
  `Direct.output` gives all sixteen output lanes and `Direct.digest` gives
  the first eight. A second Rust comparison checks the 148 equations in
  each direct symbolic AIR independently of the Solidity compiler. The
  translation from Rust expressions to Lean, native machine code and
  generated Solidity still require refinement. See
  [SOUNDNESS §6.2](../../docs/hash-based/SOUNDNESS.md#62-sparse-poseidon1-rounds)
  for the invariant, regeneration commands and proof dependencies.
* `PoseidonRows.permute_bijective` checks the inverse of the concrete
  KoalaBear MDS matrix and proves that every round is bijective on the full
  state. `digest_fiber_card` gives exactly `p^8` unrestricted inputs for each
  eight-lane digest, including zero. An enabled positive-share note opening
  the empty leaf would have to satisfy the additional note encoding and
  nested commitment constraints analyzed in `EmptyLeaf`.
* `SealStark.LogUp.root_budget` bounds a false field balance or a denominator
  pole for a fixed list of unbalanced settlement traces under independent
  uniform quintic challenges. It uses ArkLib's signed net multiplicities,
  with at most 2^20 terms per trace. For up to 48 candidate traces at the
  Ethereum root the exceptional fraction is at most 2^-126. The eight-slot
  reference allows up to 154 candidates at 2^-124. Separate lemmas model additive and
  exclusive fraction pins, accumulator transitions and missing table entries.
  The recursive setup and key builder check per-bus payload widths and the
  declared query-weight height bound. Per-AIR weight and selector constraints,
  joint list extraction and adaptive Fiat–Shamir security remain obligations.
  `SealStark.LogUpTranscript.root_challenges` transfers the bound to both
  consecutive quintics from a fresh first digest and the same refill oracle.
  It adds at most 2^-136 for exhausting 32 words and (3c+3)/2^256 for refill
  inputs that repeat or hit a fixed prior cache of size at most c. The build
  checks the sampler bodies and draw order against the generated 16-slot root verifier.
* `SealStark.transactBatching` and `SealStark.consolidateBatching` specialize
  ArkLib's Johnson curve theorem to both direct P100T circuits. Transact batches
  498 opening words on 524288 positions with agreement threshold 17295.
  Consolidation batches 496 opening words on 1048576 positions with threshold
  34816. For each circuit, outside one exceptional set, every candidate meeting
  its agreement threshold has exact power agreement. A uniform challenge in a
  field of size p^5 lands in that circuit's exceptional set with probability
  at most 2^-105. `SealStark.KoalaDomains` instantiates the field, its cardinality
  and the two generator-shifted evaluation domains with CompPoly's KoalaBear
  and its quintic extension X^5 + X^2 − 1. It also proves the eight quotient
  coset nodes are distinct and nonzero for both direct trace sizes.
* `SealStark.KoalaDomains.batchClient` proves the same 2^-105 opening-batching bound
  for the 498 reductions on the 262144-position P100 client domain at threshold 11926.
  `SealStark.QuerySampling.batchClientTuples` counts the low-bit query and grinding
  samples that succeed for any fixed agreement set below that threshold. Their fraction
  among independent uniform field draws is at most 2^-105 for one attempt.
* `SealStark.traceMaskCoupling` proves the witness-independence step for a single
  trace column in ZK §5 L2. For two witness polynomials it constructs a bijection
  on all degree-bounded masks that preserves the observed residue. Uniform masks
  therefore give identical distributions for these observations. The observation
  polynomial must be monic, coprime to the trace vanishing polynomial, and have
  degree within the mask budget.
* `SealStark.OpeningSimulator.simulates` gives a public simulator for the
  joint trace and quotient data openings at fixed points and challenges. It
  interpolates the public AIR quotient over the query points and the whole
  conjugacy class of the out-of-domain challenge, then splits its coefficients
  in the commitment basis and samples the correlated chunk masks. The proof
  couples all columns and chunks even when a query lies on a chunk coset.

* `SealStark.ClientOpenings.dataOpenings` instantiates that simulator with the physical
  client domains, five coefficient lanes and eight chunk nodes. The witness-dependent
  premise is the AIR quotient identity on the observations and their conjugates.
* `QuotientDomain.matchesAIR` derives that premise for all three client profiles
  from trace-row satisfaction, the folded numerator's degree bound, and correct
  quotient-coordinate interpolation on the shifted 8N-point domain.
  `QuotientVerifier.masked_stage` proves that prefix/suffix products and Horner
  recombination of the five masked lanes evaluate the same unmasked quotient.
  Lean checks the 32 runtime QS and QC entries for the direct keys. The fixture
  replay recomputes the quotient and checks its relation to Rust's recorded
  folded numerator. `sampled_check` bounds a false identity passing one fresh
  challenge, assuming fixed degree-bounded candidates. The complete Rust AIR
  evaluator and compiled constraint-stage memory operations need refinement.
  `ConstraintFold.two_rounds` connects this check to all 486 transact or
  394 consolidation assertions at every trace row, with one fixed trace
  family before the constraint challenge and a second challenge for testing
  the resulting identities.
* `SealStark.ClientOpenings.splitProfileSamples` splits the raw evaluations of a
  randomizer column at all 2N rows into its revealed residue and its free quotient.
  `SealStark.RandomizerOpenings.fibre` proves the quotient stays uniform conditional
  on its actual openings. Repeated query indices impose one constraint.
* `SealStark.FriSimulator.viewGivenOpenings` proves the distribution of the initial
  FRI polynomial for fixed challenges, query positions and other columns. Five
  independently sampled randomizer columns give one uniform extension polynomial
  after their openings have been fixed. The equality holds under any fixed function
  of the initial polynomial. The public sampler uses the revealed column openings.

* `SealStark.ClientFri.foldedRows_eq` connects the field formulas for arities 2, 4
  and 8 to ArkLib's FRI word fold on the KoalaBear subgroup. It accounts for the
  generator table, bit-reversed storage and the twiddles used at each stage.
  `FriSoundness.computedRoundFailure` bounds the probability that output agreement
  fails to lift in one round by 2^-114 under a uniform challenge, across the
  transact, consolidate and batch-client schedules.
* `SealStark.BatchStatement.prefix_binding` and `packed_binding` bind every
  settled slot and column to its position in an extracted root statement
  unless the two serialized preimages collide under Keccak. They cover an
  arbitrary byte suffix after the active prefix, including repeated padding.
  `canonical_split` identifies the pair of 16-bit limbs at K from its
  canonical reconstruction constraint. `encode_decode` inverts the packed
  Montgomery conversion on canonical u32s. The fixture replay reproduces
  the sixteen-slot statement digest and all sixteen root limbs from 1,216 public
  field values. Extraction of the recursive children and correctness of the
  Keccak circuit and EVM bytecode remain obligations.

* `SealStark.RootReductions.settlement` bounds a shared batching challenge
  across all six settlement root tables. It accounts for each opening point and
  matrix width in the two verifier sums and reuses ArkLib's exact power agreement
  for the Johnson and constant-code cases. At most a 2^-107 fraction of uniform
  quintics are exceptional. `RootReductions.keccak` adds the fresh-draw sampling
  error once. `RootOpenings.settlement` reconstructs one polynomial for every
  opened column on its candidate's agreement set. That polynomial takes all
  claimed out-of-domain values of the column if those points avoid the set.
  The root-key tests reconstruct the six power counts from the PCS
  claims and check the heights and agreement thresholds in the theorem.
  The `root_openings` integration test decodes the committed Solidity data
  contracts and checks each matrix, claim, point group and height descriptor
  against the root key and its calldata layout. `RootReductions.group_by_point`
  verifies the algebra of summing by point, and `next_row_sum` verifies the
  multiplier used to reuse a matrix row for its second opening.
* `SealStark.RootFri.lift` proves the corresponding bound of 2^-116 per round
  for the eight rounds in the 16-slot settlement key. It lifts agreement
  through the ordinary fold and a lower-height word added with the same challenge.
  `RootFri.root_start`, `root_pair_inverse` and `inverse_table` verify the root
  loop's bit-reversed subgroup indices, disjoint exponent fields and byte-indexed
  inverse-generator lookup in field arithmetic. Rust tests check the Lean arities,
  degree bounds and thresholds against the client profiles and the settlement key.

* `SealStark.KeccakSampling.quintic_uniform` counts arbitrary retry prefixes
  for five coordinates from independent words. `packed_lane` proves that the
  51-bit packing used by the Solidity verifier recovers every coefficient.
* The [Fiat–Shamir probe](evidence/FIAT_SHAMIR_PROBE.md) checks the newer
  ArkLib transfer theorem in a separate checkout and traces direct P100T
  withdrawal. `DigestExperiment.bridge` compares the bounded alpha draw to
  a cached quintic for any adaptive client, including raw digest queries
  and shared refills. `SamplerFuel.common_simulator` uses a single
  simulator at all finite retry limits of at least three blocks.
  `ZetaHistory.adaptive` treats a separate experiment with two bounded
  draws, earlier raw queries and a commitment rule that sees the first
  reply. The comparison charges earlier use of the selected first input
  separately. `RepeatAlpha.budget` covers a raw lookup at a fresh first
  input followed by its typed request, private coins and any bounded
  number of replays at that input. The client then chooses the two
  roots for the second draw. Calls at other inputs between draws, the
  deployed verifier loop and extraction remain open.
* `SealStark.HashRefill.deployed_refills` connects one grinding attempt to all
  query indices on the two direct profiles and the 16-slot root key. It counts the
  verifier's three digest blocks and charges prior cache hits in the classical
  random-oracle model. `KeccakChallenge.direct_transact` and `direct_consolidate`
  transfer ArkLib's batching guarantee to a fresh Keccak challenge.
  `AgreementQueries.direct_candidates` bounds success against any polynomial
  in a fixed candidate family at all seventeen direct-verifier query positions.
  The shared hash-refill error is charged once for the entire family.
  `adaptive_direct_candidates` bounds repeated fresh nonce trials when the next
  family depends on earlier digest blocks and both refill answers enter the cache.
  `NonceSearch.fixed_prefix` allows repeated nonce inputs and arbitrary
  inspection of the refill table for one fixed prefix and candidate family.
  `NonceSearch.direct` connects that search to the direct polynomial checks.
  `NonceSearch.root22` specializes the fixed-prefix experiment to 22 root queries
  and 24 grinding bits. The 7/96 threshold at height 24 is 1,223,339.
  For Q calls, L fixed agreement sets of at most 1,223,338 indices each and
  a cache of s prior inputs, the upper bound is
  `Q × (L / 2^107 + (2s + 1) / 2^256)`. The earlier, stricter cap of
  1,101,004 indices gives a 2^-110 term per candidate in
  `NonceSearch.reviewRoot22`. The recursive V1 estimate uses the larger cap.
  Both results require the sets and prefix to be fixed before the two random
  tables. A joint argument must derive those sets and account for the prefix
  choice and all earlier transcript queries.
  `FriSoundness.direct_keccak_fold` and `RootFri.keccak_fold` transfer the
  corresponding agreement bounds for each computed FRI fold.
  `KeccakChallenge.base_field` bounds the exceptional subfield draw for the
  direct opening simulator. The hypotheses and numerical bounds are in
  SOUNDNESS §4.5 and ZK §5.

* `SealStark.RootClaimIndices.same_query` proves that both claim heads read
  the same masked draw at every index. The 640-byte copies begin at byte 96
  in the input head and byte 256 in the FRI head. The proofs preserve every
  root and leaf for arbitrary initial query words. `evaluated` supplies both
  index premises of `RootSplit.EvaluatedClaims` given the duplicate-row checks.
  The build checks the generated draw loop, memory offsets, copies and path
  bounds.
* `SealStark.RootDuplicateRows.evaluated` discharges the remaining duplicate
  premises from a successful scan over the sorted tags. For the 24 input
  slots, the low byte selects the original digest and the high bits select
  the row at each of six heights. The eight FRI rounds use cumulative arity
  shifts. The build checks the generated sort, scan, digest lookup, all 24
  `D_SLOT` shifts and the FRI schedule. `inline_rows` and `split_rows` apply
  the corresponding path theorems. The split conclusion retains the possible
  hash collision. To review the assumptions, run
  `lake env lean ../evidence/RootOpeningAxioms.lean` from `arklib/`.
  The EVM refinement still needs to connect these reads and writes to live
  memory, including preservation of the indices and the origin of the digests.
* [Compiled FRI indices](evidence/COMPILED_INDEX.md) links the opcodes in
  both direct verifier runtimes and the 16-slot verifier to the index formulas.
  `just check-compiled-index` compares the Lean inputs with the local Forge build.
  `CompiledIndex.direct_yul` and `settlement_yul` cover the straight-line
  blocks. The calling code and the rest of the runtimes remain separate obligations.
* `SealStark.RootQueryRows` links the 20 settlement queries to all eight
  physical FRI row addresses. The build reads the arity, height and lower-word
  selectors from the root data contract and checks the generated `revmax`
  routine. `deep_row` identifies the lower-height DEEP exponent at each row.
  `binding` reduces conflicting openings in two accepted FRI suffixes to a
  collision on the modeled hash. Its premise starts after the input MMCS proof.
  `RootFoldBytes.binding` extends this to different first-pass butterfly
  outputs with common inverse-domain input and weights. The parsed `fold2_raw`
  and `wide_red` use only the authenticated 40-byte pair and the ten weight
  words. The final load’s twelve trailing bytes have no effect.
  `RootRowWrite` checks the generated `wr_le` and `to_monty` routines and
  the ordered copies of the sibling bytes. `initial` recovers the canonical
  initial DEEP coefficient from the leaf, and `binding` gives a collision
  for two different carried values at one authenticated row and slot.
  `RootButterfly.raw_result` and `packed_result` identify the output of the
  generated pair routines on raw limbs and packed field elements, respectively.
  With the challenge weight table in memory, `field_output` gives the
  unnormalized quintic butterfly. The lane bounds cover all four-byte inputs.
  `RootFri.inverse_twiddles` checks the inverse domain constants, and
  `stack_fold8` proves the eight-way schedule agrees with `FriFold.fold8`
  when the order-four twiddle is the square of the order-eight twiddle.
  `RootButterfly.horner_groups` proves the grouped fold agrees with scalar
  Horner evaluation for any list length, including the last zero to three
  entries. `horner_lane` checks the numerical bound for one group. The
  source check covers the loop, power offsets and ladder boundary.
  For the root constraint interpreter, `PackedProduct.linear_masks`
  identifies the two alternating pairs of 51-bit coefficients.
  `linear_sum_bound` and `linear_lanes` show that all prefixes fit in EVM
  words and decoding the final sum recovers each ordinary dot product.
  `linear_result` proves that reducing the three accumulator words and
  packing the results yields the five sums modulo the field prime.
  The source check compares the masks, both term updates and the reduction.
  [RootLinear](arklib/SealStark/RootLinear.lean) extracts `ef_red`, `ef_add`
  and `ef_sub` from the generated root verifier. For canonical packed inputs,
  `add_correct` and `sub_correct` prove that the resulting word equals the
  linear form with weights (1, 1) or (1, p − 1), respectively. `same_word`
  compares both results to the three OP_LIN accumulators. The source
  check pins the three lane constants and the two instruction handlers.
  These results assume the compiler selects the right operands and the
  interpreter loads canonical values from those slots.
  For the direct verifiers,
  `PackedProduct.periodic_block` combines two 16-term blocks. The
  `full_round_lane`, `periodic_lane` and `fused_lane` lemmas check the
  supplied term bounds and modular reduction. Connecting every input and
  memory operation of the generated loops to these hypotheses remains open.

* `SealStark.PackedProduct.ef_mul_correct` links the shared `ef_mul.yul` to
  CompPoly multiplication on all canonical pairs of packed quintics.
  `ef_sqr_correct` proves correctness of the optimized square.
  `SealVerifierMul` parses both Yul procedures into 256-bit word operations
  and checks their bodies and field constants across six generated Solidity sources.
* [FieldLinear](arklib/SealStark/FieldLinear.lean),
  [FieldFrobenius](arklib/SealStark/FieldFrobenius.lean) and
  [FieldInverse](arklib/SealStark/FieldInverse.lean) cover six more routines on packed
  quintics in the shared `field.yul`: `ef_add`, `ef_sub`, `ef_mulb`,
  `ef_frob`, `finv` and `ef_inv`. Each theorem takes field elements in canonical packed
  form and shows that the result is the canonical packed form of the sum, difference,
  scalar multiple, p-th power or inverse.
  `ef_frob_correct` checks the eight Frobenius words by computing X^p with the
  verified multiplication. `ef_inv_correct` holds for every nonzero element.
  `zero_rejected` shows that for zero, `finv` receives 0, which the Yul rejects.

  Straight-line routines are parsed from the Yul source. `finv` has a loop, so
  `FieldInverse.loop` models it by hand, and the build fails if its Yul text differs
  from the modeled control flow. `SealVerifierMul` also compares every routine, the
  Frobenius words and the lane constants with all five generated contracts. These
  results cover the routines, not their call sites: the batched inversions that use
  `ef_inv` and the values loaded from memory are not covered. From `arklib/`, run
  `lake env lean ../evidence/FieldInverseAxioms.lean`.
* `SealStark.PowerTables.stored` checks the 3,584 big-endian u32 entries in the
  two direct verifiers' generated root-power tables against CompPoly's KoalaBear
  generators. `literal_query` proves that the parsed table reader and exponentiation
  produce the DEEP point for every transcript word. `candidate_test` connects
  this point to the one-trial agreement bound, and `fold_point` identifies the
  inverse start point used by each FRI fold. The memory model gives all cells
  outside the two copied tables arbitrary contents.
* `SealStark.CalldataField.decoded_arithmetic` proves that operands read from
  calldata meet the multiplication and squaring preconditions. The decoder
  handles arbitrary byte addresses and EVM zero padding.
* `SealStark.CalldataScan.checkCanon_iff` relates the generated 32-byte carry
  test and four-byte tail to a specification over individual residues.
  `profile_opening_bytes` proves that a checked, in-bounds opening has a unique
  twenty-byte encoding. The build checks both transcript scan sites and their
  offsets and counts in transact, consolidate and the 16-slot root verifier.

* `SealStark.SaltQueries.direct_leaf_count` counts assignments of hidden salts for
  which adaptive queries to two coupled byte oracles give different views. For
  L designated five-residue salts and t queries its bound is L·t/p^5. It assumes
  an independent reference interaction and agreement off the designated leaf
  preimages. ArkLib's pinned BCS module describes the transform and provides
  no composition theorem for these hypotheses.
* `SealStark.LeafCache.fresh_root` uses VCVio's shared, lazily sampled random
  oracle. Given fresh distinct direct leaf inputs, it moves the sampling of
  independent leaf digests ahead of Merkle hashing and preserves every subsequent
  oracle call and the final cache. `LeafOracle.preparation_failure` uses ArkLib's
  birthday bound to count salt assignments violating freshness or injectivity.
  `hidden_oracle_budget` and `profile_repeats` cover all leaves for both direct
  clients. `LeafDisclosure.fixed_disclosure` bounds the difference in observer
  outputs from programming all serialized leaves or only a fixed disclosed set.
  The observer may see the computed roots and arbitrary authentication siblings.
  `SelectedOpenings.selected_count` permits shared-oracle queries before the
  observer selects rows and again after disclosure. `QueryPositions.direct_budget`
  counts the physical input and FRI rows selected by the direct profiles.
  ZK §7 gives the probability bounds and conditioning assumptions.
* `AdaptiveData.simulates` constructs the trace and quotient simulator when the
  seventeen queries depend on the early data. `QueryDomain.direct_data` proves
  equality for each selected trace and quotient row at its bit-reversed exponent.
  `QueryDomain.reverses_draw` verifies the parsed Yul index reversal using CompPoly.
* The [direct transcript inventory](evidence/WITHDRAW_TRANSCRIPT.md)
  replays challenges and query indices and partitions all four direct
  fixtures. `TraceAlpha.public_view` simulates the trace root and bounded
  first challenge for fresh, distinct leaf keys in a shared random oracle.
  `TraceZeta.fresh_pair` delays installing those keys until after the
  second draw for a supplied public commitment rule, preserving the
  continuation and final cache. With independent uniform salts,
  [`TraceObserver.adaptive`](arklib/SealStark/TraceHistory.lean) removes
  the private trace table from the observer's simulation. It charges
  duplicate keys and earlier and later calls at the trace length.
  [`TraceObserver.repeated`](arklib/SealStark/TraceSessions.lean) allows
  the next request to depend on earlier replies from the same oracle.
  The bound counts pairs of rows both within and across traces of one
  direct profile. `change_rows` compares two private row strategies with
  the same public behavior at each state.
  The [bound and assumptions](evidence/WITHDRAW_TRANSCRIPT.md#adaptive-queries-before-openings)
  stop before the first opening.
  `DigestRoute.mixed`
  interleaves adaptive raw calls, private coins and both bounded direct
  samplers. For `Q` public requests it proves at most `Q` recognized
  first-digest calls and `Q * max 1 fuel` total digest calls.
  `SamplerReply.direct_bound` bounds exhaustion or a chosen exceptional
  set for one fresh call under a fixed refill cache, with at least three
  digest calls available. It covers the stopping rule and the response
  used by the withdrawal probe. `ChallengeView.direct` simulates that
  one draw from an ideal quintic, bounding the distance even when the
  observer sees the first digest and the entire refill table. The sampler
  enumerates a finite preimage. Efficient simulation, joint simulation of
  adaptive openings without the private keys and a single consistent
  ideal simulation across multiple challenge keys remain open.
* `AdaptiveFri.simulates` couples the whole initial client FRI polynomial,
  early trace/chunk/randomizer openings and later queried residues when the
  row selector sees that polynomial. `ClientFriWord.schedule` includes current
  and next trace openings and all eight chunks, with the extra codeword lanes
  held fixed. `AdaptiveFri.extensions` chooses the public simulator correction
  independently of the witness. Both results fix good ζ and α and use independent
  ideal polynomial tapes. `AdaptiveFri.adaptive_batch` permits α to be selected
  from the preceding openings whenever the selection rule returns a good challenge.
  `QueryDomain.direct_fri_row` specializes the late view to all seventeen physical
  query draws. Honest degree bounds and the AIR identity are explicit.
* `ProverCoins.prover_advantage` uses the PRG game from ArkLib's pinned
  VCVio dependency. It bounds a distinguisher on the client's five finite
  randomness streams by five single-stream advantages. The mask generator
  derives child seeds for trace and quotient and keeps the randomizer on
  its own stream. The salt generator derives the FRI seed and keeps the
  input-tree salts. `ProverSampling.words_uniform` proves exact uniformity
  of any tuple drawn from ideal u32s with Plonky3's high-bit rejection and
  Montgomery decoding. The finite-prefix theorems give equal counts for
  all successful tuples and an exhaustion bound of k / 2^168 at 24k words.
  Rust tests replay the field sampler against committed masks and salts
  and check the total draws in all three release profiles.
* `TraceRows.interpolate_trace` derives the trace mask representation from the actual
  alternating subgroup positions. `TraceRows.simulate_samples` proves the joint adaptive
  simulation on the original ideal field samples. The Rust batch PCS test
  checks the recovered trace and codeword rows against their expected draw order.
* `QuotientMask.normalizer_at_shift`, `last_coeff` and `buffer_mask` identify the
  coefficient updates in the hiding PCS with its masked quotient polynomial. The
  eight-chunk Rust regression checks each data lane against its sampled mask and
  recomposes the quotient on the batch client domain. A separate regression reopens
  every row of the randomizer commitment and checks all ten lanes against their draws.

Client zero knowledge still needs refinement of the AIR and DEEP implementation and
a joint simulation of salted commitments and adaptively derived transcript challenges
under the implemented randomness source. Knowledge soundness still needs an extractor
for the complete protocol, including DEEP-ALI, authenticated FRI queries and the
generated verifier's remaining field routines and their call sites. For recursion it also needs refinement of the generated LogUp constraints,
binding of incoming words to the committed lower tables, and composition across the
deployed tree. The pool model assumes extraction in `Premises.lean`.

The [direct-withdrawal rehearsal](evidence/DIRECT_WITHDRAW.md) records one fork
execution against the modeled root commitment, nullifier updates, and payout.
