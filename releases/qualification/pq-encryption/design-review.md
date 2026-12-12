# Hybrid encryption: literature and threat-model review

For the current hash-based wallet, memo format and hosted RFQ service, see the [release review](release-review.md). The design notes below describe the earlier proposal.

Input for the format spec. It covers X-Wing (X25519 + ML-KEM-768) for note envelopes, RFQ messages and relay submissions. It does not review the final spec text. Code references are to the base commit `a899d137`.

Each finding is marked **Proven** (a published theorem, with its model), **Reasoning** (our argument or a fact read from the code, with no published proof) or **Unknown**.

## Verdict

X-Wing is a reasonable choice for confidentiality. Four points change the plan or need the owner's decision:

1. **The old viewing secret must not become the X-Wing seed.** The published X25519 key determines it up to 32 candidates once discrete logs fall (requirement 1).
2. **X-Wing is not a hedge for anonymity.** If ML-KEM alone fails, even to a classical attacker, envelopes to known addresses become linkable. Today's ciphertexts do not have that weakness (requirement 2).
3. **The current docs overstate the refund envelope.** Its key comes from the same viewing secret, so it does rest on a discrete log for any published viewing key (requirement 3).
4. **The rejection of ML-KEM-1024 needs a fresh reason.** The cryptographers' statement on the lattice result recommends the highest level an application can support, and X-Wing fixes ML-KEM-768 (requirement 4).

## Requirements, by severity

**Critical**

1. Use new, domain-separated KEM seeds everywhere: accounts, receive addresses, payment links, RFQ reply keys, relayers and makers. No existing secret that was ever used as an X25519 scalar may be a seed or the sole input from which a new seed is derived. For accounts and receive addresses, derive from the root with a new label, not from the old `vk`. Relayers and makers generate new secrets; `SEAL_SUBMISSION_PRIVATE_KEY`, `SEAL_FEE_VIEWING_PRIVATE_KEY` and the maker encryption key must not carry over. (Q5)
2. State in SPEC and SECURITY: content is hybrid, recipient anonymity rests on ML-KEM-768. The owner accepts this explicitly or chooses a studied sequential combiner such as OEINC. Do not improvise masking of the ML-KEM ciphertext. (Q1)

**High**

3. Derive the KEM seed and refund root from one new parent by separate labels, and never use the parent as either. Correct the refund claims in SPEC 21.6, KEYS, CRYPTOGRAPHY and `multiAssetPayload.ts`. (Q5)
4. Record the ML-KEM-1024 decision with its sizes and the reason, and version the suite in addresses, envelopes, RFQ messages, relay submissions and the mailbox id so that a second KEM can replace it. Unknown versions are rejected. (Q8)
5. Validate every encapsulation key where it is parsed: exact length, the FIPS 203 modulus check, and a low-order X25519 check. The places are addresses, links, fee and submission keys in quotes and `/relay/info`, maker listings, RFQ reply keys and peer relayers. Reject before any proof or payment starts. TypeScript and Rust give the same answer on shared vectors, including all-zero and other low-order `pk_X`. (Q6)
6. Decapsulation success means nothing. A message counts only after AEAD open, strict parsing, role and range checks, and (for notes) the recomputed commitment equals the on-chain or proof value. Never use a tag match alone. Pin one behaviour for an all-zero X25519 secret on decapsulation: an ordinary non-match, in both languages. (Q3)
7. Hash the receiver's full encapsulation key and the whole KEM ciphertext into the KDF, with fixed lengths and a purpose label (envelope, RFQ, relay). Keep the payment address out. (Q4)
8. The EIP-712 `Listing.encryptionKey` becomes `bytes`, so the signature covers all 1,216 bytes. The mailbox id is a domain-separated hash of the full key, never a prefix. (Q6)
9. `seal_deterministic` needs 64 bytes of derived encapsulation randomness, from a secret key and a label that cover the message, AAD, recipient key and purpose. Keep it out of every ordinary sender. Encapsulation randomness is never reused across recipients. (Q7)

**Medium**

