# SEAL: A Permissionless Shielded Pool for Confidential Trading and DeFi on Ethereum

Alexander John Lee

_Polylog Labs_

December 2026

**Abstract.** SEAL is a shielded pool protocol for the EVM that acts as a private exchange and DeFi adapter. Users hold balances as private notes, each a claim on shares of a position held idle in the pool or supplied to Aave. Notes can be traded with market makers inside the pool or used to execute trades against existing decentralized exchanges on Ethereum. Payments, withdrawals and trade legs all use one transact circuit with two inputs and three outputs, so they share one anonymity set. A private request for quote (RFQ) settles a taker's and a maker's proofs atomically inside the pool, and a zkIntent[^zkintent], an order authorized by a proof instead of a signature, can be filled by any solver against public liquidity. The pool has fixed verifiers and no pause switch, screens no one at the protocol level, charges no protocol fee on deposits, withdrawals, transfers, RFQ trades or yield, and needs no operator for a user to withdraw. SEAL uses Plonky3 STARKs with FRI over the KoalaBear field. Its proof system uses Keccak-256 and Poseidon1 and avoids elliptic curves, pairings and a trusted setup. Note openings travel offchain in X-Wing envelopes combining ML-KEM-768 and X25519. Protecting the contents of a recorded envelope and hiding which recipient it addresses are distinct security goals. The paper states the spend relation, sketches arguments for six security goals under explicit assumptions, and bounds the round-by-round soundness error of the direct proofs at about 2⁻¹⁰⁵, using results proved up to the Johnson radius and no proximity-gap conjecture. On an Apple M4 Pro, a private transfer proves in 0.3–0.4 seconds natively and 0.8–0.9 seconds in a browser. In local tests under Osaka rules, the proposed verifiers used 4.46 million gas for a direct pool transfer and 16.50 million gas to settle eight payments with one recursive proof, or 2.06 million per payment. Amounts, timing and network metadata can still link activity, and the concrete soundness bounds are classical: hash-based STARKs are expected to remain sound against quantum adversaries, but no quantum bound has been computed for these parameters.

**Motivation.** SEAL builds on a principle central to Zcash, that users have a right to uncompromising financial privacy. A user should be able to pay a counterparty without exposing their account history to third parties, and any disclosure to a third party should remain the user's choice. SEAL brings these properties to Ethereum, where trading on a public exchange can reveal a position while it is still being built (Section 4).

Ethereum's largest privacy protocols, Tornado Cash, RAILGUN and Privacy Pools, verify their proofs over BN254, the pairing curve whose precompile Ethereum added in 2017. On 6 December 2026, Ethereum Foundation researchers Justin Drake and Antonio Sanso advised that BN254 should now be treated as insecure, even against classical, non-quantum attackers, and that Tornado Cash users should withdraw their funds over the following weeks[^curve-warning]. Drake warned of a material chance that a single forged proof able to drain Tornado Cash costs far less in computation than had been assumed. Buterin put BN254's security at about 78 bits even without a new attack, likely safe for small amounts but breakable at very high cost, and two days later wrote that, given the state of BN254, there was no good option for doing $100m-scale things privately[^curve-reactions]. SEAL's proofs, pool and verifiers use no elliptic curve or pairing (Section 2), so this warning does not apply to them.

For many active crypto users, a centralized exchange is a practical privacy layer. Fees can be low, the interfaces are easy to use, and trades on the exchange's internal ledger are hidden from public chain observers. The exchange can still see those trades and controls the assets. The thefts of about $1.5 billion from Bybit in February 2025[^bybit] and about $6.3 billion from Binance in October 2026[^binance] illustrate the risk of entrusting funds to a custodian. An exchange may also restrict or close an account, even one held by a resident of a supported country, after a login from an IP address geolocated to a restricted jurisdiction. Self-custody, in which users alone hold their spending keys, is a defining property of cryptocurrency, and privacy should not require giving it up[^exchange-custody].

Many Ethereum privacy protocols and privacy chains, deployed or in development, compromise significantly on parts of CROPS (censorship resistance, open source, privacy and security), often by making private activity depend on a third party's permission or by not guaranteeing that user state remains private. Any party that can gate access is a point at which access can be withdrawn under legal or commercial pressure. This applies to any party placed in the access path, whether an operator, an association-set provider or a screening service, even one that approves nearly every transaction. In some of these systems, an operator or third party can veto a private spend, another party or group of parties holds a key that can decrypt private user state, or a single company's infrastructure is the only exit path for user assets, so withdrawals depend on that company's liveness. SEAL treats user control over disclosure and censorship resistance as strict design requirements. No party, including SEAL's developers, can grant or revoke a user's onchain access to the pool or view that user's private data unless the user discloses it. SEAL cannot remove the powers that token issuers such as Circle hold over their own tokens (Section 12), but it adds no gatekeeper of its own. On Zcash, users decide whether to share a viewing key, and SEAL users can likewise generate a statement of their own activity if and when they choose to disclose it[^crops] [^zcash].

In 0xbow's Privacy Pools v2, an Association Set Provider (ASP) screens a confirmed deposit, and the resulting note becomes spendable only after its label appears in the published association-set root. The project reports that approval often completes within an hour and can take as long as seven days. A delay of this kind makes this funding path unsuitable for traders who need to act on a live quote or manage exposure as prices move. A public ragequit lets the owner recover funds, while the ASP retains the power to withhold access to private trading and payments. That gate conflicts with the permissionless access that CROPS asks for[^privacy-pools] [^crops].

RAILGUN brings shielded balances to DeFi on Ethereum and screens less strictly than Privacy Pools. Its Private Proofs of Innocence check runs at public broadcasters rather than in the core contracts, and while a deposit waits for that check, users can still return funds to the original depositor by submitting the transaction themselves. SEAL departs from RAILGUN in three design choices. First, RAILGUN charges a 0.25% protocol fee on every shield and unshield, paid to its DAO treasury, so entering and leaving the anonymity set costs about 0.5% of the amount before any trade takes place. Privacy at rest is the base service of a shielded pool, and a fee on entry and exit discourages the short-lived deposits that would otherwise enlarge the anonymity set. SEAL charges no protocol fee on deposits, withdrawals or transfers (Section 4). Second, the core contracts are deployed behind an upgradeable proxy controlled by RAILGUN's token-holder DAO, and an approved upgrade becomes executable seven days after the vote is called, one day after the veto window closes. Users who reject an upgrade must exit before it takes effect, which gives up part of the censorship resistance and security that CROPS asks for. Third, RAILGUN's circuits use Groth16 over the BN254 pairing curve[^groth], which requires a separate circuit-specific setup ceremony for every new or changed circuit and whose soundness rests on discrete logarithms on a curve that the Ethereum Foundation now advises treating as insecure even against classical attackers[^curve-warning], whereas SEAL's hash-based STARKs need no setup of any kind (Section 1)[^railgun].

Tornado Cash has been one of the most widely used privacy protocols on Ethereum and still holds more value than any other privacy protocol tracked by DefiLlama[^tornado-tvl]. Its immutable, permissionless pools showed that private transfers on Ethereum need no gatekeeper, but fixed denominations and no DeFi composability limited it to deposits and withdrawals[^tornado]. Its contracts cannot move off BN254, but the same immutability guarantees that every depositor can still withdraw, which is what the Ethereum Foundation advised them to do[^curve-warning] [^curve-reactions]. SEAL keeps that design, an immutable and permissionless pool whose users move to a successor if its cryptography weakens, replaces the curve with hash-based proofs, and adds private transfers, trading and yield. Ethereum still needs a de facto privacy adapter for DeFi, a permissionless shielded pool that anyone can use and that composes with existing liquidity, in the way Uniswap became Ethereum's de facto exchange.

Privacy chains and privacy rollups take a different approach and run private execution in a separate environment. Aztec, a privacy-focused ZK rollup on Ethereum, reports more than 3,000 validators, no centralized sequencer and no privileged viewing keys, and it reached Stage 2 on L2BEAT (now ETHBEAT) in June 2026[^aztec]. Its private state, however, lives on a separate chain. Assets must be bridged in, and private applications reach Ethereum L1 contracts only through asynchronous cross-chain messages, so a private trade cannot settle against L1 liquidity in the same transaction. Deeper liquidity and broader adoption could narrow that gap. Aztec's post-quantum roadmap targets a full migration by 2030 and requires replacing its proving system, note encryption, address derivation and the KZG commitments behind its data availability, partly in step with Ethereum[^aztec-pq]. After the BN254 warning, Aztec Labs released Oxide as open source, under which a proof alone cannot move bridged funds: their release also needs the approval of a trusted execution environment (TEE), and Buterin described this 2-of-2 between cryptography and TEEs as a layer of protection against BN254 risk[^aztec-oxide]. A shielded pool on Ethereum L1 instead composes with existing DeFi contracts in the same transaction. SEAL's proofs are already hash-based and its message encryption is already post-quantum, so its remaining classical dependencies are Ethereum's own, such as ECDSA accounts, together with two adapters that check an ECDSA signature from a user's public wallet (Section 8).

From the outset, SEAL used CROPS and the walk-away test as design requirements. If SEAL's hosted site and services disappear, a user can still withdraw with their recovery words, the wallet or command-line client built from the open-source repository, an Ethereum RPC and ETH for gas. A STARK needs no proving key, so the user needs no separately distributed proof files. The pool enforces the same public rules for every user and has no address screening or pause switch. Open-source clients let anyone rebuild the wallet or run competing services. Users generate proofs on their own devices and choose what to disclose. Fixed verifiers limit governance power and put the burden of security on public review, testing and formal verification[^crops]. The design also keeps the protocol small and its user flows familiar, so that existing wallets and exchanges can integrate it without adding a trusted party. Adoption matters for privacy as well as usability, since more users enlarge the anonymity set (Section 10).

**Contribution.** Most of SEAL's components exist elsewhere. Zcash established the shielded-note model, several Ethereum protocols already let a shielded balance swap on public DEXs or earn Aave yield, Panther, Renegade and Penumbra have designs for trading from shielded balances, and UniswapX popularized Dutch-auction intents filled by competing solvers[^zcash] [^prior-systems]. Table 4 compares these systems with SEAL. This paper makes five contributions.

1. A multi-asset shielded pool on Ethereum L1 whose proofs are zero-knowledge STARKs verified directly by Solidity contracts, with no elliptic curves, pairings or trusted setup in the proofs, the pool or the verifiers. One uniform transact circuit with two inputs and three outputs serves every payment, withdrawal and trade leg, so these actions share one anonymity set (Sections 1 and 2).
2. A recursive aggregation path, built on Plonky3's recursion library, that folds up to 16 client proofs into one root proof, which the pool verifies for the whole batch in one transaction for eight slots and in three or four for sixteen, with a measured cost model (Sections 2 and 7).
3. Two ways to trade from the same notes under fixed verifiers and without protocol-level screening, namely an atomic two-proof RFQ settled inside the pool, with an analysis of the maker's last-look option, and zkIntents that any solver can fill through a Dutch auction against public liquidity and that are cancelled without any signature (Section 4).
4. A design that keeps note ciphertexts offchain and uses X-Wing for payment memos and relayer submissions, with a comparison against pools that publish encrypted notes (Section 8).
5. Proving-time and gas measurements with real proofs on an Ethereum mainnet fork, and an analysis of what each party can learn and affect (Sections 2, 7 and 10 and Appendix A).

SEAL grows out of the author's Tornado Cash 2.0 submission to ETHGlobal Bangkok in 2024, which used zero-knowledge proofs and intents to let shielded deposits earn Aave interest[^ethglobal].

## 1. System model, notes and proofs

### System model

SEAL consists of onchain contracts and offchain roles. The pool contract, `SealPool`, holds every asset, the note tree and the spent nullifiers, and accepts deposits, spends, consolidations and batch settlements. It checks proofs with immutable verifier contracts that are generated from the circuits: one for the transact relation, one for the consolidation relation and a settlement contract with a root verifier for aggregated batches of up to 16 slots. A separate hasher contract computes Poseidon1 for the tree. Each listed token is held in one or two _positions_, idle in the pool or supplied to Aave V3, and notes denominate balances in shares of a position. Adapters connect the pool to trading and to external contracts. The intent adapter settles zkIntents, the RFQ adapter settles paired RFQ legs, the conversion adapter moves a note's value between a token's idle and Aave positions, the deposit adapter accepts deposits signed by a public wallet and submitted by a relayer, a deposit-address factory turns plain transfers into notes, and a call adapter lets one proof fund one external contract call and redeposit its output. Offchain, wallets hold keys and generate proofs, relayers submit transactions and carry messages, order hubs distribute zkIntents, solvers fill them, RFQ makers quote prices and aggregators fold client proofs into batch proofs. None of these offchain roles is privileged, and a wallet can deposit, transfer and withdraw directly onchain without any of them.

### Security goals and threat model

SEAL targets six properties. Only the holder of a note's spending key can authorize its spend. Each note can be spent at most once. Every action conserves shares in each position, and every outstanding note is backed by assets the pool holds for that position. Payouts go only to the recipients and amounts bound into the proof. A note holder can withdraw without an operator, subject to the position's token and, for an Aave position, to Aave. A spend reveals the root it proves membership against but not which commitment under that root it spends. Section 9 describes the formal verification of the integrity properties, and Section 10 the practical limits of unlinkability.

The adversary sees all onchain data and may control any relayer, order hub, solver, RFQ maker, aggregator or RPC provider, including several at once, in which case the colluding parties combine what each learns (Table 8). It can delay or censor the messages and transactions it handles. The analysis assumes the knowledge soundness and zero knowledge of the Plonky3 STARK configurations in the random-oracle model, with Keccak-256 and Poseidon1 modelled as random oracles, the collision resistance of Keccak-256 and Poseidon1, the preimage resistance of Poseidon1 and its pseudorandomness when an input is secret, the security of the ChaCha12 generator that expands the operating system's randomness into proof masks, the confidentiality of X-Wing, the key derivation and authenticated encryption used for sealed payloads, and the unforgeability of the ECDSA signatures that authorize sponsored deposits from a public wallet and rescues from a deposit address. It also trusts the user's device and wallet software, since a malicious build could take the spending keys. The pool manager is trusted only within its contract powers, while token issuers and Aave act outside SEAL's control (Section 12). Network-level anonymity, such as hiding a wallet's IP address, is out of scope.

### Notes and commitments

SEAL follows the Zcash shielded-note model[^zerocash] [^zcash]. Each user wallet holds the secret data required to spend notes, while the pool's Merkle tree records a hash commitment for each note. A public deposit names a token, a mode (idle or Aave), an amount and the owner's precommitment, and the pool inserts the commitment of a note for the corresponding shares. For an idle position a share is one token unit. For an Aave position the pool converts at the position's current exchange rate at deposit and again at payout, so a note keeps its number of shares while each share redeems for more of the token as interest accrues.

All positions share one append-only tree of depth 32, with room for 2³² − 1 leaves. The pool stores it as a frontier, as the Ethereum deposit contract does, so an insertion costs about one Poseidon1 compression on average and computes no root. Anyone can call `commitRoot` to record the current root, at about 1.03 million gas shared by every leaf inserted since the previous commitment, and a direct proof against the current, uncommitted root commits it in the same call. Recorded roots never expire, because the nullifier set already prevents double spends and an old root only narrows its user's anonymity set. Tornado Cash Classic uses a membership proof only to withdraw a fixed-denomination deposit, whereas SEAL's proofs also create new notes for change, transfers and trades inside the pool[^zcash] [^tornado] [^spec].

