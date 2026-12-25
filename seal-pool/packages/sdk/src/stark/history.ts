/**
 * The pool's history: every `SealPool` log since the deployment, read by the pool's address alone
 * (no request depends on whose account reads), and the view a wallet needs from it
 * (docs/hash-based/SPEC.md §0.4, §4.14):
 * - the leaves in tree order, from `Deposit.index`, `Transact.firstIndex..+2` and
 *   `Consolidate.index` (one tree, no epochs);
 * - the spent nullifiers;
 * - the listed positions (`PositionRegistered`, add-only);
 * - the committed roots in order, each with the number of leaves under it (`RootCommitted`).
 *
 * Every proof carries the whole leaf set as its witness, so the history is the leaf cache. It is
 * kept once per pool, in the store the caller gives (`PoolHistoryStore`, for example the page's
 * IndexedDB), never in the account document: it is public and shared by every account of the pool.
 * Logs deeper than `KEPT_DEPTH` blocks are kept; a sync re-reads only the blocks after them, and a
 * kept block whose hash changed (a reorganisation, or another chain at the same RPC) drops the
 * cache. An RPC that has no kept block (a node behind it) is asked again, and a sync it can't serve
 * fails with the cache kept. A cache whose leaves give another root than the pool's is dropped by
 * the wallet that finds it out (`PositionWallet`), so the next sync reads every log again.
 *
 * The kept logs are read from the store once per page and stay in memory, indexed once
 * (`PoolLedger`): a sync reads only the new blocks, appends the ones that are now deep enough to the
 * store (`PoolHistoryStore.append`) and to the ledger, and lays the shallower ones over it in a new
 * `PoolView`. A cold read keeps each page as it arrives, so a download that fails resumes there.
 */
import { type Log, type Provider } from "ethers";
import { SEAL_POOL } from "./abi.js";
import { logRanges } from "./logPages.js";
import type { RebuildLogs } from "./types.js";
import { pause } from "./wait.js";

/** Logs at least this deep are kept between syncs. */
export const KEPT_DEPTH = 64;
/** Reads of the kept block a sync makes while the RPC answers with no block, a pause apart. */
const KEPT_BLOCK_READS = 3;
const KEPT_BLOCK_PAUSE_MS = 400;
/** Block timestamps a history remembers (`blockTime`). */
const KEPT_TIMES = 4096;
export { LOG_SPAN } from "./logPages.js";

interface At {
  block: number;
  /** Position in the block (`logIndex`). */
  index: number;
  tx: string;
}
export type PoolEvent =
  | (At & {
      event: "PositionRegistered";
      positionId: string;
      token: string;
      mode: number;
    })
  | (At & {
      event: "Deposit";
      positionId: string;
      cm: string;
      leaf: number;
      amount: string;
      shares: string;
      hint: string;
    })
  | (At & { event: "RootCommitted"; root: string; leaves: number })
  | (At & {
      event: "Transact";
      nf: [string, string];
      cm: [string, string, string];
      firstIndex: number;
      memoHash: string;
      hint: string;
    })
  | (At & {
      event: "Consolidate";
      nf: string[];
      cm: string;
      leaf: number;
      memoHash: string;
      hint: string;
    })
  | (At & {
      event: "Payout";
      positionId: string;
      shares: string;
      assets: string;
      recipient: string;
      relayer: string;
      fee: string;
    })
  /** ETH its recipient refused: the pool holds it until `payee` claims it. */
  | (At & { event: "PayoutDeferred"; payee: string; amount: string });

