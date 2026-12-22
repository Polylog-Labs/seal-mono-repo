import { useEffect, useRef, useState } from "react";
import {
  isFinalBatchSlot,
  isFinalInFlight,
  RelayerError,
  type InFlightRecord,
  type RelayStatus,
} from "@seal-pool/sdk/stark";
import {
  batchWaitView,
  type BatchSlotLabel,
  type BatchWait,
  type BatchWaitView,
} from "./batch-settlement";

/** One batched action's wait, as the Activity panel lists it. */
export interface BatchWaitRow {
  id: string;
  record: InFlightRecord;
  /** What this device saved of it when it queued it; absent for one queued elsewhere. */
  label?: BatchSlotLabel;
  wait: BatchWait;
  view: BatchWaitView;
  /** Its deadline as the wait says it ("3:12 PM"): it times out then if no batch settled it. */
  until: string;
}

/** What `useBatchWaits` follows with: the account's wallet (`SealAccountWallet`) and relayer. */
export interface BatchWaitWallet {
  inFlight(): InFlightRecord[];
  followBatch(
    id: string,
    relay: { followBatch(...args: never[]): Promise<RelayStatus> },
    options?: {
      signal?: AbortSignal;
      onStatus?: (status: RelayStatus) => void;
    },
  ): Promise<RelayStatus>;
}

/** How long a status that couldn't be read waits before it is asked again. */
const RETRY_MS = 30_000;

/**
 * The account's batched actions (`route: "batch"` in-flight records) and where each stands, each
 * followed at the relayer (`followBatch`) from the moment it is queued, and again after a reload:
 * the records are the account's, so a wait survives it. The chain decides over the relayer: a
 * record the sync found settled (its outputs in the pool) or expired (its deadline passed with
 * its notes unspent) is final whatever the relayer said last or can't say now, and is no longer
 * followed. A settled one is reported once to `settled`, whether it settled while followed, while
 * the relayer couldn't be read, or while SEAL was closed; one the relayer says ended unsettled
 * (skipped, released, expired) to `ended`, and once more when the chain ends it. The relayer's
 * word doesn't free its notes: the pool can still settle it until its deadline (#380), so it is
 * listed, holding them, until the chain settles it, replaces it or passes its deadline. Then one
 * that ended unsettled stays listed while this device keeps its label (`labels`), so its outcome
 * is said until the person clears it; one sent now (`sentNow`) is no longer listed.
 */
export function useBatchWaits({
  wallet,
  relayer,
  labels,
  until,
  settled,
  ended,
}: {
  wallet?: BatchWaitWallet;
  /** The relayer client to follow with (`batchFollower`), or none: nothing is followed. */
  relayer?: () => { followBatch(...args: never[]): Promise<RelayStatus> };
  labels: Readonly<Record<string, BatchSlotLabel>>;
  /** The slot's deadline (Unix seconds) as the wait says it: "3:12 PM". */
  until: (deadline: number) => string;
  settled: (id: string, status?: RelayStatus) => void;
  /**
   * The relayer dropped it (`status`): it holds its notes until its deadline. Or, with no
   * `status`, the chain ended it: its deadline passed and its notes are free again.
   */
  ended: (id: string, status?: RelayStatus) => void;
}): BatchWaitRow[] {
  const [statuses, setStatuses] = useState<
    Record<string, { wait: BatchWait; reason?: string }>
  >({});
  const [tick, setTick] = useState(0);
  const following = useRef(new Map<string, AbortController>());
  const reported = useRef(new Set<string>());
  const retryAt = useRef(new Map<string, number>());
  const callbacks = useRef({ settled, ended });
  callbacks.current = { settled, ended };
  const saved = useRef(labels);
  saved.current = labels;

  const shown = shownBatchRecords(wallet?.inFlight() ?? [], labels);
  const key = shown
    .map((record) => `${record.id}:${record.state}:${record.released ?? ""}`)
    .join();

  // A new wallet (another account, or the same one opened again) follows from scratch.
  useEffect(() => {
    const running = following.current;
    return () => {
      for (const controller of running.values()) controller.abort();
      running.clear();
      reported.current.clear();
      setStatuses({});
    };
  }, [wallet]);

  useEffect(() => {
    if (!wallet) return;
    const live = new Set<string>();
    for (const record of shown) {
      const { id } = record;
      // Final on chain: the sync found its outputs (settled, perhaps while SEAL was closed or the
      // relayer couldn't be read), or its deadline passed with its notes unspent (expired).
      if (isFinalInFlight(record.state)) {
        if (!reported.current.has(id)) {
          reported.current.add(id);
          if (record.state === "mined") callbacks.current.settled(id);
          else callbacks.current.ended(id);
        }
        continue;
      }
      live.add(id);
      const known = statuses[id]?.wait;
      // Followed until final, and once after a reload for one already released, to say how it
      // ended. A status that couldn't be read is asked again after a while.
      if (
        !relayer ||
        !record.quoteId ||
        isFinalInFlight(record.state) ||
        following.current.has(id) ||
        (known !== undefined &&
          (isFinalBatchSlot(known) || known === "unknown")) ||
        // Released, and how it ended already read.
        (record.released && known !== undefined && known !== "checking") ||
        (retryAt.current.get(id) ?? 0) > Date.now()
      )
        continue;
      const controller = new AbortController();
      following.current.set(id, controller);
      const set = (wait: BatchWait, reason?: string) =>
        setStatuses((all) => ({ ...all, [id]: { wait, reason } }));
      void followBatchSlot(wallet, id, relayer(), {
        signal: controller.signal,
        queued: () => saved.current[id] !== undefined,
        onStatus: (status) => set(status.state as BatchWait, status.reason),
      })
        .then((status) => {
          if (controller.signal.aborted) return;
          set(status.state as BatchWait, status.reason);
          if (reported.current.has(id)) return;
          // Not settled by the relayer: the slot can still settle until its deadline, so only the
          // chain's word (above) ends it, and reports it settled if it does after all (#380).
          if (status.state !== "settled")
            return callbacks.current.ended(id, status);
          reported.current.add(id);
          callbacks.current.settled(id, status);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          if (error instanceof RelayerError && error.httpStatus === 404)
            return set("unknown");
          set("checking");
          retryAt.current.set(id, Date.now() + RETRY_MS);
          setTimeout(() => setTick((n) => n + 1), RETRY_MS);
        })
        .finally(() => {
          if (following.current.get(id) === controller)
            following.current.delete(id);
        });
    }
    // One the chain decided, or no longer listed, is followed no more.
    for (const [id, controller] of following.current)
      if (!live.has(id)) {
        controller.abort();
        following.current.delete(id);
      }
  }, [wallet, relayer, key, tick, statuses]);

  return batchWaitRows(shown, labels, statuses, until);
}

