import { useEffect, useState } from "react";
import { say, t } from "../../../shared/i18n/core";

export type RelayQuoteState =
  | { phase: "loading"; startedAt: number }
  | { phase: "error"; message: string; retry: () => void };

export function RelayQuoteFeedback({
  state,
  relayerOnly = false,
}: {
  state?: RelayQuoteState;
  relayerOnly?: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (state?.phase !== "loading") return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [state]);
  if (!state) return null;
  const seconds =
    state.phase === "loading"
      ? Math.max(0, Math.floor((now - state.startedAt) / 1000))
      : 0;
  return (
    <div className="relay-quote-feedback" aria-label={t("Execution fee quote")}>
      <div role={state.phase === "error" ? "alert" : "status"}>
        <strong>
          {state.phase === "loading" && (
            <span className="spinner" aria-hidden="true" />
          )}
          {state.phase === "loading"
            ? t("Waiting for execution fee quote…")
            : t("Could not get a fee quote")}
        </strong>
        <p>
          {state.phase === "loading"
            ? t(
                "The execution fee must be included in your proof. No transaction has been sent.",
              )
            : say(state.message)}
        </p>
      </div>
      {state.phase === "loading" && (
        <p>
          <span aria-hidden="true">
            {t("{seconds}s elapsed.", { seconds })}{" "}
          </span>
          {seconds >= 8 && (
            <span role="status">
              {t(
                "The intent service is taking longer than usual. You can retry if it has not responded within 25 seconds.",
              )}
              {!relayerOnly && ` ${t("You can also choose My wallet above.")}`}
            </span>
          )}
        </p>
      )}
      {state.phase === "error" && (
        <>
          <p>
            {t(
              "No transaction has been sent. Retry to review the fee before generating your proof.",
            )}
          </p>
          <button
            type="button"
            className="button secondary small-button"
            onClick={state.retry}
          >
            {t("Retry fee quote")}
          </button>
          {!relayerOnly && (
            <p>
              {t("You can also choose My wallet above and pay gas yourself.")}
            </p>
          )}
        </>
      )}
    </div>
  );
}