To spend a note, the wallet produces a proof of knowledge of a private witness comprising the note's contents, the spending key and a path to a recorded Merkle root. The wallet also publishes the note's nullifier, so the pool can reject any attempt to spend the note twice. The circuit enforces conservation of shares in the note's position, so the shares spent must equal the shares in the new notes, including any fee note, plus any shares redeemed publicly. The proof is also bound to the pool and to the requested action.

**One circuit for every action.** Every transact proof has exactly two inputs and three outputs: a payment, the sender's change and a fee note for the relayer. An unused input is a dummy that publishes a nullifier indistinguishable from a real one and skips membership, and an unused output is a real zero-share note owned by the prover, so no proof reveals how many of its inputs or outputs carry value. Withdrawals, transfers, claims and refunds of pending notes, and the legs of intents, RFQs, conversions and contract calls all use this one circuit, `TransactAir`⟨2,3⟩, with 76 public values. They differ on chain only in the public payout, the position it reveals, a refund bit and the adapter that submits them. A second circuit, `ConsolidateAir`⟨8,1⟩, merges up to eight notes of one key and one position into one note of the same key, with 93 public values. The same merge by transfers would take seven proofs. Both circuits derive nullifiers in the same way, so a note has one nullifier whichever circuit spends it[^spec].

**Concurrent actions.** A wallet's notes are independent. Two devices of one wallet can spend different notes at the same time and both actions settle, while two proofs that spend the same note publish the same nullifier and at most one of them settles. A wallet that keeps several orders open places each over its own note, so the nullifiers of one order never block another and no order can sell value that another has already sold (Section 4).

### Formal definitions and security

Let 𝔽 be the KoalaBear field, p = 2³¹ − 2²⁴ + 1. Let π be the Poseidon1 permutation of width 16 over 𝔽 with Plonky3's KoalaBear constants, out(x) the first eight elements of π(x) and compress(l, r) = out(l ‖ r) on two 8-element digests[^poseidon]. A digest of eight elements has about 248 bits and about 124 bits of collision resistance. Every first-block hash places a domain tag in lane 0, written T_X below. A spending key sk is eight uniform elements derived from the recovery words, with public key pk = out(T_PK ‖ sk ‖ 0⁷). A position is token + 2¹⁶⁰·mode, carried in a note as six 27-bit limbs a, and a share amount v < 2¹²⁸ as eight 16-bit limbs. An ordinary note with blinding β (seven uniform elements) has precommitment P and commitment cm

$$
P = \mathsf{out}(T_{\mathsf{PRE}} \,\|\, pk \,\|\, \beta), \qquad cm = \mathsf{compress}\big(\mathsf{out}(T_{\mathsf{NOTE}} \,\|\, P \,\|\, a \,\|\, 0),\ v\big).
$$

The pool's scope σ is the Keccak-256 hash of a tag, the chain ID and the pool address, cut into five 30-bit limbs. The nullifier of the note at leaf index i is

$$
nf = \mathsf{compress}\big(cm,\ \mathsf{out}(T_{\mathsf{NF}} \,\|\, sk \,\|\, i \,\|\, \sigma)\big),
$$

and a dummy input publishes compress(ρ, out(T_NFD ‖ sk ‖ i ‖ σ)) for eight random elements ρ. Because σ includes the chain ID and pool address, the same note secrets used in two deployments give unrelated nullifiers, and a proof made for one deployment fails the scope check of any other.

Fee notes and payments to a precommitment the recipient handed out, such as an RFQ leg's, are built from the recipient's P, so the payer never learns pk or β. A direct payment to an address is built from the address's pk with a fresh β that the payer draws and sends to the recipient in the payment's message. The payer then knows the note's opening but not sk, so it cannot derive the nullifier. A pending note for a recipient key pk₁, refundable to the sender's key pk₂, with randomness ρ, has

$$
P = \mathsf{out}\big(T_{\mathsf{PEND}} \,\|\, \mathsf{compress}(pk_1, pk_2) \,\|\, \rho\big), \qquad nf = \mathsf{compress}\big(cm,\ \mathsf{out}(T_{\mathsf{NFP}} \,\|\, P \,\|\, \sigma \,\|\, i)\big),
$$

with cm as above. The nullifier depends on the note and its leaf but not on the spender's key, so a claim and a refund of the same leaf publish the same nullifier and at most one settles.

**Domain separation.** The tags differ wherever two hashes of the same shape could otherwise be confused. T_PRE and T_PEND fix a note's kind inside its commitment. T_NF, T_NFD and T_NFP keep the three kinds of nullifier key apart, and the circuit ties the tag to the private dummy bit, so a dummy cannot reproduce, and so cannot block, a real note's nullifier. Four untagged compressions take two digests as input: tree nodes, the second block of a commitment, the nullifier and the key pair of a pending note. A leaf occurs only at depth 32 and is the output of a commitment's second block, so no relation reads a node as a leaf or a leaf as a node.

**Spend relation.** The public statement contains the root, the two nullifiers, the three output commitments, the public payout x and the position it reveals, an execution context c, the scope σ and a refund bit. A witness satisfies the relation when all of the following hold for one private position a.

1. Each enabled input opens a commitment that is the leaf at its index under the root. An ordinary input is owned by pk(sk). A pending input is a claim by pk₁ when the refund bit is 0 and a refund by pk₂ when it is 1.
2. Each nullifier is computed as above, and the two nullifiers differ.
3. Each output commitment is a note of position a for an opaque precommitment, so an output may pay any key, ordinary or pending.
4. Every share amount is below 2¹²⁸, and the input shares equal the output shares plus x as integers. A disabled input has zero shares.
5. The public position equals a when x ≠ 0 and is zero otherwise, so a private transfer does not reveal its asset.

The context c is the low 240 bits of a Keccak-256 hash over the chain ID, the pool, the recipient, the relayer, the public fee, an action hash, the hash of the offchain message, a recovery hint and an expiry. It appears in no constraint and is bound because the verifier absorbs every public value into its transcript before drawing a challenge. The pool then checks that the expiry has not passed, that every public value is canonical, that c matches the call's arguments, that the scope is its own, that the root is recorded or current, that a refund's root was recorded at least seven days earlier, that both nullifiers are unspent, and that the proof verifies. It marks the nullifiers spent, inserts the three commitments and pays out x, less the public fee to the relayer, if x ≠ 0. A proof with a nonzero action hash runs only through the adapter named as its recipient[^spec].

**Security arguments.** The six goals follow from the assumptions stated above. These are sketches rather than complete proofs.

- **Authorization.** A commitment fixes P, and P fixes pk unless Poseidon1 collides. By knowledge soundness, an accepted spend implies knowledge of an sk with that pk, which preimage resistance keeps from anyone else.
- **Single spending.** A note's nullifier is a function of its commitment, its key and its leaf index, and the pool records it permanently. A claim and a refund of a pending note share one nullifier.
- **Conservation and backing.** Condition 4 holds in each position. Shares enter only when a deposit mints them and leave only when the pool pays out the same number. By induction over accepted transactions, the pool holds at least the value of unspent notes in each position.
- **Payouts.** The context binds the recipient, relayer, fee, action and expiry, and the statement binds the payout. Changing any of them requires a new proof or a collision in the truncated Keccak-256 context hash.
- **Exit.** A withdrawal needs a valid proof and no operator's signature, and the pool cannot be paused. It still depends on the token transferring and, for an Aave position, on Aave paying.
- **Unlinkability.** Zero knowledge hides the witness, precommitments hide keys behind secret blinding, and without sk an ordinary nullifier is pseudorandom. A spend then reveals its root but not which commitment it consumed. Both parties to a pending note can recognize its nullifier, and Section 10 covers what amounts and timing reveal.

### Circuits and proofs

SEAL has two client circuits, which wallets prove, and a recursive aggregation path, which anyone can run (Table 1). `TransactAir`⟨2,3⟩ proves the spend relation above. `ConsolidateAir`⟨8,1⟩ proves the same membership, ownership and nullifier conditions for up to eight inputs of one key and one position, with one output to the same key and no public payout. On the batch route a wallet proves the transact relation again, with the batch tag as its action hash and Poseidon1 in place of Keccak-256 for its commitments and transcript, and an aggregator folds up to sixteen such proofs through seven recursive circuits into one root proof (Section 2.5). The pool therefore accepts three kinds of proof, a transact proof, a consolidation proof and a batch root proof, each with its own verifier.

| **Proof**             | **Proved by, for**                                                                              | **Private inputs**                                                                                                                                                                               | **Public values**                                                                                                                                                                | **Checked by**                                                                     |
| --------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `TransactAir`⟨2,3⟩    | A wallet, for every payment, withdrawal, claim, refund, trade leg, conversion and contract call | The position; for each of two inputs a spending key, dummy and pending bits, the note's opening and shares, its leaf index and Merkle path; for each of three outputs a precommitment and shares | 76: root (8), two nullifiers (16), three output commitments (24), public position (6), public payout in 16-bit limbs (8), context in 30-bit limbs (8), scope (5), refund bit (1) | Transact verifier                                                                  |
| `ConsolidateAir`⟨8,1⟩ | A wallet, to merge up to eight notes of one key and position                                    | One spending key and the position; for each of eight inputs a dummy bit, the note's blinding and shares, its leaf index and Merkle path; the output's blinding and shares                        | 93: root (8), eight nullifiers (64), one output commitment (8), context (8), scope (5)                                                                                           | Consolidation verifier                                                             |
| Batch root            | An aggregator, folding 1 to 16 batch client proofs through layers L1 to L4, K, W and R          | The client proofs and their public values                                                                                                                                                        | 16: the Keccak-256 hash of all slots' public values, in 16-bit limbs                                                                                                             | Settlement contract, which hashes the 76 values of each slot and settles each slot |

_Table 1. The three kinds of proof the pool accepts. Public values are counted in KoalaBear field elements. A batch client proof has the same private inputs and public values as a transact proof._

Every SEAL proof is a Plonky3 STARK over KoalaBear, with Poseidon1 inside the circuits and Keccak-256 for the Merkle commitments and transcript of every proof that the EVM verifies. The construction needs no structured reference string, so it has no trusted setup and no toxic waste, and anyone can rebuild the verifier keys from the public circuits and parameters. Section 2 describes the arithmetization, the commitments, the soundness accounting, zero knowledge, recursion and onchain verification, and Table 2 summarizes the direct proofs.

## 2. Proof system and recursion

Every SEAL proof is a Plonky3 STARK[^plonky] [^stark]: an algebraic intermediate representation (AIR) committed in Merkle trees over a Reed–Solomon code, checked with DEEP-ALI and FRI[^fri] [^deep] and made non-interactive by Fiat–Shamir[^bcs]. Client proofs use Plonky3 0.9.0-rc.2 in its zero-knowledge mode, the recursive layers use Plonky3-recursion with a small patch[^recursion], and all figures are from the SEAL repository[^repository]. Direct proofs use the parameter profile that the repository names P100T, set for a soundness target of 100 bits: blowup 2¹⁰, 17 queries, FRI folding by 8 and a 22-bit proof of work, with Keccak-256 commitments and transcript. Batch client proofs use P100 with two more queries, that is blowup 2⁹, 22 queries and a 16-bit proof of work, with Poseidon1 commitments and transcript so that a circuit can verify them. The recursive layers have their own parameters (Section 2.5).

### Arithmetization

`TransactAir`⟨2,3⟩ is a table of 256 rows, 138 of them used, and 207 columns over 𝔽, with constraints on consecutive rows selected by public periodic columns (Table 2). Every row evaluates π, with the S-box x³, in 164 columns. Each input takes 48 rows for its keys, P, cm, nf, 32 Merkle levels and eight range rows, and each output ten. `ConsolidateAir`⟨8,1⟩ has 512 rows in eight blocks of 64 and 206 columns. The AIRs have 486 and 394 constraints of degree at most 3, 148 of them for π, and the quotient is committed in eight chunks[^spec].

A share amount is eight 16-bit limbs, and each range row puts 16 bits b_j, with b_j(b_j-1) = 0 and Σⱼ 2ʲ b_j equal to one limb, in the input lanes of the row's idle permutation. Conservation uses three-bit signed carries with every term below 2¹⁹, so it holds over the integers. A leaf index i < 2³² can exceed p, so it is carried as two lanes i mod 2¹⁶ and ⌊i/2¹⁶⌋ of the nullifier key's input. Two accumulators start at these lanes, subtract 2ˡb_l at path levels l < 16 and 2^(l−16)b_l above, with b_l the direction bit, and must reach zero at the root, so the nullifier names the authenticated leaf.

No client AIR uses a lookup argument: each is a single-table proof with no bus, LogUp or preprocessed column, so Plonky3 issue 2590, on LogUp terminals that batch-STARK leaves unmasked[^plonky-lookups], does not affect them. The public values enter the transcript before the first challenge, which binds the context c although no constraint reads it.

| **Measure**                     | **Transact**⟨2,3⟩ | **Consolidate**⟨8,1⟩ |
| ------------------------------- | ----------------- | -------------------- |
| Trace (rows × columns)          | 256 × 207         | 512 × 206            |
| Constraints (maximum degree)    | 486 (3)           | 394 (3)              |
| Public values                   | 76                | 93                   |
| Proven soundness (bits)         | 105.67            | 105.31               |
| Native proving (s)              | 0.30–0.40         | 0.59–0.64            |
| Browser proving, threads (s)    | 0.82–0.90         | 1.22–1.46            |
| Browser proving, one thread (s) | 4.35–4.80         | 13.4–17.0            |
| Peak browser memory (MiB)       | 850–874           | 1,711–1,719          |
| Proof (bytes)                   | 79,264–79,456     | 83,740–86,428        |
| Verifier execution (gas)        | 2,954,698         | 2,943,866            |

_Table 2. SEAL's direct proofs at profile P100T. Every timing is from an Apple M4 Pro MacBook Pro with 24 GB. Native proving is multi-threaded. Browser proving uses headless Chromium 159 with 12 threads and WebKit 27.2 with 8, or one thread; the one-thread consolidation is from an earlier run on the same machine. Proof size is the flat EVM encoding of the committed fixtures. Verifier gas is the execution of one `verify` call on the transfer and eight-note fixtures in Forge, excluding base cost and calldata._

### Commitments, DEEP and FRI

KoalaBear, p = 2³¹-2²⁴+1, has a multiplicative subgroup of order 2²⁴, and challenges come from 𝕂 = 𝔽[X]/(X⁵+X²-1), with log₂|𝕂| = 154.94. Each column is interpolated over a subgroup H of order N, extended to degree below 2N and evaluated on a coset of 2N·2¹⁰ points. Three trees commit to the trace, the eight quotient chunks and a randomizer. A leaf is one row of each matrix and five salt elements, hashed with Keccak-256 as little-endian 32-bit Montgomery words, and a node hashes its two children. A batch client proof uses π and compress instead, so that a circuit can verify it.

