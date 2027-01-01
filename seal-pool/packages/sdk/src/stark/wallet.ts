/**
 * `PositionWallet` on the hash-based pool (docs/hash-based/SPEC.md): one account of 24 words on
 * one `SealPool`. It mirrors seal-cli's account model (`seal-cli/src/wallet.rs`, `ops.rs`):
 *
 * - **Notes from the words.** Every deposit, change, note to self, credit and payment link the
 *   account makes derives from its words and the action's first nullifier, and its hint is on chain
 *   (§1.2, §4.13). Each sync rebuilds them with the prover's `rebuild` over the pool's logs
 *   (§4.14); nothing about them is saved.
 * - **What the words cannot rebuild** is saved in the account document (`PositionWalletState`):
 *   notes received from others or paid to precommitments the account handed out, the request
 *   nonces behind those precommitments, payments sent to other keys (to reclaim them), intents and
 *   RFQ legs (whose notes stay reserved), and actions in flight.
 * - **The pool's history** (the leaves every proof needs, the nullifiers, the roots) is public and
 *   kept per pool by `PoolHistory`, never in the account document.
 * - **Proofs** are made by the injected `prove` (the page's worker, or `@seal-pool/prover/node`),
 *   checked with the native verifier, and only then sent: by the caller's signer straight to the
 *   pool or adapter, or by a relayer (`PositionActionRelay`).
 * - **Roots.** A proof names a root that holds its notes, by when it runs (§1.7, §4.2):
 *   - its notes are all under the newest committed root (`RootCommitted`): that root, at no cost;
 *   - otherwise, an action that runs at once (a send, a withdrawal, a claim, a combine, a market
 *     swap, an RFQ leg) names the pool's current root, read from the chain at the synced head and
 *     built from the synced tree; its own transaction commits it inline, and a relayer's fee
 *     prices that in (`PositionActionRelay.newRoot`). A leaf landing before it does leaves that
 *     root behind: the relayer's simulation (or the signer's estimate) refuses it with
 *     `UnknownRoot`, and the wallet proves again against the new current root, at most
 *     `STALE_ROOT_RETRIES` times;
 *   - an order filled later (a limit order) needs a committed root, since the current one will
 *     have moved by then: one `commitRoot()` is sent first, once, as the order's own request
 *     (`IntentRequest.rootCommit`);
 *   - a refund names the oldest committed root over its note, at least seven days old.
 * - **Planning.** A transact spends at most two notes of one position; a consolidation merges at
 *   most eight. When only more notes together hold an amount, the wallet consolidates the largest
 *   eight first, as many times as needed (`planner.ts`). Notes a committed root already holds go
 *   first when they are enough, so a spend pays no commit.
 *
 * No Poseidon1 or KoalaBear arithmetic happens here: every key, secret, precommitment, commitment
 * and nullifier comes from the prover's helpers.
 */
import {
  Contract,
  ZeroAddress,
  ZeroHash,
  getAddress,
  hexlify,
  isError,
  randomBytes,
  type Provider,
  type Signer,
} from "ethers";
import {
  CONVERT_ADAPTER,
  ERC20,
  RFQ_ADAPTER,
  SEAL_POOL,
  SEAL_POOL_ABI,
} from "./abi.js";
import { ROOT_LABELS } from "../root.js";
import {
  POOL_MARGIN,
  marginController,
  marginAccount,
  marginAction,
  signPoolMargin,
  marginInput,
  checkMarginEdit,
  type MarginFund,
  type MarginOrder,
  type MarginReduce,
  type MarginSponsor,
  type MarginClose,
} from "./margin.js";
import { convertHash } from "./convert.js";
import { payoutAssets, readPayoutQuote } from "./payout.js";
import { poolMembership } from "./poolTree.js";
import {
  KEPT_DEPTH,
  PoolHistory,
  type PoolEvent,
  type PoolHistoryStore,
  type PoolView,
} from "./history.js";
import {
  inFlightId,
  inFlightView,
  isFinalInFlight,
  reconcileInFlightRecords,
  SENT_GRACE_SECONDS,
  reservedByInFlight,
  holdsNotes,
  inFlightOwnNotes,
  sentTransactionHash,
  upsertInFlight,
  type InFlightOperation,
  type InFlightRecord,
  type InFlightState,
} from "./inFlight.js";
import {
  intentHash,
  validateIntentTerms,
  type Intent,
  type IntentTerms,
} from "./intent.js";
import {
  decodeSealAddress,
  encodeSealAddress,
  type SealAddress,
} from "./address.js";
import {
  coverMemo,
  openNoteMemo,
  randomBlind,
  sealNoteMemo,
  wordKeys,
  rootSeed,
  rootKey,
  type MemoNote,
  type WordKeys,
} from "./memo.js";
import {
  InsufficientSharesError,
  pickInputs,
  MAX_CONSOLIDATE_INPUTS,
  namedNotes,
} from "./planner.js";
import {
  otherMode,
  positionHex,
  positionOf,
  positionId,
  type PoolPosition,
} from "./position.js";
import {
  isFinalBatchSlot,
  transactionHashOf,
  MEMO_READS_AT_ONCE,
  readMemos,
  type MemoStore,
  type PositionActionRelay,
  type RelayOperation,
  type RelayStatus,
  RelayerError,
} from "./relay.js";
import {
  FRESH_ROOT_BATCH_WINDOW,
  relayPaysPublicFee,
  type BatchTier,
  type BatchWindow,
} from "./relayEnvelope.js";
import {
  RFQ_DESKS,
  rfqLegData,
  rfqTradeHash,
  type RfqLeg,
  type RfqTerms,
} from "./rfq.js";
import type {
  BatchSlotResult,
  ConsolidateResult,
  ConsolidateWitness,
  NoteFile,
  Prove,
  StarkHelpers,
  TransactResult,
  TransactWitness,
} from "./types.js";
import { abortable, pause } from "./wait.js";
import { NoteDiscovery, type DepositDomain } from "./discovery.js";
import { readMemoFeed, type FeedRead } from "./memoFeed.js";
import { spendingKeyPk } from "./poseidon1.js";

/** A pool log that can carry a memo. */
type MemoLog = Extract<PoolEvent, { event: "Transact" | "Consolidate" }>;
/** Memos read before any is opened: bounds what one sync holds while it reads side by side. */
const MEMO_WINDOW = 64;
/**
 * How long a memo its relayer says it doesn't hold is looked for: until its log is final and this
 * old in chain time. A relayer copies another relayer's memos only once their log is final (Base's
 * finalized block lags its head by about 20 minutes) and its copier has run, so hours leave room for
 * a relayer that was down. Reading every memo again (`rebuild`) finds one that came later still.
 */
export const MEMO_WAIT_SECONDS = 6 * 60 * 60;
/**
 * The waits between reads of a missing memo, in chain time: the first read again goes at the next
 * head; after that the wait starts at about one background sync and doubles with each miss.
 */
const MEMO_RETRY_FIRST_SECONDS = 12;
const MEMO_RETRY_SECONDS = 300;
/** When a missing memo is read again (chain time), and the wait that led there. */
type MemoRetry = { at: number; wait: number };

/** Allow for state changes before mining without padding past Ethereum's gas cap. */
function walletGasLimit(estimate: bigint, chainId: bigint): bigint {
  const cap = 16_777_216n;
  // The current Ethereum profile uses EIP-7825. Sepolia has a different gas schedule.
  if (chainId === 1n && estimate > cap)
    throw new Error("The estimate exceeds the Ethereum transaction gas limit");
  if (estimate >= cap) return estimate;
  const buffered = (estimate * 125n + 99n) / 100n;
  return buffered > cap ? cap : buffered;
}

/** Seconds a proof stays valid after the latest block. */
export const EXPIRY_SECONDS = 3600;
/** A refund names a root committed at least this long before (`REFUND_DELAY`, §1.7). */
export const REFUND_DELAY = 7n * 24n * 3600n;
export const PAYMENT_FORMAT = "seal-payment";
export const STACK = "hash-based";

/** A pending note's opening (§1.7). */
export interface PendingOpening {
  recipientPk: string;
  refundPk: string;
  rho: number[];
}
/** A note the words do not rebuild (seal-cli's `NoteRecord`). */
export interface StoredNote {
  position: string;
  shares: string;
  cm: string;
  /** The blinding behind the precommitment, for an ordinary note of the account's key. */
  blind?: number[];
  /** Another spending key than the account's: a payment link's one-time key. */
  sk?: number[];
  pending?: PendingOpening;
  source: "received" | "direct" | "rfq" | "link";
}
/**
 * A record of a payment others made to the account (a `StoredNote` from a memo or a payment file),
 * as a saved copy short of room may leave it out (`PositionWallet.leaveOut`).
 */
export interface LeaveOutRecord {
  /** Its commitment, lowercase hex. */
  cm: string;
  /** The nullifier of each leaf that holds the commitment. */
  nullifiers: string[];
  /** Those of `nullifiers` no confirmed log spent: none once it is collected or taken back. */
  unspent: string[];
}
/**
 * A precommitment the account handed out (seal-cli's `Request`). For an RFQ (`purpose: "rfq"`) it
 * is one of two things. With `until`, or from seal-cli or a build before #369, a precommitment a
 * desk was given, whose note the words can't rebuild. Without `until`, from `rfqReceive`, the
 * mark that a `credit.rho` index was given out: `rfqIndexNonce` names the note and the index, and
 * `pre` is only that nonce's, which no desk was given.
 */
export interface PaymentRequest {
  /** The 16-byte request nonce, 0x hex: `request.rho` derives from it. */
  nonce: string;
  pre: string;
  purpose: "direct" | "rfq";
  position?: string;
  /** An RFQ precommitment reserves its order until this chain time. */
  until?: number;
}
/** A payment the account sent (seal-cli's `SentPayment`). */
export interface SentPayment {
  kind: "pending" | "link" | "direct";
  position: string;
  shares: string;
  cm: string;
  pending?: PendingOpening;
  precommitment?: string;
  /** A direct payment's receiver: the SEAL address's `pk`. */
  recipientPk?: string;
  /** A direct payment's blind, drawn for it (role 6). */
  blind?: number[];
  linkSk?: number[];
  memo?: string;
  tx?: string;
}
export interface IntentRecord {
  id: string;
  adapter: string;
  /** Its `proof` is `"0x"` once the order can no longer fill. */
  intent: Intent;
  nullifiers: string[];
  receivePre: string;
  expiresAt: number;
  /** The transaction that cancelled it. Older wallets saved "pending" before asking for it. */
  cancelled?: string;
}
export interface LegRecord {
  tradeHash: string;
  deadline: number;
  nullifiers: string[];
  /** The note the counterparty pays this account. */
  receives: string;
}
/** An incoming payment a memo announced that the account cannot open alone (a pending note). */
export interface AnnouncedPayment {
  cm: string;
  position: string;
  shares: string;
  precommitment: string;
  memoHash: string;
}

/** The account document's part of a position wallet. */
export interface PositionWalletState {
  stack: typeof STACK;
  chainId: string;
  pool: string;
  notes: StoredNote[];
  requests: PaymentRequest[];
  sent: SentPayment[];
  intents: IntentRecord[];
  legs: LegRecord[];
  inFlight: InFlightRecord[];
  /** Incoming pending payments announced by memos, waiting for their payment file. */
  announced: AnnouncedPayment[];
  /** Length of the contiguous prefix whose memo reads are complete. */
  memosScanned: number;
}

/** A payment file (seal-cli's `payment send` / `link` / `direct` output). */
export interface PositionPaymentFile {
  format: typeof PAYMENT_FORMAT;
  stack: typeof STACK;
  chainId: number;
  pool: string;
  kind: "pending" | "link" | "direct";
  position: string;
  shares: string;
  commitment: string;
  pending?: PendingOpening;
  linkSk?: number[];
  precommitment?: string;
  /** A direct payment's blind: the receiver rebuilds `precommitment` from it and its own `pk`. */
  blind?: number[];
  memo?: string;
}
export type PositionDirectFile = PositionPaymentFile & { kind: "direct" };

export type HeldKind = "note" | "claimable" | "refundable";
/** A note the account holds or sent and may refund, found among the pool's leaves. */
export interface HeldNote {
  file: NoteFile;
  position: string;
  shares: bigint;
  index: number;
  cm: string;
  nf: string;
  spent: boolean;
  kind: HeldKind;
  source: "words" | "link" | StoredNote["source"] | "sent";
}

/** What one action in flight does to the balance of its position (`inFlightFunds`), in shares. */
export interface InFlightFunds {
  /** The in-flight record. */
  id: string;
  operation: InFlightOperation;
  position: string;
  /** The account's ordinary notes it spends: on their way out, spendable by nothing else. */
  spends: bigint;
  /** The notes it makes for the account itself, not yet in the pool: its change. */
  change: bigint;
  /** A batch slot waiting for its batch, where the others are on the direct route. */
  batch: boolean;
}

/**
 * The root a proof names and the leaves under it. `fresh`: the pool's current root, not
 * committed yet, which the proof's own transaction commits inline.
 */
export interface ProofRoot {
  root: string;
  leaves: number;
  fresh: boolean;
}

/** Where a payment goes: a SEAL address, as text or decoded. */
export type PositionPaymentRecipient = string | SealAddress;
/** Where a reclaimable transfer goes: a SEAL address, or a link. */
export type PositionTransferRecipient = PositionPaymentRecipient | "link";

const recipientAddress = (to: PositionPaymentRecipient): SealAddress =>
  typeof to === "string" ? decodeSealAddress(to) : to;

export interface TransactionProgress {
  (
    stage:
      | "approve"
      | "proving"
      | "wallet"
      | "relay"
      | "confirming"
      | "syncing",
  ): void;
}

export interface PositionWalletOptions {
  chainId: bigint;
  pool: string;
  deploymentBlock: number;
  positions: PoolPosition[];
  /** The pool's adapters from the deployment configuration: never from a relayer. */
  adapters?: {
    intent?: string;
    rfq?: string;
    convert?: string;
    /** Optional SEAL-funded margin. Older deployments can only settle positions. */
    margin?: string;
    marginSponsor?: string;
    previousMargins?: readonly string[];
    deposit?: string;
    depositAddressFactory?: string;
  };
  rpc: Provider;
  /** The account's 24 recovery words. */
  words: string;
  helpers: StarkHelpers;
  prove: Prove;
  /** The trusted prover verifies the returned proof itself, such as inside a Web Worker. */
  proofsVerifiedByProver?: true;
  /** The memo store: incoming payments are found by the `memoHash` of each action. */
  memos?: MemoStore;
  /**
   * The block the account was made at, when its document says so: logs before it hold none of its
   * notes or payments, so note discovery and memo reads start there. The pool's tree still reads
   * every leaf. A restore from the words alone knows no such block and starts at the deployment.
   */
  startBlock?: number;
  /**
   * The other deployments whose deposit addresses the account may have issued. An address is the
   * same on every chain its factory is at, so its own asset sent to it here is swept into this pool
   * with the issuing deployment's hint and precommitment; note discovery reads those too.
   */
  depositDomains?: readonly DepositDomain[];
  /**
   * Opens memos off the calling thread (the page's memo worker): the note each memo carries to
   * this viewing key, or undefined, in order. Without it they are opened here.
   */
  openMemos?: (
    viewing: { publicKey: Uint8Array; secretKey: Uint8Array },
    chainId: bigint,
    pool: string,
    memos: readonly string[],
  ) => Promise<(MemoNote | undefined)[]>;
  /** The pool's history, shared by every wallet of the pool. */
  history?: PoolHistory;
  /** Where a history the wallet makes itself keeps the pool's logs. */
  historyStore?: PoolHistoryStore;
  state?: PositionWalletState;
  /**
   * Must durably save the whole state before resolving. `leaveOut` lists the records of payments
   * others made that a save short of room may leave out (`PositionWallet.leaveOut`).
   */
  save: (
    state: PositionWalletState,
    leaveOut?: () => LeaveOutRecord[] | undefined,
  ) => Promise<void>;
  /**
   * Cancels the action under way, read when it starts: an order waiting for the root it asked
   * for stops at once with the signal's reason and sends nothing more.
   */
  signal?: () => AbortSignal | undefined;
  /** How often a relayed action's landing is checked, milliseconds (2,000). */
  pollMilliseconds?: number;
  expirySeconds?: number;
  onTransactionProgress?: TransactionProgress;
  /** Each proof, once made and checked. */
  onProof?: (
    kind: "transact" | "batch" | "consolidate",
    proof: { ms: number; threads?: number; memoryBytes?: number },
  ) => void;
}

/** The result of a spend. */
export interface SpendResult {
  transactionHash?: string;
  /** A batch slot (`BatchSlotResult`) when the relay's route is `batch`. */
  proof: TransactResult | BatchSlotResult;
  /**
   * A batch slot the relayer queued: its in-flight record and quote. It settles later: follow it
   * with `followBatch`, or prove it again on the direct route with `sendNow`.
   */
  batch?: BatchSlotQueued;
  /** Proving time of the spend itself, milliseconds. */
  ms: number;
  /** Consolidations run first. */
  consolidations: ConsolidationResult[];
}
/** A batch slot in the relayer's queue (`SpendResult.batch`). */
export interface BatchSlotQueued {
  /** The in-flight record (`inFlight()`), for `followBatch` and `sendNow`. */
  inFlightId: string;
  /** The quote's id: its status at the relayer (`relayClient().status`). */
  quoteId?: string;
  /** Chain time after which the slot can no longer settle (the quote's deadline). */
  deadline: bigint;
  /** The relayer's status when it accepted the slot (`queued`). */
  status?: RelayStatus;
  /** Its fee tier and how long it may wait, as its quote was asked. */
  tier?: BatchTier;
  window?: BatchWindow;
}

export interface ConsolidationResult {
  transactionHash?: string;
  proof: ConsolidateResult;
  ms: number;
  notes: number;
  shares: bigint;
}