/** What a store keeps: the decoded logs through block `through`, whose hash is `hash`. */
export interface PoolHistorySnapshot {
  /** Omitted by older writers that dropped PayoutDeferred events. */
  includesDeferred?: true;
  chainId: number;
  pool: string;
  from: number;
  through: number;
  hash: string;
  logs: PoolEvent[];
}
/** The logs of blocks `from..through` that a sync keeps after the snapshot's (`append`). */
export interface PoolHistoryChunk {
  /** The first block of the chunk. */
  from: number;
  /** Its last block, whose hash is `hash`: the snapshot's new `through`. */
  through: number;
  hash: string;
  /** The hash of the block before `from`: the `hash` of the snapshot the chunk continues. */
  previous: string;
  logs: PoolEvent[];
}
/** Where the history of one pool is kept between syncs. */
export interface PoolHistoryStore {
  /** Read once per `PoolHistory`, when its first sync starts. */
  load(): Promise<PoolHistorySnapshot | undefined>;
  replace(snapshot: PoolHistorySnapshot): Promise<void>;
  /**
   * Adds `chunk` to the kept snapshot and moves its checkpoint to `chunk.through`, in one write.
   * A snapshot that already goes further is left as it is (another page of the same pool kept more).
   * Resolves false and keeps nothing when no snapshot is kept or it does not end at the block the
   * chunk continues (`chunkFit`): the history then replaces the snapshot whole. A store without
   * `append` is replaced whole on every sync.
   */
  append?(chunk: PoolHistoryChunk): Promise<boolean>;
  clear(): Promise<void>;
}

/**
 * How `chunk` fits a kept snapshot: it `follows` it, the snapshot `holds` its blocks already, or
 * undefined when neither is certain. Two pages may have kept blocks of different forks, so blocks
 * are joined only where both name the same one by hash.
 */
export function chunkFit(
  kept: Pick<PoolHistorySnapshot, "through" | "hash"> | undefined,
  chunk: PoolHistoryChunk,
): "follows" | "holds" | undefined {
  if (!kept) return undefined;
  if (kept.through === chunk.from - 1 && kept.hash === chunk.previous)
    return "follows";
  // One that goes further is checked by its own hash when it is read.
  if (
    kept.through > chunk.through ||
    (kept.through === chunk.through && kept.hash === chunk.hash)
  )
    return "holds";
  return undefined;
}

/**
 * The snapshot with `chunk` added (`PoolHistoryStore.append`), or undefined when `chunk` does
 * not continue it. For stores that keep the snapshot as one value.
 */
export function appendedSnapshot(
  kept: PoolHistorySnapshot | undefined,
  chunk: PoolHistoryChunk,
): PoolHistorySnapshot | undefined {
  const fit = chunkFit(kept, chunk);
  if (!kept || !fit) return undefined;
  if (fit === "holds") return kept;
  return {
    ...kept,
    through: chunk.through,
    hash: chunk.hash,
    logs: [...kept.logs, ...chunk.logs],
  };
}

/** A store in memory, for Node and tests. */
export function memoryHistoryStore(): PoolHistoryStore {
  let kept: PoolHistorySnapshot | undefined;
  return {
    load: async () => (kept ? structuredClone(kept) : undefined),
    replace: async (snapshot) => {
      kept = structuredClone(snapshot);
    },
    append: async (chunk) => {
      const next = appendedSnapshot(kept, structuredClone(chunk));
      if (!next) return false;
      kept = next;
      return true;
    },
    clear: async () => {
      kept = undefined;
    },
  };
}

export interface ChainHead {
  number: number;
  hash: string;
  timestamp: number;
  /**
   * The newest block the RPC calls finalized (the `finalized` tag), when it names one: a
   * reorganisation can't replace it or the blocks before it.
   */
  finalized?: number;
}

const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;
const lower = (value: string) => value.toLowerCase();

