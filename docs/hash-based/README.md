# hash-based-seal

Seal is a shielded multi-asset pool on Ethereum whose proofs are hash-based STARKs. Its proofs use Keccak and Poseidon1 without curve operations or a trusted setup. The soundness analysis models the transcript hashes as classical random oracles. End-to-end knowledge soundness and simulation of the complete client proof remain open. [Soundness analysis](SOUNDNESS.md) and [zero-knowledge analysis](ZK.md). The exceptions are outside the proofs and the pool: the sponsored-deposit adapter checks the owner's public-wallet ECDSA signature, and a deposit address's rescuer signs with ECDSA to move tokens sent there by mistake (`docs/SPEC.md` §4.8, §4.12).

## What you can do

Gas is the whole transaction on Anvil with the real verifiers at profile P100T (`make e2e` receipts, `docs/SPEC.md` §4.7), unless marked *est.* Section numbers (§) are those of `docs/SPEC.md`.

| Action | What it does / what stays private | Gas | ≈ USD at 0.5 gwei | ≈ USD at 5 gwei |
|---|---|---|---|---|
| **Deposit** | ETH or any listed ERC-20 into its idle or Aave position. The amount and the depositor are public; the note, and so who later spends it, is private. | 123k–203k | $0.09–0.15 | $0.92–1.5 |
| … then `commitRoot` | Records the tree's root so proofs can use it. Anyone may call it; one call serves every deposit since the last one. | ~1.03M | $0.77 | $7.7 |
| **Sponsored deposit** | Relayed, with an EIP-2612 permit: the owner signs, a relayer submits and takes a capped fee in the token, so the owner needs no ETH (§4.8). | 407k | $0.31 | $3.1 |
| **Deposit address** | A CREATE2 address bound to the owner's note terms that anyone, an exchange included, can pay like any address. Anyone sweeps it into the pool for a capped fee; tokens sent there by mistake leave only by the rescuer's ECDSA signature (§4.12). | 164k–236k per sweep | $0.12–0.18 | $1.2–1.8 |
| **Private transfer** | Final payment to another key's note. Asset, amount, sender and recipient stay hidden. | 4.25M | $3.2 | $32 |
| … relayed | A relayer submits it and is paid by a private fee note (the proof's third output), so the fee, too, stays hidden. | 4.34M | $3.3 | $33 |
| **Reclaimable payment / payment link** | A pending note: the recipient claims it at any time; the sender may refund it after 7 days. Claim and refund share one nullifier, so only one of them wins (§1.7). | claim 4.29M, refund 4.29M | $3.2 | $32 |
| **Withdraw** | To any address, relayed, with a public fee to the relayer, from an idle position or from Aave with its yield. The position, amount and recipient are public; which note paid is not. | 4.35–4.37M; Aave 4.49M | $3.3–3.4 | $33–34 |
| **Swap (zkIntents)** | Limit and Dutch-auction orders, filled by capital-free solvers; crossing orders net against each other, and an owner can keep several orders open at once. The order's terms are public at fill; the owner is not. The pool manager sets a fill fee of at most 25 bps, and an increase waits 14 days (§4.3, §4.9). | 4.53M; 2-order fill 9.03M | $3.4; $6.8 | $34; $68 |
| … through the route solver | A reference solver that fills an intent through a route of calls (Uniswap V3 and others), with no capital (§4.10). | ~4.72M *est.* | $3.5 | $35 |
| **RFQ** | Two parties swap atomically: two proofs in one transaction. Assets, amounts and parties stay hidden (§4.4). | 8.60M | $6.4 | $64 |
| **Idle ↔ Aave conversion** | One proof moves a note's value between a token's idle and Aave positions; the owner appears only as a precommitment (§4.11). | ~4.52–4.57M *est.* | $3.4 | $34 |
| **Consolidation** | Merges up to 8 notes of one key and one position into 1 (§6). | 4.46M | $3.3 | $33 |
| **Batch settlement** | 1 to 16 transfers or withdrawals settle under one aggregated proof in four transactions; a slot that went stale is skipped and its relayer is not paid (§A, §B). | 17.16M for 8, ~2.15M per action | $1.6 per action | $16 per action |
| **Browser proving** | WASM in a Web Worker, multi-threaded in a cross-origin-isolated page: a transfer proves in 1.2–1.8 s, and the witness never leaves the page (§7). | browser proofs: 4.26–4.39M | — | — |
| **Memos** | The 1,502-byte X-Wing envelope delivers the note off chain. The action binds its hash and a 32-byte symmetric recovery hint. The pool emits the hint for recovery from the sender's words. Eight ETH withdrawals with nonzero hints used 16,537,332 gas on Anvil (§4.13). | none | — | — |
| **Recovery from 24 words** | The key and every note secret derive from the 24 BIP-39 recovery words (seal-pool-mono's KDF). Each action carries a 32-byte hint sealed under a key from the words; the words and the pool's logs alone rebuild every note the wallet kept: change, splits, payment-link payments, intent and RFQ proceeds, consolidations (§1.2, §4.13, §4.14). `seal-stark note --words`, `seal-stark recover`, and `words` in the witnesses. | none | — | — |
| **Pool manager** | Lists positions, add-only, with no removal, so notes always stay spendable and withdrawable; sets the fill fee. It cannot move funds, pause, upgrade, or charge on deposits, withdrawals, transfers or conversions (§4.9). | — | — | — |

Dollar estimates assume ETH at $1,500 and the gas prices in the column headings.

*est.*: the adapter's measured gas without verification (route solver: one USDC → WETH intent, 630k; conversion: 426k–481k; mainnet fork, real Uniswap V3 and Aave V3, §4.10, §4.11) plus one verify transaction with its calldata, about 4.09M (§5.3). The same sum for an intent fill (mock, 379k + 4.09M) is within 2% of its measured 4.53M.

**Underneath:**
- **Direct path:** one proof per action. **Batch path:** 1–16 client proofs bound to the batch tag aggregate into one recursive root of sixteen slots.
- **Client proof privacy.** The KoalaBear prover uses `HidingFriPcs`, salted Merkle trees and masks seeded from OS randomness. The algebraic simulator and the remaining complete-transcript obligations are described in [the zero-knowledge analysis](ZK.md).
- **Immutable contracts:** no upgrade, no pause; the pool manager above is the one privileged role.

> End-to-end proof of concept. Not audited. Do not deposit real funds.

## Try it

Run from the monorepo root. The terminal demo defaults to eight wallet proofs in the 16-slot tree.
It marks padding and verifies the aggregate against the committed key. Proving times and proof
sizes come from the run. The gas table comes from a separate four-transaction Geth replay.

```sh
make demo
make demo DEMO_ARGS="--count 5"
just demo-batch --count 16
just test-seal-fork
```

Demo outputs go to `.local/hash-based/demo-batch`.
The relayer accepts batch client proofs made with `crates/target/release/seal-stark` or the
browser prover, queues them and settles them in batches of up to sixteen:
[the batch route](../../intent-service-rs/README.md#batch-route).

## Numbers

The pool sets no deposit TVL cap for listed ETH or ERC-20 positions. Aave's reserve rules
apply to Aave deposits.

Proving time and memory were measured on an Apple M4 Pro with 24 GB. Details are in `docs/SPEC.md` (§4.7, §5, §6, §7.5, §B.5).

**Direct path.** These whole-action P100T Anvil receipts (`make e2e`) predate packed field multiplication. Current verify-only receipts are 4,146,444 gas for the transfer fixture and 4,146,782 for the withdrawal fixture (§5.3).

| Action | Gas |
|---|---|
| Deposit: ETH idle / ERC-20 idle / ERC-20 Aave (warm) | 123k / 135k / 203k |
| Sponsored deposit, ERC-20 idle with permit (relayed) | 407k (first of a new token: cold slots) |
| `commitRoot` (shared by every deposit since the last commit) | ~1.03M |
| Private transfer (self-submitted) | 4.25M |
| Private transfer, relayed, with a private fee note to the relayer | 4.34M |
| Reclaimable payment: claim / refund after 7 days | 4.29M / 4.29M |
| Relayed withdraw, ERC-20 / ETH | 4.37M / 4.35M |
| Withdraw from Aave with yield | 4.49M |
| Intent fill (zkSwap) with 10 bps fill fee | 4.53M |
| Intent fill, 2 open orders (2 proofs) | 9.03M |
| RFQ settle (two proofs) | 8.60M |
| Consolidation (3 notes + 5 dummies, relayed) | 4.46M |

Adapter logic without verification (forge, mock verifier; `docs/SPEC.md` §4.6, §4.10–§4.12): route-solver fill with one swap 539k; idle ↔ Aave conversion 323k–366k (add one verification); deposit-address sweep 164k (later) to 236k (first, deploys the address).

Of each proof's cost, about 2.89M is verify execution and about 73 KB is calldata (P100T).
The Forge steady-state fixture measures **110,801 gas** for idle ETH deposit execution
(SPEC §4.6).

**Batch path, 16 slots, four transactions** (Forge, committed fixture, 8 real slots of withdrawals and transfers, `docs/SPEC.md` §B.5).

| | |
|---|---|
| `authenticateCompact` FRI paths / input paths | 2,302,970 / 2,478,560 gas |
| `certify` | 10,368,848 gas |
| `settle` (8 real slots) | 2,010,674 gas |
| Total | 17,161,052 gas, about **2.15M per action** |
| Aggregation | 88.5 s wall, 4.6 GB peak footprint on M4 Pro (`batch-fixture-transact --slots 16 --threads 4 --scratch off`) |

**Quoted batches of 2–16.** Local Geth 1.17.11, Osaka rules, P100, distinct fresh ETH recipients and relayers, measured on the route before slots could be skipped. Each client fixed the payee, fee and deadline before proving. The three-transaction route authenticated input paths and FRI paths separately and then verified the proof prefix and settled all withdrawals.

| Withdrawals | Total gas | Gas per withdrawal | Largest signed transaction | Gas of final transaction |
| ---: | ---: | ---: | ---: | ---: |
| 2 | 16,574,585 | 8,287,293 | 87,862 bytes | 11,377,515 |
| 16 | 20,473,047 | 1,279,565 | 94,486 bytes | 15,181,817 |

For sixteen, separating certification and settlement used 20,542,326 gas over four transactions. Every transaction fit the 16,777,216 cap. The largest gas item on that route was certification at 10,884,843. These receipts cover settlement after the deposits and root commitment. Actual costs depend on the proof, payout mix and pool state. The two-user batch cost more per withdrawal than the direct route in this run. The fee coordinator publishes both prices. [Relayer operation and wallet flow](../../intent-service-rs/README.md#batch-route)

The current worker uses lossless path compression and separate proof certification by default. A second replay used Geth 1.17.11 with 17 prior deposits, fresh ETH recipients and relayers, and an explicit 16,400,000 gas limit per settlement transaction. The test checked both nullifiers, all three outputs per withdrawal, recipient balances and fees.

| 16 withdrawals, four transactions | Input paths | FRI paths | Certify | Pay out | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Mainnet rules (Osaka, 60M block) | 2,698,950 | 2,472,690 | 10,884,865 | 4,366,283 | 20,422,788 |
| Sepolia rules (Amsterdam, 200M block) | 4,318,104 | 3,955,608 | 10,968,785 | 12,565,363 | 31,807,860 |

On Osaka the three-transaction compact route cost 20,353,487 gas for sixteen and 17,021,913 for four. The default four-transaction route used 17,072,293 gas for four, compared with 17,974,860 for four direct withdrawals. On Amsterdam the four-transaction route for four cost 22,253,151 gas versus 20,790,880 for four direct withdrawals. At five, the same route used 23,418,054 gas versus 25,989,139 for five direct withdrawals. Proving compute, gas prices, fee margins and waiting time also affect user quotes.

**Contract calls.** A direct withdrawal can fund one arbitrary contract call and redeposit its actual output as a private note in the same transaction. The proof binds the target, calldata, output position, credit minimums and fee. Anyone observing settlement sees the swap and its amounts. The deposited note can be spent privately. [Adapter and fee integration](../../intent-service-rs/README.md#batch-route)

**Direct circuits at profile P100T**

| Circuit | Trace | Constraints | Public values | Prove | Proof |
|---|---|---|---|---|---|
| `TransactAir<2,3>` | 256 × 199 | 485, degree 3 | 76 | ~0.1–0.5 s | ~73 KB |
| `ConsolidateAir<8,1>` | 512 × 198 | 393, degree 3 | 93 | ~0.9 s | ~79 KB |

**Browser proving** (WASM in a Web Worker, P100T; `make e2e-browser`, headless, Apple M4 Pro, two runs on a shared machine; peak = WASM linear memory):

| Browser | Transact `<2,3>`, threads | Consolidate `<8,1>`, threads | Transact, 1 thread |
|---|---|---|---|
| Chromium 159 (12 threads) | 1.2–1.4 s, 842 MiB | 2.0–2.1 s, 1674 MiB | 6.2–7.0 s, 818 MiB |
| Firefox 159 (12 threads) | 1.7–1.8 s, 842 MiB | 2.5–3.5 s, 1674 MiB | 9.6–12.0 s, 818 MiB |
| WebKit 27.2 (8 threads; Playwright's, Safari itself not run) | 1.2–1.3 s, 834 MiB | 2.0–2.4 s, 1667 MiB | 5.9–7.6 s, 818 MiB |

Single-threaded, a P100T transact proof takes more than 5 s, so the prover uses WASM threads (`wasm-bindgen-rayon`) when the page is cross-origin isolated (COOP + COEP) and falls back to one thread otherwise. The `.wasm` is 1.3 MB (1.6 MB with threads). On chain, a browser transact costs 4.26–4.39M gas and a consolidation 4.39–4.44M (`docs/SPEC.md` §7.5).

## Design in brief

- **Field and proofs:**
  - KoalaBear (p = 2^31 − 2^24 + 1) with a quintic extension (155 bits).
  - Plonky3 `=0.9.0-rc.2` and Plonky3-recursion `3a69ba6`, with one minimal patch recorded in `vendor/PATCHES.md`.
- **Profile P100T** (direct proofs): blowup 2^10, 17 queries, FRI arity 8, 22-bit query PoW. The modeled interactive round bounds exceed 105 bits for transact and consolidation, and 102 bits using BCHKS25's proximity-gap count. The batch client uses blowup 2^9, 22 queries and 16-bit query PoW. The intermediate layers use 48 queries with 16-bit PoW, each above a 108-bit round bound, and the root uses 20 queries with 24-bit PoW, at 102.59 bits. Summed over every proof occurrence, the modeled whole-tree estimate is 101.4895 bits for eight slots and 101.3716 for sixteen. [Settlement soundness analysis](SOUNDNESS.md#8-4-settlement-keys)
- **Hashes:** keccak256 for Merkle commitments and Fiat–Shamir; Poseidon1-16 with 8-element digests for notes, nullifiers and the depth-32 note tree.
- **Notes:**
  - `cm = H(H(TAG_NOTE ‖ pre ‖ position), shares)`, where `pre = H(TAG_PRE ‖ pk ‖ blind)` and `position = token | mode << 160`.
  - The nullifier is `nf = H(cm, H(TAG_NF ‖ sk ‖ index ‖ scope))`, scoped to the chain and pool; a pending note's is `H(cm, H(TAG_NF_PEND ‖ pendPre ‖ scope))`.
  - Every proof always has 2 inputs and 3 outputs (recipient, change, relayer fee note). Unused inputs are dummies that look real, so every proof has the same shape.
  - The asset is private unless the proof pays out publicly.
- **Context binding:** `ctx` binds the chain id, the pool, the recipient, the relayer, the fee, an action hash, a memo hash, a recovery hint and an expiry. A proof cannot be redirected or replayed elsewhere.
- **Extensible:**
  - New DeFi actions are contract adapters bound through `actionHash` (as the intent and RFQ adapters are), and need no circuit change.
  - New constraint modules compose in `seal/crates/air`, and the Solidity verifiers are regenerated from the AIR.

## Layout

| Path | What |
|---|---|
| `seal/crates/air` | The circuits (AIRs), Miden-style: `trace/` (layouts) and `constraints/` (poseidon, merkle, note, value, public, register), composed by `transact.rs` and `consolidate.rs` |
| `seal/crates/core` | Trace generation, proof configs, prove/verify, the Rust mirror of the EVM verifier, the Solidity generators, and the keys from the recovery words and the rebuild from the logs (`keys`, `recover`, vectors in `testdata/keys.json`). With feature `verifier` alone: the relayer's native verifier, `verify_transact` / `verify_consolidate` (about 1.8 ms per proof), without the prover's dependencies (`docs/SPEC.md` §5.7) |
| `seal/crates/agg` | The batch path: aggregation layers, root calldata, and the root verifier generator (generic over the child circuit) |
| `seal/crates/client` | The client layer shared by the CLI and the browser: note files, JSON witnesses, transact and consolidate proving, pool calldata, wallets of recovery words |
| `seal/crates/cli` | `seal-stark` (package `seal-stark-cli`): the demos, `note`, `pending`, `deposit`, `transact`, `consolidate` (flags or `--witness`; `--words`), `recover`, batch commands, generators and fixtures |
| `seal/crates/wasm` | The browser prover: `proveTransact` / `proveConsolidate`, `depositNote` / `rebuild` (wasm-bindgen), TypeScript types, and in `js/` the npm package `@seal-pool/prover` (the Web Worker, `createProver`, a Node entry and both builds; `make wasm-package`), a page and the Node and Playwright tests |
| `contracts/src` | The hasher `Poseidon1KB16`, `SealPool`, `TransactVerifierP100T` and `ConsolidateVerifierP100T` (+ constraint stages and data), `RootVerifierTransact16P100`, `BatchSettlement`, `IntentAdapter`, `RfqAdapter`, `DepositAdapter`, `SealRouteSolver`, `ConvertAdapter`, `SealDepositAddressFactory` / `SealDepositAddress` |
| `contracts/test` | Forge tests (real-proof fixtures in `contracts/testdata`) |
| `clients/memo` | Client-side memo formats (envelope and recovery hint) and their test against seal-pool-mono's vectors (Node 22) |
| `scripts/` | The scripts behind the make targets |
| `formal/` | The Lean protocol model of `SealPool`: state, transitions, spend relations, premises, goals (`formal/README.md`) |
| `docs/` | `SPEC.md` (normative), `OPEN_QUESTIONS.md`, `RUST_STYLE.md`, `ZK.md` (the zero-knowledge argument) |

## Status

- **Done:**
  - the transact circuit and its verifier (direct path);
  - `SealPool` with idle and Aave positions;
  - the intent and RFQ adapters;
  - sponsored deposits (`DepositAdapter`);
  - the pool manager: add-only position listing and the intent fill fee;
  - the route solver, idle ↔ Aave conversion and deposit addresses;
  - batch settlement of 1–16 slots in four transactions;
  - consolidation (circuit, verifier, `SealPool.consolidate`);
  - browser proving (WASM in a Web Worker; Chrome, Firefox and WebKit);
  - scoped nullifiers, reclaimable notes and the private relayer fee output;
  - off-chain envelopes and on-chain symmetric hints (`clients/memo`);
  - keys and note secrets from the 24 recovery words, and the rebuild of a wallet from its words and the pool's logs;
  - Anvil end-to-end runs for all of these.
- **Next:**
  - batches of 16 with the tree update in the batch proof (issue #1).

Open questions are listed in `docs/OPEN_QUESTIONS.md`.


### Prover memory

`seal-stark` keeps every allocation of at least 16 MiB in unlinked scratch files under
`/var/tmp` (Linux) while it proves a batch, and uses mimalloc for the rest. On a 16 GiB Apple
M2 Pro at four workers, 16 slots aggregate in 195.84 s with a 0.70 GB process footprint. The
root proof maps at most 3.8 GiB of scratch, so the command asks for 6 GB of free disk there;
with less, or with `--scratch off`, it keeps everything in memory.
SPEC §B.5 has the measurements.
