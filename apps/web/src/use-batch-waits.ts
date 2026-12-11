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
 * the records are the account's, so a wait survives it. A settled one is reported once to
 * `settled`, whether it settled while followed or while SEAL was closed; one that ended
 * unsettled (skipped, released, expired) to `ended`. One ended unsettled stays listed while this
 * device keeps its label (`labels`), so its outcome is said until the person clears it; one sent
 * now (`sentNow`) is no longer listed.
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
  ended: (id: string, status: RelayStatus) => void;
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
    for (const record of shown) {
      const { id } = record;
      // Settled while SEAL was closed: the sync found its outputs.
      if (record.state === "mined") {
        if (!reported.current.has(id)) {
          reported.current.add(id);
          callbacks.current.settled(id);
        }
        continue;
      }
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
      void wallet
        .followBatch(id, relayer(), {
          signal: controller.signal,
          onStatus: (status) => set(status.state as BatchWait, status.reason),
        })
        .then((status) => {
          if (controller.signal.aborted) return;
          set(status.state as BatchWait, status.reason);
          if (status.state === "settled") {
            reported.current.add(id);
            callbacks.current.settled(id, status);
          } else callbacks.current.ended(id, status);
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
  }, [wallet, relayer, key, tick, statuses]);

  return batchWaitRows(shown, labels, statuses, until);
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

/**
 * Each listed action's wait: the relayer's last status for it, else what its record says (its
 * outputs found in the pool, its deadline passed, or released), else waiting.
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
        : (status?.wait ??
          (record.state === "expired"
            ? "expired"
            : record.released
              ? "released"
              : "waiting"));
    const deadline = until(Number(record.deadline));
    const view = batchWaitView(wait, {
      reason: status?.reason,
      until: deadline,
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
