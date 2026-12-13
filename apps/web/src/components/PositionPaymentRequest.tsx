import { useState, type ReactNode } from "react";
import { ArrowRight, Link2 } from "lucide-react";
import { errorText } from "../errors";
import { normalizeAmountInput } from "../math";
import { networkName } from "../network";
import { paymentRequestLink } from "../payment-request";
import type { Config, TokenSymbol } from "../types";
import { FundsEntry, FundsEntryFields } from "./FundsEntry";
import { Modal } from "./Modal";
import { RequestLinkResult } from "./RequestLinkResult";
import { say, t } from "../../../shared/i18n/core";

export function PositionPaymentRequest({
  config,
  recipient,
  recoveryNotice,
  close,
}: {
  recoveryNotice?: ReactNode;
  config: Config;
  recipient: string;
  close: () => void;
}) {
  const [symbol, setSymbol] = useState(config.tokens[0].symbol);
  const [amount, setAmount] = useState("");
  const [error, setError] = useState("");
  const [link, setLink] = useState("");
  const edit = (value: string, token: TokenSymbol) => {
    setAmount(value);
    setSymbol(token);
    setError("");
    setLink("");
  };
  function createLink() {
    try {
      const url = new URL(
        paymentRequestLink(
          {
            version: 1,
            chainId: config.chainId,
            deploymentId: config.deploymentId,
            token: symbol,
            amount,
            recipient,
          },
          config,
        ),
      );
      if (!config.local)
        url.searchParams.set("deployment", config.deploymentId);
      setLink(url.href);
      setError("");
    } catch (failure) {
      setError(errorText(failure));
    }
  }
  return (
    <Modal
      compact
      fitContent
      title={t("Request a payment")}
      close={close}

      className="account-dialog transaction-modal request-dialog"
    >
      <FundsEntry
        className="request-dialog-form"
        submit={createLink}
        details={
          <>
            {recoveryNotice}
            <FundsEntryFields
              symbol={symbol}
              symbols={config.tokens.map((token) => token.symbol)}
              network={networkName(config)}
              label={t("Amount to request")}
              amount={amount}
              dollar={symbol === "USDC" || symbol === "USDT"}
              change={(value) => edit(normalizeAmountInput(value), symbol)}
              select={(token) => edit("", token)}
            />
            <div className="request-recipient">
              <Link2 size={21} />
              <div>
                <strong>{t("To your private account")}</strong>
                <span>
                  {t("Your recipient can open the link to review and send.")}
                </span>
              </div>
            </div>
          </>
        }
        summary={
          <p className="fine-print">
            {t(
              "Anyone with the link can see the requested amount and your private payment address.",
            )}
          </p>
        }
        actions={
          <>
            {error && (
              <p role="alert" className="fine-print">
                {say(error)}
              </p>
            )}
            {link ? (
              <RequestLinkResult link={link} />
            ) : (
              <button
                className="button primary full-width"
                type="submit"
                disabled={!amount.trim()}
              >
                {t("Create payment link")} <ArrowRight size={17} />
              </button>
            )}
          </>
        }
      />
    </Modal>
  );
}
