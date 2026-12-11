import { useEffect, useRef, useState } from "react";
import {
  PREFERENCE_EVENT,
  autoCollectEnabled,
  setAutoCollectEnabled,
  COLLECT_WAIT_MS,
  LATE_WAIT_MS,
  admitPayment,
  collected,
  collectFailed,
  dueCollection,
  planCollections,
  unplanned,
  worthCollecting,
  type CollectFailure,
  type CollectSchedule,
  type WaitRange,
} from "./auto-collect";
import { ProofOutOfMemory } from "./stark-prover";

/** A received reclaimable payment waiting for its claim, as the collector reads it. */
export interface PendingPayment {
  /** Its note's nullifier: one per note. */
  nf: string;
  /** In position shares, as the claim fee is. */
  value: bigint;
}

/** The claim fee rose past a 25th of the payment: it is left to collect by hand. */
export class PaymentTooSmall extends Error {
  constructor() {
    super("This payment is worth less than 25 claim fees.");
    this.name = "PaymentTooSmall";
  }
}

export interface CollectorHost<P extends PendingPayment = PendingPayment> {
  read(): CollectSchedule;
  /** Keep the schedule in the account's vault on this device. */
  write(schedule: CollectSchedule): void;
  /** Received reclaimable payments waiting now. */
  pending(): readonly P[];
  enabled(): boolean;
  /** Nothing else runs or is under review, and the relayer serves claims. */
  ready(): boolean;
  /** Today's claim fee for this payment, in its shares. */
  quote(payment: P): Promise<bigint>;
  /** Claims it on its own through the relayer, as Collect does. Its transaction hash, if known. */
  collect(payment: P): Promise<string | undefined>;
  /** After a failed claim: whether it still waits (not collected elsewhere, not taken back). */
  stillPending(payment: P): Promise<boolean>;
  waits(): { wait: WaitRange; late: WaitRange };
  now(): number;
  changed(): void;
  collected?(payment: P, hash: string | undefined): void;
  /** Its sender took it back first, or another device collected it. */
  gone?(payment: P): void;
}

/**
 * Collects received reclaimable payments one at a time, each when its wait runs out
 * (auto-collect.ts). Never two at once, never while `ready` says something else runs; `idle`
 * resolves once the claim under way, if any, is over.
 */
export class AutoCollector<P extends PendingPayment = PendingPayment> {
  /** The nullifier of the payment being claimed: set once its fee passed the check. */
  running?: string;
  /** A due payment is being checked or claimed: nothing else starts meanwhile. */
  private task?: Promise<void>;
  private planning?: Promise<void>;
  private opened = true;
  constructor(readonly host: CollectorHost<P>) {}

  /** The account opened again, or the setting was turned on: waits that ran out are redrawn. */
  reopen() {
    this.opened = true;
  }

  /** Brings the schedule up to date with the payments waiting now, quoting new ones' fees. */
  plan(): Promise<void> {
    // A sync while a plan runs (its quotes are awaited) plans once more after it.
    if (this.planning) {
      this.again = true;
      return this.planning;
    }
    this.planning = (async () => {
      do {
        this.again = false;
        await this.planOnce();
      } while (this.again);
    })().finally(() => {
      this.planning = undefined;
    });
    return this.planning;
  }
  private again = false;
  private async planOnce() {
    const { host } = this;
    if (!host.enabled()) return;
    const pending = host.pending();
    const keys = pending.map((p) => p.nf);
    const { late, wait } = host.waits();
    const pruned = planCollections(host.read(), keys, host.now(), {
      opened: this.opened,
      late,
    });
    this.opened = false;
    if (pruned.changed) this.save(pruned.schedule);
    for (const key of unplanned(host.read(), keys)) {
      const payment = pending.find((p) => p.nf === key)!;
      let fee: bigint;
      try {
        fee = await host.quote(payment);
      } catch {
        // No quote now (the relayer is down): planned at a later sync.
        continue;
      }
      if (!host.pending().some((p) => p.nf === key)) continue;
      this.save(
        admitPayment(host.read(), key, payment.value, fee, host.now(), wait),
      );
    }
  }

  /** Collects the payment due now, if any and if nothing else runs. */
  tick(): Promise<void> | undefined {
    const { host } = this;
    if (this.task || !host.enabled() || !host.ready()) return undefined;
    const pending = host.pending();
    const key = dueCollection(
      host.read(),
      pending.map((p) => p.nf),
      host.now(),
    );
    const payment = key && pending.find((p) => p.nf === key);
    if (!payment) return undefined;
    this.task = this.collectOne(payment).finally(() => {
      this.running = undefined;
      this.task = undefined;
      host.changed();
    });
    return this.task;
  }

