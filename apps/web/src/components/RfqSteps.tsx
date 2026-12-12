import { useEffect, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { ReviewSteps } from "./ReviewSteps";
import {
  rfqProgressRunning,
  rfqProgressSteps,
  type RfqProgress,
} from "../rfq-progress";
import { transactionExplorerUrl } from "../transaction-explorer";
import { t } from "../../../shared/i18n/core";
import "./rfq-route.css";

/**
 * A private-quote trade's settlement, step by step, as a deposit's stages are listed: each
 * finished step says how long it took, the running one what is happening and for how long, and a
 * failed one is marked. The settlement transaction is linked once it is known.
 */
export function RfqSteps({ progress }: { progress: RfqProgress }) {
  const running = rfqProgressRunning(progress);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, progress]);
  const { steps, active, failed } = rfqProgressSteps(progress, now);
  const hash = progress.transactionHash;
  const explorer = transactionExplorerUrl(progress.chainId, hash);
  return (
    <div className="deposit-steps rfq-steps" role="status" aria-live="polite">
      <ReviewSteps steps={steps} active={active} failed={failed} />
      {hash && (
        <p className="submission-transaction rfq-steps-transaction">
          <span>{t("Transaction hash")}</span>{" "}
          {explorer ? (
            <a href={explorer} target="_blank" rel="noopener noreferrer">
              <code>{hash}</code>
              <ArrowUpRight size={14} aria-hidden="true" />
            </a>
          ) : (
            <code>{hash}</code>
          )}
        </p>
      )}
    </div>
  );
}
