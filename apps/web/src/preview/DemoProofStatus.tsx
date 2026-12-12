import { say, t } from "../../../shared/i18n/core";
import { ProofStatus } from "../components/ProofStatus";
import type { DemoProving } from "./use-demo-proving";
import { SubmissionStatus } from "../components/SubmissionStatus";
import { useEffect, useRef, useState } from "react";
import { NO_TIMEOUT_DEADLINE } from "../intent-timeout";

export function DemoProofStatus({
  proving,
  compact = false,
  showCancel = true,
}: {
  proving: DemoProving;
  compact?: boolean;
  showCancel?: boolean;
}) {
  const panel = useRef<HTMLElement>(null);
  const expiresAt = proving.submission?.expiresAt;
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (proving.running) panel.current?.focus({ preventScroll: true });
  }, [proving.running]);
  useEffect(() => {
    if (expiresAt === undefined || expiresAt === Number(NO_TIMEOUT_DEADLINE))
      return;
    const update = () => setNow(Date.now() / 1000);
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  return (
    <section
      ref={panel}
      tabIndex={-1}
      className="demo-proof-status"
      aria-label={t("Demo proof generation")}
      aria-busy={proving.running}
    >
      <p className="fine-print">
        {proving.operation?.kind === "deposit"
          ? t(
              "Previewing a deposit with example data. No blockchain transaction is sent.",
            )
          : proving.operation?.kind === "order"
            ? t(
                "Local proof with example swap data. The simulated order is stored for matching. No real order is published.",
              )
            : t(
                "Hash-based proving with example notes, checked on this device. No blockchain transaction is sent.",
              )}
      </p>
      <ProofStatus
        phase={proving.submission?.phase}
        proofs={proving.proof ? [proving.proof] : []}
        deposit={proving.operation?.kind === "deposit"}
        preparing={proving.running && !proving.proof}
      />
      <div className="demo-proof-footer">
        {(!compact || proving.submission?.phase !== "proving") && (
          <SubmissionStatus
            state={proving.submission}
            submit={proving.submit}
            now={now}
            demo
          />
        )}
        {proving.running && (
          <>
            {!compact &&
              !proving.proof &&
              proving.submission?.phase !== "ready" && (
                <p role="status">{say(proving.message)}</p>
              )}
            {showCancel && (
              <button className="button secondary" onClick={proving.cancel}>
                {proving.submission?.phase === "submitting" ||
                proving.submission?.phase === "confirming"
                  ? t("Cancel simulation")
                  : t("Cancel proof")}
              </button>
            )}
          </>
        )}
        {proving.error && (
          <p className="form-error" role="alert">
            {say(proving.error)} {t("Your demo balance is unchanged.")}
          </p>
        )}
      </div>
    </section>
  );
}
