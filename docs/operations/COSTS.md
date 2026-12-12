# Gas & Transaction Costs

The UI uses the hash-based SealPool's planning budgets from `config/gas-estimates.json`. It labels them **Planning estimate** and simulates the completed transaction before submission. Each budget is a receipt measured on an Ethereum mainnet fork with real proofs (`config/measured-gas.json`) plus at least 20% headroom; they are not guaranteed upper bounds.

## Measured receipts

`just measure-gas` runs `scripts/tests/integration/relayer-seal-fork.ts` on an Anvil fork of Ethereum mainnet (Osaka rules): the relayer submits each action to the SealPool with proofs from the pinned prover, and the receipts are written to `config/measured-gas.json` with the digest of the contracts and prover they measured. Nearly all of a transact or consolidation is the STARK verifier.

| Receipt                                               |       Gas | Calldata (bytes) |
| ----------------------------------------------------- | --------: | ---------------: |
| Deposit ETH, idle position                            |   120,868 |              164 |
| Commit the root over new notes                        | 1,028,479 |                4 |
| Relayed claim, one note and a fee note                | 4,421,045 |           82,180 |
| Relayed payment, two notes and a fee note             | 4,558,173 |           81,796 |
| Relayed withdrawal, two notes and a public fee        | 4,491,603 |           80,452 |
| Consolidation of eight notes                          | 4,569,784 |           87,556 |
| Relayed consolidation, fee transaction and merge      | 9,009,116 |          167,624 |
| Three-member batch, four transactions                 | 15,873,705 |          200,496 |

Measured at fork block 26,605,792. Gas depends on the EVM rules in force, so measurements under different rules are not interchangeable.

### Why a private action costs about 4.4 million gas

A SEAL proof is a STARK. It uses only hash functions, so it needs no trusted setup and no elliptic curves that a quantum computer could break, but it is larger than an elliptic-curve proof: about 79 KB. About 2.9 million gas of each transact is the contract checking the proof, and about 1.2 million is the cost of sending its calldata. The pool's own work (nullifiers, new notes, the token transfer) is a small remainder, so a payment, a claim and a withdrawal all cost about the same. A deposit carries no proof. It costs about 0.12 million gas, and its note becomes spendable once someone commits a new root, which costs about 1 million gas shared by every deposit since the last one.

## Batches: one proof for many actions

Recursive aggregation shares the verification cost. Each user still makes an ordinary private proof on their own device. An aggregator then makes one proof that it checked all of them, a proof about proofs, and the pool checks that one root proof instead of each user's. The pool then settles every action exactly as it would settle it alone: it checks each action's root, context, deadline and nullifiers and pays each recipient. The aggregator learns only each action's public values, which the chain publishes anyway, and cannot change an action or redirect a payout.

The root proof costs more to check than one user proof, so a batch pays off only with enough members. The [specification](../hash-based/SPEC.md) records these receipts in its appendices A and B, each with distinct fresh recipients and relayers:

| Batch                                              |  Total gas | Gas per action | Network     |
| -------------------------------------------------- | ---------: | -------------: | ----------- |
| 8 withdrawals and transfers, four transactions    | 17,161,052 |      2,145,132 | Forge       |
| Quoted cohort of 2 ETH withdrawals                 | 16,574,585 |      8,287,293 | Geth, Osaka |
| Quoted cohort of 4, default four-transaction route | 17,072,293 |      4,268,073 | Geth, Osaka |
| Quoted cohort of 16 ETH withdrawals                | 20,473,047 |      1,279,565 | Geth, Osaka |

For comparison, one relayed direct withdrawal costs 4,491,603 gas, so four direct withdrawals cost about 18.0 million. A cohort of 16 costs each member about 28% of a direct withdrawal, and a cohort of 2 costs each member more than going alone. Under the Amsterdam rules that Sepolia runs, gas is priced differently: four members cost 22,253,151 gas against 20,790,880 for four direct withdrawals, and the cohort pays off from five. Every transaction in these routes stays under Ethereum's 16,777,216-gas transaction cap. A 16-member cohort is too large to verify in one transaction, so the verifier checks its Merkle paths in separate transactions first and then settles. Making the root proof is an operator's job: aggregating eight proofs took 36 to 49 seconds on an Apple M4 Pro with 24 GB, with a peak process footprint of about 22 GB, or 6.8 GB when the prover writes finished layers to temporary files and uses the mimalloc allocator.