/** One `SealPool` log, decoded; undefined for an event the wallet does not need. */
export function decodePoolLog(log: Log): PoolEvent | undefined {
  if (log.removed) throw new Error("A removed log");
  let parsed;
  try {
    parsed = SEAL_POOL.parseLog(log);
  } catch {
    return undefined;
  }
  if (!parsed) return undefined;
  const at: At = {
    block: log.blockNumber,
    index: log.index,
    tx: lower(log.transactionHash),
  };
  const a = parsed.args;
  switch (parsed.name) {
    case "PositionRegistered":
      return {
        ...at,
        event: "PositionRegistered",
        positionId: word(a.positionId),
        token: lower(a.token),
        mode: Number(a.mode),
      };
    case "Deposit":
      return {
        ...at,
        event: "Deposit",
        positionId: word(a.positionId),
        cm: lower(a.commitment),
        leaf: Number(a.index),
        amount: a.amount.toString(),
        shares: a.shares.toString(),
        hint: lower(a.hint),
      };
    case "RootCommitted":
      return {
        ...at,
        event: "RootCommitted",
        root: lower(a.root),
        leaves: Number(a.leaves),
      };
    case "Transact":
      return {
        ...at,
        event: "Transact",
        nf: [lower(a.nf0), lower(a.nf1)],
        cm: [lower(a.cm0), lower(a.cm1), lower(a.cm2)],
        firstIndex: Number(a.firstIndex),
        memoHash: lower(a.memoHash),
        hint: lower(a.hint),
      };
    case "Consolidate":
      return {
        ...at,
        event: "Consolidate",
        nf: (a.nf as string[]).map(lower),
        cm: lower(a.cm),
        leaf: Number(a.index),
        memoHash: lower(a.memoHash),
        hint: lower(a.hint),
      };
    case "Payout":
      return {
        ...at,
        event: "Payout",
        positionId: word(a.positionId),
        shares: a.shares.toString(),
        assets: a.assets.toString(),
        recipient: lower(a.recipient),
        relayer: lower(a.relayer),
        fee: a.fee.toString(),
      };
    case "PayoutDeferred":
      return {
        ...at,
        event: "PayoutDeferred",
        payee: lower(a.payee),
        amount: a.amount.toString(),
      };
    default:
      return undefined;
  }
}

const ZERO = word(0n);

type Root = { root: string; leaves: number; block: number };
type RebuildLog = RebuildLogs["logs"][number];

/** A log as the prover's `rebuild` reads it (SPEC §7.3), or undefined for one it does not read. */
export function rebuildLog(log: PoolEvent): RebuildLog | undefined {
  const hint = (h: string) => (h === ZERO ? {} : { hint: h });
  if (log.event === "Deposit")
    return {
      event: "Deposit",
      tx: log.tx,
      position: log.positionId,
      cm: log.cm,
      index: log.leaf,
      shares: log.shares,
      ...hint(log.hint),
    };
  if (log.event === "Transact")
    return {
      event: "Transact",
      tx: log.tx,
      nf: log.nf,
      cm: log.cm,
      firstIndex: log.firstIndex,
      ...hint(log.hint),
    };
  if (log.event === "Consolidate")
    return {
      event: "Consolidate",
      tx: log.tx,
      nf: log.nf,
      cm: log.cm,
      index: log.leaf,
      ...hint(log.hint),
    };
  return undefined;
}

/** The leaves `logs` insert, as `[index, cm]` in index order. */
function placements(logs: readonly PoolEvent[]): [number, string][] {
  const placed: [number, string][] = [];
  for (const log of logs)
    if (log.event === "Deposit" || log.event === "Consolidate")
      placed.push([log.leaf, log.cm]);
    else if (log.event === "Transact")
      log.cm.forEach((cm, k) => placed.push([log.firstIndex + k, cm]));
  return placed.sort((x, y) => x[0] - y[0]);
}

/**
 * Logs in chain order with their leaves, nullifiers, listed positions and committed roots indexed:
 * append-only. A history keeps one for its kept logs and every view it reads shares it, each up to
 * its own length (`PoolView`), so a sync indexes only the logs it adds. A view lays the logs
 * after them (the shallow tail a later sync reads again) in a small ledger of its own, whose first
 * leaf and log follow the shared one's (`leafBase`, `logBase`).
 */
export class PoolLedger {
  readonly logs: PoolEvent[] = [];
  readonly leaves: string[] = [];
  /** Each commitment's first leaf, and its later ones (equal deposits share a commitment). */
  private readonly first = new Map<string, number>();
  private readonly repeats = new Map<string, number[]>();
  /** Each nullifier's log (its position, from `logBase`) and transaction. */
  private readonly spentAt = new Map<string, number>();
  private readonly spentTx = new Map<string, string>();
  readonly positions: string[] = [];
  readonly positionAt: number[] = [];
  readonly roots: Root[] = [];
  readonly rootAt: number[] = [];
  constructor(
    readonly leafBase = 0,
    readonly logBase = 0,
  ) {}
  get leafCount() {
    return this.leafBase + this.leaves.length;
  }
  get logCount() {
    return this.logBase + this.logs.length;
  }

