import { appShell } from "../platform/shell";
import type { ProofProgress } from "../types";
import type { SingleThreadReason } from "../stark-prover";
import { en } from "../../../shared/i18n/core";

/**
 * Deliberately estimated: 80% at `estimatedMs`, then slower, holding at 97%. Only verified
 * completion may reach 100%.
 */
export function estimatedProofProgress(elapsedMs: number, estimatedMs = 65000) {
  const seconds = Math.max(
    0,
    Number.isFinite(elapsedMs)
      ? (elapsedMs / 1000) *
          (65000 /
            (Number.isFinite(estimatedMs) && estimatedMs > 0
              ? estimatedMs
              : 65000))
      : 0,
  );
  if (seconds <= 65) return (seconds / 65) * 80;
  if (seconds <= 80) return 80 + ((seconds - 65) / 15) * 12;
  return Math.min(97, 92 + ((seconds - 80) / 60) * 5);
}

/**
 * The part of the one proof bar that preparing fills: the action being prepared on this device
 * and the prover being readied. It eases toward this share by time and never reaches it;
 * proving fills the rest.
 */
export const PREPARE_SHARE = 5;
/** Preparing is half way into its share after this long. */
const PREPARE_HALF_MS = 1000;

export interface ProofView {
  /** The bar's label: what the proof is doing now. */
  label: string;
  /** Under the bar. */
  caption: string;
  /** Percent, 0 to 100; 100 only once the proof is verified. */
  progress: number;
  /** The bar is an estimate (preparing and proving), not a measurement (done). */
  estimated: boolean;
}

/**
 * What the proof screen shows for one proof: "Preparing proof…" while the action is prepared and
 * the prover readied, in the bar's first `PREPARE_SHARE` percent; then "Generating proof", paced
 * by how long proving takes on this device (`estimatedComputeMs`).
 */
export function proofView({
  phase,
  preparing = false,
  elapsedMs,
  provingElapsedMs,
  estimatedComputeMs,
  complete = false,
  prepareShare = PREPARE_SHARE,
}: {
  phase?: ProofProgress["phase"];
  /** No proof has started yet: the action is still being prepared on this device. */
  preparing?: boolean;
  /** Time since this proof (or, before it starts, the action) began. */
  elapsedMs: number;
  /** Time since proving began; unset before. */
  provingElapsedMs?: number;
  estimatedComputeMs?: number;
  complete?: boolean;
  /** Preparing's share, where the bar holds more than the proof (a swap's steps). */
  prepareShare?: number;
}): ProofView {
  if (complete)
    return {
      label: en("Proof verified"),
      caption: "",
      progress: 100,
      estimated: false,
    };
  const caption = appShell
    ? en("Keep SEAL open while this device generates the proof.")
    : en(
        "Generating zk proof on this device. Keep this tab open; slower devices can take longer.",
      );
  const prepared = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  if (preparing || phase !== "proving")
    return {
      label: en("Preparing proof…"),
      caption,
      progress: (prepareShare * prepared) / (prepared + PREPARE_HALF_MS),
      estimated: true,
    };
  const own = estimatedProofProgress(
    provingElapsedMs ?? elapsedMs,
    estimatedComputeMs,
  );
  return {
    label: en("Generating proof"),
    caption,
    progress: prepareShare + ((100 - prepareShare) * own) / 100,
    estimated: true,
  };
}

/** Why the proof runs on one thread, in a line for the proof screen. */
export function singleThreadText(reason: SingleThreadReason): string {
  switch (reason.code) {
    case "not-isolated":
      return en(
        "Fast mode unavailable: this page isn’t cross-origin isolated. Proving on one thread takes longer.",
      );
    case "no-shared-memory":
      return en(
        "Fast mode unavailable: this browser doesn’t share memory between threads. Proving on one thread takes longer.",
      );
    case "few-cores":
      return en(
        "Fast mode unavailable: this device has too few processor cores. Proving on one thread takes longer.",
      );
    case "threads-timeout":
      return en(
        "Fast mode unavailable: the multi-threaded prover didn’t start in time. Proving on one thread takes longer.",
      );
    case "threads-error":
      return en`Fast mode unavailable: the multi-threaded prover failed (${reason.message}). Proving on one thread takes longer.`;
    case "memory":
      return en(
        "Fast mode unavailable: this browser didn’t give the multi-threaded prover enough memory. Proving on one thread takes longer.",
      );
  }
}

/** The same reason in a few words, for the benchmark's table. */
export function singleThreadShort(reason: SingleThreadReason): string {
  switch (reason.code) {
    case "not-isolated":
      return en("Not cross-origin isolated");
    case "no-shared-memory":
      return en("No shared memory");
    case "few-cores":
      return en("Too few cores");
    case "threads-timeout":
      return en("Threads timed out");
    case "threads-error":
      return en("Threads failed");
    case "memory":
      return en("Not enough memory for threads");
  }
}
