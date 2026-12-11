# X-Wing libraries and migration cost

Input for the format spec. Covers the choice of X-Wing / ML-KEM-768 implementation for TypeScript and Rust, and what the change costs in time and bytes. The design is in [design-review.md](design-review.md); requirement numbers below refer to it. No product code or dependency changes here.

## Decision

| Side | Pin | Use |
| --- | --- | --- |
| TypeScript | `@noble/post-quantum` **0.7.1**, with `@noble/curves`, `@noble/hashes` and `@noble/ciphers` **2.4.0** (the versions it pins and we already ship) | `ml_kem768_x25519` from `@noble/post-quantum/hybrid.js` |
| Rust | `x-wing` **0.1.1** with `zeroize` and `hazmat`, resolving to `ml-kem` **0.3.4** | `DecapsulationKeyRejectNonContrib`, `EncapsulationKey` |

Both pass every published vector, and each opens the other's ciphertexts. Rules for the code:

1. **Rust never uses `x_wing::DecapsulationKey`.** It accepts a low-order `ct_X`; `DecapsulationKeyRejectNonContrib` rejects it, as noble does.
2. **Rust also checks `pk_X` itself.** `x_wing::EncapsulationKey::try_from` accepts low-order keys. Check with `StaticSecret::from([1; 32]).diffie_hellman(&pk_x).was_contributory()`.
3. **Randomness.** `x-wing` takes a rand_core 0.10 generator and our crates use rand 0.8. Encapsulate through `encapsulate_deterministic` with 64 fresh operating-system bytes in one private helper; `seal_deterministic` (requirement 9) is the only other caller.
4. **Wipe the returned shared secret.** `x-wing` returns a plain array, and does not wipe every intermediate (below).
5. **Cache the expanded key in memory only, if scanning needs it.** `x-wing` re-expands the seed on every decapsulation. Draft-11 forbids sending expanded keys between implementations; requirement 14 forbids storing them.

Composing X-Wing from `ml-kem` 0.3.4 and our `x25519-dalek` 3 is sound and passes the same vectors. It allows the cached key (1.5 times faster per decapsulation) and fuller wiping. It is the fallback if `x-wing` is abandoned; until then the crate means less code of our own.

## Candidates

Draft: [draft-connolly-cfrg-xwing-kem-11](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/), an individual draft. Its three vectors are byte-identical in revisions 06, 10 and 11, and revision 11 still marks its vectors as "TODO". Constructions 06 to 11 do not differ in substance.

| | @noble/post-quantum 0.7.1 | x-wing 0.1.1 + ml-kem 0.3.4 | libcrux-ml-kem 0.0.12 | aws-lc-rs 1.19.0 |
| --- | --- | --- | --- | --- |
| X-Wing | Yes; README cites draft 10 | Yes; README cites draft 06 | No; `libcrux-kem` 0.0.11 has draft 06 | No |
| Audit, as published | "has not been independently audited yet" (self-audit at 0.6.1) | Both READMEs: "never been independently audited" | No statement found in the README | None found for ML-KEM; README makes FIPS statements about `aws-lc-fips-sys` only |
| Constant time, as published | "does not claim constant-time execution" | `ml-kem` 0.3.3 and 0.3.4 remove secret-dependent lookups and harden reduction and equality; open issue on compression branches | Best effort, assembly inspection, `check-secret-independence` | ML-KEM code comes from mlkem-native; its README describes valgrind checks for secret-dependent memory access and branches |
| Formal verification | No | No | Portable and AVX2 parts (hax and F*) | AWS-LC's ML-KEM README describes its imported C code as formally verified |
| Maintenance (GitHub) | Not archived, 4 open issues | Not archived, 36 open issues across RustCrypto/KEMs | Not archived, 150 open issues | Not archived, 57 open issues |
| Advisories | None found | None found for `ml-kem`, `x-wing`, `kem`, `module-lattice` | Several, fixed | Several, fixed |
| Licence | MIT | Apache-2.0 OR MIT | Apache-2.0 | ISC and Apache-2.0 OR ISC; C parts also MIT/BSD-3 |
| Toolchain | Node at least 20.19 | MSRV 1.85 and 1.87; builds on our 1.94.1 | No declared MSRV; builds on 1.94.1 | MSRV 1.71; compiles C; built here |
| Existing pins | Exactly our noble 2.4.0 | One `x25519-dalek` 3.0.0 in the lock | Adds its own stack | Adds AWS-LC |
| 32-byte seed keygen, deterministic encapsulation | Yes | Yes (`hazmat` for encapsulation) | Yes | No |
| Wiping | Best effort | `zeroize` on keys; see below | Keys and intermediates; shared secret is a plain array | Not checked |