  /**
   * Adds `logs`, which follow the ledger's in chain order. Their leaves must continue the ledger's
   * without a gap or a repeat; otherwise nothing is added.
   */
  append(logs: readonly PoolEvent[]) {
    const placed = placements(logs);
    const start = this.leafCount;
    placed.forEach(([index], k) => {
      if (index !== start + k)
        throw new Error(`Leaf ${start + k} is missing from the pool's logs`);
    });
    for (const log of logs) {
      const at = this.logCount;
      this.logs.push(log);
      switch (log.event) {
        case "PositionRegistered":
          this.positions.push(log.positionId);
          this.positionAt.push(at);
          break;
        case "RootCommitted":
          this.roots.push({
            root: log.root,
            leaves: log.leaves,
            block: log.block,
          });
          this.rootAt.push(at);
          break;
        case "Transact":
        case "Consolidate":
          // A nullifier is spent once: the pool refuses it again.
          for (const nf of log.nf)
            if (!this.spentAt.has(nf)) {
              this.spentAt.set(nf, at);
              this.spentTx.set(nf, log.tx);
            }
          break;
      }
    }
    for (const [index, cm] of placed) {
      this.leaves.push(cm);
      // The first leaf of a commitment that appears twice (two deposits of one `cm`) is enough to
      // find it; each is spent by its own index's nullifier.
      if (!this.first.has(cm)) this.first.set(cm, index);
      else {
        const more = this.repeats.get(cm);
        if (more) more.push(index);
        else this.repeats.set(cm, [index]);
      }
    }
  }