/**
 * A refund opens seven days after the first committed root that holds its note (§1.7). `started`
 * is false while no committed root holds it yet: the seven days then start with the next action
 * anyone proves against the pool's current root, or the `commitRoot()` a signer sends, and
 * `availableAt` is the earliest they can end.
 */
export class RefundNotReadyError extends Error {
  override name = "RefundNotReadyError";
  constructor(
    readonly availableAt: bigint,
    readonly started = true,
  ) {
    super(
      started
        ? `This payment can be reclaimed from ${availableAt} (unix time), once a root holding it is seven days old.`
        : `This payment can be reclaimed seven days after the pool next commits its tree, ${availableAt} (unix time) at the earliest.`,
    );
  }
}
/**
 * A transaction a signer refused before its wallet was asked: the wallet is on another network
 * than the one the transaction names (its `chainId`). Nothing was sent.
 */
export class WrongNetworkError extends Error {
  override name = "WrongNetworkError";
}
export class NeedsConsolidationError extends Error {
  override name = "NeedsConsolidationError";
  constructor(readonly position: string) {
    super("No two notes hold this amount: consolidate the position first.");
  }
}
/**
 * The relayer quoted again, with the inline commit priced in, for more than the action may pay
 * (`PositionActionRelay.maxFee`, else the reviewed quote's own fee). Nothing was proved or sent:
 * the action is reviewed again, with the new fee.
 */
export class RelayFeeRoseError extends Error {
  override name = "RelayFeeRoseError";
  constructor(
    readonly allowed: bigint,
    readonly quoted: bigint,
  ) {
    super(
      `The relayer now asks ${quoted} for this action, more than the ${allowed} reviewed: nothing was sent. Review it again.`,
    );
  }
}
/** What a relay charges, in its fee's units: a fee note's shares, else a public fee. */
const relayCharge = (relay: PositionActionRelay) =>
  relay.fee?.shares ?? relay.publicFee ?? 0n;

/**
 * Times an action proved against the pool's current root is proved again when a leaf landed
 * first and left that root behind (`UnknownRoot`), before the error is the caller's.
 */
export const STALE_ROOT_RETRIES = 2;
/** How far a batch quote's deadline may run past the synced head's hour, over the current root. */
const FRESH_ROOT_SLACK = 600n;
/** The longest an order waits for the root it asked to commit to show in the pool's logs. */
export const COMMIT_WAIT_SECONDS = 120;

/** The selector of the pool's (and the intent adapter's) `UnknownRoot()` error. */
const UNKNOWN_ROOT = SEAL_POOL.getError("UnknownRoot")!.selector.toLowerCase();
/**
 * Whether `error` is the pool refusing a root that is neither committed nor current: from a
 * relayer (`simulation_failed`, reason `UnknownRoot`) or from a signer's gas estimate.
 */
export function staleRoot(error: unknown): boolean {
  if (error instanceof RelayerError) return error.reason === "UnknownRoot";
  const seen = new Set<unknown>();
  const look = (e: unknown, depth: number): boolean => {
    if (!e || typeof e !== "object" || seen.has(e) || depth > 4) return false;
    seen.add(e);
    const found = e as {
      data?: unknown;
      message?: unknown;
      shortMessage?: unknown;
      revert?: { name?: unknown };
      error?: unknown;
      info?: unknown;
    };
    if (found.revert?.name === "UnknownRoot") return true;
    if (
      typeof found.data === "string" &&
      found.data.toLowerCase().startsWith(UNKNOWN_ROOT)
    )
      return true;
    for (const text of [found.message, found.shortMessage])
      if (
        typeof text === "string" &&
        (text.includes("UnknownRoot") ||
          text.toLowerCase().includes(UNKNOWN_ROOT))
      )
        return true;
    return look(found.error, depth + 1) || look(found.info, depth + 1);
  };
  return look(error, 0);
}

const lower = (s: string) => s.toLowerCase();
/** The `credit.rho` indices RFQ desks are given: 0 is an intent's or a conversion's credit. */
const RFQ_INDICES = Array.from({ length: RFQ_DESKS - 1 }, (_, i) => i + 1);
/**
 * The request nonce that marks `credit.rho` index `index` of the action over `nf0` as given to a
 * desk (`rfqReceive`): the first 15 bytes of `nf0`, then the index. An ordinary request record,
 * so every build reads it, and two copies of the account merge theirs by nonce.
 */
const rfqIndexNonce = (nf0: string, index: number) =>
  `${lower(nf0).slice(0, 32)}${index.toString(16).padStart(2, "0")}`;
const sumShares = (notes: readonly { shares: bigint }[]) =>
  notes.reduce((s, n) => s + n.shares, 0n);
const zeroBlind = () => [0, 0, 0, 0, 0, 0, 0];

const KOALA_BEAR_P = 2_130_706_433;
const HEX32 = /^0x[0-9a-f]{64}$/;

/** A payment file's 32-byte value, in the lowercase form the account document holds. */
function digestOf(value: unknown, what: string): string {
  const text = typeof value === "string" ? lower(value) : "";
  if (!HEX32.test(text)) throw new Error(`The payment's ${what} is damaged`);
  return text;
}

/** A payment file's field elements, each canonical: the prover also takes a value past the modulus. */
function elementsOf(value: unknown, length: number, what: string): number[] {
  if (
    !Array.isArray(value) ||
    value.length !== length ||
    !value.every((x) => Number.isInteger(x) && x >= 0 && x < KOALA_BEAR_P)
  )
    throw new Error(`The payment's ${what} is damaged`);
  return [...value];
}

/** Role 3 only announced the precommitment. A newer memo must also
 * reproduce the opening that the payment file supplied. */
function matchesPaymentMemo(memo: MemoNote, note: StoredNote, pre: string) {
  if (
    memo.position !== note.position ||
    memo.shares.toString() !== note.shares ||
    memo.precommitment !== lower(pre)
  )
    return false;
  if (memo.pending) {
    const pending = note.pending;
    return (
      !!pending &&
      memo.pending.refundPk === lower(pending.refundPk) &&
      memo.pending.rho.every((x, i) => x === pending.rho[i])
    );
  }
  if (memo.blind) {
    const blind = note.blind;
    return !!blind && memo.blind.every((x, i) => x === blind[i]);
  }
  return true;
}

/** The relayer's name for an action. */
export function relayOperation(operation: InFlightOperation): RelayOperation {
  if (
    operation === "withdraw" ||
    operation === "consolidate" ||
    operation === "convert"
  )
    return operation;
  if (operation === "rfq")
    throw new Error(`The relayer does not submit ${operation}`);
  return "transfer";
}

/**
 * The actions a relayer may settle in a batch: payments and sends (`transfer` to an address or a
 * link, `direct`), claims (collecting a payment, claiming a link), refunds (`reclaim`, cancelling
 * a link) and withdrawals (idle or Aave positions). Never swaps, orders and their `split`, RFQ
 * legs, adapter calls, conversions or consolidations: those keep the direct route. The relayer
 * enforces the same list, and the pool's batch route only settles proofs bound to `BATCH_TAG`.
 */
export const BATCHABLE_OPERATIONS: readonly InFlightOperation[] = [
  "withdraw",
  "transfer",
  "direct",
  "claim",
  "reclaim",
];
/** Whether an action may go on the relayer's batch route (`BATCHABLE_OPERATIONS`). */
export function isBatchable(operation: InFlightOperation | "intent"): boolean {
  return (BATCHABLE_OPERATIONS as readonly string[]).includes(operation);
}

export function emptyPositionWalletState(
  chainId: bigint,
  pool: string,
): PositionWalletState {
  return {
    stack: STACK,
    chainId: chainId.toString(),
    pool: lower(getAddress(pool)),
    notes: [],
    requests: [],
    sent: [],
    intents: [],
    legs: [],
    inFlight: [],
    announced: [],
    memosScanned: 0,
  };
}

export class PositionWallet {
  readonly state: PositionWalletState;
  readonly options: PositionWalletOptions;
  readonly history: PoolHistory;
  readonly pool: Contract;
  readonly keys: WordKeys;
  /** The account's `pk`, the same on every pool. */
  readonly pk: string;
  /** The pool's five scope elements (§1.6). */
  readonly scope: number[];
  private readonly sk: number[];
  private busy = false;
  private last?: PoolView;
  /** The notes the words rebuild, read once per log (`discovery.ts`). */
  private readonly discovery: NoteDiscovery;
  /** Stored notes' files and nullifiers, which never change: by what derives them. */
  private readonly storedFiles = new Map<string, NoteFile>();
  private readonly nullifiers = new Map<string, string>();
  private applying = Promise.resolve();
  private syncNeedsSave = false;
  // The saved cursor stops at the first unresolved log, and before any log a
  // reorganisation can still replace. While the wallet is open, remember the
  // gaps so a retry need not read the whole suffix again.
  private memoGaps?: {
    cursor: number;
    through: number;
    pending: number[];
    /** The memos the relayer said it doesn't hold, by log: when each is read again. */
    due: Map<number, MemoRetry>;
    retriedAt?: string;
  };
  /** Chain time of the last sync. */
  chainTime = 0n;

  constructor(options: PositionWalletOptions) {
    this.options = options;
    const pool = lower(getAddress(options.pool));
    if (
      options.state &&
      (options.state.stack !== STACK ||
        options.state.chainId !== options.chainId.toString() ||
        lower(options.state.pool) !== pool)
    )
      throw new Error("This account state belongs to another pool");
    this.state =
      options.state ?? emptyPositionWalletState(options.chainId, pool);
    this.keys = wordKeys(options.words);
    const { helpers } = options;
    this.pk = helpers.accountPk(this.keys.words);
    this.sk = helpers.depositNote(this.keys.words, options.chainId, pool).sk;
    this.scope = helpers.scope(options.chainId, pool);
    this.pool = new Contract(pool, SEAL_POOL_ABI, options.rpc);
    this.history =
      options.history ??
      new PoolHistory({
        chainId: Number(options.chainId),
        pool,
        deploymentBlock: options.deploymentBlock,
        provider: options.rpc,
        store: options.historyStore,
      });
    this.discovery = new NoteDiscovery({
      helpers,
      words: this.keys.words,
      chainId: options.chainId,
      pool,
      startBlock: options.startBlock,
      depositDomains: options.depositDomains,
      nullifierOf: (file, cm, index) => this.nullifierOf(file, cm, index),
    });
  }

  // ------------------------------------------------------------------- account

  /**
   * The account's SEAL address: its key and its viewing key (SPEC §4.13). The same on every
   * network.
   */
  paymentAddress(): string {
    return encodeSealAddress({
      pk: this.pk,
      viewingKey: this.keys.viewing.publicKey,
    });
  }
  get viewingPublicKey() {
    return this.keys.viewing.publicKey;
  }
  private get words() {
    return this.keys.words;
  }
  private get chainId() {
    return this.options.chainId;
  }
  private get poolAddress() {
    return this.state.pool;
  }
  private async save() {
    await this.options.save(structuredClone(this.state), () => this.leaveOut());
  }

  /**
   * The records of payments others made to this account (notes from memos and payment files) that
   * a saved copy short of room may leave out, oldest leaf first, each with its leaves' nullifiers:
   * one whose every leaf a confirmed log spent (collected, or taken back by its payer), or one
   * whose unspent leaves the app has classed as too small to collect. Which of them goes is the
   * app's to decide; no other unspent payment ever goes. None that an open order, RFQ leg or action
   * in flight holds is listed, nor one no leaf holds yet. Undefined before the first sync: without
   * a view nothing is proven, so a save then leaves out nothing.
   */
  leaveOut(): LeaveOutRecord[] | undefined {
    const view = this.last;
    if (!view) return undefined;
    const { nfs, inFlight } = this.reserved(view);
    const acting = new Set(
      this.state.inFlight
        .filter((record) => !isFinalInFlight(record.state))
        .flatMap((record) => [...record.notes, ...record.nullifiers])
        .map(lower),
    );
    const received = new Set(
      this.state.notes
        .filter((n) => n.source === "received" || n.source === "direct")
        .map((n) => lower(n.cm)),
    );
    const records = new Map<string, LeaveOutRecord & { held: boolean }>();
    for (const n of this.notes(view)) {
      if (!received.has(n.cm)) continue;
      const record = records.get(n.cm) ?? {
        cm: n.cm,
        nullifiers: [],
        unspent: [],
        held: false,
      };
      record.nullifiers.push(n.nf);
      if (view.ledger.spentBy(n.nf, view.confirmedLogs) === undefined)
        record.unspent.push(n.nf);
      record.held ||=
        nfs.has(n.nf) ||
        inFlight.has(n.nf) ||
        inFlight.has(n.cm) ||
        acting.has(lower(n.nf)) ||
        acting.has(n.cm);
      records.set(n.cm, record);
    }
    return [...records.values()]
      .filter((record) => !record.held)
      .map(({ cm, nullifiers, unspent }) => ({ cm, nullifiers, unspent }));
  }
  position(id: string): PoolPosition {
    const p = this.options.positions.find((p) => BigInt(p.id) === BigInt(id));
    if (!p) throw new Error("Unknown pool position");
    return p;
  }
  private progress(stage: Parameters<TransactionProgress>[0]) {
    this.options.onTransactionProgress?.(stage);
  }

  private async exclusive<T>(action: () => Promise<T>) {
    if (this.busy) throw new Error("Wait for the current position operation");
    this.busy = true;
    try {
      return await action();
    } finally {
      this.busy = false;
    }
  }

  // ---------------------------------------------------------------------- sync

  /**
   * Reads the pool's new logs, rebuilds the account's notes, reads new memos and reconciles the
   * actions in flight. Returns the pool's view.
   */
  async sync(): Promise<PoolView> {
    return this.applyHistory(await this.history.sync());
  }

  /** Reads every pool log from the deployment again and every memo: recovery from the words. */
  async rebuild(): Promise<PoolView> {
    await this.history.reset();
    return this.applyHistory(await this.history.sync(), true);
  }

  // Overlapping refreshes can share the history read. Apply their results in
  // order so they also share one retry budget and save the newest cursor last.
  private async applyHistory(view: PoolView, rebuild = false) {
    const update = this.applying.then(async () => {
      // The notes of the new logs, read a piece at a time; `notes(view)` then reads none. A
      // failure is `notes`' to report.
      await this.discovery.prepare(view, () => pause(0)).catch(() => undefined);
      if (rebuild) {
        this.state.memosScanned = 0;
        this.memoGaps = undefined;
      }
      const previous = this.last;
      this.last = view;
      this.chainTime = BigInt(view.time);
      let changed = await this.scanMemos(view, previous);
      changed = this.dropFinalOrderProofs(view) || changed;
      changed =
        reconcileInFlightRecords(this.state.inFlight, {
          chainTime: this.chainTime,
          spent: (nf) => view.isSpent(nf),
          inserted: (cm) => view.indexOf(cm) !== undefined,
          spentBy: (nf) => view.spentBy(nf),
        }) || changed;
      changed = this.settleSent(view) || changed;
      if (changed || this.syncNeedsSave) {
        // A failed save leaves the in-memory cursor ahead of the saved one.
        this.syncNeedsSave = true;
        await this.save();
        this.syncNeedsSave = false;
      }
    });
    // Propagate a failure to its caller, but let later refreshes run.
    this.applying = update.catch(() => {});
    await update;
    return view;
  }

  /**
   * Drops the proof of each order that can no longer fill: a note it spends is spent (it filled, or
   * was cancelled), or it expired. A proof is about 160 KB in the saved account, so a few dozen
   * finished orders would stop the account from saving. The terms stay, for the order's history.
   */
  private dropFinalOrderProofs(view: PoolView) {
    let changed = false;
    for (const record of this.state.intents) {
      if (record.intent.proof === "0x") continue;
      if (
        record.expiresAt >= view.time &&
        !record.nullifiers.some((nf) => view.isSpent(nf))
      )
        continue;
      record.intent = { ...record.intent, proof: "0x" };
      changed = true;
    }
    return changed;
  }

  private async view() {
    return this.last ?? this.sync();
  }

  /** The first log of `view` at or after the account's creation block (`startBlock`). */
  private firstLog(view: PoolView) {
    const start = this.options.startBlock;
    return start === undefined ? 0 : this.firstLogFrom(view, start);
  }

  /** The first log of `view` in block `block` or later. */
  private firstLogFrom(view: PoolView, block: number) {
    let lo = 0;
    let hi = view.logCount;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (view.log(mid).block < block) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * The newest block of `view` a reorganisation can't replace: the RPC's finalized block, or
   * `KEPT_DEPTH` deep when it names none.
   */
  private finalBlock(view: PoolView) {
    return view.head.finalized ?? view.head.number - KEPT_DEPTH;
  }

  /**
   * Of `blocks`, those whose memos are given up when the relayer doesn't hold them: final, and
   * `MEMO_WAIT_SECONDS` old in chain time. A block's time never falls as its number rises, so those
   * are the lowest of `blocks`: a binary search over them reads about log2(n) block times, however
   * many memos are missing. A block whose time the RPC doesn't give is not given up, nor any after it.
   */
  private async givenUp(view: PoolView, blocks: Iterable<number>) {
    const final = this.finalBlock(view);
    const sorted = [...new Set(blocks)]
      .filter((block) => block <= final)
      .sort((a, b) => a - b);
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const at = await view.blockTime?.(sorted[mid]);
      if (at !== undefined && view.time - at >= MEMO_WAIT_SECONDS) lo = mid + 1;
      else hi = mid;
    }
    return new Set(sorted.slice(0, lo));
  }