Sources: [npm](https://www.npmjs.com/package/@noble/post-quantum) and [repository](https://github.com/paulmillr/noble-post-quantum); [x-wing](https://docs.rs/x-wing/0.1.1/x_wing/), [ml-kem](https://docs.rs/ml-kem/0.3.4/ml_kem/) and [RustCrypto/KEMs](https://github.com/RustCrypto/KEMs); [libcrux-ml-kem](https://docs.rs/libcrux-ml-kem/0.0.12/libcrux_ml_kem/) and [libcrux](https://github.com/celabshq/libcrux); [aws-lc-rs](https://docs.rs/aws-lc-rs/1.19.0/aws_lc_rs/) and [repository](https://github.com/aws/aws-lc-rs) and [AWS-LC ML-KEM README](https://github.com/aws/aws-lc/blob/main/crypto/fipsmodule/ml_kem/README.md); [RustSec database](https://github.com/rustsec/advisory-db/tree/main/crates).

**Why not the others.** libcrux is the fastest and has the strongest verification, but it is pre-release, has no X-Wing of its own at 0.0.12 and its SECURITY.md supports no version. Revisit if it ships a stable release. aws-lc-rs takes only an expanded 2,400-byte key, gives no encapsulation key from it and has no deterministic encapsulation, so a 32-byte-seed design would need unsafe `aws-lc-sys` calls; our crates forbid unsafe code.

**Advisories.**

- libcrux: [RUSTSEC-2025-0133](https://rustsec.org/advisories/RUSTSEC-2025-0133.html) (`libcrux-intrinsics` on aarch64, reached ML-KEM, fixed in 0.0.4); [RUSTSEC-2026-0074](https://rustsec.org/advisories/RUSTSEC-2026-0074.html), [0207](https://rustsec.org/advisories/RUSTSEC-2026-0207.html) and [0208](https://rustsec.org/advisories/RUSTSEC-2026-0208.html) (`libcrux-sha3`, fixed, ML-KEM stated unaffected); [0330](https://rustsec.org/advisories/RUSTSEC-2026-0330.html) and [0331](https://rustsec.org/advisories/RUSTSEC-2026-0331.html) (`libcrux-kem` panics, fixed in 0.0.10); [0023](https://rustsec.org/advisories/RUSTSEC-2026-0023.html) (`libcrux-ecdh`, fixed in 0.0.6).
- AWS-LC: RUSTSEC-2026-0044 to 0048 (X.509, CRL, PKCS7, AES-CCM; fixed by `aws-lc-sys` 0.39.0) and [CVE-2026-134056](https://github.com/aws/aws-lc-rs/security/advisories/GHSA-xv35-xp83-5wrf) (padded block cipher; fixed by `aws-lc-sys` 0.45.0 and `aws-lc-rs` 1.18.1; 1.19.0 with 0.47.0 is past both). None concern ML-KEM.
- Already in our lock: RUSTSEC-2026-0620 and RUSTSEC-2024-0344 (`curve25519-dalek`, patched by 5.1.0, which we use) and RUSTSEC-2026-0012 (`keccak`, patched by 0.1.6). Nothing to do.

**Rust lock impact.** Adding `x-wing` to `intent-service-rs` adds `der`, `kem`, `ml-kem`, `module-lattice`, `pkcs8`, `sha3` 0.12.0, `shake`, `spki`, `sponge-cursor` and `x-wing`; `seal-cli` also adds `cmov`, `const-oid` and `ctutils`. `der`, `pkcs8` and `spki` are optional and only in the lock. `cargo +1.94.1 check -p x-wing` passes in both. The crates end up with more than one `sha3` version; there is no shared type to reconcile.

**Wiping gaps in `x-wing` 0.1.1.** Key expansion leaves the 64-byte ML-KEM seed, raw `sk_X` and the SHAKE reader unwiped, and `ml-kem` does not wipe decapsulation intermediates. Read from the source.

**Bundle size (TypeScript).** esbuild 0.28.2, minified ES2022, gzip level 9. Baseline is our noble set (x25519, HKDF, SHA-256, ChaCha20-Poly1305, Keccak): 48,042 bytes, 18,354 gzipped. With `ml_kem768_x25519`: 63,675 and 24,296. **X-Wing adds 15.6 KB, or 5.9 KB gzipped.** The whole-app bundle was not built.

## Vectors and interoperability

| Test | Result |
| --- | --- |
| 3 draft-11 vectors: public key, ciphertext, shared secret, decapsulation | Pass: noble; `x-wing`; `ml-kem` + `x25519-dalek`; `libcrux-ml-kem` + `x25519-dalek`; `libcrux-kem` |
| Same vectors, decapsulation from an expanded key | Pass: `aws-lc-rs` by composition |
| noble to Rust, 20 random seeds | Same key, ciphertext and secret, including implicit-rejection secrets |
| Rust to noble, 20 fresh ciphertexts | noble opens all |

### Malformed input

59 cases, run through noble and the Rust candidates with one shared file. "low-order" is seven encodings of the low-order u-coordinates (0, 1, two of order 8, p-1, p, p+1), each also with the top bit set.

| Input | noble | `x-wing` default | `x-wing` RejectNonContrib | composed (ours) | `libcrux-ml-kem` alone | `libcrux-kem` | `aws-lc-rs` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `pk_M` coefficient 3328 (largest valid) | Accept | Accept | same key type | Accept | Accept | Accept | Accept |
| `pk_M` coefficient 3329, 3330, 4095 | Reject | Reject | same | Reject | Reject | Reject | Reject |
| Low-order or all-zero `pk_X` | Reject | **Accept** | **Accept** | Reject | no check | Reject | no check |
| Low-order or all-zero `ct_X` | Reject | **Accept** | Reject | Reject | no check | Reject | not applicable |
| Non-canonical `pk_X`/`ct_X` that is not low-order, or top bit set | Accept, same secret everywhere | same | same | same | same | same | Accept |
| All-zero 1,216-byte key | Reject | **Accept** | same | Reject | not checked by ML-KEM part | Reject | not checked |
| Wrong length (key, ciphertext, seed) | Reject | Reject | Reject | Reject | Reject | Reject | Reject |
| ML-KEM ciphertext altered (first or last byte), `ct_X` altered but valid | Accept, same pseudorandom secret everywhere | same | same | same | same | same | not run |

- `aws-lc-rs` was run on the encapsulation key only. `libcrux-ml-kem` was run on `pk_M` and by composition without an X25519 check, so its "no check" rows describe that composition.
- **The libraries check:** lengths and the FIPS 203 modulus check. noble also checks both X25519 low-order cases.
- **We must check, in Rust:** low-order `pk_X`, at every parse point (requirement 5), and `ct_X` by using `DecapsulationKeyRejectNonContrib` (requirement 6). Both languages then agree on every case in the file.
- **TypeScript reports low-order input by throwing.** The decoder must turn that into an ordinary non-match. For parsing an encapsulation key, one trial encapsulation runs the length, modulus and low-order checks.
- The result is stable only for the pinned versions. The [CFRG list discussion](https://mailarchive.ietf.org/arch/msg/cfrg/v9fEHQj3QTUpdu72AzjyyrY4j2g/) has not settled whether X-Wing must reject. Put these cases in the shared vectors (requirement 15).
- A wrong or foreign ciphertext decapsulates successfully, as ML-KEM requires.

## Time

Machine: Apple M2 Pro, 12 cores, 16 GB, macOS 15.2, shared with other agents (load average 3 to 6 during the runs), so treat figures as approximate. Single thread. Node 24.22.3; rustc 1.94.1 release build with thin LTO; @noble 0.7.1 with 2.4.0. Node is the median of 5 batches per operation; Rust scans are the median of 3; browser and Node scans ran once. The browsers are Playwright's headless desktop builds, so WebKit here is not Safari on a phone. A stray wait loop kept one core busy during the Chromium run and most of the WebKit run. The Node run overlapped the end of the Rust run. Node's slower X25519 reproduced in a separate run (about 820 µs), so it comes from that engine, not from load. **A real iPhone was not available and nothing below is a phone measurement; do not extrapolate.**

Per operation, microseconds:

| | Rust | Node (noble) | Chromium 153.0.8010.12 | WebKit 26.6 |
| --- | --- | --- | --- | --- |
| X25519 (today) | 30 | 812 | 241 | 213 |
| Keygen from seed | 39 | 477 | 322 | 545 |
| Encapsulate | 76 | 1,602 | 733 | 995 |
| Decapsulate from seed | 115 | 1,739 | 977 | 1,593 |
| Decapsulate, cached key | 75 composed; 43 libcrux | 1,176 | 612 | 1,020 |
| WASM decapsulate, cached key (RustCrypto / libcrux) | n/a | 165 / 116 | 163 / 115 | 172 / 128 |

WASM modules (opt-level 3, no SIMD): RustCrypto composed 98,156 bytes raw, 52,323 gzipped; libcrux composed 206,848 and 83,607.

Scanning 10,000 envelopes sealed to a stranger, in seconds, decapsulation plus an HKDF over ciphertext and key (a 2-byte output, not the 32-byte commitment):

| Keys | Rust `x-wing` / composed / libcrux | Node noble / WASM RustCrypto / WASM libcrux | Chromium (same order) | WebKit (same order) |
| --- | --- | --- | --- | --- |
| 1 | 1.23 / 0.83 / 0.50 | 12.5 / 1.87 / 1.35 | 7.00 / 2.16 / 1.68 | 10.8 / 1.90 / 1.47 |
| 5 | 6.19 / 4.17 / 2.54 | 61.7 / 9.40 / 6.79 | 34.6 / 10.9 / 8.33 | 54.1 / 9.53 / 7.34 |
| 20 | 25.23 / 16.98 / 10.32 | 250.4 / 38.5 / 27.6 | 137.9 / 43.8 / 33.8 | 213.4 / 38.0 / 29.1 |

- noble without the cached key is 1.4 to 1.5 times slower in all three engines (17.9, 10.5 and 16.6 s for 1 key), so **scan with the expanded key held in memory**.
- **noble alone is too slow for many keys on the main thread.** Today's scan runs on the main thread. Move it to a Worker, and consider the WASM module: 3 to 7 times faster depending on the engine, at about 52 KB gzipped, or use noble first and WASM if a phone measurement needs it. WASM would be an additional secret-handling build to review and reproduce; this report does not adopt it.
- X-Wing decapsulation with a cached key costs 1.4 times an X25519 exchange in Node, 2.5 times in Chromium and 4.8 times in WebKit, from the rows above. Today's SDK scan was not timed.

## Bytes

Computed from the code's own message shapes with a 1,502-byte note envelope (32-byte key commitment), refund 384, 1,216-byte keys and `/archive/headers` removed. "app" uses the words the app publishes for a two-input action; "max" is every one of the 71 words at 77 digits, which no app action reaches. The padded-refund column sizes are in parentheses where different.

### Limits that overflow

| Item | Today | New | Limit today | Result |
| --- | --- | --- | --- | --- |
| Transfer submission, app | 7,290 | 16,498 (18,734 padded) | 16,384 v1 | **Overflows by 114 bytes** |
| Transfer submission, max | 11,610 | 20,818 (23,054) | 16,384 | **Overflows** |
| Direct payment, app | 6,323 | 15,531 | 16,384 | Fits, top bucket |
| Direct payment, max | 10,719 | 19,927 | 16,384 | **Overflows** |
| Public margin batch of 8, 65-byte signature, 39-digit amounts / 20-digit | 15,401 / 12,665 | 20,137 / 17,401 | 16,384 | **Overflows** |
| Public margin batch of 8, 2,048-byte signature | 19,367 | 24,103 | 16,384 | **Overflows today too** |
| Settle (1 to 8 inputs), withdraw, funded and unfunded margin, convert | 4,800 to 10,750 | 9,564 to 15,486 | 16,384 | Fits; settle max 16,796 overflows |
| Collection chunk of 4, app | 21,375 (32,768 bucket) | 35,055 | 49,152 v2 | Fits, top bucket |
| Collection chunk of 4, max | 35,591 | 49,271 | 49,152 | **Overflows by 119 bytes** |
| RFQ pair submission, max | 19,564 | 26,536 | 49,152 v2 | Fits |
| RFQ acceptance, app / max | 6,583 / 11,055 | 13,555 / 18,027 | 16,380 | Fits / **overflows** |
| Payment package of 256 parts | 551,228 | 1,123,644 (1,696,060) | 1,000,000 | **Overflows**; 227 parts fit (150 padded) |
| Payment address text | under 1,024 | 1,676, or 1,719 with a precommitment; QR 2,010 or 2,061 (SPEC) | 1,024 in `files.ts` | **Overflows**; links and scanned QR text (4,096) fit |
| Peer copy of archive | headers page, 1<<19 | feed page of 500: 1,556,000 bytes | 524,288 in `transport/archive.rs` | **Overflows**, because peers copy through headers today and the feed is the only path left |
| Encapsulation key and envelope sizes | 32 bytes, 384 bytes (770 hex) | 1,216, 1,502 (3,006 hex) | fixed checks | Every fixed check below changes |

### Against the format spec

SPEC, RFQ and TRANSFER_DELIVERY on this branch already set the new sizes. Where they assume more (every optional field, the largest fee quote, 77-digit words), their sizes are larger than the app-shaped figures above, and **they are the ones to build against**: version 1 submissions use 24,576; eight-action margin batches and the RFQ pair 32,768; four-chunk collections 57,344 (117,059 characters, under 131,072); RFQ 1,024 / 4,096 / 12,288 / 24,576. The transfer figures differ by 536 bytes (20,818 here, 21,354 in SPEC), which is exactly the gap between the fixture quote used here (6,235) and SPEC's largest quote (6,771).

Still to change in code, and not set by the spec text I found:

1. **Payment package.** `MAX_PAYMENT_PARTS` 256 and `MAX_PAYMENT_BYTES` 1,000,000 conflict: 227 full transfer files fit (150 with a padded refund). Lower the parts or raise the bytes.
2. **Peer replication page.** `transport/archive.rs` reads at most 524,288 bytes a page. A feed page of 500 new envelopes is 1.56 MB, so ask for 100 (311 KB) or raise the cap, or replication stalls.
3. **Fixed checks.** `MAX_PLAINTEXT`, `TRANSFER_PAYLOAD_BYTES`, `ENVELOPE_BYTES`, the `fee_note` length (770 hex becomes 3,006) in Rust; migration 003's inbox shape (64-hex `ephemeralKey`, ciphertext of 34 to 32,802 characters, 65,536-byte body) and migration 004's 32-byte header key; the 384-byte parsers in `payment-link.ts` and `files.ts`.
4. **Account backup**, below.

Other lengths: raw payment link 478 to 1,596 bytes (fragment 638 to 2,128 characters; full URL 695 to about 2,185); payment file 1,072 to 3,308; transfer file 2,152 to 4,388 (6,624 padded, cap 32,000).

### Archive

1 GiB for 10 days, accounted per envelope as its hex length plus 256 bytes.

| Archive | Today | New, refund 384 | New, refund padded |
| --- | --- | --- | --- |
| 10 days at 3,000 transfers a day | 73.4 MiB | 122.7 MiB | 186.7 MiB |
| Transfers a day that fill 1 GiB in 10 days | 41,877 | 25,040 | 16,458 |
| Feed at 3,000 transfers a day (full read) | 5.26 MB | 11.96 MB | 18.67 MB |
| Feed page of 500 | 0.44 MB | 1.56 MB | 1.56 MB |

The archive quota does not need to change. The feed grows 2.3 times (3.5 times padded). TRANSFER_DELIVERY's "about 12 MB" a day agrees. Direct payments add one envelope each and are not counted. A batch of 64 envelopes is 0.21 MB, under the 2 MiB body limit.

### Account backup

The relayer backup is one 1 MiB bucket, 1,048,495 bytes of account file. A sent payment's envelopes are in `outgoing` and in `inFlight[].request`, and in the saved relay submission until it completes. The append-only history keeps every one of them after that; nothing prunes it. Measured with the real history code (`createAccountGraph`, `appendAccountRevision`, `stringify`) for a synthetic payment (record, saved submission, completion), then scaled by 16/9 for the two base64 layers. The submission's ciphertext is the padded relay class.

| Relay plaintext class | Bytes per sent payment | Payments in 1 MiB backup | Payments in 8,000,000-character limit |
| --- | --- | --- | --- |
| Today (8,192) | 79,676 | 13 | 100 |
| New (16,384) | 144,941 | 7 | 55 |
| New (24,576, the spec's transfer class) | 174,068 | 6 | 45 |
| New (32,768) | 203,196 | 5 | 39 |

The 8,000,000 column is computed from the per-payment figure. **In this model the limit already binds today, and the new transfer class cuts the number of payments from 13 to 6.** It is not caused by the KEM alone: the saved relay ciphertext and the history dominate. The model is synthetic (one account, no deposits) and real accounts also keep notes, addresses and collections, so expect fewer payments. It was not checked against a real account file. The spec should drop the saved relay ciphertext and the duplicated `inFlight` request once an action is final, or stop keeping them in history, and raise or split the backup bucket.

## Risks

1. **Neither chosen library is independently audited, by its own statement**: [noble](https://github.com/paulmillr/noble-post-quantum#security) and the [RustCrypto READMEs](https://github.com/RustCrypto/KEMs).
2. **noble makes no constant-time claim.** It handles long-lived scanning secrets in the browser, where JIT timing cannot be controlled.
3. **Timing of `ml-kem` compression** is an [open RustCrypto issue](https://github.com/RustCrypto/KEMs/issues/25).
4. **Draft-11 is an individual draft** and its low-order handling is undecided; a later revision could change bytes or behaviour. Pin versions exactly and keep our own vectors.
5. Dependency churn: both Rust crates are pre-1.0 and `x-wing` is one maintained crate with rand_core 0.10. `x-wing` was published for draft 06 and has no newer README revision.
6. Performance on a phone is unmeasured.

## Reproducing

Benchmarks and cross-checks were throwaway code outside the repository; nothing was added to the product. The inputs are the draft-11 vectors and the cases described above; the pinned versions are in the Decision table.
