/**
 * The account's notes its words rebuild (docs/hash-based/SPEC.md §4.14), found once per log.
 *
 * The prover's `rebuild` reads each action's hint on its own: a log's notes depend only on the logs
 * of its own transaction (an intent's credit, an RFQ leg's received note), and every log of a
 * transaction is in one block. So the logs can be read in pieces that end on a block, and the notes
 * of the history's kept logs (`PoolLedger`, append-only) are kept between syncs: a sync reads only
 * the logs it added, and the shallow tail each view lays over them. Whether a note is spent is the
 * view's (`PoolView.isSpent`), by the nullifier its opening gives.
 *
 * The logs go to `rebuild` in pieces of `DISCOVERY_CHUNK` logs, never as one JSON text of every
 * log (V8 refuses a string past about 537M characters). `prepare` yields between pieces, so the
 * first read of a large pool does not hold the page's thread.
 */
import { positionHex } from "./position.js";
import {
  rebuildLog,
  type PoolEvent,
  type PoolLedger,
  type PoolView,
} from "./history.js";
import type { NoteFile, RebuildLogs, StarkHelpers } from "./types.js";

/** Logs per `rebuild` call: about 2 MB of JSON. */
export const DISCOVERY_CHUNK = 4096;

/** A note the words rebuild, found at leaf `index` by log `at`. */
export interface FoundNote {
  index: number;
  /** The position of the log that made it, in the view's logs. */
  at: number;
  file: NoteFile;
  position: string;
  shares: bigint;
  cm: string;
  nf: string;
  /** A pending payment this account sent to a payment link (refundable). */
  pending: boolean;
}

interface Scan {
  /** The listed positions the notes were read with. */
  positions: string[];
  /** Ledger logs read. */
  through: number;
  notes: FoundNote[];
}

export interface NoteDiscoveryOptions {
  helpers: StarkHelpers;
  words: string;
  chainId: bigint;
  pool: string;
  /** Logs of earlier blocks hold none of the account's notes (its creation block). */
  startBlock?: number;
  nullifierOf(file: NoteFile, cm: string, index: number): string;
}

const lower = (s: string) => s.toLowerCase();

/** Whether `positions` start with every one of `listed` (listings are add-only). */
const covers = (positions: readonly string[], listed: readonly string[]) =>
  listed.length <= positions.length &&
  listed.every((p, i) => positions[i] === p);

export class NoteDiscovery {
  private readonly ledgers = new WeakMap<PoolLedger, Scan>();
  private readonly views = new WeakMap<PoolView, FoundNote[]>();
  constructor(private readonly options: NoteDiscoveryOptions) {}

  /** Every note the words rebuild in `view`, by leaf index. */
  found(view: PoolView): FoundNote[] {
    const known = this.views.get(view);
    if (known) return known;
    // A view-like object without a ledger (a test's): every log at once, as before.
    if (!view.ledger) return this.whole(view);
    const scan = this.scan(view);
    this.read(view, scan, view.confirmedLogs);
    return this.finish(view, scan);
  }

  /** `found`, reading the logs no sync read yet a piece at a time, yielding between pieces. */
  async prepare(view: PoolView, yieldNow: () => Promise<void>) {
    if (this.views.has(view) || !view.ledger) return;
    const scan = this.scan(view);
    while (scan.through < view.confirmedLogs) {
      this.read(view, scan, view.confirmedLogs, DISCOVERY_CHUNK);
      if (scan.through < view.confirmedLogs) await yieldNow();
    }
    if (!this.views.has(view)) this.finish(view, scan);
  }

  private whole(view: PoolView): FoundNote[] {
    const { helpers, words, chainId, pool } = this.options;
    const rebuilt = helpers.rebuild(
      words,
      chainId,
      pool,
      JSON.stringify(view.rebuildLogs()),
    );
    const out: FoundNote[] = [];
    for (const { index, note } of rebuilt.notes) {
      if (!note.position || !note.shares || !note.cm) continue;
      const cm = lower(note.cm);
      out.push({
        index,
        at: 0,
        file: note,
        position: positionHex(note.position),
        shares: BigInt(note.shares),
        cm,
        nf: this.options.nullifierOf(note, cm, index),
        pending: note.recipientPk !== undefined,
      });
    }
    this.views.set(view, out);
    return out;
  }