The verifier draws ζ ∈ 𝕂 ∖ H, the prover opens every column at ζ and the trace also at the next row, and the verifier checks the folded constraints against Z_H(ζ) times the recombined quotient. A batching challenge combines the DEEP quotients (f(X)-f(z))/(X-z) of all openings into one function of degree below 2N, which FRI folds by 8 per round, with a last fold by 2 for consolidation, to a constant. A 22-bit proof of work precedes 17 queries. The Keccak-256 transcript absorbs a separator for the instance shape, the trace commitment and public values, then the quotient and randomizer commitments, the opened values, each FRI commitment and the final polynomial and nonce, each before the challenge that depends on it[^spec] [^soundness].

### Soundness accounting

The repository computes the round-by-round error term by term, independently of Plonky3's estimator, and takes the smallest term as the bound (Table 3)[^soundness]. With rate ρ = 2⁻¹⁰, degree bound k = 2N and n = k/ρ, every term uses one agreement fraction a = (1+1/(2m))√ρ, with m ≥ 3 chosen to maximize the smallest term. By the Johnson bound at most L candidates agree with a word on A = ⌈an⌉ positions, and for transact m = 9, A = 17,295 and L = 286. Constraint batching costs L N_c/|𝕂| for N_c constraints, DEEP an identity of degree below 13k per candidate, and the query term is a¹⁷2⁻²². Commitment collisions add about 128 bits for Keccak-256 and 124 bits for π digests.

| **Term**                                |    **Transact** | **Consolidate** | **Batch client** |
| --------------------------------------- | --------------: | --------------: | ---------------: |
| Constraint batching, DEEP               |    137.9, 133.4 |    138.5, 132.7 |     139.5, 134.8 |
| Batching of openings                    |          105.78 |          105.81 |           111.01 |
| FRI folding, weakest round              |           115.4 |           115.0 |            120.2 |
| Queries and proof of work               |          105.67 |          105.31 |           111.26 |
| Bound: smallest term (sum of all terms) | 105.67 (104.72) | 105.31 (104.54) |  111.01 (110.13) |
| Bound with BCHKS25                      |          103.22 |          102.49 |           105.98 |

_Table 3. Round-by-round soundness terms in bits, from `seal_core::soundness`. The batch client proof is the transact relation at P100 with two more queries (blowup 2⁹, 22 queries, 16-bit proof of work) with a π transcript. The sum adds the error probabilities of all terms. The last row uses the BCHKS25 count instead of DKT26._

The batching and folding terms count exceptional challenges by mutual correlated agreement, Theorem 5.12 of Dao, Kominers and Thaler with their Lemma 5.3[^beyond-johnson], machine-checked in ArkLib[^arklib]. It holds up to the Johnson radius in every characteristic, for distinct evaluation points, 1 ≤ D ≤ n-2 and √(D/n) < a ≤ 1, conditions met at every code used, and SEAL uses none of the paper's beyond-Johnson results. The older count of Ben-Sasson, Carmon, Haböck, Kopparty and Saraf[^proximity-gaps] gives the last row of Table 3. No conjecture up to capacity is used. Such conjectures have been disproved[^gaps-conjectures], and proximity gaps fail near capacity over multiplicative subgroups of prime fields[^capacity-failure], the setting of FRI over KoalaBear.

Under the BCS transform an adversary making Q oracle queries succeeds with probability at most about Q times the round-by-round error plus the collision terms[^bcs] [^fs-fri] [^stark-signatures], and each attempt at fresh query positions costs 2²² hashes[^ethstark]. For the implemented protocol this is a premise. BCS is sound in the quantum random-oracle model[^cms], but no quantum bound has been computed for these parameters (Section 8). `SealPool/Soundness.lean` checks the transact P100T arithmetic and the conditions of DKT26 Theorem 5.12, with that theorem, the Johnson bound and the FRI analysis of Garreta, Mohnblatt and Wagner[^fri-rbr], all proved in ArkLib, and ethSTARK's DEEP-ALI reduction as premises[^fv].

### Zero knowledge

Client proofs use Plonky3's hiding commitment, after Haböck and Al Kindi[^zk-starks]. The prover adds Z_H times a random polynomial of degree below N to each trace column, masks the quotient chunks so that the masks cancel on recombination, adds ten random columns to the FRI batch, appends five random columns to every committed matrix and salts every Merkle row with five elements. The conditions 2·5 + 2q ≤ N and 5 + q ≤ N for q queries hold for every client proof. The interactive protocol is honest-verifier zero-knowledge except when ζ or the batching challenge falls in 𝔽, with probability at most 2/p⁴ ≈ 2⁻¹²³, and Lean proves this algebraic simulation at a fixed ζ. Salts carry it to the non-interactive proof in the random-oracle model[^stark-signatures]: t hash queries find a hidden leaf with probability at most t·2^(−125.4). A joint simulator for the salted commitments, transcript and openings remains open. Masks and salts come from ChaCha12 seeded with 256 bits from the operating system, so zero knowledge is computational, and Plonky3's zero-knowledge mode has not been audited[^zk-analysis].

### Recursion

Each recursive layer is a multi-table STARK whose circuit runs the verifier of the layer below, with tables tied together by LogUp[^recursion] [^logup]. The patch lets a circuit claim the salts of a hiding child. Inner layers use non-hiding FRI with π trees and transcript, blowup 2⁴, 48 queries and a 16-bit proof of work.

**Layers.** For eight slots, L1 verifies two client proofs, and L2 and L3 verify pairs. Each exports the 8-element Poseidon1 digest of its slots' public values rather than the values themselves, so a layer's statement does not grow with the slots below it, and because each layer binds its children's statements in order, swapping two slots changes the result. K takes the 608 values of slots 0 to 7 as private inputs, checks them against L3's digest and exports 16 limbs of 16 bits of the Keccak-256 hash of those values, W verifies K, whose Keccak-f table is 2,633 columns wide, in a narrower proof, and R verifies W with Keccak-256 trees and transcript, blowup 2⁸, 20 queries and a 24-bit proof of work. Sixteen slots add a fourth pair layer. Each circuit fixes its child's verifier key as constants, so the root key depends only on the public parameters, and rebuilding the layers reproduces both committed root keys byte for byte. An empty slot holds a padding proof with both inputs disabled and a random root that is never a pool root. The pool recomputes the 16 limbs with one Keccak-256 call over 304 bytes per slot. Its root verifier is one settlement contract over one generated sixteen-slot root verifier and its key[^spec].

**Soundness of the composition.** Every layer's round-by-round bound exceeds 100 bits: 111.01 for the batch client, 109.86 for L1, 109.08 for L2 to L4, 108.85 for K, 108.55 for W and 102.59 for R[^soundness]. That an accepted root proof implies valid client proofs needs knowledge soundness at every layer, with an extractor for R yielding an accepting proof of W and so on down the tree. This is assumed, not proved, and so is that the inner π transcripts, which the circuits evaluate concretely, behave as random oracles. Under these assumptions, and taking each layer's knowledge error to be its round-by-round sum, charging every proof in the tree its terms gives 101.49 bits for eight slots and 101.37 for sixteen per attempt. This is a heuristic figure, not a reduction: against an adversary making Q hash queries the bound is Q times larger.

**Zero knowledge across layers.** The recursive layers are not zero-knowledge, but their prover is a public algorithm of the client proofs, so aggregating simulated client proofs simulates the batch, under the same concrete-π heuristic[^zk-analysis]. The aggregator learns the client proofs and when they arrive.

**Split sixteen-slot verification.** A sixteen-slot root proof exceeds the gas cap with its settlement, so separate transactions authenticate the Merkle multiproofs of the input and FRI trees and store their hashes, a third replays the transcript, runs the other checks, requires both hashes and certifies the batch, and a fourth settles it. A stored hash binds to a proof only through that transcript and authorizes nothing. This route has not been independently audited[^spec].

### Onchain verification

The Solidity verifiers are generated from the AIRs and the root key, and regeneration must reproduce the committed code. A direct verifier replays the transcript over calldata, calls a separate constraint contract to fold the constraints at ζ, checks the DEEP quotients and FRI folds per query and walks the Merkle multiproofs, with constants in immutable data contracts whose code hashes it checks. A Rust mirror of each verifier is checked against Plonky3, and the Solidity code against the mirror. On the reference transfer fixture, the verifier's `verify` used 2,954,698 gas of execution, 1.22 million to fold the constraints and 1.18 million in the queries, and its 81,764 bytes of calldata add 1,277,264 gas at standard pricing. Section 7 gives the root verifier's cost[^spec].

**Design choices.** KoalaBear's 31-bit elements suit 32-bit arithmetic on CPUs and in WebAssembly, where the prover uses 128-bit SIMD, and a quartic extension would need 84 to 125 queries for a 100-bit bound. Direct proofs use Keccak-256 for commitments and transcript because the EVM computes it cheaply. FRI is the commitment scheme of Plonky3's uni-STARK and of the recursion backend SEAL uses, and the repository records no evaluation of Spartan or WHIR. Poseidon1 was preferred over Poseidon2, at the same circuit cost, because it keeps a full MDS layer in every round and the pool cannot change its hash. Section 7 discusses EIP-8288 and leanPCS.

## 3. Private transfers and relayers

SEAL supports two types of transfer, direct and reclaimable. Either type spends the sender's note or notes in full and returns any leftover value to the sender as a new note. A direct payment (Figure 1) creates a final note for the recipient's public key under a fresh secret blinding that the sender draws and sends in the payment's encrypted message. Equal direct payments to one address therefore get unrelated commitments, and only the recipient can derive the note's nullifier. A direct payment cannot be reversed. It reaches its recipient only through its message or the sender's payment file, so a wallet offers reclaimable payments by default. An address carries what a payer needs for either type: the recipient's public key and their X-Wing viewing key. Its text is the letters A to Z and a to z after a fixed prefix, with a Luhn check letter and a four-byte Keccak-256 checksum, so a mistyped or truncated address is refused before any payment. A wallet can derive separate receive addresses, each with its own keys, so that payers given different addresses cannot tell they paid the same person.

A reclaimable payment instead creates a pending note with two spending conditions. The recipient can claim it at any time, or the sender can reclaim it once seven days have passed since the pool recorded the root used to prove membership. Every root that contains the note was recorded after the note was inserted, so a refund cannot be backdated, and no note timestamp is revealed. Both paths produce the same nullifier, so only the first spend succeeds. The pending note's refund key and randomness travel in its encrypted message, so the recipient can rebuild and claim it from the message alone. A payment link is a pending note to one-time keys carried in the link.

Note details are delivered offchain in encrypted messages, and the chain records commitments, nullifiers and message hashes. A public withdrawal pays the address bound into the proof[^transfer-delivery] [^spec].

**Deposit addresses.** A wallet can also derive deposit addresses, ordinary 20-byte EVM addresses that turn an incoming transfer into a shielded note. Any account or contract that can send ETH or a supported ERC-20 token, such as an exchange processing a withdrawal or another protocol paying out, can then fund a SEAL note with a plain transfer and no SEAL-specific integration. A factory contract binds the target position, the user's note precommitment, a recovery hint, a fee cap and a rescuer into the immutable arguments of a clone. Those arguments determine the clone's CREATE2 address[^create-two], so a sender can pay it before the clone exists. Anyone, including the user or a relayer, can sweep the address in a later transaction, which deploys the clone if needed and deposits the asset, less a fee within the signed cap, into a note spendable with the user's key. The factory accepts only idle positions, so an Aave reserve freeze or an exhausted supply cap cannot strand funds between the transfer and the sweep. A token sent to the address by mistake leaves only with an ECDSA signature from the rescuer key, which the wallet derives for that address[^deposit-address] [^spec].

**Sponsored deposits.** A user who holds tokens in a public wallet but no ETH can sign a deposit request with that wallet. A relayer submits it through the deposit adapter, pays the gas and takes a fee in the deposited token, up to a maximum the user signed. The adapter checks the ECDSA signature, accepts an ERC-2612 permit in place of an approval, and deposits the rest for the user's precommitment. The signature authorizes only the public wallet's tokens and never touches the proofs or the notes[^spec].

**Recovery.** Every key of an account and the secret of every note it keeps derive from its 24 recovery words. Each action also binds a 32-byte recovery hint into its proof's context, and the pool emits it. The hint is sealed with an HKDF-SHA-256 keystream under a key from the words, so it looks random to anyone else. From the words and the pool's logs alone, a wallet can rebuild its deposits, change, payment links, order and RFQ proceeds and consolidations. The opening of a payment from another user arrives only offchain, so it must come from an encrypted backup, the account file, the payment file or a relayer's archive while the message is kept[^transfer-delivery] [^keys].

```mermaid
flowchart LR
    D["Public deposit"] --> A(["Alice's note · 10 shares"])
    A --> P["Direct payment · Publish nullifiers"]
    P --> B(["Bob's note · 7 shares"])
    P --> C(["Alice's change · 3 shares"])
```

_Figure 1. A direct payment with no relayer fee. Rectangles are contract calls and rounded boxes are notes. Alice spends all 10 shares. The proof's second input is a dummy and its fee output is a zero-share note of Alice's, which the figure omits. The amounts and arrows show the wallet's view. An observer sees the deposit, two nullifiers and three new commitments, while the proof hides which earlier commitment Alice spent and which position the payment is in._

**Relayers.** SEAL is relayer agnostic. Anyone can run a relayer, and a wallet can submit through any relayer or directly from its own address, which makes that address public. A relayer receives a proof, checks it natively, submits the transaction and pays the gas, so the user needs no ETH. For a private transfer it takes its fee as the proof's third output, a note to the relayer's own precommitment, so the fee and the asset stay hidden. For a withdrawal it takes a public fee out of the payout. The proof's context fixes the fee and the relayer that receives it, so copying the transaction from the mempool cannot redirect the payment or the fee. The relayer appears as the onchain sender, and any public payout recipient remains visible[^transfer-delivery] [^relayer].

The wallet seals a relay submission to the relayer's X-Wing submission key. The padded frame occupies 96 KiB for a direct transact and 192 KiB for a consolidation with its fee transaction or a batch slot. If a relayer does not submit in time, the wallet can prove the action again for another. Both proofs spend the same input notes and so publish the same nullifiers, so at most one can settle.

**Message delivery.** Relayers also carry the encrypted messages that deliver note openings, sealed to the recipient's viewing key with X-Wing (Section 8). Each message is 1,502 bytes, padded with random bytes, and its Keccak-256 hash is bound in the proof's context and emitted by the pool, so a relayer stores a message only once a settled action commits to it and can withhold a message but never alter one. Every action carries one, including withdrawals, whose message is sealed to the sender's own key, so a message's presence does not reveal the kind of action. A wallet reads the whole feed and tries each message with its own key, so its requests do not depend on which payments it received. A relayer learns a wallet's network address and when it is online, but not which messages the wallet can open or whether two payments share a recipient. Messages are deleted after ten days, and the sender's payment file remains a fallback. Relayers can also store encrypted account backups, which they cannot read[^transfer-delivery].

**Order hubs.** A relayer can also act as an order hub, accepting zkIntents (Section 4). A wallet sends a zkIntent to a hub and tries another if that hub fails. Connected hubs pull public orders from one another and each checks an order's proof, terms and chain state before listing it, so an order can spread without any hub trusting another. The protocol pays no separate reward for forwarding an order. An order needs a reachable hub and an RFQ needs a relayer that hosts a maker, while deposits, transfers and withdrawals need neither[^intents] [^rfq].