  /**
   * Incoming payments: the memo of each action, opened if it is ours. With a feed
   * (`MemoStore.feed`) memos are read from it 500 at a time, and by `memoHash` only for the logs it
   * lacks; a feed that stops early (a 429) leaves the logs after what it covered for the next sync.
   * A memo the relayer doesn't hold is read again by hash, less often each time, until its log is
   * final and `MEMO_WAIT_SECONDS` old. The feed is read from the new logs only, so a memo still
   * missing hours later doesn't make the relayer send every memo since. The saved position never
   * passes a missing memo, nor a log that isn't final.
   */
  private async scanMemos(view: PoolView, previous?: PoolView) {
    const store = this.options.memos;
    if (!store) return false;
    let changed = false;
    const count = view.logCount;
    const floor = this.firstLog(view);
    let cursor = Math.max(Math.min(this.state.memosScanned, count), floor);
    let gaps =
      this.memoGaps?.cursor === cursor && this.memoGaps.through <= count
        ? this.memoGaps
        : undefined;
    // A reorganisation may replace a payment without changing the log count.
    // Compare the public prefix before reusing its read positions.
    if (previous && previous !== view) {
      const through = gaps?.through ?? cursor;
      for (let i = view.sharedLogs(previous); i < through; i++) {
        const a = i < previous.logCount ? previous.log(i) : undefined;
        const b = view.log(i);
        if (
          a &&
          a.tx === b.tx &&
          a.index === b.index &&
          ("memoHash" in a ? a.memoHash : undefined) ===
            ("memoHash" in b ? b.memoHash : undefined)
        )
          continue;
        cursor = Math.min(cursor, i);
        gaps = undefined;
        break;
      }
    }
    const due = gaps?.due ?? new Map<number, MemoRetry>();
    // A memo given up at this sync is read once more first.
    const waited = (gaps?.pending ?? []).filter((index) => due.has(index));
    const ended = await this.givenUp(
      view,
      waited.map((index) => view.log(index).block),
    );
    const expiring = new Set(
      waited.filter((index) => ended.has(view.log(index).block)),
    );
    // Rotate at most one window of retries per head, even when the UI polls
    // repeatedly. Fetch new messages without waiting for a gap to close.
    const limit = gaps?.retriedAt === view.head.hash ? 0 : MEMO_WINDOW;
    const retry = (gaps?.pending ?? [])
      .filter(
        (index) =>
          expiring.has(index) || (due.get(index)?.at ?? 0) <= view.time,
      )
      .slice(0, limit);
    const retrying = new Set(retry);
    const pending = (gaps?.pending ?? []).filter(
      (index) => !retrying.has(index),
    );
    const carrying: { index: number; log: MemoLog }[] = [];
    const include = (index: number) => {
      const log = view.log(index);
      if (
        (log.event === "Transact" || log.event === "Consolidate") &&
        BigInt(log.memoHash) !== 0n
      )
        carrying.push({ index, log });
    };
    for (const index of retry.sort((a, b) => a - b)) include(index);
    const retried = carrying.length;
    for (let i = gaps?.through ?? cursor; i < count; i++) include(i);
    /** The new logs' memos. */
    const fresh = carrying.slice(retried);

    // The feed first, for more memos than one round of reads by hash takes (fewer take one round
    // trip either way), read from the first new log: a retry's log may be hours old, and reading
    // from it would make the relayer send every memo since. A retry the feed doesn't give is read
    // by hash. Where the feed stopped early, the new logs from the first it says nothing about wait.
    let fed: FeedRead | undefined;
    if (store.feed && fresh.length && carrying.length > MEMO_READS_AT_ONCE) {
      fed = await readMemoFeed(
        store,
        new Set(carrying.map(({ log }) => log.memoHash)),
        fresh.reduce((min, { log }) => Math.min(min, log.block), Infinity),
      );
    }
    // A 429 cuts the scan at the first new log the feed said nothing about; without a feed, or
    // after it failed, every memo it did not give is read by hash.
    let through = count;
    if (fed && !fed.complete && !fed.unavailable) {
      const unknown = fresh.find(
        ({ log }) => !fed!.memos.has(log.memoHash) && log.block >= fed!.through,
      );
      if (unknown) through = unknown.index;
    }

    let windows = 0;
    /**
     * The memos this sync didn't get, in reading order: a read that failed, or one the relayer
     * answered it doesn't hold (not given up before the reads).
     */
    const unread: { index: number; block: number; failed: boolean }[] = [];
    const reading = carrying.filter(({ index }) => index < through);
    for (let start = 0; start < reading.length; start += MEMO_WINDOW) {
      const window = reading.slice(start, start + MEMO_WINDOW);
      const memos: (string | undefined)[] = window.map(({ log }) =>
        fed?.memos.get(log.memoHash),
      );
      const asked = window.flatMap((_, at) =>
        memos[at] === undefined ? [at] : [],
      );
      const failed = new Set<number>();
      if (asked.length) {
        const read = await readMemos(
          store,
          asked.map((at) => window[at].log.memoHash),
          MEMO_READS_AT_ONCE,
          (i) => failed.add(asked[i]),
        );
        asked.forEach((at, i) => (memos[at] = read[i]));
      } else if (windows++) await pause(0);
      const opened = await this.openMemos(memos);
      for (const [at, { index, log }] of window.entries()) {
        // A sender can publish after mining, and a relayer copies another's memos after the log is
        // final. Revisit a missing memo until its log is final and MEMO_WAIT_SECONDS old; a failed
        // read at any age still needs a reply. The decision never depends on whether this account
        // can open a memo.
        if (memos[at] !== undefined) due.delete(index);
        else if (failed.has(at))
          unread.push({ index, block: log.block, failed: true });
        else if (expiring.has(index)) due.delete(index);
        else unread.push({ index, block: log.block, failed: false });
        if (this.takeMemo(log, opened[at])) changed = true;
      }
    }
    // One search decides every missing memo of the sync: a cold scan past many memos the relayer
    // never had reads a few block times, not one per memo.
    const over = await this.givenUp(
      view,
      unread.flatMap(({ block, failed }) => (failed ? [] : [block])),
    );
    for (const { index, block, failed } of unread) {
      if (failed) {
        pending.push(index);
        continue;
      }
      if (over.has(block)) {
        due.delete(index);
        continue;
      }
      const last = due.get(index)?.wait;
      const wait =
        last === undefined
          ? 0
          : Math.min(
              MEMO_RETRY_SECONDS,
              Math.max(MEMO_RETRY_FIRST_SECONDS, 2 * last),
            );
      due.set(index, { at: view.time + wait, wait });
      pending.push(index);
    }
    // Logs from `through` on are read again as new ones.
    const waiting = pending.filter((index) => index < through);
    const open = new Set(waiting);
    for (const index of due.keys()) if (!open.has(index)) due.delete(index);
    const next = waiting.reduce((n, index) => Math.min(n, index), through);
    // Saved no further than the first log a reorganisation can still replace: an app opened again
    // reads it again. While the wallet is open, `memoGaps` keeps its place.
    const saved = Math.max(
      floor,
      Math.min(next, this.firstLogFrom(view, this.finalBlock(view) + 1)),
    );
    this.memoGaps =
      waiting.length || through < count || saved < count
        ? {
            cursor: saved,
            through,
            pending: waiting,
            due,
            retriedAt: retry.length ? view.head.hash : gaps?.retriedAt,
          }
        : undefined;
    if (this.state.memosScanned !== saved) {
      this.state.memosScanned = saved;
      changed = true;
    }
    return changed;
  }

  /** The notes `memos` carry to this account's viewing key, in order (undefined where none). */
  private async openMemos(
    memos: readonly (string | undefined)[],
  ): Promise<(MemoNote | undefined)[]> {
    const present = memos.flatMap((memo, at) => (memo ? [at] : []));
    const out = new Array<MemoNote | undefined>(memos.length);
    if (!present.length) return out;
    const open = this.options.openMemos;
    const notes = open
      ? await open(
          this.keys.viewing,
          this.chainId,
          this.poolAddress,
          present.map((at) => memos[at]!),
        )
      : present.map((at) =>
          openNoteMemo(
            this.keys.viewing,
            this.chainId,
            this.poolAddress,
            memos[at]!,
          ),
        );
    present.forEach((at, i) => (out[at] = notes[i]));
    return out;
  }

  /** Takes in the note a memo announces, if it is ours and its log created it. */
  private takeMemo(log: MemoLog, note: MemoNote | undefined): boolean {
    if (!note) return false;
    const outputs = log.event === "Transact" ? log.cm : [log.cm];
    const cm = this.options.helpers.noteCommitment(
      note.position,
      note.shares.toString(),
      note.precommitment,
    );
    if (!outputs.includes(cm)) return false;
    // A direct payment: an ordinary note to this account's key with the blind its sender drew
    // (role 6), or to a precommitment the account handed out (an RFQ leg's).
    const direct = this.directNote(
      note.precommitment,
      note.position,
      note.shares,
      note.blind,
    );
    if (direct) return this.addNote(direct);
    // A role-6 memo whose blind does not rebuild its precommitment with this key carries nothing.
    if (note.blind) return false;
    if (
      this.state.notes.some((n) => n.cm === cm) ||
      this.state.sent.some((s) => s.cm === cm)
    )
      return false;
    // A pending payment to this account's key whose memo carries its opening (role 5): claimable
    // at once, as if its payment file had been imported.
    const opening = note.pending && {
      recipientPk: this.pk,
      refundPk: note.pending.refundPk,
      rho: note.pending.rho,
    };
    if (
      opening &&
      lower(
        this.options.helpers.pendPre(
          opening.recipientPk,
          opening.refundPk,
          opening.rho,
        ),
      ) === lower(note.precommitment)
    ) {
      this.state.announced = this.state.announced.filter((a) => a.cm !== cm);
      this.addNote({
        position: positionHex(note.position),
        shares: note.shares.toString(),
        cm: lower(cm),
        pending: opening,
        source: "received",
      });
      return true;
    }
    if (this.state.announced.some((a) => a.cm === cm)) return false;
    this.state.announced.push({
      cm,
      position: note.position,
      shares: note.shares.toString(),
      precommitment: note.precommitment,
      memoHash: log.memoHash,
    });
    return true;
  }

  /** Every note the account holds or sent and may refund, spent or not. */
  notes(view: PoolView): HeldNote[] {
    const out = new Map<number, HeldNote>();
    const listed = new Set(view.positions.map((p) => BigInt(p)));
    // Found once per log (`NoteDiscovery`); spent as this view says.
    for (const found of this.discovery.found(view)) {
      if (!listed.has(BigInt(found.position))) continue;
      out.set(found.index, {
        file: { ...found.file },
        position: found.position,
        shares: found.shares,
        index: found.index,
        cm: found.cm,
        nf: found.nf,
        spent: view.isSpent(found.nf),
        kind: found.pending ? "refundable" : "note",
        source: found.pending ? "link" : "words",
      });
    }
    const stored: [StoredNote, HeldNote["source"]][] = this.state.notes.map(
      (n) => [n, n.source],
    );
    for (const s of this.state.sent)
      if (s.pending)
        stored.push([
          {
            position: s.position,
            shares: s.shares,
            cm: s.cm,
            pending: s.pending,
            source: "received",
          },
          "sent",
        ]);
    for (const [record, origin] of stored) {
      if (!listed.has(BigInt(record.position))) continue;
      const file = this.storedFileOnce(record);
      // One record opens every leaf that holds its commitment: two equal payments to one request
      // are two notes with one record (`addNote` keeps one per commitment).
      for (const index of view.indicesOf(record.cm)) {
        // A link's own key claims it at once, so a link this account sent and then imported (to
        // cancel it) is claimable, not only refundable after seven days.
        const linkKey = origin === "link" && !!record.sk;
        if (
          out.has(index) &&
          !(linkKey && out.get(index)!.kind === "refundable")
        )
          continue;
        const nf = this.nullifierOnce(file, lower(record.cm), index);
        out.set(index, {
          file,
          position: positionHex(record.position),
          shares: BigInt(record.shares),
          index,
          cm: lower(record.cm),
          nf,
          spent: view.isSpent(nf),
          kind: !record.pending
            ? "note"
            : origin === "sent"
              ? "refundable"
              : "claimable",
          source: origin,
        });
      }
    }
    return [...out.values()].sort((a, b) => a.index - b.index);
  }

  /** `storedFile`, derived once per record content (a record can change in place). */
  private storedFileOnce(record: StoredNote): NoteFile {
    const key = JSON.stringify([
      record.position,
      record.shares,
      record.cm,
      record.blind,
      record.sk,
      record.pending,
    ]);
    let file = this.storedFiles.get(key);
    if (!file) {
      file = this.storedFile(record);
      this.storedFiles.set(key, file);
    }
    return { ...file };
  }

  /** `nullifierOf`, derived once per opening, commitment and leaf. */
  private nullifierOnce(file: NoteFile, cm: string, index: number) {
    const key = JSON.stringify([
      file.sk,
      file.recipientPk,
      file.refundPk,
      file.rho,
      cm,
      index,
    ]);
    let nf = this.nullifiers.get(key);
    if (!nf) {
      nf = this.nullifierOf(file, cm, index);
      this.nullifiers.set(key, nf);
    }
    return nf;
  }

  private storedFile(record: StoredNote): NoteFile {
    const { helpers } = this.options;
    const sk = record.sk ?? this.sk;
    const file: NoteFile = {
      sk,
      blind: record.blind ?? zeroBlind(),
      position: positionHex(record.position),
      shares: record.shares,
      ...(record.pending ?? {}),
    };
    const pre = record.pending
      ? helpers.pendPre(
          record.pending.recipientPk,
          record.pending.refundPk,
          record.pending.rho,
        )
      : helpers.precommitment(this.pk, file.blind);
    const cm = helpers.noteCommitment(file.position!, record.shares, pre);
    if (lower(cm) !== lower(record.cm))
      throw new Error(
        `A stored note does not match its commitment ${record.cm}`,
      );
    return { ...file, cm };
  }

  private nullifierOf(file: NoteFile, cm: string, index: number) {
    const { helpers } = this.options;
    if (file.recipientPk && file.refundPk && file.rho)
      return lower(
        helpers.pendingNullifier(
          helpers.pendPre(file.recipientPk, file.refundPk, file.rho),
          cm,
          index,
          this.scope,
        ),
      );
    return lower(helpers.nullifier(file.sk, cm, index, this.scope));
  }

  /** Nullifiers and commitments that open intents, live RFQ legs and actions in flight hold. */
  private reserved(view: PoolView) {
    const now = view.time;
    const nfs = new Set<string>();
    for (const i of this.state.intents)
      if (i.expiresAt >= now) i.nullifiers.forEach((n) => nfs.add(n));
    for (const l of this.state.legs)
      if (l.deadline >= now) l.nullifiers.forEach((n) => nfs.add(n));
    const inFlight = reservedByInFlight(this.state.inFlight, BigInt(now));
    return { nfs, inFlight };
  }

  /** An unspent, non-empty ordinary note of this account's own key. */
  private ownNote(n: HeldNote) {
    return (
      n.kind === "note" &&
      !n.spent &&
      n.shares > 0n &&
      n.file.sk.every((x, i) => x === this.sk[i])
    );
  }

  /** Unspent, unreserved ordinary notes of `position`, largest first. */
  spendable(view: PoolView, position: string): HeldNote[] {
    const id = BigInt(position);
    const { nfs, inFlight } = this.reserved(view);
    return this.notes(view)
      .filter(
        (n) =>
          BigInt(n.position) === id &&
          this.ownNote(n) &&
          !nfs.has(n.nf) &&
          !inFlight.has(n.nf),
      )
      .sort((a, b) =>
        a.shares === b.shares
          ? a.index - b.index
          : a.shares > b.shares
            ? -1
            : 1,
      );
  }

  /**
   * `pickInputs` over `notes` of `position`, from those a committed root already holds when they
   * are enough: a proof over them names the newest committed root, and its transaction pays no
   * commit. Too few free shares throw `InsufficientSharesError` naming the position.
   */
  private pick(
    view: PoolView,
    position: string,
    notes: HeldNote[],
    shares: bigint,
  ) {
    const leaves = view.roots.at(-1)?.leaves ?? 0;
    try {
      return pickInputs(notes, shares, (n) => n.index < leaves);
    } catch (error) {
      if (error instanceof InsufficientSharesError)
        throw new InsufficientSharesError(
          error.available,
          error.wanted,
          positionHex(position),
        );
      throw error;
    }
  }

  /**
   * Whether a spend of `shares` of `position` (or of the `named` notes) names the pool's current,
   * uncommitted root, which its own transaction then commits: the notes the wallet would pick now
   * are not all under the newest committed root, or only a consolidation first would hold the
   * amount. A relayer's quote for it prices that commit in (`newRoot`); an order filled later
   * commits one first (`IntentRequest.rootCommit`). Read from the last sync; false before one.
   */
  commitsRoot(position: string, shares: bigint, named?: readonly string[]) {
    const view = this.last;
    if (!view) return false;
    const notes = this.spendable(view, position);
    let inputs: HeldNote[] | undefined;
    try {
      inputs = named
        ? namedNotes(notes, named)
        : this.pick(view, position, notes, shares);
    } catch {
      return false;
    }
    if (!inputs?.length) return true;
    return !view.committedRoot(Math.max(...inputs.map((n) => n.index)) + 1);
  }

