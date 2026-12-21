import { useEffect, useRef, useState } from "react";
import { parts, type Challenge } from "../../../testnet-links/work.ts";
import { appShell } from "../platform/shell";
import {
  Unavailable,
  challenge,
  inventory,
  receiptKey,
  redeem,
  type ClaimAsset,
  type Payment,
} from "./api";

type State =
  | { kind: "checking" | "empty" | "offline" | "expired" | "retry" | "issuing" }
  | { kind: "available"; count: number }
  | { kind: "solving"; done: number }
  | { kind: "ready"; payment: Payment };

/** A tab keeps its receipt until it closes; the app, which iOS can stop at any time, keeps it. */
const receipts = () => (appShell ? localStorage : sessionStorage);

function receipt() {
  const saved = receipts().getItem(receiptKey);
  if (saved && /^[a-f0-9]{64}$/.test(saved)) return saved;
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  // Save before requesting a payment so a dropped response can be recovered.
  receipts().setItem(receiptKey, token);
  return token;
}

function solve(
  task: Challenge,
  signal: AbortSignal,
  progress: (done: number) => void,
) {
  const worker = new Worker(
    new URL("../../../testnet-links/tester/worker.ts", import.meta.url),
    { type: "module" },
  );
  const solution = new Promise<number[]>((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
    worker.onerror = reject;
    worker.onmessage = ({ data }) => {
      if (Array.isArray(data.nonces)) resolve(data.nonces);
      else progress(data.done);
    };
    worker.postMessage(task);
  });
  return solution.finally(() => worker.terminate());
}

export function usePayment(asset?: ClaimAsset) {
  const [state, set] = useState<State>({ kind: "checking" });
  const attempt = useRef<AbortController | null>(null);

  async function run(start = false): Promise<Payment | undefined> {
    attempt.current?.abort();
    const controller = new AbortController();
    attempt.current = controller;
    const { signal } = controller;
    const show = (next: State): undefined => {
      if (!signal.aborted) set(next);
    };
    show({ kind: "checking" });
    try {
      if (start || receipts().getItem(receiptKey)) {
        const token = receipt();
        const result = await challenge(token, signal, asset);
        if (signal.aborted) return;
        if ("code" in result) {
          show({ kind: "ready", payment: result });
          return result;
        }
        // Checking on reload must never start work in the background.
        if (start) {
          const progress = (done: number) => show({ kind: "solving", done });
          progress(0);
          const nonces = await solve(result, signal, progress);
          signal.throwIfAborted();
          show({ kind: "issuing" });
          const payment = await redeem(
            token,
            result.until,
            nonces,
            signal,
            asset,
          );
          show({ kind: "ready", payment });
          return signal.aborted ? undefined : payment;
        }
      }
      const count = await inventory(signal, asset);
      show(count === 0 ? { kind: "empty" } : { kind: "available", count });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Unavailable && error.status === 410) {
        receipts().removeItem(receiptKey);
        return show({ kind: "expired" });
      }
      if (error instanceof Unavailable && error.status === 409)
        return show({ kind: "empty" });
      show({ kind: start ? "retry" : "offline" });
    }
  }

  useEffect(() => {
    void run();
    return () => attempt.current?.abort();
  }, [asset]);
  // A donation in another tab can arrive after this view was opened. Refresh only
  // the inventory, never a receipt, puzzle or assignment, and keep the picker stable.
  useEffect(() => {
    if (state.kind !== "empty") return;
    const controller = new AbortController();
    const { signal } = controller;
    let checking = false;
    async function check() {
      if (document.hidden || checking || signal.aborted) return;
      checking = true;
      try {
        const count = await inventory(signal, asset);
        if (!signal.aborted && count > 0)
          set((current) =>
            current.kind === "empty" ? { kind: "available", count } : current,
          );
      } catch {
        // A transient error should not interrupt a manual check or change the selection.
      } finally {
        checking = false;
      }
    }
    const timer = window.setInterval(check, 15_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [asset, state.kind]);

  return {
    state,
    parts,
    refresh: () => void run(),
    /** The payment it earned, if any. */
    start: () => run(true),
    forget: () => {
      receipts().removeItem(receiptKey);
      void run();
    },
  };
}