## 4. Trading

On public chains, anyone watching an account can copy its trading activity. This is known as copy trading. If copy traders buy into the same position before the original trader has finished building their position, this can drive up the cost of the remaining units and erode the trader's profit at the same exit price. A study of portfolio disclosure finds that copy trading can hurt traders whose strategies take time to execute[^copy-trading].

SEAL offers two ways to trade from a shielded note. A zkIntent reaches public liquidity through competing solvers, and a private RFQ settles a trade with a market maker inside the pool. Neither needs a change to the circuits. Each is an adapter contract that runs ordinary transact proofs whose context names the adapter as recipient and binds the adapter's terms through the action hash.

### zkIntents for public liquidity

The wallet publishes a **zkIntent** to an order hub. It consists of the order terms and a transact proof that withdraws the shares to sell to the intent adapter. The terms name the position and shares to sell, the position to buy, the price schedule, the expiry and the receiving precommitment for the trader's proceeds. The proof's context binds the hash of these terms, names the adapter as recipient and sets the proof's expiry to the order's. Publishing it moves no funds. Anyone can act as a solver by supplying the tokens the trader wants to buy. In a single transaction, the adapter runs the proof, measures the sold tokens it receives and forwards them to the solver, optionally calls back into the solver, collects the required buy tokens plus any protocol fee, and deposits the trader's credit into a new note. The solver can fill against Uniswap, Curve, another order or its own inventory. Opposite orders filled in one call cross, so each side's sold tokens pay the other's purchase and the solver supplies only the difference. If any step fails, the whole fill reverts[^intents] [^spec].

The reference route solver executes calls chosen by the submitter, such as Uniswap V3 swaps. A route can fill without prefunding if its proceeds cover the trader's credit and the protocol fee. The adapter enforces the order price. It does not select the best route.

**Cancellation without signatures.** A filled intent's nullifiers are spent, so a second fill fails in the pool. To cancel, the owner spends any input note of the intent's proof elsewhere, for example in a transfer to themselves, and the proof can never run. The adapter keeps no order status and checks no signature, so cancellation inherits the post-quantum security of the proofs. The cost is an onchain transaction, about one direct transact, and a fill may still land first. Removing an order from one hub cannot revoke copies that solvers already hold, so an offchain cancellation would depend on every holder honoring it. This makes frequent quote replacement costly, and short expiries reduce the number of cancellations at the cost of waiting for expiry[^intents].

**Several open orders.** The wallet can reserve one or two input notes per order and return change. A self-transfer can split funds into separate notes before the owner places several orders. Each order fills in full. Orders with disjoint inputs can fill, expire or be cancelled independently. If two orders share an input, spending its nullifier prevents the other order from settling. Public terms, timing and earlier splits can still link orders[^spec].

### Market orders

A market order runs as a Dutch auction (Figure 2). The wallet sets the starting credit to the live market quote less the protocol fee and estimated solver gas, and sets the floor from the trader's slippage limit. Once the trader proves the order, those terms are fixed. The amount of buy tokens required falls linearly with block time between the auction's start and end, rounded in the trader's favor. If the auction ends before expiry, the floor continues to apply[^intents].

```mermaid
xychart-beta
    x-axis "Minutes from auction start" [0, 1, 2, 3, 4, 5, 6]
    y-axis "Trader credit (USDC)" 1990 --> 2050
    line [2040, 2030, 2020, 2010, 2000, 2000, 2000]
```

_Figure 2. An illustrative market order for a fixed number of sell shares. At minute two, a solver owes the trader 2,020 USDC. At minute four the credit reaches the 2,000 USDC floor and stays there through expiry at minute six. Any protocol fee is paid on top._

### Limit orders

A limit order uses the same Dutch auction contract with the starting amount equal to the floor. An order to sell shares for 2,000 USDC fills only if a solver delivers the full 2,000 USDC by expiry. The required amount stays fixed while the market moves. In both order types, the solver keeps any surplus after delivering the trader's credit and paying the protocol fee. Whether that surplus covers gas, DEX fees and price impact depends on execution[^intents].

### What an observer sees on Uniswap

An observer can identify the SEAL intent fill and follow the public trade. The fill's calldata carries the order terms, and the proof reveals the sold position and shares. For example, if the solver sells WETH on Uniswap for USDC, the transaction reveals the solver, the venue, the direction and amounts, and the deposit of the USDC proceeds back into SEAL. A copy trader can imitate that swap, but the transaction alone gives them no funding wallet to follow, since the owner appears only as a precommitment. They cannot tell from the proof whether the next SEAL fill belongs to the same trader or how much of the position the trader still holds. Section 10 describes what other observations can narrow that anonymity set[^intents].

### Private quotes inside the pool (RFQ)

Inside the pool, users trade through a request-for-quote (RFQ) protocol that works like a dark pool. There is no public order book. Anyone can operate a maker without approval. In the reference deployment a maker runs inside a relayer, which lists the maker's pairs and sizes and answers quote requests. SEAL's developers operate a reference maker and a relayer with no privileged access.

A taker asks a maker for a quote, naming the position to sell, the position to buy, the shares to sell and the precommitment of the note it will receive. The maker answers with a firm quote that names both notes, a deadline and the trade hash, and holds the notes that would pay it until the quote expires. The taker proves its leg first and accepts the quote. The maker checks that leg, prices the trade again, proves its own leg and submits both legs together (Figure 3)[^rfq] [^maker].

Suppose the taker sells 100 shares of position A for 98 shares of position B. The taker's proof creates a 100-share note for the maker as its first output, and the maker's proof creates a 98-share note for the taker. Each party computes the note it will receive from the quote. Each proof names the RFQ adapter as its recipient and binds a trade hash covering the chain, the adapter, both notes, the deadline and a nonce.

The pool runs these proofs only for the adapter, so the maker cannot present the taker's proof to the pool on its own. The adapter checks that each leg's first output is the note the trade hash names for the other party, checks that all four nullifiers are unspent and distinct, and runs both legs. Substituting a smaller payment changes the note, and with it the hash that the taker proved. If either leg fails, the transaction reverts both. If both succeed, ownership of shares changes inside the pool without any ERC-20 transfer. The adapter has no owner, no fee and never holds funds[^rfq] [^spec].

```mermaid
sequenceDiagram
    participant T as Taker
    participant M as Maker in relayer
    participant P as RFQ adapter
    T->>M: Request to sell A for B
    M-->>T: Firm quote and trade hash
    T->>M: Taker's leg paying the maker
    Note over M: Check the leg, price again and prove the maker's leg
    M->>P: Settle both legs
    Note over P: Both settle or both revert
```

_Figure 3. The reference flow for an accepted quote. The taker proves first. The maker sends its own leg to no one before the pair settles and submits both legs from the relayer's executor. Anyone holding a valid pair could submit it._

Onchain observers see the RFQ settlement, its submitter, its time, four nullifiers, six output commitments and both legs' contexts. A trade with no relayer fee publishes neither the positions nor the amounts nor which side sold what. If the taker pays the relayer, that fee is a public payout from an idle position on the taker's leg, which reveals the taker's position and the fee amount.

Counterparties and relayers learn more. A maker asked for a price learns the requested pair and size, and the maker whose quote the taker accepts also sees the taker's input nullifiers and root before settlement. The relayer that hosts the maker sees each request, the taker's network address and timing, and both legs before the chain does[^rfq].

Because the taker proves first, the maker holds a free American-style option on the trade until the settlement deadline, so long as the taker's inputs remain unspent. It can choose to complete the trade only if the market has not moved against it, a practice known as last look[^last-look]. The reference maker prices the trade again at acceptance and refuses when its quote pays more than a configured tolerance, 10 basis points by default, above the new price. The taker limits the window. The maker proposes a deadline in its quote, 90 seconds after the quote by default in the reference maker, and the taker's wallet rejects a deadline more than 600 seconds away. The taker's proof binds the accepted deadline and the adapter enforces it. Proving and inclusion use up part of the remaining time[^rfq] [^maker].

In the example, if one A share trades for S B shares at expiry, the maker's payoff before costs is max(100S − 98, 0) B shares. At a spot price of 0.98 B per A, with 80% annualized volatility, zero interest and carry, and a 90-second window, Black–Scholes values the option at approximately **0.0528 B shares**, or **5.39 basis points** of the quoted 98 B shares. At the 600-second limit the wallet accepts, the same model gives 13.92 basis points. A taker can lower this cost by accepting only shorter deadlines. Early exercise adds no value under these assumptions. Executable prices, hedging costs and the time needed to prove and settle can change its value[^black-scholes].

The wallet counts a refusal when it has sent its leg and the maker does not settle in time, keeps the evidence in the encrypted account, and, when it asks all makers, skips a maker with three recorded refusals. A refusal alone does not show that the maker exercised its option, since a trade can also fail for reasons other than price movement. The taker's notes stay reserved until the trade's deadline, because the maker could still settle until then. The taker's leg also gives the maker the taker's input nullifiers. Knowing them cannot spend or freeze the taker's notes, but it lets the maker recognize those notes when they are later spent, so a cautious wallet refreshes them into fresh notes before using them for another payment. The maker can recognize the refresh but does not learn the fresh notes' nullifiers[^rfq].

### Relation to prior work

Zerocash introduced shielded payments on a public ledger[^zerocash], Hawk private smart contracts[^hawk] and Zexe private computation over records[^zexe].

Miden's design combines account and note state[^miden], and its developers have implemented a design in which validators store users' private transaction data encrypted under a threshold key, so that enough validator operators acting together could decrypt it. Its validators also currently receive users' private transaction inputs in order to re-check proofs, so a transaction hidden from public observers remains visible to the validator set. Privacy from the public is therefore not the same as privacy from the operators of the system[^miden-threshold]. A centralized exchange already provides privacy of the first kind, since its internal ledger hides trades from public observers while the exchange sees all of them. For a user who also needs privacy from the operator, such a guarantee adds little.

Among deployed and documented systems, RAILGUN, Hinkal, Panther's zSwap and Privacy Pools v2 let a shielded balance trade on public DEXs. Privacy Pools v2, for example, can route the proceeds back to a fresh note and binds the route before proving. Panther documents zTrade as a concept for shielded OTC trading. Renegade matches orders between shielded balances using MPC, and UniswapX uses auctions that let fillers source liquidity across venues[^prior-systems]. Hinkal documents Chainalysis screening at entry and on subsequent moves, and Panther uses eligibility attestations[^prior-systems].

Penumbra, a shielded Cosmos chain, batches trades by pair and gives traders on each side the same effective clearing price. Its current swap action publishes the pair and each swap's input amounts, and traders claim outputs privately. Batching gives no individual maker a last-look option. SEAL's RFQ keeps the pair and size off the chain at settlement and gives the taker a firm price before proving, while disclosing the request to the makers asked and giving the selected maker a short option[^prior-systems] [^rfq].

| **System**       | **Screening**                                                       | **Upgrades and pause**                                                                | **In-pool trading**                                                                    | **Public DEX access**                                   | **Exit without an operator**                                                  |
| ---------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------- |
| SEAL             | No protocol-level screening                                         | Fixed verifiers, no pause switch                                                      | Atomic RFQ between shielded notes                                                      | zkIntents filled by competing solvers                   | Direct withdrawal                                                             |
| Tornado Cash     | No protocol-level screening[^tornado]                               | Immutable pools with BN254 hardcoded[^tornado] [^curve-warning]                       | None                                                                                   | None                                                    | Direct withdrawal[^tornado]                                                   |
| RAILGUN          | PPOI check at public broadcasters[^railgun]                         | DAO upgrades executable from day seven after the vote is called[^railgun]             | —                                                                                      | Cross-contract calls[^prior-systems]                    | Self-relayed transaction[^railgun]                                            |
| Privacy Pools v2 | ASP approval of deposit history[^privacy-pools]                     | Upgradeable core, replaceable verifiers, ordinary operations pausable[^privacy-pools] | —                                                                                      | Swaps through LI.FI[^prior-systems]                     | Current owner can ragequit publicly, including during a pause[^privacy-pools] |
| Hinkal           | Chainalysis checks at entry and on subsequent moves[^prior-systems] | —                                                                                     | —                                                                                      | Swaps routed through LI.FI by a relayer[^prior-systems] | —                                                                             |
| Panther          | Eligibility attestations[^prior-systems]                            | —                                                                                     | zTrade concept for OTC trades[^prior-systems]                                          | zSwap, including Uniswap on Base[^prior-systems]        | —                                                                             |
| Renegade         | —                                                                   | —                                                                                     | MPC matching between shielded balances[^prior-systems]                                 | —                                                       | —                                                                             |
| Penumbra         | —                                                                   | —                                                                                     | Per-block batch swaps with public inputs and privately claimed outputs[^prior-systems] | Separate Cosmos chain[^prior-systems]                   | —                                                                             |

_Table 4. SEAL compared with related systems, as publicly documented. A dash means the property could not be verified from public sources, not that the system lacks it._

### Fees

Deposits, withdrawals, private transfers, private RFQ trades, conversions between idle and Aave positions, consolidations and yield accruing to Aave shares carry no SEAL protocol fee, and the pool, RFQ and conversion contracts have no setting through which a manager could introduce one. A wallet submitting directly pays network gas. A relayer charges only the execution fee the user authorizes in the proof, and RFQ makers earn through the spread in their quotes. A sponsored deposit or a deposit-address sweep pays its submitter a fee within the cap the user signed or bound into the address[^intents] [^rfq].

The RFQ fee is fixed at zero because a percentage fee would have to be computed from the traded amount, which settlement keeps private. A public fee would reveal the amount. A fee paid as a shielded note would require delivering its opening to the fee recipient, revealing the asset and size of every trade to that party, so users would have to trust it not to compile their trading history. A zero fee also leaves the whole spread to makers, which gives independent operators a reason to run their own RFQ services.

The intent adapter's fill fee starts at 0%, and the pool manager can raise it to a fixed contract maximum of 25 basis points. An increase takes effect only after 14 days' notice, while a decrease can take effect immediately. The solver pays the fee in the buy token on top of the trader's credit, and the fee accrues to the manager. The fill fee reveals nothing new, since a fill's buy token and amount are already public[^intents] [^fee-policy].

Raising the fee involves a trade-off. A fee could fund maintenance of the protocol, but it raises the cost of trading from the pool and therefore of the activity that enlarges the anonymity set (Section 10). Without it, operators of the reference services, including SEAL's developers, earn only relayer fees and maker spreads, which compensate those services and are not designed to fund protocol development. Funding long-term maintenance without a fee that slows adoption remains an open problem.

## 5. Lending yield on Aave

A token can be listed in an idle position, which holds the token in the pool, and in an Aave position, which supplies it to Aave V3. The pool accounts for each position's shares itself. An idle note and an Aave note of the same token are different assets, and no proof moves value between them. For an Aave position the pool converts between shares and the aTokens it holds at the position's current rate, with a virtual offset of 10⁶ shares, so that a donation of aTokens would have to be about a million times a deposit to round it down to zero shares. A holder's note keeps the same number of shares as interest accrues and each share redeems for more of the token over time. ETH can be supplied to Aave through WETH, and a payout unwraps it[^earn] [^spec].

