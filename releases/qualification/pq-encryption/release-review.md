# Recipient privacy in the hash-based release

Reviewed on 12 December 2026 against [the memo format](../../../docs/hash-based/SPEC.md) and the implementations linked below. This updates the [design review](design-review.md), which predates the current pool and hosted maker. It covers passive observers with candidate public addresses, the services involved in delivery, and what the wallet checks when opening a message.

## What the literature supports

**Confidentiality.** SEAL uses the [X-Wing draft 11](https://datatracker.ietf.org/doc/html/draft-connolly-cfrg-xwing-kem-11) construction. Under its assumptions, including the hash and combiner requirements, either component can protect the shared secret. If X25519 falls to a quantum computer, confidentiality relies on ML-KEM-768. If the lattice assumption fails, X25519 can still protect message contents against a classical observer. Neither case covers a leaked viewing secret, compromised device or faulty randomness.

**Recipient anonymity.** A public address gives the observer both public keys. The two ciphertext components are visible separately. An observer who can associate either component with a known public key can link the address even without decrypting the message. Losing confidentiality of one component alone does not imply that its ciphertext identifies a recipient.

[Bao and Pan, sections 4 and A.3](https://opencryptology.org/2026/396.pdf) analyze the original X-Wing in the classical random-oracle model. Corollary 1 uses confidentiality, weak anonymity and weak chosen-preimage resistance for ML-KEM. Corollary 2 still needs weak anonymity and ciphertext second-preimage resistance for ML-KEM when the classical component supplies confidentiality. The ephemeral X25519 public key is sampled independently of the recipient. The paper leaves the quantum random-oracle case open. Its modified combiner in section 5 is a separate construction.

[Maram and Xagawa, figures 5 and 6 and section 5](https://opencryptology.org/2022/1696.pdf) analyze round-three Kyber in the quantum random-oracle model, with classical decapsulation queries. Their intermediate transform is relevant to ML-KEM. The final Kyber algorithm includes a ciphertext hash in shared-key derivation that [FIPS 203, Appendix C](https://csrc.nist.gov/pubs/fips/203/final) removed. Applying their hybrid encryption corollary would also require its strong pseudorandomness, smoothness, correctness and data-encryption assumptions for the actual construction. Neither paper establishes quantum anonymity for SEAL's complete envelope.

The [30 November CIRG assessment](https://cirg.org/statements/1/) and [1 December NCSC statement](https://www.ncsc.gov.uk/news/ncsc-statement-on-recent-post-quantum-cryptography-research) distinguish recent asymptotic progress from a practical break of standardized parameters. They address the lattice result. They do not assess SEAL. Revisit the release decision if a new assessment changes the concrete cost for ML-KEM-768 or its key privacy.

## What the implementation exposes

| Observer | Visible information and checks |
| --- | --- |
| Memo store or passive reader | Each [memo](../../../seal-pool/packages/sdk/src/stark/memo.ts) is 1,502 bytes. The role is inside the encrypted 321-byte plaintext. Roles 3, 5 and 6 cover ordinary openings, pending payments and direct payments. There is no public address tag or second refund envelope. Pending payments carry the refund public key and randomness inside the encrypted note. The on-chain hash identifies the exact memo, so a store can associate fetches with events. |
| Chain observer | Public inputs, timing, settlement method, deposits, payouts and recovery hints remain visible. The sender's recovery key and viewing secret have separate derivation labels. Matching envelope lengths do not hide public activity or message access patterns. |
| Submission relayer | [Format 4, suite 2](../../../seal-pool/packages/sdk/src/stark/relayEnvelope.ts) encrypts to the selected service's submission key. The associated data binds the quote identifier, chain and pool. The padded frame has 98,304 or 196,608 bytes. Consolidations and batch submissions use the larger class. The relayer can read the submitted action. |
| Hosted RFQ maker | The current [RFQ service](../../../intent-service-rs/src/transport/rfq.rs) serves the maker directly. It sees quoted positions, sizes and the accepted taker leg. Legacy mailbox requests are refused. The earlier design's mailbox encryption and reply-key analysis cannot be used as privacy guarantees for this route. |

## Binding a memo to a note

The [SDK](../../../seal-pool/packages/sdk/src/stark/memo.ts) derives separate encryption and commitment keys using the KEM ciphertext and the full recipient public key as the HKDF salt. It compares the 32-byte commitment and authenticates the entire header with ChaCha20-Poly1305. For a passive observer the commitment should look unrelated across fresh encapsulations. That reasoning assumes pseudorandom, independent derivation outputs for the actual public salts and labels. The KEM theorem alone does not prove this step.

The [wallet](../../../seal-pool/packages/sdk/src/stark/wallet.ts) checks the memo hash, chain and pool scope, recomputes the note commitment and requires it among that event's outputs. It also checks the opening appropriate to the role. These checks constrain what the wallet credits. They do not prove that only one private key could authenticate a ciphertext. A malicious-key robustness bound, a multi-user bound for trial decryption, and a composition proof covering the visible commitment tag remain open.

Run `just test-memo` and `just test-sdk` to compare the [published vectors](../../../docs/public/spec/seal-xwing-vectors.json), including rejected receivers, with the reference and SDK writers. Passing vectors establish encoding and acceptance behavior. Assess the complete construction separately and record any remaining risks with the release decision.

## Implementation check on 14 December 2026

The [wallet](../../../config/npm/package-lock.json) and [reference memo client](../../../clients/memo/package-lock.json) resolve `@noble/post-quantum` 0.7.1 and use 2.4.0 of the Noble curves, hashes and ciphers packages on this path. Check the nested SDK and post-quantum dependencies when reproducing this. The workspace also contains earlier versions for other consumers. The [CLI](../../../seal-cli/Cargo.lock) and [relayer](../../../intent-service-rs/Cargo.lock) pin `x-wing` 0.1.1, `ml-kem` 0.3.4, `x25519-dalek` 3.0.0 and `curve25519-dalek` 5.1.0.

The five lockfiles matched revision `1f31f5c467b391d535591c2231216b080e4ecc85`. Both npm audits returned zero matches. OSV filtered nine matches under the existing exceptions. An independent run of cargo-audit against RustSec database `9af89d8dc6de67777f9d58b78106c8add835ea2b` reported [RUSTSEC-2026-0387](https://rustsec.org/advisories/RUSTSEC-2026-0387.html) in the CLI and relayer via Alloy and maintenance notices. See the [exception and removal condition](../../../config/deny.toml). This checks known advisories only. It does not establish the absence of timing leaks or review library internals. Repeat on the frozen release.

The JavaScript envelope readers and writers clear the shared secret, derived key and commitment buffers when the operation ends, including rejected messages. The wallet also clears its temporary plaintext and encapsulation seed. The deterministic API borrows the caller's inputs and returns the decrypted plaintext to the caller. The caller controls their lifetime. Clearing these arrays cannot erase copies in a runtime, dependency, immutable string, parsed note or backup. A reviewer should still assess browser storage, key handling and observable decryption behavior independently.