  /**
   * What each action in flight does to the balance while it holds its notes (`holdsNotes`): the
   * account's ordinary notes it spends (`spends`, in shares), on their way out and no longer
   * spendable, and the notes it makes for the account itself (`change`, `inFlightOwnNotes`),
   * counted in their place until it lands or ends. Only actions that spend ordinary notes of the
   * account: a claim's or a reclaim's note is in no balance until it lands. An output already in
   * the pool is counted there, not here. Read from `view`, a sync's.
   */
  inFlightFunds(view: PoolView): InFlightFunds[] {
    const chainTime = BigInt(view.time);
    const own = this.notes(view).filter((n) => this.ownNote(n));
    // Two proofs over one note (a refused one and its retry) hold it once.
    const counted = new Set<string>();
    const out: InFlightFunds[] = [];
    for (const record of this.state.inFlight) {
      if (!holdsNotes(record, chainTime)) continue;
      const nullifiers = new Set(record.nullifiers.map(lower));
      const inputs = own.filter(
        (n) => nullifiers.has(n.nf) && !counted.has(n.nf),
      );
      if (!inputs.length) continue;
      inputs.forEach((n) => counted.add(n.nf));
      const change = inFlightOwnNotes(record).filter(
        (n) =>
          BigInt(n.position) === BigInt(inputs[0].position) &&
          view.indexOf(n.cm) === undefined,
      );
      out.push({
        id: record.id,
        operation: record.operation,
        position: inputs[0].position,
        spends: sumShares(inputs),
        change: change.reduce((sum, n) => sum + n.shares, 0n),
        batch: record.route === "batch",
      });
    }
    return out;
  }

  /** Spendable shares per listed position. */
  async balances(): Promise<
    { position: PoolPosition; shares: bigint; notes: number }[]
  > {
    const view = await this.sync();
    return this.options.positions.map((position) => {
      const notes = this.spendable(view, position.id);
      return { position, shares: sumShares(notes), notes: notes.length };
    });
  }

  /** Incoming payments to claim and outgoing payments to reclaim, with when a refund opens. */
  async payments() {
    const view = await this.sync();
    const out = [];
    for (const n of this.notes(view))
      if (n.kind !== "note")
        out.push({
          direction:
            n.kind === "claimable"
              ? ("incoming" as const)
              : ("outgoing" as const),
          status: n.spent
            ? ("spent" as const)
            : n.kind === "claimable"
              ? ("claimable" as const)
              : ("pending" as const),
          commitment: n.cm,
          position: n.position,
          shares: n.shares,
          refundableAt:
            n.kind === "refundable" && !n.spent
              ? await this.refundableAt(view, n.index)
              : undefined,
        });
    return out;
  }

  /** When a refund of the note at `index` opens: a root holding it, seven days after its commit. */
  private async refundableAt(view: PoolView, index: number) {
    const root = view.firstRoot(index + 1);
    if (!root) return undefined;
    return (await this.pool.rootTime(root.root)) + REFUND_DELAY;
  }

  // -------------------------------------------------------------- proving core

  /**
   * The root a proof over notes up to `index` names when it runs at once: the newest committed
   * root when it holds them (no commit to pay), else the pool's current root, which the proof's
   * own transaction commits inline (`fresh`). The current root is read from the pool at the synced
   * head, so it is the root of exactly the synced leaves.
   */
  private async rootNow(view: PoolView, index: number): Promise<ProofRoot> {
    const committed = view.committedRoot(index + 1);
    if (committed) return { ...committed, fresh: false };
    const leaves = view.leafCount;
    const [root, next]: [string, bigint] = await Promise.all([
      this.pool.currentRoot({ blockTag: view.head.number }),
      this.pool.nextIndex({ blockTag: view.head.number }),
    ]);
    if (Number(next) !== leaves)
      throw new Error("The pool's tree does not match its logs: sync again");
    return { root: lower(root), leaves, fresh: true };
  }