**Conversion.** The conversion adapter moves a note's value between a token's idle and Aave positions in one transaction with one proof. The proof withdraws from the source position to the adapter, which deposits the proceeds into the destination position for a precommitment the proof binds. The owner appears only as that precommitment, while the two positions and the amounts are public, as for any withdrawal and deposit[^spec].

**Payouts from Aave.** A withdrawal from an Aave position redeems the shares' aTokens at Aave into the pool, checks that exactly the requested amount arrived, and transfers it to the recipient. A payout that would convert positive shares into zero assets reverts, and so does a redemption that Aave cannot complete, which undoes the nullifiers and leaves the note spendable. Aave's reserve rules still apply. A reserve pause, a liquidity shortage or a loss on the reserve can delay or reduce redemption (Section 12)[^earn] [^aave].

**Contract calls.** The call adapter generalizes conversion. One direct transact proof can fund one external contract call with its net public withdrawal and credit the entire returned balance of an output position to a new note, and all three steps revert together on failure. The proof binds the target, the calldata, a gas limit, the output position, minimum amounts, the output precommitment and the fee. The target and both token amounts are public, while the new note can then be spent privately. Positions that are permanently keyed to the calling address, such as a borrowing account at a lender, need their own lifecycle and are outside this adapter[^spec].

## 6. Margin, looped yield and new adapters

The pool needs no change for new kinds of trading. Any contract can act as an adapter: the pool's `transactForAction` entry point runs a proof with a nonzero action hash for whichever caller the proof names as its recipient, pays that caller the proof's public withdrawal, and the adapter can then return value to the pool with an ordinary deposit for a precommitment the proof bound. The pool keeps no list of adapters, and its manager can list positions and set the intent fill fee but cannot approve, block or remove an adapter (Section 12)[^spec].

**Margin and looped yield.** Margin trading and looped yield can be added this way after launch. A margin adapter would fund an isolated borrowing account at Aave from a shielded note: the proof withdraws the collateral to the adapter, which opens the account, borrows and swaps in the same transaction, with the maximum debt, swap input and a minimum health factor bound by the action hash. A looped-yield account would do the same with wstETH as collateral, borrowing WETH and staking it through Lido, repeated with a flash loan so that the whole loop is one transaction. Closing repays the debt, sells or unstakes the collateral and deposits what remains for a precommitment bound at that time. Because a borrowing account is keyed to its address, it needs its own lifecycle, which is why the call adapter does not cover it (Section 5). Each later action on the account would be authorized by a proof bound to that account and action, not by a signature from a public wallet, so the controller is never a public address and the authorization stays hash-based. The repository already contains wallet-funded versions of these accounts, which use a public wallet's assets and never call the pool. A private version keeps the account contract and changes only who funds and controls it[^repository].

**What stays public.** The account's collateral, debt, health factor and any liquidation are public at Aave, as for any borrower, and Aave can liquidate it without the owner. What the pool hides is the link between the account, the note that funded it and the note that receives its proceeds. An account that the owner must top up to avoid liquidation needs a proof for each deposit, so a user who borrows must watch the account's health or accept liquidation.

**Building an adapter.** Anyone can write and deploy an adapter without permission, and wallets choose which adapters to support. An adapter should bind all of its terms into the action hash, measure the tokens it actually receives rather than trust a stated amount, pay its outputs into the pool for precommitments the proof bound, revert as a whole when any step fails, and hold no funds or owner keys between transactions, as the intent, RFQ, conversion and call adapters do. Adapter actions use direct proofs, because a batch slot can bind only the batch tag. A faulty or hostile adapter can lose only what proofs sent to it, and cannot touch other notes or the pool's other positions. Perpetuals, options, liquidity provision, auctions and bridges can be built the same way, and their onchain effects are as public as a withdrawal and a deposit.

## 7. Transaction gas and recursive aggregation

Table 5 gives the gas, calldata and network fee of selected actions with the reference verifiers at Ethereum mainnet's 30-day median gas price and ETH price, and at 1 gwei per gas for comparison. The unmarked rows were measured on 11 December 2026 on an Anvil fork of Ethereum mainnet under Osaka rules, with real proofs from the pinned prover submitted by the reference relayer. Each receipt includes the base transaction cost, calldata, proof verification and pool state changes. A relayer's service fee and any trading fee are separate. Publishing a zkIntent, exchanging RFQ quotes, letting an order expire and accruing yield on Aave shares require no SEAL transaction. Sepolia runs the Amsterdam rules, which price gas differently, so its receipts are not comparable with the table's. From the deployment at block 12,308,218 to block 12,309,317, a relayed transact on Sepolia used 5.19 to 5.27 million gas with 80,836 to 82,180 bytes of calldata, `commitRoot` about 1.11 million, a first sponsored deposit 831,697 and most direct deposits 0.17 to 0.21 million.

In the reference measurements, a transfer proof and its calldata together cost about 4.2 million gas to verify. A deposit carries no proof and costs about 0.12 million gas, and its root is committed later, once for many deposits. At the median gas price in Table 5 a relayed private payment costs $1.28 on L1, or $7.61 at 1 gwei, so gas would consume a large share of a small payment. The recursive path below spreads verification across many actions.

| **Action**                                            | **Gas used** | **Calldata (B)** | **Median fee** | **At 1 gwei** |
| ----------------------------------------------------- | -----------: | ---------------: | -------------: | ------------: |
| Deposit ETH · idle                                    |      120,868 |              164 |          $0.03 |         $0.20 |
| Sponsored deposit with a permit · relayed †           |      409,265 |              708 |          $0.12 |         $0.68 |
| Deposit-address sweep · deploys the address †         |      278,988 |              228 |          $0.08 |         $0.47 |
| Commit a root (shared by all deposits since the last) |    1,028,479 |                4 |          $0.29 |         $1.72 |
| Private payment · two notes, relayed, fee note        |    4,558,173 |           81,796 |          $1.28 |         $7.61 |
| Claim a payment · relayed, fee note                   |    4,421,045 |           82,180 |          $1.24 |         $7.39 |
| Reclaim a payment after seven days †                  |    4,412,675 |           80,484 |          $1.24 |         $7.37 |
| Withdraw ETH · two notes, relayed, public fee         |    4,491,603 |           80,452 |          $1.26 |         $7.50 |
| Withdraw ETH in a batch of 8, per action ‡            |    2,157,600 |           25,090 |          $0.61 |         $3.60 |
| Withdraw ETH in a batch of 16, per action ‡           |    1,225,500 |           13,129 |          $0.34 |         $2.05 |
| Withdraw from Aave with yield †                       |    4,654,664 |           81,412 |          $1.31 |         $7.78 |
| Intent fill with a 10 bps fill fee †                  |    4,699,755 |           82,116 |          $1.32 |         $7.85 |
| RFQ trade · both legs †                               |    8,916,508 |          162,820 |          $2.51 |        $14.90 |
| Merge 8 notes into one                                |    4,569,784 |           87,556 |          $1.28 |         $7.63 |
| Contract call · output redeposited †                  |    4,840,279 |           80,612 |          $1.36 |         $8.09 |

_Table 5. Gas, calldata and fees for selected actions with the reference verifiers. The fee uses the median base fee (0.148 gwei) and median tip (0.020 gwei) of Ethereum mainnet over the 30 days to 11 December 2026, with ETH at its 30-day median of $1,670.55. The last column shows the fee at 1 gwei and the same ETH price. Unmarked rows were measured on 11 December 2026 on a local fork of Ethereum mainnet, with transactions sent by the reference relayer. Rows marked † come from end-to-end runs on a local chain on 10 December 2026. Rows marked ‡ are batch settlements measured on 11 December 2026 on a local chain, with the four transactions' gas and calldata split across the batch's actions. All rows use Ethereum's current (Osaka) rules. `scripts/spec/whitepaper-costs.ts` regenerates the fees, and Appendix A lists the reference measurements._

**Verifier comparison.** Grouped field arithmetic reduces the gas used by the direct and recursive verifiers. Anvil 1.5.1 and Geth 1.17.11 recorded the same gas for identical proofs and calldata on a local chain under Osaka rules. The receipts below compare the reference implementation (c6644c9) with the proposed verifiers (0360331), which require a new deployment[^verifier-gas].

| Osaka receipt | Reference gas | Proposed gas |
| --- | ---: | ---: |
| Pool transfer | 4,514,533 | 4,456,311 |
| Pool withdrawal | 4,494,832 | 4,436,610 |
| Pool consolidation | 4,602,967 | 4,578,538 |
| Authenticate FRI paths | 2,302,970 | 2,302,970 |
| Authenticate input paths | 2,478,560 | 2,478,560 |
| Certify batch | 10,378,690 | 9,676,530 |
| Settle batch | 2,040,587 | 2,040,587 |
| Eight payments, four calls in total | 17,200,807 | 16,498,647 |

The batch used eight real payments and a 16-slot key. Certification saved 702,160 gas (6.77%), accounting for the entire 4.08% reduction across the four calls. Both totals exclude a separate root commitment. When Geth replayed each call from its Osaka prestate under Amsterdam rules, both versions reached the calldata floor on direct calls. The four batch calls still fell from 23,256,073 to 22,553,913 gas. This replay used a 24 million gas limit for settlement.

### Recursive aggregation

A batch replaces many direct verifications with one. Each user produces an ordinary zero-knowledge client proof of the same transact relation, and an aggregator, which can be anyone, folds the client proofs into a single _root proof_. The pool verifies the root proof once and then settles every action in the batch exactly as it would settle a direct proof: it checks each action's scope, context, expiry, root and nullifiers, marks the nullifiers spent, inserts the outputs and makes the payouts. Section 2.5 describes the layers, what the pool checks and the soundness of the composition[^recursion] [^spec].

**Cost.** The cost of a batch of S slots is

$$
\mathrm{tx}(S) = R + F + S\,c + \textstyle\sum_{\text{real slots}} s_i ,
$$

where R is the root verification, F the batch's fixed pool work, c the per-slot calldata and statement work, and s_i the settlement of a real slot. The pool verifies one sixteen-slot root proof in four transactions, each under Osaka's 16,777,216-gas transaction cap[^gas-cap]: two authenticate the Merkle multiproofs of the FRI and input trees and store their hashes, a third checks the rest of the proof and certifies the batch's digest, and the last settles the slots (Section 2.5). In the proposed eight-payment benchmark, the two authentication calls and certification used 14,458,060 gas together. In the reference ETH withdrawal benchmarks, these three calls used 15.0 to 15.2 million gas across the batch sizes tested, and settling an ETH withdrawal added about 270,000. A batch with fewer than 16 real slots is completed with one repeated padding row.

**Batches of 1 to 16.** A user who takes the batch route proves a client proof whose action hash is the fixed batch tag, whatever the batch's size, and fixes the fee, payee and deadline before proving, so changing any of them invalidates the proof. Payments, claims, reclaims and withdrawals can share a batch, with at most two Aave payouts. At settlement the pool skips a slot whose note was spent, whose deadline passed or whose root it does not know, and pays the relayer's fee only for slots it settled. With the reference verifiers, a batch cost less than direct settlement from four slots, and sixteen ETH withdrawals settled for 1.23 million gas each, 27% of a relayed direct withdrawal (Table 6)[^spec].

| **Slots** | **Total gas** | **Gas per slot** | **Against direct** |
| --------: | ------------: | ---------------: | -----------------: |
|         1 |    15,499,372 |       15,499,372 |              +245% |
|         2 |    15,810,942 |        7,905,471 |               +76% |
|         4 |    16,269,321 |        4,067,330 |                −9% |
|         8 |    17,260,801 |        2,157,600 |               −52% |
|        16 |    19,608,000 |        1,225,500 |               −73% |

_Table 6. Settling a batch of N ETH withdrawals with fresh recipients and relayers through the four transactions using the reference verifiers, measured on 11 December 2026 on Anvil under Osaka rules with fresh client and root proofs, against 4,491,603 gas for a relayed direct withdrawal (Table 5). Every row is a measured receipt total._

**The relayer's queue.** The reference relayer quotes the batch route beside the direct one. The wallet picks a tier, a batch of 4, 8 or 16 whose share it pays (8 by default, 16 the cheapest), and a wait of up to 1, 4 or 12 hours, and the relayer adds a margin, 10% by default. It keeps admitted slots in a queue with their nullifiers locked and publishes the queue: how many slots wait, how much of the next batch their fees cover, the gas price against its 30-day median, and how likely each tier is to settle within each wait. It commits a slot's new root, aggregates and sends a batch only when the queued fees cover all of it at the next block's base fee plus 12.5% and the tip, plus the margin, and then only once the batch is full, no slot has joined for two blocks, its oldest slot has waited twenty minutes, or a slot would otherwise miss its deadline, in which case a 2% margin is enough; before each transaction it checks that the fees still cover what remains and simulates the call, and it credits a slot as settled from the pool's events, whoever sent the settlement. Each transaction's fee cap keeps what the batch has spent and may still spend within the live fees, so the relayer can lose only what was mined before a batch it abandons: when gas rises past that cap until the slots' deadlines, or when owners spend their notes after the batch starts. A slot the relayer cannot settle before its deadline is released, and the wallet can prove it again on the direct route; a user who wants speed pays the direct fee[^relayer].

**Aggregation on cheap hardware.** Aggregation is the relayer's work, not the user's, and a relayer should be able to run on the cheapest servers available. Table 7 gives the time and peak memory to aggregate sixteen client proofs. Below 6 GiB of memory the prover keeps each large low-degree extension of K, W and R as its coefficients and recomputes a block of rows when it is read, and the root's Merkle trees drop their lowest digest layers and recompute them at the queried paths; the proofs are byte for byte those of the dense prover. The virtual machines ran on the same M4 Pro under memory limits with no swap, and a cloud vCPU is usually slower than an Apple core, so a droplet of the same size will take longer. A batch client proof uses Poseidon1 and the batch client profile (Section 2) so that a circuit can verify it; it takes 0.64 seconds natively and 17.4 seconds in WebAssembly on one thread, three to four times as long as a direct proof (Table 2), and is not interchangeable with one, so the wallet chooses the route before proving. The Sepolia pool deployed at block 12,315,535 uses `BatchSettlement` to settle batches with the sixteen-slot aggregate verifier[^spec].

| **Machine**                   | **Memory limit** | **Aggregation (s)** | **Peak memory (GB)** | **Price per month** |
| ----------------------------- | ---------------: | ------------------: | -------------------: | ------------------: |
| Apple M4 Pro, 12 cores, 24 GB |                — |                39.4 |                  4.7 |                   — |
| Linux VM, 4 vCPUs, 8 GiB      |           6.5 GB |                  86 |                  4.3 |  $48 (DigitalOcean) |
| Linux VM, 2 vCPUs, 4 GiB      |           3.0 GB |                 169 |                  2.5 |  $24 (DigitalOcean) |

_Table 7. Aggregating the same sixteen client proofs into one root proof with `seal-stark aggregate`, measured on 11 December 2026: wall time with circuit setup, and peak resident memory. The virtual machines run on the M4 Pro under a memory limit with no swap; prices are DigitalOcean's Basic droplets of the same size._

