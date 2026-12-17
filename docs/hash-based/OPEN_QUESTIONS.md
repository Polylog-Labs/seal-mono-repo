# Open questions

These notes record proposals and decisions at the time they were discussed.
Some refer to earlier circuits or keys. See the [specification](SPEC.md) for
release parameters and the [soundness analysis](SOUNDNESS.md) for the
conditions on the estimates.

Review any proposed cryptographic parameter change here before changing the implementation.

## Q1. `ctx` keeps 240 of the 256 bits of the keccak hash.

`ctx` packs `keccak256(abi.encode(CTX_TAG, chainId, pool, recipient, relayer, fee, actionHash, memoHash, hint, expiry))` into eight
30-bit limbs. That keeps 240 bits, so second-preimage resistance on the binding is about
2^240 classically and 2^120 against Grover. This is above the design target of 100 bits
for the proofs (SPEC §0.6). It was chosen so that every limb is canonical in KoalaBear without a
range check. Recorded for review, not blocking.

The formal model names this **premise K240** (SPEC §2.2): keccak256 reduced mod 2^240 is
second-preimage resistant (about 2^240 work) and collision resistant (about 2^120, the generic
bound, which applies where one party chooses both contexts). Its other inputs are proved: the preimage is fixed-width `abi.encode`, so it is
injective, and the limbs are exactly bits 0..240 of the hash (`seal_core::statement` tests).

## Q2. Poseidon1, not Poseidon2, for notes, nullifiers and the tree. **Decided.**

ePrint 2026/306 ("Skipping Class", Merz and Rodríguez García) attacks
Poseidon2's non-MDS internal matrix:
* "Spending 4 degrees of freedom per round, the attack can skip ≈ t/4 full rounds."
* For one recommended 128-bit parameter set it improves algebraic collision attacks by 2^106.

Two sources characterise its effect:
* The authors say it does not take Poseidon2 below its claimed security level.
* D. Khovratovich's Poseidon Initiative slides (2026) say it "does not break recommended
  parameters outright, but substantially erodes the security margin". The Initiative moved
  its 2026 bounty to Poseidon1 over KoalaBear (MDS matrix).

**Decision.** The pool is immutable, so its hash cannot change after deployment: notes,
nullifiers and the tree use Poseidon1-16, which keeps an MDS matrix in every round. Poseidon2-16
would have the same AIR width and constraint count and would be cheaper only in the on-chain
hasher (SPEC §0.2).

## Q3. The aggregation layers are not zero-knowledge. **Accept.**

**Decision.**
* Each client proof is ZK (Plonky3 `HidingFriPcs`, SPEC §0.7, §A.1).
* The aggregation layers that verify the 8 client proofs of a batch inside circuits do not
  hide their witness (SPEC §A.8).

**Reasoning.**
* That witness is the client proofs. They are already given to the aggregator, and they are
  zero-knowledge for their own statements.
* The aggregation proofs reveal at most what the client proofs reveal.
* The aggregator learns nothing private that a direct-path relayer would not.

**Composition** (`docs/hash-based/ZK.md` §8).
* The batch proof is Agg(client proofs, public statements, the aggregator's own coins), a
  public algorithm.
* For two witness tuples of the same statements, the client proofs are indistinguishable,
  with error at most 8·ε_client over the slots.
* Applying Agg cannot increase that distance. So the batch proof reveals nothing beyond the
  statements, and Agg(S(x_1), …, S(x_8)) simulates it.
* The step uses client ZK for the concrete Poseidon1 that the circuits evaluate (the standard
  heuristic instantiation of the random oracle for recursion).

**Remaining question, for review.** Whether a formal composition statement is needed (a
simulator for the outer transcripts given only the client proofs). User decision: "Recursive
does not need to be zk afaik."

## Q4. 25-byte Merkle digests in the STARK commitments. **Declined.**

**What it would buy.** Truncating keccak Merkle nodes to 25 bytes would shrink every Merkle
sibling in the calldata of a proof, and the gas that pays for it.

**Why it is declined.**
* Commitment collision resistance would fall to exactly 100 bits, the binding term with no
  margin. It is a cryptographic parameter.
* It needs a non-standard MMCS in both Rust and Solidity, which Plonky3 does not test.

Kept at 32 bytes.

## Q5. Tree depth 32.

**Depth and cost.**
* 2^32 leaves. Each input's path takes 32 rows of its 48-row segment in TransactAir (SPEC
  §2.5); depth is not what limits the AIR's size.