10. Drop the 2-byte view tag (1,470-byte envelope), or replace it with a 32-byte key commitment (1,502 bytes, see Q2). Keeping a 2-byte tag (1,472 bytes) saves no decapsulation. If a tag stays, derive it from the hybrid secret with its own label. (Q2, Q3)
11. One size for recipient, direct and fee envelopes. Refund stays at 384 bytes or uses a real encapsulation: random bytes in the KEM field are distinguishable. (Q7)
12. Re-fit the relay plaintext classes, RFQ buckets, 65,536-byte RFQ envelope limit, 131,072-byte body limits and archive batch limits with the new field sizes, in both languages. Check that no message type can move between buckets by role or amount. (Q7)
13. Remove `/archive/headers`, so that the feed is the only read path and no client chooses envelopes by header. (Q7)
14. Give `maker_receive_salt` its own secret instead of the maker's X25519 private key. Store 32-byte seeds only; never store or send expanded decapsulation keys. (Q5)
15. Add vectors for wrong key, wrong ciphertext, implicit rejection, non-canonical `pk_M`, low-order `pk_X` and `ct_X`, and truncation. State X-Wing's draft revision. (Q3, Q6)
16. Adopt the trigger and response list in Q8 as an operating rule with a named owner.

**Low**

17. State in SPEC 21.7 exactly what disclosing a viewing secret opens (old and new roots, refunds, receive addresses).
18. State the limits of the claim for never-seen addresses (Q4) and do not extend it to relayer, maker or submission keys.
19. `runtime/treasury.rs` values recorded fee notes without re-checking the commitment. The admission paths do check it; add the check or a comment.

## Q1. Recipient anonymity

| Situation | Content | Recipient anonymity against someone holding candidate addresses |
| --- | --- | --- |
| Today's attackers, X-Wing | Sealed | ANO-CCA in the classical random-oracle model |
| X25519 broken (quantum) | Sealed by ML-KEM, with X-Wing IND-CCA in the standard model | Passive: holds by the argument below. ANO-CCA with a decapsulation oracle: open |
| ML-KEM broken | Sealed by X25519 against a classical attacker | Lost. Only loss of IND alone, with weak anonymity intact, is covered by Corollary 2 |
| Both broken | Open for known addresses | Lost for known addresses (Q4 covers unseen ones) |

**Proven (ePrint 2026/396).** Classical ROM throughout. X-Wing is ANO-CCA if ML-KEM-768 is IND-CCA, WCPR-CCA and weakly anonymous (Corollary 1, with no X25519 assumption). If ML-KEM loses IND-CCA, strong CDH on X25519, C2PRI and ML-KEM weak anonymity (wANO-PCA) still give it, with a loose reduction (Corollary 2). Its ML-KEM results use the FIPS 203 structure. Remark 1 says parallel concatenation needs both components to be weakly anonymous: one leaking ciphertext breaks anonymity. QROM security is left open. Keys are honestly generated.

**Proven (ePrint 2022/1696).** Round-3 Kyber is SPR-CCA, hence ANO-CCA, in the QROM under MLWE, loosely. A hybrid PKE with a suitable DEM is anonymous. There is no FIPS 203 theorem; its intermediate transform matches FIPS 203's shape.

**Proven (OEINC, ePrint 2025/408).** A nested combiner gives hybrid pseudorandomness and anonymity, if the outer component has statistically uniform ciphertexts (X25519 with an Elligator encoding and an ML-KEM encoding such as ML-Kemeleon). The paper names X-Wing as a parallel combiner that does not. It also costs new encodings and code; we did not evaluate an implementation.

**Reasoning.** For a passive quantum attacker, `ct_X` is independent of the key and ML-KEM supplies the rest. A lattice break that recovers the message under a candidate key allows re-encryption and an exact match test. Masking `ct_M` with a keystream from `ss_X` is unsafe: compressed ML-KEM ciphertexts are not uniform (about 9.4 bits of KL divergence), so a wrong-key unmasking is distinguishable to an attacker who breaks X25519. The same non-uniformity means the uniform-string simulator in 2022/1696's Lemma 6 sketch is wrong as stated; a key-independent compressed-uniform simulator restores the anonymity conclusion. That is our reading, not a published correction.

**Unknown.** ANO-CCA in the QROM for X-Wing; a multi-user bound for our number of addresses; a KEM-DEM composition theorem for X-Wing with ChaCha20-Poly1305; malicious keys.

## Q2. Non-committing AEAD and trial decryption

**Reasoning, today's X25519.** A payer knows the shared secret of every receiver for one ephemeral key, so it can build a Poly1305 ciphertext that opens under two honest keys, grinding about 2^16 for the tag. **X-Wing, honest keys.** The second key's shared secret comes from implicit rejection and is unknown to the payer, so this looks infeasible. It remains possible if the payer controls one of the keys. The X-Wing draft claims MAL-BIND-K-PK and K-CT but cites no proof.

