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
 * cache.
 */
import { type Log, type Provider } from "ethers";
import { SEAL_POOL } from "./abi.js";
import type { RebuildLogs } from "./types.js";

/** Logs at least this deep are kept between syncs. */
export const KEPT_DEPTH = 64;
/** The widest log query; a provider that refuses it is asked for halves. */
export const LOG_SPAN = 50_000;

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
    });

/** What a store keeps: the decoded logs through block `through`, whose hash is `hash`. */
export interface PoolHistorySnapshot {
  chainId: number;
  pool: string;
  from: number;
  through: number;
  hash: string;
  logs: PoolEvent[];
}
/** Where the history of one pool is kept between syncs. */
export interface PoolHistoryStore {
  load(): Promise<PoolHistorySnapshot | undefined>;
  replace(snapshot: PoolHistorySnapshot): Promise<void>;
  clear(): Promise<void>;
}
/** A store in memory, for Node and tests. */
export function memoryHistoryStore(): PoolHistoryStore {
  let kept: PoolHistorySnapshot | undefined;
  return {
    load: async () => (kept ? structuredClone(kept) : undefined),
    replace: async (snapshot) => {
      kept = structuredClone(snapshot);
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
    default:
      return undefined;
  }
}

const ZERO = word(0n);

/** The pool as its logs give it, at `head`. */
export class PoolView {
  readonly leaves: string[];
  readonly spent: Set<string>;
  readonly positions: string[];
  /** Committed roots in order, each with the leaves under it. */
  readonly roots: { root: string; leaves: number; block: number }[];
  private readonly at = new Map<string, number>();
  /** The transaction that spent each nullifier. */
  private readonly by = new Map<string, string>();
  constructor(
    readonly head: ChainHead,
    readonly logs: readonly PoolEvent[],
  ) {
    const placed: [number, string][] = [];
    this.spent = new Set();
    this.positions = [];
    this.roots = [];
    for (const log of logs)
      switch (log.event) {
        case "PositionRegistered":
          this.positions.push(log.positionId);
          break;
        case "Deposit":
          placed.push([log.leaf, log.cm]);
          break;
        case "RootCommitted":
          this.roots.push({
            root: log.root,
            leaves: log.leaves,
            block: log.block,
          });
          break;
        case "Transact":
          log.cm.forEach((cm, k) => placed.push([log.firstIndex + k, cm]));
          for (const nf of log.nf) {
            this.spent.add(nf);
            this.by.set(nf, log.tx);
          }
          break;
        case "Consolidate":
          placed.push([log.leaf, log.cm]);
          for (const nf of log.nf) {
            this.spent.add(nf);
            this.by.set(nf, log.tx);
          }
          break;
      }
    placed.sort((x, y) => x[0] - y[0]);
    placed.forEach(([index, cm], k) => {
      if (index !== k)
        throw new Error(`Leaf ${k} is missing from the pool's logs`);
      // The first leaf of a commitment that appears twice (two deposits of one `cm`) is enough to
      // find it; each is spent by its own index's nullifier.
      if (!this.at.has(cm)) this.at.set(cm, k);
    });
    this.leaves = placed.map(([, cm]) => cm);
  }
  get time() {
    return this.head.timestamp;
  }
  indexOf(cm: string): number | undefined {
    return this.at.get(lower(cm));
  }
  /** Every leaf index of `cm` (a commitment deposited twice is two notes). */
  indicesOf(cm: string): number[] {
    const c = lower(cm);
    const out: number[] = [];
    this.leaves.forEach((leaf, i) => {
      if (leaf === c) out.push(i);
    });
    return out;
  }
  isSpent(nf: string) {
    return this.spent.has(lower(nf));
  }
  /** The transaction that spent `nf`, if the logs hold it. */
  spentBy(nf: string): string | undefined {
    return this.by.get(lower(nf));
  }
  /** The latest committed root over at least `leaves` leaves: the one a proof should name. */
  committedRoot(leaves: number) {
    for (let i = this.roots.length - 1; i >= 0; i--)
      if (this.roots[i].leaves >= leaves) return this.roots[i];
    return undefined;
  }
  /** The oldest committed root over at least `leaves` leaves: the oldest a refund can name. */
  firstRoot(leaves: number) {
    return this.roots.find((r) => r.leaves >= leaves);
  }
  /** The prover's `leaves` witness: every commitment under a root of `count` leaves. */
  witnessLeaves(count: number): string[] {
    if (count > this.leaves.length)
      throw new Error("A root over leaves this history has not read");
    return count === 0 ? [] : [`0 ${this.leaves.slice(0, count).join(" ")}`];
  }
  /** The logs as the prover's `rebuild` reads them (SPEC §7.3). */
  rebuildLogs(): RebuildLogs {
    const logs: RebuildLogs["logs"] = [];
    const hint = (h: string) => (h === ZERO ? {} : { hint: h });
    for (const log of this.logs)
      if (log.event === "Deposit")
        logs.push({
          event: "Deposit",
          tx: log.tx,
          position: log.positionId,
          cm: log.cm,
          index: log.leaf,
          shares: log.shares,
          ...hint(log.hint),
        });
      else if (log.event === "Transact")
        logs.push({
          event: "Transact",
          tx: log.tx,
          nf: log.nf,
          cm: log.cm,
          firstIndex: log.firstIndex,
          ...hint(log.hint),
        });
      else if (log.event === "Consolidate")
        logs.push({
          event: "Consolidate",
          tx: log.tx,
          nf: log.nf,
          cm: log.cm,
          index: log.leaf,
          ...hint(log.hint),
        });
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

const rangeLimited = (error: unknown) =>
  /range|limit|too many|exceed|block range|response size|query returned more/i.test(
    String((error as { message?: unknown })?.message ?? error),
  );

/** The pool's history, held once for every wallet of a pool. */
export class PoolHistory {
  private readonly store: PoolHistoryStore;
  private running?: Promise<PoolView>;
  constructor(readonly options: PoolHistoryOptions) {
    this.store = options.store ?? memoryHistoryStore();
  }

  /** Every log through the head, and the view they give. Concurrent calls share one read. */
  sync(): Promise<PoolView> {
    this.running ??= this.read().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** Drops the kept history: the next sync reads every log from the deployment again. */
  async reset() {
    await this.store.clear();
  }

  private async read(): Promise<PoolView> {
    const { provider, pool, chainId, deploymentBlock } = this.options;
    let kept = await this.store.load();
    if (
      kept &&
      (kept.chainId !== chainId ||
        lower(kept.pool) !== lower(pool) ||
        kept.from !== deploymentBlock)
    )
      kept = undefined;
    if (kept) {
      const block = await provider.getBlock(kept.through);
      if (!block || block.hash !== kept.hash) {
        await this.store.clear();
        kept = undefined;
      }
    }
    const latest = await provider.getBlock("latest");
    if (!latest?.hash) throw new Error("The RPC returned no latest block");
    const head: ChainHead = {
      number: latest.number,
      hash: latest.hash,
      timestamp: latest.timestamp,
    };
    const from = kept ? kept.through + 1 : deploymentBlock;
    const fresh = await this.download(from, head.number);
    const logs = [...(kept?.logs ?? []), ...fresh];
    // Validate the combined leaf sequence before advancing the checkpoint.
    // Older wallets could save a page with a gap. In that case the next
    // sync needs to start from deployment to fetch the missing log.
    let view: PoolView;
    try {
      view = new PoolView(head, logs);
    } catch (error) {
      if (kept) await this.store.clear();
      throw error;
    }
    const keepThrough = head.number - KEPT_DEPTH;
    if (keepThrough >= from) {
      const block = await provider.getBlock(keepThrough);
      if (block?.hash)
        await this.store.replace({
          chainId,
          pool: lower(pool),
          from: deploymentBlock,
          through: keepThrough,
          hash: block.hash,
          logs: logs.filter((l) => l.block <= keepThrough),
        });
    }
    return view;
  }

  private async download(from: number, to: number): Promise<PoolEvent[]> {
    const out: PoolEvent[] = [];
    let span = LOG_SPAN;
    while (from <= to) {
      const end = Math.min(to, from + span - 1);
      let logs: Log[];
      try {
        logs = await this.options.provider.getLogs({
          address: this.options.pool,
          fromBlock: from,
          toBlock: end,
        });
      } catch (error) {
        if (span > 1 && rangeLimited(error)) {
          span = Math.max(1, Math.floor(span / 2));
          continue;
        }
        throw error;
      }
      logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
      for (const log of logs) {
        const event = decodePoolLog(log);
        if (event) out.push(event);
      }
      from = end + 1;
    }
    return out;
  }
}