**Mempool aggregation.** EIP-8288 would let transactions carry STARKs and hash-based signatures for aggregation, so that a block includes one recursive proof covering all of them and each is charged a fraction of the direct cost, 60,000 gas per STARK in the current draft. The companion leanPCS draft makes hash-based verification cheaper still. Most of a STARK's verification cost lies in its polynomial-commitment openings, so leanPCS lets a transaction declare those openings as claims that the block's recursive proof checks, while the contract runs only the cheap remainder of the verifier in the EVM. In the draft's benchmarks, a zero-knowledge proof of membership in a depth-32 Keccak-256 Merkle tree, the core of a Tornado-style withdrawal, costs about 31,700 gas with 273 bytes of calldata, against about 200,000 gas for a pairing-based SNARK today and 4.46 million for a direct SEAL transfer with the proposed verifiers[^mempool-aggregation]. Those openings are also the part of a proof that grows with its security level: on today's EVM every extra bit means more queries and more gas, while under leanPCS the opening checks move into the block's proof and the contract's remaining cost hardly depends on them. SEAL could therefore raise its proofs from about 100 to 128 bits of security and still pay far less on L1 than direct verification costs today. Buterin has argued that privacy protocols should move to such aggregated hash-based verification as soon as it is available, and has proposed shipping EIP-8288 and leanPCS in a minimal upgrade by June 2027[^vitalik-pq] [^curve-reactions]. SEAL's proofs are already hash-based, but leanPCS fixes a 128-bit binary field, so adopting it would mean re-proving SEAL's relations in that field and would need a new pool, since SEAL's verifiers are fixed.

## 8. Post-quantum security

A cryptanalytic advance threatens a shielded pool in two separate ways. It could allow proofs to be forged, which endangers the funds that remain in the pool once the attack is practical, or it could allow data recorded earlier to be decrypted, which exposes activity that has already taken place. The first risk can be bounded by limiting what the pool holds and removed by migrating to new proofs. The second cannot be repaired after the fact. An adversary can record ciphertexts today and decrypt them once a large enough quantum computer or a sufficiently improved classical attack exists, a strategy known as _harvest now, decrypt later_[^hndl]. SEAL addresses both with hash-based proofs and hybrid post-quantum encryption.

Both risks have grown more pressing. In December 2026 the NSA advised operators of national security systems to begin an immediate transition to post-quantum cryptography[^nsa-pqc]. Days earlier, Anthropic released results found by an internal research model and accompanied by Lean proofs, including a quasi-polynomial-time quantum algorithm for certain module-lattice problems, the family on which ML-KEM rests. The algorithm is asymptotic and far too costly to threaten ML-KEM's parameter sets, and it brings no classical improvement, but it shows that the algebraic structure that makes module lattices efficient is also a live target[^anthropic-lattices]. On 6 December 2026 the Ethereum Foundation advised that BN254, the curve that Tornado Cash, RAILGUN and Privacy Pools rely on, should be treated as insecure even against classical attackers, following Justin Drake's warning of an improved classical attack on elliptic-curve discrete logarithms[^drake] [^curve-warning]. SEAL responds in two ways. It never relies on a single family of assumptions for confidentiality, and its proofs rest only on hash functions.

### Hash-based proofs

A pairing-based SNARK such as Groth16 or PLONK over BN254 rests on discrete logarithms, which Shor's algorithm breaks[^shor], and a universal setup means that a single discrete logarithm, that of the setup secret, would let an attacker forge proofs for every circuit. SEAL's STARKs have no such secret. Their soundness rests on the collision resistance of Keccak-256 and Poseidon1, modelled as random oracles, and on the proximity properties of Reed–Solomon codes, and no part of the pool, its verifiers or its hasher uses an elliptic curve or a pairing. A repository audit enforces this: it rejects any curve or pairing name in the proof crates and the pool contracts, any curve or pairing crate in the proof workspace and any call to the EVM's elliptic-curve precompiles, and allows `ecrecover` only in the two ECDSA contracts described below. The batch verifiers are hash-based STARK verifiers as well. Hash-based succinct arguments of this kind are the standard candidates for post-quantum soundness, and the BCS transform is known to be sound against quantum adversaries in the quantum random-oracle model[^cms]. SEAL's published bounds, however, are classical, and a quantum adversary's cost against these specific parameters has not been quantified (Section 2.3)[^soundness].

The proofs carry no ciphertext. Their zero knowledge comes from random masks and salts rather than from a hardness assumption about a group, so a recorded proof gives an adversary with a quantum computer nothing to decrypt. What remains is the computational security of the ChaCha12 generator that expands the device's randomness, and of the hash functions as random oracles.

### Hybrid message encryption

Payment memos and relay submissions use X-Wing[^xwing], a hybrid key-encapsulation mechanism that combines ML-KEM-768[^ml-kem] with X25519[^curve]. Both formats use HKDF-SHA-256 with the encapsulation and full recipient public key to derive a ChaCha20-Poly1305 key. A memo also carries a separately derived key commitment. A relay submission authenticates the quote identifier, chain and pool as associated data[^cryptography] [^transfer-delivery]. The selected relayer reads the action. The hosted RFQ maker receives the requested positions and amount directly and sees the accepted taker leg.

The hybrid is a deliberate hedge between two kinds of assumption. ML-KEM is the post-quantum standard that NIST published and the NSA recommends[^ml-kem] [^nsa-pqc], but its security rests on the hardness of structured lattice problems. That assumption is plausible and widely studied, yet it is far younger than elliptic-curve cryptography, and the algebraic structure that makes module lattices efficient is exactly what new algorithms such as Anthropic's exploit. X25519 has the opposite profile, with decades of classical scrutiny behind it and certain defeat by a large quantum computer ahead, and Drake's warning suggests that the classical margin of elliptic curves may be thinner than assumed. Combining schemes on different mathematical foundations is what the review group that assessed Anthropic's result recommends[^anthropic-lattices]. A recorded message stays sealed unless both components fall.

What SEAL places onchain uses no public-key encryption at all. Commitments and nullifiers are Poseidon1 hashes over secret keys and randomness, to which Shor's algorithm does not directly apply. The choice of hash matters here. Tornado Cash commits to a note with a Pedersen hash on the Baby Jubjub curve, and an adversary that can compute discrete logarithms there can test whether a deposit and a withdrawal belong to the same note. A December 2026 analysis on Ethereum Research estimates, using simulated discrete logarithms, that this test shrinks Tornado Cash's anonymity set about sevenfold without breaking the proof's zero knowledge[^tornado-quantum]. Poseidon1 has no such group structure, so a discrete-logarithm break gives no comparable test against SEAL's commitments or nullifiers. The recovery hint that each action publishes is sealed with an HKDF-SHA-256 keystream under a key derived from the owner's recovery words, and account files and backups use AES-256-GCM under keys from the same words.

A passive observer can save an encrypted memo long after the relayer deletes its copy. Under the assumptions of X-Wing and the envelope construction, either component can protect the shared secret against a classical observer. If a quantum computer breaks X25519, confidentiality then relies on ML-KEM-768. This analysis assumes uncompromised endpoints and secret keys. It leaves the public deposits, withdrawals and fills visible, together with the timing and amount correlations in Section 10. Proof privacy separately depends on the masking, randomness and transcript assumptions.

Three limits remain. First, protecting the content of a message does not guarantee recipient anonymity. The components of the encapsulation are visible separately. Linking either component to a known public key can identify the recipient even if the message remains encrypted. A loss of confidentiality for one component alone does not imply such a link. The analysis of X-Wing anonymity in the classical random-oracle model[^xwing-anonymity] leaves the quantum and multi-user security of the complete SEAL envelopes open. The current X-Wing suite fixes ML-KEM-768. Replacing it would require a new envelope and address format and a review of the new construction[^cryptography]. Second, the hybrid is larger. An X-Wing public key occupies 1,216 bytes. The wallet displays the payment address as a sequence of QR codes. Each payment memo occupies 1,502 bytes. Third, sponsored deposits and rescues from deposit addresses rely on ECDSA signatures from the public wallet[^spec]. Ethereum accounts and consensus also have their own signature assumptions. A hash-based verifier alone cannot give the entire system post-quantum security.

### Onchain note ciphertexts in other pools

RAILGUN, Privacy Pools v2 and Zcash all publish encrypted notes onchain. RAILGUN puts a ciphertext for every new commitment in its `Transact` event, holding the note's random value, amount, token and recipient key, and each shield's `Shield` event carries its random value encrypted the same way, under elliptic-curve Diffie–Hellman between blinded Ed25519 viewing keys[^railgun-ciphertext]. Privacy Pools v2, in production since September 2026, emits a transfer's note opening in a `Note` event for a recipient who registered a viewing key, under an X25519 key agreement, and each deposit publishes a ciphertext to the ASP's X25519 key. Privacy Pools v1 publishes none[^privacy-pools-notes]. Zcash seals every shielded output by Diffie–Hellman on the Jubjub or Pallas curve[^zcash]. None of them documents a post-quantum key exchange for these notes. Because a chain's history cannot be deleted, anyone can collect these ciphertexts at no cost, and once elliptic-curve Diffie–Hellman falls, to a quantum computer or an improved classical attack, the whole history of such a pool becomes readable at once: the amount, token and recipient of every transfer since launch, the links between notes that the proofs were meant to hide, and in Privacy Pools v2 what each deposit disclosed to its ASP. Spending or withdrawing an old note does not help, and a new encryption scheme would protect only later notes. SEAL avoids this by keeping note openings off the chain and sealing them with a post-quantum hybrid.

## 9. Formal verification

Formal verification of SEAL is ongoing. A Lean 4 model of `SealPool` states the pool's state, one transition per external function, the transact and consolidation relations over the integers, and goals for authorization, the refund delay, single spending, conservation, backing, faithful payouts and exit. The build rejects any unproved theorem. So far it proves that a nullifier is spent at most once, that Aave positions stay backed in every reachable state, that payouts go only to the bound recipients, Merkle completeness and binding, that two leaves of one pending commitment have distinct nullifiers, and that listing is add-only. The other goals are stated but not yet proved. The verifiers are not modelled: an accepted proof is a premise that it has a witness, and a separate Lean file checks the arithmetic of the direct transact proof's soundness bound at P100T, with the coding-theory and FRI theorems taken as premises. Unlinkability is a property of the proofs' zero knowledge rather than of this model[^fv] [^soundness].

## 10. Privacy limitations

Table 8 summarizes what each party can learn and what it can affect. The rest of this section explains what each action reveals.

| **Party**                   | **What it learns**                                                                                                                                                  | **What it can and cannot do**                                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Onchain observer            | Deposit and withdrawal tokens, amounts and addresses, the root behind each spend, nullifiers, commitments, public fills, conversions and contract calls             | Correlate activity by timing and amounts. It cannot see balances, note openings or which earlier note funded a spend.                                        |
| Order hub and its readers   | A zkIntent's positions, size, price terms, expiry and input nullifiers, even if the order never fills                                                               | Withhold or delay an order. It cannot change the order's terms.                                                                                              |
| RFQ maker                   | The requested pair and size. The chosen maker also sees the taker's input nullifiers and root before settlement                                                     | Decline after the taker proves, until the deadline (last look). It cannot settle for a smaller payment than the quote.                                       |
| Solver                      | A zkIntent's public terms                                                                                                                                           | Fill the order from any liquidity source it chooses and keep any surplus above the trader's required credit. It cannot deliver less than that credit.        |
| Relayer                     | Connection address, timing and message metadata. A relayer that hosts a maker also sees each request and both legs of an RFQ                                        | Correlate the requests it handles and refuse or delay a submission. It cannot alter a proof, redirect a payout or take more than the authorized fee.         |
| Aggregator                  | The public values of the client proofs it folds, which the chain publishes at settlement                                                                            | Exclude, delay or reorder actions. It cannot alter a statement or settle an action whose root, context or deadline fails.                                    |
| RPC provider                | Connection address, timing and the queries it serves. Depending on the action, these can include a trade pair and size, a deposit address or an RFQ settlement hash | Correlate requests within a session and delay, withhold or falsify responses. It cannot authorize a spend.                                                   |
| Pool manager                | Public chain data                                                                                                                                                   | List positions and set the fill fee up to 25 basis points. It cannot pause withdrawals, seize notes, replace verifiers or charge deposit or withdrawal fees. |
| Token issuer                | Public token transfers                                                                                                                                              | Blocklist addresses or pause its token, which can freeze an idle position or block a recipient.                                                              |
| Aave governance and markets | Public Aave positions of the pool                                                                                                                                   | Governance can pause reserves or change risk parameters. A liquidity shortage can delay redemption.                                                          |

_Table 8. What each party can learn and affect. Sections 3, 4, 7 and 12 give the details._

A deposit reveals its token, mode, amount, timing, source of funds and new commitment. A withdrawal reveals the position, amount and recipient. Both reveal the submitter, which may be a relayer. Inside the pool, balances and note openings are private, while each position's total backing is public.

A private transfer reveals its time, two nullifiers, three output commitments and the root it proves against, but not its asset, its amounts or how many of its inputs and outputs carry value. The root discloses a tree snapshot, so a spend's plausible sources are limited to the leaves present under that root. A refund must use a root recorded at least seven days earlier that already contains the note, so a refund made at the earliest moment proves against an early root and narrows that set. A conversion reveals the source and destination positions and the amount, and a contract call reveals its target and both token amounts.

A reclaimable payment's sender knows its nullifier and can recognize its first spend. The wallet therefore claims it into an ordinary note, after a random wait, before using it for a withdrawal or trade. A direct payer sees the note it creates but lacks the key needed to recognize its spend[^transfer-delivery]. Which address a recorded message was sent to rests on ML-KEM-768 alone (Section 8).

A public hedge by an RFQ maker can suggest a trade's size or direction. The wallet scans all pool logs for account sync and values private shares locally. Submitting from a familiar Ethereum address gives observers a more direct link[^transfer-delivery] [^intents] [^rfq] [^rpc].

**What improves the anonymity set.** A spend's anonymity set consists of the earlier notes that could plausibly have funded it. A rare asset, a distinctive trade size or a withdrawal for exactly the proceeds of a recent fill can narrow that set considerably. More independent traders making similar trades, and more payments between deposit and withdrawal, leave more plausible histories. Studies of Zcash and of Ethereum mixers find that user behavior can make the effective anonymity set much smaller than it appears[^zcash-anonymity] [^mixers] [^deanonymizing]. SEAL lets users receive, trade, transfer and earn yield without leaving the pool, and charges no protocol fee for entering, leaving or moving funds within it. Because every transact proof has the same shape, payments, withdrawals and trade legs all draw on and add to one anonymity set, and fills add notes to the same tree that private payments use. The number of leaves in the shared tree alone cannot tell a user how many of them remain plausible to a particular observer[^anonymity-metric] [^crops] [^transfer-delivery] [^intents] [^rfq].

## 11. Screening and disclosure

SEAL accepts deposits without a protocol-level address check. The hosted frontend screens deposit funding addresses against a public dataset of labelled addresses, and refuses a listed address before review and again before the wallet signs. A self-hosted build defaults to screening off, and a relayer operator can opt into screening the sponsored deposits and deposit addresses it handles. These checks run in interfaces, so a deposit sent directly to the pool follows the usual path[^crops] [^deposit-screening].