- **Notes.** The recomputed commitment, which fixes the recipient key hash or precommitment, closes the monetary harm: two people cannot both claim one note.
- **Fees.** The question's premise is wrong. The relayer does check: precommitment in `fee_note`, then the recomputed commitment against proof word 8 in `domain/intent.rs`, `domain/rfq.rs` and `domain/collection.rs`, and again at export. Only treasury valuation skips it.
- **RFQ and relay.** One key is tried per mailbox, so there is no partition oracle. AAD binds kind, chain, pool and id; quotes and listings are EIP-712 signed; requests are not signed. No monetary check covers a message's content, so signed quotes and terms carry that weight.
- **Partition attack** on one account with many addresses needs an envelope that opens under two of them, and a visible reaction. A mined, valid payment is required to get a reaction, so it is costly. Requirement 6 removes the cheap oracles.

**Recommendation.** Key commitment is optional (SHOULD). The cheapest form: from the same HKDF PRK, expand a separate 32-byte commitment, compare it in constant time before AEAD, and use it in place of the view tag (net +30 bytes). A 16-byte tag gives only 64-bit collision security.

## Q3. Implicit rejection

**Proven/standardised.** ML-KEM decapsulation of a wrong ciphertext returns a pseudorandom key, not an error. Draft-11 adds no X25519 contributory check.

**Reasoning.** Every foreign envelope decapsulates "successfully", so a 2-byte tag matches foreign ones at 2^-16 and cannot skip the decapsulation it depends on. Decoders must not treat decapsulation, or a tag match, as a decision. Today's TypeScript envelope decoder catches X25519 low-order errors while Rust returns an error (`was_contributory`); X-Wing libraries may differ again, hence requirement 6's single behaviour. A tag match must not be visible in requests or timing; it is not sent to relayers today.

## Q4. KDF binding and never-seen addresses

**Reasoning.** X-Wing hashes `ss_M`, `ss_X`, `ct_X` and `pk_X`, not `pk_M` or `ct_M`. Hashing the full `ek` and `ct` into the KDF makes our commitment to them explicit and does not lean on the unproven MAL-BIND claims. A 2,336-byte salt is hashed by HMAC, which is fine because both parts are fixed length.

If both components break, an attacker who never saw the address lacks `pk_X` and the ML-KEM public matrix and vector, so content stays sealed in the random-oracle model. This has no published proof, and no bound is given for many envelopes to one unseen address.

It does not hold for: the payer or anyone who got the address; addresses posted, reused or leaked later (all earlier envelopes open retroactively); relayer fee keys, submission keys and maker listings, which are public; RFQ reply keys, which are sealed to a public maker key; or a compromised wallet.

## Q5. Seed and refund key separation

**Reasoning.** `pkView = X25519(vk)` uses the raw secret. A discrete log returns the clamped scalar, so `vk` is one of 32 values (5 bits are cleared or set). In a check over 20,000 random secrets, the scalar from a key was unique. From `vk` the attacker derives the refund key `F = HKDF(vk, "seal.refund", "seal.refund|key")` and opens refund envelopes. The statement that refund envelopes rest on no discrete log is true only for a `vk` whose public key was never published.

X-Wing itself is safe here: `sk_X` is a SHAKE256 output of the seed, so its discrete log does not reveal the seed. The danger is only old scalars becoming new seeds or parents of them (requirement 1), and one secret serving as both seed and HKDF input (requirement 3). Required labels: one parent per account, then distinct HKDF labels for KEM seed and refund root, with receive addresses, links, RFQ replies and relayer roles each under their own label. `maker_receive_salt` is a second use of a would-be seed.

## Q6. Malformed and low-order keys

**Proven/standardised.** Draft-11 requires the FIPS 203 encapsulation key check. It does not require a decapsulation-key check or an X25519 low-order check.

**Reasoning.** A non-canonical `pk_M` gives different keys to different libraries. A low-order `pk_X` makes `ss_X` predictable: the payment then rests on ML-KEM alone, so the victim is whoever is told to pay it. It is the key owner's own choice, but reject it so both implementations agree. A checksum detects typing errors, not substitution: nothing in an address proves that its KEM key and spend key belong to the same person. An attacker who replaces only the KEM key makes the payer send an unreadable but still on-chain payment. Signed quotes and listings do bind them.

## Q7. Linkability

