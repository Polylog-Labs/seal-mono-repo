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
 *
 * A deposit address is the same on every chain its factory is at (SPEC §4.12), so its own asset sent
 * to it on another chain is swept into that chain's pool with the issuing deployment's hint and
 * `deposit.rho`. `rebuild` reads hints with this deployment's domain only: the deposits it leaves
 * are read again with each of `depositDomains`.
 */
import { bytesToHex } from "@noble/hashes/utils.js";
import { openDepositHint, wordKeys } from "./memo.js";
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

/** A deployment, by the chain and pool that name its domain (SPEC §1.2). */
export interface DepositDomain {
  chainId: bigint;
  pool: string;
}

export interface NoteDiscoveryOptions {
  helpers: StarkHelpers;
  words: string;
  chainId: bigint;
  pool: string;
  /** Logs of earlier blocks hold none of the account's notes (its creation block). */
  startBlock?: number;
  /**
   * The other deployments whose deposit addresses the account may have issued: a deposit swept
   * here for one of them carries that deployment's hint, and its note that deployment's
   * `deposit.rho`.
   */
  depositDomains?: readonly DepositDomain[];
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
  /** What reading deposits with `depositDomains` takes, derived at its first deposit. */
  private elsewhere?: {
    domains: DepositDomain[];
    recoveryKey: Uint8Array;
    pk: string;
    sk: number[];
  };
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
    const found = new Set(out.map((note) => note.index));
    const swept = this.sweptElsewhere(view.rebuildLogs().logs, found);
    if (swept.length) {
      for (const { index, note } of swept)
        out.push(this.depositNote(index, 0, note));
      out.sort((a, b) => a.index - b.index);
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
      const found = new Set(rebuilt.notes.map((note) => note.index));
      for (const { index, note } of this.sweptElsewhere(logs, found))
        out.push(this.depositNote(index, leafLog.get(index) ?? stop - 1, note));
    }
    return out;
  }

  /**
   * The deposits of `logs` that `rebuild` left (`found` holds its leaves) whose hint one of
   * `depositDomains` opens and whose commitment that domain's `deposit.rho` gives: swept here for
   * an address another deployment issued. One HKDF per deposit and domain.
   */
  private sweptElsewhere(
    logs: RebuildLogs["logs"],
    found: ReadonlySet<number>,
  ): { index: number; note: NoteFile }[] {
    const { helpers, words, chainId, pool, depositDomains } = this.options;
    if (!depositDomains?.length) return [];
    const out: { index: number; note: NoteFile }[] = [];
    for (const log of logs) {
      if (log.event !== "Deposit" || !log.hint || found.has(log.index))
        continue;
      this.elsewhere ??= {
        domains: depositDomains.filter(
          (d) => d.chainId !== chainId || lower(d.pool) !== lower(pool),
        ),
        recoveryKey: wordKeys(words).recoveryKey,
        pk: helpers.accountPk(words),
        sk: helpers.depositNote(words, chainId, pool).sk,
      };
      const { domains, recoveryKey, pk, sk } = this.elsewhere;
      for (const domain of domains) {
        const nonce = openDepositHint(
          recoveryKey,
          domain.chainId,
          domain.pool,
          log.hint,
        );
        if (!nonce) continue;
        const blind = helpers.noteSecret(
          words,
          domain.chainId,
          domain.pool,
          "deposit.rho",
          `0x${bytesToHex(nonce)}`,
          0,
        );
        const pre = helpers.precommitment(pk, blind);
        const position = positionHex(log.position);
        const cm = helpers.noteCommitment(position, log.shares, pre);
        // A copied hint opens too: only the commitment shows the note is the account's.
        if (lower(cm) !== lower(log.cm)) continue;
        out.push({
          index: log.index,
          note: { sk, blind, pk, position, shares: log.shares, cm, pre },
        });
        break;
      }
    }
    return out;
  }

  private depositNote(index: number, at: number, note: NoteFile): FoundNote {
    const cm = lower(note.cm!);
    return {
      index,
      at,
      file: note,
      position: positionHex(note.position!),
      shares: BigInt(note.shares!),
      cm,
      nf: this.options.nullifierOf(note, cm, index),
      pending: false,
    };
  }
}
