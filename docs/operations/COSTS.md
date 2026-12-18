# Gas & Transaction Costs

The UI uses the hash-based SealPool's planning budgets from `config/gas-estimates.json`. It labels them **Planning estimate** and simulates the completed transaction before submission. Each budget is a receipt measured on an Ethereum mainnet fork with real proofs (`config/measured-gas.json`) plus at least 20% headroom; they are not guaranteed upper bounds.

The [Osaka transaction cap](https://eips.ethereum.org/EIPS/eip-7825) is 16,777,216 gas. Under [Amsterdam rules](https://eips.ethereum.org/EIPS/eip-8037) that cap applies to execution gas. A signed limit can be higher to cover state creation. For example, a batch paying new token balances on [Sepolia](SEPOLIA_SANDBOX.md#batch-settlement) can require that extra reserve even when the receipt charges much less.

## Measured receipts

`just measure-gas` runs the [relayer integration suite](../../scripts/tests/integration/relayer-seal-fork.ts) on an Ethereum mainnet fork under Osaka rules. The Rust relayer submits proofs from the pinned prover to the pool and its conversion adapter. The suite writes [receipt measurements](../../config/measured-gas.json) with a digest of the contract and prover sources.

| Receipt                                                 |        Gas | Calldata (bytes) |
| ------------------------------------------------------- | ---------: | ---------------: |
| Deposit ETH, idle position                              |    180,477 |              164 |
| Commit the root over new notes                          |  1,028,702 |                4 |
| Relayed claim, one note and a fee note                  |  4,354,671 |           82,180 |
| Relayed payment, two notes and a fee note               |  4,515,466 |           82,756 |
| Relayed withdrawal, two notes and a public fee          |  4,446,991 |           81,028 |
| Convert idle ETH to Aave, two notes and a public fee    |  4,839,292 |           79,876 |
| Convert Aave ETH to idle, two notes and a public fee    |  4,709,650 |           80,260 |
| Consolidation of eight notes                            |  4,577,120 |           88,932 |
| Relayed consolidation, fee transaction and merge        |  9,006,101 |          171,496 |
| Three-member batch, four transactions                   | 15,626,004 |          218,672 |

Measured with the default 22-query recursive prover at fork block 26,635,237. Repeat the run with `just measure-gas --block 26635237`. The receipt file pins the prover manifest and Solidity source digests. Proof randomness can change calldata length and gas consumption between runs. To isolate a contract change, replay the same calldata against both builds with the same fork state and EVM rules.

The [measurements from block 26,605,792](https://github.com/Polylog-Labs/seal-mono-repo/blob/4d69374018e8f1475e84b975f2a9492c3bbd3acc/config/measured-gas.json) remain available for reproducing the earlier receipts in the [white paper](../public/whitepaper.pdf).

Each conversion starts with two ETH notes under a committed root. The adapter redeems the shares, pays the public fee, and deposits the remainder into the other position in the same transaction. The suite checks the payout, fee, new commitment, minted shares and resulting wallet balances in both directions. The separate root commitment above is a reference for spending recent deposits. Its cost can differ when included in a spend.

With these receipts, the relayer prices a conversion at 5,565,186 gas. It takes the more expensive direction and adds its standard 15% allowance. The measurement run itself uses the executor's configured budget of 6,250,000 gas. The test requires at least 25% headroom over each measured receipt. The wallet keeps its independent 6,000,000 gas planning budget before markup and any root charge. For ETH fees the profitable relayer values the charge after markup in USDC, rounds up to the next micro-USDC and converts back to wei. The test reads both price feeds at the quoted block and checks the resulting fee against the payout.

### Why a private action costs about 4.4 million gas

A SEAL proof is a STARK. It uses only hash functions, so it needs no trusted setup and no elliptic curves that a quantum computer could break, but it is larger than an elliptic-curve proof: about 79 KB. About 2.9 million gas of each transact is the contract checking the proof, and about 1.2 million is the cost of sending its calldata. The pool's own work (nullifiers, new notes, the token transfer) is a small remainder, so a payment, a claim and a withdrawal all cost about the same. A deposit carries no proof. The idle ETH deposit above costs about 0.18 million gas, and its note becomes spendable once someone commits a new root, which costs about 1 million gas shared by every deposit since the last one.

## Batches: one proof for many actions

Recursive aggregation shares the verification cost. Each user still makes an ordinary private proof on their own device. An aggregator then makes one proof that it checked all of them, a proof about proofs, and the pool checks that one root proof instead of each user's. The pool then settles every action exactly as it would settle it alone: it checks each action's root, context, deadline and nullifiers and pays each recipient. The aggregator learns only each action's public values, which the chain publishes anyway, and cannot change an action or redirect a payout.

The root proof costs more to check than one user proof, so a batch pays off only with enough members. The [specification](../hash-based/SPEC.md) records these receipts in its appendices A and B, each with distinct fresh recipients and relayers:

| Batch                                              |  Total gas | Gas per action | Network     |
| -------------------------------------------------- | ---------: | -------------: | ----------- |
| 8 withdrawals and transfers, four transactions    | 17,161,052 |      2,145,132 | Forge       |
| Quoted cohort of 2 ETH withdrawals                 | 16,574,585 |      8,287,293 | Geth, Osaka |
| Quoted cohort of 4, default four-transaction route | 17,072,293 |      4,268,073 | Geth, Osaka |
| Quoted cohort of 16 ETH withdrawals                | 20,473,047 |      1,279,565 | Geth, Osaka |

The current direct withdrawal receipt uses 4,446,991 gas. Four similar withdrawals would consume about 17.8 million gas. The historical Geth measurement for 16 members is about 29% of the current direct withdrawal per member. The two-member benchmark costs more per member than a direct withdrawal. Repeat these cohort measurements for the selected build before setting a price. Under the Amsterdam rules that Sepolia runs, gas is priced differently: four members cost 22,253,151 gas against 20,790,880 for four direct withdrawals, and the cohort pays off from five. Every transaction in these routes stays under Ethereum's 16,777,216-gas transaction cap. A 16-member cohort is too large to verify in one transaction, so the verifier checks its Merkle paths in separate transactions first and then settles. Making the root proof is an operator's job: aggregating eight proofs took 36 to 49 seconds on an Apple M4 Pro with 24 GB, with a peak process footprint of about 22 GB, or 6.8 GB when the prover writes finished layers to temporary files and uses the mimalloc allocator.

The reference relayer submits one proof per transaction on the direct route. On its batch route it queues transfers and withdrawals and settles up to sixteen in one aggregated proof once their fees pay for it ([Intent service](../../intent-service-rs/README.md#batch-route)). A proof made for a batch uses a different hash inside the proof, so the wallet chooses the route before it proves. The split verification route has not had an independent cryptographic audit.

### Mixed withdrawals through the relayer

The mixed withdrawal and deadline receipts below are **historical**. They use the [archived sources](evidence/ethereum-batch-sources.json) from [d7aaac3](https://github.com/Polylog-Labs/seal-mono-repo/blob/d7aaac3c4cf76665108ca8f8754a9b60d4006eaa/config/measured-gas.json). The [bytecode comparison](evidence/ethereum-batch-natspec.json) covers only the documentation edits through [c898215](https://github.com/Polylog-Labs/seal-mono-repo/blob/c898215fc651b50727063e056f10cfa74e68c610/config/measured-gas.json). The verifier, prover and pool changed later. Repeat the mixed and expiry runs with the selected candidate before relying on them for a release decision. The current fee catalog uses the [measured receipts](#measured-receipts) above.

At Ethereum block 26,609,704, 28 fresh wallets each withdrew half of a deposit on an Anvil fork. All three batches used the profitable Rust relayer and the pinned browser prover. Each batch redeemed two Aave positions. The pool held zero idle units of each ERC-20 being redeemed. The other positions were idle ETH and WETH, plus WBTC and wstETH at the larger tiers. [Fork receipts](evidence/ethereum-mixed-batches-fork.json)

| Withdrawals | Aave assets | Four settlement transactions | Root commitment | Gas per wallet including root | Combined gas allowance |
| ----------: | ----------- | ---------------------------: | --------------: | ----------------------------: | ---------------------: |
|           4 | ETH, USDC   |                   16,435,438 |       1,024,207 |                     4,364,912 |             20,386,964 |
|           8 | USDT, USDC  |                   17,497,461 |       1,026,343 |                     2,315,476 |             22,303,800 |
|          16 | USDT, USDC  |                   19,194,677 |       1,024,207 |                     1,263,681 |             25,737,472 |

The gas allowance is the sum of the wallets’ quotes. The root commitment was mined separately before queuing. The largest signed transaction was 80,889 bytes, below 128 KiB. The four transactions authenticated the input and FRI paths, certified the proof and settled the payouts. The test checks the actual recipient balance changes, fee events, remaining shares and both nullifiers per withdrawal.

To repeat the run, set `ETHEREUM_MAINNET_RPC` to an archive endpoint and run `just test-mixed-batches --block 26609704`. Add `--tier 4` for a smaller run. The report is written to `.local/ethereum-mixed-batches/receipts.json`. Fresh wallets and proofs change the exact receipts. All transactions stay on chain 31337. The local base fee is held low to isolate gas usage from the price of joining a batch.

### Historical proving times and the release host

The three-member run at block 26,612,054 took 789 seconds on a two-core VPS with four prover threads and no concurrent builds. The 111 seconds of headroom applied to the **former 900-second timeout**. The first four- and eight-wallet attempts exceeded that timeout and returned to the queue. The successful eight- and sixteen-wallet attempts used an aggregation CLI compiled for the host CPU. These measurements predate the release build comparison.

A fresh relayer defaults to **1,800 seconds per attempt**. An explicit `batch.aggregateTimeoutSeconds` in a saved configuration survives an upgrade. Read the effective value and thread count from the startup event `batch route ready`. The separate fork suite's 1,800-second timeout is a test setting. Neither the old result nor a test setting establishes capacity for a new binary.

| Time the signed deadline must leave | Calculation | Default seconds |
| --- | --- | ---: |
| Selection | Prover timeout plus four 12-second slots | 1,848 |
| Admission | Selection plus five minutes of queue time | 2,148 |
| Offered window | Admission plus two minutes to prove on the client | 2,268 |

To qualify a Linux host, use a clean checkout, the two executables to be run by the service and a private scratch directory on the intended disk. Set `ETHEREUM_MAINNET_RPC` to an archive endpoint. The operator runs these tests as an ordinary user with PostgreSQL available. The service runs in profitable mode and signs only on a disposable local chain. The command builds the SDK and contracts and uses the pinned browser prover. It runs the supplied service and prover files directly.

```sh
bin_dir=.local/release-native
just qualify-mixed-batches "$bin_dir" --threads 4 --timeout 1800
just qualify-mixed-batches "$bin_dir" --threads 4 --timeout 1800 --expiry
```

Use the operator's actual settings in place of the examples. Omit the two options to exercise compiled defaults. Host qualification creates and checks the scratch base, which defaults to `.local/batch-rehearsal-scratch`. Use `--scratch DIR` for another dedicated base or `--scratch off` to keep arrays in RAM. Keep at least 6 GB free for disk-backed proving. Repeat the 4, 8 and 16 wallet runs with representative background requests on this host. Use `--tier` to repeat one occupancy. The expiry replay needs both the one-hour and four-hour windows.

The wallet and deployment rehearsals select binaries without setting a scratch directory. They use the prover’s normal storage policy. A successful rehearsal on a development machine leaves the launch host’s capacity unmeasured.

Keep the dated JSON files in `.local/batch-reports/` with the release evidence. Compare the commit and SHA-256 values with the reviewed binaries, browser release and root key. Each record includes CPU features, host RAM, scratch capacity, queue delay, deadline at selection, attempts, step times, RSS at each completed step and the process high-water mark so far. The high-water mark includes earlier steps. A timeout can interrupt a step before it reports. Inspect the private service log for an unfinished run and keep raw logs private.

Run under the same resource limits as the service. Host memory can exceed the resources available inside a container. At startup, `processAvailableBytes` estimates what the test process can still use. `processConstraintBytes` records [Node’s estimate](https://nodejs.org/docs/latest-v22.x/api/process.html#processconstrainedmemory) of the OS constraint, or `null` if no finite constraint is reported. This can reflect a cgroup throttling threshold.

The `cgroupV2` field records the lowest visible [Linux cgroup v2 limits](https://docs.kernel.org/admin-guide/cgroup-v2.html) on the rehearsal process and its ancestors at startup. Compare `memoryHighBytes` (throttling) with `memoryMaxBytes` (hard limit). `cpuQuotaCores` divides each CPU quota by its period before comparing, so fractional budgets survive. Siblings can share these budgets. A null field means no finite limit was visible for that setting. A null `cgroupV2` means the hierarchy could not be checked. The suite compares these values again after each settlement. Run the prover in the same group and keep its settings unchanged throughout the measurement.

For each of the four signed hashes, the report pairs the signing time with the time the service first observed a confirmed receipt. This includes polling delay. Public builder acceptance and inclusion on Ethereum require separate measurements. Record the workload and worst remaining timeout and deadline margins alongside payouts and nullifier outcomes. Leave batching disabled on an unqualified host. A run that needed a retry, missed a deadline or exceeded available resources needs investigation before approval.

For each included batch step and builder trade, the Osaka fork records `parentEstimate` (gas estimated at the parent block), `gasLimit` (signed allowance), `gas` (receipt usage) and `feeWei` (usage times the effective EIP-1559 price). The transaction must come first in its block so the estimate uses the state before the call. Repeating a simulation may give a different estimate from the one used at signing. Use the receipt to calculate cost. Keep the signed limit and parent hash when comparing schedules. Only mined trades have an inclusion block. The expiry drill reports the nonce repair separately.

### Settlement at a withdrawal deadline

The [four-wallet rehearsal](evidence/ethereum-batch-expiry-fork.json) forks Ethereum at block 26,610,500. The relayer authenticates both opening sets, certifies a real proof and settles all four withdrawals. The test then stops the relayer and restores the deposited state. Sending the same settlement before certification must revert with `InvalidProof` and leave the balances, shares and eight nullifiers unchanged.

After replaying the three proof transactions, the test submits the same settlement twice from the same certified block on separate fork branches. The first block has the earliest signed expiry as its timestamp. All four recipients must receive funds. One second later the pool must skip only the expired slot, leaving its shares and both nullifiers untouched. A separate gas payer lets the test compare the executor's balances directly with the sum of fees on paid slots. The two branches can mine identical transaction hashes in different blocks.

Use an Ethereum archive endpoint that serves token and reserve state at that block. Run `just test-mixed-batches --expiry --block 26610500`. The result is in `.local/ethereum-mixed-batches/expiry-receipts.json`. Only the local Anvil chain receives transactions.

## Ethereum launch cost scenarios

The table uses gas receipts from the mainnet fork at block 26,635,237, with the sixteen-member receipt from the Geth Osaka benchmark above. Each column gives the effective gas price and an illustrative ETH/USD price. The calculation is gas × gwei × ETH/USD ÷ 1 billion. Figures cover execution gas, including calldata, before relayer markup or a profit floor. The wallet obtains the executable quote before signing. [Fork measurements](../../config/measured-gas.json)

| Action | Gas | 1 gwei, $2,000/ETH | 5 gwei, $3,000/ETH | 20 gwei, $4,000/ETH |
| --- | ---: | ---: | ---: | ---: |
| Deposit ETH into its idle position | 180,477 | $0.36 | $2.71 | $14.44 |
| Commit the root over new notes (separate transaction) | 1,028,702 | $2.06 | $15.43 | $82.30 |
| Claim a payment through the relayer (one note, fee note) | 4,354,671 | $8.71 | $65.32 | $348.37 |
| Pay through the relayer (two notes, fee note) | 4,515,466 | $9.03 | $67.73 | $361.24 |
| Withdraw through the relayer (two notes, public fee) | 4,446,991 | $8.89 | $66.70 | $355.76 |
| Convert idle ETH to Aave through the relayer (two notes) | 4,839,292 | $9.68 | $72.59 | $387.14 |
| Convert Aave ETH to idle through the relayer (two notes) | 4,709,650 | $9.42 | $70.64 | $376.77 |
| Merge 8 notes into one | 4,577,120 | $9.15 | $68.66 | $366.17 |
| Merge through the relayer, including the fee transaction | 9,006,101 | $18.01 | $135.09 | $720.49 |
| Three-member batch, per filled member | 5,208,668 | $10.42 | $78.13 | $416.69 |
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
| ETH conversion   |  6,000,000 |         98,304 |
| Consolidation    | 11,000,000 |        196,608 |

The direct deposit and withdrawal budgets include an allowance for Aave. A sponsored deposit also pays for the permit and adapter transfers. The direct deposit budget does not cover that route. Swaps are quoted separately.

The relayer prices its quotes from the measurements themselves (see [Intent Service](RELAYER.md#what-the-service-relays)).

The [Ethereum wallet](../../apps/web/src/relay-fee-ceiling.ts) uses its own gas and token prices to cap the service charge. It allows at most 30% markup on the applicable gas budget, with separate budgets for batch tiers, token payouts, reserve withdrawals and an inline root commitment. Private fee notes allow one extra unit for rounding. The wallet checks the expected sponsored deposit fee and the signed maximum separately. The RFQ limit applies only to the disclosed network charge. Review the exchange rate separately.

If a fresh root requires another quote, the wallet checks its price and deadline again. A change of executor or submission key requires a fresh review. These checks do not depend on competing offers. Record the available operators and compare displayed fees with final receipts on each enabled route. Ordinary Sepolia does not exercise the Ethereum price ceilings.

`node --experimental-strip-types scripts/lib/action-gas.ts` generates `config/action-gas.json` from these budgets; `--check` verifies it and fails once a measurement outgrows its budget with headroom (`just test-repository` runs it). The UI combines these gas budgets with network pricing and ETH/USD data. Base estimates additionally account for L1 data and operator charges. Protocol fees, DEX fees, slippage and intent service reimbursement remain separate. Missing or stale pricing is shown as unavailable.