  /**
   * A committed root over notes up to `index`, for an order filled later. When none holds them,
   * `commit` sends one `commitRoot()` first (the signer's), and the wallet follows the pool's logs until it shows, at most `COMMIT_WAIT_SECONDS`.
   * The action's `signal` stops the wait at once, with its reason.
   */
  private async rootCommitted(
    view: PoolView,
    index: number,
    commit: (() => Promise<unknown>) | undefined,
  ): Promise<{ view: PoolView; root: ProofRoot }> {
    const committed = view.committedRoot(index + 1);
    if (committed) return { view, root: { ...committed, fresh: false } };
    if (!commit)
      throw new Error(
        "An order filled later needs its notes under a committed root: give it a commit (rootCommit).",
      );
    const signal = this.options.signal?.();
    signal?.throwIfAborted();
    await abortable(commit(), signal);
    signal?.throwIfAborted();

    // The signer controls how long the commit takes. Bound both the reads and
    // the delays that follow, including a read that never answers.
    const wait = new AbortController();
    const cancel = () => wait.abort(signal?.reason);
    const budget = COMMIT_WAIT_SECONDS * 1000;
    const deadline = Date.now() + budget;
    let lastFailure: unknown;
    const timeout = () =>
      lastFailure ??
      new Error(
        "Your notes weren't ready for the order in time. Nothing was placed: try again.",
      );
    const checkDeadline = () => {
      wait.signal.throwIfAborted();
      // A suspended page can resume a promise before its timer runs.
      if (Date.now() >= deadline) throw timeout();
    };
    const timer = setTimeout(() => wait.abort(timeout()), budget);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      for (;;) {
        checkDeadline();
        const next = await abortable(
          this.sync().catch((error) => {
            lastFailure = error;
            return undefined;
          }),
          wait.signal,
        );
        if (next) lastFailure = undefined;
        checkDeadline();
        const found = next?.committedRoot(index + 1);
        if (next && found)
          return { view: next, root: { ...found, fresh: false } };
        await pause(this.options.pollMilliseconds ?? 2000, wait.signal);
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  /**
   * The oldest committed root over the note at `index`, once it is seven days old (§1.7). A
   * refund can never name the current root: its inline commit would date the root now, and the
   * pool refuses that as too early. While no committed root holds the note, its seven days have
   * not started: a signer commits one now (`commitRoot()`, its gas the signer's); without one, the
   * next action anyone proves against the pool's current root commits one.
   */
  private async refundRoot(
    view: PoolView,
    index: number,
    signer?: Signer,
  ): Promise<ProofRoot> {
    const root = view.firstRoot(index + 1);
    if (!root) {
      if (!signer)
        throw new RefundNotReadyError(BigInt(view.time) + REFUND_DELAY, false);
      await this.send(signer, {
        to: this.poolAddress,
        data: SEAL_POOL.encodeFunctionData("commitRoot"),
      });
      const next = await this.sync();
      throw new RefundNotReadyError(BigInt(next.time) + REFUND_DELAY);
    }
    const from = (await this.pool.rootTime(root.root)) + REFUND_DELAY;
    if (from > BigInt(view.time)) throw new RefundNotReadyError(from);
    return { ...root, fresh: false };
  }

  /**
   * `relay`, quoted again with the inline commit priced in when a proof over `inputs` names the
   * pool's current root and its quote did not price one (`newRoot`). Unchanged otherwise: a quote
   * that priced a commit the proof turns out not to need is paid as quoted. The new quote may
   * charge no more than `relay.maxFee`, else `relay`'s own fee: the fee the person reviewed is
   * the most the action pays (`RelayFeeRoseError`).
   */
  private async relayFor(
    view: PoolView,
    inputs: readonly HeldNote[],
    relay: PositionActionRelay | undefined,
  ) {
    if (!relay || relay.newRoot || !inputs.length) return relay;
    const max = Math.max(...inputs.map((n) => n.index));
    if (view.committedRoot(max + 1)) return relay;
    if (!relay.requote)
      throw new Error(
        "The relayer's fee doesn't cover these notes yet: ask it for a new quote.",
      );
    const next = await relay.requote(true);
    const allowed = relay.maxFee ?? relayCharge(relay);
    if (relayCharge(next) > allowed)
      throw new RelayFeeRoseError(allowed, relayCharge(next));
    return next;
  }

  /**
   * The root a proof names and each input's path to it, from the pool's tree the helpers keep
   * between proofs (#370): checked against `root`, so a view whose leaves the root does not
   * hold is refused before proving.
   */
  private async membership(view: PoolView, root: ProofRoot, indices: number[]) {
    try {
      return await poolMembership(
        this.options.helpers,
        `${this.chainId}:${lower(this.poolAddress)}`,
        view.leaves,
        root,
        indices,
        this.options.signal?.(),
      );
    } catch (error) {
      // The leaves give another root than the pool's: the kept history is wrong (an RPC dropped or
      // altered a log). Drop it, so the next sync reads every log again from the RPC in use.
      if (
        error instanceof Error &&
        error.message.startsWith("The pool's root does not match its logs")
      )
        await this.history.reset();
      throw error;
    }
  }

  private expiry(view: PoolView, relay?: PositionActionRelay) {
    // A relayed action binds the quote's deadline exactly.
    if (relay) return Number(relay.deadline);
    return view.time + (this.options.expirySeconds ?? EXPIRY_SECONDS);
  }

  private async proveTransact(witness: TransactWitness) {
    this.progress("proving");
    const reply = await this.options.prove("transact", witness);
    const r = reply.result;
    if (
      !this.options.proofsVerifiedByProver &&
      !this.options.helpers.verifyTransact(r.proof, r.publicValues)
    )
      throw new Error("The transact proof does not verify");
    this.options.onProof?.("transact", reply);
    return reply;
  }

  private async proveBatch(witness: TransactWitness) {
    this.progress("proving");
    const reply = await this.options.prove("batch", witness);
    const r = reply.result;
    if (r.method !== "batch")
      throw new Error("The prover returned a direct proof for a batch slot");
    if (
      !this.options.proofsVerifiedByProver &&
      !this.options.helpers.verifyBatch(r.proof, r.publicValues)
    )
      throw new Error("The batch slot proof does not verify");
    this.options.onProof?.("batch", reply);
    return reply;
  }

  private async proveConsolidate(witness: ConsolidateWitness) {
    this.progress("proving");
    const reply = await this.options.prove("consolidate", witness);
    const r = reply.result;
    if (
      !this.options.proofsVerifiedByProver &&
      !this.options.helpers.verifyConsolidate(r.proof, r.publicValues)
    )
      throw new Error("The consolidation proof does not verify");
    this.options.onProof?.("consolidate", reply);
    return reply;
  }

  /** A memo that carries no note, sealed to the account itself. */
  private cover() {
    return coverMemo(this.keys.viewing.publicKey);
  }

  /**
   * Proves a transact over `inputs`, records it in flight, and sends it: through `relay`, or with
   * `signer` to `call.to` (the pool by default). The root is the newest committed one when it
   * holds the notes, else the pool's current root, committed inline (`rootNow`); a refund's is
   * its seven-day-old root, an order's (`later`) a committed one. A proof against the current root
   * that a leaf landing first left behind is proved again, at most `STALE_ROOT_RETRIES` times.
   */
  private async spend(options: {
    view: PoolView;
    inputs: HeldNote[];
    /** `intent` and other proofs that are only proved here (`proveOnly`) are never recorded. */
    operation: InFlightOperation | "intent";
    signer?: Signer;
    relay?: PositionActionRelay;
    sponsor?: MarginSponsor;
    witness: Partial<TransactWitness>;
    memo?: string;
    refund?: boolean;
    conversionPrecommitment?: string;
    /** The sent payment this proof makes, saved before it is submitted. */
    sent?: (r: TransactResult | BatchSlotResult) => SentPayment;
    /** An adapter call built from the proof; the pool's own call by default. */
    call?: (r: TransactResult) => { to: string; data: string };
    /** Prove only: record nothing and send nothing. */
    proveOnly?: boolean;
    /** The root to name, chosen by the caller (a consolidation's fee transact shares its root). */
    root?: ProofRoot;
    /**
     * Runs later (an order): names a committed root, and `commit` sends one first when none
     * holds the notes.
     */
    later?: boolean;
    commit?: () => Promise<unknown>;
  }): Promise<{
    result: TransactResult | BatchSlotResult;
    memo: string;
    ms: number;
    view: PoolView;
    root: ProofRoot;
    transactionHash?: string;
    batch?: BatchSlotQueued;
  }> {
    const { inputs, relay } = options;
    const batch = relay?.route === "batch";
    if (batch && (!isBatchable(options.operation) || options.call))
      throw new Error(`A ${options.operation} is never batched`);
    if (batch && options.witness.actionHash !== undefined)
      throw new Error("A batch slot binds the batch tag, not an action");
    if (inputs.length < 1 || inputs.length > 2)
      throw new Error("A transact spends one or two notes");
    if (new Set(inputs.map((n) => BigInt(n.position))).size !== 1)
      throw new Error("A transact spends one position");
    if (
      relay?.feePosition !== undefined &&
      BigInt(relay.feePosition) !== BigInt(inputs[0].position)
    )
      throw new Error("The relayer's fee is quoted in another position");
    const max = Math.max(...inputs.map((n) => n.index));
    let view = options.view;
    const memo = options.memo ?? this.cover();
    for (let attempt = 0; ; attempt++) {
      let root: ProofRoot;
      if (options.root) root = options.root;
      else if (options.refund)
        root = await this.refundRoot(view, max, options.signer);
      else if (options.later)
        ({ view, root } = await this.rootCommitted(view, max, options.commit));
      else root = await this.rootNow(view, max);
      if (root.fresh && relay && !relay.newRoot)
        throw new Error(
          "The relayer's fee doesn't cover these notes yet: ask it for a new quote.",
        );
      // A slot naming the current root settles only while no leaf lands before its batch commits
      // it: it may not wait longer than an hour (the relayer's clock may run a little ahead).
      if (
        batch &&
        root.fresh &&
        relay!.deadline >
          BigInt(view.time) + BigInt(FRESH_ROOT_BATCH_WINDOW) + FRESH_ROOT_SLACK
      )
        throw new Error(
          "These notes are newer than every committed root, so the batch can wait at most an hour for them: choose 1 hour.",
        );
      const witness: TransactWitness = {
        chainId: Number(this.chainId),
        pool: this.poolAddress,
        expiry: this.expiry(view, relay),
        words: this.words,
        in: inputs.map((n) => n.file),
        inIndex: inputs.map((n) => n.index),
        ...(await this.membership(
          view,
          root,
          inputs.map((n) => n.index),
        )),
        ...(relay ? { relayer: getAddress(relay.executor) } : {}),
        ...(relay?.fee
          ? {
              feePre: relay.fee.precommitment,
              feeShares: relay.fee.shares.toString(),
            }
          : {}),
        ...(options.refund ? { refund: true } : {}),
        memo,
        ...options.witness,
      };
      const reply = batch
        ? await this.proveBatch(witness)
        : await this.proveTransact(witness);
      const result: TransactResult | BatchSlotResult = reply.result;
      if (lower(result.root) !== lower(root.root))
        throw new Error("The pool's root does not match its logs: sync again");
      if (lower(result.nf[0]) !== inputs[0].nf)
        throw new Error("The proof spends another note than planned");
      if (options.proveOnly || options.operation === "intent")
        return { result, memo, ms: reply.ms, view, root };
      const call =
        result.method === "batch"
          ? // A batch slot has no call of its own: the relayer settles it in its batch.
            { to: this.poolAddress, data: "0x" }
          : (options.call?.(result) ?? {
              to: this.poolAddress,
              data: result.calldata,
            });
      try {
        const sent = await this.dispatch({
          operation: options.operation,
          nullifiers: result.nf,
          commitments: result.cm,
          notes: inputs.map((n) => n.cm),
          deadline: BigInt(result.expiry),
          proof: result,
          memo,
          signer: options.signer,
          // Prepare the exact fee and obtain consent before reserving notes.
          // Dispatch persists the spend before the signed opening can be sent.
          relay: options.sponsor
            ? {
                executor: options.sponsor.address,
                deadline: BigInt(result.expiry),
                newRoot: true,
                submit: await options.sponsor.prepare(call),
              }
            : relay,
          call,
          conversionPrecommitment: options.conversionPrecommitment,
          ...(options.sent ? { sent: options.sent(result) } : {}),
          ...(batch
            ? {
                resend: {
                  witness: options.witness,
                  ...(options.refund ? { refund: true as const } : {}),
                },
              }
            : {}),
        });
        return {
          result,
          memo,
          ms: reply.ms,
          view,
          root,
          transactionHash: sent.transactionHash,
          ...(sent.batch ? { batch: sent.batch } : {}),
        };
      } catch (error) {
        if (!(await this.reprove(error, root, attempt, inputs))) throw error;
        view = await this.sync();
      }
    }
  }

  /**
   * Whether a proof refused with `error` is proved again: it named the pool's current root (not
   * one the caller chose), a leaf landed first and left that root behind (`staleRoot`), it has
   * been proved fewer than `STALE_ROOT_RETRIES` times again, and its notes are still unspent.
   */
  private async reprove(
    error: unknown,
    root: ProofRoot,
    attempt: number,
    inputs: readonly HeldNote[],
  ) {
    if (!root.fresh || attempt >= STALE_ROOT_RETRIES || !staleRoot(error))
      return false;
    const view = await this.sync();
    return inputs.every((n) => !view.isSpent(n.nf));
  }

  /** Records an action in flight, then sends it; follows the chain until it lands. */
  private async dispatch(options: {
    operation: InFlightOperation;
    nullifiers: string[];
    commitments: string[];
    notes: string[];
    deadline: bigint;
    proof: TransactResult | BatchSlotResult | ConsolidateResult;
    memo: string;
    /** A relayed consolidation's fee transact, sent first. */
    paying?: { proof: TransactResult; memo: string };
    conversionPrecommitment?: string;
    signer?: Signer;
    relay?: PositionActionRelay;
    call: { to: string; data: string };
    /** A batch slot's witness fields, for `sendNow`. */
    resend?: InFlightRecord["resend"];
    /** The payment it makes to another key, saved with the record. */
    sent?: SentPayment;
  }): Promise<{ transactionHash?: string; batch?: BatchSlotQueued }> {
    const { paying } = options;
    let call: typeof options.call & { gasLimit?: bigint } = options.call;
    if (options.operation === "withdraw" && !options.relay && options.signer) {
      // An Aave redemption can cost more in the inclusion block. Estimate
      // before reserving notes so a failed RPC call leaves nothing in flight.
      const estimate = await options.signer.estimateGas({ ...call, value: 0n });
      call = { ...call, gasLimit: walletGasLimit(estimate, this.chainId) };
    }
    const nullifiers = [...(paying?.proof.nf ?? []), ...options.nullifiers].map(
      lower,
    );
    const commitments = [
      ...(paying?.proof.cm ?? []),
      ...options.commitments,
    ].map(lower);
    const id = inFlightId(nullifiers, commitments);
    const prior = this.state.inFlight.find((r) => r.id === id);
    const before = prior && structuredClone(prior);
    const now = Date.now();
    upsertInFlight(this.state.inFlight, {
      id,
      operation: options.operation,
      state: "proved",
      createdAt: now,
      updatedAt: now,
      deadline: options.deadline,
      nullifiers,
      commitments,
      notes: options.notes.map(lower),
      via: options.relay ? "relayer" : "wallet",
      relayer: options.relay?.executor,
      ...(options.relay?.quoteId ? { quoteId: options.relay.quoteId } : {}),
      ...(options.relay?.route === "batch"
        ? { route: "batch" as const, resend: options.resend }
        : {}),
      request: {
        operation: options.operation,
        proof: options.proof,
        memo: options.memo,
        ...(paying ? { paying } : {}),
        ...(options.conversionPrecommitment !== undefined
          ? { conversionPrecommitment: options.conversionPrecommitment }
          : {}),
      },
    });
    // Saved before anything is submitted: the payment can land however this ends, and the words
    // can't rebuild the opening that reclaims it.
    if (options.sent) this.keepSent(options.sent);
    try {
      await this.save();
      if (options.relay) this.progress("relay");
      else {
        if (!options.signer) throw new Error("Give a signer or a relayer");
        // A holder can exit with the memo store offline. Only cover goes out for
        // withdrawals and their consolidations. A payment waits for the store's `put`: one that
        // rejects stops it, one that resolves lets it go. The web app's store resolves when it
        // couldn't store the memo, and marks the payment undelivered (seal-wallet.ts).
        const publish = async () => this.options.memos?.put(options.memo);
        if (
          options.operation === "withdraw" ||
          options.operation === "consolidate"
        )
          void publish().catch(() => {});
        else await publish();
      }
      await this.markInFlight(id, "submitted");
    } catch (error) {
      // Nothing has left for the signer or relay yet. Undo this attempt in memory, whatever its
      // operation, even if the store is still unavailable. Preserve any earlier submission.
      await this.undoAttempt(id, before).catch(() => {});
      throw error;
    }
    let transactionHash: string | undefined;
    if (options.relay) {
      // Whatever it answers, the relayer now holds a proof that can land until its deadline. A
      // refusal keeps the record, its payment and its notes, as a lost connection does.
      const sent = await options.relay.submit(
        relayOperation(options.operation),
        options.proof,
        options.memo,
        paying,
        options.conversionPrecommitment,
      );
      transactionHash = transactionHashOf(sent?.transactionHash);
      if (transactionHash)
        await this.markInFlight(id, "broadcast", { transactionHash });
      if (options.relay.route === "batch")
        // Queued: it settles with the relayer's batch, up to its deadline (`followBatch`).
        return {
          batch: {
            inFlightId: id,
            quoteId: options.relay.quoteId,
            deadline: options.deadline,
            ...(sent?.status ? { status: sent.status } : {}),
            ...(options.relay.tier ? { tier: options.relay.tier } : {}),
            ...(options.relay.timeoutSeconds
              ? { window: options.relay.timeoutSeconds }
              : {}),
          },
        };
      this.progress("confirming");
      const view = await this.landed(id, commitments, options.deadline);
      // The chain knows the final hash even if the relay omitted it or the transaction was repriced.
      transactionHash =
        transactionHashOf(view.spentBy(nullifiers[0])) ?? transactionHash;
    } else {
      transactionHash = await this.send(options.signer!, call, id);
      this.progress("syncing");
      await this.sync();
    }
    return { transactionHash };
  }

  /** Follows the chain until every commitment of a relayed action is in the pool. */
  private async landed(
    id: string,
    commitments: string[],
    deadline: bigint,
    signal?: AbortSignal,
  ) {
    for (;;) {
      signal?.throwIfAborted();
      const view = await abortable(this.sync(), signal);
      signal?.throwIfAborted();
      if (commitments.every((cm) => view.indexOf(cm) !== undefined))
        return view;
      if (BigInt(view.time) > deadline) {
        await this.cancelInFlight(id);
        throw new Error(
          "The relayed action expired before it landed. Nothing moved.",
        );
      }
      await pause(this.options.pollMilliseconds ?? 2000, signal);
    }
  }

  /**
   * Track a wallet spend through signing, broadcast and confirmation. It names the pool's network,
   * so a wallet on another one refuses it rather than sending it there.
   */
  private async send(
    signer: Signer,
    call: { to: string; data: string; value?: bigint; gasLimit?: bigint },
    id?: string,
  ): Promise<string> {
    this.progress("wallet");
    let tx;
    try {
      tx = await signer.sendTransaction({
        ...call,
        value: call.value ?? 0n,
        chainId: this.chainId,
      });
    } catch (error) {
      if (!id) throw error;
      const sent = sentTransactionHash(error);
      if (sent)
        await this.markInFlight(id, "broadcast", { transactionHash: sent });
      else if (staleRoot(error)) await this.dropInFlight(id);
      else if (
        error instanceof WrongNetworkError ||
        isError(error, "ACTION_REJECTED") ||
        isError(error, "INSUFFICIENT_FUNDS") ||
        (isError(error, "CALL_EXCEPTION") && error.action === "estimateGas")
      )
        await this.releaseInFlight(id, true);
      // An interrupted request may still reach the wallet. Keep the
      // submitted record and its bounded grace period until sync resolves it.
      throw error;
    }

    // A reload or RPC failure during wait() must not lose a broadcast.
    if (id)
      await this.markInFlight(id, "broadcast", { transactionHash: tx.hash });
    this.progress("confirming");
    let receipt;
    try {
      receipt = await tx.wait();
    } catch (error) {
      if (isError(error, "TRANSACTION_REPLACED")) {
        if (error.cancelled || error.reason !== "repriced") {
          if (id && error.receipt) await this.releaseInFlight(id, true);
          throw error;
        }
        // A fee bump mined the same call under a different hash.
        receipt = error.receipt;
      } else {
        if (
          id &&
          isError(error, "CALL_EXCEPTION") &&
          error.receipt?.status === 0
        )
          await this.releaseInFlight(id, true);
        throw error;
      }
    }
    if (id && receipt && receipt.hash !== tx.hash)
      await this.markInFlight(id, "broadcast", {
        transactionHash: receipt.hash,
      });
    if (receipt?.status === 0) {
      if (id) await this.releaseInFlight(id, true);
      throw new Error(`Transaction ${receipt.hash} reverted`);
    }
    if (receipt?.status !== 1)
      throw new Error(`No confirmed receipt for transaction ${tx.hash}`);
    return receipt.hash;
  }

  /**
   * Merges up to eight ordinary notes of one position into one (§6). Through a relayer, a
   * transact first pays its fee note from one more note of the position (the smallest outside the
   * merge, else the smallest of it), and both go in one submission. Both name one root: when any
   * of their notes is newer than the newest committed root, the pool's current root, which the
   * fee transact commits inline and the consolidation then finds committed.
   */
  private async consolidateNotes(
    view: PoolView,
    merged: HeldNote[],
    signer?: Signer,
    relay?: PositionActionRelay,
  ): Promise<{ view: PoolView; step: ConsolidationResult }> {
    for (let attempt = 0; ; attempt++) {
      let notes = merged;
      let payer: HeldNote | undefined;
      let paying: { proof: TransactResult; memo: string } | undefined;
      if (relay) {
        if (!relay.fee)
          throw new Error("A relayed consolidation pays a fee note");
        // The fee note's payer, and a quote that prices the commit when their root is new.
        for (;;) {
          const fee = relay.fee!.shares;
          const others = this.spendable(view, merged[0].position)
            .filter(
              (n) =>
                !merged.some((m) => m.index === n.index) && n.shares >= fee,
            )
            .sort((a, b) =>
              a.shares < b.shares ? -1 : a.shares > b.shares ? 1 : 0,
            );
          payer = others[0];
          notes = merged;
          if (!payer) {
            const inside = [...merged]
              .filter((n) => n.shares >= fee)
              .sort((a, b) =>
                a.shares < b.shares ? -1 : a.shares > b.shares ? 1 : 0,
              );
            payer = inside[0];
            if (!payer || merged.length < 3)
              throw new Error(
                "No note of this position pays the relayer's consolidation fee",
              );
            notes = merged.filter((n) => n.index !== payer!.index);
          }
          const next = await this.relayFor(view, [...notes, payer], relay);
          if (next === relay) break;
          relay = next!;
        }
      }
      if (notes.length < 2 || notes.length > MAX_CONSOLIDATE_INPUTS)
        throw new Error("A consolidation merges two to eight notes");
      const all = payer ? [...notes, payer] : notes;
      const root = await this.rootNow(
        view,
        Math.max(...all.map((n) => n.index)),
      );
      if (root.fresh && relay && !relay.newRoot)
        throw new Error(
          "The relayer's fee doesn't cover these notes yet: ask it for a new quote.",
        );
      if (relay && payer) {
        const proved = await this.spend({
          view,
          inputs: [payer],
          operation: "consolidate",
          relay,
          witness: { hintOp: "split" },
          proveOnly: true,
          root,
        });
        if (proved.result.method === "batch")
          throw new Error("A consolidation's fee transact is never batched");
        paying = { proof: proved.result, memo: proved.memo };
      }
      const memo = this.cover();
      const reply = await this.proveConsolidate({
        chainId: Number(this.chainId),
        pool: this.poolAddress,
        expiry: this.expiry(view, relay),
        words: this.words,
        in: notes.map((n) => n.file),
        inIndex: notes.map((n) => n.index),
        ...(await this.membership(
          view,
          root,
          notes.map((n) => n.index),
        )),
        memo,
        ...(relay ? { relayer: getAddress(relay.executor) } : {}),
      });
      const result = reply.result;
      if (lower(result.root) !== lower(root.root))
        throw new Error("The pool's root does not match its logs: sync again");
      let transactionHash: string | undefined;
      try {
        ({ transactionHash } = await this.dispatch({
          operation: "consolidate",
          nullifiers: result.nf,
          commitments: [result.cm],
          notes: [
            ...notes.map((n) => n.cm),
            ...(paying ? [paying.proof.nf[0]] : []),
          ],
          deadline: BigInt(result.expiry),
          proof: result,
          memo,
          paying,
          signer,
          relay,
          call: { to: this.poolAddress, data: result.calldata },
        }));
      } catch (error) {
        if (!(await this.reprove(error, root, attempt, all))) throw error;
        view = await this.sync();
        continue;
      }
      return {
        view: await this.view(),
        step: {
          transactionHash,
          proof: result,
          ms: reply.ms,
          notes: notes.length,
          shares: sumShares(notes),
        },
      };
    }
  }

  /**
   * One or two notes of `position` holding `amount(relay)` (the amount and, when the inputs pay it,
   * the relayer's fee): consolidates the largest eight first while only more notes together hold
   * it (seal-cli's `inputs_for`). Through a relayer each consolidation needs its own quote
   * (`relay.next`). Returns the relay to prove with: `relay`, or its quote again with the inline
   * commit priced in when the inputs name the pool's current root (`relayFor`).
   */
  private async inputsFor(
    view: PoolView,
    position: string,
    amount: (relay: PositionActionRelay | undefined) => bigint,
    signer: Signer | undefined,
    relay: PositionActionRelay | undefined,
    steps: ConsolidationResult[],
    named?: readonly string[],
  ): Promise<{
    view: PoolView;
    inputs: HeldNote[];
    relay: PositionActionRelay | undefined;
  }> {
    for (;;) {
      const shares = amount(relay);
      let inputs: HeldNote[] | undefined;
      if (named) {
        inputs = namedNotes(this.spendable(view, position), named);
        if (
          inputs.length < 1 ||
          inputs.length > 2 ||
          sumShares(inputs) < shares
        )
          throw new Error(
            "Name one or two spendable notes that hold the amount",
          );
      } else {
        const notes = this.spendable(view, position);
        inputs = this.pick(view, position, notes, shares);
        if (!inputs) {
          if (relay && !relay.next) throw new NeedsConsolidationError(position);
          const eight = notes.slice(0, MAX_CONSOLIDATE_INPUTS);
          const merged = await this.consolidateNotes(
            view,
            eight,
            signer,
            relay &&
              (await relay.next!("consolidate", position, {
                newRoot: !view.committedRoot(
                  Math.max(...eight.map((n) => n.index)) + 1,
                ),
              })),
          );
          steps.push(merged.step);
          view = merged.view;
          continue;
        }
      }
      const next = await this.relayFor(view, inputs, relay);
      if (next === relay) return { view, inputs, relay };
      // Quoted again with the commit: its fee is higher, so the inputs are picked again.
      relay = next;
    }
  }

  /**
   * The `credit.rho` owner of the action whose first nullifier is `nf0`: index 0 for an intent's
   * or a conversion's credit, indices 1 to `RFQ_DESKS - 1` for RFQ desks (§1.2).
   */
  private creditPre(nf0: string, index = 0) {
    const { helpers } = this.options;
    return helpers.precommitment(
      this.pk,
      helpers.noteSecret(
        this.words,
        this.chainId,
        this.poolAddress,
        "credit.rho",
        nf0,
        index,
      ),
    );
  }

  // ------------------------------------------------------------------- actions

  /** Public commitment and recovery hint for a deposit funded by another signer or a relayer. */
  prepareDepositNote() {
    const note = this.options.helpers.depositNote(
      this.words,
      this.chainId,
      this.poolAddress,
    );
    if (!note.pre) throw new Error("Could not prepare a deposit note");
    return { precommitment: note.pre, hint: note.depositHint ?? ZeroHash };
  }

  /**
   * Deposits `assets` of the position's token into a note of the account, with the deposit hint
   * that lets the words find it (§4.13). ETH is sent as value; an ERC-20 is approved first.
   */
  async deposit(
    signer: Signer,
    position: string,
    assets: bigint,
    minimumShares: bigint,
  ) {
    return this.exclusive(async () => {
      if (assets <= 0n) throw new Error("Deposit a positive amount");
      const { token, mode } = positionOf(position);
      this.position(position);
      const modeId = mode === "aave" ? 1 : 0;
      const note = this.prepareDepositNote();
      if (token !== ZeroAddress) {
        const owner = await signer.getAddress();
        const erc20 = new Contract(token, ERC20, this.options.rpc);
        const allowance: bigint = await erc20.allowance(
          owner,
          this.poolAddress,
        );
        if (allowance < assets) {
          this.progress("approve");
          if (allowance !== 0n)
            await this.send(signer, {
              to: token,
              data: ERC20.encodeFunctionData("approve", [this.poolAddress, 0n]),
            });
          await this.send(signer, {
            to: token,
            data: ERC20.encodeFunctionData("approve", [
              this.poolAddress,
              assets,
            ]),
          });
        }
      }
      const quote: bigint = await this.pool.previewDeposit(
        token,
        modeId,
        assets,
      );
      if (quote < minimumShares)
        throw new Error(
          `The deposit now gets ${quote} shares, fewer than the minimum ${minimumShares}`,
        );
      const deposit = {
        to: this.poolAddress,
        data: SEAL_POOL.encodeFunctionData("deposit", [
          token,
          assets,
          note.precommitment,
          modeId,
          note.hint,
        ]),
        value: token === ZeroAddress ? assets : 0n,
      };
      // An intervening append can change the tree writes needed by the deposit.
      const estimatedGas = await signer.estimateGas(deposit);
      const hash = await this.send(signer, {
        ...deposit,
        gasLimit: walletGasLimit(estimatedGas, this.chainId),
      });
      const receipt = await this.options.rpc.getTransactionReceipt(hash);
      const event = receipt?.logs
        .filter((l) => lower(l.address) === this.poolAddress)
        .map((l) => SEAL_POOL.parseLog(l))
        .find((l) => l?.name === "Deposit");
      if (!event) throw new Error("The deposit's log is missing");
      this.progress("syncing");
      await this.sync();
      return {
        transactionHash: hash,
        commitment: lower(event.args.commitment),
        index: Number(event.args.index),
        shares: BigInt(event.args.shares),
        hint: note.hint,
      };
    });
  }

  /**
   * Withdraws `shares` of `position` to `recipient`. A relayed withdrawal pays the relayer's public
   * fee from the payout. `minAssets` checks the gross quote before proving. The reserve
   * may change before inclusion. The proof binds shares and the public fee.
   * `notes` names its one or two inputs by commitment (`partitionInputs`), else they are picked.
   */
  async withdraw(
    signer: Signer | undefined,
    position: string,
    shares: bigint,
    recipient: string,
    minAssets: bigint,
    relay?: PositionActionRelay,
    { notes }: { notes?: readonly string[] } = {},
  ): Promise<SpendResult> {
    return this.exclusive(async () => {
      if (shares <= 0n) throw new Error("Withdraw a positive number of shares");
      const steps: ConsolidationResult[] = [];
      const start = await this.sync();
      const found = await this.inputsFor(
        start,
        position,
        () => shares,
        signer,
        relay,
        steps,
        notes,
      );
      const { view, inputs } = found;
      relay = found.relay;
      const quote = payoutAssets(
        await readPayoutQuote(this.options, position, shares),
        recipient,
        relay,
      );
      if (quote < minAssets)
        throw new Error(
          `The withdrawal now pays ${quote}, less than the minimum ${minAssets}`,
        );
      const out = await this.spend({
        view,
        inputs,
        operation: "withdraw",
        signer,
        relay,
        witness: {
          publicOut: shares.toString(),
          recipient: getAddress(recipient),
          ...(relay?.publicFee ? { fee: relay.publicFee.toString() } : {}),
          hintOp: "withdraw",
        },
      });
      return { ...out, proof: out.result, consolidations: steps };
    });
  }

  /** Fund an isolated account. Only a new controller derives its salt from
   * the first nullifier. Never reveal that salt to the RPC before proving. */
  async fundMargin(
    signer: Signer,
    source: string,
    shares: bigint,
    order: MarginFund,
    sponsor?: MarginSponsor,
  ) {
    return this.exclusive(async () => {
      const adapter = this.options.adapters?.margin;
      if (!adapter)
        throw new Error("This deployment has no SEAL margin adapter.");
      if (
        sponsor &&
        ("account" in order ||
          getAddress(sponsor.address) !== this.options.adapters?.marginSponsor)
      )
        throw new Error("Unknown margin sponsor.");
      const view = await this.sync();
      if (shares <= 0n || order.deadline <= view.time)
        throw new Error("Review the margin amount and deadline again.");
      const sourceToken = positionOf(source).token;
      const input = marginInput(order);
      if (
        getAddress(input) !==
        (sourceToken === ZeroAddress
          ? getAddress(await this.pool.weth())
          : sourceToken)
      )
        throw new Error("The position cannot fund this margin trade.");
      const quote = await readPayoutQuote(this.options, source, shares);
      if (quote.assets < order.margin)
        throw new Error("The withdrawal no longer covers the margin.");
      // Never send additional consolidation transactions as part of an opening.
      const inputs = this.pick(
        view,
        source,
        this.spendable(view, source),
        shares,
      );
      if (!inputs) throw new NeedsConsolidationError(source);
      const salt = "account" in order ? order.salt : inputs[0].nf;
      const { action, actionHash, signature } = await this.authorizeMargin(
        adapter,
        salt,
        order,
        sourceToken,
        sponsor?.address,
      );
      const call = (proof: TransactResult) => ({
        to: adapter,
        data: POOL_MARGIN.encodeFunctionData("fund", [
          action,
          signature,
          {
            proof: proof.proof,
            pv: proof.publicValues,
            memoHash: proof.memoHash,
            hint: proof.hint,
          },
        ]),
      });
      const result = await this.spend({
        view,
        inputs,
        signer,
        operation: "withdraw",
        witness: {
          publicOut: shares.toString(),
          recipient: adapter,
          actionHash,
          expiry: action.deadline,
          ...(sponsor ? { relayer: getAddress(sponsor.address) } : {}),
          hintOp: "withdraw",
        },
        call,
        sponsor,
      });
      return {
        account: action.account,
        transactionHash: result.transactionHash,
      };
    });
  }

  /** Settle a partial or full exit into a fresh, recoverable idle note. */
  async closeMargin(
    signer: Signer,
    adapter: string,
    order: MarginClose | MarginReduce,
    token: string,
  ) {
    return this.exclusive(async () => {
      const listed = [
        this.options.adapters?.margin,
        ...(this.options.adapters?.previousMargins ?? []),
      ];
      if (!listed.some((a) => a && getAddress(a) === getAddress(adapter)))
        throw new Error("Unknown SEAL margin adapter.");
      if (
        "withdrawAmount" in order &&
        (!this.options.adapters?.margin ||
          getAddress(adapter) !== getAddress(this.options.adapters.margin))
      )
        throw new Error(
          "This adapter is only available for closing positions.",
        );
      if (
        getAddress(order.collateral) !==
        (token === ZeroAddress
          ? getAddress(await this.pool.weth())
          : getAddress(token))
      )
        throw new Error("The settlement token must match the collateral.");
      const { action, signature } = await this.authorizeMargin(
        adapter,
        order.salt,
        order,
        token,
      );
      const call = {
        to: adapter,
        data: POOL_MARGIN.encodeFunctionData("settle", [action, signature]),
        value: 0n,
      };
      // Both the Aave repayment and the deposit of the proceeds can cost
      // more in the inclusion block than they did during estimation.
      const estimate = await signer.estimateGas(call);
      const transactionHash = await this.send(signer, {
        ...call,
        gasLimit: walletGasLimit(estimate, this.chainId),
      });
      this.progress("syncing");
      await this.sync();
      return { transactionHash };
    });
  }

  private async authorizeMargin(
    adapter: string,
    salt: string,
    order: MarginOrder,
    token: string,
    sponsor?: string,
  ) {
    this.position(positionId(token, "idle"));
    const contract = new Contract(adapter, POOL_MARGIN, this.options.rpc);
    const [pool, implementation] = await Promise.all([
      contract.POOL(),
      contract.IMPLEMENTATION(),
    ]);
    if (getAddress(pool) !== getAddress(this.poolAddress))
      throw new Error("The margin adapter belongs to another pool.");
    const seed = rootSeed(this.words);
    const key = rootKey(seed, ROOT_LABELS.margin);
    try {
      const controller = marginController(key, this.chainId, adapter, salt);
      const account = marginAccount(
        adapter,
        implementation,
        controller.address,
        salt,
      );
      const action = marginAction(
        order,
        controller.address,
        account,
        salt,
        {
          ...this.prepareDepositNote(),
          token,
        },
        sponsor,
      );
      await checkMarginEdit(this.options.rpc, order);
      return await signPoolMargin(this.chainId, adapter, controller, action);
    } finally {
      seed.fill(0);
      key.fill(0);
    }
  }

  /**
   * Pays `shares` of `position` as a pending note (§1.7): to a SEAL address's key, which the
   * receiver claims and the sender may reclaim after seven days, or to a payment link (`"link"`),
   * a one-time key whose file the holder imports and claims. Returns the payment file. `notes`
   * names its one or two inputs by commitment (`partitionInputs`), else they are picked.
   */
  async transfer(
    signer: Signer | undefined,
    position: string,
    shares: bigint,
    to: PositionTransferRecipient,
    relay?: PositionActionRelay,
    { notes }: { notes?: readonly string[] } = {},
  ) {
    return this.exclusive(async () => {
      if (shares <= 0n) throw new Error("Pay a positive number of shares");
      const steps: ConsolidationResult[] = [];
      const start = await this.sync();
      const found = await this.inputsFor(
        start,
        position,
        (r) => shares + (r?.fee?.shares ?? 0n),
        signer,
        relay,
        steps,
        notes,
      );
      const { view, inputs } = found;
      relay = found.relay;
      // A link's keys come from its first input's nullifier (SPEC §1.2), and a batch slot returns
      // before it settles: a slot that never settled would leave those keys to the note's next link.
      if (to === "link" && relay?.route === "batch")
        throw new Error("A payment link goes on the direct route");
      const id = positionHex(position);
      const { helpers } = this.options;
      let memo: string | undefined;
      let witness: Partial<TransactWitness>;
      if (to === "link")
        witness = { toLink: true, toShares: shares.toString() };
      else {
        const receiver = recipientAddress(to);
        const rho = helpers.noteSecret(
          this.words,
          this.chainId,
          this.poolAddress,
          "payment.rho",
          inputs[0].nf,
          0,
        );
        const pre = helpers.pendPre(receiver.pk, this.pk, rho);
        // The memo carries the note's refund key and rho, so the receiver claims it with its own
        // key and no payment file (role 5, SPEC §4.13).
        memo = sealNoteMemo(
          receiver.viewingKey,
          this.chainId,
          this.poolAddress,
          {
            position: id,
            shares,
            precommitment: pre,
            pending: { refundPk: this.pk, rho },
          },
        );
        witness = { toPendingPk: receiver.pk, toShares: shares.toString() };
      }
      const out = await this.spend({
        view,
        inputs,
        operation: "transfer",
        signer,
        relay,
        witness,
        memo,
        sent: (result) => {
          const note = to === "link" ? result.linkNote : result.paymentNote;
          if (!note?.recipientPk || !note.refundPk || !note.rho)
            throw new Error("The prover returned no payment note");
          return {
            kind: to === "link" ? "link" : "pending",
            position: id,
            shares: shares.toString(),
            cm: lower(result.cm[0]),
            pending: {
              recipientPk: note.recipientPk,
              refundPk: note.refundPk,
              rho: note.rho,
            },
            ...(to === "link" ? { linkSk: note.sk } : {}),
            ...(memo ? { memo } : {}),
          };
        },
      });
      const record = this.sentPayment(out.result);
      return {
        ...out,
        proof: out.result,
        consolidations: steps,
        commitment: record.cm,
        file: this.paymentFile(record),
      };
    });
  }

  /**
   * A final payment: an ordinary note to `out(TAG_PRE ‖ pk ‖ blind)` with the SEAL address's `pk` and
   * a blind drawn for this payment (§1.4), so equal payments to one address get unrelated
   * commitments. Its memo (role 6), sealed to the address's viewing key, carries the note and the
   * blind, so the receiver finds it in the memo store and spends it with no claim; the file carries
   * the same for delivery by hand. It cannot be reclaimed. The sender knows the note's opening but
   * not its nullifier, which needs the receiver's `sk`. `notes` names its one or two inputs by
   * commitment (`partitionInputs`), else they are picked.
   */
  async directSend(
    signer: Signer | undefined,
    position: string,
    shares: bigint,
    to: PositionPaymentRecipient,
    relay?: PositionActionRelay,
    { notes }: { notes?: readonly string[] } = {},
  ) {
    return this.exclusive(async () => {
      if (shares <= 0n) throw new Error("Pay a positive number of shares");
      const recipient = recipientAddress(to);
      const steps: ConsolidationResult[] = [];
      const start = await this.sync();
      const found = await this.inputsFor(
        start,
        position,
        (r) => shares + (r?.fee?.shares ?? 0n),
        signer,
        relay,
        steps,
        notes,
      );
      const { view, inputs } = found;
      relay = found.relay;
      const id = positionHex(position);
      const blind = randomBlind();
      const pre = lower(
        this.options.helpers.precommitment(recipient.pk, blind),
      );
      const memo = sealNoteMemo(
        recipient.viewingKey,
        this.chainId,
        this.poolAddress,
        { position: id, shares, precommitment: pre, blind },
      );
      const out = await this.spend({
        view,
        inputs,
        operation: "direct",
        signer,
        relay,
        witness: {
          toPre: pre,
          toShares: shares.toString(),
          hintOp: "direct",
        },
        memo,
        sent: (result) => ({
          kind: "direct",
          position: id,
          shares: shares.toString(),
          cm: lower(result.cm[0]),
          precommitment: pre,
          recipientPk: lower(recipient.pk),
          blind,
          memo,
        }),
      });
      const record = this.sentPayment(out.result);
      return {
        ...out,
        proof: out.result,
        consolidations: steps,
        commitment: record.cm,
        file: this.paymentFile(record) as PositionDirectFile,
      };
    });
  }

  /**
   * Pays `shares` of `position` to the account itself, as one exact note (output 0), and returns
   * its commitment: for example to make an order-sized note. `notes` names the inputs.
   */
  async split(
    signer: Signer | undefined,
    position: string,
    shares: bigint,
    relay?: PositionActionRelay,
    options: { notes?: readonly string[] } = {},
  ) {
    return this.exclusive(async () => {
      const steps: ConsolidationResult[] = [];
      const start = await this.sync();
      // A relayed split pays its fee from the inputs too.
      const found = await this.inputsFor(
        start,
        position,
        (r) => shares + (r?.fee?.shares ?? 0n),
        signer,
        relay,
        steps,
        options.notes,
      );
      const { view, inputs } = found;
      relay = found.relay;
      const out = await this.spend({
        view,
        inputs,
        operation: "split",
        signer,
        relay,
        witness: { toSelf: true, toShares: shares.toString(), hintOp: "split" },
      });
      return {
        ...out,
        proof: out.result,
        consolidations: steps,
        commitment: lower(out.result.cm[0]),
      };
    });
  }

  /**
   * Claims a received pending payment (or a payment link) into an ordinary note of the account.
   * Several leaves can hold one commitment (a payer's client chooses `rho`), each its own note:
   * `nullifier` names the one to claim, else it is the first of them this account may still claim.
   */
  async claim(
    signer: Signer | undefined,
    commitment: string,
    relay?: PositionActionRelay,
    { nullifier }: { nullifier?: string } = {},
  ) {
    return this.settlePending(signer, commitment, false, relay, nullifier);
  }

  /**
   * Takes back a pending payment the account sent, once a root holding it is seven days old
   * (§1.7). Before then it throws `RefundNotReadyError` with the time it opens, and commits a root
   * over the payment if none holds it yet. `nullifier` names the note as for `claim`.
   */
  async reclaim(
    signer: Signer | undefined,
    commitment: string,
    relay?: PositionActionRelay,
    { nullifier }: { nullifier?: string } = {},
  ) {
    return this.settlePending(signer, commitment, true, relay, nullifier);
  }

  /**
   * Whether this account's key may claim the pending note `n` (`refund` false), or take it back
   * once a root holding it is seven days old. A payment to the account's own address is both: its
   * key is the receiver's and the payer's.
   */
  maySettle(n: HeldNote, refund = false): boolean {
    if (n.kind === "note") return false;
    if (n.kind === (refund ? "refundable" : "claimable")) return true;
    const key = refund ? n.file.refundPk : n.file.recipientPk;
    return (
      key !== undefined &&
      lower(key) === lower(this.pk) &&
      n.file.sk.every((x, i) => x === this.sk[i])
    );
  }

  private async settlePending(
    signer: Signer | undefined,
    commitment: string,
    refund: boolean,
    relay?: PositionActionRelay,
    nullifier?: string,
  ): Promise<SpendResult & { commitment: string }> {
    return this.exclusive(async () => {
      const view = await this.sync();
      const cm = lower(commitment);
      const held = this.notes(view).filter(
        (n) =>
          n.cm === cm && (nullifier === undefined || n.nf === lower(nullifier)),
      );
      if (!held.length) throw new Error("This account holds no such payment");
      const open = held.filter((n) => !n.spent);
      if (!open.length)
        throw new Error("This payment is already claimed or reclaimed");
      const allowed = open.filter((n) => this.maySettle(n, refund));
      if (!allowed.length)
        throw new Error(
          `This account may not ${refund ? "reclaim" : "claim"} this payment`,
        );
      // A note an action in flight already spends is taken only when no other is left.
      const { inFlight } = this.reserved(view);
      const note = allowed.find((n) => !inFlight.has(n.nf)) ?? allowed[0];
      // A refund's root is seven days old, so only a claim can need the commit priced in.
      if (!refund) relay = await this.relayFor(view, [note], relay);
      const out = await this.spend({
        view,
        inputs: [note],
        operation: refund ? "reclaim" : "claim",
        signer,
        relay,
        refund,
        witness: refund ? { hintOp: "refund" } : { hintOp: "split" },
      });
      return {
        ...out,
        proof: out.result,
        consolidations: [],
        commitment: lower(out.result.cm[1]),
      };
    });
  }

  /** Merges up to eight notes of `position` (the largest) into one, by one consolidation proof. */
  async consolidate(
    signer: Signer | undefined,
    position: string,
    relay?: PositionActionRelay,
  ) {
    return this.exclusive(async () => {
      const view = await this.sync();
      const notes = this.spendable(view, position).slice(
        0,
        MAX_CONSOLIDATE_INPUTS,
      );
      if (notes.length < 2)
        throw new Error("This position holds fewer than two notes");
      return (await this.consolidateNotes(view, notes, signer, relay)).step;
    });
  }

  /**
   * Converts `shares` of `source` into the same token's other position through `ConvertAdapter`
   * (§4.11). The converted note's precommitment derives from the proof's first nullifier.
   * When relayed, the adapter receives the redeemed assets after the proof-bound fee.
   */
  async convert(
    signer: Signer | undefined,
    source: string,
    destination: string,
    shares: bigint,
    minShares: bigint,
    relay?: PositionActionRelay,
  ) {
    return this.exclusive(async () => {
      const adapter = this.options.adapters?.convert;
      if (!adapter)
        throw new Error("This deployment has no conversion adapter");
      if (BigInt(destination) !== BigInt(otherMode(source)))
        throw new Error("A conversion goes to the same token's other position");
      if (
        relay &&
        (relay.publicFee === undefined || relay.publicFee < 0n || relay.fee)
      )
        throw new Error(
          "A sponsored conversion pays its fee from the converted asset",
        );
      const steps: ConsolidationResult[] = [];
      const start = await this.sync();
      const found = await this.inputsFor(
        start,
        source,
        () => shares,
        signer,
        relay,
        steps,
      );
      const { view, inputs } = found;
      relay = found.relay;
      const owner = this.creditPre(inputs[0].nf);
      const action = convertHash(this.chainId, adapter, destination, owner);
      const { token, mode } = positionOf(destination);
      const assets = payoutAssets(
        await readPayoutQuote(this.options, source, shares),
        adapter,
        relay,
      );
      const fee = relay?.publicFee ?? 0n;
      if (relay && assets <= fee)
        throw new Error("The conversion does not cover the relay fee");
      const quote: bigint = await this.pool.previewDeposit(
        token,
        mode === "aave" ? 1 : 0,
        assets - fee,
      );
      if (quote < minShares)
        throw new Error(
          `The conversion now gets ${quote} shares, fewer than the minimum ${minShares}`,
        );
      const out = await this.spend({
        view,
        inputs,
        operation: "convert",
        signer,
        relay,
        conversionPrecommitment: relay && owner,
        witness: {
          publicOut: shares.toString(),
          recipient: getAddress(adapter),
          fee: fee.toString(),
          actionHash: action,
          hintOp: "conversion",
        },
        call: (r) => ({
          to: adapter,
          data: CONVERT_ADAPTER.encodeFunctionData("convert", [
            r.proof,
            r.publicValues,
            r.relayer,
            BigInt(r.fee),
            BigInt(destination),
            owner,
            r.memoHash,
            r.hint,
            r.expiry,
          ]),
        }),
      });
      return {
        ...out,
        proof: out.result,
        consolidations: steps,
        ownerPrecommitment: owner,
      };
    });
  }

  // ------------------------------------------------------------------- intents

  /**
   * Proves an intent (§4.3) without saving or sending anything: the sale of `sellShares` of
   * `sellPosition` for at least `endAmount` of `buyPosition`, credited to a precommitment derived
   * from the proof's first nullifier. Needs one or two notes that hold the amount
   * (`NeedsConsolidationError` otherwise): `split` an exact note first to sell only it.
   */
  async prepareIntent(request: IntentRequest): Promise<PreparedIntent> {
    return this.exclusive(() => this.proveIntent(request));
  }

  private async proveIntent(request: IntentRequest): Promise<PreparedIntent> {
    const adapter = this.options.adapters?.intent;
    if (!adapter) throw new Error("This deployment has no intent adapter");
    const view = await this.sync();
    this.position(request.buyPosition);
    const notes = this.spendable(view, request.sellPosition);
    const choose = (extra: bigint) => {
      if (!request.notes)
        return this.pick(
          view,
          request.sellPosition,
          notes,
          request.sellShares + extra,
        );
      const named = namedNotes(notes, request.notes);
      if (sumShares(named) < request.sellShares + extra)
        throw new Error("The named notes don't hold the order and its fee");
      return named;
    };
    let inputs = choose(0n);
    if (!inputs) throw new NeedsConsolidationError(request.sellPosition);
    // A limit order whose notes no committed root holds commits one first; the relayer's commit
    // is paid by the order's own fee note (output 2), so its notes hold that too.
    const under = (picked: HeldNote[]) =>
      !!view.committedRoot(Math.max(...picked.map((n) => n.index)) + 1);
    let paying: { precommitment: string; shares: bigint } | undefined;
    if (!request.market && !under(inputs) && request.rootCommit?.fee) {
      paying = request.rootCommit.fee;
      inputs = choose(paying.shares);
      if (!inputs) throw new NeedsConsolidationError(request.sellPosition);
      // Notes a committed root holds after all: no commit, and no fee.
      if (under(inputs)) {
        paying = undefined;
        inputs = choose(0n)!;
      }
    }
    const terms: IntentTerms = {
      sellPosition: positionHex(request.sellPosition),
      sellShares: request.sellShares,
      buyPosition: positionHex(request.buyPosition),
      startAmount: request.startAmount,
      endAmount: request.endAmount,
      auctionStart: request.auctionStart,
      auctionEnd: request.auctionEnd,
      expiresAt: request.expiresAt,
      receivePrecommitment: this.creditPre(inputs[0].nf),
      nonce: hexlify(randomBytes(32)),
    };
    validateIntentTerms(terms, this.chainTime);
    const id = intentHash(this.chainId, adapter, terms);
    const out = await this.spend({
      view,
      inputs,
      operation: "intent",
      witness: {
        publicOut: request.sellShares.toString(),
        recipient: getAddress(adapter),
        actionHash: id,
        expiry: Number(request.expiresAt),
        hintOp: "intent",
        ...(paying
          ? {
              feePre: paying.precommitment,
              feeShares: paying.shares.toString(),
            }
          : {}),
      },
      proveOnly: true,
      later: !request.market,
      commit: request.rootCommit?.commit,
    });
    const r = out.result;
    return {
      request,
      id,
      adapter,
      terms,
      intent: {
        terms,
        proof: r.proof,
        pv: r.publicValues.map(BigInt),
        memoHash: r.memoHash,
        hint: r.hint,
      },
      nullifiers: r.nf.map(lower),
      notes: inputs.map((n) => n.cm),
      ms: out.ms,
    };
  }

  /**
   * Saves an intent so its notes stay reserved until it fills, is cancelled or expires, and
   * returns it for an order hub or solver (`IntentAdapter.fill`). Proves it unless `prepared` is
   * given.
   */
  async placeIntent(
    request: IntentRequest,
    { prepared }: { prepared?: PreparedIntent } = {},
  ): Promise<PreparedIntent> {
    return this.exclusive(async () => {
      const placed =
        prepared && prepared.request === request
          ? prepared
          : await this.proveIntent(request);
      const record: IntentRecord = {
        id: placed.id,
        adapter: placed.adapter,
        intent: placed.intent,
        nullifiers: placed.nullifiers,
        receivePre: placed.terms.receivePrecommitment,
        expiresAt: Number(placed.terms.expiresAt),
      };
      this.state.intents.push(record);
      await this.saveOrUndo(() => {
        this.state.intents = this.state.intents.filter((i) => i !== record);
      });
      return placed;
    });
  }

  /** The account's intents and their status, from the chain. */
  async intents() {
    return this.intentsAt(await this.sync());
  }

  /** Order status at the same pool view as notes and balances. No chain or memo reads. */
  intentsAt(view: PoolView) {
    // An open order's notes are reserved, so only its cancellation spends them in a record of ours.
    const own = new Set(
      this.state.inFlight.flatMap((r) =>
        r.state === "mined" ? r.nullifiers : [],
      ),
    );
    return this.state.intents.map((i) => {
      const spent = i.nullifiers.some((n) => view.isSpent(n));
      const cancelled =
        (i.cancelled !== undefined && i.cancelled !== "pending") ||
        i.nullifiers.some((n) => own.has(n));
      const status: "open" | "cancelled" | "filled" | "expired" = spent
        ? cancelled
          ? "cancelled"
          : "filled"
        : i.expiresAt < view.time
          ? "expired"
          : "open";
      return { ...i, status };
    });
  }

  /** Cancels an intent by spending one of its notes in a payment to the account itself. */
  async cancelIntent(
    signer: Signer | undefined,
    id: string,
    relay?: PositionActionRelay,
  ) {
    return this.exclusive(async () => {
      const record = this.state.intents.find((i) => i.id === id);
      if (!record) throw new Error("No such intent");
      const view = await this.sync();
      const note = this.notes(view).find(
        (n) => record.nullifiers.includes(n.nf) && !n.spent,
      );
      if (!note)
        throw new Error(
          "The intent's notes are spent: it was filled or cancelled",
        );
      relay = await this.relayFor(view, [note], relay);
      const out = await this.spend({
        view,
        inputs: [note],
        operation: "split",
        signer,
        relay,
        witness: { hintOp: "split" },
      });
      // Saved only now. An interrupted cancellation is read from its in-flight record instead.
      record.cancelled = out.transactionHash;
      await this.save();
      return out;
    });
  }

  // ---------------------------------------------------------- direct and RFQ

  /**
   * The precommitments RFQ counterparties pay this account (§4.4), one per desk asked, never one
   * given out before. Each is the `credit.rho` owner of an unused index of the leg's first input,
   * so the words rebuild the note the trade pays (§4.14). Index 0 is an intent's, which is public,
   * so no desk gets it. Once a note's indices are used up, a desk gets a `request.rho` one instead:
   * only the account document holds the note that pays (`proveRfqLeg` saves it). What was given
   * out is saved in `requests` before this returns. It picks the notes a leg paying `shares` of
   * `position` spends, from the last sync, and names them (`notes`, input 0 first): prove the leg
   * over exactly those (`rfqTakerLeg(quote, notes)`). They are not held until the leg is proved.
   * `precommitment` is the first desk's.
   */
  async rfqReceive(position: string, shares: bigint, desks = 1) {
    if (!Number.isSafeInteger(desks) || desks < 1 || desks >= RFQ_DESKS)
      throw new RangeError(`An RFQ trade asks 1 to ${RFQ_DESKS - 1} desks`);
    const view = await this.view();
    const inputs = this.pick(
      view,
      position,
      this.spendable(view, position),
      shares,
    );
    if (!inputs) throw new NeedsConsolidationError(position);
    // No await until every record is in: two asks at once must not take the same index.
    const { nf } = inputs[0];
    // A spent note leads no other leg, so the marks of its indices can go.
    const spent = new Set(
      this.notes(view).flatMap((n) =>
        n.spent ? RFQ_INDICES.map((i) => rfqIndexNonce(n.nf, i)) : [],
      ),
    );
    this.state.requests = this.state.requests.filter(
      (r) => r.purpose !== "rfq" || !spent.has(lower(r.nonce)),
    );
    const before = new Set(this.state.requests);
    const used = new Set(this.state.requests.map((r) => lower(r.nonce)));
    const free = RFQ_INDICES.filter((i) => !used.has(rfqIndexNonce(nf, i)));
    const precommitments = Array.from({ length: desks }, (_, desk) => {
      const index = free[desk];
      if (index === undefined)
        return this.rfqRequest(hexlify(randomBytes(16)), view.time + 3600);
      this.rfqRequest(rfqIndexNonce(nf, index));
      return lower(this.creditPre(nf, index));
    });
    const added = new Set(this.state.requests.filter((r) => !before.has(r)));
    await this.saveOrUndo(() => {
      this.state.requests = this.state.requests.filter((r) => !added.has(r));
    });
    return {
      precommitment: precommitments[0],
      precommitments,
      viewingPublicKey: this.keys.viewing.publicKey,
      notes: inputs.map((n) => n.cm),
    };
  }

  /** Records an RFQ request in the account document, unsaved, and returns its precommitment. */
  private rfqRequest(nonce: string, until?: number) {
    const pre = lower(
      this.options.helpers.requestPre(
        this.words,
        this.chainId,
        this.poolAddress,
        nonce,
      ),
    );
    this.state.requests.push({
      nonce,
      pre,
      purpose: "rfq",
      ...(until === undefined ? {} : { until }),
    });
    return pre;
  }

  /**
   * The leg's inputs with the note one of whose desks' `credit.rho` owners is `receive` first:
   * the `nf[0]` its precommitment came from (`rfqReceive`). An equal note (one commitment at
   * another leaf) has another nullifier, so it is swapped for the one that owns `receive` when
   * that one is free.
   */
  private rfqInputs(free: HeldNote[], picked: HeldNote[], receive: string) {
    const owns = (n: HeldNote) =>
      RFQ_INDICES.some(
        (i) => lower(this.creditPre(n.nf, i)) === lower(receive),
      );
    const at = picked.findIndex(owns);
    if (at >= 0) return [picked[at], ...picked.filter((_, i) => i !== at)];
    for (const twin of free) {
      const i = picked.findIndex((p) => p.cm === twin.cm);
      if (i >= 0 && !picked.includes(twin) && owns(twin))
        return [twin, ...picked.filter((_, j) => j !== i)];
    }
    throw new Error(
      "The precommitment was not made for these notes: ask for a new quote",
    );
  }

  /**
   * The ordinary note of a direct payment to `precommitment`: one to this account's key with the
   * `blind` its sender drew (role 6), or to a precommitment the account handed out. Undefined
   * otherwise.
   */
  private directNote(
    precommitment: string,
    position: string,
    shares: bigint,
    blind?: number[],
  ): StoredNote | undefined {
    const { helpers } = this.options;
    if (blind)
      return lower(helpers.precommitment(this.pk, blind)) ===
        lower(precommitment)
        ? {
            position: positionHex(position),
            shares: shares.toString(),
            cm: lower(
              helpers.noteCommitment(
                positionHex(position),
                shares.toString(),
                precommitment,
              ),
            ),
            blind,
            source: "direct",
          }
        : undefined;
    const request = this.state.requests.find(
      (r) => lower(r.pre) === lower(precommitment),
    );
    return request && this.requestNote(request, position, shares, "direct");
  }

  private requestNote(
    request: PaymentRequest,
    position: string,
    shares: bigint,
    source: StoredNote["source"],
  ): StoredNote {
    const { helpers } = this.options;
    const blind = helpers.noteSecret(
      this.words,
      this.chainId,
      this.poolAddress,
      "request.rho",
      request.nonce,
      0,
    );
    if (lower(helpers.precommitment(this.pk, blind)) !== lower(request.pre))
      throw new Error("The precommitment is not this account's");
    return {
      position: positionHex(position),
      shares: shares.toString(),
      cm: lower(
        helpers.noteCommitment(
          positionHex(position),
          shares.toString(),
          request.pre,
        ),
      ),
      blind,
      source,
    };
  }

  private addNote(note: StoredNote) {
    if (this.state.notes.some((n) => n.cm === note.cm)) return false;
    this.state.notes.push(note);
    return true;
  }

  /**
   * Proves one leg of an RFQ trade (§4.4): output 0 pays the counterparty `pay.shares` of the
   * spent position to its precommitment, and the counterparty's leg pays this account
   * `receive.shares` to the precommitment `rfqReceive` made for the leg's first input. Both legs
   * bind the trade hash; the leg's notes stay reserved until the deadline. The words rebuild the
   * note it receives once the trade settles, so it is saved only when `rfqReceive` gave out a
   * `request.rho` precommitment.
   */
  async proveRfqLeg(request: PositionRfqLegRequest) {
    return this.exclusive(async () => {
      const adapter = this.options.adapters?.rfq;
      if (!adapter) throw new Error("This deployment has no RFQ adapter");
      const view = await this.sync();
      if (request.deadline <= view.time)
        throw new Error("The deadline has passed");
      const { helpers } = this.options;
      const payNote = lower(
        helpers.noteCommitment(
          positionHex(request.pay.position),
          request.pay.shares.toString(),
          request.pay.precommitment,
        ),
      );
      const received = lower(
        helpers.noteCommitment(
          positionHex(request.receive.position),
          request.receive.shares.toString(),
          request.receive.precommitment,
        ),
      );
      const terms: RfqTerms = {
        makerNote: request.role === "maker" ? received : payNote,
        takerNote: request.role === "maker" ? payNote : received,
        deadline: BigInt(request.deadline),
        nonce: request.nonce,
      };
      const tradeHash = rfqTradeHash(this.chainId, adapter, terms);
      const notes = this.spendable(view, request.pay.position);
      const picked = request.notes
        ? namedNotes(notes, request.notes)
        : this.pick(view, request.pay.position, notes, request.pay.shares);
      if (!picked) throw new NeedsConsolidationError(request.pay.position);
      const ask = this.state.requests.find(
        (r) =>
          r.purpose === "rfq" &&
          lower(r.pre) === lower(request.receive.precommitment),
      );
      const inputs = ask
        ? picked
        : this.rfqInputs(notes, picked, request.receive.precommitment);
      const out = await this.spend({
        view,
        inputs,
        operation: "rfq",
        witness: {
          toPre: request.pay.precommitment,
          toShares: request.pay.shares.toString(),
          recipient: getAddress(adapter),
          actionHash: tradeHash,
          expiry: request.deadline,
          hintOp: "rfq",
          received: request.receive.shares.toString(),
        },
        proveOnly: true,
      });
      const r = out.result;
      if (lower(r.cm[0]) !== payNote)
        throw new Error("The leg pays another note");
      const leg: RfqLeg = {
        proof: r.proof,
        pv: r.publicValues.map(BigInt),
        relayer: ZeroAddress,
        fee: 0n,
        memoHash: r.memoHash,
        hint: r.hint,
      };
      if (ask)
        this.addNote(
          this.requestNote(
            ask,
            request.receive.position,
            request.receive.shares,
            "rfq",
          ),
        );
      this.state.legs.push({
        tradeHash,
        deadline: request.deadline,
        nullifiers: inputs.map((n) => n.nf),
        receives: received,
      });
      await this.save();
      return {
        leg,
        data: rfqLegData(leg),
        terms,
        tradeHash,
        pays: payNote,
        receives: received,
        ms: out.ms,
      };
    });
  }

  /** Settles a pair of legs through the adapter: either party, or anyone, may send it. */
  async settleRfq(
    signer: Signer,
    maker: RfqLeg,
    taker: RfqLeg,
    terms: RfqTerms,
  ) {
    const adapter = this.options.adapters?.rfq;
    if (!adapter) throw new Error("This deployment has no RFQ adapter");
    const tuple = (l: RfqLeg) => [
      l.proof,
      l.pv,
      l.relayer,
      l.fee,
      l.memoHash,
      l.hint,
    ];
    const hash = await this.send(signer, {
      to: adapter,
      data: RFQ_ADAPTER.encodeFunctionData("settle", [
        tuple(maker),
        tuple(taker),
        [terms.makerNote, terms.takerNote, terms.deadline, terms.nonce],
      ]),
    });
    await this.sync();
    return hash;
  }

  // -------------------------------------------------------------- payment files

  private paymentFile(r: SentPayment): PositionPaymentFile {
    return {
      format: PAYMENT_FORMAT,
      stack: STACK,
      chainId: Number(this.chainId),
      pool: getAddress(this.poolAddress),
      kind: r.kind,
      position: r.position,
      shares: r.shares,
      commitment: r.cm,
      ...(r.pending ? { pending: r.pending } : {}),
      ...(r.linkSk ? { linkSk: r.linkSk } : {}),
      ...(r.precommitment ? { precommitment: r.precommitment } : {}),
      ...(r.blind ? { blind: r.blind } : {}),
      ...(r.memo ? { memo: r.memo } : {}),
    };
  }

  /** The file of a payment the account sent, once it is on chain. */
  async exportPayment(commitment: string): Promise<PositionPaymentFile> {
    const record = this.state.sent.find((s) => s.cm === lower(commitment));
    if (!record) throw new Error("This account sent no such payment");
    const view = await this.sync();
    if (view.indexOf(record.cm) === undefined)
      throw new Error("This payment has not been confirmed onchain");
    return this.paymentFile(record);
  }
  async exportDirect(commitment: string): Promise<PositionDirectFile> {
    const file = await this.exportPayment(commitment);
    if (file.kind !== "direct") throw new Error("Not a direct payment");
    return file as PositionDirectFile;
  }

  /**
   * Records a payment to this account from its file: a pending payment or link to claim, or a
   * direct payment to a precommitment it handed out. Returns whether its note is on chain yet.
   */
  async importPayment(file: PositionPaymentFile) {
    if (
      file.format !== PAYMENT_FORMAT ||
      file.stack !== STACK ||
      BigInt(file.chainId) !== this.chainId ||
      lower(file.pool) !== this.poolAddress
    )
      throw new Error(
        "This payment belongs to another pool, or is not a payment file",
      );
    const { helpers } = this.options;
    const position = positionHex(file.position);
    const shares = BigInt(file.shares);
    const cm = lower(file.commitment);
    let note: StoredNote;
    let pre: string;
    if (file.kind === "direct") {
      pre = file.precommitment ?? "";
      const blind =
        file.blind == null ? undefined : elementsOf(file.blind, 7, "blind");
      const direct = this.directNote(pre, position, shares, blind);
      if (!direct) throw new Error("This direct payment is to another account");
      note = direct;
    } else if (file.kind === "pending" || file.kind === "link") {
      if (!file.pending) throw new Error("The payment's opening is missing");
      // The file is someone else's: keep only what the account document can hold and read back.
      const p = {
        recipientPk: digestOf(file.pending.recipientPk, "recipient key"),
        refundPk: digestOf(file.pending.refundPk, "refund key"),
        rho: elementsOf(file.pending.rho, 7, "rho"),
      };
      if (file.kind === "pending" && lower(p.recipientPk) !== lower(this.pk))
        throw new Error("The payment is addressed to another account");
      if (file.kind === "link" && !file.linkSk)
        throw new Error("The link's key is missing");
      // The commitment doesn't cover a link's key: only a key of the note's `recipientPk` claims it.
      if (
        file.kind === "link" &&
        lower(spendingKeyPk(elementsOf(file.linkSk, 8, "link key"))) !==
          lower(p.recipientPk)
      )
        throw new Error("The link's key doesn't open its payment");
      pre = helpers.pendPre(p.recipientPk, p.refundPk, p.rho);
      note = {
        position,
        shares: shares.toString(),
        cm: lower(helpers.noteCommitment(position, shares.toString(), pre)),
        pending: p,
        ...(file.kind === "link"
          ? { sk: elementsOf(file.linkSk, 8, "link key") }
          : {}),
        source: file.kind === "link" ? "link" : "received",
      };
    } else throw new Error("Unknown payment kind");
    if (note.cm !== cm)
      throw new Error("The payment's commitment does not match");
    if (file.memo != null) {
      const memo = openNoteMemo(
        this.keys.viewing,
        this.chainId,
        this.poolAddress,
        file.memo,
      );
      if (!memo || !matchesPaymentMemo(memo, note, pre))
        throw new Error("The payment's memo does not open to this note");
    }
    // The commitment doesn't cover a link's key, so a wrong one must not shut out the right link.
    if (!this.addNote(note) && note.sk)
      this.state.notes = this.state.notes.map((n) => (n.cm === cm ? note : n));
    this.state.announced = this.state.announced.filter((a) => a.cm !== cm);
    await this.save();
    const view = await this.sync();
    return {
      commitment: cm,
      position,
      shares,
      onChain: view.indexOf(cm) !== undefined,
    };
  }
  async importDirect(file: PositionDirectFile) {
    if (file.kind !== "direct") throw new Error("Not a direct payment");
    return this.importPayment(file);
  }

  // ---------------------------------------------------------------- in flight

  inFlight() {
    return [...this.state.inFlight]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((record) => ({
        ...record,
        view: inFlightView(record, this.chainTime),
      }));
  }

  async markInFlight(
    id: string,
    state: Exclude<InFlightState, "proved">,
    patch: { transactionHash?: string; quoteId?: string } = {},
  ) {
    const record = this.state.inFlight.find((r) => r.id === id);
    if (!record || isFinalInFlight(record.state)) return;
    record.state = state;
    const transactionHash = transactionHashOf(patch.transactionHash);
    if (transactionHash) record.transactionHash = transactionHash;
    if (patch.quoteId) record.quoteId = patch.quoteId;
    record.updatedAt = Date.now();
    await this.save();
  }

  /** Sends a recorded action again, the same proof and memo, through `relay`. */
  async retryInFlight(id: string, relay: Pick<PositionActionRelay, "submit">) {
    const record = this.state.inFlight.find((r) => r.id === id);
    if (!record?.request || record.released || isFinalInFlight(record.state))
      throw new Error("This action has nothing left to send");
    if (this.chainTime > record.deadline)
      throw new Error("This action expired. Nothing moved; start it again.");
    await this.markInFlight(id, "submitted");
    const sent = await relay.submit(
      relayOperation(record.request.operation),
      record.request.proof,
      record.request.memo,
      record.request.paying,
      record.request.conversionPrecommitment,
    );
    if (sent?.transactionHash)
      await this.markInFlight(id, "broadcast", {
        transactionHash: sent.transactionHash,
      });
  }

  /**
   * Follows a batch slot in flight (`SpendResult.batch.inFlightId`) until the relayer says it is
   * final, through `relay.followBatch` (`relayClient()`), reporting each state to `onStatus`.
   * Settled: resolves once its outputs are in the pool. Skipped, released or expired: the relayer's
   * wait is over, but the slot can still settle until its deadline. The pool checks a skipped row
   * again each time anyone sends its certified batch again, and settles it once it is eligible
   * (an Aave payout that can pay again, a refund whose root has aged, a root committed while still
   * current: SPEC §B.4 Retries), and a relayer that dropped a slot still holds its proof. So its
   * notes stay held until the chain ends it: its nullifiers spent (`mined`, or `replaced` by a
   * `sendNow`, which spends the same notes, so only one of the two can settle) or its deadline
   * passed (`expired`). `signal` stops watching with its reason. It cannot cancel a submitted
   * action, release its notes or undo a broadcast already recorded.
   * It holds no position-operation lock, so a wallet follows all its slots at once, and acts
   * (`sendNow` included) while it does.
   */
  async followBatch(
    id: string,
    relay: {
      followBatch(
        quoteId: string,
        options?: {
          pollMilliseconds?: number;
          signal?: AbortSignal;
          onStatus?: (status: RelayStatus) => void;
        },
      ): Promise<RelayStatus>;
    },
    options: {
      signal?: AbortSignal;
      onStatus?: (status: RelayStatus) => void;
      pollMilliseconds?: number;
    } = {},
  ): Promise<RelayStatus> {
    const record = this.state.inFlight.find((r) => r.id === id);
    if (!record || record.route !== "batch" || !record.quoteId)
      throw new Error("This action is not waiting in a batch");
    const { signal } = options;
    signal?.throwIfAborted();
    const status = await abortable(
      relay.followBatch(record.quoteId, options),
      signal,
    );
    signal?.throwIfAborted();
    if (!isFinalBatchSlot(status.state))
      throw new Error(`The relayer reports ${status.state} as final`);
    // No position-operation lock: following picks no notes and sends nothing, so several slots
    // are followed at once, beside an action (a `sendNow`). It syncs and updates only its own
    // record, as `balances()` syncs. It reports no progress: it runs in the background.
    if (status.state === "settled") {
      if (status.transactionHash)
        await this.markInFlight(id, "broadcast", {
          transactionHash: status.transactionHash,
        });
      await this.landed(id, record.commitments, record.deadline, signal);
      return status;
    }
    // Not settled by the relayer, not ended on chain: the record keeps its notes until the sync
    // sees it mined, replaced or past its deadline. Freed now, the notes would fund a new payment
    // over other nullifiers while this slot could still pay (#380).
    await abortable(this.sync(), signal);
    signal?.throwIfAborted();
    return status;
  }

  /**
   * Proves a batch slot in flight again on the direct route (`relay`, a direct quote for the same
   * operation and position) over the same notes, and sends it: the same action, settled now. Both
   * spend the same nullifiers, so the pool runs only one of them; the queued slot is then skipped
   * by the relayer and never charged. Its fee is the direct quote's, paid from the same notes:
   * a payment whose notes don't also hold the larger fee is refused here, and nothing moves.
   */
  async sendNow(id: string, relay: PositionActionRelay): Promise<SpendResult> {
    return this.exclusive(async () => {
      if (relay.route === "batch")
        throw new Error("Send now goes on the direct route");
      let view = await this.sync();
      const record = this.state.inFlight.find((r) => r.id === id);
      if (
        !record ||
        record.route !== "batch" ||
        !record.resend ||
        !record.request
      )
        throw new Error("This action is not waiting in a batch");
      if (isFinalInFlight(record.state))
        throw new Error("This action has already ended");
      const held = this.notes(view);
      // The record's nullifiers in order: input 0 first, as its outputs derive from it.
      const inputs = record.nullifiers
        .map((nf) => held.find((n) => n.nf === lower(nf)))
        .filter((n): n is HeldNote => n !== undefined);
      if (!inputs.length || inputs.some((n) => n.spent))
        throw new Error("This action's notes are already spent");
      const refund = record.resend.refund === true;
      if (!refund) relay = (await this.relayFor(view, inputs, relay))!;
      const witness = { ...record.resend.witness };
      if (relayPaysPublicFee(relayOperation(record.operation))) {
        if (relay.publicFee !== undefined)
          witness.fee = relay.publicFee.toString();
        else delete witness.fee;
      }
      const out = await this.spend({
        view,
        inputs,
        operation: record.operation,
        relay,
        witness,
        memo: record.request.memo,
        refund,
      });
      view = out.view;
      return { ...out, proof: out.result, consolidations: [] };
    });
  }

  /**
   * Saves, and takes back with `undo` what can't be saved: a refused record left in the state would
   * be refused again with every later save, and an order nobody saved could still be published.
   */
  private async saveOrUndo(undo: () => void) {
    try {
      await this.save();
    } catch (error) {
      undo();
      await this.save().catch(() => {});
      throw error;
    }
  }

  /** An attempt that sent nothing: a new record is forgotten, an earlier one put back as it was. */
  private async undoAttempt(id: string, before: InFlightRecord | undefined) {
    if (!before) return this.dropInFlight(id);
    this.state.inFlight = this.state.inFlight.map((r) =>
      r.id === id ? before : r,
    );
    await this.save();
  }

  /** Forgets a record nothing was sent for: its proof was refused before it was signed. */
  private async dropInFlight(id: string) {
    const record = this.state.inFlight.find((r) => r.id === id);
    this.state.inFlight = this.state.inFlight.filter((r) => r.id !== id);
    if (record) this.forgetSent(record);
    await this.save();
  }

  /** Saves a payment before it is submitted; one proved again replaces its earlier record. */
  private keepSent(sent: SentPayment) {
    this.state.sent = [
      ...this.state.sent.filter((s) => s.cm !== sent.cm),
      sent,
    ];
  }

  /** Dispatch saved the payment. Sync owns its mined hash, including after a reload. */
  private sentPayment(result: TransactResult | BatchSlotResult) {
    const cm = lower(result.cm[0]);
    const record = this.state.sent.find((s) => s.cm === cm);
    if (!record) throw new Error("The payment has no sender record");
    return record;
  }

  /**
   * Drops the payment `record` was to make, which can no longer land: unless it is in the pool, or
   * another record still may carry the same payment (a slot and its `sendNow`).
   */
  private forgetSent(record: InFlightRecord) {
    const kept = this.state.sent.filter(
      ({ cm }) =>
        !record.commitments.includes(cm) ||
        this.last?.indexOf(cm) !== undefined ||
        this.state.inFlight.some(
          (other) =>
            other.id !== record.id &&
            other.commitments.includes(cm) &&
            other.state !== "expired" &&
            other.state !== "replaced",
        ),
    );
    const changed = kept.length !== this.state.sent.length;
    if (changed) this.state.sent = kept;
    return changed;
  }

  /** Older wallets saved the reclaim opening in the request until its first mined sync.
   * Only restore an opening for this sender that reproduces the output on chain. */
  private recoverSent(record: InFlightRecord): SentPayment | undefined {
    const request = record.request;
    const proof = request?.proof;
    if (
      record.operation !== "transfer" ||
      !proof ||
      proof.method === "consolidate"
    )
      return;
    const note = proof.linkNote ?? proof.paymentNote;
    const cm = record.commitments[0];
    const elements = (
      xs: number[] | undefined,
      length: number,
    ): xs is number[] =>
      Array.isArray(xs) &&
      xs.length === length &&
      xs.every((x) => Number.isInteger(x) && x >= 0 && x < 0x7f000001);
    if (
      !note ||
      note.cm !== cm ||
      !note.position ||
      !note.shares ||
      note.refundPk !== this.pk ||
      !note.recipientPk ||
      !/^0x[0-9a-f]{64}$/.test(note.recipientPk) ||
      !elements(note.rho, 7) ||
      (proof.linkNote && !elements(note.sk, 8))
    )
      return;
    const { recipientPk, refundPk, rho } = note;
    const { helpers } = this.options;
    try {
      const position = positionHex(note.position);
      const shares = BigInt(note.shares).toString();
      const pre = helpers.pendPre(recipientPk, refundPk, rho);
      if (lower(helpers.noteCommitment(position, shares, pre)) !== cm) return;
      const memo = request.memo;
      return {
        kind: proof.linkNote ? "link" : "pending",
        position,
        shares,
        cm,
        pending: { recipientPk, refundPk, rho },
        ...(proof.linkNote
          ? { linkSk: note.sk }
          : typeof memo === "string" && /^0x(?:[0-9a-f]{2})+$/.test(memo)
            ? { memo }
            : {}),
      };
    } catch {
      // An incomplete saved request must not prevent the rest of the account from syncing.
      return;
    }
  }

  /** Settle each payment once even if both a slot and its sendNow name it.
   * A batch slot keeps its "not sent" row. */
  private settleSent(view: PoolView) {
    let changed = false;
    const payments = new Map(this.state.sent.map((s) => [s.cm, s]));
    const failed = new Set<string>();
    const keep = new Set<string>();
    for (const record of this.state.inFlight) {
      if (record.operation !== "transfer" && record.operation !== "direct")
        continue;
      const cm = record.commitments[0];
      if (!cm) continue;
      if (
        record.route !== "batch" &&
        (record.state === "expired" || record.state === "replaced") &&
        BigInt(view.time) > record.deadline + SENT_GRACE_SECONDS
      ) {
        failed.add(cm);
        continue;
      }
      keep.add(cm);
      if (record.state !== "mined" || view.indexOf(cm) === undefined) continue;
      let sent = payments.get(cm);
      if (!sent) {
        sent = this.recoverSent(record);
        if (!sent) continue;
        payments.set(cm, sent);
        this.state.sent.push(sent);
        changed = true;
      }
      if (record.transactionHash && sent.tx !== record.transactionHash) {
        sent.tx = record.transactionHash;
        changed = true;
      }
    }
    if (failed.size) {
      const kept = this.state.sent.filter(
        ({ cm }) =>
          !failed.has(cm) || keep.has(cm) || view.indexOf(cm) !== undefined,
      );
      if (kept.length !== this.state.sent.length) {
        this.state.sent = kept;
        changed = true;
      }
    }
    return changed;
  }

  /** Releases a record's notes. A proof that still lands is recognised by the next sync. */
  async cancelInFlight(id: string) {
    return this.releaseInFlight(id, false);
  }

  /** `refused`: nothing was broadcast, or it reverted, so the payment it made is dropped too. */
  private async releaseInFlight(id: string, refused: boolean) {
    const record = this.state.inFlight.find((r) => r.id === id);
    if (!record || isFinalInFlight(record.state)) return;
    if (refused || record.state === "proved") this.forgetSent(record);
    if (record.state === "proved")
      this.state.inFlight = this.state.inFlight.filter((r) => r !== record);
    else {
      // Sync still needs the nullifiers to recognize a late receipt.
      record.released = true;
      record.notes = [];
      record.updatedAt = Date.now();
    }
    await this.save();
  }
}

/** What `placeIntent` proves: one Dutch-auction intent. */
export interface IntentRequest {
  sellPosition: string;
  buyPosition: string;
  sellShares: bigint;
  startAmount: bigint;
  endAmount: bigint;
  auctionStart: bigint;
  auctionEnd: bigint;
  expiresAt: bigint;
  /** Sell exactly these notes (one or two, by commitment). */
  notes?: readonly string[];
  /**
   * A market swap, filled at once within its short auction: with notes no committed root holds,
   * it names the pool's current root, and its fill commits that root inline at the solver's gas.
   * Otherwise (a limit order, filled later) it names a committed root.
   */
  market?: boolean;
  /**
   * How a limit order whose notes no committed root holds gets one, once, before it is proved:
   * `commit` sends `commitRoot()` (the signer's transaction), and `fee`, when a relayer is paid
   * for it, is its fee note, which the order's output 2 pays. Used only when a commit is needed.
   * After `commit` resolves, the wallet waits up to `COMMIT_WAIT_SECONDS` for the root in the
   * logs. A timeout stops this order before proving. It cannot undo a transaction already sent.
   */
  rootCommit?: {
    fee?: { precommitment: string; shares: bigint };
    commit(): Promise<unknown>;
  };
}
/** An intent proved and not yet saved (`prepareIntent`). */
export interface PreparedIntent {
  readonly request: IntentRequest;
  readonly id: string;
  readonly adapter: string;
  readonly terms: IntentTerms;
  readonly intent: Intent;
  readonly nullifiers: string[];
  readonly notes: string[];
  readonly ms: number;
}
/** A leg to prove with `proveRfqLeg`. */
export interface PositionRfqLegRequest {
  role: "maker" | "taker";
  /** The trade's nonce (32 bytes of hex), the request id. */
  nonce: string;
  /** `Terms.deadline`, unix seconds. */
  deadline: number;
  /** What this leg pays: shares of the spent position, to the counterparty's precommitment. */
  pay: { position: string; shares: bigint; precommitment: string };
  /** What the counterparty's leg pays this account, to the precommitment `rfqReceive` made. */
  receive: { position: string; shares: bigint; precommitment: string };
  /** Spend exactly these notes: the ones `rfqReceive` named for `receive.precommitment`. */
  notes?: readonly string[];
}