  /** A due payment is being checked or claimed. */
  get busy() {
    return Boolean(this.task);
  }

  /** Resolves once no claim runs. */
  idle(): Promise<void> {
    return this.task ?? Promise.resolve();
  }

  private async collectOne(payment: P) {
    const { host } = this;
    let failure: CollectFailure;
    try {
      // The fee again, now: a payment it outgrew is left to collect by hand.
      const fee = await host.quote(payment);
      if (!worthCollecting(payment.value, fee)) throw new PaymentTooSmall();
      this.running = payment.nf;
      host.changed();
      const hash = await host.collect(payment);
      this.save(collected(host.read(), payment.nf));
      host.collected?.(payment, hash);
      return;
    } catch (error) {
      failure =
        error instanceof PaymentTooSmall
          ? "small"
          : error instanceof ProofOutOfMemory
            ? "failed"
            : "retry";
    }
    const waiting = await host.stillPending(payment).catch(() => true);
    if (!waiting) failure = "gone";
    this.save(collectFailed(host.read(), payment.nf, host.now(), failure));
    if (failure === "gone") host.gone?.(payment);
  }

  private save(schedule: CollectSchedule) {
    this.host.write(schedule);
    this.host.changed();
  }
}

/** How often a due payment is looked for. */
export const COLLECT_CHECK_MS = 5_000;

/**
 * The open account's collector: it plans after each sync and checks every few seconds for a
 * payment due. `host` is read afresh at each step, so it always sees the page's current state.
 */
export function useAutoCollect<P extends PendingPayment>(
  host: CollectorHost<P>,
  account: unknown,
  syncedAt: number,
) {
  const latest = useRef(host);
  latest.current = host;
  const [, render] = useState(0);
  const collector = useRef<AutoCollector<P>>(undefined);
  const owner = useRef<unknown>(undefined);
  if (!collector.current || owner.current !== account) {
    owner.current = account;
    collector.current = new AutoCollector<P>({
      read: () => latest.current.read(),
      write: (s) => latest.current.write(s),
      pending: () => latest.current.pending(),
      enabled: () => latest.current.enabled(),
      ready: () => latest.current.ready(),
      quote: (p) => latest.current.quote(p),
      collect: (p) => latest.current.collect(p),
      stillPending: (p) => latest.current.stillPending(p),
      waits: () => latest.current.waits(),
      now: () => latest.current.now(),
      changed: () => render((n) => n + 1),
      collected: (p, hash) => latest.current.collected?.(p, hash),
      gone: (p) => latest.current.gone?.(p),
    });
  }
  const current = collector.current;
  const enabled = host.enabled();
  const wasEnabled = useRef(enabled);
  useEffect(() => {
    if (enabled && !wasEnabled.current) current.reopen();
    wasEnabled.current = enabled;
  }, [enabled, current]);
  useEffect(() => {
    if (account && syncedAt && enabled) void current.plan();
  }, [current, account, syncedAt, enabled]);
  useEffect(() => {
    if (!account || !enabled) return;
    const timer = setInterval(() => void current.tick(), COLLECT_CHECK_MS);
    return () => clearInterval(timer);
  }, [current, account, enabled]);
  return current;
}

/** The setting "Collect received payments automatically", on this device. */
export function useAutoCollectPreference() {
  const [enabled, setEnabled] = useState(autoCollectEnabled);
  useEffect(() => {
    const update = () => setEnabled(autoCollectEnabled());
    window.addEventListener("storage", update);
    window.addEventListener(PREFERENCE_EVENT, update);
    return () => {
      window.removeEventListener("storage", update);
      window.removeEventListener(PREFERENCE_EVENT, update);
    };
  }, []);
  return { enabled, setEnabled: setAutoCollectEnabled };
}

/**
 * The waits in use. A test build (`VITE_SEAL_AUTO_COLLECT_TEST=1`) or the dev server may shorten
 * them for a browser test with `localStorage["seal:test:auto-collect-wait"] = "<min>-<max>"` (ms);
 * a production build has no such override: the branch is compiled out.
 */
export function collectWaits(): { wait: WaitRange; late: WaitRange } {
  if (
    import.meta.env.DEV ||
    import.meta.env.VITE_SEAL_AUTO_COLLECT_TEST === "1"
  ) {
    try {
      const match = /^(\d+)-(\d+)$/.exec(
        localStorage.getItem("seal:test:auto-collect-wait") ?? "",
      );
      if (match && Number(match[1]) <= Number(match[2])) {
        const range = { min: Number(match[1]), max: Number(match[2]) };
        return { wait: range, late: range };
      }
    } catch {
      /* No override. */
    }
  }
  return { wait: COLLECT_WAIT_MS, late: LATE_WAIT_MS };
}