Disclosure is the user's choice. A note's opening, its position, shares, precommitment and blinding, lets anyone recompute its commitment and find the deposit or transfer that created it, and a user can share the openings of the notes behind a withdrawal together with the public transactions. Whoever receives an opening learns that note's amount and that it belongs to the user, and cannot spend it. The wallet packages such a disclosure as an account statement: the openings of the chosen notes, and transact proofs over those notes in a tree that holds only them, bound to the statement's hash and already expired, so they can never settle. The proofs show that the account's spending key made the statement and give each note's nullifier, so a verifier reads from the chain which notes are spent and where[^spec].

## 12. Security

**Development and review.** The author designed the architecture and refined it during implementation with Claude models and Codex, which carried out much of the implementation. The review used these models in a red-team role. Structured checklists challenged assumptions about who could spend, what a callback could change and whether positions remained backed. An agentic search then scanned the codebase for the failure patterns documented in the DeFiHackLabs incident archive[^incident-review], including token callbacks, access-control failures and discrepancies between the amount requested and the amount a token actually delivers. The repository records those checks and the regression tests they produced. Each Solidity verifier is checked against Plonky3's verifier through a Rust mirror on transcripts, intermediate values and mutated proofs. Plonky3's zero-knowledge mode has not been audited. Formal verification is ongoing (Section 9)[^security].

**Walk-away exit.** The command-line wallet rebuilds an account from its recovery words by reading every pool log from the deployment block, claims received payments, consolidates each position down to two notes and withdraws them to an address of the user's choice, paying gas from the user's own Ethereum key. Its test suite runs this against a fresh local deployment of the pool, its verifiers and adapters. The words alone do not recover payments that other users sent, notes paid to precommitments the user handed out, such as RFQ proceeds, or notes reserved by an open order or a live RFQ leg, so users keep the encrypted account file as well[^crops].

**Immutability and migration.** Cryptographic agility usually comes from making a system upgradeable, so that a weak component can be replaced in place. On Ethereum that power typically sits with a key holder or a token vote, which could also censor users or seize funds, and the replacement itself must be trusted. SEAL instead fixes its verifiers, has no pause switch and treats migration as its upgrade path. If a circuit, a verifier or an assumption proved weaker than claimed, users would withdraw and a new pool would be deployed, as the Ethereum Foundation advised Tornado Cash users after the BN254 warning[^curve-warning]. The pool's token balances bound the loss, since a forged proof can drain what a position holds but cannot create tokens outside it. Zcash showed the cost of the other kind of failure. In May 2026 a flaw found in the Orchard circuit, present since 2022, could have allowed unlimited undetectable counterfeiting, and Zcash deployed an emergency fix, restricted Orchard to withdrawals and moved funds through a turnstile into a new, formally verified pool, Ironwood, in July 2026[^orchard]. A flaw of that kind is a bug in a circuit rather than a broken assumption, and formal verification is the defense against it. SEAL therefore aims to formally verify all six of its security goals: the integrity goals in its Lean model of the pool, and unlinkability through the zero knowledge of its proofs. Until then, review, testing and the proofs completed so far (Section 9) are the main defenses, and a confirmed flaw would lead to a migration[^crops] [^security].

**Asset listing and the manager.** The pool manager is a Safe, which had a 4-of-6 threshold at block 26,255,939 and whose owners can change it by quorum. The manager lists new positions, and a listed position can never be removed, so a note's position never stops being spendable or withdrawable. It sets the fill fee up to its 25-basis-point cap and receives it, but it cannot move user funds, pause anything, change the contracts or alter exits, which follow only the proofs and position rules described above. The pool sets no deposit cap[^crops] [^multisig].

**Positions, lenders and token issuers.** Each position accounts for its own asset and shares. An issuer restriction can block transfers of the issuer's token from the pool while other positions continue operating. USDC and USDT both give their issuers powers over token transfers. In 2022 Circle reported blocking Tornado Cash addresses. USDC checks the sender, recipient and caller of every transfer against Circle's blocklist, so a valid SEAL proof cannot stop Circle from freezing USDC held in an idle position[^blocklisting].

The pool holds aTokens for an Aave position, which represent its claim on the reserve. On a withdrawal the pool redeems them into its own address and then transfers the underlying to the recipient, so every payout of a token, from its idle or its Aave position, is a transfer from the pool. A blocklist entry on the pool's address would therefore stop withdrawals of that token from both positions, while other tokens' positions keep operating. Circle could also stop a withdrawal by blocklisting the aUSDC contract for that reserve, pausing USDC transfers, or blocklisting the recipient[^earn] [^blocklisting].

Aave introduces separate dependencies. A reserve pause, a liquidity shortage or a loss on the reserve can prevent redemption of the expected amount, and Aave's governance can change its risk parameters. Either still depends on the underlying token's transfer rules[^earn] [^aave].

## 13. Conclusion

SEAL brings Zcash-style shielded notes to Ethereum L1 and builds private trading on top of them. The holder of a shielded note can negotiate a private quote that settles atomically inside the pool, publish a zkIntent that any solver can fill against public liquidity, or earn Aave yield. Adherence to CROPS is a spectrum, and SEAL plans to move further along it through independent relayers and broader verification coverage[^crops].

Fills against public liquidity, conversions and contract calls are visible onchain, and timing or a distinctive amount can still link activity. SEAL's proofs, pool and verifiers use no elliptic curves or pairings and no trusted setup, and their soundness and zero knowledge rest on hash functions, so the December 2026 warning on BN254 that applies to Tornado Cash, RAILGUN and Privacy Pools does not apply to SEAL. X-Wing protects payment memos and relay submissions under the assumptions above. The pool stores no note ciphertext. The parties who receive an action or quote learn its contents. The price of hash-based proofs on Ethereum is gas. With the proposed verifiers under Osaka rules, a direct withdrawal used 4.44 million gas and a batch of eight payments averaged 2.06 million gas per payment. Token issuers and Aave can restrict withdrawals even when a spend satisfies the circuit, so a user's ability to exit depends on the position and its underlying asset as well as the pool.

## Appendix A. Full gas measurements

Table A1 lists the reference measurements, including variants by submitter and the batch routes. The selection in Table 5 is drawn from it.