The reference relayer submits one proof per transaction on the direct route. On its batch route it queues transfers and withdrawals and settles up to sixteen in one aggregated proof once their fees pay for it ([Intent service](../../intent-service-rs/README.md#batch-route)). A proof made for a batch uses a different hash inside the proof, so the wallet chooses the route before it proves. The split verification route has not had an independent cryptographic audit.

### Mixed withdrawals through the relayer

At Ethereum block 26,609,704, 28 fresh wallets each withdrew half of a deposit on an Anvil fork. All three batches used the profitable Rust relayer and the pinned browser prover. Each batch redeemed two Aave positions. The pool held zero idle units of each ERC-20 being redeemed. The other positions were idle ETH and WETH, plus WBTC and wstETH at the larger tiers. [Fork receipts](evidence/ethereum-mixed-batches-fork.json)

| Withdrawals | Aave assets | Four settlement transactions | Root commitment | Gas per wallet including root | Combined gas allowance |
| ----------: | ----------- | ---------------------------: | --------------: | ----------------------------: | ---------------------: |
|           4 | ETH, USDC   |                   16,544,569 |       1,024,207 |                     4,392,194 |             20,591,080 |
|           8 | USDT, USDC  |                   17,379,985 |       1,026,343 |                     2,300,791 |             22,507,912 |
|          16 | USDT, USDC  |                   19,172,071 |       1,024,207 |                     1,262,268 |             25,941,584 |

The gas allowance is the sum of the wallets’ quotes. The root commitment was mined separately before queuing. The largest signed transaction was 80,889 bytes, below 128 KiB. The four transactions authenticated the input and FRI paths, certified the proof and settled the payouts. The test checks the actual recipient balance changes, fee events, remaining shares and both nullifiers per withdrawal.

To repeat the run, set `ETHEREUM_MAINNET_RPC` to an archive endpoint and run `just test-mixed-batches --block 26609704`. Add `--tier 4` for a smaller run. The report is written to `.local/ethereum-mixed-batches/receipts.json`. Fresh wallets and proofs change the exact receipts. All transactions stay on chain 31337. The local base fee is held low to isolate gas usage from the price of joining a batch.

Allow time for retries. On the two-core rehearsal host the first 4- and 8-wallet proof attempts exceeded the 900-second aggregation timeout. The relayer requeued the slots. The successful 8- and 16-wallet runs used a native CPU build of the aggregation CLI. Operators still need to time the release binary under their expected load and measure public inclusion separately.

### Settlement at a withdrawal deadline

The [four-wallet rehearsal](evidence/ethereum-batch-expiry-fork.json) forks Ethereum at block 26,610,500. The relayer authenticates both opening sets, certifies a real proof and settles all four withdrawals. The test then stops the relayer and restores the deposited state. Sending the same settlement before certification must revert with `InvalidProof` and leave the balances, shares and eight nullifiers unchanged.

After replaying the three proof transactions, the test submits the same settlement twice from the same certified block on separate fork branches. The first block has the earliest signed expiry as its timestamp. All four recipients must receive funds. One second later the pool must skip only the expired slot, leaving its shares and both nullifiers untouched. A separate gas payer lets the test compare the executor's balances directly with the sum of fees on paid slots. The two branches can mine identical transaction hashes in different blocks.

Use an Ethereum archive endpoint that serves token and reserve state at that block. Run `just test-mixed-batches --expiry --block 26610500`. The result is in `.local/ethereum-mixed-batches/expiry-receipts.json`. Only the local Anvil chain receives transactions.

## Ethereum launch cost scenarios

The table uses gas receipts from the mainnet fork at block 26,605,792, with the sixteen-member receipt from the Geth Osaka benchmark above. Each column gives the effective gas price and an illustrative ETH/USD price. The calculation is gas × gwei × ETH/USD ÷ 1 billion. Figures cover execution gas, including calldata, before relayer markup or a profit floor. The wallet obtains the executable quote before signing. [Fork measurements](../../config/measured-gas.json)

| Action | Gas | 1 gwei, $2,000/ETH | 5 gwei, $3,000/ETH | 20 gwei, $4,000/ETH |
| --- | ---: | ---: | ---: | ---: |
| Deposit ETH into its idle position | 120,868 | $0.24 | $1.81 | $9.67 |
| Commit the root over new notes (inline in a spend's transaction) | 1,028,479 | $2.06 | $15.43 | $82.28 |
| Claim a payment through the relayer (one note, fee note) | 4,421,045 | $8.84 | $66.32 | $353.68 |
| Pay through the relayer (two notes, fee note) | 4,558,173 | $9.12 | $68.37 | $364.65 |
| Withdraw through the relayer (two notes, public fee) | 4,491,603 | $8.98 | $67.37 | $359.33 |
| Merge 8 notes into one | 4,569,784 | $9.14 | $68.55 | $365.58 |
| Merge notes through the relayer: its fee transact, then the consolidation | 9,009,116 | $18.02 | $135.14 | $720.73 |
| Three-member batch, per filled member | 5,291,235 | $10.58 | $79.37 | $423.30 |
| Sixteen-member batch, per filled member (Geth Osaka) | 1,279,565 | $2.56 | $19.19 | $102.37 |

A batch divides its cost among the members that actually settle. At the middle price a three-member batch costs more per member than an immediate withdrawal. Waiting for a well-filled sixteen-member cohort materially reduces that cost. The wallet offers a wait for eligible transfers and withdrawals when the quoted batch saves money. A swap executes on its own route. The release owner still needs to approve the public fee policy and high-gas threshold.

## UI budgets

| Action           | Gas budget | Unsigned bytes |
| ---------------- | ---------: | -------------: |
| Approval         |     70,000 |            256 |
| Deposit          |    400,000 |            512 |
| Private transfer |  5,600,000 |         98,304 |
| Claim            |  5,400,000 |         98,304 |
| Withdrawal       |  5,500,000 |         98,304 |
| Consolidation    | 11,000,000 |        196,608 |

The direct deposit and withdrawal budgets include an allowance for Aave. A sponsored deposit also pays for the permit and adapter transfers. The direct deposit budget does not cover that route. Swaps are quoted separately.

The relayer prices its quotes from the measurements themselves (see [Intent Service](RELAYER.md#what-the-service-relays)).

`node --experimental-strip-types scripts/lib/action-gas.ts` generates `config/action-gas.json` from these budgets; `--check` verifies it and fails once a measurement outgrows its budget with headroom (`just test-repository` runs it). The UI combines these gas budgets with network pricing and ETH/USD data. Base estimates additionally account for L1 data and operator charges. Protocol fees, DEX fees, slippage and intent service reimbursement remain separate. Missing or stale pricing is shown as unavailable.