  /** The first leaf of `cm` below `leaves`. */
  indexOf(cm: string, leaves = this.leafCount): number | undefined {
    const at = this.first.get(cm);
    return at !== undefined && at < leaves ? at : undefined;
  }
  /** Every leaf of `cm` below `leaves`, in order. */
  indicesOf(cm: string, leaves = this.leafCount): number[] {
    const at = this.indexOf(cm, leaves);
    if (at === undefined) return [];
    const more = this.repeats.get(cm) ?? [];
    return [at, ...more.filter((index) => index < leaves)];
  }
  /** The transaction that spent `nf` in the logs before `logs`. */
  spentBy(nf: string, logs = this.logCount): string | undefined {
    const at = this.spentAt.get(nf);
    return at !== undefined && at < logs ? this.spentTx.get(nf) : undefined;
  }
  /** The nullifiers spent in the logs before `logs`. */
  spentNullifiers(logs = this.logCount): string[] {
    const out: string[] = [];
    for (const [nf, at] of this.spentAt) if (at < logs) out.push(nf);
    return out;
  }
  /** How many of `at` (log positions in order) are below `logs`. */
  static countBelow(at: readonly number[], logs: number) {
    let lo = 0;
    let hi = at.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (at[mid] < logs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}

/**
 * The pool as its logs give it, at `head`. A view of a `PoolHistory` shares the history's
 * `PoolLedger` up to the length the ledger had when the view was read (`confirmedLogs`), and holds
 * the logs after it itself; a later sync's appends never change an earlier view.
 */
export class PoolView {
  /** The history's shared ledger: logs `0..confirmedLogs` of the view are its first. */
  readonly ledger: PoolLedger;
  readonly confirmedLogs: number;
  private readonly confirmedLeaves: number;
  private readonly confirmedRoots: number;
  private readonly confirmedPositions: number;
  /** The logs after the shared ones. */
  private readonly tail: PoolLedger;
  private cache: {
    logs?: readonly PoolEvent[];
    leaves?: string[];
    positions?: string[];
    roots?: Root[];
    spent?: Set<string>;
  } = {};

  /**
   * The view of `logs` in chain order. With `ledger`, the view of the ledger as it is now followed by
   * `logs` (what a history reads); the ledger may grow later without changing the view.
   * `blockTime` gives a block's timestamp from the history's RPC (undefined when it can't).
   */
  constructor(
    readonly head: ChainHead,
    logs: readonly PoolEvent[],
    ledger?: PoolLedger,
    readonly blockTime?: (block: number) => Promise<number | undefined>,
  ) {
    if (!ledger) {
      ledger = new PoolLedger();
      ledger.append(logs);
      this.cache.logs = logs;
      logs = [];
    }
    this.ledger = ledger;
    this.confirmedLogs = ledger.logCount;
    this.confirmedLeaves = ledger.leafCount;
    this.confirmedRoots = ledger.roots.length;
    this.confirmedPositions = ledger.positions.length;
    this.tail = new PoolLedger(ledger.leafCount, ledger.logCount);
    this.tail.append(logs);
  }
  get time() {
    return this.head.timestamp;
  }
  /** How many logs the view holds. */
  get logCount() {
    return this.tail.logCount;
  }
  /** How many leaves the pool's tree has in the view. */
  get leafCount() {
    return this.tail.leafCount;
  }
  /** Log `i` in chain order. */
  log(i: number): PoolEvent {
    return i < this.confirmedLogs
      ? this.ledger.logs[i]
      : this.tail.logs[i - this.confirmedLogs];
  }
  /** Every log in chain order (a copy, made once per view). */
  get logs(): readonly PoolEvent[] {
    return (this.cache.logs ??=
      this.confirmedLogs === this.ledger.logs.length && !this.tail.logs.length
        ? this.ledger.logs.slice()
        : [
            ...this.ledger.logs.slice(0, this.confirmedLogs),
            ...this.tail.logs,
          ]);
  }
  /** The leaves in tree order (a copy, made once per view). */
  get leaves(): string[] {
    return (this.cache.leaves ??= [
      ...this.ledger.leaves.slice(0, this.confirmedLeaves),
      ...this.tail.leaves,
    ]);
  }
  /** The listed positions (`PositionRegistered`, add-only). */
  get positions(): string[] {
    return (this.cache.positions ??= [
      ...this.ledger.positions.slice(0, this.confirmedPositions),
      ...this.tail.positions,
    ]);
  }
  /** Committed roots in order, each with the leaves under it. */
  get roots(): Root[] {
    return (this.cache.roots ??= [
      ...this.ledger.roots.slice(0, this.confirmedRoots),
      ...this.tail.roots,
    ]);
  }
  /** The spent nullifiers. */
  get spent(): Set<string> {
    return (this.cache.spent ??= new Set([
      ...this.ledger.spentNullifiers(this.confirmedLogs),
      ...this.tail.spentNullifiers(),
    ]));
  }
  /** How many logs this view and `other` share for certain: the same ledger up to the shorter. */
  sharedLogs(other: PoolView): number {
    return other.ledger === this.ledger
      ? Math.min(other.confirmedLogs, this.confirmedLogs)
      : 0;
  }
  indexOf(cm: string): number | undefined {
    const c = lower(cm);
    return this.ledger.indexOf(c, this.confirmedLeaves) ?? this.tail.indexOf(c);
  }
  /** Every leaf index of `cm` (a commitment deposited twice is two notes). */
  indicesOf(cm: string): number[] {
    const c = lower(cm);
    return [
      ...this.ledger.indicesOf(c, this.confirmedLeaves),
      ...this.tail.indicesOf(c),
    ];
  }
  isSpent(nf: string) {
    return this.spentBy(nf) !== undefined;
  }
  /** The transaction that spent `nf`, if the logs hold it. */
  spentBy(nf: string): string | undefined {
    const n = lower(nf);
    return this.ledger.spentBy(n, this.confirmedLogs) ?? this.tail.spentBy(n);
  }
  /** The latest committed root over at least `leaves` leaves: the one a proof should name. */
  committedRoot(leaves: number) {
    for (let i = this.tail.roots.length - 1; i >= 0; i--)
      if (this.tail.roots[i].leaves >= leaves) return this.tail.roots[i];
    for (let i = this.confirmedRoots - 1; i >= 0; i--)
      if (this.ledger.roots[i].leaves >= leaves) return this.ledger.roots[i];
    return undefined;
  }
  /** The oldest committed root over at least `leaves` leaves: the oldest a refund can name. */
  firstRoot(leaves: number) {
    for (let i = 0; i < this.confirmedRoots; i++)
      if (this.ledger.roots[i].leaves >= leaves) return this.ledger.roots[i];
    return this.tail.roots.find((r) => r.leaves >= leaves);
  }
  /** The logs as the prover's `rebuild` reads them (SPEC §7.3). */
  rebuildLogs(): RebuildLogs {
    const logs: RebuildLogs["logs"] = [];
    for (let i = 0; i < this.logCount; i++) {
      const log = rebuildLog(this.log(i));
      if (log) logs.push(log);
    }
    return { positions: this.positions, logs };
  }
}

export interface PoolHistoryOptions {
  chainId: number;
  pool: string;
  deploymentBlock: number;
  provider: Provider;
  store?: PoolHistoryStore;
}

/** The kept logs in memory: the ledger through block `through`, whose hash is `hash`. */
interface Kept {
  ledger: PoolLedger;
  through: number;
  hash: string;
  /** The store holds the same logs: a sync appends to it rather than replacing it. */
  stored: boolean;
}

/** The pool's history, held once for every wallet of a pool. */
export class PoolHistory {
  private readonly store: PoolHistoryStore;
  private running?: Promise<PoolView>;
  private resetting?: Promise<void>;
  /** Read from the store once, then extended by each sync. */
  private kept?: Kept;
  private loaded = false;
  /** Timestamps of blocks a wallet asked for (`blockTime`), by number. */
  private readonly times = new Map<number, number>();
  constructor(readonly options: PoolHistoryOptions) {
    this.store = options.store ?? memoryHistoryStore();
  }

  /** Every log through the head, and the view they give. Concurrent calls share one read. */
  sync(): Promise<PoolView> {
    this.running ??= (
      this.resetting?.then(() => this.read()) ?? this.read()
    ).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /**
   * Drops the kept history: the next sync reads every log from the deployment again. A read under
   * way adds to the kept logs, so it ends first, and a sync asked for meanwhile waits for the reset.
   */
  async reset() {
    const before = [this.resetting, this.running];
    const reset = Promise.allSettled(before).then(() => {
      this.loaded = true;
      return this.drop();
    });
    const settled = reset
      .catch(() => undefined)
      .finally(() => {
        if (this.resetting === settled) this.resetting = undefined;
      });
    this.resetting = settled;
    await reset;
  }

  /** Forgets every kept log, here and in the store. */
  private async drop() {
    this.kept = undefined;
    await this.store.clear();
  }

  /**
   * The timestamp of block `number`, as the RPC gives it, or undefined when it gives none. Asked for
   * final blocks only, so it is remembered.
   */
  async blockTime(number: number): Promise<number | undefined> {
    const known = this.times.get(number);
    if (known !== undefined) return known;
    try {
      const block = await this.options.provider.getBlock(number);
      if (!block || !Number.isSafeInteger(block.timestamp)) return undefined;
      if (this.times.size >= KEPT_TIMES)
        this.times.delete(this.times.keys().next().value!);
      this.times.set(number, block.timestamp);
      return block.timestamp;
    } catch {
      return undefined;
    }
  }

  /**
   * The kept block as the RPC gives it now. A node behind it answers with no block, which says
   * nothing about the kept logs: it is asked again, then the sync fails and the kept logs stay.
   */
  private async keptBlock(number: number) {
    for (let read = 1; ; read++) {
      const block = await this.options.provider.getBlock(number);
      if (block) return block;
      if (read >= KEPT_BLOCK_READS)
        throw new Error(
          `The RPC has no block ${number} yet: it is behind the chain. Try again, or use another RPC.`,
        );
      await pause(KEPT_BLOCK_PAUSE_MS * read);
    }
  }

  /** The newest finalized block, if the RPC names one (an RPC without the tag names none). */
  private async finalizedBlock() {
    try {
      const number = (await this.options.provider.getBlock("finalized"))
        ?.number;
      return number !== undefined && Number.isSafeInteger(number) && number >= 0
        ? number
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** The store's snapshot as a ledger, if it is this pool's and complete. */
  private async load(): Promise<Kept | undefined> {
    const { chainId, pool, deploymentBlock } = this.options;
    const kept = await this.store.load();
    if (
      !kept ||
      kept.chainId !== chainId ||
      lower(kept.pool) !== lower(pool) ||
      kept.from !== deploymentBlock ||
      (!kept.includesDeferred &&
        kept.logs.some((log) => log.event === "Payout"))
    )
      return undefined;
    const ledger = new PoolLedger();
    try {
      ledger.append(kept.logs);
    } catch (error) {
      // Older wallets could save a page with a gap: read every log from the deployment again.
      await this.store.clear();
      throw error;
    }
    return { ledger, through: kept.through, hash: kept.hash, stored: true };
  }

  private async read(): Promise<PoolView> {
    const { provider, pool, deploymentBlock } = this.options;
    if (!this.loaded) {
      this.kept = await this.load();
      this.loaded = true;
    }
    if (this.kept) {
      const block = await this.keptBlock(this.kept.through);
      if (block.hash !== this.kept.hash) await this.drop();
    }
    const [latest, finalized] = await Promise.all([
      provider.getBlock("latest"),
      this.finalizedBlock(),
    ]);
    if (!latest?.hash) throw new Error("The RPC returned no latest block");
    const head: ChainHead = {
      number: latest.number,
      hash: latest.hash,
      timestamp: latest.timestamp,
      ...(finalized !== undefined && finalized <= latest.number
        ? { finalized }
        : {}),
    };
    const from = this.kept ? this.kept.through + 1 : deploymentBlock;
    const keepThrough = head.number - KEPT_DEPTH;
    const tail: PoolEvent[] = [];
    for await (const page of logRanges(
      provider,
      { address: pool },
      from,
      head.number,
    )) {
      const logs = decodeSorted(page.logs);
      // Logs deep enough to keep, while every earlier page was kept: kept as the page arrives, so
      // a download that fails later resumes after them.
      if (!tail.length && page.through < keepThrough) {
        // A page before the last deep one: kept through its last log, whose block hash the log
        // carries. A page without logs adds nothing to keep.
        const last = page.logs.reduce<Log | undefined>(
          (a, b) => (!a || b.blockNumber > a.blockNumber ? b : a),
          undefined,
        );
        if (!last) continue;
        if (last.blockHash) {
          await this.keep(last.blockNumber, last.blockHash, logs);
          continue;
        }
      } else if (!tail.length && keepThrough >= page.from) {
        // The last deep page: kept through the deepest block, whose hash the RPC gives.
        const deep = logs.filter((log) => log.block <= keepThrough);
        const block = await provider.getBlock(keepThrough);
        if (block?.hash) {
          await this.keep(keepThrough, block.hash, deep);
          tail.push(...logs.slice(deep.length));
          continue;
        }
      }
      tail.push(...logs);
    }
    try {
      return new PoolView(
        head,
        tail,
        this.kept?.ledger ?? new PoolLedger(),
        (block) => this.blockTime(block),
      );
    } catch (error) {
      // A gap after the kept logs: an older wallet's page, or a log the RPC dropped. Read every log
      // from the deployment again.
      if (this.kept) await this.drop();
      throw error;
    }
  }

  /** Adds `logs`, every log of the blocks after the kept ones through `through`, to the kept ledger and the store. */
  private async keep(through: number, hash: string, logs: PoolEvent[]) {
    const { chainId, pool, deploymentBlock } = this.options;
    const kept = (this.kept ??= {
      ledger: new PoolLedger(),
      through: deploymentBlock - 1,
      hash: "",
      stored: false,
    });
    const from = kept.through + 1;
    const previous = kept.hash;
    try {
      kept.ledger.append(logs);
    } catch (error) {
      await this.drop();
      throw error;
    }
    kept.through = through;
    kept.hash = hash;
    if (
      kept.stored &&
      this.store.append &&
      (await this.store.append({ from, through, hash, previous, logs }))
    )
      return;
    await this.store.replace({
      includesDeferred: true,
      chainId,
      pool: lower(pool),
      from: deploymentBlock,
      through,
      hash,
      logs: kept.ledger.logs,
    });
    kept.stored = true;
  }
}

/** A page of raw logs, decoded and in chain order. */
function decodeSorted(logs: Log[]): PoolEvent[] {
  const out: PoolEvent[] = [];
  for (const log of [...logs].sort(
    (a, b) => a.blockNumber - b.blockNumber || a.index - b.index,
  )) {
    const event = decodePoolLog(log);
    if (event) out.push(event);
  }
  return out;
}
