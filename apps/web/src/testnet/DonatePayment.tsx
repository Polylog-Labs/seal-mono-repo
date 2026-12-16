import { ArrowUpRight, CheckCircle2, Gift } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n/core";
import { Unavailable, donate, payment } from "./api";
import { PaymentDetails } from "./PaymentDetails";

const example = "https://app.sealpool.app/#claim=…";

function reason(status: number) {
  switch (status) {
    case 425:
      return t(
        "This transfer isn’t final yet. Wait a few minutes and try again.",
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
  const [error, setError] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [complete, finish] = useState(false);
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => () => attempt.current?.abort(), []);
  const link = payment(input);

  async function submit() {
    if (!approved || !link || busy) return;
    const controller = new AbortController();
    attempt.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      await donate(link.code, controller.signal);
      change("");
      approve(false);
      finish(true);
    } catch (error) {
      setError(error instanceof Unavailable ? error.status : 0);
    } finally {
      setBusy(false);
    }
  }

  if (complete)
    return (
      <section className="test-payment-panel">
        <h2 role="status">
          <CheckCircle2 className="test-payment-good" />
          {t("Payment donated")}
        </h2>
        <p>{t("Someone can now receive your link. Don’t share it again.")}</p>
        <button className="button secondary full" onClick={() => finish(false)}>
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
        href="/?page=notes&send=link"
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
            change(e.target.value.trim());
            approve(false);
            setError(undefined);
          }}
        />
      </label>
      {link && (
        <>
          <PaymentDetails payment={link} />
          <label className="test-payment-consent">
            <input
              type="checkbox"
              checked={approved}
              disabled={busy}
              onChange={(e) => approve(e.target.checked)}
            />
            <span>
              {t(
                "I agree to give this link to the relayer for public distribution. Anyone with the link can claim it.",
              )}
            </span>
          </label>
        </>
      )}
      {(error !== undefined || (input && !link)) && (
        <p role="alert">{reason(error ?? 400)}</p>
      )}
      <button
        className="button primary full"
        disabled={busy || !approved || !link}
        onClick={() => void submit()}
      >
        <Gift size={18} />
        {busy ? t("Checking payment…") : t("Donate link")}
      </button>
    </section>
  );
}
