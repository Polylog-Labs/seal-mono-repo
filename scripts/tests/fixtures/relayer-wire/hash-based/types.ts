/**
 * The relayer's wire contract on the hash-based pool (`SealPool`, docs/hash-based/SPEC.md §4).
 *
 * The relayer builds every file beside this one with its own code
 * (`intent-service-rs/src/tests/relay_wire.rs`, from `src/domain/relay.rs`), and
 * `scripts/tests/unit/relayer-wire.test.ts` checks each file against these types, both with `tsc`
 * and at run time. Operator documentation: docs/operations/SIMPLE_RELAYER.md.
 *
 * Every request and answer is JSON unless stated. Amounts and Unix times are decimal strings;
 * addresses are `0x` and 40 hex digits; `bytes32` values (digests, positions, hashes) are `0x` and
 * 64 hex digits; public values are the canonical KoalaBear elements (`< 2^31 - 2^24 + 1`) as
 * JSON numbers. A position is `uint160(token) | mode << 160` as a `bytes32` (ETH is
 * `address(0)`, mode 0 is idle and 1 is Aave).
 *
 * ## Flow
 *
 * 1. `GET /relay/info` ({@link Info}).
 * 2. `POST /relay/quote` ({@link QuoteRequest} → {@link Quote}): the fee, the precommitment of the
 *    relayer's fee note when the fee is private, and the `deadline` every action binds as
 *    `expiry`.
 * 3. Prove each action against the newest committed root (`RootCommitted`) when it covers the
 *    notes, else against the pool's current root, which the transaction commits inline: ask
 *    that quote with `newRoot: true`, and its one `fee` also prices the commit's gas. A
 *    current-root proof under a quote without `newRoot` is refused (`root_fee_unpaid`); a root
 *    that is neither committed nor current (a leaf landed first) is refused as the pool would,
 *    `422 simulation_failed` with `reason: "UnknownRoot"`: prove again. Bind in `ctx`:
 *    `relayer = quote.relayer`, `expiry = quote.deadline`, `actionHash = 0`, and `quote.fee`:
 *    - `withdraw`: `fee` = that fee (token units, paid from `publicOut` in `quote.feePosition`);
 *    - `transfer` (any transact with `publicOut = 0`: a pending payment, a payment link, a direct
 *      payment, a claim, a refund or a split): `fee = 0`, and output 2 is the fee note
 *      `noteCommitment(quote.feePosition, that fee, quote.feeNote.pre)` (SPEC §1.4, §2.1);
 *    - `consolidate`: a `transfer`-shaped transact that pays the fee note, then the
 *      consolidation (`recipient = fee = actionHash = 0`). The relayer submits the transact first
 *      and the consolidation once it is mined.
 * 4. Frame the {@link Submission} with its attachments into its size class, seal it to
 *    `quote.submissionKey` ({@link Envelope}) and `POST /relay/submit` ({@link Enqueue}).
 *    Writes carry an admission stamp: a `428` answer gives the work to do.
 * 5. Poll `GET /relay/status/{quote.id}` ({@link Status}).
 * 6. Upload each memo the relayer did not carry (`PUT /memos/{memoHash}`); receivers read them by
 *    hash or through `GET /memos/feed`, and rebuild the tree and their notes from
 *    `GET /history/logs` and the words.
 *
 * ## Frame
 *
 * ```text
 * frame = be32(len(json)) ‖ json ‖ attachment_0 ‖ … ‖ attachment_{n-1} ‖ zero bytes
 * ```
 * `json` is the UTF-8 {@link Submission}, at most 16 KiB; `request.attachments` lists the
 * attachments' byte lengths and each action names its proof and memo by index. A frame is
 * exactly `quote.sizeClass` bytes: 98,304 (96 KiB) for `withdraw` and `transfer`, 196,608
 * (192 KiB) for `consolidate`. A proof is at most 90,000 bytes; a memo is exactly 1,502 bytes
 * with format byte `0x02` and hashes (keccak256) to its action's `memoHash`.
 *
 * ## Envelope
 *
 * X-Wing to `quote.submissionKey`, as the private-queue envelope of the SDK's `relayEnvelope.ts`:
 * `ss = decapsulate(kemCiphertext)`, `key = HKDF-SHA256(ikm = ss, salt = kemCiphertext ‖
 * submissionKey, info = "seal.xwing.relay-key")` (32 bytes), and the frame sealed with
 * ChaCha20-Poly1305 under `nonce` with additional data
 * `"seal.relay-intent:" + hex(sha256("seal.relay-intent-id:" + quote.id)) + ":" + chainId + ":"
 * + lowercase(pool)`. Format 4 carries the ciphertext (frame and tag) in standard base64;
 * format 3 is refused with `unsupported_format`.
 *
 * ## Refused
 *
 * The relay rejects incompatible wire formats with `unsupported_format` (status 400, or 410 for the `/archive/*`
 * routes): envelope format 3, the operations `settle`, `collection`, `unwrap`, `direct`,
 * `convert` and `rfq`, and `feeAsset` quotes. Unknown operations get `unsupported_operation`.
 */