  /** The ledger's scan, started again when `view` lists a position it was not read with. */
  private scan(view: PoolView): Scan {
    const listed = view.positions;
    let scan = this.ledgers.get(view.ledger);
    if (!scan || !covers(scan.positions, listed)) {
      scan = { positions: listed, through: 0, notes: [] };
      this.ledgers.set(view.ledger, scan);
    }
    return scan;
  }

  /** Reads ledger logs from `scan.through` up to `end`, at most about `limit` of them. */
  private read(view: PoolView, scan: Scan, end: number, limit = Infinity) {
    if (scan.through >= end) return;
    const stop = this.blockEnd(view, scan.through, end, limit);
    scan.notes.push(...this.rebuild(view, scan.through, stop, scan.positions));
    scan.through = stop;
  }

  /** The notes of `view`: the ledger's below its length, then its own tail's. */
  private finish(view: PoolView, scan: Scan): FoundNote[] {
    const shared = scan.notes.filter((n) => n.at < view.confirmedLogs);
    const tail = this.rebuild(
      view,
      view.confirmedLogs,
      view.logCount,
      view.positions,
    );
    const byIndex = new Map<number, FoundNote>();
    for (const note of [...shared, ...tail]) byIndex.set(note.index, note);
    const out = [...byIndex.values()].sort((a, b) => a.index - b.index);
    this.views.set(view, out);
    return out;
  }

  /** A position after `from`, at most `limit` logs on and never inside a block, up to `end`. */
  private blockEnd(view: PoolView, from: number, end: number, limit: number) {
    if (end - from <= limit) return end;
    let stop = from + limit;
    const block = view.log(stop - 1).block;
    while (stop < end && view.log(stop).block === block) stop++;
    return stop;
  }

  /** The notes the words rebuild from logs `from..to` of `view`, a piece at a time. */
  private rebuild(
    view: PoolView,
    from: number,
    to: number,
    positions: string[],
  ): FoundNote[] {
    const out: FoundNote[] = [];
    const { helpers, words, chainId, pool, startBlock } = this.options;
    if (!positions.length) {
      // The prover refuses a pool with no listed positions; so did every sync before.
      helpers.rebuild(
        words,
        chainId,
        pool,
        JSON.stringify({ positions, logs: [] }),
      );
      return out;
    }
    for (let start = from; start < to; ) {
      const stop = this.blockEnd(view, start, to, DISCOVERY_CHUNK);
      const logs: RebuildLogs["logs"] = [];
      // Each leaf's log, to tell which log made a note.
      const leafLog = new Map<number, number>();
      for (let i = start; i < stop; i++) {
        const log: PoolEvent = view.log(i);
        if (startBlock !== undefined && log.block < startBlock) continue;
        const read = rebuildLog(log);
        if (!read) continue;
        logs.push(read);
        if (read.event === "Transact")
          for (let k = 0; k < 3; k++) leafLog.set(read.firstIndex + k, i);
        else leafLog.set(read.index, i);
      }
      start = stop;
      if (!logs.length) continue;
      const rebuilt = helpers.rebuild(
        words,
        chainId,
        pool,
        JSON.stringify({ positions, logs }),
      );
      for (const { index, note } of rebuilt.notes) {
        if (!note.position || !note.shares || !note.cm) continue;
        const cm = lower(note.cm);
        out.push({
          index,
          at: leafLog.get(index) ?? stop - 1,
          file: note,
          position: positionHex(note.position),
          shares: BigInt(note.shares),
          cm,
          nf: this.options.nullifierOf(note, cm, index),
          pending: note.recipientPk !== undefined,
        });
      }
    }
    return out;
  }
}
