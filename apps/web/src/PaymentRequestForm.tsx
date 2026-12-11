import { useState } from "react";
import { Check, Link2, ShieldCheck } from "lucide-react";
import { CopyButton } from "./components/CopyButton";
import { paymentRequestLink } from "./payment-request";
import type { Config, TokenSymbol } from "./types";
import { ASSETS } from "./assets";
import { TokenBadge } from "./components/TokenBadge";
import { normalizeAmountInput } from "./math";
import { say, t } from "../../shared/i18n/core";

export function PaymentRequestForm({
  config,
  recipient,
  initialState,
  linkBase,
}: {
  config: Config;
  recipient: string;
  copy: (text: string, message: string) => Promise<void>;
  linkBase?: string;
  initialState?: { amount?: string; token?: TokenSymbol; link?: string };
}) {
  const [amount, setAmount] = useState(initialState?.amount || "");
  const [token, setToken] = useState<TokenSymbol>(
    initialState?.token || config.tokens[0].symbol,
  );
  const [link, setLink] = useState(initialState?.link || "");
  const [error, setError] = useState("");
  return (
    <form
      className="payment-request-form"
      onSubmit={(e) => {
        e.preventDefault();
        setError("");
        try {
          setLink(
            paymentRequestLink(
              {
                version: 1,
                chainId: config.chainId,
                deploymentId: config.deploymentId,
                token,
                amount,
                recipient,
              },
              config,
              linkBase,
            ),
          );
        } catch (e) {
          setError((e as Error).message);
        }
      }}
    >
      <div
        className="token-selector"
        role="group"
        aria-label={t("Request asset")}
      >
        {config.tokens.map((item) => (
          <button
            key={item.symbol}
            type="button"
            className={token === item.symbol ? "selected" : ""}
            aria-pressed={token === item.symbol}
            onClick={() => {
              setToken(item.symbol);
              setLink("");
              setError("");
            }}
          >
            <TokenBadge symbol={item.symbol} small />
            {item.symbol}
            {token === item.symbol && <Check size={15} />}
          </button>
        ))}
      </div>
      <label className="form-label" htmlFor="request-amount">
        {t("Amount to request")}
      </label>
      <div className="request-amount-row">
        <div className="amount-input">
          <span>{ASSETS[token].unit}</span>
          <input
            id="request-amount"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            value={amount}
            onChange={(e) => {
              setAmount(normalizeAmountInput(e.target.value));
              setLink("");
              setError("");
            }}
          />
          <span className="amount-unit">{token}</span>
        </div>
      </div>
      <div className="request-recipient">
        <ShieldCheck size={19} />
        <div>
          <strong>{t("To your SEAL account")}</strong>
          <span>{t("Your friend opens the link to review and send.")}</span>
        </div>
      </div>
      {error && (
        <div className="form-error" role="alert">
          {say(error)}
        </div>
      )}
      {link ? (
        <div className="request-link-result">
          <div className="request-ready">
            <Check size={18} /> {t("Your payment link is ready")}
          </div>
          <label className="form-label" htmlFor="payment-request-link">
            {t("Payment request link")}
          </label>
          <textarea id="payment-request-link" readOnly value={link} rows={2} />
          <CopyButton
            text={link}
            label={t("Copy payment link")}
            className="button primary full"
          />
          <p className="fine-print">
            {t(
              "Anyone with this link can see the requested amount and your payment address. Requests are reusable; a link is not proof of payment.",
            )}
            {config.local && " "}
            {config.local &&
              t(
                "This localhost link works only with access to this local test environment.",
              )}
          </p>
        </div>
      ) : (
        <button
          className="button primary full"
          type="submit"
          disabled={!amount.trim()}
        >
          <Link2 size={17} /> {t("Create payment link")}
        </button>
      )}
    </form>
  );
}