* On chain, an insert costs about one compression on average, and `commitRoot` 32
  compressions in one hasher call, about 1.0M gas (SPEC §0.4).

**Possible saving.** Proving the tree update inside a batch (SPEC §B.3) would remove the
per-leaf hashing of batched outputs. Depth is fixed in an immutable pool.

## Q6. Deposit TVL caps. **Uncapped.**

The pool sets no deposit TVL cap for any listed ETH or ERC-20 position. The proof's amount
bounds and Aave's reserve rules still apply (SPEC §4.2).

## Q7. One asset per transact proof. **Proposed.**

seal-pool proves up to 8 assets, 8 inputs and 8 self outputs per proof. `TransactAir` proves
2 inputs, 3 outputs (payment, change and the relayer's fee note) and one asset:
* Withdraw, transfer and swap need only one asset.
* Each extra input adds a 32-level Merkle path (48 rows with its key and note rows) and an
  on-chain nullifier (about 22k gas).

`N_IN` and `N_OUT` are const generics, so a consolidation variant (for example 8×2) can be
added later without changing the note format.

## Q8. Envelope and action-hint delivery (#13, #28). **Decided by the owner.**

The 1,502-byte receiver envelope travels off chain. The proof context binds its
keccak256 and a distinct 32-byte symmetric recovery hint. The pool emits both
the hash and the hint for each settled action (SPEC §4.13). Q12 covers deposits.

## Q9. Four Poseidon1 compressions carry no domain tag. **Reword the spec; no tags.**

Found by the domain inventory (#44, SPEC §1.1). SPEC §0.2 says every hash in §1–§6 "starts
with a domain tag in lane 0 of its first permutation", and §0.3 that "every leaf and every
other hash starts with a tag". Four 16 → 8 compressions of two digests do not:
* tree nodes `compress(l, r)` (§0.3, which states it);
* the second block of a commitment, `compress(out(TAG_NOTE ‖ …), shares)` (§1.4);
* nullifiers `nf = compress(X, nk)`, with `X = cm` or `rho` (§1.5, §1.7);
* `pair = compress(recipientPk, refundPk)` (§1.7).

**Analysis.**
* Each one sits at a fixed row of the AIR, and its inputs are fixed columns: a tagged hash's
  output, a range-checked share block, or private digests. No relation reads the output of one
  as the output of another: nullifiers are never leaves, a `pair` is only an input of the
  tagged `PEND` block, and a leaf is found at the fixed depth of 32.
* An overlap, such as `pair(a, b) = node(a, b)`, is the same function on the same input. It is
  not a collision, and no statement relies on telling the two apart.
* So the binding of each still reduces to collision resistance of the truncated permutation, the
  premise the tree already uses (§0.2).

**Decision.** Reword the SPEC; add no tags and change no inputs. SPEC §0.2,
§0.3 and §1.1 now say that every *first-block* hash is tagged, and §1.1 lists these four
compressions as untagged by design, with the analysis above. No tag, input or parameter
changed.

## Q10. A pending note's nullifier is per commitment, not per leaf. **Option 2.**

Found while stating the refund goal of the Lean model (#40, `formal/`, `Goal_refundDelay`).
`nkPend = out(TAG_NF_PEND ‖ pendPre ‖ scope ‖ 0^2)` hashes no leaf index (SPEC §1.7: "rho makes
pendPre unique"), so every leaf with the same commitment has the same nullifier. Whoever knows
`pendPre` (the sender, and the recipient) can insert another leaf with that commitment: a
deposit, or a transact output of the same position and shares.

**Effect.** A sender can cancel a pending payment before the 7 days, at the cost of its value:
1. insert the pending commitment `P` (value v) at leaf i, and wait 7 days;
2. pay the recipient with a second leaf j holding `P`;
3. refund at once, proving leaf i against a root at least 7 days old. The nullifier of `P` is
   spent, so leaf j can no longer be claimed.

The sender put in 2v and got v back; the other v stays in the pool, unspendable. The recipient
can race the refund (a claim of either leaf spends the same nullifier). Nothing is stolen, but
the guarantee of §1.7 (the sender "can take it back after 7 days"; "a refund cannot be
backdated") holds per leaf, not per payment.

**Options.**
1. Accept and document: a recipient can rely on a pending note only once it is claimed; the
   7 days protect the sender's refund, not the recipient's claim.
2. Hash the leaf index into the two zero lanes:
   `nkPend = out(TAG_NF_PEND ‖ pendPre ‖ scope ‖ idx_lo ‖ idx_hi)`. A claim and a refund of one
   leaf still share a nullifier, and another leaf with the same commitment becomes a separate
   note with its own 7 days. This changes `TransactAir` and its verifier.

**Decision: option 2.** `nkPend = out(TAG_NF_PEND ‖ pendPre ‖ scope ‖ idx_lo ‖
idx_hi)`, with the regular nullifier's 16-bit limb split of the leaf index (SPEC §1.5, §1.7). The
`NKP` row takes the two lanes from the index accumulators that the `NK` row hashes and the
Merkle path consumes, so the key hashes the index of the leaf whose path the proof opens; the
row keeps its 16 constraints (two lanes change from zero to the accumulators). A claim and a
refund of one leaf still share its nullifier. Built in `TransactAir`, its witness, `seal_core`
(`pending::nk_pend_input`, `PendingNote::nullifier(scope, index)`, the rebuild) and the
regenerated direct verifier. Tests: `pending::tests::a_second_leaf_with_the_same_commitment_is_its_own_payment`
reproduces the attack above (the refund of leaf i settles, leaf j stays claimable and refuses a
refund before its own 7 days), and `constraints::note::tests::nkp_row_hashes_the_leaf_index`.
The Lean model states the refund-per-payment goal (`Goal_refundPerPayment`) and proves its core,
`pendingNullifier_perLeaf`. The batch child changes with `TransactAir`, so the batch fixture and
root key are regenerated on the M4 (#48).

## Q11. Refunding a pending payment to another account from the words alone. **Option 1.**

A refund proves the pending note's opening: `pair = compress(recipientPk, refundPk)` and `rho`
(SPEC §1.7). From the words and the chain a sender rebuilds `refundPk` (its own `pk`), `rho`
(`payment.rho`), the value (the hint) and the leaf (SPEC §4.14). `recipientPk` is the gap:
* For a **payment link** it derives from the words (SPEC §1.2), so the note is rebuilt whole and
  refundable.
* For a payment to **another account's key** the chain never shows `recipientPk`. It is 8 elements
  (31 bytes), and the 31-byte hint body already carries the op, two lengths, the change and the
  payment value, with 3 check bytes. It does not fit, and no hash-only construction lets the
  sender rederive another account's key.

**Options.**
1. **As seal-pool-mono** (`KEYS.md` §5: "Reclaiming a transfer you sent to another account,
   unclaimed: no"). The rebuild finds the payment (value, leaf, that it is unclaimed) but the
   refund needs `recipientPk` from the wallet's state, backup or account file. Payment links stay
   fully recoverable.
2. **A 64-byte hint on every action.** The second word carries `recipientPk` under the same
   keystream (filler under the keystream otherwise, so every action looks alike). About 1k more
   gas per action, and it changes #28's 32-byte hint.
3. **Pending payments only to one-time keys.** Every pending payment goes to a link-style key
   from the words, delivered to the recipient in the envelope. The sender could then claim it
   at any time too, so the recipient loses the 7-day guarantee. Not recommended.

**Decision: option 1, parity with seal-pool-mono.** A refund of a payment to
another account's key needs `recipientPk` from the wallet's records (state, backup or account
file). The rebuild finds such a payment (value, leaf, whether it is unclaimed) and reports it
unopened (SPEC §4.14). Payment links stay fully recoverable from the words. The hint stays 32
bytes, and the derivations of SPEC §1.2 are unchanged.

## Q12. Carrier for the deposit hint. **Decided by the owner (issue #28).**

The owner approved the 32-byte symmetric deposit hint in pool calldata and the
`Deposit` event, sponsored signatures and deposit-address terms. SPEC §4.13 specifies
its public nonce and HKDF tag. No key encapsulation or receiver envelope travels on
chain. The wallet checks the note commitment after a tag match.

## Q13. Hiding level of 4-element Merkle salts. **5 salt elements.**

Found by the zero-knowledge argument (#45, `docs/hash-based/ZK.md` §7). Every committed row is hashed with
4 uniform KoalaBear elements of salt (`config::SALT`): 123.95 bits. The IOP itself is
honest-verifier ZK with error about 2^-123, and every masking condition holds with a wide
margin (`docs/hash-based/ZK.md` §6). The hiding of the salted Merkle trees is the weakest term of the
non-interactive proof:
* **Direct attack.** Learning an unopened row needs the exact salted preimage of one of the
  ≤ 112 leaf digests a proof reveals. The advantage is ≤ t_q · 2^-117 for t_q hash
  evaluations.
* **Generic bound** (Chiesa–Yogev, Remark 18.6.9, as applied by Atapoor, Delpech de Saint
  Guilhem and Kindi 2026). The hiding error is ≤ 2·q·l·t_q/2^s, with q the leaves opened and
  l all leaves. That gives t_q · 2^-95.7 (transact), 2^-94.5 (consolidation) and 2^-96.4
  (batch client proofs). This is below the 100 bits the soundness side targets. The bound is
  loose (it charges every leaf as a target), but it is the published one.

**Option.** Five salt elements (154.9 bits) would give about t_q · 2^-125 under the generic
bound. Each proof carries 13 salts per query for transact and 14 for consolidation (randomizer,
trace, 8 quotient chunks, and one per FRI round). So the cost is +832 calldata bytes per
transact proof and +896 per consolidation, plus 4 hashed bytes per salt. It would
regenerate the verifiers, and the batch circuits and root key (`RecValHidingMmcs<…, SALT>`).

**Decision: 5 salt elements** (`config::SALT = 5`) for every profile where
the argument of `docs/hash-based/ZK.md` applies: the direct proofs (P100T) and the batch client proofs
(P100_BATCH inner), which share the hiding MMCS. Under the generic bound the hiding error is
now t_q · 2^-126.6 (transact), 2^-125.4 (consolidation) and 2^-127.4 (batch client); the direct
attack costs about t_q · 2^-148 (`docs/hash-based/ZK.md` §7). The direct verifiers and fixtures are
regenerated here; the batch circuits and root key are regenerated on the M4 (#48).

## Q14. Do the direct round bounds need DKT26 Theorem 5.12? **17 queries at P100T.**

Found by the soundness bound (#42, `docs/hash-based/SOUNDNESS.md`). Every recomputed bound is at least
100 bits, and every condition of the theorems it uses holds at our parameters:

| Proof | Bound with DKT26 Thm 5.12 | With BCHKS25 Thm 4.2 instead | Estimator |
|---|---|---|---|
| Transact, P100T | 101.55 | **99.80** | 101 |
| Consolidation, P100T | 101.43 | **99.28** | 101 |
| Transact, P100 (batch client) | 105.16 | 102.77 | 105 |
| R (root) | 102.59 | not computed | 102 |

At P100T the query term (16 queries at blowup 2^10, 22-bit PoW) and the batching term of the
498 committed (column, point) pairs balance at about 101.5 bits. Batching uses the
proximity-gap count of Dao–Kominers–Thaler, *Reed–Solomon codes beyond Johnson* (ePrint
2026/2056, Theorem 5.12 with Lemma 5.3): (8/3)·n·t³/ρ⁻ exceptions per curve degree. ArkLib
machine-checks it (`ReedSolomon.exists_johnson_curve_exactPowerAgreement_closed`). Plonky3's
estimator uses the same count. The older count of BCHKS25 (ePrint 2025/2055, Theorems 1.5 and
4.2) is about t² larger, and with it the direct proofs fall to 99.80 and 99.28 bits.

The machine-checked proof of DKT26 is the main evidence for
it so far.

**Question for the owner.** Accept DKT26 Theorem 5.12 (as checked in ArkLib) as a premise of
the 100-bit claim for the direct proofs? If not, P100T needs more margin. For example, 17
queries instead of 16 give 103.2 bits for transact under BCHKS25's count alone (at m = 3), for
about 1/16 more query calldata. Any such change is a cryptographic parameter, so nothing changes
until decided.

**Decision.** With 17 queries the modeled direct round bounds clear the 100-bit
target under both counts. The release values come from [SOUNDNESS §5](SOUNDNESS.md#5-numbers).

| Proof | DKT26 Thm 5.12 | BCHKS25 Thm 4.2 |
|---|---|---|
| Transact, P100T, 17 queries | 105.67 | **103.22** (m = 3) |
| Consolidation, P100T, 17 queries | 105.31 | **102.49** (m = 3) |

The batch client uses 22 queries and gives 105.98 bits under BCHKS25's
count. The recursive layers and root retain the premise identified in
[SOUNDNESS §9](SOUNDNESS.md#9-premises). These interactive estimates leave
the full Fiat–Shamir reduction open.

## Q15. Bounds of L1–L4, K and W. **Measured at 8 and 16 slots.**

For both settlement keys the weakest modeled round of the intermediate
layers gives 108.55 bits (W). The client uses 22 queries and the intermediate
layers use 48. Both roots use 24 bits of query proof of work. The 16-slot
Ethereum candidate uses 22 root queries (107.11 bits in the weakest modeled round).
The eight-slot reference uses 20 (102.59 bits). See SPEC §A.7 and [SOUNDNESS §§8.3–8.4](SOUNDNESS.md#8-the-batch-layers)
for the individual terms, key hashes and conditional whole-tree estimates.
Other batch shapes require their own measurement.

**Reproduce.** From `crates/`, run `cargo test --release --locked -p seal-agg --lib
production_recursion_layer_budgets -- --ignored --nocapture`. It rebuilds both settlement
trees, checks the committed keys byte for byte and prints every layer's terms. If any layer
or either whole tree is below 100, it is a question here before any parameter changes.

## Q16. Should the root prover use disk-backed or recomputed commitments? **Decided: scratch files.**

The four root commitment trees and their LDE matrices hold 18.33 GB before FRI working
buffers (§B.5). `seal-stark` now maps every allocation of at least 16 MiB to an unlinked
scratch file, with no Plonky3 change, so the commitments stay byte for byte those of the heap
prover and the process footprint stays under 1 GB. Recomputing queried LDE rows instead of
keeping them remains open as a speed and disk saving (SPEC §B.5, recursive proving
experiments).

## Q17. Proof submitters. **Open submission.**

Any account can submit a proof through its intended entry point. For a direct
payout the public fee goes to the bound relayer, or to the caller if the relayer
is zero. Action proofs bind the adapter as recipient (SPEC §4.1). A batch row
with a nonzero fee must name a relayer (§B.4). Consolidation itself pays no
fee (§6.10).

## Sixteen-slot withdrawal gas budget

An earlier projection for sixteen ETH withdrawals with distinct recipient
and relayer addresses gave 17,074,311 gas. That exceeded the Osaka
single-transaction limit by 297,095 gas.

The release route separates authentication, certification and settlement.
Each transaction must fit its own limit under the target fork's rules. See
[SPEC §§B.4–B.5](SPEC.md#b4-batch-settlement-normative) for the split and
[deployment measurements](../operations/COSTS.md) for the effect of the payout mix.
