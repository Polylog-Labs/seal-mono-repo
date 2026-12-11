import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyText } from "../clipboard";
import { t } from "../../../shared/i18n/core";

/** Commitment is already public in the pool's PaymentCreated event. Never display an unspent nullifier. */
export function TransferId({ commitment }: { commitment: bigint }) {
  const id = `0x${commitment.toString(16).padStart(64, "0")}`;
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="transfer-id">
      <code title={id}>
        {expanded ? id : `${id.slice(0, 10)}…${id.slice(-8)}`}
      </code>
      <button
        className="icon-button"
        type="button"
        aria-label={t("Copy full transfer ID")}
        title={t("Copy full transfer ID")}
        onClick={async () => {
          try {
            await copyText(id);
            setCopied(true);
          } catch {
            setExpanded(true);
          }
        }}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
      <span className="copy-feedback" role="status">
        {copied
          ? t("Transfer ID copied")
          : expanded
            ? t("Select the full transfer ID to copy it")
            : ""}
      </span>
    </div>
  );
}
