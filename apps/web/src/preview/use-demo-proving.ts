import { en } from "../../../shared/i18n/core";
import { createContext, useCallback, useEffect, useRef, useState } from "react";
import type { ProofTiming } from "../components/ProofStatus";
import type { DemoTokenSymbol } from "./markets";
import type { DemoOperation } from "./demo";
import type { SubmissionControl, SubmissionState } from "../submission-control";
import { intentDeadline } from "../intent-timeout";
import { untilAborted } from "../until-aborted";

type DemoProofOperation =
  | DemoOperation
  | {
      kind: "order" | "convert" | "combine";
      token: DemoTokenSymbol;
      amount: bigint;
    };

export function useDemoProving() {
  const [method, setMethod] = useState<"wallet" | "relayer">("relayer");
  const controller = useRef<AbortController | undefined>(undefined);
  const submissionControl = useRef<SubmissionControl | undefined>(undefined);
  const [submission, setSubmission] = useState<SubmissionState>();
  const [operation, setOperation] = useState<DemoProofOperation>();
  const [proof, setProof] = useState<ProofTiming>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  useEffect(
    () => () => {
      controller.current?.abort();
      submissionControl.current?.cancel();
    },
    [],
  );

  const cancel = useCallback(() => {
    submissionControl.current?.cancel();
    submissionControl.current = undefined;
    setSubmission(undefined);
    controller.current?.abort();
    controller.current = undefined;
    setRunning(false);
    setProof(undefined);
    setMessage("");
    setError("");
  }, []);

  async function run(
    next: DemoProofOperation,
    options?: { method?: "wallet" | "relayer"; expiresAt?: number },
  ) {
    if (controller.current) return false;
    const active = new AbortController();
    const selectedMethod = options?.method ?? method;
    const executor =
      selectedMethod === "relayer"
        ? "0x0000000000000000000000000000000000000004"
        : "0x0000000000000000000000000000000000000005";
    const deadline =
      options?.expiresAt === undefined
        ? intentDeadline(Math.floor(Date.now() / 1000))
        : BigInt(options.expiresAt);
    controller.current = active;
    setOperation(next);
    setProof(undefined);
    setError("");
    setRunning(true);
    setMessage(en("Preparing example notes…"));
    try {
      // Every action proves a checkpoint; examples never submit to a chain.
      {
        const { SubmissionControl } = await untilAborted(
          import("../submission-control"),
          active.signal,
        );
        active.signal.throwIfAborted();
        const control = new SubmissionControl(setSubmission);
        submissionControl.current = control;
        setSubmission(control.state);
        const { runBenchmarkProof } = await untilAborted(
          import("../benchmark-proofs"),
          active.signal,
        );
        active.signal.throwIfAborted();
        const action =
          next.kind === "combine"
            ? "Combine"
            : next.kind === "swap" || next.kind === "order"
              ? "Swap"
              : next.kind === "send"
                ? "Send"
                : next.kind === "receive"
                  ? "Claim"
                  : next.kind === "reclaim" || next.kind === "cancel"
                    ? "Reclaim"
                    : "Withdraw";
        const progress: import("../types").Progress = (text, timing) => {
          if (active.signal.aborted) return;
          setMessage(text);
          if (timing) setProof({ ...timing, observedAt: performance.now() });
        };
        // A SealPool deposit creates a commitment without a spend proof.
        if (next.kind !== "deposit") {
          await runBenchmarkProof(
            action,
            1,
            progress,
            active.signal,
            deadline,
            executor,
          );
        }
        active.signal.throwIfAborted();
        await control.review(selectedMethod, Number(deadline));
        active.signal.throwIfAborted();
        if (selectedMethod === "relayer") {
          const stages =
            next.kind === "order"
              ? (["received", "queued"] as const)
              : (["queued", "simulating", "confirmed"] as const);
          for (const stage of stages) {
            control.intentProgress({
              stage,
              accepted: true,
              history: [],
              observedAt: Date.now(),
            });
            await new Promise((resolve) => setTimeout(resolve, 350));
            active.signal.throwIfAborted();
          }
        } else {
          control.confirming();
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
      }
      return !active.signal.aborted;
    } catch (cause) {
      if (!active.signal.aborted)
        setError(
          cause instanceof Error
            ? cause.message
            : en("Proof generation failed. Try again."),
        );
      return false;
    } finally {
      if (controller.current === active) {
        controller.current = undefined;
        setRunning(false);
        setSubmission(undefined);
        submissionControl.current = undefined;
      }
    }
  }
  return {
    method,
    setMethod,
    operation,
    proof,
    message,
    error,
    running,
    run,
    cancel,
    submission,
    submit: () => submissionControl.current?.approve(),
  };
}
export type DemoProving = ReturnType<typeof useDemoProving>;
// The transfer dialog is portalled from inside the frozen background shell.
// Context keeps its proof progress live even while the shell buffers its props.
export const DemoProvingContext = createContext<DemoProving | undefined>(
  undefined,
);
