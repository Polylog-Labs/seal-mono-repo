import { en } from "../../shared/i18n/core";
import type { IntentRequest, PreparedIntent } from "@seal-pool/sdk";
import type { ProofProgress } from "./types";

/**
 * Proving an order while its review is read.
 *
 * A one-proof order (a swap, or a limit order that holds its notes whole) is proved as soon as
 * its review is on screen and final: after the sync beside it, with the request the confirmation
 * would make then. Proving is local (the witness never leaves the worker), so starting early tells
 * nobody anything; the only costs are CPU and battery, so it is skipped on a hidden page, when the
 * browser asks to save data, and on a low battery that isn't charging. Confirming adopts the proof
 * (finished, or still running with its progress on the proof screen) when it is still fresh:
 * its auction must not start before it is published. Anything that changes the review (the
 * amount, the quote, the fee, the expiry, the notes, or leaving it) discards it. The wallet makes
 * the last check itself: `PositionWallet.placeIntent` uses a prepared proof only for exactly the
 * statement it rebuilds after its own sync (every public signal, the Merkle root included), and
 * proves afresh otherwise, so a stale proof is never saved or submitted.
 */

/** A proof adopted this close to its auction's start would publish after it. */
export const PUBLISH_MARGIN_MS = 5_000;

/**
 * Whether a proof made for a chain time `elapsedMs` ago still beats proving now. Its auction holds
 * the quote for `allowanceMs` after that time; proving afresh takes about `estimatedProofMs`. Used
 * while its auction is still ahead (less a margin to publish), or when proving afresh would end
 * later into the auction than this proof already is.
 */
export function speculationFresh({
  elapsedMs,
  allowanceMs,
  estimatedProofMs = 0,
}: {
  elapsedMs: number;
  allowanceMs: number;
  estimatedProofMs?: number;
}) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return false;
  return (
    elapsedMs + PUBLISH_MARGIN_MS <= Math.max(allowanceMs, estimatedProofMs)
  );
}

/** What the browser says about the device: proving early costs a whole proof's CPU. */
export interface DeviceHints {
  hidden: boolean;
  saveData?: boolean;
  battery?: { charging: boolean; level: number };
}
export function speculationAllowed({ hidden, saveData, battery }: DeviceHints) {
  if (hidden || saveData) return false;
  return !(battery && !battery.charging && battery.level < 0.2);
}

/** The exact intent a request asks for, as one text: equal texts, the same intent. */
export function intentRequestKey(request: IntentRequest) {
  return JSON.stringify([
    request.sellPosition.toLowerCase(),
    request.buyPosition.toLowerCase(),
    String(request.sellShares),
    String(request.startAmount),
    String(request.endAmount),
    String(request.auctionStart),
    String(request.auctionEnd),
    String(request.expiresAt),
    request.notes ? request.notes.map(String) : null,
  ]);
}

type Report = (message: string, proof?: ProofProgress) => void;

/** One proof made before its order was confirmed. */
export class Speculation {
  readonly key: string;
  private readonly controller = new AbortController();
  private sink?: Report;
  private last?: [string, ProofProgress | undefined];
  /** The prepared intent, or undefined if it failed or was aborted: it never rejects. */
  readonly result: Promise<PreparedIntent | undefined>;
  constructor(
    /** The review it belongs to. */
    readonly owner: object,
    readonly request: IntentRequest,
    run: (signal: AbortSignal, report: Report) => Promise<PreparedIntent>,
  ) {
    this.key = intentRequestKey(request);
    this.result = run(this.controller.signal, this.report).then(
      (prepared) => (this.controller.signal.aborted ? undefined : prepared),
      () => undefined,
    );
  }
  get signal() {
    return this.controller.signal;
  }
  /** The proof's latest progress, kept for whoever adopts it. */
  get progress() {
    return this.last?.[1];
  }
  private readonly report: Report = (message, proof) => {
    if (this.controller.signal.aborted) return;
    this.last = [message, proof];
    this.sink?.(message, proof);
  };
  /** Adopted: its progress shows on the proof screen from now on, where it stands first. */
  show(sink: Report) {
    this.sink = sink;
    if (this.last) sink(...this.last);
  }
  abort() {
    this.controller.abort(
      new DOMException(en("The review changed."), "AbortError"),
    );
  }
}

/** At most one speculation, owned by the review on screen. */
export class OptimisticProofs {
  private current?: Speculation;
  /** The last discarded speculation's end: its statement may still be building in the wallet. */
  private draining: Promise<unknown> = Promise.resolve();
  /** Starts proving `request` for `owner`, replacing any other speculation. */
  start(
    owner: object,
    request: IntentRequest,
    run: (signal: AbortSignal, report: Report) => Promise<PreparedIntent>,
  ) {
    const key = intentRequestKey(request);
    if (this.current?.owner === owner && this.current.key === key)
      return this.current;
    this.discard();
    return (this.current = new Speculation(owner, request, run));
  }
  /**
   * The speculation of `owner` for these notes, taken once: confirming uses it or discards it.
   * Nothing for another review, other notes, or one already discarded.
   */
  take(owner: object, notes?: IntentRequest["notes"]) {
    const current = this.current;
    this.current = undefined;
    if (
      !current ||
      current.owner !== owner ||
      current.signal.aborted ||
      (current.request.notes ?? []).map(String).join() !==
        (notes ?? []).map(String).join()
    ) {
      if (current) this.drop(current);
      return undefined;
    }
    return current;
  }
  /** Drops the speculation unless it belongs to `owner` (the review on screen). */
  keepOnly(owner: object | undefined) {
    if (this.current && this.current.owner !== owner) this.discard();
  }
  discard() {
    if (this.current) this.drop(this.current);
    this.current = undefined;
  }
  private drop(speculation: Speculation) {
    speculation.abort();
    this.draining = Promise.all([this.draining, speculation.result]);
  }
  /**
   * Ends any speculation that isn't `owner`'s and waits until every discarded one has let go of
   * the wallet: the wallet runs one action at a time, so confirming anything waits for this.
   */
  async release(owner?: object) {
    if (this.current && this.current.owner !== owner) this.discard();
    await this.draining;
  }
  get running() {
    return this.current;
  }
}

/** The battery, where the browser tells it (Battery Status API); unknown elsewhere. */
export async function readBattery(): Promise<DeviceHints["battery"]> {
  const nav = navigator as Navigator & {
    getBattery?: () => Promise<{ charging: boolean; level: number }>;
  };
  try {
    const battery = await nav.getBattery?.();
    return battery
      ? { charging: battery.charging, level: battery.level }
      : undefined;
  } catch {
    return undefined;
  }
}