/** How long a follow that read `unknown` too early waits before it follows again. */
export const REFOLLOW_MS = 5_000;

/** Why a follow that read `unknown` too early stopped (`followBatchSlot`). */
const EARLY = new Error("Followed again: the relayer had not listed it yet");

/** Resolves after `ms`, or rejects with the signal's reason once it aborts. */
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}

/**
 * Follows a batch slot (`wallet.followBatch`) until the relayer says it is final, reporting each
 * state its wait shows to `onStatus`. The relayer says `unknown` of a slot it hasn't admitted
 * yet, as while this device still submits it: it no longer lists one only after it said a slot
 * state of it, or once this device saved its label (`queued`, when the relayer queued it).
 * An `unknown` read before either is not shown, and the slot is followed again after
 * `refollowMs`: a follow reports a state only when it changes, so it would never read that
 * `unknown` again once the label is saved, nor say "Not found" of a slot the relayer forgot.
 */
export async function followBatchSlot(
  wallet: Pick<BatchWaitWallet, "followBatch">,
  id: string,
  relay: { followBatch(...args: never[]): Promise<RelayStatus> },
  {
    signal,
    queued,
    onStatus,
    refollowMs = REFOLLOW_MS,
  }: {
    signal: AbortSignal;
    queued: () => boolean;
    onStatus: (status: RelayStatus) => void;
    refollowMs?: number;
  },
): Promise<RelayStatus> {
  let listed = false;
  for (;;) {
    signal.throwIfAborted();
    const early = new AbortController();
    const stop = () => early.abort(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await wallet.followBatch(id, relay, {
        signal: early.signal,
        onStatus: (status) => {
          if (status.state === "unknown" && !listed && !queued()) {
            early.abort(EARLY);
            return;
          }
          if (status.state !== "unknown") listed = true;
          onStatus(status);
        },
      });
    } catch (error) {
      if (signal.aborted || early.signal.reason !== EARLY) throw error;
    } finally {
      signal.removeEventListener("abort", stop);
    }
    await pause(refollowMs, signal);
  }
}

const open = (record: InFlightRecord) =>
  !isFinalInFlight(record.state) && !record.released;

/**
 * The batched actions a wait is listed for: every open one, and one that ended while this device
 * keeps its label (never one sent now, or replaced).
 */
export function shownBatchRecords(
  records: readonly InFlightRecord[],
  labels: Readonly<Record<string, BatchSlotLabel>>,
) {
  return records.filter(
    (record) =>
      record.route === "batch" &&
      !labels[record.id]?.sentNow &&
      (open(record) ||
        (labels[record.id] !== undefined && record.state !== "replaced")),
  );
}

/** The relayer's own word that a slot ended unsettled, with its reason. */
const DROPPED: readonly BatchWait[] = ["skipped", "released", "expired"];

/**
 * Each listed action's wait. Settled once its outputs are in the pool, and expired once its
 * deadline passed with its notes unspent, whatever the relayer last said or can't say now
 * (keeping the relayer's own account of how it ended, when it gave one). Otherwise the relayer's
 * last status for it, else what its record says (released), else waiting.
 */
export function batchWaitRows(
  records: readonly InFlightRecord[],
  labels: Readonly<Record<string, BatchSlotLabel>>,
  statuses: Readonly<Record<string, { wait: BatchWait; reason?: string }>>,
  until: (deadline: number) => string,
): BatchWaitRow[] {
  return records.map((record) => {
    const status = statuses[record.id];
    const wait: BatchWait =
      record.state === "mined"
        ? "settled"
        : record.state === "expired" &&
            !(status && DROPPED.includes(status.wait))
          ? "expired"
          : (status?.wait ?? (record.released ? "released" : "waiting"));
    const deadline = until(Number(record.deadline));
    const view = batchWaitView(wait, {
      reason: status?.reason,
      until: deadline,
      hold: isFinalInFlight(record.state)
        ? "ended"
        : record.released
          ? "released"
          : "open",
    });
    return {
      id: record.id,
      record,
      label: labels[record.id],
      wait,
      until: deadline,
      view: {
        ...view,
        // Proved again only while the record still holds its action: not once it has ended.
        sendNow: view.sendNow && !isFinalInFlight(record.state),
      },
    };
  });
}
