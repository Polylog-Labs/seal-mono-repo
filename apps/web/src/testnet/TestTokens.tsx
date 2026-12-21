import { useEffect } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { PaymentDetails } from "./PaymentDetails";
import { usePayment } from "./use-payment";
import "./dispenser.css";

/**
 * Sepolia test tokens in the iPhone app: the same short puzzle and payment links as the public
 * page, drawing first on the links kept for the app. A link opens in the wallet's own claim panel.
 */
export default function TestTokens({
  claim,
  compact = false,
}: {
  claim: (code: string) => void;
  /** Overview shows it only when there is something to get. */
  compact?: boolean;
}) {
  const { state, parts, start, refresh } = usePayment();
  // A claimed or expired link only frees this device to get another one.
  useEffect(() => {
    if (state.kind === "expired") refresh();
  }, [state.kind]);
  const { kind } = state;
  const busy = kind === "solving" || kind === "issuing";
  if (compact && ["checking", "empty", "offline", "expired"].includes(kind))
    return null;
  async function get() {
    const payment = await start();
    if (payment) claim(payment.code);
  }
  return (
    <section
      className="panel position-panel test-payment-panel test-tokens"
      aria-labelledby="test-tokens"
    >
      <h2 id="test-tokens">
        <span className="test-payment-coins" aria-hidden="true">
          <img src="/tokens/usdc.png" alt="" />
          <img src="/tokens/usdt.png" alt="" />
        </span>
        {t("Get test tokens")}
      </h2>
      {kind === "ready" ? (
        <PaymentDetails payment={state.payment} />
      ) : (
        <p role="status">
          {busy
            ? t("Getting your test tokens…")
            : kind === "empty"
              ? t("No test tokens left right now.")
              : kind === "offline"
                ? t("Dispenser unavailable")
                : kind === "retry"
                  ? t("Couldn’t get your test tokens. Try again.")
                  : t(
                      "Try SEAL with test USDC or USDT. These tokens have no real value.",
                    )}
        </p>
      )}
      {busy ? (
        <progress
          max={parts}
          value={state.kind === "solving" ? state.done : parts}
          aria-label={t("Getting your test tokens…")}
        />
      ) : state.kind === "ready" ? (
        <button
          className="button primary full"
          onClick={() => claim(state.payment.code)}
        >
          {t("Claim to my balance")} <ArrowRight size={18} />
        </button>
      ) : kind === "available" || kind === "retry" ? (
        <button className="button primary full" onClick={() => void get()}>
          {t("Get test tokens")} <ArrowRight size={18} />
        </button>
      ) : (
        <button
          className="button secondary full"
          onClick={refresh}
          disabled={kind === "checking" || kind === "expired"}
        >
          <RefreshCw size={17} /> {t("Check again")}
        </button>
      )}
    </section>
  );
}