export type Hex = `0x${string}`;
export type Address = Hex;
export type Bytes32 = Hex;
/** A decimal integer. */
export type Decimal = string;
/** Standard base64 with padding. */
export type Base64 = string;

export const SIZE_CLASSES = [98_304, 196_608] as const;
export type SizeClass = (typeof SIZE_CLASSES)[number];
export const ENVELOPE_FORMAT = 4;
export const MEMO_BYTES = 1_502;
export const MEMO_FORMAT = 0x02;
export const MAX_PROOF_BYTES = 90_000;
export const MAX_JSON_BYTES = 16_384;
export const TRANSACT_VALUES = 76;
export const CONSOLIDATE_VALUES = 93;

export type Operation = "withdraw" | "transfer" | "consolidate" | "convert";
export const OPERATIONS: readonly Operation[] = [
  "withdraw",
  "transfer",
  "consolidate",
  "convert",
];

/** One request and its answer, as the relayer served them. */
export interface Exchange<Request, Answer> {
  request: { method: string; path: string; body?: Request };
  status: number;
  body: Answer;
}

export interface WireError {
  error: string;
  message?: string;
}

export interface Position {
  id: Bytes32;
  token: Address;
  mode: number;
  symbol: string;
  decimals: number;
}

/** `GET /relay/info`. */
export interface Info {
  stack: "hash-based";
  chainId: Decimal;
  pool: Address;
  /** Every action binds it as `ctx.relayer`. */
  relayer: Address;
  transport: "private-queue";
  submissionKey: Hex;
  envelopeFormat: number;
  sizeClasses: number[];
  maxBodyBytes: number;
  operations: Operation[];
  positions: Position[];
  defaultTimeoutSeconds: number;
  maxTimeoutSeconds: number;
  memos: { bytes: number; provisionalSeconds: number };
  history: {
    fromBlock: number | null;
    tip: { block: number; timestamp: number; leaves: number } | null;
  };
  mode: string;
  /** The pricing inputs quotes use, by operation, as the Gas Station page shows them. */
  pricing?: Record<string, unknown>;
  quoteSigner: { address: Address; certificate: Hex; scheme: "eip712" };
}

/** `POST /relay/quote`. */
export interface QuoteRequest {
  operation: Operation;
  feePosition: Bytes32;
  /** 1 to 600; 600 when absent. */
  timeoutSeconds?: number;
  /** The notes are newer than every committed root: price the inline commit too. */
  newRoot?: boolean;
}

export interface NetworkCost {
  usdcAmount?: Decimal;
  estimatedUsdc?: Decimal;
  feeTokenAmount?: Decimal;
  priceSource?: string;
  priceUpdatedAt?: number;
  executionWei: Decimal;
  l1DataWei: Decimal;
  operatorWei: Decimal;
  totalWei: Decimal;
  blockNumber: number;
  blockHash: Bytes32;
  pricing: string;
  priceHeadroomBps: number;
  serviceMarkupBps: number;
  serviceWei: Decimal;
  minimumUsdMicros: number;
  minimumProfitWei: Decimal;
  gas?: number;
  claimWei?: Decimal;
  gasSource?: string;
  gasVariant?: string;
  gasPriceWei?: Decimal;
  nextBaseFeeWei?: Decimal;
  priorityFeeWei?: Decimal;
  /** The network whose gas price `gasPriceWei` is: `ethereum-mainnet`, `base`, `sepolia` or
   * `local`. The relayer's own chain, or `ethereum-mainnet` on Sepolia in test-subsidy mode,
   * what the action would cost there. */
  gasPriceSource?: string;
}

