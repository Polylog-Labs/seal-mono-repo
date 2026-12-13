# Direct P100T Fiat–Shamir correspondence probe

Candidate `7991d5cb9b67344aded78a43bc5f33c0ba6009cf` from #632.
The direct withdrawal uses the checked-in `transact-withdraw-p100t.json`.
The transfer control and withdrawal stage-1 replay each check `alpha`,
`zeta`, `alphaPcs` and `beta0` against their own fixture. The production
Lean fixture replay also compares `beta1`, `beta2` and all seventeen query
words to the withdrawal fixture. These are execution results.

## Upstream theorem interface

The [typed probe](FiatShamirProbe.lean) imports the theorem from ArkLib
`9d8fd8f4b91c2d9846a397b53af9addfb07138bd` in a separate checkout. The
production ArkLib pin remains `44d1d1d4bf507a2119a8ecd498a821f0804fa70e`.
The theorem's challenge key is a pair of the source input statement and
the challenge node reached by the preceding prover messages. Its cached
oracle returns a uniform value of that node's challenge type. Completion
uses the same cache as the compiled prover and works alongside a separate
ambient oracle world.

| Hypothesis or interface | Status for P100T |
| --- | --- |
| `Nonempty world.State` | Open for the release instantiation. An empty cache supplies a state once the concrete world is defined. |
| Typed challenge keys and cached completion | Established in upstream Lean for its abstract protocol and keyed oracle. The release instantiation remains open. |
| Concrete byte-to-key correspondence and shared history | Lean proves adaptive simulation of the bounded withdrawal alpha draw, including raw calls and shared refills. A separate two-draw comparison covers one `alpha` and one `zeta` on either direct profile, including earlier guesses of the second input. A client making arbitrary interleaved requests across rounds remains open. |
| `h` (round-by-round knowledge soundness with the source verifier and output relation) | Open. The local field, agreement and fixed-prefix lemmas lack the full RBR extractor required here. |
| `decode` and `hrel` (valid compiled output witnesses decode to valid source witnesses at acceptance) | Open. The production acceptance and serialized proof path have not been refined to the theorem's witness and relation. |
| `hcounts` (every keyed query is counted) | Established as an abstract requirement. Open for the release reduction, which must account for raw-prefix queries, refills and grinding under one adversary budget. |
| `hε` (every challenge node's error is at most `e`) | Open. Existing bounds have distinct assumptions, and an assignment and uniform maximum for the release nodes have not been established. |
| `hcount` (at most `k` challenge nodes on every path) | Open. Six quintic draws and one possible grinding-plus-query tuple describe the honest direct schedule. A typed protocol and a correspondence for every accepted path remain to be established. |
| Parent-child composition | Open. The direct Keccak replay leaves the batch client's Poseidon challenger and the shared query budget through the recursive tree open. |

## Direct withdrawal transcript

Offsets are half-open ranges of the decoded proof bytes. `D` denotes the
last digest output by `t_flush`. `K(stmt, node)` denotes the *proposed*
typed query for a challenge node. The boundaries and outputs below are
established by the fixture replays. The first withdrawal
challenge has a bounded adaptive comparison. The next section on
[the first two draws](#the-first-two-draws) describes the scope of the
second comparison.

| Operation in order | Verifier read or raw Keccak input | Candidate correspondence |
| --- | --- | --- |
| Initialize and absorb trace root and statement | STARK seed (268 bytes), proof `[0,32)`, and 76 little-endian Montgomery u32 public words | `FirstAlphaBridge.recognizes` identifies the exact statement and trace commitment bytes for a given seed. `AlphaPrefix.projected_query` preserves the digest and the projected cache. |
| Draw `alpha` | First flush hashes 604 bytes. `t_ef` reads five accepted 31-bit candidates from least-significant u32 first. | `DigestExperiment.bridge` proves the adaptive comparison for the typed withdrawal key with a bounded sampler, including the observable digest and refills. |
| Absorb quotient and randomizer roots, draw `zeta` | `D` plus proof `[32,96)`, 96 bytes total. Draw a quintic. | `ZetaPrefix.decode_iff` identifies the last digest and both commitments. `ZetaHistory.adaptive` bounds one bounded pair of draws. A history-indexed online oracle still needs consistent reuse across paths. |
| Absorb PCS seed and OOD openings, draw `alphaPcs` | `D`, 364 PCS seed bytes, proof `[96,10376)`, 10,676 bytes total. Draw a quintic. | One typed `K(stmt, PCS node)` extending the path with the claimed openings. Requires the canonical openings and the history bridge for adaptive openings. The OOD contract check itself makes no transcript draw. |
| Absorb FRI seed and first FRI commitment, draw `beta0` | `D`, 220 FRI seed bytes, proof `[10376,10408)`, 284 bytes total. Draw a quintic. | One typed `K(stmt, FRI node 0)` after the first FRI root. Requires the fresh-draw bridge with the earlier transcript state. |
| Absorb second FRI commitment, draw `beta1` | `D` plus proof `[10408,10440)`, 64 bytes total. Draw a quintic. | One typed `K(stmt, FRI node 1)` after the second FRI root. Requires consistent encoding and accounting for shared raw calls. |
| Absorb third FRI commitment, draw `beta2` | `D` plus proof `[10440,10472)`, 64 bytes total. Draw a quintic. | One typed `K(stmt, FRI node 2)` after the third FRI root. Same bridge for this adaptive prefix. |
| Rejection and refill during any quintic | Reject a 31-bit candidate at least `p`. If all eight words run out, hash the 32-byte `D` again as the new input. Each absorption discards unused words. | Part of the corresponding typed draw. A refill has no new source prover message. Requires joint simulation of chained raw queries, including repeats and previous raw cache hits. The withdrawal fixture rejected zero candidates and left three words at each quintic boundary. |
| Absorb terminal word and prepare grinding | Append the 20-byte final polynomial `[10472,10492)` to `D`, reset the word counter and flush the 52-byte input. | Establish the digest prefix before the nonce message. This preparation hash requires ambient or typed-world accounting that preserves its relation to the nonce query. |
| Absorb nonce and check grinding | Append canonical little-endian nonce `[10492,10496)` to the preparation digest and hash 36 bytes. Require the low 22 bits of the first word to be zero. | A possible challenge node after the terminal word and the nonce. Requires a reduction for adversarially selected prefixes, nonce reuse and raw queries before the final submission. |
| Draw 17 query positions | Use the next seven words of the nonce digest, all eight words of the first refill and two words of the second. Keep the low 19 bits of each. The two refills each hash 32 bytes. | The grinding word and these indices share the same logical query tuple. Treating the query words as seventeen independent keyed calls would require a separate coupling and accounting argument. |
| Authenticate openings | Read proof bytes from offset 10496 onward for queried leaf data and siblings. Hash leaf and internal node preimages using the same Keccak primitive. | Ambient oracle calls, with shared-cache and domain interactions to account for. These reads produce no further challenge node. |

The honest fixture makes ten transcript Keccak calls, with input lengths
604, 96, 10,676, 284, 64, 64, 52, 36, 32 and 32 bytes. The verifier's
quintic rejection loop and adversarial raw queries prevent this fixture
count from supplying a query bound for the reduction.

## Recognizing the first key

[AlphaPrefix](../arklib/SealStark/AlphaPrefix.lean) gives the 604-byte
transact and 672-byte consolidate inputs separate domains. For a fixed seed
and profile, decoding succeeds exactly when encoding the returned key gives
the same bytes. Checking the re-encoding rules out noncanonical public
words that reduce to the same field element. The 32-byte refill, 64-byte
parent, salted leaf and opposite-profile inputs are outside the domain.
`FirstAlphaBridge.recognizes` transports this result to the withdrawal
probe's byte lists and 256-bit commitment. `words_agree` connects the
digest conversion to the verifier's least-significant-word-first order.

Projection keeps any previously answered queries at recognized keys.
`project_update` and `project_other` describe how a raw cache update
affects that projection. `projected_query` equates the joint law of
one recognized reply and the whole projected cache to a lazy typed
**digest** query, including a hit on an earlier raw request. For a draw
with fuel `f`, `raw_cost` bounds raw calls by `f` and `typed_cost`
bounds recognized calls by one, even if every candidate is rejected.

## Mixed requests on a single digest oracle

[DigestRoute](../arklib/SealStark/DigestRoute.lean) fixes one seed per
direct profile. The routing function sends every recognized raw input to
the same slot as its typed key. Other inputs keep their original bytes as
keys. `restore` recovers the initial byte table, `no_copy` rules out a
second raw entry for a recognized key, and `update` preserves the
partition after each new answer.

`mixed` proves equality of the output and final cache distributions
after this change of keys. The client can choose its next action after
any answer, interleave private coins, and ask raw queries before and
after either direct request. Each direct call runs `TraceAlpha.draw`
with a fixed fuel limit `f`, returning the five coefficients, last digest
and number of words left, or explicit exhaustion. The table may already
contain answers, including refill inputs.

For at most `Q` public requests, `typed_bound` charges at most `Q`
recognized digest calls across both profiles. `digest_bound` charges at
most `Q * max 1 f` digest calls including refills. Both count hits.
`needs_one` rules out a zero bound for a direct call with positive fuel.
`stage_cost` includes all the internal nodes of the actual direct trace
tree and still charges at most one recognized digest. The tree bound
starts from supplied leaf labels.

[SamplerReply](../arklib/SealStark/SamplerReply.lean) connects the bounded
client to the finite counting argument. `parsed_run` shows that once a
prefix supplies five accepted words, extending the tape cannot change the
answer. The client stops at the first sufficient block. `report_exact`
shows that every success fits the withdrawal probe's reply type, with the
last digest and fewer than eight unused words.

For one fixed encoded direct prefix with a fresh uniform first answer,
fix a refill cache supported on at most `c` keys and complete its 32-byte
table independently and uniformly. With fuel at least three,
`direct_bound` bounds the probability of exhaustion **or** a result in a
fixed set `E` by

```
|E| / |Ext5| + 2^-126 + (2c + 1) / 2^256.
```

The proof covers both direct profiles and keeps repeated refill queries
consistent. Setting `E` to the empty set bounds exhaustion alone.
`FirstAlphaBridge.raw_and_alpha` identifies the exact withdrawal slot.
`concrete_cost` transports both query bounds to the probe's interface.

## Simulating the view of one fresh challenge

[ChallengeView](../arklib/SealStark/ChallengeView.lean) compares two
experiments on the same fixed prefix and prior refill cache.

* The real experiment samples a first digest and a complete 32-byte
  refill table independently. It runs the bounded client on this world.
* The ideal experiment draws one uniform quintic. `program` samples a
  uniform world from those where the client returns that quintic.
  `attainable` constructs a first digest for every quintic. `consistent`
  proves that every sampled world produces the supplied challenge.

Both experiments pass the resulting challenge and the entire world to
the **same** observer. The observer may recompute the raw answers, the
last digest and the unread words, or use additional randomness. The real
experiment can also report exhaustion. `direct` bounds the total variation
distance between the two output laws by
`2^-126 + (2c + 1) / 2^256` for a cache supported on at most `c` keys.
The proof first applies the exceptional-set bound to every event, then
uses the uniform preimage law to recover the full view.

This is an information-theoretic simulator. Enumerating the preimage is
infeasible. The result concerns a single fresh prefix and the 32-byte
inputs, with the cache fixed before sampling. It cannot resample a table
already observed during an adaptive sequence. The simulator below retains
the consumed answers and preserves previous reservations.

## Keeping the queries that determined a reply

[RefillTrace](../arklib/SealStark/RefillTrace.lean) records the first digest
under its own prefix. It adds entries to the prior 32-byte cache only for
refill queries that the bounded sampler actually made. A hit preserves the
old value. A repeated key takes one entry. With fuel `f = 3 + extra`, at
most `f − 1` new refill keys are needed because the first request uses the
604-byte or 672-byte prefix.

`replay` proves that agreement on the recorded queries preserves both the
reply and the set of queries. `consistent` applies this to every supported
result of conditional sampling. Keep the first digest and extend the
retained cache in any way that preserves existing entries. Replaying the
sampler with arbitrary answers at unused indices returns the prescribed
quintic, last digest and unread word count. `direct` gives the same
one-prefix distance bound for observers of this smaller view.

`forces_refill` checks a concrete sequence. The first digest supplies eight
copies of `0x7fffffff`. With one unit of fuel the sampler exhausts. With at
least two units it consumes five zeros from the next digest, leaves three
words, and records exactly one refill key.

The result bounds the number of keys whose answers must be retained.
Conditional sampling still uses a full finite table. The lazy-oracle
comparison below accounts for which cells become visible.

## Adaptive simulation of the first withdrawal challenge

The first `t_flush` hashes the 604-byte input for alpha. The upstream
oracle answers the alpha key with a quintic. The real byte oracle answers
a public raw input with a digest. That digest can be independently requested
by the adversary and is retained as the next transcript prefix. Equating
the marginal distribution of the five field coordinates would leave those
raw observations and continuation state unaccounted for.

The [typed target](../arklib/SealStark/FirstAlphaBridge.lean) defines the proposition
`SealStark.FirstAlphaBridge.Obligation seeds extra`. In `runReal` the
withdrawal client uses one initially empty, lazy digest oracle. Queries
on byte strings share the sampler's first digest and refill answers.
In `runIdeal`, raw and quintic keys have disjoint caches. A single
stateful simulator must work for every client. It can answer raw queries
and supply the digest and unread count, including when the client asks
for the raw prefix first. It cannot replace the client or select its
private coins. Every typed request first obtains the cached ideal
quintic for that exact statement and commitment.

The two runs preserve any constant client result, including `false`.
`cannot_skip` rules out a zero-query simulation of a typed call.
`control_one` exhibits a one-query implementation with dummy continuation
data for this cost check only. `ideal_first` proves that the first typed
reply projects to a uniform quintic for any simulator, including one
that makes further calls before returning the digest. These checks keep
a simulator that simply returns `true` from satisfying the target.

[Online.simulator](../arklib/SealStark/AlphaSimulator.lean) satisfies the
query and distribution bounds. A raw withdrawal prefix first asks for
the quintic at its exact key. A typed call uses the mandatory query for that
key. Both use one table of sampled entries. The simulator forwards unrelated
raw requests and reserves raw 32-byte answers for later refills. The
conditional sampler uses private coins. `Online.budget` charges at most one
ideal quintic query per public call for any adaptive client, including
repeat requests. `prefix_charged` rules out a zero budget for a raw prefix.

`Online.either_order` exhibits an installation for every key and every
quintic. From empty tables the same entry can result from a raw prefix
or a typed completion. `adaptive` and `reachable` prove that all later
requests preserve earlier entries and retain at most `Q · (2 + extra)`
refill keys after `Q` public calls. Every stored first digest still
replays to the stored quintic, final digest and unused word count under
any further extension.

[IdealCache](../arklib/SealStark/IdealCache.lean) relates these entries
to the actual ideal oracle. `experiment` projects the client result out
of the joint execution with both caches. `ideal_reachable` proves that
after any supported history, a typed key is in the public cache exactly
when the simulator has an entry with that same quintic. `client_output`
gives a replay witness for every cached quintic, for every possible
output of the original ideal game.

`exact_repeat` returns the cached quintic and suffix or the saved first
digest, leaving both caches untouched. For a fresh prefix, `fresh_cost`
bounds the distance from the fixed-cache sampler to this same ideal
dispatch by `2^-126 + (2n + 1)/2^256` for at most `n` prior refill keys.
The continuation can inspect both caches.

[LazyDraw](../arklib/SealStark/LazyDraw.lean) connects the fresh-call
calculation to the real lazy digest oracle. Given any cache missing the
requested prefix, `fresh` gives equality in distribution of the sampler
reply **and the resulting oracle state**. Resampling a hidden cell of
a uniform table models the first miss at a 32-byte input. A cache hit
draws no new answer, even when a refill repeats a previous digest.
`project_result` extracts exactly the consumed refill cache. `restored`
reconstructs the full state from that cache, the prior state and the
first digest, including on exhaustion. `replay` proves that rerunning
a stored trace in an extended cache leaves the cache unchanged.

For both prefix layouts, `LazyDraw.direct` compares one fresh lazy draw
with conditional sampling at the same bound for any continuation that
receives the encoded response and the entire remaining digest cache.

[DigestExperiment](../arklib/SealStark/DigestExperiment.lean) works with
the same private coins, byte oracle and withdrawal client as `runReal`.
`ignore_one` moves an unused digest query past an adaptive continuation
that can alternate between private coins and new digest queries.
`eager` shows why a raw prefix may run the sampler immediately. The client
receives only the first digest, and the extra reads leave its eventual
output distribution unchanged. This comparison projects away the final
cache. Intermediate cache contents really can differ.

`raw_prefix` and `typed` expose different projections of a common internal
observation. Given matching caches at a fresh key, `fresh_joint` bounds
its distance to the corresponding ideal dispatch, including the rebuilt
digest cache. Given a saved trace at a repeated key, `cached_joint` gives
exact equality.

[DigestState](../arklib/SealStark/DigestState.lean) relates the real lazy
cache to the simulator tables and the public ideal cache. Every installed
key has a replayable trace in the real cache. A 32-byte input can have
a reserved answer even if the simulator has never forwarded it. A missing
reservation implies that this input has no forwarded answer. The relation
holds initially and after every reachable ideal dispatch, including a
fresh conditional sample.

[AdaptiveChallenge](../arklib/SealStark/AdaptiveChallenge.lean) proves
`DigestExperiment.bridge` for the unchanged `FirstAlphaBridge.Obligation`.
The proof uses the same `Online.simulator` at every budget. At a fresh
key, it compares the two observations before changing the continuation.
It then averages the continuation bound over the outputs of the ideal
dispatch. Repeated keys and ordinary raw queries add zero distance.
Private coins can select the next action without consuming a public call.

For fuel `f = 3 + extra` and a client making at most `Q` public calls,
the simulator makes at most `Q` ideal quintic queries, including those
made to answer raw calls. The total variation distance between the two
client output distributions is at most

```
Q · (2^-126 + (2 f Q + 1) / 2^256).
```

`event_bound` transfers any event on that output with the same additive
loss. `bounded_distance` gives a loss below `2^-61` for the illustrative
limits `f, Q ≤ 2^64`. The concrete `probe` uses the raw prefix answer
to choose a 32-byte query and then requests the typed challenge. It
returns both digests and the complete reply. `probe_count` proves that
three public calls suffice and two do not. `probe_distance` gives a
distance below `2^-124` for this client with fuel three.

## Retry limits and exhaustion

[SamplerFuel](../arklib/SealStark/SamplerFuel.lean) adds a monitor that
returns an outer `none` on the first exhausted typed call. A client that
finishes normally returns `some` of its own output, even if that output
is itself `none`. Monitoring uses no extra public queries. In the ideal
game every typed query succeeds, so removing the monitor preserves the
whole output. In the real game `exhaustion` bounds the chance of any
observed exhaustion by the allowance above. The `discard_control`
client always returns `false` in the original game. Its monitored run
has positive probability of exhaustion at every finite limit. The
witness is a possible random-oracle table, with no assumption about
finding a preimage under a concrete hash.

Compare a longer real draw with the shorter monitored draw. They use
the same answers and residual cache until success or the cutoff. Give
the monitored client the event of interest whenever it exhausts. This
upper bounds the longer client's event probability, and the ideal
client never receives this concession. `transfer` therefore pays the
comparison cost just once. `common_simulator` uses a single three-block
simulator for every finite real limit `f ≥ 3`. For at most `Q` public
calls the resulting distance is at most

```
Q · (2^-126 + (6 Q + 1) / 2^256).
```

`accounting` still charges up to `Q · f` real digest calls, including
refills, and at most `Q` ideal quintic queries. `uniform_distance`
bounds this component below `2^-61` when `Q ≤ 2^64`, with no upper
bound on the finite retry limit. This statement does not bound the gas
of the deployed verifier or establish almost-sure termination.

## The first two draws

### Which bytes identify the second request?

For either direct profile, the second flush hashes the **last** digest of
the alpha draw followed by the quotient and randomizer roots. A refill
changes that digest. Absorbing the two commitments discards the unused
words. If alpha exhausts its budget, there is no second request.

[ZetaPrefix](../arklib/SealStark/ZetaPrefix.lean) proves that decoding a
96-byte request recovers exactly those three words. Two histories can
therefore address the same slot precisely when their last digests and both
roots agree. Indexing the cache by a history and an arbitrary pair of
roots preserves all single-slot updates **if and only if** the last digest
is injective on the histories in question. This condition is a theorem
about cache projection. It does not assert that a hash is globally injective.

[TraceZeta](../arklib/SealStark/TraceZeta.lean) counts at most one
96-byte call in the pair. With limits `A` and `Z` it bounds all raw calls
by `A + Z`. The fixture replay runs this computation against executable
Keccak on all four direct proofs. It compares the five coordinates, digest
and remaining word count after each draw. The replay uses four blocks per
draw. The proofs below cover all finite limits of at least three.

### A client that makes earlier guesses

[ZetaHistory.adaptive](../arklib/SealStark/ZetaHistory.lean) starts from
an empty classical lazy oracle. A client can use private coins, make
adaptive raw queries and then select the profile, seed, public values,
trace root, commitment rule and observer. The rule can use the trace root
and the entire first reply to choose the two roots. It makes no intervening
oracle calls. The observer sees both reports and the complete final cache.

Let `Q` bound the number of earlier 32- and 96-byte queries, counting
repeats. Let `F = 3 + a` be the first draw budget. Write `P₁` for the
probability that the prelude already queried the selected first input.
The comparison with two independent uniform quintics and conditionally
sampled replies and cache has total variation distance at most

```
P₁ + F · (Q + F) / 2^256 + c(Q) + c(Q + F − 1)
c(n) = 2^-126 + (2n + 1) / 2^256.
```

The proof splits the earlier keys into refill addresses and the first
words of possible second requests. Their combined cardinality is at most
`Q`. [GuessDigest.bound](../arklib/SealStark/GuessDigest.lean) charges
a fresh answer that hits a target or an occupied refill key, including
a loop inside this draw. This avoids assuming that the last digest
conditioned on successful parsing is uniform.

[ZetaBridge.history](../arklib/SealStark/ZetaBridge.lean) changes the
second handler on guessed inputs first, paying for the event under the
real first draw. It then replaces the first handler while keeping the same
continuation. The simulated first call can add at most `F − 1` refill
entries and leaves every 96-byte slot unchanged. This supplies the cache
bound for replacing the remaining second calls.

If `Q + F ≤ 2^64`, the terms **after** `P₁` sum to at most `2^-123`.
This is a local statistical comparison. An earlier exact query at the
chosen first prefix can make `P₁ = 1`. When the first input is fresh,
`ZetaHistory.fresh` removes this term.

### Replaying the first input

[RepeatAlpha.budget](../arklib/SealStark/RepeatSession.lean) starts
before the first lookup. An adaptive prelude chooses a profile and a
first input it has never queried. The program reads that raw digest and
then asks for the typed alpha challenge at exactly the same address.
The first typed lookup hits a used slot with probability one
(`RepeatAlpha.certain`). The client can now use private coins and ask for
the same raw digest or typed reply again in any order. It chooses the
quotient and randomizer roots after these replies and can retain the
whole exchange. A successful alpha starts zeta. Exhaustion skips zeta.

[RepeatAlpha.probe_eq](../arklib/SealStark/RepeatAlpha.lean) proves
that the initial raw reply can be read back from the cache after the
typed call. The proof uses the original byte oracle on both requests.
The `replay` lemma reduces each later request to a lookup of the stored
pair, with no further writes. The simulated pair has this property too.
The final observation includes the first digest, both challenge reports,
the retained state and the entire cache. In `refill_exhaustion`, a prior
raw answer sends the refill back to itself. Every finite budget runs out,
the raw answer remains visible and every typed replay returns failure.

Let `Q` bound **all** raw queries before the first lookup. Let `R` and
`T` bound additional raw and typed replays. With draw limits `F = 3 + a`
and `Z = 3 + z`, Lean bounds real byte-oracle requests, including cache
hits, by

```
Q + (1 + R) + (1 + T) · F + Z.
```

Private coins cost no byte queries. The simulation uses a single
uniform quintic for alpha and one for zeta, with the corresponding
conditional digest views. For `Q + F ≤ 2^64`, the total variation distance
is at most `2^-123`. The error includes earlier guesses of the second
input and earlier refill hits. Replaying the selected pair adds no
further sampling error.

The claim concerns one session with this order of requests. It requires
freshness **before the raw lookup**. It does not address a client that
chooses the first input after seeing its digest among several candidates,
introduces unrelated oracle calls before zeta or revisits zeta later.

## Remaining transcript obligations

The two-draw comparisons leave open queries at other addresses while
constructing the second commitments, reuse across paths and
the subsequent `alphaPcs`, FRI and grinding rounds. Its conditional
sampler is information-theoretic. An efficient extractor needs a resource
bound. Connecting the bounded draws to every accepted execution of the
verifier's rejection loop also remains open.

`KeccakChallenge.challenge_bound` assumes a fresh first digest and a
fixed prior cache of 32-byte inputs. Its single-draw exceptional-set cost
includes `2^-126 + (2c+1)/2^256` for `c` prior cached refill inputs.
`NonceSearch.fixed_prefix` fixes the prefix and candidate sets before the
nonce and refill tables. Those results apply to their stated experiments.
The reduction still needs an adaptive argument for the remaining rounds
and the RBR extraction hypotheses for this verifier.

The `(Q + k) * e` transfer therefore has no instantiated bound here.
The 101.4895- and 101.3716-bit figures are modeled interactive eight- and
sixteen-slot estimates. An end-to-end classical forgery claim for either
tree depends on a shared-oracle, query-counted reduction, release
RBR extraction and recursive composition. The current candidate packages
the sixteen-slot verifier for batches of one to sixteen.

## Reproduction

From the separate ArkLib checkout at
`9d8fd8f4b91c2d9846a397b53af9addfb07138bd`, run

```sh
lake build ArkLib.Interactive.FiatShamir.KnowledgeSoundness
lake env lean "$SEAL_CHECKOUT/formal-verification/hash-based/evidence/FiatShamirProbe.lean"
```

Set `SEAL_CHECKOUT` to the PR checkout. From that checkout, with built
contracts and Forge 1.5.1 on PATH, run

```sh
(cd seal-pool/packages/contracts && forge test --match-path 'test/seal/*' \
  --match-contract TransactVerifierP100T --match-test test_transcript_challenges)
(cd formal-verification/hash-based/arklib && lake build SealStark.SamplerFuel SealStark.ZetaHistory && \
  lake env lean ../evidence/FirstAlphaBridge.lean)
(cd formal-verification/hash-based/arklib && \
  lake env lean --run ./CheckCompressedProofs.lean ../../../seal-pool/packages/contracts/test/fixtures/seal)
```
