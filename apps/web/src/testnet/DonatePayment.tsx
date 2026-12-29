import { ArrowUpRight, CheckCircle2, Gift } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n/core";
import { Unavailable, donate, inventory, payment } from "./api";
import { PaymentDetails } from "./PaymentDetails";

const example = "https://app.sealpool.app/#claim=…";
const minute = 60_000;
const retryDelay = 12_000;
const claimWindow = 15 * minute;

function reason(status: number | "offline") {
  switch (status) {
    case "offline":
    case 404:
    case 405:
      return t(
        "Test payments are offline. Keep this link and try again later.",
      );
    case 425:
      return t(
        "The relayer couldn’t find this transfer on Sepolia. Check the link and try again.",
      );
    case 409:
      return t("This payment has already been donated.");
    case 410:
      return t("Use an unclaimed link with at least 15 minutes left.");
    case 400:
      return t("Paste a valid Sepolia USDC or USDT payment link.");
    default:
      return t("Couldn’t confirm the donation. Retry with the same link.");
  }
}

export function DonatePayment() {
  const [input, change] = useState("");
  const [approved, approve] = useState(false);
  const [forApp, keepForApp] = useState(false);
  const [state, show] = useState<
    "idle" | "checking" | "waiting" | "complete" | "offline" | number
  >("idle");
  const busy = state === "checking";
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => () => attempt.current?.abort(), []);
  const link = payment(input);
  const error =
    typeof state === "number" || state === "offline"
      ? state
      : input && !link
        ? 400
        : undefined;

  function stop() {
    attempt.current?.abort();
    approve(false);
    show("idle");
  }

  async function submit(until = Date.now() + 30 * minute) {
    if (!approved || !link || busy) return;
    attempt.current?.abort();
    // A suspended tab can resume well after the scheduled check.
    if (Date.now() + claimWindow >= link.expiresAt) return show(410);
    if (Date.now() >= until) return show(425);
    const controller = new AbortController();
    attempt.current = controller;
    const { signal } = controller;
    show("checking");
    // A healthy relayer can have its optional dispenser switched off. Check the
    // Sepolia chain and pool before disclosing a spendable link, even after a retry.
    try {
      await inventory(signal);
    } catch {
      if (!signal.aborted) show("offline");
      return;
    }
    if (signal.aborted) return;
    if (Date.now() + claimWindow >= link.expiresAt) return show(410);
    if (Date.now() >= until) return show(425);
    try {
      await donate(link.code, forApp, signal);
      if (signal.aborted) return;
      change("");
      approve(false);
      show("complete");
    } catch (error) {
      if (signal.aborted) return;
      const status = error instanceof Unavailable ? error.status : 0;
      // Only 425 guarantees the relayer is still waiting for the transfer
      // and has not stored the donation. Never replay an ambiguous request.
      const deadline = Math.min(until, link.expiresAt - claimWindow);
      if (status !== 425 || Date.now() + retryDelay >= deadline)
        return show(status);
      show("waiting");
      const timer = window.setTimeout(() => void submit(until), retryDelay);
      signal.onabort = () => window.clearTimeout(timer);
    }
  }

  if (state === "complete")
    return (
      <section className="test-payment-panel">
        <h2 role="status">
          <CheckCircle2 className="test-payment-good" />
          {t("Payment donated")}
        </h2>
        <p>
          {forApp
            ? t(
                "Reserved for iPhone. In SEAL on Sepolia, open Settings → Get test tokens. This link won’t appear on the website.",
              )
            : t("Someone can now receive your link. Don’t share it again.")}
        </p>
        <button className="button secondary full" onClick={() => show("idle")}>
          {t("Donate another payment")}
        </button>
      </section>
    );

  return (
    <section className="test-payment-panel">
      <h2>{t("Donate a payment")}</h2>
      <p>
        {t(
          "In Transfers, choose As a link and send test USDC or USDT. Paste the new payment link here.",
        )}
      </p>
      <a
        className="test-payment-link"
        href="/?network=sepolia&page=notes&send=link"
        target="_blank"
        rel="noopener noreferrer"
      >
        {t("Open Transfers")} <ArrowUpRight size={16} />
      </a>
      <label>
        {t("Payment link")}
        <input
          type="text"
          inputMode="url"
          placeholder={example}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={1024}
          readOnly={busy}
          value={input}
          onChange={(e) => {
            stop();
            change(e.target.value.trim());
          }}
        />
      </label>
      {link && (
        <>
          <PaymentDetails payment={link} />
          <label className="test-payment-consent">
            <input
              type="checkbox"
              checked={forApp}
              disabled={busy || state === "waiting"}
              onChange={(e) => keepForApp(e.target.checked)}
            />
            <span>{t("Keep this link for the iPhone app")}</span>
          </label>
          {forApp && <p>{t("Only the iPhone app will offer this link.")}</p>}
          <label className="test-payment-consent">
            <input
              type="checkbox"
              checked={approved}
              disabled={busy}
              onChange={(e) => (e.target.checked ? approve(true) : stop())}
            />
            <span>
              {t(
                "I agree to give this link to the relayer for public distribution. Anyone with the link can claim it.",
              )}
            </span>
          </label>
        </>
      )}
      {error !== undefined && <p role="alert">{reason(error)}</p>}
      {state === "waiting" ? (
        <>
          <p role="status">
            {t(
              "Waiting for the relayer to see this Sepolia transfer. Keep this tab open to retry every 12 seconds for up to 30 minutes.",
            )}
          </p>
          <div className="test-payment-actions">
            <button className="button secondary" onClick={stop}>
              {t("Stop")}
            </button>
            <button className="button primary" onClick={() => void submit()}>
              {t("Check again")}
            </button>
          </div>
        </>
      ) : (
        <button
          className="button primary full"
          disabled={busy || !approved || !link}
          onClick={() => void submit()}
        >
          <Gift size={18} />
          {busy ? t("Checking payment…") : t("Donate link")}
        </button>
      )}
    </section>
  );
}