/**
 * A quote, signed by the relayer's quote signer (EIP-712 over the keccak256 of its JSON with an
 * empty `signature`; see `info.quoteSigner`). Send it back unchanged.
 */
export interface Quote {
  /** 64 lowercase hex digits; also the status ID. */
  id: string;
  operation: Operation;
  chainId: Decimal;
  pool: Address;
  relayer: Address;
  feePosition: Bytes32;
  /** Token units for `withdraw`, shares of `feePosition` otherwise. */
  fee: Decimal;
  /** The precommitment output 2 pays: absent for `withdraw`, fresh for every quote. */
  feeNote?: { pre: Bytes32 };
  /**
   * `fee` (and `networkCost.gas`) also price the inline commit of the pool's current root: the
   * quote was asked with `newRoot`, and only its actions may prove against that root.
   */
  newRoot: boolean;
  /** Unix seconds: the quote's end and every action's `expiry`. */
  deadline: Decimal;
  sizeClass: SizeClass;
  transport: "private-queue";
  submissionKey: Hex;
  networkCost: NetworkCost;
  signature: Hex;
}

/** `SealPool.transact(proof, pv, recipient, relayer, fee, actionHash, memoHash, hint, expiry)`. */
export interface TransactAction {
  kind: "transact";
  /** Attachment index of the proof. */
  proof: number;
  /** Attachment index of the memo. */
  memo: number;
  /** The 76 public values. */
  pv: number[];
  recipient: Address;
  relayer: Address;
  fee: Decimal;
  actionHash: Bytes32;
  memoHash: Bytes32;
  hint: Bytes32;
  expiry: Decimal;
  conversionPrecommitment?: Bytes32;
}

/** `SealPool.consolidate(proof, pv, relayer, memoHash, hint, expiry)`. */
export interface ConsolidateAction {
  kind: "consolidate";
  proof: number;
  memo: number;
  /** The 93 public values. */
  pv: number[];
  relayer: Address;
  memoHash: Bytes32;
  hint: Bytes32;
  expiry: Decimal;
}

export type Action = TransactAction | ConsolidateAction;

/** The JSON of a frame. */
export interface Submission {
  quote: Quote;
  request: {
    quoteId: string;
    attachments: number[];
    /** `[transact]`, or `[transact, consolidate]` for `consolidate`. */
    actions: Action[];
  };
}

/** A submission's plaintext layer: its JSON and its attachments, in frame order. */
export interface SubmissionVector {
  class: SizeClass;
  submission: Submission;
  attachments: Base64[];
}

export interface Envelope {
  version: number;
  /** X-Wing: 2. */
  suite: number;
  /** `0x` and 1,120 bytes. */
  kemCiphertext: Hex;
  /** `0x` and 12 bytes. */
  nonce: Hex;
  /** The sealed frame and its tag. */
  ciphertext: Base64;
}

/** `POST /relay/submit`. */
export interface Enqueue {
  quote: Quote;
  envelope: Envelope;
}

export interface Progress {
  stage: string;
  revision: number;
  updatedAt: number;
  attempt: number;
  history: { stage: string; at: number; revision: number }[];
}

/** `POST /relay/submit` (202) and `GET /relay/status/{id}`. */
export interface Status {
  state: string;
  executionState?: string;
  progress?: Progress;
  transactionHash?: Bytes32;
  /** A consolidation, sent once its paying transact is mined. */
  followUp?: { kind: "consolidate"; state: string; transactionHash?: Bytes32 };
  /** On acceptance: the relayer's signed receipt for the exact body. */
  receipt?: {
    quote: Bytes32;
    request: Bytes32;
    acceptedAt: number;
    signature: Hex;
  };
}

/** `submit-withdraw.json` adds what opens its envelope. */
export interface SealedVector extends Exchange<Enqueue, Status> {
  vector: { plaintext: string; submissionSeed: Hex; aad: string };
}

/** `PUT /memos/{memoHash}` (body: the 1,502 memo bytes, `application/octet-stream`). */
export interface MemoStored {
  memoHash: Bytes32;
  /** Whether a mined `Transact` or `Consolidate` binds it; else it expires at `expiresAt`. */
  backed: boolean;
  expiresAt: number | null;
}