**Reasoning** (from the code and the ethresear.ch thread on post-quantum stealth addresses):

- **Size.** One size per role class. `PaymentCreated` already marks roles on chain, so padding refunds buys little. A padded refund with random KEM bytes is distinguishable.
- **Randomness.** Weak or repeated encapsulation randomness links payments. `seal_deterministic` produces equal ciphertexts for equal inputs by design.
- **RFQ.** Keep reply keys fresh per request. Today one reply key and one request id go to up to three makers, so colluding makers link them. The mailbox stores kind, id and recipient key in plaintext, and anyone may poll any recipient key. This exists already. The request id is also `terms.nonce`, which enters the trade hash; we did not trace where that appears on chain.
- **Addresses.** A 1,216-byte key is a unique identifier. Forms with and without `pre` share it, as they share `spend` today.
- **Scanning.** Each envelope costs one decapsulation per address (up to 100) and more feed traffic (about 1,470 bytes, or 3 KB hex each). Neither time nor a match may change request patterns; the inbox refreshes on every arrival already, which is right.
- **Behaviour.** Withdrawal timing and amounts link more than ciphertexts do. The thread reports that about 39% of withdrawn stealth addresses are linkable without any key.

**Unknown.** Side channels of the chosen TypeScript and Rust KEM libraries. Scheme-id cohorts would split the anonymity set during any rollout, so all clients move together.

## Q8. The lattice picture

**Stated by CIRG's first statement (read in full).** A new quantum quasi-polynomial attack on module lattices over power-of-two cyclotomics, asymptotic in the ring degree n. Standards fix n = 256 and raise the rank instead. Its cost against ML-KEM-512 is put far above 2^1000 quantum operations. It claims no classical improvement and no improvement on unstructured lattices. Improvements are reasonable to expect. It recommends continuing the transition, the highest security level each application can support, hybrids on different foundations, agile design and more diverse standards.

**Proven (formal-math `lattices`, partly read).** Asymptotic search Module-LWE results, with moduli above a threshold in rank, noise and n; machine-checked statements need n of at least 2^29 or 2^30. The ratio regime and parameter families of ML-KEM are outside the hypotheses.

**Unknown.** Whether the method improves at n = 256. An open issue there reports a tightened rank exponent (8 to 4) in the time bound, whose author says standard parameters stay far outside the hypotheses; we did not verify it. A separate preprint claims a polynomial quantum attack on Module-LWE, including ML-KEM-1024 (arXiv 2605.17412, abstract only, not assessed). Dual-attack estimates were seen only in search summaries.

**Triggers.** Act on any one of these: freeze the rollout, tell the owner, and choose a replacement.

1. A checked classical or quantum attack below NIST category 3 cost for ML-KEM-768, or any concrete improvement at n = 256, k = 3, q = 3329.
2. A result removing the large-n threshold or the modulus-to-noise hypothesis.
3. A break of decision-MLWE or ML-KEM anonymity alone, even with confidentiality intact. It ends recipient anonymity.
4. A NIST, BSI, NCSC or CIRG advisory, or a parameter or X-Wing draft change.
5. A flaw in the ANO or binding proofs relied on above, or a formal-math result reaching these hypotheses.

**Watch, do not act:** unchecked preprints, including the one above, until two independent experts agree. **Prepared response:** an HQC second KEM and the ML-KEM-1024 option, behind the suite identifier.

## Sources read

| Source | Extent |
| --- | --- |
| ePrint 2026/396 (Bao, Pan) | Full text, Wayback copy; ePrint served 403 |
| ePrint 2022/1696 (Maram, Xagawa) | Essentially full, Wayback copy |
| X-Wing paper (CiC 1/1/21) | Security statements and Theorem 2; not every proof |
| draft-connolly-cfrg-xwing-kem-11 | Sections 4 to 6.1; not vectors or appendices |
| ePrint 2025/408 (OEINC) | Abstract, introduction and section 3 overview; proofs not read |
| CIRG statement 1 | Full |
| formal-math `lattices` papers 1 to 4 | Paper 1 in part; papers 2 to 4 abstracts only |
| formal-math issue on the rank exponent | Issue text only |
| ethresear.ch thread 26094 | Full |
| arXiv 2605.17412 | Abstract only |
| arXiv 2605.17404 and dual-attack estimates (ePrint 2026/2186, 2026/2166) | Search summaries only |
| FIPS 203 | Via the papers and the X-Wing draft; not read directly |