| Action | Gas used | Calldata (B) | Median fee | At 1 gwei |
| ------ | -------: | -----------: | ---------: | --------: |
| Deposit ETH · idle | 120,868 | 164 | $0.03 | $0.20 |
| Commit a root (the relayer's keeper) | 1,028,479 | 4 | $0.29 | $1.72 |
| Claim a payment · one note, relayed, fee note | 4,421,045 | 82,180 | $1.24 | $7.39 |
| Private payment · two notes, relayed, fee note | 4,558,173 | 81,796 | $1.28 | $7.61 |
| Withdraw ETH · two notes, relayed, public fee | 4,491,603 | 80,452 | $1.26 | $7.50 |
| Merge 8 notes into one | 4,569,784 | 87,556 | $1.28 | $7.63 |
| Merge notes through a relayer · its fee transact and the merge | 9,009,116 | 167,624 | $2.53 | $15.05 |
| Deposit ETH · idle † | 120,868 | 164 | $0.03 | $0.20 |
| Deposit an ERC-20 · idle † | 134,987 | 164 | $0.04 | $0.23 |
| Deposit an ERC-20 · Aave † | 204,162 | 164 | $0.06 | $0.34 |
| Sponsored deposit with a permit · relayed † | 409,265 | 708 | $0.12 | $0.68 |
| Deposit-address sweep · deploys the address † | 278,988 | 228 | $0.08 | $0.47 |
| Private payment · self-submitted † | 4,411,764 | 81,796 | $1.24 | $7.37 |
| Private payment · relayed, fee note † | 4,516,772 | 81,412 | $1.27 | $7.55 |
| Claim a reclaimable payment † | 4,474,774 | 81,796 | $1.26 | $7.48 |
| Refund a reclaimable payment after seven days † | 4,412,675 | 80,484 | $1.24 | $7.37 |
| Withdraw an ERC-20 · idle, relayed † | 4,532,737 | 81,316 | $1.27 | $7.57 |
| Withdraw ETH · idle, relayed † | 4,461,699 | 80,452 | $1.25 | $7.45 |
| Withdraw from Aave with yield † | 4,654,664 | 81,412 | $1.31 | $7.78 |
| Intent fill with a 10 bps fill fee † | 4,699,755 | 82,116 | $1.32 | $7.85 |
| Intent fill · two open orders, two proofs † | 9,353,076 | 164,292 | $2.63 | $15.62 |
| RFQ trade · both legs † | 8,916,508 | 162,820 | $2.51 | $14.90 |
| Merge 3 notes and 5 dummies · third-party submitter † | 4,542,053 | 86,404 | $1.28 | $7.59 |
| Contract call · output redeposited † | 4,840,279 | 80,612 | $1.36 | $8.09 |
| Verify only · transfer fixture † | 4,247,872 | 81,764 | $1.19 | $7.10 |
| Batch of 1 ETH withdrawal · four transactions ‡ | 15,499,372 | 201,168 | $4.36 | $25.89 |
| Batch of 2 ETH withdrawals · four transactions ‡ | 15,810,942 | 201,520 | $4.44 | $26.41 |
| Batch of 4 ETH withdrawals · four transactions ‡ | 16,269,321 | 200,592 | $4.57 | $27.18 |
| Batch of 8 ETH withdrawals · four transactions ‡ | 17,260,801 | 200,720 | $4.85 | $28.83 |
| Batch of 16 ETH withdrawals · four transactions ‡ | 19,608,000 | 210,064 | $5.51 | $32.76 |

_Table A1. Gas, calldata and fees for each reference transaction. The fee uses the median base fee (0.148 gwei) and median tip (0.020 gwei) of Ethereum mainnet over the 30 days to 11 December 2026, with ETH at its 30-day median of $1,670.55. The last column shows the fee at 1 gwei and the same ETH price. Unmarked rows were measured on 11 December 2026 on a local fork of Ethereum mainnet, with transactions sent by the reference relayer. Rows marked † come from full end-to-end runs on a local chain and vary by about 1% from run to run. Rows marked ‡ are batch settlements measured on 11 December 2026 on a local chain: their totals include the two transactions that authenticate the root proof's Merkle paths and the one that certifies it. All rows use Ethereum's current (Osaka) rules. Gas also varies with the token and the pool's state. The raw measurements are in the SEAL repository._

[^zkintent]: An intent states a desired outcome and its constraints, such as the tokens, a price limit and a deadline, and leaves third-party solvers to construct the transactions that satisfy it. An ordinary transaction instead names the exact contracts, inputs and route, and its signer bears the execution, slippage and MEV risk directly. A zkIntent is authorized by a zero-knowledge proof rather than a signature, so it need not reveal who authorized it, and the proof itself reveals no link between the order and the trader's funding wallet (Section 4).

[^curve-warning]: [Drake and Sanso, A security warning about the BN254 curve, Ethereum Foundation Blog, December 6, 2026](https://blog.ethereum.org/2026/12/06/bn254-security-warning)

[^curve-reactions]: [Drake, post on X, December 2026](https://x.com/drakefjustin/status/2129579814008893844), [Buterin, posts on X, December 2026 (\url{https://x.com/vitalikbuterin/status/2129619575419617493} and \url{https://x.com/VitalikButerin/status/2130159061694119978}) and The Register, Ethereum Foundation flags BN254 as insecure and urges Tornado Cash withdrawals, December 7, 2026](https://www.theregister.com/security/2026/12/07/ethereum-foundation-flags-bn254-as-insecure-and-urges-tornado-cash-withdrawals/5314941)

[^bybit]: [FBI, North Korea Responsible for $1.5 Billion Bybit Hack, PSA I-022625-PSA, February 26, 2025](https://www.ic3.gov/PSA/2025/PSA250226)

[^binance]: [Elliptic, The largest theft in history: North Korea likely behind the $6.4 billion Binance hack, October 30, 2026](https://www.elliptic.co/insights/binance-largest-hack-in-history/) and [CNBC, Binance resumes withdrawals following $6.3 billion hack, October 31, 2026](https://www.cnbc.com/2026/10/31/binance-hack-asset-coverage-withdrawals.html)

[^exchange-custody]: [Coinbase, IP geofencing](https://www.coinbase.com/blog/using-crypto-tech-to-promote-sanctions-compliance), [Coinbase, access from prohibited regions](https://help.coinbase.com/en/coinbase/managing-my-account/other/prohibited-regions) and [SEAL, backup and recovery](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/guides/RECOVERY.md).

[^crops]: [Ethereum Foundation mandate](https://ethereum.org/foundation/mandate/)[with SEAL's CROPS commitments](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/guides/CROPS.md)

[^zcash]: [Zcash Protocol Specification](https://zips.z.cash/protocol/protocol.pdf)

[^privacy-pools]: [0xbow, Deposits and approval times](https://docs.privacypools.com/operations/deposit), [ASP attestation](https://docs.privacypools.com/concepts/asp-attestation), [governance roles](https://docs.privacypools.com/protocol/contracts/access-control), [ragequit](https://docs.privacypools.com/operations/ragequit) and [Buterin et al., Blockchain Privacy and Regulatory Compliance: Towards a Practical Equilibrium](https://doi.org/10.1016/j.bcra.2023.100176)

[^groth]: [Groth, On the Size of Pairing-based Non-interactive Arguments, EUROCRYPT 2016](https://eprint.iacr.org/2016/260)

[^railgun]: [RAILGUN, Fees](https://docs.railgun.org/wiki/learn/railgun-fees), [RAILGUN, Trusted setup ceremony](https://docs.railgun.org/wiki/learn/privacy-system/trusted-setup-ceremony), [ETHBEAT (formerly L2BEAT), RAILGUN proof system](https://ethbeat.org/zk-catalog/railgun), [RAILGUN, Private Proofs of Innocence](https://docs.railgun.org/wiki/assurance/private-proofs-of-innocence), [contract deployment and upgradeable proxy](https://docs.railgun.org/developer-guide/engine-1/getting-started-with-the-contracts), [decentralized governance](https://docs.railgun.org/wiki/rail-token/protocol-governance), [voting contract](https://github.com/Railgun-Privacy/contract/blob/main/contracts/governance/Voting.sol) and [ETHBEAT, RAILGUN](https://ethbeat.org/privacy/projects/railgun)

[^tornado-tvl]: [DefiLlama, Tornado Cash](https://defillama.com/protocol/tornado-cash), accessed December 2026

[^tornado]: [Pertsev, Semenov and Storm, Tornado Cash Privacy Solution, version 1.4, 2019](https://berkeley-defi.github.io/assets/material/Tornado%20Cash%20Whitepaper.pdf)

[^aztec]: [The Block, Aztec Tierra V6 upgrade, November 3, 2026](https://theblock.co/news/defi/2026-11-03-ethereum-l2-aztec-tierra-v6-upgrade-private-apps-432399), [The Defiant, Aztec reaches L2BEAT Stage 2, June 22, 2026](https://thedefiant.io/news/blockchains/aztec-l2beat-stage-2-governance-revokes-rollup-contract-ownership) and [ETHBEAT, Aztec Network](https://ethbeat.org/layer2s/projects/aztecnetwork)

[^aztec-pq]: [Aztec, Post-Quantum Aztec, October 15, 2026](https://aztec.network/blog/post-quantum-aztec)

[^aztec-oxide]: [Buterin, post on X on Aztec, December 7, 2026](https://x.com/VitalikButerin/status/2129827340578640150) and [crypto.news, Vitalik Buterin backs Aztec's security model after Ethereum's BN254 warning, December 7, 2026](https://crypto.news/vitalik-buterin-backs-aztecs-security-model-after-ethereums-bn254-warning/)

[^copy-trading]: [Cao, Du, Yang and Zhang, Copycat Skills and Disclosure Costs: Evidence from Peer Companies' Digital Footprints, Journal of Accounting Research 59(4), 2021](https://scholarsphere.psu.edu/resources/34dd3cf1-96b2-4432-80b8-adc85591567f)

[^prior-systems]: [RAILGUN, Cross-contract calls](https://docs.railgun.org/developer-guide/wallet/transactions/cross-contract-calls), [Renegade, MPC and zero-knowledge proofs](https://docs.renegade.fi/concepts/mpc-zkp), [UniswapX overview](https://developers.uniswap.org/docs/liquidity/uniswapx/overview), [Hinkal](https://ethsystems.org/vendors/hinkal/), [its swaps](https://hinkal-team.gitbook.io/hinkal/protocol/transactions/swaps) and [its screening policy](https://hinkal.io/compliance), [Panther Protocol on Base](https://blog.pantherprotocol.io/panther-brings-programmable-privacy-to-base/) and [its zTrade concept](https://docs.pantherprotocol.io/docs/panther-core/panther-core/ztrade-otc-trading), [Privacy Pools v2 reshielding](https://docs.privacypools.com/operations/reshield), [Penumbra batch-swaps specification](https://protocol.penumbra.zone/main/dex/swap.html) and [swap action source](https://github.com/penumbra-zone/penumbra/blob/main/crates/core/component/dex/src/swap/action.rs)

[^ethglobal]: [Lee, Tornado Cash 2.0, ETHGlobal Bangkok 2024](https://ethglobal.com/showcase/tornado-cash-2-0-2k6pj)

[^zerocash]: [Ben-Sasson et al., Zerocash, IEEE S&P 2014](https://eprint.iacr.org/2014/349)

[^spec]: [SEAL, SealPool specification](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/hash-based/SPEC.md)

[^poseidon]: [Grassi et al., Poseidon, USENIX Security 2021](https://eprint.iacr.org/2019/458)

[^plonky]: [Polygon Zero and contributors, Plonky3, version 0.9.0-rc.2](https://github.com/Plonky3/Plonky3)

[^stark]: [Ben-Sasson, Bentov, Horesh and Riabzev, Scalable, transparent, and post-quantum secure computational integrity](https://eprint.iacr.org/2018/046)

[^fri]: [Ben-Sasson, Bentov, Horesh and Riabzev, Fast Reed–Solomon Interactive Oracle Proofs of Proximity, ICALP 2018](https://eccc.weizmann.ac.il/report/2017/134/)

[^deep]: [Ben-Sasson, Goldberg, Kopparty and Saraf, DEEP-FRI: Sampling outside the box improves soundness](https://eprint.iacr.org/2019/336)

[^bcs]: [Ben-Sasson, Chiesa and Spooner, Interactive Oracle Proofs, TCC 2016-B](https://eprint.iacr.org/2016/116)

[^recursion]: [Plonky3-recursion](https://github.com/Plonky3/Plonky3-recursion)

[^repository]: [SEAL source repository](https://github.com/Polylog-Labs/seal-mono-repo/tree/v0.3.0-rc.0)

[^plonky-lookups]: [Plonky3, batch-stark with a hiding PCS is not zero knowledge: per-AIR LogUp terminals are sent unmasked, issue 2590](https://github.com/Plonky3/Plonky3/issues/2590)

[^soundness]: [SEAL, Proof soundness](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/hash-based/SOUNDNESS.md)

[^beyond-johnson]: [Dao, Kominers and Thaler, Reed–Solomon codes beyond Johnson](https://eprint.iacr.org/2026/2056)

[^arklib]: [ArkLib, `ReedSolomon.exists_johnson_curve_exactPowerAgreement_closed` and `Fri.Spec.rbr_soundness`](https://github.com/Verified-zkEVM/ArkLib)

[^proximity-gaps]: [Ben-Sasson, Carmon, Haböck, Kopparty and Saraf, On proximity gaps for Reed–Solomon codes](https://eprint.iacr.org/2025/2055)

[^gaps-conjectures]: [Crites and Stewart, On Reed–Solomon Proximity Gaps Conjectures](https://eprint.iacr.org/2025/2046)

[^capacity-failure]: [Krachun, Kazanin and Haböck, Failure of proximity gaps close to capacity](https://eprint.iacr.org/2026/782)

[^fs-fri]: [Block, Garreta, Katz, Thaler, Tiwari and Zając, Fiat–Shamir Security of FRI and Related SNARKs](https://eprint.iacr.org/2023/1071)

[^stark-signatures]: [Atapoor, Delpech de Saint Guilhem and Al Kindi, STARK-Based Signatures from the RPO Permutation](https://eprint.iacr.org/2024/1553)

[^ethstark]: [StarkWare, ethSTARK Documentation, version 1.2](https://eprint.iacr.org/2021/582)

[^cms]: [Chiesa, Manohar and Spooner, Succinct Arguments in the Quantum Random Oracle Model, TCC 2019](https://eprint.iacr.org/2019/834)

[^fri-rbr]: [Garreta, Mohnblatt and Wagner, A simplified round-by-round soundness proof of FRI](https://eprint.iacr.org/2025/1993)

[^fv]: [SEAL, A Lean model of SealPool](https://github.com/Polylog-Labs/seal-mono-repo/tree/v0.3.0-rc.0/formal-verification/hash-based)

[^zk-starks]: [Haböck and Al Kindi, A note on adding zero-knowledge to STARKs](https://eprint.iacr.org/2024/1037)

[^zk-analysis]: [SEAL, Zero knowledge](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/hash-based/ZK.md)

[^logup]: [Haböck, Multivariate lookups based on logarithmic derivatives](https://eprint.iacr.org/2022/1530)

[^transfer-delivery]: [SEAL, Transfer delivery](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/protocol/TRANSFER_DELIVERY.md) and [SealPool specification, memos](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/hash-based/SPEC.md)

[^create-two]: [EIP-1014, CREATE2](https://eips.ethereum.org/EIPS/eip-1014)

[^deposit-address]: [SEAL, Deposit](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/guides/DEPOSIT.md)

[^keys]: [SEAL, Keys and recovery hints](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/protocol/KEYS.md) and [backup and recovery](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/guides/RECOVERY.md)

[^relayer]: [SEAL, Intent service](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/operations/RELAYER.md) and [its batch route](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/intent-service-rs/README.md#batch-route)

[^intents]: [SEAL, ZK intents](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/protocol/ZK_INTENTS.md) and [Fees & costs](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/guides/FEES.md)

[^rfq]: [SEAL, Private RFQ](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/protocol/RFQ.md)

[^maker]: [SEAL, Run a maker](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/guides/MAKER.md)

[^last-look]: [Cartea, Jaimungal and Walton, Foreign Exchange Markets with Last Look](https://arxiv.org/abs/1806.04460)

[^black-scholes]: [Black and Scholes, The Pricing of Options and Corporate Liabilities, 1973](https://doi.org/10.1086/260062)

[^hawk]: [Kosba et al., Hawk, IEEE S&P 2016](https://eprint.iacr.org/2015/675)

[^zexe]: [Bowe et al., Zexe, IEEE S&P 2020](https://eprint.iacr.org/2018/962)

[^miden]: [Gackstatter et al., Private Accounts Without O(N) Work Through a Hybrid State Model](https://eprint.iacr.org/2026/2709)

[^miden-threshold]: [Bankless, Miden opens its invite-only partner mainnet, privacy guardrails included, October 26, 2026](https://www.bankless.com/read/news/miden-opens-its-invite-only-partner-mainnet-privacy-guardrails-included) and [Miden node, Add threshold encryption for stored private transaction data, issue 2374](https://github.com/0xMiden/node/issues/2374)

[^fee-policy]: [SEAL, Protocol fee policy](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/protocol/FEE_POLICY.md)

[^earn]: [SEAL, Earn](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/guides/EARN.md) and [Protocol fee policy](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/protocol/FEE_POLICY.md)

[^aave]: [Aave, Health factor and liquidations](https://aave.com/help/borrowing/liquidations)

[^verifier-gas]: SEAL, [Direct and recursive verifier gas comparison](https://github.com/Polylog-Labs/seal-mono-repo/pull/142)

[^gas-cap]: [EIP-7825, Transaction Gas Limit Cap](https://eips.ethereum.org/EIPS/eip-7825)

[^mempool-aggregation]: [Buterin and Coratger, EIP-8288, In-mempool signature and proof aggregation, draft](https://eips.ethereum.org/EIPS/eip-8288) and [leanPCS](https://github.com/leanEthereum/leanPCS)

[^vitalik-pq]: [Buterin, post on X on quantum-safe privacy, December 2026](https://x.com/VitalikButerin/status/2128766956413259954)

[^hndl]: [NIST IR 8547, Transition to Post-Quantum Cryptography Standards](https://csrc.nist.gov/pubs/ir/8547/ipd)

[^nsa-pqc]: [NSA, NSA Advises Immediate Transition to Post-Quantum Cryptography to Protect National Security Systems, December 2026](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/) and [Immediate Actions to Push Toward Post-Quantum, PP-26-4956](https://media.defense.gov/2026/Dec/01/2004039413/-1/-1/0/CSA_Immediate_Actions_Push_Toward_PQC.PDF)

[^anthropic-lattices]: [Anthropic, lattice cryptanalysis papers and Lean proofs](https://github.com/anthropics/formal-math/tree/main/lattices) and [Cryptography Incident Review Group, Statement 1, November 30, 2026](https://cirg.org/statements/1/)

[^drake]: [Drake, post on X, December 3, 2026](https://x.com/drakefjustin/status/2128545577956782355) and [The Block's report on it, December 3, 2026](https://www.theblock.co/news/ecosystems/2026-12-03-solana-ethereum-major-blockchains-advance-post-quantum-roadmaps-fresh-cryptography-scares-449707)

[^shor]: [Shor, Polynomial-Time Algorithms for Prime Factorization and Discrete Logarithms on a Quantum Computer](https://arxiv.org/abs/quant-ph/9508027)

[^xwing]: [Connolly, Schwabe and Westerbaan, X-Wing: general-purpose hybrid post-quantum KEM, draft-connolly-cfrg-xwing-kem-11](https://datatracker.ietf.org/doc/html/draft-connolly-cfrg-xwing-kem-11)

[^xwing-anonymity]: [Bao and Pan, Anonymity of X-Wing and its Variants, Cryptology ePrint Archive, 2026/396](https://opencryptology.org/2026/396)

[^ml-kem]: [NIST FIPS 203, Module-Lattice-Based Key-Encapsulation Mechanism Standard](https://csrc.nist.gov/pubs/fips/203/final)

[^curve]: [RFC 7748, Elliptic Curves for Security](https://www.rfc-editor.org/rfc/rfc7748)

[^cryptography]: [SEAL, Cryptographic assumptions](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/protocol/CRYPTOGRAPHY.md) and [SealPool specification, memos](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/hash-based/SPEC.md)

[^tornado-quantum]: [Pierre, keewoolee and donnoh, A quantum adversary shrinks Tornado Cash anonymity set by 7x, Ethereum Research, December 3, 2026](https://ethresear.ch/t/a-quantum-adversary-shrinks-tornado-cash-anonymity-set-by-7x/26329)

[^railgun-ciphertext]: [RAILGUN contracts, `CommitmentCiphertext` and `ShieldCiphertext`](https://github.com/Railgun-Privacy/contract/blob/main/contracts/logic/Globals.sol), [RAILGUN engine key agreement](https://github.com/Railgun-Community/engine/blob/main/src/utils/keys-utils.ts), [RAILGUN engine note encryption](https://github.com/Railgun-Community/engine/blob/main/src/note/transact-note.ts) and [RAILGUN, Wallets and keys](https://docs.railgun.org/wiki/learn/wallets-and-keys)

[^privacy-pools-notes]: [0xbow, Privacy Pools v1 and v2](https://docs.privacypools.com/introduction/v1-vs-v2), [Deposits](https://docs.privacypools.com/operations/deposit), [Discoverable and out-of-band notes](https://docs.privacypools.com/concepts/discoverable-vs-oob), [Keys](https://docs.privacypools.com/concepts/keys), [Deployments](https://docs.privacypools.com/deployments), [Privacy Pools v2 `Note` event](https://github.com/0xbow-io/privacy-pools-v2-monorepo/blob/main/packages/contracts/src/interfaces/IPoolVault.sol) and [Privacy Pools v1 SDK](https://github.com/0xbow-io/privacy-pools-core)

[^rpc]: [SEAL, what your RPC sees](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/guides/PRIVACY.md#what-your-rpc-sees)

[^zcash-anonymity]: [Kappos et al., An Empirical Analysis of Anonymity in Zcash, USENIX Security 2018](https://arxiv.org/abs/1805.03180)

[^mixers]: [Wang et al., On How Zero-Knowledge Proof Blockchain Mixers Improve, and Worsen User Privacy, WWW 2023](https://eprint.iacr.org/2023/341)

[^deanonymizing]: [Béres et al., Blockchain is Watching You](https://arxiv.org/abs/2005.14051)

[^anonymity-metric]: [Serjantov and Danezis, Towards an Information Theoretic Metric for Anonymity, PET 2002](https://doi.org/10.1007/3-540-36467-6_4)

[^deposit-screening]: [SEAL, Deposit address screening](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/guides/DEPOSIT.md)

[^incident-review]: [DeFiHackLabs incident archive](https://github.com/SunWeb3Sec/DeFiHackLabs)

[^security]: [SEAL security model](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/security/SECURITY.md)

[^orchard]: [Wilcox, McGee and Hornby, The Orchard Counterfeiting Vulnerability and Next Steps, Zcash Community Forum, 2026](https://forum.zcashcommunity.com/t/the-orchard-counterfeiting-vulnerability-and-next-steps/56015) and [The Block, Zcash activates Ironwood upgrade, launching new shielded pool after Orchard vulnerability, July 28, 2026](https://www.theblock.co/news/ecosystems/2026-07-28-zcash-ironwood-upgrade-launching-new-shielded-pool-after-orchard-vulnerability-409934)

[^multisig]: [SEAL, Pool manager multisig](https://github.com/Polylog-Labs/seal-mono-repo/blob/v0.3.0-rc.0/docs/operations/MULTISIGS.md)

[^blocklisting]: [Circle on Tornado Cash](https://www.circle.com/blog/the-responsibility-of-trust), [USDC blocklisting](https://www.circle.com/legal/usdc-terms), [USDC token design](https://github.com/circlefin/stablecoin-evm/blob/master/doc/tokendesign.md?plain=1) and [Tether's Ethereum token contract](https://github.com/tetherto/TetherToken/blob/master/contracts/TetherToken.sol)