export interface MemoPut {
  request: {
    method: "PUT";
    path: string;
    contentType: "application/octet-stream";
    bodyBase64: Base64;
  };
  status: number;
  body: MemoStored | WireError;
}

/** `GET /memos/{memoHash}`: the memo bytes. */
export interface MemoGet {
  request: { method: "GET"; path: string };
  status: number;
  contentType: "application/octet-stream";
  bodyBase64: Base64;
}

/** `GET /memos/feed?after=&limit=`: backed memos in the order their events were indexed. */
export interface MemoFeed {
  entries: {
    sequence: number;
    memoHash: Bytes32;
    block: number;
    memo: Base64;
  }[];
  next: number;
  hasMore: boolean;
  head: number;
}

export interface PoolLog {
  block: number;
  blockHash: Bytes32;
  time: number;
  transactionHash: Bytes32;
  transactionIndex: number;
  index: number;
  topics: Bytes32[];
  data: Hex;
}

/**
 * `GET /history/logs?after=&limit=`: the pool's finalized logs after block `after`, raw, in chain
 * order and in whole blocks. Decode them with the pool's ABI; check them against the chain.
 */
export interface HistoryPage {
  fromBlock: number;
  through: number | null;
  hash: Bytes32 | null;
  logs: PoolLog[];
  next: number | null;
  chainId: Decimal;
  pool: Address;
}

/** `POST /relay/deposits/quote`: a sponsored ERC-20 deposit through `DepositAdapter`. */
export interface DepositQuoteRequest {
  owner: Address;
  /** An ERC-20 position this relayer lists; ETH is deposited from a wallet. */
  position: Bytes32;
  amount: Decimal;
}

/** What to sign, signed by the relayer's quote signer as every quote is. */
export interface DepositQuote {
  chainId: Decimal;
  adapter: Address;
  /** The request's `executor`: the only account that may submit it. */
  executor: Address;
  owner: Address;
  position: Bytes32;
  amount: Decimal;
  /** The fee cap to sign, in token units; the relayer charges at most this. */
  maxFee: Decimal;
  /** The latest deadline to sign: Unix seconds. */
  deadline: Decimal;
  /** The owner's next nonce in the adapter. */
  nonce: Decimal;
  networkCost: NetworkCost;
  signature: Hex;
}

/** `DepositAdapter.DepositRequest`, signed by `owner` (EIP-712 "Seal Deposit", version "1"). */
export interface DepositRequest {
  owner: Address;
  position: Bytes32;
  amount: Decimal;
  precommitment: Bytes32;
  minShares: Decimal;
  memoHash: Bytes32;
  hint: Bytes32;
  executor: Address;
  maxFee: Decimal;
  nonce: Decimal;
  deadline: Decimal;
}

/** `POST /relay/deposits`. */
export interface DepositSubmission {
  request: DepositRequest;
  /** 65 bytes, low `s`. */
  signature: Hex;
  /** An EIP-2612 permit of 65 bytes, or `0x` for an allowance already given. */
  permitSignature: Hex;
}

/** `POST /relay/deposits` (202) and `GET /relay/deposits/{id}`; `id` is the request's digest. */
export interface DepositStatus {
  id: Bytes32;
  status: "queued" | "sent" | "confirmed" | "failed" | "expired";
  /** The fee charged, in token units: at most `maxFee`. */
  fee: Decimal;
  transactionHash?: Bytes32;
  reason?: string;
}

/** `SealDepositAddressFactory.DepositTerms`: the address is the factory's for these terms. */
export interface DepositTerms {
  position: Bytes32;
  precommitment: Bytes32;
  hint: Bytes32;
  maxFee: Decimal;
  /** At most 1000. */
  maxFeeBps: number;
  rescuer: Address;
}

/** `POST /relay/deposit-addresses` `{terms}` and `GET /relay/deposit-addresses/{address}`. */
export interface DepositAddressStatus {
  address: Address;
  state: "watching" | "received" | "sweeping" | "swept" | "failed" | "expired";
  expiresAt: number;
  funded: boolean;
  sweeps: number;
  amount?: Decimal;
  fee?: Decimal;
  transactionHash?: Bytes32;
  sweptBy?: "relayer" | "other";
  reason?: string;
}

