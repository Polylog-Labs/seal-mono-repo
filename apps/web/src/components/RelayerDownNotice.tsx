import { CloudOff, RotateCw, Wallet } from "lucide-react";
import { useState } from "react";
import { useRelayerConnection } from "./RelayerStatus";
import { RELAYER_UNREACHABLE } from "../errors";
import { say, t } from "../../../shared/i18n/core";
import "./relayer-down-notice.css";

/**
 * The relayer submits transactions and pays their gas for you. While it can't be reached, this
 * says so, and offers both ways on: a wallet that submits and pays the gas itself, or waiting for
 * the relayer (Try again checks it now). Shown only while the relayer is unreachable: a relayer
 * that answers but doesn't offer an action, or refuses a quote, says so where it happens.
 */
export function RelayerDownNotice({
  connect,
  again,
  failed = false,
}: {
  /** Connects a wallet. Left out where the panel's own button already does. */
  connect?: () => void;
  /** After the check is asked for: e.g. back to the action's details. */
  again?: () => void;
  /** An action already failed for it: said even if the relayer answers again meanwhile. */
  failed?: boolean;
}) {
  const { status, configured, retry } = useRelayerConnection();
  const [asked, setAsked] = useState(false);
  // The first check runs as the app opens: only a failed one is news, and the check Try again
  // asked for.
  const checking = asked && status === "Checking";
  if (!failed && (!configured || (status !== "Offline" && !checking)))
    return null;
  return (
    <div
      className="connection-notice relayer-down-notice"
      role="status"
      aria-live="polite"
    >
      <CloudOff size={18} aria-hidden="true" />
      <div>
        <strong>{t("The relayer is temporarily down")}</strong>
        <p>{say(RELAYER_UNREACHABLE)}</p>
        <div className="relayer-down-actions">
          {connect && (
            <button
              type="button"
              className="button secondary small-button"
              onClick={connect}
            >
              <Wallet size={15} aria-hidden="true" /> {t("Connect wallet")}
            </button>
          )}
          <button
            type="button"
            className="button secondary small-button"
            disabled={checking || !retry}
            onClick={() => {
              setAsked(true);
              retry?.();
              again?.();
            }}
          >
            <RotateCw size={15} aria-hidden="true" />{" "}
            {checking ? t("Checking relayer…") : t("Try again")}
          </button>
        </div>
      </div>
    </div>
  );
}
