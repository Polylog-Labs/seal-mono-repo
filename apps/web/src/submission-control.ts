import { en } from "../../shared/i18n/core";
import type { IntentStatus } from "./intent-status";
interface IntentConflict { quoteId: string; label: string; signed: boolean; }
export type SubmissionPhase = "proving" | "ready" | "submitting" | "confirming";
export interface SubmissionState {
  phase: SubmissionPhase;
  method?: "wallet" | "relayer";
  expiresAt?: number;
  transactionHash?: string;
  chainId?: number;
  conflicts?: IntentConflict[];
  relayAccepted?: boolean;
  intentStatus?: IntentStatus;
}

/** One action, including successive batches. Cancellation only aborts unsubmitted work. */
export class SubmissionControl {
  private controller = new AbortController();
  private release?: () => void;
  private stopBeforeNextProof = false;
  state: SubmissionState = { phase: "proving" };
  readonly signal = this.controller.signal;
  constructor(private changed: (state: SubmissionState) => void) {}
  private update(state: SubmissionState) {
    this.state = state;
    this.changed(state);
  }
  beginProof() {
    if (this.stopBeforeNextProof)
      this.controller.abort(
        new DOMException(en("Further batches cancelled."), "AbortError"),
      );
    this.signal.throwIfAborted();
    this.update({ phase: "proving" });
  }
  async review(
    method: "wallet" | "relayer",
    expiresAt?: number,
    conflicts?: IntentConflict[],
  ) {
    this.signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.release = undefined;
        reject(this.signal.reason);
      };
      this.release = () => {
        this.signal.removeEventListener("abort", abort);
        this.release = undefined;
        resolve();
      };
      this.signal.addEventListener("abort", abort, { once: true });
      this.update({
        phase: "ready",
        method,
        expiresAt,
        ...(conflicts?.length ? { conflicts } : {}),
      });
    });
    this.signal.throwIfAborted();
  }
  approve(nowSeconds = Date.now() / 1000) {
    if (this.state.phase !== "ready" || !this.release || this.signal.aborted)
      return false;
    if (
      this.state.expiresAt !== undefined &&
      nowSeconds >= this.state.expiresAt
    )
      return false;
    // Approval consumes the gate synchronously so double clicks cannot submit twice.
    const release = this.release;
    this.update({ ...this.state, phase: "submitting" });
    release();
    return true;
  }
  submitting() {
    this.signal.throwIfAborted();
    this.update({ ...this.state, phase: "submitting" });
  }
  intentProgress(intentStatus: IntentStatus) {
    this.update({
      ...this.state,
      method: "relayer",
      phase: "confirming",
      intentStatus,
      relayAccepted: this.state.relayAccepted || intentStatus.accepted,
    });
  }
  queued() {
    this.update({ ...this.state, phase: "confirming", relayAccepted: true });
  }
  confirming(transactionHash?: string, chainId?: number) {
    this.update({
      ...this.state,
      phase: "confirming",
      transactionHash,
      chainId,
      ...(transactionHash &&
      this.state.intentStatus &&
      !["broadcast", "confirming", "confirmed"].includes(
        this.state.intentStatus.stage,
      )
        ? {
            intentStatus: {
              ...this.state.intentStatus,
              stage: "broadcast",
              transactionHash,
            },
          }
        : {}),
    });
  }
  cancel() {
    if (
      this.state.phase === "submitting" ||
      this.state.phase === "confirming"
    ) {
      this.stopBeforeNextProof = true;
      return false;
    }
    this.controller.abort(
      new DOMException(en("Proof preparation cancelled."), "AbortError"),
    );
    return true;
  }
}