/*
 * ## Private RFQ
 *
 * A relayer may host one maker (`intent-service-rs/src/runtime/maker.rs`) and answer takers on
 * `/relay/rfq/*`. Without one every route answers `503` `rfq_unavailable`. Requests to publish listings, use a mailbox, or submit a pair (`POST /relay/rfq/makers`, `/relay/rfq/messages`,
 * `POST /relay/rfq/submit`) answer `410` `unsupported_format`.
 *
 * 1. `GET /relay/rfq/makers` ({@link RfqMakers}): the pairs, from the taker's side.
 * 2. `POST /relay/rfq/quote` ({@link RfqQuoteRequest} → {@link RfqQuote}), with admission work.
 *    The quote holds none of the maker's notes: the first acceptance takes them, and a later
 *    one is refused `busy` (429) while they are in flight.
 * 3. Prove the taker's leg as the SDK's `proveRfqLeg`: spend `sellShares` of `sellPosition`, pay
 *    output 0 to `makerNote`, and bind `recipient = adapter`, `actionHash = tradeHash`,
 *    `expiry = deadline`, with `relayer = 0` and `fee = 0`, or a fee to a relayer paid from an
 *    idle position as `publicOut`.
 * 4. `POST /relay/rfq/accept` ({@link RfqAccept} → `202` {@link RfqTrade}) before `validUntil`,
 *    with admission work. The maker checks the leg, its price again (the last look) and the
 *    chain, then proves its own leg paying `takerNote` and settles both through
 *    `RfqAdapter.settle` before `deadline`.
 * 5. Poll `GET /relay/rfq/trades/{tradeHash}` ({@link RfqTrade}). Once `settled`, `makerLeg`
 *    holds the maker's leg, whose output 0 is the taker's note of `buyShares` of `buyPosition`.
 *
 * Refusals are `{error, message}`: `pair_not_quoted`, `size_out_of_range`, `size_too_small`,
 * `invalid_precommitment`, `insufficient_inventory`, `position_limit`, `daily_volume`,
 * `window_limit`, `busy` (429), `not_ready`, `maker_paused`, `price_unavailable` (503) for a
 * quote; `unknown_quote` (404), `quote_taken`, `price_moved`, `leg_in_use`, `inputs_spent` (409),
 * `quote_expired`, `deadline_too_close` (410), `invalid_leg` (with the check as `message`),
 * `unknown_root`, `invalid_proof` (422), `too_many_trades`, `busy` (429), `maker_paused`,
 * `price_unavailable`, `chain_unavailable` (503) for an acceptance.
 */

/** A pair from the taker's side: she sells `sellPosition` and buys `buyPosition`. */
export interface RfqPair {
  sellPosition: Bytes32;
  buyPosition: Bytes32;
  /** Overrides the desk maximum for a differently scaled sell position. */
  maxShares?: Decimal;
}

export interface RfqMaker {
  id: string;
  pairs: RfqPair[];
  /** Bounds on `sellShares`. */
  minShares: Decimal;
  maxShares: Decimal;
  /** How long a quote may be accepted, and how long after issue its trade must settle. */
  quoteSeconds: number;
  deadlineSeconds: number;
}

/** `GET /relay/rfq/makers`. */
export interface RfqMakers {
  makers: RfqMaker[];
}

/** `POST /relay/rfq/quote`. */
export interface RfqQuoteRequest {
  sellPosition: Bytes32;
  buyPosition: Bytes32;
  sellShares: Decimal;
  /** The precommitment of the note the taker receives. */
  takerPrecommitment: Bytes32;
}

/**
 * A firm quote. `makerNote = noteCommitment(sellPosition, sellShares, makerPrecommitment)` is what
 * the taker's leg pays; `takerNote = noteCommitment(buyPosition, buyShares, takerPrecommitment)`
 * is what the maker's leg pays. `tradeHash = keccak256(abi.encode(keccak256("pq3.rfq"), chainId,
 * adapter, makerNote, takerNote, deadline, nonce))`.
 */
