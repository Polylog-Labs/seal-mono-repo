import { ArrowRight, CheckCircle2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { plural, t } from "../../../shared/i18n/core";
import { PaymentDetails } from "./PaymentDetails";
import { usePayment } from "./use-payment";

export function GetPayment() {
  const { state, parts, start, refresh, forget } = usePayment();
  const [forgetting, confirm] = useState(false);
  if (state.kind === "ready") {
    return (
      <section className="test-payment-panel">
        <h2 role="status">
          <CheckCircle2 className="test-payment-good" />
          {t("Your link is ready")}
        </h2>
        <PaymentDetails payment={state.payment} />
        <p>
          {t(
            "Claim it soon. Anyone who kept a copy of this link can still use it.",
          )}
        </p>
        <a
          className="button primary full"
          href={"/?network=sepolia#claim=" + state.payment.code}
        >
          {t("Open in SEAL")} <ArrowRight size={18} />
        </a>
        {forgetting ? (
          <>
            <p>
              {t("Forget this link? You will lose access to it from this tab.")}
            </p>
            <div className="test-payment-actions">
              <button
                className="button secondary"
                onClick={() => confirm(false)}
              >
                {t("Cancel")}
              </button>
              <button
                className="button secondary"
                onClick={() => {
                  confirm(false);
                  forget();
                }}
              >
                {t("Forget link")}
              </button>
            </div>
          </>
        ) : (
          <button className="test-payment-link" onClick={() => confirm(true)}>
            {t("Forget link")}
          </button>
        )}
      </section>
    );
  }
  const busy = state.kind === "solving" || state.kind === "issuing";
  const available = state.kind === "available";
  const checking = state.kind === "checking";
  const title = () => {
    switch (state.kind) {
      case "available":
        return plural(
          state.count,
          "# payment available",
          "# payments available",
        );
      case "solving":
        return t("Solving the puzzle…");
      case "issuing":
        return t("Getting your link…");
      case "checking":
        return t("Checking availability…");
      case "empty":
        return t("No payments available");
      case "expired":
        return t("Payment claimed or expired");
      case "offline":
        return t("Dispenser unavailable");
      case "retry":
        return t("Couldn’t get your link");
    }
  };
  return (
    <section className="test-payment-panel">
      <h2 role="status">
        <span className="test-payment-coins" aria-hidden="true">
          <img src="/tokens/usdc.png" alt="" />
          <img src="/tokens/usdt.png" alt="" />
        </span>
        {title()}
      </h2>
      <p>
        {state.kind === "empty"
          ? t(
              "This page checks for new payments automatically. Links kept for iPhone only appear in the app.",
            )
          : state.kind === "retry"
            ? t("Retry in this tab to check for a link you already earned.")
            : state.kind === "offline" || state.kind === "expired"
              ? t("Check again in a few minutes.")
              : t(
                  "Solve a short puzzle in this tab to get a payment link. You can stop at any time.",
                )}
      </p>
      {busy && (
        <progress
          max={parts}
          value={state.kind === "solving" ? state.done : parts}
          aria-label={t("Puzzle progress")}
        />
      )}
      {busy ? (
        <button
          className="button secondary full"
          onClick={refresh}
          disabled={state.kind === "issuing"}
        >
          {t("Stop")}
        </button>
      ) : available || state.kind === "retry" ? (
        <button className="button primary full" onClick={() => void start()}>
          {available ? t("Get a payment link") : t("Retry")}{" "}
          <ArrowRight size={18} />
        </button>
      ) : (
        <button
          className="button secondary full"
          onClick={refresh}
          disabled={checking}
        >
          <RefreshCw size={17} />
          {t("Check again")}
        </button>
      )}
    </section>
  );
}