export interface RfqQuote {
  /** 64 hex digits, without `0x`. */
  quoteId: string;
  maker: string;
  adapter: Address;
  chainId: Decimal;
  sellPosition: Bytes32;
  buyPosition: Bytes32;
  sellShares: Decimal;
  buyShares: Decimal;
  makerPrecommitment: Bytes32;
  nonce: Bytes32;
  deadline: Decimal;
  validUntil: Decimal;
  makerNote: Bytes32;
  takerNote: Bytes32;
  tradeHash: Bytes32;
}

/** One side of a trade, as `RfqAdapter.settle` takes it. */
export interface RfqLeg {
  proof: Hex;
  /** The 76 public values of the transact, as decimal strings. */
  pv: Decimal[];
  relayer: Address;
  fee: Decimal;
  memoHash: Bytes32;
  hint: Bytes32;
}

/** `IntentAdapter.IntentTerms` as the SDK's `intentToWire` writes them. */
export interface IntentTerms {
  sellPosition: Bytes32;
  sellShares: Decimal;
  buyPosition: Bytes32;
  startAmount: Decimal;
  endAmount: Decimal;
  auctionStart: Decimal;
  auctionEnd: Decimal;
  expiresAt: Decimal;
  receivePrecommitment: Bytes32;
  nonce: Bytes32;
}

/** A Dutch-auction intent: its terms and the owner's transact proof (`TRANSACT_VALUES` values). */
export interface WireIntent {
  terms: IntentTerms;
  proof: Hex;
  pv: Decimal[];
  memoHash: Bytes32;
  hint: Bytes32;
}

/** `POST /relay/rfq/accept`. */
export interface RfqAccept {
  quoteId: string;
  leg: RfqLeg;
}

export interface RfqTerms {
  makerNote: Bytes32;
  takerNote: Bytes32;
  deadline: Decimal;
  nonce: Bytes32;
}

export type RfqState =
  | "proving"
  | "settling"
  | "settled"
  | "refused"
  | "failed"
  | "expired";

/** `GET /relay/rfq/trades/{tradeHash}`, and the `202` answer of an acceptance. */
export interface RfqTrade {
  tradeHash: Bytes32;
  state: RfqState;
  reason?: string;
  transactionHash?: Bytes32;
  makerLeg?: RfqLeg;
  terms?: RfqTerms;
}

/** A refusal with a reason: `intent_too_small`, `invalid_intent`, `intent_open`, ... */
export interface IntentRefusal {
  error: string;
  reason: string;
  minimumUsd?: Decimal;
}

/** `POST /relay/intents`: the intent is open in the book. */
export interface IntentListed {
  id: Bytes32;
  status: "open";
  expiresAt: Decimal;
}

/** `GET /relay/intents?after&limit`: open intents, oldest first; `next` is the next `after`. */
export interface IntentPage {
  chainId: Decimal;
  adapter: Address;
  publicUrl: string | null;
  intents: {
    sequence: Decimal;
    id: Bytes32;
    expiresAt: Decimal;
    intent: WireIntent;
  }[];
  next: Decimal;
}

/** What the adapter's `IntentFilled` said. */
export interface IntentFill {
  transactionHash: Bytes32;
  credit: Decimal;
  shares: Decimal;
  commitment: Bytes32;
}

export type IntentStatusName = "open" | "filled" | "cancelled" | "expired";

/** `GET /relay/intents/{id}`. */
export interface IntentStatus {
  id: Bytes32;
  status: IntentStatusName;
  expiresAt: Decimal;
  intent: WireIntent;
  fill?: IntentFill;
}

/** `POST /relay/intents/cancel` `{id}`, once a nullifier of the intent is spent. */
export interface IntentClosed {
  id: Bytes32;
  status: Exclude<IntentStatusName, "open">;
  fill?: IntentFill;
}

/** `POST /relay/intents/quote`. */
export interface SwapQuoteRequest {
  sellPosition: Bytes32;
  buyPosition: Bytes32;
  sellShares: Decimal;
}

/** A market swap's auction, so that this relayer's solver fills it at once. */
export interface SwapQuote extends SwapQuoteRequest {
  sellAmount: Decimal;
  buyAmount: Decimal;
  networkCost: Decimal;
  feeBps: number;
  startAmount: Decimal;
  endAmount: Decimal;
  auctionStart: Decimal;
  auctionEnd: Decimal;
  expiresAt: Decimal;
  adapter: Address;
  solver: Address;
  block: number;
}
